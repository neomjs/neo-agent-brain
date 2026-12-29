import {program}      from 'commander';
import {ChromaClient} from 'chromadb';
import {execFile}     from 'child_process';
import fs             from 'fs-extra';
import os             from 'os';
import path           from 'path';
import {promisify}    from 'util';
import Neo            from 'neo.mjs/src/Neo.mjs';
import AiConfig       from '../../config.mjs';
import kbConfig       from '../../mcp/server/knowledge-base/config.mjs';
import mcConfig       from '../../mcp/server/memory-core/config.mjs';
import {
    createDynamicTextEmbeddingFunction,
    registerNeoChromaEmbeddingFunctions
} from '../../services/shared/vector/chromaClientPrimitives.mjs';
import {isEntryModule}         from '../../services/shared/isEntryModule.mjs';
import {isReconstructableTurn} from '../../services/memory-core/helpers/turnDocumentText.mjs';

/**
 * @summary Whether a row carries the text a re-embed re-drives from: a non-empty stored document, or a turn
 * stored without one whose split fields can rebuild it.
 * @param {*} document The stored Chroma document (`null` when absent).
 * @param {Object|null} metadata The row's metadata.
 * @returns {Boolean}
 */
function hasSourceText(document, metadata) {
    return (typeof document === 'string' && document.length > 0) || isReconstructableTurn(metadata);
}

/**
 * @summary On-demand Chroma integrity diagnostic for unified-store SQLite and API read paths.
 *
 * This script is intentionally outside KB/MC healthcheck hot paths. It copies
 * `chroma.sqlite3` to a temporary snapshot before running SQLite integrity pragmas,
 * then performs read-only Chroma API probes against the configured collections.
 * It never runs `REINDEX`, `VACUUM`, delete/recreate, or live-store repair.
 *
 * Usage:
 *   node ai/scripts/maintenance/checkChromaIntegrity.mjs
 *   node ai/scripts/maintenance/checkChromaIntegrity.mjs --skip-api
 *   node ai/scripts/maintenance/checkChromaIntegrity.mjs --sqlite /path/to/chroma.sqlite3 --json
 *
 * @module ai.scripts.maintenance.checkChromaIntegrity
 * @see learn/agentos/decisions/0017-chroma-single-flat-unified-store.md
 * @see learn/agentos/tooling/RestorationRunbook.md
 */

const execFileAsync = promisify(execFile);
void Neo;

export const DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE = 5;
export const DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE                = 5;

const METADATA_SEGMENT_SCOPE    = 'METADATA',
      VECTOR_SEGMENT_SCOPE      = 'VECTOR',
      CHROMA_QUEUE_TOPIC_PREFIX = 'persistent://default/default/',
      CHROMA_QUEUE_OP_ADD       = 0,
      CHROMA_QUEUE_OP_UPDATE    = 1,
      CHROMA_QUEUE_OP_UPSERT    = 2,
      CHROMA_QUEUE_OP_DELETE    = 3;

registerNeoChromaEmbeddingFunctions({
    dummyEmbeddingFunction: AiConfig.dummyEmbeddingFunction
});

/**
 * @param {String} output
 * @returns {{ok: Boolean, output: String}}
 */
export function classifySqliteCheck(output) {
    const normalized = String(output || '').trim();

    return {
        ok    : normalized === 'ok',
        output: normalized
    }
}

/**
 * @param {Object} options
 * @param {String} [options.sqlitePath]
 * @param {Object} [options.memoryCoreConfig=mcConfig]
 * @returns {String}
 */
export function resolveSqlitePath({sqlitePath, memoryCoreConfig = mcConfig} = {}) {
    if (sqlitePath) {
        return path.resolve(sqlitePath)
    }

    return path.join(memoryCoreConfig.engines.chroma.dataDir, 'chroma.sqlite3')
}

/**
 * @param {Object} options
 * @param {Object} [options.knowledgeBaseConfig=kbConfig]
 * @param {Object} [options.memoryCoreConfig=mcConfig]
 * @returns {String[]}
 */
export function resolveCollectionNames({
    knowledgeBaseConfig = kbConfig,
    memoryCoreConfig    = mcConfig
} = {}) {
    return [
        knowledgeBaseConfig.collectionName,
        memoryCoreConfig.collections.memory,
        memoryCoreConfig.collections.session,
        memoryCoreConfig.collections.graph
    ].filter(Boolean)
}

/**
 * @param {Object[]} collectionResults
 * @returns {Number}
 */
export function countFailedApiSteps(collectionResults = []) {
    return collectionResults.reduce((count, collection) => {
        return count + (collection.steps || []).filter(step => step.ok === false).length
    }, 0)
}

/**
 * @summary Counts vector-coverage rows which found metadata/vector drift or missing vector metadata.
 * @param {Object[]} coverageResults
 * @returns {Number}
 */
export function countFailedCoverageRows(coverageResults = []) {
    return coverageResults.filter(row => row.ok === false).length
}

/**
 * @param {Object} options
 * @param {String} options.sourcePath
 * @param {Object} [options.fsModule=fs]
 * @param {String} [options.tmpRoot=os.tmpdir()]
 * @returns {Promise<{snapshotPath: String, tmpDir: String}>}
 */
export async function copySqliteSnapshot({
    sourcePath,
    fsModule = fs,
    tmpRoot  = os.tmpdir()
} = {}) {
    if (!await fsModule.pathExists(sourcePath)) {
        throw new Error(`Chroma SQLite file not found: ${sourcePath}`)
    }

    const tmpDir       = await fsModule.mkdtemp(path.join(tmpRoot, 'neo-chroma-integrity-')),
          snapshotPath = path.join(tmpDir, 'chroma.sqlite3');

    await fsModule.copy(sourcePath, snapshotPath);

    return {snapshotPath, tmpDir}
}

/**
 * @param {Object} options
 * @param {String} options.snapshotPath
 * @param {String} options.pragma
 * @param {Function} [options.execFn=execFileAsync]
 * @returns {Promise<Object>}
 */
export async function runSqlitePragma({
    snapshotPath,
    pragma,
    execFn = execFileAsync
} = {}) {
    try {
        const {stdout} = await execFn('sqlite3', [snapshotPath, `pragma ${pragma};`], {
            maxBuffer: 64 * 1024 * 1024
        });

        return classifySqliteCheck(stdout)
    } catch (error) {
        return {
            ok    : false,
            output: '',
            error : error.message
        }
    }
}

/**
 * @param {String} label
 * @param {Function} fn
 * @returns {Promise<Object>}
 */
async function runStep(label, fn) {
    try {
        return {
            label,
            ok   : true,
            value: await fn()
        }
    } catch (error) {
        return {
            label,
            ok   : false,
            error: error.message
        }
    }
}

/**
 * @param {*} value
 * @returns {Number}
 */
export function normalizeExportabilitySampleSize(value) {
    const parsed = Number(value);

    if (!Number.isFinite(parsed) || parsed < 1) {
        return DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE
    }

    return Math.floor(parsed)
}

/**
 * @summary Normalizes the bounded sample size for metadata/vector coverage drift previews.
 * @param {*} value
 * @returns {Number}
 */
export function normalizeVectorCoverageSampleSize(value) {
    const parsed = Number(value);

    if (!Number.isFinite(parsed) || parsed < 1) {
        return DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE
    }

    return Math.floor(parsed)
}

/**
 * @summary Parses sqlite3's JSON projection into a stable array.
 * @param {String} stdout
 * @returns {Object[]}
 */
export function parseSqliteJsonRows(stdout) {
    const trimmed = String(stdout || '').trim();

    if (!trimmed) {
        return []
    }

    return JSON.parse(trimmed)
}

/**
 * @summary Checks a writable local store against the current endpoint before copying and
 * again before KB cleanup. A physical clone can match. Callers still need an owned store
 * and quiescent writers throughout maintenance.
 * @param {Object} options
 * @param {String} options.dbPath Local Chroma persist directory.
 * @param {Object} options.client Client for the intended endpoint.
 * @param {String[]} options.collectionNames Collections selected for this run.
 * @param {Object} [options.embeddingFunction] Raw-vector client adapter.
 * @param {Object} [options.previous] Pre-copy observation when checking the promoted registry.
 * @param {Set<String>} [options.liveSegmentIds] Whole-store keep-set about to be used for cleanup.
 * @returns {Promise<Object>} File identity and sibling segments that must survive the rewrite.
 */
export async function inspectDefragStore({dbPath, client, collectionNames, embeddingFunction, previous, liveSegmentIds}) {
    if (!dbPath || !collectionNames.length) throw new Error('Defrag needs a local store and at least one target collection.');

    const snapshotPath = path.join(dbPath, 'chroma.sqlite3'),
          dir          = await fs.lstat(dbPath),
          file         = await fs.lstat(snapshotPath, {bigint: true});

    if (!dir.isDirectory() || !file.isFile() || !file.size || file.nlink !== 1n) {
        throw new Error('Defrag needs a local Chroma directory and a regular, unshared SQLite registry.');
    }

    if (previous && (previous.dev !== file.dev || previous.ino !== file.ino)) {
        throw new Error('Defrag registry file changed during the rewrite.');
    }

    await fs.access(dbPath, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    await fs.access(snapshotPath, fs.constants.R_OK | fs.constants.W_OK);

    const rows    = await readCollectionSegmentRows({snapshotPath}),
          targets = new Set();

    for (const name of collectionNames) {
        const {id}    = await client.getCollection({name, embeddingFunction}),
              matches = rows.filter(row => row.collectionId === id && row.collectionName === name);

        if (!id || matches.length !== 1) {
            throw new Error(`Defrag registry does not match the endpoint for '${name}'.`);
        }
        targets.add(id);
    }

    const siblings = new Set();
    for (const row of rows) {
        for (const segment of [row.metadataSegmentId, row.vectorSegmentId]) {
            if (!segment) throw new Error('Incomplete collection in defrag registry.');
            if (previous && !liveSegmentIds.has(segment)) throw new Error('Incomplete live segment set.');
            if (!targets.has(row.collectionId)) siblings.add(segment);
        }
    }

    if (previous && [...previous.siblings].some(segment => !siblings.has(segment))) {
        throw new Error('Defrag registry lost sibling segments.');
    }

    return {dev: file.dev, ino: file.ino, siblings}
}

/**
 * @summary Reads collection and segment IDs without creating a missing SQLite registry.
 * @param {Object} options
 * @param {String} options.snapshotPath
 * @param {String[]} [options.collectionNames=[]]
 * @param {Function} [options.execFn=execFileAsync]
 * @returns {Promise<Object[]>}
 */
export async function readCollectionSegmentRows({
    snapshotPath,
    collectionNames = [],
    execFn          = execFileAsync
} = {}) {
    const sql = `
        select
            c.name        as collectionName,
            c.id          as collectionId,
            c.database_id as databaseId,
            c.dimension   as dimension,
            ms.id         as metadataSegmentId,
            vs.id         as vectorSegmentId
        from collections c
        left join segments ms
            on ms.collection = c.id
            and ms.scope = '${METADATA_SEGMENT_SCOPE}'
        left join segments vs
            on vs.collection = c.id
            and vs.scope = '${VECTOR_SEGMENT_SCOPE}'
        order by c.name, c.id
    `;

    const {stdout} = await execFn('sqlite3', ['-readonly', '-json', snapshotPath, sql], {
        maxBuffer: 64 * 1024 * 1024
    });

    const names = new Set(collectionNames.filter(Boolean));

    return parseSqliteJsonRows(stdout)
        .filter(row => !names.size || names.has(row.collectionName))
}

/**
 * @summary Reads all metadata-row ids for one Chroma metadata segment from a SQLite snapshot.
 * @param {Object} options
 * @param {String} options.snapshotPath
 * @param {String} options.metadataSegmentId
 * @param {Function} [options.execFn=execFileAsync]
 * @returns {Promise<String[]>}
 */
export async function readMetadataEmbeddingIds({
    snapshotPath,
    metadataSegmentId,
    execFn = execFileAsync
} = {}) {
    if (!metadataSegmentId) {
        return []
    }

    const sql = `
        select embedding_id as id
        from embeddings
        where segment_id = '${String(metadataSegmentId).replaceAll("'", "''")}'
        order by embedding_id
    `;

    const {stdout} = await execFn('sqlite3', ['-json', snapshotPath, sql], {
        maxBuffer: 128 * 1024 * 1024
    });

    return parseSqliteJsonRows(stdout).map(row => row.id)
}

/**
 * @summary Reads Chroma's persisted HNSW id map from `index_metadata.pickle` for one vector segment.
 * Only a missing file is a known empty index. Failure to start the reader can also report ENOENT.
 * @param {Object} options
 * @param {String} options.persistDir
 * @param {String} options.vectorSegmentId
 * @param {Function} [options.execFn=execFileAsync]
 * @param {Object} [options.fsModule=fs]
 * @returns {Promise<Object>}
 */
export async function readVectorIndexIds({
    persistDir,
    vectorSegmentId,
    execFn   = execFileAsync,
    fsModule = fs
} = {}) {
    const metadataPath = vectorSegmentId
        ? path.join(persistDir, vectorSegmentId, 'index_metadata.pickle')
        : null;

    if (!metadataPath) {
        return {ok: false, path: null, ids: [], error: 'Vector segment id missing'}
    }

    try {
        await fsModule.lstat(metadataPath);
    } catch (error) {
        const indexFileAbsent = error.code === 'ENOENT';

        return {
            indexFileAbsent,
            ok   : false,
            path : metadataPath,
            ids  : [],
            error: indexFileAbsent ? `Vector index metadata file not found: ${metadataPath}` : error.message
        }
    }

    const script = [
        'import json, pickle, sys',
        'with open(sys.argv[1], "rb") as handle:',
        '    data = pickle.load(handle)',
        'ids = list((data.get("id_to_label") or {}).keys())',
        'print(json.dumps(ids))'
    ].join('\n');

    try {
        const {stdout} = await execFn('python3', ['-c', script, metadataPath], {
            maxBuffer: 128 * 1024 * 1024
        });

        return {
            ok  : true,
            path: metadataPath,
            ids : JSON.parse(stdout || '[]')
        }
    } catch (error) {
        return {
            ok   : false,
            path : metadataPath,
            ids  : [],
            error: error.message
        }
    }
}

/**
 * @summary Enumerates exact id overlap and drift between SQLite metadata rows and HNSW vector ids.
 * @param {Object} options
 * @param {String[]} [options.metadataIds=[]]
 * @param {String[]} [options.vectorIds=[]]
 * @returns {{allIds: String[], vectorIds: String[], missingVectorIds: String[], extraVectorIds: String[], overlapCount: Number}}
 */
export function enumerateMetadataVectorDrift({
    metadataIds = [],
    vectorIds   = []
} = {}) {
    const metadataSet = new Set(metadataIds),
          vectorSet   = new Set(vectorIds),
          allIds      = [...metadataSet],
          missing     = [],
          extra       = [];

    let overlapCount = 0;

    for (const id of allIds) {
        if (vectorSet.has(id)) {
            overlapCount++;
        } else {
            missing.push(id);
        }
    }

    for (const id of vectorSet) {
        if (!metadataSet.has(id)) {
            extra.push(id);
        }
    }

    return {
        allIds,
        vectorIds       : [...vectorSet],
        missingVectorIds: missing,
        extraVectorIds  : extra,
        overlapCount
    }
}

/**
 * @summary Computes exact overlap counts and bounded drift samples between SQLite metadata ids and HNSW vector ids.
 * @param {Object} options
 * @param {String[]} [options.metadataIds=[]]
 * @param {String[]} [options.vectorIds=[]]
 * @param {Number} [options.sampleSize=DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE]
 * @param {Boolean} [options.includeFullIds=false] Include full id lists for repair tooling.
 * @returns {Object}
 */
export function compareMetadataToVectorIds({
    metadataIds     = [],
    vectorIds       = [],
    sampleSize      = DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE,
    includeFullIds  = false
} = {}) {
    const drift = enumerateMetadataVectorDrift({metadataIds, vectorIds});

    return {
        metadataRowCount       : drift.allIds.length,
        vectorIndexIdCount     : drift.vectorIds.length,
        overlapCount           : drift.overlapCount,
        missingFromVectorCount : drift.missingVectorIds.length,
        extraInVectorCount     : drift.extraVectorIds.length,
        missingFromVectorSample: drift.missingVectorIds.slice(0, sampleSize),
        extraInVectorSample    : drift.extraVectorIds.slice(0, sampleSize),
        ...(includeFullIds ? {
            allIds          : drift.allIds,
            vectorIds       : drift.vectorIds,
            missingVectorIds: drift.missingVectorIds,
            extraVectorIds  : drift.extraVectorIds
        } : {})
    }
}

/**
 * @summary Reads a collection's unpersisted `embeddings_queue` tail (`seq_id` strictly above the vector
 * segment's `max_seq_id`) in ascending `seq_id` order from a SQLite snapshot, projecting whether each
 * queue row carries non-empty vector bytes. Snapshots without queue tables (such as minimal synthetic
 * unit fixtures) resolve an empty tail.
 * @param {Object} options
 * @param {String} options.snapshotPath
 * @param {String} options.collectionId
 * @param {String|null} [options.vectorSegmentId=null]
 * @param {Function} [options.execFn=execFileAsync]
 * @returns {Promise<Array<{seqId: Number, operation: Number, id: String, hasVector: Boolean}>>}
 */
export async function readVectorQueueTail({
    snapshotPath,
    collectionId,
    vectorSegmentId = null,
    execFn          = execFileAsync
} = {}) {
    if (!collectionId) {
        return []
    }

    const escapedTopic   = `${CHROMA_QUEUE_TOPIC_PREFIX}${String(collectionId)}`.replaceAll("'", "''"),
          escapedSegment = vectorSegmentId ? String(vectorSegmentId).replaceAll("'", "''") : '',
          maxSeqClause   = escapedSegment
              ? `coalesce((select cast(m.seq_id as integer) from max_seq_id m where m.segment_id = '${escapedSegment}'), 0)`
              : '0',
          sql            = `
              select
                  q.seq_id                                         as seqId,
                  q.operation                                      as operation,
                  q.id                                             as id,
                  case when length(q.vector) > 0 then 1 else 0 end as hasVector
              from embeddings_queue q
              where q.topic = '${escapedTopic}'
                  and q.seq_id > ${maxSeqClause}
              order by q.seq_id asc
          `;

    try {
        const {stdout} = await execFn('sqlite3', ['-json', snapshotPath, sql], {
            maxBuffer: 128 * 1024 * 1024
        });

        return parseSqliteJsonRows(stdout).map(row => ({
            seqId    : Number(row.seqId ?? row.seq_id),
            operation: Number(row.operation),
            id       : row.id,
            hasVector: row.hasVector === true || Number(row.hasVector) > 0
        }))
    } catch (error) {
        if (/no such table:\s*(?:main\.)?(?:embeddings_queue|max_seq_id)/i.test(String(error?.message || error?.stderr || ''))) {
            return []
        }

        throw error
    }
}

/**
 * @summary Folds ordered `embeddings_queue` tail entries onto persisted HNSW vector ids using Chroma's
 * vector-index membership semantics: only a vector-bearing `ADD` (`0`) or `UPSERT` (`2`) can establish
 * membership, `DELETE` (`3`) removes it, and `UPDATE` (`1`) preserves existing membership as of that
 * point in sequence without creating or resurrecting an absent ID. IDs absent from `vectorIds` whose
 * final folded membership is present are returned in `pendingInQueueIds`.
 * @param {Object} options
 * @param {String[]} [options.vectorIds=[]]
 * @param {Array<{seqId?: Number, operation: Number, id: String, hasVector?: Boolean|Number}>} [options.queueRows=[]]
 * @returns {{effectiveVectorIds: String[], pendingInQueueIds: String[]}}
 */
export function applyVectorQueueTail({
    vectorIds = [],
    queueRows = []
} = {}) {
    const persistedSet = new Set(vectorIds),
          effectiveSet = new Set(vectorIds),
          createdOrder = [],
          seenCreated  = new Set();

    for (const row of queueRows) {
        if (typeof row?.id !== 'string' || !row.id.length) {
            continue
        }

        const op        = Number(row.operation),
              hasVector = row.hasVector === true || Number(row.hasVector) > 0;

        if ((op === CHROMA_QUEUE_OP_ADD || op === CHROMA_QUEUE_OP_UPSERT) && hasVector) {
            effectiveSet.add(row.id);
            if (!persistedSet.has(row.id) && !seenCreated.has(row.id)) {
                seenCreated.add(row.id);
                createdOrder.push(row.id);
            }
        } else if (op === CHROMA_QUEUE_OP_DELETE) {
            effectiveSet.delete(row.id);
        }
    }

    const pendingInQueueIds = createdOrder.filter(id => effectiveSet.has(id));

    return {
        effectiveVectorIds: [...effectiveSet],
        pendingInQueueIds
    }
}

/**
 * @summary Audits collection-level metadata row coverage against persisted HNSW vector index ids plus
 * any durable `embeddings_queue` tail above the vector segment's `max_seq_id`.
 * A missing file stays visible to diagnostics. `indexFileAbsent` lets the sweep use the queue alone.
 * @param {Object} options
 * @param {String} options.snapshotPath
 * @param {String} options.persistDir
 * @param {String[]} [options.collectionNames=[]]
 * @param {Number} [options.sampleSize=DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE]
 * @param {Boolean} [options.includeFullIds=false]
 * @param {Function} [options.execFn=execFileAsync]
 * @param {Object} [options.fsModule=fs]
 * @returns {Promise<Object>}
 */
export async function auditChromaVectorCoverage({
    snapshotPath,
    persistDir,
    collectionNames = [],
    sampleSize      = DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE,
    includeFullIds  = false,
    execFn          = execFileAsync,
    fsModule        = fs
} = {}) {
    const normalizedSampleSize = normalizeVectorCoverageSampleSize(sampleSize),
          rows                 = await readCollectionSegmentRows({
              snapshotPath,
              collectionNames,
              execFn
          }),
          names = rows.reduce((map, row) => {
              const list = map.get(row.collectionName) || [];
              list.push(row.collectionId);
              map.set(row.collectionName, list);
              return map
          }, new Map()),
          duplicateCollectionNames = [...names.entries()]
              .filter(([, ids]) => ids.length > 1)
              .map(([name, collectionIds]) => ({name, collectionIds}));

    const duplicateNames = new Set(duplicateCollectionNames.map(entry => entry.name)),
          collections    = [];

    for (const row of rows) {
        const metadataIds = await readMetadataEmbeddingIds({
                  snapshotPath,
                  metadataSegmentId: row.metadataSegmentId,
                  execFn
              }),
              queueRows = await readVectorQueueTail({
                  snapshotPath,
                  collectionId   : row.collectionId,
                  vectorSegmentId: row.vectorSegmentId,
                  execFn
              }),
              vectorResult = await readVectorIndexIds({
                  persistDir,
                  vectorSegmentId: row.vectorSegmentId,
                  execFn,
                  fsModule
              }),
              {effectiveVectorIds, pendingInQueueIds} = applyVectorQueueTail({
                  vectorIds: vectorResult.ids,
                  queueRows
              }),
              comparison = compareMetadataToVectorIds({
                  metadataIds,
                  vectorIds : effectiveVectorIds,
                  sampleSize: normalizedSampleSize,
                  includeFullIds
              }),
              ok = vectorResult.ok &&
                  comparison.missingFromVectorCount === 0 &&
                  comparison.extraInVectorCount === 0;

        collections.push({
            name                   : row.collectionName,
            collectionId           : row.collectionId,
            databaseId             : row.databaseId,
            dimension              : row.dimension,
            metadataSegmentId      : row.metadataSegmentId,
            vectorSegmentId        : row.vectorSegmentId,
            vectorMetadataPath     : vectorResult.path,
            indexFileAbsent        : vectorResult.indexFileAbsent === true,
            duplicateCollectionName: duplicateNames.has(row.collectionName),
            ok,
            error                  : vectorResult.ok ? null : vectorResult.error,
            ...comparison,
            pendingInQueueCount : pendingInQueueIds.length,
            pendingInQueueSample: pendingInQueueIds.slice(0, normalizedSampleSize),
            ...(includeFullIds ? {pendingInQueueIds} : {})
        });
    }

    return {
        collections,
        failedCollections     : countFailedCoverageRows(collections),
        duplicateCollectionNames
    }
}

/**
 * @param {Object} options
 * @param {Object} options.collection
 * @param {Number} [options.sampleSize=DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE]
 * @returns {Promise<Object>}
 */
export async function probeStoredEmbeddingExportability({
    collection,
    sampleSize = DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE
} = {}) {
    const label          = 'stored embedding exportability',
          normalizedSize = normalizeExportabilitySampleSize(sampleSize);

    let ids = [];
    try {
        const response = await collection.get({
            limit  : normalizedSize,
            include: []
        });

        ids = response.ids || [];
    } catch (error) {
        return {
            label,
            ok   : false,
            error: error.message
        }
    }

    const failures  = [];
    let   succeeded = 0;

    for (const id of ids) {
        try {
            const response = await collection.get({
                ids    : [id],
                include: ['embeddings']
            });

            const embedding = response.embeddings?.[0];
            if (!response.ids?.length || !embedding?.length) {
                throw new Error('Stored embedding missing from single-id export')
            }

            succeeded++;
        } catch (error) {
            failures.push({
                id,
                error: error.message
            });
        }
    }

    return {
        label,
        ok   : failures.length === 0,
        value: {
            sampled: ids.length,
            succeeded,
            failed : failures.length,
            failures
        }
    }
}

/**
 * @summary Formats a privacy-safe diagnostic summary of response-alignment defects without leaking row ids.
 * @param {String} prefix
 * @param {Object} counts
 * @param {Number} counts.requestedCount
 * @param {Number} [counts.missingIdCount=0]
 * @param {Number} [counts.unmeasuredCount=0]
 * @param {Number} [counts.duplicateCount=0]
 * @param {Number} [counts.foreignCount=0]
 * @returns {String}
 */
function formatIncompleteAuditError(prefix, {
    requestedCount,
    missingIdCount  = 0,
    unmeasuredCount = 0,
    duplicateCount  = 0,
    foreignCount    = 0
}) {
    const issues = [];

    if (missingIdCount > 0)  issues.push(`missing ${missingIdCount} of ${requestedCount} requested ids`);
    if (unmeasuredCount > 0) issues.push(`${unmeasuredCount} missing/non-array embeddings`);
    if (duplicateCount > 0)  issues.push(`${duplicateCount} duplicate ids`);
    if (foreignCount > 0)    issues.push(`${foreignCount} foreign ids`);

    return `${prefix}: ${issues.join(', ') || 'incomplete response'}`;
}

/**
 * @summary Audits a Chroma collection's stored-vector dimensions — the data-integrity dimension fact-gatherer
 * the diagnostics runner imports to feed `buildDimensionConsistencyDiagnosis`. Samples up to `sampleSize`
 * stored vectors, strictly binding returned `ids` and `embeddings` to the unique requested ids, and counts
 * those whose dimension differs from the configured `expectedDimension`. A *missing* (`null`) or non-array
 * embedding is NOT a dimension mismatch and NOT a measured vector — that is index-coverage's domain
 * (`auditChromaVectorCoverage`); only a present array vector of the wrong length counts.
 * Returns `{collection, expectedDimension, mismatchedVectorCount, sampledCount}` on a complete reply, and
 * surfaces `incomplete: true`, `requestedCount`, and `error` when any requested id is unmeasured, omitted,
 * duplicated, foreign, or misaligned. A probe failure surfaces as an `error` field with zero counts — it
 * never throws into the runner.
 *
 * @param {Object} options
 * @param {Object} options.collection Chroma collection handle (`.get({ids, limit, include})`).
 * @param {String} options.collectionName The collection's name (carried into the sample for the diagnosis).
 * @param {Number} options.expectedDimension The configured embedding dimension every stored vector must match.
 * @param {Number} [options.sampleSize=100] Maximum stored vectors to sample.
 * @returns {Promise<Object>} `{collection, expectedDimension, mismatchedVectorCount, sampledCount}` (+ `requestedCount`, `incomplete`, `error` when incomplete/failed).
 */
export async function auditCollectionVectorDimensions({collection, collectionName, expectedDimension, sampleSize = 100} = {}) {
    try {
        const listResponse = await collection.get({limit: sampleSize, include: []});

        if (!Array.isArray(listResponse?.ids)) {
            return {
                collection           : collectionName,
                expectedDimension,
                mismatchedVectorCount: 0,
                sampledCount         : 0,
                incomplete           : true,
                error                : 'Malformed id list response: ids must be an array'
            };
        }

        if (listResponse.ids.length === 0) {
            return {collection: collectionName, expectedDimension, mismatchedVectorCount: 0, sampledCount: 0};
        }

        const uniqueRequestedIds = [...new Set(listResponse.ids.filter(id => typeof id === 'string' && id.length > 0))];

        if (uniqueRequestedIds.length === 0) {
            return {
                collection           : collectionName,
                expectedDimension,
                mismatchedVectorCount: 0,
                sampledCount         : 0,
                requestedCount       : listResponse.ids.length,
                incomplete           : true,
                error                : 'Malformed id list response: no valid string ids'
            };
        }

        const response = await collection.get({ids: uniqueRequestedIds, include: ['embeddings']}),
              {ids: returnedIds, embeddings} = response || {};

        if (!Array.isArray(returnedIds) || !Array.isArray(embeddings) || returnedIds.length !== embeddings.length) {
            return {
                collection           : collectionName,
                expectedDimension,
                mismatchedVectorCount: 0,
                sampledCount         : 0,
                requestedCount       : uniqueRequestedIds.length,
                incomplete           : true,
                error                : 'Malformed embedding response: ids and embeddings must be equal-length arrays'
            };
        }

        const requestedSet = new Set(uniqueRequestedIds),
              idCounts     = new Map(),
              duplicateIds = new Set();

        for (const id of returnedIds) {
            if (typeof id === 'string' && requestedSet.has(id)) {
                idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
            }
        }

        let sampledCount          = 0,
            mismatchedVectorCount = 0,
            foreignCount          = 0,
            unmeasuredCount       = 0;

        for (let i = 0; i < returnedIds.length; i++) {
            const id        = returnedIds[i],
                  embedding = embeddings[i];

            if (typeof id !== 'string' || !requestedSet.has(id)) {
                foreignCount++;
                continue;
            }

            if (idCounts.get(id) > 1) {
                duplicateIds.add(id);
                continue;
            }

            // A present array vector whose length ≠ expectedDimension is corruption; a missing (null) or
            // non-array embedding is NOT a dimension mismatch and NOT a measured vector.
            if (!Array.isArray(embedding)) {
                unmeasuredCount++;
                continue;
            }

            sampledCount++;
            if (embedding.length !== expectedDimension) {
                mismatchedVectorCount++;
            }
        }

        const duplicateCount = duplicateIds.size,
              missingIdCount = uniqueRequestedIds.length - idCounts.size,
              incomplete     = sampledCount < uniqueRequestedIds.length ||
                  duplicateCount > 0 ||
                  foreignCount > 0 ||
                  missingIdCount > 0 ||
                  unmeasuredCount > 0;

        if (!incomplete) {
            return {collection: collectionName, expectedDimension, mismatchedVectorCount, sampledCount};
        }

        return {
            collection           : collectionName,
            expectedDimension,
            mismatchedVectorCount,
            sampledCount,
            requestedCount       : uniqueRequestedIds.length,
            incomplete           : true,
            error                : formatIncompleteAuditError('Incomplete embedding response', {
                requestedCount: uniqueRequestedIds.length,
                missingIdCount,
                unmeasuredCount,
                duplicateCount,
                foreignCount
            })
        };
    } catch (error) {
        return {collection: collectionName, expectedDimension, mismatchedVectorCount: 0, sampledCount: 0, error: error.message};
    }
}

/**
 * @summary Audits document-presence for a set of Chroma row ids — the data-integrity gatherer that lets the
 * recovery classifier separate a re-embeddable WAL-stall (documents present, vectors missing) from an
 * unrecoverable wipe (documents also gone). Given the gutted ids (metadata present, vector absent — the
 * `missingFromVector` set surfaced by `auditChromaVectorCoverage`), samples up to `sampleSize`, strictly
 * binds returned `ids`, `documents`, and optional `metadatas` to the unique requested ids, and counts
 * those with source text: a non-empty stored document, or for a turn stored without one, all three split
 * fields to rebuild it from (`isReconstructableTurn`). Verified absences (`documentsAbsentCount`) are tracked
 * strictly on valid returned unique requested rows so omitted, duplicate, foreign, or misaligned rows NEVER
 * prove absence (`wipe`). A read-only `.get` does not invoke the embedder, so this is NOT gated by the embed
 * canary. A probe failure surfaces as an `error` field with zero counts — it never throws into the runner.
 *
 * @param {Object} options
 * @param {Object} options.collection Chroma collection handle (`.get({ids, include})`).
 * @param {String} options.collectionName The collection's name (carried into the sample for the diagnosis).
 * @param {String[]} [options.ids=[]] The row ids to probe — the missing-from-vector / gutted ids.
 * @param {Number} [options.sampleSize=100] Maximum ids to sample.
 * @returns {Promise<Object>} `{collection, documentsPresentCount, sampledCount}` (+ `documentsAbsentCount`, `requestedCount`, `incomplete`, `error` when incomplete/failed).
 */
export async function auditCollectionDocumentPresence({collection, collectionName, ids = [], sampleSize = 100} = {}) {
    const rawIds = Array.isArray(ids) ? ids : [];

    // No gutted ids to probe → nothing to recover from, never a probe (and never a false zero-with-error).
    if (rawIds.length === 0) {
        return {collection: collectionName, documentsPresentCount: 0, sampledCount: 0};
    }

    const sampledIds = [...new Set(rawIds.filter(id => typeof id === 'string' && id.length > 0))].slice(0, sampleSize);

    if (sampledIds.length === 0) {
        return {
            collection           : collectionName,
            documentsPresentCount: 0,
            documentsAbsentCount : 0,
            sampledCount         : 0,
            requestedCount       : 0,
            incomplete           : true,
            error                : 'Malformed document-presence request: no valid string ids'
        };
    }

    try {
        const response                                  = await collection.get({ids: sampledIds, include: ['documents', 'metadatas']}),
              {ids: returnedIds, documents, metadatas}  = response || {},
              hasMetadatas                              = metadatas !== undefined && metadatas !== null;

        if (
            !Array.isArray(returnedIds) ||
            !Array.isArray(documents) ||
            returnedIds.length !== documents.length ||
            (hasMetadatas && (!Array.isArray(metadatas) || metadatas.length !== returnedIds.length))
        ) {
            return {
                collection           : collectionName,
                documentsPresentCount: 0,
                documentsAbsentCount : 0,
                sampledCount         : 0,
                requestedCount       : sampledIds.length,
                incomplete           : true,
                error                : 'Malformed document-presence response: ids, documents, and metadatas must align'
            };
        }

        const requestedSet = new Set(sampledIds),
              idCounts     = new Map(),
              duplicateIds = new Set();

        for (const id of returnedIds) {
            if (typeof id === 'string' && requestedSet.has(id)) {
                idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
            }
        }

        let documentsPresentCount = 0,
            documentsAbsentCount  = 0,
            sampledCount          = 0,
            foreignCount          = 0;

        for (let i = 0; i < returnedIds.length; i++) {
            const id = returnedIds[i];

            if (typeof id !== 'string' || !requestedSet.has(id)) {
                foreignCount++;
                continue;
            }

            if (idCounts.get(id) > 1) {
                duplicateIds.add(id);
                continue;
            }

            sampledCount++;
            // Source text is what a lossless re-embed re-drives from (WAL-stall); a verified returned row
            // with neither a document nor a reconstructable turn is unrecoverable from documents alone (wipe).
            if (hasSourceText(documents[i], hasMetadatas ? metadatas[i] : undefined)) {
                documentsPresentCount++;
            } else {
                documentsAbsentCount++;
            }
        }

        const duplicateCount = duplicateIds.size,
              missingIdCount = sampledIds.length - idCounts.size,
              incomplete     = sampledCount < sampledIds.length ||
                  duplicateCount > 0 ||
                  foreignCount > 0 ||
                  missingIdCount > 0;

        if (!incomplete) {
            return {collection: collectionName, documentsPresentCount, sampledCount};
        }

        return {
            collection           : collectionName,
            documentsPresentCount,
            documentsAbsentCount,
            sampledCount,
            requestedCount       : sampledIds.length,
            incomplete           : true,
            error                : formatIncompleteAuditError('Incomplete document-presence response', {
                requestedCount: sampledIds.length,
                missingIdCount,
                duplicateCount,
                foreignCount
            })
        };
    } catch (error) {
        return {collection: collectionName, documentsPresentCount: 0, sampledCount: 0, error: error.message};
    }
}

/**
 * @param {Object} options
 * @param {Object} options.collection
 * @param {String} options.name
 * @param {Number} [options.exportabilitySampleSize=DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE]
 * @returns {Promise<Object>}
 */
export async function probeCollection({
    collection,
    name,
    exportabilitySampleSize = DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE
}) {
    const result = {
        name,
        steps: []
    };

    result.steps.push(await runStep('count', async () => collection.count()));

    const idsStep = await runStep('get ids limit 1', async () => {
        const response = await collection.get({limit: 1, include: []});
        return response.ids
    });

    result.steps.push(idsStep);

    const exportabilityStep = await probeStoredEmbeddingExportability({
        collection,
        sampleSize: exportabilitySampleSize
    });

    const id = idsStep.ok ? idsStep.value?.[0] : null;
    if (!id) {
        result.steps.push(exportabilityStep);
        return result
    }

    result.steps.push(await runStep('get metadata/document by id', async () => {
        const response = await collection.get({
            ids    : [id],
            include: ['metadatas', 'documents']
        });

        return {
            ids   : response.ids.length,
            // A turn stored without its document still has its text, when its split fields can rebuild it.
            hasDoc: typeof response.documents?.[0] === 'string' || isReconstructableTurn(response.metadatas?.[0])
        }
    }));

    let embedding;
    const embeddingStep = await runStep('get embedding by id', async () => {
        const response = await collection.get({
            ids    : [id],
            include: ['embeddings']
        });

        embedding = response.embeddings?.[0];

        return {
            ids: response.ids.length,
            dim: embedding?.length || null
        }
    });

    result.steps.push(embeddingStep);

    result.steps.push(exportabilityStep);

    if (embedding?.length) {
        result.steps.push(await runStep('query by existing embedding', async () => {
            const response = await collection.query({
                queryEmbeddings: [embedding],
                nResults       : 1,
                include        : ['distances']
            });

            return {
                ids     : response.ids?.[0]?.length || 0,
                distance: response.distances?.[0]?.[0] ?? null
            }
        }));
    }

    return result
}

/**
 * @param {Object} options
 * @param {Object} [options.memoryCoreConfig=mcConfig]
 * @param {Object} [options.knowledgeBaseConfig=kbConfig]
 * @param {Function} [options.Client=ChromaClient]
 * @param {Number} [options.exportabilitySampleSize=DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE]
 * @returns {Promise<Object[]>}
 */
export async function probeChromaApi({
    memoryCoreConfig    = mcConfig,
    knowledgeBaseConfig = kbConfig,
    Client                  = ChromaClient,
    exportabilitySampleSize = DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE
} = {}) {
    const chroma = memoryCoreConfig.engines.chroma,
          client = new Client({
              host    : chroma.host,
              port    : Number(chroma.port),
              ssl     : false,
              database: chroma.database
          }),
          embeddingFunction = createDynamicTextEmbeddingFunction({
              providerResolver: () => memoryCoreConfig.embeddingProvider
          }),
          names = resolveCollectionNames({knowledgeBaseConfig, memoryCoreConfig});

    await client.heartbeat();

    const results = [];
    for (const name of names) {
        const result = {
            name,
            steps: []
        };

        const getCollection = await runStep('getCollection', async () => {
            return await client.getCollection({name, embeddingFunction})
        });

        if (!getCollection.ok) {
            result.steps.push(getCollection);
            results.push(result);
            continue
        }

        result.steps.push({
            label: 'getCollection',
            ok   : true,
            value: name
        });
        const collectionResult = await probeCollection({
            collection: getCollection.value,
            name,
            exportabilitySampleSize
        });

        result.steps.push(...collectionResult.steps);
        results.push(result);
    }

    return results
}

/**
 * @param {Object} value
 * @returns {String}
 */
function formatStepValue(value) {
    if (!value || typeof value !== 'object' || !('sampled' in value)) {
        return ''
    }

    const failurePreview = (value.failures || []).slice(0, 3).map(failure => {
        return `${failure.id}: ${failure.error}`
    }).join('; ');

    const failures = failurePreview ? `; failures=${failurePreview}` : '';

    return ` (sampled=${value.sampled}, succeeded=${value.succeeded}, failed=${value.failed}${failures})`
}

/**
 * @summary Formats the human-readable CLI report for SQLite, vector-coverage, and API checks.
 * @param {Object} result
 * @param {Function} [log=console.log]
 * @returns {void}
 */
export function printHuman(result, log = console.log) {
    log(`SQLite source: ${result.sqlite.sourcePath}`);
    log(`SQLite snapshot: ${result.sqlite.snapshotPath}`);
    for (const check of result.sqlite.checks) {
        const status = check.ok ? 'ok' : 'failed';
        log(`- ${check.pragma}: ${status}${check.output ? ` (${check.output})` : ''}${check.error ? ` (${check.error})` : ''}`);
    }

    if (result.coverage) {
        if (result.coverage.error) {
            log(`Chroma vector coverage: failed (${result.coverage.error})`);
        } else {
            log('Chroma vector coverage:');
            for (const collection of result.coverage.collections) {
                const status    = collection.ok ? 'ok' : 'failed',
                      duplicate = collection.duplicateCollectionName ? ' duplicate-name' : '';

                log(`- ${collection.name} [${collection.collectionId}]: ${status}${duplicate} metadata=${collection.metadataRowCount} vector=${collection.vectorIndexIdCount} overlap=${collection.overlapCount} missing=${collection.missingFromVectorCount} extra=${collection.extraInVectorCount} pending=${collection.pendingInQueueCount ?? 0}`);
                if (collection.error) {
                    log(`  - vector metadata: ${collection.error}`);
                }
                if (collection.missingFromVectorSample.length) {
                    log(`  - missing sample: ${collection.missingFromVectorSample.join(', ')}`);
                }
                if (collection.extraInVectorSample.length) {
                    log(`  - extra sample: ${collection.extraInVectorSample.join(', ')}`);
                }
                if (collection.pendingInQueueSample?.length) {
                    log(`  - pending sample: ${collection.pendingInQueueSample.join(', ')}`);
                }
            }
        }
    }

    if (!result.api) {
        return
    }

    log('Chroma API read probes:');
    for (const collection of result.api.collections) {
        log(`- ${collection.name}`);
        for (const step of collection.steps) {
            const details = step.error ? ` (${step.error})` : formatStepValue(step.value);
            log(`  - ${step.label}: ${step.ok ? 'ok' : 'failed'}${details}`);
        }
    }
}

/**
 * @param {String[]} argv
 * @returns {Promise<Object>}
 */
export async function run(argv = process.argv) {
    program
        .name('checkChromaIntegrity')
        .description('Copy-first Chroma SQLite integrity check plus read-only API probes.')
        .option('--sqlite <path>', 'Path to chroma.sqlite3. Defaults to configured unified store.')
        .option('--skip-api', 'Skip live read-only Chroma API probes.', false)
        .option(
            '--exportability-sample-size <count>',
            'Number of ids to sample for stored-embedding exportability probes.',
            String(DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE)
        )
        .option('--skip-vector-coverage', 'Skip local metadata-vs-vector-index coverage audit.', false)
        .option(
            '--vector-coverage-sample-size <count>',
            'Number of missing/extra ids to preview for vector coverage drift.',
            String(DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE)
        )
        .option(
            '--include-vector-coverage-ids',
            'Include full metadata/vector/missing/extra id lists in vector coverage output for repair planning.',
            false
        )
        .option('--keep-snapshot', 'Keep the copied SQLite snapshot instead of removing the temp dir.', false)
        .option('--json', 'Print machine-readable JSON.', false)
        .parse(argv);

    const options    = program.opts(),
          sourcePath = resolveSqlitePath({sqlitePath: options.sqlite}),
          snapshot   = await copySqliteSnapshot({sourcePath});

    const result = {
        sqlite: {
            sourcePath,
            snapshotPath: snapshot.snapshotPath,
            checks      : []
        },
        coverage: null,
        api     : null
    };

    for (const pragma of ['quick_check', 'integrity_check']) {
        result.sqlite.checks.push({
            pragma,
            ...await runSqlitePragma({snapshotPath: snapshot.snapshotPath, pragma})
        });
    }

    if (!options.skipVectorCoverage) {
        try {
            result.coverage = await auditChromaVectorCoverage({
                snapshotPath   : snapshot.snapshotPath,
                persistDir     : path.dirname(sourcePath),
                collectionNames: resolveCollectionNames(),
                sampleSize     : normalizeVectorCoverageSampleSize(options.vectorCoverageSampleSize),
                includeFullIds : Boolean(options.includeVectorCoverageIds)
            });
        } catch (error) {
            result.coverage = {
                error: error.message
            };
        }
    }

    if (!options.skipApi) {
        try {
            const collections = await probeChromaApi({
                exportabilitySampleSize: normalizeExportabilitySampleSize(options.exportabilitySampleSize)
            });
            result.api = {
                collections,
                failedSteps: countFailedApiSteps(collections)
            };
        } catch (error) {
            result.api = {
                error: error.message
            };
        }
    }

    if (!options.keepSnapshot) {
        await fs.remove(snapshot.tmpDir);
    }

    if (options.json) {
        console.log(JSON.stringify(result, null, 2));
    } else {
        printHuman(result);
    }

    const sqliteFailed   = result.sqlite.checks.some(check => !check.ok),
          coverageFailed = Boolean(result.coverage?.error || result.coverage?.failedCollections),
          apiFailed      = Boolean(result.api?.error || result.api?.failedSteps);

    return {
        result,
        exitCode: sqliteFailed || coverageFailed || apiFailed ? 1 : 0
    }
}

if (isEntryModule(import.meta.url)) {
    run().then(({exitCode}) => {
        process.exit(exitCode);
    }).catch(error => {
        console.error(error.stack || error.message);
        process.exit(1);
    });
}
