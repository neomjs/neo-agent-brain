import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'GitLabOpenWorkProducerTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {expect, test} from '@playwright/test';
import fs             from 'fs';
import os             from 'os';
import path           from 'path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    createGitLabGraphqlQuery,
    createGitLabOpenWorkProducer,
    gitlabProjectsOf,
    gitlabSeatIdentities,
    gitlabSeatReaders,
    normalizeGitLabForgeHost,
    normalizeGitLabMergeRequest,
    normalizeGitLabTerminal
} from '../../../../../../ai/services/fleet/gitlabOpenWorkProducer.mjs';
import {createFleetOpenWorkSource, projectOpenWork} from '../../../../../../ai/services/fleet/fleetOpenWorkSource.mjs';
import {holderOf}                                   from '../../../../../../ai/services/fleet/openWorkHolder.mjs';
import {seatIdentities, wireFleetOpenWorkSource}    from '../../../../../../ai/services/fleet/wireFleetOpenWorkSource.mjs';

const
    HOST_A        = 'https://gitlab.alpha.example.com',
    HOST_B        = 'https://gitlab.beta.example.com',
    T0            = '2026-12-26T09:00:00.000Z',
    T1            = '2026-12-26T09:01:00.000Z',
    fixtureSeats  = [
        {id: 'gl-ada',  githubUsername: 'lab-ada',      forge: 'gitlab', forgeHost: HOST_A},
        {id: 'gl-gpt',  githubUsername: 'lab-gpt',      forge: 'gitlab', forgeHost: HOST_A},
        {id: 'gl-beta', githubUsername: 'lab-beta',     forge: 'gitlab', forgeHost: HOST_B},
        {id: 'gh-ada',  githubUsername: 'neo-opus-ada'}
    ],
    fixtureRows   = [
        {identity: '@lab-ada',      name: 'Ada'},
        {identity: '@lab-gpt',      name: 'Euclid'},
        {identity: '@lab-beta',     name: 'Beta'},
        {identity: '@neo-opus-ada', name: 'GithubAda'}
    ],
    identities    = gitlabSeatIdentities(() => fixtureSeats, () => fixtureRows);

/**
 * @summary Builds a realistic GitLab merge-request GraphQL node for unit fixtures.
 * @param {Object} [overrides={}]
 * @returns {Object}
 */
function mrNode(overrides = {}) {
    return {
        iid                : '42',
        title              : 'feat: self-hosted gitlab open work',
        description        : 'Implements MR support for #1048.',
        state              : 'opened',
        draft              : false,
        webUrl             : `${HOST_A}/group/sub/app/-/merge_requests/42`,
        reference          : 'group/sub/app!42',
        sourceBranch       : 'feat/gitlab-open-work',
        targetBranch       : 'dev',
        diffHeadSha        : 'a'.repeat(40),
        conflicts          : false,
        mergeable          : true,
        mergeStatusEnum    : 'CAN_BE_MERGED',
        detailedMergeStatus: 'MERGEABLE',
        approved           : false,
        createdAt          : T0,
        updatedAt          : T0,
        mergedAt           : null,
        closedAt           : null,
        project            : {fullPath: 'group/sub/app'},
        author             : {username: 'lab-ada', bot: false},
        approvedBy         : {pageInfo: {hasNextPage: false}, nodes: []},
        reviewers          : {pageInfo: {hasNextPage: false}, nodes: []},
        headPipeline       : {id: 'gid://gitlab/Ci::Pipeline/10', status: 'SUCCESS', sha: 'a'.repeat(40)},
        ...overrides
    }
}

test.describe('gitlabOpenWorkProducer — AC-1, AC-3, AC-4 (#1048)', () => {
    test('AC-3: normalizeGitLabForgeHost accepts bare https origins and never falls back to gitlab.com', () => {
        expect(normalizeGitLabForgeHost('https://gitlab.example.com')).toBe('https://gitlab.example.com');
        expect(normalizeGitLabForgeHost('https://gitlab.example.com/')).toBe('https://gitlab.example.com');
        expect(normalizeGitLabForgeHost('https://gitlab.example.com:8443/')).toBe('https://gitlab.example.com:8443');

        for (const invalid of [null, undefined, '', '   ', 'http://gitlab.example.com', 'https://user:pass@gitlab.example.com', 'https://gitlab.example.com/group', 'https://gitlab.example.com?x=1', 'https://gitlab.example.com#frag', 'gitlab.example.com']) {
            expect(normalizeGitLabForgeHost(invalid), String(invalid)).toBeNull()
        }
    });

    test('AC-3: gitlabProjectsOf collects nested GitLab slugs on the seat forgeHost only', () => {
        const seat = {
            id       : 'ada',
            forge    : 'gitlab',
            forgeHost: HOST_A,
            metadata : {
                repo : {repoSlug: 'group/sub/app', cloneUrl: `${HOST_A}/group/sub/app.git`, forge: 'gitlab'},
                repos: [
                    {repoSlug: 'group/sub/app', cloneUrl: `${HOST_A}/group/sub/app.git`, forge: 'gitlab'},
                    {repoSlug: 'group/lib',     cloneUrl: `${HOST_A}/group/lib.git`,     forge: 'gitlab'},
                    {repoSlug: 'foreign/repo',  cloneUrl: `${HOST_B}/foreign/repo.git`,  forge: 'gitlab'},
                    {repoSlug: 'acme/gh-repo',  cloneUrl: 'https://github.com/acme/gh-repo.git', forge: 'github'}
                ]
            }
        };

        expect(gitlabProjectsOf(seat)).toEqual(['group/sub/app', 'group/lib']);
        expect(gitlabProjectsOf({...seat, forgeHost: null})).toEqual([])
    });

    test('AC-1: normalizeGitLabMergeRequest folds pipeline, conflicts, draft, reviewers, and approvals onto openWorkReducer + holderOf', () => {
        // 1. Red pipeline -> author repair-ci
        const redRow = normalizeGitLabMergeRequest(mrNode({
            iid         : '10',
            headPipeline: {status: 'FAILED', sha: 'a'.repeat(40)},
            reviewers   : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}}]}
        }), identities, {forgeHost: HOST_A});

        expect(redRow).toMatchObject({
            key      : `${HOST_A}|group/sub/app!10`,
            forge    : 'gitlab',
            forgeHost: HOST_A,
            repo     : 'group/sub/app',
            number   : 10,
            ci       : 'red',
            mergeable: 'MERGEABLE',
            draft    : false,
            owner    : {kind: 'seat', seat: '@lab-ada', login: 'lab-ada'},
            requested: ['@lab-gpt'],
            partial  : false
        });
        expect(holderOf(redRow)).toEqual({role: 'author', kind: 'repair-ci', ids: ['@lab-ada']});

        // 2. Green pipeline + unreviewed reviewer (even when GitLab reports mergeable: false / NOT_APPROVED) -> reviewer review
        const reviewDueRow = normalizeGitLabMergeRequest(mrNode({
            iid                : '11',
            conflicts          : false,
            mergeable          : false,
            detailedMergeStatus: 'NOT_APPROVED',
            reviewers          : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}}]}
        }), identities, {forgeHost: HOST_A});

        expect(reviewDueRow).toMatchObject({ci: 'green', verdict: 'REVIEW_REQUIRED', mergeable: 'MERGEABLE', requested: ['@lab-gpt']});
        expect(holderOf(reviewDueRow)).toEqual({role: 'reviewer', kind: 'review', ids: ['@lab-gpt']});

        // 3. Reviewer requested changes -> author address-changes (reviewer no longer in requested)
        const changesRow = normalizeGitLabMergeRequest(mrNode({
            iid                : '12',
            detailedMergeStatus: 'REQUESTED_CHANGES',
            reviewers          : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'REQUESTED_CHANGES', approved: false}}]}
        }), identities, {forgeHost: HOST_A});

        expect(changesRow).toMatchObject({verdict: 'CHANGES_REQUESTED', requested: []});
        expect(holderOf(changesRow)).toEqual({role: 'author', kind: 'address-changes', ids: ['@lab-ada']});

        // 4. Approved MR -> operator merge (approved reviewer stays in GitLab reviewers list but NOT in requested!)
        const approvedRow = normalizeGitLabMergeRequest(mrNode({
            iid       : '13',
            approved  : true,
            approvedBy: {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt'}]},
            reviewers : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'APPROVED', approved: true}}]}
        }), identities, {forgeHost: HOST_A});

        expect(approvedRow).toMatchObject({ci: 'green', verdict: 'APPROVED', requested: [], mergeable: 'MERGEABLE', targetsComplete: true});
        expect(holderOf(approvedRow)).toEqual({role: 'operator', kind: 'merge', ids: []});

        // 5. Approved MR with conflicts -> author rebase
        const conflictRow = normalizeGitLabMergeRequest(mrNode({
            iid                : '14',
            conflicts          : true,
            mergeable          : false,
            detailedMergeStatus: 'CONFLICT',
            approved           : true,
            approvedBy         : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt'}]}
        }), identities, {forgeHost: HOST_A});

        expect(conflictRow).toMatchObject({mergeable: 'CONFLICTING', mergeState: 'DIRTY', verdict: 'APPROVED'});
        expect(holderOf(conflictRow)).toEqual({role: 'author', kind: 'rebase', ids: ['@lab-ada']});

        // 6. Draft MR with green pipeline & reviewer -> author route-review (never wakes reviewer)
        const draftRow = normalizeGitLabMergeRequest(mrNode({
            iid      : '15',
            draft    : true,
            reviewers: {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}}]}
        }), identities, {forgeHost: HOST_A});

        expect(draftRow.draft).toBe(true);
        expect(holderOf(draftRow)).toEqual({role: 'author', kind: 'route-review', ids: ['@lab-ada']});

        // 7. Pending pipeline -> role none
        const pendingRow = normalizeGitLabMergeRequest(mrNode({
            iid         : '16',
            headPipeline: {status: 'RUNNING', sha: 'a'.repeat(40)}
        }), identities, {forgeHost: HOST_A});

        expect(pendingRow.ci).toBe('pending');
        expect(holderOf(pendingRow)).toEqual({role: 'none', kind: null, ids: []});

        // 8. No CI configured (headPipeline: null) + conflicts: false -> reviewer review still settles via CLEAN
        const noCiRow = normalizeGitLabMergeRequest(mrNode({
            iid                : '17',
            headPipeline       : null,
            detailedMergeStatus: 'NOT_APPROVED',
            reviewers          : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt'}]}
        }), identities, {forgeHost: HOST_A});

        expect(noCiRow).toMatchObject({ci: null, mergeable: 'MERGEABLE', mergeState: 'CLEAN', requested: ['@lab-gpt']});
        expect(holderOf(noCiRow)).toEqual({role: 'reviewer', kind: 'review', ids: ['@lab-gpt']});

        // 9. Zero-approval project (approved: true, approvedBy empty, no reviewers) -> author route-review, NOT operator merge
        const zeroApprovalRow = normalizeGitLabMergeRequest(mrNode({
            iid       : '18',
            approved  : true,
            approvedBy: {pageInfo: {hasNextPage: false}, nodes: []},
            reviewers : {pageInfo: {hasNextPage: false}, nodes: []}
        }), identities, {forgeHost: HOST_A});

        expect(zeroApprovalRow.verdict).toBeNull();
        expect(holderOf(zeroApprovalRow)).toEqual({role: 'author', kind: 'route-review', ids: ['@lab-ada']});

        // 10. Colleague MR where seat is reviewer -> reviewer review
        const colleagueRow = normalizeGitLabMergeRequest(mrNode({
            iid                : '19',
            author             : {username: 'alice-human', bot: false},
            detailedMergeStatus: 'NOT_APPROVED',
            reviewers          : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}}]}
        }), identities, {forgeHost: HOST_A});

        expect(colleagueRow.owner).toEqual({kind: 'outside', seat: null, login: 'alice-human'});
        expect(holderOf(colleagueRow)).toEqual({role: 'reviewer', kind: 'review', ids: ['@lab-gpt']});

        // 11. Blocked MR -> targetsComplete: false, kept out of operator merge
        const blockedRow = normalizeGitLabMergeRequest(mrNode({
            iid                : '20',
            approved           : true,
            detailedMergeStatus: 'BLOCKED_STATUS',
            approvedBy         : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt'}]}
        }), identities, {forgeHost: HOST_A});

        expect(blockedRow.targetsComplete).toBe(false);
        expect(holderOf(blockedRow)).toEqual({role: 'unknown', kind: null, ids: []});

        // 12. Under-approved MR (e.g. 1 of 2 required approvals: approved: false, NOT_APPROVED) -> kept out of operator merge
        const underApprovedRow = normalizeGitLabMergeRequest(mrNode({
            iid                : '21',
            approved           : false,
            detailedMergeStatus: 'NOT_APPROVED',
            approvedBy         : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt'}]},
            reviewers          : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'APPROVED', approved: true}}]}
        }), identities, {forgeHost: HOST_A});

        expect(underApprovedRow).toMatchObject({verdict: 'REVIEW_REQUIRED', targetsComplete: false});
        expect(holderOf(underApprovedRow)).toEqual({role: 'unknown', kind: null, ids: []})
    });

    test('AC-1 & AC-3: user-scoped fallback reads authored, reviewing, and terminal MRs when a GitLab seat has no bound project', async () => {
        let   tick    = Date.parse(T0), pulseNum = 0;
        const queries = [];
        const mr1     = mrNode({iid: '31', project: {fullPath: 'solo/repo'}, webUrl: `${HOST_A}/solo/repo/-/merge_requests/31`, reference: 'solo/repo!31'});
        const mr2     = mrNode({
            iid                : '32',
            author             : {username: 'colleague'},
            project            : {fullPath: 'solo/repo'},
            webUrl             : `${HOST_A}/solo/repo/-/merge_requests/32`,
            reference          : 'solo/repo!32',
            detailedMergeStatus: 'NOT_APPROVED',
            reviewers          : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-ada', mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}}]}
        });
        const producer = createGitLabOpenWorkProducer({
            readers: async () => [{
                id       : 'ada',
                seat     : '@lab-ada',
                login    : 'lab-ada',
                forgeHost: HOST_A,
                projects : [],
                benched  : false,
                query    : async doc => {
                    queries.push(doc);
                    if (doc.includes('ListUserTerminalMergeRequests')) {
                        return {currentUser: {username: 'lab-ada', authoredMergeRequests: {
                            pageInfo: {hasNextPage: false, endCursor: null},
                            nodes   : pulseNum >= 2 ? [{...mr1, state: 'merged', mergedAt: T1}] : []
                        }}}
                    }
                    return {currentUser: {
                        username                    : 'lab-ada',
                        authoredMergeRequests       : {pageInfo: {hasNextPage: false, endCursor: null}, nodes: pulseNum === 1 ? [mr1] : []},
                        reviewRequestedMergeRequests: {pageInfo: {hasNextPage: false, endCursor: null}, nodes: [mr2]}
                    }}
                }
            }],
            identities,
            now: () => new Date(tick)
        });

        pulseNum = 1;
        await producer.pulse();

        const projected = projectOpenWork(producer.getState(), {now: () => tick + 1000});
        expect(projected.seats['@lab-ada'].authored.map(r => r.number)).toEqual([31]);
        expect(projected.seats['@lab-ada'].reviewing.map(({number, holder}) => [number, holder])).toEqual([
            [32, {role: 'reviewer', kind: 'review', ids: ['@lab-ada']}]
        ]);

        pulseNum = 2;
        tick = Date.parse(T1);
        const state2 = await producer.pulse();
        expect(Object.keys(state2.snapshot.rows)).toEqual([`${HOST_A}|solo/repo!32`]);
        expect(state2.transitions.map(({number, kind}) => [number, kind])).toEqual([[31, 'merged']]);
        expect(queries.some(doc => doc.includes('ListUserOpenWorkMergeRequests'))).toBe(true);
        expect(queries.some(doc => doc.includes('ListUserTerminalMergeRequests'))).toBe(true)
    });

    test('AC-1 & AC-3: producer folds open + terminal MRs through openWorkReducer and projects authored/reviewing/awaitingMerge on cards', async () => {
        let   tick = Date.parse(T0);
        const now  = () => new Date(tick);

        let pulseNum = 0;
        const
            openMr1 = mrNode({
                iid                : '7',
                title              : 'feat: open mr',
                detailedMergeStatus: 'NOT_APPROVED',
                reviewers          : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}}]}
            }),
            openMr2 = mrNode({
                iid       : '8',
                title     : 'feat: approved mr',
                approved  : true,
                approvedBy: {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt'}]},
                reviewers : {pageInfo: {hasNextPage: false}, nodes: [{username: 'lab-gpt', mergeRequestInteraction: {reviewState: 'APPROVED', approved: true}}]}
            }),
            query = async (doc, vars) => {
                if (doc.includes('ListProjectTerminalMergeRequests')) {
                    return {
                        project: {
                            fullPath     : 'group/sub/app',
                            mergeRequests: {
                                pageInfo: {hasNextPage: false, endCursor: null},
                                nodes   : pulseNum >= 2 ? [{...openMr2, state: 'merged', mergedAt: T1}] : []
                            }
                        }
                    }
                }
                const isAuthor = Boolean(vars.authorUsername);
                return {
                    project: {
                        fullPath     : 'group/sub/app',
                        mergeRequests: {
                            pageInfo: {hasNextPage: false, endCursor: null},
                            nodes   : isAuthor
                                ? (pulseNum === 1 ? [openMr1, openMr2] : [openMr1])
                                : []
                        }
                    }
                }
            },
            producer = createGitLabOpenWorkProducer({
                readers   : async () => [{id: 'ada', seat: '@lab-ada', login: 'lab-ada', forgeHost: HOST_A, projects: ['group/sub/app'], query, benched: false}],
                identities,
                now
            });

        pulseNum = 1;
        await producer.pulse();

        const projected1 = projectOpenWork(producer.getState(), {now: () => tick + 1000});

        expect(projected1.state).toBe('ok');
        expect(projected1.coverage).toBe('complete');
        expect(projected1.seats['@lab-ada'].authored.map(({number, forge, holder}) => [number, forge, holder])).toEqual([
            [7, 'gitlab', {role: 'reviewer', kind: 'review', ids: ['@lab-gpt']}],
            [8, 'gitlab', {role: 'operator', kind: 'merge',  ids: []}]
        ]);
        expect(projected1.seats['@lab-gpt'].reviewing.map(({number, holder}) => [number, holder])).toEqual([
            [7, {role: 'reviewer', kind: 'review', ids: ['@lab-gpt']}]
        ]);
        expect(projected1.awaitingMerge.map(({number, forge}) => [number, forge])).toEqual([[8, 'gitlab']]);

        // Pulse 2: MR !8 merges -> terminal row removes !8 from snapshot and records a `merged` transition
        pulseNum = 2;
        tick     = Date.parse(T1);
        const state2 = await producer.pulse();

        expect(Object.keys(state2.snapshot.rows)).toEqual([`${HOST_A}|group/sub/app!7`]);
        expect(state2.transitions.map(({number, kind}) => [number, kind])).toEqual([[8, 'merged']]);

        // Verify normalizeGitLabTerminal directly for closed state too
        expect(normalizeGitLabTerminal({...openMr1, state: 'closed', closedAt: T1}, identities, {forgeHost: HOST_A}))
            .toMatchObject({key: `${HOST_A}|group/sub/app!7`, state: 'CLOSED', at: T1})
    });

    test('AC-3: zero GitLab seats registered performs zero network I/O and writes no store file', async () => {
        let   fetches  = 0, saves = 0;
        const producer = createGitLabOpenWorkProducer({
            readers: gitlabSeatReaders({
                listDefinitions  : () => [{id: 'ada', githubUsername: 'neo-opus-ada', metadata: {repo: {repoSlug: 'acme/app', cloneUrl: 'https://github.com/acme/app.git'}}}],
                resolveCredential: () => 'ghp_SHOULD_NOT_BE_USED',
                fetchImpl        : async () => { fetches++; throw new Error('must not fetch') }
            }),
            identities,
            store: {load: () => null, save: () => { saves++ }}
        });

        const state = await producer.pulse();

        expect(state.active).toBe(false);
        expect(fetches).toBe(0);
        expect(saves).toBe(0)
    });

    test('AC-3: each GitLab seat hits only its own self-hosted forgeHost with its own PAT; 401 records redacted credentialRefusal', async () => {
        const
            PAT_ALPHA = 'glpat-ALPHA_SECRET_TOKEN_999',
            PAT_BETA  = 'glpat-BETA_SECRET_TOKEN_888',
            requests  = [],
            defs      = [
                {id: 'ada',  githubUsername: 'lab-ada',  forge: 'gitlab', forgeHost: HOST_A, metadata: {repo: {repoSlug: 'acme/app', cloneUrl: `${HOST_A}/acme/app.git`, forge: 'gitlab'}}},
                {id: 'beta', githubUsername: 'lab-beta', forge: 'gitlab', forgeHost: HOST_B, metadata: {repo: {repoSlug: 'acme/app', cloneUrl: `${HOST_B}/acme/app.git`, forge: 'gitlab'}}}
            ],
            fetchImpl = async (url, init) => {
                requests.push({url, auth: init.headers.Authorization});

                if (url === `${HOST_B}/api/graphql`) {
                    return {
                        ok     : false,
                        status : 401,
                        headers: new Headers(),
                        json   : async () => ({message: `401 Unauthorized for token ${PAT_BETA}`})
                    }
                }

                const body = JSON.parse(init.body);
                return {
                    ok     : true,
                    status : 200,
                    headers: new Headers(),
                    json   : async () => ({
                        data: {
                            project: {
                                fullPath     : 'acme/app',
                                mergeRequests: {
                                    pageInfo: {hasNextPage: false, endCursor: null},
                                    nodes   : body.variables.authorUsername ? [mrNode({iid: '5', project: {fullPath: 'acme/app'}, webUrl: `${HOST_A}/acme/app/-/merge_requests/5`, reference: 'acme/app!5'})] : []
                                }
                            }
                        }
                    })
                }
            },
            producer = createGitLabOpenWorkProducer({
                readers: gitlabSeatReaders({
                    listDefinitions  : () => defs,
                    resolveCredential: id => id === 'ada' ? PAT_ALPHA : PAT_BETA,
                    fetchImpl
                }),
                identities,
                now: () => new Date(T0)
            });

        await producer.pulse();

        // Every request hit strictly its own seat's forgeHost with that seat's PAT — zero gitlab.com calls
        expect(requests.some(req => new URL(req.url).hostname === 'gitlab.com')).toBe(false);
        expect(requests.filter(req => req.url === `${HOST_A}/api/graphql`).every(req => req.auth === `Bearer ${PAT_ALPHA}`)).toBe(true);
        expect(requests.filter(req => req.url === `${HOST_B}/api/graphql`).every(req => req.auth === `Bearer ${PAT_BETA}`)).toBe(true);

        const projection = projectOpenWork(producer.getState(), {now: () => Date.parse(T0) + 1000});

        expect(projection.state).toBe('ok');
        expect(projection.coverage).toBe('partial');
        expect(projection.seats['@lab-ada'].authored.map(({number, forgeHost}) => [number, forgeHost])).toEqual([[5, HOST_A]]);
        expect(projection.seats['@lab-beta'].credentialRefusal).toMatchObject({
            surface: 'forge',
            cause  : 'authentication-rejected',
            verdict: 'refused',
            status : 401
        });
        expect(Object.isFrozen(projection.seats['@lab-beta'].credentialRefusal)).toBe(true);
        expect(JSON.stringify(projection)).not.toContain(PAT_ALPHA);
        expect(JSON.stringify(projection)).not.toContain(PAT_BETA)
    });

    test('AC-3: createGitLabGraphqlQuery refuses invalid forgeHost without calling fetch', async () => {
        let   fetches = 0;
        const query   = createGitLabGraphqlQuery({
            forgeHost: 'http://insecure.example.com',
            token    : 'glpat-SECRET',
            fetchImpl: async () => { fetches++; throw new Error('should not fetch') }
        });

        await expect(query('{x}')).rejects.toThrow(/valid https forgeHost/);
        expect(fetches).toBe(0)
    });

    test('AC-3: createGitLabGraphqlQuery reports "no data" rather than statusText "OK" on HTTP 200 with empty payload', async () => {
        const query = createGitLabGraphqlQuery({
            forgeHost: HOST_A,
            token    : 'glpat-SECRET',
            fetchImpl: async () => ({
                ok        : true,
                status    : 200,
                statusText: 'OK',
                headers   : new Headers(),
                json      : async () => ({})
            })
        });

        await expect(query('{x}')).rejects.toThrow('GitLab GraphQL answered 200: no data')
    });

    test('AC-1 & AC-3: GitLab identity resolution enforces (forge, forgeHost, login) across author, terminal owner, reviewer, approver, and attribution', () => {
        const
            defs = [
                {id: 'alpha-author', githubUsername: 'alpha-author', forge: 'gitlab', forgeHost: HOST_A},
                {id: 'alpha-valid',  githubUsername: 'valid',        forge: 'gitlab', forgeHost: HOST_A},
                {id: 'gh-bob',       githubUsername: 'bob'},
                {id: 'beta-eve',     githubUsername: 'eve',          forge: 'gitlab', forgeHost: HOST_B}
            ],
            presenceRows = [
                {identity: '@alpha-author', name: 'AlphaAuthor'},
                {identity: '@valid',        name: 'Valid'},
                {identity: '@bob',          name: 'Bob'},
                {identity: '@eve',          name: 'Eve'},
                {identity: '@valid',        name: 'Shared'},
                {identity: '@bob',          name: 'Shared'},
                {identity: '@eve',          name: 'Shared'}
            ],
            glIds = gitlabSeatIdentities(() => defs, () => presenceRows),
            ghIds = seatIdentities(() => defs, () => presenceRows);

        // Strict host+forge qualification: no unqualified fallback, no cross-forge or cross-host match
        expect(glIds.byLogin('valid', {forgeHost: HOST_A})).toBe('@valid');
        expect(glIds.byLogin('VALID', {forgeHost: `${HOST_A}/`})).toBe('@valid');
        expect(glIds.byLogin('bob', {forgeHost: HOST_A})).toBeNull();
        expect(glIds.byLogin('eve', {forgeHost: HOST_A})).toBeNull();
        expect(glIds.byLogin('eve', {forgeHost: HOST_B})).toBe('@eve');
        expect(glIds.byLogin('valid', {forgeHost: HOST_B})).toBeNull();
        expect(glIds.byLogin('valid')).toBeNull();
        expect(glIds.byLogin('valid', {forgeHost: 'http://gitlab.alpha.example.com'})).toBeNull();

        // Social name resolution is scoped to seats registered on the MR's own GitLab host
        expect(glIds.byName('Valid', 'alpha-author', {forgeHost: HOST_A})).toBe('@valid');
        expect(glIds.byName('Shared', 'alpha-author', {forgeHost: HOST_A})).toBe('@valid');
        expect(glIds.byName('Bob', 'alpha-author', {forgeHost: HOST_A})).toBeNull();
        expect(glIds.byName('Eve', 'alpha-author', {forgeHost: HOST_A})).toBeNull();
        expect(glIds.byName('Eve', 'eve', {forgeHost: HOST_B})).toBe('@eve');

        // Fail closed when forgeHost is absent, when an unqualified map is passed, when GitHub seatIdentities is passed,
        // or when a resolver bound to HOST_B is passed for a HOST_A MR
        const
            unqualified = {complete: () => true, byLogin: login => `@${login}`, byName: () => '@bob'},
            sampleMr    = mrNode({
                iid      : '50',
                author   : {username: 'alpha-author'},
                reviewers: {pageInfo: {hasNextPage: false}, nodes: [{username: 'valid', mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}}]}
            });

        for (const [resolver, host] of [
            [glIds, null],
            [unqualified, HOST_A],
            [ghIds, HOST_A],
            [glIds.forHost(HOST_B), HOST_A]
        ]) {
            const openRow = normalizeGitLabMergeRequest(sampleMr, resolver, {forgeHost: host});
            expect(openRow.owner).toEqual({kind: 'outside', seat: null, login: 'alpha-author'});
            expect(openRow.requested).toEqual(['login:valid']);

            const termRow = normalizeGitLabTerminal({...sampleMr, state: 'merged', mergedAt: T1}, resolver, {forgeHost: host});
            expect(termRow.owner).toEqual({kind: 'outside', seat: null, login: 'alpha-author'})
        }

        // All four identity surfaces on HOST_A:
        // 1) Reviewers + approvers: bob (GitHub-only) and eve (beta-only) stay external; valid (alpha) resolves to @valid
        const reviewerRow = normalizeGitLabMergeRequest(mrNode({
            iid                : '51',
            author             : {username: 'alpha-author'},
            detailedMergeStatus: 'NOT_APPROVED',
            approvedBy         : {pageInfo: {hasNextPage: false}, nodes: [{username: 'bob'}, {username: 'eve'}]},
            reviewers          : {pageInfo: {hasNextPage: false}, nodes: [
                {username: 'bob',   mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}},
                {username: 'eve',   mergeRequestInteraction: {reviewState: 'REQUESTED_CHANGES', approved: false}},
                {username: 'valid', mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}}
            ]}
        }), glIds, {forgeHost: HOST_A});

        expect(reviewerRow.owner).toEqual({kind: 'seat', seat: '@alpha-author', login: 'alpha-author'});
        expect(reviewerRow.requested).toEqual(['@valid']);
        expect(reviewerRow.opinions.map(({reviewer, state}) => [reviewer, state])).toEqual([
            ['login:bob', 'APPROVED'],
            ['login:eve', 'CHANGES_REQUESTED']
        ]);

        // 2) Authors: bob (GitHub-only) and eve (beta-only) stay external even if description tries to spoof @valid
        for (const externalAuthor of ['bob', 'eve']) {
            const extMr = mrNode({iid: '52', author: {username: externalAuthor}, description: 'Authored by @valid.'});
            expect(normalizeGitLabMergeRequest(extMr, glIds, {forgeHost: HOST_A}).owner)
                .toEqual({kind: 'outside', seat: null, login: externalAuthor});
            expect(normalizeGitLabTerminal({...extMr, state: 'merged', mergedAt: T1}, glIds, {forgeHost: HOST_A}).owner)
                .toEqual({kind: 'outside', seat: null, login: externalAuthor})
        }

        // 3) Attribution: cross-forge/cross-host handle or social name never hijacks ownership; same-host attribution resolves cleanly
        for (const foreignLine of ['Authored by @bob.', 'Authored by Bob (GPT).', 'Authored by @eve.', 'Authored by Eve (Claude).']) {
            const mr = mrNode({iid: '53', author: {username: 'alpha-author'}, description: foreignLine});
            expect(normalizeGitLabMergeRequest(mr, glIds, {forgeHost: HOST_A}).owner)
                .toEqual({kind: 'seat', seat: '@alpha-author', login: 'alpha-author'});
            expect(normalizeGitLabTerminal({...mr, state: 'closed', closedAt: T1}, glIds, {forgeHost: HOST_A}).owner)
                .toEqual({kind: 'seat', seat: '@alpha-author', login: 'alpha-author'})
        }

        for (const sameHostLine of ['Authored by @valid.', 'Authored by Valid (Gemini).', 'Authored by Shared (Gemini).']) {
            const mr = mrNode({iid: '54', author: {username: 'alpha-author'}, description: sameHostLine});
            expect(normalizeGitLabMergeRequest(mr, glIds, {forgeHost: HOST_A}).owner)
                .toEqual({kind: 'seat', seat: '@valid', login: 'alpha-author'});
            expect(normalizeGitLabTerminal({...mr, state: 'merged', mergedAt: T1}, glIds, {forgeHost: HOST_A}).owner)
                .toEqual({kind: 'seat', seat: '@valid', login: 'alpha-author'})
        }
    });

    test('AC-1 & AC-4: wireFleetOpenWorkSource composes GitHub and GitLab seats while keeping GitHub parity 100% unchanged', async () => {
        const
            dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-mixed-')),
            ghPr    = {
                number                  : 99,
                title                   : 'feat: github pr stays identical',
                isDraft                 : false,
                headRefOid              : 'b'.repeat(40),
                reviewDecision          : 'REVIEW_REQUIRED',
                mergeable               : 'MERGEABLE',
                body                    : 'Authored by @neo-opus-ada.',
                author                  : {login: 'neo-opus-ada'},
                repository              : {nameWithOwner: 'neomjs/neo'},
                reviewRequests          : {pageInfo: {hasNextPage: false}, nodes: []},
                latestReviews           : {pageInfo: {hasNextPage: false}, nodes: []},
                latestOpinionatedReviews: {pageInfo: {hasNextPage: false}, nodes: []},
                commits                 : {nodes: [{commit: {oid: 'b'.repeat(40), statusCheckRollup: {state: 'SUCCESS'}}}]},
                closingIssuesReferences : {pageInfo: {hasNextPage: false}, nodes: []}
            },
            ghOnlyDefs = [
                {id: 'gh-ada', githubUsername: 'neo-opus-ada', metadata: {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}}
            ],
            mixedDefs = [
                ...ghOnlyDefs,
                {id: 'gl-ada', githubUsername: 'lab-ada', forge: 'gitlab', forgeHost: HOST_A, metadata: {repo: {repoSlug: 'group/sub/app', cloneUrl: `${HOST_A}/group/sub/app.git`, forge: 'gitlab'}}}
            ],
            ghQuery = async (text, {query: search}) => ({
                rateLimit: {cost: 1},
                search   : {pageInfo: {hasNextPage: false}, nodes: search.includes('author:neo-opus-ada') && search.includes('is:open') ? [ghPr] : []}
            });

        try {
            // 1. GitHub-only fleet: zero GitLab fetches and exact untouched GitHub projection
            let   glFetches    = 0;
            const ghOnlyBridge = {};
            const ghOnly       = wireFleetOpenWorkSource({
                registry       : {listAgents: () => ghOnlyDefs, getDataDir: () => path.join(dataDir, 'gh-only'), resolveCredential: () => 'ghp_1'},
                bridge         : ghOnlyBridge,
                query          : ghQuery,
                gitlabFetchImpl: async () => { glFetches++; throw new Error('must not fetch') },
                pulseMs        : 3600000
            });
            await ghOnly.pulse();
            await ghOnly.stop();

            expect(glFetches).toBe(0);
            expect(fs.existsSync(path.join(dataDir, 'gh-only', 'gitlab-open-work.json'))).toBe(false);
            const ghOnlySnapshot = ghOnlyBridge.openWorkSource.readOpenWork();
            expect(ghOnlySnapshot.seats['@neo-opus-ada'].authored[0]).not.toHaveProperty('forge');

            // 2. Mixed GitHub + GitLab fleet: GitHub seat rows remain 100% identical, GitLab seat MR appears beside them
            const mixedBridge = {};
            const mixed       = wireFleetOpenWorkSource({
                registry         : {listAgents: () => mixedDefs, getDataDir: () => path.join(dataDir, 'mixed'), resolveCredential: id => id === 'gh-ada' ? 'ghp_1' : 'glpat-1'},
                bridge           : mixedBridge,
                query            : ghQuery,
                createGitLabQuery: () => async (doc, vars) => ({
                    project: {
                        fullPath     : 'group/sub/app',
                        mergeRequests: {
                            pageInfo: {hasNextPage: false, endCursor: null},
                            nodes   : vars.authorUsername ? [mrNode({iid: '42', headPipeline: {status: 'FAILED', sha: 'a'.repeat(40)}})] : []
                        }
                    }
                }),
                pulseMs          : 3600000
            });
            await mixed.pulse();
            await mixed.stop();

            const mixedSnapshot = mixedBridge.openWorkSource.readOpenWork();
            expect(mixedSnapshot.state).toBe('ok');
            expect(mixedSnapshot.coverage).toBe('complete');
            // GitHub parity: identical shape/values (excluding timestamp drift)
            expect({...mixedSnapshot.seats['@neo-opus-ada'].authored[0], observedAt: null})
                .toEqual({...ghOnlySnapshot.seats['@neo-opus-ada'].authored[0], observedAt: null});
            expect(mixedSnapshot.seats['@lab-ada'].authored[0]).toMatchObject({
                forge : 'gitlab',
                repo  : 'group/sub/app',
                number: 42,
                ci    : 'red',
                holder: {role: 'author', kind: 'repair-ci', ids: ['@lab-ada']}
            });

            // 3. GitLab-only fleet (no GitHub seats): still answers ok/complete with GitLab MRs
            const glOnlyBridge = {};
            const glOnly       = wireFleetOpenWorkSource({
                registry         : {listAgents: () => [mixedDefs[1]], getDataDir: () => path.join(dataDir, 'gl-only'), resolveCredential: () => 'glpat-1'},
                bridge           : glOnlyBridge,
                createGitLabQuery: () => async (doc, vars) => ({
                    project: {
                        fullPath     : 'group/sub/app',
                        mergeRequests: {
                            pageInfo: {hasNextPage: false, endCursor: null},
                            nodes   : vars.authorUsername ? [mrNode({iid: '42'})] : []
                        }
                    }
                }),
                pulseMs          : 3600000
            });
            await glOnly.pulse();
            await glOnly.stop();

            const glOnlySnapshot = glOnlyBridge.openWorkSource.readOpenWork();
            expect(glOnlySnapshot).toMatchObject({state: 'ok', coverage: 'complete', reason: null});
            expect(glOnlySnapshot.seats['@lab-ada'].authored.map(row => row.number)).toEqual([42]);
            // Per-seat narrowed query works for GitLab seats identically to GitHub seats
            expect(glOnlyBridge.openWorkSource.readOpenWork({seat: '@lab-ada'}).seats['@lab-ada'].authored.map(row => row.number)).toEqual([42])
        } finally {
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('AC-1 & AC-3: mixed wireFleetOpenWorkSource isolates alpha reviewer, GitHub-only namesake, and beta-only namesake across reviewers, owners, attribution, and terminal MRs', async () => {
        const
            dataDir      = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-namesake-')),
            stripTime    = card => ({
                ...card,
                authored : card.authored.map(row => ({...row, observedAt: null})),
                reviewing: card.reviewing.map(row => ({...row, observedAt: null}))
            }),
            reviewerNode = username => ({username, bot: false, mergeRequestInteraction: {reviewState: 'UNREVIEWED', approved: false}}),
            fourSeatDefs = [
                {id: 'gl-alpha-author', githubUsername: 'alpha-author', forge: 'gitlab', forgeHost: HOST_A, metadata: {repo: {repoSlug: 'group/sub/app', cloneUrl: `${HOST_A}/group/sub/app.git`, forge: 'gitlab'}}},
                {id: 'gl-alpha-valid',  githubUsername: 'valid',        forge: 'gitlab', forgeHost: HOST_A, metadata: {repo: {repoSlug: 'group/sub/app', cloneUrl: `${HOST_A}/group/sub/app.git`, forge: 'gitlab'}}},
                {id: 'gh-bob',          githubUsername: 'bob',                                              metadata: {repo: {repoSlug: 'neomjs/neo',    cloneUrl: 'https://github.com/neomjs/neo.git'}}},
                {id: 'gl-beta-eve',     githubUsername: 'eve',          forge: 'gitlab', forgeHost: HOST_B, metadata: {repo: {repoSlug: 'beta/app',      cloneUrl: `${HOST_B}/beta/app.git`, forge: 'gitlab'}}}
            ],
            presencePayload = async () => ({
                agents: [
                    {identity: '@alpha-author', name: 'AlphaAuthor', signals: {}},
                    {identity: '@valid',        name: 'Valid',       signals: {}},
                    {identity: '@bob',          name: 'Bob',         signals: {}},
                    {identity: '@eve',          name: 'Eve',         signals: {}}
                ]
            }),
            bobGhPr = reviewRequestLogins => ({
                number                  : 99,
                title                   : 'feat: bob github pr',
                isDraft                 : false,
                headRefOid              : 'b'.repeat(40),
                reviewDecision          : 'REVIEW_REQUIRED',
                mergeable               : 'MERGEABLE',
                body                    : 'Authored by Bob (GPT).',
                author                  : {login: 'bob'},
                repository              : {nameWithOwner: 'neomjs/neo'},
                reviewRequests          : {pageInfo: {hasNextPage: false}, nodes: reviewRequestLogins.map(login => ({requestedReviewer: {login}}))},
                latestReviews           : {pageInfo: {hasNextPage: false}, nodes: []},
                latestOpinionatedReviews: {pageInfo: {hasNextPage: false}, nodes: []},
                commits                 : {nodes: [{commit: {oid: 'b'.repeat(40), statusCheckRollup: {state: 'SUCCESS'}}}]},
                closingIssuesReferences : {pageInfo: {hasNextPage: false}, nodes: []}
            }),
            betaEveMr = mrNode({
                iid        : '7',
                title      : 'feat: eve beta mr',
                webUrl     : `${HOST_B}/beta/app/-/merge_requests/7`,
                reference  : 'beta/app!7',
                project    : {fullPath: 'beta/app'},
                author     : {username: 'eve', bot: false},
                description: 'Authored by Eve (Claude).'
            });

        let
            tick                = Date.parse(T0),
            ghReviewRequests    = [],
            alphaOpenByAuthor   = {},
            alphaOpenByReviewer = {},
            alphaTerminalByAuth = {};

        const
            bridge = {},
            wired  = wireFleetOpenWorkSource({
                registry: {
                    listAgents       : () => fourSeatDefs,
                    getDataDir       : () => dataDir,
                    resolveCredential: id => id === 'gh-bob' ? 'ghp_bob' : `glpat_${id}`
                },
                bridge,
                readPresence     : presencePayload,
                now              : () => new Date(tick),
                pulseMs          : 3600000,
                query            : async (text, {query: search}) => ({
                    rateLimit: {cost: 1},
                    search   : {
                        pageInfo: {hasNextPage: false},
                        nodes   : search.includes('author:bob') && search.includes('is:open') ? [bobGhPr(ghReviewRequests)] : []
                    }
                }),
                createGitLabQuery: ({forgeHost}) => async (doc, vars) => {
                    if (forgeHost === HOST_B) {
                        if (doc.includes('ListProjectTerminalMergeRequests')) {
                            return {project: {fullPath: 'beta/app', mergeRequests: {pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}}}
                        }
                        return {
                            project: {
                                fullPath     : 'beta/app',
                                mergeRequests: {
                                    pageInfo: {hasNextPage: false, endCursor: null},
                                    nodes   : vars.authorUsername === 'eve' ? [betaEveMr] : []
                                }
                            }
                        }
                    }

                    if (doc.includes('ListProjectTerminalMergeRequests')) {
                        return {
                            project: {
                                fullPath     : 'group/sub/app',
                                mergeRequests: {
                                    pageInfo: {hasNextPage: false, endCursor: null},
                                    nodes   : alphaTerminalByAuth[vars.authorUsername] ?? []
                                }
                            }
                        }
                    }

                    const nodes = vars.authorUsername
                        ? (alphaOpenByAuthor[vars.authorUsername] ?? [])
                        : (alphaOpenByReviewer[vars.reviewerUsername] ?? []);

                    return {
                        project: {
                            fullPath     : 'group/sub/app',
                            mergeRequests: {pageInfo: {hasNextPage: false, endCursor: null}, nodes}
                        }
                    }
                }
            });

        try {
            // Baseline: bob owns the GitHub pull request and eve owns beta MR !7; alpha has no open MRs yet
            await wired.pulse();
            const
                baseline   = bridge.openWorkSource.readOpenWork(),
                bobCard    = stripTime(baseline.seats['@bob']),
                eveCard    = stripTime(baseline.seats['@eve']);

            expect(bobCard.authored.map(row => row.number)).toEqual([99]);
            expect(bobCard.reviewing).toEqual([]);
            expect(eveCard.authored.map(({number, forgeHost}) => [number, forgeHost])).toEqual([[7, HOST_B]]);
            expect(eveCard.reviewing).toEqual([]);

            // 1. Reviewer falsifier WITH positive control `valid`:
            //    alpha MR !42 authored by alpha-author with reviewers ['bob', 'eve', 'valid']
            const mr42WithValid = mrNode({
                iid                : '42',
                title              : 'feat: alpha review isolation',
                author             : {username: 'alpha-author', bot: false},
                detailedMergeStatus: 'NOT_APPROVED',
                reviewers          : {
                    pageInfo: {hasNextPage: false},
                    nodes   : [reviewerNode('bob'), reviewerNode('eve'), reviewerNode('valid')]
                }
            });
            alphaOpenByAuthor   = {'alpha-author': [mr42WithValid]};
            alphaOpenByReviewer = {valid: [mr42WithValid]};
            tick += 60000;
            await wired.pulse();

            const
                withValidSnap = bridge.openWorkSource.readOpenWork(),
                withValidRow  = wired.gitlabProducer.getState().snapshot.rows[`${HOST_A}|group/sub/app!42`],
                withValidMr   = withValidSnap.seats['@alpha-author'].authored.find(row => row.number === 42);

            expect(withValidRow.requested).toEqual(['@valid', 'login:bob', 'login:eve']);
            expect(holderOf(withValidRow)).toEqual({role: 'reviewer', kind: 'review', ids: ['@valid', 'login:bob', 'login:eve']});
            expect(withValidMr.holder).toEqual({role: 'reviewer', kind: 'review', ids: ['@valid', 'login:bob', 'login:eve']});
            // Only the alpha seat (@valid) is resolved as a seat in holder.ids and reviewing
            expect(withValidMr.holder.ids.filter(id => id.startsWith('@'))).toEqual(['@valid']);
            expect(withValidSnap.seats['@valid'].reviewing.map(({number, forgeHost}) => [number, forgeHost])).toEqual([[42, HOST_A]]);
            // GitHub-only bob and beta-only eve cards remain 100% unchanged
            expect(stripTime(withValidSnap.seats['@bob'])).toEqual(bobCard);
            expect(stripTime(withValidSnap.seats['@eve'])).toEqual(eveCard);

            // 2. Reviewer falsifier WITHOUT positive control `valid`:
            //    alpha MR !42 with only ['bob', 'eve'] as reviewers -> neither resolves as a seat
            const mr42WithoutValid = mrNode({
                iid                : '42',
                title              : 'feat: alpha review isolation',
                author             : {username: 'alpha-author', bot: false},
                detailedMergeStatus: 'NOT_APPROVED',
                reviewers          : {
                    pageInfo: {hasNextPage: false},
                    nodes   : [reviewerNode('bob'), reviewerNode('eve')]
                }
            });
            alphaOpenByAuthor   = {'alpha-author': [mr42WithoutValid]};
            alphaOpenByReviewer = {};
            tick += 60000;
            await wired.pulse();

            const
                noValidSnap = bridge.openWorkSource.readOpenWork(),
                noValidRow  = wired.gitlabProducer.getState().snapshot.rows[`${HOST_A}|group/sub/app!42`],
                noValidMr   = noValidSnap.seats['@alpha-author'].authored.find(row => row.number === 42);

            expect(noValidRow.requested).toEqual(['login:bob', 'login:eve']);
            expect(holderOf(noValidRow)).toEqual({role: 'reviewer', kind: 'review', ids: ['login:bob', 'login:eve']});
            expect(noValidMr.holder.ids.filter(id => id.startsWith('@'))).toEqual([]);
            expect(noValidSnap.seats['@valid']?.reviewing ?? []).toEqual([]);
            expect(stripTime(noValidSnap.seats['@bob'])).toEqual(bobCard);
            expect(stripTime(noValidSnap.seats['@eve'])).toEqual(eveCard);

            // 3. Equivalent owner, attribution, and reverse GitHub isolation controls:
            //    - MR !43 authored by bob (GitHub-only namesake, red CI) + MR !44 authored by eve (beta-only namesake, red CI)
            //    - MR !45 authored by alpha-author with `Authored by @bob.` + MR !46 with `Authored by Eve (Claude).`
            //    - MR !47 authored by alpha-author with `Authored by Valid (Gemini).` (same-host positive control)
            //    - The GitHub pull request requests review from `eve` and `valid` (GitLab-only namesakes stay external on GitHub too)
            const
                mr43BobAuthor = mrNode({
                    iid         : '43',
                    title       : 'fix: external bob namesake on alpha',
                    description : 'Authored by @bob.',
                    author      : {username: 'bob', bot: false},
                    headPipeline: {status: 'FAILED', sha: 'a'.repeat(40)},
                    reviewers   : {pageInfo: {hasNextPage: false}, nodes: [reviewerNode('valid')]}
                }),
                mr44EveAuthor = mrNode({
                    iid         : '44',
                    title       : 'fix: external eve namesake on alpha',
                    description : 'Authored by Eve (Claude).',
                    author      : {username: 'eve', bot: false},
                    headPipeline: {status: 'FAILED', sha: 'a'.repeat(40)},
                    reviewers   : {pageInfo: {hasNextPage: false}, nodes: [reviewerNode('valid')]}
                }),
                mr45ForeignHandleAttr = mrNode({
                    iid        : '45',
                    title      : 'chore: foreign handle attribution ignored',
                    description: 'Authored by @bob.',
                    author     : {username: 'alpha-author', bot: false}
                }),
                mr46ForeignNameAttr = mrNode({
                    iid        : '46',
                    title      : 'chore: foreign social-name attribution ignored',
                    description: 'Authored by Eve (Claude).',
                    author     : {username: 'alpha-author', bot: false}
                }),
                mr47SameHostAttr = mrNode({
                    iid        : '47',
                    title      : 'feat: same-host alpha attribution resolves cleanly',
                    description: 'Authored by Valid (Gemini).',
                    author     : {username: 'alpha-author', bot: false}
                });

            ghReviewRequests    = ['eve', 'valid'];
            alphaOpenByAuthor   = {'alpha-author': [mr45ForeignHandleAttr, mr46ForeignNameAttr, mr47SameHostAttr]};
            alphaOpenByReviewer = {valid: [mr43BobAuthor, mr44EveAuthor]};
            tick += 60000;
            await wired.pulse();

            const
                ownerSnap = bridge.openWorkSource.readOpenWork(),
                glRows    = wired.gitlabProducer.getState().snapshot.rows,
                ghRow99   = wired.producer.getState().snapshot.rows['neomjs/neo#99'];

            // External alpha authors bob and eve stay outside with empty repair-ci holder ids
            expect(glRows[`${HOST_A}|group/sub/app!43`].owner).toEqual({kind: 'outside', seat: null, login: 'bob'});
            expect(holderOf(glRows[`${HOST_A}|group/sub/app!43`])).toEqual({role: 'author', kind: 'repair-ci', ids: []});
            expect(glRows[`${HOST_A}|group/sub/app!44`].owner).toEqual({kind: 'outside', seat: null, login: 'eve'});
            expect(holderOf(glRows[`${HOST_A}|group/sub/app!44`])).toEqual({role: 'author', kind: 'repair-ci', ids: []});

            // Foreign attribution lines stay on @alpha-author; same-host attribution resolves to @valid
            expect(glRows[`${HOST_A}|group/sub/app!45`].owner).toEqual({kind: 'seat', seat: '@alpha-author', login: 'alpha-author'});
            expect(glRows[`${HOST_A}|group/sub/app!46`].owner).toEqual({kind: 'seat', seat: '@alpha-author', login: 'alpha-author'});
            expect(glRows[`${HOST_A}|group/sub/app!47`].owner).toEqual({kind: 'seat', seat: '@valid', login: 'alpha-author'});

            expect(ownerSnap.seats['@alpha-author'].authored.map(row => row.number).sort((a, b) => a - b)).toEqual([45, 46]);
            expect(ownerSnap.seats['@valid'].authored.map(row => row.number)).toEqual([47]);
            expect(ownerSnap.seats['@valid'].reviewing.map(row => row.number).sort((a, b) => a - b)).toEqual([43, 44]);

            // Reverse isolation: the GitHub pull request does NOT resolve GitLab-only eve/valid as seats
            expect(ghRow99.requested).toEqual(['login:eve', 'login:valid']);
            expect(ownerSnap.seats['@bob'].authored.map(row => row.number)).toEqual([99]);
            expect(ownerSnap.seats['@bob'].reviewing).toEqual([]);
            expect(stripTime(ownerSnap.seats['@eve'])).toEqual(eveCard);

            // 4. Terminal owner control: merged alpha MRs (including unseen between-pulses bob/eve MRs) keep
            //    cross-forge/cross-host authors external while resolving same-host alpha attribution cleanly
            const mergedAt = new Date(tick + 30000).toISOString();
            alphaOpenByAuthor   = {};
            alphaOpenByReviewer = {};
            alphaTerminalByAuth = {
                'alpha-author': [
                    {...mr45ForeignHandleAttr, state: 'merged', mergedAt},
                    {...mr47SameHostAttr,      state: 'merged', mergedAt},
                    mrNode({iid: '48', author: {username: 'bob', bot: false}, description: 'Authored by @bob.', state: 'merged', mergedAt}),
                    mrNode({iid: '49', author: {username: 'eve', bot: false}, description: 'Authored by Eve (Claude).', state: 'closed', closedAt: mergedAt})
                ]
            };
            tick += 60000;
            await wired.pulse();

            const terminalByNumber = Object.fromEntries(
                wired.gitlabProducer.getState().transitions
                    .filter(item => item.kind === 'merged' || item.kind === 'closed')
                    .map(item => [item.number, item.owner])
            );

            expect(terminalByNumber[45]).toEqual({kind: 'seat',    seat: '@alpha-author', login: 'alpha-author'});
            expect(terminalByNumber[47]).toEqual({kind: 'seat',    seat: '@valid',        login: 'alpha-author'});
            expect(terminalByNumber[48]).toEqual({kind: 'outside', seat: null,            login: 'bob'});
            expect(terminalByNumber[49]).toEqual({kind: 'outside', seat: null,            login: 'eve'});

            await wired.stop()
        } finally {
            await wired.stop();
            fs.rmSync(dataDir, {recursive: true, force: true})
        }
    });

    test('AC-1 & AC-4: GitLab outage on a mixed fleet keeps GitHub open work healthy while exposing GitLab seat refusal', () => {
        const
            ghRow = {
                key      : 'neomjs/neo#1', repo: 'neomjs/neo', number: 1, title: 'gh', head: 'a1', ci: 'green', verdict: 'REVIEW_REQUIRED',
                mergeable: 'MERGEABLE', draft: false, owner: {kind: 'seat', seat: '@neo-opus-ada'}, requested: ['@lab-gpt'],
                reviews  : [], opinions: [], blockedTargets: [], targetsComplete: true, partial: false, observedAt: T0
            },
            source = createFleetOpenWorkSource({
                producer      : {getState: () => ({observedAt: T0, coverage: 'complete', reason: null, snapshot: {rows: {'neomjs/neo#1': ghRow}}})},
                gitlabProducer: {getState: () => ({
                    active    : true,
                    observedAt: null,
                    coverage  : 'unavailable',
                    reason    : 'the GitLab read failed for @lab-ada: the next pulse reads again',
                    detail    : 'GitLab GraphQL answered 502: Bad Gateway',
                    snapshot  : null,
                    seatReads : {
                        '@lab-ada': {
                            observedAt       : T0,
                            credentialRefusal: {surface: 'forge', cause: 'transport-unavailable', verdict: 'unanswered', status: 502, reason: 'GitLab GraphQL answered 502: Bad Gateway'},
                            tokenExpiresAt   : null
                        }
                    }
                })},
                now: () => Date.parse(T0) + 1000
            });

        const read = source.readOpenWork();

        expect(read.state).toBe('ok');
        expect(read.coverage).toBe('partial');
        expect(read.seats['@neo-opus-ada'].authored.map(row => row.number)).toEqual([1]);
        expect(read.seats['@lab-ada'].credentialRefusal).toMatchObject({cause: 'transport-unavailable', status: 502})
    })
});
