import fs             from 'fs';
import path           from 'path';
import * as yaml      from 'js-yaml';
import Base           from 'neo.mjs/src/core/Base.mjs';
import ConceptService from '../../services/ConceptService.mjs';
import kbConfig       from '../../mcp/server/knowledge-base/config.mjs';
import {
    Memory_Config as aiConfig,
    Memory_GraphService as GraphService
} from '../../services.mjs';
import Json                                            from 'neo.mjs/src/util/Json.mjs';
import logger                                          from '../../mcp/server/memory-core/logger.mjs';
import {buildGraphProvider, resolveGraphModelProvider} from '../graph/providerDispatch.mjs';
import {
    CONCEPT_ORIGINS,
    buildConceptId,
    normalizeRepoSlug,
    normalizeTenantId,
    parseConceptId,
    resolveConceptTenant
} from '../shared/conceptIdentity.mjs';
import {assertTestWriteIsolated} from '../shared/storeWriteGuard.mjs';
import {readSecretCarrier}       from '../shared/secretCarrier.mjs';
import {
    assertAbsentConceptStoreAllowed,
    loadConceptStoreForGraph
} from './helpers/conceptStoreBoundary.mjs';

const FORBIDDEN_REPOSITORY_SINK_SEGMENTS = new Set([
    '.agents',
    '.git',
    '.github',
    'ai',
    'apps',
    'cloud',
    'deploy',
    'docs',
    'examples',
    'learn',
    'node_modules',
    'resources',
    'src',
    'test'
]);

/**
 * @summary Refuses any concepts sink directory that targets a repository root or tracked source tree.
 * Plane-owned concept storage lives under the declared `conceptsDir` plane-member leaf, never inside
 * repository source, guides, or tracked `resources/` trees.
 * @param {String} sinkDir Resolved candidate concepts directory.
 * @param {Object} options
 * @param {String[]} [options.repositoryRoots=[]] Known repository checkout roots (`neoRootDir`, `projectRoot`).
 * @returns {void}
 */
function assertNotRepositorySinkPath(sinkDir, {repositoryRoots = []} = {}) {
    const resolvedSink = path.resolve(sinkDir);

    for (const root of repositoryRoots) {
        if (!root || typeof root !== 'string') continue;

        const
            resolvedRoot = path.resolve(root),
            rel          = path.relative(resolvedRoot, resolvedSink);

        if (rel === '') {
            throw new Error(`[ConceptDiscoveryService] Refusing concept write targeting repository root '${resolvedSink}'; writes must target AiConfig.conceptsDir.`);
        }

        if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
            const topSegment = rel.split(path.sep)[0];

            if (FORBIDDEN_REPOSITORY_SINK_SEGMENTS.has(topSegment)) {
                throw new Error(`[ConceptDiscoveryService] Refusing concept write targeting repository path '${resolvedSink}' (under '${topSegment}/'); writes must target AiConfig.conceptsDir.`);
            }
        }
    }
}

/**
 * System prompt establishing the Teaching Test + anti-patterns for the concept extraction
 * LLM. Emphasizes semantic judgment (what qualifies as an ontology concept) over pattern
 * matching (what LOOKS capitalized). Instructs strict JSON output so `Json.extract` can
 * parse reliably.
 * @type {String}
 * @private
 */
const CONCEPT_EXTRACTION_SYSTEM_PROMPT = `You are the Neo.mjs Concept Discovery engine. You analyze prose (GitHub epic bodies or pull-request bodies + review comments) and identify ARCHITECTURAL CONCEPTS that qualify for the Neo.mjs concept ontology under the **Teaching Test**:

A concept exists if:
- A developer needs to understand it to USE Neo.mjs productively, AND
- It cannot be learned from a single API doc page alone, AND
- It describes a pattern / architecture / mental model, not a specific class, file, or method.

**Where the gold is:**
- Epic bodies: core architectural problem statements and phased solutions.
- PR review comments: \`[ARCH_ALIGNMENT]\`, \`[RETROSPECTIVE]\`, \`[KB_GAP]\`, \`[TOOLING_GAP]\` sections; "Inputs Read Before Patch" / "Expected Solution Shape" / "Patch Verdict" premise-snapshot fields; "Gold Standards Leveraged / Traps Avoided" lists; rationale prose explaining WHY a pattern was chosen.
- Discussion about mid-term architecture direction, service boundaries, substrate choices.

**DO NOT include:**
- Class names (e.g. Button, Container, DreamService) — those are API surface, not concepts.
- File paths / directory names.
- Proper nouns without architectural weight (issue IDs, PR numbers, person names).
- Routine ticket vocabulary ("Pull Request", "Origin Session ID", "Fat Ticket" is borderline — include only if genuinely architectural).
- External framework names (React, Vue, Angular) unless the text is specifically contrasting them with a Neo.mjs equivalent that itself is the concept.
- Terms already well-documented in a single class's JSDoc.

**Output STRICT JSON** (no markdown, no preamble, no \`\`\`json fences — just the object):
{
  "candidates": [
    {
      "id": "kebab-case-slug-under-40-chars",
      "name": "Title-Case Concept Name",
      "description": "One-sentence grounded explanation drawn from the source material.",
      "reasoning": "Why this passes the Teaching Test — cite the semantic dimension it teaches.",
      "aliases": ["alternative phrasing 1", "alternative phrasing 2"]
    }
  ],
  "extraction_metadata": {
    "missing_fields": ["candidate field you could not populate confidently, e.g. 'reasoning'"],
    "ambiguous_references": ["a source phrase with more than one referent, e.g. 'the module' when three modules exist"],
    "confidence_score": 0.0
  }
}

**\`extraction_metadata\`** reports OBJECTIVE markers about THIS extraction pass — not subjective difficulty (which you cannot self-report reliably): \`missing_fields\` are candidate fields the source did not let you populate confidently; \`ambiguous_references\` are specific source-text phrases pointing to more than one referent (a verifiable linguistic fact); \`confidence_score\` is your calibrated 0.0–1.0 confidence in this candidate set. Always emit \`extraction_metadata\`.

If nothing qualifies, return \`{"candidates": [], "extraction_metadata": {"missing_fields": [], "ambiguous_references": [], "confidence_score": 0.0}}\`. Err on the side of quality over quantity — 0 high-confidence candidates beats 10 noisy ones. The ontology has ~60 concepts today; proposing 3-5 genuinely architectural ones per source is the sweet spot.`;

/**
 * Default tier / validation state for a newly-discovered candidate concept. Tier 3 + the
 * per-ingest weight calculated by `ConceptService.calculateWeight` keeps candidates below
 * the `guideGapWeightThreshold = 0.8` default, so they're silenced in `sandman_handoff.md`
 * until a curator promotes them. `validated: false` is the explicit override in
 * `GapInferenceEngine` — even if the weight gate is lowered later, unvalidated candidates
 * stay silent until review. `verifiedAt: null` marks that the concept has not yet received
 * explicit source-grounded verification under the Concept Ontology freshness contract.
 * @type {Object}
 * @private
 */
const CANDIDATE_DEFAULTS = {
    tier       : 3,
    uniqueToNeo: false,
    validated  : false,
    verifiedAt : null,
    tags       : ['mined-candidate']
};

const PROCESS_MX_ONTOLOGY_LAYER = 'process-mx';

const PROCESS_MX_CANDIDATE_DEFAULTS = {
    ...CANDIDATE_DEFAULTS,
    tags           : ['mined-candidate', 'process-mx', 'message-concept-harvest'],
    ontologyLayer  : PROCESS_MX_ONTOLOGY_LAYER,
    codeGapEligible: false
};

/**
 * @summary Internal dedupe key for mined concept CANDIDATES — deliberately NOT the graph-vocabulary SSOT
 * (`conceptSpineCanonicalization.normalizeConceptKey`). It keys mining candidates only, never a graph id, and
 * carries dedupe-specific heuristics the spine intentionally omits: a leading `The ` is stripped (so "The
 * Golden Path" and "Golden Path" collapse to one candidate) and separators are dropped entirely (dash-less), a
 * looser fold that groups candidates more aggressively than the graph vocabulary. Routing this through the
 * SSOT would SPLIT those candidate groups (the spine keeps `the-` and the dash) — so this is documented
 * divergence-by-purpose under the one-vocabulary-per-contract invariant, NOT a re-derived copy of the graph
 * vocabulary that the invariant forbids.
 * @param {String} value Raw candidate concept name.
 * @returns {String} Internal dedupe key (never a graph id).
 */
function normalizeConceptNameForDedupe(value) {
    if (typeof value !== 'string') return '';

    return value
        .replace(/^CONCEPT:/i, '')
        .replace(/^The\s+/i, '')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '');
}

function getConceptDedupeKeys(value) {
    if (typeof value !== 'string') return [];

    const keys       = new Set();
    const normalized = normalizeConceptNameForDedupe(value);
    if (normalized) keys.add(normalized);

    const firstToken = value.trim().split(/[\s_-]+/)[0] || '';
    if (/^[A-Z]{2,6}$/.test(firstToken)) {
        keys.add(firstToken.toLowerCase());
    }

    if (/^(?:[A-Z][-_]){1,5}[A-Z](?:[_-]|$)/.test(value.trim())) {
        keys.add(value.trim().split(/[\s_-]+/).slice(0, 6).join('').toLowerCase());
    }

    return [...keys];
}

function getNodeProperties(node) {
    return node?.isRecord ? node.get('properties') : node?.properties;
}

function getNodeId(node) {
    return node?.isRecord ? node.get('id') : node?.id;
}

function getNodeLabel(node) {
    return node?.isRecord ? node.get('label') : node?.label;
}

function getMessageSortTimestamp(message) {
    const parsed = Date.parse(message.sentAt || message.properties?.sentAt || '');
    return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * @summary Service for LLM-driven discovery of "unknown unknowns" in the concept ontology.
 *
 * Scans two high-signal corpora through the declared graph-provider role (the same dispatch
 * seam used by `SemanticGraphExtractor` and `GoldenPathSynthesizer`):
 *
 * 1. **Epics** — issue markdown files labeled `epic` in `resources/content/issues/`. Epic
 *    bodies are curated distilled architecture — high signal-to-noise, stable reference
 *    material for concept vocabulary.
 * 2. **Pull requests** — `resources/content/pulls/*.md`, including their `## Comments`
 *    section. PR review comments routinely contain \`[ARCH_ALIGNMENT]\` / \`[RETROSPECTIVE]\`
 *    / \`[KB_GAP]\` / "Gold Standards" / "Traps Avoided" prose — the exact architectural
 *    discourse where new vocabulary emerges. Sort-descending by filename so the most-recent
 *    PRs (freshest discourse) get processed first; `DEFAULT_PR_SCAN_LIMIT = 20` caps per-cycle
 *    LLM cost.
 *
 * **Why LLM, not regex?** The task is semantic: *does this term pass the Teaching Test?*
 * No regex / stop-phrase list / frequency threshold can distinguish "Pull Request Review"
 * (noise) from "Concept Ontology Layer" (signal) at the surface-pattern level. The
 * judgment is about meaning, which is the LLM's job. Previous regex approach (early draft)
 * failed exactly this architecture-literacy check. See `feedback_llm_substrate_for_semantic_tasks.md`.
 *
 * **Why a separate service?** `ConceptIngestor` is strictly *additive one-way sync* from
 * curated JSONL → graph. `ConceptDiscoveryService` is the *reverse-flow proposal channel* —
 * it writes candidate rows INTO the JSONL that `ConceptIngestor` picks up next cycle. Split
 * by direction of data flow and trust level: curator-asserted rows vs LLM-proposed rows.
 *
 * **Why single JSONL (no staging file)?** A separate candidate file would duplicate
 * the curator's review surface. The weight gate
 * (`guideGapWeightThreshold`) plus the `validated: false` flag silence unvalidated rows in
 * `sandman_handoff.md`; git diff on `nodes.jsonl` is the review UI.
 *
 * **Why separate from the REM-cycle loop?** LLM invocations cost real tokens. Running discovery
 * every REM cycle would flood the JSONL and burn budget. The Orchestrator schedules message
 * concept harvesting as its own task; manual discovery calls this service directly.
 *
 * @class Neo.ai.daemons.services.ConceptDiscoveryService
 * @extends Neo.core.Base
 * @see Neo.ai.daemons.services.ConceptIngestor
 * @see Neo.ai.daemons.services.SemanticGraphExtractor
 * @see Neo.ai.services.ConceptService
 * @singleton
 */
class ConceptDiscoveryService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.services.ConceptDiscoveryService'
         * @protected
         */
        className: 'Neo.ai.daemons.services.ConceptDiscoveryService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * Instance-level override for the per-cycle PR cap. Tests mutate this directly for
     * deterministic cap behavior; production falls back to `aiConfig.conceptDiscovery
     * .prScanLimit` so config is read at call time instead of module load.
     * @member {Number|null} prScanLimit=null
     */
    prScanLimit = null

    /**
     * Normalizes the envelope-level `extraction_metadata` block the LLM emits alongside
     * `candidates` — objective self-report markers: `missing_fields` (candidate fields
     * the source did not support), `ambiguous_references` (source phrases with more than one
     * referent), `confidence_score` (0-1). Returns `null` when the block is absent or not a
     * plain object, so candidate rows stay additive (legacy `{candidates}`-only responses
     * produce rows without the field).
     *
     * @summary Anchor & Echo: validates + defaults the extraction-pass self-report block;
     * non-array / out-of-range fields coerce to safe defaults rather than propagating malformed shapes.
     * @param {Object} [meta] Raw `extraction_metadata` from the LLM envelope
     * @returns {Object|null} `{missing_fields, ambiguous_references, confidence_score}` or `null`
     * @protected
     */
    normalizeExtractionMetadata(meta) {
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;

        const
            missingFields       = Array.isArray(meta.missing_fields)       ? meta.missing_fields.filter(f => typeof f === 'string')       : [],
            ambiguousReferences = Array.isArray(meta.ambiguous_references) ? meta.ambiguous_references.filter(r => typeof r === 'string') : [],
            rawScore            = meta.confidence_score,
            confidenceScore     = typeof rawScore === 'number' && rawScore >= 0 && rawScore <= 1 ? rawScore : null;

        return {
            missing_fields      : missingFields,
            ambiguous_references: ambiguousReferences,
            confidence_score    : confidenceScore
        };
    }

    /**
     * @summary Normalizes concept names for duplicate analysis and write-gate dedupe.
     *
     * The Concept Ontology's historical duplicates differ mostly by punctuation, casing,
     * `CONCEPT:` / `The` prefixes, and acronym separators. This helper is deliberately
     * deterministic and local: it does not ask the LLM whether two concepts are semantically
     * identical; it only collapses spelling variants before a candidate can hit `nodes.jsonl`.
     * @param {String} value Raw concept name, alias, or id.
     * @returns {String} Compact lower-case key.
     */
    normalizeConceptNameForDedupe(value) {
        return normalizeConceptNameForDedupe(value);
    }

    /**
     * @summary Returns all deterministic duplicate keys for a concept-ish term.
     * @param {String} value Raw concept name, alias, or id.
     * @returns {String[]}
     */
    getConceptDedupeKeys(value) {
        return getConceptDedupeKeys(value);
    }

    /**
     * @summary Builds a tenant-scoped dedupe index from the loaded ConceptService graph.
     * Only concepts owned by `tenant` contribute keys so discovery dedupe for tenant A
     * never suppresses candidates belonging to tenant B.
     * @param {Object} [options]
     * @param {String|null} [options.tenant=null] Owning tenant identifier; defaults to `kbConfig.defaultTenantId`.
     * @returns {Set<String>} Normalized concept-name keys for that tenant.
     */
    getKnownConceptNameKeys({tenant = null} = {}) {
        if (!ConceptService.loaded) {
            loadConceptStoreForGraph({
                caller        : 'ConceptDiscoveryService',
                conceptService: ConceptService,
                graphService  : GraphService
            });
        }

        const
            targetTenant = normalizeTenantId(tenant) || kbConfig.defaultTenantId,
            keys         = new Set();

        for (const node of ConceptService.nodes.values()) {
            if (resolveConceptTenant(node, kbConfig.defaultTenantId) !== targetTenant) {
                continue;
            }

            const parsed = parseConceptId(node.id);

            for (const value of [parsed.slug, node.name, ...(Array.isArray(node.aliases) ? node.aliases : [])]) {
                for (const key of this.getConceptDedupeKeys(value)) {
                    keys.add(key);
                }
            }
        }

        return keys;
    }

    /**
     * @summary Checks a raw LLM candidate against the deterministic concept-name index.
     * @param {Object} raw Raw LLM candidate.
     * @param {Set<String>} knownConceptNameKeys Existing concept-name keys.
     * @returns {Boolean}
     */
    isKnownConceptCandidate(raw, knownConceptNameKeys) {
        const
            parsedId = parseConceptId(raw?.id),
            values   = [
                parsedId.qualified ? parsedId.slug : raw?.id,
                raw?.name,
                ...(Array.isArray(raw?.aliases) ? raw.aliases : [])
            ];

        return values.some(value => this.getConceptDedupeKeys(value).some(key => knownConceptNameKeys.has(key)));
    }

    /**
     * @summary Dedupes candidates per tenant by normalized name/id/alias keys before writing JSONL.
     * @param {Object[]} candidates Candidate records.
     * @returns {Object[]} First-seen candidates by `(tenant, normalizedName)` key.
     */
    dedupeCandidatesByNormalizedName(candidates) {
        const seen   = new Set();
        const unique = [];

        for (const candidate of candidates) {
            const
                candidateTenant = resolveConceptTenant(candidate, kbConfig.defaultTenantId),
                parsedId        = parseConceptId(candidate.id),
                rawKeys         = [
                    ...this.getConceptDedupeKeys(parsedId.qualified ? parsedId.slug : candidate.id),
                    ...this.getConceptDedupeKeys(candidate.name),
                    ...(Array.isArray(candidate.aliases) ? candidate.aliases.flatMap(alias => this.getConceptDedupeKeys(alias)) : [])
                ].filter(Boolean),
                scopedKeys      = rawKeys.map(key => `${candidateTenant}\u0000${key}`);

            if (scopedKeys.some(key => seen.has(key))) {
                continue;
            }

            for (const key of scopedKeys) {
                seen.add(key);
            }

            unique.push(candidate);
        }

        return unique;
    }

    /**
     * Invokes the configured LLM provider on a single source and parses the response as the
     * candidate schema. Returns `[]` on any failure (provider offline, malformed JSON, no
     * candidates) — failure to extract is never fatal to `runDiscoveryCycle`, just a skip.
     *
     * Uses `Json.extract` to tolerate the common `\`\`\`json ... \`\`\`` markdown fencing some
     * models emit despite explicit anti-fence instructions. Dedupe against `ConceptService`
     * (alias index + node-id map, case-insensitive) happens at the candidate level so we
     * never propose a concept that already exists.
     * @param {String} sourceRef Human-readable identifier for the source (e.g., `'epic-10030'`, `'pull-10084'`)
     * @param {String} text      The raw markdown body + comments for that source
     * @param {Object} [options]
     * @param {Object} [options.candidateDefaults=CANDIDATE_DEFAULTS] Metadata defaults for accepted candidates.
     * @param {Boolean} [options.failOnError=false] Rethrow provider / parse failures for scheduled drainers.
     * @param {Function} [options.buildProvider=buildGraphProvider] Provider-construction test seam.
     * @returns {Promise<Object[]>} Candidate records ready for `appendCandidates`
     * @protected
     */
    async extractConceptsFromSource(sourceRef, text, {
        candidateDefaults = CANDIDATE_DEFAULTS,
        failOnError       = false,
        buildProvider     = buildGraphProvider,
        tenant            = null,
        repoSlug          = null,
        now               = () => new Date().toISOString()
    } = {}) {
        const minSourceLength = aiConfig.conceptDiscovery.minSourceLength;
        if (!text || text.trim().length < minSourceLength) return [];

        const graphProvider = resolveGraphModelProvider(aiConfig);
        let provider;
        try {
            provider = buildProvider({
                modelProvider: graphProvider,
                ollamaConfig : {
                    host          : aiConfig.ollama.host,
                    model         : aiConfig.ollama.model,
                    embeddingModel: aiConfig.ollama.embeddingModel,
                    keep_alive    : aiConfig.ollama.keep_alive
                },
                openAiCompatibleConfig: {
                    apiKey    : readSecretCarrier({value: aiConfig.openAiCompatible.apiKey, file: aiConfig.openAiCompatible.apiKeyFile, valueName: 'openAiCompatible.apiKey', fileName: 'openAiCompatible.apiKeyFile'}),
                    host      : aiConfig.openAiCompatible.host,
                    keep_alive: aiConfig.openAiCompatible.keep_alive,
                    model     : aiConfig.openAiCompatible.model
                }
            });
        } catch (e) {
            logger.warn(`[ConceptDiscoveryService] Declared graph provider '${graphProvider}' could not be constructed; skipping ${sourceRef}:`, e.message);
            if (failOnError) throw e;
            return [];
        }

        const prompt = `${CONCEPT_EXTRACTION_SYSTEM_PROMPT}\n\n---\nSOURCE: ${sourceRef}\n\n${text}`;

        let result;
        try {
            result = await provider.generate(prompt);
        } catch (e) {
            logger.warn(`[ConceptDiscoveryService] LLM call failed for ${sourceRef}; skipping:`, e.message);
            if (failOnError) throw e;
            return [];
        }

        const payload = Json.extract(result?.content || '');
        if (!payload || !Array.isArray(payload.candidates)) {
            logger.debug(`[ConceptDiscoveryService] No usable candidates parsed from ${sourceRef}.`);
            if (failOnError) throw new Error(`No usable candidates parsed from ${sourceRef}`);
            return [];
        }

        // Envelope-level extraction_metadata describes THIS extraction pass; it is denormalized
        // onto each candidate row below so nodes.jsonl stays the single store, and is null for
        // legacy candidates-only responses so the candidate-row schema stays additive.
        const
            targetTenant         = normalizeTenantId(tenant) || kbConfig.defaultTenantId,
            normalizedRepo       = normalizeRepoSlug(repoSlug),
            discoveredAt         = now(),
            extractionMetadata   = this.normalizeExtractionMetadata(payload.extraction_metadata),
            knownConceptNameKeys = this.getKnownConceptNameKeys({tenant: targetTenant});

        const accepted = [];
        for (const raw of payload.candidates) {
            if (!raw || typeof raw !== 'object' || !raw.id || !raw.name) continue;

            let qualifiedId;
            try {
                qualifiedId = buildConceptId({
                    tenantId: targetTenant,
                    repoSlug: normalizedRepo,
                    name    : raw.id || raw.name
                });
            } catch {
                continue;
            }

            // Dedupe strictly within the owning tenant by alias, tenant-qualified id, and normalized name variants.
            if (ConceptService.resolveAlias(raw.name, {tenant: targetTenant})) continue;
            if (ConceptService.nodes.has(qualifiedId)) continue;
            if (this.isKnownConceptCandidate(raw, knownConceptNameKeys)) continue;

            accepted.push({
                id    : qualifiedId,
                name  : raw.name,
                tenant: targetTenant,
                ...(normalizedRepo ? {repoSlug: normalizedRepo} : {}),
                origin        : CONCEPT_ORIGINS.DISCOVERY,
                discoveredFrom: sourceRef,
                discoveredAt,
                description   : raw.description || `Mined candidate from ${sourceRef}. Awaiting curator review — promote by flipping \`validated: true\` and adjusting tier/weight in nodes.jsonl.`,
                aliases       : Array.isArray(raw.aliases) ? raw.aliases : [],
                source        : sourceRef,
                reasoning     : raw.reasoning || '',
                ...candidateDefaults,
                ...(extractionMetadata ? {extraction_metadata: extractionMetadata} : {})
            });
        }

        return accepted;
    }

    /**
     * Loads and filters issue markdown files to the `epic`-labeled subset. Epics are the
     * curated distilled architectural documents — denser-per-char signal than session
     * summaries or architecture-labeled issues.
     * @returns {Promise<Object[]>} `[{sourceRef, text}]`
     * @protected
     */
    async loadEpicSources() {
        let issuesDir = this.issuesDir;
        if (!issuesDir) {
            if (!aiConfig.orchestrator.corpusProjection.enabled || !aiConfig.orchestrator.corpusProjection.materializedRoot) {
                throw new Error(
                    'ConceptDiscoveryService#loadEpicSources: the core corpus projection is disabled on this plane ' +
                    '(orchestrator.corpusProjection.enabled); cannot resolve issues from orchestrator.corpusProjection.materializedRoot.'
                );
            }
            issuesDir = path.resolve(aiConfig.orchestrator.corpusProjection.materializedRoot, 'issues');
        }

        try {
            await fs.promises.access(issuesDir);
        } catch (e) {
            logger.warn(`[ConceptDiscoveryService] Issues directory not found at ${issuesDir}; skipping epic mining.`);
            return [];
        }

        const filesRaw = await fs.promises.readdir(issuesDir);
        const files    = filesRaw.filter(f => f.endsWith('.md'));
        const sources  = [];

        for (const file of files) {
            let content;
            try {
                content = await fs.promises.readFile(path.join(issuesDir, file), 'utf8');
            } catch (e) {
                continue;
            }

            const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
            if (!fmMatch) continue;

            let meta;
            try {
                meta = yaml.load(fmMatch[1]);
            } catch (e) {
                continue;
            }

            const labels = Array.isArray(meta?.labels) ? meta.labels : [];
            if (!labels.includes('epic')) continue;

            sources.push({
                sourceRef: `epic-${meta.id || file.replace(/\.md$/, '')}`,
                text     : content
            });
        }

        return sources;
    }

    /**
     * Loads pull-request markdown files, sorted by numerical ID descending so the most
     * recent PRs process first. Capped at `this.prScanLimit` to bound LLM cost per cycle —
     * recent-PR-bias is deliberate since fresh architectural discourse lands in recent
     * review comments (`[ARCH_ALIGNMENT]`, `[RETROSPECTIVE]`, etc.).
     * @returns {Promise<Object[]>} `[{sourceRef, text}]`
     * @protected
     */
    async loadPullRequestSources() {
        let pullsDir = this.pullsDir;
        if (!pullsDir) {
            if (!aiConfig.orchestrator.corpusProjection.enabled || !aiConfig.orchestrator.corpusProjection.materializedRoot) {
                throw new Error(
                    'ConceptDiscoveryService#loadPullRequestSources: the core corpus projection is disabled on this plane ' +
                    '(orchestrator.corpusProjection.enabled); cannot resolve pulls from orchestrator.corpusProjection.materializedRoot.'
                );
            }
            pullsDir = path.resolve(aiConfig.orchestrator.corpusProjection.materializedRoot, 'pulls');
        }

        try {
            await fs.promises.access(pullsDir);
        } catch (e) {
            logger.warn(`[ConceptDiscoveryService] Pulls directory not found at ${pullsDir}; skipping PR mining.`);
            return [];
        }

        const filesRaw = await fs.promises.readdir(pullsDir);
        const files    = filesRaw.filter(f => /^pr-\d+\.md$/.test(f));

        // Sort descending by numeric PR id — freshest discourse first
        files.sort((a, b) => {
            const na = parseInt(a.match(/(\d+)/)[1], 10);
            const nb = parseInt(b.match(/(\d+)/)[1], 10);
            return nb - na;
        });

        const scanLimit   = this.prScanLimit ?? aiConfig.conceptDiscovery.prScanLimit;
        const cappedFiles = files.slice(0, scanLimit);
        const sources     = [];

        for (const file of cappedFiles) {
            let content;
            try {
                content = await fs.promises.readFile(path.join(pullsDir, file), 'utf8');
            } catch (e) {
                continue;
            }

            sources.push({
                sourceRef: `pull-${file.replace(/\.md$/, '')}`,
                text     : content
            });
        }

        return sources;
    }

    /**
     * Mines architectural concepts from `epic`-labeled GitHub issues via LLM extraction.
     * Each epic body → one LLM invocation → JSON candidates → dedupe against ConceptService.
     *
     * Returns `[]` gracefully when no epics exist or the LLM provider is unavailable.
     * @returns {Promise<Object[]>} Candidate concept records
     */
    async mineFromEpics({tenant = null, repoSlug = null} = {}) {
        const sources = await this.loadEpicSources();
        if (sources.length === 0) return [];

        logger.info(`[ConceptDiscoveryService] Epic mining: scanning ${sources.length} epic-labeled issue(s).`);

        const all = [];
        for (const {sourceRef, text} of sources) {
            const candidates = await this.extractConceptsFromSource(sourceRef, text, {tenant, repoSlug});
            all.push(...candidates);
        }

        logger.info(`[ConceptDiscoveryService] Epic mining produced ${all.length} candidate(s).`);
        return all;
    }

    /**
     * Mines architectural concepts from recent pull-request markdown (body + comments).
     * PR review comments are a dense source of Gold Standards / Traps Avoided / Retrospective
     * vocabulary — exactly the prose where architectural discourse consolidates.
     *
     * Caps at `this.prScanLimit` most-recent PRs per cycle to bound LLM cost. Returns `[]`
     * gracefully when no PRs exist or the provider is unavailable.
     * @param {Object} [options]
     * @param {String|null} [options.tenant=null] Optional owning tenant.
     * @param {String|null} [options.repoSlug=null] Optional repository slug.
     * @returns {Promise<Object[]>} Candidate concept records
     */
    async mineFromPullRequests({tenant = null, repoSlug = null} = {}) {
        const sources = await this.loadPullRequestSources();
        if (sources.length === 0) return [];

        logger.info(`[ConceptDiscoveryService] PR mining: scanning ${sources.length} recent PR file(s).`);

        const all = [];
        for (const {sourceRef, text} of sources) {
            const candidates = await this.extractConceptsFromSource(sourceRef, text, {tenant, repoSlug});
            all.push(...candidates);
        }

        logger.info(`[ConceptDiscoveryService] PR mining produced ${all.length} candidate(s).`);
        return all;
    }

    /**
     * @summary Loads unharvested A2A MESSAGE nodes for scheduled process/MX concept mining.
     *
     * Reads SQLite directly when available so the orchestrator sees messages written by peer
     * processes that are not hot in this process' graph cache. Unit tests can pass explicit
     * messages to `runMessageConceptHarvest` and bypass the live graph read.
     * @param {Object} [options]
     * @param {Number} [options.limit=aiConfig.conceptDiscovery.messageHarvestBatchLimit] Max messages.
     * @returns {Object[]} Message records `{id, subject, bodyText, taggedConcepts, properties}`.
     */
    loadUnharvestedMessages({limit = aiConfig.conceptDiscovery.messageHarvestBatchLimit} = {}) {
        const db = GraphService.requireDb('ConceptDiscoveryService.loadUnharvestedMessages');

        if (db.storage?.db?.prepare) {
            const rows = db.storage.db.prepare(`
                SELECT id, data
                  FROM Nodes
                 WHERE json_extract(data, '$.label') = 'MESSAGE'
                   AND COALESCE(json_extract(data, '$.properties.conceptHarvested'), 0) != 1
                 ORDER BY COALESCE(json_extract(data, '$.properties.sentAt'), '') DESC
                 LIMIT ?
            `).all(limit);

            return rows.map(row => {
                const data       = JSON.parse(row.data),
                      properties = data.properties || {};

                return {
                    id            : row.id,
                    subject       : properties.subject || data.name || row.id,
                    bodyText      : properties.bodyText || '',
                    taggedConcepts: Array.isArray(properties.taggedConcepts) ? properties.taggedConcepts : [],
                    sentAt        : properties.sentAt,
                    properties
                };
            });
        }

        return db.nodes.items
            .filter(node => getNodeLabel(node) === 'MESSAGE')
            .map(node => {
                const properties = getNodeProperties(node) || {};
                return {
                    id            : getNodeId(node),
                    subject       : properties.subject || properties.name || getNodeId(node),
                    bodyText      : properties.bodyText || '',
                    taggedConcepts: Array.isArray(properties.taggedConcepts) ? properties.taggedConcepts : [],
                    sentAt        : properties.sentAt,
                    properties
                };
            })
            .filter(message => message.id && message.properties?.conceptHarvested !== true)
            .sort((a, b) => getMessageSortTimestamp(b) - getMessageSortTimestamp(a))
            .slice(0, limit);
    }

    /**
     * @summary Extracts bracketed process markers from an A2A message subject.
     * @param {String} subject Message subject.
     * @returns {String[]}
     */
    extractSubjectConceptTerms(subject) {
        if (typeof subject !== 'string') return [];

        return [...subject.matchAll(/\[([^\]]+)]/g)]
            .map(match => match[1].trim())
            .filter(Boolean);
    }

    /**
     * @summary Builds the cheap frequency pre-filter for message-derived process/MX concepts.
     * @param {Object[]} messages Message records.
     * @param {Object} [options]
     * @param {Number} [options.topN=aiConfig.conceptDiscovery.messageHarvestTopN] Candidate cap.
     * @param {Number} [options.minFrequency=aiConfig.conceptDiscovery.messageHarvestMinFrequency] Minimum count.
     * @returns {Object} Frequency report.
     */
    buildMessageConceptFrequencyReport(messages, {
        topN         = aiConfig.conceptDiscovery.messageHarvestTopN,
        minFrequency = aiConfig.conceptDiscovery.messageHarvestMinFrequency
    } = {}) {
        const byKey = new Map();

        const record = ({term, sourceKind, subject}) => {
            const keys = this.getConceptDedupeKeys(term);
            if (keys.length === 0) return;

            const key = keys[0];
            if (!byKey.has(key)) {
                byKey.set(key, {
                    term,
                    normalizedName : key,
                    count          : 0,
                    subjectTagCount: 0,
                    curatedTagCount: 0,
                    sampleSubjects : []
                });
            }

            const entry = byKey.get(key);
            entry.count++;
            if (sourceKind === 'subject-tag') {
                entry.subjectTagCount++;
            } else {
                entry.curatedTagCount++;
            }
            if (subject && entry.sampleSubjects.length < 3 && !entry.sampleSubjects.includes(subject)) {
                entry.sampleSubjects.push(subject);
            }
        };

        for (const message of messages) {
            const subject = message.subject || message.properties?.subject || '';

            for (const term of this.extractSubjectConceptTerms(subject)) {
                record({term, sourceKind: 'subject-tag', subject});
            }
            for (const term of message.taggedConcepts || message.properties?.taggedConcepts || []) {
                record({term, sourceKind: 'curated-tag', subject});
            }
        }

        const terms = [...byKey.values()]
            .filter(entry => entry.count >= minFrequency)
            .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))
            .slice(0, topN);

        return {
            messagesConsidered: messages.length,
            distinctTerms     : byKey.size,
            terms
        };
    }

    /**
     * @summary Formats frequency-filtered message terms into one bounded Teaching-Test source.
     * @param {Object} report Frequency report from `buildMessageConceptFrequencyReport`.
     * @returns {String}
     */
    buildMessageConceptHarvestSource(report) {
        const lines = [
            'Scheduled A2A process/MX concept harvest.',
            'Evaluate these recurring message-derived terms with the process Teaching Test: does a maintainer need to understand this concept to operate in the swarm productively?',
            'Reject routine lifecycle labels unless the surrounding samples show an actual reusable process or MX concept.'
        ];

        for (const term of report.terms) {
            lines.push([
                `TERM: ${term.term}`,
                `frequency: ${term.count}`,
                `subject-tag-count: ${term.subjectTagCount}`,
                `curated-tag-count: ${term.curatedTagCount}`,
                `sample-subjects: ${term.sampleSubjects.join(' | ')}`
            ].join('\n'));
        }

        return lines.join('\n\n');
    }

    /**
     * @summary Marks messages as harvested so the scheduled drainer does not re-pay the same scan.
     * @param {Object[]} messages Message records.
     * @param {Object} [options]
     * @param {String} [options.timestamp=new Date().toISOString()] Harvest timestamp.
     * @param {Function} [options.upsertNode=GraphService.upsertNode.bind(GraphService)] Test seam.
     * @returns {Number} Messages marked.
     */
    markMessagesConceptHarvested(messages, {
        timestamp  = new Date().toISOString(),
        upsertNode = GraphService.upsertNode.bind(GraphService)
    } = {}) {
        let marked = 0;

        for (const message of messages) {
            if (!message?.id) continue;

            const properties = {
                ...(message.properties || {}),
                conceptHarvested  : true,
                conceptHarvestedAt: timestamp
            };

            upsertNode({
                id  : message.id,
                type: 'MESSAGE',
                name: properties.subject || message.subject || message.id,
                properties
            });

            marked++;
        }

        return marked;
    }

    /**
     * @summary Runs the scheduled process/MX message-concept drainer after reloading the active concept store.
     * Reloads the active store unconditionally before scanning messages so cross-batch dedupe sees
     * prior writes, and partial stores or absent stores with existing projected graph concepts fail
     * before writing any file or marking any message harvested.
     * @param {Object} [options]
     * @param {Object[]} [options.messages] Optional message fixture/test seam.
     * @param {Boolean} [options.markHarvested=true] Persist `conceptHarvested` markers.
     * @returns {Promise<Object>} Harvest stats and candidates.
     */
    async runMessageConceptHarvest({messages, markHarvested = true, tenant = null, repoSlug = null} = {}) {
        loadConceptStoreForGraph({
            caller        : 'ConceptDiscoveryService',
            conceptService: ConceptService,
            graphService  : GraphService
        });

        const messageBatch = messages || this.loadUnharvestedMessages();
        const report       = this.buildMessageConceptFrequencyReport(messageBatch);
        let   candidates   = [];

        if (report.terms.length > 0) {
            const sourceText = this.buildMessageConceptHarvestSource(report);
            candidates = await this.extractConceptsFromSource('message-concept-harvest', sourceText, {
                candidateDefaults: PROCESS_MX_CANDIDATE_DEFAULTS,
                failOnError      : true,
                tenant,
                repoSlug
            });
            candidates = this.dedupeCandidatesByNormalizedName(candidates);
        }

        if (candidates.length > 0) {
            await this.appendCandidates(candidates);
        }

        let messagesMarked = 0;
        if (markHarvested) {
            messagesMarked = this.markMessagesConceptHarvested(messageBatch);
        }

        logger.info(`[ConceptDiscoveryService] Message concept harvest: ${messageBatch.length} message(s), ${report.terms.length} term(s), ${candidates.length} candidate(s).`);

        return {
            candidatesAdded  : candidates.length,
            candidates,
            messagesProcessed: messageBatch.length,
            messagesMarked,
            termsConsidered  : report.terms.length,
            distinctTerms    : report.distinctTerms
        };
    }

    /**
     * @summary Runs epic and PR concept mining after reloading the active concept store, merging, deduping, and appending candidates to `nodes.jsonl`.
     * Runs both mining strategies sequentially (PRs typically produce more candidates; running
     * in parallel would hit the LLM provider with too many concurrent requests), merges and
     * dedupes by candidate ID, and appends new rows to `nodes.jsonl`. Idempotent across runs:
     * candidates already present in ConceptService (curated or previously-mined) are filtered
     * out in `extractConceptsFromSource` before append.
     *
     * Safe to call standalone through this service's public `runDiscoveryCycle()` contract.
     * Does NOT touch the Native Edge Graph — `ConceptIngestor.syncConceptsToGraph` picks up
     * the new rows on its next run and materializes them as CONCEPT nodes with `validated:
     * false` flowing through to the graph property (so `GapInferenceEngine` silences them).
     * @returns {Promise<Object>} `{candidatesAdded, candidates}`
     */
    async runDiscoveryCycle({tenant = null, repoSlug = null} = {}) {
        loadConceptStoreForGraph({
            caller        : 'ConceptDiscoveryService',
            conceptService: ConceptService,
            graphService  : GraphService
        });

        const epicCandidates = await this.mineFromEpics({tenant, repoSlug});
        const prCandidates   = await this.mineFromPullRequests({tenant, repoSlug});

        // Merge by id; epic-source wins on collision (tie-break is arbitrary but stable)
        const byId = new Map();
        for (const c of [...epicCandidates, ...prCandidates]) {
            if (!byId.has(c.id)) byId.set(c.id, c);
        }

        const unique = this.dedupeCandidatesByNormalizedName([...byId.values()]);

        if (unique.length === 0) {
            logger.info('[ConceptDiscoveryService] No new candidates discovered this cycle.');
            return {candidatesAdded: 0, candidates: []};
        }

        await this.appendCandidates(unique);

        logger.info(`[ConceptDiscoveryService] Appended ${unique.length} candidate concept(s) to nodes.jsonl. Awaiting curator review (validated: false, tier: 3).`);

        return {candidatesAdded: unique.length, candidates: unique};
    }

    /**
     * @summary Resolves and validates the plane-owned `nodes.jsonl` write sink for concept discovery.
     *
     * Reads the declared `conceptsDir` plane-member leaf at the use site, refuses
     * any non-absolute or repository-source path, and guarantees `nodesPath` stays strictly inside
     * the resolved concepts directory.
     * @param {Object} [options]
     * @param {String|null} [options.conceptsDir=null] Optional isolated directory override for unit tests.
     * @returns {{conceptsDir: String, nodesPath: String}}
     */
    resolveConceptsSink({conceptsDir = null} = {}) {
        const rawDir = conceptsDir || ConceptService.defaultConceptsDir || aiConfig.conceptsDir;

        if (!rawDir || typeof rawDir !== 'string' || !path.isAbsolute(rawDir)) {
            throw new Error(`[ConceptDiscoveryService] Concepts sink directory must resolve to an absolute path; got ${JSON.stringify(rawDir)}.`);
        }

        const resolvedDir = path.resolve(rawDir);

        assertNotRepositorySinkPath(resolvedDir, {
            repositoryRoots: [aiConfig.neoRootDir, aiConfig.projectRoot]
        });

        const nodesPath = path.resolve(resolvedDir, 'nodes.jsonl');

        if (path.dirname(nodesPath) !== resolvedDir) {
            throw new Error(`[ConceptDiscoveryService] Concepts sink path escaped conceptsDir: ${nodesPath}`);
        }

        return {conceptsDir: resolvedDir, nodesPath};
    }

    /**
     * @summary Appends mined candidate concepts to `nodes.jsonl` after verifying store-pair integrity.
     * Pure filesystem operation — does not touch the graph. Initializes an empty `edges.jsonl` on
     * brand-new stores, refuses partial stores (and absent active stores when the graph already
     * holds projected concepts), and reloads `ConceptService` when targeting the active directory.
     * The next `ConceptIngestor.syncConceptsToGraph` picks them up.
     *
     * Each candidate serializes one per line matching the tenant-qualified provenance schema
     * (`{id, name, tenant, origin, discoveredFrom, discoveredAt, tier, description, uniqueToNeo, tags, aliases, validated, verifiedAt, source, reasoning}`),
     * plus the optional `extraction_metadata` block when the LLM envelope carried one.
     * File is flush-written via `fs.promises.appendFile` which is atomic at the per-line level
     * on POSIX filesystems — safe for the single-writer REM pipeline pattern.
     * @param {Object[]} candidates
     * @param {Object} [options]
     * @param {String|null} [options.conceptsDir=null] Optional isolated concepts directory override.
     * @throws {Error} `STORE_WRITE_GUARD` when invoked from a test-runner context against a
     *   non-disposable concepts dir, when the resolved sink targets a repository path, when
     *   only one half of the `nodes.jsonl`/`edges.jsonl` store pair exists, or when the active
     *   store pair is absent while the graph already holds projected concepts.
     * @protected
     */
    async appendCandidates(candidates, {conceptsDir: overrideDir = null} = {}) {
        const {conceptsDir, nodesPath} = this.resolveConceptsSink({conceptsDir: overrideDir});

        // Defense-in-depth: refuse a concept-ontology write to a non-disposable concepts dir from a
        // test-runner context (the orphan-bleed / backlog-corruption class). No-op in production
        // runtime (no test signal) and for disposable/tmp dirs — the file-store parallel to the
        // graph write-guard in SQLite.mjs.
        assertTestWriteIsolated({storePath: conceptsDir, subsystem: 'concept-ontology'});

        const
            edgesPath    = path.join(conceptsDir, 'edges.jsonl'),
            nodesExisted = fs.existsSync(nodesPath),
            edgesExisted = fs.existsSync(edgesPath);

        if (nodesExisted !== edgesExisted) {
            const
                missingFile = nodesExisted ? 'edges.jsonl' : 'nodes.jsonl',
                presentFile = nodesExisted ? 'nodes.jsonl' : 'edges.jsonl';

            throw new Error(
                `[ConceptDiscoveryService] Refusing to append candidates to incomplete concept store at ${conceptsDir}: ` +
                `${presentFile} exists without ${missingFile}.`
            );
        }

        let isActiveStore = !overrideDir;

        if (!isActiveStore) {
            try {
                isActiveStore = conceptsDir === path.resolve(ConceptService.getConceptsDir());
            } catch {
                isActiveStore = false;
            }
        }

        if (!nodesExisted && !edgesExisted && isActiveStore) {
            assertAbsentConceptStoreAllowed({
                caller      : 'ConceptDiscoveryService',
                conceptsDir,
                graphService: GraphService
            });
        }

        if (!Array.isArray(candidates) || candidates.length === 0) {
            return;
        }

        await fs.promises.mkdir(conceptsDir, {recursive: true});

        let existing = '';
        if (nodesExisted) {
            existing = await fs.promises.readFile(nodesPath, 'utf8');
        }

        const
            needsLeadingNewline = existing.length > 0 && !existing.endsWith('\n'),
            serialized          = candidates.map(c => JSON.stringify(c)).join('\n'),
            toAppend            = (needsLeadingNewline ? '\n' : '') + serialized + '\n';

        await fs.promises.appendFile(nodesPath, toAppend, 'utf8');

        if (!nodesExisted && !edgesExisted) {
            try {
                await fs.promises.writeFile(edgesPath, '', {encoding: 'utf8', flag: 'wx'});
            } catch (error) {
                if (error?.code !== 'EEXIST') {
                    throw error;
                }
            }
        }

        if (isActiveStore) {
            ConceptService.loadGraph();
        }
    }
}

export default Neo.setupClass(ConceptDiscoveryService);
