import {extractMemoryFacets} from './memoryFacets.mjs';

/**
 * Shipped Pass-1 candidate expansion factor used by `StorageRouter.injectQueryReRanker`.
 * Retained as a named constant so benchmarks can compare shipped depth against proposed depth.
 * @type {Number}
 */
export const SHIPPED_PLANE_CANDIDATE_MULTIPLIER = 3;

/**
 * Proposed Pass-1 candidate expansion factor for plane `query_raw_memories` so boilerplate
 * de-ranking and archive-before-slice can backfill substantive rows without under-filling.
 * @type {Number}
 */
export const PROPOSED_PLANE_CANDIDATE_MULTIPLIER = 6;

/**
 * Proposed FTS5 candidate expansion factor for standalone `query_raw_memories` so boilerplate
 * de-ranking can backfill substantive lexical hits beyond a cluster of init turns.
 * @type {Number}
 */
export const STANDALONE_CANDIDATE_MULTIPLIER = 6;

/**
 * Minimum candidate pool queried before standalone boilerplate de-ranking slices to `nResults`.
 * @type {Number}
 */
export const STANDALONE_MIN_CANDIDATE_POOL = 30;

/**
 * Score multiplier applied to `compositeScore` for turns classified as pure init/ack boilerplate.
 * @type {Number}
 */
export const BOILERPLATE_SCORE_MULTIPLIER = 0.25;

const MAX_BOILERPLATE_PROMPT_LENGTH   = 180;
const MAX_BOILERPLATE_CONTEXT_LENGTH  = 420;
const MAX_BOILERPLATE_RESPONSE_LENGTH = 360;

/**
 * Conservative substantive-content guard: any turn whose context or response mentions a decision,
 * failure, recovery outcome, fix, schema/index action, or issue/PR reference is never classified
 * as pure init/ack boilerplate — even under a `"Session Initialization"` heading.
 * @type {RegExp}
 */
const SUBSTANTIVE_CONTENT_GUARD_RE = /\b(?:decid(?:ed|ing|e)|decision|retain(?:ed|ing)?|validation|recover(?:y|ed|ing)|fail(?:ed|ure|ing)?|bug|fix(?:ed|ing)?|regression|rollback|migrat(?:e|ion|ed)|benchmark|refactor|implement(?:ed|ing)?|patch|conflict|schema|rebuild|error|broken|workaround|issue|pull\s+request|trade-?off|root\s+cause)\b|#\d+/i;

const PURE_INIT_PROMPT_PATTERNS = Object.freeze([
    /^(?:session\s+initialization|init(?:ialize|ialization)?(?:\s+(?:agent\s+)?session)?|boot(?:\s+session)?|startup(?:\s+handshake)?|hello|hi|ping|wake|heartbeat|status\s+check)[.!?…\s]*$/i,
    /^(?:please\s+)?(?:initialize|start|boot|resume)\s+(?:the\s+)?(?:agent\s+)?session[.!?…\s]*$/i,
    /^(?:(?:session\s+initialization[.:\s-]+)?(?:please\s+)?(?:read\s+and\s+)?follow\s+(?:all\s+)?(?:the\s+)?instructions\s+(?:inside|in)\s+@?AGENTS(?:_STARTUP)?\.md(?:\s+first)?)[.!?…\s]*$/i,
    /^\[NEO_WAKE_(?:V1|RECEIVED):[0-9a-f-]+\](?:\s*\[WAKE\])?[\s.!?]*$/i
]);

const PURE_INIT_CONTEXT_PATTERNS = Object.freeze([
    /^(?:session\s+(?:initialized|started|ready|booted|active|resumed|startup(?:\s+acknowledged)?)|initializ(?:ed|ing)\s+(?:the\s+)?session|acknowledged?(?:\s+session(?:\s+startup|\s+initialization)?)?|ack|ready(?:\s+to\s+(?:assist|help|proceed|work))?|standing\s+by|no\s+action(?:\s+needed|\s+required)?|heartbeat\s+(?:ok|ack(?:nowledged)?)|wake\s+ack(?:nowledged)?|hello|ok|done|confirmed|understood|noted|checked\s+in)(?:[,;.\s-]+(?:and\s+)?(?:ready(?:\s+to\s+(?:assist|help|proceed|work))?|standing\s+by|no\s+action(?:\s+needed|\s+required)?|awaiting\s+(?:instructions|input|tasks|next\s+task)))?[.!?…\s]*$/i,
    /^(?:i\s+have\s+performed\s+all\s+required\s+reading(?:\s+and\s+checks)?|the\s+user\s+wants\s+me\s+to\s+follow\s+(?:the\s+)?instructions\s+in\s+@?AGENTS(?:_STARTUP)?\.md)\b[\s\S]*?(?:initialization\s+turn|inform\s+the\s+user\s+that\s+i\s+am\s+ready|ready\s+to\s+(?:assist|help)|standing\s+by)[.!?…\s]*$/i,
    /^\[NEO_WAKE_RECEIVED:[0-9a-f-]+\][\s.!?]*$/i
]);

const PURE_INIT_RESPONSE_PATTERNS = Object.freeze([
    /^(?:session\s+(?:initialized|started|ready|booted|active|resumed)|i(?:'m|\s+am)\s+ready(?:\s+to\s+(?:help|assist|proceed|work))?|ready(?:\s+to\s+(?:help|assist|proceed|work))?|acknowledged?(?:\s+session(?:\s+startup|\s+initialization)?)?|ack|standing\s+by|hello(?:[,!.\s]+(?:how\s+can\s+i\s+help(?:\s+you)?(?:\s+today)?|i(?:'m|\s+am)\s+ready|ready))?|how\s+can\s+i\s+help(?:\s+you)?(?:\s+today)?|what\s+would\s+you\s+like\s+to\s+(?:work\s+on|do)|no\s+action(?:\s+needed|\s+required)?|wake\s+ack(?:nowledged)?|heartbeat\s+(?:ok|ack(?:nowledged)?))(?:\s*[-—–:,;]\s*(?:ready(?:\s+to\s+(?:assist|help|proceed|work))?|standing\s+by|awaiting\s+(?:instructions|input|tasks|next\s+task)))?[.!?…\s]*$/i,
    /^i\s+(?:have\s+(?:completed|finished)\s+(?:the\s+)?(?:required\s+)?session\s+initialization(?:\s+steps)?|am\s+(?:fully\s+)?initialized)\b[\s\S]*?(?:ready\s+(?:to\s+(?:assist|help|proceed|work)(?:\s+you)?|for\s+(?:your\s+)?(?:instructions|tasks|next\s+task))|standing\s+by)[.!?…\s]*$/i,
    /^\[NEO_WAKE_RECEIVED:[0-9a-f-]+\][\s.!?]*$/i
]);

/**
 * @summary Normalizes a raw turn text field into single-spaced trimmed prose for strict pattern checks.
 * @param {*} value Raw field value.
 * @returns {String}
 */
function normalizeText(value) {
    if (typeof value !== 'string') {
        return '';
    }
    return value.replace(/\s+/g, ' ').trim();
}

/**
 * @summary Tests whether a normalized text field matches any anchored boilerplate pattern within a length cap.
 * @param {String} text Normalized text.
 * @param {ReadonlyArray<RegExp>} patterns Anchored boilerplate regexes.
 * @param {Number} maxLength Maximum length eligible for boilerplate classification.
 * @param {Boolean} [applySubstantiveGuard=false] When `true`, rejects text carrying substantive engineering signals.
 * @returns {Boolean}
 */
function matchesAnchoredPatterns(text, patterns, maxLength, applySubstantiveGuard = false) {
    if (!text || text.length > maxLength) {
        return false;
    }
    if (applySubstantiveGuard && SUBSTANTIVE_CONTENT_GUARD_RE.test(text)) {
        return false;
    }
    return patterns.some(pattern => pattern.test(text));
}

/**
 * @summary Conservatively classifies whether a memory turn is pure initialization/acknowledgement boilerplate.
 *
 * Inspects full turn fields (`prompt`, `decisionContext`/`thought`, `response`, and structured facets
 * `decisions`/`failures`/`artifacts`) rather than truncated prompt/response excerpts. Any turn carrying
 * structured facets OR substantive reasoning/outcomes in `decisionContext`/`thought` is never classified
 * as boilerplate, even when its visible prompt and response read `"Session Initialization"` /
 * `"Session initialized"`.
 *
 * @param {Object} record Raw turn row, SQLite row, or Chroma metadata object.
 * @returns {Boolean} `true` only when every populated turn field is pure init/ack boilerplate.
 */
export function isBoilerplateMemoryTurn(record) {
    if (!record || typeof record !== 'object') {
        return false;
    }

    const metadata = record.metadata && typeof record.metadata === 'object' ? record.metadata : {};
    const facets   = extractMemoryFacets({...metadata, ...record});

    if (facets.decisions.length > 0 || facets.failures.length > 0 || facets.artifacts.length > 0) {
        return false;
    }

    const prompt   = normalizeText(record.prompt ?? metadata.prompt);
    const thought  = normalizeText(record.decisionContext ?? record.thought ?? metadata.decisionContext ?? metadata.thought);
    const response = normalizeText(record.response ?? metadata.response);

    if (!prompt && !thought && !response) {
        return false;
    }

    const promptIsBoilerplate   = !prompt || matchesAnchoredPatterns(prompt, PURE_INIT_PROMPT_PATTERNS, MAX_BOILERPLATE_PROMPT_LENGTH);
    const contextIsBoilerplate  = !thought || matchesAnchoredPatterns(thought, PURE_INIT_CONTEXT_PATTERNS, MAX_BOILERPLATE_CONTEXT_LENGTH, true);
    const responseIsBoilerplate = !response || matchesAnchoredPatterns(response, PURE_INIT_RESPONSE_PATTERNS, MAX_BOILERPLATE_RESPONSE_LENGTH, true);

    if (!promptIsBoilerplate || !contextIsBoilerplate || !responseIsBoilerplate) {
        return false;
    }

    return Boolean(prompt || response);
}

/**
 * @summary Computes the Pass-1 semantic candidate pool size for plane `StorageRouter` retrieval.
 * @param {Number} nResults Requested public result limit.
 * @param {Number} [candidateMultiplier=PROPOSED_PLANE_CANDIDATE_MULTIPLIER] Pool expansion factor.
 * @returns {Number}
 */
export function computePlaneCandidateLimit(nResults, candidateMultiplier = PROPOSED_PLANE_CANDIDATE_MULTIPLIER) {
    const safeLimit      = Math.max(1, Math.trunc(Number(nResults) || 10));
    const safeMultiplier = Math.max(1, Math.trunc(Number(candidateMultiplier) || PROPOSED_PLANE_CANDIDATE_MULTIPLIER));
    return safeLimit * safeMultiplier;
}

/**
 * @summary Computes the SQLite FTS5 candidate limit queried before standalone boilerplate de-ranking.
 * @param {Number} nResults Requested public result limit.
 * @param {Object} [options={}]
 * @param {Number} [options.candidateMultiplier=STANDALONE_CANDIDATE_MULTIPLIER] Pool expansion factor.
 * @param {Number} [options.minPool=STANDALONE_MIN_CANDIDATE_POOL] Minimum candidate pool size.
 * @returns {Number}
 */
export function computeStandaloneCandidateLimit(
    nResults,
    {
        candidateMultiplier = STANDALONE_CANDIDATE_MULTIPLIER,
        minPool             = STANDALONE_MIN_CANDIDATE_POOL
    } = {}
) {
    const safeLimit      = Math.max(1, Math.trunc(Number(nResults) || 10));
    const safeMultiplier = Math.max(1, Math.trunc(Number(candidateMultiplier) || 1));
    const safeMinPool    = Math.max(safeLimit, Math.trunc(Number(minPool) || 0));
    return Math.min(500, Math.max(safeLimit * safeMultiplier, safeMinPool));
}

/**
 * @summary Filters archived rows before slicing and applies optional boilerplate de-ranking to plane candidates.
 *
 * Archived rows (`metadata.archivedAt` truthy) are excluded unconditionally BEFORE slicing to `nResults`,
 * even when `includeBoilerplate` is `true`, so archiving top ranks never masks eligible deeper hits and
 * the escape hatch can never leak archived records. Equal-score ties preserve their exact input order.
 *
 * @param {Array<{id: String, distance: Number, metadata: Object, document: *, compositeScore: Number}>} candidates
 * @param {Object} [options={}]
 * @param {Number} [options.nResults=10] Final top-K slice size.
 * @param {Boolean} [options.includeBoilerplate=false] When `true`, skips boilerplate de-ranking while still excluding archived rows.
 * @returns {Array<{id: String, distance: Number, metadata: Object, document: *, compositeScore: Number, isBoilerplate: Boolean}>}
 */
export function rankPlaneCandidates(candidates, {nResults = 10, includeBoilerplate = false} = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
        return [];
    }

    const safeLimit = Math.max(1, Math.trunc(Number(nResults) || 10));
    const eligible  = [];

    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        if (candidate?.metadata?.archivedAt) {
            continue;
        }
        const isBoilerplate = includeBoilerplate ? false : isBoilerplateMemoryTurn(candidate.metadata);
        eligible.push({
            ...candidate,
            isBoilerplate,
            origIndex: i
        });
    }

    eligible.sort((a, b) => {
        if (!includeBoilerplate && a.isBoilerplate !== b.isBoilerplate) {
            return a.isBoilerplate ? 1 : -1;
        }
        if (b.compositeScore !== a.compositeScore) {
            return b.compositeScore - a.compositeScore;
        }
        return a.origIndex - b.origIndex;
    });

    return eligible.slice(0, safeLimit).map(({origIndex, ...item}) => ({
        ...item,
        compositeScore: item.isBoilerplate
            ? item.compositeScore * BOILERPLATE_SCORE_MULTIPLIER
            : item.compositeScore
    }));
}

/**
 * @summary Applies optional boilerplate de-ranking to standalone SQLite FTS5 rows while preserving tie order.
 *
 * Substantive rows always rank ahead of pure init/ack boilerplate rows when `includeBoilerplate` is
 * `false`, preserving the exact BM25/timestamp/id order within each tier (including fallback rows)
 * without deleting or dropping WAL/SQLite entries.
 *
 * @param {Object[]} rows Candidate SQLite memory rows in lexical rank order.
 * @param {Object} [options={}]
 * @param {Number} [options.nResults=10] Final top-K slice size.
 * @param {Boolean} [options.includeBoilerplate=false] When `true`, returns the exact unpenalized lexical slice.
 * @param {Function} [options.getRecord] Optional extractor mapping a row to a classifier record.
 * @returns {Object[]}
 */
export function rankStandaloneCandidates(rows, {nResults = 10, includeBoilerplate = false, getRecord} = {}) {
    if (!Array.isArray(rows) || rows.length === 0) {
        return [];
    }

    const safeLimit = Math.max(1, Math.trunc(Number(nResults) || 10));

    if (includeBoilerplate) {
        return rows.slice(0, safeLimit);
    }

    const substantive = [];
    const boilerplate = [];

    for (let i = 0; i < rows.length; i++) {
        const row    = rows[i];
        const record = getRecord ? getRecord(row) : row;
        if (isBoilerplateMemoryTurn(record)) {
            boilerplate.push(row);
        } else {
            substantive.push(row);
        }
    }

    return [...substantive, ...boilerplate].slice(0, safeLimit);
}

/**
 * @summary Returns index order placing non-boilerplate metadata entries ahead of boilerplate while preserving tie order.
 * @param {Object[]} metadatas Parallel metadata array from a non-reranked collection query.
 * @param {Boolean} [includeBoilerplate=false] When `true`, keeps original indices unchanged.
 * @returns {Number[]}
 */
export function orderNonBoilerplateIndices(metadatas, includeBoilerplate = false) {
    if (!Array.isArray(metadatas) || metadatas.length === 0) {
        return [];
    }
    if (includeBoilerplate) {
        return metadatas.map((_, i) => i);
    }
    const substantive = [];
    const boilerplate = [];
    for (let i = 0; i < metadatas.length; i++) {
        if (isBoilerplateMemoryTurn(metadatas[i])) {
            boilerplate.push(i);
        } else {
            substantive.push(i);
        }
    }
    return [...substantive, ...boilerplate];
}
