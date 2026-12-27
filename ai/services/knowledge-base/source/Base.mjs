import CoreBase from 'neo.mjs/src/core/Base.mjs';
import fs       from 'fs-extra';
import path     from 'path';

/**
 * @summary Abstract base class for Knowledge Base data sources.
 *
 * A Source is responsible for locating, reading, and yielding knowledge chunks from a specific part of the repository
 * OR, in the cross-tenant cloud-ingestion shape, from an external workspace pushed via the
 * Phase 2 `ingestSourceFiles` ingestion endpoint.
 *
 * ### Chunk shape contracts
 *
 * Concrete sources MUST emit chunks that conform to {@link ../parser/parsed-chunk-v1.schema.json `parsed-chunk-v1`} —
 * the ingest contract. Server-embeds via `TextEmbeddingService.embedTexts()` in `VectorService.embed()`. Records
 * carrying an `embedding` field are rejected here by design (the embedding field is reserved for the restore-only
 * sibling contract; see below).
 *
 * The restore-only sibling contract {@link ../parser/backup-record-v1.schema.json `backup-record-v1`} is NOT emitted
 * by sources. It is the wire shape produced by `DatabaseService.manageDatabaseBackup({action: 'export'})` and
 * consumed by `{action: 'import'}`; embeddings are required and preserved verbatim with no re-embedding. Restore
 * flows through `DatabaseService.importDatabase()`, NOT through any source's `extract()`.
 *
 * ### Path-identity semantics
 *
 * Per the {@link ../parser/identity-tuple.md path-identity tuple contract}, chunks emitted by sources carry
 * `{tenantId, repoSlug, rootKind, sourcePath}` in `chunk.metadata` instead of the legacy single-`neoRootDir`-relative
 * `source` string. Neo's own curated content uses `tenantId: 'neo-shared'`, `repoSlug: 'neo'`.
 *
 * ### Topology anchor
 *
 * The unified Chroma topology uses one daemon and three collections
 * (`knowledge-base`, `neo-agent-memory`, `neo-agent-sessions`). Sources in this directory tree write to the
 * `knowledge-base` collection only.
 *
 * @class Neo.ai.services.knowledge-base.source.Base
 * @extends Neo.core.Base
 */
class Base extends CoreBase {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.knowledge-base.source.Base'
         * @protected
         */
        className: 'Neo.ai.services.knowledge-base.source.Base'
    }

    /**
     * @summary Extracts content from this source and writes chunks to the stream.
     *
     * Implementations are responsible for traversing their source territory, parsing files into chunks, computing
     * each chunk's content-hash via `createHashFn`, and writing one JSON-per-line record to the provided
     * `writeStream`. Records MUST conform to `parsed-chunk-v1` (see class JSDoc); records carrying an `embedding`
     * field are forbidden in this path (they belong to the `backup-record-v1` restore-only contract).
     *
     * @param {Object}   writeStream  The JSONL write stream.
     * @param {Function} createHashFn Function to create content hash. Server prepends `tenantId` + `repoSlug` into
     *                                the hash input automatically — implementations do not need to thread these.
     * @returns {Promise<Number>} The number of chunks extracted.
     * @abstract
     */
    async extract(writeStream, createHashFn) {
        throw new Error('extract() must be implemented by subclass');
    }

    /**
     * @summary Extracts one route from an immutable repository-bound invocation.
     *
     * The legacy `extract(writeStream, createHashFn)` wrapper remains live until the tenant lane
     * cuts over. New profile execution calls this method with explicit repository, revision,
     * territory, and hierarchy authority; implementations must not recover those values from
     * `AiConfig`, cwd, or a process-wide Source registry.
     *
     * @param {Object} options
     * @param {Object} options.context Repository-bound invocation context.
     * @param {Object} options.options Extractor-specific canonical route options.
     * @param {Object} options.writeStream JSONL output stream.
     * @param {Function} options.createHashFn Legacy chunk hash function.
     * @returns {Promise<{count: Number, yieldedSourcePaths: String[], skippedSourcePaths: Object[]}>}
     * @abstract
     */
    async extractFromRepository(options) {
        throw new Error('extractFromRepository() must be implemented by repository-capable subclasses');
    }

    /**
     * @summary Compares two source paths in deterministic ASCII/UTF-16 code-unit order.
     *
     * Never uses `localeCompare`: corpus and territory ordering must remain identical across
     * platforms and locale settings.
     *
     * @param {String} left  First source path.
     * @param {String} right Second source path.
     * @returns {Number} `-1`, `0`, or `1`.
     * @protected
     */
    compareSourcePaths(left, right) {
        return left < right ? -1 : left > right ? 1 : 0
    }

    /**
     * @summary Returns a shallow copy of `context.territory.assignments` sorted by `entry.sourcePath`.
     * @param {Object} context Repository-bound invocation context.
     * @returns {Object[]} Deterministically ordered assignments.
     * @protected
     */
    sortTerritoryAssignments(context) {
        return [...(context?.territory?.assignments || [])]
            .sort((left, right) => this.compareSourcePaths(left.entry.sourcePath, right.entry.sourcePath))
    }

    /**
     * @summary Validates and returns `context.repositoryReader` for repository-bound extraction.
     *
     * Corpus extractors supply `errorCode` to preserve their coded `Error` refusal contract
     * (`KB_CORPUS_READER_REQUIRED`); all other sources omit `errorCode` and throw an uncoded
     * `TypeError`.
     *
     * @param {Object} context    Repository-bound invocation context.
     * @param {String} [sourceName] Source name prefix for the error message.
     * @param {String} [errorCode]  Optional refusal code; when set, throws a coded `Error` instead of `TypeError`.
     * @returns {Object} Validated repository reader exposing `readText()`.
     * @protected
     */
    requireRepositoryReader(context, sourceName = this.className.split('.').at(-1), errorCode) {
        const reader = context?.repositoryReader;

        if (!reader || typeof reader.readText !== 'function') {
            const message = `${sourceName} repository extraction requires context.repositoryReader`;
            if (errorCode) throw Object.assign(new Error(message), {code: errorCode});
            throw new TypeError(message)
        }

        return reader
    }

    /**
     * @summary Reads a text blob from a repository revision reader, recording binary skips.
     *
     * Returns `{content, skipped}` rather than a `null`/`undefined` sentinel so callers can
     * distinguish a caught `KB_REVISION_READER_BINARY_BLOB` refusal from a broken reader returning
     * a non-string value.
     *
     * @param {Object}   reader             Route-scoped repository revision reader.
     * @param {String}   sourcePath         Repository-relative source path to read.
     * @param {Object[]} skippedSourcePaths Mutable skip receipt array receiving `{sourcePath, reason: 'binary'}`.
     * @returns {Promise<{content: *, skipped: Boolean}>}
     * @protected
     */
    async readRepositoryText(reader, sourcePath, skippedSourcePaths) {
        try {
            return {content: await reader.readText(sourcePath), skipped: false}
        } catch (error) {
            if (error?.code === 'KB_REVISION_READER_BINARY_BLOB') {
                skippedSourcePaths?.push({sourcePath, reason: 'binary'});
                return {content: null, skipped: true}
            }

            throw error
        }
    }

    /**
     * @summary Writes chunks to a JSONL stream in caller-provided order, hashing when `createHashFn` is supplied.
     *
     * `createHashFn` is optional so pre-hashed (`SkillSource`) and unhashed (`ParserSource`)
     * extractors share the same writer without mutating or re-hashing chunks.
     *
     * @param {Object}           options
     * @param {Iterable<Object>} options.chunks       Chunks to serialize and write.
     * @param {Function}         [options.createHashFn] Optional legacy content-hash function.
     * @param {Object}           options.writeStream  JSONL output stream exposing `write()`.
     * @returns {Number} Number of chunks written.
     * @protected
     */
    writeChunks({chunks, createHashFn, writeStream}) {
        let count = 0;

        for (const chunk of chunks) {
            if (createHashFn) chunk.hash = createHashFn(chunk);
            writeStream.write(JSON.stringify(chunk) + '\n');
            count++
        }

        return count
    }

    /**
     * @summary Recursively walks a filesystem directory in deterministic sorted order and sums per-file counts.
     *
     * Entry sorting preserves `localeCompare` to match the legacy filesystem extractors byte-for-byte.
     *
     * @param {Object}   options
     * @param {String}   options.directoryPath     Absolute directory path to scan.
     * @param {Function} options.onFile            Async handler receiving `{absolutePath, entry, relativeEntryPath}` and returning a chunk count.
     * @param {String}   [options.relativePath=''] Relative path prefix joined onto each entry name.
     * @param {Function} [options.shouldVisit]     Optional predicate receiving `{absolutePath, entry, relativeEntryPath}`; return `false` to skip.
     * @returns {Promise<Number>} Sum of counts returned by `onFile`.
     * @protected
     */
    async walkRawDirectory({directoryPath, onFile, relativePath = '', shouldVisit}) {
        if (!await fs.pathExists(directoryPath)) return 0;

        const entries = (await fs.readdir(directoryPath, {withFileTypes: true}))
            .sort((a, b) => a.name.localeCompare(b.name));

        let count = 0;

        for (const entry of entries) {
            const absolutePath      = path.join(directoryPath, entry.name),
                  relativeEntryPath = path.join(relativePath, entry.name),
                  item              = {absolutePath, entry, relativeEntryPath};

            if (shouldVisit && !shouldVisit(item)) continue;

            if (entry.isDirectory()) {
                count += await this.walkRawDirectory({directoryPath: absolutePath, onFile, relativePath: relativeEntryPath, shouldVisit})
            } else if (entry.isFile()) {
                count += (await onFile(item)) || 0
            }
        }

        return count
    }
}

export default Neo.setupClass(Base);
