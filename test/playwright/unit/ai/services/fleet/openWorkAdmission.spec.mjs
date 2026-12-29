import {setup} from '../../../../setup.mjs';

setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'OpenWorkAdmissionTest'}});

import {expect, test}             from '@playwright/test';
import {prAdmissionMarker}        from 'neo.mjs/buildScripts/util/contributorPolicy.mjs';
import Neo                        from 'neo.mjs/src/Neo.mjs';
import * as core                  from 'neo.mjs/src/core/_export.mjs';
import {completeOutsideRepair}    from '../../helpers/outsideRepairFixtures.mjs';
import OpenWorkAdmission          from '../../../../../../ai/services/fleet/openWorkAdmission.mjs';
import {projectOpenWork}          from '../../../../../../ai/services/fleet/fleetOpenWorkSource.mjs';
import {holderOf, mergeLineOf, responderOf} from '../../../../../../ai/services/fleet/openWorkHolder.mjs';
import {planOpenWorkWakes}         from '../../../../../../ai/services/fleet/openWorkWakes.mjs';
import {createOpenWorkWakeRound}   from '../../../../../../ai/services/fleet/wireFleetOpenWorkWakes.mjs';

const
    at            = second => new Date(Date.parse('2027-01-03T08:00:00Z') + second * 1000).toISOString(),
    rotationSeats = ['@neo-gpt-emmy', '@neo-opus-grace'],
    command       = {by: 'author', speakerId: 77001, commentId: 8800123, at: at(3), member: false},
    question      = {...command, commentId: 8151183735, at: at(5)},
    other         = {...question, by: 'other', speakerId: 88002},
    held          = {held: true, reviewAfter: at(6)},
    admitted      = {admissionId: 8151183734, handledCommandId: command.commentId},
    paused        = {...admitted, paused: true};

/** @summary A complete outside observation. The head never moves when the decision does. */
function row(contribution, turns = [], changes = {}) {
    return {
        repo: 'neomjs/neo', number: 25900, key: 'neomjs/neo#25900', head: 'a'.repeat(40),
        owner: {kind: 'outside'}, authorId: 77001, authorType: 'User', authorAssociation: 'NONE',
        partial: false, draft: false, reviews: [], requested: [], opinions: [], mergeable: 'MERGEABLE',
        ci: 'pending', runApproval: 'action_required', outsideRepair: completeOutsideRepair('a'.repeat(40)),
        contribution, turns, ...changes
    }
}

/** @summary Keep observation freshness and the plan clock together across restarts. */
function stateOf(value, second) {
    const observedAt = at(second);
    return {observedAt, coverage: 'complete', transitions: [],
        snapshot: {complete: true, closed: {}, rows: value ? {[value.key]: {...value, observedAt}} : {}}}
}

const
    plan  = (value, second, ledger = null) => planOpenWorkWakes({state: stateOf(value, second),
        now: Date.parse(at(second)), rotationSeats, ledger: JSON.parse(JSON.stringify(ledger))}),
    start = plan(null, 1).ledger,
    kinds = result => result.wakes.map(wake => wake.kind);

for (const [label, decision] of [['held', held], ['paused', paused]]) {
    test(label + ' work waits beyond its displayed hour without consuming a rotation or a reply', () => {
        for (const changes of [{}, {ci: 'green', runApproval: null}, {runApproval: null}]) {
            const item = row(decision, [question], changes);
            expect(kinds(plan(item, 10, start))).toEqual([]);
            expect(holderOf(item)).toMatchObject({role: 'none', kind: null, waiting: true});
            expect(responderOf(item)).toBeNull();
            expect(projectOpenWork(stateOf(item, 10), {now: () => Date.parse(at(10))}).waiting[0])
                .toMatchObject({repo: item.repo, number: item.number, holder: {waiting: true, reviewAfter: decision.reviewAfter ?? null}});
        }
    });
}

test('a held decision outranks stale review and CI actions until the bot explicitly releases it', async () => {
    const policy = {schemaVersion: 1, since: at(0), maxTicketsPerDay: 3, maxOpenTickets: 3, maxReleasedPushesPerDay: 3,
              heldPrAutoCloseDays: 7, maxRefusalsPerDay: 2, goodFirstIssueMaxMerges: 5, offeredLabels: ['a'], protectedFiles: ['b']},
          reader = {apiBase: 'https://api.github.com', rest: async path => ({
              content: Buffer.from(JSON.stringify(path.includes('/policy.json') ? policy : [])).toString('base64'), encoding: 'base64'
          })},
          item = row(undefined, [command], {ci: 'green', runApproval: null, requested: [rotationSeats[0]]}),
          node = {repository: {visibility: 'PUBLIC'}, createdAt: at(1), comments: {pageInfo: {hasPreviousPage: false}, nodes: []}};

    for (const outcome of ['held', 'admitted']) {
        node.comments.nodes.push({
            author: {__typename: 'Bot', login: 'github-actions'}, createdAt: at(4 + node.comments.nodes.length),
            fullDatabaseId: String(8151183733 + node.comments.nodes.length),
            body: prAdmissionMarker({actorId: item.authorId, repo: item.repo, pr: item.number, outcome, handledCommandId: command.commentId})
        });
        await OpenWorkAdmission.apply([{node, row: item}], reader, at(10));
        if (outcome === 'held') {
            for (const ci of ['red', 'green']) {
                expect(holderOf({...item, ci})).toMatchObject({waiting: true, kind: null});
                expect(kinds(plan({...item, ci}, 10, start))).toEqual([])
            }
        } else {
            expect(item.contribution).toEqual(admitted);
            expect(kinds(plan(item, 11, start))).toEqual(['review'])
        }
    }
});

test('a pause neither reserves a merge position nor repeats a delivered review on lift', () => {
    const request = {ci: 'green', runApproval: null, requested: [rotationSeats[0]]},
          active  = row(admitted, [], request),
          first   = plan(active, 10, start),
          silent  = plan(row(paused, [], request), 11, first.ledger);
    expect(kinds(first)).toEqual(['review']);
    expect(kinds(silent)).toEqual([]);
    expect(kinds(plan(active, 12, silent.ledger))).toEqual([]);

    const approved = (decision, number) => row(decision, [], {
        ci: 'green', runApproval: null, targetsComplete: true, number, key: 'neomjs/neo#' + number, observedAt: at(10),
        opinions: [{onHead: true, reviewer: rotationSeats[0], state: 'APPROVED', at: at(number)}]
    });
    const next = approved(admitted, 2), ahead = decision => mergeLineOf([approved(decision, 1), next], {now: Date.parse(at(10))});
    expect(ahead(admitted).get(next.key)).toBe('neomjs/neo#1');
    expect(ahead(paused).has(next.key)).toBe(false);
    expect(ahead(held).has(next.key)).toBe(false)
});

test('an outside speaker on a seat PR is checked independently of its author', async () => {
    const item = row(undefined, [other], {owner: {kind: 'seat', seat: rotationSeats[0]}, authorAssociation: 'MEMBER'}),
          reader = {apiBase: 'https://api.github.com', rest: async () => {}},
          engine = {
              loadContributorPolicyState: async () => ({complete: true, policy: {}, paused: [{id: other.speakerId}]}),
              isPolicyEffective: () => true, isPausedAccount: () => true
          };
    expect(responderOf(item)?.ids).toEqual([rotationSeats[0]]);
    await OpenWorkAdmission.apply([{node: {repository: {visibility: 'PUBLIC'}}, row: item}], reader, at(10), engine);
    expect(responderOf(item)).toBeNull();
    expect(responderOf({...item, turns: [other, question]})?.ids).toEqual([rotationSeats[0]])
});

test('the bot releases waiting runs once and consumes only the exact command', () => {
    const waiting  = plan(row(held, [command]), 10, start);
    const released = plan(row(admitted, [command]), 11, waiting.ledger);
    expect(kinds(released)).toEqual(['approve-runs']);
    expect(kinds(plan(row(admitted, [command]), 12, released.ledger))).toEqual([]);
    const answer = plan(row(admitted, [command, question]), 13, released.ledger);
    expect(answer.wakes).toMatchObject([{kind: 'respond-comment', episode: question.at}]);
    for (const turn of [{...question, at: command.at}, {...command, speakerId: other.speakerId}, {...command, commentId: undefined}]) {
        expect(kinds(plan(row(admitted, [command, turn]), 14, released.ledger))).toEqual(['respond-comment']);
    }
});

test('lifting a pause preserves a delivered slot but releases a never-sent one', () => {
    const first = plan(row(admitted, [question]), 10, start);
    expect(kinds(first)).toEqual(['approve-runs', 'respond-comment']);
    for (const entry of Object.values(first.ledger.holding)) entry.messageId = 'MESSAGE:old';
    for (const [ledger, expected] of [[first.ledger, []], [start, kinds(first)]]) {
        const silent = plan(row(paused, [question]), 11, ledger);
        expect(kinds(silent)).toEqual([]);
        expect(kinds(plan(row(admitted, [question]), 12, silent.ledger))).toEqual(expected);
    }
});

test('a paused speaker on another PR does not silence review or a different question', () => {
    const decision = {...admitted, pausedSpeakers: [other.speakerId]};
    expect(kinds(plan(row(decision, [other]), 10, start))).toEqual(['approve-runs']);
    const answer = responderOf(row(decision, [other, {...question, at: at(8)}]));
    expect(answer.episode).toBe(at(8));
    expect(kinds(plan(row(decision, [other], {ci: 'green', runApproval: null}), 10, start))).toEqual(['triage-outside']);
});

test('a pause discovered after reservation stops the send without spending a retry', async () => {
    let second = 10, saved = {...start, activation: {version: 1, at: at(1)}};
    const sent = [], round = readPaused => createOpenWorkWakeRound({
        rotationSeats, readPaused, now: () => Date.parse(at(second)), log: {},
        store: {load: () => structuredClone(saved), save: value => {saved = structuredClone(value);}},
        admitWake: async wake => {sent.push(wake.kind); return {messageId: 'MESSAGE:sent'}}
    });
    const item = row(admitted, [other]);
    const first = await round(async () => new Set([other.speakerId]))(stateOf(item, second));
    expect(sent).toEqual(['approve-runs']);
    expect(first).toMatchObject({admitted: 1, sendErrors: 0});
    const reply = Object.values(saved.holding).find(entry => entry.wake.kind === 'respond-comment');
    expect(reply?.attempts).toBeUndefined();
    second++;
    await round(async () => new Set([item.authorId]))(stateOf(item, second));
    expect(sent).toEqual(['approve-runs']);
    second++;
    await round(async () => {throw new Error('unreadable list')})(stateOf(item, second));
    expect(sent).toEqual(['approve-runs', 'respond-comment']);
    second++;
    await round(async () => new Set())(stateOf(item, second));
    expect(sent).toEqual(['approve-runs', 'respond-comment']);
});

test('a different bot admission on the same head is a new action even if the hold fell between pulses', () => {
    const first = plan(row(admitted), 10, start),
          next = plan(row({...admitted, admissionId: admitted.admissionId + 1}), 11, first.ledger);
    expect(kinds(next)).toEqual(['approve-runs']);
    expect(next.wakes[0].key).not.toBe(first.wakes[0].key);
    expect(kinds(plan(row({...admitted, admissionId: admitted.admissionId + 1}), 12, next.ledger))).toEqual([])
});

test('one public policy read feeds visible and off-page decisions without retaining private inputs', async () => {
    const nodes = [], calls = [], targets = [], reads = [],
          reader = {apiBase: 'https://api.github.com', rest: async path => reads.push(path)},
          bot = {login: 'github-actions', __typename: 'Bot'},
          source = {id: 8151183734, created_at: at(4), body: 'bot receipt', user: {login: 'github-actions[bot]', type: 'Bot'}},
          engine = {
              async loadContributorPolicyState({github}) {
                  await github.rest.repos.getContent({owner: 'neomjs', repo: 'pages', path: 'contributors/policy.json', ref: 'main'});
                  return {complete: true, policy: {}, paused: [{id: other.speakerId, reason: 'sensitive reason'}]}
              },
              isPolicyEffective: () => true,
              isPausedAccount: ([entry], id) => entry.id === id,
              parsePrAdmission(comments, target) {
                  calls.push(comments);
                  targets.push(target);
                  return comments?.length ? {outcome: 'admitted', ...admitted} : null
              }
          };

    for (const visible of [true, false]) {
        const node = {repository: {visibility: 'PUBLIC'}, createdAt: at(0), comments: {
            nodes: [{author: {...bot, __typename: 'User'}, body: 'copy'}, ...visible ? [{
                author: bot, fullDatabaseId: String(source.id), createdAt: source.created_at, body: source.body
            }] : []], pageInfo: {hasPreviousPage: true}
        }};
        nodes.push({row: row(undefined, [command, other], {number: visible ? 25900 : 25901}), node,
            readComments: async () => {reads.push('older'); return [source]}})
    }
    await OpenWorkAdmission.apply(nodes, reader, at(10), engine);
    expect(reads).toEqual(['/repos/neomjs/pages/contents/contributors/policy.json?ref=main', 'older']);
    expect(calls).toEqual([[source], [], [source]]);
    expect(targets.map(target => [target.repo, target.pr, target.actorId])).toEqual([
        ['neomjs/neo', 25900, 77001], ['neomjs/neo', 25901, 77001], ['neomjs/neo', 25901, 77001]
    ]);
    for (const {row: item} of nodes) {
        expect(item.contribution).toEqual({...admitted, pausedSpeakers: [other.speakerId]});
        expect(responderOf(item)).toBeNull()
    }
});

test('private, foreign and maintainer PRs never consult the public lists', async () => {
    const reads = [], engine = {loadContributorPolicyState: async () => {reads.push('policy'); return {complete: false}}},
          entry = {node: {repository: {visibility: 'PUBLIC'}}, row: row(undefined)},
          reader = {apiBase: 'https://api.github.com', rest: async () => {}};

    await OpenWorkAdmission.apply([
        {...entry, node: {repository: {visibility: 'PRIVATE'}}},
        {...entry, row: {...entry.row, repo: 'other/neo'}},
        {...entry, row: {...entry.row, owner: {kind: 'seat', seat: rotationSeats[0]}}}
    ], reader, at(10), engine);
    await OpenWorkAdmission.apply([entry], {...reader, apiBase: 'https://git.example/api/v3'}, at(10), engine);
    expect(reads).toEqual([]);
    await OpenWorkAdmission.apply([entry], reader, at(10), engine);
    expect(reads).toEqual(['policy']);
    expect(kinds(plan(entry.row, 10, start))).toEqual(['approve-runs'])
});
