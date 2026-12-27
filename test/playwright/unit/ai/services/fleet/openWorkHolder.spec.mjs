import {expect, test}                                                                                                                                                        from '@playwright/test';
import {DEFAULT_RESERVED_ROUTINE_SEATS, holderOf, isGithubRoutedSeat, isReservedRoutineSeat, isSelfRequestedRoutineFable, mergeLineOf, operatorMergeVisibility, responderOf} from '../../../../../../ai/services/fleet/openWorkHolder.mjs';
import {completeOutsideRepair}                                                                                                                                               from '../../helpers/outsideRepairFixtures.mjs';

const CI_HEAD          = 'a'.repeat(40), CI_KEY = '1'.repeat(64);
const ciEvidence       = (extra = {}) => ({head: CI_HEAD, key: CI_KEY, failedChecks: ['unit'], ...extra});
const ciClassification = (kind, extra = {}) => ({head: CI_HEAD, evidenceKey: CI_KEY, kind,
    maintainer: '@neo-opus-grace', receiptUrl: 'https://github.com/acme/app/pull/7#issuecomment-101', ...extra});

const
    seat    = {kind: 'seat', seat: '@neo-opus-ada', login: 'neo-opus-ada'},
    outside = {kind: 'outside', seat: null, login: 'contributor'},
    review  = (state, onHead=true) => ({reviewer: '@neo-gpt', state, onHead}),
    // an approval or change request is both the reviewer's latest review and their latest opinion
    judged  = (state, onHead=true) => ({reviews: [review(state, onHead)], opinions: [review(state, onHead)]}),
    // a fully read row: every issue the PR closes was read, and none is blocked
    row     = overrides => {
        const merged = {head: CI_HEAD, ci: 'green', verdict: null, mergeable: 'MERGEABLE', draft: false, owner: seat, requested: [], reviews: [], opinions: [],
            blockedTargets: [], targetsComplete: true, ...overrides};
        if (merged.owner?.kind === 'outside' && !Object.hasOwn(overrides ?? {}, 'outsideRepair')) {
            merged.outsideRepair = completeOutsideRepair(merged.head ?? CI_HEAD);
        }
        return merged;
    };

test.describe('openWorkHolder — the shared holder and next-action kind, first match wins (#761)', () => {
    test('an eligible outside PR routes to rotation for triage-outside when finished and untouched, or approve-runs when runs await approval (#1008)', () => {
        expect(holderOf(row({owner: outside}))).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(holderOf(row({owner: outside, ci: 'red'}))).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(holderOf(row({owner: outside, ci: 'pending'}))).toEqual({role: 'none', kind: null, ids: []});
        expect(holderOf(row({owner: outside, ci: 'pending', runApproval: 'action_required'})))
            .toEqual({role: 'rotation', kind: 'approve-runs', ids: []});
        expect(holderOf(row({owner: outside, ci: 'red', runApproval: 'action_required', reviews: [review('COMMENTED')]})))
            .toEqual({role: 'rotation', kind: 'approve-runs', ids: []});
        expect(holderOf(row({owner: outside, requested: ['@neo-gpt']}))).toEqual({role: 'reviewer', kind: 'review', ids: ['@neo-gpt']});
        // A comment counts as engagement for triage-outside, and gives an outside author no seat-owned routing action.
        expect(holderOf(row({owner: outside, reviews: [review('COMMENTED')]}))).toEqual({role: 'none', kind: null, ids: []});
        // Drafts, bots, and maintainer associations do not produce outside rotation actions.
        expect(holderOf(row({owner: outside, draft: true, runApproval: 'action_required'}))).toEqual({role: 'none', kind: null, ids: []});
        expect(holderOf(row({owner: outside, bot: true}))).toEqual({role: 'none', kind: null, ids: []});
        expect(holderOf(row({owner: outside, authorType: 'Bot', runApproval: 'action_required'}))).toEqual({role: 'none', kind: null, ids: []});
        for (const authorAssociation of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
            expect(holderOf(row({owner: outside, authorAssociation}))).toEqual({role: 'none', kind: null, ids: []});
            expect(holderOf(row({owner: outside, authorAssociation, runApproval: 'action_required'}))).toEqual({role: 'none', kind: null, ids: []})
        }
    });

    test('a bot\'s review is no touch: an outside row reviewed on its head only by a bot still goes to the rotation (#1629)', () => {
        const bot = {reviewer: 'login:copilot-pull-request-reviewer', state: 'COMMENTED', onHead: true, bot: true};

        expect(holderOf(row({owner: outside, reviews: [bot]}))).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(holderOf(row({owner: outside, ci: 'red', reviews: [bot]}))).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        // a seat's comment beside the bot's is still engagement
        expect(holderOf(row({owner: outside, reviews: [bot, review('COMMENTED')]}))).toEqual({role: 'none', kind: null, ids: []})
    });

    test('red CI on a mergeable head keeps the repair action across verdicts', () => {
        const repair = {role: 'author', kind: 'repair-ci', ids: ['@neo-opus-ada']};

        expect(holderOf(row({ci: 'red'}))).toEqual(repair);
        expect(holderOf(row({ci: 'red', ...judged('APPROVED')}))).toEqual(repair);
        expect(holderOf(row({ci: 'red', ...judged('CHANGES_REQUESTED')}))).toEqual(repair);
        expect(holderOf(row({ci: 'red', owner: {kind: 'unowned', seat: null, login: 'neo-gpt'}})))
            .toEqual({role: 'author', kind: 'repair-ci', ids: []})
    });

    test('pending CI retains a positive on-head change request, including on a partial row', () => {
        for (const partial of [false, true]) {
            expect(holderOf(row({ci: 'pending', ...judged('CHANGES_REQUESTED'), partial})))
                .toEqual({role: 'author', kind: 'address-changes', ids: ['@neo-opus-ada']});
            expect(holderOf(row({ci: 'pending', ...judged('CHANGES_REQUESTED', false), partial})))
                .toEqual({role: partial ? 'unknown' : 'none', kind: null, ids: []})
        }
    });

    test('the same author has distinct actions through pending, red, green, then red on one head', () => {
        expect(['pending', 'red', 'green', 'red'].map(ci => holderOf(row({head: 'h1', ci}))))
            .toEqual([
                {role: 'none', kind: null, ids: []},
                {role: 'author', kind: 'repair-ci', ids: ['@neo-opus-ada']},
                {role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']},
                {role: 'author', kind: 'repair-ci', ids: ['@neo-opus-ada']}
            ])
    });

    test('a change request the author has pushed past, with the review requested again, is the reviewer\'s', () => {
        expect(holderOf(row({verdict: 'CHANGES_REQUESTED', ...judged('CHANGES_REQUESTED', false), requested: ['@neo-gpt']})))
            .toEqual({role: 'reviewer', kind: 'review', ids: ['@neo-gpt']})
    });

    test('a green head with reviews requested is each requested reviewer\'s before the merge chip', () => {
        expect(holderOf(row({requested: ['@neo-gpt', 'team:acme/core']})))
            .toEqual({role: 'reviewer', kind: 'review', ids: ['@neo-gpt', 'team:acme/core']});
        expect(holderOf(row({...judged('APPROVED'), requested: ['@neo-gpt']})))
            .toEqual({role: 'reviewer', kind: 'review', ids: ['@neo-gpt']})
    });

    test('a current approval and a confirmed conflict route integration before a requested review', () => {
        const conflict = {...judged('APPROVED'), mergeable: 'CONFLICTING', requested: ['@neo-gpt']};

        expect(holderOf(row(conflict))).toEqual({role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']});
        const red = {...conflict, ci: 'red'}, repair = {role: 'author', kind: 'repair-ci', ids: [seat.seat]};
        expect(holderOf(row(red))).toEqual({role: 'author', kind: 'rebase', ids: [seat.seat]});
        expect(holderOf(row({...red, owner: {kind: 'unowned', seat: null, login: 'org-user'}})))
            .toEqual({role: 'author', kind: 'rebase', ids: []});
        for (const reviewer of [{bot: true}, {reviewer: seat.seat}, {reviewer: 'login:outside'}]) {
            expect(holderOf(row({...red, opinions: [{...red.opinions[0], ...reviewer}]}))).toEqual(repair)
        }
        for (const overrides of [{draft: true}, {partial: true}, judged('APPROVED', false),
            {opinions: [...red.opinions, {...review('CHANGES_REQUESTED'), reviewer: '@peer'}]}]) {
            expect(holderOf(row({...red, ...overrides}))).toEqual(repair)
        }
        expect(holderOf(row({...conflict, ...judged('CHANGES_REQUESTED')})))
            .toEqual({role: 'author', kind: 'address-changes', ids: ['@neo-opus-ada']});
        expect(holderOf(row({...conflict, ...judged('APPROVED', false)})))
            .toEqual({role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']});
        expect(holderOf(row({...conflict, mergeable: 'MERGEABLE', ...judged('APPROVED', false)})))
            .toEqual({role: 'reviewer', kind: 'review', ids: ['@neo-gpt']});
        expect(holderOf(row({...conflict, ci: 'pending'}))).toEqual({role: 'none', kind: null, ids: []});
        expect(holderOf(row({...conflict, partial: true}))).toEqual({role: 'unknown', kind: null, ids: []})
    });

    test('review routing belongs to a green non-draft PR without an on-head opinion or request, owned by a seat or by no seat (#807)', () => {
        const routing = {role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']};

        expect(holderOf(row({}))).toEqual(routing);
        expect(holderOf(row({reviews: [review('COMMENTED')]}))).toEqual(routing);
        for (const state of ['APPROVED', 'CHANGES_REQUESTED']) {
            expect(holderOf(row({verdict: state, ...judged(state, false)}))).toEqual(routing)
        }

        // an unowned org PR owes the same routing, with nobody to hold it: the wake path escalates it
        expect(holderOf(row({owner: {kind: 'unowned', seat: null, login: 'neo-gpt'}})))
            .toEqual({role: 'author', kind: 'route-review', ids: []});
        expect(holderOf(row({owner: {kind: 'seat', seat: null, login: 'neo-opus-ada'}})))
            .toEqual({role: 'none', kind: null, ids: []});
        expect(holderOf(row({ci: 'pending'}))).toEqual({role: 'none', kind: null, ids: []});
        expect(holderOf(row({ci: null}))).toEqual({role: 'none', kind: null, ids: []})
    });

    test('a green, mergeable head approved on the head is the operator\'s merge chip, and names nobody', () => {
        expect(holderOf(row({verdict: 'APPROVED', ...judged('APPROVED')})))
            .toEqual({role: 'operator', kind: 'merge', ids: []})
    });

    test('a head that reports no CI is the operator\'s merge chip only when GitHub calls it CLEAN, approved on the head, with no review requested (#1221)', () => {
        const
            approved = {ci: null, verdict: 'APPROVED', ...judged('APPROVED')},
            merge    = {role: 'operator', kind: 'merge', ids: []},
            none     = {role: 'none', kind: null, ids: []};

        expect(holderOf(row({...approved, mergeState: 'CLEAN'}))).toEqual(merge);

        for (const mergeState of ['BLOCKED', 'UNSTABLE', 'BEHIND', 'UNKNOWN', null, undefined]) {
            expect(holderOf(row({...approved, mergeState}))).toEqual(none)
        }

        expect(holderOf(row({...approved, mergeState: 'CLEAN', mergeable: 'UNKNOWN'}))).toEqual(none);
        expect(holderOf(row({...approved, mergeState: 'CLEAN', partial: true}))).toEqual({role: 'unknown', kind: null, ids: []});

        // a change request on the head stays the author's, a pending head waits for its CI, and the green path ignores the merge state
        expect(holderOf(row({ci: null, mergeState: 'CLEAN', ...judged('CHANGES_REQUESTED')})))
            .toEqual({role: 'author', kind: 'address-changes', ids: ['@neo-opus-ada']});
        expect(holderOf(row({...approved, ci: 'pending', mergeState: 'CLEAN'}))).toEqual(none);
        expect(holderOf(row({...approved, ci: 'green', mergeState: 'BLOCKED'}))).toEqual(merge)
    });

    test('a member\'s head that reports no CI has its next holder before the approval too, once GitHub has nothing in the way (#2326)', () => {
        const
            quiet    = {ci: null, mergeState: 'CLEAN'},
            conflict = {ci: null, mergeState: 'DIRTY', mergeable: 'CONFLICTING'},
            none     = {role: 'none', kind: null, ids: []},
            author   = kind => ({role: 'author', kind, ids: ['@neo-opus-ada']}),
            reviewer = {role: 'reviewer', kind: 'review', ids: ['@neo-gpt']};

        // CLEAN where the repository requires no review is not readiness to merge: the author asks for one first
        expect(holderOf(row(quiet))).toEqual(author('route-review'));
        expect(holderOf(row({...quiet, ...judged('APPROVED', false)}))).toEqual(author('route-review'));
        expect(holderOf(row({...quiet, requested: ['@neo-gpt']}))).toEqual(reviewer);
        expect(holderOf(row({...quiet, ...judged('APPROVED'), requested: ['@neo-gpt']}))).toEqual(reviewer);
        expect(holderOf(row({...quiet, owner: {kind: 'unowned', seat: null, login: 'neo-gpt'}})))
            .toEqual({role: 'author', kind: 'route-review', ids: []});
        expect(holderOf(row({...quiet, requested: ['@neo-gpt'], reviewAdmission: 'failure'}))).toEqual({role: 'unknown', kind: null, ids: []});

        // no CI ever starts on a conflicting head, so the conflict itself is the author's
        expect(holderOf(row({...conflict, requested: ['@neo-gpt']}))).toEqual(author('rebase'));
        expect(holderOf(row({...conflict, ...judged('APPROVED')}))).toEqual(author('rebase'));
        expect(holderOf(row(conflict))).toEqual(author('rebase'));
        expect(holderOf(row({...conflict, mergeable: 'UNKNOWN'}))).toEqual({role: 'unknown', kind: null, ids: []});
        for (const asked of [{}, {requested: ['@neo-gpt']}]) {
            expect(holderOf(row({...conflict, ...asked, draft: true}))).toEqual(none);
            expect(holderOf(row({...conflict, ...asked, owner: outside}))).toEqual(none)
        }

        // checks that have not registered yet, and an outside head whose runs may wait for approval, still name nobody
        for (const mergeState of ['BLOCKED', 'UNSTABLE', 'BEHIND', 'UNKNOWN', null, undefined]) {
            for (const asked of [{}, {requested: ['@neo-gpt']}, {draft: true}]) {
                expect(holderOf(row({ci: null, mergeState, ...asked}))).toEqual(none)
            }
        }
        for (const asked of [{}, {requested: ['@neo-gpt']}, {draft: true}]) {
            expect(holderOf(row({...quiet, owner: outside, ...asked}))).toEqual(none)
        }
    });

    test('a settled draft is its author\'s, approved or not, and never a reviewer\'s or the merge (#2326)', () => {
        const author = kind => ({role: 'author', kind, ids: ['@neo-opus-ada']});

        for (const head of [{}, {ci: null, mergeState: 'CLEAN'}]) {
            for (const state of [{}, {requested: ['@neo-gpt']}, judged('APPROVED'), judged('APPROVED', false)]) {
                expect(holderOf(row({...head, ...state, draft: true}))).toEqual(author('route-review'))
            }
            expect(holderOf(row({...head, ...judged('CHANGES_REQUESTED'), draft: true}))).toEqual(author('address-changes'))
        }

        expect(holderOf(row({ci: 'red', draft: true}))).toEqual(author('repair-ci'));
        expect(holderOf(row({ci: 'pending', draft: true}))).toEqual({role: 'none', kind: null, ids: []});
        // an author without a seat keeps a draft to themselves, even one with a requested reviewer: nobody is woken into it
        for (const owner of [{kind: 'unowned', seat: null, login: 'neo-gpt'}, outside]) {
            for (const head of [{}, {ci: null, mergeState: 'CLEAN'}]) {
                for (const asked of [{}, {requested: ['@neo-gpt']}]) {
                    expect(holderOf(row({...head, ...asked, owner, draft: true}))).toEqual({role: 'none', kind: null, ids: []})
                }
            }
        }
    });

    test('an opinion survives the reviewer\'s later comment: the opinion list decides, not the latest review', () => {
        const commented = {reviews: [review('COMMENTED')]};

        expect(holderOf(row({...commented, opinions: [review('APPROVED')]}))).toEqual({role: 'operator', kind: 'merge', ids: []});
        expect(holderOf(row({...commented, opinions: [review('CHANGES_REQUESTED')]})))
            .toEqual({role: 'author', kind: 'address-changes', ids: ['@neo-opus-ada']});
        expect(holderOf(row({...judged('APPROVED'), opinions: undefined}))).toEqual({role: 'unknown', kind: null, ids: []})
    });

    test('unknown mergeability does not offer an approved head for merge or review routing', () => {
        const approved = {verdict: 'APPROVED', ...judged('APPROVED')};

        expect(holderOf(row({...approved, mergeable: 'UNKNOWN'}))).toEqual({role: 'none', kind: null, ids: []});
        expect(holderOf(row({ci: 'pending', ...approved}))).toEqual({role: 'none', kind: null, ids: []})
    });

    test('a partial read decides only on positive evidence; an absence a missing page could hold is unknown', () => {
        const unknown = {role: 'unknown', kind: null, ids: []};

        expect(holderOf(row({verdict: 'APPROVED', ...judged('APPROVED'), partial: true}))).toEqual(unknown);
        expect(holderOf(row({owner: outside, partial: true}))).toEqual(unknown);
        expect(holderOf(row({requested: ['@neo-gpt'], partial: true}))).toEqual(unknown);
        expect(holderOf(row({partial: true}))).toEqual(unknown);
        expect(holderOf(row({ci: 'red', partial: true}))).toEqual({role: 'author', kind: 'repair-ci', ids: ['@neo-opus-ada']});
        expect(holderOf(row({owner: outside, ci: 'red', partial: true}))).toEqual({role: 'rotation', kind: 'repair-ci', ids: []});
        expect(holderOf(row({...judged('CHANGES_REQUESTED'), partial: true})))
            .toEqual({role: 'author', kind: 'address-changes', ids: ['@neo-opus-ada']})
    });
});

test.describe('openWorkHolder — an outside PR pushed past a seat\'s review is that seat\'s Round 2 (#1642)', () => {
    const
        A      = '@neo-gpt',
        B      = '@neo-gpt-euclid',
        C      = '@neo-opus-vega',
        by     = (reviewer, state, onHead=false) => ({reviewer, state, onHead}),
        pushed = overrides => row({owner: outside, ...overrides}),
        past   = (reviewer, state) => ({reviews: [by(reviewer, state)], opinions: [by(reviewer, state)]});

    test('past a seat\'s review, a red outside head needs maintainer classification and a green one returns to its reviewer (AC-1)', () => {
        for (const state of ['CHANGES_REQUESTED', 'APPROVED']) {
            expect(holderOf(pushed({ci: 'pending', ...past(B, state)})), state).toEqual({role: 'none', kind: null, ids: []});
            expect(holderOf(pushed({ci: 'red', ...past(B, state)})), state).toEqual({role: 'rotation', kind: 'repair-ci', ids: []});
            expect(holderOf(pushed({...past(B, state)})), state).toEqual({role: 'reviewer', kind: 'review', ids: [B]})
        }
    });

    test('a comment alone names its seat, and a requested seat joins a change request (AC-2)', () => {
        expect(holderOf(pushed({reviews: [by(A, 'COMMENTED')]}))).toEqual({role: 'reviewer', kind: 'review', ids: [A]});
        expect(holderOf(pushed({requested: [C], ...past(B, 'CHANGES_REQUESTED')}))).toEqual({role: 'reviewer', kind: 'review', ids: [C, B]});
        // a stale approval is no blocker: a review a maintainer requested stands alone beside it
        expect(holderOf(pushed({requested: [C], ...past(B, 'APPROVED')}))).toEqual({role: 'reviewer', kind: 'review', ids: [C]})
    });

    test('A commented and B requested changes on H1: H2 is B\'s, nobody\'s once B comments on it while A\'s comment remains, and H3 is B\'s again (AC-2)', () => {
        const
            stands = [by(B, 'CHANGES_REQUESTED')],
            onH2   = [by(A, 'COMMENTED'), by(B, 'COMMENTED', true)];

        expect(holderOf(pushed({reviews: [by(A, 'COMMENTED'), by(B, 'CHANGES_REQUESTED')], opinions: stands}))).toEqual({role: 'reviewer', kind: 'review', ids: [B]});
        expect(holderOf(pushed({reviews: onH2, opinions: stands}))).toEqual({role: 'none', kind: null, ids: []});
        expect(holderOf(pushed({requested: [C], reviews: onH2, opinions: stands})), 'a requested seat still holds it').toEqual({role: 'reviewer', kind: 'review', ids: [C]});
        expect(holderOf(pushed({reviews: [by(A, 'COMMENTED'), by(B, 'COMMENTED')], opinions: stands}))).toEqual({role: 'reviewer', kind: 'review', ids: [B]})
    });

    test('with no seat on an earlier head an outside PR stays untouched, and run approval, a seat\'s own PR and an approval on the new head keep their routes (AC-3)', () => {
        const login = by('login:tobiu', 'CHANGES_REQUESTED');

        expect(holderOf(pushed({reviews: [login], opinions: [login]}))).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(holderOf(pushed({reviews: [{...by('login:copilot', 'COMMENTED'), bot: true}]}))).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(holderOf(pushed({ci: 'pending', runApproval: 'action_required', ...past(B, 'CHANGES_REQUESTED')})))
            .toEqual({role: 'rotation', kind: 'approve-runs', ids: []});
        // a seat's own PR keeps route-review: its author answers the review before requesting it again
        expect(holderOf(row({...past(B, 'CHANGES_REQUESTED')}))).toEqual({role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']});
        expect(holderOf(pushed({reviews: [by(A, 'APPROVED', true)], opinions: [by(A, 'APPROVED', true), by(B, 'CHANGES_REQUESTED')]})))
            .toEqual({role: 'operator', kind: 'merge', ids: []});
        expect(holderOf(pushed({...past(B, 'CHANGES_REQUESTED'), partial: true}))).toEqual({role: 'unknown', kind: null, ids: []})
    });
});

test.describe('openWorkHolder — a Round-2 comment that keeps a change request leaves the author its action (#1851)', () => {
    const
        B      = '@neo-gpt-euclid',
        C      = '@neo-opus-vega',
        by     = (reviewer, state, onHead=false) => ({reviewer, state, onHead}),
        stands = [by(B, 'CHANGES_REQUESTED')],
        // B requested changes on an earlier head, then reviewed this one with a comment: the request still stands
        round2 = {reviews: [by(B, 'CHANGES_REQUESTED'), by(B, 'COMMENTED', true)], opinions: stands};

    test('a seat that reviewed this head and kept its change request leaves the author addressing it (AC-1)', () => {
        expect(holderOf(row(round2))).toEqual({role: 'author', kind: 'address-changes', ids: ['@neo-opus-ada']});
        expect(holderOf(row({...round2, owner: {kind: 'unowned'}}))).toEqual({role: 'author', kind: 'address-changes', ids: []})
    });

    test('a head pushed past the comment, a re-request, an approval on the head and an outside PR keep their routes (AC-2 to AC-4)', () => {
        expect(holderOf(row({reviews: [by(B, 'CHANGES_REQUESTED'), by(B, 'COMMENTED')], opinions: stands})), 'pushed past it')
            .toEqual({role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']});
        expect(holderOf(row({...round2, requested: [B]})), 're-requested on this head').toEqual({role: 'reviewer', kind: 'review', ids: [B]});
        expect(holderOf(row({reviews: [...round2.reviews, by(C, 'APPROVED', true)], opinions: [...stands, by(C, 'APPROVED', true)]})), 'approved on the head')
            .toEqual({role: 'operator', kind: 'merge', ids: []});
        expect(holderOf(row({...round2, owner: outside})), 'an outside PR').toEqual({role: 'none', kind: null, ids: []})
    });
});

test.describe('openWorkHolder — an outside PR that names a model needs an approval from another lab', () => {
    const
        CLAUDE   = '@neo-opus-vega',
        GPT      = '@neo-gpt',
        families = {[CLAUDE]: 'claude', [GPT]: 'gpt'},
        approved = reviewer => ({reviews: [{reviewer, state: 'APPROVED', onHead: true}], opinions: [{reviewer, state: 'APPROVED', onHead: true}]}),
        named    = overrides => row({owner: outside, disclosedFamilies: ['claude'], ...overrides}),
        merge    = {role: 'operator', kind: 'merge', ids: []},
        review   = {role: 'rotation', kind: 'review', ids: []};

    test('a same-lab head approval leaves the review to a rotation seat; another lab\'s approval ends it', () => {
        expect(holderOf(named(approved(CLAUDE)), {seatFamilies: families})).toEqual(review);
        expect(holderOf(named(approved(GPT)), {seatFamilies: families})).toEqual(merge)
    });

    test('without any known seat families ownerless rotation holds as unknown while explicit requests and standing Round-2 reviews keep reviewer/review (#2245)', () => {
        const
            unknown   = {role: 'unknown', kind: null, ids: []},
            ADA       = '@neo-opus-ada',
            VEGA      = '@neo-opus-vega',
            earlierCr = {reviewer: ADA, state: 'CHANGES_REQUESTED', onHead: false},
            approval  = {reviewer: GPT, state: 'APPROVED', onHead: true};

        // Plane-wide missing/empty seatFamilies without a named obligation: hold ownerless rotation as unknown
        expect(holderOf(named(approved(GPT)))).toEqual(unknown);
        expect(holderOf(named(approved(GPT)), {seatFamilies: {}})).toEqual(unknown);
        expect(holderOf(named({ci: null, mergeState: 'CLEAN', ...approved(GPT)}), {seatFamilies: {}})).toEqual(unknown);
        expect(holderOf(named(approved(GPT)), {seatFamilies: {'@neo-preview': 'unknown'}})).toEqual(unknown);

        // Same green outside row during family-read outage: live request and standing Round-2 review keep reviewer/review,
        // while existing conflict and review-admission gates remain enforced and unverifiable approval never reaches merge
        expect(holderOf(named({...approved(GPT), requested: [ADA], mergeable: 'MERGEABLE'}), {seatFamilies: {}}))
            .toEqual({role: 'reviewer', kind: 'review', ids: [ADA]});
        expect(holderOf(named({...approved(GPT), requested: [ADA], mergeable: 'CONFLICTING'}), {seatFamilies: {}}))
            .toEqual({role: 'rotation', kind: 'rebase', ids: []});
        expect(holderOf(named({...approved(GPT), requested: [ADA], mergeable: 'MERGEABLE', reviewAdmission: 'failure'}), {seatFamilies: {}}))
            .toEqual(unknown);
        expect(holderOf(named({reviews: [earlierCr, approval], opinions: [earlierCr, approval], mergeable: 'MERGEABLE'}), {seatFamilies: {}}))
            .toEqual({role: 'reviewer', kind: 'review', ids: [ADA]});
        expect(holderOf(named({requested: [VEGA], reviews: [earlierCr, approval], opinions: [earlierCr, approval], mergeable: 'MERGEABLE'}), {seatFamilies: {}}))
            .toEqual({role: 'reviewer', kind: 'review', ids: [VEGA, ADA]});

        // Healthy seatFamilies with a single unclassified or 'unknown'-sentinel approver: still route to rotation
        expect(holderOf(named(approved('@neo-new-seat')), {seatFamilies: families})).toEqual(review);
        expect(holderOf(named(approved('@neo-preview')), {seatFamilies: {...families, '@neo-preview': 'unknown'}})).toEqual(review)
    });

    test('an outside PR that names nothing, and a member\'s PR, keep their routes', () => {
        expect(holderOf(named({disclosedFamilies: [], ...approved(CLAUDE)}), {seatFamilies: families})).toEqual(merge);
        expect(holderOf(named({authorAssociation: 'MEMBER', ...approved(CLAUDE)}), {seatFamilies: families})).toEqual(merge);
        expect(holderOf(row({disclosedFamilies: ['claude'], ...approved(CLAUDE)}), {seatFamilies: families})).toEqual(merge)
    });

    test('a same-lab approval past a seat\'s change request leaves that seat its Round 2', () => {
        const pr = named({
            reviews : [{reviewer: GPT, state: 'CHANGES_REQUESTED', onHead: false}, {reviewer: CLAUDE, state: 'APPROVED', onHead: true}],
            opinions: [{reviewer: GPT, state: 'CHANGES_REQUESTED', onHead: false}, {reviewer: CLAUDE, state: 'APPROVED', onHead: true}]
        });

        expect(holderOf(pr, {seatFamilies: families})).toEqual({role: 'reviewer', kind: 'review', ids: [GPT]})
    });

    test('undisclosed outside PR with repairing seat excludes that seat (even unknown family) and routes to rotation/review (#1765)', () => {
        const
            NEW_SEAT = '@neo-new-seat',
            repair   = (seats, extra = {}) => completeOutsideRepair(CI_HEAD, {repairSeats: seats, repairAuthorIds: seats, ...extra}),
            plain    = overrides => row({owner: outside, disclosedFamilies: [], ...overrides});

        // Repairing seat's own on-head approval MUST route to rotation/review even when family is unknown
        expect(holderOf(plain({outsideRepair: repair([NEW_SEAT]), ...approved(NEW_SEAT)}), {seatFamilies: {...families, [NEW_SEAT]: 'unknown'}})).toEqual(review);
        // Same-family peer of repairing seat MUST route to rotation/review
        expect(holderOf(plain({outsideRepair: repair([CLAUDE]), ...approved('@neo-opus-ada')}), {seatFamilies: {...families, '@neo-opus-ada': 'claude'}})).toEqual(review);
        // Prior-head cross-family approval (onHead: false) MUST NOT certify merge; routes Round-2 re-review to the prior reviewer
        expect(holderOf(plain({
            outsideRepair: repair([CLAUDE]),
            reviews      : [{reviewer: GPT, state: 'APPROVED', onHead: false}],
            opinions     : [{reviewer: GPT, state: 'APPROVED', onHead: false}]
        }), {seatFamilies: families})).toEqual({role: 'reviewer', kind: 'review', ids: [GPT]});
        // Different-family peer approves on current head -> operator/merge
        expect(holderOf(plain({outsideRepair: repair([CLAUDE]), ...approved(GPT)}), {seatFamilies: families})).toEqual(merge);
        // Unavailable or stale-head repair evidence fails closed -> unknown
        expect(holderOf(plain({outsideRepair: {state: 'unavailable', head: CI_HEAD, repairSeats: [], repairAuthorIds: [], repairAuthorFamilies: [], code: 'repair-diff-unavailable'}, ...approved(GPT)}), {seatFamilies: families}))
            .toEqual({role: 'unknown', kind: null, ids: []});
        expect(holderOf(plain({outsideRepair: repair([], {head: 'b'.repeat(40)}), ...approved(GPT)}), {seatFamilies: families}))
            .toEqual({role: 'unknown', kind: null, ids: []});
    });
});

test.describe('openWorkHolder — a close target still blocked holds the merge for its author (#1768)', () => {
    const
        approved = overrides => row({...judged('APPROVED'), ...overrides}),
        blocked  = {blockedTargets: ['neomjs/neo-pro#275']},
        held     = {role: 'author', kind: 'await-prerequisite', ids: ['@neo-opus-ada'], targets: ['neomjs/neo-pro#275']};

    test('an approved, green head whose close target has an open blocker is its author\'s, never the operator\'s merge (AC-1)', () => {
        expect(holderOf(approved(blocked))).toEqual(held);
        expect(holderOf(approved({ci: null, mergeState: 'CLEAN', ...blocked}))).toEqual(held);
        // an outside author holds no seat, so the hold names nobody
        expect(holderOf(approved({owner: outside, ...blocked}))).toEqual({...held, ids: []})
    });

    test('once the blocker closes, the next read hands the head to the merge (AC-2)', () => {
        expect(holderOf(approved({blockedTargets: [], targetsComplete: true}))).toEqual({role: 'operator', kind: 'merge', ids: []})
    });

    test('a target list the read did not finish never certifies the merge, though a blocked target it read still holds it (AC-4)', () => {
        // a row stored before the read existed carries neither field: its other actions stand, its merge does not
        const {blockedTargets, targetsComplete, ...stored} = approved();

        expect(holderOf(approved({targetsComplete: false}))).toEqual({role: 'unknown', kind: null, ids: []});
        expect(holderOf(stored)).toEqual({role: 'unknown', kind: null, ids: []});
        expect(holderOf({...stored, ci: 'red'})).toEqual({role: 'author', kind: 'repair-ci', ids: ['@neo-opus-ada']});
        expect(holderOf(approved({...blocked, targetsComplete: false}))).toEqual(held)
    });

    test('the hold replaces only the merge: a red head, a conflict and a draft keep their holders', () => {
        expect(holderOf(approved({...blocked, ci: 'red'}))).toEqual({role: 'author', kind: 'repair-ci', ids: ['@neo-opus-ada']});
        expect(holderOf(approved({...blocked, mergeable: 'CONFLICTING'}))).toEqual({role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']});
        expect(holderOf(approved({...blocked, draft: true}))).toEqual({role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']})
    })
});

test.describe('openWorkHolder — one merge wakes one rebase: the merge line (#1869)', () => {
    const
        NOW      = Date.parse('2026-11-20T00:00:00Z'),
        // an approval standing since 23:<minute>, on the head or an earlier one
        approval = (minute, onHead = true) => ({reviewer: '@neo-gpt', state: 'APPROVED', onHead, at: `2026-11-19T23:${String(minute).padStart(2, '0')}:00Z`}),
        // a row the last pulse observed completely
        pr       = (number, minute, overrides = {}) => row({repo: 'neomjs/neo', number, mergeable: 'CONFLICTING', partial: false,
            observedAt: new Date(NOW).toISOString(), reviews: [approval(minute)], opinions: [approval(minute)], ...overrides}),
        rebase   = {role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']},
        waits    = ahead => ({role: 'author', kind: 'await-merge-turn', ids: ['@neo-opus-ada'], ahead}),
        holders  = (rows, options) => {
            const line = mergeLineOf(rows, {now: NOW, ...options});

            return rows.map(item => holderOf(item, {line}))
        };

    test('three approved PRs that conflict after one merge hold one rebase, and two name the PR they wait for (AC-1)', () => {
        expect(holders([pr(3, 30), pr(1, 10), pr(2, 20)])).toEqual([waits('neomjs/neo#2'), rebase, waits('neomjs/neo#1')])
    });

    test('once the PR ahead merges or closes, the next one rebases (AC-2)', () => {
        // the first PR is no longer an open row
        expect(holders([pr(2, 20), pr(3, 30)])).toEqual([rebase, waits('neomjs/neo#2')])
    });

    test('the first PR keeps its place after it merges dev in: its approval stands on an earlier head', () => {
        const integrated = pr(1, 10, {mergeable: 'MERGEABLE', reviews: [approval(10, false)], opinions: [approval(10, false)]});

        expect(holders([integrated, pr(2, 20)])).toEqual([{role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']}, waits('neomjs/neo#1')])
    });

    test('a row ahead with changes requested on its head, a blocked close target, a draft or an absent author releases the line', () => {
        const vega = {owner: {kind: 'seat', seat: '@neo-opus-vega', login: 'neo-opus-vega'}};

        for (const [ahead, options] of [
            [{opinions: [approval(10), {...review('CHANGES_REQUESTED'), reviewer: '@neo-opus-grace'}]}],
            [{blockedTargets: ['neomjs/neo#21539']}],
            [{draft: true}],
            [vega, {absentSeats: ['@neo-opus-vega']}]
        ]) {
            expect(holders([pr(1, 10, ahead), pr(2, 20)], options)[1]).toEqual(rebase)
        }
        // a seat that is not absent still holds its place
        expect(holders([pr(1, 10, vega), pr(2, 20)], {absentSeats: ['@neo-opus-grace']})[1]).toEqual(waits('neomjs/neo#1'))
    });

    test('a row ahead neither reader acts on releases the line: a stale carry, unread close targets, a kept change request', () => {
        const
            B      = '@neo-gpt-euclid',
            // a partial pulse carried the row unobserved for an hour
            stale  = {observedAt: new Date(NOW - 61 * 60000).toISOString()},
            unread = {mergeable: 'MERGEABLE', targetsComplete: false},
            // B requested changes on an earlier head and kept them with a comment on this one
            kept   = {mergeable: 'MERGEABLE', reviews: [{reviewer: B, state: 'CHANGES_REQUESTED', onHead: false}, {reviewer: B, state: 'COMMENTED', onHead: true}],
                opinions: [approval(10, false), {reviewer: B, state: 'CHANGES_REQUESTED', onHead: false}]};

        // a partial read keeps a native author's red head theirs, yet the wake round does not decide such a row
        const partial = {partial: true, ci: 'red'};

        expect(holderOf(pr(1, 10, unread)).role).toBe('unknown');
        expect(holderOf(pr(1, 10, kept)).kind).toBe('address-changes');
        expect(holderOf(pr(1, 10, partial)).kind).toBe('repair-ci');
        for (const ahead of [stale, unread, kept, partial]) {
            expect(holders([pr(1, 10, ahead), pr(2, 20)])[1]).toEqual(rebase)
        }
        // control: the same row ahead, fresh and read completely, holds its place
        expect(holders([pr(1, 10, {mergeable: 'MERGEABLE'}), pr(2, 20)])[1]).toEqual(waits('neomjs/neo#1'))
    });

    test('the line is per repository and base branch, and a row whose approval has no time neither waits nor holds', () => {
        const untimed = {reviews: [review('APPROVED')], opinions: [review('APPROVED')]};

        expect(holders([pr(1, 10), pr(2, 20, {repo: 'neomjs/neo-agent-brain'})])).toEqual([rebase, rebase]);
        // a release PR into main holds no place for the PRs into dev
        expect(holders([pr(1, 10, {base: 'main'}), pr(2, 20, {base: 'dev'})])).toEqual([rebase, rebase]);
        expect(holders([pr(1, 10, {base: 'dev'}), pr(2, 20, {base: 'dev'})])).toEqual([rebase, waits('neomjs/neo#1')]);
        expect(holders([pr(1, 10, untimed), pr(2, 20)])).toEqual([rebase, rebase]);
        expect(holders([pr(1, 10), pr(2, 20, untimed)])).toEqual([rebase, rebase])
    });

    test('only a rebase waits: a merge chip keeps its holder, an outside conflict waits as the rotation\'s, and no line decides per row', () => {
        expect(holders([pr(1, 10), pr(2, 20, {mergeable: 'MERGEABLE'})])[1]).toEqual({role: 'operator', kind: 'merge', ids: []});
        expect(holders([pr(1, 10), pr(2, 20, {owner: outside})])[1])
            .toEqual({role: 'rotation', kind: 'await-merge-turn', ids: [], ahead: 'neomjs/neo#1'});
        expect(holderOf(pr(2, 20))).toEqual(rebase)
    })
});

test.describe('openWorkHolder — scoped outside CI ownership', () => {
    const outsideRed = (extra = {}) => row({repo: 'acme/app', number: 7, head: CI_HEAD, owner: outside,
        ci: 'red', reviews: [review('COMMENTED')], ciRepairEvidence: ciEvidence(), ...extra});
    const rotation = {role: 'rotation', kind: 'repair-ci', ids: []};

    test('an engaged outside red head stays with maintainers until a current content decision', () => {
        expect(holderOf(outsideRed())).toEqual(rotation);
        expect(holderOf(outsideRed({ciRepairClassification: ciClassification('mechanical')}))).toEqual(rotation);
        expect(holderOf(outsideRed({ciRepairClassification: ciClassification('content')})))
            .toEqual({role: 'author', kind: 'repair-ci', ids: []});
    });

    test('partial outside CI investigation uses positive red evidence while preserving visible author packets', () => {
        expect(holderOf(outsideRed({partial: true, ciRepairEvidence: null, opinions: undefined}))).toEqual(rotation);
        expect(holderOf(outsideRed({partial: true, reviews: null, requested: null, opinions: undefined}))).toEqual(rotation);
        expect(holderOf(outsideRed({partial: true, opinions: undefined, ciRepairClassification: ciClassification('content')})))
            .toEqual({role: 'author', kind: 'repair-ci', ids: []});
        expect(holderOf(outsideRed({partial: true, opinions: undefined, ciRepairClassification: ciClassification('mechanical')}))).toEqual(rotation);
        expect(holderOf(outsideRed({partial: true, reviews: undefined, opinions: [review('CHANGES_REQUESTED')],
            ciRepairClassification: ciClassification('mechanical')})))
            .toEqual({role: 'author', kind: 'address-changes', ids: []});
        expect(holderOf(outsideRed({ci: 'green', partial: true, ...judged('APPROVED'), mergeable: 'CONFLICTING'})))
            .toEqual({role: 'unknown', kind: null, ids: []});
    });

    test('malformed, foreign and stale classification or unread evidence remains unclassified', () => {
        for (const patch of [
            {head: 'b'.repeat(40)}, {evidenceKey: '2'.repeat(64)}, {kind: 'unknown'},
            {maintainer: 'login:maintainer'}, {maintainer: '@with space'},
            {receiptUrl: 'https://github.com/other/app/pull/7#issuecomment-101'},
            {receiptUrl: 'https://user:secret@github.com/acme/app/pull/7#issuecomment-101'},
            {receiptUrl: 'https://github.com/acme/app/pull/7#pullrequestreview-101'}
        ]) {
            expect(holderOf(outsideRed({ciRepairClassification: ciClassification('content', patch)}))).toEqual(rotation);
        }
        for (const ciRepairEvidence of [null, ciEvidence({head: 'other'}), ciEvidence({key: 'bad'}),
            ciEvidence({failedChecks: []}), ciEvidence({failedChecks: [null]}), ciEvidence({failedChecks: new Array(1)})]) {
            expect(holderOf(outsideRed({ciRepairEvidence, ciRepairClassification: ciClassification('content')}))).toEqual(rotation);
        }
    });

    test('only a resolved non-bot on-head change request preserves the existing author packet ahead of CI', () => {
        for (const ciRepairClassification of [null, ciClassification('mechanical')]) {
            expect(holderOf(outsideRed({...judged('CHANGES_REQUESTED'), ciRepairClassification})))
                .toEqual({role: 'author', kind: 'address-changes', ids: []});
        }
        for (const opinion of [review('CHANGES_REQUESTED', false),
            {...review('CHANGES_REQUESTED'), bot: true}, {...review('CHANGES_REQUESTED'), reviewer: 'login:outside'}]) {
            expect(holderOf(outsideRed({opinions: [opinion]}))).toEqual(rotation);
        }
        expect(holderOf(outsideRed({...judged('CHANGES_REQUESTED'), partial: true})))
            .toEqual({role: 'author', kind: 'address-changes', ids: []});
    });

    test('a verified active classification is a maintainer touch, while initial triage and run approval remain first', () => {
        expect(holderOf(outsideRed({reviews: []}))).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(holderOf(outsideRed({reviews: [], ciRepairClassification: ciClassification('mechanical')}))).toEqual(rotation);
        expect(holderOf(outsideRed({reviews: [], ciRepairClassification: ciClassification('content')})))
            .toEqual({role: 'author', kind: 'repair-ci', ids: []});
        expect(holderOf(outsideRed({runApproval: 'action_required', ciRepairClassification: ciClassification('content')})))
            .toEqual({role: 'rotation', kind: 'approve-runs', ids: []});
        expect(holderOf(outsideRed({ci: 'green', reviews: [], ciRepairClassification: ciClassification('mechanical')})))
            .toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
    });

    test('an admitted current-head touch survives unread or changed evidence without authorizing stale content', () => {
        const source = {provider: 'github', apiBase: 'https://api.github.com', repo: 'acme/app', prId: 'PR_7', number: 7};
        const touch  = {head: CI_HEAD, commentId: 'COMMENT_101', maintainer: '@neo-opus-grace',
            receiptUrl: 'https://github.com/acme/app/pull/7#issuecomment-101', source,
            author    : {id: 'USER_GRACE', kind: 'User', login: 'neo-opus-grace'}};
        const ciRepairRead = {head: CI_HEAD, source, touch};
        for (const ciRepairEvidence of [null, ciEvidence({key: '2'.repeat(64)})]) {
            expect(holderOf(outsideRed({reviews: [], ciRepairEvidence, ciRepairRead,
                ciRepairClassification: ciClassification('content')}))).toEqual(rotation);
        }
        expect(holderOf(outsideRed({ci: 'green', reviews: [], ciRepairRead, ciRepairClassification: ciClassification('mechanical')})))
            .toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(holderOf(outsideRed({head: undefined, reviews: [], ciRepairEvidence: null,
            ciRepairRead: {...ciRepairRead, head: undefined, touch: {...touch, head: undefined}}})))
            .toEqual({role: 'rotation', kind: 'repair-ci', ids: []});
        expect(holderOf(outsideRed({reviews: [], ciRepairEvidence: null,
            ciRepairRead: {...ciRepairRead, head: undefined, touch: {...touch, head: undefined}}})))
            .toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        for (const patch of [{head: 'stale'}, {maintainer: 'login:outside'}, {source: {...source, prId: 'FOREIGN'}},
            {author: {...touch.author, kind: 'Bot'}}]) {
            expect(holderOf(outsideRed({reviews: [], ciRepairEvidence: null,
                ciRepairRead: {...ciRepairRead, touch: {...touch, ...patch}}})))
                .toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        }
    });

    test('native spelling and display-only limits do not invalidate an admitted classification', () => {
        expect(holderOf(outsideRed({ciRepairClassification: ciClassification('content', {maintainer: '@Maintainer.one_two'})})))
            .toEqual({role: 'author', kind: 'repair-ci', ids: []});
        expect(holderOf(outsideRed({ciRepairEvidence: ciEvidence({failedChecks: ['   ', 'unit\noriginal', 'x'.repeat(121)]}),
            ciRepairClassification: ciClassification('content')})))
            .toEqual({role: 'author', kind: 'repair-ci', ids: []});
    });

    test('approved outside conflicts use the rotation without changing native, incomplete or review gates', () => {
        const approved = {...judged('APPROVED'), ci: 'green', mergeable: 'CONFLICTING'};
        const red      = {...approved, ci: 'red'};
        for (const conflict of [approved, red]) {
            expect(holderOf(outsideRed(conflict))).toEqual({role: 'rotation', kind: 'rebase', ids: []})
        }
        // Integration changes the head. Any real failing check that survives it still needs repair.
        expect(holderOf(outsideRed({...red, mergeable: 'MERGEABLE'}))).toEqual(rotation);
        expect(holderOf(outsideRed({...red, runApproval: 'action_required'}))).toEqual({role: 'rotation', kind: 'approve-runs', ids: []});
        expect(holderOf(outsideRed({...red, disclosedFamilies: ['gpt']}), {seatFamilies: {'@neo-gpt': 'gpt'}})).toEqual(rotation);
        expect(holderOf(outsideRed({...red, opinions: [...red.opinions, {...review('CHANGES_REQUESTED'), reviewer: '@peer'}]})))
            .toEqual({role: 'author', kind: 'address-changes', ids: []});
        expect(holderOf(row(approved))).toEqual({role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']});
        expect(holderOf(outsideRed({...approved, partial: true}))).toEqual({role: 'unknown', kind: null, ids: []});
        expect(holderOf(outsideRed({...approved, ...judged('APPROVED', false)}))).toEqual({role: 'reviewer', kind: 'review', ids: ['@neo-gpt']});
        expect(holderOf(row({ci: 'red', ...judged('CHANGES_REQUESTED'), ciRepairEvidence: ciEvidence(),
            ciRepairClassification: ciClassification('content')})))
            .toEqual({role: 'author', kind: 'repair-ci', ids: ['@neo-opus-ada']});
        for (const extra of [{draft: true}, {bot: true}, {authorType: 'Bot'}, {authorAssociation: 'MEMBER'}]) {
            expect(holderOf(outsideRed(extra)).role).not.toBe('rotation');
        }
    });
});

test.describe('openWorkHolder — an outside comment owes a reply, beside the holder (#1630)', () => {
    const
        turn  = (minute, by, member = false, bot = false) => ({at: `2026-11-11T10:${String(minute).padStart(2, '0')}:00Z`, by, member, ...(bot ? {bot: true} : {})}),
        them  = minute => turn(minute, 'login:contributor'),
        us    = (minute, by = '@neo-gpt') => turn(minute, by, true),
        reply = (role, ids, minute) => ({role, kind: 'respond-comment', ids, episode: turn(minute).at});

    test('the earliest outside turn after the latest member turn is owed; a member reply ends it and a later outside turn opens another (AC-2)', () => {
        expect(responderOf(row({turns: []}))).toBeNull();
        expect(responderOf(row({turns: [us(1)]}))).toBeNull();
        expect(responderOf(row({turns: [them(1), us(2)]}))).toBeNull();
        expect(responderOf(row({turns: [us(1), them(2), them(3)]}))).toEqual(reply('author', ['@neo-opus-ada'], 2));
        expect(responderOf(row({turns: [us(1), them(2), us(3), them(4)]}))).toEqual(reply('author', ['@neo-opus-ada'], 4));

        // a bot's turn is neither a question nor an answer
        expect(responderOf(row({turns: [them(1), turn(2, 'login:ci', false, true)]}))).toEqual(reply('author', ['@neo-opus-ada'], 1));
        expect(responderOf(row({turns: [us(1), turn(2, 'login:ci', false, true)]}))).toBeNull();

        // no conversation read, a draft or a bot's PR owes nothing
        expect(responderOf(row({}))).toBeNull();
        expect(responderOf(row({draft: true, turns: [them(1)]}))).toBeNull();
        expect(responderOf(row({bot: true, turns: [them(1)]}))).toBeNull();

        // turns an instant already covers are not owed again; a later one is
        expect(responderOf(row({turns: [them(1)]}), {since: turn(1).at})).toBeNull();
        expect(responderOf(row({turns: [them(1), them(3)]}), {since: turn(2).at})).toEqual(reply('author', ['@neo-opus-ada'], 3))
    });

    test('a turn whose author is gone is no outside human, and a held episode outlives a page that slid past it', () => {
        // GitHub may name no author: such a turn is neither a question nor an answer, while a member turn still counts
        expect(responderOf(row({turns: [us(1), turn(2, null)]}))).toBeNull();
        expect(responderOf(row({turns: [us(1), turn(2, null), them(3)]}))).toEqual(reply('author', ['@neo-opus-ada'], 3));
        expect(responderOf(row({turns: [them(1), turn(2, null, true)]}))).toBeNull();

        // ten later outside turns pushed the held one off the page, and no member turn shows: still the held episode
        const slid = Array.from({length: 10}, (_, i) => them(i + 2));
        expect(responderOf(row({turns: slid}), {held: turn(1).at})).toEqual(reply('author', ['@neo-opus-ada'], 1));
        expect(responderOf(row({turns: slid})), 'nothing held').toEqual(reply('author', ['@neo-opus-ada'], 2));

        // a member turn after the held one ends it, and the next outside turn opens another
        expect(responderOf(row({turns: [...slid.slice(2), us(12)]}), {held: turn(1).at})).toBeNull();
        expect(responderOf(row({turns: [...slid.slice(3), us(12), them(13)]}), {held: turn(1).at})).toEqual(reply('author', ['@neo-opus-ada'], 13))
    });

    test('a seat\'s own PR is its author\'s to answer, whatever else holds it (AC-3)', () => {
        for (const overrides of [{ci: 'red'}, judged('APPROVED'), judged('CHANGES_REQUESTED'), {requested: ['@neo-gpt']}]) {
            expect(responderOf(row({...overrides, turns: [them(1)]}))).toEqual(reply('author', ['@neo-opus-ada'], 1))
        }
    });

    test('an outside PR goes to the seat that spoke last, then a requested seat, then a seat that judged it, and otherwise the rotation (AC-1, AC-2)', () => {
        const pr = overrides => row({owner: outside, ...overrides});

        expect(responderOf(pr({turns: [us(1, '@neo-gpt-euclid'), us(2), them(3)], requested: ['@neo-opus-vega']})))
            .toEqual(reply('reviewer', ['@neo-gpt'], 3));
        // a repository member without a seat answers, yet names nobody a wake can reach
        expect(responderOf(pr({turns: [turn(1, 'login:tobiu', true), them(2)], requested: ['@neo-opus-vega']})))
            .toEqual(reply('reviewer', ['@neo-opus-vega'], 2));
        expect(responderOf(pr({turns: [them(1)], ci: 'red', ...judged('CHANGES_REQUESTED', false)})))
            .toEqual(reply('reviewer', ['@neo-gpt'], 1));
        expect(responderOf(pr({turns: [them(1)], ci: 'red'}))).toEqual(reply('rotation', [], 1));
        expect(responderOf(pr({turns: [them(1)], reviews: [{reviewer: 'login:copilot', state: 'COMMENTED', onHead: true, bot: true}]})))
            .toEqual(reply('rotation', [], 1))
    });
});

test.describe('openWorkHolder — an already-requested review on an unapproved head checks live mergeability (#1899)', () => {
    const
        B         = '@neo-gpt-euclid',
        C         = '@neo-opus-vega',
        requested = [C],
        unowned   = {kind: 'unowned', seat: null, login: 'neo-gpt'},
        memberOut = {kind: 'outside', seat: null, login: 'member-user'};

    test('seat-owned and eligible outside PRs route MERGEABLE to review, CONFLICTING to rebase, and UNKNOWN/null to unknown (AC-1, AC-2)', () => {
        expect(holderOf(row({requested, mergeable: 'MERGEABLE'}))).toEqual({role: 'reviewer', kind: 'review', ids: [C]});
        expect(holderOf(row({requested, mergeable: 'CONFLICTING'}))).toEqual({role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']});
        expect(holderOf(row({owner: unowned, requested, mergeable: 'CONFLICTING'}))).toEqual({role: 'author', kind: 'rebase', ids: []});
        expect(holderOf(row({owner: memberOut, authorAssociation: 'MEMBER', requested, mergeable: 'CONFLICTING'})))
            .toEqual({role: 'author', kind: 'rebase', ids: []});

        expect(holderOf(row({owner: outside, requested, mergeable: 'MERGEABLE'}))).toEqual({role: 'reviewer', kind: 'review', ids: [C]});
        expect(holderOf(row({owner: outside, requested, mergeable: 'CONFLICTING'}))).toEqual({role: 'rotation', kind: 'rebase', ids: []});

        const earlierCr = {reviews: [{reviewer: B, state: 'CHANGES_REQUESTED', onHead: false}], opinions: [{reviewer: B, state: 'CHANGES_REQUESTED', onHead: false}]};
        expect(holderOf(row({owner: outside, requested, ...earlierCr, mergeable: 'MERGEABLE'})))
            .toEqual({role: 'reviewer', kind: 'review', ids: [C, B]});
        expect(holderOf(row({owner: outside, requested, ...earlierCr, mergeable: 'CONFLICTING'})))
            .toEqual({role: 'rotation', kind: 'rebase', ids: []});

        for (const mergeable of ['UNKNOWN', null, undefined]) {
            expect(holderOf(row({requested, mergeable}))).toEqual({role: 'unknown', kind: null, ids: []});
            expect(holderOf(row({owner: outside, requested, mergeable}))).toEqual({role: 'unknown', kind: null, ids: []})
        }

        for (const reviewAdmission of ['error', 'pending', 'failure']) {
            expect(holderOf(row({requested, mergeable: 'MERGEABLE', reviewAdmission}))).toEqual({role: 'unknown', kind: null, ids: []});
            expect(holderOf(row({owner: outside, requested, mergeable: 'MERGEABLE', reviewAdmission}))).toEqual({role: 'unknown', kind: null, ids: []})
        }
        expect(holderOf(row({requested, mergeable: 'MERGEABLE', reviewAdmission: 'success'}))).toEqual({role: 'reviewer', kind: 'review', ids: [C]});
        expect(holderOf(row({requested, mergeable: 'CONFLICTING', reviewAdmission: 'failure'}))).toEqual({role: 'author', kind: 'rebase', ids: ['@neo-opus-ada']});
        expect(holderOf(row({owner: outside, requested, mergeable: 'CONFLICTING', reviewAdmission: 'failure'}))).toEqual({role: 'rotation', kind: 'rebase', ids: []})
    });

    test('higher-priority cases, genuine red CI, on-head CRs, partial rows, drafts, unrequested triage/routing and replies retain their rules (AC-3)', () => {
        expect(holderOf(row({owner: outside, requested, runApproval: 'action_required', mergeable: 'CONFLICTING'})))
            .toEqual({role: 'rotation', kind: 'approve-runs', ids: []});
        expect(holderOf(row({owner: outside, mergeable: 'CONFLICTING'}))).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(holderOf(row({owner: outside, mergeable: 'UNKNOWN'}))).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(holderOf(row({requested, ci: 'red', mergeable: 'CONFLICTING'}))).toEqual({role: 'author', kind: 'repair-ci', ids: ['@neo-opus-ada']});
        expect(holderOf(row({owner: outside, requested, ci: 'red', mergeable: 'CONFLICTING'}))).toEqual({role: 'rotation', kind: 'repair-ci', ids: []});
        expect(holderOf(row({requested, ...judged('CHANGES_REQUESTED'), mergeable: 'CONFLICTING'})))
            .toEqual({role: 'author', kind: 'address-changes', ids: ['@neo-opus-ada']});
        expect(holderOf(row({owner: outside, requested, ...judged('CHANGES_REQUESTED'), mergeable: 'CONFLICTING'})))
            .toEqual({role: 'author', kind: 'address-changes', ids: []});
        expect(holderOf(row({requested, partial: true, mergeable: 'CONFLICTING'}))).toEqual({role: 'unknown', kind: null, ids: []});
        expect(holderOf(row({requested, draft: true, mergeable: 'CONFLICTING'}))).toEqual({role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']});
        expect(holderOf(row({mergeable: 'CONFLICTING'}))).toEqual({role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']});
        expect(responderOf(row({requested, mergeable: 'CONFLICTING', turns: [{at: '2026-11-22T10:00:00Z', by: 'login:contributor', member: false}]})))
            .toEqual({role: 'author', kind: 'respond-comment', ids: ['@neo-opus-ada'], episode: '2026-11-22T10:00:00Z'})
    });
});

test.describe('openWorkHolder — Fable reservation, single owner, and early formal RC during pending CI (#2576)', () => {
    const
        CLIO     = '@neo-fable-clio',
        MNEMO    = '@neo-fable-mnemosyne',
        DOROTHY  = '@neo-dot-dorothy',
        ADA      = '@neo-opus-ada',
        reqEvent = (reviewerLogin, actorLogin, at = '2026-12-26T10:00:00Z', id = `REQ_${reviewerLogin}_${actorLogin}`) => ({
            kind    : 'requested',
            id,
            at,
            actor   : {id: `U_${actorLogin}`, kind: 'User', login: actorLogin},
            reviewer: {id: `U_${reviewerLogin}`, kind: 'User', login: reviewerLogin},
            head    : null
        }),
        records = (events, historyCoverage = 'complete') => ({
            source          : {apiBase: 'https://api.github.com', repo: 'neomjs/neo', prId: 'PR_24948', number: 24948},
            historyCoverage,
            opinionsComplete: true,
            events,
            approvals       : []
        });

    test('isReservedRoutineSeat matches default @neo-fable* seats and honors explicit reservedSeats overrides', () => {
        expect(DEFAULT_RESERVED_ROUTINE_SEATS).toEqual([CLIO, MNEMO]);
        expect(isReservedRoutineSeat(CLIO)).toBe(true);
        expect(isReservedRoutineSeat(MNEMO)).toBe(true);
        expect(isReservedRoutineSeat('@NEO-FABLE')).toBe(true);
        expect(isReservedRoutineSeat(DOROTHY)).toBe(false);
        expect(isReservedRoutineSeat(ADA)).toBe(false);
        expect(isReservedRoutineSeat(CLIO, [])).toBe(false);
        expect(isReservedRoutineSeat(DOROTHY, new Set([DOROTHY]))).toBe(true)
    });

    test('suppresses unstarted Fable self-requests while retaining explicit named Fable second reads, begun reviews, and unavailable records', () => {
        const selfReq = records([reqEvent('neo-fable-mnemosyne', 'neo-fable-mnemosyne')]);

        expect(isSelfRequestedRoutineFable(MNEMO, {reviews: [], opinions: [], reviewRecords: selfReq})).toBe(true);

        // Untouched outside PR with ONLY unstarted Fable self-request routes to routine triage-outside without mutating row.requested
        const input = row({owner: outside, requested: [MNEMO], reviewRecords: selfReq});
        expect(holderOf(input)).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(input.requested).toEqual([MNEMO]);

        // Unstarted Fable self-request beside Dorothy leaves Dorothy as the single visible review owner
        expect(holderOf(row({owner: outside, requested: [MNEMO, DOROTHY], reviewRecords: selfReq})))
            .toEqual({role: 'reviewer', kind: 'review', ids: [DOROTHY]});

        // Approved green PR with a live dangling GitHub review request stays honest on the merge gate (never wakes Fable, never falsely claims mergeable until GitHub clears reviewRequests)
        const approvedWithSelfReq = row({
            owner        : outside,
            requested    : [MNEMO],
            reviews      : [{reviewer: DOROTHY, state: 'APPROVED', onHead: true}],
            opinions     : [{reviewer: DOROTHY, state: 'APPROVED', onHead: true}],
            reviewRecords: selfReq
        });
        expect(holderOf(approvedWithSelfReq)).toEqual({role: 'none', kind: null, ids: []});
        expect(operatorMergeVisibility(approvedWithSelfReq)).toEqual({visible: false, familyVerification: null});

        // Explicit named Fable second read (actor !== reviewer) is retained
        const namedSecondRead = records([reqEvent('neo-fable-clio', 'neo-opus-ada')]);
        expect(isSelfRequestedRoutineFable(CLIO, {reviews: [], opinions: [], reviewRecords: namedSecondRead})).toBe(false);
        expect(holderOf(row({owner: outside, requested: [CLIO], reviewRecords: namedSecondRead})))
            .toEqual({role: 'reviewer', kind: 'review', ids: [CLIO]});

        // Latest request wins: self-request later overridden by maintainer named request is retained
        const overridden = records([
            reqEvent('neo-fable-mnemosyne', 'neo-fable-mnemosyne', '2026-12-26T10:00:00Z', 'E1'),
            reqEvent('neo-fable-mnemosyne', 'neo-opus-ada', '2026-12-26T10:05:00Z', 'E2')
        ]);
        expect(holderOf(row({owner: outside, requested: [MNEMO], reviewRecords: overridden})))
            .toEqual({role: 'reviewer', kind: 'review', ids: [MNEMO]});

        // Begun Fable review on any head is retained even if initially self-requested
        const begunFable = row({
            owner        : outside,
            requested    : [MNEMO],
            reviews      : [{reviewer: MNEMO, state: 'COMMENTED', onHead: false}],
            reviewRecords: selfReq
        });
        expect(isSelfRequestedRoutineFable(MNEMO, begunFable)).toBe(false);
        expect(holderOf(begunFable)).toEqual({role: 'reviewer', kind: 'review', ids: [MNEMO]});

        // Missing or unavailable reviewRecords fail safe and retain the request
        expect(holderOf(row({owner: outside, requested: [MNEMO], reviewRecords: null})))
            .toEqual({role: 'reviewer', kind: 'review', ids: [MNEMO]});
        expect(holderOf(row({owner: outside, requested: [MNEMO], reviewRecords: records([reqEvent('neo-fable-mnemosyne', 'neo-fable-mnemosyne')], 'unavailable')})))
            .toEqual({role: 'reviewer', kind: 'review', ids: [MNEMO]});

        // Team PRs are NEVER suppressed by isSelfRequestedRoutineFable: Mnemosyne self-requesting on a green peer PR stays reviewer/review
        const greenTeamPr = row({
            owner        : {kind: 'seat', seat: '@neo-gpt-euclid', login: 'neo-gpt-euclid'},
            requested    : [MNEMO],
            reviews      : [],
            opinions     : [],
            reviewRecords: selfReq
        });
        expect(holderOf(greenTeamPr)).toEqual({role: 'reviewer', kind: 'review', ids: [MNEMO]})
    });

    test('default GitHub-routed seat family excludes same-lab GPT approvals from Dorothy even when seatFamilies omits her (#2576)', () => {
        const planeFamilies = {[ADA]: 'claude'};

        for (const reviewer of [DOROTHY, 'login:neo-dot-dorothy']) {
            const approved = {reviewer, state: 'APPROVED', onHead: true, bot: false};

            // GPT-disclosed outside PR: Dorothy is same-lab GPT -> rotation/review and never leaks into operatorMergeVisibility
            const gptPr = row({
                owner            : outside,
                disclosedFamilies: ['gpt'],
                reviews          : [approved],
                opinions         : [approved]
            });
            expect(holderOf(gptPr, {seatFamilies: planeFamilies}), reviewer)
                .toEqual({role: 'rotation', kind: 'review', ids: []});
            expect(operatorMergeVisibility(gptPr, {seatFamilies: planeFamilies}), reviewer)
                .toEqual({visible: false, familyVerification: null});

            // Claude-disclosed outside PR: Dorothy is cross-family GPT -> operator/merge
            const claudePr = row({
                owner            : outside,
                disclosedFamilies: ['claude'],
                reviews          : [approved],
                opinions         : [approved]
            });
            expect(holderOf(claudePr, {seatFamilies: planeFamilies}), reviewer)
                .toEqual({role: 'operator', kind: 'merge', ids: []})
        }
    });

    test('early formal on-head CHANGES_REQUESTED during pending CI returns custody to author, preserves dev bot-CR behavior, and premature APPROVED never unlocks merge (#24944)', () => {
        const
            dorothyCr       = {reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: true, bot: false},
            botCr           = {reviewer: 'login:copilot', state: 'CHANGES_REQUESTED', onHead: true, bot: true},
            dorothyApproved = {reviewer: DOROTHY, state: 'APPROVED', onHead: true, bot: false};

        // Outside PR during pending CI: formal native CR returns custody to author
        expect(holderOf(row({owner: outside, ci: 'pending', reviews: [dorothyCr], opinions: [dorothyCr]})))
            .toEqual({role: 'author', kind: 'address-changes', ids: []});

        // Seat-owned PR during pending CI: formal non-bot CR returns custody to author
        expect(holderOf(row({ci: 'pending', reviews: [dorothyCr], opinions: [dorothyCr]})))
            .toEqual({role: 'author', kind: 'address-changes', ids: [ADA]});

        // dev behavior preserved for on-head bot CRs: outside red CI still stays rotation/repair-ci (not bypassed by bot CR),
        // while pending/merge visibility keeps dev's onHead('CHANGES_REQUESTED') handling
        expect(holderOf(row({owner: outside, ci: 'red', reviews: [review('COMMENTED'), botCr], opinions: [botCr]})))
            .toEqual({role: 'rotation', kind: 'repair-ci', ids: []});
        expect(holderOf(row({ci: 'pending', reviews: [botCr], opinions: [botCr]})))
            .toEqual({role: 'author', kind: 'address-changes', ids: [ADA]});
        expect(operatorMergeVisibility(row({owner: outside, ci: 'green', reviews: [dorothyApproved, botCr], opinions: [dorothyApproved, botCr]})))
            .toEqual({visible: false, familyVerification: null});

        // Premature APPROVED during pending CI NEVER unlocks merge (even if mergeState reports CLEAN)
        expect(holderOf(row({owner: outside, ci: 'pending', mergeState: 'CLEAN', reviews: [dorothyApproved], opinions: [dorothyApproved]})))
            .toEqual({role: 'none', kind: null, ids: []});
        expect(holderOf(row({ci: 'pending', mergeState: 'CLEAN', reviews: [dorothyApproved], opinions: [dorothyApproved]})))
            .toEqual({role: 'none', kind: null, ids: []});

        // Exact-head green APPROVED unlocks operator merge
        expect(holderOf(row({owner: outside, ci: 'green', reviews: [dorothyApproved], opinions: [dorothyApproved]})))
            .toEqual({role: 'operator', kind: 'merge', ids: []})
    });

    test('responderOf keeps reserved Fable seats off routine outside replies while preserving explicit maintainer-named second reads and team PRs (#2810)', () => {
        const
            turnAt          = (minute, by, member) => ({at: `2026-12-26T20:${String(minute).padStart(2, '0')}:00Z`, by, member}),
            selfReq         = records([reqEvent('neo-fable-clio', 'neo-fable-clio')]),
            namedSecondRead = records([reqEvent('neo-fable-clio', 'neo-opus-ada')]);

        // Unrequested Fable comment followed by contributor reply -> falls through to rotation
        expect(responderOf(row({
            owner: outside,
            turns: [turnAt(1, CLIO, true), turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'rotation', kind: 'respond-comment', ids: [], episode: '2026-12-26T20:02:00Z'});

        // Unrequested Fable comment after an earlier non-Fable participant -> falls through to the non-Fable seat
        expect(responderOf(row({
            owner: outside,
            turns: [turnAt(1, ADA, true), turnAt(2, CLIO, true), turnAt(3, 'login:contributor', false)]
        }))).toEqual({role: 'reviewer', kind: 'respond-comment', ids: [ADA], episode: '2026-12-26T20:03:00Z'});

        // Self-requested Fable seat with contributor reply -> falls through to rotation
        expect(responderOf(row({
            owner        : outside,
            requested    : [CLIO],
            reviewRecords: selfReq,
            turns        : [turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'rotation', kind: 'respond-comment', ids: [], episode: '2026-12-26T20:02:00Z'});

        // Explicit maintainer-named Fable second read (actor !== reviewer) -> preserved
        expect(responderOf(row({
            owner        : outside,
            requested    : [CLIO],
            reviewRecords: namedSecondRead,
            turns        : [turnAt(1, CLIO, true), turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'reviewer', kind: 'respond-comment', ids: [CLIO], episode: '2026-12-26T20:02:00Z'});

        // Seat-owned/team PR where Fable is the author or reviewer -> preserved
        expect(responderOf(row({
            owner: {kind: 'seat', seat: CLIO, login: 'neo-fable-clio'},
            turns: [turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'author', kind: 'respond-comment', ids: [CLIO], episode: '2026-12-26T20:02:00Z'});
        expect(responderOf(row({
            owner: {kind: 'unowned', seat: null, login: 'team-member'},
            turns: [turnAt(1, CLIO, true), turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'reviewer', kind: 'respond-comment', ids: [CLIO], episode: '2026-12-26T20:02:00Z'});

        // Explicit reservedSeats: [] opts out of Fable exclusion
        expect(responderOf(row({
            owner: outside,
            turns: [turnAt(1, CLIO, true), turnAt(2, 'login:contributor', false)]
        }), {reservedSeats: []})).toEqual({role: 'reviewer', kind: 'respond-comment', ids: [CLIO], episode: '2026-12-26T20:02:00Z'});

        // Configured GitHub-only identities (e.g. @neo-dot-dorothy) are excluded from direct outside reply fallbacks
        expect(isGithubRoutedSeat(DOROTHY)).toBe(true);
        expect(isGithubRoutedSeat('@NEO-DOT-DOROTHY')).toBe(true);
        expect(isGithubRoutedSeat(DOROTHY, {})).toBe(false);
        expect(isGithubRoutedSeat(ADA)).toBe(false);
        expect(isGithubRoutedSeat('login:neo-dot-dorothy')).toBe(false);

        // Last commenter fallback: Dorothy skipped -> rotation (or earlier eligible plane seat)
        expect(responderOf(row({
            owner: outside,
            turns: [turnAt(1, DOROTHY, true), turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'rotation', kind: 'respond-comment', ids: [], episode: '2026-12-26T20:02:00Z'});
        expect(responderOf(row({
            owner: outside,
            turns: [turnAt(1, ADA, true), turnAt(2, DOROTHY, true), turnAt(3, 'login:contributor', false)]
        }))).toEqual({role: 'reviewer', kind: 'respond-comment', ids: [ADA], episode: '2026-12-26T20:03:00Z'});

        // Requested, opinion, and review fallbacks: Dorothy skipped -> rotation
        expect(responderOf(row({
            owner    : outside,
            requested: [DOROTHY],
            turns    : [turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'rotation', kind: 'respond-comment', ids: [], episode: '2026-12-26T20:02:00Z'});
        expect(responderOf(row({
            owner   : outside,
            opinions: [{reviewer: DOROTHY, state: 'COMMENTED', onHead: true, bot: false}],
            turns   : [turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'rotation', kind: 'respond-comment', ids: [], episode: '2026-12-26T20:02:00Z'});
        expect(responderOf(row({
            owner  : outside,
            reviews: [{reviewer: DOROTHY, onHead: true, bot: false}],
            turns  : [turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'rotation', kind: 'respond-comment', ids: [], episode: '2026-12-26T20:02:00Z'});

        // Explicit named second read survives even if Dorothy commented later
        expect(responderOf(row({
            owner        : outside,
            requested    : [CLIO],
            reviewRecords: namedSecondRead,
            turns        : [turnAt(1, DOROTHY, true), turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'reviewer', kind: 'respond-comment', ids: [CLIO], episode: '2026-12-26T20:02:00Z'});

        // Team PRs and explicit githubRoutedSeats: {} opt-out remain direct
        expect(responderOf(row({
            owner            : outside,
            authorAssociation: 'MEMBER',
            turns            : [turnAt(1, DOROTHY, true), turnAt(2, 'login:contributor', false)]
        }))).toEqual({role: 'reviewer', kind: 'respond-comment', ids: [DOROTHY], episode: '2026-12-26T20:02:00Z'});
        expect(responderOf(row({
            owner: outside,
            turns: [turnAt(1, DOROTHY, true), turnAt(2, 'login:contributor', false)]
        }), {githubRoutedSeats: {}})).toEqual({role: 'reviewer', kind: 'respond-comment', ids: [DOROTHY], episode: '2026-12-26T20:02:00Z'})
    })
});
