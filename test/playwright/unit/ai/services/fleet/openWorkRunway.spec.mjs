import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'OpenWorkRunwayTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import {expect, test} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';

import * as EngineStanding from 'neo.mjs/buildScripts/util/contributorStanding.mjs';
import {
    COLD_READY_CONTRACT_VERSION,
    COLD_READY_EVIDENCE_SHELF,
    COLD_READY_MEANINGFUL_CANDIDATE_CHECKS,
    COLD_READY_RUNWAY_POLICY,
    RUNWAY_STOCK_QUERY,
    classifyRunwayBand,
    createRunwayPulseReader,
    evaluateColdReadyRunway,
    evaluateRunwayObservation,
    projectRunwaySummary,
    readCanonicalRunway,
    resolveColdReadyCandidates,
    sanitizeRunwayForCopy
} from '../../../../../../ai/services/fleet/openWorkRunway.mjs';
import {createOpenWorkProducer}                                               from '../../../../../../ai/services/fleet/openWorkProducer.mjs';
import {createFleetOpenWorkSource, mergeOpenWorkProjections, projectOpenWork} from '../../../../../../ai/services/fleet/fleetOpenWorkSource.mjs';
import {wireFleetOpenWorkSource}                                              from '../../../../../../ai/services/fleet/wireFleetOpenWorkSource.mjs';
import {openWorkPublicationOf}                                                from '../../../../../../ai/services/fleet/wireFleetOpenWorkCopy.mjs';
import {ownOpenWorkOf, resetOpenWorkCopy, writeOpenWorkCopy}                  from '../../../../../../ai/services/memory-core/openWorkCopyStore.mjs';

const
    REPO_FULL           = 'neomjs/neo',
    POST_CUT_AT         = '2026-12-27T12:00:00.000Z',
    NOW_MS              = Date.parse(POST_CUT_AT) + 60_000,
    RETIRED_ADVICE_KEYS = [
        'belowLowWater', 'capacityAllowsRefill', 'evidenceShelfFirst', 'isQuota', 'lowWater',
        'lowWaterThreshold', 'needsRefill', 'recommendedRefillRange', 'targetMax', 'targetMin'
    ];

/**
 * @summary Builds a complete Engine GraphQL issue node fixture matching Engine `coldReadyRunway.spec.mjs`.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function graphqlColdNode({
    assignees        = [],
    blockedBy        = [],
    blockedByHasNext = false,
    blockedByTotal,
    blocking         = [],
    body             = 'Verified reproducible defect with unit test witness.',
    comments         = [],
    commentsHasPrev  = false,
    createdAt        = '2026-12-26T12:00:00Z',
    labels           = ['help wanted'],
    linkedPrs        = [],
    linkedPrsHasNext = false,
    number           = 25014,
    state            = 'OPEN',
    timeline         = []
} = {}) {
    return {
        assignees        : {nodes: assignees, pageInfo: {hasNextPage: false}},
        author           : {__typename: 'User', login: 'neo-gemini-maryam'},
        authorAssociation: 'MEMBER',
        blockedBy        : {
            nodes     : blockedBy,
            pageInfo  : {hasNextPage: blockedByHasNext},
            totalCount: blockedByTotal ?? blockedBy.length
        },
        blocking                      : {nodes: blocking, pageInfo: {hasNextPage: false}, totalCount: blocking.length},
        body,
        closedByPullRequestsReferences: {nodes: linkedPrs, pageInfo: {hasNextPage: linkedPrsHasNext}},
        comments                      : {nodes: comments, pageInfo: {hasPreviousPage: commentsHasPrev}},
        createdAt,
        databaseId                    : 7200000000 + number,
        labels                        : {nodes: labels.map(name => ({name})), pageInfo: {hasNextPage: false}},
        number,
        state,
        timelineItems                 : {nodes: timeline, pageInfo: {hasPreviousPage: false}}
    }
}

/**
 * @summary Builds a GitHub GraphQL comment node matching Engine claim-state fixtures.
 * @param {String} login
 * @param {String} createdAt
 * @param {String} body
 * @param {Object} [options]
 * @returns {Object}
 */
function gqlComment(login, createdAt, body, {association = 'NONE', id, type = 'User', updatedAt, userId} = {}) {
    return {
        author           : {__typename: type, login, ...(type === 'User' ? {databaseId: userId ?? 9001} : {})},
        authorAssociation: association,
        body,
        createdAt,
        databaseId       : id ?? Date.parse(createdAt),
        ...(updatedAt ? {updatedAt} : {}),
        userContentEdits : {nodes: [], pageInfo: {hasPreviousPage: false}}
    }
}

/**
 * @summary Builds mock GitHub GraphQL + REST GET readers serving stock, curated REST search pages,
 * GraphQL candidate batches, prose-blocker reference lookups, and empty open-work PR searches.
 * @param {Object} options
 * @returns {{query: Function, rest: Function, calls: Object[]}}
 */
function createMockGitHub({
    openIssues       = 32,
    openPullRequests = 12,
    stockError       = null,
    searchByLabel    = {},
    nodesByNumber    = {},
    refStates        = {},
    isPrivate        = false
} = {}) {
    const calls = [];

    const rest = async restPath => {
        calls.push({kind: 'rest', path: restPath});
        const
            url   = new URL(`https://api.github.com${restPath}`),
            q     = url.searchParams.get('q') ?? '',
            page  = Number(url.searchParams.get('page') ?? 1),
            match = q.match(/label:"([^"]+)"/),
            label = match ? match[1] : '',
            entry = searchByLabel[label];

        if (typeof entry === 'function') return entry({q, page, restPath});
        if (Array.isArray(entry)) return entry[page - 1] ?? {total_count: 0, incomplete_results: false, items: []};
        return entry ?? {total_count: 0, incomplete_results: false, items: []}
    };

    const query = async (text, variables = {}) => {
        calls.push({kind: 'graphql', text, variables});

        if (text.includes('OpenWorkRunwayStock')) {
            if (stockError) throw stockError;
            return {
                viewer    : {id: 'V_1'},
                rateLimit : {cost: 1, limit: 5000, remaining: 4999, resetAt: '2026-12-27T13:00:00Z'},
                repository: {
                    isPrivate,
                    openIssues      : {totalCount: openIssues},
                    openPullRequests: {totalCount: openPullRequests}
                }
            }
        }

        if (text.includes('ColdReadyCandidates')) {
            const repoData = {isPrivate};

            for (const m of text.matchAll(/i(\d+):\s*issue\(number:\s*(\d+)\)/g)) {
                repoData[`i${m[1]}`] = nodesByNumber[Number(m[2])] ?? null
            }

            return {repository: repoData}
        }

        if (text.includes('ColdReadyReferenceStates')) {
            const repoData = {isPrivate};

            for (const m of text.matchAll(/ref_(\d+):\s*issueOrPullRequest\(number:\s*(\d+)\)/g)) {
                const state = refStates[Number(m[2])];
                repoData[`ref_${m[1]}`] = state ? {__typename: 'Issue', state} : null
            }

            return {repository: repoData}
        }

        return {
            viewer   : {id: 'V_1'},
            rateLimit: {cost: 1, limit: 5000, remaining: 4998, resetAt: '2026-12-27T13:00:00Z'},
            search   : {pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}
        }
    };

    return {query, rest, calls}
}

test.describe('openWorkRunway — canonical Engine cold-ready runway in Fleet open-work reads', () => {
    test.beforeEach(() => resetOpenWorkCopy());
    test.afterAll(() => resetOpenWorkCopy());

    test('AC-1: directly imports the pinned Engine v3 canonical exports with zero duplicated predicate or numeric quota fields', () => {
        expect(COLD_READY_CONTRACT_VERSION).toBe(3);
        expect(COLD_READY_CONTRACT_VERSION).toBe(EngineStanding.COLD_READY_CONTRACT_VERSION);
        expect(COLD_READY_EVIDENCE_SHELF).toBe(EngineStanding.COLD_READY_EVIDENCE_SHELF);
        expect(COLD_READY_MEANINGFUL_CANDIDATE_CHECKS).toBe(EngineStanding.COLD_READY_MEANINGFUL_CANDIDATE_CHECKS);
        expect(COLD_READY_MEANINGFUL_CANDIDATE_CHECKS).toContain('one-curated-label-on-promotion');
        expect(COLD_READY_MEANINGFUL_CANDIDATE_CHECKS).not.toContain('both-curated-labels-on-promotion');
        expect(COLD_READY_RUNWAY_POLICY).toBe(EngineStanding.COLD_READY_RUNWAY_POLICY);
        expect(COLD_READY_RUNWAY_POLICY).not.toHaveProperty('lowWaterThreshold');
        expect(COLD_READY_RUNWAY_POLICY).not.toHaveProperty('targetMin');
        expect(COLD_READY_RUNWAY_POLICY).not.toHaveProperty('targetMax');
        expect(evaluateColdReadyRunway).toBe(EngineStanding.evaluateColdReadyRunway);
        expect(evaluateRunwayObservation).toBe(EngineStanding.evaluateRunwayObservation);
        expect(resolveColdReadyCandidates).toBe(EngineStanding.resolveColdReadyCandidates);
    });

    test('AC-1: identical fixtures for assigned, live/denied claim, open PR, native+prose blocker, advanced_search+-is:blocked, and read-only enforcement', async () => {
        const
            // Ready issue observed across both curated label queries (testing deduplication + steward warning)
            readyDup   = graphqlColdNode({number: 25101, labels: ['good first issue', 'help wanted']}),
            // Ready issue whose prior claim was explicitly denied by maintainer (remains ready!)
            deniedNode = graphqlColdNode({
                number  : 25102,
                labels  : ['good first issue'],
                comments: [
                    gqlComment('alice', '2026-12-27T08:00:00Z', 'I would like to work on this issue.', {id: 101}),
                    gqlComment('neo-gemini-julia', '2026-12-27T08:15:00Z', 'Holding this until you wrap up your active PR first — not assigned.', {
                        association: 'MEMBER',
                        id         : 102
                    }),
                    gqlComment('github-actions', '2026-12-27T08:16:00Z',
                        "Thanks, @alice! You're already assigned to #25000.\n<!-- claim-responder:@alice -->\n<!-- claim-refused:101 -->",
                        {id: 103, type: 'Bot'})
                ]
            }),
            // Assigned issue (excluded)
            assignedNode = graphqlColdNode({
                number   : 25103,
                assignees: [{__typename: 'User', login: 'bob', databaseId: 42}]
            }),
            // Live active 24h claim (excluded)
            liveClaimNode = graphqlColdNode({
                number  : 25104,
                comments: [
                    gqlComment('carol', '2026-12-27T10:00:00Z', 'I would like to work on this!', {id: 201})
                ]
            }),
            // Open linked implementing PR (excluded)
            openPrNode = graphqlColdNode({
                number   : 25105,
                linkedPrs: [{number: 25999, state: 'OPEN', repository: {nameWithOwner: REPO_FULL}, author: {__typename: 'User', login: 'dave'}}]
            }),
            // Open native blockedBy issue (excluded)
            nativeBlockedNode = graphqlColdNode({
                number   : 25106,
                blockedBy: [{number: 24710, state: 'OPEN', repository: {nameWithOwner: REPO_FULL, isPrivate: false}}]
            }),
            // Unwired prose blocker referencing an open issue (excluded + repair flagged)
            proseBlockedNode = graphqlColdNode({
                number: 25107,
                body  : 'Ready for a contributor once #24710 is merged.'
            }),
            searchItem = n => ({id: 7200000000 + n, number: n}),
            {query, rest, calls} = createMockGitHub({
                openIssues      : 32,
                openPullRequests: 12,
                searchByLabel   : {
                    'good first issue': {
                        total_count       : 5,
                        incomplete_results: false,
                        items             : [25101, 25102, 25103, 25104, 25107].map(searchItem)
                    },
                    'help wanted': {
                        total_count       : 3,
                        incomplete_results: false,
                        items             : [25101, 25105, 25106].map(searchItem)
                    }
                },
                nodesByNumber: {
                    25101: readyDup,
                    25102: deniedNode,
                    25103: assignedNode,
                    25104: liveClaimNode,
                    25105: openPrNode,
                    25106: nativeBlockedNode,
                    25107: proseBlockedNode
                },
                refStates: {24710: 'OPEN'}
            });

        const raw = await readCanonicalRunway({repository: REPO_FULL, query, rest, at: POST_CUT_AT});

        expect(raw.complete).toBe(true);
        expect(raw.state).toBe('complete');
        expect(raw.mutationsPerformed).toBe(0);
        expect(raw.readyCount).toBe(2);
        expect(raw.readyNumbers).toEqual([25101, 25102]);
        expect(raw.deduplication).toEqual({distinctCount: 7, duplicateCount: 1, rawCount: 8});
        expect(raw.proseBlockerRepairs.map(r => r.number)).toEqual([25107]);

        const excludedReasons = Object.fromEntries(raw.excludedIssues.map(item => [item.number, item.reasons]));
        expect(excludedReasons[25103]).toContain('assigned');
        expect(excludedReasons[25104]).toContain('active-claim');
        expect(excludedReasons[25105]).toContain('open-linked-pr');
        expect(excludedReasons[25106]).toContain('native-open-blocker');
        expect(excludedReasons[25107]).toContain('prose-open-blocker');

        // Strictly read-only, and every REST search uses advanced_search=true with -is:blocked
        const restCalls = calls.filter(c => c.kind === 'rest');
        expect(restCalls.length).toBeGreaterThanOrEqual(2);
        for (const c of restCalls) {
            const parsed = new URL(`https://api.github.com${c.path}`);
            expect(parsed.pathname).toBe('/search/issues');
            expect(parsed.searchParams.get('advanced_search')).toBe('true');
            expect(parsed.searchParams.get('q')).toContain('-is:blocked');
        }
        expect(calls.every(c => c.kind === 'graphql' ? !/\bmutation\b/i.test(c.text) : c.path.startsWith('/search/issues?'))).toBe(true);

        const summary = projectRunwaySummary(raw, {now: NOW_MS});
        expect(summary.contractVersion).toBe(3);
        expect(summary.band).toBe('green');
        expect(summary.readyCount).toBe(2);
        expect(summary.verifiedReadyCount).toBe(2);
        expect(summary.runway.signal).toBe('healthy');
        expect(summary.runway.action).toBe('none');
        expect(summary.runway.capacityAllowsPromotion).toBe(true);
        expect(summary.runway.reasons).toEqual([]);
        expect(summary.runway.evidenceShelf).toEqual(COLD_READY_EVIDENCE_SHELF);
        for (const retiredKey of RETIRED_ADVICE_KEYS) {
            expect(summary.runway).not.toHaveProperty(retiredKey);
        }
    });

    test('AC-1: missing page, incomplete_results, missing reader, and stock read failure fail closed to unknown (never 0 or healthy)', async () => {
        const truncated = createMockGitHub({
            openIssues      : 20,
            openPullRequests: 8,
            searchByLabel   : {
                'good first issue': {total_count: 100, incomplete_results: true, items: [{id: 1, number: 25101}]},
                'help wanted'     : {total_count: 0, incomplete_results: false, items: []}
            },
            nodesByNumber: {25101: graphqlColdNode({number: 25101})}
        });

        const resTrunc = await readCanonicalRunway({repository: REPO_FULL, query: truncated.query, rest: truncated.rest, at: POST_CUT_AT});
        expect(resTrunc.complete).toBe(false);
        expect(resTrunc.state).toBe('unknown');
        expect(resTrunc.readyCount).toBeNull();
        expect(resTrunc.runway.signal).toBe('hold-unknown');
        expect(resTrunc.runway.capacityAllowsPromotion).toBe(false);

        const stockFailed = createMockGitHub({
            stockError   : new Error('502 Bad Gateway'),
            searchByLabel: {
                'good first issue': {total_count: 1, incomplete_results: false, items: [{id: 1, number: 25101}]},
                'help wanted'     : {total_count: 0, incomplete_results: false, items: []}
            },
            nodesByNumber: {25101: graphqlColdNode({number: 25101})}
        });

        const resStock = await readCanonicalRunway({repository: REPO_FULL, query: stockFailed.query, rest: stockFailed.rest, at: POST_CUT_AT});
        expect(resStock.stock.state).toBe('unknown');
        expect(resStock.runway.signal).toBe('hold-unknown');
        expect(resStock.runway.capacityAllowsPromotion).toBe(false);

        const missingReader = await readCanonicalRunway({repository: REPO_FULL, query: null, rest: null, at: POST_CUT_AT});
        expect(missingReader.state).toBe('unknown');
        expect(missingReader.unknownReasons).toContain('runway-reader-unavailable');
        expect(missingReader.runway.capacityAllowsPromotion).toBe(false);
    });

    test('AC-1/AC-2: accepts 300 open issues as non-red without numeric refill cues; >25 PRs, runner pressure, and stale force drain/hold', async () => {
        const makeRaw = ({openIssues, openPullRequests, readyNumbers, runner}) => {
            const issues = readyNumbers.map(number => ({
                assignees       : [],
                blockedBy       : [],
                blocking        : [],
                body            : 'Verified issue.',
                comments        : [],
                created_at      : '2026-12-26T12:00:00Z',
                events          : [],
                id              : 7200000000 + number,
                isPrivate       : false,
                labels          : [{name: 'help wanted'}],
                number,
                openPullRequests: [],
                repository      : REPO_FULL,
                state           : 'open',
                user            : {id: 1, login: 'neo-gemini-julia', type: 'User'}
            }));

            return evaluateColdReadyRunway({
                at        : POST_CUT_AT,
                complete  : true,
                issues,
                repository: REPO_FULL,
                runner,
                stock     : {openIssues, openPullRequests}
            })
        };

        // AC-1: 300 open issues and 10 open PRs with 1 ready issue is healthy green (read-only count, no low-water refill)
        const highIssues = projectRunwaySummary(makeRaw({openIssues: 300, openPullRequests: 10, readyNumbers: [25201]}), {now: NOW_MS});
        expect(highIssues.band).toBe('green');
        expect(highIssues.stock.state).toBe('non-red');
        expect(highIssues.readyCount).toBe(1);
        expect(highIssues.runway.signal).toBe('healthy');
        expect(highIssues.runway.action).toBe('none');
        expect(highIssues.runway.capacityAllowsPromotion).toBe(true);
        expect(highIssues.runway.reasons).toEqual([]);
        expect(sanitizeRunwayForCopy(highIssues).error).toBeUndefined();

        // Orange non-red by open PR warning (>=20 PRs)
        const orange = projectRunwaySummary(makeRaw({openIssues: 300, openPullRequests: 20, readyNumbers: [25201]}), {now: NOW_MS});
        expect(orange.band).toBe('orange');
        expect(orange.runway.signal).toBe('healthy');
        expect(orange.runway.capacityAllowsPromotion).toBe(true);

        // Zero ready issues under non-red capacity still reports healthy telemetry honestly without refill quotas
        const zeroReady = projectRunwaySummary(makeRaw({openIssues: 300, openPullRequests: 10, readyNumbers: []}), {now: NOW_MS});
        expect(zeroReady.band).toBe('green');
        expect(zeroReady.readyCount).toBe(0);
        expect(zeroReady.runway.signal).toBe('healthy');
        expect(zeroReady.runway.action).toBe('none');
        expect(zeroReady.runway.capacityAllowsPromotion).toBe(true);

        // AC-2: Red by open PRs (26 > 25, 0 ready -> drain)
        const redPrs = projectRunwaySummary(makeRaw({openIssues: 30, openPullRequests: 26, readyNumbers: []}), {now: NOW_MS});
        expect(redPrs.band).toBe('red');
        expect(redPrs.runway.signal).toBe('drain-red');
        expect(redPrs.runway.action).toBe('drain');
        expect(redPrs.runway.capacityAllowsPromotion).toBe(false);
        expect(redPrs.runway.captureShelfOnRed).toEqual(COLD_READY_EVIDENCE_SHELF);

        // Runner pressure (>30 min median -> hold-runner-pressure)
        const runnerRed = projectRunwaySummary(
            makeRaw({openIssues: 30, openPullRequests: 10, readyNumbers: [25201], runner: {medianMinutes: 34, sampleSize: 12}}),
            {now: NOW_MS}
        );
        expect(runnerRed.runway.signal).toBe('hold-runner-pressure');
        expect(runnerRed.runway.action).toBe('hold');
        expect(runnerRed.runway.capacityAllowsPromotion).toBe(false);

        // Stale non-red (>5 min old -> downgrades to stale hold, clears capacityAllowsPromotion)
        const staleNonRed = projectRunwaySummary(
            makeRaw({openIssues: 30, openPullRequests: 10, readyNumbers: [25201]}),
            {now: Date.parse(POST_CUT_AT) + 6 * 60_000}
        );
        expect(staleNonRed.state).toBe('stale');
        expect(staleNonRed.complete).toBe(false);
        expect(staleNonRed.readyCount).toBeNull();
        expect(staleNonRed.runway.signal).toBe('hold-unknown');
        expect(staleNonRed.runway.action).toBe('hold');
        expect(staleNonRed.runway.capacityAllowsPromotion).toBe(false);
        expect(staleNonRed.unknownReasons).toContain('runway-observation-stale');
        for (const retiredKey of RETIRED_ADVICE_KEYS) {
            expect(staleNonRed.runway).not.toHaveProperty(retiredKey);
        }

        // Stale red still directs drain (26 open PRs)
        const staleRed = projectRunwaySummary(
            makeRaw({openIssues: 30, openPullRequests: 26, readyNumbers: []}),
            {now: Date.parse(POST_CUT_AT) + 6 * 60_000}
        );
        expect(staleRed.state).toBe('stale');
        expect(staleRed.band).toBe('red');
        expect(staleRed.runway.signal).toBe('drain-red');
        expect(staleRed.runway.action).toBe('drain');
        expect(staleRed.runway.capacityAllowsPromotion).toBe(false);

        // Unavailable (>60 min old) fails closed completely
        const unavailable = projectRunwaySummary(
            makeRaw({openIssues: 30, openPullRequests: 10, readyNumbers: [25201]}),
            {now: Date.parse(POST_CUT_AT) + 65 * 60_000}
        );
        expect(unavailable.state).toBe('unknown');
        expect(unavailable.runway.signal).toBe('hold-unknown');
        expect(unavailable.runway.capacityAllowsPromotion).toBe(false);
        expect(classifyRunwayBand({complete: false, stock: {state: 'non-red'}, runner: {state: 'not-evaluated'}})).toBe('unknown');
    });

    test('AC-3: end-to-end wireFleetOpenWorkSource -> openWorkProducer -> fleetOpenWorkSource -> openWorkCopyStore -> ownOpenWorkOf matches Engine v3 output', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-runway-'));

        try {
            const
                node1                = graphqlColdNode({number: 25301, labels: ['good first issue']}),
                node2                = graphqlColdNode({number: 25302, labels: ['help wanted']}),
                {query, rest, calls} = createMockGitHub({
                    openIssues      : 35,
                    openPullRequests: 14,
                    searchByLabel   : {
                        'good first issue': {total_count: 1, incomplete_results: false, items: [{id: 7200025301, number: 25301}]},
                        'help wanted'     : {total_count: 1, incomplete_results: false, items: [{id: 7200025302, number: 25302}]}
                    },
                    nodesByNumber: {25301: node1, 25302: node2}
                }),
                bridge   = {},
                nowDate  = new Date(POST_CUT_AT),
                registry = {
                    listAgents       : () => [{
                        id            : 'seat-julia',
                        githubUsername: 'neo-gemini-julia',
                        metadata      : {repo: {repoSlug: REPO_FULL, forge: 'github'}}
                    }],
                    getDataDir       : () => tmpDir,
                    resolveCredential: () => 'ghp_test_token'
                };

            const wired = wireFleetOpenWorkSource({
                registry,
                bridge,
                query,
                rest,
                now    : () => nowDate,
                pulseMs: 60 * 60 * 1000
            });

            try {
                const state = await wired.pulse();
                expect(state.runway).toBeDefined();

                const restSearchCalls = calls.filter(c => c.kind === 'rest' && c.path.startsWith('/search/issues?'));
                expect(restSearchCalls.length).toBeGreaterThanOrEqual(2);
                for (const c of restSearchCalls) {
                    const parsed = new URL(`https://api.github.com${c.path}`);
                    expect(parsed.searchParams.get('advanced_search')).toBe('true');
                    expect(parsed.searchParams.get('q')).toContain('-is:blocked');
                }

                const
                    readNow    = Date.parse(POST_CUT_AT) + 30_000,
                    source     = createFleetOpenWorkSource({producer: wired.producer, now: () => readNow}),
                    fleetView  = source.readOpenWork(),
                    seatView   = source.readOpenWork({seat: '@neo-gemini-julia'}),
                    mergedView = mergeOpenWorkProjections(fleetView, null, {now: () => readNow}),
                    pub        = openWorkPublicationOf(state, {now: () => readNow});

                expect(fleetView.state).toBe('ok');
                expect(fleetView.runway.contractVersion).toBe(3);
                expect(fleetView.runway.repository).toBe(REPO_FULL);
                expect(fleetView.runway.state).toBe('complete');
                expect(fleetView.runway.band).toBe('green');
                expect(fleetView.runway.readyCount).toBe(2);
                expect(fleetView.runway.readyNumbers).toEqual([25301, 25302]);
                expect(fleetView.runway.deduplication).toEqual({distinctCount: 2, duplicateCount: 0, rawCount: 2});
                expect(fleetView.runway.runway.signal).toBe('healthy');
                expect(fleetView.runway.runway.action).toBe('none');
                expect(fleetView.runway.runway.capacityAllowsPromotion).toBe(true);
                expect(fleetView.runway.runway.reasons).toEqual([]);

                // Per-seat narrowed Fleet read and merged projection keep the exact same runway
                expect(seatView.runway).toEqual(fleetView.runway);
                expect(mergedView.runway).toEqual(fleetView.runway);

                // Plane copy publish + ownOpenWorkOf matches fresh and downgrades when stale
                writeOpenWorkCopy('@operator', pub, {isAgent: () => true, now: readNow});
                const ownFresh = ownOpenWorkOf('@neo-gemini-julia', {now: readNow});
                expect(ownFresh.runway).toEqual(fleetView.runway);

                const ownStale = ownOpenWorkOf('@neo-gemini-julia', {now: Date.parse(POST_CUT_AT) + 7 * 60_000});
                expect(ownStale.state).toBe('stale');
                expect(ownStale.runway.state).toBe('stale');
                expect(ownStale.runway.runway.signal).toBe('hold-unknown');
                expect(ownStale.runway.runway.capacityAllowsPromotion).toBe(false);

                // Parity against direct Engine evaluation on the exact same issues
                const directEngine = evaluateColdReadyRunway({
                    at        : POST_CUT_AT,
                    complete  : true,
                    issues    : [EngineStanding.normalizeGraphqlColdReadyIssue(node1, {repository: REPO_FULL}), EngineStanding.normalizeGraphqlColdReadyIssue(node2, {repository: REPO_FULL})],
                    repository: REPO_FULL,
                    stock     : {openIssues: 35, openPullRequests: 14}
                });
                expect(ownFresh.runway.readyCount).toBe(directEngine.readyCount);
                expect(ownFresh.runway.readyNumbers).toEqual(directEngine.readyNumbers);
                expect(ownFresh.runway.runway.signal).toBe(directEngine.runway.signal);
                expect(ownFresh.runway.runway.action).toBe(directEngine.runway.action);
                expect(ownFresh.runway.runway.capacityAllowsPromotion).toBe(directEngine.runway.capacityAllowsPromotion);
            } finally {
                await wired.stop()
            }
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    });

    test('AC-3: observation falsifiers (>20% invalid starts, increased response wait, incomplete data) and copy-store v3 validation', async () => {
        const
            baseRaw = evaluateColdReadyRunway({
                at        : POST_CUT_AT,
                complete  : true,
                issues    : [],
                repository: REPO_FULL,
                stock     : {openIssues: 30, openPullRequests: 10}
            }),
            invalidExceeded = projectRunwaySummary(baseRaw, {
                now        : NOW_MS,
                observation: {invalidStartCount: 3, promotedCount: 10, baselineResponseWaitMinutes: 20, currentResponseWaitMinutes: 20}
            }),
            waitGrew = projectRunwaySummary(baseRaw, {
                now        : NOW_MS,
                observation: {invalidStartCount: 0, promotedCount: 10, baselineResponseWaitMinutes: 20, currentResponseWaitMinutes: 35}
            }),
            incompleteObs = projectRunwaySummary(baseRaw, {
                now        : NOW_MS,
                observation: {incomplete: true, invalidStartCount: 0, promotedCount: 10}
            });

        expect(invalidExceeded.observation.status).toBe('adjust');
        expect(invalidExceeded.observation.adjust).toBe(true);
        expect(invalidExceeded.observation.reasons).toContain('invalid-start-rate-exceeded');

        expect(waitGrew.observation.status).toBe('adjust');
        expect(waitGrew.observation.reasons).toContain('response-wait-increased');

        expect(incompleteObs.observation.status).toBe('unknown');
        expect(incompleteObs.observation.adjust).toBeNull();

        // AC-3: contract versions 1 and 2 are refused with sentences naming both versions; OpenAPI advertises v3
        const v2Error = sanitizeRunwayForCopy({contractVersion: 2}).error;
        expect(v2Error).toMatch(/\b2\b.*\b3\b/);
        expect(sanitizeRunwayForCopy({contractVersion: 1}).error).toMatch(/\b1\b.*\b3\b/);
        expect(sanitizeRunwayForCopy({...invalidExceeded, readyNumbers: [-1]}).error).toMatch(/readyNumbers/);
        expect(() => writeOpenWorkCopy('@operator', {
            observedAt: POST_CUT_AT,
            coverage  : 'complete',
            tracked   : ['@ada'],
            seats     : {'@ada': {authored: [], reviewing: []}},
            runway    : {contractVersion: 2}
        }, {isAgent: () => true, now: NOW_MS})).toThrow(/contractVersion 2.*3/);
        const advertised = Number(fs.readFileSync(path.resolve('ai/mcp/server/memory-core/openapi.yaml'), 'utf8').match(/runway:[\s\S]{0,200}contractVersion:\s*(\d+)/)?.[1]);
        expect(advertised).toBe(COLD_READY_CONTRACT_VERSION);
        writeOpenWorkCopy('@operator', {
            observedAt: POST_CUT_AT, coverage: 'complete', tracked: ['@ada'],
            seats     : {'@ada': {authored: [], reviewing: []}}, runway: {...projectRunwaySummary(baseRaw, {now: NOW_MS}), contractVersion: advertised}
        }, {isAgent: () => true, now: NOW_MS});
        expect(ownOpenWorkOf('@ada', {now: NOW_MS}).runway.contractVersion).toBe(COLD_READY_CONTRACT_VERSION);

        // Pulse reader ignores non-governed repositories without issuing any reads
        const pulseReader = createRunwayPulseReader({repos: [REPO_FULL]});
        await expect(pulseReader({slugs: ['neomjs/neo-agent-brain'], reader: {query: () => { throw new Error('must not run') }, rest: () => { throw new Error('must not run') }}, at: POST_CUT_AT})).resolves.toBeUndefined();
    });

    test('AC-2: producer error inside readRunway fails closed on runway without breaking PR open-work coverage', async () => {
        const
            {query}  = createMockGitHub(),
            producer = createOpenWorkProducer({
                readers   : async () => [{seat: '@neo-gemini-julia', login: 'neo-gemini-julia', apiBase: 'https://api.github.com', query, rest: null, benched: false}],
                repos     : async () => [REPO_FULL],
                identities: {byLogin: () => '@neo-gemini-julia', byName: () => '@neo-gemini-julia'},
                now       : () => new Date(POST_CUT_AT),
                readRunway: async () => { throw new Error('simulated runway failure') }
            });

        const
            state      = await producer.pulse(),
            projection = projectOpenWork(state, {now: () => NOW_MS});

        expect(projection.state).toBe('ok');
        expect(projection.coverage).toBe('complete');
        expect(projection.runway.state).toBe('unknown');
        expect(projection.runway.runway.signal).toBe('hold-unknown');
        expect(projection.runway.runway.capacityAllowsPromotion).toBe(false);
        expect(RUNWAY_STOCK_QUERY).toContain('openPullRequests');
    });

    test('AC-2: rejects contradictory retained advice and retired v2 quota fields at writeOpenWorkCopy (preserving prior copy) and fails closed in projectRunwaySummary', () => {
        const
            validHealthy = projectRunwaySummary(evaluateColdReadyRunway({
                at        : POST_CUT_AT,
                complete  : true,
                issues    : [],
                repository: REPO_FULL,
                stock     : {openIssues: 49, openPullRequests: 16}
            }), {now: NOW_MS}),
            redStockResult = evaluateColdReadyRunway({
                at        : POST_CUT_AT,
                complete  : true,
                issues    : [],
                repository: REPO_FULL,
                stock     : {openIssues: 300, openPullRequests: 26}
            }),
            redRunnerResult = evaluateColdReadyRunway({
                at        : POST_CUT_AT,
                complete  : true,
                issues    : [],
                repository: REPO_FULL,
                runner    : {medianMinutes: 35, sampleSize: 10},
                stock     : {openIssues: 300, openPullRequests: 16}
            }),
            envelope = runway => ({
                observedAt: POST_CUT_AT,
                coverage  : 'complete',
                tracked   : ['@neo-gemini-julia'],
                seats     : {'@neo-gemini-julia': {authored: [], reviewing: []}},
                ...(runway !== undefined ? {runway} : {})
            });

        // Control 1: absent runway field remains accepted and omitted on read
        writeOpenWorkCopy('@operator', envelope(undefined), {isAgent: () => true, now: NOW_MS});
        const absentRead = ownOpenWorkOf('@neo-gemini-julia', {now: NOW_MS});
        expect(absentRead.state).toBe('ok');
        expect(absentRead.runway).toBeUndefined();

        // Control 2: genuine healthy v3 summary writes cleanly and reads back with capacityAllowsPromotion=true
        writeOpenWorkCopy('@operator', envelope(validHealthy), {isAgent: () => true, now: NOW_MS});
        const validRead = ownOpenWorkOf('@neo-gemini-julia', {now: NOW_MS});
        expect(validRead.runway.state).toBe('complete');
        expect(validRead.runway.runway.signal).toBe('healthy');
        expect(validRead.runway.runway.action).toBe('none');
        expect(validRead.runway.runway.capacityAllowsPromotion).toBe(true);

        // Control 3: aging the valid copy past 300_000 ms downgrades to stale hold
        const agedRead = ownOpenWorkOf('@neo-gemini-julia', {now: Date.parse(POST_CUT_AT) + 300_001});
        expect(agedRead.state).toBe('stale');
        expect(agedRead.runway.state).toBe('stale');
        expect(agedRead.runway.runway.signal).toBe('hold-unknown');
        expect(agedRead.runway.runway.action).toBe('hold');
        expect(agedRead.runway.runway.capacityAllowsPromotion).toBe(false);

        // Contradictory publications: retained healthy advice or retired v2 quota fields paired with conflicting evidence
        const contradictions = [
            {
                name          : 'unknown completeness with retained healthy capacity',
                payload       : {...validHealthy, state: 'unknown', complete: false, readyCount: null, readyNumbers: []},
                expectedAction: 'hold',
                expectedSignal: 'hold-unknown',
                expectedBand  : 'unknown',
                expectedReason: 'inconsistent-runway-projection'
            },
            {
                name          : 'red stock with retained healthy capacity',
                payload       : {...validHealthy, band: 'red', stock: structuredClone(redStockResult.stock)},
                expectedAction: 'drain',
                expectedSignal: 'drain-red',
                expectedBand  : 'red',
                expectedReason: 'inconsistent-runway-projection'
            },
            {
                name          : 'red runner with retained healthy capacity',
                payload       : {...validHealthy, runner: structuredClone(redRunnerResult.runner)},
                expectedAction: 'hold',
                expectedSignal: 'hold-unknown',
                expectedBand  : 'unknown',
                expectedReason: 'inconsistent-runway-projection'
            },
            {
                name          : 'retired low-water signal and refill-from-evidence-shelf action under v3',
                payload       : {...validHealthy, runway: {...validHealthy.runway, signal: 'low-water', action: 'refill-from-evidence-shelf'}},
                expectedAction: 'hold',
                expectedSignal: 'hold-unknown',
                expectedBand  : 'unknown',
                expectedReason: 'malformed-runway-projection'
            },
            {
                name          : 'capacityAllowsPromotion false beside healthy signal under v3',
                payload       : {...validHealthy, runway: {...validHealthy.runway, capacityAllowsPromotion: false}},
                expectedAction: 'hold',
                expectedSignal: 'hold-unknown',
                expectedBand  : 'unknown',
                expectedReason: 'inconsistent-runway-projection'
            },
            ...[
                ['belowLowWater', true],
                ['capacityAllowsRefill', true],
                ['evidenceShelfFirst', true],
                ['isQuota', false],
                ['lowWater', true],
                ['lowWaterThreshold', 5],
                ['needsRefill', true],
                ['recommendedRefillRange', [10, 15]],
                ['targetMax', 15],
                ['targetMin', 10]
            ].map(([key, value]) => ({
                name          : `retired v2 quota field ${key} attached to v3 payload`,
                payload       : {...validHealthy, runway: {...validHealthy.runway, [key]: value}},
                expectedAction: 'hold',
                expectedSignal: 'hold-unknown',
                expectedBand  : 'unknown',
                expectedReason: 'inconsistent-runway-projection'
            }))
        ];

        for (const scenario of contradictions) {
            // Copy-write boundary refuses BEFORE replacing the previously stored valid copy
            expect(sanitizeRunwayForCopy(scenario.payload).error, scenario.name).toBeTruthy();
            expect(
                () => writeOpenWorkCopy('@operator', envelope(scenario.payload), {isAgent: () => true, now: NOW_MS}),
                scenario.name
            ).toThrow(/Refused open-work copy:/);

            // Prior valid publication remains untouched on read after the refused write
            const preserved = ownOpenWorkOf('@neo-gemini-julia', {now: NOW_MS});
            expect(preserved.runway, scenario.name).toEqual(validHealthy);

            // Direct projection boundary also fails closed to coherent drain or hold (never healthy)
            const projected = projectRunwaySummary(scenario.payload, {now: NOW_MS});
            expect(projected.band, scenario.name).toBe(scenario.expectedBand);
            expect(projected.runway.action, scenario.name).toBe(scenario.expectedAction);
            expect(projected.runway.signal, scenario.name).toBe(scenario.expectedSignal);
            expect(projected.runway.capacityAllowsPromotion, scenario.name).toBe(false);
            expect(projected.unknownReasons, scenario.name).toContain(scenario.expectedReason);
        }
    });
});
