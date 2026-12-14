import {setup} from '../../../../setup.mjs'

const appName = 'FleetPresenceStateAdapterTest'

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
})

import {test, expect} from '@playwright/test'
import Neo            from 'neo.mjs/src/Neo.mjs'
import * as core      from 'neo.mjs/src/core/_export.mjs'

import {
    beaconFacetAtBound,
    beaconFreshAtBound,
    gradePresenceBand,
    identityDisplayOf,
    PRESENCE_BANDS,
    PRESENCE_BEACON_FACETS,
    PRESENCE_CAPABILITY_REASON_CODES,
    PRESENCE_SOURCE_LABEL,
    PRESENCE_STATES,
    participationOf,
    presenceIdentityForAgent,
    readFleetPresenceSnapshot,
    sleepOf
} from '../../../../../../ai/services/fleet/fleetPresenceStateAdapter.mjs'

const
    agents = [
        {id: 'neo-fable-clio', githubUsername: 'neo-fable-clio'},
        {id: 'neo-gpt',        githubUsername: 'neo-gpt'}
    ],
    healthyPayload = {
        agents: [
            {
                identity: '@neo-fable-clio',
                state   : 'online',
                signals : {activityRecency: {lastActivityAt: '2026-08-09T11:00:00.000Z'}}
            },
            {
                identity: '@neo-gpt',
                state   : 'idle',
                signals : {}
            }
        ]
    }

/**
 * Self-test for the presence axis of the truth-preserving presence contract: the
 * plane's `who_is_online` band embryo joined per registered agent, the tier-degradation rule at
 * the producer boundary (no reader ⇒ absence of signal, never a verdict), and row-local honesty —
 * a seat missing from a healthy report degrades itself, never its siblings or the capability.
 */
test.describe('fleetPresenceStateAdapter — capability envelope (producer health)', () => {
    test('no reader is the honest degraded default — every row unknown, tier absent, never a verdict', async () => {
        const {capability, states} = await readFleetPresenceSnapshot({agents})

        expect(capability.source).toBe(PRESENCE_SOURCE_LABEL)
        expect(capability.state).toBe('degraded')
        expect(capability.confidence).toBe('none')
        expect(capability.reason).toContain('no presence truth source exists for this mode')

        expect(states).toHaveLength(2)

        for (const row of states) {
            expect(row.presence).toBe('unknown')
            expect(row.confidence).toBe('none')
            expect(row.reason).toContain('no presence truth source')
        }
    })

    test('a throwing reader degrades the envelope with the redacted cause; rows stay unknown', async () => {
        const {capability, states} = await readFleetPresenceSnapshot({
            agents,
            readPresence: () => { throw new Error('plane unreachable') }
        })

        expect(capability.state).toBe('degraded')
        expect(capability.confidence).toBe('none')
        expect(capability.reason).toBe('plane unreachable')
        expect(states.every(row => row.presence === 'unknown')).toBe(true)
    })

    test('a binding-classified read degrades WITH the typed reasonCode — and never an empty fleet', async () => {
        const {capability, states} = await readFleetPresenceSnapshot({
            agents,
            readPresence: () => {
                throw Object.assign(new Error('plane who_is_online failed: session lost and plane identity mismatch'), {
                    planeBlockerCode: 'viewer-binding-unavailable'
                })
            }
        })

        expect(capability.state).toBe('degraded')
        expect(capability.reasonCode).toBe('viewer-binding-unavailable')
        expect(PRESENCE_CAPABILITY_REASON_CODES).toContain(capability.reasonCode)

        // binding-unavailable is NEVER rendered as an empty/dark fleet: every roster row answers
        expect(states).toHaveLength(agents.length)
        expect(states.every(row => row.presence === 'unknown')).toBe(true)
    })

    test('an unclassified failure carries NO reasonCode — and an unrecognized stamp is dropped, never admitted', async () => {
        const plain = await readFleetPresenceSnapshot({
            agents,
            readPresence: () => { throw new Error('plane unreachable') }
        })

        expect(plain.capability.state).toBe('degraded')
        expect('reasonCode' in plain.capability).toBe(false)

        // the closed-set guard: an out-of-vocabulary stamp must not leak an open enum downstream
        const unrecognized = await readFleetPresenceSnapshot({
            agents,
            readPresence: () => {
                throw Object.assign(new Error('weird'), {planeBlockerCode: 'made-up-code'})
            }
        })

        expect('reasonCode' in unrecognized.capability).toBe(false)
    })

    test('a malformed answer (no agents array) is unreadable, never an empty fleet', async () => {
        const {capability, states} = await readFleetPresenceSnapshot({
            agents,
            readPresence: () => ({rows: []})
        })

        expect(capability.state).toBe('degraded')
        expect(capability.reason).toBe('presence answer unreadable')
        expect(states.every(row => row.presence === 'unknown')).toBe(true)
    })

    test('capturedAt is the envelope observation bound, serialized ISO', async () => {
        const {capability} = await readFleetPresenceSnapshot({
            agents,
            capturedAt: '2026-08-09T12:00:00.000Z'
        })

        expect(capability.capturedAt).toBe('2026-08-09T12:00:00.000Z')
    })

    test('when options.capturedAt is omitted, a valid payload.generatedAt becomes the single snapshot and beacon bound', async () => {
        const
            roster      = [{id: 'seat', githubUsername: 'seat'}],
            generatedAt = '2020-08-11T00:15:00.000Z',
            payload     = {
                generatedAt,
                agents: [{
                    identity: '@seat',
                    state   : 'online',
                    signals : {
                        turnPresence: {
                            fresh     : true,
                            freshUntil: '2020-08-11T00:30:00.000Z',
                            expiresAt : '2020-08-11T01:00:00.000Z'
                        }
                    }
                }]
            }

        const adopted = await readFleetPresenceSnapshot({
            agents      : roster,
            readPresence: () => payload
        })

        expect(adopted.capability.capturedAt).toBe(generatedAt)
        expect(adopted.states[0]).toMatchObject({presence: 'active-turn', beacon: 'fresh'})

        const overridden = await readFleetPresenceSnapshot({
            agents      : roster,
            readPresence: () => payload,
            capturedAt  : '2020-08-11T00:45:00.000Z'
        })

        expect(overridden.capability.capturedAt).toBe('2020-08-11T00:45:00.000Z')
        expect(overridden.states[0]).toMatchObject({presence: 'fresh', beacon: 'stale'})

        const invalidBefore = Date.now(),
              invalid       = await readFleetPresenceSnapshot({
                  agents      : roster,
                  readPresence: () => ({generatedAt: 'not-a-timestamp', agents: []})
              }),
              invalidAfter  = Date.now(),
              fallbackMs    = Date.parse(invalid.capability.capturedAt)

        expect(fallbackMs).toBeGreaterThanOrEqual(invalidBefore)
        expect(fallbackMs).toBeLessThanOrEqual(invalidAfter)
    })
})

test.describe('fleetPresenceStateAdapter — healthy report (band join)', () => {
    test('bands + recency join per agent through the default @githubUsername identity — emitted GRADED', async () => {
        const {capability, states} = await readFleetPresenceSnapshot({
            agents,
            readPresence: () => healthyPayload
        })

        expect(capability.state).toBe('wired')
        expect(capability.confidence).toBe('observed')
        expect(capability.reason).toBeNull()

        // the emitted vocabulary is the GRADE: online-without-a-fresh-beacon reads `fresh`
        // (recent durable activity), the plane's idle window reads `recent`
        expect(states[0]).toEqual({
            agentId : 'neo-fable-clio',
            presence: 'fresh',
            // the row carried no turnPresence: the grade folds that in, the facet keeps it
            beacon    : 'absent',
            lastSeenAt: '2026-08-09T11:00:00.000Z',
            confidence: 'observed',
            source    : PRESENCE_SOURCE_LABEL,
            identityDisplay  : {family: null, displayName: null},
            // a returned row that names no participation status is an unread seat, never a seat without a node
            participation    : null,
            participationRead: {state: 'unread', reason: 'the presence row names no participation status'},
            sleep            : null
        })
        expect(states[1].presence).toBe('recent')
        expect(states[1].lastSeenAt).toBeNull()
    })

    test('stale-validation provenance survives the presence join while fresh rows stay byte-compatible', async () => {
        const since    = Date.parse('2026-08-09T10:55:00.000Z'),
              {states} = await readFleetPresenceSnapshot({
                  agents,
                  readPresence: () => ({agents: [{
                      identity       : '@neo-fable-clio',
                      state          : 'online',
                      validationState: 'stale-validated',
                      since,
                      signals        : {activityRecency: {lastActivityAt: '2026-08-09T11:00:00.000Z'}}
                  }, {
                      identity: '@neo-gpt',
                      state   : 'idle',
                      signals : {}
                  }]})
              })

        expect(states[0]).toMatchObject({
            agentId        : 'neo-fable-clio',
            presence       : 'fresh',
            validationState: 'stale-validated',
            since
        })
        expect(states[1]).toEqual({
            agentId          : 'neo-gpt',
            presence         : 'recent',
            beacon           : 'absent',
            lastSeenAt       : null,
            confidence       : 'observed',
            source           : PRESENCE_SOURCE_LABEL,
            identityDisplay  : {family: null, displayName: null},
            participation    : null,
            participationRead: {state: 'unread', reason: 'the presence row names no participation status'},
            sleep            : null
        })
    })

    test('the flap falsifier: a FRESH beacon grades active-turn regardless of add_memory staleness; membership facts never grade', async () => {
        const {states} = await readFleetPresenceSnapshot({
            agents: [
                {id: 'mid-turn',  githubUsername: 'mid-turn'},
                {id: 'long-turn', githubUsername: 'long-turn'},
                {id: 'benched',   githubUsername: 'benched'}
            ],
            // the bound is pinned BEFORE the vouched freshUntil — the beacon is fresh AT THIS
            // SNAPSHOT, deterministically (never an implicit wall-clock `new Date()`)
            capturedAt  : '2026-08-11T00:00:00.000Z',
            readPresence: () => ({agents: [
                // fresh beacon + fresh activity: mid-turn RIGHT NOW
                {identity: '@mid-turn', state: 'online', signals: {turnPresence: {fresh: true, freshUntil: '2026-08-11T00:30:00.000Z'}}},
                // the 70-minute-turn specimen: add_memory stale (plane says idle) but the beacon
                // is fresh — the grade is active-turn, never a flap to recent/dark
                {identity: '@long-turn', state: 'idle', signals: {turnPresence: {fresh: true, freshUntil: '2026-08-11T00:30:00.000Z'}}},
                // a fresh beacon must not rescue a membership fact
                {identity: '@benched', state: 'benched', signals: {turnPresence: {fresh: true}}}
            ]})
        })

        expect(states.map(row => row.presence)).toEqual(['active-turn', 'active-turn', 'benched'])
    })

    test('gradePresenceBand is pure and total: the full grade matrix, malformed signals never fabricate', () => {
        // the grade matrix over the plane vocabulary × beacon freshness
        expect(gradePresenceBand({state: 'online', beaconFresh: true})).toBe('active-turn')
        expect(gradePresenceBand({state: 'idle',   beaconFresh: true})).toBe('active-turn')
        expect(gradePresenceBand({state: 'dark',   beaconFresh: true})).toBe('active-turn')
        expect(gradePresenceBand({state: 'online'})).toBe('fresh')
        expect(gradePresenceBand({state: 'idle'})).toBe('recent')
        expect(gradePresenceBand({state: 'dark'})).toBe('dark')

        // membership facts pass through untouched, beacon or not
        expect(gradePresenceBand({state: 'benched',        beaconFresh: true})).toBe('benched')
        expect(gradePresenceBand({state: 'neverConnected', beaconFresh: true})).toBe('neverConnected')

        // total on odd input: pass-through, never a fabricated grade; absent signal = not fresh
        expect(gradePresenceBand({state: 'unknown'})).toBe('unknown')
        expect(gradePresenceBand({})).toBe(undefined)
        expect(gradePresenceBand()).toBe(undefined)

        // every graded output the adapter can emit is in the declared band vocabulary
        for (const state of PRESENCE_STATES) {
            expect(PRESENCE_BANDS).toContain(gradePresenceBand({state, beaconFresh: true}))
            expect(PRESENCE_BANDS).toContain(gradePresenceBand({state, beaconFresh: false}))
        }
    })

    test('a seat absent from a HEALTHY report is row-local unknown — capability stays wired/observed', async () => {
        const {capability, states} = await readFleetPresenceSnapshot({
            agents      : [...agents, {id: 'neo-kimi-iris', githubUsername: 'neo-kimi-iris'}],
            readPresence: () => healthyPayload
        })

        expect(capability.state).toBe('wired')
        expect(capability.confidence).toBe('observed')

        const absent = states.find(row => row.agentId === 'neo-kimi-iris')

        expect(absent.presence).toBe('unknown')
        expect(absent.reason).toBe('seat absent from the presence report')

        // Siblings keep their own truth — row-local honesty never spreads.
        expect(states.find(row => row.agentId === 'neo-fable-clio').presence).toBe('fresh')
    })

    test('an out-of-vocabulary band is skipped, not admitted — the seat answers unknown, the enum stays closed', async () => {
        const {capability, states} = await readFleetPresenceSnapshot({
            agents      : [{id: 'neo-fable-clio', githubUsername: 'neo-fable-clio'}],
            readPresence: () => ({agents: [{identity: '@neo-fable-clio', state: 'levitating'}]})
        })

        expect(capability.state).toBe('wired')
        expect(states[0].presence).toBe('unknown')
        expect(states[0].reason).toBe('seat absent from the presence report')
        expect(PRESENCE_STATES).not.toContain('levitating')
    })

    test('every admitted plane verdict emits its GRADE — the closed input set maps onto the closed band set', async () => {
        const
            roster   = PRESENCE_STATES.map((state, index) => ({id: `agent-${index}`, githubUsername: `agent-${index}`})),
            payload  = {agents: PRESENCE_STATES.map((state, index) => ({identity: `@agent-${index}`, state}))},
            {states} = await readFleetPresenceSnapshot({agents: roster, readPresence: () => payload})

        // beaconless grading: online→fresh, idle→recent, the rest verbatim — and every emission
        // is in the declared band vocabulary
        expect(states.map(row => row.presence)).toEqual(['fresh', 'recent', 'dark', 'benched', 'neverConnected'])
        states.forEach(row => expect(PRESENCE_BANDS).toContain(row.presence))
    })

    test('the default join accepts the registry\'s FULL production spelling domain — a persisted leading @ never fabricates absence', async () => {
        // defineAgent stores githubUsername unchanged (truthiness is its only requirement), so a
        // persisted '@neo-gpt' is an ACCEPTED production spelling of the same seat as 'neo-gpt'.
        const {capability, states} = await readFleetPresenceSnapshot({
            agents: [
                {id: 'prefixed', githubUsername: '@neo-gpt'},
                {id: 'bare',     githubUsername: 'neo-fable-clio'}
            ],
            readPresence: () => ({agents: [
                {identity: '@neo-gpt',        state: 'online'},
                {identity: '@neo-fable-clio', state: 'idle'}
            ]})
        })

        expect(capability.state).toBe('wired')
        // graded emission: beaconless online → fresh, idle → recent
        expect(states.find(row => row.agentId === 'prefixed').presence).toBe('fresh')
        expect(states.find(row => row.agentId === 'bare').presence).toBe('recent')

        // the canonicalizer itself: one prefix, degenerate stacking stripped, id fallback covered
        expect(presenceIdentityForAgent({githubUsername: '@neo-gpt'})).toBe('@neo-gpt')
        expect(presenceIdentityForAgent({githubUsername: '@@weird'})).toBe('@weird')
        expect(presenceIdentityForAgent({id: '@already'})).toBe('@already')
    })

    test('two registry instances sharing one identity both receive the band — the intentional cardinality', async () => {
        const {states} = await readFleetPresenceSnapshot({
            agents: [
                {id: 'seat-a', githubUsername: 'neo-gpt'},
                {id: 'seat-b', githubUsername: 'neo-gpt'}
            ],
            readPresence: () => ({agents: [{identity: '@neo-gpt', state: 'online'}]})
        })

        expect(states.map(row => row.presence)).toEqual(['fresh', 'fresh'])
    })

    test('a custom presenceIdentityFor overrides the identity join', async () => {
        const {states} = await readFleetPresenceSnapshot({
            agents             : [{id: 'clio-registry-id'}],
            readPresence       : () => ({agents: [{identity: 'IDENTITY:custom', state: 'online'}]}),
            presenceIdentityFor: () => 'IDENTITY:custom'
        })

        expect(states[0].presence).toBe('fresh')
    })

    test('agents without an id are skipped — the sibling adapters\' one-agent-set rule', async () => {
        const {states} = await readFleetPresenceSnapshot({
            agents      : [{githubUsername: 'ghost'}, {id: 'real', githubUsername: 'real'}],
            readPresence: () => ({agents: []})
        })

        expect(states).toHaveLength(1)
        expect(states[0].agentId).toBe('real')
    })
})

test.describe('fleetPresenceStateAdapter — beacon horizons (the vouched-bound derivation)', () => {
    test('beaconFreshAtBound is pure and total: horizons govern at the bound; the boolean is only the degraded-tier fallback', () => {
        const boundAt = Date.parse('2026-08-11T00:00:00.000Z')

        // no observation → never fresh
        expect(beaconFreshAtBound({})).toBe(false)
        expect(beaconFreshAtBound({turnPresence: null, boundAt})).toBe(false)

        // a vouched horizon governs — in BOTH directions, whatever the producer boolean claims
        expect(beaconFreshAtBound({turnPresence: {fresh: false, freshUntil: '2026-08-11T00:30:00.000Z'}, boundAt})).toBe(true)
        expect(beaconFreshAtBound({turnPresence: {fresh: true,  freshUntil: '2026-08-10T23:59:00.000Z'}, boundAt})).toBe(false)

        // an expired observation vouches nothing, whatever its horizons or boolean claim
        expect(beaconFreshAtBound({turnPresence: {fresh: true, freshUntil: '2026-08-11T00:30:00.000Z', expiresAt: '2026-08-11T00:00:00.000Z'}, boundAt})).toBe(false)

        // the veto also beats the DEGRADED-tier boolean fallback: absent or malformed freshUntil
        // must not smuggle a fresh:true past a validly expired observation (the reviewer's
        // exact-head falsifier pair)
        expect(beaconFreshAtBound({turnPresence: {fresh: true, expiresAt: '2026-08-10T23:00:00.000Z'}, boundAt})).toBe(false)
        expect(beaconFreshAtBound({turnPresence: {fresh: true, expiresAt: '2026-08-10T23:00:00.000Z', freshUntil: 'not-a-date'}, boundAt})).toBe(false)

        // horizon tier absent or unparseable → the vouched boolean is the only signal
        // (tier degradation: no refinement, never a fabricated verdict)
        expect(beaconFreshAtBound({turnPresence: {fresh: true},  boundAt})).toBe(true)
        expect(beaconFreshAtBound({turnPresence: {fresh: false}, boundAt})).toBe(false)
        expect(beaconFreshAtBound({turnPresence: {fresh: true, freshUntil: 'not-a-date'}, boundAt})).toBe(true)

        // no usable bound → boolean fallback (never NaN comparisons)
        expect(beaconFreshAtBound({turnPresence: {fresh: true, freshUntil: '2026-08-10T00:00:00.000Z'}})).toBe(true)
    })

    test('the skew falsifier: ONE payload, two bounds — the grade derives from the vouched horizon, never the producer clock', async () => {
        const
            roster  = [{id: 'seat', githubUsername: 'seat'}],
            payload = {agents: [{
                identity: '@seat',
                state   : 'online',
                signals : {turnPresence: {fresh: true, freshUntil: '2026-08-11T00:30:00.000Z', expiresAt: '2026-08-11T01:00:00.000Z'}}
            }]}

        // bound BEFORE freshUntil: mid-turn right now
        const early = await readFleetPresenceSnapshot({agents: roster, readPresence: () => payload, capturedAt: '2026-08-11T00:15:00.000Z'})

        expect(early.states[0].presence).toBe('active-turn')

        // the SAME payload at a later bound: the producer boolean still claims fresh, the vouched
        // horizon says the turn ended — the grade follows the horizon down to the plane verdict
        const late = await readFleetPresenceSnapshot({agents: roster, readPresence: () => payload, capturedAt: '2026-08-11T00:45:00.000Z'})

        expect(late.states[0].presence).toBe('fresh')

        // past expiry the observation vouches nothing at all; the envelope bound is the same
        // instant the horizons were evaluated against — one clock value, declared
        const expired = await readFleetPresenceSnapshot({agents: roster, readPresence: () => payload, capturedAt: '2026-08-11T01:30:00.000Z'})

        expect(expired.states[0].presence).toBe('fresh')
        expect(expired.capability.capturedAt).toBe('2026-08-11T01:30:00.000Z')
    })
})

test.describe('fleetPresenceStateAdapter — the beacon facet (#318)', () => {
    const boundAt = '2026-08-11T00:15:00.000Z'

    test('beaconFacetAtBound is pure and total: absent without an observation, fresh exactly when the grade says fresh, stale otherwise — the expired veto included', () => {
        const bound = Date.parse(boundAt)

        expect(beaconFacetAtBound({})).toBe('absent')
        expect(beaconFacetAtBound({turnPresence: null, boundAt: bound})).toBe('absent')
        expect(beaconFacetAtBound({turnPresence: 'not-an-object', boundAt: bound})).toBe('absent')
        expect(beaconFacetAtBound({turnPresence: {fresh: true,  freshUntil: '2026-08-11T00:30:00.000Z'}, boundAt: bound})).toBe('fresh')
        expect(beaconFacetAtBound({turnPresence: {fresh: true,  freshUntil: '2026-08-10T23:59:00.000Z'}, boundAt: bound})).toBe('stale')
        expect(beaconFacetAtBound({turnPresence: {fresh: true,  freshUntil: '2026-08-11T00:30:00.000Z', expiresAt: '2026-08-11T00:00:00.000Z'}, boundAt: bound})).toBe('stale')
        expect(beaconFacetAtBound({turnPresence: {fresh: false}, boundAt: bound})).toBe('stale')
        expect(beaconFacetAtBound({turnPresence: {fresh: true},  boundAt: bound})).toBe('fresh')

        // the facet and the grade's boolean are ONE decision: every shape agrees
        for (const turnPresence of [null, {fresh: true}, {fresh: false}, {fresh: true, freshUntil: '2026-08-10T00:00:00.000Z'}, {fresh: true, expiresAt: '2026-08-10T00:00:00.000Z'}, {fresh: true, freshUntil: 'not-a-date'}]) {
            const facet = beaconFacetAtBound({turnPresence, boundAt: bound})

            expect(PRESENCE_BEACON_FACETS).toContain(facet)
            expect(facet === 'fresh').toBe(beaconFreshAtBound({turnPresence, boundAt: bound}))
        }
    })

    test('absent versus stale: two seats the band cannot tell apart — online with no beacon, online with a beacon past its horizon — carry different facets, and the bands stay what they were', async () => {
        const {states} = await readFleetPresenceSnapshot({
            agents      : [{id: 'no-hooks', githubUsername: 'no-hooks'}, {id: 'turn-over', githubUsername: 'turn-over'}, {id: 'mid-turn', githubUsername: 'mid-turn'}],
            readPresence: () => ({agents: [
                {identity: '@no-hooks',  state: 'online', signals: {activityRecency: {lastActivityAt: '2026-08-11T00:10:00.000Z'}}},
                {identity: '@turn-over', state: 'online', signals: {turnPresence: {fresh: true, freshUntil: '2026-08-10T23:59:00.000Z'}}},
                {identity: '@mid-turn',  state: 'online', signals: {turnPresence: {fresh: true, freshUntil: '2026-08-11T00:30:00.000Z'}}}
            ]}),
            capturedAt: boundAt
        })

        expect(states.map(row => [row.agentId, row.presence, row.beacon])).toEqual([
            ['no-hooks',  'fresh',       'absent'],
            ['turn-over', 'fresh',       'stale'],
            ['mid-turn',  'active-turn', 'fresh']
        ])
    })

    test('unobserved is the read-level fact: a failed read, no reader, and a seat the answered report carries no row for — never inferred from the band, never confused with absent', async () => {
        const throwing = await readFleetPresenceSnapshot({agents, readPresence: () => { throw new Error('plane down') }})

        expect(throwing.states.map(row => row.beacon)).toEqual(['unobserved', 'unobserved'])
        expect(throwing.states.map(row => row.presence)).toEqual(['unknown', 'unknown'])

        const noReader = await readFleetPresenceSnapshot({agents})

        expect(noReader.states.map(row => row.beacon)).toEqual(['unobserved', 'unobserved'])

        const {states} = await readFleetPresenceSnapshot({
            agents      : [...agents, {id: 'neo-kimi-iris', githubUsername: 'neo-kimi-iris'}],
            readPresence: () => healthyPayload
        })

        expect(states.find(row => row.agentId === 'neo-kimi-iris').beacon).toBe('unobserved')
        expect(states.find(row => row.agentId === 'neo-fable-clio').beacon, 'a reported row with no turnPresence is absent, never unobserved').toBe('absent')
        states.forEach(row => expect(PRESENCE_BEACON_FACETS).toContain(row.beacon))
    })

    test('the facet moves with the bound exactly as the grade does — one payload, three bounds', async () => {
        const
            roster  = [{id: 'seat', githubUsername: 'seat'}],
            payload = {agents: [{identity: '@seat', state: 'online', signals: {turnPresence: {fresh: true, freshUntil: '2026-08-11T00:30:00.000Z', expiresAt: '2026-08-11T01:00:00.000Z'}}}]},
            at      = capturedAt => readFleetPresenceSnapshot({agents: roster, readPresence: () => payload, capturedAt}).then(({states}) => [states[0].presence, states[0].beacon])

        expect(await at('2026-08-11T00:15:00.000Z')).toEqual(['active-turn', 'fresh'])
        expect(await at('2026-08-11T00:45:00.000Z')).toEqual(['fresh', 'stale'])
        expect(await at('2026-08-11T01:30:00.000Z')).toEqual(['fresh', 'stale'])
    })
})

test.describe('fleetPresenceStateAdapter — participation, the identity node\'s, never a local file (#874)', () => {
    const benchedRow = {
        identity: '@neo-gpt',
        state   : 'benched',
        reason  : "roster: participationStatus is 'operator_benched' (benched / unreachable)",
        signals : {participationStatus: 'operator_benched', statusReason: 'the flatrate ended', participationSince: '2026-10-01T00:00:00.000Z'}
    }

    test('participationOf reads the node\'s status, reason and date from the row\'s signals', () => {
        expect(participationOf(benchedRow)).toEqual({status: 'operator_benched', reason: 'the flatrate ended', since: '2026-10-01T00:00:00.000Z'});
        expect(participationOf({signals: {participationStatus: 'active', statusReason: null, participationSince: null}})).toEqual({status: 'active', reason: null, since: null});
        // the row's top-level status is the fallback; a non-string status is no status
        expect(participationOf({participationStatus: 'operator_benched'}).status).toBe('operator_benched');
        expect(participationOf({signals: {participationStatus: 7}}).status).toBeNull();
        expect(participationOf(null)).toEqual({status: null, reason: null, since: null})
    })

    test('a returned row keeps its participation when its band is out of vocabulary (Sophie, #882)', async () => {
        const {states} = await readFleetPresenceSnapshot({agents, readPresence: () => ({agents: [{...benchedRow, state: 'hibernating'}]})}),
              gpt      = states.find(row => row.agentId === 'neo-gpt')

        // the presence axis still refuses the band; the participation observation stands on its own
        expect(gpt).toMatchObject({presence: 'unknown', participation: {status: 'operator_benched'}, participationRead: {state: 'read'}})
    })

    test('a returned row that names no participation status is an unread seat, not a seat without a node (Sophie, #882)', async () => {
        const {states} = await readFleetPresenceSnapshot({agents, readPresence: () => ({agents: [{identity: '@neo-gpt', state: 'benched', reason: null, signals: {}}]})})

        expect(states.map(row => [row.agentId, row.participation, row.participationRead])).toEqual([
            ['neo-fable-clio', null, {state: 'read'}],
            ['neo-gpt', null, {state: 'unread', reason: 'the presence row names no participation status'}]
        ])
    })

    test('an answered report carries each seat\'s node participation, and a seat it holds no row for has none', async () => {
        const {states} = await readFleetPresenceSnapshot({agents, readPresence: () => ({agents: [benchedRow]})})

        expect(states.map(row => [row.agentId, row.participation, row.participationRead])).toEqual([
            ['neo-fable-clio', null, {state: 'read'}],
            ['neo-gpt', {status: 'operator_benched', reason: 'the flatrate ended', since: '2026-10-01T00:00:00.000Z'}, {state: 'read'}]
        ])
    })

    test('a report that never answered leaves every seat\'s participation unread, with the reason, never a seat without a node', async () => {
        const
            noReader = await readFleetPresenceSnapshot({agents}),
            throwing = await readFleetPresenceSnapshot({agents, readPresence: () => { throw new Error('plane unreachable') }})

        for (const {states} of [noReader, throwing]) {
            expect(states.every(row => row.participation === null && row.participationRead.state === 'unread')).toBe(true)
        }

        expect(throwing.states[0].participationRead.reason).toContain('plane unreachable')
    })
})

test.describe('fleetPresenceStateAdapter — plane identity display projection', () => {
    test('identityDisplayOf extracts trimmed family and displayName while ignoring raw @identity fallback', () => {
        expect(identityDisplayOf({identity: '@acme-alpha', name: 'Alpha', family: 'claude'})).toEqual({
            family     : 'claude',
            displayName: 'Alpha'
        })
        expect(identityDisplayOf({identity: '@acme-alpha', name: '  @acme-alpha ', family: '  gemini  '})).toEqual({
            family     : 'gemini',
            displayName: null
        })
        expect(identityDisplayOf({identity: '@acme-alpha', name: '   ', family: ''})).toEqual({
            family     : null,
            displayName: null
        })
        expect(identityDisplayOf(null)).toEqual({family: null, displayName: null})
    })

    test('readFleetPresenceSnapshot attaches identityDisplay per seat and returns null for absent seats or unread presence', async () => {
        const roster = [
            {id: 'alpha',  githubUsername: 'acme-alpha'},
            {id: 'beta',   githubUsername: 'acme-beta'},
            {id: 'absent', githubUsername: 'acme-absent'}
        ]

        const answered = await readFleetPresenceSnapshot({
            agents      : roster,
            readPresence: () => ({agents: [
                {identity: '@acme-alpha', state: 'online', name: 'Alpha', family: 'claude'},
                {identity: '@acme-beta',  state: 'hibernating', name: '@acme-beta', family: 'gpt'}
            ]})
        })

        expect(answered.states.map(row => [row.agentId, row.identityDisplay])).toEqual([
            ['alpha',  {family: 'claude', displayName: 'Alpha'}],
            ['beta',   {family: 'gpt',    displayName: null}],
            ['absent', null]
        ])

        const unread = await readFleetPresenceSnapshot({agents: roster})

        expect(unread.states.every(row => row.identityDisplay === null)).toBe(true)
    })
})

test.describe('fleetPresenceStateAdapter — per-seat sleep projection (#2433)', () => {
    test('sleepOf normalizes structured verbose rows, redacts reason, and falls back to legacy payload.asleep map', () => {
        expect(sleepOf({
            identity: '@neo-opus-ada',
            sleep   : {
                wakeAt   : '2026-12-14T08:00:00.000Z',
                wakeEarly: false,
                since    : '2026-12-14T02:00:00.000Z',
                reason   : 'budget conservation with ghp_123456789012345678901234567890123456',
                source   : 'seat_sleep'
            }
        }, null, '@neo-opus-ada')).toEqual({
            wakeAt   : '2026-12-14T08:00:00.000Z',
            wakeEarly: false,
            since    : '2026-12-14T02:00:00.000Z',
            reason   : 'budget conservation with [redacted-token]',
            source   : 'seat_sleep'
        })

        expect(sleepOf(null, {'@neo-opus-grace': '2026-12-14T09:00:00.000Z'}, '@neo-opus-grace')).toEqual({
            wakeAt   : '2026-12-14T09:00:00.000Z',
            wakeEarly: null,
            since    : null,
            reason   : null,
            source   : null
        })

        expect(sleepOf(null, {'@neo-opus-grace': 'operator'}, '@neo-opus-grace')).toEqual({
            wakeAt   : 'operator',
            wakeEarly: false,
            since    : null,
            reason   : null,
            source   : null
        })

        expect(sleepOf({sleep: {wakeAt: 'not-a-date'}}, {'@neo-opus-ada': 'also-bad'}, '@neo-opus-ada')).toBeNull()
    })

    test('readFleetPresenceSnapshot projects per-seat sleep across verbose rows, legacy asleep maps, and unread reports', async () => {
        const roster = [
            {id: 'ada',   githubUsername: 'neo-opus-ada'},
            {id: 'grace', githubUsername: 'neo-opus-grace'},
            {id: 'clio',  githubUsername: 'neo-fable-clio'}
        ]

        const answered = await readFleetPresenceSnapshot({
            agents      : roster,
            readPresence: () => ({
                asleep: {
                    '@neo-opus-ada'  : '2026-12-14T08:00:00.000Z',
                    '@neo-opus-grace': 'operator'
                },
                agents: [
                    {
                        identity: '@neo-opus-ada',
                        state   : 'dark',
                        sleep   : {
                            wakeAt   : '2026-12-14T08:00:00.000Z',
                            wakeEarly: false,
                            since    : '2026-12-14T01:00:00.000Z',
                            reason   : 'budget',
                            source   : 'seat_sleep'
                        }
                    },
                    {
                        identity: '@neo-fable-clio',
                        state   : 'online',
                        sleep   : null
                    }
                ]
            })
        })

        expect(answered.states.map(row => [row.agentId, row.sleep])).toEqual([
            ['ada', {
                wakeAt   : '2026-12-14T08:00:00.000Z',
                wakeEarly: false,
                since    : '2026-12-14T01:00:00.000Z',
                reason   : 'budget',
                source   : 'seat_sleep'
            }],
            ['grace', {
                wakeAt   : 'operator',
                wakeEarly: false,
                since    : null,
                reason   : null,
                source   : null
            }],
            ['clio', null]
        ])

        const unread = await readFleetPresenceSnapshot({agents: roster})

        expect(unread.states.every(row => row.sleep === null)).toBe(true)
    })
})
