import {setImmediate as yieldTurn} from 'node:timers/promises';
import {isDeepStrictEqual}         from 'node:util';
import fs                          from 'fs';
import path                        from 'path';
import * as yaml                   from 'js-yaml';
import crypto                      from 'crypto';
import Base                        from 'neo.mjs/src/core/Base.mjs';
import {
    Memory_Config as aiConfig,
    Memory_GraphService as GraphService,
    Memory_StorageRouter as StorageRouter
} from '../../services.mjs';
import logger                      from '../../mcp/server/memory-core/logger.mjs';
import {ANCHORED_ISSUE_EDGE_TYPES} from '../../graph/issueEdgeWeightSchema.mjs';
import {CORPUS_PROJECTION_OWNER}   from '../graph/corpusProjectionContract.mjs';
import {
    normalizeDiscussionRoutingProjection as normalizeSourceDiscussionRoutingProjection
} from '../github-workflow/shared/discussionRoutingDisposition.mjs';
import {legacyIssueNumbers}             from '../github-workflow/shared/pullRequestDeclarations.mjs';
import {runWithProviderActivityContext} from '../shared/providerActivityLedger.mjs';

const PULL_GAP_LABELS              = Object.freeze(['KB_GAP', 'TOOLING_GAP', 'RETROSPECTIVE']);
const ANCHORED_ISSUE_EDGE_TYPE_SET = new Set(ANCHORED_ISSUE_EDGE_TYPES);

/**
 * @summary Select only members of changed identities, including surviving archive siblings.
 * A move deletes a path, not necessarily its node. The same census feeds comparison and cleanup.
 * @param {String} contentRoot Local materialization.
 * @param {String} facet Which provider paths to consider.
 * @param {Object} options Optional Git delta and strict/reconciliation policy.
 * @returns {Promise<Object>} Files, identity map, persisted shared records and optional id scope.
 */
async function projectionInputs(contentRoot, facet, {changes, strict, reconcile}) {
    const prefix   = {issues: 'issue', pulls: 'pr', discussions: 'discussion'}[facet],
          labels   = {issues: ['ISSUE'], pulls: ['PULL_REQUEST', ...PULL_GAP_LABELS], discussions: ['DISCUSSION']}[facet],
          indexMap = changes?.index ?? await loadIndexMap(contentRoot, facet),
          scope    = changes ? new Set() : null,
          files    = [],
          idOf     = file => indexMap.get(file) ?? path.posix.basename(file, '.md').replace(`${prefix}-`, '');

    if (changes) {
        const updated = new Set(changes.addedOrChanged);
        for (const file of [...updated, ...changes.deleted]) {
            if (!(file.startsWith(facet + '/') || file.startsWith('archive/' + facet + '/')) ||
                file.includes('\\') || path.posix.normalize(file) !== file) {
                throw new Error(`Invalid ${facet} projection path`)
            }
            if (!file.endsWith('.md')) continue;
            const oldId = changes.previousIds?.get(file) ?? idOf(file);

            scope.add(`${prefix}-${oldId}`);
            if (updated.has(file)) scope.add(`${prefix}-${idOf(file)}`)
        }
    }

    // A deleted path can expose a survivor. Discussions may have unindexed archive
    // siblings even on edits. Enumerate names for these cases, then read the affected ids.
    if (!changes || facet === 'discussions' || changes.deleted.length) {
        for (const folder of [facet, `archive/${facet}`]) {
            const target = path.resolve(contentRoot, folder);
            try {
                if (!fs.existsSync(target)) continue;
                for (const entry of await fs.promises.readdir(target, {recursive: true})) {
                    if (typeof entry !== 'string' || !entry.endsWith('.md')) continue;
                    const file = folder + '/' + entry.split(path.sep).join('/');

                    if (!scope || scope.has(`${prefix}-${idOf(file)}`)) files.push(path.resolve(contentRoot, file))
                }
            } catch (error) {
                if (strict) throw error;
                logger.warn(`[IssueIngestor] Error reading ${target}`, error)
            }
        }
    } else {
        for (const file of changes.addedOrChanged) {
            if (file.endsWith('.md')) files.push(path.resolve(contentRoot, file))
        }
    }

    const persisted = reconcile ? GraphService.listSharedNodeRecordsByLabels(labels, scope) : [];
    return {files, indexMap, scope, existing: new Map(persisted.map(node => [readNodeField(node, 'id'), node]))}
}

/**
 * @summary A facet receipt advances freshness. Per-row revisions record the last material change.
 * Compare only keys the producer writes, as GraphService preserves other writers' properties.
 * @param {Map} existing Persisted rows for this facet or delta.
 * @param {Object} data GraphService node input.
 */
function projectNode(existing, data) {
    const current                                           = existing.get(data.id),
          stored                                            = readNodeField(current, 'properties') || {},
          {name, description, state, updatedAt, properties} = data,
          values                                            = {name, description, state, updatedAt, ...properties};

    if (readNodeField(current, 'label') === data.type && Object.entries(values).every(([key, value]) => {
        if (value === undefined) return true;
        if (key === 'corpusProjectionSourceRevision') return Boolean(stored[key]);
        const normalize = input => input instanceof Date ? input.toISOString() : input;
        return isDeepStrictEqual(normalize(stored[key]), normalize(value))
    })) return;

    GraphService.upsertNode(data)
}

/**
 * @summary Replaying structural evidence should not reinforce an existing edge.
 * @param {Boolean} reconcile Running the receipt-bound projection.
 * @param {String} source Source node.
 * @param {String} target Target node.
 * @param {String} type Relationship.
 * @param {Number} weight Creation weight.
 * @param {Object} [properties] Structural evidence.
 */
function projectLink(reconcile, source, target, type, weight, properties) {
    if (reconcile) {
        GraphService.ensureStructuralEdge(source, target, type, weight, properties)
    } else {
        GraphService.linkNodes(source, target, type, weight, properties)
    }
}

/**
 * @summary Loads the source revision's exact path→provider-id map for one corpus facet.
 * @param {String} contentRoot Materialized `resources/content` root.
 * @param {String} type Facet name.
 * @returns {Promise<Map<String, *>>}
 */
const loadIndexMap = async (contentRoot, type) => {
    const map       = new Map();
    const typeIndex = path.resolve(contentRoot, `${type}/_index.json`);
    const rootIndex = path.resolve(contentRoot, '_index.json');

    let entries = [];
    if (fs.existsSync(typeIndex)) {
        entries = JSON.parse(await fs.promises.readFile(typeIndex, 'utf-8'));
    } else if (fs.existsSync(rootIndex)) {
        const rootEntries = JSON.parse(await fs.promises.readFile(rootIndex, 'utf-8'));
        entries = rootEntries.filter(e => e.type === type);
    }

    for (const entry of entries) {
        if (entry.path) {
            map.set(path.normalize(entry.path).split(path.sep).join('/'), entry.id);
        }
    }

    return map;
};

/**
 * @summary Reads one field from a plain or Neo-record graph node.
 * @param {Object} node Graph node.
 * @param {String} field Field name.
 * @returns {*}
 */
function readNodeField(node, field) {
    return node?.isRecord ? node.get(field) : node?.[field]
}

/**
 * @summary Validates and normalizes the exact source identity stamped on projection-owned rows.
 * @param {Object|null} value Candidate projection context.
 * @param {Boolean} [required=false] True refuses an absent context.
 * @returns {Object|null}
 */
function normalizeProjectionContext(value, required = false) {
    if (value == null && !required) return null;

    if (!value || value.owner !== CORPUS_PROJECTION_OWNER ||
        typeof value.sourceRepository !== 'string' || !value.sourceRepository.trim() ||
        typeof value.sourceRef !== 'string' || !value.sourceRef.trim() ||
        typeof value.sourceRevision !== 'string' || !/^[0-9a-f]{40}$/i.test(value.sourceRevision)) {
        throw new Error('Projection reconciliation requires an exact source-bound projectionContext')
    }

    return {
        owner           : value.owner,
        sourceRepository: value.sourceRepository.trim(),
        sourceRef       : value.sourceRef.trim(),
        sourceRevision  : value.sourceRevision
    }
}

/**
 * @summary Update unstamped or differently owned vectors, leaving revision-only drift to the receipt.
 * @param {Object} metadata Stored vector metadata.
 * @param {Object} incoming Projection stamp.
 * @returns {Boolean}
 */
function needsProjectionStamp(metadata, incoming) {
    return Object.entries(incoming).some(([key, value]) =>
        key === 'corpusProjectionSourceRevision' ? !metadata[key] : metadata[key] !== value
    )
}

/**
 * @summary Converts a source-bound projection context into graph/vector metadata fields.
 * @param {Object|null} projectionContext Normalized projection context.
 * @returns {Object}
 */
function getProjectionMetadata(projectionContext) {
    return projectionContext ? {
        corpusProjectionOwner           : projectionContext.owner,
        corpusProjectionSourceRepository: projectionContext.sourceRepository,
        corpusProjectionSourceRef       : projectionContext.sourceRef,
        corpusProjectionSourceRevision  : projectionContext.sourceRevision
    } : {}
}

/**
 * @summary Accepts this writer's rows plus pre-contract shared legacy rows, while excluding any
 * explicitly foreign owner or tenant/user-stamped vector.
 * @param {Object|null} metadata Graph properties or vector metadata.
 * @param {Object} projectionContext Normalized projection context.
 * @returns {Boolean}
 */
function isProjectionOwnedMetadata(metadata, projectionContext) {
    const owner = metadata?.corpusProjectionOwner;

    if (owner != null) return owner === projectionContext.owner;

    return metadata?.userId == null &&
        metadata?.user_id == null &&
        metadata?.tenantId == null &&
        metadata?.tenant == null &&
        metadata?.sourceInstanceId == null &&
        metadata?.sourceAssociation == null
}

/**
 * @summary Reconciles source-removed rows from both structural and semantic graph stores.
 * Every candidate is first enumerated without mutation; a failed vector census therefore cannot
 * delete SQLite alone. If vector deletion fails after structural deletion, the surviving vector is
 * rediscovered on retry and the facet cursor remains held.
 * @param {Object} options
 * @param {Set<String>} options.expectedGraphNodeIds Exact structural ids produced by the materialized facet.
 * @param {Set<String>} [options.expectedVectorIds=options.expectedGraphNodeIds] Exact semantic ids
 * retained by the materialized facet; CLOSED issues deliberately drop out here while their graph row remains.
 * @param {Map} options.existing Persisted graph rows in scope.
 * @param {Set<String>|null} options.scope Delta identities, or null for a full census.
 * @param {Function} options.isOwnedGraphNode Predicate excluding foreign nodes sharing a label.
 * @param {Object|null} [options.nodesCollection=null] Graph-vector collection.
 * @param {String|null} [options.vectorType=null] Vector metadata type owned by the facet.
 * @param {RegExp|null} [options.vectorIdPattern=null] Vector id ownership boundary.
 * @param {Object} options.projectionContext Exact source-bound writer context.
 * @returns {Promise<{removedGraphIds: String[], removedVectorIds: String[]}>}
 */
async function reconcileProjectionFacet({
    expectedGraphNodeIds,
    expectedVectorIds = expectedGraphNodeIds,
    existing,
    scope,
    isOwnedGraphNode,
    nodesCollection = null,
    vectorType = null,
    vectorIdPattern = null,
    projectionContext
}) {
    const removedGraphIds = [...existing.values()]
        .filter(node =>
            isOwnedGraphNode(node) &&
            isProjectionOwnedMetadata(readNodeField(node, 'properties'), projectionContext)
        )
        .map(node => readNodeField(node, 'id'))
        .filter(id => !expectedGraphNodeIds.has(id));

    let removedVectorIds = [];

    const candidates = scope && [...scope].filter(id => !expectedVectorIds.has(id));
    if (nodesCollection && vectorType && (!candidates || candidates.length)) {
        const result = await nodesCollection.get({
            ...(candidates ? {ids: candidates} : {where: {type: vectorType}}),
            include: ['metadatas']
        });

        const ids       = (result?.ids || []).flat();
        const metadatas = (result?.metadatas || []).flat();

        removedVectorIds = ids.filter((id, index) =>
            typeof id === 'string' &&
            (!scope || scope.has(id) && metadatas[index]?.type === vectorType) &&
            (!vectorIdPattern || vectorIdPattern.test(id)) &&
            isProjectionOwnedMetadata(metadatas[index], projectionContext) &&
            !expectedVectorIds.has(id)
        )
    }

    if (removedGraphIds.length) GraphService.removeNodes(removedGraphIds);

    if (removedVectorIds.length > 0) {
        await nodesCollection.delete({ids: removedVectorIds})
    }

    return {removedGraphIds, removedVectorIds}
}

/**
 * @class Neo.ai.daemons.services.IssueIngestor
 * @extends Neo.core.Base
 * @singleton
 */
class IssueIngestor extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.services.IssueIngestor'
         * @protected
         */
        className: 'Neo.ai.daemons.services.IssueIngestor',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Validates the source-owned Discussion routing projection as one atomic tuple. A
     * missing or malformed field degrades the entire tuple together, so graph/vector consumers
     * never observe a v1 schema paired with contradictory legacy reason/evidence fields.
     * @param {Object} meta Parsed synced-Discussion frontmatter.
     * @returns {{schemaVersion: String, disposition: String, reason: String, evidence: String[]}}
     */
    static normalizeDiscussionRoutingProjection(meta = {}) {
        const normalized = normalizeSourceDiscussionRoutingProjection({
            schemaVersion: meta.routingDispositionSchemaVersion,
            disposition  : meta.routingDisposition,
            reasonCode   : meta.routingDispositionReason,
            evidence     : meta.routingDispositionEvidence
        });

        return {
            schemaVersion: normalized.schemaVersion,
            disposition  : normalized.disposition,
            reason       : normalized.reasonCode,
            evidence     : normalized.evidence
        }
    }

    /**
     * @summary Chooses the canonical source when a Discussion exists in both active and archive
     * trees during the sync writer's write-before-unlink crash window. GitHub `updatedAt` is the
     * primary lifecycle clock; the content index and active tree provide deterministic tie-breaks.
     * @param {Object} candidate Candidate parsed from one synced Markdown file.
     * @param {Object|null} incumbent Current winner for the same Discussion id.
     * @returns {Boolean} True when `candidate` must replace `incumbent`.
     */
    static isPreferredDiscussionSource(candidate, incumbent) {
        if (!incumbent) {
            return true;
        }

        if (candidate.updatedAtMs !== incumbent.updatedAtMs) {
            return candidate.updatedAtMs > incumbent.updatedAtMs;
        }

        if (candidate.isIndexedPath !== incumbent.isIndexedPath) {
            return candidate.isIndexedPath;
        }

        if (candidate.isArchived !== incumbent.isArchived) {
            return !candidate.isArchived;
        }

        return candidate.filePath.localeCompare(incumbent.filePath) < 0;
    }

    /**
     * Resolves the materialized corpus root from an explicit argument or `orchestrator.corpusProjection`,
     * refusing when neither is configured.
     * @param {String} [contentRoot]
     * @param {String} methodName
     * @returns {String}
     * @private
     */
    #resolveContentRoot(contentRoot, methodName) {
        if (typeof contentRoot === 'string' && contentRoot.trim().length > 0) {
            return contentRoot;
        }

        if (aiConfig.orchestrator.corpusProjection.enabled && aiConfig.orchestrator.corpusProjection.materializedRoot) {
            return aiConfig.orchestrator.corpusProjection.materializedRoot;
        }

        throw new Error(
            `IssueIngestor#${methodName}: no contentRoot supplied and orchestrator.corpusProjection.enabled is false ` +
            '(set orchestrator.corpusProjection.enabled / orchestrator.corpusProjection.materializedRoot or pass contentRoot).'
        );
    }

    /**
     * @summary Syncs markdown issue state into the Native Graph and `neo_graph_nodes` vectors, stamping
     * `author` and `assignees` (empty list when unassigned). On `OPEN` issues, re-asserts only
     * `ANCHORED_ISSUE_EDGE_TYPES` (`PARENT_OF` and `BLOCKS`) to `1.0`—matching
     * `GraphService#getInboundStructuralSupport()`—so scent edges (`DISCUSSED_IN`, non-frontier `GUIDES`,
     * `RELATES_TO`, `ADVANCES`) decay via `decayGlobalTopology()`; open blockers gate routing via
     * `hasOpenBlocker` while `bug` and triaged community emphasis apply at Golden Path read time.
     * @param {Object} [options]
     * @param {String} [options.contentRoot] Exact-revision materialized corpus root.
     * @param {Boolean} [options.strict=false] True rejects any otherwise-swallowed facet error so a
     * projection receipt can advance only after error-free completion.
     * @param {Boolean} [options.reconcile=false] True deletes source-absent ISSUE rows/vectors.
     * @param {Object|null} [options.projectionContext=null] Exact source identity stamped on produced rows.
     * @param {Object|null} [options.changes=null] Relative addedOrChanged and deleted paths, with optional previousIds and index maps.
     * @returns {Promise<Object[]>} Returns only the OPEN issues for synthesis.
     */
    async ingestIssueStates({
        contentRoot,
        strict = false,
        reconcile = false,
        changes = null,
        projectionContext = null
    } = {}) {
        contentRoot       = this.#resolveContentRoot(contentRoot, 'ingestIssueStates');
        projectionContext = normalizeProjectionContext(projectionContext, reconcile);
        const projectionMetadata                 = getProjectionMetadata(projectionContext),
              {files, indexMap, existing, scope} = await projectionInputs(contentRoot, 'issues', {changes, strict, reconcile});
        if (files.length === 0 && !reconcile) return [];
        const openIssues   = [];
        const parsedIssues = [];

        let nodesCollection = null;
        if (StorageRouter) {
            nodesCollection = await StorageRouter.getGraphCollection();
        }

        // Pass 1: Upsert all nodes
        for (const filePath of files) {
            await yieldTurn();
            const content = await fs.promises.readFile(filePath, 'utf8');
            const match   = content.match(/^---\n([\s\S]*?)\n---/);
            if (match) {
                try {
                    const meta = yaml.load(match[1]);
                    if (meta && meta.state) {
                        const relativeToContent = path.relative(contentRoot, filePath).split(path.sep).join('/');
                        let   id                = indexMap.get(relativeToContent);
                        if (id === undefined) {
                            id = meta.id || path.basename(filePath).replace(/\.md$/, '').replace(/^issue-/, '');
                        }
                        const issueId = 'issue-' + id;

                        projectNode(existing, {
                            id        : issueId,
                            type      : 'ISSUE',
                            name      : meta.title || issueId,
                            state     : meta.state,
                            properties: {
                                state    : meta.state,
                                labels   : Array.isArray(meta.labels) ? meta.labels : [],
                                author   : meta.author || null,
                                assignees: Array.isArray(meta.assignees) ? meta.assignees : [],
                                ...projectionMetadata
                            },
                            updatedAt: meta.updatedAt || meta.createdAt
                        });

                        parsedIssues.push({ issueId, meta, content, filePath });
                    }
                } catch (e) {
                    if (strict) throw e;
                    logger.warn(`[IssueIngestor] Failed to parse frontmatter for ${filePath}`, e);
                }
            }
        }

        // Pass 2: Link edges and process open issues
        const extractIssueId = (str) => {
            if (!str) return null;
            const m = String(str).match(/(\d+)/);
            return m ? `issue-${m[1]}` : null;
        };

        for (const { issueId, meta, content, filePath } of parsedIssues) {
            await yieldTurn();
            try {
                if (meta.parentIssue) {
                    const parentId = extractIssueId(meta.parentIssue);
                    if (parentId && (reconcile || GraphService.db.nodes.get(parentId))) projectLink(reconcile, parentId, issueId, 'PARENT_OF', 1.0);
                }

                if (Array.isArray(meta.subIssues)) {
                    meta.subIssues.forEach(sub => {
                        const subId = extractIssueId(sub);
                        if (subId && (reconcile || GraphService.db.nodes.get(subId))) projectLink(reconcile, issueId, subId, 'PARENT_OF', 1.0);
                    });
                }

                if (Array.isArray(meta.blockedBy)) {
                    meta.blockedBy.forEach(blocker => {
                        const blockerId = extractIssueId(blocker);
                        if (blockerId && (reconcile || GraphService.db.nodes.get(blockerId))) projectLink(reconcile, blockerId, issueId, 'BLOCKS', 1.0);
                    });
                }

                if (Array.isArray(meta.blocking)) {
                    meta.blocking.forEach(blocked => {
                        const blockedId = extractIssueId(blocked);
                        if (blockedId && (reconcile || GraphService.db.nodes.get(blockedId))) projectLink(reconcile, issueId, blockedId, 'BLOCKS', 1.0);
                    });
                }

                if (meta.state === 'OPEN') {
                    GraphService.db.getAdjacentNodes(issueId, 'both');

                    const {edges}       = GraphService.db,
                          anchoredEdges = [...new Set([...edges.getByIndex('source', issueId), ...edges.getByIndex('target', issueId)])]
                              .filter(edge => ANCHORED_ISSUE_EDGE_TYPE_SET.has(edge.type) && edge.properties?.weight !== 1);
                    if (anchoredEdges.length > 0) {
                        anchoredEdges.forEach(e => {
                            (e.properties ||= {}).weight = 1.0;
                        });
                        if (GraphService.db.autoSave && GraphService.db.storage) {
                            GraphService.db.withStorageWriter(() => GraphService.db.storage.addEdges(anchoredEdges));
                        }
                    }

                    const body         = content.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
                    const titleAndBody = `${meta.title}\n\n${body}`;

                    // Markdown-Aware Vector Chunking using hash bypass
                    if (nodesCollection) {
                        const contentHash    = crypto.createHash('md5').update(titleAndBody).digest('hex');
                        let   needsEmbedding = true;

                        try {
                            const vector = await nodesCollection.get({ ids: [issueId], include: ['metadatas'] });
                            if (vector && vector.ids.length > 0) {
                                const exMeta = vector.metadatas[0] || {};
                                if (exMeta.hash === contentHash) {
                                    needsEmbedding = false;

                                    if (projectionContext && needsProjectionStamp(exMeta, projectionMetadata)) {
                                        await nodesCollection.update({
                                            ids      : [issueId],
                                            metadatas: [{...exMeta, hash: contentHash, title: meta.title, type: 'ISSUE', ...projectionMetadata}]
                                        })
                                    }
                                }
                            }
                        } catch (e) {
                            if (strict) throw e;
                            console.error("IssueIngestor GET error:", e);
                        }

                        if (needsEmbedding) {
                            logger.debug(`[IssueIngestor] Dynamically embedding OPEN issue: ${issueId}`);
                            await runWithProviderActivityContext({
                                operationStage: 'graph-ingestion-embedding',
                                service       : 'dream-pipeline'
                            }, () => nodesCollection.upsert({
                                ids      : [issueId],
                                documents: [titleAndBody],
                                metadatas: [{hash: contentHash, title: meta.title, type: 'ISSUE', ...projectionMetadata}]
                            }));
                        }
                    }

                    openIssues.push({
                        sourceType: 'ISSUE',
                        issueId   : issueId || meta.id || path.basename(filePath).replace(/\.md$/, ''),
                        createdAt : meta.createdAt,
                        title     : meta.title,
                        body
                    });
                }
            } catch (e) {
                if (strict) throw e;
                logger.warn(`[IssueIngestor] Failed to link edges for ${filePath}`, e);
            }
        }

        if (reconcile) {
            await reconcileProjectionFacet({
                expectedGraphNodeIds: new Set(parsedIssues.map(item => item.issueId)),
                expectedVectorIds   : new Set(openIssues.map(item => item.issueId)),
                existing,
                scope,
                isOwnedGraphNode(node) {
                    return /^issue-\d+$/.test(readNodeField(node, 'id'))
                },
                nodesCollection,
                vectorType     : 'ISSUE',
                vectorIdPattern: /^issue-\d+$/,
                projectionContext
            })
        }

        return openIssues;
    }

    /**
     * @summary Extracts Ideation Sandbox Discussion content to drive semantic and structural context.
     * Searches both active and archived discussion directories recursively.
     * @param {Object} [options]
     * @param {String} [options.contentRoot] Exact-revision materialized corpus root.
     * @param {Boolean} [options.strict=false] True rejects directory/frontmatter errors for truthful facet completion.
     * @param {Boolean} [options.reconcile=false] True deletes source-absent DISCUSSION rows/vectors.
     * @param {Object|null} [options.projectionContext=null] Exact source identity stamped on produced rows.
     * @param {Object|null} [options.changes=null] Relative addedOrChanged and deleted paths, with optional previousIds and index maps.
     * @returns {Promise<void>}
     */
    async ingestDiscussionStates({
        contentRoot,
        strict = false,
        reconcile = false,
        changes = null,
        projectionContext = null
    } = {}) {
        contentRoot       = this.#resolveContentRoot(contentRoot, 'ingestDiscussionStates');
        projectionContext = normalizeProjectionContext(projectionContext, reconcile);
        const projectionMetadata                 = getProjectionMetadata(projectionContext),
              {files, indexMap, existing, scope} = await projectionInputs(contentRoot, 'discussions', {changes, strict, reconcile});

        const nodesCollection = await StorageRouter.getGraphCollection();
        const discussions     = new Map();

        for (const filePath of files) {
            await yieldTurn();
            const content = await fs.promises.readFile(filePath, 'utf8');
            const match   = content.match(/^---\n([\s\S]*?)\n---/);
            if (!match) {
                continue;
            }

            let meta;
            try {
                meta = yaml.load(match[1]);
            } catch (e) {
                if (strict) throw e;
                logger.warn(`[IssueIngestor] Failed to parse frontmatter for ${filePath}`, e);
                continue;
            }

            if (!meta) {
                continue;
            }

            const relativeToContent = path.relative(contentRoot, filePath).split(path.sep).join('/');
            const indexedId         = indexMap.get(relativeToContent);
            const id                = indexedId === undefined
                ? meta.number || path.basename(filePath).replace(/\.md$/, '').replace(/^discussion-/, '')
                : indexedId;
            const discussionId = `discussion-${id}`;
            const updatedAtMs  = Date.parse(meta.updatedAt || meta.createdAt || '') || Number.NEGATIVE_INFINITY;
            const candidate    = {
                content,
                discussionId,
                filePath,
                isArchived   : relativeToContent.startsWith('archive/discussions/'),
                isIndexedPath: indexedId !== undefined,
                meta,
                updatedAtMs
            };

            if (this.constructor.isPreferredDiscussionSource(candidate, discussions.get(discussionId))) {
                discussions.set(discussionId, candidate);
            }
        }

        for (const {content, discussionId, meta} of discussions.values()) {
            await yieldTurn();
            // DiscussionSyncer emits lifecycle metadata; Golden Path OPEN filtering relies on graph state.
            const
                closed                          = meta.closed === true,
                discussionState                 = closed ? 'CLOSED' : 'OPEN',
                closedAt                        = closed ? (meta.closedAt || null) : null,
                category                        = meta.category || 'Ideas',
                routingProjection               = this.constructor.normalizeDiscussionRoutingProjection(meta),
                routingDispositionSchemaVersion = routingProjection.schemaVersion,
                routingDisposition              = routingProjection.disposition,
                routingDispositionReason        = routingProjection.reason,
                routingDispositionEvidence      = routingProjection.evidence;

            projectNode(existing, {
                id        : discussionId,
                type      : 'DISCUSSION',
                name      : meta.title || discussionId,
                state     : discussionState,
                updatedAt : meta.updatedAt || meta.createdAt,
                properties: {
                    state: discussionState,
                    closed,
                    closedAt,
                    category,
                    routingDispositionSchemaVersion,
                    routingDisposition,
                    routingDispositionReason,
                    routingDispositionEvidence,
                    ...projectionMetadata
                }
            });

            const body         = content.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
            const titleAndBody = `[DISCUSSION] ${meta.title}\n\n${body}`;
            const
                lifecycleFingerprint = JSON.stringify({
                    closed,
                    closedAt,
                    discussionState,
                    routingDispositionSchemaVersion,
                    routingDisposition,
                    routingDispositionReason,
                    routingDispositionEvidence
                }),
                contentHash = crypto.createHash('md5')
                    .update(`${titleAndBody}\n${lifecycleFingerprint}`)
                    .digest('hex');
            let needsEmbedding = true;

            const vector = await nodesCollection.get({ ids: [discussionId], include: ['metadatas'] });
            if (vector && vector.ids.length > 0) {
                const exMeta = vector.metadatas[0] || {};
                if (exMeta.hash === contentHash) {
                    needsEmbedding = false;

                    if (projectionContext && needsProjectionStamp(exMeta, projectionMetadata)) {
                        await nodesCollection.update({
                            ids      : [discussionId],
                            metadatas: [{
                                ...exMeta,
                                hash : contentHash,
                                title: meta.title,
                                type : 'DISCUSSION',
                                ...projectionMetadata
                            }]
                        })
                    }
                }
            }

            if (needsEmbedding) {
                logger.debug(`[IssueIngestor] Dynamically embedding DISCUSSION: ${discussionId}`);
                await runWithProviderActivityContext({
                    operationStage: 'graph-ingestion-embedding',
                    service       : 'dream-pipeline'
                }, () => nodesCollection.upsert({
                    ids      : [discussionId],
                    documents: [titleAndBody],
                    metadatas: [{
                        hash                      : contentHash,
                        title                     : meta.title,
                        type                      : 'DISCUSSION',
                        state                     : discussionState,
                        closed,
                        closedAt,
                        category,
                        routingDispositionSchemaVersion,
                        routingDisposition,
                        routingDispositionReason,
                        routingDispositionEvidence: JSON.stringify(routingDispositionEvidence),
                        ...projectionMetadata
                    }]
                }));
            }
        }

        if (reconcile) {
            await reconcileProjectionFacet({
                expectedGraphNodeIds: new Set(discussions.keys()),
                existing,
                scope,
                isOwnedGraphNode(node) {
                    return /^discussion-\d+$/.test(readNodeField(node, 'id'))
                },
                nodesCollection,
                vectorType     : 'DISCUSSION',
                vectorIdPattern: /^discussion-\d+$/,
                projectionContext
            })
        }
    }

    /**
     * @summary Project a PR's declared targets, preserving independent or unowned historical links.
     * Only a complete list from the syncer can retract an earlier declaration from the same feed.
     * @param {String} prId Graph identity of the pull request.
     * @param {Number[]} numbers Declared local issue numbers.
     * @param {Boolean} reconcile Whether the source is being reconciled.
     * @param {Object|null} owner Source coordinates, absent for legacy mirrors.
     * @protected
     */
    projectPullRequestLinks(prId, numbers, reconcile, owner) {
        if (!Array.isArray(numbers) || !numbers.every(n => Number.isSafeInteger(n) && n > 0)) return;

        const targets = new Set(numbers.map(n => `issue-${n}`)),
              source  = reconcile && owner ? {
                  projectionSource: 'pull-request-declaration',
                  sourceRepository: owner.sourceRepository,
                  sourceRef       : owner.sourceRef
              } : null;

        for (const target of targets) {
            projectLink(reconcile, prId, target, 'RESOLVES', 1, {
                ...source,
                justification: `PR #${prId.slice(3)} explicitly resolves Issue #${target.slice(6)}.`
            });
        }

        if (!source) return;

        const db    = GraphService.db,
              stale = db.storage.db.prepare(`
                  SELECT id, target FROM Edges
                  WHERE source = ? AND type = 'RESOLVES' AND user_id IS NULL
                    AND json_extract(data, '$.properties.userId') IS NULL
                    AND json_extract(data, '$.properties.projectionSource') = ?
                    AND json_extract(data, '$.properties.sourceRepository') = ?
                    AND json_extract(data, '$.properties.sourceRef') = ?
              `).all(prId, source.projectionSource, source.sourceRepository, source.sourceRef)
                  .filter(edge => !targets.has(edge.target));

        if (stale.length) {
            db.getAdjacentNodes(prId, 'outbound');
            db.edges.remove(stale.map(edge => edge.id));
        }
    }

    /**
     * @summary Performs dual-path semantic mining on active and archived PR review documents to extract heuristic tags.
     * Parses `[KB_GAP]`, `[TOOLING_GAP]`, and `[RETROSPECTIVE]` tags. Each PULL_REQUEST node carries its
     * `author` login, and `assignees` only where the synced frontmatter holds that key: an absent key
     * projects nothing rather than an empty list the corpus never asserted.
     * @param {Object} [options]
     * @param {String} [options.contentRoot] Exact-revision materialized corpus root.
     * @param {Boolean} [options.strict=false] True rejects directory/frontmatter errors for truthful facet completion.
     * @param {Boolean} [options.reconcile=false] True deletes source-absent PR and PR-gap graph rows.
     * @param {Object|null} [options.projectionContext=null] Exact source identity stamped on produced rows.
     * @param {Object|null} [options.changes=null] Relative addedOrChanged and deleted paths, with optional previousIds and index maps.
     * @returns {Promise<void>}
     */
    async ingestPullRequestFeedback({
        contentRoot,
        strict = false,
        reconcile = false,
        changes = null,
        projectionContext = null
    } = {}) {
        contentRoot       = this.#resolveContentRoot(contentRoot, 'ingestPullRequestFeedback');
        projectionContext = normalizeProjectionContext(projectionContext, reconcile);
        const projectionMetadata                 = getProjectionMetadata(projectionContext),
              {files, indexMap, existing, scope} = await projectionInputs(contentRoot, 'pulls', {changes, strict, reconcile});
        const expectedNodeIds = new Set();

        for (const filePath of files) {
            await yieldTurn();
            const content = await fs.promises.readFile(filePath, 'utf8');
            const match   = content.match(/^---\n([\s\S]*?)\n---/);
            if (match) {
                try {
                    const meta = yaml.load(match[1]);
                    if (meta) {
                        const relativeToContent = path.relative(contentRoot, filePath).split(path.sep).join('/');
                        let   id                = indexMap.get(relativeToContent);
                        if (id === undefined) {
                            id = meta.number || path.basename(filePath).replace(/\.md$/, '').replace(/^pr-/, '');
                        }
                        const prId = `pr-${id}`;
                        expectedNodeIds.add(prId);

                        // Upsert the PR node structurally
                        projectNode(existing, {
                            id        : prId,
                            type      : 'PULL_REQUEST',
                            name      : meta.title || prId,
                            state     : meta.state,
                            updatedAt : meta.updatedAt || meta.createdAt,
                            properties: {
                                author: meta.author || null,
                                ...(Array.isArray(meta.assignees) ? {assignees: meta.assignees} : {}),
                                ...projectionMetadata
                            }
                        });

                        // Lexical scanning for tags
                        const lines = content.split('\n');
                        for (const line of lines) {
                            const gapMatch = line.match(/\[(KB_GAP|TOOLING_GAP|RETROSPECTIVE)\](.*?)$/);
                            if (gapMatch) {
                                const gapType    = gapMatch[1]; // KB_GAP, TOOLING_GAP, RETROSPECTIVE
                                const gapContent = gapMatch[2].replace(/^[\`\*:\s]+/, '').trim();

                                if (!gapContent) continue;

                                // Generate deterministic ID based on PR and Gap Content
                                const gapHash = crypto.createHash('md5').update(`${prId}-${gapType}-${gapContent}`).digest('hex');
                                const gapNodeId = `GAP:${gapType}-${gapHash.substring(0, 8)}`;
                                expectedNodeIds.add(gapNodeId);

                                // Upsert Gap Node
                                projectNode(existing, {
                                    id: gapNodeId,
                                    type: gapType,
                                    name: `${gapType} from PR #${id}`,
                                    description: gapContent,
                                    properties: {
                                        sourcePr    : prId,
                                        discoveredAt: meta.updatedAt || meta.createdAt,
                                        ...projectionMetadata
                                    }
                                });

                                // Create Hebbian edges
                                projectLink(reconcile, gapNodeId, prId, 'DISCOVERED_IN', 1.0, {
                                    justification: `Extracted from PR #${id} feedback.`
                                });
                                projectLink(reconcile, prId, gapNodeId, 'EVALUATED_BY', 1.0, {
                                    justification: `Gap evaluated during PR #${id} review.`
                                });

                                logger.debug(`[IssueIngestor] Ingested ${gapType} from ${prId}: ${gapNodeId}`);
                            }
                        }

                        const legacy = !Object.hasOwn(meta, 'declaredIssueNumbers');
                        this.projectPullRequestLinks(
                            prId,
                            legacy ? legacyIssueNumbers(content.slice(match[0].length)) : meta.declaredIssueNumbers,
                            reconcile,
                            legacy ? null : projectionContext
                        );
                    }
                } catch (e) {
                    if (strict) throw e;
                    logger.warn(`[IssueIngestor] Failed to process pull request feedback for ${filePath}`, e);
                }
            }
        }

        if (reconcile) {
            await reconcileProjectionFacet({
                expectedGraphNodeIds: expectedNodeIds,
                existing,
                scope,
                isOwnedGraphNode(node) {
                    const
                        id         = readNodeField(node, 'id'),
                        label      = readNodeField(node, 'label'),
                        properties = readNodeField(node, 'properties');

                    return label === 'PULL_REQUEST'
                        ? /^pr-\d+$/.test(id)
                        : PULL_GAP_LABELS.includes(label) && /^pr-\d+$/.test(properties?.sourcePr)
                },
                projectionContext
            })
        }
    }
}

export default Neo.setupClass(IssueIngestor);
