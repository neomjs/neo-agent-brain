import {test, expect} from '@playwright/test';
import Database       from 'better-sqlite3';
import {
    agentIdentitiesOf,
    agentLoginSetOf,
    identityLoginFieldsOf,
    isMemberIdentityNode,
    memberLoginsOf,
    participationByIdentity,
    readAgentIdentityNodes
} from '../../../../../ai/graph/agentIdentityParticipation.mjs';

/**
 * @summary The one participation read every plane-side reader shares: the AgentIdentity node rows `who_is_online`
 * reads, and the status each records.
 */
test.describe('ai/graph/agentIdentityParticipation', () => {
    let db;

    test.beforeEach(() => {
        db = new Database(':memory:');
        db.exec('CREATE TABLE Nodes (id TEXT PRIMARY KEY, data TEXT)')
    });

    test.afterEach(() => {
        try { db.close() } catch {}
    });

    test('readAgentIdentityNodes answers the AgentIdentity rows only, through the graph store\'s label index', () => {
        // the graph store's own index (ai/graph/storage/SQLite.mjs)
        db.exec(`CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'))`);

        const insert = db.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)');

        insert.run('@neo-gpt', JSON.stringify({id: '@neo-gpt', label: 'AgentIdentity', properties: {participationStatus: 'operator_benched'}}));
        insert.run('@neo-kimi-iris', JSON.stringify({id: '@neo-kimi-iris', label: 'AgentIdentity', properties: {}}));
        insert.run('msg_1', JSON.stringify({id: 'msg_1', label: 'MESSAGE', properties: {}}));

        const prepared = [],
              spy      = {prepare: sql => { prepared.push(sql); return db.prepare(sql) }};

        expect(readAgentIdentityNodes(spy).map(node => [node.id, node.properties.participationStatus ?? null])).toEqual([
            ['@neo-gpt', 'operator_benched'],
            ['@neo-kimi-iris', null]
        ]);

        // the readers ask this every poll: the exact SQL must search the index, never scan Nodes
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${prepared[0]}`).all().map(row => row.detail).join(' | ');

        expect(plan).toContain('USING INDEX idx_nodes_label');
        // and the same index rejects a row whose data does not parse, so the read never meets one
        expect(() => insert.run('@broken', '{"label": "AgentIdentity", ')).toThrow(/malformed JSON/)
    });

    test('a store that cannot answer, or no store at all, throws: a reader names it and never falls back to the roots', () => {
        expect(() => readAgentIdentityNodes(null)).toThrow('no graph store to read the identity nodes from');

        db.close();
        expect(() => readAgentIdentityNodes(db)).toThrow()
    });

    test('participationByIdentity keys the canonical identity, and a node that records no status is active', () => {
        expect([...participationByIdentity([
            {id: 'neo-gpt', properties: {participationStatus: 'operator_benched'}},
            {id: '@neo-kimi-iris', properties: {}}
        ])]).toEqual([['@neo-gpt', 'operator_benched'], ['@neo-kimi-iris', 'active']])
    });

    test('membership is the node\'s account type: agents are agents, members are agents and people, a node without one is neither', () => {
        const nodes = [
            {id: 'their-agent',       properties: {accountType: 'agent', formerLogins: ['@their-old-handle']}},
            {id: '@their-owner',      properties: {accountType: 'human', githubLogin: '@owner-login'}},
            {id: '@fixture-leftover', properties: {}}
        ];

        expect(nodes.map(isMemberIdentityNode)).toEqual([true, true, false]);
        expect(isMemberIdentityNode({id: '@sentinel', properties: {accountType: 'sentinel'}})).toBe(false);
        expect(agentIdentitiesOf(nodes)).toEqual(['@their-agent']);
        expect(memberLoginsOf(nodes)).toEqual(['their-agent', 'owner-login']);
        expect(memberLoginsOf(nodes, {formerLogins: true})).toEqual(['their-agent', 'their-old-handle', 'owner-login'])
    });

    test('identityLoginFieldsOf projects accountType, githubLogin, and non-blank formerLogins', () => {
        expect(identityLoginFieldsOf({
            id        : '@acme-alpha',
            properties: {accountType: 'agent', githubLogin: '@acme-alpha', formerLogins: ['@acme-old', '  ', null, 42]}
        })).toEqual({
            accountType : 'agent',
            githubLogin : '@acme-alpha',
            formerLogins: ['@acme-old']
        });

        expect(identityLoginFieldsOf({
            id        : '@acme-owner',
            properties: {accountType: '  human  ', githubLogin: 'acme-owner'}
        })).toEqual({
            accountType : 'human',
            githubLogin : 'acme-owner',
            formerLogins: []
        });

        expect(identityLoginFieldsOf({id: '@missing', properties: {accountType: '   '}})).toEqual({
            accountType : null,
            githubLogin : null,
            formerLogins: []
        });
        expect(identityLoginFieldsOf(null)).toEqual({
            accountType : null,
            githubLogin : null,
            formerLogins: []
        });
    });

    test('agentLoginSetOf resolves normalized agent logins and formerLogins from nodes and verbose presence rows only', () => {
        const nodes = [
            {id: '@acme-alpha', properties: {accountType: 'agent', githubLogin: ' @Acme-Alpha ', formerLogins: ['@Acme-Old', '']}},
            {id: '@acme-fallback', properties: {accountType: 'agent', githubLogin: null, formerLogins: ['acme-prev']}},
            {id: '@acme-owner', properties: {accountType: 'human', githubLogin: 'acme-owner', formerLogins: ['old-owner']}},
            {id: '@acme-sys', properties: {accountType: 'system', githubLogin: 'acme-sys'}},
            {id: '@acme-stub', properties: {githubLogin: 'acme-stub'}}
        ];

        expect([...agentLoginSetOf(nodes)].sort()).toEqual(['acme-alpha', 'acme-fallback', 'acme-old', 'acme-prev']);
        expect([...agentLoginSetOf(nodes, {formerLogins: false})].sort()).toEqual(['acme-alpha', 'acme-fallback']);

        const verboseRows = [
            {identity: '@acme-alpha', accountType: 'agent', githubLogin: '@Acme-Alpha', formerLogins: ['@Acme-Old']},
            {identity: '@acme-fallback', accountType: 'agent', githubLogin: null, formerLogins: []},
            {identity: '@acme-owner', accountType: 'human', githubLogin: 'acme-owner', formerLogins: []}
        ];

        expect([...agentLoginSetOf(verboseRows)].sort()).toEqual(['acme-alpha', 'acme-fallback', 'acme-old']);
        expect([...agentLoginSetOf(verboseRows, {formerLogins: false})].sort()).toEqual(['acme-alpha', 'acme-fallback']);
        expect([...agentLoginSetOf(null)]).toEqual([]);
    })
});
