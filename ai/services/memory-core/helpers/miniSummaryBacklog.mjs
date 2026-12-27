import {canonicalRawMemoryGraphId} from './rawMemoryGraphIdentity.mjs';

/**
 * @module ai/services/memory-core/helpers/miniSummaryBacklog
 * @summary Defines which raw turns still owe a compact summary.
 *
 * The sweep that writes the summaries and the scheduler that starts it run in different processes over
 * the same rows. A turn that only the scheduler counts would start sweeps that never pick it, so both
 * read this one condition.
 */

/**
 * SQL condition on a `Nodes` row aliased `memory`: no summary, attempt budget not spent, not archived.
 * Each query adds its own `AGENT_MEMORY` label check, because the form of that check decides its plan.
 * @type {String}
 */
export const OWES_MINI_SUMMARY = `json_extract(memory.data, '$.properties.miniSummary') IS NULL
              AND json_extract(memory.data, '$.properties.miniSummaryExhaustedAt') IS NULL
              AND json_extract(memory.data, '$.properties.archivedAt') IS NULL`;

/**
 * @summary Queries pending `AGENT_MEMORY` node ids still owing a `miniSummary`, ordered by timestamp and id.
 * @param {Object|null|undefined} sqlite Graph SQLite handle exposing `.prepare()`.
 * @param {Object} [options={}]
 * @param {'ASC'|'DESC'} [options.direction='DESC'] Sort order for timestamp and id.
 * @param {Number} [options.limit=50] Maximum number of pending ids to return.
 * @returns {String[]} Pending `AGENT_MEMORY` node ids.
 */
export function queryPendingMiniSummaryIds(sqlite, {direction = 'DESC', limit = 50} = {}) {
    if (direction !== 'ASC' && direction !== 'DESC') {
        throw new TypeError(`queryPendingMiniSummaryIds: direction must be 'ASC' or 'DESC', received ${JSON.stringify(direction)}`)
    }

    if (!sqlite?.prepare || !(limit > 0)) {
        return []
    }

    return sqlite.prepare(`
        SELECT memory.id AS id
        FROM Nodes memory
        WHERE json_extract(memory.data, '$.label') = 'AGENT_MEMORY'
          AND ${OWES_MINI_SUMMARY}
        ORDER BY json_extract(memory.data, '$.properties.timestamp') ${direction}, memory.id ${direction}
        LIMIT ?
    `).all(limit).map(row => row.id).filter(Boolean)
}

/**
 * @summary Queries graph-owned `miniSummary` properties into a `nodeId -> miniSummary` map by `ids`
 * (preserving the unary `+` label planner hint for PK `IN (...)` scans) or by `sessionId`.
 * @param {Object|null|undefined} sqlite Graph SQLite handle exposing `.prepare()`.
 * @param {Object} [options={}]
 * @param {String[]} [options.ids] Explicit memory ids (raw or canonical `AGENT_MEMORY:*`) to look up.
 * @param {String} [options.sessionId] Session identifier to fetch summaries for when `ids` is omitted.
 * @returns {Map<String, String>} Map from graph node id to stored `miniSummary` string.
 */
export function queryMiniSummariesMap(sqlite, {ids, sessionId} = {}) {
    if (!sqlite?.prepare) {
        return new Map()
    }

    let whereClause, params;

    if (ids !== undefined) {
        const lookupIds = Array.isArray(ids)
            ? [...new Set(ids.flatMap(id => [id, canonicalRawMemoryGraphId(id)]).filter(Boolean))]
            : [];

        if (lookupIds.length === 0) {
            return new Map()
        }

        // the + keeps the plan on the id list: with no planner stats, SQLite picks idx_nodes_label and walks every AGENT_MEMORY row
        whereClause = `memory.id IN (${lookupIds.map(() => '?').join(', ')}) AND +json_extract(memory.data, '$.label') = 'AGENT_MEMORY'`;
        params      = lookupIds;
    } else if (sessionId !== undefined) {
        whereClause = `json_extract(memory.data, '$.label') = 'AGENT_MEMORY' AND json_extract(memory.data, '$.properties.sessionId') = ?`;
        params      = [sessionId];
    } else {
        return new Map()
    }

    const rows = sqlite.prepare(`
        SELECT memory.id AS id, json_extract(memory.data, '$.properties.miniSummary') AS miniSummary
        FROM Nodes memory
        WHERE ${whereClause}
          AND json_extract(memory.data, '$.properties.miniSummary') IS NOT NULL
    `).all(...params);

    return new Map(rows.filter(row => row.miniSummary).map(row => [row.id, row.miniSummary]))
}

/**
 * @summary One-time repair: brings back turns that were archived because their summaries kept failing.
 *
 * Those archives hid stored turns from recall. The attempt tally goes with the marker, since a turn that
 * kept it would leave the backlog again on its first failure. Turns of an archived identity stay archived.
 * The node cache needs no update: the sweep runs in its own process, and the graph log informs the others.
 * @param {Object} sqlite Graph database handle.
 * @returns {Number} Restored turns.
 */
export function restoreTimedOutArchives(sqlite) {
    const restore = sqlite.prepare(`
              UPDATE Nodes AS memory
              SET data = json_remove(data, '$.properties.archivedAt', '$.properties.archivedReason', '$.properties.miniSummaryAttempts')
              WHERE id = ?
                AND json_extract(memory.data, '$.properties.archivedReason') = 'generation-timeout'
                AND NOT EXISTS (
                    SELECT 1
                    FROM Nodes identity
                    WHERE identity.id = 'ARCHIVED_AGENT_IDENTITY:' || json_extract(memory.data, '$.properties.agentIdentity')
                      AND json_extract(identity.data, '$.properties.archivedAt') != ''
                )
          `),
          // Read first: the scan over all turns must not hold the write lock.
          ids = sqlite.prepare(`
              SELECT memory.id
              FROM Nodes memory
              WHERE json_extract(memory.data, '$.label') = 'AGENT_MEMORY'
                AND json_extract(memory.data, '$.properties.archivedReason') = 'generation-timeout'
          `).pluck().all(),
          restored = sqlite.transaction(() => ids.filter(id => restore.run(id).changes))().length;

    if (restored) {
        console.error(`[INFO] [MemoryService] miniSummary backfill: restored ${restored} turn(s) archived for failed summaries`);
    }

    return restored
}
