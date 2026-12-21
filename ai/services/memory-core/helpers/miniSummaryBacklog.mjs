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
