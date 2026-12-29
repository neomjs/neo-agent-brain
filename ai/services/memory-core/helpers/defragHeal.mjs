import crypto               from 'node:crypto';
import path                 from 'node:path';
import fs                   from 'fs-extra';
import {isBundleRestorable} from './bundleIntegrity.mjs';
import {
    closeBundlePayload,
    isBundlePayload,
    openBundlePayload
} from '../../shared/bundlePayload.mjs';

/**
 * @module ai/services/memory-core/helpers/defragHeal
 * @summary Fenced Knowledge Base HNSW compaction heal operation (`healOperations.defrag`).
 *
 * Executes the autonomous `store-bloat -> defrag` actuator pipeline for the Knowledge Base collection
 * without touching a local mutable persist-directory copy:
 *
 * 1. Rejects any target other than the configured Knowledge Base collection (`unsafe-input`).
 * 2. Re-reads live dead-element ratio at operation start; defers with zero mutations when unavailable
 *    or at/below `gcDefragThreshold`.
 * 3. Acquires the `kbWriteExclusive` heavy-maintenance lease and waits for `kb-server`'s healthcheck
 *    drain acknowledgement (`gate === 'closed'`, matching `leaseId`, `inFlightWrites === 0`).
 *    Then deletes the shadow an earlier attempt could not remove, before the disk is measured.
 * 4. Captures a JSONL backup bundle, gates strictly on `isBundleRestorable(meta.integrity) === true`
 *    plus passing `kb` parity, records a streaming SHA-256 digest (`bundleSha`), and extracts the
 *    canonical ID list plus one sampled vector without materializing the corpus in V8 memory.
 * 5. Runs a free-disk preflight before creating the shadow collection, then streams batches from the
 *    verified bundle into `rewriteCollectionViaShadowPromotion`.
 * 6. Restarts `chroma` through the lifecycle-write envelope inside the lease to reclaim resident HNSW
 *    anonymous memory, then re-validates canonical row count, full ID set, and sampled embedding.
 * 7. Restores a mismatch from `<bundleRoot>/kb` during the original attempt, refreshes `kb-server` and
 *    returns `failed` with both counts. On retry only a verified empty or missing collection can be restored.
 * 8. On any post-promotion throw (`chroma` restart, readiness wait, or re-validation), retains the durable
 *    attempt state (`bundleSha` + `bundleRoot`), restarts `kb-server` before releasing the lease, and returns
 *    structured `failed` details so the next run reconciles the unverified canonical collection.
 * 9. On clean post-restart validation, restarts `kb-server` inside the lease to refresh cached collection
 *    handles, clears the durable attempt state, then releases the lease and returns `healed`.
 *
 * @see learn/agentos/decisions/0026-recovery-actuator.md
 * @see learn/agentos/decisions/0027-autonomous-data-recovery-actuator.md
 */

export const DEFAULT_DRAIN_ACK_TIMEOUT_MS       = 15_000;
export const DEFAULT_DRAIN_ACK_POLL_INTERVAL_MS = 250;
export const DEFAULT_CHROMA_READY_TIMEOUT_MS    = 30_000;
export const DEFAULT_CHROMA_READY_POLL_MS       = 500;
export const DEFAULT_SHADOW_BATCH_SIZE          = 500;
export const DEFAULT_SHADOW_DISK_SAFETY_FACTOR  = 1.25;

export const UNVERIFIED_DEFRAG_ATTEMPT_PHASES = Object.freeze([
    'live-parked',
    'shadow-promoted',
    'canonical-validated',
    'parking-deleted',
    'chroma-restarting',
    'post-promotion-unverified',
    'kb-server-refresh-pending'
]);

/**
 * @summary Checks whether a persisted defrag attempt marker requires post-promotion reconciliation.
 * @param {Object|null|undefined} state Parsed defrag state JSON.
 * @returns {Boolean}
 */
export function isUnverifiedDefragAttemptState(state) {
    return Boolean(
        state &&
        typeof state === 'object' &&
        UNVERIFIED_DEFRAG_ATTEMPT_PHASES.includes(state.phase)
    );
}

const PER_ROW_NON_VECTOR_OVERHEAD_BYTES = 2048;
const FLOAT32_EMBEDDING_TOLERANCE       = 1e-3;
const NO_POLL_ERROR                     = Symbol('no-poll-error');
const NOOP_ASYNC                        = async () => {};
const NULL_ASYNC                        = async () => null;

/**
 * @summary Waits for a non-negative delay in milliseconds.
 * @param {Number} ms Delay duration in milliseconds.
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * @summary Reports whether a value is a non-empty string.
 * @param {*} value Candidate value.
 * @returns {Boolean}
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

/**
 * @summary Formats an Error instance or thrown value into a string message.
 * @param {*} error Error object or arbitrary thrown value.
 * @returns {String}
 */
function formatErrorMessage(error) {
    return error?.message ?? String(error);
}

/**
 * @summary Returns a fallback value only when the candidate is strictly `undefined`.
 * @param {*} value Candidate value.
 * @param {*} fallback Default value used when `value === undefined`.
 * @returns {*}
 */
function orDefault(value, fallback) {
    return value === undefined ? fallback : value;
}

/**
 * @summary Validates a finite embedding vector (Array or TypedArray) of optional expected dimension.
 * @param {*} vector Candidate embedding vector.
 * @param {Number|null} [expectedDimension=null] Expected vector length when positive integer.
 * @returns {Boolean}
 */
function isValidVector(vector, expectedDimension = null) {
    const isSequence = Array.isArray(vector) || (ArrayBuffer.isView(vector) && !(vector instanceof DataView));

    if (!isSequence || vector.length === 0) {
        return false;
    }

    if (Number.isInteger(expectedDimension) && expectedDimension > 0 && vector.length !== expectedDimension) {
        return false;
    }

    for (let i = 0; i < vector.length; i++) {
        if (!Number.isFinite(vector[i])) {
            return false;
        }
    }

    return true;
}

/**
 * @summary Streams raw file bytes into an active `crypto.Hash` instance.
 * @param {crypto.Hash} hash Active hash accumulator.
 * @param {String} filePath File to hash.
 * @param {Object} [fsModule=fs] Filesystem seam.
 * @returns {Promise<void>}
 */
async function updateHashWithFile(hash, filePath, fsModule = fs) {
    if (typeof fsModule.createReadStream === 'function') {
        await new Promise((resolve, reject) => {
            const stream = fsModule.createReadStream(filePath);
            stream.on('data', chunk => hash.update(chunk));
            stream.on('error', reject);
            stream.on('end', resolve);
        });
        return;
    }

    const bytes = await fsModule.readFile(filePath);
    hash.update(bytes);
}

/**
 * @summary Builds the canonical failure envelope for a non-restorable or KB-failing bundle meta check.
 * @param {{restorable: Boolean, kbCheck: Object|null}} verdict Evaluated meta integrity verdict.
 * @returns {{ok: Boolean, reason: String, restorable: Boolean, kbIntegrity: Object|null}}
 */
function buildBundleIntegrityFailure({restorable, kbCheck}) {
    return {
        ok         : false,
        reason     : 'bundle-integrity-check-failed',
        restorable,
        kbIntegrity: kbCheck
    };
}

/**
 * @summary Lists sorted KB bundle payload filenames and resolved file paths inside `<bundleRoot>/kb`.
 * @param {String} kbDir Directory holding `.jsonl` / `.jsonl.br` / `.jsonl.gz` payloads.
 * @param {Object} [fsModule=fs] Filesystem seam.
 * @returns {Promise<{payloadNames: String[], payloadFiles: String[]}>}
 */
async function listKbPayloadFiles(kbDir, fsModule = fs) {
    const entries      = await fsModule.readdir(kbDir),
          payloadNames = entries.filter(isBundlePayload).sort(),
          payloadFiles = payloadNames.map(name => path.join(kbDir, name));

    return {payloadNames, payloadFiles};
}

/**
 * @summary Streams parsed non-empty JSONL rows across KB payload files with guaranteed reader cleanup.
 * @param {String[]} payloadFiles Ordered payload file paths to read.
 * @param {Function} onRow Callback `(row, filePath) => *`; returning any defined value aborts all remaining files and returns it.
 * @param {Function|null} [onFileEnd=null] Optional callback invoked after each file's final row before closing its reader.
 * @returns {Promise<*>} Early-abort value returned by `onRow`, or `undefined` when every file completes.
 */
async function forEachKbBundleRow(payloadFiles, onRow, onFileEnd = null) {
    for (const filePath of payloadFiles) {
        const reader = openBundlePayload(filePath);

        try {
            for await (const line of reader) {
                if (!line.trim()) {
                    continue;
                }

                const earlyResult = await onRow(JSON.parse(line), filePath);
                if (earlyResult !== undefined) {
                    return earlyResult;
                }
            }

            if (onFileEnd) {
                await onFileEnd(filePath);
            }
        } finally {
            closeBundlePayload(reader);
        }
    }

    return undefined;
}

/**
 * @summary Polls an async step on a fixed interval until it returns a defined terminal value or the deadline elapses.
 * @param {Function} step Async probe returning a defined terminal value when ready or `undefined` to retry.
 * @param {Function} onTimeout Callback `(lastError) => *` invoked once `clock() - startedAt >= timeoutMs`.
 * @param {Object} timing Timing and sleep seams (`timeoutMs`, `pollIntervalMs`, `clock`, `sleep`).
 * @returns {Promise<*>}
 */
async function pollUntilDeadline(step, onTimeout, {
    timeoutMs,
    pollIntervalMs,
    clock = Date.now,
    sleep = defaultSleep
}) {
    const startedAt = clock();
    let   lastError = NO_POLL_ERROR;

    while (true) {
        try {
            const value = await step();
            if (value !== undefined) {
                return value;
            }
            lastError = NO_POLL_ERROR;
        } catch (error) {
            lastError = error;
        }

        if (clock() - startedAt >= timeoutMs) {
            return onTimeout(lastError);
        }

        await sleep(pollIntervalMs);
    }
}

/**
 * @summary Wraps a status and detail object in the canonical heal-operation outcome envelope.
 * @param {'healed'|'deferred'|'failed'|'unsafe-input'} status Outcome status identifier.
 * @param {Object} detail Structured outcome detail payload.
 * @returns {{status: String, detail: Object}}
 */
function buildOutcome(status, detail) {
    return {status, detail};
}

/**
 * @summary Builds a `failed` outcome envelope while omitting falsy `kbRestartError` keys.
 * @param {Object} options Failure detail fields plus optional `kbRestartError`.
 * @param {String|null} [options.kbRestartError=null] Optional `kb-server` restart error; omitted when falsy.
 * @returns {{status: 'failed', detail: Object}}
 */
function buildFailedOutcome({kbRestartError = null, ...detail}) {
    return buildOutcome('failed', {
        ...detail,
        ...(kbRestartError ? {kbRestartError} : {})
    });
}

/**
 * @summary Verifies bundle survivability, computes a SHA-256 digest over `bundle-meta.json` and `<bundleRoot>/kb`
 * payloads, and streams the KB JSONL payload once to collect expected IDs and one sampled embedding.
 *
 * @param {Object} options
 * @param {String} options.bundleRoot Published backup bundle root directory.
 * @param {Object} options.meta Parsed `bundle-meta.json` object returned by `runBackup()`.
 * @param {Number|null} [options.expectedDimension=null] Expected vector dimension when known.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<Object>} `{ok: true, bundleSha, kbDir, payloadFiles, sourceIds, expectedCount, sampleRow}` or `{ok: false, reason, ...}`.
 */
export async function inspectAndHashKbBundle({
    bundleRoot,
    meta,
    expectedDimension = null,
    fsModule          = fs
} = {}) {
    const fail = (reason, extra = {}) => ({ok: false, reason, ...extra});

    const checkMeta = candidateMeta => {
        const restorable = isBundleRestorable(candidateMeta?.integrity),
              kbCheck    = Array.isArray(candidateMeta?.integrity)
                  ? candidateMeta.integrity.find(entry => entry?.subsystem === 'kb') ?? null
                  : null,
              valid      = (
                  restorable === true &&
                  Boolean(kbCheck) &&
                  kbCheck.status === 'pass' &&
                  Number.isInteger(kbCheck.bundleCount) &&
                  kbCheck.bundleCount > 0 &&
                  kbCheck.bundleCount === kbCheck.sourceCount
              );

        return {valid, restorable, kbCheck};
    };

    let metaCheck = meta !== undefined ? checkMeta(meta) : null;

    if (metaCheck && !metaCheck.valid) {
        return buildBundleIntegrityFailure(metaCheck);
    }

    if (!isNonEmptyString(bundleRoot)) {
        return fail('bundle-root-missing');
    }

    const metaPath = path.join(bundleRoot, 'bundle-meta.json'),
          kbDir    = path.join(bundleRoot, 'kb');

    if (!await fsModule.pathExists(metaPath) || !await fsModule.pathExists(kbDir)) {
        return fail('bundle-kb-files-missing');
    }

    if (!metaCheck) {
        metaCheck = checkMeta(await fsModule.readJson(metaPath));
        if (!metaCheck.valid) {
            return buildBundleIntegrityFailure(metaCheck);
        }
    }

    const {kbCheck}                    = metaCheck,
          {payloadNames, payloadFiles} = await listKbPayloadFiles(kbDir, fsModule);

    if (payloadFiles.length === 0) {
        return fail('bundle-kb-payload-missing');
    }

    const hash = crypto.createHash('sha256');
    hash.update('bundle-meta.json\0');
    await updateHashWithFile(hash, metaPath, fsModule);

    for (let i = 0; i < payloadFiles.length; i++) {
        hash.update(`kb/${payloadNames[i]}\0`);
        await updateHashWithFile(hash, payloadFiles[i], fsModule);
    }

    const bundleSha = hash.digest('hex'),
          sourceIds = [],
          seenIds   = new Set();
    let   sampleRow = null;

    const rowFailure = await forEachKbBundleRow(payloadFiles, row => {
        if (!isNonEmptyString(row?.id)) {
            return fail('bundle-row-missing-id', {bundleSha});
        }

        if (seenIds.has(row.id)) {
            return fail('bundle-duplicate-row-id', {duplicateId: row.id, bundleSha});
        }

        if (!isValidVector(row.embedding, expectedDimension)) {
            return fail('bundle-row-invalid-embedding', {rowId: row.id, bundleSha});
        }

        seenIds.add(row.id);
        sourceIds.push(row.id);

        if (!sampleRow) {
            sampleRow = {
                id       : row.id,
                embedding: Array.from(row.embedding)
            };
        }
    });

    if (rowFailure) {
        return rowFailure;
    }

    if (sourceIds.length !== kbCheck.bundleCount) {
        return fail('bundle-row-count-mismatch', {
            expectedCount: kbCheck.bundleCount,
            observedCount: sourceIds.length,
            bundleSha
        });
    }

    return {
        ok           : true,
        bundleSha,
        kbDir,
        payloadFiles,
        sourceIds,
        expectedCount: sourceIds.length,
        sampleRow
    };
}

/**
 * @summary Streams verified Knowledge Base JSONL bundle rows into a Chroma shadow collection in bounded batches.
 *
 * @param {Object} options
 * @param {String} options.kbDir `<bundleRoot>/kb` directory holding `.jsonl` / `.jsonl.br` / `.jsonl.gz` payloads.
 * @param {Object} options.collection Target Chroma shadow collection handle (`add()`).
 * @param {Number|null} [options.expectedDimension=null] Expected vector dimension when known.
 * @param {Number} [options.batchSize=DEFAULT_SHADOW_BATCH_SIZE] Maximum rows buffered in V8 memory per flush.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<{loadedCount: Number}>}
 */
export async function streamKbBundleIntoCollection({
    kbDir,
    collection,
    expectedDimension = null,
    batchSize         = DEFAULT_SHADOW_BATCH_SIZE,
    fsModule          = fs
} = {}) {
    const {payloadFiles} = await listKbPayloadFiles(kbDir, fsModule);

    let batch       = [],
        loadedCount = 0;

    const flushBatch = async () => {
        if (batch.length === 0) {
            return;
        }

        const current = batch;
        batch = [];

        const addPayload = {
            ids       : current.map(row => row.id),
            embeddings: current.map(row => row.embedding),
            metadatas : current.map(row => row.metadata ?? {})
        };

        if (current.some(row => row.document != null)) {
            addPayload.documents = current.map(row => {
                if (row.document == null) {
                    return '';
                }
                return typeof row.document === 'object' ? JSON.stringify(row.document) : String(row.document);
            });
        }

        await collection.add(addPayload);
        loadedCount += current.length;
    };

    await forEachKbBundleRow(
        payloadFiles,
        async (row, filePath) => {
            if (!isNonEmptyString(row?.id) || !isValidVector(row.embedding, expectedDimension)) {
                throw new Error(`streamKbBundleIntoCollection: invalid row '${row?.id ?? 'unknown'}' in ${filePath}`);
            }

            batch.push({
                id       : row.id,
                embedding: row.embedding,
                metadata : row.metadata ?? {},
                document : row.document ?? null
            });

            if (batch.length >= batchSize) {
                await flushBatch();
            }
        },
        flushBatch
    );

    return {loadedCount};
}

/**
 * @summary Estimates free bytes required on the Chroma volume to build a compacted shadow collection safely.
 *
 * @param {Object} options
 * @param {Number} options.liveCount Live record count to write into the shadow collection.
 * @param {Number} [options.dimension=4096] Embedding vector dimension.
 * @param {Number} [options.liveSegmentBytes=0] On-disk bytes of current KB vector segment directories when readable.
 * @param {Number} [options.hnswOccupancy=0] Current HNSW element occupancy corresponding to `liveSegmentBytes`.
 * @param {Number} [options.safetyFactor=DEFAULT_SHADOW_DISK_SAFETY_FACTOR] Headroom multiplier (>= 1).
 * @returns {Number} Required free bytes.
 */
export function estimateRequiredShadowBytes({
    liveCount,
    dimension        = 4096,
    liveSegmentBytes = 0,
    hnswOccupancy    = 0,
    safetyFactor     = DEFAULT_SHADOW_DISK_SAFETY_FACTOR
} = {}) {
    const safeCount      = Math.max(0, Number(liveCount) || 0),
          safeDim        = Math.max(1, Number(dimension) || 4096),
          safeMultiplier = Number.isFinite(safetyFactor) && safetyFactor >= 1 ? safetyFactor : DEFAULT_SHADOW_DISK_SAFETY_FACTOR,
          rowEstimate    = safeCount * (safeDim * 4 + PER_ROW_NON_VECTOR_OVERHEAD_BYTES),
          scaledSegments = liveSegmentBytes > 0 && hnswOccupancy > 0
              ? Math.ceil(liveSegmentBytes * Math.min(1, safeCount / hnswOccupancy))
              : 0;

    return Math.ceil(Math.max(rowEstimate, scaledSegments) * safeMultiplier);
}

/**
 * @summary Measures on-disk segment bytes and filesystem free space (`statfs`) on the Chroma data volume
 * to verify sufficient headroom for a compacted shadow collection before writing to Chroma.
 *
 * @param {Object} options
 * @param {String} options.dataDir Chroma persist directory mount path.
 * @param {Number} options.liveCount Live record count to write into the shadow collection.
 * @param {Number} [options.dimension=4096] Embedding vector dimension.
 * @param {Number} [options.hnswOccupancy=0] Current HNSW element occupancy.
 * @param {String[]} [options.vectorSegmentIds=[]] Live KB vector segment directory IDs.
 * @param {Object} [options.fsModule=fs.promises] Async filesystem seam exposing `statfs`, `readdir`, and `stat`.
 * @returns {Promise<{ok: Boolean, freeBytes: Number|null, requiredBytes: Number, reason?: String}>}
 */
export async function measureChromaDiskHeadroom({
    dataDir,
    liveCount,
    dimension        = 4096,
    hnswOccupancy    = 0,
    vectorSegmentIds = [],
    fsModule         = fs.promises
} = {}) {
    let liveSegmentBytes = 0;

    if (isNonEmptyString(dataDir) && Array.isArray(vectorSegmentIds)) {
        for (const segmentId of vectorSegmentIds) {
            if (!isNonEmptyString(segmentId)) {
                continue;
            }
            const segmentDir = path.join(dataDir, segmentId);
            try {
                const entries = await fsModule.readdir(segmentDir, {withFileTypes: true});
                for (const entry of entries) {
                    if (entry.isFile()) {
                        const st = await fsModule.stat(path.join(segmentDir, entry.name));
                        liveSegmentBytes += st.size;
                    }
                }
            } catch {
                // Segment directory unreadable or absent; row-based floor still bounds the estimate.
            }
        }
    }

    const requiredBytes = estimateRequiredShadowBytes({
        liveCount,
        dimension,
        liveSegmentBytes,
        hnswOccupancy
    });
    const fail = (reason, freeBytes = null) => ({ok: false, freeBytes, requiredBytes, reason});

    if (!isNonEmptyString(dataDir) || typeof fsModule?.statfs !== 'function') {
        return fail('chroma-statfs-unavailable');
    }

    let freeBytes;
    try {
        const stats = await fsModule.statfs(dataDir);
        freeBytes = Number(BigInt(stats.bavail) * BigInt(stats.bsize));
    } catch (error) {
        return fail(`chroma-statfs-failed: ${formatErrorMessage(error)}`);
    }

    if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes) {
        return fail('insufficient-free-disk-for-shadow', Number.isFinite(freeBytes) ? freeBytes : null);
    }

    return {
        ok: true,
        freeBytes,
        requiredBytes
    };
}

/**
 * @summary Polls `heartbeatFn` at a fixed interval until Chroma answers after a container restart.
 *
 * @param {Object} options
 * @param {Function} options.heartbeatFn `async () => *` Chroma heartbeat call.
 * @param {Number} [options.timeoutMs=DEFAULT_CHROMA_READY_TIMEOUT_MS] Maximum wait window in milliseconds.
 * @param {Number} [options.pollIntervalMs=DEFAULT_CHROMA_READY_POLL_MS] Constant poll interval in milliseconds.
 * @param {Function} [options.clock=Date.now] Clock seam.
 * @param {Function} [options.sleep=defaultSleep] Sleep seam.
 * @returns {Promise<void>}
 */
export async function waitForChromaHeartbeat({
    heartbeatFn,
    timeoutMs      = DEFAULT_CHROMA_READY_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_CHROMA_READY_POLL_MS,
    clock          = Date.now,
    sleep          = defaultSleep
} = {}) {
    await pollUntilDeadline(
        async () => {
            await heartbeatFn();
            return true;
        },
        lastError => {
            const resolved = lastError === NO_POLL_ERROR ? null : lastError;
            throw new Error(
                `Chroma did not become ready within ${timeoutMs}ms after restart: ${formatErrorMessage(resolved)}`
            );
        },
        {timeoutMs, pollIntervalMs, clock, sleep}
    );
}

/**
 * @summary Re-validates the canonical Knowledge Base collection after a Chroma restart against the bundle's
 * expected row count, complete ID set, and sampled vector.
 *
 * @param {Object} options
 * @param {Object|null} options.collection Canonical Chroma collection handle (or `null` when missing after restart).
 * @param {String[]} options.expectedIds Full ID list recorded from the verified bundle.
 * @param {{id: String, embedding: Number[]}|null} options.sampleRow Sampled bundle record for vector verification.
 * @param {Function} options.listIdsFn `async ({collection}) => String[]` ID pager.
 * @returns {Promise<Object>} Validation verdict `{valid, reason, expectedCount, observedCount, extraIds, missingIdCount, extraIdCount, sampleValid}`.
 */
export async function validateCanonicalCollectionAgainstBundle({
    collection,
    expectedIds = [],
    sampleRow   = null,
    listIdsFn
} = {}) {
    const expectedCount = expectedIds.length;

    if (!collection) {
        return {
            valid         : false,
            reason        : 'post-restart-collection-missing',
            expectedCount,
            observedCount : 0,
            extraIds      : [],
            missingIdCount: expectedCount,
            extraIdCount  : 0,
            sampleValid   : false
        };
    }

    const observedCount = await collection.count(),
          observedIds   = observedCount > 0 ? await listIdsFn({collection}) : [],
          expectedSet   = new Set(expectedIds),
          observedSet   = new Set(observedIds),
          extraIds      = [];
    let missingCount = 0;

    for (const id of expectedSet) {
        if (!observedSet.has(id)) {
            missingCount++;
        }
    }

    for (const id of observedSet) {
        if (!expectedSet.has(id)) {
            extraIds.push(id);
        }
    }

    let sampleValid = expectedCount === 0 || sampleRow === null;

    if (!sampleValid && observedSet.has(sampleRow.id)) {
        const sample    = await collection.get({ids: [sampleRow.id], include: ['embeddings']}),
              sampleIdx = Array.isArray(sample?.ids) ? sample.ids.indexOf(sampleRow.id) : -1,
              observed  = sampleIdx >= 0 ? sample?.embeddings?.[sampleIdx] : null;

        if (isValidVector(observed, sampleRow.embedding.length)) {
            sampleValid = true;
            for (let i = 0; i < sampleRow.embedding.length; i++) {
                if (Math.abs(observed[i] - sampleRow.embedding[i]) > FLOAT32_EMBEDDING_TOLERANCE) {
                    sampleValid = false;
                    break;
                }
            }
        }
    }

    const valid =
        observedCount === expectedCount &&
        observedIds.length === expectedCount &&
        observedSet.size === expectedSet.size &&
        missingCount === 0 &&
        extraIds.length === 0 &&
        sampleValid;

    const reason = valid
        ? null
        : (observedCount !== expectedCount
            ? 'post-restart-count-mismatch'
            : (missingCount > 0 || extraIds.length > 0 || observedSet.size !== expectedSet.size
                ? 'post-restart-id-set-mismatch'
                : 'post-restart-sample-embedding-mismatch'));

    return {
        valid,
        reason,
        expectedCount,
        observedCount,
        extraIds,
        missingIdCount: missingCount,
        extraIdCount  : extraIds.length,
        sampleValid
    };
}

/**
 * @summary Polls `probeKbWriteGate` until `kb-server` acknowledges the active `leaseId` with zero in-flight writes.
 *
 * @param {Object} options
 * @param {String} options.leaseId Active heavy-maintenance `leaseId`.
 * @param {Function} options.probeKbWriteGate `async () => ({gate, leaseId, inFlightWrites})`.
 * @param {Number} [options.timeoutMs=DEFAULT_DRAIN_ACK_TIMEOUT_MS] Maximum wait window in milliseconds.
 * @param {Number} [options.pollIntervalMs=DEFAULT_DRAIN_ACK_POLL_INTERVAL_MS] Constant poll interval in milliseconds.
 * @param {Function} [options.clock=Date.now] Clock seam.
 * @param {Function} [options.sleep=defaultSleep] Delay seam.
 * @returns {Promise<{acknowledged: Boolean, writeGate: Object|null, lastProbeError: String|null}>}
 */
export async function waitForKbWriteDrainAck({
    leaseId,
    probeKbWriteGate,
    timeoutMs      = DEFAULT_DRAIN_ACK_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_DRAIN_ACK_POLL_INTERVAL_MS,
    clock          = Date.now,
    sleep          = defaultSleep
} = {}) {
    let lastGate = null;

    return pollUntilDeadline(
        async () => {
            const writeGate = await probeKbWriteGate();
            lastGate = writeGate ?? null;

            if (
                writeGate?.gate === 'closed' &&
                writeGate?.leaseId === leaseId &&
                writeGate?.inFlightWrites === 0
            ) {
                return {acknowledged: true, writeGate, lastProbeError: null};
            }
        },
        lastError => ({
            acknowledged  : false,
            writeGate     : lastGate,
            lastProbeError: lastError === NO_POLL_ERROR ? null : formatErrorMessage(lastError)
        }),
        {timeoutMs, pollIntervalMs, clock, sleep}
    );
}

/**
 * @summary Creates the `healOperations.defrag` actuator operation consumed by `dispatchHeal`.
 *
 * All storage, lease, backup, lifecycle-restart, durable-state, and healthcheck collaborators are injected so the
 * state machine is deterministically unit-testable with zero live-service side effects. Once `promoteShadow`
 * mutates the canonical collection, every exit path refreshes `kb-server` inside the writer fence, preserves
 * `{bundleSha, bundleRoot, failedStep}` on failure, and keeps the durable attempt marker on disk until
 * post-restart validation (or bundle restore) and `kb-server` refresh both succeed. A later lease cannot
 * account for intervening writes. On a nonempty or indeterminate mismatch, retain both versions.
 *
 * @param {Object} collaborators
 * @param {Function} collaborators.getExpectedCollection Returns the canonical Knowledge Base collection name.
 * @param {Function} collaborators.readDeadElements Returns `{observation, gcDefragThreshold}` at operation start.
 * @param {Function} collaborators.withWriterFence Acquires the `kbWriteExclusive` heavy-maintenance lease around `task({lease})`.
 * @param {Function} collaborators.probeKbWriteGate Probes `kb-server` healthcheck `writeGate` block.
 * @param {Function} collaborators.writeBackupBundle Captures a fresh backup bundle (`{bundleRoot, meta}`).
 * @param {Function} [collaborators.inspectBundle=inspectAndHashKbBundle] Verifies survivability and extracts `{bundleSha, kbDir, sourceIds, sampleRow}`.
 * @param {Function} collaborators.checkFreeDisk Verifies guest disk headroom (`{ok, freeBytes, requiredBytes}`) before shadow creation.
 * @param {Function} collaborators.promoteShadow Streams bundle rows into a shadow collection and promotes it to canonical.
 * @param {Function} collaborators.restartService Restarts a compose service (`'chroma'` / `'kb-server'`) via `applyLifecycle`.
 * @param {Function} [collaborators.waitForChromaReady=async()=>{}] Awaits Chroma readiness after `chroma` restart.
 * @param {Function} collaborators.revalidateCanonical Validates post-restart count, ID set, and sampled vector against the bundle.
 * @param {Function} collaborators.restoreFromBundle Restores canonical KB collection from `<bundleRoot>/kb` on post-restart mismatch.
 * @param {Function} [collaborators.readAttemptState=async()=>null] Reads persisted defrag attempt state when present.
 * @param {Function} [collaborators.writeAttemptState=async()=>{}] Persists durable post-promotion attempt state.
 * @param {Function} [collaborators.clearAttemptState=async()=>{}] Clears durable attempt state after verified completion.
 * @param {Function} [collaborators.discardAbortedShadow=async()=>{}] Deletes the shadow an earlier attempt's marker still names.
 * @param {Number} [collaborators.drainTimeoutMs=DEFAULT_DRAIN_ACK_TIMEOUT_MS] Maximum wait for `kb-server` drain acknowledgement.
 * @param {Number} [collaborators.drainPollIntervalMs=DEFAULT_DRAIN_ACK_POLL_INTERVAL_MS] Poll interval for `kb-server` drain check.
 * @param {Function} [collaborators.clock=Date.now] Clock seam.
 * @param {Function} [collaborators.sleep=defaultSleep] Sleep seam.
 * @returns {Function} `async ({collection, evidence, now}) => Promise<{status: String, detail: Object}>`
 */
export function createDefragHealOperation({
    getExpectedCollection,
    drainTimeoutMs      = DEFAULT_DRAIN_ACK_TIMEOUT_MS,
    drainPollIntervalMs = DEFAULT_DRAIN_ACK_POLL_INTERVAL_MS,
    ...options
} = {}) {
    const fns = {
        getExpectedCollection,
        readDeadElements    : options.readDeadElements,
        withWriterFence     : options.withWriterFence,
        probeKbWriteGate    : options.probeKbWriteGate,
        writeBackupBundle   : options.writeBackupBundle,
        inspectBundle       : orDefault(options.inspectBundle, inspectAndHashKbBundle),
        checkFreeDisk       : options.checkFreeDisk,
        promoteShadow       : options.promoteShadow,
        restartService      : options.restartService,
        waitForChromaReady  : orDefault(options.waitForChromaReady, NOOP_ASYNC),
        revalidateCanonical : options.revalidateCanonical,
        restoreFromBundle   : options.restoreFromBundle,
        readAttemptState    : orDefault(options.readAttemptState, NULL_ASYNC),
        writeAttemptState   : orDefault(options.writeAttemptState, NOOP_ASYNC),
        clearAttemptState   : orDefault(options.clearAttemptState, NOOP_ASYNC),
        discardAbortedShadow: orDefault(options.discardAbortedShadow, NOOP_ASYNC),
        clock               : orDefault(options.clock, Date.now),
        sleep               : orDefault(options.sleep, defaultSleep)
    };

    for (const [name, value] of Object.entries(fns)) {
        if (typeof value !== 'function') {
            throw new TypeError(`createDefragHealOperation: ${name} must be a function`);
        }
    }

    const refreshKbServerSafely = async () => {
        try {
            await fns.restartService('kb-server');
            return {kbServerRestarted: true, kbRestartError: null};
        } catch (kbError) {
            return {
                kbServerRestarted: false,
                kbRestartError   : formatErrorMessage(kbError)
            };
        }
    };

    const readAttemptStateSafely = async () => {
        try {
            return await fns.readAttemptState();
        } catch {
            return null;
        }
    };

    const withDrainedWriterFence = task => fns.withWriterFence(async ({lease} = {}) => {
        const leaseId = isNonEmptyString(lease?.leaseId) ? lease.leaseId : null;

        if (!leaseId) {
            return buildOutcome('deferred', {reason: 'writer-fence-missing-lease-id'});
        }

        const drainAck = await waitForKbWriteDrainAck({
            leaseId,
            probeKbWriteGate: fns.probeKbWriteGate,
            timeoutMs       : drainTimeoutMs,
            pollIntervalMs  : drainPollIntervalMs,
            clock           : fns.clock,
            sleep           : fns.sleep
        });

        if (!drainAck.acknowledged) {
            return buildOutcome('deferred', {
                reason        : 'kb-write-drain-unacknowledged',
                leaseId,
                timeoutMs     : drainTimeoutMs,
                lastWriteGate : drainAck.writeGate,
                lastProbeError: drainAck.lastProbeError
            });
        }

        return task();
    });

    return async function defragHealOperation({collection, now} = {}) {
        const expectedCollection = fns.getExpectedCollection();

        if (!isNonEmptyString(expectedCollection) || typeof collection !== 'string' || collection !== expectedCollection) {
            return buildOutcome('unsafe-input', {
                reason            : 'unsupported-defrag-target',
                collection        : collection ?? null,
                expectedCollection: expectedCollection ?? null
            });
        }

        /**
         * @summary Persists best-effort durable defrag attempt state, swallowing write failures.
         * @param {Object} options State fields (`bundleRoot`, `bundleInfo`, `phase`, `failedStep`, optional `baseState`/`expectedDimension`/extras).
         * @returns {Promise<void>}
         */
        const persistAttemptState = async ({
            baseState         = null,
            bundleRoot,
            bundleInfo,
            expectedDimension = null,
            phase,
            failedStep,
            ...extra
        }) => {
            try {
                await fns.writeAttemptState({
                    ...(baseState ?? {}),
                    targetName       : 'knowledge-base',
                    collectionName   : expectedCollection,
                    bundleRoot,
                    bundleSha        : bundleInfo.bundleSha,
                    expectedCount    : bundleInfo.expectedCount,
                    expectedDimension: expectedDimension ?? null,
                    phase,
                    failedStep,
                    ...extra
                });
            } catch {
                // Best-effort durable state write; structured failed outcome still carries bundleSha/bundleRoot.
            }
        };

        const completePostPromotionVerification = async ({
            bundleRoot,
            bundleInfo,
            expectedDimension,
            initialPhase,
            reconciledInterruptedAttempt = false,
            priorFailedStep              = null,
            observationBefore            = null,
            promotion                    = null
        }) => {
            const promotionFields = {
                shadowName    : promotion?.shadowName ?? null,
                parkingName   : promotion?.parkingName ?? null,
                parkingDeleted: promotion?.parkingDeleted ?? null
            };

            const persistUnverifiedState = (phase, failedStep, lastError = null) => persistAttemptState({
                bundleRoot,
                bundleInfo,
                expectedDimension,
                phase,
                failedStep,
                ...promotionFields,
                ...(lastError ? {lastError} : {})
            });

            const baseDetail = {
                collection: expectedCollection,
                bundleSha : bundleInfo.bundleSha,
                bundleRoot,
                ...(reconciledInterruptedAttempt
                    ? {reconciledInterruptedAttempt: true, resumedFromPhase: initialPhase}
                    : {})
            };

            if (initialPhase !== 'kb-server-refresh-pending') {
                const needsChromaRestart = (
                    !reconciledInterruptedAttempt ||
                    ['shadow-promoted', 'canonical-validated', 'parking-deleted'].includes(initialPhase) ||
                    priorFailedStep === 'chroma-restart'
                );

                let currentStep = 'chroma-restart',
                    validation  = null;

                try {
                    if (needsChromaRestart) {
                        await persistUnverifiedState('chroma-restarting', null);
                        await fns.restartService('chroma');
                    }

                    currentStep = 'chroma-readiness';
                    await fns.waitForChromaReady();

                    currentStep = 'post-restart-revalidation';
                    validation = await fns.revalidateCanonical({
                        collectionName: expectedCollection,
                        expectedIds   : bundleInfo.sourceIds,
                        sampleRow     : bundleInfo.sampleRow
                    });
                } catch (stepError) {
                    const errorMsg = formatErrorMessage(stepError);
                    await persistUnverifiedState('post-promotion-unverified', currentStep, errorMsg);
                    const {kbServerRestarted, kbRestartError} = await refreshKbServerSafely();

                    return buildFailedOutcome({
                        ...baseDetail,
                        reason              : `${currentStep}-failed`,
                        failedStep          : currentStep,
                        error               : errorMsg,
                        expectedCount       : bundleInfo.expectedCount,
                        postRestartValidated: false,
                        kbServerRestarted,
                        kbRestartError
                    });
                }

                if (!validation?.valid) {
                    const mismatch = {
                        ...baseDetail,
                        expectedCount : validation?.expectedCount ?? bundleInfo.expectedCount,
                        observedCount : validation?.observedCount ?? null,
                        missingIdCount: validation?.missingIdCount ?? null,
                        extraIdCount  : validation?.extraIdCount ?? null,
                        sampleValid   : validation?.sampleValid ?? false
                    };

                    if (reconciledInterruptedAttempt && validation?.observedCount !== 0) {
                        // Only a restart in this attempt needs a cache refresh. Rechecking an unchanged
                        // conflict on each sweep must not repeatedly restart the KB server.
                        return buildFailedOutcome({
                            ...mismatch,
                            reason          : 'reconcile-collection-conflict',
                            validationReason: validation?.reason ?? null,
                            failedStep      : 'post-restart-validation',
                            restored        : false,
                            ...(needsChromaRestart ? await refreshKbServerSafely() : {kbServerRestarted: false})
                        });
                    }

                    let restored     = false,
                        restoreError = null;

                    try {
                        await fns.restoreFromBundle({
                            bundleRoot,
                            kbDir      : bundleInfo.kbDir,
                            expectedIds: bundleInfo.sourceIds,
                            extraIds   : validation?.extraIds ?? []
                        });
                        restored = true;
                    } catch (error) {
                        restoreError = formatErrorMessage(error);
                    }

                    const {kbServerRestarted, kbRestartError} = await refreshKbServerSafely(),
                          failedStep                          = !restored
                              ? 'bundle-restore'
                              : (!kbServerRestarted ? 'kb-server-restart' : 'post-restart-validation'),
                          combinedRestoreError                = [
                              restoreError,
                              kbRestartError ? `kb-server restart failed: ${kbRestartError}` : null
                          ].filter(Boolean).join('; ') || null;

                    if (restored && kbServerRestarted) {
                        await fns.clearAttemptState();
                    } else {
                        await persistUnverifiedState(
                            restored ? 'kb-server-refresh-pending' : 'post-promotion-unverified',
                            failedStep,
                            combinedRestoreError
                        );
                    }

                    return buildFailedOutcome({
                        ...mismatch,
                        reason: validation?.reason || 'post-restart-validation-mismatch',
                        failedStep,
                        restored,
                        kbServerRestarted,
                        ...(combinedRestoreError ? {restoreError: combinedRestoreError} : {})
                    });
                }
            }

            const {kbServerRestarted, kbRestartError} = await refreshKbServerSafely();

            if (!kbServerRestarted) {
                await persistUnverifiedState('kb-server-refresh-pending', 'kb-server-restart', kbRestartError);
                return buildFailedOutcome({
                    ...baseDetail,
                    reason              : 'kb-server-restart-failed',
                    failedStep          : 'kb-server-restart',
                    error               : kbRestartError,
                    expectedCount       : bundleInfo.expectedCount,
                    observedCount       : bundleInfo.expectedCount,
                    postRestartValidated: true,
                    kbServerRestarted   : false
                });
            }

            await fns.clearAttemptState();

            return buildOutcome('healed', {
                ...baseDetail,
                expectedCount      : bundleInfo.expectedCount,
                observedCount      : bundleInfo.expectedCount,
                deadFractionBefore : observationBefore?.deadFraction ?? null,
                hnswOccupancyBefore: observationBefore?.hnswOccupancy ?? null,
                liveCountBefore    : observationBefore?.liveCount ?? null,
                ...promotionFields
            });
        };

        const initialAttemptState = await readAttemptStateSafely();

        if (isUnverifiedDefragAttemptState(initialAttemptState)) {
            return withDrainedWriterFence(async () => {
                const priorAttempt = await readAttemptStateSafely();
                if (!isUnverifiedDefragAttemptState(priorAttempt)) {
                    return buildOutcome('deferred', {reason: 'prior-attempt-already-reconciled'});
                }

                const bundleInfo = await fns.inspectBundle({
                    bundleRoot       : priorAttempt.bundleRoot,
                    expectedDimension: priorAttempt.expectedDimension ?? null
                });

                if (!bundleInfo?.ok || (priorAttempt.bundleSha && bundleInfo.bundleSha !== priorAttempt.bundleSha)) {
                    const {kbServerRestarted, kbRestartError} = await refreshKbServerSafely();
                    return buildFailedOutcome({
                        reason                      : bundleInfo?.ok ? 'reconcile-bundle-sha-mismatch' : (bundleInfo?.reason || 'reconcile-bundle-unavailable'),
                        failedStep                  : 'reconcile-bundle',
                        collection                  : expectedCollection,
                        bundleRoot                  : priorAttempt.bundleRoot ?? null,
                        bundleSha                   : priorAttempt.bundleSha ?? bundleInfo?.bundleSha ?? null,
                        observedBundleSha           : bundleInfo?.bundleSha ?? null,
                        postRestartValidated        : false,
                        kbServerRestarted,
                        reconciledInterruptedAttempt: true,
                        resumedFromPhase            : priorAttempt.phase,
                        kbRestartError
                    });
                }

                return completePostPromotionVerification({
                    bundleRoot                  : priorAttempt.bundleRoot,
                    bundleInfo,
                    expectedDimension           : priorAttempt.expectedDimension ?? null,
                    initialPhase                : priorAttempt.phase,
                    reconciledInterruptedAttempt: true,
                    priorFailedStep             : priorAttempt.failedStep ?? null,
                    promotion                   : priorAttempt
                });
            });
        }

        const {observation, gcDefragThreshold} = await fns.readDeadElements();

        if (!Number.isFinite(gcDefragThreshold) || gcDefragThreshold <= 0 || gcDefragThreshold >= 1) {
            return buildOutcome('unsafe-input', {
                reason           : 'invalid-defrag-threshold',
                gcDefragThreshold: gcDefragThreshold ?? null
            });
        }

        if (!observation || observation.status !== 'ok') {
            return buildOutcome('deferred', {
                reason           : 'dead-element-observation-unavailable',
                observationStatus: observation?.status ?? 'missing',
                observationReason: observation?.reason ?? null
            });
        }

        if (!Number.isSafeInteger(observation.liveCount) || observation.liveCount <= 0) {
            return buildOutcome('deferred', {
                reason   : 'empty-live-collection',
                liveCount: observation.liveCount ?? null
            });
        }

        if (!Number.isFinite(observation.deadFraction) || observation.deadFraction <= gcDefragThreshold) {
            return buildOutcome('deferred', {
                reason       : 'below-defrag-threshold',
                deadFraction : observation.deadFraction ?? null,
                gcDefragThreshold,
                liveCount    : observation.liveCount,
                hnswOccupancy: observation.hnswOccupancy ?? null
            });
        }

        return withDrainedWriterFence(async () => {
            await fns.discardAbortedShadow();

            const backupResult = await fns.writeBackupBundle(),
                  bundleInfo   = await fns.inspectBundle({
                      bundleRoot       : backupResult?.bundleRoot,
                      meta             : backupResult?.meta,
                      expectedDimension: observation.dimension ?? null
                  });

            if (!bundleInfo?.ok) {
                return buildFailedOutcome({
                    reason     : bundleInfo?.reason || 'bundle-integrity-check-failed',
                    failedStep : 'bundle-integrity',
                    bundleRoot : backupResult?.bundleRoot ?? null,
                    bundleSha  : bundleInfo?.bundleSha ?? null,
                    restorable : bundleInfo?.restorable ?? null,
                    kbIntegrity: bundleInfo?.kbIntegrity ?? null
                });
            }

            const diskPreflight = await fns.checkFreeDisk({
                liveCount       : bundleInfo.expectedCount,
                dimension       : observation.dimension ?? 4096,
                hnswOccupancy   : observation.hnswOccupancy ?? 0,
                vectorSegmentIds: observation.vectorSegmentIds ?? []
            });

            if (!diskPreflight?.ok) {
                return buildOutcome('deferred', {
                    reason       : diskPreflight?.reason || 'insufficient-free-disk-for-shadow',
                    freeBytes    : diskPreflight?.freeBytes ?? null,
                    requiredBytes: diskPreflight?.requiredBytes ?? null,
                    bundleSha    : bundleInfo.bundleSha,
                    bundleRoot   : backupResult.bundleRoot
                });
            }

            let promotion;
            try {
                promotion = await fns.promoteShadow({
                    collectionName   : expectedCollection,
                    bundleRoot       : backupResult.bundleRoot,
                    kbDir            : bundleInfo.kbDir,
                    sourceIds        : bundleInfo.sourceIds,
                    bundleSha        : bundleInfo.bundleSha,
                    expectedDimension: observation.dimension ?? null,
                    now              : Number.isFinite(now) ? now : fns.clock()
                });
            } catch (promoError) {
                const errorMsg               = formatErrorMessage(promoError),
                      stateAfterPromoFailure = await readAttemptStateSafely(),
                      afterRename            = isUnverifiedDefragAttemptState(stateAfterPromoFailure);

                let kbServerRestarted = false,
                    kbRestartError    = null;

                if (afterRename) {
                    await persistAttemptState({
                        baseState        : stateAfterPromoFailure,
                        bundleRoot       : backupResult.bundleRoot,
                        bundleInfo,
                        expectedDimension: observation.dimension ?? null,
                        phase            : 'post-promotion-unverified',
                        failedStep       : 'shadow-promotion',
                        lastError        : errorMsg
                    });
                    ({kbServerRestarted, kbRestartError} = await refreshKbServerSafely());
                } else if (!stateAfterPromoFailure) {
                    // A marker that can still be read names a shadow Chroma refused to delete: the next run needs it.
                    await fns.clearAttemptState();
                }

                return buildFailedOutcome({
                    reason              : afterRename ? 'shadow-promotion-failed-after-rename' : 'shadow-promotion-failed',
                    failedStep          : 'shadow-promotion',
                    error               : errorMsg,
                    collection          : expectedCollection,
                    expectedCount       : bundleInfo.expectedCount,
                    bundleSha           : bundleInfo.bundleSha,
                    bundleRoot          : backupResult.bundleRoot,
                    postRestartValidated: false,
                    kbServerRestarted,
                    kbRestartError
                });
            }

            return completePostPromotionVerification({
                bundleRoot       : backupResult.bundleRoot,
                bundleInfo,
                expectedDimension: observation.dimension ?? null,
                initialPhase     : 'parking-deleted',
                observationBefore: observation,
                promotion
            });
        });
    };
}
