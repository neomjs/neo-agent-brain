import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpUsageTest'}
});

import {test, expect}        from '@playwright/test';
import fs                    from 'node:fs';
import os                    from 'node:os';
import path                  from 'node:path';
import {fileURLToPath}       from 'node:url';
import * as yaml             from 'js-yaml';
import Neo                   from 'neo.mjs/src/Neo.mjs';
import * as core             from 'neo.mjs/src/core/_export.mjs';
import RequestContextService from '../../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import {buildZodSchema}      from '../../../../../../../ai/mcp/validation/openApiValidator.mjs';
import Seat                  from '../../../../../../../ai/services/fleet/acp/Seat.mjs';
import Usage, {NOT_REPORTED} from '../../../../../../../ai/services/fleet/acp/Usage.mjs';
import {
    computeCostDelta,
    detectAcpLimitSignal,
    readSeatUsage,
    readSeatUsageFromHost,
    recordTurnInLedger,
    usageLedgerPath
} from '../../../../../../../ai/services/fleet/acp/usageStore.mjs';
import {
    createCapacityThrottleOptions,
    exhaustedUntil,
    throttleStateFromCapacity
} from '../../../../../../../ai/services/fleet/capacityThrottleState.mjs';
import {dispatchFleetRequest}     from '../../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {createFleetCockpitStatus} from '../../../../../../../ai/services/fleet/fleetCockpitStatus.mjs';
import {
    FLEET_METHOD_SCOPE_CLASSES,
    FLEET_S1_METHOD_POLICY
} from '../../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import {readFleetThrottleStateSnapshot}  from '../../../../../../../ai/services/fleet/fleetThrottleStateAdapter.mjs';
import {
    createFleetWireRequest,
    FLEET_WIRE_METHODS,
    FLEET_WIRE_RESPONSE_STATES
} from '../../../../../../../src/fleet/contract/wire.mjs';

const
    AGENT             = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url)),
    repoRoot          = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../..'),
    memoryCoreOpenApi = yaml.load(fs.readFileSync(path.join(repoRoot, 'ai/mcp/server/memory-core/openapi.yaml'), 'utf8')),
    recordPresenceOp  = Object.values(memoryCoreOpenApi.paths['/turn-presence/record']).find(op => op?.operationId === 'record_turn_presence'),
    presenceInputZod  = buildZodSchema(memoryCoreOpenApi, recordPresenceOp);

/**
 * @summary Unit coverage for ACP seat token usage, cost accounting, limit throttling, daily ledger
 * persistence, cross-midnight turn splitting, and shared roster parity with Claude seats.
 */
test.describe('Neo.ai.services.fleet.acp.Usage', () => {
    test.describe.configure({mode: 'serial'});

    let GraphService, TurnPresenceService, cwd, seats, usageRoot;

    const createSeat = ({agentId = 'acp-seat', flags = [], now = null, recordPresence = null, sessionId = null, usageDir = null} = {}) => {
        const seat = Neo.create(Seat, {
            agentId,
            args    : [AGENT, ...flags],
            command : process.execPath,
            cwd,
            recordPresence,
            sessionId,
            usageDir,
            usageNow: now
        });

        seats.push(seat);

        return seat
    };

    const asIdentity = (identity, fn) => RequestContextService.run({
        agentIdentityNodeId: identity,
        userId             : identity.replace(/^@/, '')
    }, fn);

    test.beforeAll(async () => {
        GraphService        = (await import('../../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        TurnPresenceService = (await import('../../../../../../../ai/services/memory-core/TurnPresenceService.mjs')).default;

        await GraphService.ready();
    });

    test.beforeEach(() => {
        cwd       = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-usage-cwd-')));
        usageRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-usage-root-')));
        seats     = []
    });

    test.afterEach(async () => {
        for (const seat of seats) {
            if (!seat.isDestroyed) {
                await seat.stop().catch(() => {});
                seat.destroy()
            }
        }

        fs.rmSync(cwd, {force: true, recursive: true});
        fs.rmSync(usageRoot, {force: true, recursive: true})
    });

    test('AC-1: handles agents reporting everything, only context, only at turn end, and nothing (not reported)', async () => {
        const
            presenceCalls  = [],
            recordPresence = payload => { presenceCalls.push(payload) };

        // 1. Reports everything: streaming usage_update (context + cost) and PromptResponse.usage (tokens)
        const dirFull  = path.join(usageRoot, 'seat-full', 'usage'),
              seatFull = createSeat({agentId: 'seat-full', recordPresence, usageDir: dirFull});

        await seatFull.start();
        await seatFull.prompt(`usage-json ${JSON.stringify({
            say    : 'done',
            updates: [{cost: {amount: 0.045, currency: 'USD'}, size: 200000, used: 50000}],
            usage  : {cachedReadTokens: 1000, inputTokens: 3000, outputTokens: 500, totalTokens: 4500}
        })}`);

        const fullSnap = seatFull.usage.getSnapshot(),
              fullRead = seatFull.usage.read();

        expect(fullSnap.context).toMatchObject({percentUsed: 25, size: 200000, used: 50000});
        expect(fullSnap.cost).toEqual({USD: 0.045});
        expect(fullSnap.tokens).toMatchObject({cachedRead: 1000, input: 3000, output: 500, total: 4500});
        expect(fullSnap.status).toEqual({context: '50000 / 200000 (25%)', cost: '0.045 USD', tokens: '4500'});
        expect(fullRead.days).toHaveLength(1);
        expect(fullRead.days[0]).toMatchObject({
            agentId: 'seat-full',
            cost   : {USD: 0.045},
            turns  : 1
        });
        expect(presenceCalls.some(call => call.capacity?.source === 'acp' && call.capacity?.context?.used === 50000)).toBe(true);

        // 2. Reports only context
        const dirCtx  = path.join(usageRoot, 'seat-ctx', 'usage'),
              seatCtx = createSeat({agentId: 'seat-ctx', usageDir: dirCtx});

        await seatCtx.start();
        await seatCtx.prompt(`usage-json ${JSON.stringify({
            say    : 'ctx-only',
            updates: [{size: 100000, used: 25000}]
        })}`);

        const ctxSnap = seatCtx.usage.getSnapshot();

        expect(ctxSnap.context).toMatchObject({percentUsed: 25, size: 100000, used: 25000});
        expect(ctxSnap.cost).toBeNull();
        expect(ctxSnap.tokens).toBeNull();
        expect(ctxSnap.status).toEqual({context: '25000 / 100000 (25%)', cost: NOT_REPORTED, tokens: NOT_REPORTED});

        // 3. Reports only at turn end (PromptResponse.usage, no usage_update frames)
        const dirEnd  = path.join(usageRoot, 'seat-end', 'usage'),
              seatEnd = createSeat({agentId: 'seat-end', usageDir: dirEnd});

        await seatEnd.start();
        await seatEnd.prompt(`usage-json ${JSON.stringify({
            say  : 'end-only',
            usage: {cost: {amount: 0.02, currency: 'USD'}, inputTokens: 800, outputTokens: 200, size: 128000, used: 32000}
        })}`);

        const endSnap = seatEnd.usage.getSnapshot();

        expect(endSnap.context).toMatchObject({percentUsed: 25, size: 128000, used: 32000});
        expect(endSnap.cost).toEqual({USD: 0.02});
        expect(endSnap.tokens).toMatchObject({input: 800, output: 200, total: 1000});
        expect(endSnap.status).toEqual({context: '32000 / 128000 (25%)', cost: '0.02 USD', tokens: '1000'});

        // 4. Reports nothing at all -> shows "not reported", never guesses tokens/cost/context
        const dirNone  = path.join(usageRoot, 'seat-none', 'usage'),
              seatNone = createSeat({agentId: 'seat-none', usageDir: dirNone});

        await seatNone.start();
        await seatNone.prompt('say hello world without reporting usage');

        const noneSnap = seatNone.usage.getSnapshot(),
              noneRead = seatNone.usage.read();

        expect(noneSnap.context).toBeNull();
        expect(noneSnap.cost).toBeNull();
        expect(noneSnap.tokens).toBeNull();
        expect(noneSnap.status).toEqual({context: NOT_REPORTED, cost: NOT_REPORTED, tokens: NOT_REPORTED});
        expect(noneRead.days).toHaveLength(1);
        expect(noneRead.days[0].turns).toBe(1);
        expect(noneRead.days[0].tokens).toBeNull();
        expect(noneRead.days[0].cost).toBeNull();
        expect(noneRead.days[0].status).toEqual({context: NOT_REPORTED, cost: NOT_REPORTED, tokens: NOT_REPORTED})
    });

    test('AC-2: a falling cumulative cost or a currency switch never produces a negative day', async () => {
        const dir  = path.join(usageRoot, 'seat-cost', 'usage'),
              seat = createSeat({agentId: 'seat-cost', usageDir: dir});

        await seat.start();

        // Turn 1: 0.25 USD
        await seat.prompt(`usage-json ${JSON.stringify({
            updates: [{cost: {amount: 0.25, currency: 'USD'}}]
        })}`);

        // Turn 2: cumulative cost drops to 0.10 USD -> delta must be 0 (never -0.15)
        await seat.prompt(`usage-json ${JSON.stringify({
            updates: [{cost: {amount: 0.10, currency: 'USD'}}]
        })}`);

        // Turn 3: grows from new floor 0.10 -> 0.18 USD (+0.08)
        await seat.prompt(`usage-json ${JSON.stringify({
            updates: [{cost: {amount: 0.18, currency: 'USD'}}]
        })}`);

        // Turn 4: switches currency to EUR (0.05 EUR) -> preserves USD and tracks EUR cleanly
        await seat.prompt(`usage-json ${JSON.stringify({
            updates: [{cost: {amount: 0.05, currency: 'EUR'}}]
        })}`);

        const read = seat.usage.read();

        expect(read.days).toHaveLength(1);
        expect(read.days[0].turns).toBe(4);
        expect(read.days[0].cost).toEqual({EUR: 0.05, USD: 0.33});
        expect(Object.values(read.days[0].cost).every(amount => amount >= 0)).toBe(true);

        // Pure helper unit check on repeated drop + round-trip currency switch
        const wm = {};

        expect(computeCostDelta(wm, {amount: 1.0,  currency: 'USD'})).toEqual({amount: 1,    currency: 'USD'});
        expect(computeCostDelta(wm, {amount: 0.4,  currency: 'USD'})).toEqual({amount: 0,    currency: 'USD'});
        expect(computeCostDelta(wm, {amount: 0.5,  currency: 'EUR'})).toEqual({amount: 0.5,  currency: 'EUR'});
        expect(computeCostDelta(wm, {amount: 0.65, currency: 'USD'})).toEqual({amount: 0.25, currency: 'USD'})
    });

    test('AC-3: daily usage line survives restart, ignores session/load replays, and counts no turn twice', async () => {
        let nowMs = Date.parse('2026-12-27T14:00:00.000Z');
        const
            dir   = path.join(usageRoot, 'seat-restart', 'usage'),
            clock = () => {
                nowMs += 1000;
                return new Date(nowMs)
            };

        const seat1 = createSeat({agentId: 'seat-restart', now: clock, usageDir: dir});

        await seat1.start();

        const sessionId = seat1.sessionId;

        await seat1.prompt(`usage-json ${JSON.stringify({
            updates: [{cost: {amount: 0.10, currency: 'USD'}, size: 200000, used: 20000}],
            usage  : {inputTokens: 100, outputTokens: 50, totalTokens: 150}
        })}`);
        await seat1.prompt(`usage-json ${JSON.stringify({
            updates: [{cost: {amount: 0.22, currency: 'USD'}, size: 200000, used: 40000}],
            usage  : {inputTokens: 200, outputTokens: 75, totalTokens: 275}
        })}`);

        const firstRecordedTurnId = seat1.usage.turns[0].turnId;

        await seat1.stop();
        seat1.destroy();

        // Duplicate write of an already persisted turnId must be a strict no-op
        const dup = recordTurnInLedger({
            agentId   : 'seat-restart',
            costDeltas: [{amount: 0.10, currency: 'USD'}],
            dir,
            durationMs: 1000,
            endedAt   : '2026-12-27T14:00:05.000Z',
            tokens    : {cachedRead: null, cachedWrite: null, input: 100, output: 50, thought: null, total: 150},
            turnId    : firstRecordedTurnId
        });

        expect(dup.deduped).toBe(true);

        // Restart into the same session (session/load replays history) and run one more turn
        // without touching any internal seat counter — real turns across restarts must get distinct IDs.
        const seat2 = createSeat({agentId: 'seat-restart', now: clock, sessionId, usageDir: dir});

        await seat2.start();

        await seat2.prompt(`usage-json ${JSON.stringify({
            updates: [{cost: {amount: 0.30, currency: 'USD'}, size: 200000, used: 60000}],
            usage  : {inputTokens: 300, outputTokens: 100, totalTokens: 400}
        })}`);

        expect(seat2.usage.turns).toHaveLength(1);
        expect(seat2.usage.turns[0].turnId).not.toBe(firstRecordedTurnId);

        // File must contain exactly one JSON line for the day
        const rawLines = fs.readFileSync(usageLedgerPath(dir), 'utf8').trim().split('\n');

        expect(rawLines).toHaveLength(1);

        const after = readSeatUsage({agentId: 'seat-restart', dir});

        expect(after.days).toHaveLength(1);
        expect(after.days[0]).toMatchObject({
            agentId: 'seat-restart',
            context: {percentUsed: 30, size: 200000, used: 60000},
            cost   : {USD: 0.3}, // 0.22 before restart + (0.30 - 0.22) delta = 0.30 (no double-count!)
            date   : '2026-12-27',
            tokens : {input: 600, output: 225, total: 825},
            turns  : 3
        });
        expect(after.days[0].wallClockMs).toBeGreaterThanOrEqual(3000)
    });

    test('AC-4: roster view code shows ACP context and limit identically to a Claude seat, and clears on recovery', async () => {
        const
            observedAt = '2026-12-27T18:00:00.000Z',
            resetsAt   = '2026-12-27T22:00:00.000Z',
            checkNow   = Date.parse('2026-12-27T18:05:00.000Z'),
            claudeId   = '@claude-parity-seat',
            acpId      = '@acp-parity-seat';

        // 1. Validate the OpenAPI schema accepts context-only, terminal recovery, and context+seat-quota ACP payloads
        const contextPayload = {
                  action  : 'capacity',
                  capacity: {context: {percentUsed: 24, size: 200000, used: 48000}, observedAt, source: 'acp', windows: []},
                  now     : observedAt
              },
              recoveryPayload = {
                  action       : 'terminal',
                  capacity     : {context: {percentUsed: 26, size: 200000, used: 52000}, observedAt: '2026-12-27T18:10:00.000Z', source: 'acp', windows: []},
                  now          : '2026-12-27T18:10:00.000Z',
                  source       : 'acp',
                  terminalState: 'completed'
              };

        expect(presenceInputZod.parse(contextPayload)).toMatchObject(contextPayload);
        expect(presenceInputZod.parse(recoveryPayload)).toMatchObject(recoveryPayload);

        // 2. Write Claude seat capacity directly into TurnPresenceService
        await asIdentity(claudeId, () => TurnPresenceService.recordTurnPresence({
            action  : 'capacity',
            capacity: {
                context: {size: 200000, used: 48000},
                observedAt,
                source : 'claude-desktop-usage-history',
                windows: [{kind: 'seat-quota', percentUsed: 100, resetsAt}]
            },
            now: observedAt
        }));

        // 3. Drive ACP seat through real Seat + Usage hitting a limit error with reset instant
        const acpSeat = createSeat({
            agentId       : 'acp-parity-seat',
            now           : () => observedAt,
            recordPresence: payload => asIdentity(acpId, () => TurnPresenceService.recordTurnPresence(payload))
        });

        await acpSeat.start();

        await expect(acpSeat.prompt(`usage-json ${JSON.stringify({
            error  : {code: -32001, message: `You have hit your usage limit. Try again at ${resetsAt}`},
            updates: [{size: 200000, used: 48000}]
        })}`)).rejects.toThrow(/usage limit/i);

        // 4. Feed both seats through the exact same capacityThrottleState -> fleetThrottleStateAdapter -> createFleetCockpitStatus view pipeline
        const
            claudeCap = TurnPresenceService.getCapacity(claudeId, checkNow),
            acpCap    = TurnPresenceService.getCapacity(acpId,    checkNow);

        expect(acpCap.source).toBe('acp');
        expect(throttleStateFromCapacity(acpCap, checkNow)).toBe(throttleStateFromCapacity(claudeCap, checkNow));
        expect(throttleStateFromCapacity(acpCap, checkNow)).toBe('rate-limited');
        expect(exhaustedUntil(acpCap, checkNow)).toBe(exhaustedUntil(claudeCap, checkNow));
        expect(exhaustedUntil(acpCap, checkNow)).toBe(Date.parse(resetsAt));

        const
            agents       = [
                {githubUsername: 'claude-parity-seat', harnessType: 'claude-code', id: 'claude-parity-seat'},
                {githubUsername: 'acp-parity-seat',    harnessType: 'acp',         id: 'acp-parity-seat'}
            ],
            readPresence = async () => ({
                agents: [
                    {capacity: claudeCap, identity: claudeId},
                    {capacity: acpCap,    identity: acpId}
                ],
                pools: {}
            }),
            throttleSnap = await readFleetThrottleStateSnapshot({
                agents,
                capturedAt: new Date(checkNow),
                ...createCapacityThrottleOptions(readPresence, {now: () => checkNow})
            }),
            cockpit      = createFleetCockpitStatus({
                agents,
                throttleStatus: throttleSnap.states
            }),
            claudeRow    = cockpit.rows.find(row => row.id === 'claude-parity-seat'),
            acpRow       = cockpit.rows.find(row => row.id === 'acp-parity-seat');

        expect(acpRow.throttle).toEqual(claudeRow.throttle);
        expect(acpRow.throttle).toEqual({
            confidence: 'observed',
            context   : {observedAt, percentUsed: 24, size: 200000, used: 48000},
            resetsAt,
            source    : 'fleet:throttleState',
            state     : 'rate-limited'
        });

        // 5. stopReason: 'max_tokens' also enters rate-limited even without a named reset time
        const maxTok = detectAcpLimitSignal({observedAt, stopReason: 'max_tokens'});

        expect(maxTok).toMatchObject({
            capacity: {source: 'acp', windows: [{kind: 'seat-quota', percentUsed: 100}]},
            limited : true,
            reason  : 'max_tokens',
            resetsAt: null
        });

        // 6. Stop and destroy the first Seat after the limit, seed an unrelated plan window, then recreate
        // a fresh Seat for the same session and identity: a clean completed turn retires the prior
        // seat-local quota even across process restart while preserving unrelated plan windows.
        const
            acpSessionId  = acpSeat.sessionId,
            planResetsAt  = '2026-12-27T21:00:00.000Z',
            recordAcpPres = payload => asIdentity(acpId, () => TurnPresenceService.recordTurnPresence(payload));

        await recordAcpPres({
            action  : 'capacity',
            capacity: {
                observedAt,
                source : 'acp',
                windows: [{kind: 'five-hour', percentUsed: 40, resetsAt: planResetsAt}]
            },
            now: observedAt
        });

        await acpSeat.stop();
        acpSeat.destroy();

        const afterIso = '2026-12-27T18:10:00.000Z',
              acpSeat2 = createSeat({
                  agentId       : 'acp-parity-seat',
                  now           : () => afterIso,
                  recordPresence: recordAcpPres,
                  sessionId     : acpSessionId
              });

        await acpSeat2.start();
        await acpSeat2.prompt(`usage-json ${JSON.stringify({
            say    : 'recovered-after-restart',
            updates: [{size: 200000, used: 52000}]
        })}`);

        const
            checkRecoveredMs = Date.parse('2026-12-27T18:11:00.000Z'),
            recovered        = TurnPresenceService.getCapacity(acpId, checkRecoveredMs);

        expect(recovered.context).toMatchObject({percentUsed: 26, size: 200000, used: 52000});
        expect(recovered.windows.find(w => w.kind === 'seat-quota')).toBeUndefined();
        expect(recovered.windows.find(w => w.kind === 'five-hour')).toMatchObject({kind: 'five-hour', percentUsed: 40, resetsAt: planResetsAt});
        expect(throttleStateFromCapacity(recovered, checkRecoveredMs)).toBe('none');

        const
            acpAgents       = [{githubUsername: 'acp-parity-seat', harnessType: 'acp', id: 'acp-parity-seat'}],
            postRestartSnap = await readFleetThrottleStateSnapshot({
                agents    : acpAgents,
                capturedAt: new Date(checkRecoveredMs),
                ...createCapacityThrottleOptions(async () => ({
                    agents: [{capacity: recovered, identity: acpId}],
                    pools : {}
                }), {now: () => checkRecoveredMs})
            }),
            postRestartCockpit = createFleetCockpitStatus({
                agents        : acpAgents,
                throttleStatus: postRestartSnap.states
            }),
            postRestartRow     = postRestartCockpit.rows.find(row => row.id === 'acp-parity-seat');

        expect(postRestartRow.throttle).toMatchObject({
            confidence: 'observed',
            context   : {observedAt: afterIso, percentUsed: 26, size: 200000, used: 52000},
            state     : 'none'
        });
        expect(postRestartRow.throttle.resetsAt).toBeUndefined();

        // 7. A newer seat-quota limit observation (after a clean turn's timestamp) is preserved, never erased by an older clean turn.
        const newerLimitIso = '2026-12-27T18:15:00.000Z',
              newerResetIso = '2026-12-27T23:00:00.000Z';

        await recordAcpPres({
            action  : 'capacity',
            capacity: {
                observedAt: newerLimitIso,
                source    : 'acp',
                windows   : [{kind: 'seat-quota', percentUsed: 100, resetsAt: newerResetIso}]
            },
            now: newerLimitIso
        });

        // An out-of-order older clean turn (18:12 < 18:15) must not retire the newer 18:15 seat-quota window
        await recordAcpPres({
            action       : 'terminal',
            now          : '2026-12-27T18:12:00.000Z',
            source       : 'acp',
            terminalState: 'completed'
        });

        const afterOlderClean = TurnPresenceService.getCapacity(acpId, Date.parse('2026-12-27T18:16:00.000Z'));

        expect(afterOlderClean.windows.find(w => w.kind === 'seat-quota')).toMatchObject({
            kind       : 'seat-quota',
            observedAt : newerLimitIso,
            percentUsed: 100,
            resetsAt   : newerResetIso
        });
        expect(throttleStateFromCapacity(afterOlderClean, Date.parse('2026-12-27T18:16:00.000Z'))).toBe('rate-limited')
    });

    test('AC-5 & Fleet wire verb: a session crossing midnight splits by turns and is read by readSeatUsage', async () => {
        const
            stamps = [
                '2026-12-27T23:58:00.000Z', // turn 1 start
                '2026-12-27T23:58:40.000Z', // turn 1 usage_update
                '2026-12-27T23:59:10.000Z', // turn 1 end (70_000 ms)
                '2026-12-28T00:00:30.000Z', // turn 2 start
                '2026-12-28T00:00:50.000Z', // turn 2 usage_update
                '2026-12-28T00:01:15.000Z'  // turn 2 end (45_000 ms)
            ];
        let cursor = 0;

        const
            agentId = 'seat-midnight',
            dir     = path.join(usageRoot, agentId, 'usage'),
            clock   = () => stamps[Math.min(cursor++, stamps.length - 1)],
            seat    = createSeat({agentId, now: clock, usageDir: dir});

        await seat.start();

        // Turn 1 before midnight
        await seat.prompt(`usage-json ${JSON.stringify({
            updates: [{cost: {amount: 0.12, currency: 'USD'}, size: 200000, used: 20000}],
            usage  : {inputTokens: 200, outputTokens: 100, totalTokens: 300}
        })}`);

        // Turn 2 after midnight in the exact same session
        await seat.prompt(`usage-json ${JSON.stringify({
            updates: [{cost: {amount: 0.20, currency: 'USD'}, size: 200000, used: 36000}],
            usage  : {inputTokens: 150, outputTokens: 50, totalTokens: 200}
        })}`);

        // Verify Fleet wire verb contract & policy ledgers
        expect(FLEET_WIRE_METHODS).toContain('readSeatUsage');
        expect(FLEET_S1_METHOD_POLICY.readSeatUsage).toBe('awaiting-s5');
        expect(FLEET_METHOD_SCOPE_CLASSES.readSeatUsage).toBe('read-observe');

        // Dispatch through canonical Fleet wire dispatcher
        const bridge = {readSeatUsage: params => readSeatUsageFromHost(usageRoot, params)};
        const wire   = await dispatchFleetRequest(createFleetWireRequest('readSeatUsage', {agentId}), bridge);

        expect(wire.state).toBe(FLEET_WIRE_RESPONSE_STATES.ok);
        expect(wire.result.days).toHaveLength(2);
        expect(wire.result.days[0]).toMatchObject({
            agentId,
            cost       : {USD: 0.12},
            date       : '2026-12-27',
            tokens     : {input: 200, output: 100, total: 300},
            turns      : 1,
            wallClockMs: 70000
        });
        expect(wire.result.days[1]).toMatchObject({
            agentId,
            cost       : {USD: 0.08},
            date       : '2026-12-28',
            tokens     : {input: 150, output: 50, total: 200},
            turns      : 1,
            wallClockMs: 45000
        });

        // Traversal attempt refuses fail-closed
        const refused = await dispatchFleetRequest(createFleetWireRequest('readSeatUsage', {agentId: '../escape'}), bridge);

        expect(refused.state).toBe(FLEET_WIRE_RESPONSE_STATES.ok);
        expect(refused.result.reason).toBe('invalid-agent-id');
        expect(refused.result.days).toEqual([])
    })
});
