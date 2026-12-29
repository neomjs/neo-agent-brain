import {expect, test} from '@playwright/test';
import {createHash}   from 'node:crypto';
import {
    DEFAULT_GITHUB_ROUTED_REVIEW_SEATS,
    DEFAULT_ROUTINE_REVIEW_WEIGHTS,
    deriveGithubSeatAvailability,
    GITHUB_SEAT_ACTIVE_WINDOW_MS,
    pickRotationSeat,
    planOpenWorkWakes,
    ROTATION_SILENT_MS,
    ROUTINE_COMMUNITY_REVIEW_KINDS,
    ROUTINE_OUTSIDE_MAINTAINER_KINDS,
    selectRoutineReviewSeat,
    wakeGateOf
} from '../../../../../../ai/services/fleet/openWorkWakes.mjs';
import {composeOpenWorkWake, validateOpenWorkObservation} from '../../../../../../ai/services/fleet/openWorkWakeMessage.mjs';
import {holderOf}                                         from '../../../../../../ai/services/fleet/openWorkHolder.mjs';
import {projectActiveReviewLoad}                          from '../../../../../../ai/services/memory-core/helpers/reviewLoadProjection.mjs';
import {
    OPEN_WORK_QUERY_COSTS,
    OPEN_WORK_OUTSIDE_SNAPSHOT,
    OPEN_WORK_SNAPSHOT,
    OPEN_WORK_TERMINAL
} from '../../../../../../ai/services/github-workflow/queries/openWorkQueries.mjs';
import {completeOutsideRepair} from '../../helpers/outsideRepairFixtures.mjs';

const
    START   = Date.parse('2026-10-13T12:00:00.000Z'),
    HEAD    = 'a'.repeat(40),
    ADA     = '@neo-opus-ada',
    GPT     = '@neo-gpt',
    at      = minute => START + minute * 60000,
    iso     = minute => new Date(at(minute)).toISOString(),
    opinion = (state, onHead = true) => ({reviewer: GPT, state, onHead}),
    judged  = state => ({opinions: [opinion(state)], reviews: [opinion(state)]}),
    state   = (minute, rows = [{}], overrides = {}) => ({
        observedAt: iso(minute), coverage: 'complete', transitions: [],
        snapshot  : {closed: {}, complete: true, rows: Object.fromEntries(rows.map(overrides => {
            const row = {
                repo     : 'acme/app', number: 7, head: HEAD, ci: 'pending', verdict: null,
                mergeable: 'MERGEABLE', draft: false, owner: {kind: 'seat', seat: ADA},
                requested: [], reviews: [], opinions: [], blockedTargets: [], targetsComplete: true, partial: false, observedAt: iso(minute), ...overrides
            };
            if (row.owner?.kind === 'outside' && !Object.hasOwn(overrides, 'outsideRepair')) {
                row.outsideRepair = completeOutsideRepair(row.head);
            }
            row.key = `${row.repo}#${row.number}`;
            return [row.key, row]
        }))}, ...overrides
    }),
    merged = (minute, overrides = {}) => ({
        id  : `acme/app#7@${HEAD}:merged:open->merged#${iso(minute)}`,
        key : 'acme/app#7', repo: 'acme/app', number: 7, head: HEAD, owner: {kind: 'seat', seat: ADA},
        kind: 'merged', pulse: iso(minute), ...overrides
    });

function journey() {
    let ledger = null;

    return {
        step(minute, rows = [{}], extra = {}, options = {}) {
            const result = planOpenWorkWakes({state: state(minute, rows, extra), ledger, now: at(minute), ...options});
            // Every step crosses the saved-ledger boundary, not an in-memory identity shortcut.
            ledger = JSON.parse(JSON.stringify(result.ledger));
            return result
        },
        ledger: () => ledger
    }
}

test.describe('openWorkWakes — pure holder-action episodes (#761)', () => {
    test('pending → red → green → red yields 0, 1, 1, 1 with different stable task identities', () => {
        const run = journey(), results = ['pending', 'red', 'green', 'red'].map((ci, minute) => run.step(minute, [{ci}]));

        expect(results.map(result => result.wakes.length)).toEqual([0, 1, 1, 1]);
        expect(results.slice(1).map(result => result.wakes[0].kind)).toEqual(['repair-ci', 'route-review', 'repair-ci']);
        expect(new Set(results.slice(1).map(result => result.wakes[0].key)).size).toBe(3);
        expect(run.step(3, [{ci: 'red'}]).wakes).toEqual([]);
        expect(run.step(4, [{ci: 'red'}]).wakes).toEqual([])
    });

    test('a verdict change under the same red head leaves the admitted repair episode unchanged', () => {
        const run = journey();
        run.step(0);
        const first = run.step(1, [{ci: 'red'}]);
        const again = run.step(2, [{ci: 'red', ...judged('CHANGES_REQUESTED')}]);

        expect(first.wakes).toHaveLength(1);
        expect(again.wakes).toEqual([]);
        expect(Object.values(again.ledger.holding)[0]).toEqual(Object.values(first.ledger.holding)[0])
    });

    test('two reviewers wake once each; removed and re-added seats get a new episode alone', () => {
        const run = journey();
        run.step(0);
        const first = run.step(1, [{ci: 'green', requested: [GPT, ADA]}]);

        expect(first.wakes.map(wake => wake.to)).toEqual([GPT, ADA]);
        expect(run.step(2, [{ci: 'green', requested: [GPT, ADA]}]).wakes).toEqual([]);
        expect(run.step(3, [{ci: 'green', requested: [ADA]}]).wakes).toEqual([]);
        const readded = run.step(4, [{ci: 'green', requested: [GPT, ADA]}]);

        expect(readded.wakes.map(wake => wake.to)).toEqual([GPT]);
        expect(readded.wakes[0].key).not.toBe(first.wakes[0].key)
    });

    test('the full head scopes an action even when the seat, kind and first seven characters agree', () => {
        const run = journey(), otherHead = 'a'.repeat(39) + 'b';
        run.step(0);
        const first  = run.step(1, [{ci: 'red'}]).wakes[0];
        const second = run.step(2, [{ci: 'red', head: otherHead}]).wakes[0];

        expect(second.kind).toBe(first.kind);
        expect(first.head).toBe(HEAD);
        expect(second.head).toBe(otherHead);
        expect(first.key).not.toBe(second.key);
        expect(JSON.parse(second.key)).toContain(otherHead)
    });

    test('partial, missing-opinion and stale rows cannot end and restart the same holding', () => {
        const run = journey();
        run.step(0);
        run.step(1, [{ci: 'red'}]);
        const before = run.ledger().holding;

        expect(run.step(2, [{ci: 'pending', partial: true}]).wakes).toEqual([]);
        expect(run.ledger().holding).toEqual(before);
        expect(run.step(3, [{ci: 'pending', opinions: undefined}]).wakes).toEqual([]);
        expect(run.ledger().holding).toEqual(before);
        expect(run.step(10, [{ci: 'pending', observedAt: iso(1)}]).wakes).toEqual([]);
        expect(run.ledger().holding).toEqual(before);
        expect(run.step(11, [{ci: 'red'}]).wakes).toEqual([])
    });

    test('checks that run again on a green head do not ask its reviewer twice, while a request after their review does (#1984)', () => {
        const
            run   = journey(),
            asked = (minute, ci, reviews = []) => run.step(minute, [{ci, requested: [GPT], reviews}]).wakes.map(({kind, to}) => [kind, to]),
            given = [opinion('COMMENTED')];

        run.step(0);
        expect(asked(1, 'green')).toEqual([['review', GPT]]);
        // an edited description starts the description checks again
        expect(asked(2, 'pending')).toEqual([]);
        expect(asked(3, 'green')).toEqual([]);
        // the seat comments and is requested again before those checks end: a new turn
        expect(asked(4, 'pending', given)).toEqual([]);
        expect(asked(5, 'green', given)).toEqual([['review', GPT]])
    });

    test('a merge elsewhere, after which GitHub recomputes mergeability, does not ask for the same rebase twice (#1984)', () => {
        const
            run   = journey(),
            asked = (minute, mergeable, ci = 'green') => run.step(minute, [{ci, mergeable, ...judged('APPROVED')}]).wakes.map(({kind, to}) => [kind, to]);

        run.step(0);
        expect(asked(1, 'CONFLICTING')).toEqual([['rebase', ADA]]);
        expect(asked(2, 'UNKNOWN')).toEqual([]);
        expect(asked(3, 'CONFLICTING')).toEqual([]);
        expect(asked(4, 'CONFLICTING', 'pending')).toEqual([]);
        expect(asked(5, 'CONFLICTING')).toEqual([]);
        // the conflict goes away and a later merge brings one back
        expect(asked(6, 'MERGEABLE')).toEqual([]);
        expect(asked(7, 'CONFLICTING')).toEqual([['rebase', ADA]])
    });

    test('an author hears every result their checks come to on one head, a second failure included (#1984)', () => {
        const run = journey(), heard = ['pending', 'red', 'pending', 'red', 'pending', 'green', 'pending', 'green']
            .map((ci, minute) => run.step(minute, [{ci}]).wakes.map(wake => wake.kind));

        expect(heard).toEqual([[], ['repair-ci'], [], ['repair-ci'], [], ['route-review'], [], ['route-review']])
    });

    // GitHub answers the two fields independently, so a recompute may leave `mergeable` as it was
    for (const mergeable of ['UNKNOWN', 'MERGEABLE']) {
        test(`a merge elsewhere does not ask for a head without CI again, mergeable ${mergeable} meanwhile (#2404)`, () => {
            const
                clean     = {mergeable: 'MERGEABLE', mergeState: 'CLEAN'},
                recompute = {mergeable, mergeState: 'UNKNOWN'},
                run       = journey(),
                asked     = (minute, row) => run.step(minute, [{ci: null, ...row}]).wakes.map(({kind, to}) => [kind, to]);

            run.step(0, [{ci: null, ...recompute}]);
            expect(asked(1, {...clean, draft: true})).toEqual([['route-review', ADA]]);
            expect(asked(2, {...recompute, draft: true})).toEqual([]);
            expect(asked(3, clean)).toEqual([]);
            expect(asked(4, recompute)).toEqual([]);
            expect(asked(5, clean)).toEqual([]);
            // a change request came, and its seat took it back: the author's turn again
            expect(asked(6, {...clean, ...judged('CHANGES_REQUESTED')})).toEqual([['address-changes', ADA]]);
            expect(asked(7, clean)).toEqual([['route-review', ADA]]);
            // the author requests a reviewer, who is asked once as well
            expect(asked(8, {...clean, requested: [GPT]})).toEqual([['review', GPT]]);
            expect(asked(9, {...recompute, requested: [GPT]})).toEqual([]);
            expect(asked(10, {...clean, requested: [GPT]})).toEqual([]);
            expect(asked(11, {...clean, head: 'b'.repeat(40)})).toEqual([['route-review', ADA]])
        })
    }

    test('a row absent from a partial pulse retains its holding, while a complete absence ends it', () => {
        const run = journey();
        run.step(0);
        const first = run.step(1, [{ci: 'red'}]).wakes[0];

        expect(run.step(2, [], {coverage: 'partial'}).wakes).toEqual([]);
        expect(run.step(3, [{ci: 'red'}]).wakes).toEqual([]);
        run.step(4, []);
        const returned = run.step(5, [{ci: 'red'}]).wakes[0];

        expect(returned.key).not.toBe(first.key)
    });

    test('a complete fresh row is eligible inside a globally partial pulse; a partial row is not', () => {
        const run = journey();
        run.step(0);
        expect(run.step(1, [{ci: 'red', partial: true}], {coverage: 'partial'}).wakes).toEqual([]);
        expect(run.step(2, [{ci: 'red'}], {coverage: 'partial'}).wakes.map(wake => wake.kind)).toEqual(['repair-ci'])
    });

    test('expired rows and invalid or future row timestamps cannot wake', () => {
        for (const observedAt of [iso(0), 'invalid', null, iso(71)]) {
            const run = journey();
            run.step(60);
            expect(run.step(70, [{ci: 'red', observedAt}]).wakes).toEqual([])
        }
    });

    test('a stale producer or a failed-read envelope admits nothing and does not advance the handled pulse', () => {
        const run = journey();
        run.step(0);
        const ledger = run.ledger();

        for (const observed of [state(0, [{ci: 'red'}]), state(6, [{ci: 'red'}], {coverage: 'stale'})]) {
            expect(planOpenWorkWakes({state: observed, ledger, now: at(6)})).toEqual({wakes: [], ledger})
        }
    });

    test('an older producer observation cannot roll the ledger back or produce an action', () => {
        const run = journey();
        run.step(2);
        const ledger = run.ledger();

        expect(planOpenWorkWakes({state: state(1, [{ci: 'red'}]), ledger, now: at(2)})).toEqual({wakes: [], ledger})
    });

    test('initial and quiet observations baseline without a later backlog burst', () => {
        const run = journey();
        expect(run.step(0, [{ci: 'red'}]).wakes).toEqual([]);
        expect(run.step(1, [{ci: 'red'}]).wakes).toEqual([]);
        expect(run.step(2, [{ci: 'green'}], {}, {quiet: true}).wakes).toEqual([]);
        expect(run.step(3, [{ci: 'green'}]).wakes).toEqual([]);
        expect(run.step(4, [{ci: 'red'}]).wakes.map(wake => wake.kind)).toEqual(['repair-ci'])
    });

    test('an initial unknown row baselines its first complete action once, without hiding its next action', () => {
        const run = journey();
        run.step(0, [{ci: 'red', partial: true}]);
        expect(run.ledger().baselines).toEqual({'acme/app#7': HEAD});
        expect(run.step(1, [{ci: 'red'}]).wakes).toEqual([]);
        expect(run.ledger().baselines).toEqual({});
        expect(run.step(2, [{ci: 'green'}]).wakes.map(wake => wake.kind)).toEqual(['route-review'])
    });

    test('a quiet unknown row baselines once, while a newly observed active row still wakes', () => {
        const run = journey();
        run.step(0);
        run.step(1, [{number: 8, ci: 'red', partial: true}], {}, {quiet: true});
        expect(run.step(2, [{number: 8, ci: 'red'}]).wakes).toEqual([]);
        run.step(3, [{number: 8, ci: 'red'}, {number: 9, ci: 'red', partial: true}], {coverage: 'partial'});
        expect(run.step(4, [{number: 8, ci: 'red'}, {number: 9, ci: 'red'}]).wakes.map(wake => wake.number)).toEqual([9])
    });

    test('an unknown baseline is bound to its full head, never a later head or another PR', () => {
        const run = journey(), otherHead = 'a'.repeat(39) + 'b';
        run.step(0, [{ci: 'red', partial: true}]);
        const result = run.step(1, [{ci: 'red', head: otherHead}, {number: 8, ci: 'red'}]);

        expect(result.wakes.map(wake => [wake.number, wake.head])).toEqual([[7, otherHead], [8, HEAD]]);
        expect(result.ledger.baselines).toEqual({})
    });

    test('authoritative removal cleans an unknown baseline, while a partial absence preserves it', () => {
        const run = journey();
        run.step(0, [{ci: 'red', partial: true}]);
        run.step(1, [], {coverage: 'partial'});
        expect(run.ledger().baselines).toEqual({'acme/app#7': HEAD});
        run.step(2, []);
        expect(run.ledger().baselines).toEqual({});
        expect(run.step(3, [{ci: 'red'}]).wakes.map(wake => wake.kind)).toEqual(['repair-ci'])
    });

    test('a first complete no-holder observation consumes the unknown baseline before a later red action', () => {
        const run = journey();
        run.step(0, [{partial: true}]);
        expect(run.step(1).wakes).toEqual([]);
        expect(run.ledger().baselines).toEqual({});
        expect(run.step(2, [{ci: 'red'}]).wakes.map(wake => wake.kind)).toEqual(['repair-ci'])
    });

    test('unreachable is retryable on the original episode; an unknown route does not assert unreachable', () => {
        const run = journey();
        run.step(0);
        const skipped = run.step(1, [{ci: 'red'}], {}, {routeOf: () => 'unreachable'});
        const pending = Object.values(skipped.ledger.holding)[0];

        expect(skipped.wakes).toEqual([]);
        expect(pending.status).toBe('pending');
        const recovered = run.step(2, [{ci: 'red'}]);

        expect(recovered.wakes).toEqual([pending.wake]);
        expect(Object.values(recovered.ledger.holding)[0].status).toBe('admitted');
        expect(run.step(3, [{ci: 'red'}]).wakes).toEqual([])
    });

    test('quiet suppresses an already skipped action instead of sending it when the gate reopens', () => {
        const run = journey();
        run.step(0);
        run.step(1, [{ci: 'red'}], {}, {routeOf: () => 'unreachable'});
        run.step(2, [{ci: 'red', partial: true}], {}, {quiet: true});
        expect(run.step(3, [{ci: 'red'}]).wakes).toEqual([])
    });

    test('quiet with stale or invalid producer evidence preserves pending open and merge work unchanged', () => {
        const run = journey(), terminal = merged(1);
        run.step(0, [{number: 7}, {number: 8}]);
        run.step(1, [{number: 8, ci: 'red'}], {transitions: [terminal]}, {routeOf: () => 'unreachable'});
        const ledger = run.ledger();

        expect(Object.values(ledger.holding)[0].status).toBe('pending');
        expect(ledger.pendingMerges[terminal.id]).toBeDefined();
        for (const observed of [
            state(1, [{number: 8, ci: 'red'}]),
            state(7, [{number: 8, ci: 'red'}], {coverage: 'stale'}),
            state(7, [{number: 8, ci: 'red'}], {observedAt: 'invalid'}),
            null
        ]) {
            expect(planOpenWorkWakes({state: observed, ledger, now: at(7), quiet: true}))
                .toEqual({wakes: [], ledger})
        }
    });

    test('operator, rotation and authors without a seat never wake; requested native reviewers still do', () => {
        const run = journey();
        run.step(0, []);
        const rows = [
            {number: 1, ci: 'green', ...judged('APPROVED')},
            {number: 2, ci: 'green', owner: {kind: 'outside', seat: null}},
            {number: 3, ci: 'red', owner: {kind: 'unowned', seat: null}},
            {number: 4, ci: 'green', owner: {kind: 'outside', seat: null}, requested: [GPT, 'login:outside', 'team:acme/core']},
            {number: 5, ci: 'green', owner: {kind: 'unowned', seat: null}, requested: [ADA]}
        ];
        expect(run.step(1, rows).wakes.map(({number, to, kind}) => ({number, to, kind}))).toEqual([
            {number: 4, to: GPT, kind: 'review'}, {number: 5, to: ADA, kind: 'review'}
        ])
    });

    test('a skipped merge keeps its terminal observation when the transition rolls out, then admits once', () => {
        const run = journey(), terminal = merged(1);
        run.step(0);
        const skipped = run.step(1, [], {transitions: [terminal]}, {routeOf: () => 'unreachable'});
        const pending = skipped.ledger.pendingMerges[terminal.id];

        expect(skipped.wakes).toEqual([]);
        expect(pending.episode).toBe(terminal.id);
        expect(pending.kind).toBe('post-merge');
        const recovered = run.step(20, []);

        expect(recovered.wakes).toEqual([pending]);
        expect(recovered.ledger.pendingMerges).toEqual({});
        expect(run.step(20, [], {transitions: [terminal]}).wakes).toEqual([]);
        expect(run.step(21, [], {transitions: [terminal]}).wakes).toEqual([])
    });

    test('a quiet round suppresses skipped merges and initial retained merges never become catch-up wakes', () => {
        const run = journey(), terminal = merged(1);
        expect(run.step(1, [], {transitions: [terminal]}).wakes).toEqual([]);
        expect(run.step(2, [], {transitions: [terminal]}).wakes).toEqual([]);

        const retry = journey();
        retry.step(0);
        retry.step(1, [], {transitions: [terminal]}, {routeOf: () => 'unreachable'});
        retry.step(2, [], {}, {quiet: true});
        expect(retry.step(3, []).wakes).toEqual([])
    });

    test('only newer terminal observations are selected, with their original full identity', () => {
        const run = journey();
        run.step(2, []);
        const terminal = merged(3), result = run.step(3, [], {transitions: [merged(1), terminal, merged(4)]});

        expect(result.wakes).toHaveLength(1);
        expect(result.wakes[0]).toMatchObject({head: HEAD, episode: terminal.id, kind: 'post-merge'});
        expect(JSON.parse(result.wakes[0].key)).toEqual(['acme/app', 7, HEAD, ADA, 'post-merge', terminal.id]);
        expect(result.ledger.pulse).toBe(iso(3))
    });

    test('an older retained close cannot retire the holding of a row observed open again afterwards', () => {
        const run = journey(), closed = merged(1, {kind: 'closed', id: 'closed-at-1'});
        run.step(0);
        expect(run.step(2, [{ci: 'green'}], {transitions: [closed]}).wakes).toHaveLength(1);
        expect(run.step(3, [{ci: 'green'}], {transitions: [closed]}).wakes).toEqual([])
    });

    test('each admitted action has text naming that kind, never the old author-role fallback', () => {
        const cases = [
            [{ci: 'red'}, 'repair-ci', 'CI is red on your head'],
            [{ci: 'pending', ...judged('CHANGES_REQUESTED')}, 'address-changes', 'changes are requested on your head'],
            [{ci: 'red', ...judged('APPROVED'), mergeable: 'CONFLICTING'}, 'rebase', 'your approved head has conflicts to rebase'],
            [{ci: 'green', requested: [GPT]}, 'review', 'your review is due on the current head'],
            [{ci: 'green'}, 'route-review', 'no check holds your head: settle what its reviewers left open, then mark a draft ready and request a reviewer'],
            [{ci: 'green', ...judged('APPROVED'), blockedTargets: ['acme/app#9']}, 'await-prerequisite',
                'your approved head closes an issue that is still blocked, so it waits off the merge']
        ];

        for (const [row, kind, reason] of cases) {
            const run = journey();
            run.step(0);
            expect(run.step(1, [row]).wakes[0]).toMatchObject({kind, reason})
        }

        const run = journey();
        run.step(0);
        expect(run.step(1, [], {transitions: [merged(1)]}).wakes[0].reason).toBe('your pull request was merged')
    });

    test('planning does not mutate producer state or a saved ledger', () => {
        const freeze = value => {
            if (value && typeof value === 'object') {
                Object.values(value).forEach(freeze);
                Object.freeze(value)
            }
            return value
        };
        const initial  = planOpenWorkWakes({state: state(0), ledger: null, now: at(0)}).ledger;
        const observed = freeze(state(1, [{ci: 'red'}])), ledger = freeze(initial);
        const before   = JSON.stringify({observed, ledger});

        expect(planOpenWorkWakes({state: observed, ledger, now: at(1)}).wakes).toHaveLength(1);
        expect(JSON.stringify({observed, ledger})).toBe(before)
    });

    test('outside rotation actions wake one deterministic reachable seat per episode and retry only while all seats are unreachable (#1008)', () => {
        const
            roster  = [ADA, GPT],
            outside = {kind: 'outside', seat: null, login: 'contributor'},
            digest  = kind => createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, kind])).digest().readUInt32BE(0) % roster.length,
            first   = roster[digest('triage-outside')],
            second  = roster[(digest('triage-outside') + 1) % roster.length],
            run     = journey();

        run.step(0, [{owner: outside, ci: 'pending'}], {}, {rotationSeats: roster});

        // All rotation seats unreachable -> stays pending without admitting a wake.
        const blocked = run.step(1, [{owner: outside, ci: 'green'}], {}, {rotationSeats: roster, routeOf: () => 'unreachable'});
        expect(blocked.wakes).toEqual([]);
        expect(Object.values(blocked.ledger.holding)[0].status).toBe('pending');

        // Primary hashed seat unreachable, next seat reachable -> wakes second seat once.
        const admitted = run.step(2, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster,
            routeOf      : seat => seat === first ? 'unreachable' : 'reachable'
        });
        expect(admitted.wakes).toHaveLength(1);
        expect(admitted.wakes[0]).toMatchObject({to: second, role: 'rotation', kind: 'triage-outside'});

        // Primary seat becomes reachable later on the same head -> does NOT wake a second seat for the same episode.
        const later = run.step(3, [{owner: outside, ci: 'green'}], {}, {rotationSeats: roster, routeOf: () => 'reachable'});
        expect(later.wakes).toEqual([]);

        // Action changes to approve-runs on the same head -> new kind episode wakes once.
        const approval = run.step(4, [{owner: outside, ci: 'pending', runApproval: 'action_required'}], {}, {rotationSeats: roster});
        expect(approval.wakes).toHaveLength(1);
        expect(approval.wakes[0]).toMatchObject({to: roster[digest('approve-runs')], role: 'rotation', kind: 'approve-runs'});
    });

    test('the rotation passes a seat over until its plan resets, and the seat still hears the work it holds (#1653)', () => {
        const
            roster  = [ADA, GPT],
            outside = {kind: 'outside', seat: null, login: 'contributor'},
            offset  = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0) % roster.length,
            first   = roster[offset],
            second  = roster[(offset + 1) % roster.length],
            triage  = (minute, exhaustedUntil) => {
                const run = journey();
                run.step(0, [{owner: outside, ci: 'pending'}], {}, {rotationSeats: roster});
                return run.step(minute, [{owner: outside, ci: 'green'}], {}, {rotationSeats: roster, exhaustedUntil})
            };

        // Before the reset the hashed seat passes its pick on; from the reset instant on it is picked again
        expect(triage(1, {[first]: at(10)}).wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: second, role: 'rotation', kind: 'triage-outside'}]);
        expect(triage(10, {[first]: at(10)}).wakes.map(wake => wake.to)).toEqual([first]);

        // Every seat waiting: the slot stays pending, and the first round after a reset picks the hashed seat
        const run = journey(), waiting = {[ADA]: at(10), [GPT]: at(10)};
        run.step(0, [{owner: outside, ci: 'pending'}], {}, {rotationSeats: roster});
        const blocked = run.step(1, [{owner: outside, ci: 'green'}], {}, {rotationSeats: roster, exhaustedUntil: waiting});
        expect(blocked.wakes).toEqual([]);
        expect(Object.values(blocked.ledger.holding)[0].status).toBe('pending');
        expect(run.step(11, [{owner: outside, ci: 'green'}], {}, {rotationSeats: roster, exhaustedUntil: waiting}).wakes.map(wake => wake.to)).toEqual([first]);

        // Work a waiting seat holds still routes through routeOf alone
        const held = journey();
        held.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        expect(held.step(1, [{ci: 'red'}], {}, {rotationSeats: roster, exhaustedUntil: {[ADA]: at(10)}}).wakes.map(({to, role, kind}) => ({to, role, kind})))
            .toEqual([{to: ADA, role: 'author', kind: 'repair-ci'}])
    });

    test('the rotation picks an absent seat last and hands an admitted slot on from one (#1849)', () => {
        const
            roster    = [ADA, GPT, '@neo-gemini'],
            outside   = {kind: 'outside', seat: null, login: 'contributor'},
            hash      = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0),
            first     = roster[hash % roster.length],
            remaining = roster.filter(seat => seat !== first),
            second    = remaining[hash % remaining.length],
            third     = remaining.find(seat => seat !== second),
            fresh     = () => {
                const run = journey();
                run.step(0, [{owner: outside, ci: 'pending'}], {}, {rotationSeats: roster});
                return run
            },
            triage  = (run, minute, absentSeats) => run.step(minute, [{owner: outside, ci: 'green'}], {}, {rotationSeats: roster, absentSeats}),
            slot    = run => Object.values(run.ledger().holding)[0],
            // The round records the plane's receipt on an admitted slot; a spent slot never gets one
            receipt = (run, fields = {}) => Object.assign(slot(run), {messageId: 'MESSAGE:taken', ...fields});

        // An absent hashed seat yields its pick; with every seat absent, routine review holds pending instead of falling back
        expect(triage(fresh(), 1, [first]).wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: second, role: 'rotation', kind: 'triage-outside'}]);
        const allAbsent = fresh();
        expect(triage(allAbsent, 1, roster).wakes, 'routine review waits when every seat is absent (#2576 / ADR 0043 §2.4.2)').toEqual([]);
        expect(slot(allAbsent)).toMatchObject({status: 'pending'});

        // A taken wake whose seat goes absent hands on under the same episode, as a new wake whose submissions count afresh
        const run = fresh(), [admitted] = triage(run, 1, []).wakes;
        expect(admitted.to).toBe(first);
        receipt(run, {attempts: 3});
        expect(triage(run, 2, [first]).wakes.map(({to, kind, episode}) => ({to, kind, episode})))
            .toEqual([{to: second, kind: 'triage-outside', episode: admitted.episode}]);
        expect(slot(run)).toMatchObject({status: 'admitted', handedFrom: [first]});
        expect(slot(run)).not.toHaveProperty('attempts');

        // It never hands back to a seat it woke, whose wake would only repeat its first receipt
        receipt(run);
        expect(triage(run, 3, [second]).wakes.map(wake => wake.to)).toEqual([third]);
        receipt(run);
        expect(triage(run, 4, [third]).wakes).toEqual([]);
        expect(slot(run)).toMatchObject({status: 'admitted', wake: {to: third}, handedFrom: [first, second]});

        // A failed submission may have reached its seat before the answer was lost, so a slot that leaves it counts it as woken
        const lost = fresh();
        triage(lost, 1, []);
        Object.assign(slot(lost), {status: 'pending', attempts: 1});
        expect(triage(lost, 2, [first]).wakes.map(wake => wake.to)).toEqual([second]);
        expect(slot(lost)).toMatchObject({attempts: 1, handedFrom: [first]});
        receipt(lost);
        expect(triage(lost, 3, [second]).wakes.map(wake => wake.to)).toEqual([third]);

        // A spent slot has no receipt: its seat going absent sends nothing, and its count stands
        const spent = fresh();
        triage(spent, 1, []);
        Object.assign(slot(spent), {attempts: 5});
        expect(triage(spent, 2, [first]).wakes).toEqual([]);
        expect(slot(spent)).toMatchObject({status: 'admitted', attempts: 5, wake: {to: first}});

        // With nobody else qualifying, the admitted slot stays and sends nothing
        const stuck = fresh();
        triage(stuck, 1, []);
        receipt(stuck);
        expect(triage(stuck, 2, roster).wakes).toEqual([]);
        expect(slot(stuck)).toMatchObject({status: 'admitted', wake: {to: first}});

        // Work an absent seat holds still routes to it
        const held = journey();
        held.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        expect(held.step(1, [{ci: 'red'}], {}, {rotationSeats: roster, absentSeats: [ADA]}).wakes.map(({to, role, kind}) => ({to, role, kind})))
            .toEqual([{to: ADA, role: 'author', kind: 'repair-ci'}])
    });

    test('the rotation never hands an outside PR to a seat of a lab it names while another seat answers', () => {
        const
            VEGA     = '@neo-opus-vega',
            families = {[ADA]: 'claude', [VEGA]: 'claude', [GPT]: 'gpt'},
            outside  = {kind: 'outside', seat: null, login: 'contributor'},
            named    = {owner: outside, disclosedFamilies: ['claude']},
            offset   = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0) % 3,
            // the plain hash pick lands on a Claude seat and the next one is Claude too, so only the exclusion reaches GPT
            roster   = Object.assign([], {[offset]: ADA, [(offset + 1) % 3]: VEGA, [(offset + 2) % 3]: GPT}),
            triage   = (options, row = named) => {
                const run = journey();
                run.step(0, [{...row, ci: 'pending'}], {}, {rotationSeats: roster});
                return run.step(1, [{...row, ci: 'green'}], {}, {rotationSeats: roster, ...options}).wakes.map(wake => wake.to)
            };

        // The pick passes both Claude seats for the one of another lab, and a seat of unknown family stays eligible
        expect(triage({seatFamilies: families})).toEqual([GPT]);
        expect(triage({seatFamilies: {[ADA]: 'claude', [VEGA]: 'claude'}})).toEqual([GPT]);
        // That seat unreachable: routine review waits with 0 wakes instead of waiving family independence
        expect(triage({seatFamilies: families, routeOf: seat => seat === GPT ? 'unreachable' : 'reachable'}), 'never waive family independence (#2576 / ADR 0043 §2.4.2)').toEqual([]);
        // A PR that names nothing keeps the hashed pick
        expect(triage({seatFamilies: families}, {owner: outside})).toEqual([ADA])
    });

    test('empty or missing seat families withhold ownerless rotation wakes while preserving direct reviewer requests and standing Round-2 re-reviews (#2245)', () => {
        const
            outside   = {kind: 'outside', seat: null, login: 'contributor'},
            approval  = {reviewer: GPT, state: 'APPROVED', onHead: true},
            earlierCr = {reviewer: ADA, state: 'CHANGES_REQUESTED', onHead: false},
            baseRow   = {owner: outside, disclosedFamilies: ['claude'], ci: 'green', mergeable: 'MERGEABLE', reviews: [approval], opinions: [approval]},
            plan      = (seatFamilies, extra = {}, roster = [ADA, GPT]) => {
                const run = journey(), row = {...baseRow, ...extra};
                run.step(0, [{...row, ci: 'pending'}], {}, {rotationSeats: roster});
                return run.step(1, [row], {}, {rotationSeats: roster, seatFamilies}).wakes
            };

        expect(plan(null)).toEqual([]);
        expect(plan({})).toEqual([]);
        expect(plan({[ADA]: 'claude', [GPT]: 'gpt'})).toEqual([]);
        // When every rostered seat is same-lab, routine review holds pending instead of waiving family independence
        expect(plan({[ADA]: 'claude', [GPT]: 'claude'}), 'same-lab roster waits (#2576 / ADR 0043 §2.4.2)').toEqual([]);
        expect(plan({[ADA]: 'claude', [GPT]: 'claude', '@neo-gemini': 'gemini'}, {}, [ADA, GPT, '@neo-gemini'])
            .map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: '@neo-gemini', role: 'rotation', kind: 'review'}]);

        // Same green outside row with empty seatFamilies: explicit GitHub request and standing Round-2 CR still wake the named reviewer directly
        expect(plan({}, {requested: [ADA]}).map(({to, role, kind}) => ({to, role, kind})))
            .toEqual([{to: ADA, role: 'reviewer', kind: 'review'}]);
        expect(plan({}, {reviews: [earlierCr, approval], opinions: [earlierCr, approval]}).map(({to, role, kind}) => ({to, role, kind})))
            .toEqual([{to: ADA, role: 'reviewer', kind: 'review'}])
    });

    test('a rotation action seen on the producer\'s first pulse wakes one seat once, while a seat-held action stays its baseline (#1629)', () => {
        const
            roster   = [ADA, GPT],
            approval = {number: 8, owner: {kind: 'outside', seat: null, login: 'contributor'}, ci: 'pending', runApproval: 'action_required'},
            own      = {number: 9, ci: 'red'},
            run      = journey(),
            first    = run.step(0, [approval, own], {}, {rotationSeats: roster});

        expect(first.wakes.map(({number, role, kind}) => ({number, role, kind}))).toEqual([{number: 8, role: 'rotation', kind: 'approve-runs'}]);
        expect(run.step(1, [approval, own], {}, {rotationSeats: roster}).wakes).toEqual([])
    });

    test('a rotation slot stored as baseline, by a quiet round or by a producer before this rule, wakes one seat once on the next round (#1629)', () => {
        const
            roster   = [ADA, GPT],
            approval = {number: 8, owner: {kind: 'outside', seat: null, login: 'contributor'}, ci: 'pending', runApproval: 'action_required'},
            run      = journey();

        expect(run.step(0, [approval], {}, {rotationSeats: roster, quiet: true}).wakes).toEqual([]);
        expect(Object.values(run.ledger().holding)).toEqual([expect.objectContaining({status: 'baseline'})]);

        const woken = run.step(1, [approval], {}, {rotationSeats: roster}).wakes;

        expect(woken).toEqual([expect.objectContaining({role: 'rotation', kind: 'approve-runs', episode: iso(0)})]);
        expect(run.step(2, [approval], {}, {rotationSeats: roster}).wakes).toEqual([])
    });

    test('outside and bot PR bodies containing Authored by <Seat> cannot hijack seat authorship or bypass bot suppression (#1008)', async () => {
        const
            {normalizePullRequest} = await import('../../../../../../ai/services/fleet/openWorkReducer.mjs'),
            identities             = {
                byLogin: login => ({'neo-opus-ada': ADA, 'neo-gpt': GPT})[login] ?? null,
                byName : name  => ({Ada: ADA, Euclid: GPT})[name] ?? null
            },
            roster     = [ADA, GPT],
            digest     = kind => createHash('sha256').update(JSON.stringify(['acme/app', 19, HEAD, kind])).digest().readUInt32BE(0) % roster.length,
            rawPr      = ({login, typename = 'User', authorAssociation = 'CONTRIBUTOR', rollup = 'SUCCESS'}) => ({
                number                  : 19,
                headRefOid              : HEAD,
                reviewDecision          : 'REVIEW_REQUIRED',
                mergeable               : 'MERGEABLE',
                isDraft                 : false,
                authorAssociation,
                body                    : 'Authored by Ada (Claude Opus 5, Claude Code).',
                author                  : {__typename: typename, login},
                repository              : {nameWithOwner: 'acme/app'},
                reviewRequests          : {pageInfo: {hasNextPage: false}, nodes: []},
                latestReviews           : {pageInfo: {hasNextPage: false}, nodes: []},
                latestOpinionatedReviews: {pageInfo: {hasNextPage: false}, nodes: []},
                commitMessages          : {
                    totalCount: 1,
                    pageInfo  : {hasNextPage: false},
                    nodes     : [{commit: {
                        oid          : HEAD,
                        message      : 'feat: outside contribution',
                        committedDate: '2026-10-13T11:50:00.000Z',
                        authoredDate : '2026-10-13T11:50:00.000Z',
                        parents      : {totalCount: 1, nodes: [{oid: '0'.repeat(40)}]},
                        author       : {user: {__typename: typename, login}},
                        committer    : {user: {__typename: typename, login}}
                    }}]
                },
                commits                 : {nodes: [{commit: {oid: HEAD, statusCheckRollup: {state: rollup}, checkSuites: {pageInfo: {hasPreviousPage: false}, nodes: []}}}]}
            }),
            outsideRow = {
                ...normalizePullRequest(rawPr({login: 'external-contributor', authorAssociation: 'CONTRIBUTOR'}), identities),
                observedAt: iso(1)
            },
            botRow     = {
                ...normalizePullRequest(rawPr({login: 'dependabot[bot]', typename: 'Bot', authorAssociation: 'NONE'}), identities),
                observedAt: iso(2)
            },
            registeredSeatRow = {
                ...normalizePullRequest(rawPr({login: 'neo-opus-ada', typename: 'User', authorAssociation: 'CONTRIBUTOR'}), identities),
                observedAt: iso(3)
            },
            baseline   = planOpenWorkWakes({state: state(0, []), ledger: null, now: at(0), rotationSeats: roster}).ledger;

        expect(outsideRow.owner).toEqual({kind: 'outside', seat: null, login: 'external-contributor'});
        const outsidePlanned = planOpenWorkWakes({
            state        : {observedAt: iso(1), coverage: 'complete', transitions: [], snapshot: {closed: {}, complete: true, rows: {[outsideRow.key]: outsideRow}}},
            ledger       : baseline,
            now          : at(1),
            rotationSeats: roster
        });
        expect(outsidePlanned.wakes).toHaveLength(1);
        expect(outsidePlanned.wakes[0]).toMatchObject({to: roster[digest('triage-outside')], role: 'rotation', kind: 'triage-outside'});
        expect(outsidePlanned.wakes.some(wake => wake.role === 'author')).toBe(false);

        expect(botRow).toMatchObject({bot: true, owner: {kind: 'outside', seat: null, login: 'dependabot[bot]'}});
        const botPlanned = planOpenWorkWakes({
            state        : {observedAt: iso(2), coverage: 'complete', transitions: [], snapshot: {closed: {}, complete: true, rows: {[botRow.key]: botRow}}},
            ledger       : baseline,
            now          : at(2),
            rotationSeats: roster
        });
        expect(botPlanned.wakes).toEqual([]);

        expect(registeredSeatRow.owner).toEqual({kind: 'seat', seat: ADA, login: 'neo-opus-ada'});
        const seatPlanned = planOpenWorkWakes({
            state        : {observedAt: iso(3), coverage: 'complete', transitions: [], snapshot: {closed: {}, complete: true, rows: {[registeredSeatRow.key]: registeredSeatRow}}},
            ledger       : baseline,
            now          : at(3),
            rotationSeats: roster
        });
        expect(seatPlanned.wakes).toHaveLength(1);
        expect(seatPlanned.wakes[0]).toMatchObject({to: ADA, role: 'author', kind: 'route-review'});
    });
});

test.describe('openWorkWakes — outside CI evidence episodes', () => {
    const E1             = '1'.repeat(64), E2 = '2'.repeat(64), roster = [ADA, GPT];
    const evidence       = (key = E1, head = HEAD) => ({head, key, failedChecks: ['unit']});
    const classification = (kind, key = E1, head = HEAD) => ({head, evidenceKey: key, kind,
        maintainer: GPT, receiptUrl: 'https://github.com/acme/app/pull/7#issuecomment-' + (kind === 'content' ? '101' : '102')});
    const red = (extra = {}) => ({owner: {kind: 'outside', seat: null, login: 'contributor'}, ci: 'red',
        reviews: [opinion('COMMENTED')], ciRepairEvidence: evidence(), ...extra});
    const step   = (run, minute, row = red(), options = {}) => run.step(minute, [row], {}, {rotationSeats: roster, ...options});
    const repair = result => result.wakes.filter(wake => wake.kind === 'repair-ci');

    test('actual holder-to-planner routing carries classification evidence and deduplicates unchanged reads', () => {
        const run   = journey();
        const first = repair(step(run, 0));
        expect(first).toEqual([expect.objectContaining({role: 'rotation', ciRepair: {evidenceKey: E1, kind: 'unclassified'}})]);
        expect(repair(step(run, 1))).toEqual([]);
        expect(repair(step(run, 2, red({ciRepairClassification: classification('mechanical')})))).toEqual([]);
        expect(repair(step(run, 3, red(), {routeOf: () => 'unreachable'}))).toEqual([]);
    });

    test('E1 to unknown to E1 keeps its episode, while verified E2 and a new head each wake once', () => {
        const run = journey(), first = repair(step(run, 0))[0];
        expect(repair(step(run, 1, red({ciRepairEvidence: null})))).toEqual([]);
        expect(repair(step(run, 2))).toEqual([]);
        const changed = repair(step(run, 3, red({ciRepairEvidence: evidence(E2)})));
        expect(changed).toEqual([expect.objectContaining({ciRepair: {evidenceKey: E2, kind: 'unclassified'}})]);
        expect(changed[0].key).not.toBe(first.key);
        expect(repair(step(run, 4, red({ciRepairEvidence: evidence(E2)})))).toEqual([]);
        const head = 'b'.repeat(40);
        expect(repair(step(run, 5, red({head, ciRepairEvidence: evidence(E2, head)}))))
            .toEqual([expect.objectContaining({head})]);
    });

    test('unknown evidence wakes once, then a first verified key begins one actionable episode', () => {
        const run = journey();
        expect(repair(step(run, 0, red({ciRepairEvidence: null}))))
            .toEqual([expect.objectContaining({ciRepair: {evidenceKey: null, kind: 'unclassified'}})]);
        expect(repair(step(run, 1, red({ciRepairEvidence: null})))).toEqual([]);
        expect(repair(step(run, 2))).toHaveLength(1);
        expect(repair(step(run, 3))).toEqual([]);
    });

    test('a comment-only witness prevents re-triage across unread evidence and revalidates a changed key', () => {
        const source = {provider: 'github', apiBase: 'https://api.github.com', repo: 'acme/app', prId: 'PR_7', number: 7};
        const touch  = {head: HEAD, commentId: 'COMMENT_101', maintainer: GPT,
            receiptUrl: 'https://github.com/acme/app/pull/7#issuecomment-101', source,
            author    : {id: 'USER_GPT', kind: 'User', login: 'neo-gpt'}};
        const current = red({reviews: [], ciRepairRead: {head: HEAD, source, touch},
            ciRepairClassification: classification('mechanical')});
        const run = journey();
        expect(step(run, 0, current).wakes).toEqual([expect.objectContaining({kind: 'repair-ci'})]);
        expect(step(run, 1, {...current, ciRepairEvidence: null}).wakes).toEqual([]);
        expect(step(run, 2, current).wakes).toEqual([]);
        expect(step(run, 3, {...current, ciRepairEvidence: evidence(E2)}).wakes)
            .toEqual([expect.objectContaining({kind: 'repair-ci', ciRepair: {evidenceKey: E2, kind: 'unclassified'}})]);
        expect(step(run, 4, {...current, ciRepairEvidence: evidence(E2), ciRepairClassification: null}).wakes).toEqual([]);
        expect(step(run, 5, {...current, ci: 'green'}).wakes)
            .toEqual([expect.objectContaining({kind: 'triage-outside', role: 'rotation'})]);
    });

    test('a pending route keeps its last verified key across an unknown payload without minting another episode', () => {
        const run = journey();
        expect(repair(step(run, 0, red(), {routeOf: () => 'unreachable'}))).toEqual([]);
        const first = repair(step(run, 1, red({ciRepairEvidence: null})));
        expect(first).toEqual([expect.objectContaining({ciRepair: {evidenceKey: null, kind: 'unclassified'}})]);
        expect(Object.values(run.ledger().holding)[0].ciRepairEvidenceKey).toBe(E1);
        expect(repair(step(run, 2))).toEqual([]);
    });

    test('content handback survives unknown gaps and a positive mechanical reversal on the same evidence renews once', () => {
        const run     = journey(), first = repair(step(run, 0))[0];
        const content = red({ciRepairClassification: classification('content')});
        expect(step(run, 1, content).wakes).toEqual([]);
        expect(repair(step(run, 2, {...content, ciRepairEvidence: null}))).toEqual([]);
        expect(step(run, 3, content).wakes).toEqual([]);
        const mechanical = red({ciRepairClassification: classification('mechanical')});
        const renewed    = repair(step(run, 4, mechanical));
        expect(renewed).toEqual([expect.objectContaining({ciRepair: {evidenceKey: E1, kind: 'mechanical'}})]);
        expect(renewed[0].key).not.toBe(first.key);
        expect(repair(step(run, 5, mechanical))).toEqual([]);
        expect(repair(step(run, 6, {...mechanical, ciRepairEvidence: null}))).toEqual([]);
        expect(repair(step(run, 7, mechanical))).toEqual([]);
    });

    test('partial red revalidates changed verified evidence without waiting for review coverage', () => {
        const run = journey(); step(run, 0);
        expect(repair(step(run, 1, red({partial: true, ciRepairEvidence: evidence(E2)}))))
            .toEqual([expect.objectContaining({ciRepair: {evidenceKey: E2, kind: 'unclassified', incompleteReads: ['legacy-coverage']}})]);
        expect(repair(step(run, 2, red({ciRepairEvidence: evidence(E2)})))).toEqual([]);
    });

    test('partial outside CI investigation carries named missing reads without diagnostic-only episodes', () => {
        const run   = journey(), incompleteReads = Object.freeze(['comments', 'reviews']);
        const row   = red({partial: true, opinions: undefined, ciRepairEvidence: null, ciRepairIncompleteReads: incompleteReads});
        const first = repair(step(run, 0, row));
        expect(first).toEqual([expect.objectContaining({role: 'rotation', ciRepair: {
            evidenceKey: null, kind: 'unclassified', incompleteReads: ['comments', 'reviews']
        }})]);
        expect(first[0].ciRepair.incompleteReads).not.toBe(incompleteReads);
        expect(step(run, 1, {...row, ciRepairIncompleteReads: ['review-requests']}).wakes).toEqual([]);
    });

    test('partial content handback consumes a carried current decision without another investigation', () => {
        const run = journey(); step(run, 0);
        const row = red({partial: true, opinions: undefined, ciRepairIncompleteReads: ['reviews'],
            ciRepairClassification: classification('content')});
        expect(step(run, 1, row).wakes).toEqual([]);
        expect(Object.values(run.ledger().holding)[0].ciRepairDisposition).toBe('content');
        expect(step(run, 2, row).wakes).toEqual([]);
    });

    test('partial native review packets retire unsent investigation while incomplete green cannot rebase or review', () => {
        const run = journey();
        step(run, 0, red(), {routeOf: () => 'unreachable'});
        expect(step(run, 1, red({partial: true, reviews: undefined, opinions: [opinion('CHANGES_REQUESTED')],
            ciRepairIncompleteReads: ['reviews']})).wakes).toEqual([]);
        expect(Object.values(run.ledger().holding).filter(({wake}) => wake.kind === 'repair-ci')).toEqual([]);
        expect(step(run, 2, red({ci: 'green', partial: true, ...judged('APPROVED'), requested: [GPT],
            mergeable: 'CONFLICTING'})).wakes).toEqual([]);
    });

    test('partial investigation waits in the existing empty or unreachable rotation and recovers once', () => {
        const run = journey(), row = red({partial: true, opinions: undefined, ciRepairEvidence: null});
        expect(step(run, 0, row, {rotationSeats: []}).wakes).toEqual([]);
        expect(Object.values(run.ledger().holding)).toEqual([expect.objectContaining({status: 'pending'})]);
        expect(step(run, 1, row, {routeOf: () => 'unreachable'}).wakes).toEqual([]);
        expect(step(run, 2, row).wakes).toEqual([expect.objectContaining({role: 'rotation', episode: iso(0),
            ciRepair: {evidenceKey: null, kind: 'unclassified', incompleteReads: ['legacy-coverage']}})]);
        expect(step(run, 3, row).wakes).toEqual([]);
    });

    test('legacy admitted slots adopt a verified key without a duplicate wake and native repairs ignore these fields', () => {
        const run   = journey(); step(run, 0);
        const entry = Object.values(run.ledger().holding)[0];
        delete entry.wake.ciRepair; delete entry.ciRepairEvidenceKey; delete entry.ciRepairDisposition;
        expect(repair(step(run, 1))).toEqual([]);
        expect(Object.values(run.ledger().holding)[0].ciRepairEvidenceKey).toBe(E1);
        expect(repair(step(run, 2, red({ciRepairEvidence: evidence(E2)})))).toHaveLength(1);
        const native = journey(); native.step(0);
        const first  = native.step(1, [{ci: 'red', ciRepairEvidence: evidence()}]);
        expect(first.wakes[0]).not.toHaveProperty('ciRepair');
        expect(native.step(2, [{ci: 'red', ciRepairEvidence: evidence(E2)}]).wakes).toEqual([]);
    });

    test('a standing native on-head author packet suppresses classification, and approved outside rebase reaches rotation', () => {
        const run = journey();
        expect(step(run, 0, red({...judged('CHANGES_REQUESTED'), ciRepairClassification: classification('mechanical')})).wakes).toEqual([]);
        expect(step(run, 1, red({...judged('APPROVED'), mergeable: 'CONFLICTING'})).wakes)
            .toEqual([expect.objectContaining({role: 'rotation', kind: 'rebase'})]);
    });
});

test.describe('wakeGateOf — elapsed coverage and issuer quota evidence (#761)', () => {
    const
        completeSeat = (seat = ADA) => ({
            seat, benched: false, outcome: 'complete',
            authored: {complete: true, rows: 0}, held: {complete: true, rows: 0},
            terminal: {required: true, complete: true, rows: 0}
        }),
        pulse = (minute, {phase = 0, issuers = [{viewerId: 'U_ADA', limit: 1000, cost: 3, calls: 3}]} = {}) => ({
            telemetryVersion: 1, at: iso(minute), finishedAt: new Date(at(minute) + 1000).toISOString(), intervalMs: 4 * 60000,
            seats           : [completeSeat()],
            outside         : {complete: true, rows: 0},
            quota           : issuers.map(issuer => ({
                apiBase  : 'https://api.github.com', viewerId: issuer.viewerId,
                resetAt  : iso(Math.floor((minute - phase) / 60) * 60 + phase + 60),
                limit    : issuer.limit, cost: issuer.cost, calls: issuer.calls, failed: 0, unknown: false,
                firstAt  : new Date(at(minute) + 200).toISOString(), lastAt: new Date(at(minute) + 800).toISOString(),
                remaining: issuer.limit, ...issuer
            }))
        }),
        history = ({start = 0, end = 1440, phase = 0, issuers} = {}) => {
            const pulses = [];
            for (let minute = start; minute <= end; minute += 4) pulses.push(pulse(minute, {phase, issuers}));
            if (pulses.at(-1)?.at !== iso(end)) pulses.push(pulse(end, {phase, issuers}));
            return {observedAt: pulses.at(-1).at, coverage: 'complete', readers: {'neo-opus-ada': {}}, pulses}
        },
        gate = observed => wakeGateOf(observed, {now: Date.parse(observed.pulses.at(-1).finishedAt) + 1000});

    const snapshotHash = createHash('sha256').update(OPEN_WORK_SNAPSHOT).digest('hex'),
        outsideHash    = createHash('sha256').update(OPEN_WORK_OUTSIDE_SNAPSHOT).digest('hex'),
        terminalHash   = createHash('sha256').update(OPEN_WORK_TERMINAL).digest('hex'),
        classified     = (quota, overrides = {}) => ({...quota, queryHash: snapshotHash, reported: true,
            maxMeasuredCost: quota.cost, zeroCostFailedCalls: 0, firstAttemptAt: quota.firstAt,
            firstOrdinal   : 1, lastOrdinal: quota.calls, ...overrides});

    test('operational accounting keeps measured, estimated and unattributed ledgers separate', () => {
        const observed = history();
        for (const index of [100, 101, 102]) {
            const item = observed.pulses[index], original = item.quota[0];
            item.seats[0] = {seat: ADA, benched: false, outcome: 'failed', authored: {complete: false, rows: 0}, held: null,
                terminal: {required: true, complete: false, rows: 0}};
            item.costUnknown = true;
            item.quota = [classified({...original, viewerId: null, resetAt: null, limit: null, remaining: null,
                cost: 0, calls: 1, failed: 1, unknown: true}, {reported: false, maxMeasuredCost: null})];
        }
        observed.pulses.splice(20, 11);
        const result = gate(observed);
        expect(result).toMatchObject({holds: true, certification: {version: 1, policy: 'open-work-operational-estimate-v1'}});
        const bucket = result.certification.buckets.find(item => item.resetAt === iso(420));
        expect(bucket).toMatchObject({measured: 36, estimated: 0, unattributed: 15, unattributedCalls: 3, decision: 'operational-estimate'});
        expect(result.certification.estimates).toContainEqual(expect.objectContaining({queryHash: snapshotHash, formulaCost: 5, reservePerCall: 5}));
        observed.pulses.at(-1).seats[0].outcome = 'failed';
        expect(gate(observed).holds).toBe(false);
    });

    test('an unmeasured outside read reserves six points independently of the lean seat query', () => {
        const observed = history(), item = observed.pulses[100], base = item.quota[0];
        item.quota = [classified(base), classified({...base, cost: 0, calls: 1, failed: 1, unknown: true},
            {queryHash: outsideHash, reported: false, maxMeasuredCost: null, firstOrdinal: 4, lastOrdinal: 4})];
        item.costUnknown = true;
        const result = gate(observed);
        expect(result.holds).toBe(true);
        expect(result.certification.buckets.find(row => row.resetAt === base.resetAt)).toMatchObject({estimated: 6, estimatedCalls: 1});
        expect(result.certification.estimates).toContainEqual(expect.objectContaining({queryHash: outsideHash, formulaCost: 6, reservePerCall: 6}));
        expect(result.certification.estimates).toContainEqual(expect.objectContaining({queryHash: snapshotHash, formulaCost: 5}));
    });

    test('query-specific reserves use formula and measured maximum, with no positive-cost double charge', () => {
        const observed = history(), item = observed.pulses[100], base = item.quota[0];
        item.quota = [
            classified({...base, cost: 30}, {maxMeasuredCost: 11}),
            classified({...base, cost: 0, calls: 1, failed: 1, unknown: true}, {reported: false, maxMeasuredCost: null, firstOrdinal: 4, lastOrdinal: 4}),
            classified({...base, cost: 0, calls: 1, failed: 1, unknown: true}, {queryHash: terminalHash, reported: false, maxMeasuredCost: null, firstOrdinal: 5, lastOrdinal: 5}),
            classified({...base, cost: 5, calls: 1, failed: 1}, {firstOrdinal: 6, lastOrdinal: 6}),
            classified({...base, cost: 0, calls: 1, failed: 1}, {zeroCostFailedCalls: 1, firstOrdinal: 7, lastOrdinal: 7})
        ];
        item.costUnknown = true;
        const result = gate(observed), bucket = result.certification?.buckets.find(row => row.resetAt === base.resetAt);
        expect(result.holds).toBe(true);
        expect(bucket).toMatchObject({measured: 77, estimated: 23, estimatedCalls: 3, unattributed: 0});
        expect(result.certification.estimates).toContainEqual(expect.objectContaining({queryHash: terminalHash, formulaCost: 1, reservePerCall: 1}));
        item.quota[1].queryHash = 'f'.repeat(64);
        expect(gate(observed)).toMatchObject({holds: false, reason: expect.stringContaining('query')});
    });

    test('retained failed seat and outside calls from the previous release both count toward certification', () => {
        const
            previous = [
                {queryHash: '6a18aaaed1fdcc22664ffb3c9a3a120b43b6a30bfda405c007cf42a606be6571', formulaCost: 5},
                {queryHash: 'd28f0a5affe711c3cdb1e29f8d4b4ea67fceba8591e633c71f732025fa904743', formulaCost: 6}
            ],
            observed = history(), item = observed.pulses[100], base = item.quota[0];

        item.quota = [
            classified(base),
            ...previous.map(({queryHash}, index) => classified({...base, cost: 0, calls: 1, failed: 1, unknown: true},
                {queryHash, reported: false, maxMeasuredCost: null, firstOrdinal: 4 + index, lastOrdinal: 4 + index}))
        ];
        item.costUnknown = true;
        const result = gate(observed);
        expect(result).toMatchObject({holds: true});
        expect(result.certification.buckets.find(row => row.resetAt === base.resetAt)).toMatchObject({estimated: 11, estimatedCalls: 2});
        expect(OPEN_WORK_QUERY_COSTS).toEqual(expect.arrayContaining(previous));
        item.quota[1].queryHash = 'f'.repeat(64);
        expect(gate(observed)).toMatchObject({holds: false, reason: expect.stringContaining('query')})
    });

    test('unattributed failures charge all intersecting endpoint windows and stay pending without one', () => {
        const observed = history(), item = observed.pulses[15], base = item.quota[0];
        item.at = iso(59); item.finishedAt = iso(61);
        item.quota = [classified({...base, viewerId: null, resetAt: null, limit: null, remaining: null,
            cost: 7, calls: 1, failed: 1, unknown: true, firstAt: iso(61), lastAt: iso(61)},
            {firstAttemptAt: iso(59), firstOrdinal: 1, lastOrdinal: 1})];
        item.seats[0] = {seat: ADA, benched: false, outcome: 'failed', authored: {complete: false, rows: 0}, held: null,
            terminal: {required: true, complete: false, rows: 0}};
        const result = gate(observed);
        expect(result.holds).toBe(true);
        for (const resetAt of [iso(60), iso(120)]) {
            expect(result.certification.buckets.find(row => row.resetAt === resetAt)).toMatchObject({unattributed: 7, unattributedCalls: 1});
        }
        item.quota[0].apiBase = 'https://unknown.example/api';
        expect(gate(observed)).toMatchObject({holds: false, reason: expect.stringContaining('unattributed')});
        item.quota[0].apiBase = null;
        expect(gate(observed).holds).toBe(false);
    });

    test('only a later successful same-window account total may override every charged attempt', () => {
        const observed = history(), failed = observed.pulses[10], original = failed.quota[0];
        failed.costUnknown = true;
        failed.quota = [classified({...original, cost: 0, calls: 100, failed: 100, unknown: true},
            {reported: false, maxMeasuredCost: null})];
        // With no measured account total after all attempts, 500 reserved points exceed the share.
        expect(gate(observed).holds).toBe(false);
        const earlier = observed.pulses[5];
        earlier.quota[0] = classified({...earlier.quota[0], remaining: 950});
        expect(gate(observed).holds).toBe(false);
        const later = observed.pulses[14];
        later.quota[0] = classified({...later.quota[0], remaining: 920});
        let result = gate(observed), bucket = result.certification?.buckets.find(row => row.resetAt === iso(60));
        expect(result.holds).toBe(true);
        expect(bucket).toMatchObject({estimated: 500, decision: 'reported-user-total', userTotal: {used: 80, remaining: 920}});
        // Same-millisecond failure after that successful response defeats its claimed coverage.
        later.costUnknown = true;
        later.quota.push(classified({...later.quota[0], cost: 0, calls: 1, failed: 1, unknown: true},
            {reported: false, maxMeasuredCost: null, firstOrdinal: 4, lastOrdinal: 4}));
        expect(gate(observed).holds).toBe(false);
    });

    test('exactly 24 elapsed hours with complete zero-row reads and full quota prefixes holds', () => {
        expect(gate(history())).toMatchObject({holds: true, reason: null});
        const partial = history();
        partial.coverage = 'partial';
        partial.pulses[100].coverage = 'partial';
        expect(gate(partial)).toMatchObject({holds: true, reason: null})
    });

    test('1,440 burst observations are not an elapsed day', () => {
        const observed = history();
        observed.pulses = Array.from({length: 1440}, (_, index) => pulse(index / 60));
        observed.observedAt = observed.pulses.at(-1).at;
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('24 elapsed hours')})
    });

    test('a cutoff through a quota window requires its prefix, and charges before the cutoff count', () => {
        expect(gate(history({phase: 30}))).toEqual({holds: false, reason: expect.stringContaining('prefix')});
        const prefixed = history({start: -32, phase: 30});
        expect(gate(prefixed).holds).toBe(true);
        prefixed.pulses.find(item => item.at === iso(-28)).quota[0].cost = 250;
        expect(gate(prefixed)).toEqual({holds: false, reason: expect.stringContaining('20%')})
    });

    test('separate issuers get their own measured limits; one shared issuer must fit the combined cost', () => {
        const distinct = history({issuers: [
            {viewerId: 'U_ADA', limit: 1000, cost: 13, calls: 3},
            {viewerId: 'U_GPT', limit: 1000, cost: 13, calls: 3}
        ]});
        expect(gate(distinct).holds).toBe(true);

        const shared = history({issuers: [{viewerId: 'U_SHARED', limit: 1000, cost: 26, calls: 6}]});
        expect(gate(shared)).toEqual({holds: false, reason: expect.stringContaining('20%')});

        for (const item of distinct.pulses) item.quota[1].limit = item.quota[1].remaining = 900;
        expect(gate(distinct)).toEqual({holds: false, reason: expect.stringContaining('20%')})
    });

    test('issuer identity includes the API endpoint, and PAT changes cannot split the same viewer quota', () => {
        const observed = history({issuers: [
            {viewerId: 'U_SAME', limit: 1000, cost: 13, calls: 3},
            {viewerId: 'U_SAME', apiBase: 'https://forge.example/api/v3', limit: 1000, cost: 13, calls: 3}
        ]});
        expect(gate(observed).holds).toBe(true);
        for (const item of observed.pulses) item.quota[1].apiBase = 'https://api.github.com/';
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('20%')})
    });

    test('exactly 20% of the measured limit is allowed, while the next point refuses', () => {
        const observed = history();
        // The first full reset window has fifteen three-point receipts.
        observed.pulses[0].quota[0].cost = 158;
        expect(gate(observed).holds).toBe(true);
        observed.pulses[0].quota[0].cost++;
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('20%')})
    });

    test('conflicting limits for the same issuer reset window are refused', () => {
        const observed = history();
        observed.pulses[2].quota[0].limit = observed.pulses[2].quota[0].remaining = 2000;
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('conflicting measured limits')})
    });

    test('a reset during one pulse retains each query cost in its observed reset window', () => {
        const observed = history(), crossing = observed.pulses[15], boundary = at(60);
        crossing.at = new Date(boundary - 1000).toISOString();
        crossing.finishedAt = new Date(boundary + 1000).toISOString();
        crossing.quota = [
            {...crossing.quota[0], calls: 2, cost: 2, resetAt: iso(60),
                firstAt: new Date(boundary - 900).toISOString(), lastAt: new Date(boundary - 100).toISOString()},
            {...crossing.quota[0], calls: 1, cost: 1, resetAt: iso(120),
                firstAt: new Date(boundary + 100).toISOString(), lastAt: new Date(boundary + 900).toISOString()}
        ];
        expect(gate(observed).holds).toBe(true);
        crossing.quota[0].cost = 201;
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('20%')})
    });

    test('a delayed response keeps its known cost in the returned issuer window after that window resets', () => {
        const observed = history(), delayed = observed.pulses[15].quota[0];
        // This response arrived just after minute 60, but the issuer charged the ending window.
        delayed.resetAt = iso(60);
        expect(gate(observed).holds).toBe(true);
        // 45 prior points + 158 is over budget. Reassigning it by client receipt time would
        // incorrectly combine it with the next window's 42 points and pass at exactly 200.
        delayed.cost = 158;
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('20%')})
    });

    test('an old-window receipt inside the day is budgeted even when its issuer window ended before the cutoff', () => {
        const observed = history({start: -64});
        observed.pulses.find(item => item.at === iso(-60)).quota[0].resetAt = iso(-1);
        const delayed = observed.pulses.find(item => item.at === iso(4)).quota[0];
        delayed.resetAt = iso(-1);
        expect(gate(observed).holds).toBe(true);
        delayed.cost = 198; // plus the three retained prefix points is over the 200-point share
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('20%')});

        const missingPrefix = history({start: -60});
        missingPrefix.pulses.find(item => item.at === iso(4)).quota[0].resetAt = iso(-1);
        expect(gate(missingPrefix)).toEqual({holds: false, reason: expect.stringContaining('prefix')})
    });

    test('missing or unknown cost is never a free query; remaining is not a cost substitute', () => {
        const corruptions = [
            quota => delete quota.cost,
            quota => quota.cost = NaN,
            quota => quota.cost = -1,
            quota => quota.limit = undefined,
            quota => quota.viewerId = null,
            quota => quota.apiBase = 'not an endpoint',
            quota => quota.unknown = true,
            quota => quota.calls = 0
        ];
        for (const corrupt of corruptions) {
            const observed = history();
            corrupt(observed.pulses[100].quota[0]);
            expect(gate(observed).holds).toBe(false)
        }

        const noRemaining = history();
        for (const item of noRemaining.pulses) delete item.quota[0].remaining;
        expect(gate(noRemaining).holds).toBe(true);
        const unattributed = history();
        unattributed.pulses[100].costUnknown = true;
        expect(gate(unattributed).holds).toBe(false);
        const phantom = history();
        phantom.pulses[100].quota = [];
        expect(gate(phantom)).toEqual({holds: false, reason: expect.stringContaining('no complete attributed')})
    });

    test('known failed-call charges count even when their owner is benched', () => {
        const observed = history(), item = observed.pulses[100];
        item.seats.push({seat: GPT, benched: true, outcome: 'failed', authored: null, held: null, terminal: null});
        item.quota[0].calls += 1;
        item.quota[0].failed = 1;
        item.quota[0].cost += 10;
        expect(gate(observed).holds).toBe(true);
        item.quota[0].cost += 201;
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('20%')})
    });

    test('every current participating seat owes latest complete reads, including terminal catch-up', () => {
        const variants = [
            seat => seat.outcome = 'failed',
            seat => seat.outcome = 'credential-unread',
            seat => seat.authored.complete = false,
            seat => seat.held.complete = false,
            seat => seat.terminal.complete = false,
            seat => seat.terminal = null
        ];
        for (const mutate of variants) {
            const observed = history();
            mutate(observed.pulses.at(-1).seats[0]);
            expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('owed read')})
        }
    });

    test('a roster join owes current complete reads, not a new 24-hour enrollment wait', () => {
        const observed = history();
        observed.readers['neo-gpt'] = {};
        for (const item of observed.pulses.slice(300)) {
            item.seats.push(completeSeat(GPT));
            item.quota[0].calls += 3;
            item.quota[0].cost += 3
        }
        expect(gate(observed).holds).toBe(true);
        observed.pulses.at(-1).seats.pop();
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('current producer readers')})
    });

    test('new unread seats and duplicate or malformed seat receipts cannot disappear behind an old reader map', () => {
        const observed = history();
        observed.pulses.at(-1).seats.push({seat: GPT, benched: false, outcome: 'credential-unread', authored: null, held: null, terminal: null});
        expect(gate(observed).holds).toBe(false);
        const repeated = history();
        repeated.pulses[100].seats.push({...repeated.pulses[100].seats[0]});
        expect(gate(repeated).holds).toBe(false);
        const malformed = history();
        malformed.pulses[100].seats[0].authored.rows = undefined;
        expect(gate(malformed).holds).toBe(false)
    });

    test('producer gaps owe no reads or costs, including gaps within the retained quota prefix', () => {
        const observed = history();
        observed.pulses.splice(100, 11);
        expect(gate(observed)).toMatchObject({holds: true, reason: null});
        const prefixed = history({start: -32, phase: 30});
        prefixed.pulses = prefixed.pulses.filter(item => item.at === iso(-32) || Date.parse(item.at) >= at(0));
        expect(gate(prefixed)).toMatchObject({holds: true, reason: null})
    });

    test('known-cost failed history and transient unread seats certify after successful current reads', () => {
        const observed = history();
        for (const index of [100, 101, 102]) {
            const item = observed.pulses[index];
            item.seats[0] = {seat: ADA, benched: false, outcome: 'failed', authored: {complete: false, rows: 0},
                held: null, terminal: {required: true, complete: false, rows: 0}};
            item.quota[0].calls = item.quota[0].failed = 1;
            item.quota[0].cost = 2;
        }
        const unread = observed.pulses[150];
        unread.seats[0] = {seat: ADA, benched: false, outcome: 'credential-unread', authored: null, held: null, terminal: null};
        unread.quota = [];
        observed.pulses.splice(20, 11);
        expect(gate(observed)).toMatchObject({holds: true, reason: null});
        observed.pulses.find(item => item.at === iso(400)).quota[0].cost = 201;
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('20%')})
    });

    test('a current seat whose reads never succeed cannot certify', () => {
        const observed = history();
        for (const item of observed.pulses) {
            item.seats[0] = {seat: ADA, benched: false, outcome: 'failed', authored: {complete: false, rows: 0},
                held: null, terminal: {required: true, complete: false, rows: 0}};
            item.quota[0].calls = item.quota[0].failed = 1;
        }
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('owed read')})
    });

    test('a removed seat owes no current read but its historical issuer charges still count', () => {
        const observed = history();
        for (const item of observed.pulses.slice(0, -1)) {
            item.seats.push({seat: GPT, benched: false, outcome: 'failed', authored: {complete: false, rows: 0},
                held: null, terminal: {required: true, complete: false, rows: 0}});
            item.quota.push({...item.quota[0], viewerId: 'U_REMOVED', calls: 1, failed: 1, cost: 2});
        }
        expect(gate(observed)).toMatchObject({holds: true, reason: null});
        observed.pulses[0].quota[1].cost = 201;
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('20%')})
    });

    test('version-one receipts need an elapsed day after legacy telemetry, not a legacy sample count', () => {
        const observed = history();
        delete observed.pulses[10].telemetryVersion;
        expect(gate(observed)).toEqual({holds: false, reason: expect.stringContaining('24 elapsed hours')})
    });

    test('stale, future, malformed, unordered and mismatched observations fail closed', () => {
        const variants = [
            observed => observed.coverage = 'stale',
            observed => observed.observedAt = iso(1441),
            observed => observed.pulses[10].finishedAt = iso(2000),
            observed => observed.pulses[10].at = observed.pulses[9].at,
            observed => observed.pulses[10].intervalMs = 0,
            observed => observed.pulses[10].at = at(40),
            observed => observed.pulses[10].quota[0].firstAt = at(40),
            observed => observed.pulses[10].quota[0].resetAt = 'invalid',
            observed => observed.pulses[10].quota[0].firstAt = iso(0),
            observed => observed.pulses[10].quota[0].lastAt = iso(2000)
        ];
        for (const mutate of variants) {
            const observed = history();
            mutate(observed);
            expect(wakeGateOf(observed, {now: at(1440) + 2000}).holds).toBe(false)
        }
        const missingOutside = history();
        delete missingOutside.pulses.at(-1).outside;
        expect(gate(missingOutside)).toEqual({holds: false, reason: 'the outside pull-request read is missing or incomplete'});
        const incompleteOutside = history();
        incompleteOutside.pulses.at(-1).outside = {complete: false, rows: 1};
        expect(gate(incompleteOutside)).toEqual({holds: false, reason: 'the outside pull-request read is missing or incomplete'});
        expect(wakeGateOf(history(), {now: at(1446)}).holds).toBe(false)
    });
});

test.describe('openWorkWakes — a merge wakes the seats whose tickets it unblocked (#1619)', () => {
    const
        ISSUE    = 'acme/app#9',
        resolved = (minute, issues) => merged(minute, {unblock: {at: iso(minute), issues}}),
        kinds    = result => result.wakes.map(wake => [wake.kind, wake.to]);

    test('a merge that closed the last open blocker of an assigned issue plans one unblocked wake to the assignee seat', () => {
        const run = journey(), terminal = resolved(1, [{issue: ISSUE, seats: [GPT]}]);
        run.step(0);
        const result = run.step(1, [], {transitions: [terminal]}), wake = result.wakes.find(item => item.kind === 'unblocked');

        expect(kinds(result)).toEqual([['post-merge', ADA], ['unblocked', GPT]]);
        expect(wake).toMatchObject({to: GPT, role: 'assignee', pr: 'acme/app#7', unblocks: ISSUE, episode: `${terminal.id}|${ISSUE}`});
        expect(JSON.parse(wake.key)).toEqual(['acme/app', 7, HEAD, GPT, 'unblocked', `${terminal.id}|${ISSUE}`])
    });

    test('a merge that unblocked nothing, or an issue with no seat among its assignees, plans no unblocked wake', () => {
        const run = journey();
        run.step(0);
        expect(kinds(run.step(1, [], {transitions: [resolved(1, [])]}))).toEqual([['post-merge', ADA]]);
        expect(kinds(run.step(2, [], {transitions: [resolved(2, [{issue: ISSUE, seats: ['login:outsider', null]}])]}))).toEqual([['post-merge', ADA]])
    });

    test('re-observing the same merge plans nothing new, and a read resolved on a later pulse wakes once', () => {
        const run = journey(), unread = merged(1), late = {...unread, unblock: {at: iso(3), issues: [{issue: ISSUE, seats: [GPT]}]}};
        run.step(0);
        expect(kinds(run.step(1, [], {transitions: [unread]}))).toEqual([['post-merge', ADA]]);
        expect(run.step(2, [], {transitions: [{...unread, unblock: {failures: 1}}]}).wakes).toEqual([]);
        expect(kinds(run.step(3, [], {transitions: [late]}))).toEqual([['unblocked', GPT]]);
        expect(run.step(4, [], {transitions: [late]}).wakes).toEqual([]);
        expect(run.step(5, [], {transitions: [late]}).wakes).toEqual([])
    });

    test('an unreachable assignee keeps its unblocked wake under its key until its route answers', () => {
        const run = journey(), terminal = resolved(1, [{issue: ISSUE, seats: [GPT]}]);
        run.step(0);
        const skipped = run.step(1, [], {transitions: [terminal]}, {routeOf: seat => seat === GPT ? 'unreachable' : 'unknown'});

        expect(kinds(skipped)).toEqual([['post-merge', ADA]]);
        expect(Object.values(skipped.ledger.pendingMerges).map(wake => [JSON.parse(wake.key), wake.unblocks]))
            .toEqual([[['acme/app', 7, HEAD, GPT, 'unblocked', `${terminal.id}|${ISSUE}`], ISSUE]]);
        expect(kinds(run.step(2, []))).toEqual([['unblocked', GPT]]);
        expect(run.ledger().pendingMerges).toEqual({})
    });

    test('a first or quiet round plans no unblocked wake', () => {
        const terminal = resolved(1, [{issue: ISSUE, seats: [GPT]}]), run = journey();
        expect(journey().step(1, [], {transitions: [terminal]}).wakes).toEqual([]);
        run.step(0);
        expect(run.step(1, [], {transitions: [terminal]}, {quiet: true}).wakes).toEqual([])
    });
});

test.describe('openWorkWakes — an action whose holder cannot act escalates to a rotation seat, never the holder (#807)', () => {
    const
        EUCLID  = '@neo-gpt-euclid',
        JULIA   = '@neo-gemini-julia',
        unowned = {kind: 'unowned', seat: null, login: 'neo-gpt'},
        offset  = (kind, length) => createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, kind])).digest().readUInt32BE(0) % length,
        only    = dead => seat => seat === dead ? 'unreachable' : 'reachable',
        summary = result => result.wakes.map(({to, role, kind, holder = null}) => ({to, role, kind, holder}));

    test('an unowned PR whose author owes the action wakes one rotation seat once per head, with no holder (AC-1)', () => {
        const roster = [ADA, GPT, EUCLID], run = journey();

        run.step(0, [{owner: unowned, ci: 'pending'}], {}, {rotationSeats: roster});
        const red = run.step(1, [{owner: unowned, ci: 'red'}], {}, {rotationSeats: roster});

        expect(summary(red)).toEqual([{to: roster[offset('unowned', roster.length)], role: 'rotation', kind: 'unowned', holder: null}]);
        expect(red.wakes[0].episode).toBe(iso(1));
        // the author's next action on the same head (green and unrouted, after the checks ran again) is the same escalation
        expect(run.step(2, [{owner: unowned, ci: 'pending'}], {}, {rotationSeats: roster}).wakes).toEqual([]);
        expect(run.step(3, [{owner: unowned, ci: 'green'}], {}, {rotationSeats: roster}).wakes).toEqual([]);
        // a new head is a new escalation
        expect(summary(run.step(4, [{owner: unowned, ci: 'red', head: 'b'.repeat(40)}], {}, {rotationSeats: roster})))
            .toEqual([expect.objectContaining({role: 'rotation', kind: 'unowned'})])
    });

    test('an unowned PR seen on the producer\'s first pulse escalates once, like any rotation action', () => {
        const roster = [ADA, GPT], run = journey();

        expect(summary(run.step(0, [{owner: unowned, ci: 'red'}], {}, {rotationSeats: roster})))
            .toEqual([expect.objectContaining({kind: 'unowned'})]);
        expect(run.step(1, [{owner: unowned, ci: 'red'}], {}, {rotationSeats: roster}).wakes).toEqual([])
    });

    test('a green, unrouted unowned PR escalates; one held by a reviewer or the operator, or owing nothing, does not; with no roster it stays pending', () => {
        const roster = [ADA, EUCLID], run = journey();

        run.step(0, [], {}, {rotationSeats: roster});
        expect(summary(run.step(1, [
            {number: 2, ci: 'green', owner: unowned},
            {number: 3, ci: 'green', owner: unowned, requested: [GPT]},
            {number: 4, ci: 'green', owner: unowned, ...judged('APPROVED')},
            {number: 5, ci: 'pending', owner: unowned},
            {number: 6, ci: 'green', owner: unowned, draft: true}
        ], {}, {rotationSeats: roster}))).toEqual([
            {to: expect.any(String), role: 'rotation', kind: 'unowned', holder: null},
            {to: GPT, role: 'reviewer', kind: 'review', holder: null}
        ]);

        const lone = journey();
        lone.step(0, []);
        const parked = lone.step(1, [{owner: unowned, ci: 'red'}]);

        expect(parked.wakes).toEqual([]);
        expect(Object.values(parked.ledger.holding)).toEqual([expect.objectContaining({status: 'pending'})])
    });

    test('the pick never returns the escalated holder: at the hash offset the next eligible seat wakes; a roster of only the holder stays pending (AC-4)', () => {
        const
            k      = offset('holder-unreachable', 4),
            others = [GPT, EUCLID, JULIA],
            roster = [...others.slice(0, k), ADA, ...others.slice(k)],
            run    = journey();

        // the fixture's premise: the holder sits exactly where the hash lands
        expect(roster[k]).toBe(ADA);

        // the exclusion itself, with every route answering: a reachable holder is still never picked
        const row = {repo: 'acme/app', number: 7, head: HEAD}, reachable = () => 'reachable';
        expect(pickRotationSeat(row, 'holder-unreachable', roster, reachable)).toBe(ADA);
        expect(pickRotationSeat(row, 'holder-unreachable', roster, reachable, [ADA])).toBe(roster[(k + 1) % 4]);
        expect(pickRotationSeat(row, 'holder-unreachable', [ADA], reachable, [ADA])).toBe(null);

        run.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        expect(summary(run.step(1, [{ci: 'red'}], {}, {rotationSeats: roster, routeOf: only(ADA)})))
            .toEqual([{to: roster[(k + 1) % 4], role: 'rotation', kind: 'holder-unreachable', holder: ADA}]);

        const lone = journey();
        lone.step(0, [{ci: 'pending'}], {}, {rotationSeats: [ADA]});
        for (const minute of [1, 2]) {
            const stuck      = lone.step(minute, [{ci: 'red'}], {}, {rotationSeats: [ADA], routeOf: only(ADA)});
            const escalation = Object.values(stuck.ledger.holding).find(entry => entry.wake.kind === 'holder-unreachable');

            expect(stuck.wakes).toEqual([]);
            expect(escalation).toMatchObject({status: 'pending', wake: {holder: ADA}});
            expect(escalation.wake.to, 'not even the placeholder recipient is the holder').not.toBe(ADA)
        }
    });

    test('a holder wake skipped for an unreachable route wakes one rotation seat with that holder, once; the route answering sends the holder\'s own wake and retires the escalation (AC-2)', () => {
        const roster = [ADA, GPT, EUCLID], run = journey(), review = {ci: 'green', requested: [GPT]};

        run.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        const first = run.step(1, [review], {}, {rotationSeats: roster, routeOf: only(GPT)});

        expect(summary(first)).toEqual([{to: expect.any(String), role: 'rotation', kind: 'holder-unreachable', holder: GPT}]);
        expect([ADA, EUCLID]).toContain(first.wakes[0].to);
        expect(first.wakes[0].episode).toBe(iso(1));
        expect(Object.values(first.ledger.holding).find(entry => entry.wake.to === GPT))
            .toMatchObject({status: 'pending', wake: {kind: 'review', role: 'reviewer'}});
        expect(run.step(2, [review], {}, {rotationSeats: roster, routeOf: only(GPT)}).wakes).toEqual([]);

        const recovered = run.step(3, [review], {}, {rotationSeats: roster, routeOf: () => 'reachable'});

        expect(summary(recovered)).toEqual([{to: GPT, role: 'reviewer', kind: 'review', holder: null}]);
        expect(Object.values(recovered.ledger.holding).map(entry => entry.wake.kind)).toEqual(['review'])
    });

    test('two unreachable holders are two escalations; an unknown route, a first observation or a quiet round escalates nothing', () => {
        const roster = [ADA, GPT, EUCLID, JULIA], dead = seat => [GPT, EUCLID].includes(seat) ? 'unreachable' : 'reachable', run = journey();

        run.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        const both = run.step(1, [{ci: 'green', requested: [GPT, EUCLID]}], {}, {rotationSeats: roster, routeOf: dead});

        expect(both.wakes.map(wake => wake.holder).sort()).toEqual([EUCLID, GPT].sort());
        expect(both.wakes.every(wake => wake.kind === 'holder-unreachable' && [ADA, JULIA].includes(wake.to))).toBe(true);
        expect(new Set(both.wakes.map(wake => wake.key)).size).toBe(2);

        const unknown = journey();
        unknown.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        expect(summary(unknown.step(1, [{ci: 'green', requested: [GPT]}], {}, {rotationSeats: roster})))
            .toEqual([{to: GPT, role: 'reviewer', kind: 'review', holder: null}]);

        // a holder slot first seen is its baseline, so nobody escalates it either
        expect(journey().step(0, [{ci: 'green', requested: [GPT]}], {}, {rotationSeats: roster, routeOf: only(GPT)}).wakes).toEqual([]);

        const quiet = journey();
        quiet.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        expect(quiet.step(1, [{ci: 'green', requested: [GPT]}], {}, {rotationSeats: roster, routeOf: only(GPT), quiet: true}).wakes).toEqual([])
    });
});

test.describe('openWorkWakes — a holder silent after a delivered wake escalates to a rotation seat, never the holder (#1651)', () => {
    const
        EUCLID    = '@neo-gpt-euclid',
        JULIA     = '@neo-gemini-julia',
        HOURS     = 60,
        roster    = [ADA, GPT, EUCLID, JULIA],
        review    = {ci: 'green', requested: [GPT]},
        delivered = minute => ({'MESSAGE:review': {state: 'delivered', at: iso(minute)}}),
        summary   = result => result.wakes.map(({to, role, kind, holder = null}) => ({to, role, kind, holder}));

    /** @summary A journey whose review wake to GPT was admitted at minute 1, with the receipt the round records on it. */
    function reviewed(seats = roster) {
        const run = journey();

        run.step(0, [{ci: 'pending'}], {}, {rotationSeats: seats});
        expect(summary(run.step(1, [review], {}, {rotationSeats: seats}))).toEqual([{to: GPT, role: 'reviewer', kind: 'review', holder: null}]);
        Object.values(run.ledger().holding).find(entry => entry.wake.to === GPT).messageId = 'MESSAGE:review';

        return run
    }

    test('the holder\'s slot still open four hours after its wake was delivered wakes one rotation seat with that holder, once (AC-2)', () => {
        const run = reviewed(), options = {rotationSeats: roster, deliveries: delivered(2)};

        expect(run.step(2 + 4 * HOURS - 1, [review], {}, options).wakes, 'one minute short of four hours').toEqual([]);

        const silent = run.step(2 + 4 * HOURS, [review], {}, options);

        expect(summary(silent)).toEqual([{to: expect.any(String), role: 'rotation', kind: 'holder-silent', holder: GPT}]);
        expect(silent.wakes[0].to).not.toBe(GPT);
        expect(run.step(2 + 5 * HOURS, [review], {}, options).wakes, 'once per head').toEqual([]);
        // a delivery read that fails after the escalation went out keeps it: the recovered read sends nothing twice
        expect(run.step(2 + 5 * HOURS + 1, [review], {}, {rotationSeats: roster, deliveries: null}).wakes, 'unread').toEqual([]);
        expect(run.step(2 + 5 * HOURS + 2, [review], {}, options).wakes, 'read again').toEqual([]);
        // checks that run again end neither the silence nor its escalation
        expect(run.step(2 + 5 * HOURS + 3, [{...review, ci: 'pending'}], {}, options).wakes, 'checks run again').toEqual([]);
        expect(run.step(2 + 5 * HOURS + 4, [review], {}, options).wakes, 'green again').toEqual([]);

        // the holder acts: its slot closes, and the escalation's slot with it
        const acted = run.step(2 + 6 * HOURS, [{ci: 'green', ...{reviews: [opinion('APPROVED')], opinions: [opinion('APPROVED')]}}], {}, options);
        expect(Object.values(acted.ledger.holding).map(entry => entry.wake.kind)).not.toContain('holder-silent')
    });

    test('a GitHub-routed reviewer gets no wake: four hours after GitHub recorded its request one rotation seat hears of the silence, once (#2593)', () => {
        const
            DOROTHY = '@neo-dot-dorothy',
            login   = 'neo-dot-dorothy',
            request = minute => ({kind: 'requested', at: iso(minute), actor: {login: 'someone'}, reviewer: {login}}),
            asked   = (...minutes) => ({ci: 'green', requested: [`login:${login}`], reviewRecords: {historyCoverage: 'complete', events: minutes.map(request)}}),
            options = {rotationSeats: roster},
            start   = () => {
                const run = journey();
                run.step(0, [{ci: 'pending'}], {}, options);
                return run
            },
            run     = start();

        expect(run.step(1, [asked(1)], {}, options).wakes, 'she has no mailbox on the plane').toEqual([]);
        expect(run.step(4 * HOURS, [asked(1)], {}, options).wakes, 'one minute short of four hours').toEqual([]);

        const silent = run.step(1 + 4 * HOURS, [asked(1)], {}, options);

        expect(summary(silent)).toEqual([{to: expect.any(String), role: 'rotation', kind: 'holder-silent', holder: DOROTHY}]);
        expect(roster).toContain(silent.wakes[0].to);
        expect(run.step(1 + 5 * HOURS, [asked(1)], {}, options).wakes, 'once per head').toEqual([]);
        expect(run.step(2 + 5 * HOURS, [{...asked(1), ci: 'pending'}], {}, options).wakes, 'checks run again').toEqual([]);
        expect(run.step(3 + 5 * HOURS, [asked(1)], {}, options).wakes, 'green again').toEqual([]);
        expect(run.step(4 + 5 * HOURS, [{...asked(1), reviewRecords: null}], {}, options).wakes, 'a round without records').toEqual([]);
        expect(run.step(5 + 5 * HOURS, [asked(1)], {}, options).wakes, 'read again').toEqual([]);

        const given = {...opinion('APPROVED'), reviewer: `login:${login}`};

        for (const [name, row] of [
            ['asked again an hour ago, whatever order the records come in', asked(9 * HOURS, 1)],
            ['no record of the request can be read', {...asked(1), reviewRecords: null}],
            ['the history breaks off, and a newer request may be missing', {...asked(1), reviewRecords: {...asked(1).reviewRecords, historyCoverage: 'unavailable'}}],
            ['she has reviewed this head', {...asked(1), requested: [], reviews: [given], opinions: [given]}]
        ]) {
            expect(start().step(10 * HOURS, [row], {}, options).wakes.map(wake => wake.kind), name).not.toContain('holder-silent')
        }
    });

    test('a settled draft wakes its author once, and nobody else when they keep it back or cannot be reached (#2326)', () => {
        for (const draft of [true, false]) {
            const run = journey(), ready = {ci: 'green', draft}, options = {rotationSeats: roster, deliveries: delivered(2)};

            run.step(0, [{ci: 'pending', draft}], {}, {rotationSeats: roster});
            expect(summary(run.step(1, [ready], {}, {rotationSeats: roster}))).toEqual([{to: ADA, role: 'author', kind: 'route-review', holder: null}]);
            Object.values(run.ledger().holding).find(entry => entry.wake.to === ADA).messageId = 'MESSAGE:review';
            expect(run.step(2 + 4 * HOURS, [ready], {}, options).wakes.map(wake => wake.kind)).toEqual(draft ? [] : ['holder-silent']);

            const away = journey(), unreachable = {rotationSeats: roster, routeOf: seat => seat === ADA ? 'unreachable' : 'reachable'};

            away.step(0, [{ci: 'pending', draft}], {}, unreachable);
            expect(away.step(1, [ready], {}, unreachable).wakes.map(wake => wake.kind)).toEqual(draft ? [] : ['holder-unreachable'])
        }
    });

    test('a failed, skipped, undelivered or unknown wake, an unread verdict or a slot without a receipt never escalates (AC-2)', () => {
        for (const verdict of ['failed', 'skipped', 'undelivered', 'unknown']) {
            const run = reviewed();
            expect(run.step(10 * HOURS, [review], {}, {rotationSeats: roster, deliveries: {'MESSAGE:review': {state: verdict, at: iso(2)}}}).wakes, verdict).toEqual([])
        }
        expect(reviewed().step(10 * HOURS, [review], {}, {rotationSeats: roster, deliveries: null}).wakes, 'unread').toEqual([]);

        const unreceipted = journey();
        unreceipted.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        unreceipted.step(1, [review], {}, {rotationSeats: roster});
        expect(unreceipted.step(10 * HOURS, [review], {}, {rotationSeats: roster, deliveries: delivered(2)}).wakes, 'no receipt').toEqual([])
    });

    test('the silent holder is never the recipient, even while its own route answers; a roster of only the holder stays pending (AC-3)', () => {
        const
            offset = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'holder-silent'])).digest().readUInt32BE(0) % 4,
            others = [ADA, EUCLID, JULIA],
            seats  = [...others.slice(0, offset), GPT, ...others.slice(offset)];

        // the fixture's premise: the holder sits exactly where the hash lands
        expect(seats[offset]).toBe(GPT);
        expect(summary(reviewed(seats).step(5 * HOURS, [review], {}, {rotationSeats: seats, deliveries: delivered(2), routeOf: () => 'reachable'})))
            .toEqual([{to: seats[(offset + 1) % 4], role: 'rotation', kind: 'holder-silent', holder: GPT}]);

        const lone = reviewed([GPT]).step(5 * HOURS, [review], {}, {rotationSeats: [GPT], deliveries: delivered(2)});
        expect(lone.wakes).toEqual([]);
        expect(Object.values(lone.ledger.holding).find(entry => entry.wake.kind === 'holder-silent').wake.to).not.toBe(GPT)
    });
});

test.describe('openWorkWakes — a wait on a prerequisite informs its author once and never escalates (#1768)', () => {
    const
        HOURS    = 60,
        roster   = [ADA, GPT, '@neo-gpt-euclid'],
        waiting  = {ci: 'green', ...judged('APPROVED'), blockedTargets: ['acme/app#9']},
        conflict = {ci: 'green', ...judged('APPROVED'), mergeable: 'CONFLICTING'},
        unowned  = {owner: {kind: 'unowned', seat: null}},
        kinds    = result => result.wakes.map(({to, kind, holder = null}) => ({to, kind, holder}));

    /** @summary A journey whose row woke its author at minute 1, with the receipt the round records on that wake. */
    function noticed(row) {
        const run = journey();

        run.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        const first = run.step(1, [row], {}, {rotationSeats: roster});
        Object.values(run.ledger().holding).find(entry => entry.wake.to === ADA).messageId = 'MESSAGE:notice';

        return {run, first}
    }

    test('a reachable author hears it once; four hours after delivery no seat is asked to take it over, as a rebase is', () => {
        const
            options = {rotationSeats: roster, deliveries: {'MESSAGE:notice': {state: 'delivered', at: iso(2)}}},
            wait    = noticed(waiting),
            rebase  = noticed(conflict);

        expect(kinds(wait.first)).toEqual([{to: ADA, kind: 'await-prerequisite', holder: null}]);
        expect(wait.run.step(2, [waiting], {}, options).wakes, 'once per head').toEqual([]);
        expect(wait.run.step(2 + 4 * HOURS, [waiting], {}, options).wakes, 'no holder-silent').toEqual([]);
        // the author can rebase, so the same silence escalates there
        expect(kinds(rebase.run.step(2 + 4 * HOURS, [conflict], {}, options))).toEqual([{to: expect.any(String), kind: 'holder-silent', holder: ADA}])
    });

    test('an unreachable or unowned author raises no escalation for the wait; actionable work still escalates', () => {
        const
            unreachable = {rotationSeats: roster, routeOf: seat => seat === ADA ? 'unreachable' : 'reachable'},
            first       = (row, options) => {
                const run = journey();

                run.step(0, [{ci: 'pending', ...row.owner ? {owner: row.owner} : {}}], {}, {rotationSeats: roster});
                return kinds(run.step(1, [row], {}, options))
            };

        expect(first(waiting, unreachable)).toEqual([]);
        expect(first(conflict, unreachable)).toEqual([{to: expect.any(String), kind: 'holder-unreachable', holder: ADA}]);
        expect(first({...waiting, ...unowned}, {rotationSeats: roster})).toEqual([]);
        expect(first({...conflict, ...unowned}, {rotationSeats: roster})).toEqual([{to: expect.any(String), kind: 'unowned', holder: null}])
    })
});

test.describe('openWorkWakes — an outside PR pushed past a seat\'s review wakes that seat, never the rotation (#1642)', () => {
    test('triage on the first head, the seat\'s change request, then a green push wakes the judge with review (AC-3)', () => {
        const
            EUCLID  = '@neo-gpt-euclid',
            H2      = 'b'.repeat(40),
            roster  = [ADA, GPT, EUCLID],
            outside = {owner: {kind: 'outside', seat: null, login: 'contributor'}},
            judge   = onHead => ({reviewer: EUCLID, state: 'CHANGES_REQUESTED', onHead}),
            judged  = onHead => ({reviews: [judge(onHead)], opinions: [judge(onHead)]}),
            summary = result => result.wakes.map(({to, role, kind}) => ({to, role, kind})),
            run     = journey();

        run.step(0, [{...outside, ci: 'pending'}], {}, {rotationSeats: roster});
        expect(summary(run.step(1, [{...outside, ci: 'green'}], {}, {rotationSeats: roster})).map(({role, kind}) => ({role, kind})))
            .toEqual([{role: 'rotation', kind: 'triage-outside'}]);

        // the seat's change request on the first head is the outside author's turn: nobody to wake
        expect(run.step(2, [{...outside, ci: 'green', ...judged(true)}], {}, {rotationSeats: roster}).wakes).toEqual([]);

        // the author pushes: pending wakes nobody, green wakes the judge
        expect(run.step(3, [{...outside, head: H2, ci: 'pending', ...judged(false)}], {}, {rotationSeats: roster}).wakes).toEqual([]);
        expect(summary(run.step(4, [{...outside, head: H2, ci: 'green', ...judged(false)}], {}, {rotationSeats: roster})))
            .toEqual([{to: EUCLID, role: 'reviewer', kind: 'review'}]);
        expect(run.step(5, [{...outside, head: H2, ci: 'green', ...judged(false)}], {}, {rotationSeats: roster}).wakes, 'once per head').toEqual([])
    });
});

test.describe('openWorkWakes — an owed reply wakes beside the holder, once per episode (#1630)', () => {
    const
        said    = (minute, by = 'login:contributor', member = false) => ({at: iso(minute), by, member}),
        outside = {kind: 'outside', seat: null, login: 'contributor'},
        replies = result => result.wakes.filter(wake => wake.kind === 'respond-comment');

    test('a seat\'s PR wakes its author once per owed turn beside the repair its red head holds; a first observation baselines (AC-2, AC-3)', () => {
        const run = journey();

        expect(replies(run.step(0, [{ci: 'red', turns: [said(-5)]}]))).toEqual([]);
        expect(replies(run.step(1, [{ci: 'red', turns: [said(-5), said(0, GPT, true)]}]))).toEqual([]);

        const owed = [said(-5), said(0, GPT, true), said(1), said(2)];

        expect(replies(run.step(2, [{ci: 'red', turns: owed}])))
            .toEqual([expect.objectContaining({to: ADA, role: 'author', kind: 'respond-comment', episode: iso(1)})]);
        expect(replies(run.step(3, [{ci: 'red', turns: owed}])), 'once per episode').toEqual([]);

        // answered, then owed again on the same head: a new episode
        expect(replies(run.step(4, [{ci: 'red', turns: [...owed, said(3, ADA, true), said(4)]}])))
            .toEqual([expect.objectContaining({to: ADA, episode: iso(4)})]);
        expect(replies(run.step(5, [{ci: 'red', turns: [...owed, said(3, ADA, true), said(4), said(5, ADA, true)]}]))).toEqual([]);
        expect(Object.keys(run.ledger().holding).filter(slot => slot.includes('respond-comment')), 'an answered slot leaves the ledger').toEqual([])
    });

    test('an outside PR\'s reply goes to the seat that engaged it, and an unreachable one escalates like any holder (AC-2)', () => {
        const
            run = journey(),
            pr  = turns => [{owner: outside, ci: 'red', reviews: [opinion('CHANGES_REQUESTED', false)], opinions: [opinion('CHANGES_REQUESTED', false)], turns}];

        run.step(0, pr([]), {}, {rotationSeats: [ADA]});
        expect(replies(run.step(1, pr([said(1)]), {}, {rotationSeats: [ADA]})))
            .toEqual([expect.objectContaining({to: GPT, role: 'reviewer', episode: iso(1)})]);

        // a push leaves the owed turn as it was: the new head's slot keeps that it woke, and no second wake follows
        const pushed = [{...pr([said(1)])[0], head: 'b'.repeat(40)}];

        expect(replies(run.step(2, pushed, {}, {rotationSeats: [ADA]})), 'once per episode across heads').toEqual([]);
        expect(Object.values(run.ledger().holding).filter(({wake}) => wake.kind === 'respond-comment'))
            .toEqual([expect.objectContaining({status: 'admitted', wake: expect.objectContaining({head: 'b'.repeat(40), episode: iso(1)})})]);

        const unreachable = run.step(3, [{...pr([said(1), said(2, GPT, true), said(3)])[0], head: 'b'.repeat(40)}], {},
            {rotationSeats: [ADA], routeOf: seat => seat === GPT ? 'unreachable' : 'reachable'});

        expect(unreachable.wakes).toEqual([expect.objectContaining({to: ADA, kind: 'holder-unreachable', holder: GPT})])
    });

    test('a reply its seat leaves unanswered four hours after delivery escalates like a silent holder, and the answer retires it (#1651)', () => {
        const
            run       = journey(),
            roster    = [ADA, GPT],
            options   = {rotationSeats: roster, deliveries: {'MESSAGE:reply': {state: 'delivered', at: iso(2)}}},
            owed      = [said(-5), said(0, GPT, true), said(1)],
            pr        = turns => [{ci: 'pending', turns}],
            escalated = result => result.wakes.filter(wake => wake.kind === 'holder-silent');

        // a pending head holds nothing, so the owed reply is the seat's only slot
        run.step(0, pr(owed.slice(0, 2)), {}, {rotationSeats: roster});
        expect(replies(run.step(1, pr(owed), {}, {rotationSeats: roster}))).toEqual([expect.objectContaining({to: ADA, role: 'author'})]);
        Object.values(run.ledger().holding).find(entry => entry.wake.kind === 'respond-comment').messageId = 'MESSAGE:reply';

        expect(escalated(run.step(2 + 4 * 60 - 1, pr(owed), {}, options)), 'one minute short of four hours').toEqual([]);
        expect(escalated(run.step(2 + 4 * 60, pr(owed), {}, options)))
            .toEqual([expect.objectContaining({to: GPT, role: 'rotation', holder: ADA})]);
        expect(escalated(run.step(2 + 5 * 60, pr(owed), {}, options)), 'once per head').toEqual([]);

        // the seat answers: the reply's slot closes, and the escalation's slot with it
        const answered = run.step(2 + 6 * 60, pr([...owed, said(6 * 60, ADA, true)]), {}, options);
        expect(Object.values(answered.ledger.holding).map(entry => entry.wake.kind)).not.toContain('holder-silent')
    });

    test('a page that slides past the owed turn mints no second reply; a member reply, then a later turn, does', () => {
        const
            run   = journey(),
            pr    = turns => [{ci: 'pending', turns}],
            first = Array.from({length: 10}, (_, i) => said(i + 1)),
            slid  = [...first.slice(1), said(11)];

        run.step(0, pr([said(-1, GPT, true)]));
        expect(replies(run.step(11, pr(first)))).toEqual([expect.objectContaining({to: ADA, episode: iso(1)})]);
        expect(replies(run.step(12, pr(first))), 'unchanged page').toEqual([]);
        expect(replies(run.step(13, pr(slid))), 'the latest-ten page dropped the owed turn').toEqual([]);

        expect(replies(run.step(14, pr([...slid.slice(1), said(13, ADA, true)])))).toEqual([]);
        expect(replies(run.step(15, pr([...slid.slice(2), said(13, ADA, true), said(14)]))))
            .toEqual([expect.objectContaining({to: ADA, episode: iso(14)})])
    });

    test('a reply carried to a new head keeps its receipt: no second wake, and delivered silence still escalates (#1651)', () => {
        const
            run       = journey(),
            roster    = [ADA, GPT],
            H2        = 'b'.repeat(40),
            owed      = [said(-5), said(0, GPT, true), said(1)],
            pr        = (turns, head = HEAD) => [{ci: 'pending', head, turns}],
            escalated = result => result.wakes.filter(wake => wake.kind === 'holder-silent'),
            verdict   = state => ({rotationSeats: roster, deliveries: {'MESSAGE:reply': {state, at: iso(2)}}});

        run.step(0, pr(owed.slice(0, 2)), {}, {rotationSeats: roster});
        expect(replies(run.step(1, pr(owed), {}, {rotationSeats: roster}))).toEqual([expect.objectContaining({to: ADA})]);
        Object.values(run.ledger().holding).find(entry => entry.wake.kind === 'respond-comment').messageId = 'MESSAGE:reply';

        // an hour after delivery the PR is pushed: the reply moves to the new head with its receipt, waking nobody
        const pushed = run.step(62, pr(owed, H2), {}, verdict('delivered'));
        expect(pushed.wakes).toEqual([]);
        expect(Object.values(pushed.ledger.holding).find(({wake}) => wake.kind === 'respond-comment'))
            .toMatchObject({status: 'admitted', messageId: 'MESSAGE:reply', wake: {head: H2}});

        expect(escalated(run.step(2 + 4 * 60, pr(owed, H2), {}, verdict('unknown'))), 'an unknown delivery certifies nothing').toEqual([]);
        expect(escalated(run.step(2 + 4 * 60 + 1, pr(owed, H2), {}, verdict('delivered'))))
            .toEqual([expect.objectContaining({to: GPT, role: 'rotation', holder: ADA, head: H2})])
    });

    test('an untouched outside PR\'s triage covers every turn before it, and a later turn wakes the seat the triage woke (AC-1)', () => {
        const
            roster = [ADA, GPT],
            run    = journey(),
            pr     = turns => [{owner: outside, ci: 'red', turns}],
            triage = run.step(0, pr([said(-1)]), {}, {rotationSeats: roster}).wakes;

        expect(triage).toEqual([expect.objectContaining({kind: 'triage-outside'})]);
        expect(replies(run.step(1, pr([said(-1)]), {}, {rotationSeats: roster})), 'the triage covers the earlier turn').toEqual([]);

        // the contributor writes again after the triage, and no seat has answered
        expect(replies(run.step(2, pr([said(-1), said(2)]), {}, {rotationSeats: roster})))
            .toEqual([expect.objectContaining({to: triage[0].to, role: 'reviewer', kind: 'respond-comment', episode: iso(2)})]);
        expect(replies(run.step(3, pr([said(-1), said(2), said(3)]), {}, {rotationSeats: roster})), 'once per episode').toEqual([])
    });

    test('an untouched outside PR in approve-runs, pending CI, outside repair-ci, or an unowned PR wakes a rotation seat once per episode (AC-1, AC-2)', () => {
        const
            roster  = [ADA, GPT],
            unowned = {kind: 'unowned', seat: null, login: 'someone'},
            cases   = [
                ['approve-runs',      'approve-runs', {owner: outside, ci: 'red',     runApproval: 'action_required'}],
                ['pending CI',        null,           {owner: outside, ci: 'pending'}],
                ['outside repair-ci', 'repair-ci',    {owner: outside, ci: 'red',     reviews: [{reviewer: 'tobiu', state: 'COMMENTED', onHead: true, bot: false}]}],
                ['unowned PR',        null,           {owner: unowned, ci: 'pending'}]
            ];

        for (const [label, expectedHolderKind, row] of cases) {
            const run = journey();

            const baseline = run.step(0, [{...row, turns: []}], {}, {rotationSeats: roster});
            expect(baseline.wakes.map(wake => wake.kind), `${label}: holder on baseline`).toEqual(expectedHolderKind ? [expectedHolderKind] : []);
            expect(Object.values(run.ledger().holding).some(({wake}) => wake.kind === 'triage-outside'), `${label}: no triage-outside`).toBe(false);

            const woken = replies(run.step(1, [{...row, turns: [said(1)]}], {}, {rotationSeats: roster}));

            expect(woken, label).toEqual([expect.objectContaining({role: 'rotation', kind: 'respond-comment', episode: iso(1)})]);
            expect(roster, label).toContain(woken[0].to);
            expect(replies(run.step(2, [{...row, turns: [said(1)]}], {}, {rotationSeats: roster})), `${label}: once per episode`).toEqual([])
        }
    });

    test('flipping from triage-outside to approve-runs preserves an active respond-comment slot without dropping or double-waking (AC-2, AC-3)', () => {
        const
            roster = [ADA, GPT],
            runA   = journey(),
            prA    = (turns, extra = {}) => [{owner: outside, ci: 'red', turns, ...extra}],
            triage = runA.step(0, prA([said(-1)]), {}, {rotationSeats: roster}).wakes;

        expect(triage).toEqual([expect.objectContaining({kind: 'triage-outside'})]);
        const reply = replies(runA.step(2, prA([said(-1), said(2)]), {}, {rotationSeats: roster}));
        expect(reply).toEqual([expect.objectContaining({to: triage[0].to, role: 'reviewer', kind: 'respond-comment', episode: iso(2)})]);
        Object.values(runA.ledger().holding).find(entry => entry.wake.kind === 'respond-comment').messageId = 'MESSAGE:reply-active';

        // A PR body edit flips holderOf from triage-outside to approve-runs, evicting triage-outside
        expect(replies(runA.step(3, prA([said(-1), said(2)], {runApproval: 'action_required'}), {}, {rotationSeats: roster})), 'no duplicate on flip').toEqual([]);
        expect(Object.values(runA.ledger().holding).some(({wake}) => wake.kind === 'triage-outside')).toBe(false);
        expect(Object.values(runA.ledger().holding).filter(({wake}) => wake.kind === 'respond-comment'))
            .toEqual([expect.objectContaining({status: 'admitted', messageId: 'MESSAGE:reply-active',
                wake: expect.objectContaining({to: triage[0].to, role: 'reviewer', episode: iso(2)})})]);

        // Subsequent pulse after triage-outside is already gone keeps the admitted slot with zero duplicate wake
        expect(replies(runA.step(4, prA([said(-1), said(2)], {runApproval: 'action_required'}), {}, {rotationSeats: roster})), 'still held after eviction').toEqual([]);
        expect(Object.values(runA.ledger().holding).filter(({wake}) => wake.kind === 'respond-comment'))
            .toEqual([expect.objectContaining({status: 'admitted', messageId: 'MESSAGE:reply-active',
                wake: expect.objectContaining({to: triage[0].to, role: 'reviewer', episode: iso(2)})})]);

        // When the comment and the body edit land before any intermediate pulse, rotation responds once instead of dropping it
        const runB = journey();
        runB.step(0, prA([]), {}, {rotationSeats: roster});
        const onFlip = replies(runB.step(3, prA([said(2)], {runApproval: 'action_required'}), {}, {rotationSeats: roster}));
        expect(onFlip).toEqual([expect.objectContaining({role: 'rotation', kind: 'respond-comment', episode: iso(2)})]);
        expect(replies(runB.step(4, prA([said(2)], {runApproval: 'action_required'}), {}, {rotationSeats: roster})), 'once per episode after simultaneous flip').toEqual([])
    });

    test('pending CI -> admitted triage -> run approval preserves the admitted rotation reply and its receipt until a maintainer replies (AC-2)', () => {
        const
            roster = [ADA, GPT],
            run    = journey(),
            pr     = (turns, extra = {}) => [{owner: outside, ci: 'pending', turns, ...extra}];

        run.step(0, pr([]), {}, {rotationSeats: roster});
        const first = replies(run.step(1, pr([said(1)]), {}, {rotationSeats: roster}));
        expect(first).toEqual([expect.objectContaining({role: 'rotation', kind: 'respond-comment', episode: iso(1)})]);
        Object.values(run.ledger().holding).find(entry => entry.wake.kind === 'respond-comment').messageId = 'MESSAGE:rot-pending-1';

        // CI turns red and active triage-outside covers the comment without dropping the admitted rotation reply receipt
        const triaged = run.step(2, pr([said(1)], {ci: 'red'}), {}, {rotationSeats: roster});
        expect(triaged.wakes.map(wake => wake.kind)).toEqual(['triage-outside']);
        expect(Object.values(run.ledger().holding).filter(({wake}) => wake.kind === 'respond-comment'))
            .toEqual([expect.objectContaining({status: 'admitted', messageId: 'MESSAGE:rot-pending-1',
                wake: expect.objectContaining({to: first[0].to, role: 'rotation', episode: iso(1)})})]);

        // Body edit moves holder to approve-runs (evicting triage-outside): zero duplicate reply wake, receipt still held
        const flipped = run.step(3, pr([said(1)], {ci: 'red', runApproval: 'action_required'}), {}, {rotationSeats: roster});
        expect(flipped.wakes.map(wake => wake.kind)).toEqual(['approve-runs']);
        expect(replies(flipped)).toEqual([]);
        expect(Object.values(run.ledger().holding).filter(({wake}) => wake.kind === 'respond-comment'))
            .toEqual([expect.objectContaining({status: 'admitted', messageId: 'MESSAGE:rot-pending-1',
                wake: expect.objectContaining({to: first[0].to, role: 'rotation', episode: iso(1)})})]);

        // Maintainer replies: the preserved rotation reply slot retires
        expect(replies(run.step(4, pr([said(1), said(4, 'login:tobiu', true)], {ci: 'red', runApproval: 'action_required'}), {}, {rotationSeats: roster}))).toEqual([]);
        expect(Object.keys(run.ledger().holding).filter(slot => slot.includes('respond-comment'))).toEqual([])
    });

    test('an untouched outside PR arriving live with an existing comment wakes triage-outside alone without double-waking respond-comment (AC-3)', () => {
        const
            roster = [ADA, GPT],
            run    = journey();

        run.step(0, [], {}, {rotationSeats: roster});
        const first = run.step(1, [{owner: outside, ci: 'red', turns: [said(0)]}], {}, {rotationSeats: roster});

        expect(first.wakes).toEqual([expect.objectContaining({kind: 'triage-outside'})]);
        expect(replies(first)).toEqual([]);
        expect(replies(run.step(2, [{owner: outside, ci: 'red', turns: [said(0), said(2)]}], {}, {rotationSeats: roster})))
            .toEqual([expect.objectContaining({to: first.wakes[0].to, role: 'reviewer', kind: 'respond-comment', episode: iso(2)})])
    });

    test('rotation respond-comment baselines historical comments, carries across head pushes, retires on member reply, and opens a fresh episode on a later comment (AC-2, AC-4)', () => {
        const
            roster = [ADA, GPT],
            H2     = 'b'.repeat(40),
            run    = journey(),
            pr     = (turns, head = HEAD) => [{owner: outside, ci: 'red', head, runApproval: 'action_required', turns}];

        // Initial baseline does not burst historical comments on the first or subsequent pulse
        expect(replies(run.step(0, pr([said(-5)]), {}, {rotationSeats: roster})), 'baseline first observation').toEqual([]);
        expect(replies(run.step(1, pr([said(-5)]), {}, {rotationSeats: roster})), 'baseline stays quiet').toEqual([]);

        // Non-seat member answers: baseline slot leaves the ledger
        const memberReply = said(2, 'login:tobiu', true);
        expect(replies(run.step(2, pr([said(-5), memberReply]), {}, {rotationSeats: roster}))).toEqual([]);
        expect(Object.keys(run.ledger().holding).filter(slot => slot.includes('respond-comment'))).toEqual([]);

        // New contributor comment after baseline wakes one rotation seat
        const first = replies(run.step(3, pr([said(-5), memberReply, said(3)]), {}, {rotationSeats: roster}));
        expect(first).toEqual([expect.objectContaining({role: 'rotation', kind: 'respond-comment', episode: iso(3)})]);
        Object.values(run.ledger().holding).find(entry => entry.wake.kind === 'respond-comment').messageId = 'MESSAGE:rot-reply';

        // Head push with unchanged episode carries the admitted rotation slot and receipt without double-waking
        expect(replies(run.step(4, pr([said(-5), memberReply, said(3)], H2), {}, {rotationSeats: roster})), 'carried across head push').toEqual([]);
        expect(Object.values(run.ledger().holding).filter(({wake}) => wake.kind === 'respond-comment'))
            .toEqual([expect.objectContaining({status: 'admitted', messageId: 'MESSAGE:rot-reply',
                wake: expect.objectContaining({head: H2, to: first[0].to, role: 'rotation', episode: iso(3)})})]);

        // Member reply retires the slot; a later outside comment on the same head opens a fresh episode
        const secondMemberReply = said(5, 'login:tobiu', true);
        expect(replies(run.step(5, pr([said(-5), memberReply, said(3), secondMemberReply], H2), {}, {rotationSeats: roster}))).toEqual([]);
        expect(Object.keys(run.ledger().holding).filter(slot => slot.includes('respond-comment'))).toEqual([]);

        const second = replies(run.step(6, pr([said(-5), memberReply, said(3), secondMemberReply, said(6)], H2), {}, {rotationSeats: roster}));
        expect(second).toEqual([expect.objectContaining({role: 'rotation', kind: 'respond-comment', head: H2, episode: iso(6)})]);
        expect(second[0].key).not.toBe(first[0].key)
    });
});

test.describe('openWorkWakes — one merge wakes one rebase (#1869)', () => {
    const
        approval = minute => ({reviewer: GPT, state: 'APPROVED', onHead: true, at: iso(minute)}),
        pr       = (number, minute, overrides = {}) => ({number, ci: 'green', mergeable: 'CONFLICTING',
            opinions: [approval(minute)], reviews: [approval(minute)], ...overrides}),
        rebases  = result => result.wakes.filter(wake => wake.kind === 'rebase').map(wake => wake.pr);

    test('three approved PRs that conflict after one merge wake one rebase, and none for the two that wait (AC-1)', () => {
        const run = journey();

        run.step(0, []);
        expect(rebases(run.step(1, [pr(9, -30), pr(7, -50), pr(8, -40)]))).toEqual(['acme/app#7'])
    });

    test('once the PR ahead merges, the next one is woken to rebase, once (AC-2)', () => {
        const run = journey();

        run.step(0, []);
        run.step(1, [pr(7, -50), pr(8, -40), pr(9, -30)]);
        // the first PR merged, so it is no longer an open row
        expect(rebases(run.step(2, [pr(8, -40), pr(9, -30)], {transitions: [merged(2)]}))).toEqual(['acme/app#8']);
        expect(rebases(run.step(3, [pr(8, -40), pr(9, -30)]))).toEqual([])
    });

    test('an absent author ahead holds no place: the PR behind is woken beside it', () => {
        const run = journey(), vega = {owner: {kind: 'seat', seat: '@neo-opus-vega'}};

        run.step(0, []);
        expect(rebases(run.step(1, [pr(7, -50, vega), pr(8, -40)], {}, {absentSeats: ['@neo-opus-vega']})))
            .toEqual(['acme/app#7', 'acme/app#8'])
    });

    test('a lead the round does not decide holds no place: a partial red native head lets the follower rebase', () => {
        const run = journey();

        run.step(0, []);
        // the round skips the partially read lead, so it must not hold the follower either
        expect(run.step(1, [pr(7, -50, {partial: true, ci: 'red'}), pr(8, -40)]).wakes.map(wake => [wake.pr, wake.kind]))
            .toEqual([['acme/app#8', 'rebase']])
    });
});

test.describe('openWorkWakes — an already-requested reviewer after a base move (#1899)', () => {
    const
        VEGA    = '@neo-opus-vega',
        outside = {kind: 'outside', seat: null, login: 'contributor'},
        roster  = [ADA, VEGA];

    test('seat-owned and eligible outside PRs emit no review wake on conflict or unknown, route integration on conflict, and recover on positive mergeability', () => {
        const run = journey(), H2 = 'b'.repeat(40);

        run.step(0, []);
        expect(run.step(1, [
            {number: 7, base: 'dev', ci: 'green', requested: [GPT], mergeable: 'UNKNOWN'},
            {number: 8, base: 'dev', ci: 'green', owner: outside, requested: [GPT], mergeable: 'UNKNOWN'}
        ], {}, {rotationSeats: roster}).wakes).toEqual([]);

        const recovered = run.step(2, [
            {number: 7, base: 'dev', ci: 'green', requested: [GPT], mergeable: 'MERGEABLE'},
            {number: 8, base: 'dev', ci: 'green', owner: outside, requested: [GPT], mergeable: 'MERGEABLE'}
        ], {}, {rotationSeats: roster});
        expect(recovered.wakes.map(({number, to, role, kind}) => [number, to, role, kind])).toEqual([
            [7, GPT, 'reviewer', 'review'],
            [8, GPT, 'reviewer', 'review']
        ]);

        expect(run.step(3, [
            {number: 7, base: 'dev', ci: 'green', requested: [GPT], mergeable: 'UNKNOWN'},
            {number: 8, base: 'dev', ci: 'green', owner: outside, requested: [GPT], mergeable: 'UNKNOWN'}
        ], {}, {rotationSeats: roster}).wakes).toEqual([]);
        expect(run.step(4, [
            {number: 7, base: 'dev', ci: 'green', requested: [GPT], mergeable: 'MERGEABLE'},
            {number: 8, base: 'dev', ci: 'green', owner: outside, requested: [GPT], mergeable: 'MERGEABLE'}
        ], {}, {rotationSeats: roster}).wakes).toEqual([]);

        const conflicted = run.step(5, [
            {number: 7, base: 'dev', ci: 'green', requested: [GPT], mergeable: 'CONFLICTING'},
            {number: 8, base: 'dev', ci: 'green', owner: outside, requested: [GPT], mergeable: 'CONFLICTING'}
        ], {}, {rotationSeats: roster});
        expect(conflicted.wakes.map(({number, role, kind, to}) => [number, role, kind, number === 7 ? to : roster.includes(to)])).toEqual([
            [7, 'author', 'rebase', ADA],
            [8, 'rotation', 'rebase', true]
        ]);
        expect(conflicted.wakes.some(wake => wake.kind === 'review')).toBe(false);

        const rebased = run.step(6, [
            {number: 7, head: H2, base: 'dev', ci: 'green', requested: [GPT], mergeable: 'MERGEABLE'},
            {number: 8, head: H2, base: 'dev', ci: 'green', owner: outside, requested: [GPT], mergeable: 'MERGEABLE'}
        ], {}, {rotationSeats: roster});
        expect(rebased.wakes.map(({number, to, role, kind, head}) => [number, to, role, kind, head])).toEqual([
            [7, GPT, 'reviewer', 'review', H2],
            [8, GPT, 'reviewer', 'review', H2]
        ]);
    });
});

test.describe('openWorkWakes — a parent\'s last sub closing wakes each steward once without escalating (#1919)', () => {
    const
        EUCLID   = '@neo-gpt-euclid',
        roster   = [ADA, GPT, EUCLID],
        closeout = (minute, {number = 100, seats = [ADA, GPT], role = 'assignee', episode = iso(minute)} = {}) => ({
            id   : `acme/app#${number}:closeout:${episode}#${iso(minute)}`,
            key  : `acme/app#${number}`,
            repo : 'acme/app',
            number,
            head : null,
            seats,
            role,
            episode,
            kind : 'closeout',
            pulse: iso(minute)
        });

    test('AC-1: closing the last sub emits one closeout wake per holder seat, holds unreachable seats in pendingMerges without escalating, and delivers when reachable', () => {
        const run = journey();
        run.step(0, [], {}, {rotationSeats: roster});

        // ADA is reachable, GPT is unreachable: ADA wakes now, GPT stays in pendingMerges with zero rotation escalation
        const first = run.step(1, [], {transitions: [closeout(1)]}, {
            rotationSeats: roster,
            routeOf      : seat => seat === GPT ? 'unreachable' : 'reachable'
        });

        expect(first.wakes).toEqual([expect.objectContaining({
            to     : ADA,
            repo   : 'acme/app',
            number : 100,
            head   : null,
            role   : 'assignee',
            kind   : 'closeout',
            episode: iso(1)
        })]);
        expect(first.wakes.some(wake => wake.kind === 'holder-unreachable')).toBe(false);
        expect(Object.values(first.ledger.pendingMerges)).toEqual([expect.objectContaining({to: GPT, kind: 'closeout', head: null, number: 100})]);

        // Still unreachable hours later: still held, never holder-silent or holder-unreachable
        const waiting = run.step(300, [], {}, {
            rotationSeats: roster,
            routeOf      : seat => seat === GPT ? 'unreachable' : 'reachable'
        });
        expect(waiting.wakes).toEqual([]);

        // GPT becomes reachable: receives its held closeout wake once, then pendingMerges is empty
        const delivered = run.step(301, [], {}, {rotationSeats: roster, routeOf: () => 'reachable'});
        expect(delivered.wakes).toEqual([expect.objectContaining({to: GPT, kind: 'closeout', head: null, number: 100, episode: iso(1)})]);
        expect(delivered.ledger.pendingMerges).toEqual({});
        expect(run.step(302, [], {}, {rotationSeats: roster, routeOf: () => 'reachable'}).wakes).toEqual([]);
    });

    test('AC-2: a held closeout clears when a read re-observes its parent with an open sub, and a later re-close wakes as a new episode', () => {
        const run = journey();
        run.step(0, []);

        // Held while ADA is unreachable
        const held = run.step(1, [], {transitions: [closeout(1, {seats: [ADA]})]}, {routeOf: () => 'unreachable'});
        expect(held.wakes).toEqual([]);
        expect(Object.values(held.ledger.pendingMerges)).toHaveLength(1);

        // Parent re-observed with an open sub before ADA's route recovers: held closeout clears
        const cleared = run.step(2, [], {
            snapshot: {...state(2, []).snapshot, openSubs: {'acme/app#100': iso(2)}}
        }, {routeOf: () => 'unreachable'});
        expect(cleared.ledger.pendingMerges).toEqual({});

        // ADA becomes reachable while sub is still open: zero stale closeout wake
        expect(run.step(3, [], {
            snapshot: {...state(3, []).snapshot, openSubs: {'acme/app#100': iso(2)}}
        }, {routeOf: () => 'reachable'}).wakes).toEqual([]);

        // Open sub closes again with a new closedAt: new episode wakes ADA once
        const reclosed = run.step(4, [], {transitions: [closeout(4, {seats: [ADA], episode: iso(4)})]}, {routeOf: () => 'reachable'});
        expect(reclosed.wakes).toEqual([expect.objectContaining({to: ADA, kind: 'closeout', head: null, episode: iso(4)})]);
    });

    test('AC-3: baseline and quiet rounds admit zero closeout wakes', () => {
        const initialBaseline = journey().step(0, [], {transitions: [closeout(0)]});
        expect(initialBaseline.wakes).toEqual([]);
        expect(initialBaseline.ledger.pendingMerges).toEqual({});

        const quietRun = journey();
        quietRun.step(0, []);
        const quietStep = quietRun.step(1, [], {transitions: [closeout(1)]}, {quiet: true});
        expect(quietStep.wakes).toEqual([]);
        expect(quietStep.ledger.pendingMerges).toEqual({});
    });
});

test.describe('openWorkWakes — known-presence rotation tiers and ownerless silence handoff (#2003)', () => {
    test('rotation prioritizes online/idle seats, retains dark-reachable cold wakes ahead of neverConnected/absent and same-lab fallback, and preserves unavailable-presence fallback', () => {
        const
            GEMINI                 = '@neo-gemini',
            NEVER                  = '@neo-never-connected',
            roster                 = [ADA, GPT, GEMINI],
            outside                = {kind: 'outside', seat: null, login: 'contributor'},
            offset                 = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0) % roster.length,
            [first, second, third] = [0, 1, 2].map(step => roster[(offset + step) % roster.length]),
            fresh                  = (seats = roster) => {
                const run = journey();
                run.step(0, [{owner: outside, ci: 'pending'}], {}, {rotationSeats: seats});
                return run
            };

        // Active (online/idle) beats dark-but-reachable hashed seat and absent
        expect(fresh().step(1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster,
            seatPresence : {[first]: 'reachable', [second]: 'active', [third]: 'inactive'},
            absentSeats  : [third]
        }).wakes.map(({to, kind}) => ({to, kind}))).toEqual([{to: second, kind: 'triage-outside'}]);

        // When no active seat qualifies, dark-but-reachable cold wake beats absent seats
        expect(fresh().step(1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster,
            seatPresence : {[first]: 'reachable', [second]: 'inactive', [third]: 'inactive'},
            absentSeats  : [second, third]
        }).wakes.map(wake => wake.to)).toEqual([first]);

        // Registered neverConnected seat (inactive) yields to online/idle AND to dark-reachable cold wake,
        // and still falls back cleanly when neither tier qualifies or when presence is unavailable
        const
            neverRoster = [NEVER, ADA, GPT],
            neverOffset = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0) % neverRoster.length,
            hashedNever = neverRoster[neverOffset],
            // Arrange roster so the plain hash lands on NEVER
            ordered     = neverOffset === 0 ? [NEVER, ADA, GPT] : neverOffset === 1 ? [ADA, NEVER, GPT] : [ADA, GPT, NEVER];
        expect(hashedNever).toBeDefined();

        // Active (online/idle) beats neverConnected even when hash lands on neverConnected
        expect(fresh(ordered).step(1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: ordered,
            seatPresence : {[NEVER]: 'inactive', [ADA]: 'active', [GPT]: 'reachable'}
        }).wakes.map(wake => wake.to)).toEqual([ADA]);

        // Dark-but-reachable cold wake beats neverConnected when no online/idle seat qualifies
        expect(fresh(ordered).step(1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: ordered,
            seatPresence : {[NEVER]: 'inactive', [ADA]: 'inactive', [GPT]: 'reachable'},
            absentSeats  : [ADA]
        }).wakes.map(wake => wake.to)).toEqual([GPT]);

        // When neither active nor dark-reachable qualifies, routine review waits instead of picking inactive seats
        expect(fresh(ordered).step(1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: ordered,
            seatPresence : {[NEVER]: 'inactive', [ADA]: 'inactive', [GPT]: 'inactive'},
            absentSeats  : [ADA, GPT]
        }).wakes, 'all-inactive waits (#2576 / ADR 0043 §2.4.2)').toEqual([]);

        // When presence is unavailable (null), existing plain hash fallback stands
        expect(fresh(ordered).step(1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: ordered,
            seatPresence : null
        }).wakes.map(wake => wake.to)).toEqual([NEVER]);

        // When every non-same-lab seat is dark-but-reachable and only same-lab is online, non-same-lab cold wake still wins
        const
            families   = {[ADA]: 'claude', [GEMINI]: 'gemini', [GPT]: 'gpt'},
            namedGpt   = {owner: outside, ci: 'green', disclosedFamilies: ['gpt']},
            coldNonLab = fresh().step(1, [namedGpt], {}, {
                rotationSeats: roster, seatFamilies: families,
                seatPresence : {[ADA]: 'reachable', [GEMINI]: 'reachable', [GPT]: 'active'}
            });
        expect([ADA, GEMINI]).toContain(coldNonLab.wakes[0]?.to);

        // When every non-same-lab seat is absent/inactive, routine review waits rather than waiving family independence
        const absentNonLab = fresh().step(1, [namedGpt], {}, {
            rotationSeats: roster, seatFamilies: families,
            seatPresence : {[ADA]: 'inactive', [GEMINI]: 'inactive', [GPT]: 'active'},
            absentSeats  : [ADA, GEMINI]
        });
        expect(absentNonLab.wakes, 'no same-lab fallback (#2576 / ADR 0043 §2.4.2)').toEqual([]);

        // When every seat is inactive/absent, routine review waits with 0 wakes
        expect(fresh().step(1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster,
            seatPresence : {[first]: 'inactive', [second]: 'inactive', [third]: 'inactive'},
            absentSeats  : roster
        }).wakes, 'all-absent waits (#2576 / ADR 0043 §2.4.2)').toEqual([])
    });

    test('admitted ownerless rotation slots hand off once on delivery-certified silence without looping or changing named-holder escalations', () => {
        const
            GEMINI                 = '@neo-gemini',
            roster                 = [ADA, GPT, GEMINI],
            outside                = {kind: 'outside', seat: null, login: 'contributor'},
            offset                 = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0) % roster.length,
            [first, second, third] = [0, 1, 2].map(step => roster[(offset + step) % roster.length]),
            silentMinutes          = ROTATION_SILENT_MS / 60000,
            run                    = journey(),
            slot                   = () => Object.values(run.ledger().holding)[0],
            allCold                = Object.fromEntries(roster.map(seat => [seat, 'reachable']));

        run.step(0, [{owner: outside, ci: 'pending'}], {}, {rotationSeats: roster});
        const [initial] = run.step(1, [{owner: outside, ci: 'green'}], {}, {rotationSeats: roster, seatPresence: allCold}).wakes;
        expect(initial.to).toBe(first);
        Object.assign(slot(), {messageId: 'MESSAGE:rot-1', attempts: 2});

        // Young delivery, non-delivered verdict, missing verdict, or quiet round produce zero handoff
        expect(run.step(1 + silentMinutes - 1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster, deliveries: {'MESSAGE:rot-1': {state: 'delivered', at: iso(1)}}
        }).wakes).toEqual([]);
        expect(run.step(1 + silentMinutes, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster, deliveries: {'MESSAGE:rot-1': {state: 'failed', at: iso(1)}}
        }).wakes).toEqual([]);
        expect(run.step(1 + silentMinutes + 1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster, deliveries: {}
        }).wakes).toEqual([]);
        expect(run.step(1 + silentMinutes + 2, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster, quiet: true, deliveries: {'MESSAGE:rot-1': {state: 'delivered', at: iso(1)}}
        }).wakes).toEqual([]);

        // Confirmed delivery past ROTATION_SILENT_MS hands off, preferring an active unwoken seat over a dark-reachable seat
        const handoff1 = run.step(1 + silentMinutes + 3, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster,
            seatPresence : {[first]: 'reachable', [second]: 'reachable', [third]: 'active'},
            deliveries   : {'MESSAGE:rot-1': {state: 'delivered', at: iso(1)}}
        });
        expect(handoff1.wakes.map(({to, kind, episode}) => ({to, kind, episode})))
            .toEqual([{to: third, kind: 'triage-outside', episode: initial.episode}]);
        expect(slot()).toMatchObject({status: 'admitted', handedFrom: [first]});
        expect(slot()).not.toHaveProperty('attempts');

        // Next seat receives its own full ROTATION_SILENT_MS window measured from its own delivery timestamp
        Object.assign(slot(), {messageId: 'MESSAGE:rot-2'});
        const delivered2 = 1 + silentMinutes + 4;
        expect(run.step(delivered2 + silentMinutes - 1, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster, deliveries: {'MESSAGE:rot-2': {state: 'delivered', at: iso(delivered2)}}
        }).wakes).toEqual([]);

        // Past second delivery's ROTATION_SILENT_MS, hands off to the last unwoken seat (even if dark+reachable)
        const handoff2 = run.step(delivered2 + silentMinutes, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster,
            seatPresence : {[first]: 'reachable', [second]: 'reachable', [third]: 'active'},
            deliveries   : {'MESSAGE:rot-2': {state: 'delivered', at: iso(delivered2)}}
        });
        expect(handoff2.wakes.map(({to, episode}) => ({to, episode}))).toEqual([{to: second, episode: initial.episode}]);
        expect(slot()).toMatchObject({status: 'admitted', wake: {to: second}, handedFrom: [first, third]});

        // Once every eligible seat is in handedFrom, silence produces zero duplicate wakes or re-pick loops
        Object.assign(slot(), {messageId: 'MESSAGE:rot-3'});
        const delivered3 = delivered2 + silentMinutes + 1;
        expect(run.step(delivered3 + silentMinutes + 10, [{owner: outside, ci: 'green'}], {}, {
            rotationSeats: roster, deliveries: {'MESSAGE:rot-3': {state: 'delivered', at: iso(delivered3)}}
        }).wakes).toEqual([]);
        expect(slot()).toMatchObject({status: 'admitted', wake: {to: second}, handedFrom: [first, third]});

        // Existing holder wakes still wait for HOLDER_SILENT_MS (4h), never escalating at ROTATION_SILENT_MS
        const held = journey();
        held.step(0, [{ci: 'pending'}], {}, {rotationSeats: roster});
        held.step(1, [{ci: 'red'}], {}, {rotationSeats: roster});
        Object.values(held.ledger().holding)[0].messageId = 'MESSAGE:holder-1';
        expect(held.step(1 + silentMinutes + 10, [{ci: 'red'}], {}, {
            rotationSeats: roster, deliveries: {'MESSAGE:holder-1': {state: 'delivered', at: iso(1)}}
        }).wakes).toEqual([]);

        // Named-holder escalation (holder-silent) does NOT re-escalate on 30-minute delivery silence while both seats stay present,
        // while absence-based handoff of that escalation remains intact
        const
            reviewRow = {ci: 'green', requested: [GPT]},
            escRoster = [ADA, GPT, GEMINI],
            escRun    = journey();
        escRun.step(0, [{ci: 'pending'}], {}, {rotationSeats: escRoster});
        const [reviewWake] = escRun.step(1, [reviewRow], {}, {rotationSeats: escRoster}).wakes;
        expect(reviewWake).toMatchObject({to: GPT, role: 'reviewer', kind: 'review'});
        Object.values(escRun.ledger().holding)[0].messageId = 'MESSAGE:review-1';

        const [escWake] = escRun.step(242, [reviewRow], {}, {
            rotationSeats: escRoster,
            deliveries   : {'MESSAGE:review-1': {state: 'delivered', at: iso(2)}}
        }).wakes;
        expect(escWake).toMatchObject({role: 'rotation', kind: 'holder-silent', holder: GPT});
        const escEntry = Object.values(escRun.ledger().holding).find(entry => entry.wake.kind === 'holder-silent');
        escEntry.messageId = 'MESSAGE:esc-1';

        // 30+ minutes after holder-silent delivery with review still open and both seats present: zero further wakes
        expect(escRun.step(243 + silentMinutes, [reviewRow], {}, {
            rotationSeats: escRoster,
            deliveries   : {
                'MESSAGE:review-1': {state: 'delivered', at: iso(2)},
                'MESSAGE:esc-1'   : {state: 'delivered', at: iso(243)}
            }
        }).wakes).toEqual([]);

        // Absence-based handoff for the named-holder escalation still moves it to the other present seat
        const escHandoff = escRun.step(244 + silentMinutes, [reviewRow], {}, {
            rotationSeats: escRoster,
            absentSeats  : [escWake.to],
            deliveries   : {
                'MESSAGE:review-1': {state: 'delivered', at: iso(2)},
                'MESSAGE:esc-1'   : {state: 'delivered', at: iso(243)}
            }
        });
        expect(escHandoff.wakes.map(({kind, holder, to}) => ({kind, holder, to}))).toEqual([{
            kind  : 'holder-silent',
            holder: GPT,
            to    : escWake.to === ADA ? GEMINI : ADA
        }])
    });

    test('rotation review wakes exclude the repairing seat and unioned author families (#1765)', () => {
        const
            VEGA     = '@neo-opus-vega',
            outside  = {kind: 'outside', seat: null, login: 'contributor'},
            families = {[ADA]: 'claude', [VEGA]: 'claude', [GPT]: 'gpt'},
            offset   = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'review'])).digest().readUInt32BE(0) % 3,
            // Ensure plain hash pick lands on ADA (repairing seat) while VEGA is same-family and GPT is the only eligible seat
            roster   = Object.assign([], {[offset]: ADA, [(offset + 1) % 3]: VEGA, [(offset + 2) % 3]: GPT}),
            approval = {reviewer: ADA, reviewerId: '201', state: 'APPROVED', onHead: true},
            repaired = {
                owner        : outside,
                ci           : 'green',
                reviews      : [approval],
                opinions     : [approval],
                outsideRepair: completeOutsideRepair(HEAD, {repairSeats: [ADA], repairAuthorIds: ['201']})
            },
            run      = journey();

        run.step(0, [{...repaired, ci: 'pending', reviews: [], opinions: []}], {}, {rotationSeats: roster, seatFamilies: families});
        const woken = run.step(1, [repaired], {}, {rotationSeats: roster, seatFamilies: families}).wakes;
        expect(woken.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: GPT, role: 'rotation', kind: 'review'}]);
    });
});

test.describe('openWorkWakes — capacity-aware eligible routine reviewer routing, Fable reservation, and replays (#2576)', () => {
    const
        DOROTHY  = '@neo-dot-dorothy',
        CLIO     = '@neo-fable-clio',
        MNEMO    = '@neo-fable-mnemosyne',
        JULIA    = '@neo-gemini-julia',
        outside  = {kind: 'outside', seat: null, login: 'contributor'},
        families = {[ADA]: 'claude', [DOROTHY]: 'gpt', [GPT]: 'gpt', [JULIA]: 'gemini', [CLIO]: 'claude', [MNEMO]: 'claude'},
        reqEvent = (reviewerLogin, actorLogin, atTime = iso(0)) => ({
            kind    : 'requested',
            id      : `REQ_${reviewerLogin}_${actorLogin}`,
            at      : atTime,
            actor   : {id: `U_${actorLogin}`, kind: 'User', login: actorLogin},
            reviewer: {id: `U_${reviewerLogin}`, kind: 'User', login: reviewerLogin},
            head    : null
        }),
        records  = events => ({
            source          : {apiBase: 'https://api.github.com', repo: 'neomjs/neo', prId: 'PR_24948', number: 24948},
            historyCoverage : 'complete',
            opinionsComplete: true,
            events,
            approvals       : []
        });

    test('exports default weights and routine kinds, enforces same-family exclusion, unknown availability, and Fable reservation before weight', () => {
        expect(DEFAULT_ROUTINE_REVIEW_WEIGHTS).toEqual({[DOROTHY]: 2});
        expect(ROUTINE_COMMUNITY_REVIEW_KINDS).toEqual(['triage-outside', 'review']);

        const baseRow = {repo: 'neomjs/neo', number: 500, head: HEAD};

        // OpenAI/GPT disclosed author excludes Dorothy even with 2x weight; only non-GPT Ada qualifies
        expect(selectRoutineReviewSeat({
            row         : baseRow,
            kind        : 'triage-outside',
            roster      : [DOROTHY, ADA],
            sameLab     : [DOROTHY],
            seatPresence: {[DOROTHY]: 'active', [ADA]: 'active'}
        })).toEqual({seat: ADA, reason: null, candidates: [ADA]});

        // When only same-lab seats remain -> explicit no-eligible-seat (NEVER waive family independence)
        expect(selectRoutineReviewSeat({
            row         : baseRow,
            kind        : 'triage-outside',
            roster      : [DOROTHY, GPT],
            sameLab     : [DOROTHY, GPT],
            seatPresence: {[DOROTHY]: 'active', [GPT]: 'active'}
        })).toEqual({seat: null, reason: 'no-eligible-seat', candidates: []});

        // Explicit seatPresence treats 'unknown', 'inactive', or missing seats (including {}) as strictly ineligible
        expect(selectRoutineReviewSeat({
            row         : baseRow,
            kind        : 'triage-outside',
            roster      : [DOROTHY, ADA],
            seatPresence: {[DOROTHY]: 'unknown', [ADA]: 'inactive'}
        })).toEqual({seat: null, reason: 'no-eligible-seat', candidates: []});
        expect(selectRoutineReviewSeat({
            row         : baseRow,
            kind        : 'triage-outside',
            roster      : [DOROTHY, ADA],
            seatPresence: {}
        })).toEqual({seat: null, reason: 'no-eligible-seat', candidates: []});

        // Reserved Fable seats are excluded even when they are the ONLY active seats
        expect(selectRoutineReviewSeat({
            row         : baseRow,
            kind        : 'triage-outside',
            roster      : [CLIO, MNEMO],
            seatPresence: {[CLIO]: 'active', [MNEMO]: 'active'}
        })).toEqual({seat: null, reason: 'no-eligible-seat', candidates: []});

        // Exhausted, absent, unreachable, or non-positive weight seats are ineligible
        expect(selectRoutineReviewSeat({
            row           : baseRow,
            kind          : 'triage-outside',
            roster        : [DOROTHY, ADA, JULIA],
            exhaustedUntil: {[DOROTHY]: at(60)},
            absentSeats   : [ADA],
            routeOf       : seat => seat === JULIA ? 'unreachable' : 'reachable',
            now           : at(10)
        })).toEqual({seat: null, reason: 'no-eligible-seat', candidates: []});
        expect(selectRoutineReviewSeat({
            row           : baseRow,
            kind          : 'triage-outside',
            roster        : [DOROTHY, ADA],
            routineWeights: {[DOROTHY]: 0}
        })).toEqual({seat: ADA, reason: null, candidates: [ADA]})
    });

    test('gives Dorothy ~2x deterministic routine exposure under equal eligibility, prioritizes WIP load first, balances simultaneous PRs in-round, and supports reducible weights', () => {
        const
            roster       = [ADA, DOROTHY],
            seatPresence = {[ADA]: 'active', [DOROTHY]: 'active'};
        let dorothyPicks = 0, adaPicks = 0;

        for (let number = 1; number <= 300; number++) {
            const pick = selectRoutineReviewSeat({
                row : {repo: 'neomjs/neo', number, head: HEAD},
                kind: 'triage-outside',
                roster,
                seatPresence
            });
            if (pick.seat === DOROTHY) dorothyPicks++;
            else if (pick.seat === ADA) adaPicks++
        }

        const ratio = dorothyPicks / adaPicks;
        expect(dorothyPicks + adaPicks).toBe(300);
        expect(dorothyPicks).toBeLessThan(300);
        expect(ratio).toBeGreaterThan(1.7);
        expect(ratio).toBeLessThan(2.3);

        // WIP load-first beats 2x weight: Dorothy at WIP 1 yields to Ada at WIP 0 across all PR numbers
        for (let number = 1; number <= 20; number++) {
            expect(selectRoutineReviewSeat({
                row       : {repo: 'neomjs/neo', number, head: HEAD},
                kind      : 'triage-outside',
                roster,
                seatPresence,
                reviewLoad: {[DOROTHY]: 1}
            }).seat).toBe(ADA)
        }

        // Reducible weight: setting Dorothy to weight 1 restores ~1:1 split
        let reducedDorothy = 0, reducedAda = 0;
        for (let number = 1; number <= 300; number++) {
            const pick = selectRoutineReviewSeat({
                row           : {repo: 'neomjs/neo', number, head: HEAD},
                kind          : 'triage-outside',
                roster,
                seatPresence,
                routineWeights: {[DOROTHY]: 1}
            });
            if (pick.seat === DOROTHY) reducedDorothy++;
            else if (pick.seat === ADA) reducedAda++
        }
        const reducedRatio = reducedDorothy / reducedAda;
        expect(reducedRatio).toBeGreaterThan(0.8);
        expect(reducedRatio).toBeLessThan(1.25);

        // In-round WIP balancing: two untouched outside PRs arriving in one pulse split 1 to Dorothy (via relay) and 1 to Ada
        const dorothyActivityRow = {
            repo : 'neomjs/neo', number: 600, owner: outside, draft: true, ci: 'pending',
            turns: [{at: iso(0), by: 'login:neo-dot-dorothy', member: true}]
        };
        const run = journey();
        run.step(0, [
            dorothyActivityRow,
            {repo: 'neomjs/neo', number: 601, owner: outside, ci: 'pending'},
            {repo: 'neomjs/neo', number: 602, owner: outside, ci: 'pending'}
        ], {}, {rotationSeats: roster, seatPresence});

        const balanced = run.step(1, [
            dorothyActivityRow,
            {repo: 'neomjs/neo', number: 601, owner: outside, ci: 'green'},
            {repo: 'neomjs/neo', number: 602, owner: outside, ci: 'green'}
        ], {}, {rotationSeats: roster, seatPresence});

        expect(balanced.wakes.map(wake => wake.requestReviewer ?? wake.to).sort()).toEqual([DOROTHY, ADA]);
        expect(balanced.wakes.every(wake => wake.to === ADA)).toBe(true);
        expect(balanced.wakes.filter(wake => wake.requestReviewer === DOROTHY)).toHaveLength(1)
    });

    test('excludes stale rows from active WIP load and counts changed-head begun reviews before weight', () => {
        const
            HEAD_2       = 'b'.repeat(40),
            roster       = [ADA, DOROTHY],
            seatPresence = {[ADA]: 'active', [DOROTHY]: 'active'},
            run          = journey();

        // Dorothy has a begun changed-head review on the first open row (not approved on HEAD_2) -> WIP 1, so the second row picks Ada
        run.step(0, [
            {repo: 'neomjs/neo', number: 701, head: HEAD_2, owner: outside, ci: 'pending',
                reviews : [{reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: false, bot: false}],
                opinions: [{reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: false, bot: false, at: iso(0)}]},
            {repo: 'neomjs/neo', number: 702, head: HEAD, owner: outside, ci: 'pending'}
        ], {}, {rotationSeats: roster, seatPresence});

        const picked = run.step(1, [
            {repo: 'neomjs/neo', number: 701, head: HEAD_2, owner: outside, ci: 'pending',
                reviews : [{reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: false, bot: false}],
                opinions: [{reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: false, bot: false, at: iso(0)}]},
            {repo: 'neomjs/neo', number: 702, head: HEAD, owner: outside, ci: 'green'}
        ], {}, {rotationSeats: roster, seatPresence});

        expect(picked.wakes.map(({number, to, requestReviewer = null}) => ({number, to, requestReviewer})))
            .toEqual([{number: 702, to: ADA, requestReviewer: null}]);

        // When the earlier row is stale (observed 10 minutes ago > 5m STALE_AFTER_MS), it does not count toward Dorothy's WIP
        const staleRun = journey();
        staleRun.step(0, [{repo: 'neomjs/neo', number: 702, head: HEAD, owner: outside, ci: 'pending'}], {}, {rotationSeats: roster, seatPresence});
        const staleResult = staleRun.step(10, [
            {repo: 'neomjs/neo', number: 700, head: HEAD, owner: outside, draft: true, ci: 'pending', observedAt: iso(10),
                turns: [{at: iso(5), by: 'login:neo-dot-dorothy', member: true}]},
            {repo: 'neomjs/neo', number: 701, head: HEAD_2, owner: outside, ci: 'pending', observedAt: iso(0), requested: [DOROTHY]},
            {repo: 'neomjs/neo', number: 702, head: HEAD, owner: outside, ci: 'green', observedAt: iso(10)}
        ], {}, {rotationSeats: roster, seatPresence, routineWeights: {[DOROTHY]: 100, [ADA]: 1}});

        expect(staleResult.wakes.map(({number, to, requestReviewer}) => ({number, to, requestReviewer})))
            .toEqual([{number: 702, to: ADA, requestReviewer: DOROTHY}])
    });

    test('reserves Fable from automatic routing, waits cleanly when no eligible seat exists, and wakes once an eligible seat arrives', () => {
        const
            run = journey(),
            pr  = {repo: 'neomjs/neo', number: 801, owner: outside, disclosedFamilies: ['gpt'], ci: 'green'};

        run.step(0, [{...pr, ci: 'pending'}], {}, {rotationSeats: [CLIO, MNEMO, DOROTHY], seatFamilies: families});

        // Only Fable (reserved) and Dorothy (same-lab GPT) are active -> 0 wakes, slot held pending with '@rotation'
        const waiting = run.step(1, [pr], {}, {
            rotationSeats: [CLIO, MNEMO, DOROTHY],
            seatFamilies : families,
            seatPresence : {[CLIO]: 'active', [MNEMO]: 'active', [DOROTHY]: 'active'}
        });
        expect(waiting.wakes).toEqual([]);
        expect(Object.values(waiting.ledger.holding)[0]).toMatchObject({status: 'pending', wake: {to: '@rotation', kind: 'triage-outside'}});

        // Once eligible non-Fable cross-family Julia becomes active, the pending slot wakes cleanly once
        const woken = run.step(2, [pr], {}, {
            rotationSeats: [CLIO, MNEMO, DOROTHY, JULIA],
            seatFamilies : families,
            seatPresence : {[CLIO]: 'active', [MNEMO]: 'active', [DOROTHY]: 'active', [JULIA]: 'active'}
        });
        expect(woken.wakes.map(({to, kind}) => ({to, kind}))).toEqual([{to: JULIA, kind: 'triage-outside'}]);

        // Explicit named Fable second read (actor !== reviewer) still wakes the named Fable seat
        const namedFable = journey();
        namedFable.step(0, [{repo: 'neomjs/neo', number: 802, owner: outside, ci: 'pending'}], {}, {rotationSeats: [ADA, CLIO]});
        const fableWake = namedFable.step(1, [{
            repo         : 'neomjs/neo',
            number       : 802,
            owner        : outside,
            ci           : 'green',
            requested    : [CLIO],
            reviewRecords: records([reqEvent('neo-fable-clio', 'neo-opus-ada')])
        }], {}, {rotationSeats: [ADA, CLIO]});
        expect(fableWake.wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: CLIO, role: 'reviewer', kind: 'review'}])
    });

    test('deterministic replay: neomjs/neo#24948 (unstarted Fable self-request suppressed -> handoff to Dorothy -> single owner -> CR -> Round 2 -> green approval)', () => {
        const
            HEAD_2       = 'b'.repeat(40),
            roster       = [MNEMO, CLIO, DOROTHY, ADA],
            seatPresence = {[MNEMO]: 'active', [CLIO]: 'active', [DOROTHY]: 'active', [ADA]: 'active'},
            opts         = {rotationSeats: roster, seatFamilies: families, seatPresence},
            selfReqMnemo = records([reqEvent('neo-fable-mnemosyne', 'neo-fable-mnemosyne')]),
            run          = journey();

        // Step 0: PR opens with pending CI
        run.step(0, [{repo: 'neomjs/neo', number: 24948, head: HEAD, owner: outside, ci: 'pending'}], {}, opts);

        // Step 1: Green PR carries an unstarted Fable self-request -> suppressed, never wakes Mnemosyne/Clio; routes to eligible routine seat
        const step1 = run.step(1, [{
            repo     : 'neomjs/neo', number: 24948, head: HEAD, owner: outside, ci: 'green',
            requested: [MNEMO], reviewRecords: selfReqMnemo
        }], {}, opts);
        expect(step1.wakes).toHaveLength(1);
        expect([DOROTHY, ADA]).toContain(step1.wakes[0].to);
        expect([MNEMO, CLIO]).not.toContain(step1.wakes[0].to);

        // Step 2: Explicit handoff removes Mnemosyne and requests Dorothy -> single visible review owner Dorothy, zero load on Mnemosyne
        const handoffRow = {
            repo     : 'neomjs/neo', number: 24948, head: HEAD, owner: outside, ci: 'green',
            requested: [DOROTHY], reviews: [], opinions: [], observedAt: iso(2)
        };
        const step2 = run.step(2, [handoffRow], {}, opts);
        expect(step2.wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: DOROTHY, role: 'reviewer', kind: 'review'}]);
        const loadAtHandoff = projectActiveReviewLoad([handoffRow], {seatFamilies: families});
        expect(loadAtHandoff.has(MNEMO)).toBe(false);
        expect(loadAtHandoff.get(DOROTHY).open).toBe(1);

        // Step 3: Dorothy posts CHANGES_REQUESTED on H1 -> custody returns cleanly to author (0 wakes)
        const crOnH1 = {reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: true, bot: false};
        expect(run.step(3, [{
            repo     : 'neomjs/neo', number: 24948, head: HEAD, owner: outside, ci: 'green',
            requested: [], reviews: [crOnH1], opinions: [crOnH1]
        }], {}, opts).wakes).toEqual([]);

        // Step 4: Author pushes H2 (CI pending) -> 0 wakes while checks run; Dorothy preserves changed-head load
        const crPast    = {reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: false, bot: false};
        const h2Pending = {
            repo     : 'neomjs/neo', number: 24948, head: HEAD_2, owner: outside, ci: 'pending',
            requested: [], reviews: [crPast], opinions: [crPast], observedAt: iso(4)
        };
        expect(run.step(4, [h2Pending], {}, opts).wakes).toEqual([]);
        expect(projectActiveReviewLoad([h2Pending], {seatFamilies: families}).get(DOROTHY))
            .toMatchObject({open: 1, begun: 1, changedHead: 1});

        // Step 5: H2 turns green -> Round 2 returns ONLY to Dorothy
        const step5 = run.step(5, [{
            repo     : 'neomjs/neo', number: 24948, head: HEAD_2, owner: outside, ci: 'green',
            requested: [], reviews: [crPast], opinions: [crPast]
        }], {}, opts);
        expect(step5.wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: DOROTHY, role: 'reviewer', kind: 'review'}]);

        // Step 6: Dorothy approves exact H2 green -> operator merge unlocked, 0 further wakes
        const approvedH2 = {reviewer: DOROTHY, state: 'APPROVED', onHead: true, bot: false};
        const finalRow   = {
            repo         : 'neomjs/neo', number: 24948, head: HEAD_2, owner: outside, ci: 'green', mergeable: 'MERGEABLE',
            draft        : false, requested: [], reviews: [crPast, approvedH2], opinions: [approvedH2],
            outsideRepair: completeOutsideRepair(HEAD_2), blockedTargets: [], targetsComplete: true
        };
        expect(holderOf(finalRow, {seatFamilies: families})).toEqual({role: 'operator', kind: 'merge', ids: []});
        expect(run.step(6, [finalRow], {}, opts).wakes).toEqual([])
    });

    test('deterministic replay: neomjs/neo#24903 (pending CI single owner Ada, no duplicate automatic request, formal CR -> author -> Round 2 returns solely to Ada)', () => {
        const
            HEAD_2       = 'b'.repeat(40),
            roster       = [ADA, DOROTHY, JULIA],
            seatPresence = {[ADA]: 'active', [DOROTHY]: 'active', [JULIA]: 'active'},
            opts         = {rotationSeats: roster, seatFamilies: families, seatPresence},
            run          = journey();

        // Step 0: PR opens with Ada explicitly requested while CI is pending -> 0 wakes during pending CI, no rotation takeover
        expect(run.step(0, [{repo: 'neomjs/neo', number: 24903, head: HEAD, owner: outside, ci: 'pending', requested: [ADA]}], {}, opts).wakes).toEqual([]);

        // Step 1: Ada posts early formal CHANGES_REQUESTED during pending CI -> custody returns cleanly to author, zero second reviewer wake
        const adaCr = {reviewer: ADA, state: 'CHANGES_REQUESTED', onHead: true, bot: false};
        expect(run.step(1, [{repo: 'neomjs/neo', number: 24903, head: HEAD, owner: outside, ci: 'pending', requested: [], reviews: [adaCr], opinions: [adaCr]}], {}, opts).wakes)
            .toEqual([]);

        // Step 2: Author pushes H2 and CI turns green -> returns cleanly ONLY to Ada (never wakes Dorothy or Julia)
        const adaCrPast = {reviewer: ADA, state: 'CHANGES_REQUESTED', onHead: false, bot: false};
        const round2    = run.step(2, [{
            repo     : 'neomjs/neo', number: 24903, head: HEAD_2, owner: outside, ci: 'green',
            requested: [ADA], reviews: [adaCrPast], opinions: [adaCrPast]
        }], {}, opts);
        expect(round2.wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: ADA, role: 'reviewer', kind: 'review'}])
    });

    test('deterministic replay: neomjs/neo#24944 (early evidence-backed formal CR during pending CI -> author single-push fix; premature APPROVED blocked; exact-head green approval unlocks merge)', () => {
        const
            HEAD_2       = 'b'.repeat(40),
            roster       = [DOROTHY, ADA],
            seatPresence = {[DOROTHY]: 'active', [ADA]: 'active'},
            opts         = {rotationSeats: roster, seatFamilies: families, seatPresence},
            run          = journey();

        // Step 0: Outside PR with pending CI
        run.step(0, [{repo: 'neomjs/neo', number: 24944, head: HEAD, owner: outside, ci: 'pending'}], {}, opts);

        // Step 1: Dorothy holds concrete evidence and posts formal CHANGES_REQUESTED during pending CI -> custody to author, 0 wakes
        const earlyCr  = {reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: true, bot: false};
        const earlyRow = {
            repo         : 'neomjs/neo', number: 24944, head: HEAD, owner: outside, ci: 'pending', mergeable: 'MERGEABLE',
            draft        : false, requested: [], reviews: [earlyCr], opinions: [earlyCr],
            outsideRepair: completeOutsideRepair(HEAD), blockedTargets: [], targetsComplete: true
        };
        expect(holderOf(earlyRow, {seatFamilies: families})).toEqual({role: 'author', kind: 'address-changes', ids: []});
        expect(run.step(1, [earlyRow], {}, opts).wakes).toEqual([]);

        // Step 2: Author pushes single fix H2; premature APPROVED during pending CI NEVER unlocks merge
        const crPast     = {reviewer: DOROTHY, state: 'CHANGES_REQUESTED', onHead: false, bot: false};
        const premature  = {reviewer: DOROTHY, state: 'APPROVED', onHead: true, bot: false};
        const pendingApp = {
            repo         : 'neomjs/neo', number: 24944, head: HEAD_2, owner: outside, ci: 'pending', mergeable: 'MERGEABLE',
            draft        : false, requested: [], reviews: [crPast, premature], opinions: [premature],
            outsideRepair: completeOutsideRepair(HEAD_2), blockedTargets: [], targetsComplete: true
        };
        expect(holderOf(pendingApp, {seatFamilies: families})).toEqual({role: 'none', kind: null, ids: []});
        expect(run.step(2, [{repo: 'neomjs/neo', number: 24944, head: HEAD_2, owner: outside, ci: 'pending', reviews: [crPast], opinions: [crPast]}], {}, opts).wakes)
            .toEqual([]);

        // Step 3: H2 turns green -> Round 2 wakes ONLY Dorothy
        const round2 = run.step(3, [{repo: 'neomjs/neo', number: 24944, head: HEAD_2, owner: outside, ci: 'green', reviews: [crPast], opinions: [crPast]}], {}, opts);
        expect(round2.wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: DOROTHY, role: 'reviewer', kind: 'review'}]);

        // Step 4: Exact-head green APPROVED unlocks operator merge
        const greenApp = {...pendingApp, ci: 'green'};
        expect(holderOf(greenApp, {seatFamilies: families})).toEqual({role: 'operator', kind: 'merge', ids: []});
        expect(run.step(4, [greenApp], {}, opts).wakes).toEqual([])
    });

    test('deriveGithubSeatAvailability scans opinions, turns, and reviewRecords within window and fails closed without recent activity (#2576)', () => {
        expect(DEFAULT_GITHUB_ROUTED_REVIEW_SEATS).toEqual({[DOROTHY]: {family: 'gpt', login: 'neo-dot-dorothy', weight: 2}});
        expect(GITHUB_SEAT_ACTIVE_WINDOW_MS).toBe(24 * 60 * 60 * 1000);

        const nowMs = at(1440);
        // Empty rows -> fail closed inactive
        expect(deriveGithubSeatAvailability([], {now: nowMs})).toEqual({[DOROTHY]: 'inactive'});

        // Stale (>24h), future, or bot-only activity stays inactive
        expect(deriveGithubSeatAvailability([
            {opinions: [{reviewer: 'login:neo-dot-dorothy', at: iso(-1), bot: false}]},
            {turns: [{by: DOROTHY, at: iso(1441), bot: false}]},
            {turns: [{by: 'login:neo-dot-dorothy', at: iso(1439), bot: true}]}
        ], {now: nowMs})).toEqual({[DOROTHY]: 'inactive'});

        // Recent opinion (login: or @handle), turn, reviewRecords actor.login, or kind === 'reviewed' reviewer.login -> active
        for (const sample of [
            {opinions: [{reviewer: 'login:Neo-Dot-Dorothy', at: iso(0), bot: false}]},
            {opinions: [{reviewer: DOROTHY, at: iso(1440), bot: false}]},
            {turns: [{by: 'login:neo-dot-dorothy', at: iso(1000), bot: false}]},
            {reviewRecords: {events: [{kind: 'requested', at: iso(1200), actor: {login: 'neo-dot-dorothy'}, reviewer: {login: 'other'}}]}},
            {reviewRecords: {events: [{kind: 'reviewed', at: iso(1300), actor: {login: 'someone'}, reviewer: {login: 'neo-dot-dorothy'}}]}}
        ]) {
            expect(deriveGithubSeatAvailability([sample], {now: nowMs}), JSON.stringify(sample)).toEqual({[DOROTHY]: 'active'})
        }
    });

    test('relay wake delivery picks a plane-reachable carrier (allowing same-lab fallback, never Fable), holds pending with no carrier, never pins respond(), and credits load to requestReviewer (#2576)', () => {
        const
            dorothyActive = {
                repo : 'neomjs/neo', number: 900, owner: outside, draft: true, ci: 'pending',
                turns: [{at: iso(0), by: 'login:neo-dot-dorothy', member: true}]
            };

        // 1. Claude-disclosed PR with ONLY Ada active on the plane: Dorothy (GPT) is picked as reviewer,
        //    and Ada (Claude, same-lab) serves as relay carrier via same-lab carrier fallback
        const sameLabCarrierRun = journey();
        sameLabCarrierRun.step(0, [
            dorothyActive,
            {repo: 'neomjs/neo', number: 901, owner: outside, disclosedFamilies: ['claude'], ci: 'pending'}
        ], {}, {rotationSeats: [ADA, CLIO], seatFamilies: {[ADA]: 'claude', [CLIO]: 'claude'}, seatPresence: {[ADA]: 'active', [CLIO]: 'active'}});

        const relayed = sameLabCarrierRun.step(1, [
            dorothyActive,
            {repo: 'neomjs/neo', number: 901, owner: outside, disclosedFamilies: ['claude'], ci: 'green'}
        ], {}, {rotationSeats: [ADA, CLIO], seatFamilies: {[ADA]: 'claude', [CLIO]: 'claude'}, seatPresence: {[ADA]: 'active', [CLIO]: 'active'}});

        expect(relayed.wakes).toHaveLength(1);
        expect(relayed.wakes[0]).toMatchObject({to: ADA, kind: 'triage-outside', requestReviewer: DOROTHY});
        const validated = validateOpenWorkObservation({
            repo           : relayed.wakes[0].repo, number: relayed.wakes[0].number, head: relayed.wakes[0].head,
            kind           : relayed.wakes[0].kind, episode: relayed.wakes[0].episode, to: relayed.wakes[0].to,
            requestReviewer: relayed.wakes[0].requestReviewer
        });
        expect(validated.errors).toEqual([]);
        expect(composeOpenWorkWake(validated.observation).subject)
            .toBe(`[open-work:triage-outside] neomjs/neo#901: request ${DOROTHY}'s review`);

        // 2. Later outside comment on the relayed PR is NOT pinned to relay carrier Ada as reviewer (stays rotation respond-comment)
        const commented = sameLabCarrierRun.step(2, [
            dorothyActive,
            {
                repo : 'neomjs/neo', number: 901, owner: outside, disclosedFamilies: ['claude'], ci: 'green',
                turns: [{at: iso(2), by: 'login:contributor', member: false}]
            }
        ], {}, {rotationSeats: [ADA, JULIA], seatFamilies: {[ADA]: 'claude', [JULIA]: 'gemini'}, seatPresence: {[ADA]: 'active', [JULIA]: 'active'}});
        expect(commented.wakes.map(({role, kind}) => ({role, kind}))).toEqual([{role: 'rotation', kind: 'respond-comment'}]);

        // 3. When NO plane-reachable non-Fable carrier exists (only Fable active / Ada inactive), holds pending
        const noCarrierRun = journey();
        noCarrierRun.step(0, [dorothyActive, {repo: 'neomjs/neo', number: 902, owner: outside, ci: 'pending'}], {}, {
            rotationSeats: [CLIO, ADA], seatPresence: {[CLIO]: 'active', [ADA]: 'inactive'}
        });
        const pending = noCarrierRun.step(1, [dorothyActive, {repo: 'neomjs/neo', number: 902, owner: outside, ci: 'green'}], {}, {
            rotationSeats: [CLIO, ADA], seatPresence: {[CLIO]: 'active', [ADA]: 'inactive'}
        });
        expect(pending.wakes).toEqual([]);
        expect(Object.values(pending.ledger.holding)[0]).toMatchObject({status: 'pending', wake: {to: '@rotation'}})
    });

    test('multi-round ledger persistence balances 8 sequential outside PRs across 8 seats (1 each) and releases on head change, close, or GitHub request deduplication (RA-2)', () => {
        const
            seats        = Array.from({length: 8}, (_, index) => `@neo-seat-${index + 1}`),
            seatPresence = Object.fromEntries(seats.map(seat => [seat, 'active'])),
            run          = journey(),
            rows         = [],
            assigned     = [];

        // Baseline pulse 0
        run.step(0, [], {}, {rotationSeats: seats, seatPresence, githubRoutedSeats: {}});

        // 8 consecutive rounds: 1 new untouched outside PR arrives per round, none yet in row.requested
        for (let round = 1; round <= 8; round++) {
            rows.push({repo: 'neomjs/neo', number: 1000 + round, owner: outside, ci: 'green'});
            const res = run.step(round, rows, {}, {rotationSeats: seats, seatPresence, githubRoutedSeats: {}});
            expect(res.wakes, `round ${round}`).toHaveLength(1);
            assigned.push(res.wakes[0].to)
        }

        // Every single one of the 8 seats received exactly 1 PR
        expect(new Set(assigned).size).toBe(8);
        expect(assigned.slice().sort()).toEqual(seats.slice().sort());

        // Release & deduplication test across 2 seats: head change or close releases ledger-seeded load, and
        // reflecting the seat in row.requested does NOT double-count WIP
        const
            TWO_SEATS = [ADA, JULIA],
            twoPres   = {[ADA]: 'active', [JULIA]: 'active'},
            HEAD_2    = 'b'.repeat(40);

        // Head change releases ledger load on the first PR
        const headChangeRun = journey();
        headChangeRun.step(0, [], {}, {rotationSeats: TWO_SEATS, seatPresence: twoPres, githubRoutedSeats: {}});
        const firstPick = headChangeRun.step(1, [{repo: 'neomjs/neo', number: 1101, head: HEAD, owner: outside, ci: 'green'}], {}, {
            rotationSeats: TWO_SEATS, seatPresence: twoPres, githubRoutedSeats: {}, routineWeights: {[ADA]: 100, [JULIA]: 1}
        }).wakes[0].to;
        expect(firstPick).toBe(ADA);
        // First PR moves to HEAD_2 (still pending so no new wake on it) -> Ada's seeded load on HEAD is released, so the next PR picks Ada again (weight 100)
        const afterHeadChange = headChangeRun.step(2, [
            {repo: 'neomjs/neo', number: 1101, head: HEAD_2, owner: outside, ci: 'pending'},
            {repo: 'neomjs/neo', number: 1102, head: HEAD, owner: outside, ci: 'green'}
        ], {}, {rotationSeats: TWO_SEATS, seatPresence: twoPres, githubRoutedSeats: {}, routineWeights: {[ADA]: 100, [JULIA]: 1}});
        expect(afterHeadChange.wakes.map(w => w.to)).toEqual([ADA]);

        // Closed PR (gone from snapshot.rows) releases ledger load on the prior PR
        const closedRun = journey();
        closedRun.step(0, [], {}, {rotationSeats: TWO_SEATS, seatPresence: twoPres, githubRoutedSeats: {}});
        expect(closedRun.step(1, [{repo: 'neomjs/neo', number: 1201, owner: outside, ci: 'green'}], {}, {
            rotationSeats: TWO_SEATS, seatPresence: twoPres, githubRoutedSeats: {}, routineWeights: {[ADA]: 100, [JULIA]: 1}
        }).wakes.map(w => w.to)).toEqual([ADA]);
        expect(closedRun.step(2, [{repo: 'neomjs/neo', number: 1202, owner: outside, ci: 'green'}], {}, {
            rotationSeats: TWO_SEATS, seatPresence: twoPres, githubRoutedSeats: {}, routineWeights: {[ADA]: 100, [JULIA]: 1}
        }).wakes.map(w => w.to)).toEqual([ADA]);

        // Deduplication once row.requested reflects the handed-out seat: Ada stays at WIP 1 (NOT 2), so when Julia also has WIP 1, Ada wins via weight 100
        const dedupRun = journey();
        dedupRun.step(0, [], {}, {rotationSeats: TWO_SEATS, seatPresence: twoPres, githubRoutedSeats: {}});
        expect(dedupRun.step(1, [{repo: 'neomjs/neo', number: 1301, owner: outside, ci: 'green'}], {}, {
            rotationSeats: TWO_SEATS, seatPresence: twoPres, githubRoutedSeats: {}, routineWeights: {[ADA]: 100, [JULIA]: 1}
        }).wakes.map(w => w.to)).toEqual([ADA]);
        // Round 2: first PR now lists requested: [ADA] and second lists requested: [JULIA] -> both at WIP 1 (not Ada=2, Julia=1), so the third picks Ada (weight 100)
        const afterDedup = dedupRun.step(2, [
            {repo: 'neomjs/neo', number: 1301, owner: outside, ci: 'green', requested: [ADA]},
            {repo: 'neomjs/neo', number: 1302, owner: outside, ci: 'green', requested: [JULIA]},
            {repo: 'neomjs/neo', number: 1303, owner: outside, ci: 'green'}
        ], {}, {rotationSeats: TWO_SEATS, seatPresence: twoPres, githubRoutedSeats: {}, routineWeights: {[ADA]: 100, [JULIA]: 1}});
        expect(afterDedup.wakes.find(w => w.number === 1303)?.to).toBe(ADA)
    });

    test('outside approve-runs and respond-comment keep reserved Fable seats and GitHub-only reviewers off routine wakes, wake on arrival, and preserve named second reads (#2810)', () => {
        expect(ROUTINE_OUTSIDE_MAINTAINER_KINDS).toEqual(['approve-runs', 'respond-comment']);

        const
            HEAD_2        = 'b'.repeat(40),
            fableRoster   = [MNEMO, CLIO],
            withJulia     = [MNEMO, CLIO, JULIA],
            withDorothy   = [MNEMO, CLIO, DOROTHY],
            presenceOf    = roster => Object.fromEntries(roster.map(seat => [seat, 'active'])),
            dorothyActive = {
                repo    : 'neomjs/neo',
                number  : 1400,
                owner   : outside,
                ci      : 'pending',
                opinions: [{reviewer: DOROTHY, state: 'COMMENTED', onHead: true, bot: false, at: iso(0)}]
            },
            cases          = [
                ['approve-runs',      {ci: 'red',     runApproval: 'action_required'}, 'approve-runs'],
                ['reply-by-rotation', {ci: 'pending', turns: [{at: iso(1), by: 'login:contributor', member: false}]}, 'respond-comment'],
                ['reply-after-fable', {ci: 'pending', turns: [{at: iso(0), by: CLIO, member: true}, {at: iso(1), by: 'login:contributor', member: false}]}, 'respond-comment']
            ];

        for (const [label, change, expectedKind] of cases) {
            // 1. Only Fable seats (and even with GitHub-active Dorothy in roster) -> hold pending @rotation, zero wakes, zero duplicates on repeat
            for (const blockedRoster of [fableRoster, withDorothy]) {
                const run = journey();
                run.step(0, [dorothyActive, {repo: 'neomjs/neo', number: 1401, owner: outside, ci: 'pending', turns: []}], {}, {
                    rotationSeats: blockedRoster, seatPresence: presenceOf(blockedRoster), seatFamilies: families
                });
                const first = run.step(1, [dorothyActive, {repo: 'neomjs/neo', number: 1401, owner: outside, ...change}], {}, {
                    rotationSeats: blockedRoster, seatPresence: presenceOf(blockedRoster), seatFamilies: families
                });
                expect(first.wakes, `${label} (${blockedRoster.length}) first`).toEqual([]);
                expect(Object.values(first.ledger.holding), `${label} (${blockedRoster.length}) held`)
                    .toEqual([expect.objectContaining({status: 'pending', wake: expect.objectContaining({to: '@rotation', kind: expectedKind})})]);

                const repeat = run.step(2, [dorothyActive, {repo: 'neomjs/neo', number: 1401, owner: outside, ...change}], {}, {
                    rotationSeats: blockedRoster, seatPresence: presenceOf(blockedRoster), seatFamilies: families
                });
                expect(repeat.wakes, `${label} (${blockedRoster.length}) repeat`).toEqual([]);

                // 2. When an eligible non-Fable plane seat arrives (including across a head push for respond-comment), the pending slot wakes once without requestReviewer
                const nextRow = expectedKind === 'respond-comment'
                    ? {repo: 'neomjs/neo', number: 1401, head: HEAD_2, owner: outside, ...change}
                    : {repo: 'neomjs/neo', number: 1401, owner: outside, ...change};
                const arrival = run.step(3, [dorothyActive, nextRow], {}, {
                    rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
                });
                expect(arrival.wakes.map(({to, requestReviewer, kind}) => ({to, requestReviewer: requestReviewer ?? null, kind})), `${label} arrival`)
                    .toEqual([{to: JULIA, requestReviewer: null, kind: expectedKind}]);

                // Repeating after arrival emits zero duplicates
                const afterArrival = run.step(4, [dorothyActive, nextRow], {}, {
                    rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
                });
                expect(afterArrival.wakes, `${label} post-arrival repeat`).toEqual([])
            }

            // 3. When Julia is already eligible alongside Fable seats -> Julia wakes directly (never Clio/Mnemo, never requestReviewer), zero duplicates on repeat
            const direct = journey();
            direct.step(0, [{repo: 'neomjs/neo', number: 1402, owner: outside, ci: 'pending', turns: []}], {}, {
                rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
            });
            const woken = direct.step(1, [{repo: 'neomjs/neo', number: 1402, owner: outside, ...change}], {}, {
                rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
            });
            expect(woken.wakes.map(({to, requestReviewer, kind}) => ({to, requestReviewer: requestReviewer ?? null, kind})), `${label} direct`)
                .toEqual([{to: JULIA, requestReviewer: null, kind: expectedKind}]);
            expect(direct.step(2, [{repo: 'neomjs/neo', number: 1402, owner: outside, ...change}], {}, {
                rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
            }).wakes, `${label} direct repeat`).toEqual([])
        }

        // 4. Direct maintainer-named Fable second review + follow-up reply stay preserved
        const
            namedRecords = records([reqEvent('neo-fable-clio', 'neo-opus-ada')]),
            namedRun     = journey();
        namedRun.step(0, [{repo: 'neomjs/neo', number: 1403, owner: outside, ci: 'pending', requested: [CLIO], reviewRecords: namedRecords, turns: []}], {}, {
            rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
        });
        const namedWakes = namedRun.step(1, [{
            repo         : 'neomjs/neo',
            number       : 1403,
            owner        : outside,
            ci           : 'green',
            requested    : [CLIO],
            reviewRecords: namedRecords,
            turns        : [{at: iso(0), by: CLIO, member: true}, {at: iso(1), by: 'login:contributor', member: false}]
        }], {}, {
            rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
        });
        expect(namedWakes.wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([
            {to: CLIO, role: 'reviewer', kind: 'review'},
            {to: CLIO, role: 'reviewer', kind: 'respond-comment'}
        ]);

        // 5. Configured GitHub-only identities (@neo-dot-dorothy) with unknown-route control stay excluded from
        // direct outside reply fallbacks (last commenter, requested, opinions, reviews) and unsent reply reuse
        const
            unknownRoute = () => 'unknown',
            dorothyCases = [
                ['dorothy-last-commenter', {
                    ci   : 'pending',
                    turns: [{at: iso(0), by: DOROTHY, member: true}, {at: iso(1), by: 'login:contributor', member: false}]
                }],
                ['dorothy-requested', {
                    ci       : 'pending',
                    requested: [DOROTHY],
                    turns    : [{at: iso(1), by: 'login:contributor', member: false}]
                }],
                ['dorothy-opinion', {
                    ci      : 'pending',
                    opinions: [{reviewer: DOROTHY, state: 'COMMENTED', onHead: true, bot: false, at: iso(0)}],
                    turns   : [{at: iso(1), by: 'login:contributor', member: false}]
                }],
                ['dorothy-review', {
                    ci     : 'pending',
                    reviews: [{reviewer: DOROTHY, onHead: true, bot: false}],
                    turns  : [{at: iso(1), by: 'login:contributor', member: false}]
                }]
            ];

        for (const [label, change] of dorothyCases) {
            for (const blockedRoster of [fableRoster, withDorothy]) {
                const run = journey();
                run.step(0, [{repo: 'neomjs/neo', number: 1410, owner: outside, ci: 'pending', turns: []}], {}, {
                    routeOf: unknownRoute, rotationSeats: blockedRoster, seatPresence: presenceOf(blockedRoster), seatFamilies: families
                });
                const first = run.step(1, [{repo: 'neomjs/neo', number: 1410, owner: outside, ...change}], {}, {
                    routeOf: unknownRoute, rotationSeats: blockedRoster, seatPresence: presenceOf(blockedRoster), seatFamilies: families
                });
                expect(first.wakes, `${label} (${blockedRoster.length}) holds pending`).toEqual([]);
                expect(Object.values(first.ledger.holding), `${label} (${blockedRoster.length}) pending slot`)
                    .toEqual([expect.objectContaining({
                        status: 'pending',
                        wake  : expect.objectContaining({to: '@rotation', kind: 'respond-comment', episode: iso(1)})
                    })]);

                const arrival = run.step(2, [{repo: 'neomjs/neo', number: 1410, head: HEAD_2, owner: outside, ...change}], {}, {
                    routeOf: unknownRoute, rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
                });
                expect(arrival.wakes.map(({to, requestReviewer, kind, episode}) => ({
                    to, requestReviewer: requestReviewer ?? null, kind, episode
                })), `${label} (${blockedRoster.length}) wakes Julia once`)
                    .toEqual([{to: JULIA, requestReviewer: null, kind: 'respond-comment', episode: iso(1)}]);

                expect(run.step(3, [{repo: 'neomjs/neo', number: 1410, head: HEAD_2, owner: outside, ...change}], {}, {
                    routeOf: unknownRoute, rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
                }).wakes, `${label} (${blockedRoster.length}) no repeat`).toEqual([])
            }

            // When Julia is already available, wake Julia directly (never Dorothy)
            const direct = journey();
            direct.step(0, [{repo: 'neomjs/neo', number: 1411, owner: outside, ci: 'pending', turns: []}], {}, {
                routeOf: unknownRoute, rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
            });
            const woken = direct.step(1, [{repo: 'neomjs/neo', number: 1411, owner: outside, ...change}], {}, {
                routeOf: unknownRoute, rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
            });
            expect(woken.wakes.map(({to, requestReviewer, kind}) => ({to, requestReviewer: requestReviewer ?? null, kind})), `${label} direct`)
                .toEqual([{to: JULIA, requestReviewer: null, kind: 'respond-comment'}])
        }

        // Unsent pending direct reply slot held for Dorothy is NOT reused on eligible outside PRs;
        // episode stays preserved through pending rotation and wakes Julia once on arrival
        const
            unsentRow    = {
                repo  : 'neomjs/neo',
                number: 1412,
                owner : outside,
                ci    : 'pending',
                turns : [{at: iso(0), by: DOROTHY, member: true}, {at: iso(1), by: 'login:contributor', member: false}]
            },
            seededSlot   = JSON.stringify(['neomjs/neo', 1412, HEAD, DOROTHY, 'respond-comment']),
            seededLedger = {
                pulse  : iso(1),
                holding: {
                    [seededSlot]: {
                        status: 'pending',
                        wake  : {
                            key    : `open-work:${seededSlot}`,
                            pr     : 'neomjs/neo#1412',
                            repo   : 'neomjs/neo',
                            number : 1412,
                            head   : HEAD,
                            to     : DOROTHY,
                            role   : 'reviewer',
                            kind   : 'respond-comment',
                            episode: iso(1)
                        }
                    }
                },
                pendingMerges: {},
                baselines    : {}
            },
            requeued = planOpenWorkWakes({
                state        : state(2, [unsentRow]),
                ledger       : seededLedger,
                now          : at(2),
                routeOf      : unknownRoute,
                rotationSeats: fableRoster,
                seatPresence : presenceOf(fableRoster),
                seatFamilies : families
            });

        expect(requeued.wakes).toEqual([]);
        expect(Object.values(requeued.ledger.holding)).toEqual([expect.objectContaining({
            status: 'pending',
            wake  : expect.objectContaining({to: '@rotation', kind: 'respond-comment', episode: iso(1)})
        })]);

        const afterReuseArrival = planOpenWorkWakes({
            state        : state(3, [unsentRow]),
            ledger       : JSON.parse(JSON.stringify(requeued.ledger)),
            now          : at(3),
            routeOf      : unknownRoute,
            rotationSeats: withJulia,
            seatPresence : presenceOf(withJulia),
            seatFamilies : families
        });
        expect(afterReuseArrival.wakes.map(({to, requestReviewer, kind, episode}) => ({
            to, requestReviewer: requestReviewer ?? null, kind, episode
        }))).toEqual([{to: JULIA, requestReviewer: null, kind: 'respond-comment', episode: iso(1)}]);

        // Preserved controls under unknown-route: explicit named second read and team PR replies stay direct
        const namedAfterDorothy = journey();
        namedAfterDorothy.step(0, [{repo: 'neomjs/neo', number: 1413, owner: outside, ci: 'pending', requested: [CLIO], reviewRecords: namedRecords, turns: []}], {}, {
            routeOf: unknownRoute, rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
        });
        expect(namedAfterDorothy.step(1, [{
            repo         : 'neomjs/neo',
            number       : 1413,
            owner        : outside,
            ci           : 'pending',
            requested    : [CLIO],
            reviewRecords: namedRecords,
            turns        : [{at: iso(0), by: DOROTHY, member: true}, {at: iso(1), by: 'login:contributor', member: false}]
        }], {}, {
            routeOf: unknownRoute, rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
        }).wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: CLIO, role: 'reviewer', kind: 'respond-comment'}]);

        const teamReply = journey();
        teamReply.step(0, [{repo: 'neomjs/neo', number: 1414, owner: {kind: 'seat', seat: ADA}, ci: 'pending', turns: []}], {}, {
            routeOf: unknownRoute, rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
        });
        expect(teamReply.step(1, [{
            repo  : 'neomjs/neo',
            number: 1414,
            owner : {kind: 'seat', seat: ADA},
            ci    : 'pending',
            turns : [{at: iso(0), by: DOROTHY, member: true}, {at: iso(1), by: 'login:contributor', member: false}]
        }], {}, {
            routeOf: unknownRoute, rotationSeats: withJulia, seatPresence: presenceOf(withJulia), seatFamilies: families
        }).wakes.map(({to, role, kind}) => ({to, role, kind}))).toEqual([{to: ADA, role: 'author', kind: 'respond-comment'}])
    })
});
