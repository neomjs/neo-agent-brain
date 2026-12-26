import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'GitLabActivityReaderTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {expect, test} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    createGitLabActivityReader,
    createGitLabActivitySnapshot,
    createGitLabIssueActivityEvents,
    createGitLabMrActivityEvents
} from '../../../../../../ai/services/fleet/gitlabActivityReader.mjs';
import {createFleetActivityReadSource, FLEET_ACTIVITY_SLOTS} from '../../../../../../ai/services/fleet/fleetActivityComposer.mjs';
import {wireFleetActivityReadSource}                         from '../../../../../../ai/services/fleet/wireFleetActivityReadSource.mjs';
import {FLEET_COCKPIT_SOURCES}                               from '../../../../../../src/fleet/contract/cockpit.mjs';

const
    HOST_A = 'https://gitlab.alpha.example.com',
    HOST_B = 'https://gitlab.beta.example.com',
    T0     = '2026-12-26T09:00:00.000Z',
    T1     = '2026-12-26T09:05:00.000Z',
    T2     = '2026-12-26T09:10:00.000Z',
    T3     = '2026-12-26T09:15:00.000Z';

test.describe('gitlabActivityReader — AC-2, AC-3, AC-4 (#1048)', () => {
    test('AC-2: maps GitLab merge requests and issues under gitlab-workflow:* FLEET_COCKPIT_SOURCES', () => {
        expect(FLEET_COCKPIT_SOURCES.gitlabMr).toBe('gitlab-workflow:merge-requests');
        expect(FLEET_COCKPIT_SOURCES.gitlabIssue).toBe('gitlab-workflow:issues');

        const mrEvents = createGitLabMrActivityEvents([{
            iid                : '42',
            title              : 'feat: stream gitlab MRs (#1048)',
            description        : 'Resolves #1048 and refs #684.',
            state              : 'opened',
            draft              : false,
            webUrl             : `${HOST_A}/group/sub/app/-/merge_requests/42`,
            reference          : 'group/sub/app!42',
            createdAt          : T0,
            updatedAt          : T2,
            approved           : true,
            detailedMergeStatus: 'MERGEABLE',
            project            : {fullPath: 'group/sub/app'},
            author             : {username: 'lab-ada'},
            approvedBy         : {nodes: [{username: 'lab-gpt'}]},
            reviewers          : {nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'APPROVED', approved: true}}]}
        }], {capturedAt: T3, forgeHost: HOST_A});

        expect(mrEvents).toHaveLength(1);
        expect(mrEvents[0]).toMatchObject({
            eventId   : `${FLEET_COCKPIT_SOURCES.gitlabMr}:${HOST_A}|group/sub/app!42`,
            type      : 'pr-activity',
            source    : FLEET_COCKPIT_SOURCES.gitlabMr,
            agentId   : 'lab-ada',
            confidence: 'observed',
            occurredAt: T2,
            payload   : {
                kind          : 'merge-request',
                forge         : 'gitlab',
                forgeHost     : HOST_A,
                number        : 42,
                repo          : 'group/sub/app',
                repoSlug      : 'group/sub/app',
                title         : 'feat: stream gitlab MRs (#1048)',
                state         : 'OPEN',
                author        : 'lab-ada',
                reviewDecision: 'APPROVED',
                isDraft       : false,
                relatedPrs    : [42],
                relatedTickets: [684, 1048]
            }
        });

        const issueEvents = createGitLabIssueActivityEvents([{
            iid        : '15',
            title      : 'bug: pipeline retry (#1048)',
            description: 'Details for #15.',
            state      : 'opened',
            webUrl     : `${HOST_A}/group/sub/app/-/issues/15`,
            reference  : 'group/sub/app#15',
            createdAt  : T0,
            updatedAt  : T1,
            project    : {fullPath: 'group/sub/app'},
            author     : {username: 'lab-gpt'},
            assignees  : {nodes: [{username: 'lab-ada'}]},
            labels     : {nodes: [{title: 'bug'}, {title: 'fleet'}]}
        }], {capturedAt: T3, forgeHost: HOST_A});

        expect(issueEvents).toHaveLength(1);
        expect(issueEvents[0]).toMatchObject({
            eventId   : `${FLEET_COCKPIT_SOURCES.gitlabIssue}:${HOST_A}|group/sub/app#15`,
            type      : 'issue-activity',
            source    : FLEET_COCKPIT_SOURCES.gitlabIssue,
            agentId   : 'lab-ada',
            confidence: 'observed',
            occurredAt: T1,
            payload   : {
                kind          : 'issue',
                forge         : 'gitlab',
                forgeHost     : HOST_A,
                number        : 15,
                repo          : 'group/sub/app',
                repoSlug      : 'group/sub/app',
                state         : 'OPEN',
                assignees     : ['lab-ada'],
                labels        : ['bug', 'fleet'],
                relatedTickets: [15, 1048]
            }
        });

        const snapshot = createGitLabActivitySnapshot({
            mrs       : [{iid: '42', title: 'mr', state: 'merged', updatedAt: T2, author: {username: 'lab-ada'}, project: {fullPath: 'group/app'}}],
            issues    : [{iid: '15', title: 'issue', state: 'closed', updatedAt: T1, author: {username: 'lab-gpt'}, project: {fullPath: 'group/app'}}],
            capturedAt: T3,
            forgeHost : HOST_A
        });

        expect(snapshot.capability).toMatchObject({source: FLEET_COCKPIT_SOURCES.gitlabMr, state: 'wired', confidence: 'observed', reason: null});
        expect(snapshot.events.map(event => [event.source, event.type, event.payload.state])).toEqual([
            [FLEET_COCKPIT_SOURCES.gitlabMr,    'pr-activity',    'MERGED'],
            [FLEET_COCKPIT_SOURCES.gitlabIssue, 'issue-activity', 'CLOSED']
        ])
    });

    test('AC-3: zero GitLab seats registered performs zero network I/O and returns null (inactive slot)', async () => {
        let   fetches    = 0;
        const readGitLab = createGitLabActivityReader({
            listDefinitions  : () => [{id: 'gh', githubUsername: 'neo-opus-ada', metadata: {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}}],
            resolveCredential: () => 'ghp_NEVER_USED',
            fetchImpl        : async () => { fetches++; throw new Error('must not fetch') }
        });

        expect(await readGitLab({limit: 20})).toBeNull();
        expect(fetches).toBe(0)
    });

    test('AC-3: reads each GitLab seat from its own bare https forgeHost using its own PAT without falling back to gitlab.com', async () => {
        const
            PAT_A    = 'glpat-ALPHA_ACTIVITY_111',
            PAT_B    = 'glpat-BETA_ACTIVITY_222',
            requests = [],
            defs     = [
                {id: 'a', githubUsername: 'lab-ada',  forge: 'gitlab', forgeHost: HOST_A, metadata: {repo: {repoSlug: 'acme/app', cloneUrl: `${HOST_A}/acme/app.git`, forge: 'gitlab'}}},
                {id: 'b', githubUsername: 'lab-beta', forge: 'gitlab', forgeHost: HOST_B, metadata: {}}
            ],
            fetchImpl = async (url, init) => {
                requests.push({url, auth: init.headers.Authorization});
                const body = JSON.parse(init.body);

                if (url === `${HOST_A}/api/graphql`) {
                    if (body.query.includes('ListProjectActivityMergeRequests')) {
                        return {ok: true, status: 200, headers: new Headers(), json: async () => ({
                            data: {project: {fullPath: 'acme/app', mergeRequests: {nodes: [{iid: '7', title: 'alpha mr', state: 'opened', updatedAt: T2, author: {username: 'lab-ada'}}]}}}
                        })}
                    }
                    return {ok: true, status: 200, headers: new Headers(), json: async () => ({
                        data: {project: {fullPath: 'acme/app', issues: {nodes: [{iid: '3', title: 'alpha issue', state: 'opened', updatedAt: T1, assignees: {nodes: [{username: 'lab-ada'}]}}]}}}
                    })}
                }

                if (url === `${HOST_B}/api/graphql`) {
                    if (body.query.includes('ListUserActivityMergeRequests')) {
                        return {ok: true, status: 200, headers: new Headers(), json: async () => ({
                            data: {currentUser: {
                                authoredMergeRequests       : {nodes: [{iid: '7', title: 'beta mr', state: 'merged', updatedAt: T3, author: {username: 'lab-beta'}, project: {fullPath: 'acme/app'}}]},
                                reviewRequestedMergeRequests: {nodes: []}
                            }}
                        })}
                    }
                    return {ok: true, status: 200, headers: new Headers(), json: async () => ({
                        data: {issues: {nodes: [{iid: '3', title: 'beta issue', state: 'closed', updatedAt: T0, project: {fullPath: 'acme/app'}, assignees: {nodes: [{username: 'lab-beta'}]}}]}}
                    })}
                }

                throw new Error(`unexpected host ${url}`)
            };

        const readGitLab = createGitLabActivityReader({
            listDefinitions  : () => defs,
            resolveCredential: id => id === 'a' ? PAT_A : PAT_B,
            fetchImpl,
            now              : () => Date.parse(T3)
        });

        const snapshot = await readGitLab({limit: 20});

        expect(requests.some(req => new URL(req.url).hostname === 'gitlab.com')).toBe(false);
        expect(requests.filter(req => req.url === `${HOST_A}/api/graphql`).every(req => req.auth === `Bearer ${PAT_A}`)).toBe(true);
        expect(requests.filter(req => req.url === `${HOST_B}/api/graphql`).every(req => req.auth === `Bearer ${PAT_B}`)).toBe(true);

        expect(snapshot.capability).toMatchObject({state: 'wired', confidence: 'observed', reason: null});
        // Same project + same iid on two distinct self-hosted instances stay distinct events!
        expect(snapshot.events.map(event => [event.eventId, event.source, event.agentId])).toEqual([
            [`${FLEET_COCKPIT_SOURCES.gitlabMr}:${HOST_B}|acme/app!7`,    FLEET_COCKPIT_SOURCES.gitlabMr,    'lab-beta'],
            [`${FLEET_COCKPIT_SOURCES.gitlabMr}:${HOST_A}|acme/app!7`,    FLEET_COCKPIT_SOURCES.gitlabMr,    'lab-ada'],
            [`${FLEET_COCKPIT_SOURCES.gitlabIssue}:${HOST_A}|acme/app#3`, FLEET_COCKPIT_SOURCES.gitlabIssue, 'lab-ada'],
            [`${FLEET_COCKPIT_SOURCES.gitlabIssue}:${HOST_B}|acme/app#3`, FLEET_COCKPIT_SOURCES.gitlabIssue, 'lab-beta']
        ])
    });

    test('AC-2 & AC-3: folds cleanly with A2A and GitHub; GitLab outage redacts secrets and never degrades A2A or GitHub', async () => {
        const
            PAT_SECRET = 'glpat-OUTAGE_SECRET_XYZ999',
            a2aEvent   = {eventId: `${FLEET_COCKPIT_SOURCES.a2a}:MESSAGE:1`, type: 'a2a-activity', source: FLEET_COCKPIT_SOURCES.a2a, occurredAt: T1, agentId: 'ada', payload: {}},
            ghEvent    = {eventId: `${FLEET_COCKPIT_SOURCES.githubPr}:neo#9`, type: 'pr-activity', source: FLEET_COCKPIT_SOURCES.githubPr, occurredAt: T2, agentId: 'ada', payload: {}},
            a2aReader  = async () => ({capability: {source: FLEET_COCKPIT_SOURCES.a2a, state: 'wired', confidence: 'observed', capturedAt: T3, reason: null}, counts: [], events: [a2aEvent]}),
            ghReader   = async () => ({capability: {source: FLEET_COCKPIT_SOURCES.activity, state: 'wired', confidence: 'observed', capturedAt: T3, reason: null}, counts: [], events: [ghEvent]});

        // 1. Healthy GitLab merges newest-first alongside A2A and GitHub
        const healthyGitLab = createGitLabActivityReader({
            listDefinitions  : () => [{id: 'a', githubUsername: 'lab-ada', forge: 'gitlab', forgeHost: HOST_A, metadata: {repo: {repoSlug: 'acme/app', cloneUrl: `${HOST_A}/acme/app.git`, forge: 'gitlab'}}}],
            resolveCredential: () => PAT_SECRET,
            createQuery      : () => async doc => doc.includes('MergeRequests')
                ? {project: {fullPath: 'acme/app', mergeRequests: {nodes: [{iid: '42', title: 'gl mr', state: 'opened', updatedAt: T3, author: {username: 'lab-ada'}}]}}}
                : {project: {fullPath: 'acme/app', issues: {nodes: [{iid: '11', title: 'gl issue', state: 'opened', updatedAt: T0, assignees: {nodes: [{username: 'lab-ada'}]}}]}}},
            now: () => Date.parse(T3)
        });

        const healthySource = createFleetActivityReadSource({
            readA2ASnapshot           : a2aReader,
            readPrLaneSnapshot        : ghReader,
            readGitLabActivitySnapshot: healthyGitLab
        });

        const healthy = await healthySource.readActivitySnapshot({limit: 10});

        expect(healthy.capability.state).toBe('wired');
        expect(Object.keys(healthy.capability.slots).sort()).toEqual(['a2a', 'gitlab', 'pr-lane']);
        expect(healthy.events.map(event => [event.source, event.occurredAt])).toEqual([
            [FLEET_COCKPIT_SOURCES.gitlabMr,    T3],
            [FLEET_COCKPIT_SOURCES.githubPr,    T2],
            [FLEET_COCKPIT_SOURCES.a2a,         T1],
            [FLEET_COCKPIT_SOURCES.gitlabIssue, T0]
        ]);

        // 2. GitLab outage: A2A and GitHub slots stay wired and their events stay intact; secret is redacted
        const brokenGitLab = createGitLabActivityReader({
            listDefinitions  : () => [{id: 'a', githubUsername: 'lab-ada', forge: 'gitlab', forgeHost: HOST_A, metadata: {repo: {repoSlug: 'acme/app', cloneUrl: `${HOST_A}/acme/app.git`, forge: 'gitlab'}}}],
            resolveCredential: () => PAT_SECRET,
            fetchImpl        : async () => { throw new Error(`connect ECONNREFUSED ${HOST_A} Authorization: Bearer ${PAT_SECRET}`) },
            now              : () => Date.parse(T3)
        });

        const degradedSource = createFleetActivityReadSource({
            readA2ASnapshot           : a2aReader,
            readPrLaneSnapshot        : ghReader,
            readGitLabActivitySnapshot: brokenGitLab
        });

        const outage = await degradedSource.readActivitySnapshot({limit: 10});

        expect(outage.capability.slots[FLEET_ACTIVITY_SLOTS.a2a].state).toBe('wired');
        expect(outage.capability.slots[FLEET_ACTIVITY_SLOTS.prLane].state).toBe('wired');
        expect(outage.capability.slots[FLEET_ACTIVITY_SLOTS.gitlab].state).toBe('degraded');
        expect(outage.events.map(event => event.eventId)).toEqual([ghEvent.eventId, a2aEvent.eventId]);
        expect(outage.capability.reason).toContain('gitlab');
        expect(outage.capability.reason).not.toContain(PAT_SECRET);
        expect(JSON.stringify(outage)).not.toContain(PAT_SECRET)
    });

    test('AC-4: wireFleetActivityReadSource with readGitLabActivity on a GitHub-only fleet preserves exact GitHub/A2A slots with zero GitLab I/O', async () => {
        let   gitlabFetches = 0;
        const bridge        = {};

        const readGitLabActivity = createGitLabActivityReader({
            listDefinitions  : () => [{id: 'ada', githubUsername: 'neo-opus-ada', metadata: {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}}],
            resolveCredential: () => 'ghp_NEVER_TOUCHED',
            fetchImpl        : async () => { gitlabFetches++; throw new Error('must not fetch') }
        });

        const wired = wireFleetActivityReadSource({
            listMessages: async () => ({messages: []}),
            readPrLane  : async () => ({
                capability: {source: FLEET_COCKPIT_SOURCES.activity, state: 'wired', confidence: 'observed', capturedAt: T3, reason: null},
                counts    : [],
                events    : [{eventId: `${FLEET_COCKPIT_SOURCES.githubIssue}:7`, type: 'issue-activity', source: FLEET_COCKPIT_SOURCES.githubIssue, occurredAt: T2, payload: {number: 7}}]
            }),
            readGitLabActivity,
            bridge
        });

        expect(wired).toBe(bridge.activitySource);

        const live = await wired.readActivitySnapshot({limit: 10});

        expect(gitlabFetches).toBe(0);
        expect(live.capability.state).toBe('wired');
        // Inactive GitLab slot is omitted on GitHub-only fleets -> exact parity with GitHub-only snapshot
        expect(Object.keys(live.capability.slots).sort()).toEqual(['a2a', 'pr-lane']);
        expect(live.events.map(event => event.eventId)).toEqual([`${FLEET_COCKPIT_SOURCES.githubIssue}:7`]);

        // Paged A2A history does not invoke GitLab even if a GitLab seat is later added
        let   gitlabReads = 0;
        const paged       = wireFleetActivityReadSource({
            listMessages      : async () => ({messages: []}),
            readPrLane        : async () => ({capability: {state: 'wired'}, events: []}),
            readGitLabActivity: async () => { gitlabReads++; return null },
            bridge            : {}
        });

        await paged.readActivitySnapshot({limit: 10, offset: 50, slots: ['a2a']});
        expect(gitlabReads).toBe(0)
    });

    test('AC-3: partial GitLab outage keeps healthy seat events while failing closed on invalid forgeHost and missing PAT with zero extra fetches', async () => {
        const
            PAT_OK = 'glpat-HEALTHY_SEAT_777',
            urls   = [],
            defs   = [
                {id: 'ok',      githubUsername: 'lab-ok',      forge: 'gitlab', forgeHost: HOST_A, metadata: {repo: {repoSlug: 'acme/app', cloneUrl: `${HOST_A}/acme/app.git`, forge: 'gitlab'}}},
                {id: 'badhost', githubUsername: 'lab-badhost', forge: 'gitlab', forgeHost: 'http://insecure.example.com', metadata: {}},
                {id: 'nopat',   githubUsername: 'lab-nopat',   forge: 'gitlab', forgeHost: HOST_B, metadata: {}}
            ],
            readGitLab = createGitLabActivityReader({
                listDefinitions  : () => defs,
                resolveCredential: id => id === 'ok' ? PAT_OK : null,
                fetchImpl        : async (url, init) => {
                    urls.push(url);
                    const body = JSON.parse(init.body);
                    return {
                        ok     : true,
                        status : 200,
                        headers: new Headers(),
                        json   : async () => body.query.includes('MergeRequests')
                            ? {data: {project: {fullPath: 'acme/app', mergeRequests: {nodes: [{iid: '9', title: 'ok mr', state: 'opened', updatedAt: T2, author: {username: 'lab-ok'}}]}}}}
                            : {data: {project: {fullPath: 'acme/app', issues: {nodes: []}}}}
                    }
                },
                now: () => Date.parse(T3)
            });

        const snapshot = await readGitLab({limit: 10});

        expect(urls).toEqual([`${HOST_A}/api/graphql`, `${HOST_A}/api/graphql`]);
        expect(snapshot.capability).toMatchObject({state: 'degraded', confidence: 'observed'});
        expect(snapshot.capability.reason).toContain('@lab-badhost');
        expect(snapshot.capability.reason).toContain('@lab-nopat');
        expect(snapshot.events.map(event => [event.source, event.payload.number])).toEqual([[FLEET_COCKPIT_SOURCES.gitlabMr, 9]]);
        expect(JSON.stringify(snapshot)).not.toContain(PAT_OK)
    })
});
