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
import {
    LIST_ASSIGNED_LANE_ISSUES,
    LIST_PROJECT_ISSUE_NOTES,
    LIST_PROJECT_LANE_ISSUES
} from '../../../../../../ai/services/gitlab-workflow/queries/issueQueries.mjs';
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

const issuePage = (nodes = [], {hasNextPage = false, endCursor = null} = {}) => ({
    pageInfo: {hasNextPage, endCursor},
    nodes
});

const notePage = (nodes = [], {hasPreviousPage = false, startCursor = null} = {}) => ({
    pageInfo: {hasPreviousPage, startCursor},
    nodes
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
                            issues  : issuePage([{
                                iid      : '17',
                                title    : 'Self-hosted issue',
                                state    : 'opened',
                                updatedAt: T2,
                                assignees: {nodes: [{username: 'neo-lab'}]},
                                notes    : notePage([{id: 'gid://gitlab/Note/17', author: {username: 'neo-lab'}, body: '[lane-claim] working #17', createdAt: T1, system: false}])
                            }])
                        }
                    }
                })
            }

            if (url === `${OTHERHOST}/api/graphql`) {
                return jsonResponse({
                    data: {
                        issues: issuePage([{
                            iid      : '5',
                            title    : 'Assigned across projects',
                            state    : 'opened',
                            reference: 'team/service#5',
                            updatedAt: T3,
                            assignees: {nodes: [{username: 'neo-lab-port'}]},
                            notes    : notePage([])
                        }])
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
        expect(requests[0].body.variables).toEqual({fullPath: 'corp/sub/app', first: 50, after: null, notesLimit: 50});
        expect(requests[1].body.variables).toEqual({assigneeUsernames: ['neo-lab-port'], first: 50, after: null, notesLimit: 50});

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
                            issues  : issuePage([{
                                iid      : '9',
                                title    : 'Healthy lane',
                                state    : 'opened',
                                updatedAt: T2,
                                assignees: {nodes: [{username: 'Neo-Good'}, {username: 'neo-nopat'}]},
                                notes    : notePage([])
                            }])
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
                            issues  : issuePage([
                                {
                                    iid      : '101',
                                    title    : 'Assigned GitLab issue',
                                    state    : 'opened',
                                    updatedAt: T2,
                                    assignees: {nodes: [{username: 'lab-assigned'}, {username: 'lab-comment'}]},
                                    notes    : notePage([
                                        {id: 'gid://gitlab/Note/1', author: {username: 'lab-comment'}, body: '[lane-claim] claiming #101', createdAt: T3, system: false}
                                    ])
                                },
                                {
                                    iid      : '102',
                                    title    : 'Older GitLab note issue',
                                    state    : 'opened',
                                    updatedAt: T1,
                                    assignees: {nodes: [{username: 'lab-a2a'}]},
                                    notes    : notePage([
                                        {id: 'gid://gitlab/Note/2', author: {username: 'lab-a2a'}, body: '[lane-claim] taking #102', createdAt: T1, system: false}
                                    ])
                                }
                            ])
                        }
                    }
                })
            }

            if (url === `${OTHERHOST}/api/graphql`) {
                return jsonResponse({data: {project: {fullPath: 'other/app', issues: issuePage([])}}})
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
    });

    test('GraphQL lane queries carry forward issue and backward note pageInfo cursors', () => {
        for (const query of [LIST_PROJECT_LANE_ISSUES, LIST_ASSIGNED_LANE_ISSUES]) {
            expect(query).toContain('$after: String');
            expect(query).toContain('$notesLimit: Int');
            expect(query).toContain('hasNextPage');
            expect(query).toContain('endCursor');
            expect(query).toContain('hasPreviousPage');
            expect(query).toContain('startCursor')
        }

        expect(LIST_PROJECT_ISSUE_NOTES).toContain('$before: String');
        expect(LIST_PROJECT_ISSUE_NOTES).toContain('hasPreviousPage');
        expect(LIST_PROJECT_ISSUE_NOTES).toContain('startCursor')
    });

    test('follows issue and note cursors onto page 2 across both query paths and projects wired claims through createFleetCockpitStatus', async () => {
        const calls = [];
        const agents = [
            {
                id            : 'lab-proj-p2',
                githubUsername: 'lab-proj-p2',
                forge         : 'gitlab',
                forgeHost     : HOST,
                metadata      : {repo: {repoSlug: 'acme/core', forge: 'gitlab', cloneUrl: `${HOST}/acme/core.git`}}
            },
            {
                id            : 'lab-assigned-p2',
                githubUsername: 'lab-assigned-p2',
                forge         : 'gitlab',
                forgeHost     : OTHERHOST
            }
        ];

        const reader = createGitLabLaneReader({
            listDefinitions  : () => agents,
            resolveCredential: id => `glpat-${id}`,
            createQuery      : ({forgeHost}) => async (query, variables) => {
                calls.push({forgeHost, query, variables});

                if (query === LIST_PROJECT_LANE_ISSUES) {
                    if (variables.after === null) {
                        return {
                            project: {
                                fullPath: 'acme/core',
                                issues  : issuePage([
                                    {
                                        iid      : '10',
                                        title    : 'Page one noise issue',
                                        state    : 'opened',
                                        updatedAt: T1,
                                        assignees: {nodes: [{username: 'someone-else'}]},
                                        notes    : notePage([])
                                    }
                                ], {hasNextPage: true, endCursor: 'proj-cursor-2'})
                            }
                        }
                    }

                    if (variables.after === 'proj-cursor-2') {
                        return {
                            project: {
                                fullPath: 'acme/core',
                                issues  : issuePage([
                                    {
                                        iid      : '20',
                                        title    : 'Page two project lane',
                                        state    : 'opened',
                                        updatedAt: T2,
                                        assignees: {nodes: []},
                                        notes    : notePage([
                                            {id: 'gid://gitlab/Note/201', author: {username: 'someone-else'}, body: 'chatter on latest page', createdAt: T3, system: false}
                                        ], {hasPreviousPage: true, startCursor: 'note-cursor-2'})
                                    }
                                ], {hasNextPage: false, endCursor: null})
                            }
                        }
                    }
                }

                if (query === LIST_PROJECT_ISSUE_NOTES && variables.fullPath === 'acme/core' && variables.iid === '20' && variables.before === 'note-cursor-2') {
                    return {
                        project: {
                            issue: {
                                notes: notePage([
                                    {id: 'gid://gitlab/Note/200', author: {username: 'lab-proj-p2'}, body: '[lane-claim] taking #20 on note page 2', createdAt: T2, system: false}
                                ], {hasPreviousPage: false, startCursor: null})
                            }
                        }
                    }
                }

                if (query === LIST_ASSIGNED_LANE_ISSUES) {
                    if (variables.after === null) {
                        return {
                            issues: issuePage([
                                {
                                    iid      : '30',
                                    title    : 'Assigned page one issue',
                                    state    : 'opened',
                                    reference: 'team/svc#30',
                                    updatedAt: T1,
                                    assignees: {nodes: [{username: 'lab-assigned-p2'}]},
                                    notes    : notePage([])
                                }
                            ], {hasNextPage: true, endCursor: 'assigned-cursor-2'})
                        }
                    }

                    if (variables.after === 'assigned-cursor-2') {
                        return {
                            issues: issuePage([
                                {
                                    iid      : '31',
                                    title    : 'Assigned page two claim',
                                    state    : 'opened',
                                    reference: 'team/svc#31',
                                    updatedAt: T3,
                                    assignees: {nodes: [{username: 'lab-assigned-p2'}]},
                                    notes    : notePage([
                                        {id: 'gid://gitlab/Note/311', author: {username: 'reviewer'}, body: 'looks good', createdAt: T4, system: false}
                                    ], {hasPreviousPage: true, startCursor: 'assigned-note-2'})
                                }
                            ], {hasNextPage: false, endCursor: null})
                        }
                    }
                }

                if (query === LIST_PROJECT_ISSUE_NOTES && variables.fullPath === 'team/svc' && variables.iid === '31' && variables.before === 'assigned-note-2') {
                    return {
                        project: {
                            issue: {
                                notes: notePage([
                                    {id: 'gid://gitlab/Note/310', author: {username: 'lab-assigned-p2'}, body: '[lane-claim] claiming #31', createdAt: T3, system: false}
                                ], {hasPreviousPage: false, startCursor: null})
                            }
                        }
                    }
                }

                throw new Error(`unexpected query ${JSON.stringify(variables)}`)
            },
            now: () => Date.parse(T4)
        });

        const gitlab   = await reader();
        const snapshot = createFleetCockpitStatus({agents, laneStatus: {gitlab}});

        expect(calls).toHaveLength(6);
        expect(gitlab.capability).toMatchObject({state: 'wired', confidence: 'observed', reason: null});
        expect(snapshot.rows.map(row => [row.id, row.laneLine, row.laneClaimedAt, row.laneSource, row.sources.forgeLane])).toEqual([
            [
                'lab-proj-p2',
                'acme/core#20 Page two project lane',
                T2,
                {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, confidence: 'observed'},
                {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, state: 'wired', confidence: 'observed', reason: null}
            ],
            [
                'lab-assigned-p2',
                'team/svc#31 Assigned page two claim',
                T3,
                {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, confidence: 'observed'},
                {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, state: 'wired', confidence: 'observed', reason: null}
            ]
        ])
    });

    test('degrades coverage through seat projection when issue/note page caps or broken cursors prevent a complete read', async () => {
        const agents = [
            {id: 'cap-issues-empty',   githubUsername: 'cap-issues-empty',   forge: 'gitlab', forgeHost: HOST,      metadata: {repo: {repoSlug: 'acme/many',     forge: 'gitlab'}}},
            {id: 'cap-issues-partial', githubUsername: 'cap-issues-partial', forge: 'gitlab', forgeHost: HOST,      metadata: {repo: {repoSlug: 'acme/partial',  forge: 'gitlab'}}},
            {id: 'cap-assigned',       githubUsername: 'cap-assigned',       forge: 'gitlab', forgeHost: OTHERHOST},
            {id: 'cap-notes-pages',    githubUsername: 'cap-notes-pages',    forge: 'gitlab', forgeHost: HOST,      metadata: {repo: {repoSlug: 'acme/chatty',   forge: 'gitlab'}}},
            {id: 'cap-notes-budget',   githubUsername: 'cap-notes-budget',   forge: 'gitlab', forgeHost: HOST,      metadata: {repo: {repoSlug: 'acme/budget',   forge: 'gitlab'}}},
            {id: 'missing-cursor',     githubUsername: 'missing-cursor',     forge: 'gitlab', forgeHost: HOST,      metadata: {repo: {repoSlug: 'acme/nocursor', forge: 'gitlab'}}},
            {id: 'repeat-cursor',      githubUsername: 'repeat-cursor',      forge: 'gitlab', forgeHost: HOST,      metadata: {repo: {repoSlug: 'acme/cycle',    forge: 'gitlab'}}},
            {id: 'missing-note-cur',   githubUsername: 'missing-note-cur',   forge: 'gitlab', forgeHost: HOST,      metadata: {repo: {repoSlug: 'acme/nonotecur', forge: 'gitlab'}}},
            {id: 'repeat-note-cur',    githubUsername: 'repeat-note-cur',    forge: 'gitlab', forgeHost: HOST,      metadata: {repo: {repoSlug: 'acme/notecycle', forge: 'gitlab'}}}
        ];

        const counts = new Map();
        const bump   = key => counts.set(key, (counts.get(key) ?? 0) + 1);

        const reader = createGitLabLaneReader({
            listDefinitions  : () => agents,
            resolveCredential: id => `glpat-${id}`,
            maxIssuePages    : 2,
            maxNotePages     : 2,
            maxNoteRequests  : 1,
            createQuery      : () => async (query, variables) => {
                if (query === LIST_PROJECT_LANE_ISSUES) {
                    bump(`proj:${variables.fullPath}`);

                    if (variables.fullPath === 'acme/many') {
                        return {
                            project: {
                                fullPath: 'acme/many',
                                issues  : issuePage([], {hasNextPage: true, endCursor: variables.after ? 'many-p3' : 'many-p2'})
                            }
                        }
                    }

                    if (variables.fullPath === 'acme/partial') {
                        return {
                            project: {
                                fullPath: 'acme/partial',
                                issues  : issuePage(
                                    variables.after === null
                                        ? [{
                                            iid      : '51',
                                            title    : 'Observed before cap',
                                            state    : 'opened',
                                            updatedAt: T2,
                                            assignees: {nodes: [{username: 'cap-issues-partial'}]},
                                            notes    : notePage([
                                                {id: 'gid://gitlab/Note/51', author: {username: 'cap-issues-partial'}, body: '[lane-claim] #51', createdAt: T2, system: false}
                                            ])
                                        }]
                                        : [],
                                    {hasNextPage: true, endCursor: variables.after ? 'partial-p3' : 'partial-p2'}
                                )
                            }
                        }
                    }

                    if (variables.fullPath === 'acme/chatty') {
                        return {
                            project: {
                                fullPath: 'acme/chatty',
                                issues  : issuePage([{
                                    iid      : '61',
                                    title    : 'Very long thread',
                                    state    : 'opened',
                                    updatedAt: T2,
                                    assignees: {nodes: []},
                                    notes    : notePage([], {hasPreviousPage: true, startCursor: 'chat-n2'})
                                }])
                            }
                        }
                    }

                    if (variables.fullPath === 'acme/budget') {
                        return {
                            project: {
                                fullPath: 'acme/budget',
                                issues  : issuePage([
                                    {iid: '71', title: 'First chatty',  state: 'opened', updatedAt: T3, assignees: {nodes: []}, notes: notePage([], {hasPreviousPage: true, startCursor: 'b71-n2'})},
                                    {iid: '72', title: 'Second chatty', state: 'opened', updatedAt: T2, assignees: {nodes: []}, notes: notePage([], {hasPreviousPage: true, startCursor: 'b72-n2'})}
                                ])
                            }
                        }
                    }

                    if (variables.fullPath === 'acme/nocursor') {
                        return {project: {fullPath: 'acme/nocursor', issues: issuePage([], {hasNextPage: true, endCursor: null})}}
                    }

                    if (variables.fullPath === 'acme/cycle') {
                        return {project: {fullPath: 'acme/cycle', issues: issuePage([], {hasNextPage: true, endCursor: 'stuck-cursor'})}}
                    }

                    if (variables.fullPath === 'acme/nonotecur') {
                        return {
                            project: {
                                fullPath: 'acme/nonotecur',
                                issues  : issuePage([{
                                    iid      : '81',
                                    title    : 'Missing note cursor',
                                    state    : 'opened',
                                    updatedAt: T2,
                                    assignees: {nodes: []},
                                    notes    : notePage([], {hasPreviousPage: true, startCursor: ''})
                                }])
                            }
                        }
                    }

                    if (variables.fullPath === 'acme/notecycle') {
                        return {
                            project: {
                                fullPath: 'acme/notecycle',
                                issues  : issuePage([{
                                    iid      : '82',
                                    title    : 'Repeating note cursor',
                                    state    : 'opened',
                                    updatedAt: T2,
                                    assignees: {nodes: []},
                                    notes    : notePage([], {hasPreviousPage: true, startCursor: 'stuck-note'})
                                }])
                            }
                        }
                    }
                }

                if (query === LIST_ASSIGNED_LANE_ISSUES) {
                    bump('assigned:cap-assigned');
                    return {
                        issues: issuePage([], {hasNextPage: true, endCursor: variables.after ? 'as-p3' : 'as-p2'})
                    }
                }

                if (query === LIST_PROJECT_ISSUE_NOTES) {
                    bump(`notes:${variables.fullPath}#${variables.iid}`);

                    if (variables.fullPath === 'acme/chatty') {
                        return {project: {issue: {notes: notePage([], {hasPreviousPage: true, startCursor: 'chat-n3'})}}}
                    }
                    if (variables.fullPath === 'acme/budget') {
                        return {project: {issue: {notes: notePage([], {hasPreviousPage: false, startCursor: null})}}}
                    }
                    if (variables.fullPath === 'acme/notecycle') {
                        return {project: {issue: {notes: notePage([], {hasPreviousPage: true, startCursor: 'stuck-note'})}}}
                    }
                }

                throw new Error(`unexpected call ${JSON.stringify(variables)}`)
            },
            now: () => Date.parse(T4)
        });

        const gitlab   = await reader();
        const snapshot = createFleetCockpitStatus({agents, laneStatus: {gitlab}});
        const rowOf    = id => snapshot.rows.find(row => row.id === id);

        // Hard bounds stop fetching immediately at the cap / cycle
        expect(counts.get('proj:acme/many')).toBe(2);
        expect(counts.get('proj:acme/partial')).toBe(2);
        expect(counts.get('assigned:cap-assigned')).toBe(2);
        expect(counts.get('notes:acme/chatty#61')).toBe(1);
        expect(counts.get('notes:acme/budget#71')).toBe(1);
        expect(counts.get('notes:acme/budget#72')).toBeUndefined();
        expect(counts.get('proj:acme/nocursor')).toBe(1);
        expect(counts.get('proj:acme/cycle')).toBe(2);
        expect(counts.get('notes:acme/notecycle#82')).toBe(1);

        expect(rowOf('cap-issues-empty')).toMatchObject({
            laneLine: null,
            sources : {forgeLane: {state: 'degraded', confidence: 'none', reason: expect.stringMatching(/truncated at 2-page bound/)}}
        });
        // Observed partial claim survives while source honestly reports degraded coverage
        expect(rowOf('cap-issues-partial')).toMatchObject({
            laneLine     : 'acme/partial#51 Observed before cap',
            laneClaimedAt: T2,
            sources      : {forgeLane: {state: 'degraded', confidence: 'none', reason: expect.stringMatching(/truncated at 2-page bound/)}}
        });
        expect(rowOf('cap-assigned').sources.forgeLane).toMatchObject({
            state: 'degraded', confidence: 'none', reason: expect.stringMatching(/truncated at 2-page bound/)
        });
        expect(rowOf('cap-notes-pages').sources.forgeLane).toMatchObject({
            state: 'degraded', confidence: 'none', reason: expect.stringMatching(/notes truncated at 2-page bound/)
        });
        expect(rowOf('cap-notes-budget').sources.forgeLane).toMatchObject({
            state: 'degraded', confidence: 'none', reason: expect.stringMatching(/notes truncated at 1-request bound/)
        });
        expect(rowOf('missing-cursor').sources.forgeLane).toMatchObject({
            state: 'degraded', confidence: 'none', reason: expect.stringMatching(/without endCursor/)
        });
        expect(rowOf('repeat-cursor').sources.forgeLane).toMatchObject({
            state: 'degraded', confidence: 'none', reason: expect.stringMatching(/repeated endCursor/)
        });
        expect(rowOf('missing-note-cur').sources.forgeLane).toMatchObject({
            state: 'degraded', confidence: 'none', reason: expect.stringMatching(/without startCursor/)
        });
        expect(rowOf('repeat-note-cur').sources.forgeLane).toMatchObject({
            state: 'degraded', confidence: 'none', reason: expect.stringMatching(/repeated startCursor/)
        })
    });

    test('degrades null or malformed project, issues, assignees, notes, and pageInfo collections through seat projection', async () => {
        const cases = [
            {id: 'proj-null',          slug: 'acme/p1',  response: () => ({project: null}),                                                                            pattern: /project not found/},
            {id: 'proj-issues-null',   slug: 'acme/p2',  response: () => ({project: {fullPath: 'acme/p2', issues: null}}),                                             pattern: /issues connection/},
            {id: 'proj-nodes-null',    slug: 'acme/p3',  response: () => ({project: {fullPath: 'acme/p3', issues: {nodes: null, pageInfo: {hasNextPage: false}}}}),    pattern: /issues list/},
            {id: 'proj-no-pageinfo',   slug: 'acme/p4',  response: () => ({project: {fullPath: 'acme/p4', issues: {nodes: []}}}),                                      pattern: /issues pageInfo/},
            {id: 'assigned-null',      slug: null,       response: () => ({issues: null}),                                                                             pattern: /issues connection/},
            {id: 'assigned-nodes-bad', slug: null,       response: () => ({issues: {nodes: 'bad', pageInfo: {hasNextPage: false}}}),                                   pattern: /issues list/},
            {id: 'assigned-no-pi',     slug: null,       response: () => ({issues: {nodes: []}}),                                                                      pattern: /issues pageInfo/},
            {id: 'notes-null',         slug: 'acme/p5',  response: () => ({project: {fullPath: 'acme/p5', issues: issuePage([{iid: '1', title: 'X', state: 'opened', updatedAt: T1, assignees: {nodes: []}, notes: null}])}}), pattern: /notes connection/},
            {id: 'notes-nodes-null',   slug: 'acme/p6',  response: () => ({project: {fullPath: 'acme/p6', issues: issuePage([{iid: '1', title: 'X', state: 'opened', updatedAt: T1, assignees: {nodes: []}, notes: {nodes: null, pageInfo: {hasPreviousPage: false}}}] )}}), pattern: /notes list/},
            {id: 'notes-no-pageinfo',  slug: 'acme/p7',  response: () => ({project: {fullPath: 'acme/p7', issues: issuePage([{iid: '1', title: 'X', state: 'opened', updatedAt: T1, assignees: {nodes: []}, notes: {nodes: []}}])}}), pattern: /notes pageInfo/},
            {id: 'assignees-null',     slug: 'acme/p8',  response: () => ({project: {fullPath: 'acme/p8', issues: issuePage([{iid: '1', title: 'X', state: 'opened', updatedAt: T1, assignees: null, notes: notePage([])}])}}), pattern: /assignees list/},
            {id: 'notes-page2-null',   slug: 'acme/p9',  response: query => query === LIST_PROJECT_ISSUE_NOTES
                ? {project: {issue: null}}
                : {project: {fullPath: 'acme/p9', issues: issuePage([{iid: '1', title: 'X', state: 'opened', updatedAt: T1, assignees: {nodes: []}, notes: notePage([], {hasPreviousPage: true, startCursor: 'c2'})}])}},
                pattern: /malformed notes page/
            }
        ];

        for (const item of cases) {
            const agent = {
                id            : item.id,
                githubUsername: item.id,
                forge         : 'gitlab',
                forgeHost     : HOST,
                ...(item.slug ? {metadata: {repo: {repoSlug: item.slug, forge: 'gitlab'}}} : {})
            };

            const reader = createGitLabLaneReader({
                listDefinitions  : () => [agent],
                resolveCredential: () => `glpat-${item.id}`,
                createQuery      : () => async query => item.response(query),
                now              : () => Date.parse(T4)
            });

            const gitlab   = await reader();
            const snapshot = createFleetCockpitStatus({agents: [agent], laneStatus: {gitlab}});

            expect(gitlab.capability.state, item.id).toBe('degraded');
            expect(snapshot.rows[0].laneLine, item.id).toBeNull();
            expect(snapshot.rows[0].sources.forgeLane, item.id).toEqual({
                source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane,
                state     : 'degraded',
                confidence: 'none',
                reason    : expect.stringMatching(item.pattern)
            })
        }
    });

    test('distinguishes a genuinely empty wired result across both query paths through seat projection', async () => {
        const agents = [
            {id: 'empty-project',  githubUsername: 'empty-project',  forge: 'gitlab', forgeHost: HOST,      metadata: {repo: {repoSlug: 'acme/empty', forge: 'gitlab'}}},
            {id: 'empty-assigned', githubUsername: 'empty-assigned', forge: 'gitlab', forgeHost: OTHERHOST}
        ];

        const reader = createGitLabLaneReader({
            listDefinitions  : () => agents,
            resolveCredential: id => `glpat-${id}`,
            createQuery      : () => async query => {
                if (query === LIST_PROJECT_LANE_ISSUES) {
                    return {project: {fullPath: 'acme/empty', issues: issuePage([])}}
                }
                if (query === LIST_ASSIGNED_LANE_ISSUES) {
                    return {issues: issuePage([])}
                }
                throw new Error('unexpected query')
            },
            now: () => Date.parse(T4)
        });

        const gitlab   = await reader();
        const snapshot = createFleetCockpitStatus({agents, laneStatus: {gitlab}});

        expect(gitlab.capability).toEqual({
            source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane,
            state     : 'wired',
            confidence: 'observed',
            reason    : null,
            capturedAt: T4
        });
        expect(gitlab.claims).toEqual([]);
        expect(gitlab.assignments).toEqual([]);
        expect(snapshot.rows.map(row => ({
            id           : row.id,
            laneLine     : row.laneLine,
            laneClaimedAt: row.laneClaimedAt,
            laneSource   : row.laneSource,
            forgeLane    : row.sources.forgeLane
        }))).toEqual([
            {
                id           : 'empty-project',
                laneLine     : null,
                laneClaimedAt: null,
                laneSource   : null,
                forgeLane    : {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, state: 'wired', confidence: 'observed', reason: null}
            },
            {
                id           : 'empty-assigned',
                laneLine     : null,
                laneClaimedAt: null,
                laneSource   : null,
                forgeLane    : {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, state: 'wired', confidence: 'observed', reason: null}
            }
        ])
    });

    test('refuses non-positive pagination bounds at construction', () => {
        const base = {listDefinitions: () => [], resolveCredential: () => null};

        expect(() => createGitLabLaneReader({...base, issueLimit: 0})).toThrow(/issueLimit/);
        expect(() => createGitLabLaneReader({...base, noteLimit: -1})).toThrow(/noteLimit/);
        expect(() => createGitLabLaneReader({...base, maxIssuePages: 0})).toThrow(/maxIssuePages/);
        expect(() => createGitLabLaneReader({...base, maxNotePages: 0})).toThrow(/maxNotePages/);
        expect(() => createGitLabLaneReader({...base, maxNoteRequests: -1})).toThrow(/maxNoteRequests/)
    })
});
