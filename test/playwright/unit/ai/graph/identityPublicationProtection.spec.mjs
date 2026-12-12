import {test, expect}        from '@playwright/test';
import Database              from 'better-sqlite3';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir}              from 'node:os';
import {join}                from 'node:path';
import {
    assertIdentityPublicationAbsent,
    IDENTITY_PUBLICATION_CENSUS_INDEXES,
    IDENTITY_PUBLICATION_CENSUS_INDEX_SQL,
    IDENTITY_PUBLICATION_NODE_CENSUS_SQL,
    isIdentityPublicationEdge,
    isIdentityPublicationNode,
    readIdentityPublicationCensus,
    readIdentityPublicationPreservation,
    runWithIdentityPublicationPreserved
} from '../../../../../ai/graph/identityPublicationProtection.mjs';
import {ensureIndexes} from '../../../../../ai/graph/storage/ensureIndexes.mjs';
import {FAMILY_RECORD_KIND_PREFIXES} from '../../../../../ai/services/shared/identityPublicationKeys.mjs';

let db;

/** @summary Builds a real cascading graph and logs every write for rollback observations. */
function schema(connection) {
    connection.exec(`PRAGMA foreign_keys = ON;
        CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL, audit_slot INTEGER);
        CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT NOT NULL REFERENCES Nodes(id) ON DELETE CASCADE,
            target TEXT NOT NULL REFERENCES Nodes(id) ON DELETE CASCADE, type TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE GraphLog (id INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT, operation TEXT);`);
    for (const table of ['Nodes', 'Edges']) {
        for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
            const row = operation === 'DELETE' ? 'OLD' : 'NEW';
            connection.exec(`CREATE TRIGGER ${table}_${operation} AFTER ${operation} ON ${table}
                BEGIN INSERT INTO GraphLog(entity_id, operation) VALUES (${row}.id, '${operation}'); END;`);
        }
    }
}
/** @summary Seeds raw fixture data, independent of ordinary production mutation guards. */
function node(id, label = 'ORDINARY', connection = db) {
    connection.prepare('INSERT INTO Nodes (id, user_id, data, audit_slot) VALUES (?, ?, ?, ?)')
        .run(id, 'fixture-owner', JSON.stringify({id, label, properties: {original: true}}), 7);
}
/** @summary Seeds protected and ordinary relations in the actual foreign-key schema. */
function edge(id, source, target, type = 'RELATED_TO', jsonTarget = target) {
    db.prepare('INSERT INTO Edges (id, user_id, source, target, type, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, 'fixture-owner', source, target, type, JSON.stringify({id, source, target: jsonTarget, type}));
}
/** @summary Captures physical columns and log bytes without the production preservation reader. */
const physical = () => Object.fromEntries(['Nodes', 'Edges', 'GraphLog'].map(table =>
    [table, db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()]));
/** @summary Requires the typed refusal and the rollback of all preceding ordinary effects. */
function refused(mutation) {
    const before = physical();
    expect(() => runWithIdentityPublicationPreserved(db, mutation))
        .toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_WRITE_PROTECTED'}));
    expect(physical()).toEqual(before);
    expect(db.pragma('foreign_key_check')).toEqual([]);
}

test.beforeEach(() => {
    db = new Database(':memory:');
    schema(db);
    node('founder', 'IDENTITY_FAMILY_FOUNDING');
    node('historical'); node('ordinary'); node('other');
    edge('history-link', 'founder', 'historical');
});
test.afterEach(() => db.close());

test('JavaScript and SQLite agree on typed IDs, ordinary REM slugs, and protected endpoints', () => {
    const legacy = 'identity-family-projection', invalidKind = 'identity-family-receiptish-ordinary';
    node(legacy, 'CLASS');
    node(invalidKind, 'CLASS');
    edge('rem-link', legacy, invalidKind);

    const known = FAMILY_RECORD_KIND_PREFIXES.map(prefix => prefix + 'malformed');
    for (const id of known) {
        node(id, 'CLASS');
        expect(isIdentityPublicationNode({id, label: 'CLASS'})).toBe(true);
    }

    edge('known-endpoint', known[0], invalidKind);
    edge('stored-json-endpoint', legacy, invalidKind, 'RELATED_TO', known[1]);
    expect(isIdentityPublicationEdge({source: known[0], target: invalidKind})).toBe(true);
    expect(isIdentityPublicationEdge({source: legacy, target: invalidKind})).toBe(false);
    expect(isIdentityPublicationNode({id: legacy, label: 'CLASS'})).toBe(false);
    expect(isIdentityPublicationNode({id: invalidKind, label: 'CLASS'})).toBe(false);
    expect(isIdentityPublicationNode({id: legacy, label: 'IDENTITY_FAMILY_RECEIPT'})).toBe(true);
    expect(isIdentityPublicationEdge({type: 'IDENTITY_FAMILY_DECLARES', source: legacy, target: invalidKind})).toBe(true);

    const census = readIdentityPublicationPreservation(db);
    expect(census.nodes).toEqual(new Set(['founder', ...known]));
    expect(census.edges).toEqual(new Set(['history-link', 'known-endpoint', 'stored-json-endpoint']));
    expect(census.endpoints.has(legacy)).toBe(true);
});

test('publication reads use sparse candidate indexes and reverse physical adjacency', () => {
    db.exec(`
        DELETE FROM Edges WHERE id = 'history-link';
        CREATE INDEX idx_edges_source ON Edges(source);
        CREATE INDEX idx_edges_target ON Edges(target);
    `);
    edge('ordinary-link', 'ordinary', 'other');
    db.exec(IDENTITY_PUBLICATION_CENSUS_INDEX_SQL);

    const plans  = [];
    const reader = {prepare(sql) {
        const statement = db.prepare(sql);
        const bindings  = sql.includes('?') ? ['founder', 'founder'] : [];
        plans.push(...db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...bindings).map(row => row.detail));
        return statement;
    }};
    const census = readIdentityPublicationCensus(reader);
    expect(census.hasEdges).toBe(false);
    expect(census.nodes.map(row => row.id)).toEqual(['founder']);
    expect(plans).toEqual(expect.arrayContaining([
        expect.stringContaining('USING INDEX idx_nodes_publication_census'),
        expect.stringContaining('USING INDEX idx_edges_publication_census'),
        expect.stringContaining('USING COVERING INDEX idx_edges_source'),
        expect.stringContaining('USING COVERING INDEX idx_edges_target')
    ]));

    const nodeSql   = `SELECT id, user_id, data FROM Nodes WHERE ${IDENTITY_PUBLICATION_NODE_CENSUS_SQL}`;
    const nodePlans = db.prepare('EXPLAIN QUERY PLAN ' + nodeSql).all().map(row => row.detail);
    expect(db.prepare(nodeSql).all().map(row => row.id)).toEqual(['founder']);
    expect(nodePlans).toEqual([expect.stringContaining('USING INDEX idx_nodes_publication_census')]);
});

test('ensureIndexes rebuilds only stale or missing census indexes and skips unchanged ones (#2151)', () => {
    const before = physical();

    expect(ensureIndexes(db, IDENTITY_PUBLICATION_CENSUS_INDEXES)).toEqual({
        rebuilt: ['idx_nodes_publication_census', 'idx_edges_publication_census']
    });
    const versionAfterInstall = db.pragma('schema_version', {simple: true});

    expect(ensureIndexes(db, IDENTITY_PUBLICATION_CENSUS_INDEXES)).toEqual({rebuilt: []});
    expect(db.pragma('schema_version', {simple: true})).toBe(versionAfterInstall);

    db.exec(`
        DROP INDEX idx_edges_publication_census;
        CREATE INDEX idx_edges_publication_census ON Edges(id) WHERE id LIKE 'identity-family-%';
    `);
    expect(ensureIndexes(db, IDENTITY_PUBLICATION_CENSUS_INDEXES)).toEqual({
        rebuilt: ['idx_edges_publication_census']
    });

    const installed = Object.fromEntries(
        db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%_publication_census'")
            .all()
            .map(row => [row.name, row.sql])
    );
    for (const {name, sql} of IDENTITY_PUBLICATION_CENSUS_INDEXES) {
        expect(installed[name]).toBe(sql);
    }
    expect(physical()).toEqual(before);
});

test('the indexed census retains new physical, JSON-only and malformed history', () => {
    db.exec(IDENTITY_PUBLICATION_CENSUS_INDEX_SQL);
    const observe = () => readIdentityPublicationCensus(db);
    expect(observe().hasEdges).toBe(true);
    db.prepare('DELETE FROM Edges WHERE id = ?').run('history-link');
    edge('ordinary-link', 'ordinary', 'other', 'RELATED_TO', 'historical');
    expect(observe().hasEdges).toBe(false);

    const edit = db.prepare('UPDATE Edges SET data = ? WHERE id = ?');
    for (const data of [
        {id: 'identity-family-receipt-malformed'},
        {type: 'IDENTITY_FAMILY_RELATION'},
        {source: 'founder'},
        {target: 'founder'},
        {target: 'identity-family-founding-orphan'}
    ]) {
        edit.run(JSON.stringify(data), 'ordinary-link');
        expect(observe().hasEdges).toBe(true);
    }
    edit.run('{bad JSON', 'ordinary-link');
    expect(observe().hasEdges).toBe(true);
    db.prepare('DELETE FROM Edges WHERE id = ?').run('ordinary-link');
    edge('reversed-physical', 'ordinary', 'founder', 'RELATED_TO', 'other');
    expect(observe().hasEdges).toBe(true);

    node('identity-family-membership-orphan');
    db.prepare("UPDATE Nodes SET data = ? WHERE id = 'historical'").run('{"id":"identity-family-founding-alias"}');
    db.prepare("UPDATE Nodes SET data = ? WHERE id = 'ordinary'").run('{"type":"IDENTITY_FAMILY_RECEIPT"}');
    db.prepare("UPDATE Nodes SET data = ? WHERE id = 'other'").run('{bad JSON');
    expect(observe().nodes.map(row => row.id).sort())
        .toEqual(['founder', 'historical', 'identity-family-membership-orphan', 'ordinary', 'other']);
});

test('ordinary changes commit under the owned transaction with a frozen classification-only context', () => {
    const history = db.prepare('SELECT * FROM Nodes WHERE id = ?').get('historical');
    const result  = runWithIdentityPublicationPreserved(db, context => {
        expect(db.inTransaction).toBe(true);
        expect(Object.isFrozen(context)).toBe(true);
        expect(Object.keys(context).sort()).toEqual(['isHistoricalEndpoint', 'isProtectedEdge', 'isProtectedNode']);
        expect(context.isProtectedNode('founder')).toBe(true);
        expect(context.isProtectedNode('ordinary')).toBe(false);
        expect(context.isProtectedEdge('history-link')).toBe(true);
        expect(context.isHistoricalEndpoint('historical')).toBe(true);
        expect(context.isHistoricalEndpoint('ordinary')).toBe(false);
        expect(() => {context.isProtectedNode = () => false;}).toThrow();
        db.prepare('UPDATE Nodes SET user_id = ? WHERE id = ?').run('new-owner', 'ordinary');
        return {changed: 1};
    });
    expect(result).toEqual({changed: 1});
    expect(db.inTransaction).toBe(false);
    expect(db.prepare('SELECT user_id FROM Nodes WHERE id = ?').get('ordinary').user_id).toBe('new-owner');
    expect(db.prepare('SELECT * FROM Nodes WHERE id = ?').get('historical')).toEqual(history);
});

test('late protected node corruption rolls back ordinary writes and their GraphLog entries', () => {
    refused(() => {
        db.prepare('UPDATE Nodes SET user_id = ? WHERE id = ?').run('new-owner', 'ordinary');
        db.prepare('UPDATE Nodes SET user_id = ? WHERE id = ?').run('forged-owner', 'founder');
    });
});

test('protected JSON bytes cannot change even when their parsed meaning is identical', () => {
    refused(() => db.prepare("UPDATE Nodes SET data = ' ' || data WHERE id = ?").run('founder'));
});

test('all physical columns are preserved, including columns beyond the current graph DTO', () => {
    refused(() => db.prepare('UPDATE Nodes SET audit_slot = 8 WHERE id = ?').run('founder'));
});

for (const column of ['data', 'user_id']) {
    test('different raw TEXT bytes cannot hide behind the same decoded string in ' + column, () => {
        const original = column === 'data'
            ? JSON.stringify({id: 'founder', label: 'IDENTITY_FAMILY_FOUNDING', properties: {text: String.fromCodePoint(0xfffd)}})
            : String.fromCodePoint(0xfffd);
        db.prepare('UPDATE Nodes SET ' + column + ' = ? WHERE id = ?').run(original, 'founder');
        const bytes = Buffer.from(original).toString('hex');
        refused(() => db.prepare('UPDATE Nodes SET ' + column + ' = CAST(? AS TEXT) WHERE id = ?')
            .run(Buffer.from(bytes.replace('efbfbd', '80'), 'hex'), 'founder'));
        expect(db.prepare('SELECT hex(CAST(' + column + ' AS BLOB)) AS bytes FROM Nodes WHERE id = ?').get('founder').bytes)
            .toBe(bytes.toUpperCase());
    });
}

test('distinct SQLite integers cannot hide behind the same JavaScript number', () => {
    db.prepare('UPDATE Nodes SET audit_slot = ? WHERE id = ?').run(9007199254740992n, 'founder');
    refused(() => db.prepare('UPDATE Nodes SET audit_slot = ? WHERE id = ?').run(9007199254740993n, 'founder'));
    expect(db.prepare('SELECT CAST(audit_slot AS TEXT) AS value FROM Nodes WHERE id = ?').get('founder').value)
        .toBe('9007199254740992');
});

test('a non-object protected payload refuses before the callback', () => {
    db.prepare('UPDATE Edges SET data = ? WHERE id = ?').run('[]', 'history-link');
    let calls = 0;
    refused(() => {calls++;});
    expect(calls).toBe(0);
});

test('relabeling a protected node cannot remove it from the after-census', () => {
    refused(() => db.prepare("UPDATE Nodes SET data = json_set(data, '$.label', 'ORDINARY') WHERE id = ?").run('founder'));
});

test('a protected edge cannot change its physical endpoint or user column', () => {
    for (const sql of ["UPDATE Edges SET target = 'other' WHERE id = 'history-link'",
        "UPDATE Edges SET user_id = 'forged' WHERE id = 'history-link'"]) {
        refused(() => db.exec(sql));
    }
});

test('deleting a historical endpoint cannot cascade protected edges away', () => {
    refused(() => {
        db.prepare('DELETE FROM Nodes WHERE id = ?').run('ordinary');
        db.prepare('DELETE FROM Nodes WHERE id = ?').run('historical');
    });
});

test('historical endpoint bytes are preserved even when no protected record itself changes', () => {
    refused(() => db.prepare('UPDATE Nodes SET user_id = ? WHERE id = ?').run('changed', 'historical'));
});

test('a mixed ordinary migration cannot manufacture a new protected node', () => {
    refused(() => {
        node('permitted-new');
        node('identity-family-episode-new', 'ORDINARY');
    });
});

test('a new protected relation is found even between previously ordinary endpoints', () => {
    refused(() => edge('new-protected', 'ordinary', 'other', 'IDENTITY_FAMILY_DECLARATION'));
});

test('ordinary callback failure rolls back effects and retains the original error', () => {
    const error = new Error('fixture callback failure'), before = physical();
    expect(() => runWithIdentityPublicationPreserved(db, () => {
        node('before-error');
        throw error;
    })).toThrow(error);
    expect(physical()).toEqual(before);
});

test('an outer transaction refuses before invoking the callback', () => {
    let calls = 0;
    db.transaction(() => {
        expect(() => runWithIdentityPublicationPreserved(db, () => {calls++;}))
            .toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_WRITE_PROTECTED'}));
    }).immediate();
    expect(calls).toBe(0);
});

test('an async callback refuses before its synchronous prefix can write', () => {
    let calls = 0;
    refused(async () => {calls++; node('async-prefix');});
    expect(calls).toBe(0);
});

test('a thenable callback result refuses and rolls back its synchronous effects', () => {
    refused(() => {
        node('before-thenable');
        return {then() {throw new Error('must not call then');}};
    });
});

test('JSON endpoint aliases are retained in addition to physical foreign-key endpoints', () => {
    node('json-history');
    edge('dual-reference', 'founder', 'historical', 'RELATED_TO', 'json-history');
    refused(context => {
        expect(context.isHistoricalEndpoint('json-history')).toBe(true);
        db.prepare('DELETE FROM Nodes WHERE id = ?').run('json-history');
    });
});

test('an incomplete historical endpoint census refuses before the callback', () => {
    edge('dangling-json-reference', 'founder', 'historical', 'RELATED_TO', 'missing-json-history');
    let calls = 0;
    refused(() => {calls++;});
    expect(calls).toBe(0);
});


test.describe('fixed publication-absence policy', () => {
    test.beforeEach(() => { db.close(); db = new Database(':memory:'); });

    /** @summary Runs the read-only absence check under its caller's physical transaction. */
    const assertAbsent = () => db.transaction(() => assertIdentityPublicationAbsent(db)).immediate();

    test('requires an active physical transaction and accepts a fresh target without creating tables', () => {
        expect(() => assertIdentityPublicationAbsent(db))
            .toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_TRANSACTION_REQUIRED'}));
        const before = db.prepare('SELECT * FROM sqlite_master').all();
        expect(assertAbsent).not.toThrow();
        expect(db.prepare('SELECT * FROM sqlite_master').all()).toEqual(before);
    });

    test('an ordinary complete graph remains unchanged', () => {
        schema(db); node('a'); node('b'); edge('ordinary', 'a', 'b');
        const before = physical();
        expect(assertAbsent).not.toThrow();
        expect(physical()).toEqual(before);
    });

    for (const kind of ['node', 'edge', 'fence']) {
        test('refuses ' + kind + ' publication state without changing graph bytes', () => {
            schema(db); node('a'); node('b');
            if (kind === 'node') node('identity-family-receipt-history');
            if (kind === 'edge') edge('protected', 'a', 'b', 'IDENTITY_FAMILY_DECLARES');
            if (kind === 'fence') db.exec('CREATE TABLE IdentityPublicationFence (data TEXT)');
            const before = physical();
            expect(assertAbsent).toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_RECOVERY_REQUIRED'}));
            expect(physical()).toEqual(before);
        });
    }

    test('a fence without either graph table still requires recovery', () => {
        db.exec('CREATE TABLE IdentityPublicationFence (data TEXT)');
        expect(assertAbsent).toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_RECOVERY_REQUIRED'}));
    });

    test('SQLite case-insensitive graph names cannot hide protected history', () => {
        db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL, audit_slot INTEGER);
            CREATE TABLE edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT);`);
        node('identity-family-receipt-history');
        expect(assertAbsent).toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_RECOVERY_REQUIRED'}));
    });

    test('SQLite case-insensitive fence names cannot appear absent', () => {
        db.exec('CREATE TABLE identitypublicationfence (data TEXT)');
        expect(assertAbsent).toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_RECOVERY_REQUIRED'}));
    });

    test('partial schemas and graph names occupied by views are unavailable', () => {
        db.exec('CREATE TABLE Nodes (id TEXT, data TEXT)');
        expect(assertAbsent).toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_STATE_UNAVAILABLE'}));
        db.exec('DROP TABLE Nodes; CREATE VIEW Nodes AS SELECT 1 AS id; CREATE VIEW Edges AS SELECT 1 AS id;');
        expect(assertAbsent).toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_STATE_UNAVAILABLE'}));
    });

    test('malformed and non-object node or edge payloads cannot prove absence', () => {
        schema(db); node('a'); node('b'); edge('ordinary', 'a', 'b');
        for (const [table, id] of [['Nodes', 'a'], ['Edges', 'ordinary']]) {
            const original = db.prepare('SELECT data FROM ' + table + ' WHERE id = ?').get(id).data;
            for (const data of ['{invalid', 'null', '[]', '"opaque"', '0']) {
                db.prepare('UPDATE ' + table + ' SET data = ? WHERE id = ?').run(data, id);
                const before = physical();
                expect(assertAbsent).toThrow(expect.objectContaining({code: 'IDENTITY_PUBLICATION_STATE_UNAVAILABLE'}));
                expect(physical()).toEqual(before);
                db.prepare('UPDATE ' + table + ' SET data = ? WHERE id = ?').run(original, id);
            }
        }
    });
});

test('the immediate transaction excludes a competing WAL writer before the first census', () => {
    const directory = mkdtempSync(join(tmpdir(), 'neo-publication-preservation-'));
    const file      = join(directory, 'graph.sqlite'), owner = new Database(file), peer = new Database(file, {timeout: 1});
    try {
        owner.pragma('journal_mode = WAL');
        schema(owner); node('ordinary', 'ORDINARY', owner);
        const prepare   = owner.prepare.bind(owner);
        let   inspected = false;
        owner.prepare = sql => {
            if (!inspected && /^SELECT/.test(sql)) {
                inspected = true;
                expect(() => peer.prepare("UPDATE Nodes SET user_id = 'peer' WHERE id = 'ordinary'").run())
                    .toThrow('database is locked');
            }
            return prepare(sql);
        };
        try {
            runWithIdentityPublicationPreserved(owner, () => owner.prepare("UPDATE Nodes SET user_id = 'owner' WHERE id = 'ordinary'").run());
        } finally {owner.prepare = prepare;}
        expect(inspected).toBe(true);
        expect(peer.prepare('SELECT user_id FROM Nodes WHERE id = ?').get('ordinary').user_id).toBe('owner');
    } finally {
        peer.close(); owner.close(); rmSync(directory, {recursive: true, force: true});
    }
});
