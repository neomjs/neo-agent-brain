import {expect, test}                                        from '@playwright/test';
import {reduceOpenWork}                                      from '../../../../../../ai/services/fleet/openWorkReducer.mjs';
import {openWorkPublicationOf, wireFleetOpenWorkCopy}        from '../../../../../../ai/services/fleet/wireFleetOpenWorkCopy.mjs';
import {ownOpenWorkOf, resetOpenWorkCopy, writeOpenWorkCopy} from '../../../../../../ai/services/memory-core/openWorkCopyStore.mjs';
import {isOpenWorkWakeSuperseded}                            from '../../../../../../ai/services/memory-core/wakeCoalescePolicy.mjs';

const
    OBSERVED = '2026-11-13T06:00:00.000Z',
    now      = () => Date.parse(OBSERVED) + 60_000,
    row      = {
        key  : 'acme/app#7', repo: 'acme/app', number: 7, title: 'fix: the head goes green', head: 'a1', ci: 'red', verdict: 'CHANGES_REQUESTED', mergeable: 'MERGEABLE', draft: false,
        owner: {kind: 'seat', seat: '@neo-opus-ada', login: 'neo-opus-ada'}, requested: ['@neo-gpt'], reviews: [{reviewer: '@neo-gpt', state: 'CHANGES_REQUESTED', onHead: true}], observedAt: OBSERVED
    },
    state    = (overrides = {}) => ({snapshot: {rows: {[row.key]: row}}, observedAt: OBSERVED, coverage: 'complete', reason: null,
        seatReads: {'@neo-opus-grace': {observedAt: OBSERVED}}, ...overrides}),
    quietLog = () => {
        const lines = [];

        return {lines, warn: line => lines.push(line)}
    };

/** @summary The host half of the plane's open-work copy: one publication per pulse. */
test.describe('wireFleetOpenWorkCopy', () => {
    test('a pulse publishes every seat the projection holds, each with the rows its digest names', () => {
        const slim = {repo: 'acme/app', number: 7, title: 'fix: the head goes green', ci: 'red', verdict: 'CHANGES_REQUESTED', stale: false,
            observedAt: OBSERVED, holder: {role: 'author', kind: 'repair-ci'}};

        expect(openWorkPublicationOf(state(), {now})).toEqual({
            observedAt: OBSERVED,
            coverage  : 'complete',
            reason    : null,
            unobserved: 0,
            tracked   : ['@neo-opus-grace', '@neo-opus-ada', '@neo-gpt'],
            seats     : {
                '@neo-opus-grace': {authoredComplete: true, authored: [], reviewing: []},
                '@neo-opus-ada'  : {authoredComplete: true, authored: [slim], reviewing: []},
                '@neo-gpt'       : {authoredComplete: true, authored: [], reviewing: [slim]}
            }
        })
    });

    test('a missed reviewer or evidence over the copy budget never suppresses the ordinary digest', () => {
        const reviewer = '@neo-gpt',
              rc       = {reviewer, state: 'CHANGES_REQUESTED', onHead: true, at: OBSERVED},
              measure  = (size, reviewers = [reviewer], missedReviewers = []) => {
                  const rows = Array.from({length: size}, (_, i) => ({
                      ...row, number: i + 1, key: 'acme/app#' + (i + 1),
                      owner: {kind: 'seat', seat: i % 2 ? '@author-a' : '@author-b'},
                      requested: [], requestsComplete: true, opinionsComplete: true,
                      opinions: reviewers.map(id => ({...rc, reviewer: id}))
                  }));
                  return openWorkPublicationOf(state({
                      seatReads: Object.fromEntries(reviewers.map(id => [id, {observedAt: OBSERVED}])),
                      snapshot: reduceOpenWork({
                          previous: null, id: OBSERVED, since: null, terminal: {rows: [], complete: true},
                          observed: {rows, complete: true, searches: {missedReviewers}}
                      })
                  }), {now})
              };

        expect(measure(1).seats[reviewer].reviewEvidence).toHaveLength(1);
        expect(measure(1, [reviewer], [reviewer]).seats[reviewer]).not.toHaveProperty('reviewEvidence');
        const many = [reviewer, ...Array.from({length: 35}, (_, i) => '@reviewer-' + i)];

        for (const pulse of [measure(101), measure(100, many)]) {
            expect(pulse.seats[reviewer]).not.toHaveProperty('reviewEvidence');
            expect(pulse.seats['@author-a'].authored).toHaveLength(50);
            expect(pulse.seats[reviewer].reviewing).toEqual([]);
            try {
                writeOpenWorkCopy('@operator', pulse, {isAgent: () => true, now: now()})
            } finally {
                resetOpenWorkCopy()
            }
        }
    });

    test('end-to-end reducer -> publication -> copy -> supersession keeps wakes on stale/aged retained rows and incomplete searches, and drops genuinely superseded ones (#2162)', () => {
        resetOpenWorkCopy();

        try {
            const
                t0         = Date.parse('2026-12-07T00:00:00.000Z'),
                iso        = offsetMs => new Date(t0 + offsetMs).toISOString(),
                authorWake = {
                    eventType: 'wake/sent_to_me',
                    payload  : {
                        messageId: 'MESSAGE:ow-author-7',
                        from     : '@system',
                        sentAt   : iso(9_000),
                        openWork : {repo: 'acme/app', number: 7, kind: 'address-changes'}
                    }
                },
                baseRow = {
                    key             : 'acme/app#7',
                    repo            : 'acme/app',
                    number          : 7,
                    title           : 'fix: keep live wakes',
                    head            : 'a1',
                    ci              : 'green',
                    verdict         : null,
                    mergeable       : 'MERGEABLE',
                    draft           : false,
                    owner           : {kind: 'seat', seat: '@neo-opus-ada', login: 'neo-opus-ada'},
                    ownerComplete   : true,
                    partial         : false,
                    requested       : ['@neo-gpt'],
                    requestsComplete: true,
                    reviews         : [],
                    opinions        : []
                },
                publishAndCheck = (producerState, nowMs) => {
                    const pub = openWorkPublicationOf(producerState, {now: () => nowMs});

                    writeOpenWorkCopy('@operator', pub, {isAgent: () => true, now: nowMs});
                    return {pub, copy: ownOpenWorkOf('@neo-opus-ada', {now: nowMs})}
                };

            // Pulse 1 (t=0s): PR observed with holder reviewer/review. Wake for address-changes fires at t=+9s.
            const snap1 = reduceOpenWork({
                previous: null,
                observed: {
                    rows    : [baseRow],
                    complete: true,
                    missed  : [],
                    searches: {seatLogins: ['neo-opus-ada'], authoredLogins: ['neo-opus-ada'], outsideComplete: true, missedReviewers: []}
                },
                terminal: {rows: [], complete: true},
                since   : null,
                id      : iso(0)
            });

            // Case 1 (t=+20s): globally complete pulse, but @neo-opus-ada's seat search missed -> reducer retains row at t=0s (9s older than wake)
            const snap2 = reduceOpenWork({
                previous: snap1,
                observed: {
                    rows    : [],
                    complete: true,
                    missed  : ['@neo-opus-ada'],
                    searches: {seatLogins: ['neo-opus-ada'], authoredLogins: [], outsideComplete: true, missedReviewers: []}
                },
                terminal: {rows: [], complete: true},
                since   : iso(0),
                id      : iso(20_000)
            });
            const retained = publishAndCheck({
                snapshot  : snap2,
                observedAt: iso(20_000),
                coverage  : 'complete',
                reason    : null,
                seatReads : {'@neo-opus-ada': {observedAt: iso(20_000)}}
            }, t0 + 25_000);

            expect(retained.copy.authored).toHaveLength(1);
            expect(retained.copy.authored[0].observedAt).toBe(iso(0));
            expect(retained.copy.authored[0].holder).toEqual({role: 'reviewer', kind: 'review'});
            expect(retained.copy.authoredComplete).toBe(false);
            expect(isOpenWorkWakeSuperseded(authorWake, retained.copy),
                'retained row observed 9s before wake must NOT suppress it').toBe(false);

            // Case 2 (t=+65m): retained row ages out of projection (unobserved: 1) on a globally complete pulse
            const agedOut = publishAndCheck({
                snapshot  : snap2,
                observedAt: iso(65 * 60_000),
                coverage  : 'complete',
                reason    : null,
                seatReads : {'@neo-opus-ada': {observedAt: iso(65 * 60_000)}}
            }, t0 + 65 * 60_000 + 5_000);

            expect(agedOut.pub.unobserved).toBe(1);
            expect(agedOut.copy.unobserved).toBe(1);
            expect(agedOut.copy.authored).toEqual([]);
            expect(isOpenWorkWakeSuperseded(authorWake, agedOut.copy),
                'aged-out row omitted with unobserved=1 must NOT look closed').toBe(false);

            // Case 3 (t=+30s): incomplete seat search with zero rows (unobserved: 0) still cannot prove close
            const snapIncompleteEmpty = reduceOpenWork({
                previous: null,
                observed: {
                    rows    : [],
                    complete: true,
                    missed  : [],
                    searches: {seatLogins: ['neo-opus-ada'], authoredLogins: [], outsideComplete: true, missedReviewers: []}
                },
                terminal: {rows: [], complete: true},
                since   : null,
                id      : iso(30_000)
            });
            const missedEmpty = publishAndCheck({
                snapshot  : snapIncompleteEmpty,
                observedAt: iso(30_000),
                coverage  : 'complete',
                reason    : null,
                seatReads : {'@neo-opus-ada': {observedAt: iso(30_000)}}
            }, t0 + 35_000);

            expect(missedEmpty.copy.unobserved).toBe(0);
            expect(missedEmpty.copy.authoredComplete).toBe(false);
            expect(isOpenWorkWakeSuperseded(authorWake, missedEmpty.copy),
                'absent row under incomplete seat search must NOT suppress').toBe(false);

            // Positive control 1 (t=+40s): subsequent pulse genuinely observes the pull request after the wake with holder moved to reviewer
            const snap4 = reduceOpenWork({
                previous: snap2,
                observed: {
                    rows    : [{...baseRow, head: 'a2'}],
                    complete: true,
                    missed  : [],
                    searches: {seatLogins: ['neo-opus-ada'], authoredLogins: ['neo-opus-ada'], outsideComplete: true, missedReviewers: []}
                },
                terminal: {rows: [], complete: true},
                since   : iso(0),
                id      : iso(40_000)
            });
            const observedMoved = publishAndCheck({
                snapshot  : snap4,
                observedAt: iso(40_000),
                coverage  : 'complete',
                reason    : null,
                seatReads : {'@neo-opus-ada': {observedAt: iso(40_000)}}
            }, t0 + 45_000);

            expect(observedMoved.copy.authored[0].observedAt).toBe(iso(40_000));
            expect(observedMoved.copy.authored[0].holder).toEqual({role: 'reviewer', kind: 'review'});
            expect(observedMoved.copy.authoredComplete).toBe(true);
            expect(isOpenWorkWakeSuperseded(authorWake, observedMoved.copy),
                'genuinely observed newer row with cleared author action drops').toBe(true);

            // Positive control 2 (t=+60s): complete seat search confirms the pull request merged/closed (absent, unobserved: 0, authoredComplete: true)
            const snap5 = reduceOpenWork({
                previous: snap4,
                observed: {
                    rows    : [],
                    complete: true,
                    missed  : [],
                    searches: {seatLogins: ['neo-opus-ada'], authoredLogins: ['neo-opus-ada'], outsideComplete: true, missedReviewers: []}
                },
                terminal: {
                    rows    : [{key: 'acme/app#7', repo: 'acme/app', number: 7, head: 'a2', state: 'MERGED', at: iso(55_000), owner: baseRow.owner}],
                    complete: true
                },
                since: iso(0),
                id   : iso(60_000)
            });
            const observedClosed = publishAndCheck({
                snapshot  : snap5,
                observedAt: iso(60_000),
                coverage  : 'complete',
                reason    : null,
                seatReads : {'@neo-opus-ada': {observedAt: iso(60_000)}}
            }, t0 + 65_000);

            expect(observedClosed.copy.unobserved).toBe(0);
            expect(observedClosed.copy.authoredComplete).toBe(true);
            expect(observedClosed.copy.authored).toEqual([]);
            expect(isOpenWorkWakeSuperseded(authorWake, observedClosed.copy),
                'genuinely closed PR on complete seat search with unobserved=0 drops').toBe(true)
        } finally {
            resetOpenWorkCopy()
        }
    });

    test('an unavailable projection publishes nothing, so the plane\'s copy ages on its own', async () => {
        const published = [];

        expect(openWorkPublicationOf(null, {now})).toBeNull();
        await wireFleetOpenWorkCopy({publish: args => published.push(args), now})(state({observedAt: '2026-11-13T04:00:00.000Z'}));
        expect(published).toEqual([])
    });

    test('a refused seat is logged; a failed publication is logged once per failure and never fails the pulse', async () => {
        const
            log     = quietLog(),
            answers = [{refused: [{seat: '@neo-gpt', reason: 'not a registered agent identity'}]}, new Error('unknown tool'), new Error('unknown tool'), new Error('timeout'), {refused: []}],
            hook    = wireFleetOpenWorkCopy({log, now, publish: async () => {
                const answer = answers.shift();

                if (answer instanceof Error) throw answer;
                return answer
            }});

        for (let pulse = 0; pulse < 5; pulse++) await hook(state());

        expect(log.lines).toEqual([
            '[fleet] the open-work copy refused @neo-gpt',
            '[fleet] the open-work copy was not published: unknown tool',
            '[fleet] the open-work copy was not published: timeout'
        ])
    })
});
