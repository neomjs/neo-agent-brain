import crypto from 'node:crypto';
import fs     from 'node:fs/promises';
import os     from 'node:os';
import path   from 'node:path';
import {
    DEFAULT_CONCEPT_TENANT_ID,
    normalizeTenantId,
    resolveConceptProvenance,
    resolveConceptTenant
} from '../../shared/conceptIdentity.mjs';

/**
 * @module ai/services/knowledge-base/helpers/conceptKbProjection
 * @summary Pure, Neo-free plane concept store -> Knowledge Base projection helper and receipt collector.
 *
 * Projects admitted concepts (`validated !== false`) from the plane concept store (`nodes.jsonl` +
 * `edges.jsonl`) into Chroma under the reserved internal write scope
 * `{repoSlug: 'plane:concepts', rootKind: 'plane-concept-store'}`, completely disjoint from
 * ordinary repository ingestion and legacy `repoSlug: 'neo'` rows.
 */

export const CONCEPT_PROJECTION_REPO_SLUG       = 'plane:concepts';
export const CONCEPT_PROJECTION_ROOT_KIND       = 'plane-concept-store';
export const RESERVED_INTERNAL_REPO_SLUG_PREFIX = 'plane:';
export const KB_RESERVED_REPO_SLUG_FORBIDDEN    = 'KB_RESERVED_REPO_SLUG_FORBIDDEN';

const CHROMA_PAGE_LIMIT = 2000;

/**
 * @summary Returns true when `repoSlug` targets a reserved internal `plane:*` KB projection scope.
 * @param {*} repoSlug Candidate repository slug.
 * @returns {Boolean}
 */
export function isReservedInternalRepoSlug(repoSlug) {
    return typeof repoSlug === 'string'
        && repoSlug.trim().toLowerCase().startsWith(RESERVED_INTERNAL_REPO_SLUG_PREFIX);
}

/**
 * @summary Builds a structured `KB_RESERVED_REPO_SLUG_FORBIDDEN` summary error descriptor.
 * @param {String} repoSlug Rejected repository slug.
 * @param {Object} [details] Optional diagnostic details.
 * @returns {{code: String, message: String, details?: Object}}
 */
export function createReservedRepoSlugError(repoSlug, details) {
    return {
        code   : KB_RESERVED_REPO_SLUG_FORBIDDEN,
        message: `Repository slug '${repoSlug}' is reserved for internal Knowledge Base projections.`,
        ...(details === undefined ? {} : {details})
    };
}

/**
 * @summary Throws `KB_RESERVED_REPO_SLUG_FORBIDDEN` when `repoSlug` is reserved; otherwise returns it unchanged.
 * @param {*} repoSlug Candidate repository slug.
 * @returns {*}
 */
export function assertAllowedTenantRepoSlug(repoSlug) {
    if (isReservedInternalRepoSlug(repoSlug)) {
        const {code, message} = createReservedRepoSlugError(repoSlug);
        throw Object.assign(new Error(message), {code});
    }

    return repoSlug;
}

/**
 * @summary Returns true when a Chroma metadata row belongs to the plane concept projection scope.
 * @param {Object|null|undefined} metadata Chroma row metadata.
 * @returns {Boolean}
 */
export function isConceptProjectionRow(metadata) {
    return Boolean(
        metadata
        && typeof metadata === 'object'
        && (
            metadata.rootKind === CONCEPT_PROJECTION_ROOT_KIND
            || metadata.repoSlug === CONCEPT_PROJECTION_REPO_SLUG
        )
    );
}

/**
 * @summary Returns true when a concept store row carries a valid non-empty string `id`.
 * @param {*} node Candidate concept node row from `nodes.jsonl`.
 * @returns {Boolean}
 */
export function hasValidConceptIdentity(node) {
    return Boolean(
        node
        && typeof node === 'object'
        && !Array.isArray(node)
        && typeof node.id === 'string'
        && node.id.trim().length > 0
    );
}

/**
 * @summary Validates that every parsed concept node has a unique non-empty string identity.
 * @param {*} nodes Candidate concept node array.
 * @returns {String|null} Corruption reason when any node is malformed or duplicated; otherwise `null`.
 */
function findConceptIdentityViolation(nodes) {
    if (!Array.isArray(nodes)) {
        return 'Concept store nodes payload is not an array.';
    }

    const seenIds = new Set();

    for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];

        if (!hasValidConceptIdentity(node)) {
            const actualType = node === null ? 'null' : (Array.isArray(node) ? 'array' : typeof node?.id);
            return `Concept store contains malformed node identity at index ${index} (id type: ${actualType}).`;
        }

        const normalizedId = node.id.trim();

        if (seenIds.has(normalizedId)) {
            return `Concept store contains duplicate node identity '${normalizedId}'.`;
        }

        seenIds.add(normalizedId);
    }

    return null;
}

/**
 * @summary Returns true when a plane concept node is admitted for Knowledge Base projection.
 * @param {*} node Concept node row from `nodes.jsonl`.
 * @returns {Boolean}
 */
export function isAdmittedConceptNode(node) {
    return hasValidConceptIdentity(node)
        && node.validated !== false
        && node.validated !== 'false';
}

/**
 * @summary Builds the qualified, collision-free KB `source` path for a projected plane concept.
 * @param {String} tenantId Owning tenant identifier.
 * @param {String} conceptId Concept node identifier.
 * @returns {String}
 */
export function buildConceptProjectionSource(tenantId, conceptId) {
    const resolvedTenant = normalizeTenantId(tenantId) || DEFAULT_CONCEPT_TENANT_ID;
    const resolvedId     = typeof conceptId === 'string' ? conceptId.trim() : '';

    if (!resolvedId) {
        throw new TypeError('conceptKbProjection.buildConceptProjectionSource: a non-empty conceptId is required.');
    }

    return `plane-concepts/${resolvedTenant}/${resolvedId}`;
}

/**
 * @summary Materializes non-empty, human-readable concept text for embedding and RAG hydration.
 * @param {Object} [node={}] Concept node record.
 * @returns {String}
 */
export function buildConceptProjectionContent(node = {}) {
    const name        = typeof node.name === 'string' ? node.name.trim() : '';
    const id          = typeof node.id === 'string' ? node.id.trim() : '';
    const description = typeof node.description === 'string' ? node.description.trim() : '';
    const aliases     = Array.isArray(node.aliases)
        ? node.aliases.map(item => String(item ?? '').trim()).filter(Boolean)
        : [];
    const tags = Array.isArray(node.tags)
        ? node.tags.map(item => String(item ?? '').trim()).filter(Boolean)
        : [];
    const rawLayer = node.ontologyLayer ?? node.layer;
    const layer    = typeof rawLayer === 'string' ? rawLayer.trim() : '';
    const tier     = node.tier !== undefined && node.tier !== null && node.tier !== ''
        ? String(node.tier).trim()
        : '';
    const lines = [];

    if (name || id)        lines.push(`# ${name || id}`);
    if (description)       lines.push(description);
    if (aliases.length)    lines.push(`Aliases: ${aliases.join(', ')}`);
    if (tags.length)       lines.push(`Tags: ${tags.join(', ')}`);
    if (layer)             lines.push(`Layer: ${layer}`);
    if (tier)              lines.push(`Tier: ${tier}`);

    return lines.join('\n') || name || id || 'concept';
}

/**
 * @summary Builds one Chroma-safe `type: 'concept'` chunk from an admitted plane concept node.
 * @param {Object} node Admitted concept node.
 * @param {Object} [options]
 * @param {String} [options.defaultTenantId=DEFAULT_CONCEPT_TENANT_ID] Fallback tenant identifier.
 * @returns {Object}
 */
export function buildConceptProjectionChunk(node, {defaultTenantId = DEFAULT_CONCEPT_TENANT_ID} = {}) {
    if (!isAdmittedConceptNode(node)) {
        throw new TypeError('conceptKbProjection.buildConceptProjectionChunk: node must be an admitted concept with a non-empty id.');
    }

    const provenance = resolveConceptProvenance(node, {defaultTenantId});
    const tenantId   = provenance.tenant;
    const conceptId  = node.id.trim();
    const name       = typeof node.name === 'string' && node.name.trim() ? node.name.trim() : conceptId;
    const source     = buildConceptProjectionSource(tenantId, conceptId);
    const text       = buildConceptProjectionContent(node);
    const rawLayer   = node.ontologyLayer ?? node.layer;
    const layer      = typeof rawLayer === 'string' ? rawLayer.trim() : '';
    const tier       = node.tier !== undefined && node.tier !== null && node.tier !== '' && Number.isFinite(Number(node.tier))
        ? Number(node.tier)
        : undefined;
    const aliases = Array.isArray(node.aliases)
        ? node.aliases.map(item => String(item ?? '').trim()).filter(Boolean).join(', ')
        : '';
    const tags = Array.isArray(node.tags)
        ? node.tags.map(item => String(item ?? '').trim()).filter(Boolean).join(', ')
        : '';
    const hash = crypto.createHash('sha256').update(JSON.stringify({
        tenantId,
        repoSlug : CONCEPT_PROJECTION_REPO_SLUG,
        rootKind : CONCEPT_PROJECTION_ROOT_KIND,
        conceptId,
        source,
        name,
        content  : text,
        layer,
        tier     : tier ?? null,
        aliases,
        tags,
        validated: true
    })).digest('hex');

    return {
        type       : 'concept',
        name,
        conceptId,
        source,
        sourcePath : source,
        content    : text,
        description: text,
        hash,
        validated  : true,
        tenantId,
        repoSlug   : CONCEPT_PROJECTION_REPO_SLUG,
        rootKind   : CONCEPT_PROJECTION_ROOT_KIND,
        origin     : provenance.origin,
        ...(layer ? {layer} : {}),
        ...(tier !== undefined ? {tier} : {}),
        ...(aliases ? {aliases} : {}),
        ...(tags ? {tags} : {})
    };
}

/**
 * @summary Probes one store file so missing (`ENOENT`) is distinct from unreadable (`EACCES`, non-file).
 * @param {String} filePath
 * @returns {Promise<{exists: Boolean, unreadable: Boolean, reason?: String}>}
 */
async function probeStoreFile(filePath) {
    try {
        const stat = await fs.stat(filePath);

        if (!stat.isFile()) {
            return {exists: false, unreadable: true, reason: `Expected file at ${path.basename(filePath)}.`};
        }

        return {exists: true, unreadable: false};
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return {exists: false, unreadable: false};
        }

        return {exists: false, unreadable: true, reason: error?.message || 'Unable to stat store file.'};
    }
}

/**
 * @summary Counts non-empty lines in raw JSONL text.
 * @param {String} text
 * @returns {Number}
 */
function countNonEmptyLines(text) {
    return String(text || '').split(/\r?\n/u).filter(line => line.trim().length > 0).length;
}

/**
 * @summary Certifies whether a plane concept store is `readable` or fails closed (`missing`, `partial`, `unreadable`, `corrupt`).
 *
 * Counts non-empty raw lines alongside `ConceptService.loadGraph(nodesPath, edgesPath)` so
 * malformed JSON lines that `ConceptService.parseJsonl` skips with a warning are caught as `corrupt`.
 *
 * @param {Object} [options]
 * @param {String} options.conceptsDir Absolute path to the plane concept store directory.
 * @param {Object} [options.conceptService] Optional injected `ConceptService` collaborator.
 * @returns {Promise<{status: ('missing'|'partial'|'unreadable'|'corrupt'|'readable'), nodes: Object[], edges: Object[], loadStats: Object|null, reason: String|null}>}
 */
export async function inspectConceptStoreReadiness({conceptsDir, conceptService} = {}) {
    if (typeof conceptsDir !== 'string' || !conceptsDir.trim()) {
        return {
            status   : 'missing',
            nodes    : [],
            edges    : [],
            loadStats: null,
            reason   : 'conceptsDir is not configured.'
        };
    }

    const nodesPath                = path.join(conceptsDir, 'nodes.jsonl');
    const edgesPath                = path.join(conceptsDir, 'edges.jsonl');
    const [nodesProbe, edgesProbe] = await Promise.all([
        probeStoreFile(nodesPath),
        probeStoreFile(edgesPath)
    ]);

    if (nodesProbe.unreadable || edgesProbe.unreadable) {
        return {
            status   : 'unreadable',
            nodes    : [],
            edges    : [],
            loadStats: null,
            reason   : nodesProbe.reason || edgesProbe.reason || 'Concept store is unreadable.'
        };
    }

    if (!nodesProbe.exists && !edgesProbe.exists) {
        return {
            status   : 'missing',
            nodes    : [],
            edges    : [],
            loadStats: null,
            reason   : 'Concept store files nodes.jsonl and edges.jsonl are absent.'
        };
    }

    if (nodesProbe.exists !== edgesProbe.exists) {
        const missingName = nodesProbe.exists ? 'edges.jsonl' : 'nodes.jsonl';
        return {
            status   : 'partial',
            nodes    : [],
            edges    : [],
            loadStats: null,
            reason   : `Concept store is partial: missing ${missingName}.`
        };
    }

    let rawNodesText, rawEdgesText;

    try {
        [rawNodesText, rawEdgesText] = await Promise.all([
            fs.readFile(nodesPath, 'utf8'),
            fs.readFile(edgesPath, 'utf8')
        ]);
    } catch (error) {
        return {
            status   : 'unreadable',
            nodes    : [],
            edges    : [],
            loadStats: null,
            reason   : `Unable to read concept store files: ${error.message}`
        };
    }

    const rawNodesNonEmpty = countNonEmptyLines(rawNodesText);
    const rawEdgesNonEmpty = countNonEmptyLines(rawEdgesText);
    const resolvedService  = conceptService || (await import('../../ConceptService.mjs')).default;

    let loadStats;

    try {
        loadStats = await resolvedService.loadGraph(nodesPath, edgesPath);
    } catch (error) {
        return {
            status   : 'unreadable',
            nodes    : [],
            edges    : [],
            loadStats: null,
            reason   : `ConceptService.loadGraph failed: ${error.message}`
        };
    }

    const nodes = Array.isArray(loadStats?.nodes)
        ? loadStats.nodes
        : (resolvedService.nodes instanceof Map ? [...resolvedService.nodes.values()] : []);
    const edges = Array.isArray(loadStats?.edges)
        ? loadStats.edges
        : (resolvedService.edgesBySource instanceof Map ? [...resolvedService.edgesBySource.values()].flat() : []);
    const errors = Array.isArray(loadStats?.errors) ? loadStats.errors : [];

    if (errors.length > 0 || nodes.length !== rawNodesNonEmpty || edges.length !== rawEdgesNonEmpty) {
        return {
            status: 'corrupt',
            nodes : [],
            edges : [],
            loadStats,
            reason: `Concept store integrity mismatch: ${errors.length} load error(s), `
                + `parsed ${nodes.length}/${rawNodesNonEmpty} node line(s) and ${edges.length}/${rawEdgesNonEmpty} edge line(s).`
        };
    }

    const identityViolation = findConceptIdentityViolation(nodes);

    if (identityViolation) {
        return {
            status: 'corrupt',
            nodes : [],
            edges : [],
            loadStats,
            reason: identityViolation
        };
    }

    return {
        status: 'readable',
        nodes,
        edges,
        loadStats,
        reason: null
    };
}

/**
 * @summary Builds the Chroma `where` filter matching strictly projected plane concept rows.
 * @returns {Object}
 */
function buildConceptProjectionCollectionFilter() {
    return {
        $and: [
            {repoSlug: {$eq: CONCEPT_PROJECTION_REPO_SLUG}},
            {rootKind: {$eq: CONCEPT_PROJECTION_ROOT_KIND}}
        ]
    };
}

/**
 * @summary Enumerates tenant IDs that currently hold projected concept rows in Chroma.
 * @param {Object} collection Chroma collection handle.
 * @returns {Promise<Set<String>>}
 */
async function readProjectedConceptTenants(collection) {
    const tenants = new Set();
    const where   = buildConceptProjectionCollectionFilter();

    for (let offset = 0; ; offset += CHROMA_PAGE_LIMIT) {
        const batch = await collection.get({where, include: ['metadatas'], limit: CHROMA_PAGE_LIMIT, offset});
        const ids   = batch?.ids || [];

        for (let i = 0; i < ids.length; i++) {
            const metadata = batch?.metadatas?.[i] || {};

            if (metadata.repoSlug !== CONCEPT_PROJECTION_REPO_SLUG || metadata.rootKind !== CONCEPT_PROJECTION_ROOT_KIND) {
                continue;
            }

            const tenantId = normalizeTenantId(metadata.tenantId);
            if (tenantId) tenants.add(tenantId);
        }

        if (ids.length < CHROMA_PAGE_LIMIT) break;
    }

    return tenants;
}

/**
 * @summary Resolves the Knowledge Base Chroma collection lazily without top-level service imports.
 * @param {Object} [options]
 * @param {Object} [options.collection]
 * @param {Object} [options.chromaManager]
 * @returns {Promise<Object>}
 */
async function resolveKnowledgeBaseCollection({collection, chromaManager} = {}) {
    if (collection) return collection;

    const manager = chromaManager || (await import('../ChromaManager.mjs')).default;
    if (!chromaManager && typeof manager.ready === 'function') {
        await manager.ready();
    }

    return manager.getKnowledgeBaseCollection();
}

/**
 * @summary Builds a fail-closed skipped projection summary for non-readable concept stores.
 * @param {Object} options
 * @param {String} options.status Readiness status (`missing`, `partial`, `unreadable`, or `corrupt`).
 * @param {String|null} options.reason Human-readable skip reason.
 * @returns {Object}
 */
function buildSkippedProjectionResult({status, reason}) {
    return {
        status,
        readinessStatus    : status,
        skipped            : true,
        reason,
        projectedTenants   : 0,
        failedTenants      : 0,
        incompleteTenants  : 0,
        chunksProjected    : 0,
        deletedStaleRows   : 0,
        deletedStaleTenants: 0,
        perTenant          : {},
        errors             : []
    };
}

/**
 * @summary Evaluates whether a `VectorService.embed` return value represents a fully settled tenant write.
 * @param {Object|null|undefined} embedResult Return payload from `VectorService.embed`.
 * @param {Number} chunkCount Number of admitted concept chunks offered for the tenant.
 * @returns {{settled: Boolean, status: ('completed'|'failed'|'incomplete'), code: String|null, message: String|null, remaining: Number, yielded: Boolean, failedBatchesCount: Number, poisonedChunksCount: Number}}
 */
function inspectEmbedSettlement(embedResult, chunkCount) {
    const remaining           = Number(embedResult?.remaining || 0);
    const yielded             = embedResult?.yielded === true;
    const skipped             = embedResult?.skipped === true || Number(embedResult?.skipped || 0) > 0;
    const failedBatchesCount  = Array.isArray(embedResult?.failedBatches) ? embedResult.failedBatches.length : 0;
    const poisonedChunksCount = Array.isArray(embedResult?.poisonedChunks) ? embedResult.poisonedChunks.length : 0;
    const hasSettledBounds    = embedResult?.settled !== null
        && embedResult?.settled !== undefined
        && embedResult?.accepted !== null
        && embedResult?.accepted !== undefined
        && Number.isFinite(Number(embedResult.settled))
        && Number.isFinite(Number(embedResult.accepted));
    const underSettled        = chunkCount > 0 && hasSettledBounds && Number(embedResult.settled) < Number(embedResult.accepted);

    if (embedResult?.error) {
        return {
            settled            : false,
            status             : 'failed',
            code               : embedResult.code || 'KB_CONCEPT_PROJECTION_EMBED_ERROR',
            message            : embedResult.message || String(embedResult.error),
            remaining,
            yielded,
            failedBatchesCount,
            poisonedChunksCount
        };
    }

    const reasons = [];
    if (remaining > 0)           reasons.push(`${remaining} chunk(s) remaining`);
    if (yielded)                 reasons.push('embed yielded before completion');
    if (skipped)                 reasons.push('embed reported skipped chunks');
    if (failedBatchesCount > 0)  reasons.push(`${failedBatchesCount} failed batch(es)`);
    if (poisonedChunksCount > 0) reasons.push(`${poisonedChunksCount} poisoned chunk(s)`);
    if (underSettled)            reasons.push(`settled ${Number(embedResult.settled)}/${Number(embedResult.accepted)} accepted chunk(s)`);

    if (reasons.length > 0) {
        return {
            settled            : false,
            status             : 'incomplete',
            code               : 'KB_CONCEPT_PROJECTION_UNSETTLED',
            message            : `Concept projection did not settle: ${reasons.join('; ')}.`,
            remaining,
            yielded,
            failedBatchesCount,
            poisonedChunksCount
        };
    }

    return {
        settled            : true,
        status             : 'completed',
        code               : null,
        message            : null,
        remaining          : 0,
        yielded            : false,
        failedBatchesCount : 0,
        poisonedChunksCount: 0
    };
}

/**
 * @summary Projects admitted plane concepts into Chroma per tenant under the disjoint concept write scope.
 *
 * Fails closed with zero writes and zero deletions when the concept store is `missing`, `partial`,
 * `unreadable`, or `corrupt`. For certified `readable` stores, reconciles every tenant present in
 * the store or already holding projected concept rows in Chroma, writing an empty temp JSONL when a
 * tenant has zero admitted concepts so demotions withdraw stale projected rows cleanly. Only
 * settled tenant writes contribute to `projectedTenants`, `chunksProjected`, `deletedStaleRows`,
 * and `deletedStaleTenants`; thrown errors and unsettled embed payloads are surfaced explicitly.
 *
 * @param {Object} [options]
 * @param {String} options.conceptsDir Absolute path to the plane concept store directory.
 * @param {String} [options.defaultTenantId=DEFAULT_CONCEPT_TENANT_ID] Fallback tenant identifier.
 * @param {Object} [options.conceptService] Optional injected `ConceptService`.
 * @param {Object} [options.vectorService] Optional injected `VectorService`.
 * @param {Object} [options.chromaManager] Optional injected `ChromaManager`.
 * @param {Object} [options.collection] Optional injected Chroma collection handle.
 * @param {String} [options.tmpDir] Optional parent directory for temporary JSONL staging files.
 * @returns {Promise<Object>}
 */
export async function projectConceptsToKnowledgeBase({
    conceptsDir,
    defaultTenantId = DEFAULT_CONCEPT_TENANT_ID,
    conceptService,
    vectorService,
    chromaManager,
    collection,
    tmpDir
} = {}) {
    const readiness = await inspectConceptStoreReadiness({conceptsDir, conceptService});

    if (readiness.status !== 'readable') {
        return buildSkippedProjectionResult({
            status: readiness.status,
            reason: readiness.reason
        });
    }

    const identityViolation = findConceptIdentityViolation(readiness.nodes);

    if (identityViolation) {
        return buildSkippedProjectionResult({
            status: 'corrupt',
            reason: identityViolation
        });
    }

    const resolvedCollection    = await resolveKnowledgeBaseCollection({collection, chromaManager});
    const resolvedVectorService = vectorService || (await import('../VectorService.mjs')).default;

    if (!vectorService && typeof resolvedVectorService.ready === 'function') {
        await resolvedVectorService.ready();
    }

    const admittedByTenant         = new Map();
    const allStoreTenants          = new Set();
    const existingProjectedTenants = await readProjectedConceptTenants(resolvedCollection);

    for (const node of readiness.nodes) {
        const tenantId = resolveConceptTenant(node, defaultTenantId);
        allStoreTenants.add(tenantId);

        if (!isAdmittedConceptNode(node)) continue;

        let list = admittedByTenant.get(tenantId);
        if (!list) admittedByTenant.set(tenantId, list = []);
        list.push(buildConceptProjectionChunk(node, {defaultTenantId}));
    }

    const targetTenants = [...new Set([
        ...admittedByTenant.keys(),
        ...allStoreTenants,
        ...existingProjectedTenants
    ])].sort();

    const perTenant           = {};
    const errors              = [];
    let   projectedTenants    = 0;
    let   failedTenants       = 0;
    let   incompleteTenants   = 0;
    let   chunksProjected     = 0;
    let   deletedStaleRows    = 0;
    let   deletedStaleTenants = 0;

    if (targetTenants.length === 0) {
        return {
            status             : 'readable',
            readinessStatus    : 'readable',
            skipped            : false,
            reason             : null,
            projectedTenants   : 0,
            failedTenants      : 0,
            incompleteTenants  : 0,
            chunksProjected    : 0,
            deletedStaleRows   : 0,
            deletedStaleTenants: 0,
            perTenant,
            errors
        };
    }

    const workDir = await fs.mkdtemp(path.join(tmpDir || os.tmpdir(), 'neo-kb-concept-projection-'));

    try {
        for (let index = 0; index < targetTenants.length; index++) {
            const tenantId  = targetTenants[index];
            const chunks    = admittedByTenant.get(tenantId) || [];
            const jsonlPath = path.join(workDir, `concepts-${index}.jsonl`);
            const payload   = chunks.length > 0 ? chunks.map(chunk => JSON.stringify(chunk)).join('\n') : '';

            await fs.writeFile(jsonlPath, payload, 'utf8');

            try {
                const embedResult = await resolvedVectorService.embed(jsonlPath, {
                    viaMcp       : false,
                    deleteStale  : true,
                    tenantContext: {
                        tenantId,
                        repoSlug     : CONCEPT_PROJECTION_REPO_SLUG,
                        ownedRootKind: CONCEPT_PROJECTION_ROOT_KIND
                    }
                });
                const deleted    = Number(embedResult?.deleted || 0);
                const embedded   = Number(embedResult?.embedded || 0);
                const settlement = inspectEmbedSettlement(embedResult, chunks.length);

                if (!settlement.settled) {
                    if (settlement.status === 'failed') {
                        failedTenants++;
                    } else {
                        incompleteTenants++;
                    }

                    perTenant[tenantId] = {
                        status             : settlement.status,
                        admittedCount      : chunks.length,
                        embedded,
                        deleted,
                        remaining          : settlement.remaining,
                        yielded            : settlement.yielded,
                        failedBatchesCount : settlement.failedBatchesCount,
                        poisonedChunksCount: settlement.poisonedChunksCount,
                        error              : settlement.message
                    };
                    errors.push({
                        tenantId,
                        code   : settlement.code,
                        message: settlement.message
                    });
                    continue;
                }

                projectedTenants++;
                chunksProjected  += chunks.length;
                deletedStaleRows += deleted;

                if (chunks.length === 0 && deleted > 0) {
                    deletedStaleTenants++;
                }

                perTenant[tenantId] = {
                    status       : 'completed',
                    admittedCount: chunks.length,
                    embedded,
                    deleted
                };
            } catch (error) {
                const message = error?.message || String(error);
                const code    = error?.code || 'KB_CONCEPT_PROJECTION_FAILED';

                failedTenants++;
                perTenant[tenantId] = {
                    status       : 'failed',
                    admittedCount: chunks.length,
                    embedded     : 0,
                    deleted      : 0,
                    code,
                    error        : message
                };
                errors.push({tenantId, code, message});
            }
        }
    } finally {
        await fs.rm(workDir, {recursive: true, force: true});
    }

    const hasFailures = errors.length > 0 || failedTenants > 0 || incompleteTenants > 0;
    const status      = hasFailures ? (failedTenants > 0 ? 'failed' : 'incomplete') : 'readable';
    const reason      = hasFailures
        ? `Concept projection did not settle cleanly for ${errors.length} of ${targetTenants.length} tenant(s)`
            + ` (${failedTenants} failed, ${incompleteTenants} incomplete).`
        : null;

    return {
        status,
        readinessStatus: 'readable',
        skipped        : false,
        reason,
        projectedTenants,
        failedTenants,
        incompleteTenants,
        chunksProjected,
        deletedStaleRows,
        deletedStaleTenants,
        perTenant,
        errors
    };
}

/**
 * @summary Collects a per-tenant vector receipt strictly inside the projected plane concept scope.
 *
 * Excludes legacy `repoSlug: 'neo'` rows and all ordinary tenant repositories.
 *
 * @param {Object} [options]
 * @param {Object} [options.collection] Optional injected Chroma collection handle.
 * @param {Object} [options.chromaManager] Optional injected `ChromaManager`.
 * @returns {Promise<{repoSlug: String, rootKind: String, totalVectors: Number, perTenant: Object<String, Number>, legacyNeoExcluded: Boolean}>}
 */
export async function collectConceptProjectionReceipt({collection, chromaManager} = {}) {
    const resolvedCollection = await resolveKnowledgeBaseCollection({collection, chromaManager});
    const where              = buildConceptProjectionCollectionFilter();
    const perTenant          = {};
    let   totalVectors       = 0;

    for (let offset = 0; ; offset += CHROMA_PAGE_LIMIT) {
        const batch = await resolvedCollection.get({where, include: ['metadatas'], limit: CHROMA_PAGE_LIMIT, offset});
        const ids   = batch?.ids || [];

        for (let i = 0; i < ids.length; i++) {
            const metadata = batch?.metadatas?.[i] || {};

            if (metadata.repoSlug !== CONCEPT_PROJECTION_REPO_SLUG || metadata.rootKind !== CONCEPT_PROJECTION_ROOT_KIND) {
                continue;
            }

            const tenantId = normalizeTenantId(metadata.tenantId) || DEFAULT_CONCEPT_TENANT_ID;
            perTenant[tenantId] = (perTenant[tenantId] || 0) + 1;
            totalVectors++;
        }

        if (ids.length < CHROMA_PAGE_LIMIT) break;
    }

    return {
        repoSlug         : CONCEPT_PROJECTION_REPO_SLUG,
        rootKind         : CONCEPT_PROJECTION_ROOT_KIND,
        totalVectors,
        perTenant,
        legacyNeoExcluded: true
    };
}

/**
 * @summary Classifies a concept projection result into a bounded REM phase status, optional warning, and audit details.
 * @param {Object|null|undefined} projectionResult Return payload from `projectConceptsToKnowledgeBase`.
 * @returns {{phaseStatus: ('completed'|'skipped'|'failed'), warningMessage: String|null, details: Object}}
 */
export function summarizeConceptKbProjectionPhaseOutcome(projectionResult) {
    const projectionErrors  = Array.isArray(projectionResult?.errors) ? projectionResult.errors : [];
    const failedTenants     = Number(projectionResult?.failedTenants || 0);
    const incompleteTenants = Number(projectionResult?.incompleteTenants || 0);
    const hasOutcomeError   = projectionErrors.length > 0
        || projectionResult?.status === 'failed'
        || projectionResult?.status === 'incomplete'
        || failedTenants > 0
        || incompleteTenants > 0;

    if (projectionResult?.skipped === true) {
        const readinessStatus = projectionResult.status ?? 'skipped';
        const warningMessage  = readinessStatus !== 'missing'
            ? `[RemDigestion] Best-effort concept KB projection skipped (${readinessStatus}); `
                + `continuing REM pipeline: ${projectionResult.reason || 'store not readable'}`
            : null;

        return {
            phaseStatus: 'skipped',
            warningMessage,
            details    : {
                readinessStatus,
                reason             : projectionResult.reason ?? null,
                projectedTenants   : 0,
                chunksProjected    : 0,
                deletedStaleRows   : 0,
                deletedStaleTenants: 0
            }
        };
    }

    if (hasOutcomeError) {
        const boundedErrors = projectionErrors.slice(0, 5).map(entry => ({
            tenantId: entry?.tenantId ?? null,
            code    : entry?.code ?? null,
            message : String(entry?.message || entry).slice(0, 240)
        }));
        const outcome        = projectionResult?.status === 'incomplete' ? 'incomplete' : 'failed';
        const warningMessage = `[RemDigestion] Best-effort concept KB projection ${outcome} `
            + `(errors=${projectionErrors.length}, failedTenants=${failedTenants}, `
            + `incompleteTenants=${incompleteTenants}); continuing REM pipeline: `
            + `${projectionResult?.reason || boundedErrors[0]?.message || 'unsettled projection'}`;

        return {
            phaseStatus: 'failed',
            warningMessage,
            details    : {
                outcome,
                readinessStatus    : projectionResult?.readinessStatus ?? 'readable',
                reason             : projectionResult?.reason ?? null,
                projectedTenants   : Number(projectionResult?.projectedTenants || 0),
                failedTenants,
                incompleteTenants,
                chunksProjected    : Number(projectionResult?.chunksProjected || 0),
                deletedStaleRows   : Number(projectionResult?.deletedStaleRows || 0),
                deletedStaleTenants: Number(projectionResult?.deletedStaleTenants || 0),
                errorCount         : projectionErrors.length,
                errors             : boundedErrors
            }
        };
    }

    return {
        phaseStatus   : 'completed',
        warningMessage: null,
        details       : {
            status             : projectionResult?.status ?? 'readable',
            projectedTenants   : Number(projectionResult?.projectedTenants || 0),
            chunksProjected    : Number(projectionResult?.chunksProjected || 0),
            deletedStaleRows   : Number(projectionResult?.deletedStaleRows || 0),
            deletedStaleTenants: Number(projectionResult?.deletedStaleTenants || 0)
        }
    };
}
