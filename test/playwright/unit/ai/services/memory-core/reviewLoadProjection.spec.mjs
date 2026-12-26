import {expect, test}                                                     from '@playwright/test';
import {deriveReviewLoad, projectActiveReviewLoad}                          from '../../../../../../ai/services/memory-core/helpers/reviewLoadProjection.mjs';
import {completeOutsideRepair}                                              from '../../helpers/outsideRepairFixtures.mjs';

const
    NOW     = Date.parse('2026-12-26T12:00:00.000Z'),
    iso     = offsetMin => new Date(NOW + offsetMin * 60000).toISOString(),
    HEAD_1  = 'a'.repeat(40),
    HEAD_2  = 'b'.repeat(40),
    ADA     = '@neo-opus-ada',
    DOROTHY = '@neo-dot-dorothy',
    MNEMO   = '@neo-fable-mnemosyne',
    JULIA   = '@neo-gemini-julia',
    outside = {kind: 'outside', seat: null, login: 'contributor'},
    row     = overrides => ({
        repo             : 'neomjs/neo',
        number           : 100,
        head             : HEAD_1,
        draft            : false,
        owner            : outside,
        requested        : [],
        reviews          : [],
        opinions         : [],
        disclosedFamilies: [],
        outsideRepair    : completeOutsideRepair(overrides?.head ?? HEAD_1),
        observedAt       : iso(0),
        ...overrides
    });

test.describe('reviewLoadProjection — A2A deriveReviewLoad backward compatibility', () => {
    test('tracks open CHANGES_REQUESTED loops, marks re-review returns, retires on own APPROVED, and respects horizonMs', () => {
        const load = deriveReviewLoad([
            {from: DOROTHY, to: ADA, subject: '[review-posted] PR #101 CHANGES_REQUESTED', sentAt: iso(-60)},
            {from: ADA, to: DOROTHY, subject: '[re-review] PR #101 fixed all findings', sentAt: iso(-30)},
            {from: DOROTHY, to: ADA, subject: '[review-posted] PR #102 CHANGES_REQUESTED', sentAt: iso(-50)},
            {from: DOROTHY, to: ADA, subject: '[review-posted] PR #102 APPROVED — all CHANGES_REQUESTED items verified', sentAt: iso(-10)},
            {from: JULIA, to: ADA, subject: '[review-posted] PR #99 CHANGES_REQUESTED', sentAt: new Date(NOW - 40 * 24 * 60 * 60 * 1000).toISOString()}
        ], {now: NOW});

        expect(load.has(JULIA)).toBe(false);
        expect(load.get(DOROTHY)).toEqual({
            open    : 1,
            returned: 1,
            loops   : [{pr: 101, returned: true, reviewer: DOROTHY, since: iso(-60)}]
        })
    })
});

test.describe('reviewLoadProjection — projectActiveReviewLoad (#2576)', () => {
    test('accepts array or record maps, ignores drafts/malformed/stale rows, and counts active requested native reviews', () => {
        const rowsMap = {
            'neomjs/neo#101': row({number: 101, requested: [DOROTHY, 'team:neomjs/core', 'login:external']}),
            'neomjs/neo#102': row({number: 102, draft: true, requested: [DOROTHY]}),
            'neomjs/neo#103': row({number: 103, requested: [ADA], observedAt: iso(-10)}),
            'neomjs/neo#104': row({number: 104, requested: [JULIA], observedAt: iso(5)}),
            'neomjs/neo#bad': {number: 0, head: '', requested: [ADA]}
        };

        const fromMap   = projectActiveReviewLoad(rowsMap, {now: NOW, staleAfterMs: 5 * 60 * 1000});
        const fromArray = projectActiveReviewLoad(Object.values(rowsMap), {now: NOW, staleAfterMs: 5 * 60 * 1000});

        expect(fromMap).toEqual(fromArray);
        expect([...fromMap.keys()]).toEqual([DOROTHY]);
        expect(fromMap.get(DOROTHY)).toEqual({
            open       : 1,
            active     : 1,
            begun      : 0,
            changedHead: 0,
            items      : [{repo: 'neomjs/neo', key: 'neomjs/neo#101', pr: 101, head: HEAD_1, state: 'requested', begun: false, changedHead: false, independent: true}]
        });
        expect(fromMap.has(ADA)).toBe(false);
        expect(fromMap.has(JULIA)).toBe(false)
    });

    test('preserves begun and changed-head load across head pushes and drops unstarted transferred seats (#24948)', () => {
        const pr24948Transferred = row({
            number   : 24948,
            head     : HEAD_1,
            requested: [DOROTHY],
            reviews  : [],
            opinions : []
        });
        const transferredLoad = projectActiveReviewLoad([pr24948Transferred]);

        expect(transferredLoad.has(MNEMO)).toBe(false);
        expect(transferredLoad.get(DOROTHY)).toEqual({
            open       : 1,
            active     : 1,
            begun      : 0,
            changedHead: 0,
            items      : [{repo: 'neomjs/neo', key: 'neomjs/neo#24948', pr: 24948, head: HEAD_1, state: 'requested', begun: false, changedHead: false, independent: true}]
        });

        const pr24948ChangedHead = row({
            number   : 24948,
            head     : HEAD_2,
            requested: [],
            reviews  : [{reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: false, bot: false}],
            opinions : [{reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: false, bot: false}]
        });
        const changedLoad = projectActiveReviewLoad([pr24948ChangedHead]);

        expect(changedLoad.get(DOROTHY)).toEqual({
            open       : 1,
            active     : 1,
            begun      : 1,
            changedHead: 1,
            items      : [{repo: 'neomjs/neo', key: 'neomjs/neo#24948', pr: 24948, head: HEAD_2, state: 'changed-head', begun: true, changedHead: true, independent: true}]
        });

        const pr24948Approved = row({
            number   : 24948,
            head     : HEAD_2,
            requested: [],
            reviews  : [
                {reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: false, bot: false},
                {reviewer: DOROTHY, state: 'APPROVED', onHead: true, bot: false}
            ],
            opinions : [{reviewer: DOROTHY, state: 'APPROVED', onHead: true, bot: false}]
        });

        expect(projectActiveReviewLoad([pr24948Approved]).size).toBe(0)
    });

    test('marks same-family and repairing seats non-independent and never lets a non-independent approval clear open review load', () => {
        const seatFamilies = {[ADA]: 'claude', [DOROTHY]: 'gpt', [JULIA]: 'gemini'};
        const pr           = row({
            number           : 310,
            head             : HEAD_2,
            disclosedFamilies: ['gpt'],
            outsideRepair    : completeOutsideRepair(HEAD_2, {repairSeats: [ADA], repairAuthorIds: ['101']}),
            requested        : [DOROTHY, ADA, JULIA],
            reviews          : [
                {reviewer: JULIA, state: 'CHANGES_REQUESTED', onHead: false, bot: false},
                {reviewer: DOROTHY, state: 'APPROVED', onHead: true, bot: false}
            ],
            opinions         : [
                {reviewer: JULIA, state: 'CHANGES_REQUESTED', onHead: false, bot: false},
                {reviewer: DOROTHY, state: 'APPROVED', onHead: true, bot: false}
            ]
        });

        const load = projectActiveReviewLoad([pr], {seatFamilies});

        expect(load.get(DOROTHY).items[0]).toMatchObject({pr: 310, independent: false});
        expect(load.get(ADA).items[0]).toMatchObject({pr: 310, independent: false});
        expect(load.get(JULIA).items[0]).toMatchObject({pr: 310, independent: true, begun: true, changedHead: true});

        // Even if JULIA is not in requested, DOROTHY's same-family approval does NOT clear JULIA's changed-head load
        const unrequestedLoad = projectActiveReviewLoad([{...pr, requested: []}], {seatFamilies});
        expect(unrequestedLoad.get(JULIA)).toEqual({
            open       : 1,
            active     : 1,
            begun      : 1,
            changedHead: 1,
            items      : [{repo: 'neomjs/neo', key: 'neomjs/neo#310', pr: 310, head: HEAD_2, state: 'changed-head', begun: true, changedHead: true, independent: true}]
        });

        // Seat-owned PR marks same-family sibling non-independent and cross-family peer independent
        const seatOwned = row({
            number   : 311,
            head     : HEAD_1,
            owner    : {kind: 'seat', seat: '@neo-gemini-maryam'},
            requested: [JULIA, ADA]
        });
        const seatLoad = projectActiveReviewLoad([seatOwned], {
            seatFamilies: {...seatFamilies, '@neo-gemini-maryam': 'gemini'}
        });
        expect(seatLoad.get(JULIA).items[0]).toMatchObject({pr: 311, independent: false});
        expect(seatLoad.get(ADA).items[0]).toMatchObject({pr: 311, independent: true})
    });

    test('merges verbose A2A loops without double-counting overlapping PRs and supports terse sparse counts', () => {
        const rows = [
            row({number: 401, requested: [DOROTHY]}),
            row({number: 402, requested: [ADA]})
        ];

        const mergedVerbose = projectActiveReviewLoad(rows, {
            a2aLoad: {
                [DOROTHY]: {open: 2, returned: 1, loops: [{pr: 401, returned: true}, {pr: 999, returned: false}]},
                [ADA]    : {open: 1, returned: 0, loops: [{pr: 402, returned: false}]},
                [JULIA]  : {open: 0, returned: 0, loops: []}
            }
        });

        expect(mergedVerbose.get(DOROTHY)).toMatchObject({open: 2, active: 1, begun: 0, changedHead: 0});
        expect(mergedVerbose.get(ADA)).toMatchObject({open: 1, active: 1, begun: 0, changedHead: 0});
        expect(mergedVerbose.has(JULIA)).toBe(false);

        const mergedTerse = projectActiveReviewLoad(rows, {
            a2aLoad: {[DOROTHY]: 3, [ADA]: 1, [JULIA]: 2, [MNEMO]: 0}
        });

        expect(mergedTerse.get(DOROTHY).open).toBe(3);
        expect(mergedTerse.get(ADA).open).toBe(1);
        expect(mergedTerse.get(JULIA)).toEqual({open: 2, active: 0, begun: 0, changedHead: 0, items: []});
        expect(mergedTerse.has(MNEMO)).toBe(false)
    });

    test('repo-qualifies counted reviews across repos sharing the same PR number and deduplicates repo-qualified vs bare A2A loops', () => {
        const rows = [
            row({repo: 'neomjs/neo-agent-brain', number: 2588, requested: [ADA]}),
            row({repo: 'neomjs/neo-stage', number: 2588, requested: [ADA]})
        ];

        const base = projectActiveReviewLoad(rows);
        expect(base.get(ADA)).toEqual({
            open       : 2,
            active     : 2,
            begun      : 0,
            changedHead: 0,
            items      : [
                {repo: 'neomjs/neo-agent-brain', key: 'neomjs/neo-agent-brain#2588', pr: 2588, head: HEAD_1, state: 'requested', begun: false, changedHead: false, independent: true},
                {repo: 'neomjs/neo-stage', key: 'neomjs/neo-stage#2588', pr: 2588, head: HEAD_1, state: 'requested', begun: false, changedHead: false, independent: true}
            ]
        });

        // Repo-qualified A2A loop on a third repo with the same PR number adds +1; matching repo-qualified and bare loops deduplicate
        const withLoops = projectActiveReviewLoad(rows, {
            a2aLoad: {
                [ADA]: {
                    open    : 4,
                    returned: 0,
                    loops   : [
                        {repo: 'neomjs/neo-agent-brain', pr: 2588, returned: false},
                        {repo: 'neomjs/neo', pr: 2588, returned: false},
                        {pr: 2588, returned: false},
                        {pr: 999, returned: false}
                    ]
                }
            }
        });
        expect(withLoops.get(ADA).open).toBe(4);
        expect(withLoops.get(ADA).active).toBe(2)
    });

    test('normalizes GitHub-routed login:<login> aliases and merges GitHub-routed seat families without plane presence', () => {
        const rows = [
            row({number: 501, requested: ['login:neo-dot-dorothy']}),
            row({
                number           : 502,
                head             : HEAD_2,
                disclosedFamilies: ['gpt'],
                requested        : [],
                reviews          : [
                    {reviewer: 'login:neo-dot-dorothy', state: 'CHANGES_REQUESTED', onHead: false, bot: false},
                    {reviewer: 'login:neo-dot-dorothy', state: 'APPROVED', onHead: true, bot: false},
                    {reviewer: JULIA, state: 'CHANGES_REQUESTED', onHead: false, bot: false}
                ],
                opinions         : [
                    {reviewer: 'login:neo-dot-dorothy', state: 'APPROVED', onHead: true, bot: false},
                    {reviewer: JULIA, state: 'CHANGES_REQUESTED', onHead: false, bot: false}
                ]
            }),
            row({number: 503, requested: ['login:custom-reviewer']})
        ];

        const load = projectActiveReviewLoad(rows, {
            seatFamilies: {[ADA]: 'claude', [JULIA]: 'gemini'},
            loginToSeat : {'custom-reviewer': '@neo-custom'}
        });

        expect(load.get(DOROTHY)).toEqual({
            open       : 1,
            active     : 1,
            begun      : 0,
            changedHead: 0,
            items      : [{repo: 'neomjs/neo', key: 'neomjs/neo#501', pr: 501, head: HEAD_1, state: 'requested', begun: false, changedHead: false, independent: true}]
        });
        // Dorothy's GPT family is known by default, so her same-lab approval on the GPT-disclosed PR does NOT clear Julia's changed-head load
        expect(load.get(JULIA)?.open).toBe(1);
        expect(load.get('@neo-custom')?.open).toBe(1)
    })
});
