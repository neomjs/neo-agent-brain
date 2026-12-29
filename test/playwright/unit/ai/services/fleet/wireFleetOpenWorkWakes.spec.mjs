import {setup} from '../../../../setup.mjs';

setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'WireFleetOpenWorkWakesTest'}});

import {expect, test}                                                                     from '@playwright/test';
import fs                                                                                 from 'fs';
import os                                                                                 from 'os';
import path                                                                               from 'path';
import Neo                                                                                from 'neo.mjs/src/Neo.mjs';
import * as core                                                                          from 'neo.mjs/src/core/_export.mjs';
import {createHash}                                                                       from 'node:crypto';
import {createOpenWorkWakeRound, failedChecksOf, reviewLoadOf, undeliverableOf, wireFleetOpenWorkWakes} from '../../../../../../ai/services/fleet/wireFleetOpenWorkWakes.mjs';
import {absentOf, familiesOf, rotationPresenceOf, unclassifiedFamiliesOf}               from '../../../../../../ai/services/fleet/wireFleetOpenWorkSource.mjs';
import {planOpenWorkWakes, ROTATION_SILENT_MS}                                            from '../../../../../../ai/services/fleet/openWorkWakes.mjs';
import {composeOpenWorkWake, validateOpenWorkObservation}                                 from '../../../../../../ai/services/fleet/openWorkWakeMessage.mjs';
import {completeOutsideRepair}                                                            from '../../helpers/outsideRepairFixtures.mjs';

const START  = Date.parse('2026-10-13T12:00:00.000Z'), HEAD = 'a'.repeat(40), SEAT = '@neo-opus-ada',
    EVIDENCE = 'b'.repeat(64),
    outsideRepair = (head = HEAD) => completeOutsideRepair(head),
    at       = minute => START + minute * 60000,
    iso      = minute => new Date(at(minute)).toISOString(),
    openGate = () => ({holds: true, reason: null});

/** @summary A controlled fresh producer observation; the production planner determines every action. */
function state(minute, ci = 'pending', extra = {}) {
    const row = {key: 'acme/app#7', repo: 'acme/app', number: 7, head: HEAD,
        owner    : {kind: 'seat', seat: SEAT}, ci, verdict: null, mergeable: 'MERGEABLE', draft: false,
        requested: [], reviews: [], opinions: [], partial: false, observedAt: iso(minute)};
    return {observedAt: iso(minute), coverage: 'complete', snapshot: {rows: {[row.key]: row}, closed: {}},
        transitions: [], pulses: [{at: iso(-1500)}, {at: iso(minute)}], ...extra}
}

/** @summary An outside repair row carries the producer's exact CI snapshot independently of later name reads. */
function outsideRepairState(minute, ci = 'red', evidence = {head: HEAD, key: EVIDENCE, failedChecks: ['snapshot-unit']}, kind = null, incompleteReads = null) {
    const value = state(minute, ci);
    Object.assign(value.snapshot.rows['acme/app#7'], {
        owner           : {kind: 'outside', seat: null, login: 'contributor'}, bot: false, authorAssociation: 'CONTRIBUTOR',
        outsideRepair   : outsideRepair(),
        reviews         : [{reviewer: '@neo-opus-grace', state: 'COMMENTED', onHead: true, bot: false}],
        ciRepairEvidence: evidence,
        ...(incompleteReads ? {ciRepairIncompleteReads: incompleteReads} : {}),
        ciRepairClassification: kind ? {head: HEAD, evidenceKey: EVIDENCE, kind, maintainer: '@neo-opus-grace',
            receiptUrl: 'https://github.com/acme/app/pull/7#issuecomment-101'} : null
    });
    return value;
}

/** @summary Builds retained repair history independently of the planner for ledger admission tests. */
function repairLedger(fields = {}, wakeFields = {}) {
    const wake = {repo: 'acme/app', number: 7, pr: 'acme/app#7', head: HEAD, to: SEAT,
        role    : 'rotation', kind: 'repair-ci', episode: iso(0), reason: 'CI repair',
        ciRepair: {evidenceKey: EVIDENCE, kind: 'unclassified'}, ...wakeFields};
    wake.key = JSON.stringify([wake.repo, wake.number, wake.head, wake.to, wake.kind, wake.episode]);
    const slot = JSON.stringify([wake.repo, wake.number, wake.head, wake.role === 'rotation' ? 'rotation' : wake.to, wake.kind]);
    return {pulse: iso(0), activation: {version: 1, at: iso(0)},
        holding: {[slot]: {wake, status: 'pending', ...fields}}, pendingMerges: {}, baselines: {}};
}

/** @summary A terminal source receipt that may leave the producer's retained transition list. */
function merged(minute) {
    return {id: `merge-${minute}`, key: 'acme/app#7', repo: 'acme/app', number: 7, head: HEAD,
        kind: 'merged', owner: {kind: 'seat', seat: SEAT}, pulse: iso(minute)}
}

/** @summary Storage crosses a serialization boundary, so tests do not share mutable planner objects. */
function memoryStore(initial = null) {
    let value = initial;
    return {load: () => structuredClone(value), save: next => { value = structuredClone(next) }, read: () => structuredClone(value)}
}

/** @summary Expose an explicit barrier instead of waiting on timing or real network delivery. */
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done });
    return {promise, resolve}
}

/** @summary A complete 25-hour measured history exercises the default gate without external services. */
function measuredState(minute, ci = 'pending') {
    const value = state(minute, ci);
    value.readers = {'neo-opus-ada': {}};
    value.pulses = Array.from({length: 1501}, (_, index) => {
        const time = at(minute - 1500 + index), stamp = new Date(time).toISOString();
        return {telemetryVersion: 1, at: stamp, finishedAt: stamp, intervalMs: 60000, costUnknown: false,
            seats: [{seat: SEAT, benched: false, outcome: 'complete', authored: {complete: true, rows: 1},
                held: {complete: true, rows: 0}, terminal: {required: false, complete: true, rows: 0}}],
            outside: {complete: true, rows: 0},
            quota  : [{apiBase: 'https://api.github.com', viewerId: 'issuer-1', limit: 1000, remaining: 900,
                cost   : 2, calls: 2, failed: 0, unknown: false, firstAt: stamp, lastAt: stamp,
                resetAt: new Date(Math.floor(time / 3600000) * 3600000 + 3600000).toISOString()}]}
    });
    return value
}

/** @summary Synthetic gate evidence keeps every cost ledger and its selected decision authority distinct. */
function certification() {
    return {
        version  : 1, policy: 'open-work-operational-estimate-v1',
        window   : {start: iso(-1440), end: iso(0), retainedFrom: iso(-1500)},
        estimates: [{apiBase: 'https://api.github.com', queryHash: 'a'.repeat(64),
            formulaCost: 1, maxMeasuredCost: null, reservePerCall: 6}],
        buckets: [
            {apiBase: 'https://api.github.com', viewerId: 'issuer-1', resetAt: iso(60), limit: 1000,
                measured: 10, estimated: 12, unattributed: 6, estimatedCalls: 2, unattributedCalls: 1,
                decision: 'operational-estimate', userTotal: {at: iso(0), used: 100, remaining: 900}},
            {apiBase: 'https://api.github.com', viewerId: 'issuer-2', resetAt: iso(60), limit: 1000,
                measured: 100, estimated: 120, unattributed: 60, estimatedCalls: 20, unattributedCalls: 10,
                decision: 'reported-user-total', userTotal: {at: iso(0), used: 100, remaining: 900}}
        ]
    }
}

test.describe('wireFleetOpenWorkWakes — reserved attempts on the producer cadence (#761)', () => {
    test('default production gate accepts a measured day, baselines first and admits the next action', async () => {
        let   minute = 0;
        const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), now: () => at(minute), admitWake: async message => sends.push(message)});
        expect(await round(measuredState(0, 'red'))).toMatchObject({admitted: 0, quiet: false});
        minute = 1;
        expect(await round(measuredState(1, 'green'))).toMatchObject({admitted: 1});
        expect(sends[0].kind).toBe('route-review');
        await round.stop()
    });

    test('a certification receipt is detached before storage and survives restart with all decision evidence', async () => {
        let   minute  = 0;
        const receipt = certification(), expected = structuredClone(receipt), store = memoryStore(), save = store.save,
            options = {store, now: () => at(minute), gateOf: () => ({holds: true, reason: null, certification: receipt}),
                admitWake: async () => {}};
        store.save = value => {
            // Mutation at the persistence boundary must not rewrite the newly accepted receipt.
            receipt.window.start = iso(-1);
            receipt.estimates[0].reservePerCall = 999;
            receipt.buckets[0].estimated = 999;
            receipt.buckets[1].userTotal.used = 999;
            save(value)
        };
        await createOpenWorkWakeRound(options)(state(0));
        expect(store.read().activation.certification).toEqual(expected);
        store.save = save; minute = 2000;
        await createOpenWorkWakeRound({...options, gateOf: () => { throw new Error('must not fabricate new proof') }})
            (state(2000, 'red', {pulses: [{at: iso(500)}, {at: iso(2000)}]}));
        expect(store.read().activation.certification).toEqual(expected)
    });

    test('unknown or malformed present certification refuses new activation and preserves existing storage', async () => {
        const mutations = [
            () => null,
            value => ({...value, version: 2}),
            value => ({...value, policy: 'unknown-policy'}),
            value => ({...value, window: {...value.window, start: iso(1)}}),
            value => ({...value, window: {...value.window, retainedFrom: 'invalid'}}),
            value => ({...value, estimates: [{...value.estimates[0], formulaCost: 0}]}),
            value => ({...value, estimates: [{...value.estimates[0], maxMeasuredCost: -1}]}),
            value => ({...value, buckets: [{...value.buckets[0], estimated: undefined}]}),
            value => ({...value, buckets: [{...value.buckets[0], unattributedCalls: 1.5}]}),
            value => ({...value, buckets: [{...value.buckets[1], userTotal: null}]}),
            value => ({...value, buckets: [{...value.buckets[0], decision: 'unknown-authority'}]})
        ];
        for (const mutate of mutations) {
            const receipt = mutate(certification()), store = memoryStore(), sends = [];
            const round   = createOpenWorkWakeRound({store, now: () => at(0),
                gateOf   : () => ({holds: true, reason: null, certification: receipt}),
                admitWake: async value => sends.push(value)});
            await expect(round(state(0))).rejects.toThrow('Malformed open-work wake certification');
            expect(store.read()).toBeNull(); expect(sends).toEqual([])
        }
    });

    test('malformed persisted certification cannot be accepted as an activation or overwritten', async () => {
        const seed = memoryStore();
        await createOpenWorkWakeRound({store: seed, gateOf: openGate, now: () => at(0), admitWake: async () => {}})(state(0));
        for (const receipt of [null, {...certification(), policy: 'unknown-policy'},
            {...certification(), buckets: [{...certification().buckets[0], measured: -1}]}]) {
            const before = {...seed.read(), activation: {...seed.read().activation, certification: receipt}},
                store    = memoryStore(before), sends = [], round = createOpenWorkWakeRound({
                    store, gateOf: openGate, now: () => at(1), admitWake: async value => sends.push(value)
                });
            await expect(round(state(1, 'red'))).rejects.toThrow('Malformed open-work wake ledger');
            expect(store.read()).toEqual(before); expect(sends).toEqual([])
        }
    });

    test('legacy activation or an explicit test gate without a receipt never gains invented certification evidence', async () => {
        let   minute = 0;
        const store  = memoryStore(), round = createOpenWorkWakeRound({store, gateOf: openGate,
            now: () => at(minute), admitWake: async () => {}});
        await round(state(0));
        expect(store.read().activation).not.toHaveProperty('certification');
        minute = 1;
        await createOpenWorkWakeRound({store, gateOf: () => { throw new Error('legacy latch does not recertify') },
            now: () => at(minute), admitWake: async () => {}})(state(1, 'red'));
        expect(store.read().activation).not.toHaveProperty('certification')
    });

    test('activation latches once; later gate refusals still admit fresh actions', async () => {
        let   minute = 0, gateCalls = 0;
        const store  = memoryStore(), sends = [], round = createOpenWorkWakeRound({
            store, now: () => at(minute), gateOf: () => {
                gateCalls++;
                return minute === 0 ? openGate() : {holds: false, reason: 'a pulse has unattributed or unknown query cost'}
            }, admitWake: async message => sends.push(message)
        });
        await round(state(0)); minute = 1;
        expect(await round(state(1, 'red'))).toMatchObject({admitted: 1, quiet: false});
        expect(sends.map(observation => observation.kind)).toEqual(['repair-ci']);
        expect(store.read().activation).toEqual({version: 1, at: iso(0)});
        expect(gateCalls).toBe(1)
    });

    test('the route read carries the seats\' families, so the second pass never hands a named outside PR to its own lab', async () => {
        const
            CLAUDE = SEAT, GPT = '@neo-gpt',
            // the roster order makes the plain hash pick land on the Claude seat, so only the families can move it
            offset = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0) % 2,
            roster = offset === 0 ? [CLAUDE, GPT] : [GPT, CLAUDE],
            named  = (minute, ci) => {
                const value = state(minute, ci);
                Object.assign(value.snapshot.rows['acme/app#7'], {owner: {kind: 'outside', seat: null, login: 'contributor'}, outsideRepair: outsideRepair(), disclosedFamilies: ['claude']});
                return value
            },
            triage = async readFamilies => {
                let   minute = 0;
                const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), gateOf: openGate, now: () => at(minute),
                    rotationSeats: roster, readFamilies, admitWake: async value => sends.push(value)});
                await round(named(0, 'pending')); minute = 1;
                await round(named(1, 'green'));
                return sends.map(({to, kind}) => ({to, kind}))
            };

        expect(await triage(async () => null)).toEqual([{to: CLAUDE, kind: 'triage-outside'}]);
        expect(await triage(async () => ({[CLAUDE]: 'claude', [GPT]: 'gpt'}))).toEqual([{to: GPT, kind: 'triage-outside'}]);
        // a row without a concrete family (null, blank, or 'unknown' sentinel) is left out, so its seat stays eligible and verifies nothing
        const mixedPresence = {agents: [
            {identity: CLAUDE, family: 'claude'},
            {identity: GPT, family: null},
            {identity: '@neo-preview', family: 'unknown'},
            {identity: '@neo-preview-upper', family: ' Unknown '},
            {family: 'gpt'}
        ]};
        expect(familiesOf(mixedPresence)).toEqual({[CLAUDE]: 'claude'});
        expect(unclassifiedFamiliesOf(mixedPresence)).toEqual(['@neo-preview', '@neo-preview-upper']);
        expect(familiesOf({agents: [{identity: CLAUDE, family: null}, {identity: '@neo-preview', family: 'unknown'}]})).toEqual({});
        expect(familiesOf({})).toBeNull();
        expect(unclassifiedFamiliesOf({})).toBeNull()
    });

    test('the presence answer marks absent seats, so a rotation slot moves on from a seat that shows no sign of acting (#1849)', async () => {
        const
            GPT       = '@neo-gpt',
            // the roster order makes the plain hash pick land on SEAT, so only its absence can move the triage
            offset    = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0) % 2,
            roster    = offset === 0 ? [SEAT, GPT] : [GPT, SEAT],
            directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-absent-')),
            // GPT is dark, but its wake lands, so a receiver can open its session: it stays eligible
            agents    = [{identity: SEAT, state: 'online', wake: {state: 'unknown'}}, {identity: GPT, state: 'dark', wake: {state: 'reachable'}}],
            outside   = (minute, ci) => {
                const value = state(minute, ci);
                Object.assign(value.snapshot.rows['acme/app#7'], {owner: {kind: 'outside', seat: null, login: 'contributor'}, outsideRepair: outsideRepair()});
                return value
            },
            wire      = (sends, readPresence) => wireFleetOpenWorkWakes({registry: {getDataDir: () => directory}, readPresence,
                rotationSeats: roster, gateOf: openGate, now: () => at(minute), admitWake: async message => ({messageId: `MESSAGE:${sends.push(message)}`})});
        let minute = 0;

        try {
            const sends = [], presence = async () => ({agents: structuredClone(agents)});
            let   round = wire(sends, presence);
            await round(outside(0, 'pending')); minute = 1;
            await round(outside(1, 'green'));
            expect(sends.map(({to}) => to)).toEqual([SEAT]);

            // SEAT goes dark with no reachable wake: a later round over the same ledger hands the slot on
            agents[0].state = 'dark'; minute = 10;
            round = wire(sends, presence);
            await round(outside(10, 'green'));
            expect(sends.map(({to, kind}) => ({to, kind}))).toEqual([{to: SEAT, kind: 'triage-outside'}, {to: GPT, kind: 'triage-outside'}]);

            // The ledger that records the handoff loads on the next pulse, which sends nothing new
            minute = 11; await round(outside(11, 'green'));
            expect(sends).toHaveLength(2);

            // A failed presence read marks nobody absent
            fs.rmSync(path.join(directory, 'open-work-wakes.json'));
            const unread = [], blind = wire(unread, async () => { throw new Error('presence down') });
            minute = 0;  await blind(outside(0, 'pending'));
            minute = 1;  await blind(outside(1, 'green'));
            minute = 10; await blind(outside(10, 'green'));
            expect(unread.map(({to}) => to)).toEqual([SEAT])
        } finally { fs.rmSync(directory, {recursive: true, force: true}) }
    });

    test('a spent rotation slot whose seat goes absent submits nothing more, so the next pulse still reads the ledger (#1849)', async () => {
        let   minute = 0, absent = [];
        const GPT    = '@neo-gpt',
            // the roster order makes the plain hash pick land on SEAT
            offset  = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0) % 2,
            store   = memoryStore(), sends = [],
            round   = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), routesTtlMs: 0, log: {error: () => {}},
                rotationSeats: offset === 0 ? [SEAT, GPT] : [GPT, SEAT], readAbsent: async () => absent,
                admitWake    : async message => { sends.push(message.to); throw new Error('timeout') }}),
            outside = minute => {
                const value = state(minute, 'green');
                value.snapshot.rows['acme/app#7'].owner = {kind: 'outside', seat: null, login: 'contributor'};
                value.snapshot.rows['acme/app#7'].outsideRepair = outsideRepair();
                return value
            };

        for (minute = 0; minute <= 7; minute++) await round(outside(minute));
        expect(sends).toEqual([SEAT, SEAT, SEAT, SEAT, SEAT]);
        expect(Object.values(store.read().holding)[0]).toMatchObject({status: 'admitted', attempts: 5});

        absent = [SEAT];
        for (minute = 8; minute <= 9; minute++) await round(outside(minute));
        expect(sends, 'the spent slot submits nothing more').toHaveLength(5);
        expect(Object.values(store.read().holding)[0]).toMatchObject({status: 'admitted', attempts: 5, wake: {to: SEAT}})
    });

    test('an author going absent ahead in the merge line is read on a pulse that plans no wake, so the follower rebases once (#1869)', async () => {
        let   minute = 0, absent = [];
        const VEGA   = '@neo-opus-vega', store = memoryStore(), sends = [],
            approval = when => ({reviewer: '@neo-gpt', state: 'APPROVED', onHead: true, at: iso(when)}),
            round    = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), routesTtlMs: 0, log: {error: () => {}},
                readAbsent: async () => absent, admitWake: async message => { sends.push(message.to) }}),
            // Vega's PR was approved before Ada's; a merge into dev leaves both conflicting
            line     = (minute, mergeable = 'CONFLICTING') => {
                const value = state(minute, 'green'), lead = value.snapshot.rows['acme/app#7'];

                Object.assign(lead, {owner: {kind: 'seat', seat: VEGA}, mergeable, reviews: [approval(-50)], opinions: [approval(-50)],
                    blockedTargets: [], targetsComplete: true});
                value.snapshot.rows['acme/app#8'] = {...lead, key: 'acme/app#8', number: 8, owner: {kind: 'seat', seat: SEAT},
                    reviews: [approval(-40)], opinions: [approval(-40)]};
                return value
            };

        // the first round is a quiet baseline: both PRs wait on the operator's merge
        await round(line(0, 'MERGEABLE'));
        minute = 1;
        await round(line(1));
        expect(sends, 'only the PR ahead is woken to rebase').toEqual([VEGA]);

        absent = [VEGA];
        minute = 2;
        await round(line(2));
        expect(sends, 'the absent author ahead releases the follower').toEqual([VEGA, SEAT]);

        minute = 3;
        await round(line(3));
        expect(sends, 'once').toEqual([VEGA, SEAT])
    });

    test('a seat whose intake answer was lost counts as woken, so its cached receipt never certifies a new handoff (#1849)', async () => {
        let   minute = 0, absent = [], loseAnswerOf = null;
        const roster = [SEAT, '@neo-gpt', '@neo-gemini'],
            hash      = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0),
            first     = roster[hash % roster.length],
            remaining = roster.filter(seat => seat !== first),
            second    = remaining[hash % remaining.length],
            third     = remaining.find(seat => seat !== second),
            store   = memoryStore(), attempts = [], intakes = new Map(),
            // The plane answers a repeat of one wake with its first receipt, and an answer can be lost after its intake committed
            round   = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), routesTtlMs: 0, log: {error: () => {}},
                rotationSeats: roster, readAbsent: async () => absent,
                admitWake    : async ({repo, number, head, kind, episode, to}) => {
                    const key = JSON.stringify([repo, number, head, kind, episode, to]);
                    attempts.push(to);
                    intakes.has(key) || intakes.set(key, `MESSAGE:${intakes.size + 1}`);
                    if (to === loseAnswerOf) { loseAnswerOf = null; throw new Error('timeout') }
                    return {messageId: intakes.get(key)}
                }}),
            outside = minute => {
                const value = state(minute, 'green');
                value.snapshot.rows['acme/app#7'].owner = {kind: 'outside', seat: null, login: 'contributor'};
                value.snapshot.rows['acme/app#7'].outsideRepair = outsideRepair();
                return value
            },
            slot    = () => Object.values(store.read().holding)[0];

        for (minute = 0; minute <= 1; minute++) await round(outside(minute));
        expect(attempts).toEqual([first]);

        // first goes absent; second's intake commits, but its answer is lost
        absent = [first]; loseAnswerOf = second; minute = 2;
        await round(outside(minute));
        expect(slot()).toMatchObject({status: 'pending', attempts: 1, wake: {to: second}});

        // second goes absent too, so the slot moves on to third
        absent = [first, second]; minute = 3;
        await round(outside(minute));
        expect(slot()).toMatchObject({status: 'admitted', wake: {to: third}});

        // third goes absent while second is back: second may already hold the wake, so nobody is left to hand on to
        absent = [first, third]; minute = 4;
        await round(outside(minute));
        expect(attempts, 'one attempt per intake').toEqual([first, second, third]);
        expect(intakes.size).toBe(3);
        expect(slot()).toMatchObject({status: 'admitted', wake: {to: third}, handedFrom: [first, second]})
    });

    test('activation survives restart and history rollover without losing pending merges', async () => {
        let   minute = 0, routes = {[SEAT]: 'absent'};
        const store  = memoryStore(), sends = [], options = {store, gateOf: openGate, now: () => at(minute),
            readUndeliverable: async () => routes, admitWake: async message => sends.push(message)};
        const first = createOpenWorkWakeRound(options);
        await first(state(0)); minute = 1;
        await first(state(1, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: [merged(1)]}));
        const pending = store.read().pendingMerges['merge-1'];
        await first.stop(); routes = {}; minute = 2000;
        const restarted = createOpenWorkWakeRound({...options, gateOf: () => {
            throw new Error('an activated ledger must not recertify')
        }});
        await restarted(state(2000, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: [],
            pulses: [{at: iso(500)}, {at: iso(2000)}]}));
        expect(sends).toHaveLength(1);
        expect(sends[0].episode).toBe(pending.episode);
        expect(store.read().activation).toEqual({version: 1, at: iso(0)});
        expect(store.read().pendingMerges).toEqual({})
    });

    test('present malformed or unknown activation is never treated as a certified ledger', async () => {
        const seed = memoryStore();
        await createOpenWorkWakeRound({store: seed, gateOf: openGate, now: () => at(0), admitWake: async () => {}})(state(0));
        for (const activation of [null, true, {}, {version: 2, at: iso(0)}, {version: 1, at: 'invalid'}, {version: 1, at: iso(2)}]) {
            const before = {...seed.read(), activation}, store = memoryStore(before), sends = [];
            const round  = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(1), admitWake: async value => sends.push(value)});
            await expect(round(state(1, 'red'))).rejects.toThrow('Malformed open-work wake ledger');
            expect(store.read()).toEqual(before); expect(sends).toEqual([])
        }
    });

    test('disabled callbacks do not create or change the ledger, while re-enabling retains activation', async () => {
        let   minute = 0, enabled = false;
        const store  = memoryStore(), sends = [], round = createOpenWorkWakeRound({store, gateOf: openGate,
            isEnabled: () => enabled, now: () => at(minute), admitWake: async value => sends.push(value)});
        expect(await round(state(0))).toMatchObject({admitted: 0, disabled: true});
        expect(store.read()).toBeNull();
        enabled = true; await round(state(0)); const activated = store.read();
        enabled = false; minute = 1; await round(state(1, 'red'));
        expect(store.read()).toEqual(activated); expect(sends).toEqual([]);
        enabled = true; await round(state(1, 'red'));
        expect(sends).toHaveLength(1); expect(store.read().activation).toEqual(activated.activation)
    });

    test('disabling during the route read prevents admission and preserves pending work', async () => {
        let   minute = 0, enabled = true;
        const store  = memoryStore(), entered = deferred(), release = deferred(), sends = [],
            round = createOpenWorkWakeRound({store, gateOf: openGate, isEnabled: () => enabled, now: () => at(minute),
                readUndeliverable: async () => { entered.resolve(); await release.promise; return null },
                admitWake        : async value => sends.push(value)});
        await round(state(0)); const before = store.read(); minute = 1;
        const running = round(state(1, 'red')); await entered.promise;
        enabled = false; release.resolve();
        expect(await running).toMatchObject({admitted: 0, disabled: true});
        expect(store.read()).toEqual(before); expect(sends).toEqual([])
    });

    test('disabling during persistence or between sends stops effects without replaying reserved attempts', async () => {
        let   minute = 0, enabled = true, pause = false;
        const store  = memoryStore(), save = store.save, entered = deferred(), release = deferred(), sends = [];
        store.save = async value => { save(value); if (pause) { entered.resolve(); await release.promise } };
        const round = createOpenWorkWakeRound({store, gateOf: openGate, isEnabled: () => enabled, now: () => at(minute),
            admitWake: async value => sends.push(value)});
        await round(state(0)); minute = 1; pause = true;
        const running = round(state(1, 'red')); await entered.promise; enabled = false; release.resolve();
        expect(await running).toMatchObject({admitted: 1, disabled: true});
        expect(sends).toEqual([]); enabled = true; pause = false; minute = 2; await round(state(2, 'red'));
        expect(sends).toEqual([]);

        const otherStore = memoryStore(), laterSends = [], between = createOpenWorkWakeRound({
            store    : otherStore, gateOf: openGate, isEnabled: () => enabled, now: () => at(minute),
            admitWake: async value => { laterSends.push(value); enabled = false }
        });
        minute = 3; await between(state(3)); minute = 4;
        const observed = state(4, 'green'); observed.snapshot.rows['acme/app#7'].requested = [SEAT, '@neo-gpt'];
        expect(await between(observed)).toMatchObject({admitted: 2, disabled: true});
        expect(laterSends).toHaveLength(1);
        expect(Object.values(otherStore.read().holding).map(entry => entry.status)).toEqual(['admitted', 'admitted'])
    });

    test('refusal changes and activation are logged once across restart with no raw reason data', async () => {
        let   minute = 0, reason = 'less than 24 elapsed hours of version-one observations', active = false;
        const store  = memoryStore(), messages = [], options = {store, now: () => at(minute),
            gateOf   : () => active ? openGate() : {holds: false, reason},
            admitWake: async () => {}, log: {info: (...args) => messages.push(args)}};
        const first = createOpenWorkWakeRound(options);
        await first(state(0)); minute = 1; await first(state(1));
        const restarted = createOpenWorkWakeRound(options); minute = 2; await restarted(state(2));
        expect(messages).toHaveLength(1);
        reason = 'an issuer exceeded 20% of its measured hourly GraphQL limit'; minute = 3; await restarted(state(3));
        expect(messages).toHaveLength(2);
        reason = 'private-token:' + 'x'.repeat(10000); minute = 4; await restarted(state(4));
        expect(messages).toHaveLength(3); expect(JSON.stringify(messages)).not.toContain('private-token');
        expect(JSON.stringify(messages).length).toBeLessThan(600);
        active = true; minute = 5; await restarted(state(5)); minute = 6; await restarted(state(6));
        expect(messages).toHaveLength(4);
        expect(JSON.stringify(messages.at(-1))).toContain('activated')
    });

    test('the ledger save completes before the first sender effect', async () => {
        let   minute = 0, hold = false;
        const store  = memoryStore(), saved = store.save, entered = deferred(), release = deferred(), sends = [];
        store.save = async value => { if (hold) { entered.resolve(); await release.promise } saved(value) };
        const round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), admitWake: async message => {
            expect(Object.values(store.read().holding)[0].status).toBe('admitted'); sends.push(message)
        }});
        await round(state(0)); minute = 1; hold = true;
        const running = round(state(1, 'red'));
        await entered.promise;
        expect(sends).toEqual([]);
        release.resolve(); await running;
        expect(sends).toHaveLength(1)
    });

    test('a save failure has zero sender effects and preserves the prior ledger', async () => {
        let   minute = 0;
        const store  = memoryStore(), sends = [], round = createOpenWorkWakeRound({store, gateOf: openGate,
            now: () => at(minute), admitWake: async message => sends.push(message)});
        await round(state(0)); const before = store.read();
        store.save = () => { throw new Error('disk unavailable') }; minute = 1;
        await expect(round(state(1, 'red'))).rejects.toThrow('disk unavailable');
        expect(sends).toEqual([]); expect(store.read()).toEqual(before)
    });

    test('a route read that outlives its producer observation reserves and sends nothing', async () => {
        let   minute = 0;
        const store  = memoryStore(), sends = [], entered = deferred(), release = deferred(),
            round = createOpenWorkWakeRound({store, now: () => at(minute),
                readUndeliverable: async () => { entered.resolve(); await release.promise; return null },
                admitWake        : async message => sends.push(message)});
        await round(measuredState(0)); const before = store.read(); minute = 1;
        const running = round(measuredState(1, 'red')); await entered.promise;
        minute = 7; release.resolve();
        const result = await running;
        expect(sends).toEqual([]); expect(store.read()).toEqual(before);
        expect(result).toMatchObject({admitted: 0, expired: 1})
    });

    test('an activation is not re-closed by a later gate refusal during a route read', async () => {
        let   minute = 0;
        const store  = memoryStore(), sends = [], entered = deferred(), release = deferred(), gateTimes = [],
            round = createOpenWorkWakeRound({store, now: () => at(minute),
                gateOf           : (value, {now}) => { gateTimes.push(now); return {holds: now < at(2), reason: now < at(2) ? null : 'gate closed'} },
                readUndeliverable: async () => { entered.resolve(); await release.promise; return null },
                admitWake        : async message => sends.push(message)});
        await round(state(0)); minute = 1; const running = round(state(1, 'red')); await entered.promise;
        minute = 2; release.resolve();
        expect(await running).toMatchObject({admitted: 1, quiet: false, reason: null});
        expect(gateTimes).toEqual([at(0)]); expect(sends).toHaveLength(1);
        expect(Object.values(store.read().holding)[0].status).toBe('admitted')
    });

    test('expiry during persistence skips open-row and merge sends but keeps their reservations', async () => {
        for (const scenario of [
            {minute: 1, rowMinute: 1, expiredAt: 7, terminal: false},
            {minute: 5, rowMinute: 1, expiredAt: 6.5, terminal: false},
            {minute: 1, rowMinute: 1, expiredAt: 7, terminal: true}
        ]) {
            let   minute = 0, pause = false;
            const store  = memoryStore(), save = store.save, sends = [], entered = deferred(), release = deferred();
            store.save = async ledger => { save(ledger); if (pause) { entered.resolve(); await release.promise } };
            const round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), admitWake: async message => sends.push(message)});
            await round(state(0)); minute = scenario.minute; pause = true;
            const observed = scenario.terminal
                ? state(minute, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: [merged(minute)]})
                : state(minute, 'red');
            if (!scenario.terminal) observed.snapshot.rows['acme/app#7'].observedAt = iso(scenario.rowMinute);
            const running  = round(observed); await entered.promise;
            const reserved = store.read(); minute = scenario.expiredAt; release.resolve();
            const result   = await running;
            expect(sends).toEqual([]); expect(store.read()).toEqual(reserved);
            expect(result).toMatchObject({admitted: 1, expired: 1});
            await round(observed); expect(sends).toEqual([])
        }
    });

    test('a delayed first sender cannot authorize the next send after observation expiry', async () => {
        let   minute = 0;
        const store  = memoryStore(), sends = [], entered = deferred(), release = deferred(),
            round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), admitWake: async message => {
                sends.push(message); if (sends.length === 1) { entered.resolve(); await release.promise }
            }});
        await round(state(0)); minute = 1; const observed = state(1, 'green');
        observed.snapshot.rows['acme/app#7'].requested = [SEAT, '@neo-gpt'];
        const running = round(observed); await entered.promise;
        minute = 7; release.resolve();
        const result = await running;
        expect(sends).toHaveLength(1);
        expect(result).toMatchObject({admitted: 2, expired: 1});
        expect(Object.values(store.read().holding).map(entry => entry.status)).toEqual(['admitted', 'admitted'])
    });

    test('a failed send is retried on later rounds and across a restart, five attempts at most; logging stays bounded (#1678)', async () => {
        let   minute = 0, attempts = 0;
        const store  = memoryStore(), errors = [], options = {store, gateOf: openGate, now: () => at(minute),
            admitWake: async () => { attempts++; throw new Error('private-token:' + 'x'.repeat(10000)) },
            log      : {error: (...args) => errors.push(args)}};
        const round = createOpenWorkWakeRound(options);
        await round(state(0)); minute = 1;
        expect(await round(state(1, 'red'))).toMatchObject({admitted: 1, sendErrors: 1});
        expect(Object.values(store.read().holding)[0]).toMatchObject({status: 'pending', attempts: 1});

        for (minute = 2; minute <= 4; minute++) await round(state(minute, 'red'));
        await createOpenWorkWakeRound(options)(state(5, 'red'));
        expect(attempts).toBe(5);
        expect(Object.values(store.read().holding)[0]).toMatchObject({status: 'admitted', attempts: 5});

        minute = 6; await round(state(6, 'red'));
        expect(attempts, 'given up after the fifth').toBe(5);
        expect(errors).toHaveLength(5);
        expect(JSON.stringify(errors).length).toBeLessThan(2000);
        expect(JSON.stringify(errors)).not.toContain('private-token')
    });

    test('a send the plane refused is never retried (#1678)', async () => {
        let   minute = 0, attempts = 0;
        const store  = memoryStore(), round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), log: {error: () => {}},
            admitWake: async () => { attempts++; throw new Error('Error executing admit_open_work_wake: Refused open-work observation: head must be a full commit id.') }});
        await round(state(0));
        for (minute = 1; minute <= 3; minute++) await round(state(minute, 'red'));
        expect(attempts).toBe(1);
        expect(Object.values(store.read().holding)[0].status).toBe('admitted')
    });

    test('a retry after a send whose answer was lost gets the first receipt, so the holder hears once (#1678)', async () => {
        let   minute = 0;
        const store  = memoryStore(), written = new Map(), round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), log: {error: () => {}},
            // The plane keys an admission by its task; here the first answer is lost after the write
            admitWake: async ({repo, number, head, to, kind, episode}) => {
                const key = JSON.stringify([repo, number, head, to, kind, episode]), first = !written.has(key);
                written.set(key, 'MESSAGE:first-write');
                if (first) throw new Error('timeout');
                return {messageId: written.get(key)}
            }});
        await round(state(0)); minute = 1; await round(state(1, 'red')); minute = 2; await round(state(2, 'red'));
        expect(written.size).toBe(1);
        expect(Object.values(store.read().holding)[0]).toMatchObject({status: 'admitted', messageId: 'MESSAGE:first-write', attempts: 1})
    });

    test('a failed merge wake is held for the next round (#1678)', async () => {
        let   minute = 0, fail = true;
        const store  = memoryStore(), sends = [], round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), log: {error: () => {}},
            admitWake: async message => { sends.push(message); if (fail) throw new Error('timeout') }});
        await round(state(0)); minute = 1;
        await round(state(1, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: [merged(1)]}));
        expect(store.read().pendingMerges['merge-1']).toMatchObject({kind: 'post-merge', attempts: 1});
        fail = false; minute = 2;
        await round(state(2, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: []}));
        expect(sends.map(send => send.episode)).toEqual(['merge-1', 'merge-1']);
        expect(store.read().pendingMerges).toEqual({})
    });

    test('a failed rotation send keeps its attempt count through the re-pick (#1678)', async () => {
        let   minute = 0, attempts = 0;
        const store  = memoryStore(), round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), log: {error: () => {}},
                rotationSeats: [SEAT, '@neo-gpt'], admitWake: async () => { attempts++; throw new Error('timeout') }}),
            outside = minute => {
                const value = state(minute, 'green');
                value.snapshot.rows['acme/app#7'].owner = {kind: 'outside', seat: null, login: 'contributor'};
                value.snapshot.rows['acme/app#7'].outsideRepair = outsideRepair();
                return value
            };
        for (minute = 0; minute <= 7; minute++) await round(outside(minute));
        expect(attempts).toBe(5);
        expect(Object.values(store.read().holding)[0]).toMatchObject({status: 'admitted', attempts: 5})
    });

    test('only explicit unreachable routes defer open actions; cached routes retry on a later pulse', async () => {
        let   minute = 0, routes = {[SEAT]: 'receiver absent'}, reads = 0;
        const store  = memoryStore(), sends = [], round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute),
            readUndeliverable: async () => { reads++; return routes }, admitWake: async message => sends.push(message)});
        await round(state(0)); expect(reads).toBe(0); minute = 1; await round(state(1, 'red'));
        expect(Object.values(store.read().holding)[0].status).toBe('pending');
        routes = {}; minute = 2; await round(state(2, 'red'));
        expect(reads).toBe(1); expect(sends).toEqual([]);
        minute = 6; await round(state(6, 'red'));
        expect(reads).toBe(2); expect(sends).toHaveLength(1)
    });

    test('undeliverable membership suppresses even null or empty reasons, until the key is removed', async () => {
        for (const reason of [null, '']) {
            let   minute = 0, routes = {[SEAT]: reason};
            const store  = memoryStore(), sends = [], round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute),
                readUndeliverable: async () => routes, admitWake: async message => sends.push(message)});
            await round(state(0)); minute = 1; await round(state(1, 'red'));
            expect(sends).toEqual([]); expect(Object.values(store.read().holding)[0].status).toBe('pending');
            routes = {}; minute = 6; await round(state(6, 'red')); minute = 7; await round(state(7, 'red'));
            expect(sends).toHaveLength(1)
        }
    });

    test('a stale gate refusal preserves pending route history for the next fresh observation', async () => {
        let   minute = 0, routes = {[SEAT]: 'absent'};
        const store  = memoryStore(), sends = [], round = createOpenWorkWakeRound({store, now: () => at(minute),
            gateOf           : () => minute === 7 ? {holds: false, reason: 'stale observation'} : openGate(),
            readUndeliverable: async () => routes, admitWake: async message => sends.push(message)});
        await round(state(0)); minute = 1; const observed = state(1, 'red'); await round(observed);
        const pending = store.read(); minute = 7; await round(observed);
        expect(store.read()).toEqual(pending); expect(sends).toEqual([]);
        routes = {}; minute = 8; await round(state(8, 'red')); expect(sends).toHaveLength(1)
    });

    test('the same observation retries pending routes after TTL but never reprocesses admitted work', async () => {
        let   minute = 0, unreachable = true, reads = 0, saves = 0;
        const store  = memoryStore(), save = store.save, sends = [];
        store.save = value => { saves++; save(value) };
        const round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute),
            readUndeliverable: async () => { reads++; return unreachable ? {[SEAT]: 'absent'} : null },
            admitWake        : async message => sends.push(message)});
        await round(state(0)); minute = 1; const observed = state(1, 'red'); await round(observed);
        unreachable = false; minute = 6; await round(observed);
        expect(sends).toHaveLength(1); const writes = saves;
        await round(observed); expect(saves).toBe(writes); expect(reads).toBe(2)
    });

    test('unreadable route status skips nobody and is not a delivery guarantee', async () => {
        let   minute = 0;
        const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), gateOf: openGate, now: () => at(minute),
            readUndeliverable: async () => { throw new Error('unknown routes') }, admitWake: async message => sends.push(message)});
        await round(state(0)); minute = 1;
        expect(await round(state(1, 'red'))).toMatchObject({admitted: 1});
        expect(sends).toHaveLength(1)
    });

    test('unreachable merged work remains retryable after its terminal transition leaves history', async () => {
        let   minute = 0, routes = {[SEAT]: 'unreachable'};
        const store  = memoryStore(), sends = [], round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute),
            readUndeliverable: async () => routes, admitWake: async message => sends.push(message)});
        await round(state(0)); minute = 1;
        await round(state(1, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: [merged(1)]}));
        expect(Object.keys(store.read().pendingMerges)).toEqual(['merge-1']);
        routes = {}; minute = 6;
        await round(state(6, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: []}));
        expect(sends).toHaveLength(1); expect(sends[0]).toMatchObject({kind: 'post-merge', episode: 'merge-1'});
        expect(store.read().pendingMerges).toEqual({})
    });

    test('full heads and episodes survive into the observation; the round submits tokens, never text (#1607)', async () => {
        let   minute = 0;
        const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), gateOf: openGate,
            now: () => at(minute), admitWake: async observation => sends.push(observation)});
        await round(state(0)); minute = 1; await round(state(1, 'red'));
        minute = 2; const next = state(2, 'red'); next.snapshot.rows['acme/app#7'].head = 'a'.repeat(39) + 'b'; await round(next);
        expect(sends[0]).toEqual({repo: 'acme/app', number: 7, head: HEAD, kind: 'repair-ci', episode: iso(1), to: SEAT, failedChecks: null});
        expect(sends[1]).toMatchObject({head: 'a'.repeat(39) + 'b', kind: 'repair-ci'})
    });

    test('a closed production gate quietly baselines; opening it does not wake that backlog', async () => {
        let   minute = 0, open = false;
        const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), now: () => at(minute),
            gateOf   : (value, args) => open ? openGate() : {holds: false, reason: 'insufficient observed day'},
            admitWake: async message => sends.push(message)});
        await round(state(0, 'red')); open = true; minute = 1; await round(state(1, 'red'));
        expect(sends).toEqual([]); minute = 2; await round(state(2, 'green')); expect(sends).toHaveLength(1);
        const unmeasured = createOpenWorkWakeRound({store: memoryStore(), now: () => at(2), admitWake: async () => { throw new Error('must remain quiet') }});
        expect(await unmeasured(state(2, 'red'))).toMatchObject({admitted: 0, quiet: true})
    });

    test('an activated ledger survives retained-history rollover and still admits a new fresh action', async () => {
        let   minute = 0;
        const store  = memoryStore(), sends = [], round = createOpenWorkWakeRound({store, gateOf: openGate,
            now: () => at(minute), admitWake: async message => sends.push(message)});
        await round(state(0)); minute = 2000;
        await round(state(2000, 'red', {pulses: [{at: iso(500)}, {at: iso(2000)}]}));
        expect(sends).toHaveLength(1); expect(Object.values(store.read().holding)[0].status).toBe('admitted');
        expect(store.read().activation).toEqual({version: 1, at: iso(0)})
    });

    test('corrupt or unreadable stored history rejects without overwrite or send', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-invalid-')),
            file        = path.join(directory, 'open-work-wakes.json'), sends = [],
            wire        = () => wireFleetOpenWorkWakes({registry: {getDataDir: () => directory}, admitWake: async message => sends.push(message), gateOf: openGate, now: () => at(1)});
        try {
            for (const contents of ['{"pulse":', '{}', '{"pulse":"2026-10-13T12:00:00Z","holding":[],"pendingMerges":{},"baselines":{}}']) {
                fs.writeFileSync(file, contents);
                await expect(wire()(state(1, 'red'))).rejects.toThrow();
                expect(fs.readFileSync(file, 'utf8')).toBe(contents)
            }
            fs.rmSync(file); fs.mkdirSync(file);
            await expect(wire()(state(1, 'red'))).rejects.toThrow(/EISDIR/);
            expect(sends).toEqual([])
        } finally { fs.rmSync(directory, {recursive: true, force: true}) }
    });

    test('concurrent calls share one round and the latest queued snapshot retains terminal history', async () => {
        let   minute  = 0, active = 0, maximum = 0;
        const entered = deferred(), release = deferred(), store = memoryStore(), sends = [],
            round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), admitWake: async message => {
                active++; maximum = Math.max(maximum, active); sends.push(message);
                if (sends.length === 1) { entered.resolve(); await release.promise } active--
            }});
        await round(state(0)); minute = 1; const first = round(state(1, 'red')); await entered.promise;
        minute = 2; const second = round(state(2, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: [merged(2)]}));
        minute = 3; const third = round(state(3, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: []}));
        expect(second).toBe(first); expect(third).toBe(first); release.resolve(); await first;
        expect(maximum).toBe(1); expect(sends.map(observation => observation.kind)).toEqual(['repair-ci', 'post-merge']);
        expect(store.read().pulse).toBe(iso(3))
    });

    test('stop waits for the active sender, drops queued work and rejects no new round', async () => {
        let   minute  = 0, closed = false;
        const entered = deferred(), release = deferred(), sends = [], round = createOpenWorkWakeRound({store: memoryStore(),
            gateOf: openGate, now: () => at(minute), admitWake: async message => { sends.push(message); entered.resolve(); await release.promise; expect(closed).toBe(false) }});
        await round(state(0)); minute = 1; const running = round(state(1, 'red')); await entered.promise;
        minute = 2; round(state(2, 'green'));
        const stopped = round.stop().then(() => { closed = true });
        await Promise.resolve(); expect(closed).toBe(false);
        expect(await round(state(3, 'green'))).toMatchObject({stopped: true});
        release.resolve(); await running; await stopped;
        expect(closed).toBe(true); expect(sends).toHaveLength(1)
    });

    test('factory requires only the durable registry and injected sender and performs no polling', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-wire-')), sends = [], registry = {getDataDir: () => directory};
        try {
            expect(wireFleetOpenWorkWakes()).toBeNull();
            expect(wireFleetOpenWorkWakes({registry})).toBeNull();
            expect(wireFleetOpenWorkWakes({admitWake: () => {}})).toBeNull();
            const round = wireFleetOpenWorkWakes({registry, admitWake: async message => sends.push(message), gateOf: openGate, now: () => at(0)});
            await Promise.resolve(); expect(fs.readdirSync(directory)).toEqual([]); expect(sends).toEqual([]);
            await round(state(0)); expect(fs.existsSync(path.join(directory, 'open-work-wakes.json'))).toBe(true);
            await round.stop()
        } finally { fs.rmSync(directory, {recursive: true, force: true}) }
    });

    test('rotation episodes for outside PRs persist under the rotation slot and validate on the next round (#1008)', async () => {
        let   minute = 0;
        const store  = memoryStore(), sends = [],
            round    = createOpenWorkWakeRound({store, gateOf: openGate, rotationSeats: [SEAT], now: () => at(minute), admitWake: async message => sends.push(message)}),
            outside  = (minute, ci, runApproval = null) => ({
                observedAt: iso(minute), coverage: 'complete', transitions: [],
                pulses    : [{at: iso(-1500)}, {at: iso(minute), seats: [{seat: SEAT, benched: false}]}],
                snapshot  : {closed: {}, rows: {'acme/app#42': {
                    key      : 'acme/app#42', repo: 'acme/app', number: 42, head: HEAD,
                    owner    : {kind: 'outside', seat: null, login: 'contributor'}, outsideRepair: outsideRepair(), ci, verdict: null,
                    mergeable: 'MERGEABLE', draft: false, bot: false, authorAssociation: 'CONTRIBUTOR',
                    runApproval, requested: [], reviews: [], opinions: [], partial: false, observedAt: iso(minute)
                }}}
            });

        await round(outside(0, 'pending'));
        minute = 1;
        expect(await round(outside(1, 'green'))).toMatchObject({admitted: 1});
        expect(sends[0]).toMatchObject({to: SEAT, kind: 'triage-outside', repo: 'acme/app', number: 42});
        minute = 2;
        expect(await round(outside(2, 'green'))).toMatchObject({admitted: 0});
        await round.stop()
    });
});

test.describe('wireFleetOpenWorkWakes — a repair-ci wake names the checks that failed (#1536)', () => {
    /** @summary GitHub's answer to the failed-checks read for one head. */
    const contexts = (nodes, hasNextPage = false) => ({repository: {object: {statusCheckRollup: {contexts: {pageInfo: {hasNextPage}, nodes}}}}});

    test('outside repair uses the producer evidence key and names without a later name-only query', async () => {
        for (const kind of [null, 'mechanical']) {
            let   minute = 0, reads = 0;
            const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), gateOf: openGate,
                now      : () => at(minute), rotationSeats: [SEAT], readFailedChecks: async () => { reads++; return ['later-read']; },
                admitWake: async observation => (sends.push(observation), {messageId: 'MESSAGE:outside-repair'})});
            await round(outsideRepairState(0, 'pending'));
            minute = 1;
            await round(outsideRepairState(1, 'red', undefined, kind));
            expect(sends).toEqual([{repo: 'acme/app', number: 7, head: HEAD, kind: 'repair-ci', episode: iso(1), to: SEAT,
                failedChecks: ['snapshot-unit'], ciRepair: {evidenceKey: EVIDENCE, kind: kind ?? 'unclassified'}}]);
            expect(reads).toBe(0);
            await round.stop();
        }
    });

    test('same-head unread outside evidence keeps an investigation wake without a stale mechanical claim', async () => {
        for (const evidence of [null, ...[null, [''], [null]].map(failedChecks => ({head: HEAD, key: EVIDENCE, failedChecks}))]) {
            let   minute = 0, reads = 0;
            const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), gateOf: openGate,
                now      : () => at(minute), rotationSeats: [SEAT], readFailedChecks: async () => { reads++; return ['later-read']; },
                admitWake: async observation => sends.push(observation)});
            await round(outsideRepairState(0, 'pending'));
            minute = 1;
            await round(outsideRepairState(1, 'red', evidence, 'mechanical'));
            expect(sends).toHaveLength(1);
            expect(sends[0]).toMatchObject({kind: 'repair-ci', failedChecks: null,
                ciRepair: {evidenceKey: null, kind: 'unclassified'}});
            expect(reads).toBe(0);
            await round.stop();
        }
    });

    test('complete outside evidence beyond display capacity keeps its key and classification without truncated names', async () => {
        for (const failedChecks of [Array.from({length: 100}, (_, index) => `unit-${index}`), ['x'.repeat(121)], ['unit\nstep']]) {
            let   minute = 0, reads = 0;
            const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), gateOf: openGate,
                now      : () => at(minute), rotationSeats: [SEAT], readFailedChecks: async () => { reads++; return ['later']; },
                admitWake: async observation => sends.push(observation)});
            await round(outsideRepairState(0, 'pending'));
            minute = 1;
            await round(outsideRepairState(1, 'red', {head: HEAD, key: EVIDENCE, failedChecks}, 'mechanical'));
            expect(sends).toHaveLength(1);
            expect(sends[0]).toMatchObject({failedChecks: null, ciRepair: {evidenceKey: EVIDENCE, kind: 'mechanical'}});
            expect(reads).toBe(0);
            await round.stop();
        }
    });

    test('partial outside repair names incomplete reads and diagnostic-only changes do not mint another wake', async () => {
        let   minute = 0;
        const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), gateOf: openGate,
            now: () => at(minute), rotationSeats: [SEAT], admitWake: async observation => sends.push(observation)});
        const partial = incompleteReads => {
            const value = outsideRepairState(minute, 'red', null, 'mechanical', incompleteReads);
            value.coverage = 'partial';
            value.snapshot.rows['acme/app#7'].partial = true;
            return value;
        };
        await round(outsideRepairState(0, 'pending'));
        minute = 1;
        await round(partial(['comments', 'reviews', 'checks', 'legacy-coverage']));
        expect(sends).toHaveLength(1);
        expect(sends[0]).toMatchObject({kind: 'repair-ci', failedChecks: null,
            ciRepair: {evidenceKey: null, kind: 'unclassified', incompleteReads: ['comments', 'reviews', 'checks', 'legacy-coverage']}});
        minute = 2;
        await round(partial(['comments', 'check-suites']));
        expect(sends).toHaveLength(1);
        await round.stop();
    });

    test('a plan made stale at persistence expires before send instead of becoming a null-key episode', async () => {
        for (const field of ['head', 'evidenceKey']) {
            let   minute = 0;
            const store  = memoryStore(), save = store.save, sends = [];
            store.save = value => {
                for (const {wake} of Object.values(value.holding)) {
                    if (!wake.ciRepair) continue;
                    if (field === 'head') wake.head = 'c'.repeat(40);
                    else wake.ciRepair.evidenceKey = 'c'.repeat(64);
                }
                save(value);
            };
            const round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), rotationSeats: [SEAT],
                admitWake: async observation => sends.push(observation)});
            await round(outsideRepairState(0, 'pending'));
            minute = 1;
            expect(await round(outsideRepairState(1))).toMatchObject({admitted: 1, expired: 1});
            expect(sends).toEqual([]);
            await round.stop();
        }
    });

    test('retained repair evidence and disposition are optional, bounded and require a matching repair slot', async () => {
        const valid = [{}, {ciRepairEvidenceKey: EVIDENCE},
            {ciRepairEvidenceKey: EVIDENCE, ciRepairDisposition: 'content'},
            {ciRepairEvidenceKey: EVIDENCE, ciRepairDisposition: 'mechanical'}];
        for (const fields of valid) {
            const before = repairLedger(fields), store = memoryStore(before), sends = [],
                round    = createOpenWorkWakeRound({store, now: () => at(1), admitWake: async value => sends.push(value)});
            await round(state(1, 'pending', {coverage: 'stale'}));
            expect(store.read()).toEqual(before);
            expect(sends).toEqual([]);
        }
        const invalid = [
            repairLedger({ciRepairEvidenceKey: null}), repairLedger({ciRepairEvidenceKey: 'short'}),
            repairLedger({ciRepairDisposition: 'content'}),
            repairLedger({ciRepairEvidenceKey: EVIDENCE, ciRepairDisposition: 'unknown'}),
            repairLedger({ciRepairEvidenceKey: EVIDENCE, ciRepairDisposition: null}),
            repairLedger({ciRepairEvidenceKey: EVIDENCE}, {kind: 'review', ciRepair: undefined}),
            repairLedger({ciRepairEvidenceKey: EVIDENCE}, {role: 'author'})
        ];
        for (const before of invalid) {
            const store = memoryStore(before), round = createOpenWorkWakeRound({store, now: () => at(1), admitWake: async () => {}});
            await expect(round(state(1, 'pending', {coverage: 'stale'}))).rejects.toThrow('Malformed open-work wake ledger');
            expect(store.read()).toEqual(before);
        }
    });

    test('failing check runs and statuses are named; a truncated or missing rollup is no complete list', () => {
        expect(failedChecksOf(contexts([
            {name: 'unit', conclusion: 'FAILURE'}, {name: 'lint', conclusion: 'SUCCESS'}, {name: 'e2e', conclusion: 'TIMED_OUT'},
            {name: 'docs', conclusion: 'SKIPPED'}, {name: 'old', conclusion: 'STALE'}, {name: 'running', conclusion: null},
            {name: 'boot', conclusion: 'STARTUP_FAILURE'}, {context: 'ci/legacy', state: 'ERROR'}, {context: 'ci/ok', state: 'SUCCESS'},
            {context: 'review-admission/mergeability', state: 'FAILURE'}
        ]))).toEqual(['unit', 'e2e', 'boot', 'ci/legacy']);
        expect(failedChecksOf(contexts([]))).toEqual([]);
        expect(failedChecksOf(contexts([{name: 'unit', conclusion: 'FAILURE'}], true)), 'a second page may hold more').toBeNull();
    });

    test('only a check\'s latest run decides: a re-run that passed or is still running supersedes its failure, per workflow', () => {
        const run = (name, conclusion, startedAt, workflow = 'Shared PR Baseline') => ({name, conclusion, startedAt, checkSuite: {workflowRun: {workflow: {name: workflow}}}});

        // an edited PR body re-ran its check, and GitHub's rollup still reads FAILURE
        expect(failedChecksOf(contexts([
            run('PR body', 'FAILURE', '2026-11-06T12:59:31Z'), run('PR body', 'SUCCESS', '2026-11-06T04:34:32Z'), run('PR body', 'SUCCESS', '2026-11-06T13:49:23Z')
        ]))).toEqual([]);
        expect(failedChecksOf(contexts([run('e2e', 'FAILURE', '2026-11-06T10:00:00Z'), run('e2e', null, null)])), 'a queued re-run is the newest').toEqual([]);
        expect(failedChecksOf(contexts([run('unit', 'FAILURE', '2026-11-06T10:00:00Z', 'Brain'), run('unit', 'SUCCESS', '2026-11-06T10:05:00Z', 'Skills')])),
            'the same job name in another workflow is another check').toEqual(['unit']);
        for (const unreadable of [{repository: {object: {statusCheckRollup: null}}}, {repository: null}, null]) {
            expect(failedChecksOf(unreadable)).toBeNull()
        }
    });

    test('a repair-ci wake carries its head\'s failing checks, read once per red episode and never per pulse or for another kind', async () => {
        let   minute = 0;
        const sends  = [], reads = [],
            round    = createOpenWorkWakeRound({store: memoryStore(), gateOf: openGate, now: () => at(minute), admitWake: async message => sends.push(message),
                readFailedChecks: async wake => { reads.push([wake.to, wake.repo, wake.head]); return ['unit', 'lint', 'e2e-brain', 'substrate'] }});

        await round(state(0));
        for (const [next, ci] of [[1, 'red'], [2, 'red'], [3, 'red'], [4, 'green'], [5, 'red']]) {
            minute = next;
            await round(state(next, ci))
        }

        // two red episodes: two reads, both for the author's head; the green between them reads nothing
        expect(reads).toEqual([[SEAT, 'acme/app', HEAD], [SEAT, 'acme/app', HEAD]]);
        expect(sends.map(observation => observation.kind)).toEqual(['repair-ci', 'route-review', 'repair-ci']);
        expect(sends[0].failedChecks).toEqual(['unit', 'lint', 'e2e-brain', 'substrate']);
        expect(sends[1].failedChecks).toBeNull();
        await round.stop()
    });

    test('a failed, unreadable or missing names read still submits the wake with the names unknown; an empty list stays empty', async () => {
        const cases = [
            [async () => { throw new Error('GitHub GraphQL answered 502: no data') }, null],
            [async () => null, null],
            [undefined, null],
            [async () => [], []]
        ];

        for (const [readFailedChecks, failedChecks] of cases) {
            let   minute = 0;
            const sends  = [], round = createOpenWorkWakeRound({store: memoryStore(), gateOf: openGate, now: () => at(minute),
                admitWake: async observation => sends.push(observation), ...(readFailedChecks ? {readFailedChecks} : {})});

            await round(state(0)); minute = 1; await round(state(1, 'red'));
            expect(sends).toHaveLength(1);
            expect(sends[0]).toMatchObject({kind: 'repair-ci', failedChecks});
            await round.stop()
        }
    });

    test('the wired read runs as the author seat, with its own PAT, on that head; a seat without a PAT reads nothing', async () => {
        const
            directory   = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-checks-')),
            calls       = [],
            definitions = [{id: 'gpt', githubUsername: 'neo-gpt'}, {id: 'ada', githubUsername: 'neo-opus-ada'}],
            createQuery = token => async (text, variables) => { calls.push([token, variables]); return contexts([{name: 'unit', conclusion: 'FAILURE'}]) };

        try {
            for (const [credential, failing] of [[id => `pat-${id}`, ['unit']], [() => null, null]]) {
                let   minute = 0;
                const sends  = [], registry = {getDataDir: () => fs.mkdtempSync(path.join(directory, 'r-')), listAgents: () => definitions, resolveCredential: credential},
                    round    = wireFleetOpenWorkWakes({registry, createQuery, gateOf: openGate, now: () => at(minute), admitWake: async message => sends.push(message)});

                await round(state(0)); minute = 1; await round(state(1, 'red'));
                expect(sends[0].failedChecks).toEqual(failing);
                await round.stop()
            }
            expect(calls).toEqual([['pat-ada', {owner: 'acme', name: 'app', oid: HEAD}]])
        } finally { fs.rmSync(directory, {recursive: true, force: true}) }
    });
});

test.describe('wireFleetOpenWorkWakes — a merge wakes the seats whose tickets it unblocked (#1619)', () => {
    test('a skipped unblocked wake survives a restart in the ledger, then submits its issue token after its merge left the snapshot', async () => {
        let   minute = 0, routes = {'@neo-gpt': 'unreachable'};
        const store  = memoryStore(), sends = [], options = {store, gateOf: openGate, now: () => at(minute),
                readUndeliverable: async () => routes, admitWake: async message => sends.push(message)},
            round    = createOpenWorkWakeRound(options),
            terminal = {...merged(1), unblock: {at: iso(1), issues: [{issue: 'acme/app#9', seats: ['@neo-gpt']}]}};

        await round(state(0)); minute = 1;
        await round(state(1, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: [terminal]}));
        expect(sends.map(observation => observation.kind)).toEqual(['post-merge']);
        expect(Object.values(store.read().pendingMerges)).toMatchObject([{kind: 'unblocked', role: 'assignee', to: '@neo-gpt', unblocks: 'acme/app#9'}]);

        await round.stop(); routes = {}; minute = 2;
        await createOpenWorkWakeRound(options)(state(2, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: []}));
        expect(sends[1]).toEqual({repo: 'acme/app', number: 7, head: HEAD, kind: 'unblocked', episode: 'merge-1|acme/app#9',
            to: '@neo-gpt', failedChecks: null, unblocks: 'acme/app#9'});
        expect(store.read().pendingMerges).toEqual({})
    });
});

test.describe('wireFleetOpenWorkWakes — escalations reach a rotation seat that is never the holder (#807)', () => {
    test('a holder-unreachable escalation persists under its holder\'s slot, submits the holder token and survives a restart without a second send', async () => {
        let   minute = 0;
        const store  = memoryStore(), sends = [], ROTATION = '@neo-gpt-euclid',
            options  = {store, gateOf: openGate, now: () => at(minute), rotationSeats: [SEAT, ROTATION],
                readUndeliverable: async () => ({[SEAT]: null}), admitWake: async message => sends.push(message)},
            round    = createOpenWorkWakeRound(options);

        await round(state(0)); minute = 1;
        // the author's repair-ci wake waits for its route; the rotation hears that it waits
        await round(state(1, 'red'));
        expect(sends).toEqual([{repo: 'acme/app', number: 7, head: HEAD, kind: 'holder-unreachable', episode: iso(1),
            to: ROTATION, failedChecks: null, holder: SEAT}]);
        expect(store.read().holding[JSON.stringify(['acme/app', 7, HEAD, 'rotation', 'holder-unreachable', SEAT])])
            .toMatchObject({status: 'admitted', wake: {to: ROTATION, holder: SEAT}});

        await round.stop(); minute = 2;
        expect(await createOpenWorkWakeRound(options)(state(2, 'red'))).toMatchObject({admitted: 0});
        expect(sends).toHaveLength(1)
    });

    test('the route map comes from the verbose presence rows: only an undeliverable wake skips its seat, and an unreadable wake axis is unknown', () => {
        const row = (identity, wake) => ({identity, wake});

        expect(undeliverableOf({agents: [
            row(SEAT, {state: 'undeliverable', reason: 'dispatch-failed', consecutiveFailures: 4}),
            row('@neo-gpt', {state: 'undeliverable'}),
            row('@neo-gpt-euclid', {state: 'reachable'}),
            row('@neo-gemini-julia', {state: 'unsubscribed'}),
            row('@neo-fable-clio', {state: 'withdrawn', reason: 'route-withdrawn'})
        ]})).toEqual({[SEAT]: 'dispatch-failed', '@neo-gpt': null});
        expect(undeliverableOf({agents: [row(SEAT, {state: 'reachable'})]})).toEqual({});
        // the records could not be read: every row is unknown, so nobody is asserted unreachable or reachable
        expect(undeliverableOf({agents: [row(SEAT, {state: 'unknown', reason: 'unreadable'})]})).toBe(null);
        for (const presence of [null, {}, {agents: []}, {undeliverable: {[SEAT]: null}}]) {
            expect(undeliverableOf(presence), JSON.stringify(presence)).toBe(null)
        }
    });

    test('the wired round reads a verbose undeliverable row as a dead route: the holder waits and the rotation is woken (defect-note bbac5c73)', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-routes-')), sends = [], ROTATION = '@neo-gpt-euclid';
        let   minute    = 0;
        try {
            const round = wireFleetOpenWorkWakes({
                registry    : {getDataDir: () => directory}, gateOf: openGate, now: () => at(minute), rotationSeats: [SEAT, ROTATION],
                admitWake   : async message => sends.push(message),
                readPresence: async () => ({agents: [
                    {identity: SEAT, wake: {state: 'undeliverable', reason: 'dispatch-failed'}},
                    {identity: ROTATION, wake: {state: 'reachable'}}
                ]})
            });

            await round(state(0)); minute = 1;
            await round(state(1, 'red'));
            expect(sends.map(({kind, to, holder}) => ({kind, to, holder}))).toEqual([{kind: 'holder-unreachable', to: ROTATION, holder: SEAT}]);
            await round.stop()
        } finally { fs.rmSync(directory, {recursive: true, force: true}) }
    });

    test('the wired round reads plan resets from the same presence answer: the escalation passes a waiting seat over (#1653)', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-resets-')), sends = [],
            WAITING     = '@neo-gpt-euclid', SPARE = '@neo-gemini-julia', full = {kind: 'weekly', model: null, percentUsed: 100,
                resetsAt: iso(600), observedAt: iso(0), stale: false};
        let minute = 0, reads = 0;
        try {
            const round = wireFleetOpenWorkWakes({
                registry    : {getDataDir: () => directory}, gateOf: openGate, now: () => at(minute), rotationSeats: [SEAT, WAITING, SPARE],
                admitWake   : async message => sends.push(message),
                readPresence: async () => {
                    reads++;
                    return {agents: [
                        {identity: SEAT,    wake: {state: 'undeliverable', reason: 'dispatch-failed'}},
                        {identity: WAITING, wake: {state: 'reachable'}, capacity: {state: 'observed', model: null, windows: [full]}},
                        {identity: SPARE,   wake: {state: 'reachable'}}
                    ]}
                }
            });

            await round(state(0)); minute = 1;
            await round(state(1, 'red'));
            // whichever seat the hash names, the holder is excluded and the waiting seat passes its pick on
            expect(sends.map(({kind, to, holder}) => ({kind, to, holder}))).toEqual([{kind: 'holder-unreachable', to: SPARE, holder: SEAT}]);
            expect(reads).toBe(1);
            await round.stop()
        } finally { fs.rmSync(directory, {recursive: true, force: true}) }
    });
});

test.describe('wireFleetOpenWorkWakes — a holder is certified silent only from a receiver-confirmed delivery (#1651)', () => {
    const REPAIR = JSON.stringify(['acme/app', 7, HEAD, SEAT, 'repair-ci']), ROTATION = '@neo-gpt-euclid';

    test('an admitted wake keeps its intake receipt\'s message id; a thrown or id-less attempt keeps none (AC-1)', async () => {
        const receiptOf = {
            receipt  : async () => ({messageId: 'MESSAGE:repair', sentAt: iso(1)}),
            thrown   : async () => { throw new Error('ambiguous send') },
            'no id'  : async () => ({}),
            'not one': async () => ({messageId: 42})
        };

        for (const [name, admitWake] of Object.entries(receiptOf)) {
            let   minute = 0;
            const store  = memoryStore(), round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(minute), admitWake, log: {}});

            await round(state(0)); minute = 1;
            await round(state(1, 'red'));

            const entry = store.read().holding[REPAIR];
            // A thrown attempt is re-armed for a later round; an answer without an id still admitted the wake
            expect(entry.status, name).toBe(name === 'thrown' ? 'pending' : 'admitted');
            name === 'receipt' ? expect(entry.messageId).toBe('MESSAGE:repair') : expect(entry, name).not.toHaveProperty('messageId')
        }
    });

    test('a delivered wake still unanswered four hours on wakes the rotation with its silent holder, once; a failed or unread one never does (AC-2, AC-3)', async () => {
        for (const [verdict, expected] of [['delivered', [{kind: 'holder-silent', to: ROTATION, holder: SEAT}]], ['failed', []], ['unreadable', []]]) {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-silent-')), sends = [], asked = [];
            let   minute    = 0;

            try {
                const round = wireFleetOpenWorkWakes({
                    registry    : {getDataDir: () => directory}, gateOf: openGate, now: () => at(minute), rotationSeats: [SEAT, ROTATION],
                    admitWake   : async message => (sends.push(message), {messageId: `MESSAGE:${sends.length}`}),
                    readDelivery: async messageIds => {
                        asked.push(messageIds);
                        if (verdict === 'unreadable') throw new Error('plane refused');
                        return {deliveryReadable: true, deliveryReadReason: 'observed',
                            messages: Object.fromEntries(messageIds.map(id => [id, {state: verdict, at: iso(2)}]))}
                    },
                    log: {}
                });

                await round(state(0)); minute = 1;
                await round(state(1, 'red'));
                minute = 100;
                await round(state(100, 'red'));
                expect(asked, `${verdict}: a slot younger than four hours is not asked about`).toEqual([]);

                minute = 242;
                await round(state(242, 'red'));
                expect(asked, verdict).toEqual([['MESSAGE:1']]);
                expect(sends.slice(1).map(({kind, to, holder}) => ({kind, to, holder})), verdict).toEqual(expected);

                // the saved escalation survives the next round's ledger check, and is not sent again
                minute = 243;
                await round(state(243, 'red'));
                expect(sends.slice(1), `${verdict} again`).toHaveLength(expected.length);
                await round.stop()
            } finally { fs.rmSync(directory, {recursive: true, force: true}) }
        }
    });

    test('every eligible receipt is read each round in plane-sized batches, so a delivered one past the first hundred still escalates; a failed batch leaves only its own ids unknown (AC-2, RA-1)', async () => {
        /** @summary 101 seat-held PRs: the first hundred turn red at minute 1, the last one at `last`. */
        const many = (minute, last = 1) => {
            const rows = Object.fromEntries(Array.from({length: 101}, (_, index) => {
                const number = index + 1, red = minute >= (number === 101 ? last : 1),
                    row      = {key: `acme/app#${number}`, repo: 'acme/app', number, head: HEAD, owner: {kind: 'seat', seat: SEAT},
                        ci       : red ? 'red' : 'pending', verdict: null, mergeable: 'MERGEABLE', draft: false,
                        requested: [], reviews: [], opinions: [], partial: false, observedAt: iso(minute)};
                return [row.key, row]
            }));
            return {observedAt: iso(minute), coverage: 'complete', snapshot: {rows, closed: {}}, transitions: [], pulses: [{at: iso(-1500)}, {at: iso(minute)}]}
        };

        for (const secondBatch of ['answers', 'throws']) {
            const sends  = [], asked = [];
            let   minute = 0;
            const round  = createOpenWorkWakeRound({
                store       : memoryStore(), gateOf: openGate, now: () => at(minute), rotationSeats: [SEAT, ROTATION], log: {},
                admitWake   : async message => (sends.push(message), {messageId: `MESSAGE:${sends.length}`}),
                readDelivery: async messageIds => {
                    asked.push(messageIds.length);
                    if (secondBatch === 'throws' && asked.length === 2) throw new Error('plane refused');
                    // the hundred oldest stay undelivered; the youngest, read last, was delivered
                    return {messages: Object.fromEntries(messageIds.map(id => [id, id === 'MESSAGE:101' ? {state: 'delivered', at: iso(3)} : {state: 'failed', at: null}]))}
                }
            });

            await round(many(0, 2)); minute = 1;
            await round(many(1, 2)); minute = 2;
            await round(many(2, 2));
            expect(sends.map(({kind}) => kind), secondBatch).toEqual(Array(101).fill('repair-ci'));

            minute = 250;
            await round(many(250, 2));
            expect(asked, `${secondBatch}: one read per hundred eligible receipts`).toEqual([100, 1]);

            const escalations = () => sends.slice(101).map(({kind, to, holder, number}) => ({kind, to, holder, number}));

            expect(escalations(), secondBatch).toEqual(secondBatch === 'answers' ? [{kind: 'holder-silent', to: ROTATION, holder: SEAT, number: 101}] : []);

            // the next round reads every batch again: a recovered read escalates then, and nothing escalates twice
            minute = 251;
            await round(many(251, 2));
            expect(escalations(), `${secondBatch}: next round`).toEqual([{kind: 'holder-silent', to: ROTATION, holder: SEAT, number: 101}]);

            minute = 252;
            await round(many(252, 2));
            expect(escalations(), `${secondBatch}: once per head`).toHaveLength(1);
            await round.stop()
        }
    });

    test('a saved receipt that is not a message id is refused with the rest of a malformed ledger', async () => {
        const store = memoryStore(), round = createOpenWorkWakeRound({store, gateOf: openGate, now: () => at(1),
            admitWake: async () => ({messageId: 'MESSAGE:repair'}), log: {}});

        await round(state(0));
        await round(state(1, 'red'));

        const ledger = store.read();
        ledger.holding[REPAIR].messageId = 'not a message id';

        await expect(createOpenWorkWakeRound({store: memoryStore(ledger), gateOf: openGate, now: () => at(2), admitWake: async () => ({}), log: {}})(state(2, 'red')))
            .rejects.toThrow(/Malformed open-work wake ledger/)
    });
});

test.describe('wireFleetOpenWorkWakes — closeout wakes persist head: null in pendingMerges and survive restarts (#1919)', () => {
    const closeoutTransition = minute => ({
        id     : `acme/app#759:closeout:${iso(minute)}#${iso(minute)}`,
        key    : 'acme/app#759',
        repo   : 'acme/app',
        number : 759,
        head   : null,
        seats  : ['@neo-gpt'],
        role   : 'author',
        episode: iso(minute),
        kind   : 'closeout',
        pulse  : iso(minute)
    });

    test('a held closeout wake with head: null survives restart validation, clears on open-sub re-observation, and submits when reachable', async () => {
        let   minute = 0, routes = {'@neo-gpt': 'unreachable'};
        const store  = memoryStore(), sends = [],
            options  = {store, gateOf: openGate, now: () => at(minute), readUndeliverable: async () => routes, admitWake: async message => sends.push(message)},
            round    = createOpenWorkWakeRound(options);

        await round(state(0));
        minute = 1;
        await round(state(1, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: [closeoutTransition(1)]}));
        expect(sends).toEqual([]);
        expect(Object.values(store.read().pendingMerges)).toMatchObject([{
            repo   : 'acme/app',
            number : 759,
            head   : null,
            kind   : 'closeout',
            role   : 'author',
            to     : '@neo-gpt',
            episode: iso(1)
        }]);

        // Restart while reachable: submits head: null without requiring an open PR row in snapshot.rows
        await round.stop();
        routes = {};
        minute = 2;
        await createOpenWorkWakeRound(options)(state(2, 'pending', {snapshot: {rows: {}, closed: {}}, transitions: []}));
        expect(sends).toEqual([{
            repo        : 'acme/app',
            number      : 759,
            head        : null,
            kind        : 'closeout',
            episode     : iso(1),
            to          : '@neo-gpt',
            failedChecks: null
        }]);
        expect(store.read().pendingMerges).toEqual({});
    });

    test('validateLedger refuses non-null head on closeout, null head on non-closeout, and closeout inside holding', async () => {
        const baseWake = {
            repo   : 'acme/app',
            number : 759,
            pr     : 'acme/app#759',
            head   : null,
            to     : SEAT,
            role   : 'assignee',
            kind   : 'closeout',
            episode: iso(1),
            reason : 'every sub of this issue is closed: close it, or file the missing subs'
        };
        baseWake.key = JSON.stringify([baseWake.repo, baseWake.number, baseWake.head, baseWake.to, baseWake.kind, baseWake.episode]);

        const nonNullCloseout = {...baseWake, head: HEAD, key: JSON.stringify(['acme/app', 759, HEAD, SEAT, 'closeout', iso(1)])};
        const nullMerge       = {...baseWake, kind: 'post-merge', reason: 'merged', key: JSON.stringify(['acme/app', 759, null, SEAT, 'post-merge', iso(1)])};
        const inHoldingSlot   = JSON.stringify(['acme/app', 759, null, SEAT, 'closeout']);

        for (const malformed of [
            {pulse: iso(1), holding: {}, pendingMerges: {[nonNullCloseout.key]: nonNullCloseout}, baselines: {}},
            {pulse: iso(1), holding: {}, pendingMerges: {[iso(1)]: nullMerge}, baselines: {}},
            {pulse: iso(1), holding: {[inHoldingSlot]: {wake: baseWake, status: 'pending'}}, pendingMerges: {}, baselines: {}}
        ]) {
            await expect(createOpenWorkWakeRound({store: memoryStore(malformed), gateOf: openGate, now: () => at(2), admitWake: async () => {}, log: {}})(state(2, 'pending', {coverage: 'stale'})))
                .rejects.toThrow('Malformed open-work wake ledger')
        }
    });
});

test.describe('wireFleetOpenWorkWakes — known-presence tiers and ownerless silent rotation handoff (#2003)', () => {
    test('wired presence prioritizes online/idle over dark-reachable and neverConnected, preserves unavailable fallback, and hands off ownerless silent rotation wakes past ROTATION_SILENT_MS', async () => {
        const
            GPT           = '@neo-gpt',
            NEVER         = '@neo-never-connected',
            offset        = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'triage-outside'])).digest().readUInt32BE(0) % 2,
            roster        = offset === 0 ? [SEAT, GPT] : [GPT, SEAT],
            neverRoster   = offset === 0 ? [NEVER, GPT] : [GPT, NEVER],
            silentMinutes = ROTATION_SILENT_MS / 60000,
            outside       = (minute, ci) => {
                const value = state(minute, ci);
                Object.assign(value.snapshot.rows['acme/app#7'], {owner: {kind: 'outside', seat: null, login: 'contributor'}, outsideRepair: outsideRepair()});
                return value
            };

        // 1. Online/idle wins over dark-but-reachable AND over neverConnected; dark-reachable wins over neverConnected;
        //    unavailable presence preserves the plain hashed pick.
        for (const [label, seats, readPresence, expected] of [
            ['online beats dark-reachable', roster, async () => ({agents: [
                {identity: SEAT, state: 'dark',   wake: {state: 'reachable'}},
                {identity: GPT,  state: 'online', wake: {state: 'unknown'}}
            ]}), GPT],
            ['idle beats neverConnected', neverRoster, async () => ({agents: [
                {identity: NEVER, state: 'neverConnected', wake: {state: 'unknown'}},
                {identity: GPT,   state: 'idle',           wake: {state: 'unknown'}}
            ]}), GPT],
            ['dark-reachable cold wake beats neverConnected', neverRoster, async () => ({agents: [
                {identity: NEVER, state: 'neverConnected', wake: {state: 'unknown'}},
                {identity: GPT,   state: 'dark',           wake: {state: 'reachable'}}
            ]}), GPT],
            ['unavailable presence preserves hashed fallback', neverRoster, async () => { throw new Error('presence down') }, NEVER]
        ]) {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-tiers-'));
            try {
                const sends  = [];
                let   minute = 0;
                const round  = wireFleetOpenWorkWakes({
                    registry     : {getDataDir: () => directory},
                    readPresence,
                    rotationSeats: seats, gateOf: openGate, now: () => at(minute),
                    admitWake    : async message => ({messageId: `MESSAGE:${sends.push(message)}`})
                });

                await round(outside(0, 'pending')); minute = 1;
                await round(outside(1, 'green'));
                expect(sends.map(({to, kind}) => ({to, kind})), label).toEqual([{to: expected, kind: 'triage-outside'}]);
                await round.stop()
            } finally { fs.rmSync(directory, {recursive: true, force: true}) }
        }
        expect(rotationPresenceOf({agents: [
            {identity: SEAT,  state: 'dark',           wake: {state: 'reachable'}},
            {identity: GPT,   state: 'online',         wake: {state: 'unknown'}},
            {identity: NEVER, state: 'neverConnected', wake: {state: 'unknown'}}
        ]})).toEqual({[SEAT]: 'reachable', [GPT]: 'active', [NEVER]: 'inactive'});

        // 2. When all reachable seats are dark, cold wake picks hashed SEAT, then hands off once past ROTATION_SILENT_MS on delivered verdict
        for (const [verdict, expectedTo] of [['delivered', [SEAT, GPT]], ['failed', [SEAT]], ['unreadable', [SEAT]]]) {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-rot-silent-')), sends = [], asked = [];
            let   minute    = 0;

            try {
                const wire = () => wireFleetOpenWorkWakes({
                    registry    : {getDataDir: () => directory},
                    readPresence: async () => ({agents: [
                        {identity: SEAT, state: 'dark', wake: {state: 'reachable'}},
                        {identity: GPT,  state: 'dark', wake: {state: 'reachable'}}
                    ]}),
                    rotationSeats: roster, gateOf: openGate, now: () => at(minute),
                    admitWake    : async message => ({messageId: `MESSAGE:${sends.push(message)}`}),
                    readDelivery : async messageIds => {
                        asked.push(messageIds);
                        if (verdict === 'unreadable') throw new Error('plane down');
                        return {messages: Object.fromEntries(messageIds.map(id => [id, {state: verdict, at: iso(2)}]))}
                    },
                    log: {}
                });

                let round = wire();
                await round(outside(0, 'pending')); minute = 1;
                await round(outside(1, 'green'));
                expect(sends.map(message => message.to), `${verdict}: cold wake`).toEqual([SEAT]);

                // Younger than ROTATION_SILENT_MS: delivery is not polled
                minute = silentMinutes;
                await round(outside(minute, 'green'));
                expect(asked, `${verdict}: not polled before ROTATION_SILENT_MS`).toEqual([]);

                // Past ROTATION_SILENT_MS from delivery at minute 2: polled and handed off only on delivered
                minute = 2 + silentMinutes;
                await round(outside(minute, 'green'));
                expect(asked, verdict).toEqual([['MESSAGE:1']]);
                expect(sends.map(message => message.to), verdict).toEqual(expectedTo);

                // Reloaded ledger passes validateLedger and sends no duplicate wake on the next pulse
                await round.stop();
                round = wire();
                minute = 3 + silentMinutes;
                await round(outside(minute, 'green'));
                expect(sends.map(message => message.to), `${verdict}: no loop after reload`).toEqual(expectedTo);
                await round.stop()
            } finally { fs.rmSync(directory, {recursive: true, force: true}) }
        }
    });

    test('deliveriesOf polls ownerless rotation slots without polling younger holder slots, named-holder escalations, or content-handed-back outside repair slots', async () => {
        const
            GPT           = '@neo-gpt',
            GEMINI        = '@neo-gemini',
            silentMinutes = ROTATION_SILENT_MS / 60000,
            store         = memoryStore(),
            asked         = [],
            sends         = [];
        let   minute = 0;
        const round  = createOpenWorkWakeRound({
            store, gateOf: openGate, now: () => at(minute), rotationSeats: [SEAT, GPT, GEMINI], log: {},
            admitWake   : async message => ({messageId: `MESSAGE:${sends.push(message)}`}),
            readDelivery: async messageIds => {
                asked.push(messageIds);
                return {messages: Object.fromEntries(messageIds.map(id => [id, {state: 'delivered', at: iso(id === 'MESSAGE:1' ? 2 : 243)}]))}
            }
        });

        const rowsAt = (m, {holderCi = 'pending', outsideCi = 'pending', content = false} = {}) => ({
            observedAt: iso(m), coverage: 'complete', transitions: [], pulses: [{at: iso(-1500)}, {at: iso(m)}],
            snapshot  : {closed: {}, complete: true, rows: {
                'acme/app#7': {
                    key      : 'acme/app#7', repo: 'acme/app', number: 7, head: HEAD, owner: {kind: 'seat', seat: SEAT},
                    ci       : holderCi, verdict: null, mergeable: 'MERGEABLE', draft: false,
                    requested: holderCi === 'green' ? [GPT] : [], reviews: [], opinions: [], partial: false, observedAt: iso(m)
                },
                'acme/app#8': {
                    key                   : 'acme/app#8', repo: 'acme/app', number: 8, head: HEAD,
                    owner                 : {kind: 'outside', seat: null, login: 'contributor'}, bot: false, authorAssociation: 'CONTRIBUTOR',
                    outsideRepair         : outsideRepair(),
                    ci                    : outsideCi, verdict: null, mergeable: 'MERGEABLE', draft: false,
                    requested             : [], reviews: [{reviewer: '@neo-opus-grace', state: 'COMMENTED', onHead: true, bot: false}],
                    opinions              : [], partial: false, observedAt: iso(m),
                    ciRepairEvidence      : {head: HEAD, key: EVIDENCE, failedChecks: ['unit']},
                    ciRepairClassification: content
                        ? {head: HEAD, evidenceKey: EVIDENCE, kind: 'content', maintainer: '@neo-opus-grace',
                            receiptUrl: 'https://github.com/acme/app/pull/8#issuecomment-101'}
                        : null
                },
                'acme/app#9': {
                    key      : 'acme/app#9', repo: 'acme/app', number: 9, head: HEAD,
                    owner    : {kind: 'outside', seat: null, login: 'contributor'},
                    outsideRepair: outsideRepair(),
                    ci       : outsideCi === 'red' ? 'green' : 'pending', verdict: null, mergeable: 'MERGEABLE', draft: false,
                    requested: [], reviews: [], opinions: [], partial: false, observedAt: iso(m)
                }
            }}
        });

        await round(rowsAt(0)); minute = 1;
        await round(rowsAt(1, {holderCi: 'green', outsideCi: 'red'}));
        expect(sends.map(({number, kind}) => ({number, kind}))).toEqual([
            {number: 7, kind: 'review'},
            {number: 8, kind: 'repair-ci'},
            {number: 9, kind: 'triage-outside'}
        ]);

        // Classify row 8 as content handback before ROTATION_SILENT_MS
        minute = 5;
        await round(rowsAt(5, {holderCi: 'green', outsideCi: 'red', content: true}));

        // At ROTATION_SILENT_MS + 1: only ownerless active rotation slot (row 9) is polled — not young holder (row 7) or content-handed-back (row 8)
        minute = 1 + silentMinutes + 1;
        await round(rowsAt(minute, {holderCi: 'green', outsideCi: 'red', content: true}));
        expect(asked).toEqual([['MESSAGE:3']]);

        // Advance to 4h past review delivery (minute 242): row 7 escalates to holder-silent (MESSAGE:4)
        asked.length = 0;
        minute = 242;
        await round(rowsAt(minute, {holderCi: 'green', outsideCi: 'red', content: true}));
        expect(sends.filter(message => message.number === 7 && message.kind === 'holder-silent')).toHaveLength(1);

        // Advance 31m past holder-silent delivery (minute 274): named-holder escalation MESSAGE:4 is NEVER polled and sends zero second escalation
        asked.length = 0;
        minute = 243 + silentMinutes + 1;
        await round(rowsAt(minute, {holderCi: 'green', outsideCi: 'red', content: true}));
        expect(asked.flat()).not.toContain('MESSAGE:4');
        expect(sends.filter(message => message.number === 7 && message.kind === 'holder-silent')).toHaveLength(1);
        await round.stop()
    });
});

test.describe('wireFleetOpenWorkWakes — persisted rotation respond-comment slots', () => {
    test('persisted rotation respond-comment slots pass validateLedger across restarts and open fresh episodes after replies', async () => {
        const
            GPT       = '@neo-gpt',
            directory = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-open-work-respond-')),
            sends     = [],
            said      = (m, by = 'login:contributor', member = false) => ({at: iso(m), by, member}),
            outside   = (m, turns) => ({
                observedAt: iso(m), coverage: 'complete', transitions: [], pulses: [{at: iso(-1500)}, {at: iso(m)}],
                snapshot  : {closed: {}, complete: true, rows: {
                    'acme/app#7': {
                        key      : 'acme/app#7', repo: 'acme/app', number: 7, head: HEAD,
                        owner    : {kind: 'outside', seat: null, login: 'contributor'},
                        outsideRepair: outsideRepair(),
                        ci       : 'red', runApproval: 'action_required', verdict: null, mergeable: 'MERGEABLE', draft: false,
                        requested: [], reviews: [], opinions: [], turns, partial: false, observedAt: iso(m)
                    }
                }}
            });
        let minute = 0;

        try {
            const wire = () => wireFleetOpenWorkWakes({
                registry     : {getDataDir: () => directory},
                rotationSeats: [SEAT, GPT], gateOf: openGate, now: () => at(minute),
                admitWake    : async message => ({messageId: `MESSAGE:${sends.push(message)}`}),
                log          : {}
            });

            let round = wire();
            await round(outside(0, []));
            minute = 1;
            await round(outside(1, [said(1)]));

            const firstReplies = sends.filter(message => message.kind === 'respond-comment');
            expect(firstReplies).toHaveLength(1);
            expect(firstReplies[0]).toMatchObject({kind: 'respond-comment', episode: iso(1)});

            const persisted = JSON.parse(fs.readFileSync(path.join(directory, 'open-work-wakes.json'), 'utf8'));
            const slotKey   = JSON.stringify(['acme/app', 7, HEAD, 'rotation', 'respond-comment']);
            expect(persisted.holding[slotKey]).toMatchObject({
                status   : 'admitted',
                messageId: expect.stringMatching(/^MESSAGE:/),
                wake     : {role: 'rotation', kind: 'respond-comment', episode: iso(1)}
            });

            // Restart from persisted ledger: validateLedger accepts the rotation respond-comment slot and sends no duplicate
            await round.stop();
            round = wire();
            minute = 2;
            await round(outside(2, [said(1)]));
            expect(sends.filter(message => message.kind === 'respond-comment')).toHaveLength(1);

            // Non-seat member replies, then contributor posts again: new episode wakes cleanly
            minute = 3;
            await round(outside(3, [said(1), said(3, 'login:tobiu', true)]));
            minute = 4;
            await round(outside(4, [said(1), said(3, 'login:tobiu', true), said(4)]));
            expect(sends.filter(message => message.kind === 'respond-comment').map(message => message.episode)).toEqual([iso(1), iso(4)]);
            await round.stop()
        } finally { fs.rmSync(directory, {recursive: true, force: true}) }
    });

    test('wired wake round reads families when outsideRepair.repairSeats is non-empty and blocks repairing-seat approval (#1765)', async () => {
        const
            GPT          = '@neo-gpt',
            offset       = createHash('sha256').update(JSON.stringify(['acme/app', 7, HEAD, 'review'])).digest().readUInt32BE(0) % 2,
            roster       = offset === 0 ? [SEAT, GPT] : [GPT, SEAT],
            approval     = {reviewer: SEAT, reviewerId: '201', state: 'APPROVED', onHead: true},
            repairedRow  = (minute, ci, withApproval = true) => {
                const value = state(minute, ci);
                Object.assign(value.snapshot.rows['acme/app#7'], {
                    owner        : {kind: 'outside', seat: null, login: 'contributor'},
                    outsideRepair: completeOutsideRepair(HEAD, {repairSeats: [SEAT], repairAuthorIds: ['201']}),
                    reviews      : withApproval ? [approval] : [],
                    opinions     : withApproval ? [approval] : []
                });
                return value;
            },
            sends        = [];
        let   minute       = 0,
              familyReads  = 0;

        const round = createOpenWorkWakeRound({
            store        : memoryStore(),
            gateOf       : openGate,
            now          : () => at(minute),
            rotationSeats: roster,
            readFamilies : async () => { familyReads++; return {[SEAT]: 'claude', [GPT]: 'gpt'}; },
            admitWake    : async message => sends.push(message)
        });

        await round(repairedRow(0, 'pending', false));
        minute = 1;
        await round(repairedRow(1, 'green', true));
        expect(familyReads).toBe(1);
        expect(sends.map(({to, kind}) => ({to, kind}))).toEqual([{to: GPT, kind: 'review'}]);
    });

    test('wired wake round still refreshes families via needsOutsideFamilies and suppresses review wakes when seat families are unbound (#2245)', async () => {
        const
            GPT      = '@neo-gpt',
            roster   = [SEAT, GPT],
            approval = {reviewer: GPT, reviewerId: '202', state: 'APPROVED', onHead: true},
            disclosedRow = (minute, ci, withApproval = true) => {
                const value = state(minute, ci);
                Object.assign(value.snapshot.rows['acme/app#7'], {
                    owner            : {kind: 'outside', seat: null, login: 'contributor'},
                    disclosedFamilies: ['claude'],
                    outsideRepair    : outsideRepair(),
                    reviews          : withApproval ? [approval] : [],
                    opinions         : withApproval ? [approval] : []
                });
                return value;
            };

        const runWith = async readFamilies => {
            const sends = [];
            let minute = 0, familyReads = 0;
            const round = createOpenWorkWakeRound({
                store        : memoryStore(),
                gateOf       : openGate,
                now          : () => at(minute),
                rotationSeats: roster,
                readFamilies : async () => { familyReads++; return readFamilies(); },
                admitWake    : async message => sends.push(message)
            });
            await round(disclosedRow(0, 'pending', false));
            minute = 1;
            await round(disclosedRow(1, 'green', true));
            return {familyReads, sends};
        };

        // Unbound plane (families = {}): Pass 2 still refreshes families, emits zero spurious review wakes
        const unbound = await runWith(() => ({}));
        expect(unbound.familyReads).toBe(1);
        expect(unbound.sends).toEqual([]);

        // Healthy plane with same-lab approval: Pass 2 refreshes families and wakes the cross-family seat
        const sameLab = await runWith(() => ({[SEAT]: 'gpt', [GPT]: 'claude'}));
        expect(sameLab.familyReads).toBe(1);
        expect(sameLab.sends.map(({to, kind}) => ({to, kind}))).toEqual([{to: SEAT, kind: 'review'}]);

        // Healthy plane with cross-family approval: Pass 2 refreshes families and emits zero wakes
        const crossLab = await runWith(() => ({[SEAT]: 'claude', [GPT]: 'gpt'}));
        expect(crossLab.familyReads).toBe(1);
        expect(crossLab.sends).toEqual([]);
    });

    test('reviewLoadOf reads verbose who_is_online reviewLoad honestly and wireFleetOpenWorkWakes shares one presence RPC for WIP-first routing and no-eligible-seat persistence (#2576)', async () => {
        const
            DOROTHY   = '@neo-dot-dorothy',
            CLIO      = '@neo-fable-clio',
            directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-review-load-'));

        expect(reviewLoadOf(null)).toBeNull();
        expect(reviewLoadOf({})).toBeNull();
        expect(reviewLoadOf({
            axes  : {load: {capability: {signal: 'fleet-open-work'}}},
            agents: [{identity: SEAT, reviewLoad: {open: 1, returned: 0, loops: [{pr: 901}]}}]
        })).toBeNull();
        expect(reviewLoadOf({agents: [{identity: SEAT, reviewLoad: null}]})).toBeNull();
        expect(reviewLoadOf({agents: [{identity: SEAT, reviewLoad: {open: -1}}]})).toBeNull();
        expect(reviewLoadOf({agents: [
            {identity: SEAT,    reviewLoad: {open: 0, returned: 0, loops: []}},
            {identity: DOROTHY, reviewLoad: {open: 1, returned: 1, loops: [{pr: 901, returned: true}]}},
            {identity: CLIO,    reviewLoad: null}
        ]})).toEqual({
            [SEAT]   : {open: 0, returned: 0, loops: []},
            [DOROTHY]: {open: 1, returned: 1, loops: [{pr: 901, returned: true}]}
        });

        let minute = 0, presenceReads = 0, agents = [
            {identity: CLIO,    state: 'online',   family: 'claude', wake: {state: 'reachable'}, reviewLoad: {open: 0, returned: 0, loops: []}},
            {identity: DOROTHY, state: 'online',   family: 'gpt',    wake: {state: 'reachable'}, reviewLoad: {open: 1, returned: 0, loops: [{pr: 901}]}},
            {identity: SEAT,    state: 'dark',     family: 'claude', wake: {state: 'unknown'},   reviewLoad: {open: 0, returned: 0, loops: []}}
        ];
        const sends = [], outsidePr = (m, ci, disclosedFamilies = ['gpt']) => {
            const value = state(m, ci);
            Object.assign(value.snapshot.rows['acme/app#7'], {
                owner: {kind: 'outside', seat: null, login: 'contributor'},
                disclosedFamilies,
                outsideRepair: outsideRepair()
            });
            return value
        };

        try {
            const wire = () => wireFleetOpenWorkWakes({
                registry     : {getDataDir: () => directory},
                readPresence : async () => { presenceReads++; return {agents: structuredClone(agents)} },
                rotationSeats: [CLIO, DOROTHY, SEAT],
                gateOf       : openGate,
                now          : () => at(minute),
                admitWake    : async message => ({messageId: `MESSAGE:${sends.push(message)}`}),
                log          : {}
            });

            let round = wire();
            await round(outsidePr(0, 'pending'));

            // Pulse 1: Clio is Fable (reserved), Dorothy is same-lab GPT, Ada is inactive -> 0 wakes, pending slot persists
            minute = 1;
            await round(outsidePr(1, 'green', ['gpt']));
            expect(sends).toEqual([]);
            expect(presenceReads).toBe(1);

            // Restart from persisted ledger with pending '@rotation' slot: validateLedger accepts it cleanly
            await round.stop();
            round = wire();

            // Pulse 2 (after routes TTL): Ada becomes online & Dorothy has WIP 1 vs Ada WIP 0 on undisclosed PR -> picks Ada in 1 presence read
            agents[2].state = 'online';
            minute = 7;
            await round(outsidePr(7, 'green', []));
            expect(sends.map(({to, kind}) => ({to, kind}))).toEqual([{to: SEAT, kind: 'triage-outside'}]);
            expect(presenceReads).toBe(2);
            await round.stop()
        } finally { fs.rmSync(directory, {recursive: true, force: true}) }
    });

    test('real-Fleet-function integration: Dorothy is absent from who_is_online and pulses, receives ~2x relay exposure when active on GitHub, 0 on GPT PRs, and 0 when inactive on GitHub (RA-1)', async () => {
        const
            DOROTHY = '@neo-dot-dorothy',
            JULIA   = '@neo-gemini-julia',
            CLIO    = '@neo-fable-clio',
            // Realistic verbose who_is_online payload: ONLY plane-resident seats, NO Dorothy
            presence = {
                agents: [
                    {identity: SEAT,  state: 'online', family: 'claude', wake: {state: 'reachable'}, reviewLoad: {open: 0, returned: 0, loops: []}},
                    {identity: JULIA, state: 'online', family: 'gemini', wake: {state: 'reachable'}, reviewLoad: {open: 0, returned: 0, loops: []}},
                    {identity: CLIO,  state: 'online', family: 'claude', wake: {state: 'reachable'}, reviewLoad: {open: 0, returned: 0, loops: []}}
                ]
            },
            seatFamilies = familiesOf(presence),
            seatPresence = rotationPresenceOf(presence),
            undeliverable = undeliverableOf(presence),
            absentSeats  = absentOf(presence),
            seatReviewLoad = reviewLoadOf(presence),
            routeOf      = seat => undeliverable && Object.hasOwn(undeliverable, seat) ? 'unreachable' : 'unknown',
            pulseSeats   = [{seat: SEAT, benched: false}, {seat: JULIA, benched: false}, {seat: CLIO, benched: false}],
            activityRow  = {
                key: 'neomjs/neo#1', repo: 'neomjs/neo', number: 1, head: HEAD,
                owner: {kind: 'outside', seat: null, login: 'contributor'}, outsideRepair: outsideRepair(),
                ci: 'pending', verdict: null, mergeable: 'MERGEABLE', draft: true, bot: false, authorAssociation: 'CONTRIBUTOR',
                requested: [], reviews: [], opinions: [],
                turns: [{at: iso(0), by: 'login:neo-dot-dorothy', member: true}],
                partial: false, observedAt: iso(1)
            },
            buildState   = (number, {withDorothyActivity = true, disclosedFamilies = []} = {}) => {
                const prKey = `neomjs/neo#${number}`;
                const rows  = {
                    ...(withDorothyActivity ? {'neomjs/neo#1': activityRow} : {}),
                    [prKey]: {
                        key: prKey, repo: 'neomjs/neo', number, head: HEAD,
                        owner: {kind: 'outside', seat: null, login: 'contributor'}, outsideRepair: outsideRepair(),
                        disclosedFamilies, ci: 'green', verdict: null, mergeable: 'MERGEABLE', draft: false, bot: false,
                        authorAssociation: 'CONTRIBUTOR', requested: [], reviews: [], opinions: [],
                        partial: false, observedAt: iso(1)
                    }
                };
                return {
                    observedAt: iso(1), coverage: 'complete', transitions: [],
                    pulses    : [{at: iso(-1500)}, {at: iso(1), seats: pulseSeats}],
                    snapshot  : {closed: {}, complete: true, rows}
                }
            },
            baseLedger   = {pulse: iso(0), holding: {}, pendingMerges: {}, baselines: {}};

        // 1. Dorothy active on GitHub across 300 non-GPT community PRs (no rotationSeats passed; roster comes from pulses[-1].seats):
        //    Dorothy receives ~2x exposure vs Ada / Julia, ALWAYS via relay wakes addressed to plane-reachable seats, never Fable
        const counts = {[DOROTHY]: 0, [SEAT]: 0, [JULIA]: 0};
        let   sampleRelay = null;

        for (let number = 100; number < 400; number++) {
            const {wakes} = planOpenWorkWakes({
                state: buildState(number, {withDorothyActivity: true}),
                ledger: baseLedger,
                now: at(1),
                routeOf,
                absentSeats,
                seatPresence,
                seatFamilies,
                seatReviewLoad
            });
            expect(wakes).toHaveLength(1);
            const wake = wakes[0];
            expect([SEAT, JULIA]).toContain(wake.to);
            expect(wake.to).not.toBe(DOROTHY);
            expect(wake.to).not.toBe(CLIO);

            const validated = validateOpenWorkObservation({
                repo: wake.repo, number: wake.number, head: wake.head, kind: wake.kind,
                episode: wake.episode, to: wake.to,
                ...(wake.requestReviewer ? {requestReviewer: wake.requestReviewer} : {})
            });
            expect(validated.errors).toEqual([]);
            const composed = composeOpenWorkWake(validated.observation);

            if (wake.requestReviewer) {
                expect(wake.requestReviewer).toBe(DOROTHY);
                expect(composed.subject).toBe(`[open-work:triage-outside] neomjs/neo#${number}: request ${DOROTHY}'s review`);
                expect(composed.body).toContain(`Requested reviewer: ${DOROTHY}`);
                counts[DOROTHY]++;
                sampleRelay ??= number
            } else {
                counts[wake.to]++
            }
        }

        const peerAvg = (counts[SEAT] + counts[JULIA]) / 2;
        expect(counts[DOROTHY] + counts[SEAT] + counts[JULIA]).toBe(300);
        expect(counts[DOROTHY] / peerAvg).toBeGreaterThan(1.65);
        expect(counts[DOROTHY] / peerAvg).toBeLessThan(2.35);

        // Verify real wireFleetOpenWorkWakes persists and reloads the relay wake through validateLedger cleanly
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-work-wake-dorothy-relay-'));
        try {
            const sends = [];
            let   minute = 0;
            const wire = () => wireFleetOpenWorkWakes({
                registry    : {getDataDir: () => directory},
                readPresence: async () => structuredClone(presence),
                gateOf      : openGate,
                now         : () => at(minute),
                admitWake   : async observation => ({messageId: `MESSAGE:${sends.push(observation)}`}),
                log         : {}
            });
            let round = wire();
            const pendingState = buildState(sampleRelay, {withDorothyActivity: true});
            pendingState.observedAt = iso(0);
            pendingState.pulses = [{at: iso(-1500)}, {at: iso(0), seats: pulseSeats}];
            pendingState.snapshot.rows[`neomjs/neo#${sampleRelay}`].ci = 'pending';
            pendingState.snapshot.rows[`neomjs/neo#${sampleRelay}`].observedAt = iso(0);
            pendingState.snapshot.rows['neomjs/neo#1'].observedAt = iso(0);
            await round(pendingState);

            minute = 1;
            await round(buildState(sampleRelay, {withDorothyActivity: true}));
            expect(sends).toHaveLength(1);
            expect(sends[0]).toMatchObject({kind: 'triage-outside', requestReviewer: DOROTHY});
            expect([SEAT, JULIA]).toContain(sends[0].to);

            // Restart from persisted ledger: validateLedger accepts requestReviewer and sends no duplicate
            await round.stop();
            round = wire();
            minute = 2;
            const nextState = buildState(sampleRelay, {withDorothyActivity: true});
            nextState.observedAt = iso(2);
            nextState.pulses = [{at: iso(-1500)}, {at: iso(2), seats: pulseSeats}];
            nextState.snapshot.rows[`neomjs/neo#${sampleRelay}`].observedAt = iso(2);
            nextState.snapshot.rows['neomjs/neo#1'].observedAt = iso(2);
            await round(nextState);
            expect(sends).toHaveLength(1);
            await round.stop()
        } finally { fs.rmSync(directory, {recursive: true, force: true}) }

        // 2. GPT-disclosed outside PRs: Dorothy receives 0 selections (excluded by her 'gpt' family)
        let gptDorothyPicks = 0;
        for (let number = 500; number < 550; number++) {
            const {wakes} = planOpenWorkWakes({
                state: buildState(number, {withDorothyActivity: true, disclosedFamilies: ['gpt']}),
                ledger: baseLedger, now: at(1), routeOf, absentSeats, seatPresence, seatFamilies, seatReviewLoad
            });
            expect(wakes).toHaveLength(1);
            if (wakes[0].requestReviewer === DOROTHY || wakes[0].to === DOROTHY) gptDorothyPicks++
        }
        expect(gptDorothyPicks).toBe(0);

        // 3. No recent GitHub activity for Dorothy: Dorothy receives 0 selections (fail-closed GitHub availability)
        let inactiveDorothyPicks = 0;
        for (let number = 600; number < 650; number++) {
            const {wakes} = planOpenWorkWakes({
                state: buildState(number, {withDorothyActivity: false}),
                ledger: baseLedger, now: at(1), routeOf, absentSeats, seatPresence, seatFamilies, seatReviewLoad
            });
            expect(wakes).toHaveLength(1);
            if (wakes[0].requestReviewer === DOROTHY || wakes[0].to === DOROTHY) inactiveDorothyPicks++
        }
        expect(inactiveDorothyPicks).toBe(0)
    });

    test('validateLedger refuses malformed requestReviewer fields on persisted rotation wakes (#2576)', async () => {
        const validWake = {
            repo: 'acme/app', number: 7, pr: 'acme/app#7', head: HEAD, to: SEAT,
            role: 'rotation', kind: 'triage-outside', episode: iso(1),
            reason: 'an untouched outside contributor pull request has finished CI',
            requestReviewer: '@neo-dot-dorothy'
        };
        const slot = JSON.stringify(['acme/app', 7, HEAD, 'rotation', 'triage-outside']);
        const badWakes = [
            {...validWake, key: JSON.stringify(['acme/app', 7, HEAD, SEAT, 'triage-outside', iso(1)])}, // missing requestReviewer in key
            {...validWake, requestReviewer: SEAT, key: JSON.stringify(['acme/app', 7, HEAD, SEAT, 'triage-outside', iso(1), SEAT])},
            {...validWake, requestReviewer: 'neo-dot-dorothy', key: JSON.stringify(['acme/app', 7, HEAD, SEAT, 'triage-outside', iso(1), 'neo-dot-dorothy'])},
            {...validWake, kind: 'repair-ci', key: JSON.stringify(['acme/app', 7, HEAD, SEAT, 'repair-ci', iso(1), '@neo-dot-dorothy'])}
        ];

        for (const wake of badWakes) {
            const entrySlot = JSON.stringify([wake.repo, wake.number, wake.head, 'rotation', wake.kind]);
            const ledger    = {pulse: iso(1), holding: {[entrySlot]: {wake, status: 'admitted'}}, pendingMerges: {}, baselines: {}};
            await expect(createOpenWorkWakeRound({store: memoryStore(ledger), gateOf: openGate, now: () => at(2), admitWake: async () => {}, log: {}})(state(2, 'pending', {coverage: 'stale'})))
                .rejects.toThrow('Malformed open-work wake ledger')
        }
        expect(slot).toContain('triage-outside')
    });
});
