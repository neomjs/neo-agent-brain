import {enumerateChronologicalWindowSources} from './chronologicalWindowSources.mjs';
import {makeRecentTurnsFetchPage}            from './recentTurnsFetchPage.mjs';
import {makeSemanticEnrichment}              from './semanticEnrichment.mjs';
import {makeSessionSummaryReader}            from './sessionSummaryReader.mjs';
import {makeTemporalSynthesize}              from './temporalSynthesis.mjs';
import {synthesizeTemporalBirdView}          from './temporalBirdViewSynthesizer.mjs';
import {resolveTemporalWindow}               from './temporalWindowResolver.mjs';

/**
 * @module ai/services/memory-core/helpers/exploreMemoryHistory
 * @summary Projects caller-visible session activity or synthesizes a cited history from injected readers.
 */

const DEFAULT_ENRICHMENT_QUERY = 'notable engineering decisions, friction, and outcomes';
const DEFAULT_SYNTHESIS_TIMEOUT_MS = 15000;

/**
 * @summary Bounds an async synthesis step to `timeoutMs` so a slow LLM or enrichment call degrades the
 * Bird View envelope with `synthesis-failed: timeout` rather than exceeding the MCP transport deadline.
 * @param {Promise<*>} promise
 * @param {Number} timeoutMs
 * @returns {Promise<*>}
 */
async function withTimeout(promise, timeoutMs) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return promise
    }

    let timerId = null;

    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timerId = setTimeout(() => reject(new Error('timeout')), timeoutMs);
                timerId?.unref?.()
            })
        ])
    } finally {
        if (timerId !== null) clearTimeout(timerId)
    }
}

/**
 * @summary Reads one history window. Session observations use only the permitted turn stream.
 *
 * @param {Object} options
 * @param {String} [options.partition='unified'] `'unified'` or a canonical `'@<identity>'`.
 * @param {Boolean} [options.sessionsOnly=false] Group one identity's turns by session without inference.
 * @param {String} [options.preset] A grain preset (mutually exclusive with an explicit window).
 * @param {Date|String|Number} [options.windowStart] Explicit inclusive start.
 * @param {Date|String|Number} [options.windowEnd]   Explicit exclusive end.
 * @param {Date|String|Number} [options.now] Injected reference clock (required for a preset).
 * @param {Date|String|Number} [options.generatedAt] Injected generation stamp; defaults to `now`.
 * @param {String} [options.enrichmentQuery] Semantic theme query (best-effort).
 * @param {Number} [options.synthesisTimeoutMs=15000] Timeout in milliseconds for the enrichment + LLM synthesis leg.
 * @param {Object} options.deps Injected Memory Core / inference touchpoints.
 * @param {Function} options.deps.queryRecentTurns Bound `queryRecentTurns` (the recency spine source).
 * @param {Function} options.deps.queryMemories   Bound `queryMemories` (semantic enrichment).
 * @param {Function} options.deps.generate         The LLM `generate` call.
 * @param {Function} options.deps.listIdentities   `async () => string[]` — the roster walked for `unified`.
 * @param {Function} options.deps.listSummaries    Bound `listSummaries` — the team-visible session-summary coverage leg.
 * @returns {Promise<Object>} A history envelope or observed sessions (null on incomplete coverage).
 */
export async function exploreMemoryHistory({
    partition = 'unified', preset, windowStart, windowEnd, now, generatedAt, sessionsOnly = false,
    enrichmentQuery = DEFAULT_ENRICHMENT_QUERY,
    synthesisTimeoutMs = DEFAULT_SYNTHESIS_TIMEOUT_MS,
    deps
} = {}) {
    const {queryRecentTurns, queryMemories, generate, listIdentities, listSummaries} = deps || {};

    if (sessionsOnly) {
        if (typeof partition !== 'string' || !/^@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(partition)) {
            throw new Error('sessionsOnly requires one @identity or @me')
        }

        const window              = resolveTemporalWindow({partition, preset, windowStart, windowEnd, now}),
              fetchPage           = makeRecentTurnsFetchPage({queryRecentTurns, sessionsOnly}),
              {sources, coverage} = await enumerateChronologicalWindowSources({window, identities: [partition], fetchPage}),
              latest              = new Map();

        // The cursor is newest first. Even a completed session remains observable until its last turn ages out.
        for (const {sessionId, timestamp} of sources) {
            if (typeof sessionId !== 'string' || !sessionId.trim()) {
                coverage.degraded = true;
                coverage.degradedReason ??= 'missing-session-id';
                break
            }
            if (!latest.has(sessionId)) latest.set(sessionId, {sessionId, lastObservedAt: timestamp})
        }

        return {
            window, coverage, notAuthority: true, runningSessionCount: 'unknown',
            observedSessions: coverage.degraded ? null : [...latest.values()]
        }
    }

    if (typeof queryRecentTurns !== 'function' || typeof queryMemories !== 'function' ||
        typeof generate !== 'function' || typeof listIdentities !== 'function' ||
        typeof listSummaries !== 'function') {
        throw new Error('exploreMemoryHistory: deps must supply queryRecentTurns, queryMemories, generate, listIdentities, and listSummaries')
    }

    const fetchPage           = makeRecentTurnsFetchPage({queryRecentTurns}),
          fetchWindowSessions = makeSessionSummaryReader({listSummaries}),
          enrich              = makeSemanticEnrichment({queryMemories}),
          generateNarrative   = makeTemporalSynthesize({generate});

    // Synthesis additionally admits visible summaries. A failure on either leg withholds the narrative.
    const retrieve = async ({window}) => {
        const identities              = window.partition === 'unified' ? await listIdentities() : [window.partition],
              [turnResult, summaries] = await Promise.all([
                  enumerateChronologicalWindowSources({window, identities, fetchPage}),
                  fetchWindowSessions({windowStart: window.windowStart, windowEnd: window.windowEnd, partition: window.partition})
              ]);

        const byId = new Map(turnResult.sources.map(source => [source.id, source]));
        for (const source of summaries.sources) if (!byId.has(source.id)) byId.set(source.id, source);
        const sources = [...byId.values()];

        return {
            sources,
            coverage: {
                ...turnResult.coverage,
                totalResolved : sources.length,
                degraded      : turnResult.coverage.degraded || summaries.degraded,
                degradedReason: turnResult.coverage.degradedReason || (summaries.degraded ? summaries.reason : null)
            }
        }
    };

    // synthesis foregrounds themes (best-effort, never coverage) then runs the fidelity-bound generation
    const synthesize = ({window, sources}) => withTimeout((async () => {
        // enrichment is window-bound to the resolved window so a relevance-ranked theme cannot leak in
        // from outside [windowStart, windowEnd) and fabricate a narrative this window was never about.
        const {themes} = await enrich({query: enrichmentQuery, windowStart: window.windowStart, windowEnd: window.windowEnd});

        return generateNarrative({window, sources, themes})
    })(), synthesisTimeoutMs);

    return synthesizeTemporalBirdView({partition, preset, windowStart, windowEnd, now, generatedAt, retrieve, synthesize})
}
