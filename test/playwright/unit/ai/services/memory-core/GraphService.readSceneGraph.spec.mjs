import { setup } from '../../../../setup.mjs';

const appName = 'GraphServiceReadSceneGraphTest';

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

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import                                    'neo.mjs/src/manager/Instance.mjs';
import SQLite                        from '../../../../../../ai/graph/storage/SQLite.mjs';
import fs                            from 'fs-extra';
import os                            from 'node:os';
import v8                            from 'node:v8';
import vm                            from 'node:vm';
import path                          from 'path';
import Ajv                           from 'ajv';
import * as yaml                     from 'js-yaml';
import {createFleetGraphSceneSource} from '../../../../../../ai/services/fleet/fleetGraphSceneSource.mjs';
import {toSceneColumns}              from '../../../../../../ai/services/memory-core/helpers/sceneColumns.mjs';

/**
 * `GraphService.readSceneGraph` over a real SQLite store: the SQL RLS clause and the `isRlsVisible` recheck
 * decide what a requester sees, and the scene holds all of it, in columnar form.
 */

const
    node = (id, properties = {}) => ({id, label: properties.kind ?? 'ISSUE', properties: {name: `name ${id}`, ...properties}}),
    edge = (id, source, target, type = 'REL', properties = {}) => ({id, source, target, type, properties: {weight: 1, ...properties}});

/**
 * @summary Read the columnar answer back as rows, so an assertion names ids rather than indices.
 * @param {Object} answer
 * @returns {{nodes: String[], edges: String[]}}
 */
function rowsOf(answer) {
    const
        {ids} = answer.nodes,
        edges = [];

    for (let index = 0; index < answer.edges.length; index += 3) {
        edges.push(`${ids[answer.edges[index]]} -${answer.types[answer.edges[index + 2]]}-> ${ids[answer.edges[index + 1]]}`)
    }

    return {nodes: ids, edges}
}

test.describe('GraphService.readSceneGraph — the whole graph one viewer may see', () => {
    let GraphService, originalDb, storage, dbPath, requester;

    test.beforeAll(async () => {
        GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        await GraphService.ready();
        dbPath       = path.join(os.tmpdir(), `graph-scene-${globalThis.crypto.randomUUID()}.sqlite`);
        storage      = Neo.create(SQLite, {dbPath});

        // Neo.create already runs initAsync: a second call races it, and the loser's service import lands
        // after the stub below, which is how a CI worker read this graph as nobody
        await storage.ready();

        storage.RequestContextService = {getUserId: () => requester};

        storage.addNodes([
            node('shared-a'),
            node('shared-b', {kind: 'CONCEPT'}),
            node('own-x',   {userId: 'tenant-x'}),
            node('other-y', {userId: 'tenant-y'}),
            node('team-t',  {userId: 'tenant-y', visibility: 'team'}),
            node('lonely')
        ]);
        storage.addEdges([
            edge('e1', 'shared-a', 'shared-b'),
            edge('e2', 'shared-a', 'shared-b'),                                  // a parallel edge of one type
            edge('e3', 'shared-a', 'own-x', 'REL', {userId: 'tenant-x'}),
            edge('e4', 'shared-a', 'other-y'),                                   // its endpoint is tenant-y's
            edge('e5', 'shared-b', 'team-t', 'PRIVATE', {userId: 'tenant-y'}),  // a private edge between visible nodes
            edge('e6', 'shared-b', 'team-t', 'GUIDES', {visibility: 'team'})
        ])
    });

    test.beforeEach(() => {
        originalDb      = GraphService.db;
        GraphService.db = {storage};
        requester       = '@tenant-x'
    });

    test.afterEach(() => {
        GraphService.db = originalDb
    });

    test.afterAll(() => {
        if (storage.db?.open) {
            storage.db.close()
        }

        for (const suffix of ['', '-wal', '-shm']) {
            fs.removeSync(dbPath + suffix)
        }
    });

    test('RLS on nodes and edges: an unseen node leaves with its edges, a private edge between visible nodes is absent, and neither is a cut', async () => {
        const answer = await GraphService.readSceneGraph();

        expect(rowsOf(answer)).toEqual({
            nodes: ['lonely', 'own-x', 'shared-a', 'shared-b', 'team-t'],
            edges: ['shared-a -REL-> own-x', 'shared-a -REL-> shared-b', 'shared-b -GUIDES-> team-t']
        });
        expect(answer.counts, 'the node with no visible relation is in the scene, and counted').toEqual({nodes: 5, edges: 3, unlinked: 1});
        expect(answer.truncated).toEqual({nodes: false, edges: false});
        expect(answer.nodes.labels).toEqual(['name lonely', 'name own-x', 'name shared-a', 'name shared-b', 'name team-t']);
        expect(answer.kinds[answer.nodes.kinds[3]]).toBe('CONCEPT');
        expect(JSON.stringify(answer), 'display fields only: no owner, no property bag').not.toMatch(/tenant-|properties|weight/)
    });

    test('another requester sees its own graph through the same read', async () => {
        requester = 'tenant-y';

        expect(rowsOf(await GraphService.readSceneGraph())).toEqual({
            nodes: ['lonely', 'other-y', 'shared-a', 'shared-b', 'team-t'],
            edges: ['shared-a -REL-> other-y', 'shared-a -REL-> shared-b', 'shared-b -GUIDES-> team-t', 'shared-b -PRIVATE-> team-t']
        })
    });

    test('a node budget keeps the best-connected nodes and the edges among them, and says truncated', async () => {
        const answer = await GraphService.readSceneGraph({maxNodes: 2});

        expect(rowsOf(answer), 'the unlinked node goes first').toEqual({nodes: ['shared-a', 'shared-b'], edges: ['shared-a -REL-> shared-b']});
        expect(answer.budget).toEqual({maxNodes: 2, maxEdges: 500000});
        expect(answer.truncated).toEqual({nodes: true, edges: true})
    });

    test('an edge budget keeps the best-connected structural edges first and leaves the nodes whole', async () => {
        const answer = await GraphService.readSceneGraph({maxEdges: 1});

        expect(rowsOf(answer).edges).toEqual(['shared-a -REL-> shared-b']);
        expect(answer.counts, 'unlinked counts the answer: the nodes no answered edge names').toEqual({nodes: 5, edges: 1, unlinked: 3});
        expect(answer.truncated).toEqual({nodes: false, edges: true})
    });

    test.describe('reads that run at the same time (#2547)', () => {
        let failNext, passes;

        test.beforeEach(() => {
            const {prepare} = Object.getPrototypeOf(storage.db);

            failNext = false;
            passes   = [];

            // a pass over a table prepares its page statement once
            storage.db.prepare = function(sql) {
                if (failNext) {
                    failNext = false;
                    throw new Error('disk I/O error')
                }

                passes.push(sql.match(/FROM (\w+)/)[1]);
                return prepare.call(this, sql)
            }
        });

        test.afterEach(() => {
            delete storage.db.prepare
        });

        test('four calls of one viewer share one pass and one answer, and the next call reads again', async () => {
            const answers = await Promise.all(Array.from({length: 4}, () => GraphService.readSceneGraph()));

            expect(passes).toEqual(['Nodes', 'Edges']);
            expect(new Set(answers).size).toBe(1);
            expect(answers[0].counts).toEqual({nodes: 5, edges: 3, unlinked: 1});

            expect(await GraphService.readSceneGraph()).not.toBe(answers[0]);
            expect(passes, 'no answer outlives its read').toEqual(['Nodes', 'Edges', 'Nodes', 'Edges'])
        });

        test('two viewers never share an answer, and neither do two budgets: each read waits for the one before it', async () => {
            const
                ofX   = GraphService.readSceneGraph(),
                small = GraphService.readSceneGraph({maxNodes: 2});

            requester = '@tenant-y';

            const
                ofY     = GraphService.readSceneGraph(),
                answers = await Promise.all([ofX, small, ofY]);

            expect(answers.map(answer => answer.nodes.ids.length)).toEqual([5, 2, 5]);
            expect(answers[0].nodes.ids).toContain('own-x');
            expect(answers[0].nodes.ids).not.toContain('other-y');
            expect(answers[2].nodes.ids).toContain('other-y');
            expect(answers[2].nodes.ids).not.toContain('own-x');
            expect(passes, 'one read ends before the next one starts').toEqual(['Nodes', 'Edges', 'Nodes', 'Edges', 'Nodes', 'Edges'])
        });

        test('a finished scene is free as soon as its caller lets go of it, while other reads still wait', async () => {
            v8.setFlagsFromString('--expose-gc');

            const
                gc    = vm.runInNewContext('gc'),
                build = GraphService.buildSceneGraph;

            let release;

            // the second read stays open until the test has looked
            GraphService.buildSceneGraph = async function(budget, ...args) {
                budget.maxNodes === 2 && await new Promise(resolve => release = resolve);
                return build.call(this, budget, ...args)
            };

            try {
                const
                    first  = GraphService.readSceneGraph().then(answer => new WeakRef(answer)),
                    others = [GraphService.readSceneGraph({maxNodes: 2}), GraphService.readSceneGraph({maxNodes: 3})],
                    scene  = await first;

                await new Promise(resolve => setTimeout(resolve, 10));
                gc();

                expect(scene.deref(), 'nobody holds the first scene').toBeUndefined();

                release();
                expect((await Promise.all(others)).map(answer => answer.nodes.ids.length)).toEqual([2, 3])
            } finally {
                delete GraphService.buildSceneGraph
            }
        });

        test('a failed read fails for its own callers: the waiting viewer is served and the next call reads again', async () => {
            failNext = true;

            const pair = [GraphService.readSceneGraph(), GraphService.readSceneGraph()];

            requester = '@tenant-y';

            const settled = await Promise.allSettled([...pair, GraphService.readSceneGraph()]);

            expect(settled.map(({status}) => status)).toEqual(['rejected', 'rejected', 'fulfilled']);
            expect(settled[1].reason.message).toBe('disk I/O error');
            expect(settled[2].value.counts.nodes).toBe(5);

            requester = '@tenant-x';
            expect((await GraphService.readSceneGraph()).counts.nodes).toBe(5)
        })
    });

    test('without the durable store the read refuses rather than answer the node cache as the graph', async () => {
        GraphService.db = {nodes: {items: []}};

        await expect(GraphService.readSceneGraph()).rejects.toThrow(/needs the SQLite store/)
    });
});

test.describe('GraphService.readSceneGraph — paged across a large graph', () => {
    test.beforeAll(async () => {
        const GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        await GraphService.ready();
    });

    test('the Fleet wire preserves two-origin attribution, unknown lists and RLS through projection', async () => {
        const
            GraphService                  = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
            {default: FleetControlBridge} = await import('../../../../../../ai/services/fleet/FleetControlBridge.mjs'),
            originalDb                    = GraphService.db,
            dbPath                        = path.join(os.tmpdir(), `graph-actors-${globalThis.crypto.randomUUID()}.sqlite`),
            storage                       = Neo.create(SQLite, {dbPath});

        try {
            await storage.ready();
            storage.RequestContextService = {getUserId: () => 'tenant-x'};
            storage.addNodes([
                node('neomjs/neo#issue-1', {author: 'alice', assignees: []}),
                node('neomjs/brain#issue-1', {author: '@bob', assignees: ['bob', '@carol']}),
                node('neomjs/neo#pr-2', {kind: 'PULL_REQUEST'}),
                node('private-3', {userId: 'tenant-y', author: 'hidden-actor', assignees: ['hidden-assignee']}),
                node('memory-1', {kind: 'AGENT_MEMORY', agentIdentity: '@alice', author: 'wrong-kind-author'}),
                node('concept-1', {kind: 'CONCEPT', author: 'wrong-kind-concept'})
            ]);
            storage.addEdges([
                edge('origins', 'neomjs/neo#issue-1', 'neomjs/brain#issue-1'),
                edge('hidden', 'private-3', 'neomjs/neo#issue-1')
            ]);
            GraphService.db = {storage};
            const wire = await GraphService.readSceneGraph();
            expect([...wire.actors].sort()).toEqual(['@alice', '@bob', '@carol']);
            const specification = yaml.load(await fs.readFile(path.resolve('ai/mcp/server/memory-core/openapi.yaml'), 'utf8'));
            const validate      = new Ajv({strict: false}).compile(specification.paths['/graph/scene'].post.responses['200'].content['application/json'].schema);
            expect(validate(wire), JSON.stringify(validate.errors)).toBe(true);
            expect(validate({...wire, nodes: {...wire.nodes, assignedTo: [[-1]]}})).toBe(false);
            const source = createFleetGraphSceneSource({
                getGraphScene   : () => GraphService.readSceneGraph(),
                getComputedRoute: async () => ({status: 'available', route: {route: {items: [{id: 'neomjs/brain#issue-1'}]}}})
            });
            const read = await FleetControlBridge.fleetGraphScene.call({graphSceneSource: source});
            const byId = new Map(read.scene.nodes.map(row => [row.id, row]));
            expect(byId.get('neomjs/neo#issue-1')).toMatchObject({authoredBy: '@alice', assignedTo: []});
            expect(byId.get('neomjs/brain#issue-1')).toMatchObject({authoredBy: '@bob', assignedTo: ['@bob', '@carol']});
            expect(byId.get('neomjs/neo#pr-2')).toMatchObject({authoredBy: null, assignedTo: null});
            expect(byId.get('neomjs/neo#memory-1')).toMatchObject({memoryOf: '@alice'});
            expect(byId.get('neomjs/neo#concept-1')).not.toHaveProperty('authoredBy');
            expect(JSON.stringify(read)).not.toMatch(/hidden-|private-3|wrong-kind/);
            expect(read.scene.edges).toEqual([{from: 'neomjs/neo#issue-1', to: 'neomjs/brain#issue-1', type: 'REL'}]);
            expect(read.scene.route).toEqual(['neomjs/brain#issue-1']);
            expect((await source.readGraphScene()).snapshotId).toBe(read.snapshotId);
            const bounded = await GraphService.readSceneGraph({maxNodes: 1});
            expect(bounded.nodes.ids).toEqual(['neomjs/brain#issue-1']);
            expect([...bounded.actors].sort()).toEqual(['@bob', '@carol']);
            storage.addNodes([node('neomjs/neo#issue-1', {author: 'dana', assignees: []})]);
            const changed = await source.readGraphScene();
            expect(changed.snapshotId).not.toBe(read.snapshotId);
            expect(changed.scene.nodes.find(row => row.id === 'neomjs/brain#issue-1').authoredBy).toBe('@bob');
        } finally {
            GraphService.db = originalDb;
            if (storage.db?.open) storage.db.close();
            for (const suffix of ['', '-wal', '-shm']) fs.removeSync(dbPath + suffix);
        }
    });

    test('the geometry columns align with the ids, read each kind\'s named field, and a hidden node contributes nothing', async () => {
        const
            GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
            originalDb   = GraphService.db,
            dbPath       = path.join(os.tmpdir(), `graph-geometry-${globalThis.crypto.randomUUID()}.sqlite`),
            storage      = Neo.create(SQLite, {dbPath});

        try {
            await storage.ready();
            storage.RequestContextService = {getUserId: () => 'tenant-x'};
            const assertedAt = new Date().toISOString();

            storage.addNodes([
                node('issue-1',   {gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.8, updatedAt: '2026-09-28T10:00:00.000Z'}),
                node('issue-2'),
                node('issue-3',   {updatedAt: 'not a time'}),
                node('file-1',    {kind: 'FILE', mtimeMs: 1790590000000.625}),
                node('memory-1',  {kind: 'AGENT_MEMORY', timestamp: '2026-09-28T09:00:00Z', gravity_well: 'yes', gravity_well_asserted_at: assertedAt}),
                node('concept-1', {kind: 'CONCEPT', gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.5, updatedAt: '2026-09-28T08:00:00Z'}),
                node('private-1', {userId: 'tenant-y', gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.99, updatedAt: '2026-09-28T11:00:00Z'})
            ]);
            GraphService.db = {storage};

            const
                wire = await GraphService.readSceneGraph(),
                row  = id => ['gravityWell', 'strategicWeight', 'lastActivityAt'].map(column => wire.nodes[column][wire.nodes.ids.indexOf(id)]);

            expect(Object.keys(wire.activitySources)).toEqual(Object.keys(GraphService.sceneActivitySources));
            expect(wire.activitySources.ISSUE, 'no source records its capture time, so its freshness is stated unknown').toEqual({field: 'updatedAt', sourceCapturedAt: null});
            expect(wire.activitySources.FILE).toEqual({field: 'mtimeMs', sourceCapturedAt: null});
            expect(wire.nodes.ids).toEqual(['concept-1', 'file-1', 'issue-1', 'issue-2', 'issue-3', 'memory-1']);
            expect(row('issue-1')).toEqual([1, 0.8, Date.parse('2026-09-28T10:00:00.000Z')]);
            expect(row('issue-2'), 'a mapped kind without its field').toEqual([0, null, null]);
            expect(row('issue-3'), 'an unreadable field').toEqual([0, null, null]);
            expect(row('file-1'), 'a file mtime, in whole ms').toEqual([0, null, 1790590000001]);
            expect(row('memory-1'), 'only a boolean anchor is a well').toEqual([0, null, Date.parse('2026-09-28T09:00:00Z')]);
            expect(row('concept-1'), 'a kind without a source reads null, whatever fields it carries').toEqual([1, 0.5, null]);
            expect(JSON.stringify(wire), 'the hidden node leaves no trace').not.toMatch(/private-1|0\.99|gravity_well_asserted_at/);

            const
                specification = yaml.load(await fs.readFile(path.resolve('ai/mcp/server/memory-core/openapi.yaml'), 'utf8')),
                validate      = new Ajv({strict: false}).compile(specification.paths['/graph/scene'].post.responses['200'].content['application/json'].schema);

            expect(validate(wire), JSON.stringify(validate.errors)).toBe(true);
            expect(validate({...wire, nodes: {...wire.nodes, gravityWell: wire.nodes.gravityWell.map(() => 2)}})).toBe(false)
        } finally {
            GraphService.db = originalDb;
            if (storage.db?.open) storage.db.close();
            for (const suffix of ['', '-wal', '-shm']) fs.removeSync(dbPath + suffix);
        }
    });

    test('the state column codes each issue, PR and discussion by its stored state, and -1 for every other kind', async () => {
        const
            GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
            originalDb   = GraphService.db,
            dbPath       = path.join(os.tmpdir(), `graph-state-${globalThis.crypto.randomUUID()}.sqlite`),
            storage      = Neo.create(SQLite, {dbPath});

        try {
            await storage.ready();
            storage.RequestContextService = {getUserId: () => 'tenant-x'};
            storage.addNodes([
                node('issue-1',      {state: 'CLOSED'}),
                node('issue-2'),
                node('pr-3',         {kind: 'PULL_REQUEST', state: 'MERGED'}),
                node('discussion-4', {kind: 'DISCUSSION', state: 'OPEN'}),
                node('memory-5',     {kind: 'AGENT_MEMORY', state: 'OPEN'}),
                node('private-6',    {userId: 'tenant-y', state: 'DRAFT'})
            ]);
            GraphService.db = {storage};

            const
                wire = await GraphService.readSceneGraph(),
                code = id => wire.nodes.state[wire.nodes.ids.indexOf(id)];

            expect(wire.nodes.ids).toEqual(['discussion-4', 'issue-1', 'issue-2', 'memory-5', 'pr-3']);
            expect(['issue-1', 'pr-3', 'discussion-4'].map(id => wire.states[code(id)])).toEqual(['CLOSED', 'MERGED', 'OPEN']);
            expect(code('issue-2'), 'a work item with no stored state').toBe(-1);
            expect(code('memory-5'), 'a kind without a lifecycle codes -1, whatever it carries').toBe(-1);
            expect([...wire.states].sort(), 'the dictionary holds the answered states only').toEqual(['CLOSED', 'MERGED', 'OPEN']);
            expect(JSON.stringify(wire), 'the hidden node leaves no trace').not.toMatch(/private-6|DRAFT/);

            const
                specification = yaml.load(await fs.readFile(path.resolve('ai/mcp/server/memory-core/openapi.yaml'), 'utf8')),
                validate      = new Ajv({strict: false}).compile(specification.paths['/graph/scene'].post.responses['200'].content['application/json'].schema);

            expect(validate(wire), JSON.stringify(validate.errors)).toBe(true);
            expect(validate({...wire, nodes: {...wire.nodes, state: wire.nodes.state.map(() => -2)}})).toBe(false)
        } finally {
            GraphService.db = originalDb;
            if (storage.db?.open) storage.db.close();
            for (const suffix of ['', '-wal', '-shm']) fs.removeSync(dbPath + suffix);
        }
    });

    test('every page lands, and the plane runs other work between pages', async () => {
        const
            GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
            originalDb   = GraphService.db,
            dbPath       = path.join(os.tmpdir(), `graph-scene-pages-${globalThis.crypto.randomUUID()}.sqlite`),
            storage      = Neo.create(SQLite, {dbPath}),
            count        = 12000,
            id           = index => `n-${String(index).padStart(5, '0')}`;

        try {
            await storage.ready();
            storage.RequestContextService = {getUserId: () => null};

            // a chain across three 5,000-row pages of each table: a page boundary that skipped a row would break it
            storage.addNodes(Array.from({length: count}, (item, index) => node(id(index))));
            storage.addEdges(Array.from({length: count - 1}, (item, index) => edge(`e-${id(index)}`, id(index), id(index + 1))));

            GraphService.db = {storage};

            let between = false;

            setImmediate(() => between = true);

            const answer = await GraphService.readSceneGraph();

            expect(between, 'a task queued behind the read ran before it finished').toBe(true);
            expect(answer.counts).toEqual({nodes: count, edges: count - 1, unlinked: 0});
            expect(answer.nodes.ids[count - 1]).toBe(id(count - 1))
        } finally {
            GraphService.db = originalDb;

            if (storage.db?.open) {
                storage.db.close()
            }

            for (const suffix of ['', '-wal', '-shm']) {
                fs.removeSync(dbPath + suffix)
            }
        }
    });

    test('closed or merged work-item anchors read gravityWell 0 and lose the flag on upsert, while open ones read 1 (#1685)', async () => {
        const
            GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
            CoreDatabase = (await import('../../../../../../ai/graph/Database.mjs')).default,
            originalDb   = GraphService.db,
            dbPath       = path.join(os.tmpdir(), `graph-anchor-state-${globalThis.crypto.randomUUID()}.sqlite`),
            storage      = Neo.create(SQLite, {dbPath}),
            db           = Neo.create(CoreDatabase, {id: `graph-anchor-state-${globalThis.crypto.randomUUID()}`, storage}),
            assertedAt   = new Date().toISOString();

        try {
            await storage.ready();
            storage.RequestContextService = {getUserId: () => 'tenant-x'};

            storage.addNodes([
                node('issue-open',        {state: 'OPEN',   gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.9}),
                node('issue-closed',      {state: 'CLOSED', gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.9}),
                node('pr-open',           {kind: 'PULL_REQUEST', state: 'OPEN',   gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.85}),
                node('pr-merged',         {kind: 'PULL_REQUEST', state: 'MERGED', gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.85}),
                node('pr-closed',         {kind: 'PULL_REQUEST', state: 'CLOSED', gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.7}),
                node('discussion-open',   {kind: 'DISCUSSION',   state: 'OPEN',   gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.8}),
                node('discussion-closed', {kind: 'DISCUSSION',   state: 'CLOSED', gravity_well: true, gravity_well_asserted_at: assertedAt, strategic_weight: 0.8})
            ]);
            await storage.load();
            GraphService.db = db;

            const
                wire = await GraphService.readSceneGraph(),
                well = id => wire.nodes.gravityWell[wire.nodes.ids.indexOf(id)],
                wt   = id => wire.nodes.strategicWeight[wire.nodes.ids.indexOf(id)];

            expect(well('issue-open')).toBe(1);
            expect(well('pr-open')).toBe(1);
            expect(well('discussion-open')).toBe(1);
            expect(well('issue-closed')).toBe(0);
            expect(well('pr-merged')).toBe(0);
            expect(well('pr-closed')).toBe(0);
            expect(well('discussion-closed')).toBe(0);
            expect(wt('issue-closed'), 'historical weight stays while the anchor flag is cleared').toBe(0.9);

            // When ingestion learns an open work item closed or merged, upsertNode clears gravity_well
            GraphService.upsertNode({id: 'issue-open', type: 'ISSUE', state: 'CLOSED', properties: {state: 'CLOSED'}});
            GraphService.upsertNode({id: 'pr-open',    type: 'PULL_REQUEST', state: 'MERGED'});
            GraphService.upsertNode({id: 'discussion-open', type: 'DISCUSSION', state: 'CLOSED', properties: {state: 'CLOSED'}});

            expect(db.nodes.get('issue-open').properties.gravity_well).toBe(false);
            expect(db.nodes.get('issue-open').properties.strategic_weight).toBe(0.9);
            expect(db.nodes.get('pr-open').properties.gravity_well).toBe(false);
            expect(db.nodes.get('discussion-open').properties.gravity_well).toBe(false);

            // A later extraction pass naming an already-closed item cannot revive its anchor flag
            GraphService.upsertNode({
                id        : 'issue-open',
                type      : 'ISSUE',
                properties: {gravity_well: true, gravity_well_asserted_at: new Date().toISOString()}
            });
            expect(db.nodes.get('issue-open').properties.gravity_well).toBe(false);

            const afterClose = await GraphService.readSceneGraph();
            expect(afterClose.nodes.gravityWell).toEqual([0, 0, 0, 0, 0, 0, 0]);
        } finally {
            GraphService.db = originalDb;
            db.destroy();
            if (storage.db?.open) storage.db.close();
            for (const suffix of ['', '-wal', '-shm']) fs.removeSync(dbPath + suffix);
        }
    });

    test('an anchor asserted outside strategicAnchorWindowMs reads 0, and a pass naming it again restores 1 (#1685)', async () => {
        const
            aiConfig               = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default,
            GraphService           = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
            SemanticGraphExtractor = (await import('../../../../../../ai/services/graph/SemanticGraphExtractor.mjs')).default,
            CoreDatabase           = (await import('../../../../../../ai/graph/Database.mjs')).default,
            originalDb             = GraphService.db,
            dbPath                 = path.join(os.tmpdir(), `graph-anchor-window-${globalThis.crypto.randomUUID()}.sqlite`),
            storage                = Neo.create(SQLite, {dbPath}),
            db                     = Neo.create(CoreDatabase, {id: `graph-anchor-window-${globalThis.crypto.randomUUID()}`, storage}),
            windowMs               = aiConfig.strategicAnchorWindowMs,
            nowMs                  = Date.now(),
            fallbackWindowMs       = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 30 * 24 * 60 * 60 * 1000,
            expiredAt              = new Date(nowMs - fallbackWindowMs - 60_000).toISOString(),
            freshAt                = new Date(nowMs - 60_000).toISOString();

        try {
            await storage.ready();
            storage.RequestContextService = {getUserId: () => null};

            storage.addNodes([
                node('concept:neo-shared::expired-concept', {kind: 'CONCEPT', gravity_well: true, gravity_well_asserted_at: expiredAt, strategic_weight: 0.85}),
                node('session:v13_3_1_release',             {kind: 'SESSION', gravity_well: true, strategic_weight: 0.95}),
                node('fresh-concept',                       {kind: 'CONCEPT', gravity_well: true, gravity_well_asserted_at: freshAt, strategic_weight: 0.75})
            ]);
            await storage.load();
            GraphService.db = db;

            expect(Number.isFinite(windowMs) && windowMs > 0, 'window is a positive configured leaf').toBe(true);

            const
                before = await GraphService.readSceneGraph(),
                wellIn = (scene, id) => scene.nodes.gravityWell[scene.nodes.ids.indexOf(id)];

            expect(wellIn(before, 'concept:neo-shared::expired-concept')).toBe(0);
            expect(wellIn(before, 'session:v13_3_1_release')).toBe(0);
            expect(wellIn(before, 'fresh-concept')).toBe(1);

            // An old undigested session drained now stamps the session's own timestamp, so an expired session stays 0
            const oldSessionAt = new Date(nowMs - fallbackWindowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
            await SemanticGraphExtractor.commitTriVectorPayload({
                session_artifact: {
                    graph: {
                        nodes: [{
                            id                      : 'CONCEPT:BacklogOldSessionAnchor',
                            type                    : 'CONCEPT',
                            name                    : 'BacklogOldSessionAnchor',
                            description             : 'Asserted in a 60-day-old session drained today.',
                            gravity_well            : true,
                            gravity_well_asserted_at: freshAt,
                            strategic_weight        : 0.9
                        }],
                        edges: []
                    }
                }
            }, {
                id  : 'old-session-vector',
                meta: {sessionId: 'old-session-60d', timestamp: oldSessionAt}
            });

            db.getAdjacentNodes('concept:neo-shared::backlog-old-session-anchor', 'both');
            expect(wellIn(await GraphService.readSceneGraph(), 'concept:neo-shared::backlog-old-session-anchor')).toBe(0);
            expect(db.nodes.get('concept:neo-shared::backlog-old-session-anchor').properties.gravity_well_asserted_at).toBe(oldSessionAt);

            await SemanticGraphExtractor.commitTriVectorPayload({
                session_artifact: {
                    graph: {
                        nodes: [{
                            id              : 'CONCEPT:ExpiredConcept',
                            type            : 'CONCEPT',
                            name            : 'ExpiredConcept',
                            description     : 'Re-asserted roadmap anchor.',
                            gravity_well    : true,
                            strategic_weight: 0.9
                        }],
                        edges: []
                    }
                }
            }, {
                id  : 'reassert-vector',
                meta: {sessionId: 'reassert-session', timestamp: freshAt}
            });

            const afterReassert = await GraphService.readSceneGraph();
            expect(wellIn(afterReassert, 'concept:neo-shared::expired-concept')).toBe(1);

            const stampedAt = db.nodes.get('concept:neo-shared::expired-concept').properties.gravity_well_asserted_at;
            expect(stampedAt).toBe(freshAt);

            // Interleaved older session drained after a newer one never moves the stored assertion stamp backwards
            await SemanticGraphExtractor.commitTriVectorPayload({
                session_artifact: {
                    graph: {
                        nodes: [{
                            id              : 'CONCEPT:ExpiredConcept',
                            type            : 'CONCEPT',
                            name            : 'ExpiredConcept',
                            description     : 'Older interleaved session.',
                            gravity_well    : true,
                            strategic_weight: 0.95
                        }],
                        edges: []
                    }
                }
            }, {
                id  : 'older-interleaved-vector',
                meta: {sessionId: 'older-interleaved-session', timestamp: oldSessionAt}
            });

            expect(db.nodes.get('concept:neo-shared::expired-concept').properties.gravity_well_asserted_at).toBe(freshAt);
            expect(wellIn(await GraphService.readSceneGraph(), 'concept:neo-shared::expired-concept')).toBe(1);

            // A later pass mentioning the same concept without gravity_well neither wipes nor refreshes its active window
            await SemanticGraphExtractor.commitTriVectorPayload({
                session_artifact: {
                    graph: {
                        nodes: [{
                            id              : 'CONCEPT:ExpiredConcept',
                            type            : 'CONCEPT',
                            name            : 'ExpiredConcept',
                            description     : 'Passing mention in a minor fix.',
                            gravity_well    : false,
                            strategic_weight: 0.2
                        }],
                        edges: []
                    }
                }
            }, {
                id  : 'passing-mention-vector',
                meta: {sessionId: 'passing-mention-session', timestamp: new Date(nowMs).toISOString()}
            });

            expect(db.nodes.get('concept:neo-shared::expired-concept').properties.gravity_well_asserted_at).toBe(freshAt);
            expect(wellIn(await GraphService.readSceneGraph(), 'concept:neo-shared::expired-concept')).toBe(1);
        } finally {
            GraphService.db = originalDb;
            db.destroy();
            if (storage.db?.open) storage.db.close();
            for (const suffix of ['', '-wal', '-shm']) fs.removeSync(dbPath + suffix);
        }
    });

    test('edge budget preserves lowercase structural edges ahead of MESSAGE routing fan-out and stays byte-deterministic (#2557)', async () => {
        const
            GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
            originalDb   = GraphService.db,
            dbPath       = path.join(os.tmpdir(), `graph-scene-edge-priority-${globalThis.crypto.randomUUID()}.sqlite`),
            storage      = Neo.create(SQLite, {dbPath});

        try {
            await storage.ready();
            storage.RequestContextService = {getUserId: () => null};

            const
                msgNodes = Array.from({length: 6}, (_, index) => node(`MESSAGE:000${index}`, {kind: 'MESSAGE'})),
                msgEdges = msgNodes.flatMap((msg, index) => [
                    edge(`m-del-${index}`,  msg.id, 'AGENT:*',            'DELIVERED_TO'),
                    edge(`m-to-${index}`,   msg.id, 'AGENT:*',            'SENT_TO'),
                    edge(`m-by-${index}`,   msg.id, '@neo-gemini-maryam', 'SENT_BY')
                ]);

            storage.addNodes([
                node('AGENT:*',                              {kind: 'BroadcastSentinel'}),
                node('@neo-gemini-maryam',                   {kind: 'AgentIdentity'}),
                node('neo-mjs',                              {kind: 'CONCEPT'}),
                node('agent-os',                             {kind: 'CONCEPT'}),
                node('dream-pipeline',                       {kind: 'CONCEPT'}),
                node('file:learn/agentos/DreamPipeline.md',  {kind: 'FILE'}),
                node('issue-2557',                           {kind: 'ISSUE'}),
                ...msgNodes
            ]);

            storage.addEdges([
                ...msgEdges,
                edge('m-tag-0', 'MESSAGE:0000',   'dream-pipeline',                     'TAGGED_CONCEPT'),
                edge('s-1',     'neo-mjs',        'agent-os',                           'PARENT_CONCEPT'),
                edge('s-2',     'agent-os',       'dream-pipeline',                     'PARENT_CONCEPT'),
                edge('s-3',     'dream-pipeline', 'file:learn/agentos/DreamPipeline.md', 'EXPLAINED_BY'),
                edge('s-4',     'issue-2557',     'dream-pipeline',                     'RELATES_TO')
            ]);

            GraphService.db = {storage};

            const
                first  = await GraphService.readSceneGraph({maxEdges: 6}),
                second = await GraphService.readSceneGraph({maxEdges: 6}),
                rows   = rowsOf(first);

            expect(JSON.stringify(second), 'repeated truncated reads must be byte-identical').toBe(JSON.stringify(first));
            expect(first.truncated).toEqual({nodes: false, edges: true});
            expect(first.counts.edges).toBe(6);

            // All 4 lowercase structural edges (tier 0) + the non-routing MESSAGE->CONCEPT cross-link (tier 1) survive ahead of routing fan-out
            expect(rows.edges).toEqual([
                'MESSAGE:0000 -DELIVERED_TO-> AGENT:*',
                'MESSAGE:0000 -TAGGED_CONCEPT-> dream-pipeline',
                'agent-os -PARENT_CONCEPT-> dream-pipeline',
                'dream-pipeline -EXPLAINED_BY-> file:learn/agentos/DreamPipeline.md',
                'issue-2557 -RELATES_TO-> dream-pipeline',
                'neo-mjs -PARENT_CONCEPT-> agent-os'
            ]);

            // Unlinked count matches the exact nodes omitted by the kept edges (5 unlinked MESSAGE nodes + @neo-gemini-maryam = 6)
            expect(first.counts.unlinked).toBe(6);

            // When tier-0 structural edges alone exceed maxEdges, highest-degree hubs beat lower-degree uppercase leaves
            const tight = await GraphService.readSceneGraph({maxEdges: 2});
            expect(rowsOf(tight).edges).toEqual([
                'agent-os -PARENT_CONCEPT-> dream-pipeline',
                'dream-pipeline -EXPLAINED_BY-> file:learn/agentos/DreamPipeline.md'
            ]);
        } finally {
            GraphService.db = originalDb;
            if (storage.db?.open) storage.db.close();
            for (const suffix of ['', '-wal', '-shm']) fs.removeSync(dbPath + suffix);
        }
    });

    test('split-tier edge budgeting matches full global tier+degree ranking across tier-0, tier-1, and tier-2 splits (#2562)', async () => {
        const
            GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
            originalDb   = GraphService.db,
            dbPath       = path.join(os.tmpdir(), `graph-scene-split-tier-${globalThis.crypto.randomUUID()}.sqlite`),
            storage      = Neo.create(SQLite, {dbPath});

        try {
            await storage.ready();
            storage.RequestContextService = {getUserId: () => null};

            const
                msgNodes = Array.from({length: 4}, (_, index) => node(`MESSAGE:000${index}`, {kind: 'MESSAGE'})),
                msgEdges = msgNodes.flatMap((msg, index) => [
                    edge(`m-del-${index}`, msg.id, 'AGENT:*',            'DELIVERED_TO'),
                    edge(`m-to-${index}`,  msg.id, 'AGENT:*',            'SENT_TO'),
                    edge(`m-by-${index}`,  msg.id, '@neo-gemini-maryam', 'SENT_BY')
                ]);

            storage.addNodes([
                node('AGENT:*',                             {kind: 'BroadcastSentinel'}),
                node('@neo-gemini-maryam',                  {kind: 'AgentIdentity'}),
                node('neo-mjs',                             {kind: 'CONCEPT'}),
                node('agent-os',                            {kind: 'CONCEPT'}),
                node('dream-pipeline',                      {kind: 'CONCEPT'}),
                node('file:learn/agentos/DreamPipeline.md', {kind: 'FILE'}),
                node('issue-2562',                          {kind: 'ISSUE'}),
                ...msgNodes
            ]);

            storage.addEdges([
                ...msgEdges,
                // Two tier-1 cross-references with distinct endpoint degrees so splitting tier 1 exercises degree ranking
                edge('m-tag-0', 'MESSAGE:0000',   'dream-pipeline',                      'TAGGED_CONCEPT'),
                edge('m-tag-1', 'MESSAGE:0001',   'neo-mjs',                             'TAGGED_CONCEPT'),
                // Four tier-0 structural edges
                edge('s-1',     'neo-mjs',        'agent-os',                            'PARENT_CONCEPT'),
                edge('s-2',     'agent-os',       'dream-pipeline',                      'PARENT_CONCEPT'),
                edge('s-3',     'dream-pipeline', 'file:learn/agentos/DreamPipeline.md', 'EXPLAINED_BY'),
                edge('s-4',     'issue-2562',     'dream-pipeline',                      'RELATES_TO')
            ]);

            GraphService.db = {storage};

            // Tier-0 split (2 of 4 structural edges)
            expect(rowsOf(await GraphService.readSceneGraph({maxEdges: 2})).edges).toEqual([
                'agent-os -PARENT_CONCEPT-> dream-pipeline',
                'dream-pipeline -EXPLAINED_BY-> file:learn/agentos/DreamPipeline.md'
            ]);

            // Exact tier-0 boundary (all 4 structural edges, zero tier-1/2)
            expect(rowsOf(await GraphService.readSceneGraph({maxEdges: 4})).edges).toEqual([
                'agent-os -PARENT_CONCEPT-> dream-pipeline',
                'dream-pipeline -EXPLAINED_BY-> file:learn/agentos/DreamPipeline.md',
                'issue-2562 -RELATES_TO-> dream-pipeline',
                'neo-mjs -PARENT_CONCEPT-> agent-os'
            ]);

            // Tier-1 split (all 4 tier-0 + higher-degree tier-1 `MESSAGE:0000 -> dream-pipeline` beating `MESSAGE:0001 -> neo-mjs`)
            expect(rowsOf(await GraphService.readSceneGraph({maxEdges: 5})).edges).toEqual([
                'MESSAGE:0000 -TAGGED_CONCEPT-> dream-pipeline',
                'agent-os -PARENT_CONCEPT-> dream-pipeline',
                'dream-pipeline -EXPLAINED_BY-> file:learn/agentos/DreamPipeline.md',
                'issue-2562 -RELATES_TO-> dream-pipeline',
                'neo-mjs -PARENT_CONCEPT-> agent-os'
            ]);

            // Exact tier-0 + tier-1 boundary (all 4 tier-0 + both tier-1, zero tier-2)
            expect(rowsOf(await GraphService.readSceneGraph({maxEdges: 6})).edges).toEqual([
                'MESSAGE:0000 -TAGGED_CONCEPT-> dream-pipeline',
                'MESSAGE:0001 -TAGGED_CONCEPT-> neo-mjs',
                'agent-os -PARENT_CONCEPT-> dream-pipeline',
                'dream-pipeline -EXPLAINED_BY-> file:learn/agentos/DreamPipeline.md',
                'issue-2562 -RELATES_TO-> dream-pipeline',
                'neo-mjs -PARENT_CONCEPT-> agent-os'
            ]);

            // Tier-2 split (all 4 tier-0 + both tier-1 untouched + top 2 tier-2 routing edges by degree then edge key)
            expect(rowsOf(await GraphService.readSceneGraph({maxEdges: 8})).edges).toEqual([
                'MESSAGE:0000 -DELIVERED_TO-> AGENT:*',
                'MESSAGE:0000 -SENT_TO-> AGENT:*',
                'MESSAGE:0000 -TAGGED_CONCEPT-> dream-pipeline',
                'MESSAGE:0001 -TAGGED_CONCEPT-> neo-mjs',
                'agent-os -PARENT_CONCEPT-> dream-pipeline',
                'dream-pipeline -EXPLAINED_BY-> file:learn/agentos/DreamPipeline.md',
                'issue-2562 -RELATES_TO-> dream-pipeline',
                'neo-mjs -PARENT_CONCEPT-> agent-os'
            ]);

            // Untruncated budget keeps all 18 edges and marks truncated.edges false
            const full = await GraphService.readSceneGraph({maxEdges: 18});
            expect(full.counts.edges).toBe(18);
            expect(full.truncated).toEqual({nodes: false, edges: false});
        } finally {
            GraphService.db = originalDb;
            if (storage.db?.open) storage.db.close();
            for (const suffix of ['', '-wal', '-shm']) fs.removeSync(dbPath + suffix);
        }
    });

    test.describe('a store whose rows lie in any order', () => {
        /**
         * @summary Reads a graph from a store of its own, whose rows lie in the order they're handed over.
         * @param {Object[]} nodes
         * @param {Object[]} edges
         * @param {Object} [budget]
         * @returns {Promise<Object>} The columnar answer.
         */
        async function readStored(nodes, edges, budget) {
            const
                GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
                originalDb   = GraphService.db,
                dbPath       = path.join(os.tmpdir(), `graph-scene-order-${globalThis.crypto.randomUUID()}.sqlite`),
                storage      = Neo.create(SQLite, {dbPath});

            try {
                await storage.ready();
                storage.RequestContextService = {getUserId: () => null};
                storage.addNodes(nodes);
                storage.addEdges(edges);
                GraphService.db = {storage};

                return await GraphService.readSceneGraph(budget)
            } finally {
                GraphService.db = originalDb;
                if (storage.db?.open) storage.db.close();
                for (const suffix of ['', '-wal', '-shm']) fs.removeSync(dbPath + suffix)
            }
        }

        test('the answer is the same, with its nodes and relations in the order of their texts', async () => {
            const
                nodes = ['b', 'd', 'B', 'a', 'c'].map(id => node(id)),
                edges = [
                    edge('e-1', 'c', 'a', 'RESOLVES'),
                    edge('e-2', 'a', 'b', 'RESOLVES'),
                    edge('e-3', 'a', 'b', 'MENTIONS'),
                    edge('e-4', 'c', 'a', 'RESOLVES'), // the same relation a second time
                    edge('e-5', 'B', 'c', 'MENTIONS'),
                    edge('e-6', 'b', 'a', 'MENTIONS')
                ],
                answer   = await readStored(nodes, edges),
                reversed = await readStored(nodes.toReversed(), edges.toReversed());

            expect(rowsOf(answer)).toEqual({
                nodes: ['B', 'a', 'b', 'c', 'd'],
                edges: ['B -MENTIONS-> c', 'a -MENTIONS-> b', 'a -RESOLVES-> b', 'b -MENTIONS-> a', 'c -RESOLVES-> a']
            });
            expect(answer.counts).toEqual({nodes: 5, edges: 5, unlinked: 1});
            expect(JSON.stringify(reversed)).toBe(JSON.stringify(answer))
        });

        test('a node budget cuts the messages before any work, however well connected they are', async () => {
            const
                work     = ['issue-1', 'issue-2', 'pr-3'].map(id => node(id)),
                messages = [1, 2, 3].map(index => node(`MESSAGE:${index}`, {kind: 'MESSAGE'})),
                edges    = [
                    edge('w-1', 'pr-3', 'issue-1', 'RESOLVES'),
                    // the third message names everything, the first two name each other
                    ...['issue-1', 'pr-3', 'MESSAGE:1', 'MESSAGE:2'].map(id => edge(`m-3-${id}`, 'MESSAGE:3', id, 'REFERENCES')),
                    edge('m-1-2', 'MESSAGE:1', 'MESSAGE:2', 'IN_REPLY_TO')
                ],
                roomForOne  = await readStored([...messages, ...work], edges, {maxNodes: 4}),
                roomForNone = await readStored([...messages, ...work], edges, {maxNodes: 2});

            expect(roomForOne.nodes.ids, 'issue-2 has no relation and stays; of the messages the best connected does').toEqual(['MESSAGE:3', 'issue-1', 'issue-2', 'pr-3']);
            expect(roomForOne.truncated.nodes).toBe(true);
            expect(roomForNone.nodes.ids, 'among work the degree decides').toEqual(['issue-1', 'pr-3'])
        });

        test('a whole answer has its nodes in the order of SQLite, relations and ties go by the code units', async () => {
            const
                // SQLite puts U+E000 first. In code units U+10000 comes first, as a pair that begins with U+D800.
                [near, far] = ['node:\u{e000}', 'node:\u{10000}'],
                nodes       = ['z', far, 'a', near].map(id => node(id)),
                edges       = [edge('e-1', near, 'a'), edge('e-2', far, 'a')],
                db          = Neo.create(SQLite, {dbPath: ':memory:'});

            await db.ready();
            db.addNodes(nodes);

            const
                whole = await readStored(nodes, edges),
                cut   = await readStored(nodes, edges, {maxNodes: 2});

            expect(whole.nodes.ids).toEqual(db.db.prepare('SELECT id FROM Nodes ORDER BY id').pluck().all());
            expect(whole.nodes.ids).toEqual(['a', near, far, 'z']);
            expect(whole.edges, 'from the far one, then from the near one').toEqual([2, 0, 0, 1, 0, 0]);
            expect(cut.nodes.ids, 'both have one relation, and there is room for one').toEqual(['a', far]);
            expect(cut.edges).toEqual([1, 0, 0]);

            db.db.close()
        })
    });

    test('no relation is lost where nodes times nodes times types is more than a double can count', async () => {
        const
            types    = Array.from({length: 2 ** 13}, (item, index) => `TYPE_${String(index).padStart(4, '0')}`),
            row      = id => ({id, kind: 'ISSUE', label: id, authoredBy: null, assignedTo: null, memoryOf: null, state: null, gravityWell: 0, strategicWeight: null, lastActivityAt: null}),
            unlinked = row('a');

        // the last two nodes are linked by one relation of each type, and by the first and the last type twice
        for (const count of [2 ** 20, 2 ** 20 + 1]) {
            const
                nodes     = new Array(count - 2).fill(unlinked).concat(row('y'), row('z')),
                relations = [0, ...types.keys(), types.length - 1].flatMap(type => [count - 1, count - 2, type]),
                answer    = await toSceneColumns({budget: {maxNodes: 2, maxEdges: 10000}, nodes, relations, sources: {}, types, yieldThread: async () => {}});

            expect(answer.nodes.ids).toEqual(['y', 'z']);
            expect(answer.types, `${count} nodes`).toEqual(types);
            expect(answer.edges).toEqual(types.flatMap((type, index) => [1, 0, index]));
            expect(answer.counts).toEqual({nodes: 2, edges: types.length, unlinked: 0});
            expect(answer.truncated).toEqual({nodes: true, edges: false})
        }
    })
});
