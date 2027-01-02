import {setup} from '../../../../setup.mjs';
setup({appConfig: {name: 'DeploymentUpdateServiceTest'}, neoConfig: {unitTestMode: true}});

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import 'neo.mjs/src/manager/Instance.mjs';
import DeploymentUpdateService from '../../../../../../ai/services/fleet/DeploymentUpdateService.mjs';
import {fileStore}             from '../../../../../../ai/services/fleet/wireFleetOpenWorkSource.mjs';

const HOUR = 3600000, START = Date.parse('2026-12-29T06:00:00Z'),
      A    = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);

/** @summary Exercise the real fsynced host file, with all network, time, registry and admission inputs local to a test. */
function fixture(info) {
    const store = fileStore(info.outputPath('deployment-update-episode.json'), {fsync: true}),
          seat  = (identity, rest = {}) => ({identity, state: 'idle', participationStatus: 'active', wake: {state: 'reachable'}, ...rest}),
          f     = {
              store, seat, sends: [], enabled: true, now: START, state: 'ok', drift: {'mc-server': [A, 2]},
              agents: [seat('@one')], deliveries: {}, versions: {}, progress: 'ahead', warnings: [],
              processStarts: {}
          };
    const options = {
        store,
        now           : () => f.now,
        isEnabled     : () => f.enabled,
        listAgents    : () => [{id: 'one'}, {id: 'two'}, {id: 'neo-fable-held'}],
        warn          : message => f.warnings.push(message),
        readPresence  : async () => ({agents: f.agents, asleep: f.asleep, pools: f.pools}),
        readGeneration: () => f.generation,
        readProcessStart: component => f.processStarts[component] ?? null,
        readDeployment: async () => ({
            state   : f.state, generatedAt: f.now, ageMs: 0,
            services: Object.entries(f.drift).map(([serviceKey, [revision, behindBy]]) => ({
                serviceKey, observedAt: f.now, status: f.status ?? 'available',
                runtimeRevision: {revision, behindBy, comparedTo: 'dev', checkedAt: new Date(f.checked ?? f.now).toISOString(), reason: null}
            }))
        }),
        compare: async ({repo, base, head}) => {
            if (base !== 'dev' && f.progress === 'behind') return {status: 'behind', ahead_by: 0, behind_by: 2};
            if (base !== 'dev') return {status: f.progress, ahead_by: 2, behind_by: 0};
            const behind = f.versions[head];
            if (behind === undefined || head === C && repo !== 'neomjs/neo-agent-institution') throw new Error('unmeasured');
            return {status: behind ? 'behind' : 'identical', behind_by: behind}
        },
        readDelivery: async ([id]) => ({deliveryReadable: true, messages: {[id]: f.deliveries[id]}}),
        admitWake   : async args => {
            const {notice} = store.load();
            f.sends.push({args, notice});
            if (f.lost) throw new Error('lost answer');
            return {status: 'sent', messageId: 'MESSAGE:' + f.sends.length, sentAt: new Date(f.now).toISOString()}
        }
    };
    f.start = () => {
        f.service?.destroy();
        f.service = Neo.create(DeploymentUpdateService, {...options})
    };
    f.tick = async hours => {
        f.now = START + hours * HOUR;
        await f.service.pulse();
        return store.load()
    };
    f.start();
    return f
}

test.describe('Fleet deployment reminders', () => {
    let f;
    test.beforeEach(({}, info) => { f = fixture(info) });
    test.afterEach(async () => { await f.service.stop(); f.service.destroy() });

    test('cold start, hourly boundary, reversal and fresh evidence after restart', async () => {
        f.enabled = false;
        expect(await f.tick(-1)).toBeNull();
        f.enabled = true;
        const first = await f.tick(0);
        expect(first.readings['fm-brain']).toBeNull();
        expect(first.readings['fm-slot-pending']).toBeNull();
        f.start();
        expect(await f.tick(-2)).toEqual(first);
        f.drift['mc-server'][1] = 18;
        await f.tick(24 - 1 / 60);
        expect(f.sends).toHaveLength(0);
        f.start();
        await f.tick(24);
        expect(f.sends).toHaveLength(0);
        await f.tick(25);
        expect(f.sends).toHaveLength(1);
        expect(f.sends[0].args.updates).toEqual([{component: 'mc-server', revision: A, behindBy: 18, ageHours: 25}])
    });

    test('stale, unavailable, errored, future and missing readings neither prompt nor settle measured lag', async () => {
        await f.tick(0);
        f.drift['mc-server'][1] = 0;
        f.state = 'stale';
        await f.tick(24);
        f.state = 'unavailable';
        await f.tick(25);
        f.state = 'ok';
        f.status = 'degraded';
        await f.tick(26);
        f.status = 'available';
        f.checked = START;
        await f.tick(27);
        f.checked = START + 40 * HOUR;
        await f.tick(28);
        f.drift = {};
        expect((await f.tick(29)).clocks['mc-server'].since).toBe(START);
        expect(f.sends).toHaveLength(0);
        f.checked = null;
        f.drift = {'mc-server': [A, 3]};
        await f.tick(30);
        expect(f.sends).toHaveLength(1)
    });

    test('combined notice, independent settlement and daily confirmed delivery with a changed roster', async () => {
        f.generation = {identity: [C, B, A, '1.0.0']};
        f.versions = {[B]: 6, [C]: 4};
        f.drift['kb-server'] = [A, 2];
        await f.tick(0);
        await f.tick(24);
        expect(f.sends[0].args.updates.map(u => u.component)).toEqual(['mc-server', 'kb-server', 'fm-brain', 'fm-product']);
        expect(f.sends[0].notice).toMatchObject({to: '@one', attempts: 1, reminder: 0});
        f.drift = {'mc-server': [A, 0], 'kb-server': [A, 0]};
        f.versions[B] = 0;
        f.deliveries['MESSAGE:1'] = {state: 'delivered', at: new Date(f.now).toISOString()};
        expect(Object.keys((await f.tick(25)).clocks)).toEqual(['fm-product']);
        f.start();
        await f.tick(47);
        expect(f.sends).toHaveLength(1);
        await f.tick(48);
        expect(f.sends[1].args).toMatchObject({to: '@one', reminder: 1, episode: f.sends[0].args.episode, updates: [{component: 'fm-product'}]});
        f.deliveries['MESSAGE:2'] = {state: 'delivered', at: new Date(f.now).toISOString()};
        f.agents = [];
        expect((await f.tick(72)).reason).toBe('no-eligible-seat');
        f.agents = [f.seat('@two')];
        await f.tick(73);
        expect(f.sends[2].args).toMatchObject({to: '@two', reminder: 2});
        f.versions[C] = 0;
        expect((await f.tick(74)).notice).toBeNull()
    });

    test('a new revision needs a measured forward step before it restarts a clock', async () => {
        await f.tick(0);
        f.drift = {'mc-server': [B, 3]};
        await f.tick(10);
        f.versions[B] = 3;
        for (const [index, verdict] of ['behind', 'diverged', 'unknown'].entries()) {
            f.progress = verdict;
            expect((await f.tick(11 + index)).clocks['mc-server']).toEqual({revision: A, since: START})
        }
        f.progress = 'ahead';
        expect((await f.tick(14)).clocks['mc-server'].since).toBe(f.now);
        await f.tick(37);
        expect(f.sends).toHaveLength(0);
        await f.tick(38);
        expect(f.sends[0].args.updates[0]).toMatchObject({revision: B, ageHours: 24});
        f.drift = {'kb-server': [A, 1], 'mc-server': [B, 0]};
        expect((await f.tick(39)).notice).toBeNull();
        await f.tick(63);
        expect(f.sends[1].args.updates[0].component).toBe('kb-server')
    });

    test('missed replies retry the fsynced recipient and task at most five times, including a restart', async () => {
        await f.tick(0);
        f.lost = true;
        await f.tick(24);
        f.start();
        f.agents.push(f.seat('@two'));
        f.asleep = {'@one': 'operator'};
        expect((await f.tick(25)).reason).toBe('recipient-unavailable');
        f.asleep = {};
        for (let hour = 26; hour <= 30; hour++) await f.tick(hour);
        expect(f.sends.map(s => s.notice.attempts)).toEqual([1, 2, 3, 4, 5]);
        for (const {args} of f.sends) expect(args).toMatchObject({to: '@one', episode: f.sends[0].args.episode, reminder: 0});
        expect(f.store.load().reason).toBe('attempt-limit');
        await f.tick(31);
        expect(f.warnings.filter(row => row.includes('attempt-limit'))).toHaveLength(1);
        expect(f.warnings.filter(row => row.includes('recipient-unavailable'))).toHaveLength(1)
    });

    test('only positive failure permits a single handoff and a lost answer can recover', async () => {
        await f.tick(0);
        f.lost = true;
        await f.tick(24);
        f.lost = false;
        f.start();
        await f.tick(25);
        for (const [i, state] of ['undelivered', 'unknown', 'skipped', 'pending'].entries()) {
            f.deliveries['MESSAGE:2'] = {state};
            expect((await f.tick(49 + i)).reason).toBe('delivery-unknown')
        }
        f.deliveries['MESSAGE:2'] = {state: 'failed'};
        f.agents.push(f.seat('@two'));
        await f.tick(53);
        expect(f.sends.map(s => s.args.to)).toEqual(['@one', '@one', '@two']);
        f.deliveries['MESSAGE:3'] = {state: 'failed'};
        expect((await f.tick(80)).reason).toBe('handoff-failed');
        expect(f.warnings.filter(row => row.includes('delivery-unknown'))).toHaveLength(1);
        expect(f.warnings.filter(row => row.includes('handoff-failed'))).toHaveLength(1)
    });

    for (const state of ['undelivered', 'skipped']) {
        test(`a committed read renews an overdue reminder after a day when dispatch is ${state}`, async () => {
            await f.tick(0);
            await f.tick(24);
            f.deliveries['MESSAGE:1'] = {state, readAt: new Date(START + 25 * HOUR).toISOString()};
            await f.tick(25);
            f.start();
            await f.tick(48);
            expect(f.sends).toHaveLength(1);
            await f.tick(49);
            expect(f.sends[1].args).toMatchObject({to: '@one', reminder: 1, episode: f.sends[0].args.episode});
            expect(f.store.load().clocks['mc-server'].since).toBe(START)
        })
    }

    test('rotate independent episodes over eligible peers while excluding reserved seats', async () => {
        f.agents = [f.seat('@neo-fable-held')];
        await f.tick(0);
        expect((await f.tick(24)).reason).toBe('no-eligible-seat');
        f.agents.push(f.seat('@one'), f.seat('@two'));
        for (let hour = 25; hour < 25 + 8 * 26; hour += 26) {
            await f.tick(hour);
            f.drift['mc-server'][1] = 0;
            await f.tick(hour + 1);
            f.drift['mc-server'][1] = 2;
            await f.tick(hour + 2)
        }
        expect(f.sends).toHaveLength(8);
        expect(new Set(f.sends.map(s => s.args.to))).toEqual(new Set(['@one', '@two']))
    });

    test('product-only drift waits for an eligible locally managed peer', async () => {
        f.drift = {};
        f.generation = {identity: [C, A]};
        f.versions[C] = 9;
        await f.tick(0);
        const invalid = [
            {state: 'dark'}, {state: 'benched'}, {participationStatus: 'operator_benched'}, {suspended: true},
            {sleep: {wakeAt: 'operator'}}, {wake: {state: 'unavailable'}},
            {capacity: {state: 'observed', windows: [{percentUsed: 100}]}}
        ];
        for (const [i, row] of invalid.entries()) {
            f.agents = [f.seat('@one', row), f.seat('@unmanaged')];
            expect((await f.tick(24 + i)).reason).toBe('no-eligible-seat')
        }
        f.agents = [f.seat('@two')];
        await f.tick(32);
        expect(f.sends.map(s => s.args.to)).toEqual(['@two'])
    });

    test('a verified rollback keeps its original clock and reports the version actually running', async () => {
        await f.tick(0);
        f.drift = {'mc-server': [B, 4]};
        f.versions[B] = 4;
        f.progress = 'behind';
        expect((await f.tick(24)).clocks['mc-server']).toEqual({revision: A, since: START});
        expect(f.sends[0].args.updates[0]).toEqual({component: 'mc-server', revision: B, behindBy: 4, ageHours: 24})
    });

    test('there is no send across a failed durable write or a mid-pulse disable', async () => {
        await f.tick(0);
        const save = f.store.save;
        f.service.store = {...f.store, save() { throw new Error('disk full') }};
        await f.tick(24);
        f.service.store = {...f.store, save};
        f.service.readPresence = () => { f.enabled = false; return {agents: f.agents} };
        expect((await f.tick(25)).reason).toBe('disabled');
        expect(f.sends).toHaveLength(0)
    });

    test('shutdown joins a single observation without admitting or overwriting a disabled reading', async () => {
        await f.tick(0);
        f.now += 24 * HOUR;
        const gate = Promise.withResolvers();
        f.service.readDeployment = () => gate.promise;
        const pending = f.service.pulse();
        expect(f.service.pulse()).toBe(pending);
        const drained = f.service.stop();
        gate.resolve({state: 'unavailable'});
        await drained;
        expect(f.store.load().checkedAt).toBe(START);
        expect(f.sends).toHaveLength(0)
    });

    test('the wake receiver and host edge are measured from the commit each started from, and current clears only its own clock', async () => {
        f.drift = {'kb-server': [A, 2]};
        f.versions = {[A]: 4, [B]: 0};
        f.processStarts = {'wake-receiver': A, 'host-edge': B};
        await f.tick(0);
        await f.tick(24);
        expect(f.sends).toHaveLength(1);
        expect(f.sends[0].args.updates.map(u => u.component)).toEqual(['kb-server', 'wake-receiver']);
        expect(f.sends[0].args.updates[1]).toEqual({component: 'wake-receiver', revision: A, behindBy: 4, ageHours: 24});

        // The receiver catches up while the knowledge base stays behind: only its own clock clears.
        f.versions[A] = 0;
        f.processStarts['wake-receiver'] = B;
        const state = await f.tick(25);
        expect(Object.keys(state.clocks)).toEqual(['kb-server']);
        expect(state.readings['wake-receiver']).toEqual({revision: B, behindBy: 0});
        expect(state.readings['host-edge']).toEqual({revision: B, behindBy: 0})
    });

    for (const component of ['wake-receiver', 'host-edge']) {
        test(`${component}: an absent record, a record without a commit and a dead process all read unknown, starting no clock and clearing none`, async () => {
            f.drift = {};
            f.versions = {[A]: 3};
            await f.tick(0);
            // Unknown at cold start: no clock opened.
            expect((await f.tick(1)).clocks).toEqual({});

            f.processStarts = {[component]: A};
            const started = await f.tick(2);
            expect(started.clocks[component]).toEqual({revision: A, since: f.now});

            // Unknown readings: an absent record (empty), a record without a commit. Neither prompts
            // nor clears the measured clock, so the reminder still fires after 24 h from the start.
            f.processStarts = {};
            expect((await f.tick(3)).clocks[component]).toEqual(started.clocks[component]);
            f.processStarts = {[component]: null};
            expect((await f.tick(4)).clocks[component]).toEqual(started.clocks[component]);
            expect(f.sends).toHaveLength(0);
            await f.tick(25);
            expect(f.sends).toHaveLength(0);

            // Current clears only its own component.
            f.processStarts = {[component]: A};
            f.versions[A] = 0;
            const cleared = await f.tick(26);
            expect(cleared.clocks[component]).toBeUndefined();
            expect(cleared.readings[component]).toEqual({revision: A, behindBy: 0})
        })
    }

    test('a cold start with an unknown host reading opens no clock', async () => {
        f.drift = {};
        f.versions = {[A]: 3};
        await f.tick(0);
        expect((await f.tick(1)).clocks).toEqual({});
        await f.tick(24);
        expect(f.sends).toHaveLength(0)
    })
});
