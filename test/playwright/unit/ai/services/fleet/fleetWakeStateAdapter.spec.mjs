import {setup} from '../../../../setup.mjs'

const appName = 'FleetWakeStateAdapterTest'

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
    CODEX_HOOK_WAKE_REASONS,
    readActiveCodexHookBlock,
    readFleetWakeStateSnapshot,
    resolveAgentWakeState,
    resolveDaemonLiveness,
    WAKE_SOURCE_LABEL,
    WAKE_STATES
} from '../../../../../../ai/services/fleet/fleetWakeStateAdapter.mjs'
import {createFleetCockpitStatus} from '../../../../../../ai/services/fleet/fleetCockpitStatus.mjs'

const enoent = () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e }
const esrch  = () => { const e = new Error('ESRCH');  e.code = 'ESRCH';  throw e }
const eperm  = () => { const e = new Error('EPERM');  e.code = 'EPERM';  throw e }

/**
 * Self-test for the wake axis of the S2 telltale taxonomy: observation-only truth (subscription
 * intent × daemon PID-file liveness), the graduated four-state mapping, and the fail-honest rule —
 * every unreadable source degrades to `unknown` with a reason, never to a healthy default.
 */
test.describe('fleetWakeStateAdapter — daemon liveness (PID file + process probe)', () => {
    test('no configured PID path is honestly unknown, never a guessed off', () => {
        expect(resolveDaemonLiveness({})).toEqual({alive: 'unknown', reason: 'wake daemon PID file path not configured'})
    })

    test('a missing PID file is OBSERVED not-running (the exclusive-create contract)', () => {
        expect(resolveDaemonLiveness({pidFilePath: '/x/wake.pid', readFile: enoent})).toEqual({alive: false, reason: null})
    })

    test('a live, identity-verified process reads alive; EPERM still verifies identity', () => {
        const daemonCmd = () => 'node /repo/ai/daemons/wake/daemon.mjs'

        expect(resolveDaemonLiveness({pidFilePath: '/x/wake.pid', readFile: () => '4242\n', probeProcess: () => {}, readProcessCommand: daemonCmd}).alive).toBe(true)
        expect(resolveDaemonLiveness({pidFilePath: '/x/wake.pid', readFile: () => '4242', probeProcess: eperm, readProcessCommand: daemonCmd}).alive).toBe(true)
    })

    test('a stale PID file (ESRCH) is OBSERVED dead, with the staleness named', () => {
        expect(resolveDaemonLiveness({pidFilePath: '/x/wake.pid', readFile: () => '4242', probeProcess: esrch}))
            .toEqual({alive: false, reason: 'stale PID file: recorded process is gone'})
    })

    test('a responding PID is NOT the daemon until its command carries the launch marker — reuse reads observed-dead', () => {
        expect(resolveDaemonLiveness({
            pidFilePath       : '/x/wake.pid',
            readFile          : () => '4242',
            probeProcess      : () => {},
            readProcessCommand: () => '/usr/bin/some-unrelated-tool --serve'
        })).toEqual({alive: false, reason: 'PID reused by another process: recorded daemon is gone'})
    })

    test('an unreadable process identity degrades to unknown — a responding PID alone proves nothing', () => {
        expect(resolveDaemonLiveness({
            pidFilePath       : '/x/wake.pid',
            readFile          : () => '4242',
            probeProcess      : () => {},
            readProcessCommand: () => null
        })).toEqual({alive: 'unknown', reason: 'wake daemon process identity unreadable'})

        expect(resolveDaemonLiveness({
            pidFilePath       : '/x/wake.pid',
            readFile          : () => '4242',
            probeProcess      : () => {},
            readProcessCommand: () => { throw new Error('ps unavailable') }
        })).toEqual({alive: 'unknown', reason: 'ps unavailable'})
    })

    test('unreadable or malformed PID state degrades to unknown with the reason preserved', () => {
        expect(resolveDaemonLiveness({pidFilePath: '/x/wake.pid', readFile: () => { throw new Error('EACCES: denied') }}))
            .toEqual({alive: 'unknown', reason: 'EACCES: denied'})
        expect(resolveDaemonLiveness({pidFilePath: '/x/wake.pid', readFile: () => 'not-a-pid'}).alive).toBe('unknown')
    })
})

test.describe('fleetWakeStateAdapter — the graduated four-state mapping', () => {
    test('covers exactly the taxonomy', () => {
        expect(WAKE_STATES).toEqual(['on', 'off', 'suppressed', 'unknown'])
    })

    test('no subscription is observed off — regardless of daemon state', () => {
        expect(resolveAgentWakeState({subscriptionState: 'none', daemonAlive: true})).toBe('off')
        expect(resolveAgentWakeState({subscriptionState: 'none', daemonAlive: false})).toBe('off')
        expect(resolveAgentWakeState({subscriptionState: 'none', daemonAlive: 'unknown'})).toBe('off')
    })

    test('active subscription + live daemon is on; + dead daemon is suppressed (the blind-switch incident class)', () => {
        expect(resolveAgentWakeState({subscriptionState: 'active', daemonAlive: true})).toBe('on')
        expect(resolveAgentWakeState({subscriptionState: 'active', daemonAlive: false})).toBe('suppressed')
        expect(resolveAgentWakeState({
            subscriptionState   : 'active',
            daemonAlive         : true,
            deliveryFailureState: 'failed'
        })).toBe('suppressed')
        expect(resolveAgentWakeState({
            subscriptionState   : 'active',
            daemonAlive         : 'unknown',
            deliveryFailureState: 'failed'
        })).toBe('suppressed')
        expect(resolveAgentWakeState({
            subscriptionState   : 'active',
            daemonAlive         : false,
            deliveryFailureState: 'unknown'
        })).toBe('suppressed')
    })

    test('any unknown input axis makes the output unknown — no fabricated precision', () => {
        expect(resolveAgentWakeState({subscriptionState: 'unknown', daemonAlive: true})).toBe('unknown')
        expect(resolveAgentWakeState({subscriptionState: 'active', daemonAlive: 'unknown'})).toBe('unknown')
        expect(resolveAgentWakeState({subscriptionState: 'garbage', daemonAlive: true})).toBe('unknown')
    })
})

test.describe('fleetWakeStateAdapter — the fleet snapshot + capability envelope', () => {
    const agents    = [{id: 'grace'}, {id: 'vega'}, {id: 'euclid'}],
          daemonCmd = () => 'node /repo/ai/daemons/wake/daemon.mjs'

    test('both sources readable: wired/observed capability and per-agent taxonomy rows', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents,
            resolveSubscriptionState: agent => agent.id === 'vega' ? 'none' : 'active',
            pidFilePath             : '/x/wake.pid',
            readFile                : () => '4242',
            probeProcess            : () => {},
            readProcessCommand      : daemonCmd
        })

        expect(capability).toMatchObject({source: WAKE_SOURCE_LABEL, state: 'wired', confidence: 'observed', reason: null})
        expect(states).toEqual([
            {agentId: 'grace',  wake: 'on',  confidence: 'observed', source: WAKE_SOURCE_LABEL},
            {agentId: 'vega',   wake: 'off', confidence: 'observed', source: WAKE_SOURCE_LABEL},
            {agentId: 'euclid', wake: 'on',  confidence: 'observed', source: WAKE_SOURCE_LABEL}
        ])
    })

    test('dead daemon: subscribed agents read suppressed — exactly the hand-disabled incident', async () => {
        const {states} = await readFleetWakeStateSnapshot({
            agents,
            resolveSubscriptionState: () => 'active',
            pidFilePath             : '/x/wake.pid',
            readFile                : enoent
        })

        expect(states.map(row => row.wake)).toEqual(['suppressed', 'suppressed', 'suppressed'])
    })

    test('live daemon + terminal receipt is suppressed with an independent safe failure projection (#15677)', async () => {
        const failedAt             = '2026-07-29T12:34:56.000Z'
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents                          : [{id: 'grace', githubUsername: 'neo-opus-grace'}],
            listActiveSubscriptionIdentities: () => ['@neo-opus-grace'],
            pidFilePath                     : '/x/wake.pid',
            deliveryFailureFilePath         : '/x/wake-delivery-failures.json',
            readFile                        : () => '4242',
            readDeliveryFailureFile         : () => JSON.stringify({
                'WAKE_SUB:grace': {
                    agentIdentity : '@neo-opus-grace',
                    subscriptionId: 'WAKE_SUB:grace',
                    errorClass    : 'connection-refused',
                    failedAt
                }
            }),
            probeProcess      : () => {},
            readProcessCommand: daemonCmd
        })

        expect(capability).toMatchObject({state: 'wired', confidence: 'observed'})
        expect(states).toEqual([{
            agentId            : 'grace',
            wake               : 'suppressed',
            confidence         : 'observed',
            source             : WAKE_SOURCE_LABEL,
            reason             : 'terminal wake delivery failure: connection-refused',
            lastDeliveryFailure: {
                subscriptionId: 'WAKE_SUB:grace',
                errorClass    : 'connection-refused',
                failedAt
            }
        }])
    })

    test('malformed terminal-receipt source makes an active route unknown instead of fabricating on', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents                  : [{id: 'grace'}],
            resolveSubscriptionState: () => 'active',
            pidFilePath             : '/x/wake.pid',
            readFile                : () => '4242',
            readDeliveryFailureFile : () => '{broken',
            probeProcess            : () => {},
            readProcessCommand      : daemonCmd
        })

        expect(states[0]).toMatchObject({
            wake  : 'unknown',
            reason: 'malformed wake delivery failure receipt file'
        })
        expect(capability).toMatchObject({state: 'degraded', confidence: 'partial'})
        expect(capability.reason).toContain('malformed wake delivery failure receipt file')
    })

    test('unknown-on-unreachable: no subscription reader degrades every row honestly, with reasons', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents            : [{id: 'grace'}],
            pidFilePath       : '/x/wake.pid',
            readFile          : () => '4242',
            probeProcess      : () => {},
            readProcessCommand: daemonCmd
        })

        expect(capability).toMatchObject({state: 'degraded', confidence: 'partial'})
        expect(capability.reason).toContain('subscription read path unavailable')
        expect(states).toEqual([{
            agentId   : 'grace',
            wake      : 'unknown',
            confidence: 'none',
            source    : WAKE_SOURCE_LABEL,
            reason    : 'subscription read path unavailable'
        }])
    })

    test('a throwing subscription reader degrades the capability and carries the failure reason', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents                  : [{id: 'grace'}],
            resolveSubscriptionState: () => { throw new Error('graph offline') },
            pidFilePath             : '/x/wake.pid',
            readFile                : () => '4242',
            probeProcess            : () => {},
            readProcessCommand      : daemonCmd
        })

        expect(capability).toMatchObject({state: 'degraded', confidence: 'partial'})
        expect(states[0]).toMatchObject({wake: 'unknown', confidence: 'none', reason: 'graph offline'})
    })

    test('neither source readable: degraded/none — "we cannot see" is distinguishable from "the fleet is off"', async () => {
        const {capability} = await readFleetWakeStateSnapshot({agents})

        expect(capability).toMatchObject({state: 'degraded', confidence: 'none'})
        expect(capability.reason).toContain('PID file path not configured')
        expect(capability.reason).toContain('subscription read path unavailable')
    })

    test('rows without an agent id are skipped; empty rosters return an empty observed set', async () => {
        const {states} = await readFleetWakeStateSnapshot({
            agents                  : [{}, {id: 'grace'}],
            resolveSubscriptionState: () => 'none',
            pidFilePath             : '/x/wake.pid',
            readFile                : () => '4242',
            probeProcess            : () => {},
            readProcessCommand      : daemonCmd
        })

        expect(states.map(row => row.agentId)).toEqual(['grace'])
    })

    test('diagnostics are ROW-LOCAL: one throwing row names only itself; siblings keep their own truth', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents,
            resolveSubscriptionState: agent => {
                if (agent.id === 'vega') throw new Error('graph offline for vega')
                return agent.id === 'grace' ? 'active' : 'none'
            },
            pidFilePath       : '/x/wake.pid',
            readFile          : () => '4242',
            probeProcess      : () => {},
            readProcessCommand: daemonCmd
        })

        expect(states).toEqual([
            {agentId: 'grace',  wake: 'on',      confidence: 'observed', source: WAKE_SOURCE_LABEL},
            {agentId: 'vega',   wake: 'unknown', confidence: 'none',     source: WAKE_SOURCE_LABEL, reason: 'graph offline for vega'},
            {agentId: 'euclid', wake: 'off',     confidence: 'observed', source: WAKE_SOURCE_LABEL}
        ])
        expect(capability).toMatchObject({state: 'degraded', confidence: 'partial'})
        expect(capability.reason).toContain('failed for 1 agent(s)')
    })

    test('an out-of-contract reader value degrades the CAPABILITY — garbage cannot hide under wired/observed', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents                  : [{id: 'grace'}, {id: 'vega'}],
            resolveSubscriptionState: agent => agent.id === 'grace' ? 'garbage' : 'active',
            pidFilePath             : '/x/wake.pid',
            readFile                : () => '4242',
            probeProcess            : () => {},
            readProcessCommand      : daemonCmd
        })

        expect(states[0]).toMatchObject({wake: 'unknown', confidence: 'none', reason: 'truth source returned an out-of-contract value'})
        expect(states[1]).toMatchObject({wake: 'on', confidence: 'observed'})
        expect(capability).toMatchObject({state: 'degraded', confidence: 'partial'})
        expect(capability.reason).toContain('out-of-contract values for 1 agent(s)')
    })

    test('row reasons are REDACTED before any Body projection — a transport dump cannot leak a token', async () => {
        const {states} = await readFleetWakeStateSnapshot({
            agents                  : [{id: 'grace'}],
            resolveSubscriptionState: () => { throw new Error('fetch failed: token=glpat-SECRET-abc123 rejected') },
            pidFilePath             : '/x/wake.pid',
            readFile                : () => '4242',
            probeProcess            : () => {},
            readProcessCommand      : daemonCmd
        })

        expect(states[0].reason).not.toContain('glpat-SECRET-abc123')
        expect(states[0].reason).toContain('[redacted')
    })

    test('the bulk identity scan drives per-agent membership through the identity mapping — one scan, no fan-out', async () => {
        let scans = 0

        const {capability, states} = await readFleetWakeStateSnapshot({
            agents                          : [{id: 'grace', githubUsername: 'neo-opus-grace'}, {id: 'vega', githubUsername: 'neo-opus-vega'}],
            listActiveSubscriptionIdentities: () => { scans++; return ['@neo-opus-grace'] },
            pidFilePath                     : '/x/wake.pid',
            readFile                        : () => '4242',
            probeProcess                    : () => {},
            readProcessCommand              : daemonCmd
        })

        expect(scans).toBe(1)
        expect(states).toEqual([
            {agentId: 'grace', wake: 'on',  confidence: 'observed', source: WAKE_SOURCE_LABEL},
            {agentId: 'vega',  wake: 'off', confidence: 'observed', source: WAKE_SOURCE_LABEL}
        ])
        expect(capability).toMatchObject({state: 'wired', confidence: 'observed'})
    })

    test('a failing bulk scan degrades every row honestly — never a fabricated empty fleet', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents                          : [{id: 'grace'}],
            listActiveSubscriptionIdentities: () => { throw new Error('graph read surface unavailable') },
            pidFilePath                     : '/x/wake.pid',
            readFile                        : () => '4242',
            probeProcess                    : () => {},
            readProcessCommand              : daemonCmd
        })

        expect(states[0]).toMatchObject({wake: 'unknown', confidence: 'none', reason: 'graph read surface unavailable'})
        expect(capability).toMatchObject({state: 'degraded', confidence: 'partial'})
    })

    test('a failing bulk scan AND an unconfigured daemon report confidence none — a reader that only throws is not a source', async () => {
        // The sibling case above keeps `partial` honestly: its PID probe still observes liveness.
        // Strip that last source and NOTHING is observed, so the envelope must say so — the mere
        // existence of a (throw-only) reader function must not buy partial visibility.
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents                          : [{id: 'grace'}],
            listActiveSubscriptionIdentities: () => { throw new Error('graph read surface unavailable') }
        })

        expect(states[0]).toMatchObject({wake: 'unknown', confidence: 'none', reason: 'graph read surface unavailable'})
        expect(capability).toMatchObject({state: 'degraded', confidence: 'none'})
        expect(capability.reason).toContain('PID file path not configured')
    })

    test('every row state stays inside the closed four-state taxonomy, whatever the sources do', async () => {
        const {states} = await readFleetWakeStateSnapshot({
            agents                          : [{id: 'grace'}, {id: 'vega'}, {id: 'euclid'}],
            listActiveSubscriptionIdentities: () => { throw new Error('graph offline') }
        })

        for (const row of states) {
            expect(WAKE_STATES).toContain(row.wake)
        }
    })
})

/**
 * The injected delivery-axis resolvers: the plane-mode seam. A deployment whose delivery authority
 * is not a host daemon replaces the PID/receipt file sources with axis-level resolvers carrying the
 * same contracts — and the same inability to fabricate: throws and out-of-contract answers degrade
 * to unknown with the reason preserved, and precedence belongs to the injected authority.
 */
test.describe('fleetWakeStateAdapter — injected delivery-axis resolvers (the plane-mode seam)', () => {
    const agents = [{id: 'grace'}, {id: 'vega'}]

    test('injected axes replace the file sources entirely: on-rows with no PID path at all', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents,
            resolveSubscriptionState       : agent => agent.id === 'grace' ? 'active' : 'none',
            resolveDeliveryLiveness        : () => ({alive: true, reason: null}),
            resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()})
        })

        expect(capability).toMatchObject({state: 'wired', confidence: 'observed', reason: null})
        expect(states).toEqual([
            {agentId: 'grace', wake: 'on',  confidence: 'observed', source: WAKE_SOURCE_LABEL},
            {agentId: 'vega',  wake: 'off', confidence: 'observed', source: WAKE_SOURCE_LABEL}
        ])
    })

    test('an injected resolver WINS over configured file paths — the entrypoint named a different authority', async () => {
        const {states} = await readFleetWakeStateSnapshot({
            agents                  : [{id: 'grace'}],
            resolveSubscriptionState: () => 'active',
            // The file picture says LIVE daemon; the injected authority says delivery is down.
            pidFilePath                    : '/x/wake.pid',
            readFile                       : () => '4242',
            probeProcess                   : () => {},
            readProcessCommand             : () => 'node /repo/ai/daemons/wake/daemon.mjs',
            resolveDeliveryLiveness        : () => ({alive: false, reason: null}),
            resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()})
        })

        expect(states[0].wake).toBe('suppressed')
    })

    test('a throwing liveness resolver degrades to unknown with ITS reason — never a fabricated state', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents                         : [{id: 'grace'}],
            resolveSubscriptionState       : () => 'active',
            resolveDeliveryLiveness        : () => { throw new Error('plane vouching surface unreachable') },
            resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()})
        })

        expect(capability.state).toBe('degraded')
        expect(capability.reason).toContain('plane vouching surface unreachable')
        expect(states[0]).toMatchObject({wake: 'unknown', confidence: 'none'})
    })

    test('an out-of-contract liveness answer cannot smuggle a fifth state', async () => {
        const {states} = await readFleetWakeStateSnapshot({
            agents                         : [{id: 'grace'}],
            resolveSubscriptionState       : () => 'active',
            resolveDeliveryLiveness        : () => ({alive: 'maybe'}),
            resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()})
        })

        expect(states[0].wake).toBe('unknown')
        expect(states[0].reason).toBe('delivery liveness resolver returned an out-of-contract value')
    })

    test('a reasonless unknown from an injected resolver names ITS source — not the wake daemon', async () => {
        const {states} = await readFleetWakeStateSnapshot({
            agents                         : [{id: 'grace'}],
            resolveSubscriptionState       : () => 'active',
            resolveDeliveryLiveness        : () => ({alive: 'unknown', reason: null}),
            resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()})
        })

        expect(states[0].wake).toBe('unknown')
        expect(states[0].reason).toBe('delivery liveness resolver answered unknown')
    })

    test('injected terminal failures project the same suppressed row as the file source', async () => {
        const failedAt = '2026-08-02T11:22:33.000Z'
        const {states} = await readFleetWakeStateSnapshot({
            agents                          : [{id: 'grace', githubUsername: 'neo-opus-grace'}],
            listActiveSubscriptionIdentities: () => ['@neo-opus-grace'],
            resolveDeliveryLiveness         : () => ({alive: true, reason: null}),
            resolveTerminalDeliveryFailures : () => ({
                state     : 'observed',
                reason    : null,
                byIdentity: new Map([['@neo-opus-grace', [{subscriptionId: 'WAKE_SUB:grace', errorClass: 'receiver-refused', failedAt}]]])
            })
        })

        expect(states[0]).toMatchObject({
            wake               : 'suppressed',
            reason             : 'terminal wake delivery failure: receiver-refused',
            lastDeliveryFailure: {subscriptionId: 'WAKE_SUB:grace', errorClass: 'receiver-refused', failedAt}
        })
    })

    test('an out-of-contract failures answer (byIdentity not a Map) degrades that axis honestly', async () => {
        const {capability, states} = await readFleetWakeStateSnapshot({
            agents                         : [{id: 'grace'}],
            resolveSubscriptionState       : () => 'active',
            resolveDeliveryLiveness        : () => ({alive: true, reason: null}),
            resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: {}})
        })

        expect(capability.state).toBe('degraded')
        expect(states[0].wake).toBe('unknown')
        expect(states[0].reason).toBe('terminal delivery resolver returned an out-of-contract value')
    })
})

test.describe('fleetWakeStateAdapter — active Codex hook admission blocks (#2108)', () => {
    const
        stateDir     = '/tmp/neo-wake-state',
        manifestPath = '/tmp/neo-wake-state/manifest.json',
        recordKey    = 'a'.repeat(64),
        subId        = 'WAKE_SUB:euclid',
        agent        = {id: 'euclid', githubUsername: 'neo-gpt-euclid', harnessType: 'codex-desktop'},
        sibling      = {id: 'julia',  githubUsername: 'neo-gemini-julia', harnessType: 'antigravity'};

    const makeRoute = ({
        seat = '@neo-gpt-euclid',
        adapter = 'primary-session',
        family = 'codex-desktop',
        agentId = 'euclid',
        instanceHome = '/tmp/seat/euclid'
    } = {}) => ({
        agentIdentity        : seat,
        harnessTargetMetadata: {adapter},
        adapterConfig        : {primarySession: {agentId, family, instanceHome}}
    });

    const activeManifest = (routes = {[subId]: makeRoute()}) => async () => ({schemaVersion: 1, routes});

    const makeFiles = ({
        reason = 'native-recipient:codex-hook-modified',
        recordState = 'pending',
        deferReason = undefined,
        deliveredResult = false,
        urgent = false,
        seat = 'neo-gpt-euclid',
        recordSeat = '@neo-gpt-euclid',
        subscriptionId = subId,
        route = makeRoute({seat: recordSeat}),
        eventType = 'wake/digest'
    } = {}) => {
        const prefix = urgent
            ? `${stateDir}/primary-sessions/${seat}.urgent.request.json`
            : `${stateDir}/primary-sessions/${seat}.request.json`;
        const files = new Map([
            [prefix, JSON.stringify({recordKey, ...(urgent ? {urgent: true} : {})})],
            [`${prefix}.status`, JSON.stringify({recordKey, subscriptionId, reason})],
            [`${stateDir}/records/${recordKey}.json`, JSON.stringify({
                recordKey,
                subscriptionId,
                state   : recordState,
                ...(deferReason !== undefined ? {deferReason} : {}),
                route,
                envelope: {eventType, agentIdentity: recordSeat, subscriptionId}
            })]
        ]);
        if (deliveredResult) {
            files.set(`${prefix}.result`, JSON.stringify({recordKey, subscriptionId, recipient: {seat: recordSeat}}))
        }
        return filePath => {
            if (!files.has(filePath)) {
                const err = new Error('ENOENT');
                err.code = 'ENOENT';
                throw err
            }
            return files.get(filePath)
        }
    };

    test('surfaces every closed codex-hook-* diagnostic as suppressed with actionable operator reason in both host and plane modes', async () => {
        for (const [code, expectedReason] of Object.entries(CODEX_HOOK_WAKE_REASONS)) {
            const readPrimarySessionFile = makeFiles({reason: `native-recipient:${code}`});

            // Host mode (all axes observed).
            const hostSnap = await readFleetWakeStateSnapshot({
                agents                         : [agent, sibling],
                resolveSubscriptionState       : () => 'active',
                resolveDeliveryLiveness        : () => ({alive: true, reason: null}),
                resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()}),
                wakeReceiverStateDir           : stateDir,
                wakeReceiverManifestPath       : manifestPath,
                loadWakeManifest               : activeManifest(),
                readPrimarySessionFile
            });
            expect(hostSnap.capability).toMatchObject({state: 'wired', confidence: 'observed'});
            expect(hostSnap.states[0]).toEqual({
                agentId            : 'euclid',
                wake               : 'suppressed',
                confidence         : 'observed',
                source             : WAKE_SOURCE_LABEL,
                reason             : expectedReason,
                codexHookDiagnostic: code
            });
            // Sibling Antigravity seat remains unaffected.
            expect(hostSnap.states[1]).toEqual({
                agentId   : 'julia',
                wake      : 'on',
                confidence: 'observed',
                source    : WAKE_SOURCE_LABEL
            });

            // Plane mode (terminal delivery receipts unknown): observed hook block still surfaces suppressed loudly.
            const planeSnap = await readFleetWakeStateSnapshot({
                agents                         : [agent],
                resolveSubscriptionState       : () => 'active',
                resolveDeliveryLiveness        : () => ({alive: true, reason: null}),
                resolveTerminalDeliveryFailures: () => ({state: 'unknown', reason: 'terminal delivery receipts live with plane', byIdentity: new Map()}),
                wakeReceiverStateDir           : stateDir,
                wakeReceiverManifestPath       : manifestPath,
                loadWakeManifest               : activeManifest(),
                readPrimarySessionFile
            });
            expect(planeSnap.states[0]).toMatchObject({
                agentId            : 'euclid',
                wake               : 'suppressed',
                confidence         : 'observed',
                reason             : expectedReason,
                codexHookDiagnostic: code
            });

            // Flows straight through fleetCockpitStatus into roster DTO without schema change.
            const cockpit = createFleetCockpitStatus({agents: [agent], wakeStatus: planeSnap.states});
            expect(cockpit.rows[0].wake).toEqual({
                source    : 'fleet:wakeState',
                state     : 'suppressed',
                confidence: 'observed',
                reason    : expectedReason
            })
        }
    });

    test('distinguishes modified/untrusted/awaiting-presence from ordinary busy-hold, ignores raw vendor text, and clears on terminal/delivered records', async () => {
        const activeWakeRoutes = {[subId]: makeRoute()};

        // Ordinary awaiting-readiness busy hold must NOT suppress wake.
        const busySnap = await readFleetWakeStateSnapshot({
            agents                         : [agent],
            resolveSubscriptionState       : () => 'active',
            resolveDeliveryLiveness        : () => ({alive: true, reason: null}),
            resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()}),
            wakeReceiverStateDir           : stateDir,
            wakeReceiverManifestPath       : manifestPath,
            loadWakeManifest               : activeManifest(activeWakeRoutes),
            readPrimarySessionFile         : makeFiles({reason: 'native-recipient:awaiting-readiness'})
        });
        expect(busySnap.states[0]).toEqual({agentId: 'euclid', wake: 'on', confidence: 'observed', source: WAKE_SOURCE_LABEL});

        // Hostile/unknown .status reason never leaks and never suppresses.
        expect(readActiveCodexHookBlock({
            wakeReceiverStateDir  : stateDir,
            wakeIdentity          : '@neo-gpt-euclid',
            harnessType           : 'codex-desktop',
            activeWakeRoutes,
            readPrimarySessionFile: makeFiles({reason: 'native-recipient:/Users/secret/vendor'})
        })).toBeNull();

        // Urgent slot block is detected when normal slot is clear.
        expect(readActiveCodexHookBlock({
            wakeReceiverStateDir  : stateDir,
            wakeIdentity          : '@neo-gpt-euclid',
            harnessType           : 'codex-desktop',
            activeWakeRoutes,
            readPrimarySessionFile: makeFiles({reason: 'native-recipient:codex-hook-untrusted', urgent: true})
        })).toMatchObject({code: 'codex-hook-untrusted', urgent: true});

        // Delivered (.result present) or terminal receiver record (skipped / delivered) clears automatically.
        for (const opts of [
            {deliveredResult: true},
            {recordState: 'delivered'},
            {recordState: 'skipped'},
            {recordState: 'failed'},
            {recordSeat: '@neo-gpt-emmy'}
        ]) {
            expect(readActiveCodexHookBlock({
                wakeReceiverStateDir  : stateDir,
                wakeIdentity          : '@neo-gpt-euclid',
                harnessType           : 'codex-desktop',
                activeWakeRoutes,
                readPrimarySessionFile: makeFiles(opts)
            })).toBeNull()
        }

        // Unsubscribed seat stays off even if a lingering spool file exists.
        const offSnap = await readFleetWakeStateSnapshot({
            agents                         : [agent],
            resolveSubscriptionState       : () => 'none',
            resolveDeliveryLiveness        : () => ({alive: true, reason: null}),
            resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()}),
            wakeReceiverStateDir           : stateDir,
            wakeReceiverManifestPath       : manifestPath,
            loadWakeManifest               : activeManifest(activeWakeRoutes),
            readPrimarySessionFile         : makeFiles({reason: 'native-recipient:codex-hook-modified'})
        });
        expect(offSnap.states[0]).toEqual({agentId: 'euclid', wake: 'off', confidence: 'observed', source: WAKE_SOURCE_LABEL})
    });

    test('ignores pending hook blocks from withdrawn or replaced routes while replacement route is active, and clears active blocks on settlement', async () => {
        const
            oldSubId = 'WAKE_SUB:euclid-route-a',
            newSubId = 'WAKE_SUB:euclid-route-b',
            routeA   = makeRoute({instanceHome: '/tmp/seat/euclid-old'}),
            routeB   = makeRoute({instanceHome: '/tmp/seat/euclid-new'}),
            baseOpts = {
                agents                         : [agent],
                resolveSubscriptionState       : () => 'active',
                resolveDeliveryLiveness        : () => ({alive: true, reason: null}),
                resolveTerminalDeliveryFailures: () => ({state: 'observed', reason: null, byIdentity: new Map()}),
                wakeReceiverStateDir           : stateDir,
                wakeReceiverManifestPath       : manifestPath
            };

        // Route A was withdrawn and replaced by Route B; old pending pointer/status (with or without
        // receiver's `primary-session-route-unavailable` deferReason) must stay out of the seat row.
        for (const deferReason of ['primary-session-route-unavailable', undefined]) {
            const replacedSnap = await readFleetWakeStateSnapshot({
                ...baseOpts,
                loadWakeManifest      : activeManifest({[newSubId]: routeB}),
                readPrimarySessionFile: makeFiles({subscriptionId: oldSubId, route: routeA, deferReason})
            });
            expect(replacedSnap.states[0]).toEqual({
                agentId   : 'euclid',
                wake      : 'on',
                confidence: 'observed',
                source    : WAKE_SOURCE_LABEL
            })
        }

        // Same subscriptionId whose route metadata/config was replaced in-place or downgraded off primary-session also stays out.
        const mutatedSnap = await readFleetWakeStateSnapshot({
            ...baseOpts,
            loadWakeManifest      : activeManifest({[oldSubId]: routeB}),
            readPrimarySessionFile: makeFiles({subscriptionId: oldSubId, route: routeA})
        });
        expect(mutatedSnap.states[0]).toEqual({
            agentId   : 'euclid',
            wake      : 'on',
            confidence: 'observed',
            source    : WAKE_SOURCE_LABEL
        });

        // Missing or unreadable manifest refuses to fabricate observed suppression.
        const unreadableSnap = await readFleetWakeStateSnapshot({
            ...baseOpts,
            loadWakeManifest      : async () => { throw new Error('ENOENT') },
            readPrimarySessionFile: makeFiles({subscriptionId: newSubId, route: routeB})
        });
        expect(unreadableSnap.states[0]).toEqual({
            agentId   : 'euclid',
            wake      : 'on',
            confidence: 'observed',
            source    : WAKE_SOURCE_LABEL
        });

        // Active replacement route B with a live hook block STILL projects suppressed with operator guidance.
        const activeBlockSnap = await readFleetWakeStateSnapshot({
            ...baseOpts,
            loadWakeManifest      : activeManifest({[newSubId]: routeB}),
            readPrimarySessionFile: makeFiles({subscriptionId: newSubId, route: routeB})
        });
        expect(activeBlockSnap.states[0]).toEqual({
            agentId            : 'euclid',
            wake               : 'suppressed',
            confidence         : 'observed',
            source             : WAKE_SOURCE_LABEL,
            reason             : CODEX_HOOK_WAKE_REASONS['codex-hook-modified'],
            codexHookDiagnostic: 'codex-hook-modified'
        });

        // Matching settlement (.result receipt) on active route B clears the suppression cleanly.
        const settledSnap = await readFleetWakeStateSnapshot({
            ...baseOpts,
            loadWakeManifest      : activeManifest({[newSubId]: routeB}),
            readPrimarySessionFile: makeFiles({subscriptionId: newSubId, route: routeB, deliveredResult: true})
        });
        expect(settledSnap.states[0]).toEqual({
            agentId   : 'euclid',
            wake      : 'on',
            confidence: 'observed',
            source    : WAKE_SOURCE_LABEL
        })
    })
})
