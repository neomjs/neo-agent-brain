import fs                            from 'fs-extra';
import TextEmbeddingService          from '../memory-core/TextEmbeddingService.mjs';
import mcConfig                      from '../../mcp/server/memory-core/config.mjs';
import aiConfig                      from '../../mcp/server/knowledge-base/config.mjs';
import Base                          from 'neo.mjs/src/core/Base.mjs';
import ChromaManager                 from './ChromaManager.mjs';
import {describeRetrievalProvenance} from './retrievalProvenance.mjs';
import RequestContextService         from '../../mcp/server/shared/services/RequestContextService.mjs';
import {normalizeTenantId}           from '../shared/conceptIdentity.mjs';
import {withQueryInstruction}        from '../shared/vector/embeddingQueryInstruction.mjs';
import dotenv                        from 'dotenv';
import path                          from 'path';
import KBRecorderService             from './KBRecorderService.mjs';
import {
    EVIDENCED_ADR_TERRITORY_ROOTS,
    coreRepoForFileRoot
} from './helpers/coreCorpusProfilePlan.mjs';

const {queryScoreWeights} = aiConfig;

const insideNeo = process.env.npm_package_name?.includes('neo.mjs') ?? false;

const lexicalRescueExtensions = new Set(['.js', '.json', '.md', '.mjs', '.yaml', '.yml']);
const lexicalRescueSkipDirs   = new Set([
    '.git',
    '.neo-ai-data',
    'coverage',
    'dist',
    'docs/output',
    'node_modules',
    'playwright-report',
    'test-results'
]);
const codeTermRescueRoots     = ['ai/services', 'ai/mcp/server', 'ai/graph'];
const codeTermRescueFileLimit = 1000;
const engineSubmodulePath     = path.join('node_modules', 'neo.mjs');
const coreBaseSourcePattern   = /(?:^|\/)src\/core\/base\.mjs$/i;
const guideStopWords          = new Set([
    'about', 'after', 'all', 'also', 'and', 'any', 'are', 'been', 'before', 'between', 'both', 'can',
    'could', 'did', 'does', 'each', 'either', 'for', 'from', 'had', 'has', 'have', 'how', 'into',
    'its', 'may', 'more', 'most', 'must', 'not', 'only', 'other', 'our', 'out', 'over', 'same',
    'should', 'some', 'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these',
    'they', 'this', 'those', 'through', 'under', 'use', 'used', 'using', 'was', 'were', 'what',
    'when', 'where', 'which', 'while', 'who', 'why', 'will', 'with', 'within', 'without', 'would',
    'your'
]);
const sourceLikeTypeAliases = {
    src: ['src', 'brain-source', 'ai-infrastructure']
};

dotenv.config({
    path : insideNeo ? path.resolve(aiConfig.neoRootDir, '.env') : path.resolve(aiConfig.neoRootDir, '../../.env'),
    quiet: true
});

/**
 * @summary Performs semantic search against the knowledge base.
 *
 * This service is responsible for performing semantic search against the knowledge base.
 * It takes a natural language query, generates an embedding for it, and queries the
 * ChromaDB vector store. It then applies a sophisticated scoring and ranking algorithm
 * to the results to provide the most relevant source files to the user.
 *
 * @class Neo.ai.services.knowledge-base.QueryService
 * @extends Neo.core.Base
 * @singleton
 */
class QueryService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.knowledge-base.QueryService'
         * @protected
         */
        className: 'Neo.ai.services.knowledge-base.QueryService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * Ensures the service is ready by waiting for ChromaManager.
     * @returns {Promise<void>}
     */
    async initAsync() {
        await super.initAsync();
        await ChromaManager.ready();
    }

    /**
     * Retrieves the static class hierarchy from the pre-generated JSON file.
     * @param {Object} params
     * @param {String} params.root Root class name to filter the hierarchy (e.g., 'Neo.component.Base').
     * @returns {Promise<Object>} The class hierarchy map or subtree.
     */
    async getClassHierarchy({root} = {}) {
        if (!root) {
            throw new Error('The "root" parameter is required to prevent excessive context payload. Please specify a root class (e.g., "Neo.component.Base").');
        }

        // Named remedy, because the previous one ("sync the knowledge base first") pointed at the
        // wrong operation: a KB sync CONSUMES this file, it does not produce it. The producer is
        // `generate-docs-json`. And since the file is tracked (see `.gitignore`), absence is a
        // checkout or container-plane fault rather than a missing build step.
        if (!await fs.pathExists(aiConfig.hierarchyPath)) {
            throw new Error(
                `Class hierarchy file not found at ${aiConfig.hierarchyPath}. It is tracked in git, so ` +
                `absence indicates an incomplete checkout or a container plane that does not carry it. ` +
                `Regenerate with \`npm run generate-docs-json\` — a knowledge-base sync consumes this file ` +
                `and cannot create it.`
            );
        }

        const hierarchy = await fs.readJson(aiConfig.hierarchyPath);

        // If a root is specified, find all subclasses recursively
        const subtree = {};
        const queue   = [root];

        // Include the root itself if it exists (parent is the value)
        if (Object.hasOwn(hierarchy, root)) {
            subtree[root] = hierarchy[root];
        }

        while (queue.length > 0) {
            const currentParent = queue.shift();

            Object.entries(hierarchy).forEach(([className, parentName]) => {
                if (parentName === currentParent) {
                    subtree[className] = parentName;
                    queue.push(className);
                }
            });
        }

        if (Object.keys(subtree).length === 0 && !Object.hasOwn(hierarchy, root)) {
             return { message: `Class '${root}' found in hierarchy, but it has no subclasses or entry.` };
        }

        return subtree;
    }

    /**
     * Performs a semantic search on the knowledge base using a natural language query.
     * Returns a scored and ranked list of the most relevant source files.
     * @param {String}  query                         The natural language search query.
     * @param {String}  [type='all']                  The content type to filter by. Valid values: 'all', 'blog', 'guide', 'src', 'example', 'ticket', 'release'.
     * @param {Number}  [limit=25]                    The maximum number of results to return.
     * @param {Boolean} [includeMetadata=false]       Internal hydration flag for RAG synthesis callers.
     * @returns {Promise<Object>} A promise that resolves to the query results object.
     */
    async queryDocuments({query, type='all', limit=25, includeMetadata=false}) {
        if (!query) {
            throw new Error('A query string must be provided.');
        }

        const collection           = await ChromaManager.getKnowledgeBaseCollection();
        const instructedQuery      = withQueryInstruction(query, mcConfig.embeddingProvider);
        const queryEmbeddingValues = await TextEmbeddingService.embedText(instructedQuery, mcConfig.embeddingProvider, {
            operationLabel          : 'knowledge base query embedding',
            operationStage          : 'kb-query-embedding',
            providerActivityRecorder: KBRecorderService,
            service                 : 'knowledge-base'
        });
        const queryLower = query.toLowerCase();

        // Read-side tenant filter: a requester retrieves its own tenant's chunks plus
        // Neo's curated `neo-shared` corpus. The requester is derived server-side from the
        // authenticated request context (`tenantId` when explicitly bound for dual-membership
        // principals, else `userId`) — never from a client-supplied parameter (a forged
        // `tenantId` query arg is therefore ignored). No request context (stdio single-tenant
        // / offline daemon) → no tenant filter, byte-equivalent with the legacy behavior.
        const requesterTenantId           = this.resolveRequesterTenantScope();
        const queryOptions                = this.createQueryOptions({queryEmbeddingValues, requesterTenantId, type});
        const queryResults                = await Promise.all(queryOptions.map(options => collection.query(options)));
        const sourceScores                = {};
        const sourceMetadata              = {};
        const sourceChunks                = {};
        const metadatas                   = this.dedupeCandidateMetadatas(
            queryResults
                .flatMap(result => result.metadatas?.[0] || [])
                .filter(metadata => this.isAdmittedMetadata(metadata))
        );
        const queryWords                  = this.getQueryWords(queryLower);
        const seenBaseBonusSources        = new Set();
        const seenInheritanceChildSources = new Set();
        const ancestorBoostTotals         = new Map();
        const guideBonusTotals            = new Map();
        const explicitCoreBaseQuery       = queryLower.includes('core/base') || queryLower.includes('neo.core.base');

        metadatas.forEach((metadata, index) => {
            if (!metadata.source || metadata.source === 'unknown') return;
            if (!this.isAdmittedMetadata(metadata)) return;

            let   score           = (metadatas.length - index) * queryScoreWeights.baseIncrement;
            const sourcePath      = metadata.source;
            const sourcePathLower = sourcePath.toLowerCase();
            const fileName        = sourcePath.split('/').pop().toLowerCase();
            const nameLower       = (metadata.name || '').toLowerCase();

            // Chroma returns chunk metadata in relevance order. Keep the highest-ranked
            // source metadata available for SearchService hydration and aggregate distinct
            // matched chunk contents in relevance order for the selected document's provenance.
            if (!sourceMetadata[sourcePath]) {
                sourceMetadata[sourcePath] = {...metadata};
            }

            const chunkContent = typeof metadata.content === 'string' && metadata.content.trim()
                ? metadata.content
                : '';

            if (chunkContent && this.isSameSourceDocument(sourceMetadata[sourcePath], metadata)) {
                if (!sourceChunks[sourcePath]) {
                    sourceChunks[sourcePath] = [];
                }
                if (!sourceChunks[sourcePath].includes(chunkContent)) {
                    sourceChunks[sourcePath].push(chunkContent);
                }
            }

            const chunkContentLower   = chunkContent.toLowerCase();
            let   guideContentMatched = false;
            let   conceptContentMatch = false;

            queryWords.forEach(queryWord => {
                const keyword         = queryWord;
                const keywordSingular = keyword.endsWith('s') ? keyword.slice(0, -1) : keyword;

                if (keywordSingular.length > 2) {
                    if (sourcePathLower.includes(`/${keywordSingular}/`)) score += queryScoreWeights.sourcePathMatch;
                    if (fileName.includes(keywordSingular)) score += queryScoreWeights.fileNameMatch;

                    // Old JSDoc based check: metadata.type === 'class'
                    // New SourceParser check: metadata.className exists
                    if (metadata.className && metadata.className.toLowerCase().includes(keywordSingular)) {
                         score += queryScoreWeights.classNameMatch;
                    }

                    const isDomainKeyword = !guideStopWords.has(keyword) && !guideStopWords.has(keywordSingular);

                    if (metadata.type === 'guide' && isDomainKeyword) {
                        const matchedGuideTerm = sourcePathLower.includes(`/${keywordSingular}/`)
                            || fileName.includes(keywordSingular)
                            || nameLower.includes(keywordSingular)
                            || (!guideContentMatched && chunkContentLower.includes(keywordSingular) && (guideContentMatched = true));

                        if (matchedGuideTerm) {
                            const priorGuideBonus = guideBonusTotals.get(sourcePath) || 0;
                            const guideGrant      = Math.min(
                                queryScoreWeights.guideMatch,
                                Math.max(0, queryScoreWeights.guideMatch * 3 - priorGuideBonus)
                            );

                            if (guideGrant > 0) {
                                score += guideGrant;
                                guideBonusTotals.set(sourcePath, priorGuideBonus + guideGrant);
                            }
                        }
                    }

                    if (metadata.type === 'concept' && isDomainKeyword) {
                        if (sourcePathLower.includes(`/${keywordSingular}/`) || fileName.includes(keywordSingular) || nameLower.includes(keywordSingular)) {
                            score += queryScoreWeights.conceptMatch;
                        } else if (!conceptContentMatch && chunkContentLower.includes(keywordSingular)) {
                            score += queryScoreWeights.conceptMatch;
                            conceptContentMatch = true;
                        }
                    }

                    if (metadata.type === 'blog') {
                        score += queryScoreWeights.blogMatch;
                        if (nameLower.includes(keywordSingular)) score += queryScoreWeights.guideMatch;
                    }

                    const nameParts = nameLower.split('.');
                    if (nameParts.includes(keywordSingular)) score += queryScoreWeights.namePartMatch;
                }
            });

            if (metadata.type === 'ticket' && type === 'all') score += queryScoreWeights.ticketPenalty;
            if (metadata.type === 'pull' && type === 'all') score += queryScoreWeights.pullPenalty;
            if (metadata.type === 'release') score += queryScoreWeights.releasePenalty;
            if (fileName.endsWith('base.mjs') && !seenBaseBonusSources.has(sourcePath)) {
                score += queryScoreWeights.baseFileBonus;
                seenBaseBonusSources.add(sourcePath);
            }
            // A corpus note's name carries its origin (`neo/v13.1.0`), an engine note's does not
            if (metadata.type === 'release' && queryLower.startsWith('v') && (nameLower === queryLower || nameLower.endsWith(`/${queryLower}`))) score += queryScoreWeights.releaseExactMatch;

            sourceScores[sourcePath] = (sourceScores[sourcePath] || 0) + score;

            if (!seenInheritanceChildSources.has(sourcePath)) {
                seenInheritanceChildSources.add(sourcePath);

                const inheritanceChain = JSON.parse(metadata.inheritanceChain || '[]');
                const isBrainChild     = sourcePathLower.startsWith('ai/')
                    || metadata.type === 'brain-source'
                    || metadata.type === 'ai-infrastructure';
                let boost = queryScoreWeights.inheritanceBoost;

                inheritanceChain.forEach(parent => {
                    if (parent.source) {
                        const isCoreBase = coreBaseSourcePattern.test(parent.source);

                        if (!isCoreBase || !isBrainChild || explicitCoreBaseQuery) {
                            const maxCap = isCoreBase && !explicitCoreBaseQuery
                                ? Math.floor(queryScoreWeights.inheritanceBoost * 0.5)
                                : queryScoreWeights.inheritanceBoost * 6;
                            const priorBoost = ancestorBoostTotals.get(parent.source) || 0;
                            const headroom   = Math.max(0, maxCap - priorBoost);
                            const grant      = Math.min(boost, headroom);

                            if (grant > 0) {
                                sourceScores[parent.source] = (sourceScores[parent.source] || 0) + grant;
                                ancestorBoostTotals.set(parent.source, priorBoost + grant);
                            }
                        }
                    }
                    boost = Math.floor(boost * queryScoreWeights.inheritanceDecay);
                });
            }
        });

        // How many sources vector retrieval contributed, captured BEFORE the rescue runs. Rescue both adds
        // new sources and boosts existing ones, so after the fact the two are indistinguishable — and that
        // indistinguishability is the defect: with an empty collection this method still returned results,
        // scores and a topResult, from rescue alone, in a response shape identical to a grounded answer.
        const vectorSourceCount = Object.keys(sourceScores).length;

        await this.addLexicalRescueScores({
            query,
            queryLower,
            queryWords,
            sourceMetadata,
            sourceScores,
            type
        });

        if (Object.keys(sourceScores).length === 0) {
            return {message: 'No results found for your query and type.'};
        }

        const sortedSources = Object.entries(sourceScores).sort(([, a], [, b]) => b - a);
        const finalScores   = {};
        const topSourceDirs = sortedSources.slice(0, 5).map(([source]) => path.dirname(source));

        sortedSources.forEach(([source, score]) => {
            let   finalScore = score;
            const sourceDir  = path.dirname(source);
            if (topSourceDirs.includes(sourceDir)) {
                finalScore *= 1.1;
            }
            finalScores[source] = finalScore;
        });

        const finalSorted = Object.entries(finalScores)
            .sort(([, a], [, b]) => b - a)
            .slice(0, limit)
            .map(([source, score]) => {
                const result = {source, score: score.toFixed(0)};

                if (includeMetadata) {
                    const metadata = sourceMetadata[source] ? {...sourceMetadata[source]} : {};
                    const chunks   = sourceChunks[source];

                    if (Array.isArray(chunks) && chunks.length > 1) {
                        metadata.content = chunks.join('\n\n');
                    }

                    result.metadata = metadata;
                }

                return result;
            });

        if (finalSorted.length > 0) {
            // The provenance decision lives in `describeRetrievalProvenance` so it can be witnessed
            // without a Chroma collection; this method owns capturing the count at the right moment
            // and nothing else. `vectorSourceCount` was read BEFORE the rescue merge above, which is
            // the ordering the whole signal depends on.
            return {
                topResult: finalSorted[0].source,
                results  : finalSorted,
                retrieval: describeRetrievalProvenance(vectorSourceCount)
            };
        }

        return {message: 'No relevant source files found after scoring.'};
    }

    /**
     * @summary Builds Chroma query option objects for a request.
     *
     * Broad `type='all'` searches are stratified before Chroma retrieval so historical
     * conversations cannot monopolize the candidate set before current source/docs reach
     * the hybrid scorer.
     *
     * @param {Object} options
     * @param {Number[][]} options.queryEmbeddingValues Query embedding payload.
     * @param {String|null} options.requesterTenantId Authenticated requester tenant.
     * @param {String} options.type Requested KB content type.
     * @returns {Object[]} Chroma query option objects.
     */
    createQueryOptions({queryEmbeddingValues, requesterTenantId, type}) {
        if (type === 'all') {
            return this.createBroadQueryOptions({queryEmbeddingValues, requesterTenantId});
        }

        return [
            this.createQueryOption({
                queryEmbeddingValues,
                requesterTenantId,
                typeFilter: this.resolveTypeFilter(type),
                nResults  : aiConfig.nResults
            })
        ];
    }

    /**
     * @summary Builds source-tiered Chroma queries for broad KB searches.
     * @param {Object} options
     * @returns {Object[]} Chroma query option objects.
     */
    createBroadQueryOptions({queryEmbeddingValues, requesterTenantId}) {
        const pools = Array.isArray(aiConfig.queryCandidatePools) ? aiConfig.queryCandidatePools : [];

        const activePools = pools.filter(pool => this.isCandidatePoolActive(pool));

        if (activePools.length === 0) {
            return [
                this.createQueryOption({
                    queryEmbeddingValues,
                    requesterTenantId,
                    nResults: aiConfig.nResults
                })
            ];
        }

        const total     = Math.max(1, Number(aiConfig.nResults) || 1);
        let   allocated = 0;

        return activePools
            .map((pool, index) => {
                const isLast     = index === activePools.length - 1;
                const rawResults = pool.nResults ?? (
                    isLast ? total - allocated : Math.floor(total * (pool.share ?? 0))
                );
                const nResults = Math.max(1, Math.min(total, rawResults));
                allocated += nResults;

                return this.createQueryOption({
                    queryEmbeddingValues,
                    requesterTenantId,
                    typeFilter: pool.types,
                    nResults
                });
            });
    }

    /**
     * @summary Checks whether a configured broad-query candidate pool can run.
     *
     * A pool with omitted `types` is intentionally valid: it is the bounded fallback lane for
     * tenant-ingested custom parser kinds (`module-context`, `cpp-function`, `proto-message`,
     * etc.) that are not part of Neo's curated source taxonomy.
     *
     * @param {Object} pool Candidate pool config entry.
     * @returns {Boolean} True when the pool should be queried.
     */
    isCandidatePoolActive(pool) {
        if (!pool || typeof pool !== 'object') {
            return false;
        }

        if (!Object.hasOwn(pool, 'types') || pool.types == null) {
            return true;
        }

        return Array.isArray(pool.types) && pool.types.length > 0;
    }

    /**
     * @summary Returns true when a KB metadata row passes concept admission checks.
     * @param {Object|null|undefined} metadata Chroma row metadata.
     * @returns {Boolean} True when the row is non-empty and not an unvalidated concept candidate.
     */
    isAdmittedMetadata(metadata) {
        return Boolean(
            metadata
            && !(metadata.type === 'concept' && (metadata.validated === false || metadata.validated === 'false'))
        );
    }

    /**
     * @summary Removes exact duplicate Chroma candidates returned by overlapping pools.
     *
     * The broad fallback lane intentionally queries without a type predicate, so it can return
     * the same high-similarity chunk already seen in a typed pool. Keep distinct chunks from the
     * same source, but avoid double-counting the same metadata row.
     *
     * @param {Object[]} metadatas Flattened Chroma metadata candidates.
     * @returns {Object[]} Deduplicated metadata candidates.
     */
    dedupeCandidateMetadatas(metadatas) {
        const seen = new Set();

        return metadatas.filter(metadata => {
            const key = [
                metadata?.tenantId || '',
                metadata?.repoSlug || '',
                metadata?.rootKind || '',
                metadata?.extractionIdentity || '',
                metadata?.source || '',
                metadata?.type || '',
                metadata?.name || '',
                metadata?.content || metadata?.description || '',
                metadata?.line_start || '',
                metadata?.line_end || ''
            ].join('\u001f');

            if (seen.has(key)) {
                return false;
            }

            seen.add(key);
            return true;
        });
    }

    /**
     * @summary Checks whether a candidate chunk belongs to the selected source document provenance.
     * @param {Object} anchorMetadata Selected top-ranked metadata for a source path.
     * @param {Object} candidateMetadata Candidate chunk metadata for the same source path.
     * @returns {Boolean} True when source, tenant, repository, rootKind, and extractionIdentity match.
     */
    isSameSourceDocument(anchorMetadata, candidateMetadata) {
        if (!anchorMetadata || !candidateMetadata) {
            return false;
        }

        return (
            String(anchorMetadata.source || '') === String(candidateMetadata.source || '')
            && String(anchorMetadata.tenantId || '') === String(candidateMetadata.tenantId || '')
            && String(anchorMetadata.repoSlug || '') === String(candidateMetadata.repoSlug || '')
            && String(anchorMetadata.rootKind || '') === String(candidateMetadata.rootKind || '')
            && String(anchorMetadata.extractionIdentity || '') === String(candidateMetadata.extractionIdentity || '')
        );
    }

    /**
     * @summary Builds one Chroma query option with a valid optional where clause.
     * @param {Object} options
     * @returns {Object} Chroma query options.
     */
    createQueryOption({queryEmbeddingValues, requesterTenantId, typeFilter, nResults}) {
        const where  = this.createWhereClause({requesterTenantId, typeFilter});
        const option = {
            queryEmbeddings: [queryEmbeddingValues],
            nResults
        };

        if (where) {
            option.where = where;
        }

        return option;
    }

    /**
     * @summary Resolves the server-side read tenant scope for KB queries.
     *
     * Authenticated requests return their effective tenant ID (`tenantId` else `userId`). An
     * active request context without a login (e.g. `RequestContextService.run({})`) fails closed
     * to core-only (`aiConfig.defaultTenantId`). Explicit daemon contexts or unbound legacy
     * single-tenant stdio calls return `undefined` (no tenant filter).
     * @returns {String|undefined}
     * @protected
     */
    resolveRequesterTenantScope() {
        if (RequestContextService.isDaemon?.()) {
            return undefined;
        }

        const effective = RequestContextService.getEffectiveTenantId();
        if (effective) {
            return effective;
        }

        return RequestContextService.get() !== undefined
            ? aiConfig.defaultTenantId
            : undefined;
    }

    /**
     * @summary Creates a Chroma metadata filter without emitting invalid empty objects.
     * @param {Object} options
     * @returns {Object|undefined} Chroma where clause.
     */
    createWhereClause({requesterTenantId, typeFilter}) {
        const clauses = [];

        if (typeFilter) {
            clauses.push(Array.isArray(typeFilter) ? {type: {$in: typeFilter}} : {type: typeFilter});
        }

        if (requesterTenantId) {
            const allowedTenants = requesterTenantId === aiConfig.defaultTenantId
                ? [aiConfig.defaultTenantId]
                : [requesterTenantId, aiConfig.defaultTenantId];
            clauses.push({tenantId: {$in: allowedTenants}});
        }

        if (clauses.length === 0) {
            return undefined;
        }

        return clauses.length === 1 ? clauses[0] : {$and: clauses};
    }

    /**
     * @summary Resolves a walk-reached file under the caller's type and tenant permissions.
     * A qualified FILE pins its own scope. A curated shared file pins the repository named by the
     * projection. Older edges without a root retain the regular read filter. A lookup error reaches
     * {@link buildKbFileResolveCandidate}, which fails closed.
     * @param {String} source Repository-relative graph path (e.g. `src/vdom/Helper.mjs`).
     * @param {String} [type='all'] The caller's content-type filter.
     * @param {Object} [options] Tenant FILE scope `{tenantId, repoSlug}` or a curated core file's `{targetRoot}`.
     * @returns {Promise<{name: String, source: String, score: null, metadata: Object}|null>}
     */
    async findDocBySource(source, type = 'all', {repoSlug = null, tenantId = null, targetRoot = null} = {}) {
        if (!source) return null;

        const
            requesterTenantId = this.resolveRequesterTenantScope(),
            coreRepo          = tenantId || repoSlug ? null : coreRepoForFileRoot(targetRoot),
            targetTenantId    = coreRepo ? aiConfig.defaultTenantId : normalizeTenantId(tenantId),
            targetRepo        = coreRepo || repoSlug,
            typeFilter        = this.resolveTypeFilter(type);

        if (targetRoot && !tenantId && !repoSlug && !coreRepo) return null;

        if (targetTenantId && requesterTenantId && targetTenantId !== requesterTenantId && targetTenantId !== aiConfig.defaultTenantId) {
            return null
        }

        const
            readFilter = this.createWhereClause({requesterTenantId: targetTenantId ? null : requesterTenantId, typeFilter}),
            filter     = readFilter ? [readFilter] : [],
            collection = await ChromaManager.getKnowledgeBaseCollection();

        if (targetTenantId) filter.push({tenantId: targetTenantId});
        if (targetRepo)     filter.push({repoSlug: targetRepo});

        // Prefer the Engine profile's relative sourcePath. Older rows have only a bare source.
        // Both lookups use the same tenant, repository and type constraints.
        const paths = coreRepo && targetRoot === 'neo.mjs'
            ? [[{sourcePath: source}, {rootKind: 'neo-workspace'}], [{source}]]
            : [[{source}]];

        const pageLimit = 25;

        for (const pathFilter of paths) {
            const clauses = [...filter, ...pathFilter],
                  where   = clauses.length === 1 ? clauses[0] : {$and: clauses},
                  seenIds = new Set();

            for (let offset = 0; ; offset += pageLimit) {
                const getOptions = offset === 0
                    ? {where, limit: pageLimit, include: ['metadatas']}
                    : {where, limit: pageLimit, offset, include: ['metadatas']};
                const result    = await collection.get(getOptions),
                      metadatas = Array.isArray(result?.metadatas) ? result.metadatas : [],
                      ids       = Array.isArray(result?.ids) ? result.ids : [],
                      metadata  = metadatas.find(item => this.isAdmittedMetadata(item));

                if (metadata) {
                    return {
                        name  : source.split('/').pop(),
                        source: metadata.source || source,
                        score : null,
                        metadata
                    }
                }

                if (metadatas.length < pageLimit || ids.length === 0) {
                    break;
                }

                let newIdsCount = 0;
                for (const id of ids) {
                    if (!seenIds.has(id)) {
                        seenIds.add(id);
                        newIdsCount++;
                    }
                }

                if (newIdsCount === 0) {
                    break;
                }
            }
        }

        return null
    }

    /**
     * @summary Resolves public query type aliases into indexed KB type filters.
     * @param {String} type Requested content type.
     * @returns {String|String[]|null} Chroma type filter.
     */
    resolveTypeFilter(type) {
        if (!type || type === 'all') {
            return null;
        }

        return sourceLikeTypeAliases[type] || type;
    }

    /**
     * @summary Checks whether an indexed type belongs to a requested filter.
     * @param {String} candidateType Indexed content type.
     * @param {String|String[]|null} typeFilter Requested type filter.
     * @returns {Boolean} True when the candidate type is allowed.
     */
    matchesTypeFilter(candidateType, typeFilter) {
        if (!typeFilter) {
            return true;
        }

        return Array.isArray(typeFilter) ? typeFilter.includes(candidateType) : candidateType === typeFilter;
    }

    /**
     * @summary Normalizes query text into scoring words while preserving numerical anchors.
     * @param {String} queryLower Lower-cased query string.
     * @returns {String[]} Query words longer than two characters.
     */
    getQueryWords(queryLower) {
        return queryLower.replace(/[^a-z0-9 ]/g, ' ').split(' ').filter(w => w.length > 2);
    }

    /**
     * @summary Adds bounded local-source rescue scores for high-specificity exact anchors.
     *
     * Vector retrieval remains the primary path. This rescue only contributes default Neo
     * checkout sources when the user names concrete local anchors such as file paths,
     * filenames, guide titles, or code-ish identifiers. It protects `ask_knowledge_base`
     * from sounding like current repo evidence is absent when the semantic top-k omits an
     * exact Brain / graph substrate file.
     *
     * @param {Object} options
     * @param {String} options.query Full query string.
     * @param {String} options.queryLower Lower-cased query.
     * @param {String[]} options.queryWords Tokenized query words.
     * @param {Object} options.sourceMetadata Mutable source metadata map.
     * @param {Object} options.sourceScores Mutable source score map.
     * @param {String} options.type Requested content type.
     * @returns {Promise<void>}
     */
    async addLexicalRescueScores({query, queryLower, queryWords, sourceMetadata, sourceScores, type}) {
        const candidates = await this.getLexicalRescueCandidates({query, queryLower, queryWords, type});
        const rescueBase = queryScoreWeights.lexicalRescueMatch || queryScoreWeights.sourcePathMatch * 80;
        const typeFilter = this.resolveTypeFilter(type);

        candidates.forEach(candidate => {
            if (!this.matchesTypeFilter(candidate.type, typeFilter)) {
                return;
            }

            sourceScores[candidate.source] = (sourceScores[candidate.source] || 0) + rescueBase + candidate.score;

            if (!sourceMetadata[candidate.source]) {
                sourceMetadata[candidate.source] = {
                    source              : candidate.source,
                    type                : candidate.type,
                    name                : candidate.name || path.basename(candidate.source),
                    repoSlug            : aiConfig.defaultRepoSlug,
                    tenantId            : aiConfig.defaultTenantId,
                    inheritanceChain    : '[]',
                    lexicalRescueReasons: candidate.reasons.join(', ')
                };
            }
        });
    }

    /**
     * @summary Returns local filesystem roots searched by lexical rescue (primary checkout + installed Engine package).
     * @returns {String[]} Ordered absolute root paths.
     */
    getLexicalRescueRoots() {
        const primaryRoot = path.resolve(aiConfig.neoRootDir);
        const engineRoot  = path.resolve(primaryRoot, engineSubmodulePath);

        return engineRoot !== primaryRoot ? [primaryRoot, engineRoot] : [primaryRoot];
    }

    /**
     * @summary Resolves a relative rescue path across the primary checkout and installed Engine package.
     * @param {String} relativePath Normalized repo-relative path.
     * @returns {Promise<{root: String, absolutePath: String, isEngineFallback: Boolean}|null>} Resolved target or null.
     */
    async resolveRescueTarget(relativePath) {
        const roots = this.getLexicalRescueRoots();

        for (let index = 0; index < roots.length; index++) {
            const root         = roots[index];
            const absolutePath = path.resolve(root, relativePath);

            if ((absolutePath === root || absolutePath.startsWith(root + path.sep)) && await fs.pathExists(absolutePath)) {
                return {
                    root,
                    absolutePath,
                    isEngineFallback: index > 0
                };
            }
        }

        return null;
    }

    /**
     * @summary Finds local Neo sources named directly by path, filename, guide title, or code term.
     * @param {Object} options
     * @param {String} options.query Full query string.
     * @param {String} options.queryLower Lower-cased query.
     * @param {String[]} options.queryWords Tokenized query words.
     * @param {String} options.type Requested content type.
     * @returns {Promise<Object[]>} Local rescue candidates.
     */
    async getLexicalRescueCandidates({query, queryLower, queryWords, type}) {
        const candidateMap = new Map();
        const typeFilter   = this.resolveTypeFilter(type);
        const addCandidate = async (source, reason, score = 0) => {
            const normalizedSource = this.normalizeSourcePath(source);

            if (!normalizedSource || !lexicalRescueExtensions.has(path.extname(normalizedSource).toLowerCase())) {
                return;
            }

            const resolvedTarget = await this.resolveRescueTarget(normalizedSource);
            if (!resolvedTarget) {
                return;
            }

            const candidateType = resolvedTarget.isEngineFallback && normalizedSource.startsWith('src/')
                ? 'src'
                : this.inferSourceType(normalizedSource);

            if (!this.matchesTypeFilter(candidateType, typeFilter)) {
                return;
            }

            const existing = candidateMap.get(normalizedSource) || {
                source : normalizedSource,
                type   : candidateType,
                name   : path.basename(normalizedSource),
                reasons: [],
                score  : 0
            };

            if (!existing.reasons.includes(reason)) {
                existing.reasons.push(reason);
            }

            existing.score += score;
            candidateMap.set(normalizedSource, existing);
        };

        await this.addGuideTitleRescues({addCandidate, queryLower, queryWords});
        await this.addPathHintRescues({addCandidate, query});
        await this.addFilenameHintRescues({addCandidate, query});
        await this.addCodeTermRescues({addCandidate, query, type});

        return Array.from(candidateMap.values());
    }

    /**
     * @summary Rescues guide files whose `learn/tree.json` title is explicitly named.
     * @param {Object} options
     * @returns {Promise<void>}
     */
    async addGuideTitleRescues({addCandidate, queryLower, queryWords}) {
        const learnSourceRel    = aiConfig.sourcePaths.LearningSource || 'learn/tree.json';
        const learnBaseRelative = path.dirname(learnSourceRel);
        const queryWordSet      = new Set(queryWords);

        for (const root of this.getLexicalRescueRoots()) {
            const learnTreePath = path.resolve(root, learnSourceRel);

            if (!await fs.pathExists(learnTreePath)) {
                continue;
            }

            const learnTree = await fs.readJson(learnTreePath);

            for (const item of learnTree.data || []) {
                if (!item.id || item.isLeaf === false) {
                    continue;
                }

                const titleWords = this.getQueryWords((item.name || '').toLowerCase())
                    .filter(word => !['and', 'for', 'from', 'into', 'neo', 'the', 'with'].includes(word));
                const titleHits    = titleWords.filter(word => queryWordSet.has(word));
                const requiredHits = titleWords.length <= 3 ? titleWords.length : titleWords.length - 1;

                if (titleWords.length < 2 || titleHits.length < requiredHits) {
                    continue;
                }

                const source = this.normalizeSourcePath(path.join(learnBaseRelative, `${item.id}.md`));
                await addCandidate(source, `guide-title:${item.name}`, queryScoreWeights.guideMatch);
            }
        }
    }

    /**
     * @summary Rescues explicit path and directory hints named in the query.
     * @param {Object} options
     * @returns {Promise<void>}
     */
    async addPathHintRescues({addCandidate, query}) {
        const pathHints = this.extractPathHints(query);

        for (const hint of pathHints) {
            const target = await this.resolveRescueTarget(hint);

            if (!target) {
                continue;
            }

            const stat = await fs.stat(target.absolutePath);
            if (stat.isFile()) {
                await addCandidate(hint, `path:${hint}`, queryScoreWeights.sourcePathMatch);
            } else if (stat.isDirectory()) {
                // Collect enough of a path-matched dir that a growing dir cannot evict its own exact anchors
                // from the rescue BEFORE the outer result cap ranks them: the previous 12 silently dropped
                // members of dirs larger than 12 (e.g. ai/services/graph @ 23 files), so simply adding a file
                // shifted the collected slice and lost a boundary anchor. The outer `limit` still bounds results.
                const files = await this.collectFiles(target.absolutePath, {limit: 40});
                for (const file of files) {
                    await addCandidate(path.relative(target.root, file), `path-dir:${hint}`, queryScoreWeights.sourcePathMatch);
                }
            }
        }
    }

    /**
     * @summary Rescues exact file basename hints when the query names a file without its full path.
     * @param {Object} options
     * @returns {Promise<void>}
     */
    async addFilenameHintRescues({addCandidate, query}) {
        const fileNames                 = this.extractFilenameHints(query);
        const [primaryRoot, engineRoot] = this.getLexicalRescueRoots();

        for (const fileName of fileNames) {
            const files = await this.findFilesByBasename(primaryRoot, fileName, {limit: 6});
            for (const file of files) {
                await addCandidate(path.relative(primaryRoot, file), `filename:${fileName}`, queryScoreWeights.fileNameMatch * 20);
            }

            if (files.length === 0 && engineRoot) {
                for (const subDir of ['src', 'learn']) {
                    const searchRoot = path.join(engineRoot, subDir);
                    if (!await fs.pathExists(searchRoot)) {
                        continue;
                    }

                    const engineFiles = await this.findFilesByBasename(searchRoot, fileName, {limit: 6});
                    for (const file of engineFiles) {
                        await addCandidate(path.relative(engineRoot, file), `filename:${fileName}`, queryScoreWeights.fileNameMatch * 20);
                    }
                }
            }
        }
    }

    /**
     * @summary Rescues local source files containing high-specificity code terms from the query.
     * @param {Object} options
     * @returns {Promise<void>}
     */
    async addCodeTermRescues({addCandidate, query, type}) {
        const terms = this.extractCodeTerms(query);

        if (terms.length === 0 || (type && !['all', 'src', 'raw'].includes(type))) {
            return;
        }

        const index = await this.getCodeTermRescueIndex();

        for (const entry of index) {
            if (terms.some(term => entry.compact.includes(term))) {
                await addCandidate(entry.source, 'code-term', queryScoreWeights.classNameMatch);
            }
        }
    }

    /**
     * @summary Returns the cached local source index for code-term lexical rescues.
     *
     * Code-term queries are common for Agent OS concepts (`mutate_frontier`,
     * `query_recent_turns`, `golden_path`). Building the compact source index once per
     * service lifetime keeps exact-anchor rescue behavior while avoiding a full
     * filesystem walk + file-content read on every query.
     *
     * @returns {Promise<Array<{source: String, compact: String}>>} Cached source index.
     */
    async getCodeTermRescueIndex() {
        if (this.codeTermRescueIndex) {
            return this.codeTermRescueIndex;
        }

        if (!this.codeTermRescueIndexPromise) {
            this.codeTermRescueIndexPromise = this.buildCodeTermRescueIndex()
                .then(index => {
                    this.codeTermRescueIndex = index;
                    return index;
                })
                .finally(() => {
                    this.codeTermRescueIndexPromise = null;
                });
        }

        return this.codeTermRescueIndexPromise;
    }

    /**
     * @summary Builds the compact local source index consumed by code-term lexical rescue.
     * @returns {Promise<Array<{source: String, compact: String}>>} Source index entries.
     */
    async buildCodeTermRescueIndex() {
        const entries                   = [];
        const [primaryRoot, engineRoot] = this.getLexicalRescueRoots();
        const searchSpecs               = codeTermRescueRoots.map(root => ({
            origin: primaryRoot,
            dir   : path.resolve(primaryRoot, root)
        }));

        if (engineRoot) {
            searchSpecs.push({
                origin: engineRoot,
                dir   : path.resolve(engineRoot, 'src')
            });
        }

        for (const {origin, dir} of searchSpecs) {
            if (!await fs.pathExists(dir)) {
                continue;
            }

            const files = await this.collectFiles(dir, {limit: codeTermRescueFileLimit});
            for (const file of files) {
                const content = await fs.readFile(file, 'utf-8').catch(() => '');
                const compact = this.normalizeLexicalValue(content);

                if (compact) {
                    entries.push({
                        source: this.normalizeSourcePath(path.relative(origin, file)),
                        compact
                    });
                }
            }
        }

        return entries;
    }

    /**
     * @summary Clears the code-term rescue index so tests or future content-refresh hooks can rebuild it.
     * @returns {void}
     */
    clearCodeTermRescueIndex() {
        this.codeTermRescueIndex        = null;
        this.codeTermRescueIndexPromise = null;
    }

    /**
     * @summary Extracts path-like query anchors.
     * @param {String} query Query string.
     * @returns {String[]} Normalized path hints.
     */
    extractPathHints(query) {
        const matches = query.match(/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+/g) || [];

        return [...new Set(matches.map(match => this.normalizeSourcePath(match)))];
    }

    /**
     * @summary Extracts exact file-name query anchors.
     * @param {String} query Query string.
     * @returns {String[]} File-name hints.
     */
    extractFilenameHints(query) {
        const matches = query.match(/[a-zA-Z0-9_.-]+\.(?:js|json|md|mjs|ya?ml)/g) || [];

        return [...new Set(matches.map(match => path.basename(match)))];
    }

    /**
     * @summary Extracts code-ish identifiers such as `mutate_frontier` as compact lexical terms.
     * @param {String} query Query string.
     * @returns {String[]} Normalized code terms.
     */
    extractCodeTerms(query) {
        const matches = query.match(/[a-zA-Z][a-zA-Z0-9]*(?:[_-][a-zA-Z0-9]+)+/g) || [];

        return [...new Set(matches
            .filter(match => !query.toLowerCase().includes(`${match.toLowerCase()}.`))
            .map(match => this.normalizeLexicalValue(match))
            .filter(term => term.length > 5))];
    }

    /**
     * @summary Infers the public KB type for a local source path.
     *
     * Checks evidenced ADR territories (`learn/agentos/decisions/`, `learn/decisions/`, and their
     * installed `node_modules/neo.mjs/` projections) before the broader `learn/` guide fallback so
     * ADR files are classified as `'adr'` rather than `'guide'`.
     *
     * @param {String} source Source path relative to `neoRootDir` or the declared corpus root.
     * @returns {String} Best-effort content type.
     */
    inferSourceType(source) {
        if (EVIDENCED_ADR_TERRITORY_ROOTS.some(root =>
            source.startsWith(`${root}/`) || source.startsWith(`node_modules/neo.mjs/${root}/`)
        )) {
            return 'adr';
        }
        if (source.startsWith('learn/')) return 'guide';
        if (source.startsWith('.agents/skills/')) return 'skill';
        if (source.startsWith('test/')) return 'test';
        if (source.startsWith('.github/RELEASE_NOTES/')) return 'release';

        const apiSources = aiConfig.sourcePaths.ApiSource || [];
        const match      = apiSources.find(({path: sourceRoot}) =>
            source === sourceRoot || source.startsWith(`${sourceRoot}/`)
        );

        if (match?.type) return match.type;

        if (/^[^/]+\/(?:archive\/)?issues\//.test(source)) return 'ticket';
        if (/^[^/]+\/(?:archive\/)?discussions\//.test(source)) return 'discussion';
        if (/^[^/]+\/(?:archive\/)?pulls\//.test(source)) return 'pull';
        if (/^[^/]+\/release-notes\//.test(source)) return 'release';

        return 'raw';
    }

    /**
     * @summary Recursively collects local text source files below a directory.
     * @param {String} directoryPath Absolute directory path.
     * @param {Object} options
     * @param {Number} options.limit Maximum files to return.
     * @returns {Promise<String[]>} Absolute file paths.
     */
    async collectFiles(directoryPath, {limit}) {
        const files = [];
        const visit = async currentPath => {
            if (files.length >= limit) {
                return;
            }

            const entries = await fs.readdir(currentPath, {withFileTypes: true}).catch(() => []);
            entries.sort((a, b) => a.name.localeCompare(b.name));

            for (const entry of entries) {
                if (files.length >= limit) {
                    return;
                }

                const absolute = path.join(currentPath, entry.name);
                if (entry.isDirectory()) {
                    if (!lexicalRescueSkipDirs.has(entry.name)) {
                        await visit(absolute);
                    }
                } else if (await this.isReadableSourceFile(absolute, entry)) {
                    files.push(absolute);
                }
            }
        };

        await visit(directoryPath);
        return files;
    }

    /**
     * @summary Finds local files by basename while skipping generated and heavy directories.
     * @param {String} directoryPath Absolute directory path.
     * @param {String} basename File basename to match.
     * @param {Object} options
     * @param {Number} options.limit Maximum matches.
     * @returns {Promise<String[]>} Absolute file paths.
     */
    async findFilesByBasename(directoryPath, basename, {limit}) {
        const files = [];
        const visit = async currentPath => {
            if (files.length >= limit) {
                return;
            }

            const entries = await fs.readdir(currentPath, {withFileTypes: true}).catch(() => []);
            entries.sort((a, b) => a.name.localeCompare(b.name));

            for (const entry of entries) {
                if (files.length >= limit) {
                    return;
                }

                const absolute = path.join(currentPath, entry.name);
                if (entry.isDirectory()) {
                    if (!lexicalRescueSkipDirs.has(entry.name)) {
                        await visit(absolute);
                    }
                } else if (entry.name === basename && await this.isReadableSourceFile(absolute, entry)) {
                    files.push(absolute);
                }
            }
        };

        await visit(directoryPath);
        return files;
    }

    /**
     * @summary Normalizes local source paths to repo-relative POSIX form.
     * @param {String} source Source path.
     * @returns {String} Normalized source path.
     */
    normalizeSourcePath(source) {
        return (source || '').replaceAll('\\', '/').replace(/^\.?\//, '');
    }

    /**
     * @summary Returns true for readable text files, including repo symlinks to files.
     * @param {String} absolute Absolute candidate path.
     * @param {fs.Dirent} entry Directory entry.
     * @returns {Promise<Boolean>} True when the candidate is a supported file.
     */
    async isReadableSourceFile(absolute, entry) {
        if (!lexicalRescueExtensions.has(path.extname(entry.name).toLowerCase())) {
            return false;
        }

        if (entry.isFile()) {
            return true;
        }

        if (!entry.isSymbolicLink()) {
            return false;
        }

        return Boolean((await fs.stat(absolute).catch(() => null))?.isFile());
    }

    /**
     * @summary Normalizes arbitrary content for exact code-term matching.
     * @param {String} value Input value.
     * @returns {String} Compact lexical value.
     */
    normalizeLexicalValue(value = '') {
        return String(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
    }
}

export default Neo.setupClass(QueryService);
