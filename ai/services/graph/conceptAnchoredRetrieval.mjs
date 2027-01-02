import {conceptClusterKey, walkConceptNeighborhood} from './conceptNeighborhoodProbe.mjs';
import {isEntityTenantVisible}                      from '../memory-core/helpers/graphRlsVisibility.mjs';

/**
 * @module ai/services/graph/conceptAnchoredRetrieval
 * @summary Concept-anchored retrieval enrichment wrapper over the flat embedding path.
 *
 * Owner contract: WRAP, never replace — the flat embedding path stays byte-identical when the
 * `conceptWalk` flag is absent; this module only ADDS walk-derived candidates that have re-entered
 * the caller's own RLS/tenant/trust filter chain. Resolver design is LEXICAL-FIRST by measured
 * necessity: only 8.2% of live CONCEPT nodes carry a `semanticVectorId` (probe artifact,
 * 2026-07-02), so cluster-key matching over node ids is the full-coverage first slice; semantic
 * assist over the vectored subset is the recall-extender once the canonical spine lands.
 *
 * Alias tolerance (mechanical scope): resolution groups CONCEPT/CLASS ids that share a NORMALIZED
 * cluster key — the case / separator / format variants of one concept (`CONCEPT:GoldenPath` /
 * `CONCEPT:Golden_Path` / `golden-path`). A form that normalizes to a DIFFERENT key (e.g.
 * `Golden Path Synthesis` → `golden-path-synthesis`) is correctly its own cluster; unifying true
 * `aliasOf` synonyms via the canonical concept-spine map belongs to the spine layer.
 */

/**
 * Retrieval-event schema emitted for downstream retrieval measurement.
 * Transport stays logger-based here so this module never mints an unowned data file; the schema is the contract.
 */
export const RETRIEVAL_EVENT_SCHEMA = Object.freeze({
    event             : 'concept-walk-retrieval',
    query             : 'String — the caller query, verbatim',
    resolvedConcepts  : 'String[] — cluster keys that matched',
    walkContributed   : 'Boolean — did any walk candidate survive filtering',
    candidatesAdded   : 'Number — walk candidates appended after dedup + filters',
    filteredOut       : 'Number — walk candidates dropped by tenant/tombstone/trust filters',
    edgesExamined     : 'Number — incident edges examined during the concept walk',
    eligibleHops      : 'Number — eligible hops admitted within the hop budget',
    hydrationAttempts : 'Number — candidate hydration attempts executed against the caller gate',
    hopTruncated      : 'Boolean — did the request-global hop budget drop additional eligible edges',
    hydrationTruncated: 'Boolean — did the hydration maxCandidates ceiling drop additional eligible candidates',
    walkDurationMs    : 'Number — wall-clock ms spent in the concept-walk phase (resolve + walk + gate), for the latency budget',
    truncated         : 'Boolean — backward-compatible OR of hopTruncated || hydrationTruncated'
});

/**
 * Config-declared, request-global traversal budget — the bounded-latency contract. A concept walk
 * must never dominate query latency: `conceptLimit` caps how many resolved clusters are walked,
 * `maxHops` the per-member depth, `hopBudget` the per-member edge ceiling, and `maxCandidates` the
 * total hydrated walk candidates (the **bounded-hydration** ceiling — hydration stops once it is hit,
 * and the retrieval event's `truncated` flag reports honestly that more existed). Explicit + frozen so
 * the bound is a stated contract (measured against by `walkDurationMs`), not an inline literal.
 * Callers may override per-call, but these are the documented defaults.
 */
export const WALK_BUDGET = Object.freeze({conceptLimit: 5, maxHops: 2, hopBudget: 80, maxCandidates: 40});

/**
 * RLS Depth-Floor allow-list: the public-structural node labels the RETRIEVAL walk may traverse THROUGH
 * to reach a deeper candidate. Fail-closed — a neighbor whose label is absent (private or person-scoped
 * substrate: AGENT_MEMORY, MEMORY, SESSION, MESSAGE, SUMMARY variants, presence/subscription state, or any
 * unknown/new label) is recorded as a hop and gated as a candidate, but never expanded through: a terminal
 * candidate's own authorization does NOT authorize the private PATH crossed to reach it (Emmy cycle-2
 * Depth-Floor). Passed to walkConceptNeighborhood as `traversableLabels`; the reachability probe passes
 * nothing (null = full-reachability measurement, privacy applied at render). An allow-list (not a private
 * deny-list) fails closed: a newly-added private label leaks nothing until explicitly allow-listed.
 */
export const PUBLIC_TRAVERSABLE_LABELS = Object.freeze(['CONCEPT', 'FILE']);

/**
 * TWO ORTHOGONAL edge-type policies (the walk records EVERY hop; these two gates decide, separately, what
 * carries the walk onward vs what may become a candidate). Node-RLS + node-label gates stay as defense in depth.
 *
 * 1. EXPANSION — `CONCEPT_EXPANSION_EDGE_TYPES`: retrieval-bearing concept↔concept relations that may carry
 *    the walk THROUGH a CONCEPT to a sibling concept. Same for both consumers. An arbitrary structural/social
 *    edge (DISCUSSED_IN, AUTHORED_BY, PARENT_OF, RESOLVES, SENT_TO) does NOT expand.
 * 2. TERMINAL candidate-admission — `*_TERMINAL_EDGE_TYPES` (per consumer, gated in enrich BEFORE hydration):
 *    which edge TYPE may admit a reached terminal as a retrieval candidate. This is NOT covered by expansion:
 *    a hop is recorded regardless of its edge type, so WITHOUT this gate an arbitrary `SENT_TO → FILE` edge
 *    still hydrates the FILE — node RLS authorizes the NODE, never the relation that selected it (@neo-gpt
 *    Cycle-4 falsifier). KB admits the 3 concept→FILE ontology edges `IMPLEMENTED_BY`/`EXPLAINED_BY`/
 *    `EXEMPLIFIED_BY` (the concept→FILE guide + source retrieval relations); Memory admits
 *    `MENTIONED_IN`/`TAGGED_CONCEPT → AGENT_MEMORY`. A concept-relation edge can EXPAND but
 *    cannot itself hydrate an artifact.
 *
 * Extensible frozen consts; taxonomy V-B-A'd from SemanticGraphExtractor + ConceptService.
 */
export const CONCEPT_EXPANSION_EDGE_TYPES = Object.freeze(['PARENT_CONCEPT', 'RELATES_TO', 'ANALOGOUS_TO', 'REQUIRES']);
export const KB_TERMINAL_EDGE_TYPES        = Object.freeze(['IMPLEMENTED_BY', 'EXPLAINED_BY', 'EXEMPLIFIED_BY']);
export const MEMORY_TERMINAL_EDGE_TYPES    = Object.freeze(['MENTIONED_IN', 'TAGGED_CONCEPT']);

const ENGINE_WORKSPACE_PREFIX_RE = /^node_modules\/neo\.mjs\//;

/**
 * @summary Normalizes a candidate's source path for deduplication key comparison without mutating stored paths.
 *
 * Strips `node_modules/neo.mjs/` (or resolves `metadata.sourcePath` on `neo-workspace` rows) strictly
 * for dedup identity comparison so legacy bare paths and installed package paths match on the same
 * canonical file while preserving their original `source` fields. When `defaultRepoSlug` is provided,
 * explicit non-default repositories stay scoped separately so same-path files in different repos never collide.
 *
 * @param {Object} [candidate={}] Retrieval candidate carrying `source` and optional `metadata`.
 * @param {Object} [options={}]
 * @param {String|null} [options.defaultRepoSlug=null] Repository slug treated as the shared default scope.
 * @returns {String} Canonical source path for comparison, or empty string when absent.
 */
export function normalizeCanonicalSource(candidate = {}, {defaultRepoSlug = null} = {}) {
    const
        metadata  = candidate?.metadata || {},
        rawSource = String(candidate?.source || metadata.source || '')
            .replaceAll('\\', '/')
            .replace(/^(?:\.\/)+/, ''),
        sourcePath = typeof metadata.sourcePath === 'string' && metadata.sourcePath.trim()
            ? metadata.sourcePath.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
            : '',
        normalized = sourcePath && (metadata.rootKind === 'neo-workspace' || ENGINE_WORKSPACE_PREFIX_RE.test(rawSource))
            ? sourcePath
            : rawSource.replace(ENGINE_WORKSPACE_PREFIX_RE, '');

    if (!normalized) return '';

    const repoSlug = typeof metadata.repoSlug === 'string' ? metadata.repoSlug.trim() : '';

    if (defaultRepoSlug && repoSlug && repoSlug !== defaultRepoSlug) {
        return `${repoSlug}::${normalized}`
    }

    return normalized
}

/**
 * @summary Reduces a title or filename stem to its alphanumeric skeleton for heading prefix checks.
 * @param {String} value Raw title or filename stem.
 * @returns {String}
 * @private
 */
function toAlnumSkeleton(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/**
 * @summary Normalizes a heading or section label into a stable comparison token.
 * @param {String} value Raw section/heading text.
 * @returns {String}
 * @private
 */
function normalizeSectionText(value) {
    return String(value || '')
        .trim()
        .replace(/^#+\s*/, '')
        .replace(/\s+/g, ' ')
        .toLowerCase()
}

/**
 * @summary Extracts a stable section/passage identity from a candidate's metadata so distinct sections of
 * the same file remain distinct while equivalent representations of the same section collapse together.
 * @param {Object} [candidate={}] Retrieval candidate carrying optional `metadata`.
 * @param {String} [canonicalSource=''] Canonicalized source path used to recognize bare filename titles.
 * @returns {String} Normalized section key, or empty string for whole-document identity.
 */
export function extractCandidateSectionKey(candidate = {}, canonicalSource = '') {
    const
        metadata    = candidate?.metadata || {},
        explicitRaw = metadata.sectionKey ?? metadata.section ?? metadata.heading ?? metadata.chunkName
            ?? candidate?.sectionKey ?? candidate?.section ?? candidate?.heading,
        explicitNorm = normalizeSectionText(explicitRaw);

    if (explicitNorm) {
        return explicitNorm
    }

    const
        pathOnly     = String(canonicalSource || '').split('::').pop() || '',
        fileBase     = pathOnly.split('/').pop().toLowerCase(),
        fileStem     = fileBase.replace(/\.[^.]+$/, ''),
        stemSkeleton = toAlnumSkeleton(fileStem),
        rawName      = normalizeSectionText(metadata.name);

    if (rawName && rawName !== fileBase && rawName !== fileStem) {
        const separatorIndex = rawName.indexOf(' - ');

        if (separatorIndex > 0) {
            const prefix = rawName.slice(0, separatorIndex);

            if (stemSkeleton && toAlnumSkeleton(prefix) === stemSkeleton) {
                const suffix = rawName.slice(separatorIndex + 3).trim();

                if (suffix) return suffix
            }
        }

        return rawName
    }

    if (typeof metadata.content === 'string' && metadata.content) {
        for (const match of metadata.content.matchAll(/^\s*#+\s+(.+?)\s*$/gm)) {
            const heading = normalizeSectionText(match[1]);

            if (heading && (!stemSkeleton || toAlnumSkeleton(heading) !== stemSkeleton)) {
                return heading
            }
        }
    }

    if (metadata.line_start != null) {
        return `lines:${metadata.line_start}-${metadata.line_end ?? ''}`
    }

    return ''
}

/**
 * @summary Builds the canonical `(canonicalSource, sectionKey)` deduplication key for a candidate.
 *
 * Source-bearing candidates return `${canonicalSource}\u001f${sectionKey}` so bare and package-prefixed
 * paths of the same section match while distinct sections of the same file stay separate. Candidates
 * without a source path fall back to `candidate.id`.
 *
 * @param {Object} [candidate={}] Retrieval candidate.
 * @param {Object} [options={}] Forwarded to {@link normalizeCanonicalSource}.
 * @returns {String|null}
 */
export function buildCanonicalCandidateKey(candidate = {}, options = {}) {
    const canonicalSource = normalizeCanonicalSource(candidate, options);

    if (!canonicalSource) {
        return candidate?.id ?? null
    }

    return `${canonicalSource}\u001f${extractCandidateSectionKey(candidate, canonicalSource)}`
}

/**
 * @summary Deduplicates an ordered candidate list by canonical `(canonicalSource, sectionKey)` identity
 * while preserving the first occurrence and its original stored `source` untouched.
 * @param {Object[]} [candidates=[]] Ranked candidate objects.
 * @param {Object} [options={}] Forwarded to {@link buildCanonicalCandidateKey}.
 * @returns {Object[]}
 */
export function dedupeCandidatesByCanonicalKey(candidates = [], options = {}) {
    const seen = new Set();

    return candidates.filter(candidate => {
        const key = buildCanonicalCandidateKey(candidate, options);

        if (!key) return true;
        if (seen.has(key)) return false;

        seen.add(key);
        return true
    })
}

/**
 * @summary Tokenizes a retrieval query into candidate cluster-key fragments.
 * @param {String} query Caller query.
 * @returns {String[]} Lowercased tokens of length >= 3, order-preserved, deduped.
 */
export function tokenizeQuery(query) {
    const tokens = String(query || '')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(t => t.length >= 3);

    return [...new Set(tokens)]
}

/**
 * @summary Scores one normalized candidate concept key against the tokenized retrieval query.
 * @param {String} key Normalized concept key.
 * @param {String} fullKey Full-query normalized key.
 * @param {String[]} bigrams Adjacent query token bigrams.
 * @param {String[]} tokens Query tokens.
 * @returns {{matchType: String|null, score: Number}}
 * @private
 */
function scoreConceptKeyMatch(key, fullKey, bigrams, tokens) {
    if (!key) return {matchType: null, score: 0};

    if (fullKey && key === fullKey) {
        return {matchType: 'exact-key', score: 1.0};
    }
    if (bigrams.includes(key)) {
        return {matchType: 'bigram-key', score: 0.8};
    }
    if (tokens.some(t => key === t || key.includes(`${t}-`) || key.includes(`-${t}`) || key.startsWith(`${t}`) && key.length <= t.length + 1)) {
        return {matchType: 'token', score: 0.5};
    }

    return {matchType: null, score: 0};
}

/**
 * @summary Resolves a query to concept alias-clusters via lexical cluster-key matching.
 *
 * Match ladder (best per cluster wins): exact full-query key (1.0) > adjacent-token bigram key
 * (0.8) > single-token key containment (0.5). Deterministic, read-only, zero graph writes.
 *
 * Tenant-qualified concept IDs (`concept:<tenant>::<slug>` / `concept:<tenant>:<repo>::<slug>`)
 * normalize to `<slug>` for lexical matching while `listNodeRecordsByType`, `isNodeVisibleToRequester`,
 * and optional `tenantId` enforce the tenant boundary so another tenant's concepts or aliases never
 * appear in `resolvedConcepts`.
 *
 * @param {Object} options
 * @param {Object} options.graphService Bound GraphService instance (or seam-compatible adapter).
 * @param {String} options.query Caller query.
 * @param {Function|null} [options.admitConcept=null] Checks CONCEPT properties before alias grouping and scoring.
 * @param {Number} [options.limit=5] Max clusters returned.
 * @param {Number} [options.scanLimit=25000] CONCEPT/CLASS rows scanned per label.
 * @param {String|null} [options.tenantId=null] Optional explicit tenant boundary.
 * @param {Boolean} [options.includeShared=true] Whether the shared core tenant is eligible alongside `tenantId`.
 * @returns {Object[]} `[{clusterKey, members: String[], matchType, score}]` best-first.
 */
export function resolveConcepts({graphService, query, limit = 5, scanLimit = 25000, tenantId = null, includeShared = true, admitConcept = null}) {
    const
        tokens   = tokenizeQuery(query),
        fullKey  = conceptClusterKey(String(query || '')),
        bigrams  = tokens.slice(0, -1).map((t, i) => `${t}-${tokens[i + 1]}`),
        clusters = new Map(),
        hasVis   = typeof graphService?.isNodeVisibleToRequester === 'function';

    if (!tokens.length) return [];

    for (const type of ['CONCEPT', 'CLASS']) {
        let records = [];

        try {
            records = graphService.listNodeRecordsByType({
                type,
                limit: scanLimit,
                ...(tenantId ? {tenantId} : {})
            })?.records || []
        } catch {
            records = []
        }

        for (const record of records) {
            const id = record?.id;

            if (!id) continue;

            if (tenantId && !isEntityTenantVisible(record, tenantId, {includeShared})) {
                continue;
            }

            if (hasVis && !(tenantId ? graphService.isNodeVisibleToRequester(id, {tenantId}) : graphService.isNodeVisibleToRequester(id))) {
                continue;
            }

            if (type === 'CONCEPT' && admitConcept && !admitConcept(record.properties)) continue;

            // consume the concept-spine canonical alias map: a node the defrag stamped with
            // `canonicalConceptId` clusters under ITS canonical, unifying true aliasOf synonyms the
            // mechanical normalizer alone would keep separate. Un-stamped nodes fall back to the
            // normalized id — byte-identical to the pre-alias-map behavior.
            const key     = conceptClusterKey(record.properties?.canonicalConceptId || id);
            const cluster = clusters.get(key) ?? {clusterKey: key, members: new Set(), matchType: null, score: 0};

            cluster.members.add(id);

            const matchKeys = [
                key,
                ...(typeof record.properties?.name === 'string' ? [conceptClusterKey(record.properties.name)] : []),
                ...(Array.isArray(record.properties?.aliases) ? record.properties.aliases.map(alias => conceptClusterKey(String(alias))) : [])
            ].filter(Boolean);

            for (const candidateKey of matchKeys) {
                const {matchType, score} = scoreConceptKeyMatch(candidateKey, fullKey, bigrams, tokens);

                if (score > cluster.score) {
                    cluster.matchType = matchType;
                    cluster.score     = score
                }
            }

            clusters.set(key, cluster)
        }
    }

    return [...clusters.values()]
        .filter(c => c.score > 0)
        .sort((a, b) => b.score - a.score || a.clusterKey.localeCompare(b.clusterKey))
        .slice(0, limit)
        .map(c => ({clusterKey: c.clusterKey, members: [...c.members].sort(), matchType: c.matchType, score: c.score}))
}

/**
 * @summary Projects a walk hop's four-axis presence into candidate provenance — degrade-by-omission.
 *
 * The neighborhood read-probe proved most axes are absent-in-storage (only `authority` partially
 * materializes, and only on canonical concepts). The degrade-by-omission honesty contract is
 * therefore load-bearing: an axis present in storage carries the property keys under which it
 * materialized; an axis absent is OMITTED, never a fabricated null/false. A reader of the provenance can
 * tell "we know X about this edge" from "we have no stored signal for X" — the two must not blur.
 * @param {Object} hop A `walkConceptNeighborhood` hop (`{readAt, axisPresence, ...}`).
 * @returns {Object} `{readAt, axes}` — `axes` maps ONLY present axes to their storage keys.
 */
export function describeHopProvenance(hop = {}) {
    const axes = {};

    for (const [axis, info] of Object.entries(hop.axisPresence || {})) {
        if (info?.present) {
            axes[axis] = info.keys
        }
    }

    return {readAt: hop.readAt ?? null, axes}
}

/**
 * @summary Reconstructs the COMPLETE ordered walk path root→candidate, each hop carrying its own
 * degrade-by-omission provenance — the honest lineage, not just the terminal edge.
 *
 * `walkConceptNeighborhood` returns FLAT hops; a BFS parent map (each neighbor's first/lowest-depth
 * reaching hop) lets a depth-N candidate be traced back through its `fromId` chain to the root member.
 * A depth-2 candidate thus carries BOTH the intermediate hop (edge + axes) AND its own terminal hop,
 * rather than dropping hop-1 and its authority annotation.
 * @param {Object} options
 * @param {String} options.rootConcept The resolved cluster key the walk started from.
 * @param {String} options.nodeId The candidate node id whose path to reconstruct.
 * @param {String} options.rootMemberId The walked member id — the path root; the trace stops here.
 * @param {Map} options.parentHop `neighborId → its reaching hop` (the BFS parent edge).
 * @returns {Object} `{rootConcept, depth, hops: [{edgeType, neighborLabel, readAt, axes}, …]}` root-first.
 */
export function buildConceptPath({rootConcept, nodeId, rootMemberId, parentHop}) {
    const hops = [];

    let cursor = nodeId,
        guard  = 0;

    // trace fromId back to the root member; the guard bounds any malformed (cyclic) parent chain
    while (cursor && cursor !== rootMemberId && parentHop?.has(cursor) && guard++ < 32) {
        const hop = parentHop.get(cursor);

        hops.unshift({
            edgeType     : hop.edgeType ?? null,
            neighborLabel: hop.neighborLabel ?? null,
            ...describeHopProvenance(hop)
        });

        cursor = hop.fromId
    }

    return {rootConcept, depth: hops.length, hops}
}

/**
 * @summary The wrap: augments a flat embedding candidate list with concept-neighborhood-walk
 * candidates — never replacing, never displacing, always re-filtered through the caller's own gate.
 *
 * The contract, in order:
 * - **Wrap, never replace.** `conceptWalk` falsy (the default) → the caller's `candidates` are
 *   returned by reference, byte-identical, and NO event is emitted (no walk ran). This is the
 *   spec-pinned invariant: the flat path is untouched unless the caller explicitly opts in.
 * - **Resolve → walk → re-filter.** With the flag on, {@link resolveConcepts} maps the query to
 *   alias-clusters; each member's neighborhood is walked over RAW edges
 *   ({@link module:ai/services/graph/conceptNeighborhoodProbe.walkConceptNeighborhood} — the graph
 *   projection exposes only `weight`, so provenance-bearing retrieval MUST read raw). Every
 *   walk-reached node id is passed back through the caller's injected `resolveCandidate` — the SAME
 *   RLS/tenant/tombstone/trust gate the flat path already cleared. A raw-edge walk can reach a node
 *   the caller is not authorized to see; `resolveCandidate` returning null IS that authorization
 *   boundary, counted as `filteredOut`. Absent gate fails closed (nothing surfaces ungated).
 * - **Dedup, then append.** A walk node already in the embedding set (by id) is skipped — the wrap
 *   augments, it never duplicates or reorders. Survivors are appended AFTER the embedding
 *   candidates, each stamped `{via, conceptPath}` — `conceptPath` carries the complete ordered path
 *   with per-hop degrade-by-omission provenance ({@link buildConceptPath}).
 * - **Emit the event.** One {@link RETRIEVAL_EVENT_SCHEMA}-shaped event per opted-in call feeds the
 *   measurement leaf (transport = the injected `emit` sink; a logger in production).
 *
 * Read-only: the walk substrate asserts zero graph writes; this layer only reads, filters, merges.
 *
 * @param {Object} options
 * @param {Object} options.graphService Bound GraphService (or the resolver/walk seam adapter).
 * @param {String} options.query The caller query, verbatim.
 * @param {Object[]} [options.candidates=[]] The flat embedding top-k — returned untouched AND first.
 * @param {Boolean} [options.conceptWalk=false] The opt-in flag. Falsy → pure pass-through.
 * @param {Function|null} [options.admitConcept=null] Caller policy for both lexical matches and paths. Omit for unrestricted concept discovery within the visibility boundary.
 * @param {Function} [options.resolveCandidate] `async (nodeId, {neighborLabel, edgeType, targetRoot?}) =>
 *     hydratedAuthorizedCandidate | null` — the caller's hydrate + RLS/tenant/trust gate for a
 *     walk-reached node. The hop's `neighborLabel`/`edgeType` ride along so the gate can reject a
 *     non-retrievable node type (a FILE/CONCEPT neighbor) WITHOUT a hydration round-trip. Absent →
 *     every walk node is `filteredOut` (fail-closed).
 * @param {Function} [options.getCandidateId] `(candidate) => String` dedup-id extractor (default `.id`).
 * @param {Function} [options.emit] `(event) => void` retrieval-event sink (default no-op).
 * @param {Function} [options.now] `() => Number` wall-clock source for `walkDurationMs` (default `Date.now`; injectable for tests).
 * @param {String[]|null} [options.traversableNodeLabels] Explicit allow-list of neighbor node labels
 *     eligible to become candidates for this surface (e.g. `['AGENT_MEMORY']` for memories, `['FILE']`
 *     for the KB). Null → no type filter. A non-eligible label is skipped before the gate (not `filteredOut`).
 * @param {String[]|null} [options.traversableEdgeTypes] EXPANSION gate: edge types that may carry the walk
 *     THROUGH a node (default null = no gate, probe mode; consumers pass {@link CONCEPT_EXPANSION_EDGE_TYPES}).
 *     Passed to walkConceptNeighborhood. Gates expansion only — a terminal reached via any edge is still
 *     RECORDED, which is why {@link options.terminalEdgeTypes} exists as the separate candidate-admission gate.
 * @param {String[]|null} [options.terminalEdgeTypes] TERMINAL candidate-admission gate: edge types that may
 *     admit a reached terminal as a retrieval candidate (default null = admit any; consumers pass their
 *     per-surface {@link KB_TERMINAL_EDGE_TYPES}/{@link MEMORY_TERMINAL_EDGE_TYPES}). Checked BEFORE hydration:
 *     an arbitrary edge (SENT_TO) to an otherwise-authorized node does NOT make it a candidate — node RLS
 *     authorizes the node, never the relation that selected it (@neo-gpt Cycle-4 falsifier).
 * @param {Number} [options.conceptLimit] Max resolved clusters walked (default {@link WALK_BUDGET}.conceptLimit).
 * @param {Number} [options.maxHops] Per-member walk depth bound (default {@link WALK_BUDGET}.maxHops).
 * @param {Number} [options.hopBudget] Per-member edge budget (default {@link WALK_BUDGET}.hopBudget).
 * @param {Number} [options.maxCandidates] Bounded-hydration ceiling — total hydration ATTEMPTS, not just
 *     successful appends (a rejected hydration still did the gate round-trip, so it counts; default
 *     {@link WALK_BUDGET}.maxCandidates); hydration stops when hit and the event's `truncated` flag reports
 *     honestly that more existed.
 * @returns {Promise<Object>} `{candidates: mergedArray, event: eventObject|null}` — `event` is null
 *     only on pass-through (flag off).
 */
export async function enrichWithConceptWalk({
    graphService,
    query,
    candidates     = [],
    conceptWalk    = false,
    admitConcept   = null,
    resolveCandidate,
    getCandidateId = candidate => buildCanonicalCandidateKey(candidate),
    emit,
    now                  = () => Date.now(),
    traversableNodeLabels = null,
    traversableLabels     = PUBLIC_TRAVERSABLE_LABELS,
    traversableEdgeTypes  = null,
    terminalEdgeTypes     = null,
    rlsPredicate          = null,
    edgeRlsPredicate      = null,
    tenantId              = null,
    includeShared         = true,
    conceptLimit         = WALK_BUDGET.conceptLimit,
    maxHops              = WALK_BUDGET.maxHops,
    hopBudget            = WALK_BUDGET.hopBudget,
    maxCandidates        = WALK_BUDGET.maxCandidates
}) {
    // Wrap, never replace: no opt-in → the flat path returns byte-identical, no walk, no event.
    if (!conceptWalk) {
        return {candidates, event: null}
    }

    const
        walkStartedAt = now(),
        resolved      = resolveConcepts({graphService, query, limit: conceptLimit, tenantId, includeShared, admitConcept});

    if (!resolved.length) {
        const event = {
            event             : RETRIEVAL_EVENT_SCHEMA.event,
            query,
            resolvedConcepts  : [],
            walkContributed   : false,
            candidatesAdded   : 0,
            filteredOut       : 0,
            edgesExamined     : 0,
            eligibleHops      : 0,
            hydrationAttempts : 0,
            hopTruncated      : false,
            hydrationTruncated: false,
            walkDurationMs    : now() - walkStartedAt,
            truncated         : false
        };

        emit?.(event);
        return {candidates, event}
    }

    const
        seen          = new Set(candidates.map(getCandidateId).filter(Boolean)),
        walkVisited   = new Set(),
        added         = [],
        eligiblePairs = {
            expansion: [{edgeTypes: traversableEdgeTypes, nodeLabels: traversableLabels}],
            terminal : [{edgeTypes: terminalEdgeTypes,    nodeLabels: traversableNodeLabels}]
        };

    let filteredOut        = 0,
        edgesExamined      = 0,
        eligibleHops       = 0,
        hydrationAttempts  = 0,
        remainingHopBudget = hopBudget,
        hopTruncated       = false,
        hydrationTruncated = false;

    // Security-by-default: with no explicit rlsPredicate, bind the GraphService-owned per-node RLS seam
    // so the walk never traverses THROUGH a node the requester can't see. A graphService without the
    // seam (test fixtures / the reachability probe) → null → no gate (full reachability, privacy at render).
    const effectiveRlsPredicate = rlsPredicate ??
        (typeof graphService?.isNodeVisibleToRequester === 'function'
            ? nodeId => (tenantId ? graphService.isNodeVisibleToRequester(nodeId, {tenantId}) : graphService.isNodeVisibleToRequester(nodeId))
            : null);

    // Security-by-default (edge dimension): with no explicit edgeRlsPredicate, bind the GraphService-owned
    // per-EDGE RLS seam so a foreign / other-tenant edge between visible nodes never becomes a hop/path or
    // expands/hydrates a candidate. Absent seam (fixtures / reachability probe) → null → no edge gate.
    const effectiveEdgeRlsPredicate = edgeRlsPredicate ??
        (typeof graphService?.isEdgeVisibleToRequester === 'function'
            ? edge => (tenantId ? graphService.isEdgeVisibleToRequester(edge, {tenantId}) : graphService.isEdgeVisibleToRequester(edge))
            : null);

    for (const cluster of resolved) {
        if (hopTruncated || hydrationTruncated) break;

        for (const memberId of cluster.members) {
            if (hopTruncated || hydrationTruncated) break;

            // A graph-tier read error mid-walk (the SQLite edge query throwing on an unavailable /
            // locked store — readRawNodeEdges guards a MISSING db but not a db that throws on the
            // query) must NEVER break the flat path: the walk is pure augmentation. On a walk error,
            // skip this member (empty hops) — the embedding candidates + any already-added walk
            // candidates stand. augment-never-displace holds even when the graph is down.
            let walk;
            try {
                walk = walkConceptNeighborhood({
                    graphService, conceptId: memberId, maxHops, hopBudget: remainingHopBudget,
                    traversableLabels, traversableEdgeTypes, eligiblePairs, admitConcept,
                    includeFileRoots: traversableNodeLabels?.includes('FILE'),
                    edgeRlsPredicate: effectiveEdgeRlsPredicate, rlsPredicate: effectiveRlsPredicate
                })
            } catch {
                walk = {hops: [], truncated: false, edgesExamined: 0}
            }

            // Request-global edge budget: `hopBudget` is shared across ALL resolved clusters/members
            // (NOT reset per member), so a wide alias-fan cannot multiply the walk's edge cost. Passing
            // `remainingHopBudget` (including `0`) lets the walk mark `hopTruncated` only when an
            // additional eligible edge is actually dropped, preserving exact-fit semantics.
            edgesExamined      += walk.edgesExamined ?? walk.hops.length;
            eligibleHops       += walk.hops.length;
            remainingHopBudget -= walk.hops.length;
            if (walk.truncated) hopTruncated = true;

            // BFS parent map for full-path reconstruction: keep each neighbor's FIRST (lowest-depth)
            // reaching hop — the shortest-path parent edge buildConceptPath traces back through.
            const parentHop = new Map();

            for (const hop of walk.hops) {
                if (hop.neighborId && !parentHop.has(hop.neighborId)) {
                    parentHop.set(hop.neighborId, hop)
                }
            }

            for (const hop of walk.hops) {
                const nodeId = hop.neighborId;

                // explicit config-declared node-type filter — the caller declares which neighbor labels
                // are eligible candidates for its surface (memories → AGENT_MEMORY, KB → FILE); a
                // non-eligible type is skipped cheaply BEFORE the gate (not an RLS drop → not filteredOut).
                if (traversableNodeLabels && !traversableNodeLabels.includes(hop.neighborLabel)) continue;

                // config-declared TERMINAL candidate-admission edge filter — an arbitrary relation (SENT_TO,
                // DISCUSSED_IN) reaching an otherwise-authorized node does NOT admit it as a candidate: node
                // RLS authorizes the node, never the relation that selected it (@neo-gpt Cycle-4 falsifier).
                // A concept-relation edge can EXPAND (traversableEdgeTypes) but cannot itself hydrate an
                // artifact. Skipped cheaply BEFORE the gate (config ineligibility, not an RLS drop).
                if (terminalEdgeTypes && !terminalEdgeTypes.includes(hop.edgeType)) continue;

                // dedup: already in the embedding set, or already surfaced by an earlier walk hop
                if (!nodeId || seen.has(nodeId) || walkVisited.has(nodeId)) continue;

                // bounded-hydration ceiling: evaluated AFTER eligibility + pre-hydration dedup so an
                // exact-fit budget never overfires when only non-terminal or already-seen hops remain.
                // Counts total hydration ATTEMPTS (including rejects), since every gate call spends the
                // bounded round-trip resource.
                if (hydrationAttempts >= maxCandidates) {
                    hydrationTruncated = true;
                    break
                }

                walkVisited.add(nodeId);

                // RLS re-entry: the raw-edge walk can reach nodes the caller may not see; the caller's
                // own gate is the authority, and its absence (or a null return) fails closed. The hop's
                // neighborLabel + edgeType ride along so the gate can skip a non-retrievable node type
                // (a FILE/CONCEPT neighbor) without a hydration round-trip. Counts against the ceiling
                // whether it authorizes or rejects — the round-trip is the bounded resource.
                hydrationAttempts++;
                const hydrated = await resolveCandidate?.(nodeId, {
                    neighborLabel: hop.neighborLabel,
                    edgeType     : hop.edgeType,
                    ...(hop.targetRoot ? {targetRoot: hop.targetRoot} : {})
                });

                if (!hydrated) {
                    filteredOut++;
                    continue
                }

                // Post-hydration dedup by canonical `(canonicalSource, sectionKey)` / resolved identity:
                // dialect twins (`file:x` vs `file-x`) and bare vs `node_modules/neo.mjs/` twins of the
                // same section collapse cleanly while distinct sections remain separate.
                const hydratedId = getCandidateId(hydrated);
                if (hydratedId && seen.has(hydratedId)) continue;
                if (hydratedId) seen.add(hydratedId);

                // the COMPLETE ordered path root→candidate, per-hop provenance — a depth-2 candidate
                // carries hop-1's edge + axes too, never only the terminal hop.
                added.push({
                    ...hydrated,
                    via        : 'concept-walk',
                    conceptPath: buildConceptPath({rootConcept: cluster.clusterKey, nodeId, rootMemberId: memberId, parentHop})
                })
            }
        }
    }

    const
        truncated = hopTruncated || hydrationTruncated,
        event     = {
            event           : RETRIEVAL_EVENT_SCHEMA.event,
            query,
            resolvedConcepts: resolved.map(cluster => cluster.clusterKey),
            walkContributed : added.length > 0,
            candidatesAdded : added.length,
            filteredOut,
            edgesExamined,
            eligibleHops,
            hydrationAttempts,
            hopTruncated,
            hydrationTruncated,
            walkDurationMs  : now() - walkStartedAt,
            truncated
        };

    emit?.(event);

    // wrap: embedding candidates first + untouched; walk candidates appended.
    return {candidates: [...candidates, ...added], event}
}
