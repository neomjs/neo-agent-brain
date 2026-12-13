import {expect, test}              from '@playwright/test';
import {createFleetOpenWorkSource} from '../../../../../../ai/services/fleet/fleetOpenWorkSource.mjs';
import {openWorkFreshness}         from '../../../../../../ai/services/fleet/openWorkFreshness.mjs';
import {normalizePullRequest}      from '../../../../../../ai/services/fleet/openWorkReducer.mjs';
import {completeOutsideRepair}     from '../../helpers/outsideRepairFixtures.mjs';

const
    OBSERVED = '2026-10-02T10:00:00.000Z',
    review   = {reviewer: '@neo-gpt', state: 'CHANGES_REQUESTED', onHead: true},
    row      = (number=7, observedAt=OBSERVED) => ({
        key  : `acme/app#${number}`, repo: 'acme/app', number, title: 'fix: the head goes green', head: 'a1', ci: 'red', verdict: 'CHANGES_REQUESTED', mergeable: 'MERGEABLE', draft: false,
        owner: {kind: 'seat', seat: '@neo-opus-ada'}, requested: ['@neo-gpt', 'login:outsider', 'team:acme/core'], reviews: [review], blockedTargets: [], targetsComplete: true, observedAt
    }),
    // every issue the PR closes was read, and none is blocked
    closing  = {closingIssuesReferences: {pageInfo: {hasNextPage: false}, nodes: []}},
    state    = (overrides={}, rows=[row()]) => ({snapshot: {rows: Object.fromEntries(rows.map(item => [item.key, item]))}, observedAt: OBSERVED, coverage: 'complete', reason: null, ...overrides}),
    at       = minutes => () => Date.parse(OBSERVED) + minutes * 60000,
    source   = (producerState, minutes=1) => createFleetOpenWorkSource({producer: {getState: () => producerState}, now: at(minutes)});

test.describe('fleetOpenWorkSource — each seat\'s open work under the producer\'s own freshness (#760)', () => {
    test('a fresh pulse answers the owner\'s PR and the requested reviewer\'s review; a login or team is no seat', () => {
        const {state: freshness, seats, unobserved, awaitingMerge} = source(state()).readOpenWork();

        const summary = {repo: 'acme/app', number: 7, title: 'fix: the head goes green', head: 'a1', ci: 'red', verdict: 'CHANGES_REQUESTED', mergeable: 'MERGEABLE', draft: false, reviews: [review], observedAt: OBSERVED, stale: false,
            holder: {role: 'author', kind: 'repair-ci', ids: ['@neo-opus-ada']}};

        expect(freshness).toBe('ok');
        expect(unobserved).toBe(0);
        expect(seats).toEqual({
            '@neo-opus-ada': {authored: [summary], reviewing: [], credentialRefusal: null, tokenExpiresAt: null},
            '@neo-gpt'     : {authored: [], reviewing: [summary], credentialRefusal: null, tokenExpiresAt: null}
        });
        expect(awaitingMerge).toEqual([])
    });

    test('routing and rebase actions propagate unchanged into each public seat view inside a partial pulse', () => {
        const
            approval = {reviewer: '@neo-gpt', state: 'APPROVED', onHead: true},
            routing  = {...row(1), ci: 'green', verdict: null, requested: [], reviews: [], opinions: [], partial: false},
            rebase   = {...row(2), ci: 'red', verdict: 'APPROVED', mergeable: 'CONFLICTING', requested: ['@neo-gpt'], reviews: [approval], opinions: [approval], partial: false},
            read     = source(state({coverage: 'partial'}, [routing, rebase])).readOpenWork();

        expect(read.coverage).toBe('partial');
        expect(read.seats['@neo-opus-ada'].authored.map(({number, holder}) => ({number, holder}))).toEqual([
            {number: 1, holder: {role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']}},
            {number: 2, holder: {role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']}}
        ]);
        expect(read.seats['@neo-gpt'].reviewing[0]).toMatchObject({ci: 'red', holder: {role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']}});
        expect(read.awaitingMerge).toEqual([])
    });

    test('a row stored before the snapshot carried titles answers with a null title', () => {
        const {title, ...untitled} = row();

        expect(source(state({}, [untitled])).readOpenWork().seats['@neo-opus-ada'].authored[0].title).toBeNull()
    });

    test('awaitingMerge lists every row the operator holds, whoever owns it; a PR no seat owns is in no seat\'s lists (#779)', () => {
        const
            approval      = {reviewer: '@neo-gpt', state: 'APPROVED', onHead: true},
            approved      = (number, owner) => ({...row(number), ci: 'green', verdict: 'APPROVED', owner, requested: [], reviews: [approval], opinions: [approval],
                ...(owner?.kind === 'outside' ? {outsideRepair: completeOutsideRepair('a1')} : {})}),
            read          = source(state({}, [
                approved(1, {kind: 'seat', seat: '@neo-opus-ada'}),
                approved(2, {kind: 'outside', seat: null, login: 'contributor'}),
                approved(3, {kind: 'unowned', seat: null, login: 'neo-gpt'}),
                row(4)
            ])).readOpenWork();

        expect(read.awaitingMerge.map(({number, holder}) => [number, holder.role])).toEqual([[1, 'operator'], [2, 'operator'], [3, 'operator']]);
        expect(read.seats['@neo-opus-ada'].authored.map(({number}) => number)).toEqual([1, 4]);
        // one seat's read still answers the operator's queue
        expect(source(state({}, [approved(2, {kind: 'outside', seat: null})])).readOpenWork({seat: '@neo-opus-vega'}).awaitingMerge.map(({number}) => number)).toEqual([2])
    });

    test('an outside PR that names a model stays visible in awaitingMerge when seatFamilies is absent, degrading coverage (#2417)', () => {
        const
            approval = {reviewer: '@neo-gpt', state: 'APPROVED', onHead: true},
            named    = {...row(5), ci: 'green', verdict: 'APPROVED', owner: {kind: 'outside', seat: null, login: 'contributor'},
                outsideRepair: completeOutsideRepair('a1'),
                disclosedFamilies: ['claude'], requested: [], reviews: [approval], opinions: [approval]},
            read     = seatFamilies => createFleetOpenWorkSource({producer: {getState: () => state({}, [named])}, now: at(1), seatFamilies})
                .readOpenWork();

        // another lab's approval ends the review once the families are known
        const verified = read(() => ({'@neo-gpt': 'gpt'}));
        expect(verified.coverage).toBe('complete');
        expect(verified.awaitingMerge.map(({number, holder, familyVerification}) => [number, holder.role, familyVerification ?? null])).toEqual([
            [5, 'operator', null]
        ]);

        // without seatFamilies, autonomous holder stays unknown, while operator visibility stays intact under partial coverage
        const unverifiable = read(() => null);
        expect(unverifiable.coverage).toBe('partial');
        expect(unverifiable.reason).toBe('seat model families unavailable — external cross-family approvals could not be verified');
        expect(unverifiable.awaitingMerge.map(({number, holder, familyVerification}) => [number, holder.role, familyVerification ?? null])).toEqual([
            [5, 'unknown', 'unverifiable']
        ])
    });

    test('the projection reads the merge line the wake round decides with, and an absent author ahead releases it (#1869)', () => {
        const
            approval = minute => ({reviewer: '@neo-gpt', state: 'APPROVED', onHead: true, at: `2026-10-02T09:${minute}:00.000Z`}),
            conflict = (number, minute, overrides) => ({...row(number), ci: 'green', verdict: 'APPROVED', mergeable: 'CONFLICTING', requested: [], partial: false,
                reviews: [approval(minute)], opinions: [approval(minute)], ...overrides}),
            rows     = [conflict(7, 10, {owner: {kind: 'seat', seat: '@neo-opus-vega'}}), conflict(8, 20)],
            read     = absentSeats => createFleetOpenWorkSource({producer: {getState: () => state({}, rows)}, now: at(1), absentSeats})
                .readOpenWork().seats['@neo-opus-ada'].authored.map(({number, holder}) => [number, holder.kind, holder.ahead]);

        expect(read(() => null)).toEqual([[8, 'await-merge-turn', 'acme/app#7']]);
        expect(read(() => ['@neo-opus-vega'])).toEqual([[8, 'rebase', undefined]])
    });

    test('awaitingMerge needs a complete read of the issues a PR closes: a stored pre-read row, a partial read or a blocked target stays out (#1768)', () => {
        const
            approval = {reviewer: '@neo-gpt', state: 'APPROVED', onHead: true},
            approved = (number, overrides) => ({...row(number), ci: 'green', verdict: 'APPROVED', requested: [], reviews: [approval], opinions: [approval], ...overrides}),
            // a row the producer saved before it read close targets, restored ahead of the first refresh
            {blockedTargets, targetsComplete, ...stored} = approved(2),
            read     = source(state({}, [
                approved(1),
                stored,
                approved(3, {targetsComplete: false}),
                approved(5, {blockedTargets: ['acme/app#40']})
            ])).readOpenWork();

        expect(read.awaitingMerge.map(({number}) => number)).toEqual([1]);
        expect(read.seats['@neo-opus-ada'].authored.map(({number, holder}) => [number, holder.role, holder.kind])).toEqual([
            [1, 'operator', 'merge'], [2, 'unknown', null], [3, 'unknown', null], [5, 'author', 'await-prerequisite']
        ])
    });

    test('an awaiting-merge row ages by its own observation, and an unavailable projection awaits nothing (#779)', () => {
        const
            approval = {reviewer: '@neo-gpt', state: 'APPROVED', onHead: true},
            approved = (number, observedAt) => ({...row(number, observedAt), ci: 'green', verdict: 'APPROVED', requested: [], reviews: [approval], opinions: [approval]}),
            partial  = state({observedAt: '2026-10-02T11:10:00.000Z', coverage: 'partial'}, [approved(7, '2026-10-02T11:10:00.000Z'), approved(8, '2026-10-02T11:00:00.000Z'), approved(9)]),
            read     = source(partial, 71).readOpenWork();

        // read at 11:11: 7 is current, 8 was last seen 11 minutes ago, 9 is past the unavailable bound
        expect(read.awaitingMerge.map(({number, stale}) => [number, stale])).toEqual([[7, false], [8, true]]);
        expect(read.unobserved).toBe(1);
        expect(source(state({}, [approved(7)]), 120).readOpenWork()).toMatchObject({state: 'unavailable', awaitingMerge: []})
    });

    test('the producer\'s rows: a list read short keeps an approval out of awaitingMerge, a later comment does not hide one (#779)', () => {
        const
            identities = {byLogin: login => ({'neo-opus-ada': '@neo-opus-ada', 'neo-gpt': '@neo-gpt'})[login] ?? null, byName: name => ({Ada: '@neo-opus-ada'})[name] ?? null},
            approval   = {author: {login: 'neo-gpt'}, state: 'APPROVED', commit: {oid: 'h9'}},
            // the reviewer's latest review and latest opinion of the head; `more…` says a list went unread past its page
            node       = ({latest=approval, opinion=approval, moreReviews=false, moreOpinions=false}={}) => ({
                number                  : 9, headRefOid: 'h9', reviewDecision: 'APPROVED', mergeable: 'MERGEABLE', isDraft: false,
                body                    : 'Authored by Ada (Claude Opus 5.5, Claude Code).', author: {login: 'neo-opus-ada'}, repository: {nameWithOwner: 'acme/app'},
                reviewRequests          : {pageInfo: {hasNextPage: false}, nodes: []},
                latestReviews           : {pageInfo: {hasNextPage: moreReviews}, nodes: [latest]},
                latestOpinionatedReviews: {pageInfo: {hasNextPage: moreOpinions}, nodes: [opinion]},
                commits                 : {nodes: [{commit: {oid: 'h9', statusCheckRollup: {state: 'SUCCESS'}}}]},
                ...closing
            }),
            read       = overrides => source(state({}, [{...normalizePullRequest(node(overrides), identities), observedAt: OBSERVED}])).readOpenWork(),
            awaiting   = overrides => read(overrides).awaitingMerge.map(({number, holder}) => [number, holder.role]),
            commented  = {...approval, state: 'COMMENTED'};

        expect(awaiting()).toEqual([[9, 'operator']]);
        // more reviews or opinions went unread: the approval cannot be shown to stand alone
        expect(awaiting({moreReviews: true})).toEqual([]);
        expect(awaiting({moreOpinions: true})).toEqual([]);
        expect(read({moreReviews: true}).seats['@neo-opus-ada'].authored.map(({holder}) => holder)).toEqual([{role: 'unknown', kind: null, ids: []}]);
        // the reviewer approved, then commented on the same head: the latest review is the comment
        expect(awaiting({latest: commented})).toEqual([[9, 'operator']]);
        // a change request survives a later comment the same way, and keeps the PR out of the queue
        expect(awaiting({latest: commented, opinion: {...approval, state: 'CHANGES_REQUESTED'}})).toEqual([])
    });

    test('the producer\'s rows: an approved head that reports no CI reaches awaitingMerge only when GitHub calls it CLEAN (#1221)', () => {
        const
            identities = {byLogin: login => ({'neo-opus-ada': '@neo-opus-ada', 'neo-gpt': '@neo-gpt'})[login] ?? null, byName: () => null},
            approval   = {author: {login: 'neo-gpt'}, state: 'APPROVED', commit: {oid: 'h9'}},
            // a repository that runs no CI: the head has no rollup, so GitHub's merge state decides
            node       = mergeStateStatus => ({
                number                  : 9, headRefOid: 'h9', reviewDecision: 'APPROVED', mergeable: 'MERGEABLE', isDraft: false,
                ...mergeStateStatus === undefined ? {} : {mergeStateStatus},
                body                    : 'Authored by Ada (Claude Opus 5.5, Claude Code).', author: {login: 'neo-opus-ada'}, repository: {nameWithOwner: 'acme/site'},
                reviewRequests          : {pageInfo: {hasNextPage: false}, nodes: []},
                latestReviews           : {pageInfo: {hasNextPage: false}, nodes: [approval]},
                latestOpinionatedReviews: {pageInfo: {hasNextPage: false}, nodes: [approval]},
                commits                 : {nodes: [{commit: {oid: 'h9', statusCheckRollup: null}}]},
                ...closing
            }),
            awaiting   = mergeStateStatus => source(state({}, [{...normalizePullRequest(node(mergeStateStatus), identities), observedAt: OBSERVED}])).readOpenWork()
                .awaitingMerge.map(({number, ci, holder}) => [number, ci, holder.kind]);

        expect(awaiting('CLEAN')).toEqual([[9, null, 'merge']]);
        // anything the repository still requires, or no merge state at all, keeps it out
        expect(awaiting('BLOCKED')).toEqual([]);
        expect(awaiting(undefined)).toEqual([])
    });

    test('one seat reads its own lists, empty under the same envelope when it holds nothing', () => {
        expect(source(state()).readOpenWork({seat: '@neo-opus-vega'})).toMatchObject({state: 'ok', seats: {'@neo-opus-vega': {authored: [], reviewing: []}}})
    });

    test('a stopped producer reads stale, then unavailable, never as no open work', () => {
        expect(source(state(), 10).readOpenWork().state).toBe('stale');
        expect(source(state({coverage: 'stale'})).readOpenWork().state).toBe('stale');
        expect(source(state(), 120).readOpenWork()).toMatchObject({state: 'unavailable', seats: {}});
        expect(source({snapshot: null, observedAt: null, coverage: 'unavailable', reason: null}).readOpenWork().state).toBe('unavailable')
    });

    test('a row partial pulses carried is aged by its own observation: stale, then out of the projection and counted', () => {
        // a complete pulse at 10:00 saw both rows; a partial one at 11:10 saw only the first; read at 11:11
        const
            partial = state({observedAt: '2026-10-02T11:10:00.000Z', coverage: 'partial'}, [row(7, '2026-10-02T11:10:00.000Z'), row(8)]),
            read    = source(partial, 71).readOpenWork();

        expect(read).toMatchObject({state: 'ok', coverage: 'partial', unobserved: 1});
        expect(read.seats['@neo-opus-ada'].authored.map(({number, stale}) => [number, stale])).toEqual([[7, false]]);

        // ten minutes after its last observation a carried row is still shown, marked stale
        const carried = source(state({observedAt: '2026-10-02T10:10:00.000Z', coverage: 'partial'}, [row(8)]), 11).readOpenWork();

        expect(carried.seats['@neo-opus-ada'].authored.map(({number, stale}) => [number, stale])).toEqual([[8, true]])
    });

    test('the shared freshness classifier preserves the exact stale and unavailable boundaries', () => {
        expect(openWorkFreshness(OBSERVED, {now: Date.parse(OBSERVED) + 5 * 60000})).toBe('ok');
        expect(openWorkFreshness(OBSERVED, {now: Date.parse(OBSERVED) + 5 * 60000 + 1})).toBe('stale');
        expect(openWorkFreshness(OBSERVED, {now: Date.parse(OBSERVED) + 60 * 60000})).toBe('stale');
        expect(openWorkFreshness(OBSERVED, {now: Date.parse(OBSERVED) + 60 * 60000 + 1})).toBe('unavailable');
        expect(openWorkFreshness(OBSERVED, {now: Date.parse(OBSERVED) + 11, staleAfterMs: 10, unavailableAfterMs: 20})).toBe('stale')
    });

    test('missing, invalid and future observation timestamps never become fresh evidence', () => {
        for (const observedAt of [null, undefined, 'invalid', '2026-10-02T10:02:00.000Z']) {
            expect(openWorkFreshness(observedAt, {now: at(1)()})).toBe('unavailable');
            expect(source(state({observedAt})).readOpenWork()).toMatchObject({state: 'unavailable', seats: {}})
        }
    });

    test('an invalid row timestamp is counted as unobserved without spoiling other fresh rows', () => {
        const read = source(state({}, [row(7), row(8, 'invalid')])).readOpenWork();

        expect(read.state).toBe('ok');
        expect(read.unobserved).toBe(1);
        expect(read.seats['@neo-opus-ada'].authored.map(({number}) => number)).toEqual([7])
    });

    test('a partial pulse is still answered, and says so', () => {
        expect(source(state({coverage: 'partial'})).readOpenWork()).toMatchObject({state: 'ok', coverage: 'partial'})
    });

    test('projects frozen credentialRefusal and tokenExpiresAt for seats with or without rows, including after JSON reload (#1601)', () => {
        const reloadedState = JSON.parse(JSON.stringify(state({
            seatReads: {
                '@neo-opus-ada': {
                    observedAt       : OBSERVED,
                    credentialRefusal: null,
                    tokenExpiresAt   : '2026-11-30T12:00:00.000Z'
                },
                '@neo-fable-clio': {
                    observedAt       : OBSERVED,
                    credentialRefusal: {
                        surface: 'forge',
                        cause  : 'authentication-rejected',
                        verdict: 'refused',
                        status : 401,
                        reason : 'GitHub GraphQL answered 401: Bad credentials'
                    },
                    tokenExpiresAt: '2026-11-09T00:00:00.000Z'
                }
            }
        })));

        const read = source(reloadedState).readOpenWork();

        expect(read.seats['@neo-opus-ada'].credentialRefusal).toBeNull();
        expect(read.seats['@neo-opus-ada'].tokenExpiresAt).toBe('2026-11-30T12:00:00.000Z');
        expect(read.seats['@neo-fable-clio']).toEqual({
            authored         : [],
            reviewing        : [],
            credentialRefusal: {
                surface: 'forge',
                cause  : 'authentication-rejected',
                verdict: 'refused',
                status : 401,
                reason : 'GitHub GraphQL answered 401: Bad credentials'
            },
            tokenExpiresAt: '2026-11-09T00:00:00.000Z'
        });
        expect(Object.isFrozen(read.seats['@neo-fable-clio'].credentialRefusal)).toBe(true);

        // Past the unavailable bound, stale seatReads leave the projection alongside snapshot rows
        expect(source(reloadedState, 120).readOpenWork()).toMatchObject({state: 'unavailable', seats: {}})
    });

    test('projects mergeability transitions on an already-requested unapproved review while preserving the reviewer list (#1899)', () => {
        const
            seatRow = mergeable => ({...row(11), ci: 'green', verdict: null, mergeable, requested: ['@neo-gpt'], reviews: [], opinions: [], partial: false}),
            outRow  = mergeable => ({...seatRow(12), key: 'acme/app#12', number: 12, mergeable, owner: {kind: 'outside', seat: null, login: 'contributor'},
                outsideRepair: completeOutsideRepair('a1')}),
            holders = mergeable => {
                const read = source(state({}, [seatRow(mergeable), outRow(mergeable)])).readOpenWork();
                return {
                    authored : read.seats['@neo-opus-ada'].authored[0].holder,
                    reviewing: read.seats['@neo-gpt'].reviewing.map(({number, holder}) => [number, holder])
                };
            };

        expect(holders('MERGEABLE')).toEqual({
            authored : {role: 'reviewer', kind: 'review', ids: ['@neo-gpt']},
            reviewing: [
                [11, {role: 'reviewer', kind: 'review', ids: ['@neo-gpt']}],
                [12, {role: 'reviewer', kind: 'review', ids: ['@neo-gpt']}]
            ]
        });
        expect(holders('CONFLICTING')).toEqual({
            authored : {role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']},
            reviewing: [
                [11, {role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']}],
                [12, {role: 'rotation', kind: 'rebase', ids: []}]
            ]
        });
        expect(holders('UNKNOWN')).toEqual({
            authored : {role: 'unknown', kind: null, ids: []},
            reviewing: [
                [11, {role: 'unknown', kind: null, ids: []}],
                [12, {role: 'unknown', kind: null, ids: []}]
            ]
        });
        expect(holders('MERGEABLE').reviewing.map(([, holder]) => holder.kind)).toEqual(['review', 'review'])
    });
});
