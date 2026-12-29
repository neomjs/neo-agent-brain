import {expect, test}        from '@playwright/test';
import {holderOf}            from '../../../../../../ai/services/fleet/openWorkHolder.mjs';
import {planOpenWorkWakes}   from '../../../../../../ai/services/fleet/openWorkWakes.mjs';
import {composeOpenWorkWake} from '../../../../../../ai/services/fleet/openWorkWakeMessage.mjs';
import {
    normalizeCloseout,
    normalizePullRequest,
    normalizeTerminal,
    reduceOpenWork
} from '../../../../../../ai/services/fleet/openWorkReducer.mjs';
import {OPEN_WORK_CLOSEOUT, OPEN_WORK_OUTSIDE_SNAPSHOT, OPEN_WORK_SNAPSHOT, openWorkQueryCost} from '../../../../../../ai/services/github-workflow/queries/openWorkQueries.mjs';
import {outsideCommitMessages}                                                                 from '../../helpers/outsideRepairFixtures.mjs';

const identities = {
    byLogin: login => ({'neo-opus-ada': '@neo-opus-ada', 'neo-gpt': '@neo-gpt', 'neo-gpt-emmy': '@neo-gpt-emmy'})[login] ?? null,
    byName : name  => ({Ada: '@neo-opus-ada', Euclid: '@neo-gpt', Emmy: '@neo-gpt-emmy'})[name] ?? null
};

/**
 * @summary One open search node in the query's shape.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function node({number=7, head='a1', rollup='SUCCESS', verdict='REVIEW_REQUIRED', reviewers=['neo-gpt'], partial=false, requests=true, reviews=[],
               body='Authored by Ada (Claude Opus 5, Claude Code).', login='neo-opus-ada', title, mergeState}={}) {
    return {
        number,
        ...(title === undefined ? {} : {title}),
        ...(mergeState === undefined ? {} : {mergeStateStatus: mergeState}),
        headRefOid    : head,
        reviewDecision: verdict,
        mergeable     : 'MERGEABLE',
        isDraft       : false,
        body,
        author        : {login},
        repository    : {nameWithOwner: 'acme/app'},
        reviewRequests: requests ? {pageInfo: {hasNextPage: partial}, nodes: reviewers.map(reviewer => ({requestedReviewer: {__typename: 'User', login: reviewer}}))} : undefined,
        latestReviews : {pageInfo: {hasNextPage: false}, nodes: reviews},
        // each reviewer's standing approval or change request among the latest reviews
        latestOpinionatedReviews: {pageInfo: {hasNextPage: false}, nodes: reviews.filter(review => ['APPROVED', 'CHANGES_REQUESTED'].includes(review.state))},
        commits                 : {nodes: [{commit: {oid: head, statusCheckRollup: {state: rollup}}}]}
    }
}

/**
 * @summary Reduce a sequence of observations from a baseline.
 * @param {Object[][]} pulses Each pulse's open nodes.
 * @returns {{transitions: Object[][], states: Object[]}}
 */
function run(pulses) {
    let previous = null;

    const states = pulses.map((nodes, index) => {
        const rows = nodes.map(item => normalizePullRequest(item, identities));

        return previous = reduceOpenWork({
            previous,
            observed: {rows, complete: true},
            terminal: {rows: [], complete: true},
            since   : null,
            id      : `p${index}`
        })
    });

    return {transitions: states.map(state => state.transitions), states}
}

/**
 * @summary Original provider facts for an outside red head already seen by a native reviewer.
 * @param {Object} [options]
 * @returns {Object}
 */
function repairNode({runId = 'CR_1', comments = [], commentsPartial = false, checksRead = true, head = '1'.repeat(40), reviewed = true} = {}) {
    const value = node({head, rollup: 'FAILURE', login: 'contributor', body: 'Resolves #1', reviewers: [],
        reviews: reviewed ? [{state: 'COMMENTED', author: {__typename: 'User', login: 'neo-opus-ada'}, commit: {oid: head}}] : []});

    return {...value, id: 'PR_7', authorAssociation: 'CONTRIBUTOR', author: {__typename: 'User', login: 'contributor'},
        closingIssuesReferences: {nodes: [], pageInfo: {hasNextPage: false}},
        comments               : {nodes: comments, pageInfo: {hasPreviousPage: commentsPartial}},
        commitMessages         : outsideCommitMessages({head, author: {__typename: 'User', login: 'contributor'}}),
        commits                : {nodes: [{commit: {oid: head, statusCheckRollup: {state: 'FAILURE', ...(checksRead ? {
            contexts: {pageInfo: {hasNextPage: false}, nodes: [{
                __typename: 'CheckRun', id: runId, name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE',
                startedAt : '2026-11-16T07:58:00Z', completedAt: '2026-11-16T07:59:00Z',
                checkSuite: {app: {id: 'APP_1', slug: 'github-actions'}, workflowRun: {workflow: {id: 'WF_1', name: 'Unit'}}}
            }]}
        } : {})}}}]}}
}

/**
 * @summary A maintainer's public, scoped decision using evidence copied from the producer's wake.
 * @param {String} evidenceKey
 * @param {'mechanical'|'content'} [kind]
 * @returns {Object}
 */
function repairComment(evidenceKey, kind = 'content') {
    return {id: 'IC_12', url: 'https://github.com/acme/app/pull/7#issuecomment-12',
        createdAt        : '2026-11-16T08:01:00Z', updatedAt: '2026-11-16T08:01:00Z',
        authorAssociation: 'MEMBER', author: {__typename: 'User', id: 'U_ada', login: 'neo-opus-ada'},
        body             : (kind === 'content' ? 'Next owner: the contributor. Correct the described behavior.\n\n' :
            'Next owner: the maintainer. Repair the described test infrastructure.\n\n') +
            `<!-- neo-ci-repair-classification:v1 ${JSON.stringify({head: '1'.repeat(40), evidenceKey, kind})} -->`}
}

/** @summary Crosses the saved producer and wake-ledger boundaries on each original provider observation. */
function repairJourney() {
    let previous = null, ledger = {pulse: '2026-11-16T07:59:00Z', holding: {}, pendingMerges: {}, baselines: {}};
    return (minute, input) => {
        const at      = `2026-11-16T08:${String(minute).padStart(2, '0')}:00Z`,
              row     = normalizePullRequest(input, identities, {apiBase: 'https://api.github.com'}),
              reduced = reduceOpenWork({previous, observed: {rows: [row], complete: true, missed: []},
                  terminal: {rows: [], complete: true}, since: null, id: at, identities}),
              plan = planOpenWorkWakes({state: {observedAt: at, coverage: 'complete', snapshot: reduced, transitions: []},
                  ledger, now: Date.parse(at), rotationSeats: ['@neo-opus-ada'], routeOf: () => 'reachable'});
        previous = JSON.parse(JSON.stringify(reduced));
        ledger = JSON.parse(JSON.stringify(plan.ledger));
        return {row: reduced.rows[row.key], wakes: plan.wakes}
    }
}

test.describe('openWorkReducer — original CI evidence reaches the holder and wake episode', () => {
    test('a public handback survives the comment window, stays dormant unread, and invalidates on a same-head rerun', () => {
        const step  = repairJourney();
        const first = step(0, repairNode());
        expect(first.wakes).toHaveLength(1);
        expect(first.wakes[0]).toMatchObject({role: 'rotation', kind: 'repair-ci', to: '@neo-opus-ada',
            ciRepair: {kind: 'unclassified', evidenceKey: first.row.ciRepairEvidence.key}});
        const key      = first.wakes[0].ciRepair.evidenceKey,
              rendered = composeOpenWorkWake({...first.wakes[0], failedChecks: first.row.ciRepairEvidence.failedChecks}),
              marker   = rendered.body.split('\n').find(line => line.startsWith('<!-- neo-ci-repair-classification:v1 ')),
              comment  = repairComment(key);
        expect(marker).toContain(key);
        comment.body = 'Next owner: the contributor. Correct the failing behavior.\n\n' +
            marker.replace('"kind":"mechanical|content"', '"kind":"content"');
        const handback = step(1, repairNode({comments: [comment]}));
        expect(holderOf(handback.row)).toMatchObject({role: 'author', kind: 'repair-ci', ids: []});
        expect(handback.wakes).toEqual([]);

        const scrolled = step(2, repairNode({commentsPartial: true}));
        expect(scrolled.row.ciRepairClassification).toMatchObject({kind: 'content', evidenceKey: key});
        expect(scrolled.wakes).toEqual([]);
        const unread = step(3, repairNode({commentsPartial: true, checksRead: false}));
        expect(unread.row.ciRepairEvidence).toBeNull();
        expect(holderOf(unread.row)).toMatchObject({role: 'rotation', kind: 'repair-ci'});
        const recovered = step(4, repairNode({commentsPartial: true}));
        expect(recovered.row.ciRepairClassification).toMatchObject({kind: 'content', evidenceKey: key});
        expect(recovered.wakes).toEqual([]);

        const rerun = step(5, repairNode({runId: 'CR_2', commentsPartial: true}));
        expect(rerun.row.head).toBe(first.row.head);
        expect(rerun.row.ci).toBe('red');
        expect(rerun.row.ciRepairEvidence.key).not.toBe(key);
        expect(rerun.row.ciRepairClassification).toBeNull();
        expect(rerun.wakes).toHaveLength(1);
        expect(rerun.wakes[0].episode).not.toBe(first.wakes[0].episode);
        expect(step(6, repairNode({runId: 'CR_2', commentsPartial: true})).wakes).toEqual([])
    });

    test('comment-only repair stays engaged through unread evidence and routes a green rerun back to review triage', () => {
        const step = repairJourney(), first = step(0, repairNode({reviewed: false}));
        expect(first.wakes.map(wake => wake.kind)).toEqual(['triage-outside']);
        const key      = first.row.ciRepairEvidence.key,
              admitted = step(1, repairNode({reviewed: false, comments: [repairComment(key, 'mechanical')]}));
        expect(admitted.row.ciRepairRead.touch).toMatchObject({head: first.row.head, maintainer: '@neo-opus-ada'});
        expect(admitted.wakes.map(wake => wake.kind)).toEqual(['repair-ci']);
        expect(step(2, repairNode({reviewed: false, commentsPartial: true, checksRead: false})).wakes).toEqual([]);
        expect(step(3, repairNode({reviewed: false, commentsPartial: true})).wakes).toEqual([]);
        const changed = step(4, repairNode({reviewed: false, runId: 'CR_2', commentsPartial: true}));
        expect(changed.row.ciRepairClassification).toBeNull();
        expect(changed.wakes.map(wake => wake.kind)).toEqual(['repair-ci']);
        expect(changed.wakes[0].ciRepair.evidenceKey).not.toBe(key);
        const green = repairNode({reviewed: false, runId: 'CR_2', commentsPartial: true});
        green.commits.nodes[0].commit.statusCheckRollup.state = 'SUCCESS';
        green.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].conclusion = 'SUCCESS';
        expect(step(5, green).wakes.map(wake => wake.kind)).toEqual(['triage-outside'])
    });

    test('a positive red partial read reaches investigation with its missing window named', () => {
        const step = repairJourney(), raw = repairNode();
        raw.reviewRequests.pageInfo.hasNextPage = true;
        const observed = step(0, raw);
        expect(observed.row.partial).toBe(true);
        expect(observed.row.ciRepairIncompleteReads).toEqual(['review-requests']);
        expect(observed.wakes).toHaveLength(1);
        expect(observed.wakes[0]).toMatchObject({role: 'rotation', kind: 'repair-ci',
            ciRepair: {kind: 'unclassified', incompleteReads: ['review-requests']}})
    });

    test('partial review coverage does not override a carried decision or a positive native change request', () => {
        const step = repairJourney(), first = step(0, repairNode()),
              key  = first.row.ciRepairEvidence.key;
        step(1, repairNode({comments: [repairComment(key)]}));
        const raw = repairNode({commentsPartial: true});
        raw.reviewRequests.pageInfo.hasNextPage = true;
        const carried = step(2, raw);
        expect(carried.row.partial).toBe(true);
        expect(carried.row.ciRepairClassification).toMatchObject({kind: 'content', evidenceKey: key});
        expect(holderOf(carried.row)).toMatchObject({role: 'author', kind: 'repair-ci'});
        expect(carried.wakes).toEqual([]);
        raw.latestOpinionatedReviews.nodes = [{state: 'CHANGES_REQUESTED', author: {__typename: 'User', login: 'neo-opus-ada'}, commit: {oid: raw.headRefOid}}];
        const requested = step(3, raw);
        expect(holderOf(requested.row)).toMatchObject({role: 'author', kind: 'address-changes'});
        expect(requested.wakes).toEqual([]);
        raw.latestOpinionatedReviews.nodes = [];
        raw.commits.nodes[0].commit.statusCheckRollup.state = 'SUCCESS';
        expect(holderOf(step(4, raw).row)).toEqual({role: 'unknown', kind: null, ids: []})
    });

    test('a normalized approved conflicting outside head reaches the native integration rotation', () => {
        const raw = repairNode();
        raw.mergeable = 'CONFLICTING';
        raw.commits.nodes[0].commit.statusCheckRollup.state = 'SUCCESS';
        raw.latestOpinionatedReviews.nodes = [{state: 'APPROVED', author: {__typename: 'User', login: 'neo-opus-ada'}, commit: {oid: raw.headRefOid}}];
        const row    = normalizePullRequest(raw, identities, {apiBase: 'https://api.github.com'}),
              at     = '2026-11-16T08:00:00Z',
              result = planOpenWorkWakes({state: {observedAt: at, coverage: 'complete', transitions: [],
                  snapshot: {rows: {[row.key]: {...row, observedAt: at}}, closed: {}, complete: true}},
                  ledger  : {pulse: '2026-11-16T07:59:00Z', holding: {}, pendingMerges: {}, baselines: {}},
                  now     : Date.parse(at), rotationSeats: ['@neo-opus-ada'], routeOf: () => 'reachable'});

        expect(result.wakes).toHaveLength(1);
        expect(result.wakes[0]).toMatchObject({role: 'rotation', kind: 'rebase', to: '@neo-opus-ada'})
    })
});

test.describe('openWorkReducer — a row names its pull request by title', () => {
    test('the title is carried with its whitespace collapsed, a missing or blank one is null, and a retitled PR is no transition', () => {
        expect(normalizePullRequest(node({title: '  fix:\n the  head\tgoes green  '}), identities).title).toBe('fix: the head goes green');
        expect(normalizePullRequest(node(), identities).title).toBeNull();
        expect(normalizePullRequest(node({title: ' \n '}), identities).title).toBeNull();

        expect(run([[node({title: 'first words'})], [node({title: 'second words'})]]).transitions[1]).toEqual([])
    });
});

test.describe('openWorkReducer — a row names the issues it closes that are still blocked (#1768)', () => {
    const
        target  = (number, blockedBy, nameWithOwner = 'acme/app') => ({number, repository: {nameWithOwner}, issueDependenciesSummary: {blockedBy}}),
        closing = (hasNextPage, ...nodes) => ({closingIssuesReferences: {pageInfo: {hasNextPage}, nodes}});

    test('a close target GitHub counts an open blocker for is blocked; a whole list without one holds nothing', () => {
        expect(normalizePullRequest({...node(), ...closing(false, target(3, 0), target(275, 1, 'acme/pro'))}, identities))
            .toMatchObject({blockedTargets: ['acme/pro#275'], targetsComplete: true});
        expect(normalizePullRequest({...node(), ...closing(false, target(3, 0))}, identities))
            .toMatchObject({blockedTargets: [], targetsComplete: true});
        expect(OPEN_WORK_SNAPSHOT).toMatch(/closingIssuesReferences\(first: 10\) \{\s*pageInfo \{\s*hasNextPage\s*\}\s*nodes \{\s*number\s*repository \{\s*nameWithOwner\s*\}\s*issueDependenciesSummary \{\s*blockedBy/)
    });

    test('a list past its page, an unread count or a node without the list leaves the targets incomplete', () => {
        expect(normalizePullRequest({...node(), ...closing(true, target(3, 0))}, identities).targetsComplete).toBe(false);
        expect(normalizePullRequest({...node(), ...closing(false, {number: 3, repository: {nameWithOwner: 'acme/app'}})}, identities).targetsComplete).toBe(false);
        expect(normalizePullRequest(node(), identities)).toMatchObject({blockedTargets: [], targetsComplete: false})
    });

    test('an approved row holds its author while a close target is blocked, certifies no merge unread, and merges read clear', () => {
        const
            reviews  = [{state: 'APPROVED', author: {login: 'neo-gpt'}, commit: {oid: 'a1'}}],
            approved = node({verdict: 'APPROVED', reviewers: [], reviews}),
            holder   = extra => holderOf(normalizePullRequest({...approved, ...extra}, identities));

        expect(holder(closing(false, target(275, 1)))).toMatchObject({role: 'author', kind: 'await-prerequisite', targets: ['acme/app#275']});
        expect(holder({})).toEqual({role: 'unknown', kind: null, ids: []});
        expect(holder(closing(false))).toEqual({role: 'operator', kind: 'merge', ids: []})
    })
});

test.describe('openWorkReducer — an outside row carries the model families its PR names', () => {
    test('the body and any commit\'s trailer name them; a seat\'s PR carries none, and the snapshot reads every commit', () => {
        const
            outside  = overrides => ({...node({login: 'contributor', body: 'Resolves #1', ...overrides})}),
            messages = (hasNextPage, ...texts) => ({commitMessages: {pageInfo: {hasNextPage}, nodes: texts.map(message => ({commit: {message}}))}}),
            interior = messages(false, 'chore: set up', 'feat: x\n\nCo-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>', 'chore: tidy');

        expect(normalizePullRequest(outside({body: '🤖 Generated with [Claude Code](https://claude.com/claude-code)'}), identities).disclosedFamilies).toEqual(['claude']);
        expect(normalizePullRequest({...outside(), ...interior}, identities)).toMatchObject({disclosedFamilies: ['claude'], partial: false});
        expect(normalizePullRequest(outside(), identities).disclosedFamilies).toEqual([]);
        // a seat's own PR is never read for a model: its family is its seat's
        expect(normalizePullRequest({...node({body: 'Authored by Ada (Claude Opus 5, Claude Code).'}), ...interior}, identities).disclosedFamilies).toEqual([]);
        expect(OPEN_WORK_SNAPSHOT).toMatch(/commitMessages: commits\(first: 100\) \{\s*pageInfo \{\s*hasNextPage\s*\}\s*nodes \{\s*commit \{\s*message/)
    });

    test('an outside PR with commits past the read is partial, since an unread one may name another family', () => {
        const unread = {commitMessages: {pageInfo: {hasNextPage: true}, nodes: [{commit: {message: 'chore: set up'}}]}};

        expect(normalizePullRequest({...node({login: 'contributor', body: 'Resolves #1'}), ...unread}, identities)).toMatchObject({disclosedFamilies: [], partial: true});
        // a seat's own PR reads no model, so its unread commits leave it whole
        expect(normalizePullRequest({...node(), ...unread}, identities).partial).toBe(false)
    });

    test('a row carries GitHub\'s merge state, a missing one is null, and a change of it alone is no transition (#1221)', () => {
        expect(normalizePullRequest(node({mergeState: 'CLEAN'}), identities).mergeState).toBe('CLEAN');
        expect(normalizePullRequest(node(), identities).mergeState).toBeNull();

        const {transitions, states} = run([[node({mergeState: 'BLOCKED'})], [node({mergeState: 'CLEAN'})]]);

        expect(transitions[1]).toEqual([]);
        expect(states[1].rows['acme/app#7'].mergeState).toBe('CLEAN')
    })
});

test.describe('openWorkReducer — transitions, never a holder-only diff (#760)', () => {
    test('the first pulse is the baseline, and an identical poll observes nothing', () => {
        expect(run([[node()], [node()], [node()]]).transitions).toEqual([[], [], []])
    });

    test('a verdict that changes under a red head is one transition, though the holder stays the author', () => {
        const [, changed] = run([[node({rollup: 'FAILURE', verdict: 'CHANGES_REQUESTED'})], [node({rollup: 'FAILURE', verdict: 'APPROVED'})]]).transitions;

        expect(changed.map(({kind, from, to}) => [kind, from, to])).toEqual([['verdict', 'CHANGES_REQUESTED', 'APPROVED']])
    });

    test('red, green, red on one head is two red episodes, each its own identity', () => {
        const reds = run([[node()], [node({rollup: 'FAILURE'})], [node()], [node({rollup: 'FAILURE'})]]).transitions.flat()
            .filter(change => change.kind === 'ci' && change.to === 'red');

        expect(reds).toHaveLength(2);
        expect(new Set(reds.map(change => change.id)).size).toBe(2)
    });

    test('two requested reviewers are two requests', () => {
        const [, requested] = run([[node({reviewers: []})], [node({reviewers: ['neo-gpt', 'neo-gpt-emmy']})]]).transitions;

        expect(requested.map(({kind, to}) => [kind, to])).toEqual([['review-requested', '@neo-gpt'], ['review-requested', '@neo-gpt-emmy']])
    });

    test('a truncated request list keeps the last complete baseline: unchanged invents nothing, a genuine removal is one', () => {
        const
            both      = ['neo-gpt', 'neo-gpt-emmy'],
            unchanged = run([[node({reviewers: both})], [node({reviewers: ['neo-gpt-emmy'], partial: true})], [node({reviewers: both})]]),
            removed   = run([[node({reviewers: both})], [node({reviewers: ['neo-gpt-emmy'], partial: true})], [node({reviewers: ['neo-gpt-emmy']})]]);

        expect(unchanged.transitions).toEqual([[], [], []]);
        // the partial pulse still projects both reviewers
        expect(unchanged.states[1].rows['acme/app#7'].requested).toEqual(['@neo-gpt', '@neo-gpt-emmy']);
        expect(removed.transitions[2].map(({kind, from}) => [kind, from])).toEqual([['review-removed', '@neo-gpt']])
    });

    test('a missing request list is unknown, never empty: the row is partial and removes no one', () => {
        const row = normalizePullRequest(node({requests: false}), identities);

        expect(row).toMatchObject({requested: [], requestsComplete: false, partial: true});
        expect(run([[node()], [node({requests: false})]]).transitions[1]).toEqual([])
    });

    test('a complete list holding an item that names no reviewer is unknown: the row is partial and removes no one', () => {
        const
            unnamed = {...node(), reviewRequests: {pageInfo: {hasNextPage: false}, nodes: [{requestedReviewer: null}, null]}},
            ghost   = {...node(), latestReviews: {pageInfo: {hasNextPage: false}, nodes: [{state: 'APPROVED', author: null, commit: {oid: 'a1'}}]}};

        expect(normalizePullRequest(unnamed, identities)).toMatchObject({requested: [], requestsComplete: false, partial: true});
        expect(run([[node({reviewers: ['neo-gpt', 'neo-gpt-emmy']})], [unnamed]]).transitions[1]).toEqual([]);
        expect(normalizePullRequest(ghost, identities)).toMatchObject({reviews: [], requestsComplete: true, partial: true})
    });

    test('a PR opened after the baseline is an opened transition with the reviews already requested on it, and every observed row carries its pulse', () => {
        const {transitions, states} = run([[node()], [node(), node({number: 8})]]);

        expect(transitions[1].map(({key, kind, to}) => [key, kind, to])).toEqual([['acme/app#8', 'opened', 'open'], ['acme/app#8', 'review-requested', '@neo-gpt']]);
        expect(Object.values(states[1].rows).map(row => row.observedAt)).toEqual(['p1', 'p1'])
    });

    test('a row first seen after a read that missed pages is no opened transition; its requested reviews are still reported', () => {
        const
            rows     = numbers => numbers.map(number => normalizePullRequest(node({number}), identities)),
            baseline = reduceOpenWork({previous: null, observed: {rows: rows([7]), complete: false}, terminal: {rows: [], complete: true}, since: null, id: 'p0'}),
            next     = reduceOpenWork({previous: baseline, observed: {rows: rows([7, 8]), complete: true}, terminal: {rows: [], complete: true}, since: null, id: 'p1'});

        expect(next.transitions.map(({key, kind, to}) => [key, kind, to])).toEqual([['acme/app#8', 'review-requested', '@neo-gpt']])
    });

    test('a verdict names the reviewers whose standing opinion became it, a dismissal names none, and a push carries the verdict it landed on (#919)', () => {
        const
            review        = (state, oid) => [{state, author: {login: 'neo-gpt'}, commit: {oid}}],
            {transitions} = run([
                [node({verdict: 'REVIEW_REQUIRED'})],
                [node({verdict: 'CHANGES_REQUESTED', reviews: review('CHANGES_REQUESTED', 'a1')})],
                [node({head: 'b2', verdict: 'CHANGES_REQUESTED', reviews: review('CHANGES_REQUESTED', 'a1')})],
                [node({head: 'b2', verdict: 'APPROVED', reviews: review('APPROVED', 'b2')})],
                [node({head: 'b2', verdict: 'REVIEW_REQUIRED'})]
            ]),
            pick          = list => list.map(({kind, to, by, verdict}) => ({kind, to, ...(by ? {by} : {}), ...(verdict !== undefined ? {verdict} : {})}));

        expect(transitions.slice(1).map(pick)).toEqual([
            [{kind: 'verdict', to: 'CHANGES_REQUESTED', by: ['@neo-gpt']}],
            [{kind: 'head', to: 'b2', verdict: 'CHANGES_REQUESTED'}],
            [{kind: 'verdict', to: 'APPROVED', by: ['@neo-gpt']}],
            [{kind: 'verdict', to: 'REVIEW_REQUIRED', by: []}]
        ])
    });

    test('a re-approval on the current head names its reviewer, and opinions a read did not cover name no one (#919)', () => {
        const
            approval = oid => [{state: 'APPROVED', author: {login: 'neo-gpt'}, commit: {oid}}],
            cut      = item => ({...item, latestOpinionatedReviews: {...item.latestOpinionatedReviews, pageInfo: {hasNextPage: true}}}),
            verdicts = pulses => run(pulses).transitions.slice(1).map(list => list.filter(({kind}) => kind === 'verdict').map(({to, by}) => ({to, by}))),
            reduce   = (previous, item, id) => reduceOpenWork({previous, observed: {rows: [normalizePullRequest(item, identities)], complete: true}, terminal: {rows: [], complete: true}, since: null, id});

        // the standing approval judged an older commit, and the reviewer approves the current head again
        expect(verdicts([[node({head: 'b2', verdict: 'REVIEW_REQUIRED', reviews: approval('a1')})], [node({head: 'b2', verdict: 'APPROVED', reviews: approval('b2')})]]))
            .toEqual([[{to: 'APPROVED', by: ['@neo-gpt']}]]);
        // the earlier read cut its opinions at the first page, so the approval may have stood unseen
        expect(verdicts([[cut(node({verdict: 'REVIEW_REQUIRED'}))], [node({verdict: 'APPROVED', reviews: approval('a1')})]]))
            .toEqual([[{to: 'APPROVED', by: []}]]);

        // a row saved before opinions carried their coverage holds no such fact
        const saved = reduce(null, node({verdict: 'REVIEW_REQUIRED'}), 'p0');

        delete saved.rows['acme/app#7'].opinionsComplete;
        expect(reduce(saved, node({verdict: 'APPROVED', reviews: approval('a1')}), 'p1').transitions.filter(({kind}) => kind === 'verdict').map(({by}) => by)).toEqual([[]]);

        // control: a push and an approval in one pulse are both observed
        expect(run([[node({verdict: 'CHANGES_REQUESTED', reviews: [{state: 'CHANGES_REQUESTED', author: {login: 'neo-gpt'}, commit: {oid: 'a1'}}]})], [node({head: 'b2', verdict: 'APPROVED', reviews: approval('b2')})]])
            .transitions[1].filter(({kind}) => kind === 'head' || kind === 'verdict').map(({kind, verdict, by}) => kind === 'head' ? {kind, verdict} : {kind, by}))
            .toEqual([{kind: 'head', verdict: 'CHANGES_REQUESTED'}, {kind: 'verdict', by: ['@neo-gpt']}])
    });

    test('an opinion keeps when its review was submitted, and a row its base branch: the merge line\'s order and its lines (#1869)', () => {
        const approval = extra => ({state: 'APPROVED', author: {login: 'neo-gpt'}, commit: {oid: 'a1'}, ...extra});

        expect(normalizePullRequest(node({verdict: 'APPROVED', reviews: [approval({submittedAt: '2026-11-19T23:10:00Z'})]}), identities).opinions)
            .toEqual([{reviewer: '@neo-gpt', state: 'APPROVED', onHead: true, at: '2026-11-19T23:10:00Z'}]);
        // a review read without its time orders nothing
        expect(normalizePullRequest(node({verdict: 'APPROVED', reviews: [approval()]}), identities).opinions[0].at).toBe(null);
        expect(normalizePullRequest({...node({verdict: 'APPROVED'}), baseRefName: 'dev'}, identities).base).toBe('dev');
        expect(normalizePullRequest(node({verdict: 'APPROVED'}), identities).base).toBe(null)
    });

    test('each reviewer\'s latest review is kept, and whether it judged the current head', () => {
        const row = normalizePullRequest(node({head: 'b2', reviews: [
            {state: 'APPROVED', author: {login: 'neo-gpt'}, commit: {oid: 'b2'}},
            {state: 'CHANGES_REQUESTED', author: {login: 'neo-gpt-emmy'}, commit: {oid: 'a1'}}
        ]}), identities);

        expect(row.reviews).toEqual([
            {reviewer: '@neo-gpt', state: 'APPROVED', onHead: true},
            {reviewer: '@neo-gpt-emmy', state: 'CHANGES_REQUESTED', onHead: false}
        ])
    });

    test('a bot\'s latest review is marked as a bot\'s, because the snapshot reads each latest review\'s author type (#1629)', () => {
        const row = normalizePullRequest(node({head: 'b2', reviews: [
            {state: 'COMMENTED', author: {__typename: 'Bot', login: 'copilot-pull-request-reviewer'}, commit: {oid: 'b2'}},
            {state: 'COMMENTED', author: {__typename: 'User', login: 'neo-gpt'}, commit: {oid: 'b2'}}
        ]}), identities);

        expect(row.reviews).toEqual([
            {reviewer: 'login:copilot-pull-request-reviewer', state: 'COMMENTED', onHead: true, bot: true},
            {reviewer: '@neo-gpt', state: 'COMMENTED', onHead: true}
        ]);

        const latestReviews = OPEN_WORK_SNAPSHOT.slice(OPEN_WORK_SNAPSHOT.indexOf('latestReviews('), OPEN_WORK_SNAPSHOT.indexOf('latestOpinionatedReviews('));

        expect(latestReviews).toMatch(/author\s*\{\s*__typename\s+login\s*\}/)
    });
});

test.describe('openWorkReducer — merges come from the terminal read, never from absence (#760)', () => {
    const
        base     = () => reduceOpenWork({previous: null, observed: {rows: [normalizePullRequest(node(), identities)], complete: true}, terminal: {rows: [], complete: true}, since: null, id: 'p0'}),
        terminal = (state, at, number=7) => normalizeTerminal({number, headRefOid: 'a1', state, mergedAt: state === 'MERGED' ? at : null, closedAt: at, body: 'Authored by Ada (Claude).', author: {login: 'neo-opus-ada'}, repository: {nameWithOwner: 'acme/app'}}, identities),
        pulse    = (previous, {open=[], ended=[], observedComplete=true, id}) => reduceOpenWork({
            previous, observed: {rows: open.map(item => normalizePullRequest(item, identities)), complete: observedComplete}, terminal: {rows: ended, complete: true}, since: '2026-10-02T10:00:00Z', id
        });

    test('a PR missing from the open read is not a merge, and stays with its own observation time while a read was partial', () => {
        const next = pulse(base(), {observedComplete: false, id: 'p1'});

        expect(next.transitions).toEqual([]);
        expect(next.rows['acme/app#7'].observedAt).toBe('p0')
    });

    test('a PR missing from complete reads with no terminal row leaves as vanished, never as a close', () => {
        expect(pulse(base(), {id: 'p1'})).toMatchObject({transitions: [], rows: {}, vanished: ['acme/app#7']})
    });

    test('a row a missed seat could have read carries through complete reads, and one first seen after the miss is no opened (#916)', () => {
        const
            euclid = number => node({number, body: 'Authored by Euclid (GPT 5, Codex).', login: 'neo-gpt', reviewers: []}),
            reduce = (previous, open, missed, id) => reduceOpenWork({
                previous, observed: {rows: open.map(item => normalizePullRequest(item, identities)), complete: true, missed}, terminal: {rows: [], complete: true}, since: null, id
            }),
            p0     = reduce(null, [node(), euclid(9)], [], 'p0'),
            p1     = reduce(p0, [node()], ['@neo-gpt'], 'p1'),
            p2     = reduce(p1, [node(), euclid(9), euclid(10), node({number: 8, reviewers: []})], [], 'p2'),
            p3     = reduce(p2, [node(), euclid(10), node({number: 8, reviewers: []})], [], 'p3');

        expect(p1).toMatchObject({transitions: [], vanished: [], missed: ['@neo-gpt']});
        expect(p1.rows['acme/app#9'].observedAt).toBe('p0');
        // Euclid's new row may only have been unread; Ada's was not, so it opened
        expect(p2.transitions.map(({key, kind}) => [key, kind])).toEqual([['acme/app#8', 'opened']]);
        // control: once the seat reads every page again, absence is evidence
        expect(p3.vanished).toEqual(['acme/app#9'])
    });

    test('the terminal read records the merge once, even when the next pulse reads it again', () => {
        const
            merged = terminal('MERGED', '2026-10-02T10:05:00Z'),
            first  = pulse(base(), {ended: [merged], id: 'p1'}),
            again  = pulse(first, {ended: [merged], id: 'p2'});

        expect(first.transitions.map(({key, kind, owner}) => [key, kind, owner.seat])).toEqual([['acme/app#7', 'merged', '@neo-opus-ada']]);
        expect(first.rows).toEqual({});
        expect(again.transitions).toEqual([])
    });

    test('close, reopen, close under a held watermark: two closes, each once, each replay deduped', () => {
        const
            closed1  = pulse(base(), {ended: [terminal('CLOSED', '2026-10-02T10:05:00Z')], id: 'p1'}),
            reopened = pulse(closed1, {open: [node()], id: 'p2'}),
            closed2  = pulse(reopened, {ended: [terminal('CLOSED', '2026-10-02T10:20:00Z')], id: 'p3'}),
            replay   = pulse(closed2, {ended: [terminal('CLOSED', '2026-10-02T10:20:00Z')], id: 'p4'});

        expect([closed1, reopened, closed2, replay].map(state => state.transitions.map(({kind}) => kind))).toEqual([['closed'], ['opened', 'review-requested'], ['closed'], []])
    });

    test('a merge older than the watermark was an earlier pulse\'s, and a PR merged between pulses is still recorded', () => {
        const
            old    = pulse(base(), {open: [node()], ended: [terminal('MERGED', '2026-10-02T09:00:00Z', 3)], id: 'p1'}),
            unseen = pulse(base(), {open: [node()], ended: [terminal('MERGED', '2026-10-02T10:05:00Z', 9)], id: 'p1'});

        expect(old.transitions).toEqual([]);
        expect(unseen.transitions.map(({key, kind}) => [key, kind])).toEqual([['acme/app#9', 'merged']])
    });
});

test.describe('openWorkReducer — the owner is the body line, never a silent login (#760)', () => {
    test('a resolvable line names the seat; an org account without one is unowned; any other account is outside', () => {
        expect(normalizePullRequest(node(), identities).owner).toEqual({kind: 'seat', seat: '@neo-opus-ada', login: 'neo-opus-ada'});
        expect(normalizePullRequest(node({body: 'No author line here.'}), identities).owner).toEqual({kind: 'unowned', seat: null, login: 'neo-opus-ada'});
        expect(normalizePullRequest(node({body: '', login: 'dependabot'}), identities).owner).toEqual({kind: 'outside', seat: null, login: 'dependabot'})
    });

    test('a line signed with the seat\'s mark or naming its handle is that seat\'s, while a quoted line or an unknown handle names nobody (#1984)', () => {
        const owner = (line, login = 'neo-gpt-emmy') => normalizePullRequest(node({body: `Outcome.\n\n${line}\n`, login}), identities).owner;

        for (const line of [
            'Authored by 🪡 Emmy (GPT-6, Codex). Session 1.',
            '🪡 Authored by Emmy (GPT-6, Codex). Session 1.',
            'Authored by ⚖️ Emmy (GPT-6, Codex).',
            'Authored by @neo-gpt-emmy (Emmy, GPT-6, Codex).'
        ]) {
            expect(owner(line), line).toEqual({kind: 'seat', seat: '@neo-gpt-emmy', login: 'neo-gpt-emmy'})
        }

        for (const line of ['> Authored by 🪡 Emmy (GPT-6, Codex).', 'Co-Authored by Emmy (GPT-6, Codex).', 'Authored by @someone-else (GPT-6, Codex).', 'Authored by 🪡 (GPT-6, Codex).']) {
            expect(owner(line), line).toEqual({kind: 'unowned', seat: null, login: 'neo-gpt-emmy'})
        }
        // an outside account claims no seat by its handle either
        expect(owner('Authored by @neo-gpt-emmy (GPT-6, Codex).', 'contributor')).toEqual({kind: 'outside', seat: null, login: 'contributor'})
    });

    test('a name or a whole author line wrapped in inline Markdown is still that seat\'s, while a quoted or outside line still names nobody', () => {
        const owner = (line, login = 'neo-gpt-emmy') => normalizePullRequest(node({body: `Outcome.\n\n${line}\n`, login}), identities).owner;

        for (const line of [
            'Authored by `@neo-gpt-emmy` (Emmy, GPT-6, Codex).',
            'Authored by `Emmy` (GPT-6, Codex).',
            'Authored by **Emmy** (GPT-6, Codex).',
            'Authored by _Emmy_ (GPT-6, Codex).',
            '*Authored by Emmy (GPT-6, Codex).*',
            '_Authored by Emmy (GPT-6, Codex)._',
            '*Authored by Emmy*',
            '**Authored by `@neo-gpt-emmy` (Emmy, GPT-6, Codex).**',
            'Authored by 🪡 `Emmy` (GPT-6, Codex).'
        ]) {
            expect(owner(line), line).toEqual({kind: 'seat', seat: '@neo-gpt-emmy', login: 'neo-gpt-emmy'})
        }

        for (const line of [
            '> Authored by `@neo-gpt-emmy` (Emmy, GPT-6, Codex).',
            '> *Authored by Emmy (GPT-6, Codex).*',
            'Authored by `@someone-else` (GPT-6, Codex).',
            'Authored by `Emmy (GPT-6, Codex).',
            'Authored by `` (GPT-6, Codex).'
        ]) {
            expect(owner(line), line).toEqual({kind: 'unowned', seat: null, login: 'neo-gpt-emmy'})
        }
        // an outside account claims no seat by a wrapped handle either
        expect(owner('Authored by `@neo-gpt-emmy` (GPT-6, Codex).', 'contributor')).toEqual({kind: 'outside', seat: null, login: 'contributor'})
    });

    test('outside and bot authors cannot mint seat ownership via an Authored by <Seat> body line, while registered non-bot seats preserve seat ownership across repository associations (#1008)', () => {
        const
            forgedOutside = {
                ...node({number: 18, head: '1'.repeat(40), body: 'Authored by Ada (Claude Opus 5, Claude Code).', login: 'external-contributor', reviewers: []}),
                authorAssociation: 'CONTRIBUTOR',
                author           : {__typename: 'User', login: 'external-contributor'},
                commitMessages   : outsideCommitMessages({head: '1'.repeat(40), author: {__typename: 'User', login: 'external-contributor'}})
            },
            registeredContributorSeat = {
                ...node({number: 20, body: 'Authored by Ada (Claude Opus 5, Claude Code).', login: 'neo-opus-ada', reviewers: []}),
                authorAssociation: 'CONTRIBUTOR',
                author           : {__typename: 'User', login: 'neo-opus-ada'}
            },
            registeredNoneSeat = {
                ...node({number: 22, body: 'Authored by Ada (Claude Opus 5, Claude Code).', login: 'neo-opus-ada', reviewers: []}),
                authorAssociation: 'NONE',
                author           : {__typename: 'User', login: 'neo-opus-ada'}
            },
            forgedBot = {
                ...node({number: 21, body: 'Authored by Ada (Claude Opus 5, Claude Code).', login: 'dependabot[bot]', reviewers: []}),
                authorAssociation: 'NONE',
                author           : {__typename: 'Bot', login: 'dependabot[bot]'}
            },
            outsideRow = normalizePullRequest(forgedOutside, identities),
            contribRow = normalizePullRequest(registeredContributorSeat, identities),
            noneRow    = normalizePullRequest(registeredNoneSeat, identities),
            botRow     = normalizePullRequest(forgedBot, identities);

        expect(outsideRow.owner).toEqual({kind: 'outside', seat: null, login: 'external-contributor'});
        expect(holderOf(outsideRow)).toEqual({role: 'rotation', kind: 'triage-outside', ids: []});
        expect(contribRow.owner).toEqual({kind: 'seat', seat: '@neo-opus-ada', login: 'neo-opus-ada'});
        expect(holderOf(contribRow)).toEqual({role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']});
        expect(noneRow.owner).toEqual({kind: 'seat', seat: '@neo-opus-ada', login: 'neo-opus-ada'});
        expect(holderOf(noneRow)).toEqual({role: 'author', kind: 'route-review', ids: ['@neo-opus-ada']});
        expect(botRow).toMatchObject({bot: true, owner: {kind: 'outside', seat: null, login: 'dependabot[bot]'}});
        expect(holderOf(botRow)).toEqual({role: 'none', kind: null, ids: []})
    });

    const outsideNode = (suites, {pageInfo = {hasPreviousPage: false}, authorAssociation = 'FIRST_TIME_CONTRIBUTOR', typename = 'User', rollup = 'PENDING', reviewers = []} = {}) => ({
        ...node({number: 19, head: 'a'.repeat(40), body: '', login: 'contributor', reviewers}),
        authorAssociation,
        author        : {__typename: typename, login: 'contributor'},
        commitMessages: outsideCommitMessages({head: 'a'.repeat(40), author: {__typename: 'User', login: 'contributor'}}),
        commits       : {nodes: [{commit: {oid: 'a'.repeat(40), statusCheckRollup: {state: rollup}, checkSuites: {pageInfo, nodes: suites}}}]}
    });

    test('a newer baseline releases the outside PR to its reviewer without hiding other held runs', () => {
        const
            suite = (id, conclusion, event = 'pull_request') => ({
                status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, workflowRun: {event, workflow: {id}}
            }),
            held   = suite('baseline', 'ACTION_REQUIRED'),
            green  = suite('baseline', 'SUCCESS'),
            input  = (suites, rollup = 'SUCCESS', hasPreviousPage = false) =>
                outsideNode(suites, {pageInfo: {hasPreviousPage}, reviewers: ['neo-gpt'], rollup}),
            read   = (...args) => normalizePullRequest(input(...args), identities),
            suites = Object.freeze([held, suite('build', 'SUCCESS'), green]),
            step   = repairJourney();

        expect(step(0, input([held])).wakes.map(wake => wake.kind)).toEqual(['approve-runs']);
        const {row, wakes} = step(1, input(suites));
        expect(row).toMatchObject({ci: 'green', runApproval: null});
        expect(holderOf(row)).toEqual({role: 'reviewer', kind: 'review', ids: ['@neo-gpt']});
        expect(wakes.map(({kind, to}) => [kind, to])).toEqual([['review', '@neo-gpt']]);
        expect(step(2, input(suites)).wakes).toEqual([]);
        expect(step(3, input([...suites, held])).wakes.map(wake => wake.kind)).toEqual(['approve-runs']);

        expect(read([held, suite('baseline', null)])).toMatchObject({ci: 'pending', runApproval: null});
        expect(read([held, suite('baseline', 'FAILURE')], 'FAILURE')).toMatchObject({ci: 'red', runApproval: null});

        for (const current of [
            [green, held],
            [held, suite('tests', 'SUCCESS')],
            [held, suite('baseline', 'SUCCESS', 'pull_request_review')],
            [suite(null, 'ACTION_REQUIRED'), suite(null, 'SUCCESS')],
            [held, suite('tests', 'ACTION_REQUIRED'), green]
        ]) {
            expect(holderOf(read(current))).toEqual({role: 'rotation', kind: 'approve-runs', ids: []})
        }

        expect(holderOf(read(suites, 'SUCCESS', true))).toEqual({role: 'unknown', kind: null, ids: []})
    });

    test('outside PR evidence normalizes authorAssociation, bot, and backward-paginated check-suite runApproval while keeping carried outside rows on an outside miss (#1008)', () => {
        expect(OPEN_WORK_SNAPSHOT).toMatch(/checkSuites\(last:\s*100\)\s*\{\s*pageInfo\s*\{\s*hasPreviousPage\s*\}/);

        // Complete backward connection (hasPreviousPage: false)
        const completeRow = normalizePullRequest(outsideNode([{conclusion: 'ACTION_REQUIRED', workflowRun: {event: 'pull_request'}}]), identities);
        expect(completeRow).toMatchObject({authorAssociation: 'FIRST_TIME_CONTRIBUTOR', bot: false, runApproval: 'action_required', partial: false});
        expect(holderOf(completeRow)).toEqual({role: 'rotation', kind: 'approve-runs', ids: []});

        expect(normalizePullRequest(outsideNode([{conclusion: 'ACTION_REQUIRED', workflowRun: {event: 'pull_request_review'}}]), identities))
            .toMatchObject({runApproval: null, partial: false});

        // Backward-truncated connection (hasPreviousPage: true, even if hasNextPage: false) -> partial / unknown
        const backwardTruncated = normalizePullRequest(outsideNode([], {pageInfo: {hasPreviousPage: true, hasNextPage: false}, rollup: 'SUCCESS'}), identities);
        expect(backwardTruncated.partial).toBe(true);
        expect(holderOf(backwardTruncated)).toEqual({role: 'unknown', kind: null, ids: []});

        // Unknown-direction / missing hasPreviousPage (e.g. only hasNextPage: false, empty pageInfo, or null pageInfo) -> partial / unknown
        for (const pageInfo of [{hasNextPage: false}, {}, null]) {
            const unknownDirection = normalizePullRequest(outsideNode([], {pageInfo, rollup: 'SUCCESS'}), identities);
            expect(unknownDirection.partial).toBe(true);
            expect(holderOf(unknownDirection)).toEqual({role: 'unknown', kind: null, ids: []});
        }

        const
            contrib = normalizePullRequest(outsideNode([]), identities),
            p0      = reduceOpenWork({previous: null, observed: {rows: [contrib], complete: true, missed: []}, terminal: {rows: [], complete: true}, since: null, id: 'p0'}),
            p1      = reduceOpenWork({previous: p0, observed: {rows: [], complete: true, missed: ['outside']}, terminal: {rows: [], complete: true}, since: null, id: 'p1'});

        expect(p1.rows['acme/app#19']?.observedAt).toBe('p0');
        expect(p1.vanished).toEqual([])
    });
});

test.describe('openWorkReducer — the conversation a row carries (#1630)', () => {
    test('a handled claim, another author’s question and a review keep distinct account and comment numbers', () => {
        const
            author   = {__typename: 'User', databaseId: 77001, login: 'author'},
            speaker  = {__typename: 'User', databaseId: 77002, login: 'speaker'},
            at       = '2027-01-03T08:00:00Z',
            supplied = {
                ...node({login: 'author', reviewers: [], body: ''}),
                author,
                comments: {pageInfo: {hasPreviousPage: false}, nodes: [
                    {author, createdAt: at, fullDatabaseId: '8800123', body: '/claim'},
                    {author: speaker, createdAt: at, fullDatabaseId: '8151183732', body: 'Which test should I run?'}
                ]},
                reviews: {nodes: [{author: speaker, submittedAt: at, fullDatabaseId: '8800123'}]}
            },
            row = normalizePullRequest(supplied, identities);

        expect(row.authorId).toBe(77001);
        expect(row.turns).toEqual([
            {at, by: 'login:author', member: false, speakerId: 77001, commentId: 8800123},
            {at, by: 'login:speaker', member: false, speakerId: 77002, commentId: 8151183732},
            {at, by: 'login:speaker', member: false, speakerId: 77002}
        ]);
        expect(JSON.stringify(row.turns)).not.toContain('Which test');
        for (const query of [OPEN_WORK_SNAPSHOT, OPEN_WORK_OUTSIDE_SNAPSHOT]) {
            const comments = query.slice(query.indexOf('comments(last:'), query.indexOf('reviews(last:')),
                  reviews  = query.slice(query.indexOf('reviews(last:'), query.indexOf('timelineItems('));
            expect(comments).toContain('fullDatabaseId');
            expect(comments).toContain('... on User { databaseId }');
            expect(reviews).toContain('... on User { databaseId }')
        }
    });

    test('incomplete author identities and opaque, unsafe or padded IDs never become comment numbers', () => {
        const author = {__typename: 'Bot', databaseId: 77001, login: 'github-actions'},
              nodes  = ['0', '01', '9007199254740993', 'IC_12345', null].map(fullDatabaseId => ({
                  createdAt: '2027-01-03T08:00:00Z', id: 'IC_8800123', author, fullDatabaseId
              })),
              row = normalizePullRequest({...node(), author, comments: {nodes}}, identities);

        expect(row.authorId).toBeUndefined();
        for (const turn of row.turns) {
            expect(turn).toMatchObject({bot: true});
            expect(turn).not.toHaveProperty('speakerId');
            expect(turn).not.toHaveProperty('commentId')
        }
    });
    test('comments and submitted reviews become one oldest-first list of turns: a member by seat or association, a bot marked, an unsubmitted review dropped', () => {
        const
            user = (login, authorAssociation) => ({authorAssociation, author: {__typename: 'User', login}}),
            row  = normalizePullRequest({
                ...node(),
                comments: {pageInfo: {hasPreviousPage: false}, nodes: [
                    {createdAt: '2026-11-11T17:39:00Z', ...user('contributor', 'CONTRIBUTOR')},
                    {createdAt: '2026-11-11T09:00:00Z', ...user('neo-gpt', 'NONE')},
                    {createdAt: '2026-11-11T10:00:00Z', authorAssociation: 'NONE', author: {__typename: 'Bot', login: 'github-actions'}}
                ]},
                reviews: {pageInfo: {hasPreviousPage: true}, nodes: [
                    {submittedAt: '2026-11-11T12:00:00Z', ...user('tobiu', 'MEMBER')},
                    {submittedAt: null, ...user('contributor', 'CONTRIBUTOR')}
                ]}
            }, identities);

        expect(row.turns).toEqual([
            {at: '2026-11-11T09:00:00Z', by: '@neo-gpt', member: true},
            {at: '2026-11-11T10:00:00Z', by: 'login:github-actions', member: false, bot: true},
            {at: '2026-11-11T12:00:00Z', by: 'login:tobiu', member: true},
            {at: '2026-11-11T17:39:00Z', by: 'login:contributor', member: false}
        ]);
        // an earlier page of the conversation never makes the row partial
        expect(row.partial).toBe(false);
        expect(normalizePullRequest(node(), identities).turns).toEqual([])
    });
});

test.describe('openWorkReducer — login search coverage prevents org-PR churn on outside misses (#1779)', () => {
    const
        seatIdentities = {
            byLogin: login => ({'login-a': '@neo-opus-ada', 'login-e': '@neo-gpt', 'org-b': '@neo-opus-ada'})[login] ?? null,
            byName : name  => ({Ada: '@neo-opus-ada', Euclid: '@neo-gpt'})[name] ?? null
        },
        searchesFor    = ({authoredLogins = ['login-a'], outsideComplete = true, missedReviewers = []} = {}) => ({
            seatLogins: ['login-a'],
            authoredLogins,
            outsideComplete,
            missedReviewers
        }),
        pulseWith      = (previous, items, {outsideComplete = true, authoredLogins = ['login-a'], missed = outsideComplete ? [] : ['outside'], id}) => reduceOpenWork({
            previous,
            observed: {
                rows    : items.map(item => normalizePullRequest(item, seatIdentities)),
                complete: true,
                missed,
                searches: searchesFor({authoredLogins, outsideComplete})
            },
            terminal: {rows: [], complete: true},
            since   : null,
            id
        });

    test('organization-login PRs (attributable and unattributable) survive repeated outside misses without vanishing or reopening', () => {
        const
            orgAttributable   = node({number: 50, login: 'org-b', reviewers: [], body: 'Authored by Ada (Gemini 4 Carbon, Antigravity).'}),
            orgUnattributable = node({number: 51, login: 'org-b', reviewers: [], body: 'Release sync without author footer.'}),
            seatPr            = node({number: 10, login: 'login-a', reviewers: []}),
            p0                = pulseWith(null, [seatPr, orgAttributable, orgUnattributable], {id: 'p0'}),
            m1                = pulseWith(p0, [seatPr], {outsideComplete: false, id: 'm1'}),
            r1                = pulseWith(m1, [seatPr, orgAttributable, orgUnattributable], {id: 'r1'}),
            m2                = pulseWith(r1, [seatPr], {outsideComplete: false, id: 'm2'}),
            r2                = pulseWith(m2, [seatPr, orgAttributable, orgUnattributable], {id: 'r2'});

        for (const miss of [m1, m2]) {
            expect(miss.vanished).toEqual([]);
            expect(miss.transitions).toEqual([]);
            expect(miss.rows['acme/app#50'].owner).toEqual({kind: 'seat', seat: '@neo-opus-ada', login: 'org-b'});
            expect(miss.rows['acme/app#51'].owner).toEqual({kind: 'unowned', seat: null, login: 'org-b'})
        }
        expect(m1.rows['acme/app#50'].observedAt).toBe('p0');
        expect(m1.rows['acme/app#51'].observedAt).toBe('p0');
        expect(m2.rows['acme/app#50'].observedAt).toBe('r1');
        expect(m2.rows['acme/app#51'].observedAt).toBe('r1');
        expect(r1.transitions).toEqual([]);
        expect(r2.transitions).toEqual([])
    });

    test('first observation after an incomplete outside search, a prior-schema snapshot, or an attribution edit manufactures no opened transition', () => {
        const
            orgPr      = (body = 'Authored by Ada (Model).') => node({number: 50, login: 'org-b', reviewers: [], body}),
            seatPr     = node({number: 11, login: 'login-a', reviewers: []}),
            incomplete = pulseWith(null, [], {outsideComplete: false, id: 'p0'}),
            firstSeen  = pulseWith(incomplete, [orgPr(), seatPr], {id: 'p1'});

        expect(firstSeen.transitions.map(({key, kind}) => [key, kind])).toEqual([['acme/app#11', 'opened']]);

        // a saved snapshot from before `searches` were persisted lacks coverage proof on upgrade
        const priorSchema = {rows: {}, closed: {}, complete: true, missed: ['outside']};
        expect(pulseWith(priorSchema, [orgPr()], {id: 'p2'}).transitions).toEqual([]);

        // continuous visibility across description & attribution-footer edits emits zero opened transitions
        const
            edited1 = pulseWith(firstSeen, [orgPr('Updated prose.\n\nAuthored by Ada (Model).')], {id: 'p3'}),
            edited2 = pulseWith(edited1, [orgPr('Updated prose.\n\nAuthored by Euclid (Model).')], {id: 'p4'}),
            edited3 = pulseWith(edited2, [orgPr('Footer removed.')], {id: 'p5'});

        expect([edited1, edited2, edited3].flatMap(state => state.transitions)).toEqual([]);
        expect(edited2.rows['acme/app#50'].owner).toEqual({kind: 'seat', seat: '@neo-gpt', login: 'org-b'});
        expect(edited3.rows['acme/app#50'].owner).toEqual({kind: 'unowned', seat: null, login: 'org-b'})
    });
});

test.describe('openWorkReducer — informative pull_request_review checkSuites do not drop head CI from green (#1864)', () => {
    const approvedNode = ({
        rollup = 'PENDING',
        status = {state: 'SUCCESS', contexts: [{state: 'SUCCESS'}]},
        hasPreviousPage = false,
        suites = []
    } = {}) => ({
        ...node({
            number   : 88,
            head     : 'b2',
            rollup,
            verdict  : 'APPROVED',
            reviewers: [],
            reviews  : [{state: 'APPROVED', author: {__typename: 'User', login: 'neo-gpt'}, commit: {oid: 'b2'}}]
        }),
        closingIssuesReferences: {pageInfo: {hasNextPage: false}, nodes: []},
        commits                : {
            nodes: [{
                commit: {
                    oid              : 'b2',
                    status,
                    statusCheckRollup: {state: rollup},
                    checkSuites      : {pageInfo: {hasPreviousPage}, nodes: suites}
                }
            }]
        }
    });

    test('snapshot queries select commit.status and checkSuite status/workflow.id at unchanged GraphQL formula cost (AC-1)', () => {
        for (const query of [OPEN_WORK_SNAPSHOT, OPEN_WORK_OUTSIDE_SNAPSHOT]) {
            expect(query).toMatch(/status\s*\{\s*state\s*contexts\s*\{\s*context\s*state\s*\}\s*\}/);
            expect(query).toMatch(/checkSuites\(last:\s*100\)\s*\{\s*pageInfo\s*\{\s*hasPreviousPage\s*\}\s*nodes\s*\{\s*status\s*conclusion\s*workflowRun\s*\{\s*event\s*workflow\s*\{\s*id\s*\}/);
        }
        expect(openWorkQueryCost(OPEN_WORK_SNAPSHOT).formulaCost).toBe(5);
        expect(openWorkQueryCost(OPEN_WORK_OUTSIDE_SNAPSHOT).formulaCost).toBe(6);
    });

    test('approved head stays ci: green and awaitingMerge while pull_request_review suite is queued, running, or failed (AC-2)', () => {
        const headSuites = [
            {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_UNIT'}}},
            {status: 'COMPLETED', conclusion: 'SKIPPED', workflowRun: {event: 'pull_request', workflow: {id: 'WF_DEP'}}},
            {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: null}
        ];

        for (const [rollup, reviewSuite] of [
            ['PENDING', {status: 'QUEUED', conclusion: null, workflowRun: {event: 'pull_request_review', workflow: {id: 'WF_REV'}}}],
            ['PENDING', {status: 'IN_PROGRESS', conclusion: null, workflowRun: {event: 'pull_request_review', workflow: {id: 'WF_REV'}}}],
            ['FAILURE', {status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: {event: 'pull_request_review', workflow: {id: 'WF_REV'}}}]
        ]) {
            const row = normalizePullRequest(approvedNode({rollup, suites: [...headSuites, reviewSuite]}), identities);
            expect(row.ci).toBe('green');
            expect(holderOf(row)).toEqual({role: 'operator', kind: 'merge', ids: []});
        }

        // A superseded failed/cancelled run of the same head workflow.id does not poison a newer green run on the same SHA.
        const rerunGreen = normalizePullRequest(approvedNode({
            rollup: 'PENDING',
            status: null,
            suites: [
                {status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASE'}}},
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASE'}}},
                {status: 'QUEUED', conclusion: null, workflowRun: {event: 'pull_request_review', workflow: {id: 'WF_REV'}}}
            ]
        }), identities);
        expect(rerunGreen.ci).toBe('green');
        expect(holderOf(rerunGreen)).toEqual({role: 'operator', kind: 'merge', ids: []});
    });

    test('pending or failing non-review checkSuites, pending commit.status, and incomplete checkSuites pages never promote to green (AC-3)', () => {
        const reviewPending = {status: 'IN_PROGRESS', conclusion: null, workflowRun: {event: 'pull_request_review', workflow: {id: 'WF_REV'}}};

        // Pending pull_request checkSuite -> ci: 'pending'
        const suitePending = normalizePullRequest(approvedNode({
            rollup: 'PENDING',
            suites: [
                {status: 'IN_PROGRESS', conclusion: null, workflowRun: {event: 'pull_request', workflow: {id: 'WF_UNIT'}}},
                reviewPending
            ]
        }), identities);
        expect(suitePending.ci).toBe('pending');
        expect(holderOf(suitePending)).toEqual({role: 'none', kind: null, ids: []});

        // Pending legacy StatusContext (e.g. review-admission/mergeability) -> ci: 'pending'
        const statusPending = normalizePullRequest(approvedNode({
            rollup: 'PENDING',
            status: {state: 'PENDING', contexts: [{state: 'PENDING'}]},
            suites: [
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_UNIT'}}},
                reviewPending
            ]
        }), identities);
        expect(statusPending.ci).toBe('pending');
        expect(holderOf(statusPending)).toEqual({role: 'none', kind: null, ids: []});

        // Failing non-review checkSuite -> ci: 'red'
        const suiteFailed = normalizePullRequest(approvedNode({
            rollup: 'FAILURE',
            suites: [
                {status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: {event: 'pull_request', workflow: {id: 'WF_UNIT'}}},
                reviewPending
            ]
        }), identities);
        expect(suiteFailed.ci).toBe('red');

        // Incomplete checkSuites page (hasPreviousPage: true) falls back to statusCheckRollup.state
        const truncated = normalizePullRequest(approvedNode({
            rollup         : 'PENDING',
            hasPreviousPage: true,
            suites         : [
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_UNIT'}}},
                reviewPending
            ]
        }), identities);
        expect(truncated.ci).toBe('pending');
        expect(truncated.partial).toBe(true);
    });
});

test.describe('openWorkReducer — review-admission/mergeability status is distinguished from genuine CI through wake planning (#1899)', () => {
    const HEAD = '1'.repeat(40);

    const snapshotAdmissionNode = ({admission, unitPass, mergeable, login = 'neo-opus-ada', body = 'Authored by Ada (Claude Opus 5, Claude Code).'}) => {
        const rollup = !unitPass ? 'FAILURE'
            : admission === 'FAILURE' || admission === 'ERROR' ? admission
            : admission === 'PENDING' ? 'PENDING'
            : 'SUCCESS';

        return {
            ...node({head: HEAD, rollup, reviewers: ['neo-gpt'], login, body}),
            mergeable,
            closingIssuesReferences: {pageInfo: {hasNextPage: false}, nodes: []},
            commits                : {
                nodes: [{
                    commit: {
                        oid              : HEAD,
                        status           : {state: admission, contexts: [{context: 'review-admission/mergeability', state: admission}]},
                        statusCheckRollup: {state: rollup},
                        checkSuites      : {
                            pageInfo: {hasPreviousPage: false},
                            nodes   : [{
                                status     : 'COMPLETED',
                                conclusion : unitPass ? 'SUCCESS' : 'FAILURE',
                                workflowRun: {event: 'pull_request', workflow: {id: 'WF_UNIT'}}
                            }]
                        }
                    }
                }]
            }
        };
    };

    const rollupAdmissionNode = ({admission, unitPass, mergeable}) => {
        const rollup = !unitPass ? 'FAILURE'
            : admission === 'FAILURE' || admission === 'ERROR' ? admission
            : admission === 'PENDING' ? 'PENDING'
            : 'SUCCESS';

        return {
            ...node({head: HEAD, rollup, reviewers: ['neo-gpt']}),
            mergeable,
            closingIssuesReferences: {pageInfo: {hasNextPage: false}, nodes: []},
            commits                : {
                nodes: [{
                    commit: {
                        oid              : HEAD,
                        statusCheckRollup: {
                            state   : rollup,
                            contexts: {
                                pageInfo: {hasNextPage: false},
                                nodes   : [
                                    {__typename: 'StatusContext', context: 'review-admission/mergeability', state: admission},
                                    {
                                        __typename: 'CheckRun',
                                        name      : 'unit',
                                        status    : 'COMPLETED',
                                        conclusion: unitPass ? 'SUCCESS' : 'FAILURE',
                                        checkSuite: {app: {id: 'APP_1'}, workflowRun: {event: 'pull_request', workflow: {id: 'WF_UNIT'}}}
                                    }
                                ]
                            }
                        }
                    }
                }]
            }
        };
    };

    const planSingle = input => {
        const
            at      = '2026-11-22T23:00:00Z',
            row     = normalizePullRequest(input, identities, {apiBase: 'https://api.github.com'}),
            reduced = reduceOpenWork({
                previous: {rows: {}, closed: {}, complete: true, missed: []},
                observed: {rows: [row], complete: true, missed: []},
                terminal: {rows: [], complete: true},
                since   : null,
                id      : at,
                identities
            }),
            planned = planOpenWorkWakes({
                state        : {observedAt: at, coverage: 'complete', snapshot: reduced, transitions: []},
                ledger       : {pulse: '2026-11-22T22:59:00Z', holding: {}, pendingMerges: {}, baselines: {}},
                now          : Date.parse(at),
                rotationSeats: ['@neo-opus-ada'],
                routeOf      : () => 'reachable'
            });

        return {row, wakes: planned.wakes.map(({to, role, kind}) => `${role}:${kind}:${to}`)};
    };

    test('admission-only conflict routes rebase, admission-only error/pending withholds review without CI repair, and unit/mixed failures retain repair-ci', () => {
        const cases = [
            {admission: 'SUCCESS', unitPass: true,  mergeable: 'CONFLICTING', expectedCi: 'green', expectedWakes: ['author:rebase:@neo-opus-ada']},
            {admission: 'FAILURE', unitPass: true,  mergeable: 'CONFLICTING', expectedCi: 'green', expectedWakes: ['author:rebase:@neo-opus-ada']},
            {admission: 'ERROR',   unitPass: true,  mergeable: 'UNKNOWN',     expectedCi: 'green', expectedWakes: []},
            {admission: 'ERROR',   unitPass: true,  mergeable: 'MERGEABLE',   expectedCi: 'green', expectedWakes: []},
            {admission: 'PENDING', unitPass: true,  mergeable: 'UNKNOWN',     expectedCi: 'green', expectedWakes: []},
            {admission: 'SUCCESS', unitPass: false, mergeable: 'MERGEABLE',   expectedCi: 'red',   expectedWakes: ['author:repair-ci:@neo-opus-ada']},
            {admission: 'FAILURE', unitPass: false, mergeable: 'CONFLICTING', expectedCi: 'red',   expectedWakes: ['author:repair-ci:@neo-opus-ada']},
            {admission: 'SUCCESS', unitPass: true,  mergeable: 'MERGEABLE',   expectedCi: 'green', expectedWakes: ['reviewer:review:@neo-gpt']}
        ];

        for (const builder of [snapshotAdmissionNode, rollupAdmissionNode]) {
            for (const item of cases) {
                const {row, wakes} = planSingle(builder(item));
                expect(row.ci, `${builder.name}:${item.admission}:${item.unitPass}:${item.mergeable}`).toBe(item.expectedCi);
                expect(wakes, `${builder.name}:${item.admission}:${item.unitPass}:${item.mergeable}`).toEqual(item.expectedWakes);
            }
        }
    });

    test('recovery on the same head wakes the already-requested reviewer after an admission-only source error clears', () => {
        const step = repairJourney();

        const held = step(1, snapshotAdmissionNode({admission: 'ERROR', unitPass: true, mergeable: 'UNKNOWN'}));
        expect(held.row.ci).toBe('green');
        expect(held.row.reviewAdmission).toBe('error');
        expect(held.wakes).toEqual([]);

        const heldOnCachedMergeable = step(2, snapshotAdmissionNode({admission: 'ERROR', unitPass: true, mergeable: 'MERGEABLE'}));
        expect(heldOnCachedMergeable.wakes).toEqual([]);

        const recovered = step(3, snapshotAdmissionNode({admission: 'SUCCESS', unitPass: true, mergeable: 'MERGEABLE'}));
        expect(recovered.row.ci).toBe('green');
        expect(recovered.row.reviewAdmission).toBe('success');
        expect(recovered.wakes.map(({to, role, kind, head}) => ({to, role, kind, head}))).toEqual([{
            to  : '@neo-gpt',
            role: 'reviewer',
            kind: 'review',
            head: HEAD
        }]);
    });
});

test.describe('openWorkReducer — superseded same-SHA workflow suites deduplicate without review or admission contexts (#1923)', () => {
    const HEAD = 'fe6d3164af0eae2881150b74cb60a326f687ae9f';

    function outsideRerunNode({
        rollup = 'FAILURE',
        status = null,
        hasPreviousPage = false,
        suites,
        rollupContexts
    }) {
        return {
            ...node({
                number   : 1917,
                head     : HEAD,
                rollup,
                verdict  : 'APPROVED',
                reviewers: [],
                login    : 'Raghav-dot113',
                body     : 'Resolves #1624\n\nAuthored by @Raghav-dot113 (GPT-6, reasoning: default, ChatGPT).',
                reviews  : [{state: 'APPROVED', author: {__typename: 'User', login: 'neo-opus-ada'}, commit: {oid: HEAD}}]
            }),
            id                     : 'PR_1917',
            authorAssociation      : 'FIRST_TIME_CONTRIBUTOR',
            author                 : {__typename: 'User', login: 'Raghav-dot113'},
            mergeStateStatus       : 'CLEAN',
            closingIssuesReferences: {pageInfo: {hasNextPage: false}, nodes: []},
            commitMessages         : outsideCommitMessages({head: HEAD, author: {__typename: 'User', login: 'Raghav-dot113'}}),
            comments               : {pageInfo: {hasPreviousPage: false}, nodes: []},
            commits                : {
                nodes: [{
                    commit: {
                        oid              : HEAD,
                        status,
                        statusCheckRollup: {
                            state: rollup,
                            ...(rollupContexts ? {contexts: {pageInfo: {hasNextPage: false}, nodes: rollupContexts}} : {})
                        },
                        checkSuites: {
                            pageInfo: {hasPreviousPage},
                            nodes   : suites
                        }
                    }
                }]
            }
        };
    }

    test('pull_request:edited green rerun superseding a synchronize failure resolves ci: green, awaitingMerge, and zero repair-ci wakes (AC-1, AC-3)', () => {
        const raw = outsideRerunNode({
            rollup: 'FAILURE',
            status: null,
            suites: [
                {status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}},
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_UNIT'}}},
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_INTEGRATION'}}},
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: null},
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}}
            ],
            rollupContexts: [
                {
                    __typename : 'CheckRun',
                    id         : 'CR_BASE_FAIL',
                    name       : 'Shared PR Baseline / PR baseline',
                    status     : 'COMPLETED',
                    conclusion : 'FAILURE',
                    startedAt  : '2026-11-24T15:48:00Z',
                    completedAt: '2026-11-24T15:48:48Z',
                    checkSuite : {app: {id: 'APP_GHA', slug: 'github-actions'}, workflowRun: {workflow: {id: 'WF_BASELINE', name: 'Shared PR Baseline'}}}
                },
                {
                    __typename : 'CheckRun',
                    id         : 'CR_BASE_PASS',
                    name       : 'Shared PR Baseline / PR baseline',
                    status     : 'COMPLETED',
                    conclusion : 'SUCCESS',
                    startedAt  : '2026-11-25T00:29:10Z',
                    completedAt: '2026-11-25T00:29:55Z',
                    checkSuite : {app: {id: 'APP_GHA', slug: 'github-actions'}, workflowRun: {workflow: {id: 'WF_BASELINE', name: 'Shared PR Baseline'}}}
                }
            ]
        });

        const
            at           = '2026-11-25T08:04:00Z',
            row          = normalizePullRequest(raw, identities, {apiBase: 'https://api.github.com'}),
            seatFamilies = {'@neo-opus-ada': 'claude'},
            reduced      = reduceOpenWork({
                previous: {rows: {}, closed: {}, complete: true, missed: []},
                observed: {rows: [row], complete: true, missed: []},
                terminal: {rows: [], complete: true},
                since   : null,
                id      : at,
                identities
            }),
            planned     = planOpenWorkWakes({
                state        : {observedAt: at, coverage: 'complete', snapshot: reduced, transitions: []},
                ledger       : {pulse: '2026-11-25T08:03:00Z', holding: {}, pendingMerges: {}, baselines: {}},
                now          : Date.parse(at),
                rotationSeats: ['@neo-opus-ada'],
                seatFamilies,
                routeOf      : () => 'reachable'
            });

        expect(row.ciRepairEvidence?.failedChecks).toEqual([]);
        expect(row.ci).toBe('green');
        expect(holderOf(row, {seatFamilies})).toEqual({role: 'operator', kind: 'merge', ids: []});
        expect(planned.wakes).toEqual([]);
    });

    test('preserves fail-closed red or pending when newest rerun fails/runs, sibling suite or status fails/pends, or checkSuites is truncated (AC-2)', () => {
        const seatFamilies = {'@neo-opus-ada': 'claude'};

        // Newest suite for WF_BASELINE failed after an earlier pass -> 'red'
        const newestFailed = normalizePullRequest(outsideRerunNode({
            rollup: 'FAILURE',
            suites: [
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}},
                {status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}}
            ]
        }), identities);
        expect(newestFailed.ci).toBe('red');
        expect(holderOf(newestFailed, {seatFamilies})).toEqual({role: 'rotation', kind: 'repair-ci', ids: []});

        // Newest suite for WF_BASELINE still running -> 'pending'
        const newestPending = normalizePullRequest(outsideRerunNode({
            rollup: 'FAILURE',
            suites: [
                {status: 'COMPLETED',  conclusion: 'FAILURE', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}},
                {status: 'IN_PROGRESS', conclusion: null,     workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}}
            ]
        }), identities);
        expect(newestPending.ci).toBe('pending');
        expect(holderOf(newestPending, {seatFamilies})).toEqual({role: 'none', kind: null, ids: []});

        // WF_BASELINE rerun passed, but WF_UNIT is failing -> 'red'
        const siblingFailed = normalizePullRequest(outsideRerunNode({
            rollup: 'FAILURE',
            suites: [
                {status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}},
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}},
                {status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: {event: 'pull_request', workflow: {id: 'WF_UNIT'}}}
            ]
        }), identities);
        expect(siblingFailed.ci).toBe('red');

        // Non-admission StatusContext failing -> 'red'
        const statusFailed = normalizePullRequest(outsideRerunNode({
            rollup: 'FAILURE',
            status: {state: 'FAILURE', contexts: [{context: 'external/cla', state: 'FAILURE'}]},
            suites: [
                {status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}},
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}}
            ]
        }), identities);
        expect(statusFailed.ci).toBe('red');

        // Truncated checkSuites page -> falls back to statusCheckRollup.state ('red') and marks partial
        const truncated = normalizePullRequest(outsideRerunNode({
            rollup         : 'FAILURE',
            hasPreviousPage: true,
            suites         : [
                {status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}},
                {status: 'COMPLETED', conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}}
            ]
        }), identities);
        expect(truncated.ci).toBe('red');
        expect(truncated.partial).toBe(true);
    });
});

test.describe('openWorkReducer — parent closeout selector, holder fallback, deduplication and open-sub clearing (#1919)', () => {
    const subIssue = ({
        number = 101,
        closedAt = '2026-11-25T10:00:00Z',
        parentNumber = 100,
        parentState = 'OPEN',
        repo = 'acme/app',
        author = 'neo-opus-ada',
        assignees = ['neo-opus-ada'],
        total = 2,
        completed = 2
    } = {}) => ({
        number,
        closedAt,
        parent: parentNumber === null ? null : {
            number          : parentNumber,
            state           : parentState,
            repository      : {nameWithOwner: repo},
            author          : author ? {login: author} : null,
            assignees       : {nodes: assignees.map(login => ({login}))},
            subIssuesSummary: {total, completed}
        }
    });

    test('OPEN_WORK_CLOSEOUT prices at formulaCost 1 and qualifies only watched OPEN parents with total > 0 && completed === total', () => {
        expect(openWorkQueryCost(OPEN_WORK_CLOSEOUT)).toMatchObject({formulaCost: 1});

        const normalized = normalizeCloseout([
            subIssue({number: 101, closedAt: '2026-11-25T10:01:00Z', parentNumber: 100}),
            subIssue({number: 102, closedAt: '2026-11-25T10:02:30Z', parentNumber: 100}),
            subIssue({number: 103, parentNumber: null}),
            subIssue({number: 104, parentNumber: 105, repo: 'other/private'}),
            subIssue({number: 106, parentNumber: 107, total: 0, completed: 0}),
            subIssue({number: 108, parentNumber: 109, total: 3, completed: 2}),
            subIssue({number: 110, parentNumber: 111, parentState: 'CLOSED', total: 2, completed: 2})
        ], identities, ['acme/app']);

        expect(normalized).toEqual([
            {key: 'acme/app#100', repo: 'acme/app', number: 100, status: 'closeout', at: '2026-11-25T10:02:30Z', seats: ['@neo-opus-ada'], role: 'assignee'},
            {key: 'acme/app#109', repo: 'acme/app', number: 109, status: 'open-sub'},
            {key: 'acme/app#111', repo: 'acme/app', number: 111, status: 'open-sub'}
        ]);
    });

    test('holder resolution wakes every agent assignee, falls back to author only when unassigned, and omits human/outsider holders', () => {
        expect(normalizeCloseout([
            // multiple agent assignees + human operator: only agent assignees receive wakes
            subIssue({parentNumber: 10, assignees: ['tobiu', 'neo-opus-ada', 'neo-gpt', 'neo-opus-ada']}),
            // unassigned parent with agent author: falls back to author
            subIssue({parentNumber: 11, assignees: [], author: 'neo-gpt-emmy'}),
            // assigned to human operator only (even with agent author): NOT unassigned, omitted
            subIssue({parentNumber: 12, assignees: ['tobiu'], author: 'neo-opus-ada'}),
            // unassigned parent with human/outsider author: omitted
            subIssue({parentNumber: 13, assignees: [], author: 'tobiu'})
        ], identities, ['acme/app'])).toEqual([
            {key: 'acme/app#10', repo: 'acme/app', number: 10, status: 'closeout', at: '2026-11-25T10:00:00Z', seats: ['@neo-opus-ada', '@neo-gpt'], role: 'assignee'},
            {key: 'acme/app#11', repo: 'acme/app', number: 11, status: 'closeout', at: '2026-11-25T10:00:00Z', seats: ['@neo-gpt-emmy'], role: 'author'}
        ]);
    });

    test('reduceOpenWork baselines pulse 1, deduplicates overlap re-reads, clears on open-sub re-observation, and emits a new episode on re-close', () => {
        const step = (previous, nodes, id, since = '2026-11-25T09:50:00Z') => reduceOpenWork({
            previous,
            observed: {rows: [], complete: true},
            terminal: {rows: [], complete: true},
            closeout: {rows: normalizeCloseout(nodes, identities, ['acme/app']), complete: true, since},
            since,
            id,
            identities
        });

        // Baseline pulse emits nothing
        const p0 = step(null, [subIssue({closedAt: '2026-11-25T10:00:00Z'})], '2026-11-25T10:00:10Z', null);
        expect(p0.transitions).toEqual([]);

        // First post-baseline observation emits one closeout transition
        const p1 = step(p0, [subIssue({closedAt: '2026-11-25T10:01:00Z'})], '2026-11-25T10:01:10Z');
        expect(p1.transitions).toEqual([expect.objectContaining({
            key    : 'acme/app#100',
            head   : null,
            kind   : 'closeout',
            episode: '2026-11-25T10:01:00Z',
            seats  : ['@neo-opus-ada']
        })]);

        // Overlap re-read of the same closedAt emits nothing
        const p2 = step(p1, [subIssue({closedAt: '2026-11-25T10:01:00Z'})], '2026-11-25T10:02:10Z');
        expect(p2.transitions).toEqual([]);

        // Re-observing the parent with an open sub retires closeouts and records openSubs
        const p3 = step(p2, [subIssue({closedAt: '2026-11-25T10:01:00Z', total: 3, completed: 2})], '2026-11-25T10:03:10Z');
        expect(p3.transitions).toEqual([]);
        expect(p3.closeouts).toBeUndefined();
        expect(p3.openSubs).toEqual({'acme/app#100': '2026-11-25T10:03:10Z'});

        // Closing the new/reopened sub carries a new closedAt -> new episode, clearing openSubs
        const p4 = step(p3, [subIssue({number: 103, closedAt: '2026-11-25T10:04:00Z', total: 3, completed: 3})], '2026-11-25T10:04:10Z');
        expect(p4.openSubs).toBeUndefined();
        expect(p4.transitions).toEqual([expect.objectContaining({
            key    : 'acme/app#100',
            kind   : 'closeout',
            episode: '2026-11-25T10:04:00Z'
        })]);
    });
});

test.describe('openWorkReducer — unanswered identity rows withhold false unowned verdicts (#1945)', () => {
    test('unanswered identities mark a named known-account PR partial without certifying unowned, while missing author lines and answered misses stay unowned', () => {
        const
            unanswered = {
                complete: () => false,
                byLogin : login => login === 'neo-opus-ada' ? '@neo-opus-ada' : null,
                byName  : () => null
            },
            answeredMiss = {
                complete: () => true,
                byLogin : login => login === 'neo-opus-ada' ? '@neo-opus-ada' : null,
                byName  : () => null
            },
            head = 'a'.repeat(40);

        // Brand-new named PR seen while identityRows is unanswered: partial=true, ownerComplete=false -> zero unowned wakes.
        const unreadNamed = normalizePullRequest(node({head, reviewers: [], body: 'Authored by Ada (Claude Opus 5, Claude Code).'}), unanswered);
        expect(unreadNamed.ownerComplete).toBe(false);
        expect(unreadNamed.partial).toBe(true);

        const reducedUnread = reduceOpenWork({
            previous: null,
            observed: {rows: [unreadNamed], complete: true},
            terminal: {rows: [], complete: true},
            since   : null,
            id      : '2026-11-26T04:17:36.153Z'
        });
        const plannedUnread = planOpenWorkWakes({
            state        : {observedAt: '2026-11-26T04:17:36.153Z', coverage: 'complete', snapshot: reducedUnread, transitions: []},
            ledger       : {pulse: '2026-11-26T04:16:36.000Z', holding: {}, pendingMerges: {}, baselines: {}},
            now          : Date.parse('2026-11-26T04:17:36.153Z'),
            rotationSeats: ['@neo-gemini-julia'],
            routeOf      : () => 'reachable'
        });
        expect(plannedUnread.wakes).toEqual([]);

        // Missing Authored by line is genuinely unowned even when identityRows is unanswered.
        const missingAuthorLine = normalizePullRequest(node({head, reviewers: [], body: 'Resolves #7'}), unanswered);
        expect(missingAuthorLine.owner).toEqual({kind: 'unowned', seat: null, login: 'neo-opus-ada'});
        expect(missingAuthorLine.ownerComplete).toBe(true);
        expect(missingAuthorLine.partial).toBe(false);

        // Answered identity table lacking the named social name stays genuinely unowned.
        const answeredUnknownName = normalizePullRequest(node({head, reviewers: [], body: 'Authored by Nobody (Claude).'}), answeredMiss);
        expect(answeredUnknownName.owner).toEqual({kind: 'unowned', seat: null, login: 'neo-opus-ada'});
        expect(answeredUnknownName.ownerComplete).toBe(true);
        expect(answeredUnknownName.partial).toBe(false);

        // Shared login across two named seats: retaining the previous seat requires the observed author name to match too.
        const
            sharedAnswered = {
                complete: () => true,
                byLogin : login => login === 'neo-shared' ? '@neo-shared' : null,
                byName  : name => ({Alice: '@neo-alice', Bob: '@neo-bob'})[name] ?? null
            },
            sharedUnread   = {
                complete: () => false,
                byLogin : login => login === 'neo-shared' ? '@neo-shared' : null,
                byName  : () => null
            },
            aliceRow       = normalizePullRequest(node({head, login: 'neo-shared', reviewers: [], body: 'Authored by Alice (Gemini).'}), sharedAnswered),
            s1             = reduceOpenWork({
                previous: null,
                observed: {rows: [aliceRow], complete: true},
                terminal: {rows: [], complete: true},
                since   : null,
                id      : '2026-11-26T09:00:00.000Z'
            });
        expect(s1.rows['acme/app#7']).toMatchObject({
            owner        : {kind: 'seat', seat: '@neo-alice', login: 'neo-shared'},
            ownerName    : 'Alice',
            ownerComplete: true,
            partial      : false
        });

        // Unchanged Alice claim during an unread presence pulse keeps @neo-alice on a partial row.
        const
            aliceUnread = normalizePullRequest(node({head, login: 'neo-shared', reviewers: [], body: 'Authored by Alice (Gemini).'}), sharedUnread),
            s2          = reduceOpenWork({
                previous: s1,
                observed: {rows: [aliceUnread], complete: true},
                terminal: {rows: [], complete: true},
                since   : null,
                id      : '2026-11-26T09:01:00.000Z'
            });
        expect(s2.rows['acme/app#7']).toMatchObject({
            owner        : {kind: 'seat', seat: '@neo-alice', login: 'neo-shared'},
            ownerName    : 'Alice',
            ownerComplete: false,
            partial      : true
        });

        // Changing body to Authored by Bob under the same login during an unread pulse withholds @neo-alice while staying partial.
        const
            bobUnread = normalizePullRequest(node({head, login: 'neo-shared', reviewers: [], body: 'Authored by Bob (Gemini).'}), sharedUnread),
            s3        = reduceOpenWork({
                previous: s2,
                observed: {rows: [bobUnread], complete: true},
                terminal: {rows: [], complete: true},
                since   : null,
                id      : '2026-11-26T09:02:00.000Z'
            }),
            planBobUnread = planOpenWorkWakes({
                state        : {observedAt: '2026-11-26T09:02:00.000Z', coverage: 'partial', snapshot: s3, transitions: []},
                ledger       : {pulse: '2026-11-26T09:01:00.000Z', holding: {}, pendingMerges: {}, baselines: {}},
                now          : Date.parse('2026-11-26T09:02:00.000Z'),
                rotationSeats: ['@neo-gemini-julia'],
                routeOf      : () => 'reachable'
            });
        expect(s3.rows['acme/app#7']).toMatchObject({
            owner        : {kind: 'unowned', seat: null, login: 'neo-shared'},
            ownerName    : 'Bob',
            ownerComplete: false,
            partial      : true
        });
        expect(planBobUnread.wakes).toEqual([]);

        // Once presence answers again, Bob resolves cleanly to @neo-bob.
        const
            bobAnswered = normalizePullRequest(node({head, login: 'neo-shared', reviewers: [], body: 'Authored by Bob (Gemini).'}), sharedAnswered),
            s4          = reduceOpenWork({
                previous: s3,
                observed: {rows: [bobAnswered], complete: true},
                terminal: {rows: [], complete: true},
                since   : null,
                id      : '2026-11-26T09:03:00.000Z'
            });
        expect(s4.rows['acme/app#7']).toMatchObject({
            owner        : {kind: 'seat', seat: '@neo-bob', login: 'neo-shared'},
            ownerName    : 'Bob',
            ownerComplete: true,
            partial      : false
        });
    });
});

test.describe('openWorkReducer — green rollup demotes to pending while a non-review suite is active (#1998)', () => {
    const rerunHeadNode = ({
        head = 'b'.repeat(40),
        rollup = 'SUCCESS',
        suites = [],
        hasPreviousPage = false,
        reviewers = [],
        verdict = 'REVIEW_REQUIRED'
    } = {}) => {
        const raw = node({head, rollup, reviewers, verdict});
        raw.commits.nodes[0].commit.checkSuites = {
            pageInfo: {hasPreviousPage},
            nodes   : suites
        };
        return raw
    };

    test('demotes transient SUCCESS rollup to pending when latest non-review suite is active and suppresses premature route-review wake', () => {
        for (const activeStatus of ['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED']) {
            const
                at  = '2026-12-01T13:31:20.441Z',
                raw = rerunHeadNode({
                    suites: [
                        {status: 'COMPLETED',  conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}},
                        {status: activeStatus, conclusion: null,      workflowRun: {event: 'pull_request', workflow: {id: 'WF_ENGINE'}}}
                    ]
                }),
                row = normalizePullRequest(raw, identities),
                reduced = reduceOpenWork({
                    previous: {rows: {}, closed: {}, complete: true, missed: []},
                    observed: {rows: [row], complete: true, missed: []},
                    terminal: {rows: [], complete: true},
                    since   : null,
                    id      : at,
                    identities
                }),
                planned = planOpenWorkWakes({
                    state        : {observedAt: at, coverage: 'complete', snapshot: reduced, transitions: []},
                    ledger       : {pulse: '2026-12-01T13:30:20.000Z', holding: {}, pendingMerges: {}, baselines: {}},
                    now          : Date.parse(at),
                    rotationSeats: ['@neo-gpt'],
                    routeOf      : () => 'reachable'
                });

            expect(row.ci, `status ${activeStatus} must demote green rollup`).toBe('pending');
            expect(holderOf(row)).toEqual({role: 'none', kind: null, ids: []});
            expect(planned.wakes).toEqual([]);
        }

        // Unkeyed non-review suite (no workflowRun.workflow.id) in IN_PROGRESS also demotes green
        const unkeyedActive = normalizePullRequest(rerunHeadNode({
            suites: [
                {status: 'COMPLETED',   conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_BASELINE'}}},
                {status: 'IN_PROGRESS', conclusion: null}
            ]
        }), identities);
        expect(unkeyedActive.ci).toBe('pending');
        expect(holderOf(unkeyedActive)).toEqual({role: 'none', kind: null, ids: []});

        // Query cost stays unchanged at 5 / 6
        expect(openWorkQueryCost(OPEN_WORK_SNAPSHOT)).toMatchObject({formulaCost: 5});
        expect(openWorkQueryCost(OPEN_WORK_OUTSIDE_SNAPSHOT)).toMatchObject({formulaCost: 6});
    });

    test('preserves green rollup when suites are empty, omit status, only review suites are active, superseded incomplete suite completed, or page is truncated', () => {
        // Empty checkSuites.nodes
        expect(normalizePullRequest(rerunHeadNode({suites: []}), identities).ci).toBe('green');

        // Legacy suite omitting string status
        expect(normalizePullRequest(rerunHeadNode({
            suites: [{conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_ENGINE'}}}]
        }), identities).ci).toBe('green');

        // Active pull_request_review suite while non-review suites are COMPLETED stays green
        expect(normalizePullRequest(rerunHeadNode({
            suites: [
                {status: 'COMPLETED',   conclusion: 'SUCCESS', workflowRun: {event: 'pull_request',        workflow: {id: 'WF_ENGINE'}}},
                {status: 'IN_PROGRESS', conclusion: null,      workflowRun: {event: 'pull_request_review', workflow: {id: 'WF_REVIEW'}}}
            ]
        }), identities).ci).toBe('green');

        // Older incomplete suite superseded by newer COMPLETED suite of the same workflow.id
        expect(normalizePullRequest(rerunHeadNode({
            suites: [
                {status: 'IN_PROGRESS', conclusion: null,      workflowRun: {event: 'pull_request', workflow: {id: 'WF_ENGINE'}}},
                {status: 'COMPLETED',   conclusion: 'SUCCESS', workflowRun: {event: 'pull_request', workflow: {id: 'WF_ENGINE'}}}
            ]
        }), identities).ci).toBe('green');

        // Truncated checkSuites page falls back to rollup ('green')
        expect(normalizePullRequest(rerunHeadNode({
            hasPreviousPage: true,
            suites         : [
                {status: 'IN_PROGRESS', conclusion: null, workflowRun: {event: 'pull_request', workflow: {id: 'WF_ENGINE'}}}
            ]
        }), identities).ci).toBe('green');
    });
});

test.describe('openWorkReducer — outside repair evidence projection (#1765)', () => {
    test('normalizePullRequest projects outsideRepair and reviewerId from enriched commits and fails closed on truncation', () => {
        const
            OID_1       = '1'.repeat(40),
            HEAD        = '2'.repeat(40),
            BASE        = 'b'.repeat(40),
            OPENER      = {__typename: 'User', databaseId: 99, login: 'contributor'},
            ADA         = {__typename: 'User', databaseId: 201, login: 'neo-opus-ada'},
            GPT         = {__typename: 'User', databaseId: 101, login: 'neo-gpt'},
            baseOutside = (commitNodes, {hasNextPage = false, totalCount = commitNodes.length, enriched = null, reviewer = ADA, reviewCommitOid = HEAD} = {}) => ({
                ...node({number: 99, head: HEAD, rollup: 'SUCCESS', verdict: 'APPROVED', reviewers: [], login: 'contributor', body: 'Plain PR.',
                    reviews: [{state: 'APPROVED', submittedAt: '2026-11-16T08:00:00Z', author: reviewer, commit: {oid: reviewCommitOid}}]}),
                authorAssociation      : 'CONTRIBUTOR',
                author                 : OPENER,
                baseRefOid             : BASE,
                closingIssuesReferences: {pageInfo: {hasNextPage: false}, nodes: []},
                commitMessages         : {totalCount, pageInfo: {hasNextPage}, nodes: commitNodes},
                ...(enriched ? {_enrichedCommits: enriched} : {}),
                commits                : {nodes: [{commit: {oid: HEAD, statusCheckRollup: {state: 'SUCCESS'}}}]}
            });

        const contentCommits = [
            {commit: {oid: OID_1, message: 'feat: opener', parents: {totalCount: 1, nodes: [{oid: BASE}]}, author: {user: OPENER}, committer: {user: OPENER}}},
            {commit: {oid: HEAD, message: 'fix: semantics', parents: {totalCount: 1, nodes: [{oid: OID_1}]}, author: {user: ADA}, committer: {user: ADA}}}
        ];
        const enrichedContent = [
            {oid: OID_1, author: OPENER, committer: OPENER, parents: {totalCount: 1, oids: [BASE]}},
            {oid: HEAD, author: ADA, committer: ADA, parents: {totalCount: 1, oids: [OID_1]}, diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-a\n+b'}]}}
        ];
        const contentRow = normalizePullRequest(baseOutside(contentCommits, {enriched: enrichedContent}), identities);
        expect(contentRow.outsideRepair).toEqual({
            code                : null,
            head                : HEAD,
            repairAuthorFamilies: [],
            repairAuthorIds     : ['201'],
            repairSeats         : ['@neo-opus-ada'],
            state               : 'complete'
        });
        expect(contentRow.opinions[0]).toMatchObject({reviewer: '@neo-opus-ada', reviewerId: '201', state: 'APPROVED', onHead: true});
        expect(holderOf(contentRow, {seatFamilies: {'@neo-opus-ada': 'claude', '@neo-gpt': 'gpt'}})).toEqual({role: 'rotation', kind: 'review', ids: []});

        // On-head parity with PullRequestService: stale prior-head GPT approval routes Round-2 re-review (never operator/merge); on-head GPT approval routes to operator/merge
        const staleGptRow = normalizePullRequest(baseOutside(contentCommits, {enriched: enrichedContent, reviewer: GPT, reviewCommitOid: OID_1}), identities);
        expect(staleGptRow.opinions[0]).toMatchObject({reviewer: '@neo-gpt', reviewerId: '101', state: 'APPROVED', onHead: false});
        expect(holderOf(staleGptRow, {seatFamilies: {'@neo-opus-ada': 'claude', '@neo-gpt': 'gpt'}})).toEqual({role: 'reviewer', kind: 'review', ids: ['@neo-gpt']});

        const freshGptRow = normalizePullRequest(baseOutside(contentCommits, {enriched: enrichedContent, reviewer: GPT, reviewCommitOid: HEAD}), identities);
        expect(holderOf(freshGptRow, {seatFamilies: {'@neo-opus-ada': 'claude', '@neo-gpt': 'gpt'}})).toEqual({role: 'operator', kind: 'merge', ids: []});

        // Truncated commit window -> outsideRepair unavailable -> holderOf returns unknown
        const truncatedRow = normalizePullRequest(baseOutside([
            {commit: {oid: HEAD, message: 'feat: opener', parents: {totalCount: 1, nodes: [{oid: BASE}]}, author: {user: OPENER}, committer: {user: OPENER}}}
        ], {hasNextPage: true, totalCount: 2}), identities);
        expect(truncatedRow.outsideRepair).toMatchObject({state: 'unavailable', code: 'repair-commit-history-unavailable'});
        expect(holderOf(truncatedRow, {seatFamilies: {'@neo-opus-ada': 'claude'}})).toEqual({role: 'unknown', kind: null, ids: []});

        // Truncated comment window on mechanical commit without visible receipt -> fail closed (never misclassify as content)
        const truncatedReceiptRow = normalizePullRequest({
            ...baseOutside(contentCommits, {
                enriched: [
                    {oid: OID_1, author: OPENER, committer: OPENER, parents: {totalCount: 1, oids: [BASE]}},
                    {oid: HEAD, author: ADA, committer: ADA, parents: {totalCount: 1, oids: [OID_1]}, diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-x\r\n+x'}]}}
                ]
            }),
            comments: {pageInfo: {hasPreviousPage: true}, nodes: []}
        }, identities);
        expect(truncatedReceiptRow.outsideRepair).toMatchObject({state: 'unavailable', code: 'repair-receipt-comments-truncated', repairAuthorIds: [], repairSeats: []});
        expect(holderOf(truncatedReceiptRow, {seatFamilies: {'@neo-opus-ada': 'claude'}})).toEqual({role: 'unknown', kind: null, ids: []});

        // Truncated comment window on genuine content commit -> still classifies as content
        const truncatedContentRow = normalizePullRequest({
            ...baseOutside(contentCommits, {enriched: enrichedContent, reviewer: GPT, reviewCommitOid: HEAD}),
            comments: {pageInfo: {hasPreviousPage: true}, nodes: []}
        }, identities);
        expect(truncatedContentRow.outsideRepair).toMatchObject({state: 'complete', repairAuthorIds: ['201'], repairSeats: ['@neo-opus-ada']});
        expect(holderOf(truncatedContentRow, {seatFamilies: {'@neo-opus-ada': 'claude', '@neo-gpt': 'gpt'}})).toEqual({role: 'operator', kind: 'merge', ids: []});
    });
});
