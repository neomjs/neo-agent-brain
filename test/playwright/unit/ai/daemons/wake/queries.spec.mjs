import {test, expect} from '@playwright/test';
import Database       from 'better-sqlite3';
import {
    getUnreadSunsetHandovers,
    markSunsetHandoversSummaryProcessed,
    writeSunsetFocusItemsReceipt
} from '../../../../../../ai/daemons/wake/queries.mjs';

test.describe('ai/daemons/wake/queries', () => {
    let db;

    test.beforeEach(() => {
        // We use an in-memory database for testing the pure query logic
        db = new Database(':memory:');
        db.exec(`
            CREATE TABLE Nodes (
                id TEXT PRIMARY KEY,
                data TEXT
            )
        `);
    });

    test.afterEach(() => {
        if (db) {
            try { db.close(); } catch (e) {}
        }
    });

    // A message node as the store writes it: `{id, label, properties}`, no `type`
    const SINCE    = '2026-11-14T12:00:00.000Z',
          handover = (id, properties = {}, label = 'MESSAGE') => ({id, label, properties: {
              sentAt: '2026-11-14T15:17:47.449Z', taggedConcepts: ['sunset-protocol-handover'], ...properties
          }}),
          insert   = node => db.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run(node.id, JSON.stringify(node)),
          read     = () => getUnreadSunsetHandovers(db, {sinceIso: SINCE});

    test.describe('getUnreadSunsetHandovers', () => {
        test('finds an unread handover in the shape the store writes', () => {
            insert(handover('MESSAGE:1', {taggedConcepts: ['sunset-protocol-handover', 'other-concept']}));

            expect(read().map(node => node.id)).toEqual(['MESSAGE:1']);
            expect(read()[0].label).toBe('MESSAGE');
        });

        test('leaves a handover sent before the bound: no rotation can act on it any more', () => {
            insert(handover('MESSAGE:old', {sentAt: '2026-06-20T03:31:45.548Z'}));
            insert(handover('MESSAGE:edge', {sentAt: SINCE}));

            expect(read().map(node => node.id)).toEqual(['MESSAGE:edge']);
        });

        test('ignores a read handover', () => {
            insert(handover('MESSAGE:1', {readAt: new Date().toISOString()}));

            expect(read()).toEqual([]);
        });

        test('ignores summary-processed handovers without marking recipient readAt', () => {
            insert(handover('MESSAGE:1', {handoverSummaryProcessedAt: new Date().toISOString(), readAt: null}));

            expect(read()).toEqual([]);
        });

        test('ignores a message without the taggedConcept', () => {
            insert(handover('MESSAGE:1', {taggedConcepts: ['some-other-concept']}));

            expect(read()).toEqual([]);
        });

        test('ignores a node that is not a message', () => {
            insert(handover('EPISODIC:1', {}, 'EPISODIC'));

            expect(read()).toEqual([]);
        });
    });

    test.describe('markSunsetHandoversSummaryProcessed', () => {
        test('receipt and completion preserve intervening recipient and other property writes', () => {
            const node = handover('MESSAGE:stale', {readAt: null, extra: 'before'});
            insert(node);
            const stale = read()[0];
            db.prepare("UPDATE Nodes SET data = json_set(data, '$.properties.readAt', ?, '$.properties.extra', ?) WHERE id = ?")
                .run('2026-11-06T00:00:00Z', 'after', node.id);

            writeSunsetFocusItemsReceipt(db, node.id, {named: 2, placed: 1});
            let stored = JSON.parse(db.prepare('SELECT data FROM Nodes WHERE id = ?').get(node.id).data);
            expect(stored.properties).toMatchObject({readAt: '2026-11-06T00:00:00Z', extra: 'after', focusItemsReceipt: {named: 2, placed: 1}});
            expect(read().map(item => item.id)).toEqual([node.id]);

            markSunsetHandoversSummaryProcessed(db, [stale]);
            stored = JSON.parse(db.prepare('SELECT data FROM Nodes WHERE id = ?').get(node.id).data);
            expect(stored.properties).toMatchObject({readAt: '2026-11-06T00:00:00Z', extra: 'after', focusItemsReceipt: {named: 2, placed: 1}});
            expect(stored.properties.handoverSummaryProcessedAt).toEqual(expect.any(String));
            expect(read()).toEqual([])
        });

        test('missing receipt remains pending after read; a historical read without a receipt stays excluded', () => {
            for (const id of ['MESSAGE:pending', 'MESSAGE:historical']) {
                insert(handover(id, {readAt: '2026-11-06T00:00:00Z'}));
            }
            writeSunsetFocusItemsReceipt(db, 'MESSAGE:pending', 'missing');
            const stored = JSON.parse(db.prepare('SELECT data FROM Nodes WHERE id = ?').get('MESSAGE:pending').data);
            expect(stored.properties.focusItemsReceipt).toBe('missing');
            expect(read().map(item => item.id)).toEqual(['MESSAGE:pending']);
            markSunsetHandoversSummaryProcessed(db, [stored]);
            expect(read()).toEqual([])
        });

        test('sets the summary-processed marker without consuming the inbox read state', () => {
            const node = handover('MESSAGE:1', {readAt: null});
            insert(node);

            markSunsetHandoversSummaryProcessed(db, [node]);

            const row         = db.prepare('SELECT data FROM Nodes WHERE id = ?').get('MESSAGE:1');
            const updatedNode = JSON.parse(row.data);

            expect(updatedNode.properties.handoverSummaryProcessedAt).toBeDefined();
            expect(new Date(updatedNode.properties.handoverSummaryProcessedAt).getTime()).not.toBeNaN();
            expect(updatedNode.properties.readAt).toBeNull();
        });
    });
});
