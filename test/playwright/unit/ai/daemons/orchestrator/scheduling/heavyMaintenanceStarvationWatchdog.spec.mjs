import {test, expect} from '@playwright/test';
import fs             from 'fs';
import os             from 'os';
import path           from 'path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import {
    describeHolderYield,
    describeStarvationReceiptReachability,
    evaluateWaiterStarvation,
    findFailingTasks,
    getDueTask
} from '../../../../../../../ai/daemons/orchestrator/scheduling/heavyMaintenanceStarvationWatchdog.mjs';
import {listActiveWaitersSync} from '../../../../../../../ai/daemons/orchestrator/services/heavyMaintenanceWaiterLedger.mjs';
import {TaskStateService}      from '../../../../../../../ai/daemons/orchestrator/services/TaskStateService.mjs';

const HOUR = 60 * 60 * 1000;

function waiterEntry({taskName, deferredSince, updatedAt = deferredSince, priorityZero = false, bootstrapCritical = false, reasonCode = null, blockingTaskName = null}) {
    return {taskName, deferredSince, updatedAt, priorityZero, bootstrapCritical, reasonCode, blockingTaskName, pid: 4242};
}

test.describe('orchestrator/scheduling/heavyMaintenanceStarvationWatchdog (#17049 / #16561)', () => {
    test('a waiter deferred past the bound degrades with the full receipt (#17049 AC1)', () => {
        const now        = 10 * HOUR;
        const evaluation = evaluateWaiterStarvation({
            ledgerReading: {
                waiters: [
                    waiterEntry({taskName: 'backup', deferredSince: new Date(now - 2 * HOUR).toISOString(), priorityZero: true}),
                    waiterEntry({taskName: 'summary', deferredSince: new Date(now - 10 * 60 * 1000).toISOString()})
                ],
                unreadable: []
            },
            now,
            degradeAfterMs: HOUR,
            leaseHolder   : 'dream'
        });

        expect(evaluation.posture).toBe('degraded');
        expect(evaluation.degraded).toBe(true);
        expect(evaluation.waiterCount).toBe(2);
        expect(evaluation.breaches).toHaveLength(1);
        // Exact-shape on purpose: the receipt is a contract, so a field arriving or leaving must be a
        // deliberate change. A fixture supplying no cause reads `null` — never a guessed one.
        expect(evaluation.breaches[0]).toEqual({
            taskName         : 'backup',
            priorityZero     : true,
            bootstrapCritical: false,
            deferredSince    : new Date(now - 2 * HOUR).toISOString(),
            starvedForMs     : 2 * HOUR,
            leaseHolder      : 'dream',
            reasonCode       : null,
            blockingTaskName : null,
            leaseOwner       : null,
            leaseStatus      : null
        });
    });

    test('a deferred core-corpus projection becomes a named starvation breach rather than silent staleness (#17627)', () => {
        const now           = 10 * HOUR;
        const deferredSince = new Date(now - 5 * HOUR).toISOString();
        const evaluation    = evaluateWaiterStarvation({
            ledgerReading: {
                waiters   : [waiterEntry({taskName: 'core-corpus-projection', deferredSince})],
                unreadable: []
            },
            now,
            degradeAfterMs: 4 * HOUR,
            leaseHolder   : 'backup'
        });

        expect(evaluation).toMatchObject({
            posture : 'degraded',
            breaches: [{
                taskName    : 'core-corpus-projection',
                deferredSince,
                starvedForMs: 5 * HOUR,
                leaseHolder : 'backup'
            }]
        });
    });

    test('the degrade clears on acquisition — recomputed from the live ledger, never latched (#17049 AC3)', () => {
        const now      = 10 * HOUR;
        const breacher = waiterEntry({taskName: 'backup', deferredSince: new Date(now - 2 * HOUR).toISOString(), priorityZero: true});

        // Check N: the waiter is starved past the bound.
        expect(evaluateWaiterStarvation({
            ledgerReading : {waiters: [breacher], unreadable: []},
            now,
            degradeAfterMs: HOUR,
            leaseHolder   : 'dream'
        }).degraded).toBe(true);

        // Check N+1: the waiter acquired, so `clearWaiterSync` removed its entry — the identical
        // evaluation over the live ledger reads green with no state to clear.
        const cleared = evaluateWaiterStarvation({
            ledgerReading : {waiters: [], unreadable: []},
            now           : now + 60000,
            degradeAfterMs: HOUR,
            leaseHolder   : 'backup'
        });

        expect(cleared.posture).toBe('healthy');
        expect(cleared.degraded).toBe(false);
        expect(cleared.breaches).toEqual([]);
    });

    test('stale and corrupt ledger entries never reach the breach scan — proven through the REAL ledger read (#17049 AC3/AC4)', () => {
        const now          = 10 * HOUR;
        const staleAfterMs = 6 * HOUR;
        const files        = {
            'fresh.json' : JSON.stringify(waiterEntry({taskName: 'summary', deferredSince: new Date(now - 30 * 60 * 1000).toISOString(), updatedAt: new Date(now - 60000).toISOString()})),
            // A dead waiter: deferred long past the degrade bound, but its heartbeat stopped past the
            // ledger TTL — expiry drops it BEFORE evaluation, so a corpse cannot hold health red.
            'stale.json' : JSON.stringify(waiterEntry({taskName: 'backup', deferredSince: new Date(now - 9 * HOUR).toISOString(), updatedAt: new Date(now - 7 * HOUR).toISOString(), priorityZero: true})),
            'broken.json': '{not json'
        };
        const fsModule = {
            readdirSync : () => Object.keys(files),
            readFileSync: filePath => {
                const name = Object.keys(files).find(candidate => String(filePath).endsWith(candidate));
                return files[name];
            }
        };

        const ledgerReading = listActiveWaitersSync({leasePath: '/tmp/lease/heavy.lease', staleAfterMs, fsModule, now});

        expect(ledgerReading.waiters.map(entry => entry.taskName)).toEqual(['summary']);
        expect(ledgerReading.unreadable).toEqual(['broken.json']);

        const evaluation = evaluateWaiterStarvation({ledgerReading, now, degradeAfterMs: HOUR, leaseHolder: null});

        // One clean waiter under the bound beside one unreadable file: nothing breached, but the
        // reading cannot assert green — unknown, which never authorizes degradation.
        expect(evaluation.posture).toBe('unknown');
        expect(evaluation.degraded).toBe(false);
        expect(evaluation.waiterCount).toBe(1);
        expect(evaluation.unreadableCount).toBe(1);
    });

    test('a readable breach beside unreadable noise still degrades — readable evidence wins (#17049)', () => {
        const now        = 10 * HOUR;
        const evaluation = evaluateWaiterStarvation({
            ledgerReading: {
                waiters   : [waiterEntry({taskName: 'backup', deferredSince: new Date(now - 2 * HOUR).toISOString(), priorityZero: true})],
                unreadable: ['broken.json']
            },
            now,
            degradeAfterMs: HOUR,
            leaseHolder   : 'dream'
        });

        expect(evaluation.posture).toBe('degraded');
        expect(evaluation.breaches).toHaveLength(1);
        expect(evaluation.unreadableCount).toBe(1);
    });

    test('a fully corrupt ledger fails OPEN to green with the skip surfaced, never a throw (#17049 AC4)', () => {
        const now      = 10 * HOUR;
        const fsModule = {
            readdirSync : () => ['a.json', 'b.json'],
            readFileSync: () => '<<corrupt>>'
        };

        const ledgerReading = listActiveWaitersSync({leasePath: '/tmp/lease/heavy.lease', staleAfterMs: 6 * HOUR, fsModule, now});
        const evaluation    = evaluateWaiterStarvation({ledgerReading, now, degradeAfterMs: HOUR, leaseHolder: 'dream'});

        expect(evaluation.posture).toBe('unknown');
        expect(evaluation.degraded).toBe(false);
        expect(evaluation.waiterCount).toBe(0);
        expect(evaluation.unreadableCount).toBe(2);
    });

    test('a non-positive or non-finite bound disables the degrade — fail-open, never fail-loud', () => {
        const now     = 10 * HOUR;
        const starved = {waiters: [waiterEntry({taskName: 'backup', deferredSince: new Date(0).toISOString()})], unreadable: []};

        for (const degradeAfterMs of [0, -1, NaN, undefined]) {
            const evaluation = evaluateWaiterStarvation({ledgerReading: starved, now, degradeAfterMs});

            expect(evaluation.posture).toBe('disabled');
            expect(evaluation.degraded).toBe(false);
            expect(evaluation.breaches).toEqual([]);
        }
    });

    test('getDueTask fires on cadence and treats <= 0 as disabled', () => {
        expect(getDueTask({
            state                                    : {lastRunAt: 0},
            now                                      : 600000,
            heavyMaintenanceStarvationWatchdogCheckMs: 600000
        })).toEqual({
            taskName: 'heavy-maintenance-starvation-watchdog',
            source  : 'periodic-health-check',
            reason  : 'periodic-health-check:600000'
        });

        expect(getDueTask({
            state                                    : {lastRunAt: 0},
            now                                      : 599999,
            heavyMaintenanceStarvationWatchdogCheckMs: 600000
        })).toBeNull();

        expect(getDueTask({
            state                                    : {lastRunAt: 0},
            now                                      : 999999999,
            heavyMaintenanceStarvationWatchdogCheckMs: 0
        })).toBeNull();
    });
});

test.describe('describeStarvationReceiptReachability — the producer/consumer pairing (#17290)', () => {
    test('the shipped pair is UNREACHABLE: 10min restamp against a 2min window', () => {
        const result = describeStarvationReceiptReachability({checkMs: 600000, staleAfterMs: 120000});

        expect(result.reachable).toBe(false);
        // 8 of every 10 minutes a stamped verdict is already stale — the measured duty cycle.
        expect(result.unreadableMs).toBe(480000);
    });

    test('the derived default is reachable and leaves no unreadable gap', () => {
        const result = describeStarvationReceiptReachability({checkMs: 600000, staleAfterMs: 1200000});

        expect(result.reachable).toBe(true);
        expect(result.unreadableMs).toBe(0);
    });

    test('a window EQUAL to the cadence is the floor — reachable, with zero slack', () => {
        expect(describeStarvationReceiptReachability({checkMs: 600000, staleAfterMs: 600000})).toMatchObject({
            reachable: true, unreadableMs: 0
        });

        expect(describeStarvationReceiptReachability({checkMs: 600000, staleAfterMs: 599999})).toMatchObject({
            reachable: false, unreadableMs: 1
        });
    });

    test('a DISABLED producer is reachable by definition — a verdict never stamped cannot go unread', () => {
        expect(describeStarvationReceiptReachability({checkMs: 0, staleAfterMs: 0})).toMatchObject({
            reachable: true, unreadableMs: 0
        });

        expect(describeStarvationReceiptReachability({checkMs: -1, staleAfterMs: 120000})).toMatchObject({
            reachable: true
        });
    });

    test('non-finite input fails closed rather than passing on a NaN comparison', () => {
        for (const pair of [{checkMs: NaN, staleAfterMs: 120000}, {checkMs: 600000, staleAfterMs: undefined}]) {
            expect(describeStarvationReceiptReachability(pair).reachable).toBe(false);
        }
    });
});

// `leaseHolder` describes ONE of the three classes that can register a waiter (`lease-held`,
// `backpressure`, `yield-to-waiter`), so a holder-only breach cannot say why any waiter is waiting.
test.describe('the waiter\'s OWN cause reaches the breach (#239)', () => {
    const NOW = Date.parse('2026-08-30T00:00:00.000Z'),
          OLD = new Date(NOW - 4 * HOUR).toISOString(),

          evaluate = (waiters, extra = {}) => evaluateWaiterStarvation({
              ledgerReading : {waiters, unreadable: []},
              now           : NOW,
              degradeAfterMs: HOUR,
              ...extra
          });

    test('two waiters with the SAME null holder are distinguishable by their own reason codes', () => {
        const {breaches} = evaluate([
            waiterEntry({taskName: 'dream',  deferredSince: OLD, reasonCode: 'heavy-maintenance-lease-held'}),
            waiterEntry({taskName: 'kbSync', deferredSince: OLD, reasonCode: 'heavy-maintenance-backpressure', blockingTaskName: 'summary'})
        ], {leaseHolder: null});

        // The field that used to be the only causal one is identical across both.
        expect(breaches.map(b => b.leaseHolder)).toEqual([null, null]);

        // The field that discriminates them is not.
        expect(breaches.map(b => b.reasonCode))
            .toEqual(['heavy-maintenance-lease-held', 'heavy-maintenance-backpressure']);
        expect(breaches[1].blockingTaskName).toBe('summary');
    });

    test('a waiter whose cause was never recorded reports null, never a guessed one', () => {
        const {breaches} = evaluate([waiterEntry({taskName: 'dream', deferredSince: OLD})], {leaseHolder: 'summary'});

        // An entry written before the field existed still reads — the ledger projects the whole
        // entry rather than an allowlist — and its unknown cause stays unknown.
        expect(breaches[0].reasonCode).toBe(null);
        expect(breaches[0].blockingTaskName).toBe(null);
        expect(breaches[0].leaseHolder).toBe('summary');
    });

    // `leaseStatus` qualifies a null holder, but it lands on the maintenance block —
    // so the two halves of "why is nothing running" lived on different objects.
    test('the holder-side discriminator travels WITH the breach, not beside it', () => {
        const {breaches, leaseStatus} = evaluate(
            [waiterEntry({taskName: 'dream', deferredSince: OLD, reasonCode: 'heavy-maintenance-lease-held'})],
            {leaseHolder: null, leaseStatus: 'stale'}
        );

        expect(breaches[0].leaseStatus).toBe('stale');
        expect(leaseStatus).toBe('stale');
    });

    // 🔴 THE FALSIFIER THIS EXISTS TO ENABLE. A payload whose breaches report a null holder and no
    // cause must not be readable as a lease finding. If this passes while every causal field is
    // absent, the exposure did not do its job.
    test('a holder-only breach carries no evidence for ANY specific mechanism', () => {
        const {breaches} = evaluate([waiterEntry({taskName: 'dream', deferredSince: OLD})], {leaseHolder: null});
        const causal     = ['reasonCode', 'blockingTaskName', 'leaseStatus'].filter(k => breaches[0][k] != null);

        // Nothing here identifies a mechanism — and the shape says so explicitly rather than
        // leaving `leaseHolder: null` to be read as "the lease is the problem".
        expect(causal).toEqual([]);
        expect(breaches[0].leaseHolder).toBe(null);
    });
});

// The OpenAPI block is the contract a plane consumer reads instead of this source, so advertising
// fewer fields than the breach carries fails nothing — it just makes `reasonCode` undiscoverable.
// Guarded by comparison, not by a comment.
test.describe('the published breach schema equals the shipped breach (#239)', () => {
    test('every field the evaluator emits is advertised, and nothing is advertised that it does not emit', async () => {
        const {parse} = await import('yaml'),
              fs      = (await import('node:fs')).default,
              url     = await import('node:url'),
              here    = url.fileURLToPath(import.meta.url),
              root    = here.slice(0, here.indexOf('/test/playwright/')),
              doc     = parse(fs.readFileSync(`${root}/ai/mcp/server/memory-core/openapi.yaml`, 'utf8'));

        function findBreachSchema(node) {
            if (node && typeof node === 'object') {
                if (typeof node.description === 'string' && node.description.startsWith('Starved-waiter receipt')) return node;

                for (const key of Object.keys(node)) {
                    const found = findBreachSchema(node[key]);
                    if (found) return found
                }
            }

            return null
        }

        const schema = findBreachSchema(doc);

        // Positive control: a walk that found nothing would make both comparisons below vacuous.
        expect(schema, 'breach schema not found in openapi.yaml').toBeTruthy();

        const now        = Date.parse('2026-08-30T12:00:00.000Z'),
              evaluation = evaluateWaiterStarvation({
                  ledgerReading : {waiters: [{
                      taskName        : 'tenant-repo-sync',
                      priorityZero    : true,
                      deferredSince   : new Date(now - 4 * 60 * 60 * 1000).toISOString(),
                      updatedAt       : new Date(now).toISOString(),
                      reasonCode      : 'heavy-maintenance-lease-held',
                      blockingTaskName: null,
                      leaseOwner      : 'dream'
                  }], unreadable: []},
                  now,
                  degradeAfterMs: 30 * 60 * 1000,
                  leaseHolder   : 'dream',
                  leaseStatus   : 'active'
              });

        const emitted    = Object.keys(evaluation.breaches[0]).sort(),
              advertised = Object.keys(schema.items.properties).sort();

        expect(advertised).toEqual(emitted)
    })
});

test.describe('describeHolderYield — the holder’s last cycle rides the receipt (#415)', () => {
    const NULLS = {taskName: null, leaseYielded: null, observedYieldCause: null, cycleAt: null};

    test('a holder that records its yield facts is read from its task state, with the cycle time', () => {
        expect(describeHolderYield({
            leaseHolder  : 'tenant-repo-sync:scheduler',
            readTaskState: name => name === 'tenant-repo-sync'
                ? {lastCompletionAt: '2026-09-22T21:58:00.000Z', lastCompletion: {status: 'yielded', leaseYielded: true, observedYieldCause: 'lease'}}
                : undefined
        })).toEqual({
            taskName          : 'tenant-repo-sync',
            leaseYielded      : true,
            observedYieldCause: 'lease',
            cycleAt           : '2026-09-22T21:58:00.000Z'
        })
    });

    test('a holder that records nothing yields every field as null — present, never absent', () => {
        const forDream = describeHolderYield({
            leaseHolder  : 'dream',
            readTaskState: () => ({lastCompletionAt: '2026-09-22T20:00:00.000Z'})
        });

        expect(Object.keys(forDream).sort()).toEqual(Object.keys(NULLS).sort());
        expect(forDream).toMatchObject({taskName: 'dream', leaseYielded: null, observedYieldCause: null, cycleAt: '2026-09-22T20:00:00.000Z'});
        expect(describeHolderYield({leaseHolder: 'kbSync', readTaskState: () => undefined})).toEqual({...NULLS, taskName: 'kbSync'})
    });

    test('no holder, no reader, or mistyped facts all resolve to nulls rather than guesses', () => {
        expect(describeHolderYield({leaseHolder: null, readTaskState: () => ({lastCompletion: {leaseYielded: true}})})).toEqual(NULLS);
        expect(describeHolderYield({leaseHolder: 'tenant-repo-sync'})).toEqual({...NULLS, taskName: 'tenant-repo-sync'});
        expect(describeHolderYield({
            leaseHolder  : 'tenant-repo-sync:manual',
            readTaskState: () => ({lastCompletionAt: 'not-a-date', lastCompletion: {leaseYielded: 'yes', observedYieldCause: ''}})
        })).toEqual({...NULLS, taskName: 'tenant-repo-sync'});
        // The writer stamps an ISO string; a number here is somebody else's clock, not this contract.
        expect(describeHolderYield({leaseHolder: 'tenant-repo-sync', readTaskState: () => ({lastCompletionAt: Date.now()})}).cycleAt).toBe(null)
    });

    test('a record persisted before the stamp existed carries its facts with a null cycleAt', () => {
        expect(describeHolderYield({
            leaseHolder  : 'tenant-repo-sync',
            readTaskState: () => ({lastSuccessAt: '2026-09-22T20:00:00.000Z', lastCompletion: {leaseYielded: false, observedYieldCause: 'slice'}})
        })).toEqual({taskName: 'tenant-repo-sync', leaseYielded: false, observedYieldCause: 'slice', cycleAt: null})
    });

    test('composed with the REAL task-state writer, cycleAt is the stamp of the mark that wrote the facts — completed, failed and skipped alike', () => {
        const
            dir     = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-holder-yield-')),
            options = {stateFile: path.join(dir, 'task-state.json'), taskDefinitions: {'tenant-repo-sync': {name: 'tenant-repo-sync'}}, writeLogFn: () => {}},
            service = Neo.create(TaskStateService, options),
            read    = () => describeHolderYield({leaseHolder: 'tenant-repo-sync:scheduler', readTaskState: name => service.getTaskState(name)}),
            stamp   = () => JSON.parse(fs.readFileSync(options.stateFile, 'utf8'))['tenant-repo-sync'].lastCompletionAt;

        service.configure(options);

        try {
            expect(read(), 'a task that never finished a cycle').toEqual({...NULLS, taskName: 'tenant-repo-sync'});

            const before = Date.now();
            service.markCompleted('tenant-repo-sync', {status: 'yielded', leaseYielded: true, observedYieldCause: 'lease'});
            const completed = read();
            expect(completed).toEqual({taskName: 'tenant-repo-sync', leaseYielded: true, observedYieldCause: 'lease', cycleAt: stamp()});
            expect(Date.parse(completed.cycleAt)).toBeGreaterThanOrEqual(before);

            service.markFailed('tenant-repo-sync', 1, {status: 'failed', leaseYielded: true, observedYieldCause: 'slice'});
            const failed = read();
            expect(failed).toEqual({taskName: 'tenant-repo-sync', leaseYielded: true, observedYieldCause: 'slice', cycleAt: stamp()});
            expect(Date.parse(failed.cycleAt)).toBeGreaterThanOrEqual(Date.parse(completed.cycleAt));

            // A skip has no disposition clock of its own in the writer, and it clears the facts: the
            // stamp still moves with it, so the reader dates THIS cycle rather than the last success.
            service.markSkipped('tenant-repo-sync');
            const skipped = read();
            expect(skipped).toEqual({taskName: 'tenant-repo-sync', leaseYielded: null, observedYieldCause: null, cycleAt: stamp()});
            expect(Date.parse(skipped.cycleAt)).toBeGreaterThanOrEqual(Date.parse(failed.cycleAt));
            expect(service.getTaskState('tenant-repo-sync').lastSuccessAt, 'the success clock did not move — the stamp is not an alias of it').toBe(completed.cycleAt)
        } finally {
            fs.rmSync(dir, {recursive: true, force: true})
        }
    })
});

test.describe('findFailingTasks — a task that runs and always fails never waits', () => {
    test('over the REAL task-state writer: named past the bound, silent once anything ended better', async () => {
        const
            bound   = 20,
            dir     = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-failing-tasks-')),
            options = {stateFile: path.join(dir, 'task-state.json'), taskDefinitions: {backup: {}, summary: {}}, writeLogFn: () => {}},
            service = Neo.create(TaskStateService, options),
            find    = () => findFailingTasks({taskStates: service.getState(), degradeAfterMs: bound}),
            names   = () => find().map(task => task.taskName),
            later   = () => new Promise(resolve => setTimeout(resolve, bound + 10));

        service.configure(options);

        try {
            expect(names(), 'nothing ran yet').toEqual([]);

            service.markFailed('summary', 1);
            service.markSpawnFailed('backup');
            const failingSince = service.getTaskState('summary').lastErrorAt;

            await later();
            expect(names(), 'one failure is no streak, however old it is').toEqual([]);

            service.markFailed('summary', 1);
            service.markSpawnFailed('backup');
            expect(names(), 'a start that throws counts as well').toEqual(['backup', 'summary']);
            expect(find()[1]).toEqual({taskName: 'summary', failingSince, lastErrorAt: service.getTaskState('summary').lastErrorAt});
            expect(findFailingTasks({taskStates: service.getState(), degradeAfterMs: 0}), 'the bound is off').toEqual([]);

            for (const [taskName, end] of [['backup', 'markReady'], ['summary', 'markSkipped']]) {
                const
                    windowOpened = service.getTaskState(taskName).failureStreakStartedAt,
                    named        = () => find().find(task => task.taskName === taskName);

                await later();
                service[end](taskName);
                expect(named(), `${end} ends it`).toBeUndefined();

                await later();
                service.markFailed(taskName, 1);
                expect(named(), `one failure after ${end} is no streak`).toBeUndefined();

                const {lastErrorAt} = service.getTaskState(taskName);

                await later();
                service.markFailed(taskName, 1);
                expect(named(), `counted from the first failure after ${end}`)
                    .toEqual({taskName, failingSince: lastErrorAt, lastErrorAt: service.getTaskState(taskName).lastErrorAt});
                expect(service.getTaskState(taskName).failureStreakStartedAt, 'the retry window of the backup keeps its start').toBe(windowOpened)
            }

            service.markCompleted('summary');
            expect(names()).toEqual(['backup'])
        } finally {
            fs.rmSync(dir, {recursive: true, force: true})
        }
    })
});
