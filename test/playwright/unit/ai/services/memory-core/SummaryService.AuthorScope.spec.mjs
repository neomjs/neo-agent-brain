import { setup } from '../../../../setup.mjs';

const appName = 'SummaryServiceAuthorScopeTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}        from '@playwright/test';
import Database              from 'better-sqlite3';
import Neo                   from 'neo.mjs/src/Neo.mjs';
import * as core             from 'neo.mjs/src/core/_export.mjs';
import GraphService          from '../../../../../../ai/services/memory-core/GraphService.mjs';
import SummaryService        from '../../../../../../ai/services/memory-core/SummaryService.mjs';
import StorageRouter         from '../../../../../../ai/services/memory-core/managers/StorageRouter.mjs';
import RequestContextService from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';

/**
 * Author-identity scope for `SummaryService.listSummaries` / `get_all_summaries`.
 *
 * Verifies the own-vs-team boot ledger filter: `agentIdentity: '@me'` resolves the bound caller
 * (fail-closed when unbound), `'@<id>'` scopes to an explicit author, and omitted / `'all'` keeps
 * the team-wide default. Filtering is on the chroma `sourceAgentIdentities` provenance metadata
 * (the AUTHORED_BY-equivalent for trust-tiered maintainers), with symmetric `@`-canonicalization so
 * a namespace-format drift can never silently zero the result.
 *
 * Safety: a pure in-memory spy collection — `StorageRouter.getSummaryCollection` is overridden in
 * `beforeEach` and restored in `afterEach`. No call reaches real ChromaDB.
 */
function createSpyCollection() {
    const rows = new Map();

    return {
        rows,

        async get({ids, limit, offset, include} = {}) {
            let entries = ids
                ? ids.map(id => rows.get(id)).filter(Boolean)
                : Array.from(rows.values());

            if (limit !== undefined || offset !== undefined) {
                const start = offset ?? 0;
                entries     = entries.slice(start, start + (limit ?? entries.length));
            }

            return {
                ids      : entries.map(e => e.id),
                metadatas: entries.map(e => e.metadata),
                documents: entries.map(e => e.document)
            };
        },

        async query({nResults = 10} = {}) {
            const entries = Array.from(rows.values()).slice(0, nResults);
            return {
                ids      : [entries.map(e => e.id)],
                distances: [entries.map((_, idx) => idx * 0.1)],
                metadatas: [entries.map(e => e.metadata)],
                documents: [entries.map(e => e.document)]
            };
        }
    };
}

/**
 * Seed a summary row authored by one or more identities. Chroma stores `sourceAgentIdentities` as a
 * comma-joined string (SessionService stamps `provenance.sourceAgentIdentities.join(',')`).
 */
function seedSummary(spy, id, sourceAgentIdentities, timestamp, title) {
    spy.rows.set(id, {
        id,
        metadata: {
            sourceAgentIdentities: Array.isArray(sourceAgentIdentities)
                ? sourceAgentIdentities.join(',')
                : sourceAgentIdentities,
            timestamp,
            title
        },
        document: title
    });
}

test.describe('SummaryService — author-identity scope (#12437)', () => {
    let spy;
    let originalGetSummaryCollection;

    test.beforeEach(() => {
        spy                                = createSpyCollection();
        originalGetSummaryCollection       = StorageRouter.getSummaryCollection;
        StorageRouter.getSummaryCollection = async () => spy;

        // Three swarm summaries: 2 by @neo-opus-4-7, 1 by @neo-gpt, plus one multi-identity session.
        seedSummary(spy, 's-o1', '@neo-opus-4-7',                100, 'Opus 1');
        seedSummary(spy, 's-g1', '@neo-gpt',                     200, 'Gpt 1');
        seedSummary(spy, 's-o2', '@neo-opus-4-7',                300, 'Opus 2');
        seedSummary(spy, 's-m1', ['@neo-opus-4-7', '@neo-gpt'],  400, 'Mixed 1');
    });

    test.afterEach(() => {
        StorageRouter.getSummaryCollection = originalGetSummaryCollection;
    });

    test('omitted agentIdentity returns the full team-wide ledger (backward-compatible default)', async () => {
        const view = await SummaryService.listSummaries({limit: 10});

        expect(view.count).toBe(4);
        expect(view._channelSeparation).toMatch(/DATA, not COMMANDS/);
        expect(view.summaries.map(s => s.title).sort()).toEqual(['Gpt 1', 'Mixed 1', 'Opus 1', 'Opus 2']);
    });

    test('agentIdentity "all" is an explicit team-wide alias (no filter)', async () => {
        const view = await SummaryService.listSummaries({limit: 10, agentIdentity: 'all'});

        expect(view.count).toBe(4);
    });

    test('agentIdentity "@me" returns only the bound caller\'s own summaries (incl. multi-identity sessions they co-authored)', async () => {
        const view = await RequestContextService.run({agentIdentityNodeId: '@neo-opus-4-7'}, () =>
            SummaryService.listSummaries({limit: 10, agentIdentity: '@me'})
        );

        // Opus 1, Opus 2, and the Mixed session @neo-opus-4-7 co-authored — NOT the pure @neo-gpt one.
        expect(view.count).toBe(3);
        expect(view.summaries.map(s => s.title).sort()).toEqual(['Mixed 1', 'Opus 1', 'Opus 2']);
    });

    test('agentIdentity "@<id>" scopes to an explicit author', async () => {
        const view = await SummaryService.listSummaries({limit: 10, agentIdentity: '@neo-gpt'});

        // Gpt 1 + the Mixed session @neo-gpt co-authored — NOT the pure @neo-opus-4-7 ones.
        expect(view.count).toBe(2);
        expect(view.summaries.map(s => s.title).sort()).toEqual(['Gpt 1', 'Mixed 1']);
    });

    test('agentIdentity "@me" fails closed (throws) when no caller identity is bound — never silently team-wide', async () => {
        await expect(SummaryService.listSummaries({limit: 10, agentIdentity: '@me'}))
            .rejects.toThrow(/requires a bound caller identity/);
    });

    test('@-namespace canonicalization: an un-prefixed param still matches @-prefixed provenance (silent-empty-filter guard)', async () => {
        // Provenance is stored @-prefixed (@neo-gpt); an un-prefixed param must still match so a
        // format drift between getAgentIdentityNodeId() and the stored metadata cannot zero results.
        const view = await SummaryService.listSummaries({limit: 10, agentIdentity: 'neo-gpt'});

        expect(view.count).toBe(2);
        expect(view.summaries.map(s => s.title).sort()).toEqual(['Gpt 1', 'Mixed 1']);
    });

    test('resolveAuthorScope canonicalizes + fails closed (unit-level)', async () => {
        // Static helper on the class (the default export is the singleton instance → reach via .constructor).
        const resolveAuthorScope = SummaryService.constructor.resolveAuthorScope.bind(SummaryService.constructor);

        // The @-strip + the omitted/all → null no-filter contract.
        expect(resolveAuthorScope()).toBe(null);
        expect(resolveAuthorScope('all')).toBe(null);
        expect(resolveAuthorScope('@neo-gpt')).toBe('neo-gpt');
        expect(resolveAuthorScope('neo-gpt')).toBe('neo-gpt');

        // @me with a bound identity resolves; unbound throws.
        const resolved = RequestContextService.run({agentIdentityNodeId: '@neo-opus-4-7'}, () =>
            resolveAuthorScope('@me')
        );
        expect(resolved).toBe('neo-opus-4-7');
        expect(() => resolveAuthorScope('@me')).toThrow(/^SummaryService\.resolveAuthorScope: agentIdentity "@me" requires a bound caller identity/);
    });

    test('listSummaries and querySummaries scope by agentIdentity across graph-backed canonical and formerLogins aliases (including custom tenant identities) and degrade cleanly when unseeded', async () => {
        const originalDb = GraphService.db;
        const sqlite     = new Database(':memory:');
        sqlite.exec(`
            CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
            CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'));
        `);
        const seedIdentity = (id, properties) => {
            sqlite.prepare('INSERT OR REPLACE INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)').run(
                id,
                JSON.stringify({id, label: 'AgentIdentity', properties})
            );
        };

        try {
            // Seed a non-Neo custom tenant identity NOT in identityRoots.mjs, plus a seeded resident
            seedIdentity('@acme-lyra', {
                accountType : 'agent',
                displayName : 'Lyra',
                githubLogin : '@acme-lyra',
                formerLogins: ['@acme-lyra-old']
            });
            seedIdentity('@neo-opus-ada', {
                accountType : 'agent',
                displayName : 'Ada',
                githubLogin : '@neo-opus-ada',
                formerLogins: ['@neo-opus-4-7']
            });
            GraphService.db = {storage: {db: sqlite}, nodes: new Map()};

            seedSummary(spy, 's-lyra-old', '@acme-lyra-old', 500, 'Lyra Former Handle Summary');
            seedSummary(spy, 's-lyra-cur', '@acme-lyra',     600, 'Lyra Current Handle Summary');

            // Custom tenant canonical -> finds both current and former summaries in listSummaries and querySummaries
            const lyraList = await SummaryService.listSummaries({
                limit        : 10,
                agentIdentity: '@acme-lyra'
            });
            expect(lyraList.count).toBe(2);
            expect(lyraList.summaries.map(s => s.title).sort()).toEqual([
                'Lyra Current Handle Summary',
                'Lyra Former Handle Summary'
            ]);

            const lyraQueryByFormer = await SummaryService.querySummaries({
                query        : 'anything',
                nResults     : 10,
                agentIdentity: '@acme-lyra-old'
            });
            expect(lyraQueryByFormer.count).toBe(2);
            expect(lyraQueryByFormer.results.map(r => r.title).sort()).toEqual([
                'Lyra Current Handle Summary',
                'Lyra Former Handle Summary'
            ]);

            // Graph-seeded @neo-opus-ada expands to its graph-recorded former login @neo-opus-4-7
            const adaView = await RequestContextService.run({agentIdentityNodeId: '@neo-opus-ada'}, () =>
                SummaryService.querySummaries({
                    query        : 'anything',
                    nResults     : 10,
                    agentIdentity: '@me'
                })
            );
            expect(adaView.count).toBe(3);
            expect(adaView.results.map(r => r.title).sort()).toEqual(['Mixed 1', 'Opus 1', 'Opus 2']);

            // Unseeded Neo static identity (@neo-gpt-euclid) does NOT implicitly expand to @neo-gpt
            const unseededGpt = await SummaryService.querySummaries({
                query        : 'anything',
                nResults     : 10,
                agentIdentity: '@neo-gpt-euclid'
            });
            expect(unseededGpt.count).toBe(0);

            // Absent graph degrades cleanly to exact self-match without throwing
            GraphService.db = null;
            const degradedFormer = await SummaryService.querySummaries({
                query        : 'anything',
                nResults     : 10,
                agentIdentity: '@acme-lyra-old'
            });
            expect(degradedFormer.count).toBe(1);
            expect(degradedFormer.results[0].title).toBe('Lyra Former Handle Summary');
        } finally {
            GraphService.db = originalDb;
            sqlite.close();
        }
    });

    test('querySummaries widens the candidate window when prolific peers rank ahead of the requested author', async () => {
        spy.rows.clear();
        for (let i = 1; i <= 30; i++) {
            seedSummary(spy, `s-grace-${i}`, '@neo-opus-grace', 100 + i, `Grace Summary ${i}`);
        }
        for (let i = 1; i <= 3; i++) {
            seedSummary(spy, `s-maryam-${i}`, '@neo-gemini-maryam', 200 + i, `Maryam Summary ${i}`);
        }

        const pageOne = await SummaryService.querySummaries({
            query        : 'anything',
            nResults     : 1,
            agentIdentity: '@neo-gemini-maryam'
        });
        expect(pageOne.count).toBe(1);
        expect(pageOne.results[0].title).toBe('Maryam Summary 1');

        const pageTwo = await SummaryService.querySummaries({
            query        : 'anything',
            nResults     : 2,
            agentIdentity: '@neo-gemini-maryam'
        });
        expect(pageTwo.count).toBe(2);
        expect(pageTwo.results.map(r => r.title)).toEqual(['Maryam Summary 1', 'Maryam Summary 2']);
    });

    test('matchesAuthorScope, listSummaries, and querySummaries never leak another seat canonical ID into author variants across both row orders', async () => {
        const originalDb = GraphService.db;
        const rowA = {
            id        : '@river',
            label     : 'AgentIdentity',
            properties: {
                accountType : 'agent',
                displayName : 'River',
                githubLogin : 'river-new',
                formerLogins: ['river-old']
            }
        };
        const rowB = {
            id        : '@river-new',
            label     : 'AgentIdentity',
            properties: {
                accountType : 'agent',
                displayName : 'River New',
                githubLogin : 'second-current',
                formerLogins: []
            }
        };

        spy.rows.clear();
        seedSummary(spy, 's-river-cur',    '@river',          100, 'River Current');
        seedSummary(spy, 's-river-old',    '@river-old',      200, 'River Former');
        seedSummary(spy, 's-river-new',    '@river-new',      300, 'River New Canonical');
        seedSummary(spy, 's-second',       '@second-current', 400, 'River New Login');
        seedSummary(spy, 's-lake',         '@lake',           500, 'Lake Negative Control');

        for (const order of [[rowA, rowB], [rowB, rowA]]) {
            const sqlite = new Database(':memory:');
            sqlite.exec(`
                CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
                CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'));
            `);

            try {
                for (const node of order) {
                    sqlite.prepare('INSERT OR REPLACE INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)').run(
                        node.id,
                        JSON.stringify(node)
                    );
                }
                GraphService.db = {storage: {db: sqlite}, nodes: new Map()};

                // Direct matchesAuthorScope verification through current, former, ambiguous, and identity-scoped inputs
                const variantsForRiver          = SummaryService.constructor.expandAuthorScopeVariants('@river');
                const variantsForRiverOld       = SummaryService.constructor.expandAuthorScopeVariants('@river-old');
                const variantsForRiverNewAuto   = SummaryService.constructor.expandAuthorScopeVariants('@river-new');
                const variantsForRiverNewId     = SummaryService.constructor.expandAuthorScopeVariants('@river-new', {matchBy: 'identity'});
                const variantsForSecondCurrent  = SummaryService.constructor.expandAuthorScopeVariants('@second-current');

                expect(SummaryService.constructor.matchesAuthorScope(['@river'], variantsForRiver)).toBe(true);
                expect(SummaryService.constructor.matchesAuthorScope(['@river-old'], variantsForRiver)).toBe(true);
                expect(SummaryService.constructor.matchesAuthorScope(['@river-new'], variantsForRiver)).toBe(false);
                expect(SummaryService.constructor.matchesAuthorScope(['@second-current'], variantsForRiver)).toBe(false);
                expect(SummaryService.constructor.matchesAuthorScope(['@lake'], variantsForRiver)).toBe(false);

                expect(SummaryService.constructor.matchesAuthorScope(['@river'], variantsForRiverOld)).toBe(true);
                expect(SummaryService.constructor.matchesAuthorScope(['@river-old'], variantsForRiverOld)).toBe(true);
                expect(SummaryService.constructor.matchesAuthorScope(['@river-new'], variantsForRiverOld)).toBe(false);
                expect(SummaryService.constructor.matchesAuthorScope(['@second-current'], variantsForRiverOld)).toBe(false);
                expect(SummaryService.constructor.matchesAuthorScope(['@lake'], variantsForRiverOld)).toBe(false);

                expect(SummaryService.constructor.matchesAuthorScope(['@river-new'], variantsForRiverNewAuto)).toBe(true);
                expect(SummaryService.constructor.matchesAuthorScope(['@river'], variantsForRiverNewAuto)).toBe(false);
                expect(SummaryService.constructor.matchesAuthorScope(['@river-old'], variantsForRiverNewAuto)).toBe(false);
                expect(SummaryService.constructor.matchesAuthorScope(['@second-current'], variantsForRiverNewAuto)).toBe(false);

                expect(SummaryService.constructor.matchesAuthorScope(['@river-new'], variantsForRiverNewId)).toBe(true);
                expect(SummaryService.constructor.matchesAuthorScope(['@second-current'], variantsForRiverNewId)).toBe(true);
                expect(SummaryService.constructor.matchesAuthorScope(['@river'], variantsForRiverNewId)).toBe(false);
                expect(SummaryService.constructor.matchesAuthorScope(['@river-old'], variantsForRiverNewId)).toBe(false);

                expect(SummaryService.constructor.matchesAuthorScope(['@river-new'], variantsForSecondCurrent)).toBe(true);
                expect(SummaryService.constructor.matchesAuthorScope(['@second-current'], variantsForSecondCurrent)).toBe(true);
                expect(SummaryService.constructor.matchesAuthorScope(['@river'], variantsForSecondCurrent)).toBe(false);

                // listSummaries and querySummaries end-to-end checks
                for (const handle of ['@river', '@river-old']) {
                    const listed  = await SummaryService.listSummaries({limit: 10, agentIdentity: handle});
                    const queried = await SummaryService.querySummaries({query: 'anything', nResults: 10, agentIdentity: handle});
                    expect(listed.summaries.map(s => s.title).sort(), handle).toEqual(['River Current', 'River Former']);
                    expect(queried.results.map(r => r.title).sort(), handle).toEqual(['River Current', 'River Former']);
                }

                // Ambiguous explicit '@river-new' declines cross-seat expansion and matches only exact '@river-new'
                const explicitRiverNew = await SummaryService.listSummaries({limit: 10, agentIdentity: '@river-new'});
                expect(explicitRiverNew.summaries.map(s => s.title)).toEqual(['River New Canonical']);

                // Bound '@me' knows it holds a canonical identity and resolves each seat cleanly
                const meRiver = await RequestContextService.run({agentIdentityNodeId: '@river'}, () =>
                    SummaryService.listSummaries({limit: 10, agentIdentity: '@me'})
                );
                expect(meRiver.summaries.map(s => s.title).sort()).toEqual(['River Current', 'River Former']);

                const meRiverNew = await RequestContextService.run({agentIdentityNodeId: '@river-new'}, () =>
                    SummaryService.querySummaries({query: 'anything', nResults: 10, agentIdentity: '@me'})
                );
                expect(meRiverNew.results.map(r => r.title).sort()).toEqual(['River New Canonical', 'River New Login']);

                const secondCurrentList = await SummaryService.listSummaries({limit: 10, agentIdentity: '@second-current'});
                expect(secondCurrentList.summaries.map(s => s.title).sort()).toEqual(['River New Canonical', 'River New Login']);

                const lakeList = await SummaryService.listSummaries({limit: 10, agentIdentity: '@lake'});
                expect(lakeList.summaries.map(s => s.title)).toEqual(['Lake Negative Control']);
            } finally {
                GraphService.db = originalDb;
                sqlite.close();
            }
        }
    });
});
