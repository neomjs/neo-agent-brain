/**
 * @summary SQLite query helpers for sunset-handover consumption by the orchestrator's summary scheduler.
 * @module ai/daemons/wake/queries
 */

/**
 * @summary Reads unread handovers and admitted receipt retries sent since a bound, until summary consumption
 * finishes. A recipient read does not discard a receipt whose mailbox publication is still pending.
 *
 * A message node is stored `{id, label, properties}`, so the label is what names it. The bound keeps out a
 * handover no rotation can still act on: an old one gets no receipt count and no defect-note.
 * @param {Object} db
 * @param {Object} options
 * @param {String} options.sinceIso Oldest `sentAt` a handover may carry.
 * @returns {Object[]}
 */
export function getUnreadSunsetHandovers(db, {sinceIso}) {
    const stmt = db.prepare(`
        SELECT id, data FROM Nodes
        WHERE json_extract(data, '$.label') = 'MESSAGE'
          AND json_extract(data, '$.properties.sentAt') >= ?
          AND (json_extract(data, '$.properties.readAt') IS NULL
               OR json_extract(data, '$.properties.focusItemsReceipt') IS NOT NULL)
          AND json_extract(data, '$.properties.handoverSummaryProcessedAt') IS NULL
          AND (json_extract(data, '$.properties.taggedConcepts') LIKE '%"sunset-protocol-handover"%'
               OR json_extract(data, '$.properties.taggedConcepts') LIKE '%::sunset-protocol-handover"%')
    `);
    const rows           = stmt.all(sinceIso);
    const unreadMessages = [];

    for (const row of rows) {
        let messageNode;
        try {
            messageNode = JSON.parse(row.data);
        } catch (err) {
            continue;
        }

        // Double check to avoid false positives from LIKE (accepts both bare and tenant-qualified tag forms)
        if (Array.isArray(messageNode.properties?.taggedConcepts) && messageNode.properties.taggedConcepts.some(
            tag => tag === 'sunset-protocol-handover' || (typeof tag === 'string' && tag.endsWith('::sunset-protocol-handover'))
        )) {
            unreadMessages.push(messageNode);
        }
    }
    return unreadMessages;
}

/**
 * @summary Records receipt admission without replacing concurrent message properties.
 * @param {Object} db
 * @param {String} id Message node id.
 * @param {{named: Number, placed: Number}|String} receipt Parsed counts or 'missing'.
 */
export function writeSunsetFocusItemsReceipt(db, id, receipt) {
    db.prepare("UPDATE Nodes SET data = json_set(data, '$.properties.focusItemsReceipt', json(?)) WHERE id = ?")
        .run(JSON.stringify(receipt), id);
}

/**
 * @summary Completes handover consumption while retaining intervening recipient and receipt writes.
 * @param {Object} db
 * @param {Object[]} nodes
 */
export function markSunsetHandoversSummaryProcessed(db, nodes) {
    if (nodes.length === 0) return;
    const stmt = db.prepare("UPDATE Nodes SET data = json_set(data, '$.properties.handoverSummaryProcessedAt', ?) WHERE id = ?");
    db.transaction(() => {
        for (const node of nodes) {
            node.properties ??= {};
            node.properties.handoverSummaryProcessedAt = new Date().toISOString();
            stmt.run(node.properties.handoverSummaryProcessedAt, node.id);
        }
    })();
}
