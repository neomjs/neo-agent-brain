/**
 * @module ai/services/knowledge-base/conceptWalkKbFileGate
 * @summary The KB-side FILE resolver for concept-anchored retrieval's second surface — the
 * `ask_knowledge_base` analog of the memory-core `buildMemoryResolveCandidate` gate.
 *
 * Why FILE (not the no-op / federation I first, wrongly, proposed): the Native Edge Graph already
 * carries `CONCEPT → FILE` guide/source edges, and every KB document records the file it was
 * ingested from as `metadata.source`. So a concept walk that reaches a `FILE` neighbor resolves to
 * the KB doc whose `metadata.source` matches that file — a per-store enrichment, NOT MC↔KB
 * candidate federation (KB + MC share one Chroma deployment but separate collections).
 *
 * Security + purity: like the memory gate, this is pure and fully injectable so the authorization
 * (the KB's existing tenant filtering) lives in the injected `findKbDocBySource` — the resolver owns
 * only the FILE-label gate, the `file:`/`file-` id-dialect normalization, and the candidate shaping,
 * and fails closed on any lookup error. A non-`FILE` neighbor is rejected before any lookup.
 */

import {parseTenantFileNodeId} from '../shared/conceptIdentity.mjs';

const FILE_LABEL = 'FILE';

/**
 * @summary Normalizes a graph FILE node id to its bare source path — covering tenant-qualified
 * (`file:<tenant>[::<path>|:<repoSlug>::<path>]`) and legacy (`file:<path>` / `file-<path>`)
 * dialects. An id with none of those prefixes is returned unchanged (the caller's FILE-label gate
 * already vouched it is a file node).
 * @param {String} nodeId A FILE node id, e.g. `file:tenant-a::src/vdom/Helper.mjs` or `file-src/vdom/Helper.mjs`.
 * @returns {String|null} The bare source path, or null when the id is empty.
 */
export function normalizeFileNodeIdToSource(nodeId) {
    const parsed = parseTenantFileNodeId(nodeId);

    return parsed.relativePath && parsed.relativePath.length ? parsed.relativePath : null
}

/**
 * @summary Parses a graph FILE node id into its normalized source path plus optional tenant/repo scope.
 * @param {String} nodeId A FILE node id.
 * @returns {{source: String|null, tenant: String|null, repoSlug: String|null}}
 */
export function parseKbFileNodeTarget(nodeId) {
    const parsed = parseTenantFileNodeId(nodeId);

    return {
        source  : parsed.relativePath && parsed.relativePath.length ? parsed.relativePath : null,
        tenant  : parsed.tenant,
        repoSlug: parsed.repoSlug
    }
}

/**
 * @summary Builds the `resolveCandidate` gate the retrieval wrap injects for the KB surface — resolve
 * a walk-reached FILE node to its authorized KB document, or return null (the wrap counts nulls as
 * `filteredOut`).
 *
 * @param {Object} options
 * @param {Function} options.findKbDocBySource `async (sourcePath, scope?) => authorizedKbDoc | null` — the
 *     caller's KB lookup that returns the doc for a source path ONLY when it passes the KB's existing
 *     tenant filtering (authorization stays caller-owned, exactly as the memory gate delegates to its
 *     collection). Absent → every FILE node resolves to null (fail-closed).
 * @returns {Function} `async (nodeId, {neighborLabel}) => kbDocCandidate | null`.
 */
export function buildKbFileResolveCandidate({findKbDocBySource}) {
    return async function resolveWalkKbDoc(nodeId, {neighborLabel} = {}) {
        // Only FILE neighbors map to KB documents — reject anything else with no lookup.
        if (neighborLabel !== FILE_LABEL) {
            return null
        }

        const {source, tenant, repoSlug} = parseKbFileNodeTarget(nodeId);

        if (!source) {
            return null
        }

        const scope = (tenant || repoSlug)
            ? {
                ...(tenant   ? {tenantId: tenant} : {}),
                ...(repoSlug ? {repoSlug}         : {})
            }
            : null;

        let doc = null;

        try {
            doc = scope
                ? await findKbDocBySource?.(source, scope)
                : await findKbDocBySource?.(source)
        } catch {
            return null // fail-closed: a lookup error never surfaces an unverified doc
        }

        if (!doc) {
            return null // not found, or filtered out by the KB's tenant authorization
        }

        return {...doc, source}
    }
}
