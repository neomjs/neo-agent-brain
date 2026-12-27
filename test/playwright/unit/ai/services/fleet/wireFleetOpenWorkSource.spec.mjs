import {setup} from '../../../../setup.mjs';

// the wiring imports FleetControlBridge, a Neo class: the spec stands up Neo itself, never through a sibling
setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'WireFleetOpenWorkSourceTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {expect, test} from '@playwright/test';
import Database       from 'better-sqlite3';
import fs             from 'fs';
import os             from 'os';
import path           from 'path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    absentOf,
    createGithubGraphqlQuery,
    fileStore,
    githubSlugsOf,
    parseGithubTokenExpiration,
    rotationPresenceOf,
    seatIdentities,
    seatReaders,
    wireFleetOpenWorkSource
} from '../../../../../../ai/services/fleet/wireFleetOpenWorkSource.mjs';
import {wireFleetOpenWorkCopy}                                             from '../../../../../../ai/services/fleet/wireFleetOpenWorkCopy.mjs';
import {outsideCommitMessages}                                             from '../../helpers/outsideRepairFixtures.mjs';
import {normalizePullRequest}                                               from '../../../../../../ai/services/fleet/openWorkReducer.mjs';
import {planOpenWorkWakes}                                                  from '../../../../../../ai/services/fleet/openWorkWakes.mjs';
import {OPEN_WORK_OUTSIDE_SNAPSHOT, OPEN_WORK_SNAPSHOT, OPEN_WORK_TERMINAL} from '../../../../../../ai/services/github-workflow/queries/openWorkQueries.mjs';

const definitions = [
    {id: 'ada',   githubUsername: 'neo-opus-ada', metadata: {repo: {repoSlug: 'acme/app', cloneUrl: 'https://github.com/acme/app.git'}, repos: [{repoSlug: 'acme/lib', cloneUrl: 'https://github.com/acme/lib.git'}]}},
    {id: 'lab',   githubUsername: 'lab-seat',     metadata: {repo: {repoSlug: 'group/sub/app', cloneUrl: 'https://gitlab.example.com/group/sub/app.git', forge: 'gitlab'}}},
    {id: 'empty', githubUsername: 'idle-seat',    metadata: {}}
];

test.describe('wireFleetOpenWorkSource — the producer wired into a Fleet server (#760)', () => {
    test('the existing queries observe issuer and measured quota without a second request (#761)', () => {
        for (const query of [OPEN_WORK_SNAPSHOT, OPEN_WORK_TERMINAL, OPEN_WORK_OUTSIDE_SNAPSHOT]) {
            expect(query).toMatch(/viewer\s*\{\s*id\s*\}/);
            expect(query).toMatch(/rateLimit\s*\{\s*cost\s+limit\s+remaining\s+resetAt\s*\}/);
        }
    });

    test('GraphQL errors retain measured cost and header quota but no token (#761)', async () => {
        const query = createGithubGraphqlQuery({token: 'never-record-this', fetchImpl: async () => ({
            ok  : true, status: 200, headers: new Headers({'x-ratelimit-limit': '1000', 'x-ratelimit-remaining': '998', 'x-ratelimit-reset': '1791975600'}),
            json: async () => ({errors: [{message: 'one field failed'}], data: {viewer: {id: 'issuer-1'}, rateLimit: {cost: 2}}})
        })});
        const failure = await query('{x}', {}).catch(error => error);
        expect(failure).toMatchObject({quota: {viewer: {id: 'issuer-1'}, rateLimit: {cost: 2, limit: 1000, remaining: 998, resetAt: '2026-10-14T11:00:00.000Z'}}});
        expect(JSON.stringify(failure)).not.toContain('never-record-this');
        const noCost = createGithubGraphqlQuery({token: 'x', fetchImpl: async () => ({ok: false, status: 502, json: async () => null})});
        expect(await noCost('', {}).catch(error => error)).toMatchObject({quota: {rateLimit: {cost: null}}});
    });

    test('reader endpoint and the single-flight post-pulse hook use the same existing producer (#761)', async () => {
        const read = await seatReaders({listDefinitions: () => [{id: 'one', githubUsername: 'one'}], resolveCredential: () => 'private', apiBase: 'https://github.example/api', createQuery: () => async () => ({})})();
        expect(read[0].apiBase).toBe('https://github.example/api');
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-hook-'));
        let release, callbackStarted = false, hooks = 0;
        const pending = new Promise(resolve => { release = resolve });
        try {
            const wired = wireFleetOpenWorkSource({registry: {listAgents: () => [], getDataDir: () => dataDir}, bridge: {}, pulseMs: 3600000,
                onPulse: async () => { hooks++; callbackStarted = true; await pending }});
            await expect.poll(() => callbackStarted).toBe(true);
            const first = wired.pulse(), second = wired.pulse();
            expect(first).toBe(second);
            expect(hooks).toBe(1);
            release();
            await first;
            wired.stop();
            expect(hooks).toBe(1);
        } finally { release(); fs.rmSync(dataDir, {recursive: true, force: true}); }
    });

    test('stop waits for its pending callback and refuses to start another wired pulse (#761)', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-stop-'));
        let release, hooks = 0, reads = 0, stopped = false, wired;
        const pending = new Promise(resolve => { release = resolve });
        try {
            wired = wireFleetOpenWorkSource({registry: {listAgents: () => { reads++; return [] }, getDataDir: () => dataDir},
                bridge: {}, pulseMs: 3600000, onPulse: async () => { hooks++; await pending }});
            await expect.poll(() => hooks).toBe(1);
            const stopping = Promise.resolve(wired.stop()).then(() => { stopped = true });
            await Promise.resolve();
            expect(stopped).toBe(false);
            const beforeReads = reads, refused = wired.pulse();
            expect(reads).toBe(beforeReads);
            release();
            await stopping;
            await refused;
            await wired.pulse();
            expect({stopped, hooks, reads}).toEqual({stopped: true, hooks: 1, reads: beforeReads});
        } finally { release(); await wired?.stop(); fs.rmSync(dataDir, {recursive: true, force: true}); }
    });
    test('the scope is every GitHub repository a seat works on; a GitLab one is not GitHub\'s to read', () => {
        expect(githubSlugsOf(definitions)).toEqual(['acme/app', 'acme/lib'])
    });

    test('a login resolves from the registry first, then the plane\'s identity rows; a social name from the rows', () => {
        // another operator's plane: its member is in no roster of ours, and our residents are no rows of its
        const identities = seatIdentities(() => definitions, () => [{identity: '@their-agent', name: 'Theirs'}]);

        expect(identities.byLogin('lab-seat')).toBe('@lab-seat');
        expect(identities.byLogin('their-agent')).toBe('@their-agent');
        expect(identities.byLogin('neo-gpt-euclid')).toBeNull();
        expect(identities.byName('Theirs')).toBe('@their-agent');
        expect(identities.byName('Euclid')).toBeNull()
    });

    test('seatIdentities scopes GitHub lookup strictly to GitHub seats and excludes GitLab-only seats and their plane rows (#1048)', () => {
        const
            mixedDefs = [
                {id: 'gh-bob',  githubUsername: 'bob', metadata: {repo: {repoSlug: 'acme/app', cloneUrl: 'https://github.com/acme/app.git'}}},
                {id: 'gl-eve',  githubUsername: 'eve', forge: 'gitlab', forgeHost: 'https://gitlab.beta.example.com', metadata: {repo: {repoSlug: 'beta/app', cloneUrl: 'https://gitlab.beta.example.com/beta/app.git', forge: 'gitlab'}}}
            ],
            identities = seatIdentities(() => mixedDefs, () => [
                {identity: '@bob',         name: 'Bob'},
                {identity: '@eve',         name: 'Eve'},
                {identity: '@their-agent', name: 'Theirs'}
            ]);

        expect(identities.byLogin('bob')).toBe('@bob');
        expect(identities.byName('Bob', 'bob')).toBe('@bob');
        expect(identities.byLogin('their-agent')).toBe('@their-agent');
        expect(identities.byName('Theirs', 'their-agent')).toBe('@their-agent');
        expect(identities.byLogin('eve')).toBeNull();
        expect(identities.byName('Eve', 'eve')).toBeNull()
    });

    test('seatIdentities.byLogin resolves formerLogins strictly from plane identity rows, fails closed on ambiguity, and never falls back to identityRoots (#1765 AC-4)', () => {
        const aliasDefs = [
            ...definitions,
            {id: 'orion', githubUsername: 'acme-orion', metadata: {repo: {repoSlug: 'acme/app', cloneUrl: 'https://github.com/acme/app.git'}}}
        ];
        const identities = seatIdentities(() => aliasDefs, () => [
            {identity: '@acme-orion',  name: 'Orion',  githubLogin: '@acme-orion', formerLogins: ['@acme-orion-v1', 'acme-orion-legacy']},
            {identity: '@acme-shared-a', name: 'A',    formerLogins: ['@acme-shared-old']},
            {identity: '@acme-shared-b', name: 'B',    formerLogins: ['@acme-shared-old']},
            {identity: '@neo-fable-mnemosyne', name: 'Mnemosyne', formerLogins: ['neo-fable']}
        ]);

        // Custom non-Neo tenant former logins resolve case-insensitively from plane rows
        expect(identities.byLogin('acme-orion-v1')).toBe('@acme-orion');
        expect(identities.byLogin('ACME-ORION-LEGACY')).toBe('@acme-orion');
        expect(identities.byLogin('neo-fable')).toBe('@neo-fable-mnemosyne');

        // Ambiguous former login claimed by two plane rows fails closed
        expect(identities.byLogin('acme-shared-old')).toBeNull();

        // Static identityRoots former logins absent from plane rows stay null
        expect(identities.byLogin('neo-gemini-pro')).toBeNull();
        expect(identities.byLogin('neo-gpt')).toBeNull();
    });

    test('WakeSubscriptionService.whoIsOnline({verbose: true}) projects graph AgentIdentity formerLogins into seatIdentities end-to-end', async () => {
        const GraphService            = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        const WakeSubscriptionService = (await import('../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs')).default;
        await GraphService.ready();
        const originalDb              = GraphService.db;
        const sqlite                  = new Database(':memory:');
        sqlite.exec(`
            CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
            CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'));
            CREATE TABLE Edges (
                id TEXT PRIMARY KEY,
                user_id TEXT,
                source TEXT NOT NULL,
                target TEXT NOT NULL,
                type TEXT NOT NULL,
                data TEXT NOT NULL
            );
            CREATE INDEX idx_edges_type ON Edges(type);
            CREATE INDEX idx_edges_target ON Edges(target);
        `);

        try {
            sqlite.prepare('INSERT OR REPLACE INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)').run(
                '@acme-orion',
                JSON.stringify({
                    id        : '@acme-orion',
                    label     : 'AgentIdentity',
                    properties: {
                        accountType : 'agent',
                        displayName : 'Orion',
                        githubLogin : '@acme-orion',
                        formerLogins: ['@acme-orion-old']
                    }
                })
            );
            GraphService.db = {storage: {db: sqlite}, nodes: new Map()};

            const presence   = await WakeSubscriptionService.whoIsOnline({verbose: true});
            const orionRow   = presence.agents.find(row => row.identity === '@acme-orion');
            expect(orionRow).toMatchObject({
                identity    : '@acme-orion',
                githubLogin : '@acme-orion',
                formerLogins: ['@acme-orion-old']
            });

            const identities = seatIdentities(() => [], () => presence.agents);
            expect(identities.byLogin('acme-orion-old')).toBe('@acme-orion');
            expect(identities.byLogin('@ACME-ORION-OLD')).toBe('@acme-orion');
            expect(identities.byLogin('neo-fable')).toBeNull();
        } finally {
            GraphService.db = originalDb;
            sqlite.close();
        }
    });

    test('seatIdentities distinguishes current GitHub login from canonical identity across both row orders and declines ambiguous login collisions', () => {
        const
            rowA = {identity: '@river',     name: 'River',     githubLogin: 'river-new',      formerLogins: ['river-old']},
            rowB = {identity: '@river-new', name: 'River New', githubLogin: 'second-current', formerLogins: []};

        for (const order of [[rowA, rowB], [rowB, rowA]]) {
            const identities = seatIdentities(() => [], () => order);

            // GitHub login lookups match current githubLogin deterministically in either row order
            expect(identities.byLogin('river-new')).toBe('@river');
            expect(identities.byLogin('@river-new')).toBe('@river');
            expect(identities.byLogin('second-current')).toBe('@river-new');
            expect(identities.byLogin('river-old')).toBe('@river');
            expect(identities.byLogin('river')).toBeNull();
            expect(identities.byLogin('lake')).toBeNull();

            // Canonical identity lookups match canonical identity deterministically in either row order
            expect(identities.byIdentity('@river')).toBe('@river');
            expect(identities.byIdentity('@river-new')).toBe('@river-new');
            expect(identities.byIdentity('@river-old')).toBe('@river');
            expect(identities.byIdentity('@second-current')).toBeNull();
            expect(identities.byIdentity('@lake')).toBeNull();

            // End-to-end PR attribution keeps GitHub account logins and @handle self-IDs separated
            const pr = (body, login) => ({
                number    : 42,
                headRefOid: 'a1',
                body,
                author    : {login},
                repository: {nameWithOwner: 'acme/app'},
                commits   : {nodes: []}
            });
            expect(normalizePullRequest(pr('Authored by @river (River, Model).', 'river-new'), identities).owner).toEqual({
                kind : 'seat',
                seat : '@river',
                login: 'river-new'
            });
            expect(normalizePullRequest(pr('Authored by @river-new (River New, Model).', 'second-current'), identities).owner).toEqual({
                kind : 'seat',
                seat : '@river-new',
                login: 'second-current'
            });
            expect(normalizePullRequest(pr('Authored by @river (External).', 'river'), identities).owner).toEqual({
                kind : 'outside',
                seat : null,
                login: 'river'
            });
        }

        // Shared social names disambiguate through the row's current GitHub login in either row order
        const sharedRows = [
            {identity: '@river',     name: 'River', githubLogin: 'river-new'},
            {identity: '@river-new', name: 'River', githubLogin: 'second-current'}
        ];
        for (const order of [sharedRows, [...sharedRows].reverse()]) {
            const identities = seatIdentities(() => [], () => order);
            expect(identities.byName('River', 'river-new')).toBe('@river');
            expect(identities.byName('River', 'second-current')).toBe('@river-new');
            expect(identities.byName('River', 'lake')).toBeNull();
        }

        // When a row omits githubLogin and its fallback login collides with another row's githubLogin, decline deterministically
        const collidingRows = [
            {identity: '@river',     name: 'River',     githubLogin: 'river-new'},
            {identity: '@river-new', name: 'River New'}
        ];
        for (const order of [collidingRows, [...collidingRows].reverse()]) {
            const identities = seatIdentities(() => [], () => order);
            expect(identities.byLogin('river-new')).toBeNull();
            expect(identities.byIdentity('@river')).toBe('@river');
            expect(identities.byIdentity('@river-new')).toBe('@river-new');
        }
    });

    test('a name two identities carry resolves only to the one the author is, in either row order (#1772)', () => {
        const rows = [{identity: '@neo-auto-nova', name: 'Nova'}, {identity: '@neo-rostered-nova', name: 'Nova'}];

        for (const order of [rows, [...rows].reverse()]) {
            const identities = seatIdentities(() => definitions, () => order);

            expect(identities.byName('Nova', 'neo-rostered-nova')).toBe('@neo-rostered-nova');
            expect(identities.byName('Nova', 'neo-auto-nova')).toBe('@neo-auto-nova');
            expect(identities.byName('Nova', 'someone-else')).toBeNull();
            expect(identities.byName('Nova')).toBeNull()
        }

        expect(seatIdentities(() => definitions, () => [{identity: '@neo-auto-solo', name: 'Solo'}]).byName('Solo', 'other'), 'a name one identity carries')
            .toBe('@neo-auto-solo')
    });

    test('a PR whose body names a shared name is owned by the seat whose account opened it, in either row order (#1772)', () => {
        const rows  = [{identity: '@neo-auto-nova', name: 'Nova'}, {identity: '@neo-rostered-nova', name: 'Nova'}, {identity: '@neo-third', name: 'Third'}],
              pr    = (body, login) => ({number: 7, headRefOid: 'a1', body, author: {login}, repository: {nameWithOwner: 'acme/app'}, commits: {nodes: []}}),
              owner = (login, identities, body = 'Authored by Nova (Model, Harness).') => normalizePullRequest(pr(body, login), identities).owner;

        for (const order of [rows, [...rows].reverse()]) {
            const identities = seatIdentities(() => [], () => order);

            expect(owner('neo-rostered-nova', identities)).toEqual({kind: 'seat', seat: '@neo-rostered-nova', login: 'neo-rostered-nova'});
            expect(owner('neo-auto-nova', identities)).toEqual({kind: 'seat', seat: '@neo-auto-nova', login: 'neo-auto-nova'});
            expect(owner('neo-third', identities), 'neither Nova opened it').toEqual({kind: 'unowned', seat: null, login: 'neo-third'})
        }

        const unique = seatIdentities(() => [], () => [{identity: '@neo-gemini-maryam', name: 'Maryam'}]);

        expect(owner('neo-gemini-maryam', unique, 'Authored by Maryam (Gemini 4 Carbon, Antigravity).'), 'a uniquely named auto-provisioned seat')
            .toEqual({kind: 'seat', seat: '@neo-gemini-maryam', login: 'neo-gemini-maryam'})
    });

    test('no token, an HTTP failure or a GraphQL error throws for the producer to record; data comes back as data', async () => {
        await expect(createGithubGraphqlQuery({token: null})('{x}', {})).rejects.toThrow(/no GitHub token/);

        const answering = payload => createGithubGraphqlQuery({token: 't', fetchImpl: async () => ({ok: payload.ok ?? true, status: payload.status ?? 200, json: async () => payload.body})});

        await expect(answering({ok: false, status: 502, body: null})('{x}', {})).rejects.toThrow(/answered 502/);
        await expect(answering({ok: false, status: 401, body: {message: 'Bad credentials'}})('{x}', {}), 'a refused PAT carries its status for the producer')
            .rejects.toMatchObject({status: 401});
        await expect(answering({body: {errors: [{message: 'rate limited'}]}})('{x}', {})).rejects.toThrow(/rate limited/);
        await expect(answering({body: {errors: [{type: 'INSUFFICIENT_SCOPES', message: "The 'login' field requires one of the following scopes: ['read:org']"}]}})('{x}', {}),
            'a missing scope answers 200, so it carries GitHub\'s error type for the producer (#1535)')
            .rejects.toMatchObject({status: 200, code: 'INSUFFICIENT_SCOPES'});
        expect(await answering({body: {data: {search: {nodes: []}}}})('{x}', {})).toEqual({search: {nodes: []}})
    });

    test('a server whose seats have no readable PAT still wires, and its pulse names each seat and the next step', async () => {
        const
            dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wire-')),
            bridge  = {};

        try {
            const wired = wireFleetOpenWorkSource({registry: {listAgents: () => definitions, getDataDir: () => dataDir, resolveCredential: () => null}, bridge, pulseMs: 3600000});

            await wired.producer.pulse();
            wired.stop();

            expect(bridge.openWorkSource).toBeDefined();
            expect(wired.producer.getState()).toMatchObject({
                coverage: 'unavailable',
                reason  : '@neo-opus-ada, @lab-seat, @idle-seat have no readable PAT: connect again with a current token for each'
            });
            expect(JSON.stringify(wired.producer.getState())).not.toMatch(/GH_TOKEN|GITHUB_TOKEN/)
        } finally {
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('a seat its identity node benches is benched; dark is not, and participation nobody could read stays owed (#916)', async () => {
        const
            seats   = [{id: 'ada', githubUsername: 'neo-opus-ada'}, {id: 'iris', githubUsername: '@neo-kimi-iris'}, {id: 'gpt', githubUsername: 'neo-gpt'}],
            benched = async readPresence => (await seatReaders({listDefinitions: () => seats, resolveCredential: () => null, readPresence})())
                .map(seat => [seat.seat, seat.benched]),
            answered = async () => ({agents: [
                {identity: '@neo-opus-ada',  state: 'dark',    signals: {participationStatus: 'active'}},
                {identity: '@neo-kimi-iris', state: 'benched', signals: {participationStatus: 'operator_benched', statusReason: 'the flatrate ended'}},
                {identity: '@neo-gpt',       state: 'online',  signals: {}}
            ]});

        expect(await benched(answered)).toEqual([['@neo-opus-ada', false], ['@neo-kimi-iris', true], ['@neo-gpt', false]]);

        for (const unanswered of [null, async () => ({}), async () => { throw new Error('plane who_is_online answer unreadable') }]) {
            expect((await benched(unanswered)).every(([, isBenched]) => !isBenched)).toBe(true)
        }
    });

    test('a server whose benched seats have no readable PAT reads complete over the seats that participate (#916)', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wire-'));

        try {
            const wired = wireFleetOpenWorkSource({
                registry    : {listAgents: () => definitions, getDataDir: () => dataDir, resolveCredential: id => id === 'ada' ? 'pat-ada' : null},
                bridge      : {},
                createQuery : () => async () => ({rateLimit: {cost: 1}, search: {pageInfo: {hasNextPage: false}, nodes: []}}),
                readPresence: async () => ({agents: ['@lab-seat', '@idle-seat'].map(identity => ({identity, state: 'benched', signals: {participationStatus: 'operator_benched'}}))}),
                pulseMs     : 3600000
            });

            await wired.producer.pulse();
            wired.stop();

            expect(wired.producer.getState()).toMatchObject({coverage: 'complete', reason: null});
            expect(wired.producer.getState().pulses.at(-1).unread).toEqual(['@lab-seat', '@idle-seat'])
        } finally {
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('each seat reads with its own PAT from the credential store, and no one token reads for every seat (#823, #1535)', async () => {
        const
            dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wire-')),
            tokens  = [],
            node    = {
                number                  : 7, headRefOid: 'a1', reviewDecision: 'REVIEW_REQUIRED', mergeable: 'MERGEABLE', isDraft: false,
                body                    : 'Authored by Ada (Claude).', author: {login: 'neo-opus-ada'}, repository: {nameWithOwner: 'acme/app'},
                reviewRequests          : {pageInfo: {hasNextPage: false}, nodes: []}, latestReviews: {pageInfo: {hasNextPage: false}, nodes: []},
                latestOpinionatedReviews: {pageInfo: {hasNextPage: false}, nodes: []}, commits: {nodes: [{commit: {oid: 'a1', statusCheckRollup: {state: 'SUCCESS'}}}]}
            },
            createQuery = token => async (text, {query: search}) => {
                tokens.push([token, search.match(/(?:author|review-requested):(\S+)/)[1]]);
                return {rateLimit: {cost: 1}, search: {pageInfo: {hasNextPage: false}, nodes: token === 'pat-ada' && search.includes('author:neo-opus-ada') ? [node] : []}}
            },
            registry = {listAgents: () => definitions, getDataDir: () => dataDir, resolveCredential: id => id === 'ada' ? 'pat-ada' : null};

        try {
            const wired = wireFleetOpenWorkSource({registry, bridge: {}, createQuery, pulseMs: 3600000});

            await wired.producer.pulse();
            wired.stop();

            expect(Object.keys(wired.producer.getState().snapshot.rows)).toEqual(['acme/app#7']);
            // every search ran as the seat whose work it reads
            expect([...new Set(tokens.map(([token, login]) => `${token}:${login}`))]).toEqual(['pat-ada:neo-opus-ada']);
            expect(wired.producer.getState().reason).toBe('@lab-seat, @idle-seat have no readable PAT: connect again with a current token for each');

            // a process-wide token is no reader: offered one, every search still runs as its own seat
            const offered = wireFleetOpenWorkSource({token: 'process-token', registry: {...registry, getDataDir: () => fs.mkdtempSync(path.join(dataDir, 'o-'))}, bridge: {}, createQuery, pulseMs: 3600000});

            tokens.length = 0;
            await offered.producer.pulse();
            offered.stop();

            expect([...new Set(tokens.map(([token]) => token))]).toEqual(['pat-ada'])
        } finally {
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('the published copy and cockpit share the pulse’s unexpired family and absence evidence', async () => {
        const
            dataDir  = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-copy-')),
            seats    = [definitions[0], {id: 'gpt', githubUsername: 'neo-gpt'}, definitions[2]],
            head     = 'a'.repeat(40),
            author   = {__typename: 'User', login: 'contributor', databaseId: 99},
            list     = (...nodes) => ({nodes, pageInfo: {hasNextPage: false}}),
            approved = (number, login) => {
                const opinion = {author: {login: 'neo-gpt'}, state: 'APPROVED', commit: {oid: head},
                    submittedAt: `2026-12-27T18:0${number}:00Z`};

                return {
                    number, headRefOid: head, repository: {nameWithOwner: 'acme/app'}, reviewDecision: 'APPROVED',
                    author: login ? {login} : author, authorAssociation: login ? 'MEMBER' : 'CONTRIBUTOR',
                    body: login ? `Authored by @${login} (Claude).` : 'Authored by Contributor (Gemini).',
                    baseRefOid: '0'.repeat(40), commitMessages: outsideCommitMessages({head, author}),
                    mergeable: login ? 'CONFLICTING' : 'MERGEABLE', closingIssuesReferences: list(),
                    reviewRequests: number === 2 ? list({requestedReviewer: {login: 'idle-seat'}}) : list(),
                    latestReviews: list(opinion), latestOpinionatedReviews: list(opinion),
                    commits: list({commit: {oid: head, statusCheckRollup: {state: 'SUCCESS'}}})
                }
            },
            query = async (text, {query: search}) => {
                const rows = text === OPEN_WORK_OUTSIDE_SNAPSHOT ? [approved(3)]
                    : text !== OPEN_WORK_SNAPSHOT ? []
                    : search.includes('author:idle-seat') ? [approved(1, 'idle-seat')]
                    : search.includes('author:neo-opus-ada') || search.includes('review-requested:idle-seat') ? [approved(2, 'neo-opus-ada')] : [];

                return {rateLimit: {cost: 1}, search: list(...rows)}
            };

        let ms = Date.parse('2026-12-27T18:30:00Z'), reads = 0, family = 'gpt', copy, wired;
        const publish = wireFleetOpenWorkCopy({now: () => ms, publish: async value => { copy = value }});

        try {
            wired = wireFleetOpenWorkSource({
                registry: {listAgents: () => seats, getDataDir: () => dataDir}, bridge: {}, query,
                now: () => new Date(ms), pulseMs: 3600000, onPulse: publish,
                readPresence: async () => {
                    reads++;
                    if (family === 'failed') throw new Error('offline');
                    return {agents: [
                        {identity: '@neo-gpt', family, name: 'Private roster name'},
                        {identity: '@idle-seat', family: 'claude', state: 'dark', wake: {state: 'undeliverable'}}
                    ]}
                }
            });

            const check = async (coverage, kind) => {
                const previous = reads;
                await wired.pulse();
                const read = wired.source.readOpenWork();

                expect(reads).toBe(previous + 1);
                expect(read.coverage).toBe(coverage);
                expect(copy.coverage).toBe(coverage);
                expect(copy.reason).toBe(read.reason);
                if (coverage === 'partial') expect(copy.reason).toContain('seat model families unavailable');
                expect(read.awaitingMerge.map(row => row.number)).toEqual(family === 'unknown' ? [] : [3]);
                expect(copy.seats['@neo-gpt']).toMatchObject({authoredComplete: coverage === 'complete', authored: [], reviewing: []});
                expect(copy.seats['@neo-opus-ada'].authored[0].holder.kind).toBe(kind);
                expect(copy.seats['@idle-seat'].reviewing[0].holder.kind).toBe(kind);
                for (const [seat, work] of Object.entries(read.seats)) {
                    for (const key of ['authored', 'reviewing']) {
                        expect(copy.seats[seat][key].map(row => row.holder)).toEqual(work[key].map(({holder: {role, kind}}) => ({role, kind})))
                    }
                }
                expect(JSON.stringify(copy)).not.toMatch(/Private roster name|seatFamilies|unclassifiedSeats|absentSeats|gitlabState/);
                ms += 60000
            };

            await check('complete', 'rebase');
            family = 'failed';
            await check('complete', 'rebase');
            ms++; // one millisecond past the retained observation’s two-minute limit
            await check('partial', 'await-merge-turn');
            family = null;
            await check('partial', 'rebase');
            family = 'unknown';
            await check('complete', 'rebase')
        } finally {
            await wired?.stop();
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('the bridge reads the producer\'s projection, and the state file carries it across a restart', async () => {
        const
            dataDir  = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wire-')),
            registry = {listAgents: () => definitions, getDataDir: () => dataDir},
            query    = async () => ({rateLimit: {cost: 1}, search: {pageInfo: {hasNextPage: false}, nodes: []}}),
            bridge   = {};

        try {
            const wired = wireFleetOpenWorkSource({registry, bridge, query, pulseMs: 3600000});

            await wired.producer.pulse();
            wired.stop();

            expect(bridge.openWorkSource.readOpenWork()).toMatchObject({state: 'ok', coverage: 'complete', seats: {}});
            expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'open-work.json'), 'utf8'))).toMatchObject({coverage: 'complete'});

            const restarted = wireFleetOpenWorkSource({registry, bridge: {}, query, pulseMs: 3600000});

            expect(restarted.producer.getState().observedAt).not.toBeNull();
            restarted.stop()
        } finally {
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('the served read names each pull request by the title the snapshot query returns', async () => {
        const
            dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-title-')),
            pr      = {
                number                  : 12,
                title                   : 'feat: the pane reads open work',
                isDraft                 : false,
                headRefOid              : 'c3',
                reviewDecision          : 'REVIEW_REQUIRED',
                mergeable               : 'MERGEABLE',
                body                    : 'Authored by Ada.',
                author                  : {login: 'neo-opus-ada'},
                repository              : {nameWithOwner: 'acme/app'},
                reviewRequests          : {pageInfo: {hasNextPage: false}, nodes: []},
                latestReviews           : {pageInfo: {hasNextPage: false}, nodes: []},
                latestOpinionatedReviews: {pageInfo: {hasNextPage: false}, nodes: []},
                commits                 : {nodes: [{commit: {oid: 'c3', statusCheckRollup: {state: 'FAILURE'}}}]}
            },
            query   = async (text, {query: search}) => ({rateLimit: {cost: 1}, search: {pageInfo: {hasNextPage: false}, nodes: search.includes('is:open') ? [pr] : []}}),
            bridge  = {};

        try {
            // the pulse's presence read is what names "Ada", the author line's seat
            const wired = wireFleetOpenWorkSource({
                registry    : {listAgents: () => definitions, getDataDir: () => dataDir},
                bridge,
                query,
                readPresence: async () => ({agents: [{identity: '@neo-opus-ada', name: 'Ada', signals: {}}]}),
                pulseMs     : 3600000
            });

            await wired.producer.pulse();
            wired.stop();

            expect(bridge.openWorkSource.readOpenWork().seats['@neo-opus-ada'].authored.map(({number, title}) => ({number, title})))
                .toEqual([{number: 12, title: 'feat: the pane reads open work'}])
        } finally {
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('only an absent state file is a first pulse; one that cannot be read or parsed throws', () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-store-'));

        try {
            const
                file  = path.join(dataDir, 'open-work.json'),
                store = fileStore(file);

            expect(store.load()).toBeNull();

            fs.writeFileSync(file, '{"snapshot": ');
            expect(() => store.load()).toThrow(SyntaxError);

            fs.rmSync(file);
            fs.mkdirSync(file);
            expect(() => store.load()).toThrow(/EISDIR/)
        } finally {
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('without a registry nothing is wired', () => {
        expect(wireFleetOpenWorkSource({})).toBeNull()
    });

    test('captures GitHub-Authentication-Token-Expiration as ISO-8601 UTC and projects credentialRefusal and tokenExpiresAt per seat (#1601)', async () => {
        // Three formats accepted defensively ('YYYY-MM-DD HH:MM:SS UTC', '±HHMM', ISO-8601 UTC); anything else returns null
        expect(parseGithubTokenExpiration('2026-10-07 19:07:53 UTC')).toBe('2026-10-07T19:07:53.000Z');
        expect(parseGithubTokenExpiration('2026-12-01 15:44:24 -0700')).toBe('2026-12-01T22:44:24.000Z');
        expect(parseGithubTokenExpiration('2026-12-01T08:30:00Z')).toBe('2026-12-01T08:30:00.000Z');

        // Absent or unparseable headers return null — never a guessed date
        for (const invalid of [null, undefined, '', '   ', 'never', '5', '2026-12-01', '2026-12-01 19:07:53', '2026-02-31 00:00:00 UTC', '2026-13-01 00:00:00 UTC']) {
            expect(parseGithubTokenExpiration(invalid), String(invalid)).toBeNull()
        }

        let throttledMode = '403-secondary';
        const
            dataDir       = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-1601-')),
            PAT_ADA       = 'ghp_ADA_EXPIRING_SECRET_1601',
            PAT_IDLE      = 'ghp_IDLE_REFUSED_SECRET_1601',
            PAT_THROTTLED = 'ghp_THROTTLED_WORKING_SECRET_1601',
            bridge        = {},
            seats         = [
                {id: 'ada',       githubUsername: 'neo-opus-ada',   metadata: {repo: {repoSlug: 'acme/app', cloneUrl: 'https://github.com/acme/app.git'}}},
                {id: 'empty',     githubUsername: 'idle-seat',      metadata: {}},
                {id: 'throttled', githubUsername: 'throttled-seat', metadata: {}}
            ],
            fetchImpl = async (url, {headers}) => {
                if (headers.Authorization === `Bearer ${PAT_ADA}`) {
                    return {
                        ok     : true,
                        status : 200,
                        headers: new Headers({'GitHub-Authentication-Token-Expiration': '2026-12-15 09:30:00 UTC'}),
                        json   : async () => ({data: {rateLimit: {cost: 1}, search: {pageInfo: {hasNextPage: false}, nodes: []}}})
                    }
                }
                if (headers.Authorization === `Bearer ${PAT_THROTTLED}`) {
                    if (throttledMode === '403-secondary') {
                        return {
                            ok     : false,
                            status : 403,
                            headers: new Headers({'retry-after': '60', 'x-ratelimit-remaining': '0'}),
                            json   : async () => ({message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.'})
                        }
                    }
                    return {
                        ok     : true,
                        status : 200,
                        headers: new Headers(),
                        json   : async () => ({errors: [{type: 'RATE_LIMITED', message: 'API rate limit exceeded'}]})
                    }
                }
                return {
                    ok     : false,
                    status : 401,
                    headers: new Headers(),
                    json   : async () => ({message: 'Bad credentials'})
                }
            };

        try {
            const wired = wireFleetOpenWorkSource({
                registry   : {
                    listAgents       : () => seats,
                    getDataDir       : () => dataDir,
                    resolveCredential: id => id === 'ada' ? PAT_ADA : (id === 'throttled' ? PAT_THROTTLED : PAT_IDLE)
                },
                bridge,
                createQuery: token => createGithubGraphqlQuery({token, fetchImpl}),
                pulseMs    : 3600000
            });

            await wired.producer.pulse();

            const projection = bridge.openWorkSource.readOpenWork();

            expect(projection.seats['@neo-opus-ada']).toEqual({
                authored         : [],
                reviewing        : [],
                credentialRefusal: null,
                tokenExpiresAt   : '2026-12-15T09:30:00.000Z'
            });
            expect(projection.seats['@idle-seat']).toEqual({
                authored         : [],
                reviewing        : [],
                credentialRefusal: {
                    surface: 'forge',
                    cause  : 'authentication-rejected',
                    verdict: 'refused',
                    status : 401,
                    reason : 'GitHub GraphQL answered 401: Bad credentials'
                },
                tokenExpiresAt: null
            });
            expect(projection.seats['@throttled-seat']).toEqual({
                authored         : [],
                reviewing        : [],
                credentialRefusal: {
                    surface: 'forge',
                    cause  : 'transport-unavailable',
                    verdict: 'unanswered',
                    status : 403,
                    reason : 'GitHub GraphQL answered 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.'
                },
                tokenExpiresAt: null
            });
            expect(Object.isFrozen(projection.seats['@idle-seat'].credentialRefusal)).toBe(true);
            expect(Object.isFrozen(projection.seats['@throttled-seat'].credentialRefusal)).toBe(true);

            throttledMode = '200-rate-limited';
            await wired.producer.pulse();
            await wired.stop();

            expect(bridge.openWorkSource.readOpenWork().seats['@throttled-seat'].credentialRefusal).toEqual({
                surface: 'forge',
                cause  : 'transport-unavailable',
                verdict: 'unanswered',
                status : 200,
                reason : 'GitHub GraphQL answered 200: API rate limit exceeded'
            });
            expect(JSON.stringify(projection)).not.toContain(PAT_ADA);
            expect(JSON.stringify(projection)).not.toContain(PAT_IDLE);
            expect(JSON.stringify(projection)).not.toContain(PAT_THROTTLED)
        } finally {
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('stalled readPresence falls back cleanly to retained identityRows inside rosterRetainedMaxAgeMs without stalling GitHub reads, and expires past it (#1842)', async () => {
        const
            dataDir        = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-presence-timeout-')),
            bridge         = {},
            pendingStalled = [],
            lines          = [],
            origLog        = console.log,
            node           = {
                number                  : 19, headRefOid: 'b2', reviewDecision: 'REVIEW_REQUIRED', mergeable: 'MERGEABLE', isDraft: false,
                body                    : 'Authored by Ada (Claude).', author: {login: 'neo-opus-ada'}, repository: {nameWithOwner: 'acme/app'},
                reviewRequests          : {pageInfo: {hasNextPage: false}, nodes: []}, latestReviews: {pageInfo: {hasNextPage: false}, nodes: []},
                latestOpinionatedReviews: {pageInfo: {hasNextPage: false}, nodes: []}, commits: {nodes: [{commit: {oid: 'b2', statusCheckRollup: {state: 'SUCCESS'}}}]}
            };
        let presenceCall = 0, clockMs = Date.now() - 200000;

        console.log = line => lines.push(String(line));

        try {
            const wired = wireFleetOpenWorkSource({
                registry         : {
                    listAgents       : () => definitions,
                    getDataDir       : () => dataDir,
                    resolveCredential: id => id === 'ada' ? 'pat-ada' : null
                },
                bridge,
                presenceTimeoutMs: 25,
                pulseMs          : 3600000,
                now              : () => new Date(clockMs),
                createQuery      : () => async (text, {query: search}) => ({
                    rateLimit: {cost: 1},
                    search   : {pageInfo: {hasNextPage: false}, nodes: search.includes('author:neo-opus-ada') ? [node] : []}
                }),
                readPresence     : () => {
                    presenceCall++;
                    if (presenceCall === 1) {
                        return Promise.resolve({
                            agents: [
                                {identity: '@neo-opus-ada', name: 'Ada', signals: {}},
                                {identity: '@lab-seat',     name: 'Lab', signals: {participationStatus: 'operator_benched'}},
                                {identity: '@idle-seat',    name: 'Idle', signals: {participationStatus: 'operator_benched'}}
                            ]
                        })
                    }
                    return new Promise(resolve => { pendingStalled.push(resolve) })
                }
            });

            // Pulse 1 warms retainedPresence synchronously from the first readPresence answer.
            await wired.producer.pulse();
            expect(wired.producer.getState()).toMatchObject({coverage: 'complete', reason: null});

            // Pulse 2 hangs in readPresence past presenceTimeoutMs=25 inside rosterRetainedMaxAgeMs and serves retained rows.
            clockMs += 60000;
            await wired.producer.pulse();
            expect(presenceCall).toBe(2);
            expect(wired.producer.getState()).toMatchObject({coverage: 'complete', reason: null});
            expect(wired.producer.getState().snapshot.rows['acme/app#19'].owner).toEqual({
                kind : 'seat',
                seat : '@neo-opus-ada',
                login: 'neo-opus-ada'
            });

            // Settling the stalled call late logs once through boundRosterRead and refreshes retainedPresence for Pulse 3.
            pendingStalled.shift()({
                agents: [
                    {identity: '@neo-opus-ada', name: 'AdaRenamed', signals: {participationStatus: 'operator_benched'}},
                    {identity: '@lab-seat',     name: 'Lab',        signals: {participationStatus: 'operator_benched'}},
                    {identity: '@idle-seat',    name: 'Idle',       signals: {participationStatus: 'operator_benched'}}
                ]
            });
            await Promise.resolve();
            await Promise.resolve();

            const lateLogs = lines.filter(line => line.startsWith('[fleet] roster open-work presence read answered after'));
            expect(lateLogs).toHaveLength(1);

            await wired.producer.pulse();
            expect(wired.producer.getState().pulses.at(-1).seats.find(row => row.seat === '@neo-opus-ada')?.benched).toBe(true);

            // 1 ms past fleet.rosterRetainedMaxAgeMs (120000 ms), stalled readPresence no longer serves expired rows.
            clockMs += 120001;
            await wired.producer.pulse();
            expect(presenceCall).toBe(4);
            expect(wired.producer.getState().pulses.at(-1).seats.find(row => row.seat === '@neo-opus-ada')?.benched).toBe(false);
            expect(bridge.openWorkSource.readOpenWork().state).toBe('ok');

            while (pendingStalled.length) {
                pendingStalled.shift()({agents: []});
            }
            await wired.stop();
        } finally {
            console.log = origLog;
            while (pendingStalled.length) {
                pendingStalled.shift()({agents: []});
            }
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('expired readPresence withholds unowned classification, preserves seats[id].authored, and emits zero unowned wakes across repeated timeouts (#1945)', async () => {
        const
            dataDir        = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-1945-')),
            bridge         = {},
            pendingStalled = [],
            origLog        = console.log,
            head           = '8'.repeat(40),
            seats          = [
                {id: 'maryam', githubUsername: 'neo-gemini-maryam', metadata: {repo: {repoSlug: 'acme/app', cloneUrl: 'https://github.com/acme/app.git'}}},
                {id: 'ada',    githubUsername: 'neo-opus-ada',      metadata: {repo: {repoSlug: 'acme/app', cloneUrl: 'https://github.com/acme/app.git'}}}
            ],
            pr             = {
                number                  : 22215,
                title                   : 'feat(vdom): flip DefaultConfig.useVdomWorker default to false (#22209)',
                headRefOid              : head,
                reviewDecision          : null,
                mergeable               : 'MERGEABLE',
                isDraft                 : false,
                body                    : 'Authored by Maryam (Gemini 4 Carbon, Antigravity).',
                author                  : {login: 'neo-gemini-maryam'},
                repository              : {nameWithOwner: 'acme/app'},
                closingIssuesReferences : {pageInfo: {hasNextPage: false}, nodes: []},
                reviewRequests          : {pageInfo: {hasNextPage: false}, nodes: []},
                latestReviews           : {pageInfo: {hasNextPage: false}, nodes: []},
                latestOpinionatedReviews: {pageInfo: {hasNextPage: false}, nodes: []},
                commits                 : {nodes: [{commit: {oid: head, statusCheckRollup: {state: 'SUCCESS'}}}]}
            },
            rosterPayload  = () => ({
                agents: [
                    {identity: '@neo-gemini-maryam', name: 'Maryam', signals: {participationStatus: 'active'}},
                    {identity: '@neo-shared-bob',    name: 'Bob',    signals: {participationStatus: 'active'}},
                    {identity: '@neo-opus-ada',      name: 'Ada',    signals: {participationStatus: 'operator_benched'}}
                ]
            });
        let clockMs = Date.parse('2026-11-26T04:15:00.000Z'), stall = false;

        expect(seatIdentities(() => seats, () => null).complete()).toBe(false);
        expect(seatIdentities(() => seats, () => null).byName('Maryam', 'neo-gemini-maryam')).toBeNull();
        expect(seatIdentities(() => seats, () => null).byLogin('neo-gemini-maryam')).toBe('@neo-gemini-maryam');
        expect(seatIdentities(() => seats, () => null).byLogin('unregistered-seat')).toBeNull();
        expect(seatIdentities(() => seats, () => []).complete()).toBe(true);

        console.log = () => {};

        try {
            const wired = wireFleetOpenWorkSource({
                registry         : {
                    listAgents       : () => seats,
                    getDataDir       : () => dataDir,
                    resolveCredential: () => 'pat-seat'
                },
                bridge,
                presenceTimeoutMs: 25,
                pulseMs          : 3600000,
                now              : () => new Date(clockMs),
                createQuery      : () => async (text, {query: search}) => ({
                    rateLimit: {cost: 1},
                    search   : {pageInfo: {hasNextPage: false}, nodes: search.includes('author:neo-gemini-maryam') && search.includes('is:open') ? [pr] : []}
                }),
                readPresence     : () => stall
                    ? new Promise(resolve => { pendingStalled.push(resolve) })
                    : Promise.resolve(rosterPayload())
            });

            // Pulse 1: quiet activation baseline with answered presence.
            await wired.producer.pulse();
            let plan = planOpenWorkWakes({
                state        : wired.producer.getState(),
                ledger       : null,
                now          : clockMs,
                quiet        : true,
                rotationSeats: ['@neo-gemini-maryam', '@neo-opus-ada'],
                routeOf      : () => 'reachable'
            });
            expect(plan.wakes).toEqual([]);

            // Transition PR from baseline by advancing to active round on a fresh non-baselined head or first active round:
            // simulate a fresh PR arrival on Pulse 2 with answered presence so Maryam holds route-review.
            const head2 = '9'.repeat(40);
            pr.headRefOid = head2;
            pr.commits = {nodes: [{commit: {oid: head2, statusCheckRollup: {state: 'SUCCESS'}}}]};
            clockMs += 60000;
            await wired.producer.pulse();
            plan = planOpenWorkWakes({
                state        : wired.producer.getState(),
                ledger       : plan.ledger,
                now          : clockMs,
                rotationSeats: ['@neo-gemini-maryam', '@neo-opus-ada'],
                routeOf      : () => 'reachable'
            });
            expect(plan.wakes.map(w => ({to: w.to, kind: w.kind}))).toEqual([{to: '@neo-gemini-maryam', kind: 'route-review'}]);
            expect(bridge.openWorkSource.readOpenWork().seats['@neo-gemini-maryam'].authored.map(r => r.number)).toEqual([22215]);

            // Pulse 3: 1 ms past rosterRetainedMaxAgeMs (120000 ms) with stalled readPresence.
            // Participation expires past the retention window, while seat authorship stays retained on a partial row with zero unowned wakes.
            stall = true;
            clockMs += 120001;
            await wired.producer.pulse();
            expect(wired.producer.getState().pulses.at(-1).seats.find(row => row.seat === '@neo-opus-ada')?.benched).toBe(false);
            expect(wired.producer.getState().snapshot.rows['acme/app#22215']).toMatchObject({
                owner  : {kind: 'seat', seat: '@neo-gemini-maryam', login: 'neo-gemini-maryam'},
                partial: true
            });
            expect(bridge.openWorkSource.readOpenWork().seats['@neo-gemini-maryam'].authored.map(r => r.number)).toEqual([22215]);

            plan = planOpenWorkWakes({
                state        : wired.producer.getState(),
                ledger       : plan.ledger,
                now          : clockMs,
                rotationSeats: ['@neo-gemini-maryam', '@neo-opus-ada'],
                routeOf      : () => 'reachable'
            });
            expect(plan.wakes).toEqual([]);

            // Pulse 4: readPresence answers again; Maryam's route-review holding was preserved across Pulse 3 so zero re-wakes fire.
            stall = false;
            clockMs += 60000;
            await wired.producer.pulse();
            expect(wired.producer.getState().snapshot.rows['acme/app#22215']).toMatchObject({
                owner  : {kind: 'seat', seat: '@neo-gemini-maryam', login: 'neo-gemini-maryam'},
                partial: false
            });
            plan = planOpenWorkWakes({
                state        : wired.producer.getState(),
                ledger       : plan.ledger,
                now          : clockMs,
                rotationSeats: ['@neo-gemini-maryam', '@neo-opus-ada'],
                routeOf      : () => 'reachable'
            });
            expect(plan.wakes).toEqual([]);

            // Pulse 5: second expired readPresence stall (~1h later in production) still emits zero unowned wakes.
            stall = true;
            clockMs += 120001;
            await wired.producer.pulse();
            plan = planOpenWorkWakes({
                state        : wired.producer.getState(),
                ledger       : plan.ledger,
                now          : clockMs,
                rotationSeats: ['@neo-gemini-maryam', '@neo-opus-ada'],
                routeOf      : () => 'reachable'
            });
            expect(plan.wakes).toEqual([]);

            // Pulse 6: changing Authored by Maryam -> Authored by Bob under the same login while presence stays unread
            // withholds Maryam from authored while keeping the row partial and emitting zero unowned wakes.
            pr.body = 'Authored by Bob (Gemini 4 Carbon, Antigravity).';
            clockMs += 60000;
            await wired.producer.pulse();
            expect(wired.producer.getState().snapshot.rows['acme/app#22215']).toMatchObject({
                owner        : {kind: 'unowned', seat: null, login: 'neo-gemini-maryam'},
                ownerName    : 'Bob',
                ownerComplete: false,
                partial      : true
            });
            expect(bridge.openWorkSource.readOpenWork().seats['@neo-gemini-maryam'].authored).toEqual([]);
            plan = planOpenWorkWakes({
                state        : {
                    ...wired.producer.getState(),
                    observedAt: new Date(clockMs).toISOString()
                },
                ledger       : plan.ledger,
                now          : clockMs,
                rotationSeats: ['@neo-gemini-maryam', '@neo-opus-ada'],
                routeOf      : () => 'reachable'
            });
            expect(plan.wakes).toEqual([]);

            // Pulse 7: once readPresence answers again, Bob resolves to @neo-shared-bob and appears in Bob's authored list.
            stall = false;
            clockMs += 60000;
            await wired.producer.pulse();
            expect(wired.producer.getState().snapshot.rows['acme/app#22215']).toMatchObject({
                owner        : {kind: 'seat', seat: '@neo-shared-bob', login: 'neo-gemini-maryam'},
                ownerName    : 'Bob',
                ownerComplete: true,
                partial      : false
            });
            expect(bridge.openWorkSource.readOpenWork().seats['@neo-shared-bob'].authored.map(r => r.number)).toEqual([22215]);
            expect(bridge.openWorkSource.readOpenWork().seats['@neo-gemini-maryam'].authored).toEqual([]);

            await wired.stop();
        } finally {
            console.log = origLog;
            while (pendingStalled.length) {
                pendingStalled.shift()({agents: []});
            }
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('rotationPresenceOf classifies known PRESENCE_STATES into active/reachable/inactive and returns null when presence is unavailable', () => {
        const presence = {
            agents: [
                {identity: '@neo-gemini-julia', state: 'online',         wake: {state: 'unknown'}},
                {identity: '@neo-gpt-sophie',   state: 'idle',           wake: {state: 'reachable'}},
                {identity: '@neo-opus-ada',     state: 'dark',           wake: {state: 'reachable'}},
                {identity: '@neo-opus-grace',   state: 'dark',           wake: {state: 'unknown'}},
                {identity: '@neo-opus-vega',    state: 'dark',           wake: {state: 'undeliverable'}},
                {identity: '@neo-kimi-iris',    state: 'benched',        wake: {state: 'unknown'}},
                {identity: '@neo-new-seat',     state: 'neverConnected', wake: {state: 'unknown'}},
                {state: 'dark', wake: {state: 'reachable'}}
            ]
        };

        expect(rotationPresenceOf(presence)).toEqual({
            '@neo-gemini-julia': 'active',
            '@neo-gpt-sophie'  : 'active',
            '@neo-opus-ada'    : 'reachable',
            '@neo-opus-grace'  : 'inactive',
            '@neo-opus-vega'   : 'inactive',
            '@neo-kimi-iris'   : 'inactive',
            '@neo-new-seat'    : 'inactive'
        });
        expect(absentOf(presence)).toEqual(['@neo-opus-grace', '@neo-opus-vega']);
        expect(rotationPresenceOf(null)).toBeNull();
        expect(rotationPresenceOf({})).toBeNull();
        expect(rotationPresenceOf({agents: []})).toBeNull();
        expect(rotationPresenceOf({agents: [{identity: '@neo-opus-ada', wake: {state: 'reachable'}}]})).toBeNull();
        expect(absentOf(null)).toEqual([])
    });
});
