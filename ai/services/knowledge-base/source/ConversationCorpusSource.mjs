import Base from './Base.mjs';

/**
 * @summary Stable refusal codes for the conversation corpus extractor.
 * @type {Object<String,String>}
 */
export const CONVERSATION_CORPUS_ERROR_CODES = Object.freeze({
    duplicateConversation: 'KB_CORPUS_DUPLICATE_CONVERSATION',
    indexInvalid         : 'KB_CORPUS_INDEX_INVALID',
    indexRowUnqualified  : 'KB_CORPUS_INDEX_ROW_UNQUALIFIED',
    readerRequired       : 'KB_CORPUS_READER_REQUIRED'
});

/**
 * @summary The corpus root index — the only manifest a consumer trusts; index and files are one revision.
 * @type {String}
 */
export const CONVERSATION_CORPUS_INDEX_PATH = '_index.json';

// Match only the author/timestamp headings in github-workflow/sync/CONTENT_GRAMMAR.md.
// Discussions and pulls share their comment spelling. Only pulls can have reviews.
const
    COMMENT       = /^### `@[A-Za-z0-9_-]+` commented on \d{4}-\d{2}-\d{2}T[0-9:.Z+-]+\s*$/,
    ISSUE_COMMENT = /^### @[A-Za-z0-9_-]+ - \d{4}-\d{2}-\d{2}T[0-9:.Z+-]+\s*$/,
    REVIEW        = /^### `@[A-Za-z0-9_-]+` \(.+\) reviewed on \d{4}-\d{2}-\d{2}T[0-9:.Z+-]+\s*$/;

const FACETS = Object.freeze({
    discussions: Object.freeze({type: 'discussion', prefix: 'discussion', parserId: 'discussion-archive',   comment: COMMENT}),
    issues     : Object.freeze({type: 'ticket',     prefix: 'issue',      parserId: 'ticket-archive',       comment: ISSUE_COMMENT}),
    pulls      : Object.freeze({type: 'pull',       prefix: 'pr',         parserId: 'pull-request-archive', comment: COMMENT, review: REVIEW})
});

const
    HASH_INPUTS    = Object.freeze(['kind', 'name', 'content', 'sourcePath', 'parserId', 'parserVersion']),
    PARSER_VERSION = '1.0.0';

/**
 * @summary Yields the body, then each comment or review as a separately retrievable chunk.
 *
 * Walk offsets in the original text so a long conversation can emit its body without first
 * allocating every line and block. Only LF begins a new line in these archives. Bare section
 * headings, timeline events and threaded replies stay with the preceding element. The two
 * ordinal sequences are independent because they form part of the persisted chunk names.
 *
 * @param {String} content Archive markdown.
 * @param {{comment: RegExp, review?: RegExp}} facet Delimiters for the indexed type.
 * @yields {{kind: String, ordinal: Number, content: String}}
 * @private
 */
function* conversationElements(content, facet) {
    if (typeof content !== 'string') {
        throw new TypeError('ConversationCorpusSource: content must be a string')
    }

    const
        marker   = '### ',
        ordinals = {body: 0, comment: 0, review: 0};

    let kind = 'body', start = 0;

    for (let offset = content.indexOf(marker); offset !== -1; offset = content.indexOf(marker, offset + marker.length)) {
        if (offset && content[offset - 1] !== '\n') {
            continue
        }

        const
            end     = content.indexOf('\n', offset),
            heading = content.slice(offset, end === -1 ? undefined : end),
            next    = facet.review?.test(heading) ? 'review' : facet.comment.test(heading) ? 'comment' : null;

        if (next) {
            yield {kind, ordinal: ordinals[kind], content: content.slice(start, offset).trimEnd()};

            start = offset;
            kind  = next;
            ordinals[kind]++
        }
    }

    yield {kind, ordinal: ordinals[kind], content: content.slice(start).trimEnd()}
}

/**
 * @summary Creates a coded extractor refusal.
 * @param {String} code
 * @param {String} message
 * @param {Error} [cause]
 * @returns {Error}
 * @private
 */
function refuse(code, message, cause) {
    const error = new Error(message, cause ? {cause} : undefined);

    error.code = code;

    return error
}

/**
 * @summary Extracts GitHub conversations from the org corpus that `github-content-sync` publishes.
 *
 * The corpus is one repository holding every org repository's issues, pull requests and discussions
 * as markdown, one file per conversation, under `<origin>/{issues,pulls,discussions,archive/…}`, with
 * one root `_index.json` whose rows carry `{repoSlug, type, id, version, path}`. The Knowledge Base
 * ingests that repository as its **own** tenant: the ownership tuple `{tenantId, repoSlug}` is the
 * corpus repository's and is stamped by the server, never written here. The row's `repoSlug` is the
 * conversation's **origin** — a separate, display-grade fact that rides `customMeta`
 * and the chunk name, so two repositories can have distinct issues with the same number.
 *
 * Every identity comes from the index. A file the index does not name yields nothing — the retired
 * Sources minted an id from the filename, which is how an unqualified id would re-enter once the
 * index is authoritative. An index row without an origin refuses the whole invocation: a corpus that
 * has lost its origin column cannot be told apart from a single-origin one, and ingesting it would
 * collapse unrelated conversations that share a number.
 *
 * The extractor reads only through the route-bound revision reader. Because every chunk's identity
 * depends on `_index.json` — a file that does not change when a conversation file does — the built-in
 * descriptor is declared non-delta-safe and every linear advance is a full materialization.
 *
 * @class Neo.ai.services.knowledge-base.source.ConversationCorpusSource
 * @extends Neo.ai.services.knowledge-base.source.Base
 * @singleton
 */
class ConversationCorpusSource extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.knowledge-base.source.ConversationCorpusSource'
         * @protected
         */
        className: 'Neo.ai.services.knowledge-base.source.ConversationCorpusSource',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Extracts per-element conversation chunks from one route-scoped corpus revision.
     *
     * @param {Object} params
     * @param {Object} params.context Repository-bound invocation context.
     * @param {Object} [params.options] Canonical route options (`origins` narrows the selection).
     * @param {Object} params.writeStream JSONL output stream.
     * @param {Function} params.createHashFn Legacy content-hash function.
     * @returns {Promise<{count: Number, yieldedSourcePaths: String[], skippedSourcePaths: Object[]}>}
     */
    async extractFromRepository({context, options = {}, writeStream, createHashFn} = {}) {
        const reader = context?.repositoryReader;

        if (!reader || typeof reader.readText !== 'function') {
            throw refuse(
                CONVERSATION_CORPUS_ERROR_CODES.readerRequired,
                'ConversationCorpusSource repository extraction requires context.repositoryReader'
            )
        }

        const
            origins     = Array.isArray(options.origins) && options.origins.length ? new Set(options.origins) : null,
            index       = await this.loadIndex(reader),
            assignments = [...(context?.territory?.assignments || [])]
                .sort((left, right) => left.entry.sourcePath === right.entry.sourcePath
                    ? 0
                    : left.entry.sourcePath < right.entry.sourcePath ? -1 : 1),
            seen               = new Map(),
            yieldedSourcePaths = [],
            skippedSourcePaths = [];

        let count = 0;

        for (const assignment of assignments) {
            const sourcePath = assignment.entry.sourcePath;

            if (sourcePath === CONVERSATION_CORPUS_INDEX_PATH) {
                skippedSourcePaths.push({sourcePath, reason: 'index'});
                continue
            }

            const row = index.get(sourcePath);

            if (!row) {
                skippedSourcePaths.push({sourcePath, reason: 'unindexed'});
                continue
            }

            if (origins && !origins.has(row.repoSlug)) {
                skippedSourcePaths.push({sourcePath, reason: 'origin-not-selected'});
                continue
            }

            // Extraction walks files, but a chunk is keyed by conversation identity. Two artifacts for
            // one identity would land as two rows under one logical name, and a retrieval would return
            // one conversation's two renderings as corroborating evidence. Refusing costs a run; the
            // alternatives cost the substrate's trustworthiness.
            const identity = `${row.repoSlug}/${row.type}/${row.id}`;

            if (seen.has(identity)) {
                throw refuse(
                    CONVERSATION_CORPUS_ERROR_CODES.duplicateConversation,
                    `ConversationCorpusSource: ${identity} has more than one artifact ` +
                    `(${seen.get(identity)} and ${sourcePath}) — refusing to embed duplicate evidence ` +
                    'under one logical name. Repair the corpus first.'
                )
            }

            seen.set(identity, sourcePath);

            let content;

            try {
                content = await reader.readText(sourcePath)
            } catch (error) {
                if (error.code === 'KB_REVISION_READER_BINARY_BLOB') {
                    skippedSourcePaths.push({sourcePath, reason: 'binary'});
                    continue
                }

                throw error
            }

            const facet = FACETS[row.type];

            for (const element of conversationElements(content, facet)) {
                const chunk = this.createChunk({element, facet, row, sourcePath});

                chunk.hash = createHashFn(chunk);
                writeStream.write(JSON.stringify(chunk) + '\n');
                count++
            }

            yieldedSourcePaths.push(sourcePath)
        }

        return {count, yieldedSourcePaths, skippedSourcePaths}
    }

    /**
     * @summary Reads the root index through the route's reader and keys its rows by corpus path.
     *
     * A reader whose route does not declare `_index.json` refuses the read with
     * `KB_REVISION_READER_PATH_OUTSIDE_SCOPE`; that refusal is the contract, not a defect.
     *
     * @param {Object} reader Route-scoped repository revision reader.
     * @returns {Promise<Map<String,{repoSlug: String, type: String, id: Number, version: String|null}>>}
     * @protected
     */
    async loadIndex(reader) {
        const text = await reader.readText(CONVERSATION_CORPUS_INDEX_PATH);

        let rows;

        try {
            rows = JSON.parse(text)
        } catch (error) {
            throw refuse(CONVERSATION_CORPUS_ERROR_CODES.indexInvalid, 'Corpus root index must contain valid JSON', error)
        }

        if (!Array.isArray(rows)) {
            throw refuse(CONVERSATION_CORPUS_ERROR_CODES.indexInvalid, 'Corpus root index must be an array of rows')
        }

        const byPath = new Map();

        rows.forEach((row, position) => {
            const
                repoSlug = typeof row?.repoSlug === 'string' ? row.repoSlug.trim() : '',
                path     = typeof row?.path === 'string'
                    ? row.path.trim().replace(/\\/gu, '/').replace(/^\.?\//u, '')
                    : '';

            if (!repoSlug) {
                throw refuse(
                    CONVERSATION_CORPUS_ERROR_CODES.indexRowUnqualified,
                    `Corpus index row ${position} (${path || 'no path'}) declares no repository origin`
                )
            }

            if (typeof row.type !== 'string' || !Object.hasOwn(FACETS, row.type) ||
                !Number.isSafeInteger(row.id) || row.id < 1 || !path) {
                throw refuse(
                    CONVERSATION_CORPUS_ERROR_CODES.indexInvalid,
                    `Corpus index row ${position} needs a known type, a positive integer id and a path`
                )
            }

            if (byPath.has(path)) {
                throw refuse(
                    CONVERSATION_CORPUS_ERROR_CODES.indexInvalid,
                    `Corpus index declares '${path}' more than once`
                )
            }

            byPath.set(path, Object.freeze({
                repoSlug,
                type   : row.type,
                id     : row.id,
                version: typeof row.version === 'string' && row.version.trim() ? row.version.trim() : null
            }))
        });

        return byPath
    }

    /**
     * @summary Creates one parsed chunk for a conversation element.
     *
     * Ownership (`tenantId`, `repoSlug`) is deliberately absent: the server stamps the tenant's tuple.
     * The origin is display-grade provenance in `customMeta` and part of the name, hence of the hash.
     *
     * @param {Object} params
     * @param {{kind: String, ordinal: Number, content: String}} params.element
     * @param {Object} params.facet
     * @param {{repoSlug: String, type: String, id: Number, version: String|null}} params.row
     * @param {String} params.sourcePath
     * @returns {Object}
     * @protected
     */
    createChunk({element, facet, row, sourcePath}) {
        const suffix = element.kind === 'body' ? 'body' : `${element.kind}-${element.ordinal}`;

        return {
            schemaVersion: '1.0.0',
            sourcePath,
            source       : sourcePath,
            content      : element.content,
            hashInputs   : [...HASH_INPUTS],
            parserId     : facet.parserId,
            parserVersion: PARSER_VERSION,
            rootKind     : 'external-source',
            kind         : facet.type,
            type         : facet.type,
            name         : `${row.repoSlug}/${facet.prefix}-${row.id}#${suffix}`,
            customMeta   : {
                origin : row.repoSlug,
                facet  : row.type,
                id     : row.id,
                version: row.version,
                element: element.kind,
                ordinal: element.ordinal
            }
        }
    }
}

export default Neo.setupClass(ConversationCorpusSource);
