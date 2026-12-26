import {setup} from '../../../../setup.mjs';

const appName = 'GitLabLaneReaderTest';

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

import {
    createGitLabGraphqlQuery,
    createGitLabIssueLaneFacts,
    createGitLabLaneReader,
    gitlabProjectsOf,
    normalizeGitLabForgeHost
} from '../../../../../../ai/services/fleet/gitlabLaneReader.mjs';
import {createFleetCockpitStatus}                                        from '../../../../../../ai/services/fleet/fleetCockpitStatus.mjs';
import {createFleetActivityReadSource, FLEET_LANE_OBSERVATION_INTERVAL} from '../../../../../../ai/services/fleet/fleetActivityComposer.mjs';
import {createFleetPrLaneActivitySnapshot}                               from '../../../../../../ai/services/fleet/fleetPrLaneActivityAdapter.mjs';
import {wireFleetActivityReadSource}                                     from '../../../../../../ai/services/fleet/wireFleetActivityReadSource.mjs';
import {FLEET_COCKPIT_SOURCES}                                           from '../../../../../../src/fleet/contract/cockpit.mjs';

const jsonResponse = (payload, {ok = true, status = 200, statusText = 'OK'} = {}) => ({
    ok,
    status,
    statusText,
    json: async () => payload
});

test.describe('gitlabLaneReader — GitLab forge lane facts & self-hosted reader', () => {
    const
        T0        = '2026-10-15T09:00:00.000Z',
        T1        = '2026-10-15T09:10:00.000Z',
        T2        = '2026-10-15T09:20:00.000Z',
        T3        = '2026-10-15T09:30:00.000Z',
        T4        = '2026-10-15T09:40:00.000Z',
        HOST      = 'https://gitlab.internal.example',
        OTHERHOST = 'https://gitlab.other.example:8443';

    test('createGitLabIssueLaneFacts maps GraphQL and REST issue payloads with assignments and [lane-claim] notes (AC-1)', () => {
        const facts = createGitLabIssueLaneFacts([
            {
                iid        : '42',
                title      : 'Harden self-hosted runner',
                state      : 'opened',
                projectPath: 'acme/platform/core',
                webUrl     : `${HOST}/acme/platform/core/-/issues/42`,
                updatedAt  : T2,
                assignees  : {nodes: [{username: 'neo-lab'}]},
                notes      : {nodes: [
                    {id: 'gid://gitlab/Note/1', author: {username: 'neo-lab'}, body: 'assigned to @neo-lab [lane-claim] system', createdAt: T4, system: true},
                    {id: 'gid://gitlab/Note/2', author: {username: 'neo-lab'}, body: '[lane-claim] taking #42 — glpat-secret-must-not-leak', createdAt: T1, system: false},
                    {id: 'gid://gitlab/Note/3', author: {username: 'Neo-Lab'}, body: 'lane-state: next-lane on #42', createdAt: T3, system: false}
                ]}
            },
            {
                iid       : 43,
                title     : 'REST payload issue',
                state     : 'opened',
                web_url   : `${HOST}/acme/ops/-/issues/43`,
                updated_at: T4,
                assignees : [{username: 'neo-lab'}],
                notes     : [{id: 99, author: {username: 'other-seat'}, body: 'claiming #43', created_at: T2, system: false}]
            },
            {
                iid        : '44',
                title      : 'Closed issue must be ignored',
                state      : 'closed',
                projectPath: 'acme/platform/core',
                updatedAt  : '2026-10-15T12:00:00.000Z',
                assignees  : {nodes: [{username: 'neo-lab'}]},
                notes      : {nodes: [{id: 'gid://gitlab/Note/9', author: {username: 'neo-lab'}, body: '[lane-claim] done', createdAt: '2026-10-15T11:55:00.000Z', system: false}]}
            }
        ], {capturedAt: T4, forgeHost: HOST});

        expect(facts.claims).toEqual([
            {
                agentId   : 'Neo-Lab',
                forge     : 'gitlab',
                forgeHost : HOST,
                issue     : 'acme/platform/core#42',
                line      : 'acme/platform/core#42 Harden self-hosted runner',
                occurredAt: T3,
                source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane
            },
            {
                agentId   : 'other-seat',
                forge     : 'gitlab',
                forgeHost : HOST,
                issue     : 'acme/ops#43',
                line      : 'acme/ops#43 REST payload issue',
                occurredAt: T2,
                source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane
            }
        ]);
        expect(facts.assignments).toEqual([
            {
                agentId   : 'neo-lab',
                forge     : 'gitlab',
                forgeHost : HOST,
                issue     : 'acme/ops#43',
                line      : 'acme/ops#43 REST payload issue',
                occurredAt: T4,
                source    : FLEET_COCKPIT_SOURCES.gitlabIssue
            }
        ]);
        expect(JSON.stringify(facts)).not.toContain('glpat-secret-must-not-leak');
        expect(JSON.stringify(facts)).not.toContain('system')
    });

    test('targets the seat\'s explicit self-hosted forgeHost and never assumes gitlab.com (AC-3)', async () => {
        const requests = [];
        const fetchImpl = async (url, init) => {
            requests.push({url, method: init.method, headers: init.headers, redirect: init.redirect, body: JSON.parse(init.body)});

            if (url === `${HOST}/api/graphql`) {
                return jsonResponse({
                    data: {
                        project: {
                            fullPath: 'corp/sub/app',
                            issues  : {nodes: [{
                                iid      : '17',
                                title    : 'Self-hosted issue',
                                state    : 'opened',
                                updatedAt: T2,
                                assignees: {nodes: [{username: 'neo-lab'}]},
                                notes    : {nodes: [{id: 'gid://gitlab/Note/17', author: {username: 'neo-lab'}, body: '[lane-claim] working #17', createdAt: T1, system: false}]}
                            }]}
                        }
                    }
                })
            }

            if (url === `${OTHERHOST}/api/graphql`) {
                return jsonResponse({
                    data: {
                        issues: {nodes: [{
                            iid      : '5',
                            title    : 'Assigned across projects',
                            state    : 'opened',
                            reference: 'team/service#5',
                            updatedAt: T3,
                            assignees: {nodes: [{username: 'neo-lab-port'}]},
                            notes    : {nodes: []}
                        }]}
                    }
                })
            }

            throw new Error(`unexpected URL ${url}`)
        };

        const reader = createGitLabLaneReader({
            listDefinitions: () => [
                {
                    id            : 'lab-selfhosted',
                    githubUsername: 'neo-lab',
                    forge         : 'gitlab',
                    forgeHost     : `${HOST}/`,
                    metadata      : {
                        repo : {repoSlug: 'corp/sub/app', forge: 'gitlab', cloneUrl: `${HOST}/corp/sub/app.git`},
                        repos: [
                            {repoSlug: 'foreign/repo', forge: 'gitlab', cloneUrl: 'https://gitlab.com/foreign/repo.git'},
                            {repoSlug: 'neomjs/neo', forge: 'github', cloneUrl: 'https://github.com/neomjs/neo.git'}
                        ]
                    }
                },
                {
                    id            : 'lab-port',
                    githubUsername: 'neo-lab-port',
                    forge         : 'gitlab',
                    forgeHost     : OTHERHOST
                },
                {
                    id            : 'gh-seat',
                    githubUsername: 'neo-gpt'
                }
            ],
            resolveCredential: id => ({'lab-selfhosted': 'glpat-internal-1', 'lab-port': 'glpat-port-2'})[id] ?? null,
            fetchImpl,
            now              : () => Date.parse(T4)
        });

        const snapshot = await reader();

        expect(requests.map(req => [req.url, req.method, req.headers.Authorization, req.redirect])).toEqual([
            [`${HOST}/api/graphql`,      'POST', 'Bearer glpat-internal-1', 'error'],
            [`${OTHERHOST}/api/graphql`, 'POST', 'Bearer glpat-port-2',     'error']
        ]);
        expect(requests.some(req => new URL(req.url).hostname === 'gitlab.com')).toBe(false);
        expect(requests[0].body.variables).toEqual({fullPath: 'corp/sub/app', first: 50});
        expect(requests[1].body.variables).toEqual({assigneeUsernames: ['neo-lab-port'], first: 50});

        expect(snapshot.capability).toEqual({
            source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane,
            state     : 'wired',
            confidence: 'observed',
            reason    : null,
            capturedAt: T4
        });
        expect(snapshot.seats['lab-selfhosted']).toMatchObject({state: 'wired', confidence: 'observed', reason: null});
        expect(snapshot.seats['lab-port']).toMatchObject({state: 'wired', confidence: 'observed', reason: null});
        expect(snapshot.claims).toEqual([{
            agentId   : 'neo-lab',
            forge     : 'gitlab',
            forgeHost : HOST,
            issue     : 'corp/sub/app#17',
            line      : 'corp/sub/app#17 Self-hosted issue',
            occurredAt: T1,
            source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane
        }]);
        expect(snapshot.assignments).toEqual([
            {
                agentId   : 'neo-lab',
                forge     : 'gitlab',
                forgeHost : HOST,
                issue     : 'corp/sub/app#17',
                line      : 'corp/sub/app#17 Self-hosted issue',
                occurredAt: T2,
                source    : FLEET_COCKPIT_SOURCES.gitlabIssue
            },
            {
                agentId   : 'neo-lab-port',
                forge     : 'gitlab',
                forgeHost : OTHERHOST,
                issue     : 'team/service#5',
                line      : 'team/service#5 Assigned across projects',
                occurredAt: T3,
                source    : FLEET_COCKPIT_SOURCES.gitlabIssue
            }
        ])
    });

    test('returns null with zero fetches on GitHub-only fleets, and refuses missing/invalid forgeHost without defaulting to gitlab.com', async () => {
        let calls = 0;
        const fetchImpl = async () => { calls++; return jsonResponse({data: {}}) };

        const githubOnly = createGitLabLaneReader({
            listDefinitions  : () => [{id: 'gh', githubUsername: 'neo-gpt'}],
            resolveCredential: () => 'ghp_unused',
            fetchImpl
        });

        expect(await githubOnly()).toBeNull();
        expect(calls).toBe(0);

        const badHostReader = createGitLabLaneReader({
            listDefinitions: () => [
                {id: 'no-host', githubUsername: 'lab-a', forge: 'gitlab'},
                {id: 'http-host', githubUsername: 'lab-b', forge: 'gitlab', forgeHost: 'http://gitlab.internal.example'}
            ],
            resolveCredential: () => 'glpat-unused',
            fetchImpl,
            now              : () => Date.parse(T4)
        });

        const degraded = await badHostReader();

        expect(calls).toBe(0);
        expect(degraded.capability.state).toBe('degraded');
        expect(degraded.seats['no-host']).toMatchObject({state: 'degraded', reason: "missing or invalid GitLab 'forgeHost'"});
        expect(degraded.seats['http-host']).toMatchObject({state: 'degraded', reason: "missing or invalid GitLab 'forgeHost'"});
        expect(normalizeGitLabForgeHost('https://user:pass@gitlab.internal.example')).toBeNull();
        expect(gitlabProjectsOf({forge: 'gitlab', forgeHost: 'http://insecure.example', metadata: {repo: {repoSlug: 'a/b', forge: 'gitlab'}}})).toEqual([]);
        await expect(createGitLabGraphqlQuery({forgeHost: '', token: 'glpat-x', fetchImpl})('query {}')).rejects.toThrow(/forgeHost/)
    });

    test('isolates seat failures, redacts credentials, and keeps healthy GitLab seats wired', async () => {
        const fetchImpl = async (url, init) => {
            if (init.headers.Authorization === 'Bearer glpat-good') {
                return jsonResponse({
                    data: {
                        project: {
                            fullPath: 'acme/app',
                            issues  : {nodes: [{
                                iid      : '9',
                                title    : 'Healthy lane',
                                state    : 'opened',
                                updatedAt: T2,
                                assignees: {nodes: [{username: 'Neo-Good'}, {username: 'neo-nopat'}]},
                                notes    : {nodes: []}
                            }]}
                        }
                    }
                })
            }

            throw new Error('502 upstream failed with Authorization: Bearer glpat-leaked-token-12345')
        };

        const reader = createGitLabLaneReader({
            listDefinitions: () => [
                {id: 'good',  githubUsername: 'neo-good',  forge: 'gitlab', forgeHost: HOST, metadata: {repo: {repoSlug: 'acme/app', forge: 'gitlab'}}},
                {id: 'nopat', githubUsername: 'neo-nopat', forge: 'gitlab', forgeHost: HOST, metadata: {repo: {repoSlug: 'acme/app', forge: 'gitlab'}}},
                {id: 'down',  githubUsername: 'neo-down',  forge: 'gitlab', forgeHost: OTHERHOST, metadata: {repo: {repoSlug: 'acme/down', forge: 'gitlab'}}}
            ],
            resolveCredential: id => ({good: 'glpat-good', down: 'glpat-leaked-token-12345'})[id] ?? null,
            fetchImpl,
            now              : () => Date.parse(T4)
        });

        const snapshot = await reader();

        expect(snapshot.seats.good).toMatchObject({state: 'wired', confidence: 'observed', reason: null});
        expect(snapshot.seats.nopat).toMatchObject({state: 'degraded', reason: 'no GitLab PAT stored for this seat'});
        expect(snapshot.seats.down.state).toBe('degraded');
        expect(snapshot.seats.down.reason).not.toContain('glpat-leaked-token-12345');
        expect(snapshot.capability.state).toBe('degraded');
        // good's PAT never lends facts to nopat, and Neo-Good normalizes to seat login neo-good
        expect(snapshot.assignments.map(fact => fact.agentId)).toEqual(['neo-good'])
    });

    test('end-to-end through wireFleetActivityReadSource -> composer -> cockpit: GitLab lane line, wired forgeLane, newest-wins fold, private sharing, and GitHub unchanged (AC-1, AC-2, AC-3, AC-4)', async () => {
        const fetchedUrls = [];
        let   at          = Date.parse(T4);
        let   a2aPolicy   = 'private';
        let   a2aMessages = [];

        const agents = [
            {id: 'lab-assigned', githubUsername: 'lab-assigned', forge: 'gitlab', forgeHost: HOST, metadata: {repo: {repoSlug: 'acme/core', forge: 'gitlab', cloneUrl: `${HOST}/acme/core.git`}}},
            {id: 'lab-comment',  githubUsername: 'lab-comment',  forge: 'gitlab', forgeHost: HOST, metadata: {repo: {repoSlug: 'acme/core', forge: 'gitlab', cloneUrl: `${HOST}/acme/core.git`}}},
            {id: 'lab-a2a',      githubUsername: 'lab-a2a',      forge: 'gitlab', forgeHost: HOST, metadata: {repo: {repoSlug: 'acme/core', forge: 'gitlab', cloneUrl: `${HOST}/acme/core.git`}}},
            {id: 'lab-other',    githubUsername: 'lab-assigned', forge: 'gitlab', forgeHost: OTHERHOST, metadata: {repo: {repoSlug: 'other/app', forge: 'gitlab', cloneUrl: `${OTHERHOST}/other/app.git`}}},
            {id: 'gh-seat',      githubUsername: 'neo-gpt'}
        ];

        const fetchImpl = async url => {
            fetchedUrls.push(url);

            if (url === `${HOST}/api/graphql`) {
                return jsonResponse({
                    data: {
                        project: {
                            fullPath: 'acme/core',
                            issues  : {nodes: [
                                {
                                    iid      : '101',
                                    title    : 'Assigned GitLab issue',
                                    state    : 'opened',
                                    updatedAt: T2,
                                    assignees: {nodes: [{username: 'lab-assigned'}, {username: 'lab-comment'}]},
                                    notes    : {nodes: [
                                        {id: 'gid://gitlab/Note/1', author: {username: 'lab-comment'}, body: '[lane-claim] claiming #101', createdAt: T3, system: false}
                                    ]}
                                },
                                {
                                    iid      : '102',
                                    title    : 'Older GitLab note issue',
                                    state    : 'opened',
                                    updatedAt: T1,
                                    assignees: {nodes: [{username: 'lab-a2a'}]},
                                    notes    : {nodes: [
                                        {id: 'gid://gitlab/Note/2', author: {username: 'lab-a2a'}, body: '[lane-claim] taking #102', createdAt: T1, system: false}
                                    ]}
                                }
                            ]}
                        }
                    }
                })
            }

            if (url === `${OTHERHOST}/api/graphql`) {
                return jsonResponse({data: {project: {fullPath: 'other/app', issues: {nodes: []}}}})
            }

            throw new Error(`unexpected host ${url}`)
        };

        const readGitLabLanes = createGitLabLaneReader({
            listDefinitions  : () => agents,
            resolveCredential: id => id.startsWith('lab-') ? `glpat-${id}` : null,
            fetchImpl,
            now              : () => at
        });

        const githubIssue = {
            repoSlug: 'neo-agent-brain', number: 1046,
            meta    : {id: 1046, title: 'GitHub roster lane', state: 'OPEN', assignees: ['neo-gpt'], createdAt: T0, updatedAt: T2},
            content : `# GitHub roster lane\n\n### @neo-gpt - ${T1}\n\n[lane-claim] taking #1046\n`
        };

        const source = wireFleetActivityReadSource({
            bridge               : {},
            createSource         : options => createFleetActivityReadSource({...options, now: () => at}),
            listMessages         : async args => ({
                messages  : args.observer ? a2aMessages : [],
                totalCount: args.observer ? a2aMessages.length : 0,
                truncated : false, nextOffset: null, limit: args.limit, offset: args.offset ?? 0,
                ...(args.observer && {observation: {admissionKey: `key-${a2aPolicy}`, clamped: a2aPolicy !== 'team', planeId: 'plane', policy: a2aPolicy, scope: args.observer.scope, viewer: '@tobiu'}})
            }),
            readPrLane           : async () => createFleetPrLaneActivitySnapshot({issues: [githubIssue], capturedAt: T4}),
            readGitLabLanes,
            resolveViewerIdentity: () => '@tobiu'
        });

        // First read: team sharing OFF (private, empty A2A). GitLab assignment + note still populate lanes.
        await source.readActivitySnapshot();

        expect(fetchedUrls.every(url => url === `${HOST}/api/graphql` || url === `${OTHERHOST}/api/graphql`)).toBe(true);
        expect(fetchedUrls.some(url => new URL(url).hostname === 'gitlab.com')).toBe(false);

        const privateRoster = createFleetCockpitStatus({agents, laneStatus: source.readHeldLaneSnapshot()});

        expect(privateRoster.rows.map(row => [row.id, row.laneLine, row.laneClaimedAt, row.laneSource, row.sources.forgeLane.state, row.sources.forgeLane.source])).toEqual([
            ['lab-assigned', 'acme/core#101 Assigned GitLab issue',   null, {source: FLEET_COCKPIT_SOURCES.gitlabIssue,       confidence: 'inferred'}, 'wired', FLEET_COCKPIT_SOURCES.gitlabCommentLane],
            ['lab-comment',  'acme/core#101 Assigned GitLab issue',   T3,   {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, confidence: 'observed'}, 'wired', FLEET_COCKPIT_SOURCES.gitlabCommentLane],
            ['lab-a2a',      'acme/core#102 Older GitLab note issue', T1,   {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, confidence: 'observed'}, 'wired', FLEET_COCKPIT_SOURCES.gitlabCommentLane],
            // Same login on OTHERHOST sees no lane from HOST (strict host isolation)
            ['lab-other',    null,                                    null, null,                                                                      'wired', FLEET_COCKPIT_SOURCES.gitlabCommentLane],
            // GitHub seat completely unchanged
            ['gh-seat',      'neo-agent-brain#1046 GitHub roster lane', T1, {source: FLEET_COCKPIT_SOURCES.commentLane,       confidence: 'observed'}, 'wired', FLEET_COCKPIT_SOURCES.commentLane]
        ]);

        // Second read: team sharing ON with newer A2A claim for lab-a2a (T3 > T1) and older A2A claim for lab-comment (T2 < T3)
        a2aPolicy   = 'team';
        a2aMessages = [
            {messageId: 'MESSAGE:lab-a2a@T3',     from: '@lab-a2a',     to: 'AGENT:*', sentAt: T3, subject: '[lane-claim] A2A wins for lab-a2a'},
            {messageId: 'MESSAGE:lab-comment@T2', from: '@lab-comment', to: 'AGENT:*', sentAt: T2, subject: '[lane-claim] older A2A for lab-comment'}
        ];
        at += FLEET_LANE_OBSERVATION_INTERVAL;
        await source.readActivitySnapshot();

        const teamRoster = createFleetCockpitStatus({agents, laneStatus: source.readHeldLaneSnapshot()});

        expect(teamRoster.rows.map(row => [row.id, row.laneLine, row.laneClaimedAt, row.laneSource])).toEqual([
            ['lab-assigned', 'acme/core#101 Assigned GitLab issue',    null, {source: FLEET_COCKPIT_SOURCES.gitlabIssue,       confidence: 'inferred'}],
            ['lab-comment',  'acme/core#101 Assigned GitLab issue',    T3,   {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, confidence: 'observed'}],
            ['lab-a2a',      '[lane-claim] A2A wins for lab-a2a',      T3,   {source: FLEET_COCKPIT_SOURCES.a2a,               confidence: 'observed'}],
            ['lab-other',    null,                                     null, null],
            ['gh-seat',      'neo-agent-brain#1046 GitHub roster lane', T1,  {source: FLEET_COCKPIT_SOURCES.commentLane,       confidence: 'observed'}]
        ]);

        // Third read: A2A release at T4 ends lab-comment's T3 GitLab note claim; open GitLab assignment fills as inferred
        a2aMessages = [
            {messageId: 'MESSAGE:lab-comment@T4', from: '@lab-comment', to: 'AGENT:*', sentAt: T4, subject: '[claim-corrected] releasing lane'}
        ];
        at += FLEET_LANE_OBSERVATION_INTERVAL;
        await source.readActivitySnapshot();

        const releasedRoster = createFleetCockpitStatus({agents, laneStatus: source.readHeldLaneSnapshot()});
        const releasedRow    = releasedRoster.rows.find(row => row.id === 'lab-comment');

        expect(releasedRow).toMatchObject({
            laneLine     : 'acme/core#101 Assigned GitLab issue',
            laneClaimedAt: null,
            laneSource   : {source: FLEET_COCKPIT_SOURCES.gitlabIssue, confidence: 'inferred'},
            sources      : {forgeLane: {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, state: 'wired', confidence: 'observed', reason: null}}
        })
    })
});
