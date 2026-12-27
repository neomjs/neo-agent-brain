import {createHash}                                                     from 'node:crypto';
import {EMBEDDING_INPUT_FORMAT_ID, EMBEDDING_INPUT_FORMAT_METADATA_KEY} from './embeddingInputFormat.mjs';

export const PROFILE_PROVENANCE_KEYS          = Object.freeze(['extractorId', 'extractorVersion', 'extractionIdentity']);
export const FILE_PROFILE_FORBIDDEN_FIELDS    = Object.freeze(['profileChunk', ...PROFILE_PROVENANCE_KEYS]);
export const PARSED_CHUNK_DEFAULT_HASH_INPUTS = Object.freeze(['kind', 'name', 'content', 'sourcePath', 'parserId', 'parserVersion']);
export const PARSED_CHUNK_OPTIONAL_FIELDS     = Object.freeze(['line_start', 'line_end', 'className', 'extends']);
export const LEGACY_CHUNK_STANDARD_KEYS       = Object.freeze(new Set([
    'schemaVersion', 'tenantId', 'repoSlug', 'rootKind', 'sourcePath', 'source',
    'content', 'description', 'hash', 'hashInputs', 'parserId', 'parserVersion',
    ...PROFILE_PROVENANCE_KEYS, 'kind', 'name', ...PARSED_CHUNK_OPTIONAL_FIELDS, 'customMeta'
]));

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * @summary Copies only truthy named properties from `source` into a fresh plain object.
 * @param {Object} source Source record.
 * @param {ReadonlyArray<String>} keys Property names to preserve when truthy.
 * @returns {Object}
 */
export function pickTruthyFields(source, keys) {
    const picked = {};

    for (const key of keys) {
        if (source[key]) picked[key] = source[key];
    }

    return picked;
}

/**
 * @summary Assembles the shared `parsed-chunk-v1` envelope for legacy and raw-file records.
 * @param {Object} options
 * @returns {Object}
 */
export function buildParsedChunkRecord({
    file, tenantContext, sourcePath, content, hashInputs,
    parserId, parserVersion, kind, name, optionalSource, extra, customMeta
}) {
    return {
        schemaVersion: '1.0.0',
        tenantId     : tenantContext.tenantId,
        repoSlug     : file.repoSlug || tenantContext.repoSlug,
        rootKind     : file.rootKind || 'external-source',
        sourcePath,
        content,
        hashInputs   : hashInputs || [...PARSED_CHUNK_DEFAULT_HASH_INPUTS],
        parserId,
        parserVersion: parserVersion || '1.0.0',
        ...extra,
        kind,
        name         : name || sourcePath,
        ...pickTruthyFields(optionalSource, PARSED_CHUNK_OPTIONAL_FIELDS),
        ...(customMeta ? {customMeta} : {})
    };
}

/**
 * @summary Creates the deterministic pre-vector content hash for a parsed chunk.
 * @param {Object} record Parsed chunk.
 * @param {Object} tenantContext Authoritative tenant context.
 * @returns {String}
 */
export function createChunkHash(record, tenantContext) {
    const values = {
        tenantId: tenantContext.tenantId,
        repoSlug: record.repoSlug || tenantContext.repoSlug
    };

    for (const field of record.hashInputs) {
        values[field] = record[field];
    }

    return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

/**
 * @summary Converts legacy parser output into a `parsed-chunk-v1` record.
 * @param {Object} options
 * @returns {Object}
 */
export function legacyChunkToParsedRecord({chunk, file, parserId, tenantContext}) {
    const sourcePath = chunk.sourcePath || chunk.source || file.sourcePath,
          customMeta = {...(isPlainObject(chunk.customMeta) ? chunk.customMeta : {})};

    for (const [key, value] of Object.entries(chunk)) {
        if (!LEGACY_CHUNK_STANDARD_KEYS.has(key)) customMeta[key] = value;
    }

    const hashInputs = [...new Set([
        ...(Array.isArray(chunk.hashInputs) && chunk.hashInputs.length ? chunk.hashInputs : PARSED_CHUNK_DEFAULT_HASH_INPUTS),
        ...(file.extractionIdentity ? ['extractionIdentity'] : [])
    ])];

    return buildParsedChunkRecord({
        file,
        tenantContext,
        sourcePath,
        content       : chunk.content || chunk.description || '',
        hashInputs,
        parserId      : file.parserId || parserId,
        parserVersion : file.parserVersion || chunk.parserVersion,
        kind          : chunk.kind || chunk.type || 'doc-section',
        name          : chunk.name,
        optionalSource: chunk,
        extra         : pickTruthyFields(file, PROFILE_PROVENANCE_KEYS),
        customMeta    : Object.keys(customMeta).length ? customMeta : undefined
    });
}

/**
 * @summary Creates a minimal `parsed-chunk-v1` record for raw text payloads.
 * @param {Object} options
 * @returns {Object}
 */
export function rawFileToParsedRecord({file, fileIndex, parserId, tenantContext}) {
    return buildParsedChunkRecord({
        file,
        tenantContext,
        sourcePath    : file.sourcePath || `inline-${fileIndex}.txt`,
        content       : file.content,
        parserId,
        parserVersion : file.parserVersion,
        kind          : file.kind || 'doc-section',
        name          : file.name,
        optionalSource: file,
        customMeta    : file.customMeta
    });
}

/**
 * @summary Flattens one chunk into Chroma-storable scalar metadata, stamped with the format its
 * vector was built from.
 *
 * Pure and Neo-free, and lifted out of `VectorService` for the reason the sibling helpers here were:
 * the service is a connect-on-init singleton whose `initAsync` awaits `ChromaManager.ready()`, so a
 * unit spec cannot import it to exercise this writer. Living here, the production write path is
 * directly reachable — the alternative was tests that construct the stamp themselves and therefore
 * stay green when the producer stops emitting it.
 *
 * The single producer for both the full-batch upsert and the partial upsert a cooperative lease yield
 * performs. Two sites deriving this independently could drift, and drift here means a stored vector
 * whose metadata disagrees with the vector beside it.
 * @param {Object} chunk Tenant-stamped chunk.
 * @returns {Object} Scalar-only metadata carrying the format id.
 */
export function buildChunkRowMetadata(chunk) {
    const metadata = {};

    for (const [key, value] of Object.entries(chunk)) {
        metadata[key] = (value === null) ? 'null' : (typeof value === 'object') ? JSON.stringify(value) : value;
    }

    // Stamped here rather than onto the chunk, because three upsert sites call this function and a
    // chunk-side stamp is three places to forget.
    //
    // AFTER the copy loop, and that order is load-bearing: a chunk carrying a field of this name
    // must not be able to declare which format its vector was built from. The row's claim comes from
    // the module that owns the format, never from parsed content.
    metadata[EMBEDDING_INPUT_FORMAT_METADATA_KEY] = EMBEDDING_INPUT_FORMAT_ID;

    return metadata
}
