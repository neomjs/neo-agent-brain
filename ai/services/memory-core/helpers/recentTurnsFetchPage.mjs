import {toEpochMs} from './temporalWindowResolver.mjs';

/**
 * @summary Adapts the newest-first `queryRecentTurns` cursor to the chronological window reader.
 * Errors must interrupt the walk so a partial history can never look complete.
 * @param {Object} options
 * @param {Function} options.queryRecentTurns The bound Memory Core method (injected — keeps this testable).
 * @param {Boolean} [options.sessionsOnly=false] Require a resolved caller scope and omit turn content.
 * @param {Number} [options.limit=100] Page size (the method caps at its own bound; 100 matches the tool cap).
 * @returns {Function} `async ({identity, cursor}) => {items: [{id, timestamp, type}], nextCursor}`.
 */
export function makeRecentTurnsFetchPage({queryRecentTurns, limit = 100, sessionsOnly = false} = {}) {
    if (typeof queryRecentTurns !== 'function') {
        throw new Error('makeRecentTurnsFetchPage: an injected `queryRecentTurns` function is required')
    }

    return async function fetchPage({identity, cursor}) {
        const result = await queryRecentTurns({agentIdentity: identity, before: cursor, limit}, {sessionsOnly});

        if (result?.error || (sessionsOnly && (result?.scope || !Array.isArray(result?.turns)))) {
            throw new Error(`query_recent_turns failed for ${identity}: ${result?.message || result?.error || result?.scope || 'missing turns'}`)
        }

        const turns = Array.isArray(result?.turns) ? result.turns : [];
        if (sessionsOnly && turns.some(turn => !turn.id || toEpochMs(turn.timestamp) === null)) {
            throw new Error('Unidentifiable or undated turn in session activity')
        }

        return {
            items: turns.map(({id, timestamp, sessionId, impact, summary}) => ({
                id, timestamp, sessionId, type: 'memory', ...(!sessionsOnly && {impact, summary})
            })),
            nextCursor: result?.nextCursor ?? null
        }
    }
}
