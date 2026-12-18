import {setup} from '../../../../setup.mjs';

const appName = 'SeatSleepControlTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}        from '@playwright/test';
import Neo                   from 'neo.mjs/src/Neo.mjs';
import * as core             from 'neo.mjs/src/core/_export.mjs';
import FleetManager          from '../../../../../../ai/services/fleet/FleetManager.mjs';
import RequestContextService from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import {invokeSeatSleep}     from '../../../../../../ai/services/fleet/seatSleepControl.mjs';
import {parseWakeAt}         from '../../../../../../ai/daemons/wake/sessionRotation.mjs';

if (!Neo.get) Neo.get = () => null;

/**
 * @summary Proves `invokeSeatSleep` refusal classification directly against the real
 * `SeatSleepService.setSeatSleep` and `parseWakeAt` producers rather than synthetic error strings,
 * and verifies `FleetManager#clearRetainedPresenceSnapshot` drops retained presence state.
 */
test.describe('seatSleepControl — producer-driven refusal mapping', () => {
    test.describe.configure({mode: 'serial'});

    let GraphService, LifecycleService, SeatSleepService;

    const NOW_MS   = Date.parse('2026-12-14T04:00:00.000Z'),
          WAKE_AT  = '2026-12-14T10:00:00.000Z',
          PAST_AT  = '2020-01-01T00:00:00Z',
          ZONELESS = '2026-12-15T08:00:00',
          TOO_FAR  = '2027-06-01T00:00:00Z',
          operator = {userId: 'tobiu', agentIdentityNodeId: '@tobiu'},
          runAsOp  = args => RequestContextService.run(operator, () => SeatSleepService.setSeatSleep({now: NOW_MS, ...args}));

    test.beforeAll(async () => {
        GraphService     = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        LifecycleService = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        SeatSleepService = (await import('../../../../../../ai/services/memory-core/SeatSleepService.mjs')).default;

        if (!LifecycleService._initPromise) {
            await LifecycleService.initAsync();
        } else {
            await LifecycleService.ready();
        }
    });

    test.afterAll(async () => {
        const {cleanupChromaManager} = await import('../memory-core/util.mjs');
        await cleanupChromaManager();
    });

    test.beforeEach(async () => {
        GraphService.db.nodes.clear();
        GraphService.db.edges.clear();
        GraphService.db.vicinityLoadedNodes.clear();
        await GraphService.db.storage.clear();
        GraphService.db.storage.db.exec('DELETE FROM GraphLog');

        GraphService.upsertNode({id: '@tobiu',        type: 'AgentIdentity', name: 'Tobi', properties: {accountType: 'human', githubLogin: 'tobiu'}});
        GraphService.upsertNode({id: '@neo-opus-ada', type: 'AgentIdentity', name: 'Ada',  properties: {accountType: 'agent', githubLogin: 'neo-opus-ada'}});
    });

    test('maps every closed-set SeatSleepService / parseWakeAt refusal from the real producer', async () => {
        // 1. invalid-wake-time — past, zoneless, and >31-day timestamps from real parseWakeAt via SeatSleepService
        for (const badWakeAt of [PAST_AT, ZONELESS, TOO_FAR]) {
            expect(() => parseWakeAt(badWakeAt, NOW_MS)).toThrow(/Invalid wakeAt/);

            expect(await invokeSeatSleep(runAsOp, {
                action        : 'sleep',
                targetIdentity: '@neo-opus-ada',
                wakeAt        : badWakeAt
            })).toEqual({
                status: 'rejected',
                code  : 'invalid-wake-time',
                reason: 'wake time must be a valid future time or operator'
            });
        }

        // 2. invalid-wake-early — real SeatSleepService refusal on wakeEarly + operator wakeAt
        expect(await invokeSeatSleep(runAsOp, {
            action        : 'sleep',
            targetIdentity: '@neo-opus-ada',
            wakeAt        : 'operator',
            wakeEarly     : true
        })).toEqual({
            status: 'rejected',
            code  : 'invalid-wake-early',
            reason: 'early wakes apply only to a timed sleep window'
        });

        // 3. invalid-reason — real SeatSleepService refusal when reason exceeds 240 chars
        expect(await invokeSeatSleep(runAsOp, {
            action        : 'sleep',
            targetIdentity: '@neo-opus-ada',
            wakeAt        : 'operator',
            reason        : 'x'.repeat(241)
        })).toEqual({
            status: 'rejected',
            code  : 'invalid-reason',
            reason: 'reason exceeds maximum length'
        });

        // 4. no-wake-route — real SeatSleepService refusal for timed sleep with no wake subscription
        expect(await invokeSeatSleep(runAsOp, {
            action        : 'sleep',
            targetIdentity: '@neo-opus-ada',
            wakeAt        : WAKE_AT
        })).toEqual({
            status: 'rejected',
            code  : 'no-wake-route',
            reason: 'this seat has no active wake route; choose Until I wake it instead'
        });

        // 5. Unrelated plane refusal containing "not a valid" is NOT misclassified as invalid-wake-time
        await expect(invokeSeatSleep(
            () => { throw new Error('auto-provision refused: seat token is not a valid identity') },
            {action: 'sleep', targetIdentity: '@neo-opus-ada', wakeAt: WAKE_AT}
        )).rejects.toThrow(/auto-provision refused/);
    });

    test('FleetManager#clearRetainedPresenceSnapshot drops retained snapshot state cleanly', () => {
        const previous = FleetManager.retainedPresenceSnapshot;

        try {
            FleetManager.retainedPresenceSnapshot = {reader: () => ({}), payload: {agents: []}, settledAtMs: NOW_MS};
            FleetManager.clearRetainedPresenceSnapshot();
            expect(FleetManager.retainedPresenceSnapshot).toBeNull();
        } finally {
            FleetManager.retainedPresenceSnapshot = previous;
        }
    });
});
