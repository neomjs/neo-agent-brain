import fs                                                                             from 'fs';
import path                                                                           from 'path';
import Base                                                                           from 'neo.mjs/src/core/Base.mjs';
import AiConfig                                                                       from '../config.mjs';
import kbConfig                                                                       from '../mcp/server/knowledge-base/config.mjs';
import {writeFileAtomicSync}                                                          from './shared/atomicFileWrite.mjs';
import {isValidDecisionReference, resolveBrainRootVersion, validateConceptEdgeTarget} from './shared/conceptEdgeValidation.mjs';
import {
    CONCEPT_ORIGINS,
    buildConceptId,
    isTenantQualifiedConceptId,
    normalizeConceptSlug,
    normalizeRepoSlug,
    normalizeTenantId,
    parseConceptId,
    resolveConceptProvenance,
    resolveConceptTenant,
    validateTenantFileReference
} from './shared/conceptIdentity.mjs';
import {assertTestWriteIsolated}                                                      from './shared/storeWriteGuard.mjs';

/**
 * @summary Builds the NUL-delimited identity key for a concept edge `(source, target, type, repoSlug?)` tuple.
 * @param {String} source
 * @param {String} target
 * @param {String} type
 * @param {String|null} [repoSlug=null]
 * @returns {String}
 */
function buildEdgeTupleKey(source, target, type, repoSlug = null) {
    const normalizedRepo = normalizeRepoSlug(repoSlug) || '';
    return `${source}\u0000${target}\u0000${type}\u0000${normalizedRepo}`;
}

/**
 * @summary Constructs a fail-closed empty `importEdges` report when pre-flight store or argument checks fail.
 * @param {Object} options
 * @param {Boolean} options.dryRun
 * @param {String|null} options.tenant
 * @param {String} options.code
 * @param {String} options.reason
 * @param {Number} [options.total=0]
 * @returns {Object}
 */
function buildEmptyEdgeImportReport({dryRun, tenant, code, reason, total = 0}) {
    return {
        ok     : false,
        written: false,
        dryRun : Boolean(dryRun),
        tenant,
        code,
        reason,
        counts : {total, added: 0, equal: 0, differs: 0, removed: 0, absent: 0, refused: 0},
        added  : [],
        equal  : [],
        differs: [],
        removed: [],
        absent : [],
        refused: []
    };
}

/**
 * @summary Reads `edges.jsonl` into ordered raw line slots and a per-tuple lookup map without dropping unparsed lines.
 * @param {String} edgesPath
 * @returns {{storeLines: Array<Object>, linesByTuple: Map<String, Array<Object>>}}
 */
function readStoreEdgeLines(edgesPath) {
    const
        storeLines   = [],
        linesByTuple = new Map();

    if (!fs.existsSync(edgesPath)) {
        return {storeLines, linesByTuple};
    }

    const lines = fs.readFileSync(edgesPath, 'utf8').split(/\r?\n/);

    for (const line of lines) {
        const trimmed = line.trim();

        if (!trimmed) {
            continue;
        }

        let parsed = null;

        try {
            parsed = JSON.parse(trimmed);
        } catch {
            parsed = null;
        }

        if (
            parsed
            && typeof parsed === 'object'
            && !Array.isArray(parsed)
            && typeof parsed.source === 'string'
            && typeof parsed.target === 'string'
            && typeof parsed.type   === 'string'
            && parsed.source.trim().length > 0
            && parsed.target.trim().length > 0
            && parsed.type.trim().length > 0
        ) {
            const
                tupleKey = buildEdgeTupleKey(parsed.source.trim(), parsed.target.trim(), parsed.type.trim(), parsed.repoSlug),
                entry    = {rawLine: trimmed, edge: parsed, tupleKey, removed: false},
                bucket   = linesByTuple.get(tupleKey);

            storeLines.push(entry);

            if (bucket) {
                bucket.push(entry);
            } else {
                linesByTuple.set(tupleKey, [entry]);
            }
        } else {
            storeLines.push({rawLine: trimmed, edge: null, tupleKey: null, removed: false});
        }
    }

    return {storeLines, linesByTuple};
}

/**
 * @class Neo.ai.services.ConceptService
 * @extends Neo.core.Base
 * @singleton
 *
 * @summary
 * Runtime interface for the plane-owned, tenant-scoped Concept Ontology JSONL store
 * (`AiConfig.conceptsDir`, containing `nodes.jsonl` and `edges.jsonl`).
 *
 * ## Tenant-Qualified Concept ID Scheme
 *
 * Concept row IDs derive deterministically from `(tenantId, repoSlug?, name)` via
 * `ai/services/shared/conceptIdentity.mjs`:
 * - **Tenant-wide / cross-repository concept** (`repoSlug` omitted):
 *   `concept:<encodedTenant>::<slug>` (e.g. `concept:neo-shared::off-main-thread`,
 *   `concept:tenant-a::order-pipeline`). A concept spanning repositories carries edges
 *   to several `repoSlug`s rather than one repository owner on its node ID.
 * - **Repository-scoped concept** (`repoSlug` explicitly provided):
 *   `concept:<encodedTenant>:<encodedRepoSlug>::<slug>`
 *   (e.g. `concept:tenant-a:acme/orders::order-pipeline`).
 *
 * `<encodedTenant>` and `<encodedRepoSlug>` escape `%` (`%25`) and `:` (`%3A`) so delimiters
 * remain unambiguous and bijective; `<slug>` is lower-kebab normalized from `name`.
 *
 * ## Provenance Contract
 *
 * Concept node rows carry explicit provenance metadata:
 * - `tenant`: owning tenant identifier (must agree with the tenant encoded in `id`).
 * - `repoSlug` (optional): present only when the concept node itself is single-repository scoped.
 * - `origin`: `'seed'` (seeded / curated ontology row) or `'discovery'` (mined candidate).
 * - `discoveredFrom` (and legacy `source`) + `discoveredAt` (ISO-8601 UTC timestamp): present on
 *   `'discovery'` rows to record the discovery source and extraction time.
 *
 * Edge rows (`edges.jsonl`) connect tenant-qualified concept IDs to same-tenant concepts,
 * repository-relative `file:<path>` references (optionally carrying `repoSlug` when a concept
 * spans repositories), or `ext:<slug>` external analogues, and carry `tenant` ownership.
 *
 * Legacy untagged fixtures load under `kbConfig.defaultTenantId` (`'neo-shared'`) for backward
 * compatibility; use `ai/scripts/migrations/rekeyConceptStore.mjs` to re-key legacy stores
 * atomically with zero dangling references.
 *
 * **Integration point:** Registered in `ai/services.mjs` and consumed by `ConceptIngestor`,
 * `ConceptDiscoveryService`, `KBRecorderService`, and `importConceptEdges`.
 *
 * @see {@link learn/agentos/ConceptOntology.md} for schema documentation and the Teaching Test.
 */
class ConceptService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.ConceptService'
         * @protected
         */
        className: 'Neo.ai.services.ConceptService',

        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,

        /**
         * @member {String|null} defaultConceptsDir_=null
         * @summary
         * Optional test-only concepts directory override. Production code never assigns this;
         * {@link #getConceptsDir} reads the declared `AiConfig.conceptsDir` plane-member leaf
         * at the use site.
         */
        defaultConceptsDir_: null
    }

    /**
     * In-memory concept nodes indexed by ID.
     * @member {Map<String, Object>} nodes
     * @private
     */
    nodes = new Map()

    /**
     * In-memory edges grouped by source node ID.
     * @member {Map<String, Array<Object>>} edgesBySource
     * @private
     */
    edgesBySource = new Map()

    /**
     * In-memory edges grouped by target.
     * @member {Map<String, Array<Object>>} edgesByTarget
     * @private
     */
    edgesByTarget = new Map()

    /**
     * Reverse lookup index mapping `${tenant}\u0000${lowercaseAlias}` to canonical concept IDs.
     * Keyed per tenant so two tenants declaring the same alias never collide or leak across boundaries.
     * @member {Map<String, String>} aliasIndex
     * @private
     */
    aliasIndex = new Map()

    /**
     * Whether the graph has been loaded.
     * @member {Boolean} loaded
     * @private
     */
    loaded = false

    /**
     * Tier-to-weight score mapping for gap severity calculation.
     * Tier 0 (system anchor) has no weight — it's not a documentation target.
     * @member {Object} tierWeights
     * @static
     */
    static tierWeights = {
        0: 0,
        1: 0.8,
        2: 0.5,
        3: 0.3
    }

    /**
     * @summary Returns the resolved plane-member concepts store directory.
     *
     * Reads the declared `AiConfig.conceptsDir` plane-member leaf at the use site.
     * Tests may isolate a fixture directory through `overrideDir` or `defaultConceptsDir` without
     * mutating shared `AiConfig`.
     * @param {String|null} [overrideDir=null] Optional explicit directory override for isolated callers.
     * @returns {String} Absolute path to concepts directory.
     */
    getConceptsDir(overrideDir = null) {
        const conceptsDir = overrideDir || this.defaultConceptsDir || AiConfig.conceptsDir;

        if (!conceptsDir || typeof conceptsDir !== 'string' || !path.isAbsolute(conceptsDir)) {
            throw new Error(`[ConceptService] concepts directory must resolve to an absolute path; got ${JSON.stringify(conceptsDir)}.`);
        }

        return conceptsDir
    }

    /**
     * @summary Derives a canonical tenant-qualified concept ID from `(tenantId, repoSlug?, name)`.
     * @param {Object} options
     * @param {String} [options.tenantId]
     * @param {String} [options.tenant]
     * @param {String|null} [options.repoSlug=null]
     * @param {String} [options.name]
     * @param {String} [options.id]
     * @returns {String}
     */
    deriveConceptId(options = {}) {
        return buildConceptId(options);
    }

    /**
     * @summary Returns the owning tenant identifier for a loaded concept node.
     * @param {Object} node
     * @returns {String}
     */
    getNodeTenant(node) {
        return resolveConceptTenant(node, kbConfig.defaultTenantId);
    }

    /**
     * @summary Returns loaded concept nodes, optionally filtered strictly to one tenant.
     * @param {String|null} [tenant=null] Optional tenant identifier.
     * @returns {Array<Object>}
     * @private
     */
    getScopedNodes(tenant = null) {
        const normalizedTenant = normalizeTenantId(tenant);

        if (!normalizedTenant) {
            return [...this.nodes.values()];
        }

        return [...this.nodes.values()].filter(node => this.getNodeTenant(node) === normalizedTenant);
    }

    /**
     * @summary Parses a JSONL file into an array of objects.
     * Each line must be a valid JSON object. Empty lines and lines that fail
     * to parse are silently skipped with a warning.
     * @param {String} filePath Absolute path to the JSONL file.
     * @returns {Array<Object>} Parsed objects.
     * @private
     */
    parseJsonl(filePath) {
        const content = fs.readFileSync(filePath, 'utf8'),
              lines   = content.split('\n'),
              results = [];

        for (const line of lines) {
            const trimmed = line.trim();

            if (!trimmed) {
                continue;
            }

            try {
                results.push(JSON.parse(trimmed));
            } catch {
                console.warn(`[ConceptService] Skipping malformed JSONL line in ${path.basename(filePath)}: ${trimmed.substring(0, 80)}`);
            }
        }

        return results;
    }

    /**
     * @summary Loads the concept graph from JSONL files into memory, treating a missing store pair as an empty graph and refusing partial stores.
     * Parses `nodes.jsonl` and `edges.jsonl`, validates structural integrity,
     * and builds indexed lookup maps for efficient traversal.
     *
     * When neither file exists, clears in-memory state, marks the graph loaded,
     * and returns zero counts without writing to disk. When only one half of the
     * pair exists, keeps `loaded = false` and throws an explicit incomplete-store error.
     *
     * Safe to call multiple times — subsequent calls clear and reload.
     *
     * @param {String} [nodesPath] Path to nodes.jsonl. Defaults to concepts dir.
     * @param {String} [edgesPath] Path to edges.jsonl. Defaults to concepts dir.
     * @returns {Object} Load statistics: `{nodeCount, edgeCount, errors}`.
     */
    loadGraph(nodesPath, edgesPath) {
        const conceptsDir = this.getConceptsDir();

        nodesPath = nodesPath || path.join(conceptsDir, 'nodes.jsonl');
        edgesPath = edgesPath || path.join(conceptsDir, 'edges.jsonl');

        // Clear existing state
        this.nodes.clear();
        this.edgesBySource.clear();
        this.edgesByTarget.clear();
        this.aliasIndex.clear();
        this.loaded = false;

        const
            hasNodes = fs.existsSync(nodesPath),
            hasEdges = fs.existsSync(edgesPath);

        if (!hasNodes && !hasEdges) {
            this.loaded = true;

            return {
                nodeCount: 0,
                edgeCount: 0,
                errors   : []
            };
        }

        if (hasNodes !== hasEdges) {
            const
                missingFile = hasNodes ? path.basename(edgesPath) : path.basename(nodesPath),
                presentFile = hasNodes ? path.basename(nodesPath) : path.basename(edgesPath),
                missingPath = hasNodes ? edgesPath : nodesPath;

            throw new Error(
                `[ConceptService] Concept store is incomplete: missing ${missingFile} at ${missingPath} (${presentFile} exists).`
            );
        }

        const errors   = [],
              rawNodes = this.parseJsonl(nodesPath),
              rawEdges = this.parseJsonl(edgesPath);

        // Index nodes
        for (const node of rawNodes) {
            if (!node.id || !node.name || node.tier === undefined) {
                errors.push(`Invalid node (missing required fields): ${JSON.stringify(node).substring(0, 100)}`);
                continue;
            }

            if (this.nodes.has(node.id)) {
                errors.push(`Duplicate node ID: ${node.id}`);
                continue;
            }

            const
                parsedId       = parseConceptId(node.id),
                explicitTenant = normalizeTenantId(node.tenant ?? node.tenantId);

            if (parsedId.qualified && explicitTenant && parsedId.tenant !== explicitTenant) {
                errors.push(`Tenant mismatch on node '${node.id}': id encodes '${parsedId.tenant}' but row declares '${explicitTenant}'`);
                continue;
            }

            const nodeTenant = resolveConceptTenant(node, kbConfig.defaultTenantId);

            this.nodes.set(node.id, node);

            // Index aliases per tenant for O(1) tenant-isolated reverse lookup
            if (Array.isArray(node.aliases)) {
                for (const alias of node.aliases) {
                    const
                        key       = alias.toLowerCase().trim(),
                        scopedKey = `${nodeTenant}\u0000${key}`;

                    if (this.aliasIndex.has(scopedKey)) {
                        errors.push(`Duplicate alias '${alias}' on node '${node.id}' — already mapped to '${this.aliasIndex.get(scopedKey)}'`);
                        continue;
                    }

                    this.aliasIndex.set(scopedKey, node.id);
                }
            }
        }

        // Index edges with bidirectional lookup
        for (const edge of rawEdges) {
            if (!edge.source || !edge.target || !edge.type) {
                errors.push(`Invalid edge (missing required fields): ${JSON.stringify(edge).substring(0, 100)}`);
                continue;
            }

            // Source index
            if (!this.edgesBySource.has(edge.source)) {
                this.edgesBySource.set(edge.source, []);
            }
            this.edgesBySource.get(edge.source).push(edge);

            // Target index
            if (!this.edgesByTarget.has(edge.target)) {
                this.edgesByTarget.set(edge.target, []);
            }
            this.edgesByTarget.get(edge.target).push(edge);
        }

        this.loaded = true;

        return {
            nodeCount: this.nodes.size,
            edgeCount: rawEdges.length - errors.filter(e => e.startsWith('Invalid edge')).length,
            errors
        };
    }

    /**
     * @summary Retrieves all outbound edges from a concept, optionally filtered by type.
     * @param {String} conceptId The source concept ID.
     * @param {String} [edgeType] Optional filter (e.g., `'EXPLAINED_BY'`, `'IMPLEMENTED_BY'`).
     * @returns {Array<Object>} Matching edges.
     */
    getEdges(conceptId, edgeType) {
        const edges = this.edgesBySource.get(conceptId) || [];

        return edgeType
            ? edges.filter(e => e.type === edgeType)
            : edges;
    }

    /**
     * @summary Retrieves all inbound edges targeting a concept or file reference.
     * @param {String} targetId The target ID (concept ID or `file:` reference).
     * @param {String} [edgeType] Optional filter.
     * @returns {Array<Object>} Matching edges.
     */
    getInboundEdges(targetId, edgeType) {
        const edges = this.edgesByTarget.get(targetId) || [];

        return edgeType
            ? edges.filter(e => e.type === edgeType)
            : edges;
    }

    /**
     * @summary Returns the direct children of a concept in the hierarchy.
     * Children are concepts connected via a `PARENT_CONCEPT` edge
     * where the parent is the source.
     * @param {String} conceptId The parent concept ID.
     * @returns {Array<Object>} Child concept nodes.
     */
    getChildren(conceptId) {
        return this.getEdges(conceptId, 'PARENT_CONCEPT')
            .map(e => this.nodes.get(e.target))
            .filter(Boolean);
    }

    /**
     * @summary Builds a hierarchical tree of concepts rooted at the system anchor.
     * Each node in the tree includes its metadata and a `children` array.
     *
     * Documents the boundary for internal orchestration and visualization apps. LLM query surfaces should use bounded variants.
     * @param {Number} [maxTier=3] Maximum tier to include.
     * @param {Object} [options]
     * @param {String|null} [options.tenant=null] Optional tenant filter.
     * @returns {Object} Tree root with nested children.
     * @protected
     */
    getConceptTree(maxTier = 3, {tenant = null} = {}) {
        this.ensureLoaded();

        const normalizedTenant = normalizeTenantId(tenant);

        const buildSubtree = (conceptId) => {
            const node     = this.nodes.get(conceptId),
                  children = this.getChildren(conceptId)
                      .filter(c => c.tier <= maxTier && (!normalizedTenant || this.getNodeTenant(c) === normalizedTenant))
                      .map(c => buildSubtree(c.id));

            return {
                ...node,
                children
            };
        };

        // Find the system anchor (tier 0)
        const anchor = this.getScopedNodes(normalizedTenant).find(n => n.tier === 0);

        return anchor
            ? buildSubtree(anchor.id)
            : {id: 'neo-mjs', name: 'Neo.mjs', tier: 0, children: []};
    }

    /**
     * @summary Returns the documentation and implementation coverage for a concept.
     * This is the primary API consumed by the GapInferenceEngine for deterministic
     * gap detection — a concept has a `GUIDE_GAP` if `explainedBy` is empty.
     *
     * @param {String} conceptId The concept ID to analyze.
     * @returns {Object} Coverage report with `{explainedBy, implementedBy, exemplifiedBy, requirements}`.
     */
    getConceptCoverage(conceptId) {
        this.ensureLoaded();

        return {
            explainedBy  : this.getEdges(conceptId, 'EXPLAINED_BY'),
            implementedBy: this.getEdges(conceptId, 'IMPLEMENTED_BY'),
            exemplifiedBy: this.getEdges(conceptId, 'EXEMPLIFIED_BY'),
            requirements : this.getEdges(conceptId, 'REQUIRES')
        };
    }

    /**
     * @summary Calculates the gap weight for a concept.
     * Weight determines the priority of filling a documentation gap.
     *
     * Formula: `weight = tier_score + uniqueness_score + coverage_deficit`
     * - Tier score: 0.8 (tier 1), 0.5 (tier 2), 0.3 (tier 3)
     * - Uniqueness: +0.2 if the concept is architecturally unique to Neo.mjs
     * - Coverage deficit: +0.3 if no EXPLAINED_BY edges exist
     *
     * @param {Object} concept The concept node object.
     * @returns {Number} Calculated weight (0.0 to 1.3).
     */
    calculateWeight(concept) {
        const tierScore       = ConceptService.tierWeights[concept.tier] || 0,
              uniquenessScore = concept.uniqueToNeo ? 0.2 : 0,
              coverage        = this.getConceptCoverage(concept.id),
              coverageDeficit = coverage.explainedBy.length === 0 ? 0.3 : 0;

        return tierScore + uniquenessScore + coverageDeficit;
    }

    /**
     * @summary Finds all concepts missing EXPLAINED_BY edges (guide gaps), sorted by weight.
     * This is the deterministic replacement for the GapInferenceEngine's regex-based
     * token matching. No LLM verification needed — missing edge = gap.
     *
     * Documents the boundary for internal orchestration. LLM query surfaces should use findGapsRelevantTo.
     * @param {Number} [minWeight=0] Minimum weight threshold for inclusion.
     * @param {Object} [options]
     * @param {String|null} [options.tenant=null] Optional tenant filter.
     * @returns {Array<Object>} Gap entries sorted by weight descending:
     *   `{concept, weight, tier, severity, missingEdgeTypes}`.
     * @protected
     */
    findGuideGaps(minWeight = 0, {tenant = null} = {}) {
        this.ensureLoaded();

        const gaps = [];

        for (const concept of this.getScopedNodes(tenant)) {
            // Skip system anchor
            if (concept.tier === 0) {
                continue;
            }

            const coverage = this.getConceptCoverage(concept.id),
                  weight   = this.calculateWeight(concept),
                  missing  = [];

            if (coverage.explainedBy.length === 0) {
                missing.push('EXPLAINED_BY');
            }

            if (coverage.implementedBy.length === 0) {
                missing.push('IMPLEMENTED_BY');
            }

            // Only report if there's at least one gap and meets weight threshold
            if (missing.length > 0 && weight >= minWeight) {
                gaps.push({
                    concept,
                    weight,
                    tier            : concept.tier,
                    severity        : concept.tier === 1 ? 'CRITICAL' : concept.tier === 2 ? 'HIGH' : 'MEDIUM',
                    missingEdgeTypes: missing
                });
            }
        }

        // Sort by weight descending (highest priority first)
        gaps.sort((a, b) => b.weight - a.weight);

        return gaps;
    }

    /**
     * @summary Given a source file path, returns the concepts it implements.
     * Performs reverse lookup on `IMPLEMENTED_BY` edges, optionally scoped by `tenant` and `repoSlug`.
     *
     * @param {String} classPath Repository-relative path (e.g., `'src/data/Store.mjs'`).
     * @param {Object} [options]
     * @param {Number} [options.limit=5] Max concepts to return. Default 5 prevents context bloat. Pass 0 for unbounded.
     * @param {String|null} [options.tenant=null] Optional tenant filter.
     * @param {String|null} [options.repoSlug=null] Optional repository slug filter.
     * @returns {Array<Object>} Concept nodes that reference this file.
     */
    classifyConcept(classPath, {limit = 5, tenant = null, repoSlug = null} = {}) {
        this.ensureLoaded();

        const
            normalizedTenant = normalizeTenantId(tenant),
            normalizedRepo   = normalizeRepoSlug(repoSlug),
            fileRef          = classPath.startsWith('file:') ? classPath : `file:${classPath}`,
            edges            = this.getInboundEdges(fileRef, 'IMPLEMENTED_BY');

        let concepts = edges
            .filter(edge => !normalizedRepo || normalizeRepoSlug(edge.repoSlug) === normalizedRepo)
            .map(edge => this.nodes.get(edge.source))
            .filter(node => node && (!normalizedTenant || this.getNodeTenant(node) === normalizedTenant));

        if (limit > 0) {
            concepts = concepts.slice(0, limit);
        }

        return concepts;
    }

    /**
     * @summary Returns the top concepts most relevant to a task description.
     * Bounded by a default limit to prevent LLM context flooding.
     * Phase 1: Keyword/Tier-based heuristic matching.
     * A future semantic pass may add ChromaDB cosine similarity.
     *
     * @param {String} taskDescription Natural language task description.
     * @param {Object} [options]
     * @param {Number} [options.limit=5] Max concepts to return. Default 5 prevents context bloat.
     * @param {String|null} [options.tenant=null] Optional tenant filter.
     * @returns {Array<Object>} Most relevant concepts.
     */
    findConceptsRelevantTo(taskDescription, {limit = 5, tenant = null} = {}) {
        this.ensureLoaded();

        if (!taskDescription) {
            return [];
        }

        const keywords = taskDescription.toLowerCase().split(/\s+/).filter(w => w.length > 2);

        // Phase 1: simple heuristic score
        const scored = this.getScopedNodes(tenant)
            .filter(n => n.tier > 0) // Skip anchor
            .map(concept => {
                let   score  = 0;
                const parsed = parseConceptId(concept.id),
                      terms  = [
                          parsed.slug,
                          concept.id.toLowerCase(),
                          concept.name.toLowerCase(),
                          ...(concept.aliases || []).map(a => a.toLowerCase())
                      ].filter(Boolean);

                for (const kw of keywords) {
                    if (terms.some(t => t.includes(kw))) {
                        score += 10;
                    }
                }

                // Slight boost for higher tier (lower number)
                score += (4 - concept.tier);

                return {concept, score};
            })
            .filter(item => item.score > (4 - item.concept.tier)) // Must have at least one keyword match
            .sort((a, b) => b.score - a.score)
            .map(item => item.concept);

        return scored.slice(0, limit);
    }

    /**
     * @summary Task-scoped version of findGuideGaps that returns gaps semantically related to the task.
     * Bounded by a default limit to prevent LLM context flooding.
     * Phase 1: Keyword/Tier-based heuristic matching.
     * A future semantic pass may add ChromaDB cosine similarity.
     *
     * @param {String} taskDescription Natural language task description.
     * @param {Object} [options]
     * @param {Number} [options.limit=5] Max gaps to return. Default 5 prevents context bloat.
     * @param {Number} [options.minWeight=0] Minimum gap weight threshold.
     * @param {String|null} [options.tenant=null] Optional tenant filter.
     * @returns {Array<Object>} Relevant guide gaps.
     */
    findGapsRelevantTo(taskDescription, {limit = 5, minWeight = 0, tenant = null} = {}) {
        this.ensureLoaded();

        const allGaps = this.findGuideGaps(minWeight, {tenant});

        if (!taskDescription) {
            return allGaps.slice(0, limit);
        }

        const keywords = taskDescription.toLowerCase().split(/\s+/).filter(w => w.length > 2);

        const scoredGaps = allGaps
            .map(gap => {
                let   score   = gap.weight; // start with existing weight
                const concept = gap.concept;
                const parsed  = parseConceptId(concept.id);
                const terms   = [
                    parsed.slug,
                    concept.id.toLowerCase(),
                    concept.name.toLowerCase(),
                    ...(concept.aliases || []).map(a => a.toLowerCase())
                ].filter(Boolean);

                let matched = false;
                for (const kw of keywords) {
                    if (terms.some(t => t.includes(kw))) {
                        score += 10;
                        matched = true;
                    }
                }

                return {gap, score, matched};
            })
            .filter(item => item.matched)
            .sort((a, b) => b.score - a.score)
            .map(item => item.gap);

        return scoredGaps.slice(0, limit);
    }

    /**
     * @summary Resolves an alias or alternative term to its canonical concept node within one tenant.
     * Performs case-insensitive O(1) lookup against the tenant-scoped alias index built during `loadGraph()`.
     *
     * A term qualifies as an alias only if it refers to the exact same architectural concept
     * within the owning tenant. Cross-framework terms (ViewModel, JSX) belong in `ANALOGOUS_TO` edges.
     *
     * @param {String} term The alias or alternative name to resolve.
     * @param {Object} [options]
     * @param {String|null} [options.tenant=null] Tenant boundary; defaults to `kbConfig.defaultTenantId`.
     * @returns {Object|null} The concept node, or `null` if no match exists within that tenant.
     */
    resolveAlias(term, {tenant = null} = {}) {
        this.ensureLoaded();

        if (typeof term !== 'string' || !term.trim()) {
            return null;
        }

        const
            trimmed      = term.trim(),
            key          = trimmed.toLowerCase(),
            lookupTenant = normalizeTenantId(tenant) || kbConfig.defaultTenantId,
            conceptId    = this.aliasIndex.get(`${lookupTenant}\u0000${key}`);

        if (conceptId) {
            return this.nodes.get(conceptId) || null;
        }

        const direct = this.nodes.get(trimmed) || this.nodes.get(key);
        if (direct && this.getNodeTenant(direct) === lookupTenant) {
            return direct;
        }

        const slug = normalizeConceptSlug(trimmed);
        if (slug) {
            const
                qualifiedId   = buildConceptId({tenantId: lookupTenant, name: slug}),
                qualifiedNode = this.nodes.get(qualifiedId);

            if (qualifiedNode && this.getNodeTenant(qualifiedNode) === lookupTenant) {
                return qualifiedNode;
            }
        }

        return null;
    }

    /**
     * @summary Returns all `ANALOGOUS_TO` edges for a concept — cross-framework mappings
     * that relate Neo.mjs concepts to their nearest equivalents in other frameworks.
     *
     * External concept targets use the `ext:` prefix (e.g., `ext:react-context`) to prevent
     * collision with internal concept IDs.
     *
     * Each edge includes an optional `note` field explaining the architectural distinction.
     *
     * Documents the boundary for internal orchestration.
     * @param {String} conceptId The concept ID to look up analogues for.
     * @returns {Array<Object>} ANALOGOUS_TO edges with `{source, target, type, note}`.
     * @protected
     */
    getAnalogousConcepts(conceptId) {
        this.ensureLoaded();

        return this.getEdges(conceptId, 'ANALOGOUS_TO');
    }

    /**
     * @summary Serializes the concept tree into a compact text format suitable for
     * LLM context priming. Produces a hierarchical, indented tree under 100 lines.
     *
     * Format example:
     * ```
     * Neo.mjs
     * ├─ Multi-Threading [T1] ✅
     * │  ├─ Off-Main-Thread [T1] ✅
     * │  └─ Worker Isolation [T1] ✅
     * ```
     *
     * @param {Number} [maxTier=2] Maximum tier to include. Tier 3 excluded by default
     *   to stay under the 100-line target.
     * @returns {String} Compact tree string.
     */
    serializeForLLM(maxTier = 2, {tenant = null} = {}) {
        this.ensureLoaded();

        const
            normalizedTenant = normalizeTenantId(tenant),
            lines            = [],

            renderNode = (conceptId, prefix = '', isLast = true, isRoot = false) => {
                const node     = this.nodes.get(conceptId),
                      coverage = this.getConceptCoverage(conceptId),
                      hasGuide = coverage.explainedBy.length > 0,
                      marker   = hasGuide ? '✅' : '❌';

                let line;

                if (isRoot) {
                    line = node.name;
                } else {
                    const connector = isLast ? '└─' : '├─';
                    line = `${prefix}${connector} ${node.name} [T${node.tier}] ${marker}`;
                }

                lines.push(line);

                const children = this.getChildren(conceptId)
                          .filter(c => c.tier <= maxTier && (!normalizedTenant || this.getNodeTenant(c) === normalizedTenant)),
                      childPrefix = isRoot
                          ? ''
                          : `${prefix}${isLast ? '   ' : '│  '}`;

                children.forEach((child, i) => {
                    renderNode(child.id, childPrefix, i === children.length - 1);
                });
            };

        // Find anchor
        const anchor = this.getScopedNodes(normalizedTenant).find(n => n.tier === 0);

        if (anchor) {
            renderNode(anchor.id, '', true, true);
        }

        return lines.join('\n');
    }

    /**
     * @summary Returns a summary report of the ontology state.
     * Useful for diagnostics and agent context priming.
     * @param {Object} [options]
     * @param {String|null} [options.tenant=null] Optional tenant filter.
     * @returns {Object} Summary with counts, gap statistics, and coverage percentages.
     */
    getSummary({tenant = null} = {}) {
        this.ensureLoaded();

        const normalizedTenant = normalizeTenantId(tenant),
              scopedNodes      = this.getScopedNodes(normalizedTenant),
              allConcepts      = scopedNodes.filter(n => n.tier > 0),
              gaps             = this.findGuideGaps(0, {tenant: normalizedTenant}),
              guideGaps        = gaps.filter(g => g.missingEdgeTypes.includes('EXPLAINED_BY')),
              deadConcepts     = gaps.filter(g => g.missingEdgeTypes.includes('IMPLEMENTED_BY')
                  && !g.missingEdgeTypes.includes('EXPLAINED_BY')),
              totalEdges       = normalizedTenant
                  ? scopedNodes.reduce((sum, node) => sum + (this.edgesBySource.get(node.id)?.length || 0), 0)
                  : [...this.edgesBySource.values()].reduce((sum, edges) => sum + edges.length, 0);

        return {
            totalConcepts   : allConcepts.length,
            totalEdges,
            guideGapCount   : guideGaps.length,
            deadConceptCount: deadConcepts.length,
            coveragePercent : allConcepts.length > 0
                ? Math.round(((allConcepts.length - guideGaps.length) / allConcepts.length) * 100)
                : 100,
            criticalGaps: guideGaps.filter(g => g.severity === 'CRITICAL'),
            highGaps    : guideGaps.filter(g => g.severity === 'HIGH')
        };
    }

    /**
     * @summary Classifies curated concept edge additions and decision-backed removals and atomically updates `edges.jsonl`.
     *
     * Every input row resolves into one of six classes without aborting subsequent rows in the batch:
     * - `added`: valid `{source, target, type, note?}` whose `(source, target, type)` tuple is absent from the store;
     * - `equal`: tuple exists with the same `note` (no-op);
     * - `differs`: tuple exists with a different `note` (not applied; changing a note requires a decision-backed removal first);
     * - `removed`: `op: "remove"` with a valid issue, pull request, or ADR `decision` matching a unique tuple in the store;
     * - `absent`: `op: "remove"` with a valid `decision` whose tuple is not present in the store (no-op);
     * - `refused`: invalid row shape, candidate/missing concept endpoint, invalid target/type, missing/invalid removal `decision`,
     *   or a removal targeting a duplicated store tuple.
     *
     * Because row evaluation is non-aborting, valid `added` and `removed` rows still apply when other rows land in
     * `refused` or `differs` (`ok: false` with `written: true`). Store lines that the input does not remove—including
     * legacy untyped rows, duplicate tuples, or unparseable lines—survive the rewrite verbatim in order.
     *
     * `tenant` is required and echoed in the report; only the shared core corpus tenant (`kbConfig.defaultTenantId`) is
     * admitted until per-tenant concept row keys and repository roots exist. Every non-dry-run write passes two guards:
     * `assertTestWriteIsolated` (blocking production-store writes under test runners) and `writeFileAtomicSync` (fsynced
     * whole-file replacement when at least one row is `added` or `removed`).
     *
     * @param {Object} [options={}]
     * @param {Object[]} options.rows Curated addition or `{op: "remove", decision}` row objects.
     * @param {String} options.tenant Required tenant identifier for the imported rows.
     * @param {Boolean} [options.dryRun=false] When `true`, classifies rows without modifying `edges.jsonl`.
     * @param {Function} [options.resolveSplitTree] Optional split-tree file resolver seam for isolated tests.
     * @returns {{ok: Boolean, written: Boolean, dryRun: Boolean, tenant: (String|null), code?: String, reason?: String, counts: {total: Number, added: Number, equal: Number, differs: Number, removed: Number, absent: Number, refused: Number}, added: Object[], equal: Object[], differs: Object[], removed: Object[], absent: Object[], refused: Object[]}}
     */
    importEdges({rows, tenant, dryRun = false, resolveSplitTree} = {}) {
        const
            totalRows        = Array.isArray(rows) ? rows.length : 0,
            normalizedTenant = normalizeTenantId(tenant) || '';

        if (!normalizedTenant) {
            return buildEmptyEdgeImportReport({
                dryRun,
                tenant: null,
                code  : 'MISSING_TENANT',
                reason: 'A non-empty tenant identifier is required.',
                total : totalRows
            });
        }

        const sharedCoreTenant = kbConfig.defaultTenantId;

        if (!Array.isArray(rows)) {
            return buildEmptyEdgeImportReport({
                dryRun,
                tenant: normalizedTenant,
                code  : 'INVALID_ROWS',
                reason: 'rows must be an array of concept edge records.',
                total : 0
            });
        }

        let conceptsDir;

        try {
            conceptsDir = this.getConceptsDir();
        } catch (error) {
            return buildEmptyEdgeImportReport({
                dryRun,
                tenant: normalizedTenant,
                code  : 'STORE_UNCONFIGURED',
                reason: error.message,
                total : rows.length
            });
        }

        if (!dryRun) {
            assertTestWriteIsolated({
                storePath: conceptsDir,
                subsystem: 'concept-ontology'
            });
        }

        if (!fs.existsSync(conceptsDir)) {
            return buildEmptyEdgeImportReport({
                dryRun,
                tenant: normalizedTenant,
                code  : 'STORE_NOT_FOUND',
                reason: `Concepts store directory does not exist: ${conceptsDir}`,
                total : rows.length
            });
        }

        const nodesPath = path.join(conceptsDir, 'nodes.jsonl');

        if (!fs.existsSync(nodesPath)) {
            return buildEmptyEdgeImportReport({
                dryRun,
                tenant: normalizedTenant,
                code  : 'STORE_NOT_FOUND',
                reason: `Concepts store is missing nodes.jsonl: ${nodesPath}`,
                total : rows.length
            });
        }

        const
            edgesPath                  = path.join(conceptsDir, 'edges.jsonl'),
            rawNodes                   = this.parseJsonl(nodesPath),
            {storeLines, linesByTuple} = readStoreEdgeLines(edgesPath),
            nodesById                  = new Map(),
            added                      = [],
            equal                      = [],
            differs                    = [],
            removed                    = [],
            absent                     = [],
            refused                    = [];

        for (const node of rawNodes) {
            if (node && typeof node.id === 'string' && node.id.length > 0) {
                nodesById.set(node.id, node);
            }
        }

        const isCoreTenant = normalizedTenant === sharedCoreTenant;

        for (let index = 0; index < rows.length; index++) {
            const row = rows[index];

            if (!row || typeof row !== 'object' || Array.isArray(row)) {
                refused.push({index, row, code: 'INVALID_ROW', reason: 'Row must be a JSON object.'});
                continue;
            }

            if (row.op !== undefined && row.op !== 'remove') {
                refused.push({index, row, code: 'UNSUPPORTED_OP', reason: `Unsupported edge import operation: ${String(row.op)}`});
                continue;
            }

            if (row.note !== undefined && typeof row.note !== 'string') {
                refused.push({index, row, code: 'INVALID_NOTE', reason: 'Optional edge note must be a string when provided.'});
                continue;
            }

            const rowRepoSlug = normalizeRepoSlug(row.repoSlug);

            if (row.op === 'remove') {
                const
                    source = typeof row.source === 'string' ? row.source.trim() : '',
                    target = typeof row.target === 'string' ? row.target.trim() : '',
                    type   = typeof row.type   === 'string' ? row.type.trim()   : '';

                if (!source || !target || !type) {
                    refused.push({
                        index,
                        row,
                        code  : 'INVALID_REMOVE_TUPLE',
                        reason: 'Removal rows require non-empty string source, target, and type fields.'
                    });
                    continue;
                }

                const
                    sourceNode      = nodesById.get(source),
                    sourceRowTenant = sourceNode
                        ? resolveConceptTenant(sourceNode, sharedCoreTenant)
                        : parseConceptId(source).tenant;

                if (sourceRowTenant && sourceRowTenant !== normalizedTenant) {
                    refused.push({
                        index,
                        row,
                        code  : 'CROSS_TENANT_SOURCE_CONCEPT',
                        reason: `Source concept '${source}' belongs to tenant '${sourceRowTenant}', not '${normalizedTenant}'.`
                    });
                    continue;
                }

                if (typeof row.decision !== 'string' || row.decision.trim().length === 0) {
                    refused.push({
                        index,
                        row,
                        code  : 'MISSING_DECISION',
                        reason: 'Removal rows require a decision reference naming an issue, pull request, or ADR.'
                    });
                    continue;
                }

                if (!isValidDecisionReference(row.decision)) {
                    refused.push({
                        index,
                        row,
                        code  : 'INVALID_DECISION',
                        reason: 'Removal decision must name an issue, pull request, or ADR.'
                    });
                    continue;
                }

                const
                    decision      = row.decision.trim(),
                    key           = buildEdgeTupleKey(source, target, type, rowRepoSlug),
                    activeEntries = (linesByTuple.get(key) || []).filter(entry => !entry.removed);

                if (activeEntries.length === 0) {
                    absent.push({index, source, target, type, decision, ...(rowRepoSlug ? {repoSlug: rowRepoSlug} : {})});
                } else if (activeEntries.length > 1) {
                    refused.push({
                        index,
                        row,
                        code  : 'DUPLICATE_STORE_TUPLE',
                        reason: `Store holds ${activeEntries.length} rows for tuple (${source}, ${target}, ${type}); resolve duplicate store lines before tuple-keyed removal.`
                    });
                } else {
                    const targetEntry = activeEntries[0];

                    targetEntry.removed = true;
                    removed.push({
                        index,
                        source,
                        target,
                        type,
                        decision,
                        ...(rowRepoSlug ? {repoSlug: rowRepoSlug} : {}),
                        ...(typeof targetEntry.edge.note === 'string' && targetEntry.edge.note.length > 0 ? {note: targetEntry.edge.note} : {})
                    });
                }

                continue;
            }

            const source = typeof row.source === 'string' ? row.source.trim() : '';

            if (!source) {
                refused.push({index, row, code: 'MISSING_SOURCE_CONCEPT', reason: 'Concept edge source must be a non-empty concept ID.'});
                continue;
            }

            const sourceNode = nodesById.get(source);

            if (!sourceNode) {
                refused.push({index, row, code: 'MISSING_SOURCE_CONCEPT', reason: `Source concept '${source}' does not exist in nodes.jsonl.`});
                continue;
            }

            const sourceTenant = resolveConceptTenant(sourceNode, sharedCoreTenant);

            if (sourceTenant !== normalizedTenant) {
                refused.push({
                    index,
                    row,
                    code  : 'CROSS_TENANT_SOURCE_CONCEPT',
                    reason: `Source concept '${source}' belongs to tenant '${sourceTenant}', not '${normalizedTenant}'.`
                });
                continue;
            }

            if (sourceNode.validated === false) {
                refused.push({index, row, code: 'UNVALIDATED_SOURCE_CONCEPT', reason: `Source concept '${source}' is an unvalidated candidate (validated: false).`});
                continue;
            }

            const
                fileResolver      = resolveSplitTree || (!isCoreTenant
                    ? relPath => validateTenantFileReference(relPath, {tenantId: normalizedTenant, repoSlug: rowRepoSlug, defaultTenantId: sharedCoreTenant})
                    : undefined),
                validationOptions = fileResolver ? {resolveSplitTree: fileResolver} : undefined,
                targetCheck       = validateConceptEdgeTarget({type: row.type, target: row.target}, validationOptions);

            if (!targetCheck.valid) {
                refused.push({index, row, code: targetCheck.code, reason: targetCheck.reason});
                continue;
            }

            if (targetCheck.kind === 'concept') {
                const targetNode = nodesById.get(targetCheck.storedTarget);

                if (!targetNode) {
                    refused.push({index, row, code: 'MISSING_TARGET_CONCEPT', reason: `Target concept '${targetCheck.storedTarget}' does not exist in nodes.jsonl.`});
                    continue;
                }

                const targetTenant = resolveConceptTenant(targetNode, sharedCoreTenant);

                if (targetTenant !== normalizedTenant) {
                    refused.push({
                        index,
                        row,
                        code  : 'CROSS_TENANT_TARGET_CONCEPT',
                        reason: `Target concept '${targetCheck.storedTarget}' belongs to tenant '${targetTenant}', not '${normalizedTenant}'.`
                    });
                    continue;
                }

                if (targetNode.validated === false) {
                    refused.push({index, row, code: 'UNVALIDATED_TARGET_CONCEPT', reason: `Target concept '${targetCheck.storedTarget}' is an unvalidated candidate (validated: false).`});
                    continue;
                }
            }

            const
                storedTarget    = targetCheck.storedTarget,
                edgeType        = targetCheck.type,
                key             = buildEdgeTupleKey(source, storedTarget, edgeType, rowRepoSlug),
                activeEntries   = (linesByTuple.get(key) || []).filter(entry => !entry.removed),
                incomingNote    = typeof row.note === 'string' && row.note.length > 0 ? row.note : undefined,
                stampTenantMeta = !isCoreTenant || isTenantQualifiedConceptId(source) || Boolean(sourceNode.tenant),
                fileMeta        = targetCheck.kind === 'file' ? {
                    root       : targetCheck.root,
                    rootVersion: targetCheck.rootVersion ?? (targetCheck.root === 'neo-agent-brain' ? resolveBrainRootVersion() : null)
                } : {};

            if (activeEntries.length === 0) {
                const
                    record   = {
                        source,
                        target: storedTarget,
                        type  : edgeType,
                        ...(stampTenantMeta ? {tenant: normalizedTenant} : {}),
                        ...(rowRepoSlug ? {repoSlug: rowRepoSlug} : {}),
                        ...(incomingNote !== undefined ? {note: incomingNote} : {})
                    },
                    newEntry = {rawLine: JSON.stringify(record), edge: record, tupleKey: key, removed: false},
                    bucket   = linesByTuple.get(key);

                storeLines.push(newEntry);

                if (bucket) {
                    bucket.push(newEntry);
                } else {
                    linesByTuple.set(key, [newEntry]);
                }

                added.push({index, ...record, ...fileMeta});
            } else {
                const mismatchEntry = activeEntries.find(entry => {
                    const existingNote = typeof entry.edge.note === 'string' && entry.edge.note.length > 0 ? entry.edge.note : undefined;
                    return existingNote !== incomingNote;
                });

                if (!mismatchEntry) {
                    equal.push({
                        index,
                        source,
                        target: storedTarget,
                        type  : edgeType,
                        ...(rowRepoSlug ? {repoSlug: rowRepoSlug} : {}),
                        ...(incomingNote !== undefined ? {note: incomingNote} : {}),
                        ...fileMeta
                    });
                } else {
                    const existingNote = typeof mismatchEntry.edge.note === 'string' && mismatchEntry.edge.note.length > 0
                        ? mismatchEntry.edge.note
                        : null;

                    differs.push({
                        index,
                        source,
                        target: storedTarget,
                        type  : edgeType,
                        ...(rowRepoSlug ? {repoSlug: rowRepoSlug} : {}),
                        existingNote,
                        note  : incomingNote ?? null,
                        reason: 'Edge tuple already exists with a different note; remove with a decision reference before replacing.',
                        ...fileMeta
                    });
                }
            }
        }

        let written = false;

        if (!dryRun && (added.length > 0 || removed.length > 0)) {
            const
                survivingLines = storeLines.filter(entry => !entry.removed).map(entry => entry.rawLine),
                serialized     = survivingLines.length > 0 ? `${survivingLines.join('\n')}\n` : '';

            writeFileAtomicSync(edgesPath, serialized, {
                fsync       : true,
                mode        : 0o644,
                preserveMode: true
            });
            written = true;

            if (this.loaded) {
                this.loadGraph();
            }
        }

        return {
            ok    : refused.length === 0 && differs.length === 0,
            written,
            dryRun: Boolean(dryRun),
            tenant: normalizedTenant,
            counts: {
                total  : rows.length,
                added  : added.length,
                equal  : equal.length,
                differs: differs.length,
                removed: removed.length,
                absent : absent.length,
                refused: refused.length
            },
            added,
            equal,
            differs,
            removed,
            absent,
            refused
        };
    }

    /**
     * @summary Atomically removes all concept nodes and edges owned by one tenant from the plane
     * JSONL store (and optionally from `graphService`) while leaving every other tenant intact.
     *
     * Deletes strictly by tenant ownership (`node.tenant` / `parseConceptId(node.id).tenant` and
     * matching edge tenant / endpoints), never by `userId`, so deleting tenant A leaves tenant B
     * completely intact even when one principal holds memberships in both tenants.
     *
     * @param {Object} [options={}]
     * @param {String} options.tenant Required tenant identifier to delete.
     * @param {Boolean} [options.dryRun=false] When `true`, reports counts without writing disk or graph.
     * @param {Object|null} [options.graphService=null] Optional `GraphService` to purge projected graph rows in lockstep.
     * @returns {Object} Deletion summary `{ok, written, dryRun, tenant, deletedNodes, deletedEdges, deletedNodeIds, remainingNodes, remainingEdges, graph}`.
     */
    deleteTenantConcepts({tenant, dryRun = false, graphService = null} = {}) {
        const normalizedTenant = normalizeTenantId(tenant);

        if (!normalizedTenant) {
            return {
                ok            : false,
                written       : false,
                dryRun        : Boolean(dryRun),
                tenant        : null,
                code          : 'MISSING_TENANT',
                reason        : 'A non-empty tenant identifier is required.',
                deletedNodes  : 0,
                deletedEdges  : 0,
                deletedNodeIds: [],
                remainingNodes: 0,
                remainingEdges: 0,
                graph         : null
            };
        }

        const
            conceptsDir      = this.getConceptsDir(),
            nodesPath        = path.join(conceptsDir, 'nodes.jsonl'),
            edgesPath        = path.join(conceptsDir, 'edges.jsonl'),
            sharedCoreTenant = kbConfig.defaultTenantId;

        if (!dryRun) {
            assertTestWriteIsolated({storePath: conceptsDir, subsystem: 'concept-ontology'});
        }

        const
            deletedNodeIds = [],
            deletedSet     = new Set(),
            keptNodeLines  = [],
            keptEdgeLines  = [];

        let deletedEdges = 0;

        if (fs.existsSync(nodesPath)) {
            for (const rawLine of fs.readFileSync(nodesPath, 'utf8').split(/\r?\n/)) {
                const trimmed = rawLine.trim();
                if (!trimmed) continue;

                let parsed = null;
                try {
                    parsed = JSON.parse(trimmed);
                } catch {
                    parsed = null;
                }

                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.id === 'string') {
                    const rowTenant = resolveConceptTenant(parsed, sharedCoreTenant);

                    if (rowTenant === normalizedTenant) {
                        deletedNodeIds.push(parsed.id);
                        deletedSet.add(parsed.id);
                        continue;
                    }
                }

                keptNodeLines.push(trimmed);
            }
        }

        if (fs.existsSync(edgesPath)) {
            for (const rawLine of fs.readFileSync(edgesPath, 'utf8').split(/\r?\n/)) {
                const trimmed = rawLine.trim();
                if (!trimmed) continue;

                let parsed = null;
                try {
                    parsed = JSON.parse(trimmed);
                } catch {
                    parsed = null;
                }

                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    const
                        edgeTenant   = normalizeTenantId(parsed.tenant ?? parsed.tenantId),
                        sourceTenant = parseConceptId(parsed.source).tenant,
                        targetTenant = parseConceptId(parsed.target).tenant;

                    if (
                        deletedSet.has(parsed.source)
                        || deletedSet.has(parsed.target)
                        || edgeTenant === normalizedTenant
                        || sourceTenant === normalizedTenant
                        || targetTenant === normalizedTenant
                    ) {
                        deletedEdges++;
                        continue;
                    }
                }

                keptEdgeLines.push(trimmed);
            }
        }

        let written = false;

        if (!dryRun && (deletedNodeIds.length > 0 || deletedEdges > 0)) {
            if (fs.existsSync(nodesPath)) {
                writeFileAtomicSync(nodesPath, keptNodeLines.length > 0 ? `${keptNodeLines.join('\n')}\n` : '', {
                    fsync       : true,
                    mode        : 0o644,
                    preserveMode: true
                });
            }
            if (fs.existsSync(edgesPath)) {
                writeFileAtomicSync(edgesPath, keptEdgeLines.length > 0 ? `${keptEdgeLines.join('\n')}\n` : '', {
                    fsync       : true,
                    mode        : 0o644,
                    preserveMode: true
                });
            }
            written = true;

            if (this.loaded && fs.existsSync(nodesPath) && fs.existsSync(edgesPath)) {
                this.loadGraph();
            }
        }

        const graph = graphService?.deleteTenantConcepts
            ? graphService.deleteTenantConcepts({tenantId: normalizedTenant, dryRun})
            : null;

        return {
            ok            : true,
            written,
            dryRun        : Boolean(dryRun),
            tenant        : normalizedTenant,
            deletedNodes  : deletedNodeIds.length,
            deletedEdges,
            deletedNodeIds: deletedNodeIds.sort(),
            remainingNodes: keptNodeLines.length,
            remainingEdges: keptEdgeLines.length,
            graph
        };
    }

    /**
     * @summary Guard that throws if the graph has not been loaded.
     * @private
     */
    ensureLoaded() {
        if (!this.loaded) {
            throw new Error('[ConceptService] Graph not loaded. Call loadGraph() first.');
        }
    }
}

export default Neo.setupClass(ConceptService);
