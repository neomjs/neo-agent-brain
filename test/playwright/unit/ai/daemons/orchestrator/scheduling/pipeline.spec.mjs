import {test, expect}                   from '@playwright/test';
import fs                               from 'fs-extra';
import os                               from 'node:os';
import path                             from 'node:path';
import Neo                              from 'neo.mjs/src/Neo.mjs';
import * as core                        from 'neo.mjs/src/core/_export.mjs';
import {TASK_REGISTRY}                  from '../../../../../../../ai/daemons/orchestrator/scheduling/registry.mjs';
import {MaintenanceBackpressureService} from '../../../../../../../ai/daemons/orchestrator/services/MaintenanceBackpressureService.mjs';
import {registerWaiterSync}             from '../../../../../../../ai/daemons/orchestrator/services/heavyMaintenanceWaiterLedger.mjs';
import {
    buildOrchestratorSchedulingOptions,
    buildSchedulingContext,
    buildTaskStalenessMeta,
    executeCandidate,
    runSchedulingPipeline,
    TASK_STALENESS_CADENCE_KEY,
    RECOGNIZED_DEFERRAL_REASON_CODES
} from '../../../../../../../ai/daemons/orchestrator/scheduling/pipeline.mjs';

function makeContext(overrides = {}) {
    return buildSchedulingContext({
        db       : {},
        state    : {},
        now      : 1_000,
        intervals: {},
        enables  : {},
        hooks    : {},
        ...overrides
    });
}

function makeCandidateDescriptor({
    taskName = 'summary',
    executionKind = 'supervised-child-process',
    maintenanceClass = 'heavy',
    trigger = {reason: `${taskName}-reason`}
} = {}) {
    return {
        taskName,
        executionKind,
        maintenanceClass,
        backpressure: maintenanceClass === 'heavy' ? 'exclusive-heavy' : 'none',
        dependencies: [],
        getDueTask  : () => trigger
    };
}

function makeServices(overrides = {}) {
    return {
        conceptDiscoveryService: {
            runMessageConceptHarvest: () => Promise.resolve({})
        },
        remDigestion: {
            executeRemCycle: () => Promise.resolve({status: 'completed'})
        },
        goldenPathSynthesizer: {
            synthesizeGoldenPath: () => Promise.resolve({
                status      : 'completed',
                wroteHandoff: true
            })
        },
        healthService: {
            recordTaskOutcome() {}
        },
        maintenanceBackpressureService: {
            acquireLeaseAndExecute({executeFn, taskName, reason, onSuccess, activeHeavyTask}) {
                return executeFn(taskName, reason, onSuccess, {activeHeavyTask});
            },
            executeWithGoldenPathDependencyGate({executeFn, taskName, reason}) {
                return executeFn(taskName, reason);
            },
            getActiveHeavyMaintenanceTask() { return null; },
            isHeavyMaintenanceTask() { return false; },
            recordDeferral() {}
        },
        primaryRepoSyncService: {
            runTask: () => true
        },
        processSupervisorService: {
            runTask: () => true
        },
        swarmHeartbeatService: {
            pulse: () => Promise.resolve()
        },
        taskStateService: {
            getTaskState: () => null,
            markCompleted() {},
            markFailed() {},
            markSkipped() {},
            markStarted() {}
        },
        tenantRepoSyncService: {
            runTask: () => true
        },
        ...overrides
    };
}

function makeRuntime(overrides = {}) {
    return {
        goldenPathRepoEnrichmentEnabled: true,
        primaryDevSyncRootsConfig      : null,
        tenantRepoSyncGlobalCadenceMs  : 10_000,
        tenantRepoSyncJitterRatio      : 0.1,
        remCycleBudgetMs               : 120_000,
        remConfiguredCadenceMs         : 3_600_000,
        remOverflowThreshold           : 0.8,
        writeLog                       : () => {},
        ...overrides
    };
}

function makeOrchestratorAdapterFixture(overrides = {}) {
    return {
        db              : {},
        taskStateService: {
            getState: () => ({})
        },
        writeLog                               : () => {},
        summaryGetDueTask                      : () => null,
        publishFocusItemsDefect                : () => Promise.resolve(),
        backupGetDueTask                       : () => null,
        graphLogCompactionGetDueTask           : () => null,
        primaryDevSyncGetDueTask               : () => null,
        tenantRepoSyncGetDueTask               : () => null,
        dreamGetDueTask                        : () => null,
        goldenPathGetDueTask                   : () => null,
        swarmHeartbeatGetDueTask               : () => null,
        embedDrainLivenessWatchdogGetDueTask   : () => null,
        conceptDiscoveryService                : {},
        remDigestion                           : {},
        goldenPathSynthesizer                  : {},
        healthService                          : {},
        maintenanceBackpressureService         : {},
        primaryRepoSyncService                 : {},
        processSupervisorService               : {},
        swarmHeartbeatService                  : {initFailed: false},
        tenantRepoSyncService                  : {},
        embedDrainLivenessAlarmDispatcher      : () => {},
        remConsolidationLivenessAlarmDispatcher: () => {},
        goldenPathRepoEnrichmentEnabled        : true,
        primaryDevSyncRootsConfig              : null,
        tenantRepoSyncGlobalCadenceMs          : 10_000,
        tenantRepoSyncJitterRatio              : 0.1,
        embedDrainLivenessWatchdogWalDir       : '/tmp/wal',
        embedDrainLivenessWatchdogThresholdMs  : 1_000,
        embedDaemonEnabled                     : true,
        remConsolidationWatchdogRunStateDir    : '/tmp/rem',
        remConsolidationWatchdogThresholdMs    : 2_000,
        temporalSummaryEnabled                 : false,
        temporalSummaryAggregationService      : {runCycle: async () => {}},
        ...overrides
    };
}

function makeAdapterConfig({dreamMs = 3_600_000, remBacklogCatchupCooldownMs = 300_000} = {}) {
    return {
        orchestrator: {
            intervals: {
                summarySweepMs                   : 1,
                kbSyncMs                         : 1,
                corpusProjectionMs               : 1,
                backupMs                         : 1,
                graphLogCompactionMs             : 1,
                primaryDevSyncMs                 : 1,
                tenantRepoSyncMs                 : 1,
                dreamMs,
                dreamCycleBudgetMs               : 120_000,
                messageConceptHarvestMs          : 1,
                dreamOverflowThreshold           : 0.8,
                remBacklogCatchupCooldownMs,
                goldenPathMs                     : 1,
                swarmHeartbeatMs                 : 1,
                embedDrainLivenessWatchdogCheckMs: 1,
                remConsolidationWatchdogCheckMs  : 1
            },
            tenantRepoSync: {
                sweepCadenceMs: 1,
                jitterRatio   : 0
            },
            communityReconciliation: {
                enabled: false
            },
            sessionRotation: {
                windowMs: 3 * 3_600_000
            }
        },
        temporalSummary: {
            aggregationIntervalMs: 1
        }
    };
}

test.describe('orchestrator/scheduling/pipeline (#11862/#11900)', () => {
    test('the summary descriptor receives the owning orchestrator mailbox method', async () => {
        const calls        = [], note = {subject: 'defect-note: handover is wrong missing receipt', body: 'source'},
              orchestrator = makeOrchestratorAdapterFixture({
                  publishFocusItemsDefect(value) {calls.push({owner: this, value}); return Promise.resolve('accepted');}
              }),
              options = buildOrchestratorSchedulingOptions({orchestrator, config: makeAdapterConfig(), now: 10, registry: []}),
              descriptor = TASK_REGISTRY.find(item => item.taskName === 'summary');
        let publisher;

        descriptor.getDueTask({...options.context, hooks: {...options.context.hooks,
            summaryGetDueTask(value) {publisher = value.publishFocusItemsDefect; return null;}
        }});
        expect(await publisher(note)).toBe('accepted');
        expect(calls).toEqual([{owner: orchestrator, value: note}]);
    });

    test('the summary descriptor reads handovers only inside the session-rotation window', () => {
        const now        = Date.parse('2026-11-14T15:20:00.000Z'),
              options    = buildOrchestratorSchedulingOptions({orchestrator: makeOrchestratorAdapterFixture(), config: makeAdapterConfig(), now, registry: []}),
              descriptor = TASK_REGISTRY.find(item => item.taskName === 'summary');
        let received;

        descriptor.getDueTask({...options.context, hooks: {...options.context.hooks,
            summaryGetDueTask(value) {received = value; return null;}
        }});
        expect(received.handoverSinceIso).toBe('2026-11-14T12:20:00.000Z');
    });

    test('buildOrchestratorSchedulingOptions wires the REM liveness active alarm and dream-ownership gate (#13839)', () => {
        const remDispatcher = () => {};
        const orchestrator  = makeOrchestratorAdapterFixture({
            remConsolidationLivenessAlarmDispatcher: remDispatcher
        });

        const enabledOptions = buildOrchestratorSchedulingOptions({
            orchestrator,
            config  : makeAdapterConfig({dreamMs: 3_600_000}),
            now     : 10,
            registry: []
        });

        expect(enabledOptions.services.remConsolidationLivenessAlarmDispatcher).toBe(remDispatcher);
        expect(enabledOptions.runtime.remConsolidationWatchdogAlarmEnabled).toBe(true);
        expect(enabledOptions.context.intervals.remBacklogCatchupCooldown).toBe(300_000);

        const disabledOptions = buildOrchestratorSchedulingOptions({
            orchestrator,
            config  : makeAdapterConfig({dreamMs: 0}),
            now     : 10,
            registry: []
        });

        expect(disabledOptions.runtime.remConsolidationWatchdogAlarmEnabled).toBe(false);
    });

    test('buildOrchestratorSchedulingOptions wires the temporal-summary cadence + enable (#14938)', () => {
        const orchestrator = makeOrchestratorAdapterFixture({temporalSummaryEnabled: true});

        const options = buildOrchestratorSchedulingOptions({
            orchestrator,
            config  : makeAdapterConfig(),
            now     : 10,
            registry: []
        });

        // cadence read from config.temporalSummary.aggregationIntervalMs; enable off the orchestrator's getter.
        // The supervised child runs the service in its own process — nothing is injected in-process here.
        expect(options.context.intervals.temporalSummary).toBe(1);
        expect(options.context.enables.temporalSummary).toBe(true);
    });

    test('executeCandidate dispatches temporal-summary as a supervised child THROUGH the heavy lease (#14938)', () => {
        let leasedTask = null, spawnedTask = null;

        const services = {
            // supervised-child heavy → executeSupervisedCandidate → executeWithMaintenance → acquireLeaseAndExecute → processSupervisorService.runTask
            processSupervisorService      : {runTask: taskName => { spawnedTask = taskName; return true }},
            maintenanceBackpressureService: {
                acquireLeaseAndExecute({taskName, executeFn}) { leasedTask = taskName; return executeFn(taskName, 'periodic-temporal-summary:1') }
            }
        };

        executeCandidate({
            candidate: {
                taskName  : 'temporal-summary',
                trigger   : {reason: 'periodic-temporal-summary:1'},
                descriptor: {executionKind: 'supervised-child-process', maintenanceClass: 'heavy'}
            },
            activeHeavyTask: {name: null},
            services,
            runtime        : {writeLog() {}}
        });

        // took the heavy lease (exclusive-heavy correctness) and SPAWNED the supervised child — not an in-process call
        expect(leasedTask).toBe('temporal-summary');
        expect(spawnedTask).toBe('temporal-summary');
    });

    // Composition witness for the bootstrap rank. Gating the rank at lease admission alone is not
    // enough: a yield there only makes the picked winner abstain, and because this pipeline
    // dispatches exactly one candidate per poll and returns, that promotes nobody — the starved
    // bootstrap lane is never dispatched and its waiter entry expires before it runs, producing a
    // dead window followed by the original ordering. These arms pin the rank to SELECTION, where it
    // determines what actually executes.
    test.describe('bootstrap-critical rank is applied at selection, not only at admission', () => {
        // dream is far more stale than tenant-repo-sync, so pure staleness picks dream.
        const bootstrapCompetitionFixture = () => ({
            registry: [
                makeCandidateDescriptor({taskName: 'dream'}),
                makeCandidateDescriptor({taskName: 'tenant-repo-sync'})
            ],
            context: makeContext({
                now      : 1_000_000,
                state    : {dream: {lastRunAt: 0}, 'tenant-repo-sync': {lastRunAt: 990_000}},
                intervals: {dream: 10_000, tenantRepoSync: 10_000}
            })
        });

        test('CONTROL — without the bootstrap oracle the more-stale REM lane wins the poll', () => {
            const started             = [];
            const {registry, context} = bootstrapCompetitionFixture();

            const result = runSchedulingPipeline({
                registry,
                context,
                services: makeServices({
                    processSupervisorService: {runTask(taskName) { started.push(taskName); return true }}
                }),
                runtime: makeRuntime()
            });

            // Establishes that the assertion below is not vacuous: staleness genuinely favours dream.
            expect(result.winner.taskName).toBe('dream');
            expect(started).toEqual(['dream']);
        });

        test('a registered bootstrap-critical lane is DISPATCHED over the more-stale REM lane', () => {
            const started             = [];
            const {registry, context} = bootstrapCompetitionFixture();

            const result = runSchedulingPipeline({
                registry,
                context,
                services: makeServices({
                    maintenanceBackpressureService: {
                        acquireLeaseAndExecute({executeFn, taskName, reason, onSuccess, activeHeavyTask}) {
                            return executeFn(taskName, reason, onSuccess, {activeHeavyTask});
                        },
                        executeWithGoldenPathDependencyGate({executeFn, taskName, reason}) {
                            return executeFn(taskName, reason);
                        },
                        getActiveHeavyMaintenanceTask() { return null },
                        isHeavyMaintenanceTask() { return false },
                        recordDeferral() {},
                        isBootstrapCriticalTask(taskName) { return taskName === 'tenant-repo-sync' }
                    },
                    processSupervisorService: {runTask(taskName) { started.push(taskName); return true }}
                }),
                runtime: makeRuntime()
            });

            // The bootstrap lane RUNS. A veto-only fix would leave `started`
            // empty and the winner unexecuted, which is indistinguishable from progress on a dashboard.
            expect(result.winner.taskName).toBe('tenant-repo-sync');
            expect(started).toEqual(['tenant-repo-sync']);
        });

        test('a throwing bootstrap oracle fails open to staleness ordering', () => {
            const {registry, context} = bootstrapCompetitionFixture();

            const result = runSchedulingPipeline({
                registry,
                context,
                services: makeServices({
                    maintenanceBackpressureService: {
                        acquireLeaseAndExecute({executeFn, taskName, reason, onSuccess, activeHeavyTask}) {
                            return executeFn(taskName, reason, onSuccess, {activeHeavyTask});
                        },
                        executeWithGoldenPathDependencyGate({executeFn, taskName, reason}) {
                            return executeFn(taskName, reason);
                        },
                        getActiveHeavyMaintenanceTask() { return null },
                        isHeavyMaintenanceTask() { return false },
                        recordDeferral() {},
                        isBootstrapCriticalTask() { throw new Error('manifest unreadable') }
                    }
                }),
                runtime: makeRuntime()
            });

            expect(result.winner.taskName).toBe('dream');
        });

        // A tenant slice outlasts the coverage snapshot's TTL, and the picker never evaluates a
        // running lane, so only the poll cadence can keep the snapshot fresh for the decision after it.
        test.describe('the coverage snapshot stays warm while the tenant lane runs', () => {
            function sliceSequence({warm}) {
                const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-coverage-'));

                // A first ingest whose first slice landed clean ranks ordinary.
                fs.writeFileSync(path.join(dataDir, 'tenant-repo-sync-revisions.json'), JSON.stringify({revisions: {
                    'a/one': {lastIngestedRev: null, partialProgressAt: 990_000, consecutiveFailures: 0}
                }}));

                const backpressure = Neo.create(MaintenanceBackpressureService, {
                    dataDir,
                    writeLog                           : () => {},
                    resolveConfiguredTenantRepoLabelsFn: async () => ['a/one']
                });

                // The snapshot the lane was judged by when its slice started, five minutes ago.
                backpressure.configuredTenantRepoLabels   = ['a/one'];
                backpressure.configuredTenantRepoLabelsAt = Date.now() - 5 * 60_000;

                const started  = [];
                const services = makeServices({
                    maintenanceBackpressureService: {
                        acquireLeaseAndExecute({executeFn, taskName, reason, onSuccess, activeHeavyTask}) {
                            return executeFn(taskName, reason, onSuccess, {activeHeavyTask});
                        },
                        executeWithGoldenPathDependencyGate({executeFn, taskName, reason}) {
                            return executeFn(taskName, reason);
                        },
                        getActiveHeavyMaintenanceTask() { return null },
                        isHeavyMaintenanceTask() { return true },
                        recordDeferral() {},
                        isBootstrapCriticalTask: taskName => backpressure.isBootstrapCriticalTask(taskName),
                        ...(warm && {warmConfiguredTenantRepoLabels: () => backpressure.warmConfiguredTenantRepoLabels()})
                    },
                    processSupervisorService: {runTask(taskName) { started.push(taskName); return true }}
                });
                const registry = [
                    makeCandidateDescriptor({taskName: 'dream'}),
                    makeCandidateDescriptor({taskName: 'tenant-repo-sync'})
                ];
                const poll = running => runSchedulingPipeline({
                    registry,
                    context: makeContext({
                        now      : 1_000_000,
                        state    : {dream: {lastRunAt: 0}, 'tenant-repo-sync': {lastRunAt: 990_000, running}},
                        intervals: {dream: 10_000, tenantRepoSync: 10_000},
                        enables  : {tenantRepoSync: true}
                    }),
                    services,
                    runtime: makeRuntime()
                });

                return {backpressure, started, poll}
            }

            test('the decision after a slice longer than the TTL goes to the starved waiter', async () => {
                const {backpressure, started, poll} = sliceSequence({warm: true});

                expect(poll(true).winner, 'mid-slice the heavy lane is held, so nothing is picked').toBeNull();
                await backpressure.configuredTenantRepoLabelsRefresh;

                expect(poll(false).winner.taskName).toBe('dream');
                expect(started).toEqual(['dream']);
                backpressure.destroy()
            });

            test('CONTROL — without the per-poll warm-up the expired snapshot re-grants the class', async () => {
                const {backpressure, poll} = sliceSequence({warm: false});

                poll(true);
                await backpressure.configuredTenantRepoLabelsRefresh;

                expect(poll(false).winner.taskName).toBe('tenant-repo-sync');
                await backpressure.configuredTenantRepoLabelsRefresh;
                backpressure.destroy()
            });

            // The snapshot also goes cold in the polls after the lane YIELDS: the lane is idle,
            // not running, and the expired snapshot's fail-safe re-granted rank 1b within a minute.
            test('an owned and enabled tenant lane warms the snapshot every poll; an unowned or disabled one never resolves coverage', () => {
                const warmed   = [];
                const services = makeServices({
                    maintenanceBackpressureService: {
                        ...makeServices().maintenanceBackpressureService,
                        warmConfiguredTenantRepoLabels: () => warmed.push(true)
                    }
                });
                const owned = [makeCandidateDescriptor({taskName: 'tenant-repo-sync'})];
                const poll  = ({registry = owned, enables = {tenantRepoSync: true}, state = {}} = {}) =>
                    runSchedulingPipeline({registry, context: makeContext({state, enables}), services, runtime: makeRuntime()});

                poll({registry: []});
                poll({enables: {}});
                poll({enables: {tenantRepoSync: false}, state: {'tenant-repo-sync': {running: true}}});
                expect(warmed, 'unowned or disabled: the resolver is never reached, running or not').toHaveLength(0);

                poll({state: {'tenant-repo-sync': {running: false}}});
                poll({state: {'tenant-repo-sync': {running: true}}});
                expect(warmed, 'owned and enabled: idle after a yield and mid-slice alike').toHaveLength(2);
            });
        });

        // A yield at admission only makes the picked winner abstain: the pipeline dispatches one
        // candidate per poll, so the waiter it stepped aside for was never dispatched and the next poll
        // re-picked the same winner. Promotion at selection is what runs it. The ledger keeps real
        // time, so these arms do too.
        test.describe('a starving waiter is promoted at selection (#504)', () => {
            const NOW = Date.now(), MIN = 60_000;

            function fairnessPoll({promote = true, waiterDeferredMs, manifest = null, registryNames = ['memory-summary-backfill', 'dream'], state}) {
                const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-waiter-'));

                if (manifest) {
                    fs.writeFileSync(path.join(dataDir, 'tenant-repo-sync-revisions.json'), JSON.stringify(manifest));
                }

                const backpressure = Neo.create(MaintenanceBackpressureService, {
                    dataDir,
                    writeLog                           : () => {},
                    resolveConfiguredTenantRepoLabelsFn: async () => ['a/one']
                });

                backpressure.configuredTenantRepoLabels   = ['a/one'];
                backpressure.configuredTenantRepoLabelsAt = NOW;

                registerWaiterSync({
                    leasePath    : backpressure.resolveHeavyMaintenanceLeasePath(),
                    taskName     : 'dream',
                    deferredSince: new Date(NOW - waiterDeferredMs).toISOString(),
                    reasonCode   : 'heavy-maintenance-backpressure',
                    now          : NOW
                });

                const started  = [];
                const services = makeServices({
                    maintenanceBackpressureService: {
                        ...makeServices().maintenanceBackpressureService,
                        isHeavyMaintenanceTask : () => true,
                        isBootstrapCriticalTask: taskName => backpressure.isBootstrapCriticalTask(taskName),
                        ...(promote && {findStarvingWaiterToPromote: options => backpressure.findStarvingWaiterToPromote(options)})
                    },
                    processSupervisorService: {runTask(taskName) { started.push(taskName); return true }}
                });
                const result = runSchedulingPipeline({
                    registry: registryNames.map(taskName => makeCandidateDescriptor({taskName})),
                    context : makeContext({
                        now      : NOW,
                        state,
                        intervals: {summarySweep: MIN, dream: 60 * MIN, tenantRepoSync: MIN},
                        enables  : {tenantRepoSync: true}
                    }),
                    services,
                    runtime: makeRuntime()
                });

                backpressure.destroy();

                return {result, started}
            }

            // The short-cadence lane out-scores the dream on staleness (3 cadences overdue against 1.5).
            const contention = {'memory-summary-backfill': {lastRunAt: NOW - 3 * MIN}, dream: {lastRunAt: NOW - 90 * MIN}};

            test('the poll dispatches the waiter the winner would have yielded to', () => {
                const {result, started} = fairnessPoll({waiterDeferredMs: 31 * MIN, state: contention});

                expect(result.winner.taskName).toBe('dream');
                expect(started).toEqual(['dream'])
            });

            test('CONTROL — without the promotion the short-cadence lane keeps the slot', () => {
                const {result} = fairnessPoll({promote: false, waiterDeferredMs: 31 * MIN, state: contention});

                expect(result.winner.taskName).toBe('memory-summary-backfill')
            });

            test('a waiter below the starvation bound is not promoted', () => {
                const {result} = fairnessPoll({waiterDeferredMs: 5 * MIN, state: contention});

                expect(result.winner.taskName).toBe('memory-summary-backfill')
            });

            test('the rank gate holds: a bootstrap-critical winner is not displaced by an ordinary waiter', () => {
                const {result} = fairnessPoll({
                    waiterDeferredMs: 31 * MIN,
                    registryNames   : ['tenant-repo-sync', 'dream'],
                    manifest        : {revisions: {'a/one': {lastIngestedRev: null, partialProgressAt: null, consecutiveFailures: 0}}},
                    state           : {'tenant-repo-sync': {lastRunAt: NOW - 2 * MIN}, dream: {lastRunAt: NOW - 90 * MIN}}
                });

                expect(result.winner.taskName).toBe('tenant-repo-sync')
            });

            test('a waiter that is not a candidate this poll is not promoted', () => {
                const {result} = fairnessPoll({waiterDeferredMs: 31 * MIN, registryNames: ['memory-summary-backfill'], state: contention});

                expect(result.winner.taskName).toBe('memory-summary-backfill')
            });
        });
    });

    test('reports descriptor errors and still dispatches the selected candidate', () => {
        const outcomes = [];
        const started  = [];
        const logs     = [];

        const result = runSchedulingPipeline({
            registry: [
                {
                    taskName: 'broken',
                    getDueTask() { throw new Error('boom'); }
                },
                makeCandidateDescriptor({taskName: 'summary'})
            ],
            context : makeContext(),
            services: makeServices({
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        outcomes.push({taskName, status, details});
                    }
                },
                processSupervisorService: {
                    runTask(taskName, reason) {
                        started.push({taskName, reason});
                        return true;
                    }
                }
            }),
            runtime: makeRuntime({
                writeLog(level, message) {
                    logs.push({level, message});
                }
            })
        });

        expect(result.errors).toHaveLength(1);
        expect(result.winner.taskName).toBe('summary');
        expect(outcomes).toContainEqual({
            taskName: 'broken',
            status  : 'failed',
            details : {phase: 'schedule', error: 'boom'}
        });
        expect(logs).toContainEqual({
            level  : 'ERROR',
            message: '[Orchestrator] broken scheduling failed: boom'
        });
        expect(started).toEqual([{taskName: 'summary', reason: 'summary-reason'}]);
    });

    test('records heavy-maintenance picker deferrals before selecting a winner', () => {
        const deferrals = [];

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({taskName: 'kbSync', maintenanceClass: 'heavy'})
            ],
            context : makeContext({
                state: {
                    summary: {running: true},
                    kbSync : {running: false}
                }
            }),
            services: makeServices({
                maintenanceBackpressureService: {
                    acquireLeaseAndExecute() { throw new Error('should not execute'); },
                    getActiveHeavyMaintenanceTask() { return 'summary'; },
                    isHeavyMaintenanceTask(taskName) { return taskName === 'summary'; },
                    recordDeferral(deferral) {
                        deferrals.push(deferral);
                    }
                }
            }),
            runtime: makeRuntime()
        });

        expect(result.winner).toBeNull();
        expect(deferrals).toEqual([{
            taskName        : 'kbSync',
            reasonCode      : 'heavy-maintenance-backpressure',
            reasonText      : 'kbSync-reason',
            blockingTaskName: 'summary'
        }]);
    });

    test('does not record picker deferral for miniSummary backfill while compatible kbSync runs (#13358)', () => {
        const deferrals = [];
        const started   = [];

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({taskName: 'memory-summary-backfill', maintenanceClass: 'heavy'})
            ],
            context : makeContext({
                state: {
                    kbSync                     : {running: true},
                    ['memory-summary-backfill']: {running: false}
                }
            }),
            services: makeServices({
                maintenanceBackpressureService: {
                    acquireLeaseAndExecute({executeFn, taskName, reason, onSuccess, activeHeavyTask}) {
                        return executeFn(taskName, reason, onSuccess, {activeHeavyTask});
                    },
                    getActiveHeavyMaintenanceTask() { return null; },
                    isHeavyMaintenanceTask(taskName) {
                        return taskName === 'kbSync' || taskName === 'memory-summary-backfill';
                    },
                    isHeavyMaintenanceConflict(taskName, otherTaskName) {
                        return !(taskName === 'memory-summary-backfill' && otherTaskName === 'kbSync');
                    },
                    recordDeferral(deferral) {
                        deferrals.push(deferral);
                    }
                },
                processSupervisorService: {
                    runTask(taskName, reason) {
                        started.push({taskName, reason});
                        return true;
                    }
                }
            }),
            runtime: makeRuntime()
        });

        expect(result.winner.taskName).toBe('memory-summary-backfill');
        expect(deferrals).toEqual([]);
        expect(started).toEqual([{
            taskName: 'memory-summary-backfill',
            reason  : 'memory-summary-backfill-reason'
        }]);
    });

    test('dispatches service-runner candidates through runtime-provided collaborators', () => {
        const calls = [];

        runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'tenant-repo-sync',
                    executionKind   : 'service-runner',
                    maintenanceClass: 'heavy'
                })
            ],
            context : makeContext(),
            services: makeServices({
                tenantRepoSyncService: {
                    runTask(config) {
                        calls.push(config);
                        return true;
                    }
                }
            }),
            runtime: makeRuntime({
                tenantRepoSyncGlobalCadenceMs: 25_000,
                tenantRepoSyncJitterRatio    : 0.25
            })
        });

        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
            taskName       : 'tenant-repo-sync',
            reason         : 'tenant-repo-sync-reason',
            globalCadenceMs: 25_000,
            jitterRatio    : 0.25
        });
    });

    test('dispatches the real community descriptor only with an explicit cadence and enabled flag', () => {
        const calls      = [],
              descriptor = TASK_REGISTRY.find(row => row.taskName === 'community-reconciliation'),
              service    = {runTask: options => { calls.push(options); return true }},
              config     = makeAdapterConfig();

        config.orchestrator.intervals.communityReconciliationMs = 100;
        config.orchestrator.communityReconciliation.enabled = true;
        const options = buildOrchestratorSchedulingOptions({
            orchestrator: makeOrchestratorAdapterFixture({communityReconciliationService: service}),
            config, now: 1000, registry: [descriptor]
        });
        expect(options.services.communityReconciliationService).toBe(service);
        expect(options.context.intervals.communityReconciliation).toBe(100);
        expect(options.context.enables.communityReconciliation).toBe(true);

        const services = makeServices({communityReconciliationService: service});
        runSchedulingPipeline({...options, services, runtime: makeRuntime()});
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({taskName: 'community-reconciliation', taskStateService: services.taskStateService});
        expect(calls[0]).not.toHaveProperty('maxAdmissionAttempts');

        options.context.intervals.communityReconciliation = null;
        runSchedulingPipeline({...options, services, runtime: makeRuntime()});
        expect(calls).toHaveLength(1);
    });

    test('reports unsupported executionKind as dispatch failure', () => {
        const outcomes = [];
        const logs     = [];

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'future-task',
                    executionKind   : 'future-kind',
                    maintenanceClass: 'continuous'
                })
            ],
            context : makeContext(),
            services: makeServices({
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        outcomes.push({taskName, status, details});
                    }
                }
            }),
            runtime: makeRuntime({
                writeLog(level, message) {
                    logs.push({level, message});
                }
            })
        });

        expect(result.winner.taskName).toBe('future-task');
        expect(outcomes).toEqual([{
            taskName: 'future-task',
            status  : 'failed',
            details : {
                phase: 'dispatch',
                error: 'Unsupported executionKind: future-kind'
            }
        }]);
        expect(logs).toEqual([{
            level  : 'ERROR',
            message: '[Orchestrator] Unsupported executionKind: future-kind'
        }]);
    });

    test('records completed Dream outcomes as successful runs (#13767)', async () => {
        const calls    = [];
        const outcomes = [];
        let   executionOptions;

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'dream',
                    executionKind   : 'in-process-async',
                    maintenanceClass: 'heavy'
                })
            ],
            context : makeContext(),
            services: makeServices({
                remDigestion: {
                    executeRemCycle: options => {
                        executionOptions = options;
                        return Promise.resolve({
                            status           : 'completed',
                            completedAt      : '2026-06-21T12:00:00.000Z',
                            durationMs       : 42,
                            sessionsProcessed: 3,
                            remBatchLimit    : 3,
                            remBatchSaturated: true,
                            runId            : 'run-completed'
                        })
                    }
                },
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        outcomes.push({taskName, status, details});
                    }
                },
                taskStateService: {
                    getTaskState: () => null,
                    markCompleted(taskName, lastCompletion) { calls.push(['markCompleted', taskName, lastCompletion]); },
                    markFailed(taskName) { calls.push(['markFailed', taskName]); },
                    markSkipped(taskName) { calls.push(['markSkipped', taskName]); },
                    markStarted(taskName, reason) { calls.push(['markStarted', taskName, reason]); }
                }
            }),
            runtime: makeRuntime()
        });

        await result.executed;

        expect(executionOptions).toMatchObject({
            cycleBudgetMs      : 120_000,
            configuredCadenceMs: 3_600_000,
            overflowThreshold  : 0.8
        });

        expect(calls).toEqual([
            ['markStarted', 'dream', 'dream-reason'],
            ['markCompleted', 'dream', {
                completedAt: '2026-06-21T12:00:00.000Z',
                durationMs : 42,
                runId      : 'run-completed',
                rem        : {
                    sessionsProcessed: 3,
                    batchLimit       : 3,
                    batchSaturated   : true
                }
            }]
        ]);
        expect(outcomes).toEqual([
            {
                taskName: 'dream',
                status  : 'running',
                details : {reason: 'dream-reason', startedAt: expect.any(String)}
            },
            {
                taskName: 'dream',
                status  : 'completed',
                details : {
                    reason           : 'dream-reason',
                    completedAt      : '2026-06-21T12:00:00.000Z',
                    durationMs       : 42,
                    sessionsProcessed: 3,
                    remBatchLimit    : 3,
                    remBatchSaturated: true,
                    runId            : 'run-completed'
                }
            }
        ]);
    });

    test('Orchestrator owns the REM overflow warning', async () => {
        const logs   = [];
        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'dream',
                    executionKind   : 'in-process-async',
                    maintenanceClass: 'heavy'
                })
            ],
            context : makeContext(),
            services: makeServices({
                remDigestion: {
                    executeRemCycle: () => Promise.resolve({
                        status             : 'completed',
                        completedAt        : '2026-06-21T12:00:00.000Z',
                        durationMs         : 900,
                        sessionsProcessed  : 0,
                        runId              : 'run-overflow',
                        cycleOverflowSignal: true,
                        wallClockMs        : 900,
                        configuredCadenceMs: 1000,
                        overflowThreshold  : 0.8
                    })
                }
            }),
            runtime: makeRuntime({
                writeLog: (level, message) => logs.push({level, message})
            })
        });

        await result.executed;

        expect(logs).toEqual([{
            level  : 'WARN',
            message: '[Orchestrator] REM cycle wall-clock 900ms exceeded 80% of configured cadence 1000ms; back-to-back overlap risk'
        }]);
    });

    test('records completed message-concept-harvest outcomes as successful runs (#13840)', async () => {
        const calls    = [];
        const outcomes = [];

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'message-concept-harvest',
                    executionKind   : 'in-process-async',
                    maintenanceClass: 'heavy'
                })
            ],
            context : makeContext(),
            services: makeServices({
                conceptDiscoveryService: {
                    runMessageConceptHarvest: () => Promise.resolve({
                        candidatesAdded  : 2,
                        messagesProcessed: 7,
                        messagesMarked   : 7,
                        termsConsidered  : 3
                    })
                },
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        outcomes.push({taskName, status, details});
                    }
                },
                taskStateService: {
                    getTaskState: () => null,
                    markCompleted(taskName) { calls.push(['markCompleted', taskName]); },
                    markFailed(taskName) { calls.push(['markFailed', taskName]); },
                    markSkipped(taskName) { calls.push(['markSkipped', taskName]); },
                    markStarted(taskName, reason) { calls.push(['markStarted', taskName, reason]); }
                }
            }),
            runtime: makeRuntime()
        });

        await result.executed;

        expect(calls).toEqual([
            ['markStarted', 'message-concept-harvest', 'message-concept-harvest-reason'],
            ['markCompleted', 'message-concept-harvest']
        ]);
        expect(outcomes).toEqual([
            {
                taskName: 'message-concept-harvest',
                status  : 'running',
                details : {reason: 'message-concept-harvest-reason', startedAt: expect.any(String)}
            },
            {
                taskName: 'message-concept-harvest',
                status  : 'completed',
                details : {
                    reason           : 'message-concept-harvest-reason',
                    completedAt      : expect.any(String),
                    candidatesAdded  : 2,
                    messagesProcessed: 7,
                    messagesMarked   : 7,
                    termsConsidered  : 3
                }
            }
        ]);
    });

    test('records Golden Path failed outcomes without marking success (#13978)', async () => {
        const calls    = [];
        const outcomes = [];
        const state    = {};

        runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'golden-path',
                    executionKind   : 'in-process-async',
                    maintenanceClass: 'graph-dependent'
                })
            ],
            context : makeContext(),
            services: makeServices({
                goldenPathSynthesizer: {
                    synthesizeGoldenPath: () => Promise.resolve({
                        status      : 'failed',
                        reasonCode  : 'semantic-query-failed',
                        error       : 'Error executing plan: Internal error: Error finding id',
                        wroteHandoff: true
                    })
                },
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        outcomes.push({taskName, status, details});
                    }
                },
                taskStateService: {
                    getTaskState: () => state,
                    markCompleted(taskName) { calls.push(['markCompleted', taskName]); },
                    markFailed(taskName, exitCode) { calls.push(['markFailed', taskName, exitCode]); },
                    markSkipped(taskName) { calls.push(['markSkipped', taskName]); },
                    markStarted(taskName, reason) { calls.push(['markStarted', taskName, reason]); }
                }
            }),
            runtime: makeRuntime()
        });

        await Promise.resolve();

        expect(calls).toEqual([
            ['markStarted', 'golden-path', 'golden-path-reason'],
            ['markFailed', 'golden-path', 1]
        ]);
        expect(state.lastReason).toBe('semantic-query-failed');
        expect(outcomes).toEqual([
            {
                taskName: 'golden-path',
                status  : 'running',
                details : {reason: 'golden-path-reason', startedAt: expect.any(String)}
            },
            {
                taskName: 'golden-path',
                status  : 'failed',
                details : {
                    reason      : 'golden-path-reason',
                    reasonCode  : 'semantic-query-failed',
                    error       : 'Error executing plan: Internal error: Error finding id',
                    failedAt    : expect.any(String),
                    wroteHandoff: true
                }
            }
        ]);
    });

    test('Golden Path runner forwards repoEnrichmentEnabled without threading Focus (v1) config leaves (#957 / #1333)', async () => {
        const synthesizerCalls = [];

        for (const goldenPathRepoEnrichmentEnabled of [true, false]) {
            runSchedulingPipeline({
                registry: [
                    makeCandidateDescriptor({
                        taskName        : 'golden-path',
                        executionKind   : 'in-process-async',
                        maintenanceClass: 'graph-dependent'
                    })
                ],
                context : makeContext(),
                services: makeServices({
                    goldenPathSynthesizer: {
                        synthesizeGoldenPath(options) {
                            synthesizerCalls.push(options);
                            return Promise.resolve({
                                status      : 'completed',
                                wroteHandoff: true
                            });
                        }
                    }
                }),
                runtime: makeRuntime({
                    goldenPathRepoEnrichmentEnabled
                })
            });

            await Promise.resolve();
        }

        expect(synthesizerCalls).toEqual([
            {repoEnrichmentEnabled: true},
            {repoEnrichmentEnabled: false}
        ]);
    });

    test('records Golden Path missing handoff write proof as failure (#13985)', async () => {
        const calls    = [];
        const outcomes = [];
        const state    = {};

        runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'golden-path',
                    executionKind   : 'in-process-async',
                    maintenanceClass: 'graph-dependent'
                })
            ],
            context : makeContext(),
            services: makeServices({
                goldenPathSynthesizer: {
                    synthesizeGoldenPath: () => Promise.resolve({status: 'completed'})
                },
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        outcomes.push({taskName, status, details});
                    }
                },
                taskStateService: {
                    getTaskState: () => state,
                    markCompleted(taskName) { calls.push(['markCompleted', taskName]); },
                    markFailed(taskName, exitCode) { calls.push(['markFailed', taskName, exitCode]); },
                    markSkipped(taskName) { calls.push(['markSkipped', taskName]); },
                    markStarted(taskName, reason) { calls.push(['markStarted', taskName, reason]); }
                }
            }),
            runtime: makeRuntime()
        });

        await Promise.resolve();

        expect(calls).toEqual([
            ['markStarted', 'golden-path', 'golden-path-reason'],
            ['markFailed', 'golden-path', 1]
        ]);
        expect(state.lastReason).toBe('golden-path-handoff-write-unverified');
        expect(outcomes).toEqual([
            {
                taskName: 'golden-path',
                status  : 'running',
                details : {reason: 'golden-path-reason', startedAt: expect.any(String)}
            },
            {
                taskName: 'golden-path',
                status  : 'failed',
                details : {
                    reason      : 'golden-path-reason',
                    reasonCode  : 'golden-path-handoff-write-unverified',
                    error       : 'Golden Path synthesizer did not report wroteHandoff=true.',
                    failedAt    : expect.any(String),
                    wroteHandoff: false
                }
            }
        ]);
    });

    test('records skipped Dream outcomes without marking success (#13767)', async () => {
        const calls      = [];
        const outcomes   = [];
        const dreamState = {};

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'dream',
                    executionKind   : 'in-process-async',
                    maintenanceClass: 'heavy'
                })
            ],
            context : makeContext(),
            services: makeServices({
                remDigestion: {
                    executeRemCycle: () => Promise.resolve({
                        status           : 'skipped',
                        completedAt      : '2026-06-21T12:01:00.000Z',
                        durationMs       : 7,
                        sessionsProcessed: 0,
                        runId            : 'run-skipped',
                        skipReason       : 'no-actionable-sessions'
                    })
                },
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        outcomes.push({taskName, status, details});
                    }
                },
                taskStateService: {
                    getTaskState: () => dreamState,
                    markCompleted(taskName) { calls.push(['markCompleted', taskName]); },
                    markFailed(taskName) { calls.push(['markFailed', taskName]); },
                    markSkipped(taskName) { calls.push(['markSkipped', taskName]); },
                    markStarted(taskName, reason) { calls.push(['markStarted', taskName, reason]); }
                }
            }),
            runtime: makeRuntime()
        });

        await result.executed;

        expect(calls).toEqual([
            ['markStarted', 'dream', 'dream-reason'],
            ['markSkipped', 'dream']
        ]);
        // The skip's TERMINAL edge is stamped before markSkipped persists — the breathing gap in
        // dream.mjs anchors on it, so a long skip cannot spend its own gap while running.
        expect(dreamState.lastSkippedAt).toBe('2026-06-21T12:01:00.000Z');
        expect(outcomes).toEqual([
            {
                taskName: 'dream',
                status  : 'running',
                details : {reason: 'dream-reason', startedAt: expect.any(String)}
            },
            {
                taskName: 'dream',
                status  : 'skipped',
                details : {
                    reason           : 'dream-reason',
                    completedAt      : '2026-06-21T12:01:00.000Z',
                    durationMs       : 7,
                    sessionsProcessed: 0,
                    runId            : 'run-skipped',
                    skipReason       : 'no-actionable-sessions'
                }
            }
        ]);
    });

    test('records failed Dream outcomes as failures with diagnostics (#13767)', async () => {
        const calls    = [];
        const outcomes = [];
        const state    = {};

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'dream',
                    executionKind   : 'in-process-async',
                    maintenanceClass: 'heavy'
                })
            ],
            context : makeContext(),
            services: makeServices({
                remDigestion: {
                    executeRemCycle: () => Promise.resolve({
                        status           : 'failed',
                        completedAt      : '2026-06-21T12:02:00.000Z',
                        durationMs       : 11,
                        sessionsProcessed: 0,
                        runId            : 'run-failed',
                        diagnostic       : {reason: 'provider-unready'}
                    })
                },
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        outcomes.push({taskName, status, details});
                    }
                },
                taskStateService: {
                    getTaskState: () => state,
                    markCompleted(taskName) { calls.push(['markCompleted', taskName]); },
                    markFailed(taskName, exitCode) { calls.push(['markFailed', taskName, exitCode]); },
                    markSkipped(taskName) { calls.push(['markSkipped', taskName]); },
                    markStarted(taskName, reason) { calls.push(['markStarted', taskName, reason]); }
                }
            }),
            runtime: makeRuntime()
        });

        await result.executed;

        expect(calls).toEqual([
            ['markStarted', 'dream', 'dream-reason'],
            ['markFailed', 'dream', 1]
        ]);
        expect(state.lastReason).toBe('provider-unready');
        expect(outcomes).toEqual([
            {
                taskName: 'dream',
                status  : 'running',
                details : {reason: 'dream-reason', startedAt: expect.any(String)}
            },
            {
                taskName: 'dream',
                status  : 'failed',
                details : {
                    reason           : 'dream-reason',
                    completedAt      : '2026-06-21T12:02:00.000Z',
                    durationMs       : 11,
                    sessionsProcessed: 0,
                    runId            : 'run-failed',
                    failedAt         : '2026-06-21T12:02:00.000Z',
                    failurePhase     : 'provider-readiness',
                    diagnostic       : {reason: 'provider-unready'},
                    error            : undefined
                }
            }
        ]);
    });
});

test.describe('orchestrator/scheduling/pipeline staleness selector (#13586)', () => {
    test('buildTaskStalenessMeta: builds {lastRunAt, cadenceMs} only for staleness-eligible candidates', () => {
        const candidates = [
            {taskName: 'summary'},
            {taskName: 'tenant-repo-sync'},
            {taskName: 'golden-path'},
            {taskName: 'message-concept-harvest'},
            {taskName: 'swarm-heartbeat'},               // light → omitted
            {taskName: 'embed-drain-liveness-watchdog'}  // health → omitted
        ];
        const state = {
            summary                  : {lastRunAt: 5_000},
            'tenant-repo-sync'       : {lastRunAt: 3_000},
            'golden-path'            : {lastRunAt: 1_000},
            'message-concept-harvest': {lastRunAt: 2_000}
        };
        const intervals = {
            summarySweep         : 600_000,
            tenantRepoSync       : 60_000,
            goldenPath           : 3_600_000,
            messageConceptHarvest: 21_600_000
        };

        const meta = buildTaskStalenessMeta({candidates, state, intervals});

        expect(meta).toEqual({
            summary                  : {lastRunAt: 5_000, cadenceMs: 600_000},
            'tenant-repo-sync'       : {lastRunAt: 3_000, cadenceMs: 60_000},
            'golden-path'            : {lastRunAt: 1_000, cadenceMs: 3_600_000},
            'message-concept-harvest': {lastRunAt: 2_000, cadenceMs: 21_600_000}
        });
        expect(meta['swarm-heartbeat']).toBeUndefined();
        expect(meta['embed-drain-liveness-watchdog']).toBeUndefined();
    });

    test('buildTaskStalenessMeta: defaults lastRunAt to 0 when task state is absent', () => {
        const meta = buildTaskStalenessMeta({
            candidates: [{taskName: 'memory-summary-backfill'}],
            state     : {},
            intervals : {summarySweep: 600_000}
        });
        // backlog-driven backfill shares the summary-sweep cadence; never-run → lastRunAt 0
        expect(meta['memory-summary-backfill']).toEqual({lastRunAt: 0, cadenceMs: 600_000});
    });

    test('TASK_STALENESS_CADENCE_KEY: excludes lightweight / health tasks and includes tenant-repo-sync heavy work', () => {
        expect(TASK_STALENESS_CADENCE_KEY['swarm-heartbeat']).toBeUndefined();
        expect(TASK_STALENESS_CADENCE_KEY['embed-drain-liveness-watchdog']).toBeUndefined();
        expect(TASK_STALENESS_CADENCE_KEY['rem-consolidation-liveness-watchdog']).toBeUndefined();
        expect(TASK_STALENESS_CADENCE_KEY['tenant-repo-sync']).toBe('tenantRepoSync');
        expect(TASK_STALENESS_CADENCE_KEY['message-concept-harvest']).toBe('messageConceptHarvest');
        expect(TASK_STALENESS_CADENCE_KEY['golden-path']).toBe('goldenPath');
        expect(TASK_STALENESS_CADENCE_KEY.summary).toBe('summarySweep');
    });

    test('end-to-end: a weeks-stale golden-path is selected over a just-run summary', () => {
        const WEEK = 7 * 24 * 60 * 60 * 1000;
        const now  = 100 * WEEK;

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({taskName: 'summary',     maintenanceClass: 'heavy'}),
                makeCandidateDescriptor({taskName: 'golden-path', maintenanceClass: 'graph-dependent', executionKind: 'in-process-async'})
            ],
            context: makeContext({
                now,
                state: {
                    summary      : {lastRunAt: now - 60_000,   running: false},
                    'golden-path': {lastRunAt: now - 3 * WEEK, running: false}
                },
                intervals: {summarySweep: 600_000, goldenPath: 3_600_000}
            }),
            services: makeServices(),
            runtime : makeRuntime()
        });

        expect(result.winner.taskName).toBe('golden-path');
    });

    test('end-to-end: backup (priority-0) is selected over a hugely-stale never-run backfill', () => {
        const now = 1_000_000_000;

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({taskName: 'memory-summary-backfill', maintenanceClass: 'heavy'}),
                makeCandidateDescriptor({taskName: 'backup',                   maintenanceClass: 'heavy'})
            ],
            context: makeContext({
                now,
                state: {
                    'memory-summary-backfill': {lastRunAt: 0,           running: false}, // never run, hugely stale
                    backup                   : {lastRunAt: now - 60_000, running: false}  // fresh
                },
                intervals: {summarySweep: 600_000, backup: 86_400_000}
            }),
            services: makeServices(),
            runtime : makeRuntime()
        });

        expect(result.winner.taskName).toBe('backup');
    });
});

test.describe('orchestrator/scheduling/pipeline — data-integrity-sweep never-fail wrapper (#14109)', () => {
    // The health-check runner is fire-and-forget (runSchedulingPipeline does not await it), so a
    // macrotask flush drains the runner's microtasks before assertions.
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));

    function runSweep({gatherAndDiagnose}) {
        const calls    = [],
              outcomes = [],
              state    = {};

        runSchedulingPipeline({
            registry: [makeCandidateDescriptor({
                taskName        : 'data-integrity-sweep',
                executionKind   : 'health-check',
                maintenanceClass: 'health-monitor'
            })],
            context : makeContext(),
            services: makeServices({
                dataIntegrityDiagnosisService: {gatherAndDiagnose},
                healthService                : {
                    recordTaskOutcome(taskName, status, details) { outcomes.push({taskName, status, details}); }
                },
                taskStateService: {
                    getTaskState: () => state,
                    markCompleted(taskName)        { calls.push(['markCompleted', taskName]); },
                    markFailed(taskName, exitCode) { calls.push(['markFailed', taskName, exitCode]); },
                    markSkipped(taskName)          { calls.push(['markSkipped', taskName]); },
                    markStarted(taskName, reason)  { calls.push(['markStarted', taskName, reason]); }
                }
            }),
            runtime: makeRuntime()
        });

        return {calls, outcomes, state};
    }

    test('a clean decision records a completed health-outcome', async () => {
        const {calls, outcomes} = runSweep({
            gatherAndDiagnose: async () => ({status: 'clean', classifications: [], heals: []})
        });
        await flush();

        expect(calls).toEqual([
            ['markStarted', 'data-integrity-sweep', 'data-integrity-sweep-reason'],
            ['markCompleted', 'data-integrity-sweep']
        ]);
        expect(outcomes.at(-1)).toMatchObject({
            status : 'completed',
            details: {status: 'clean', classificationCount: 0, healCount: 0}
        });
    });

    test('an autonomous heal records a COMPLETED health-outcome (the runner self-healed — no failure, no operator)', async () => {
        const {calls, outcomes} = runSweep({
            gatherAndDiagnose: async () => ({status: 'healed', classifications: [{mode: 'wal-stall', terminalAction: 're-embed-missing'}], heals: [{outcome: {status: 'healed'}}]})
        });
        await flush();

        expect(calls).toContainEqual(['markCompleted', 'data-integrity-sweep']);
        // A self-heal is a SUCCESS (the immune system worked), not a failure — there is no escalate/operator state.
        expect(outcomes.at(-1)).toMatchObject({
            status : 'completed',
            details: {status: 'healed', classificationCount: 1, healCount: 1}
        });
    });

    test('a probe-unavailable decision records a failed health-outcome (a failed probe is not silently green)', async () => {
        const {outcomes} = runSweep({
            gatherAndDiagnose: async () => ({status: 'probe-unavailable', probeError: 'Chroma unreachable', classifications: [], heals: []})
        });
        await flush();

        expect(outcomes.at(-1)).toMatchObject({
            status : 'failed',
            details: {status: 'probe-unavailable', probeError: 'Chroma unreachable'}
        });
    });

    test('carries deferred, unresolved, and unavailable-probe states through the scheduler summary as failed outcomes', async () => {
        // Case 1: 1/4 targeted deferred + sibling quarantined -> decision.status === 'deferred' -> failed summary
        const deferredRun = runSweep({
            gatherAndDiagnose: async () => ({
                status         : 'deferred',
                classifications: [
                    {collection: 'neo-agent-memory',   mode: 'dimension-targeted', terminalAction: 're-embed-rows'},
                    {collection: 'neo-agent-sessions', mode: 'wipe',               terminalAction: 'quarantine'}
                ],
                heals: [
                    {collection: 'neo-agent-memory',   action: 're-embed-rows', outcome: {status: 'deferred'}, containment: {status: 'quarantined'}},
                    {collection: 'neo-agent-sessions', action: 'quarantine',    outcome: {status: 'quarantined'}}
                ]
            })
        });
        await flush();

        expect(deferredRun.outcomes.at(-1)).toMatchObject({
            status : 'failed',
            details: {status: 'deferred', classificationCount: 2, healCount: 2}
        });

        // Case 2: unresolved failure -> failed summary
        const unresolvedRun = runSweep({
            gatherAndDiagnose: async () => ({
                status         : 'unresolved',
                classifications: [{collection: 'neo-agent-memory', mode: 'wal-stall', terminalAction: 're-embed-missing'}],
                heals          : [{collection: 'neo-agent-memory', action: 're-embed-missing', outcome: {status: 'failed'}, containment: {status: 'quarantined'}}]
            })
        });
        await flush();

        expect(unresolvedRun.outcomes.at(-1)).toMatchObject({
            status : 'failed',
            details: {status: 'unresolved', classificationCount: 1, healCount: 1}
        });
    });

    test('keeps thrown synthetic source markers out of scheduler task details for both probes and preserves successful controls', async () => {
        const MARKER = 'SYNTHETIC_PIPELINE_LEAK_MARKER_7731';
        await import('neo.mjs/src/Neo.mjs');
        await import('neo.mjs/src/core/_export.mjs');
        const Neo = (await import('neo.mjs/src/Neo.mjs')).default;
        const {DataIntegrityDiagnosisService}       = await import('../../../../../../../ai/daemons/orchestrator/services/DataIntegrityDiagnosisService.mjs');
        const {createDataIntegrityEvidenceGatherer} = await import('../../../../../../../ai/daemons/orchestrator/services/dataIntegrityEvidenceGatherer.mjs');

        // Thrown markers on BOTH documentPresence and dimensions reads
        const throwingService = Neo.create(DataIntegrityDiagnosisService, {
            serviceId       : 'mc-server',
            nowFn           : () => 1_750_000_000_000,
            evidenceGatherer: createDataIntegrityEvidenceGatherer({
                serviceId        : 'mc-server',
                expectedDimension: 4,
                storageRouter    : {
                    ready               : async () => {},
                    getMemoryCollection : async () => ({
                        name: 'neo-agent-memory',
                        get : async () => { throw new Error(`sensitive source text: ${MARKER}`); }
                    }),
                    getSummaryCollection: async () => ({name: 'neo-agent-sessions', get: async () => ({ids: [], embeddings: []})})
                },
                gatherCoverage: async () => ({
                    collections: [{
                        name                  : 'neo-agent-memory',
                        ok                    : false,
                        metadataRowCount      : 1,
                        missingFromVectorCount: 1,
                        extraInVectorCount    : 0,
                        missingVectorIds      : ['row-1']
                    }]
                }),
                gatherKbDeadElements: async () => ({status: 'clean'}),
                nowFn               : () => 1_750_000_000_000
            }),
            recoveryActuator: {
                async applyHeal({action, collection}) {
                    return {action, collection, status: 'quarantined'};
                }
            }
        });

        try {
            const thrownRun = runSweep({gatherAndDiagnose: () => throwingService.gatherAndDiagnose()});
            await flush();

            const thrownOutcome = thrownRun.outcomes.at(-1);
            expect(thrownOutcome.details.probes.documentPresence).toMatchObject({
                status    : 'probe-unavailable',
                probeError: 'neo-agent-memory: read-failed'
            });
            expect(thrownOutcome.details.probes.dimensions).toMatchObject({
                status    : 'probe-unavailable',
                probeError: 'neo-agent-memory: read-failed'
            });
            expect(JSON.stringify(thrownOutcome)).not.toContain(MARKER);
        } finally {
            throwingService.destroy();
        }

        // Successful-response control through the scheduler summary
        const cleanService = Neo.create(DataIntegrityDiagnosisService, {
            serviceId       : 'mc-server',
            nowFn           : () => 1_750_000_000_000,
            evidenceGatherer: createDataIntegrityEvidenceGatherer({
                serviceId        : 'mc-server',
                expectedDimension: 4,
                storageRouter    : {
                    ready               : async () => {},
                    getMemoryCollection : async () => ({
                        name: 'neo-agent-memory',
                        get : async ({ids}) => !ids ? {ids: ['row-1']} : {ids, embeddings: [[1, 2, 3, 4]]}
                    }),
                    getSummaryCollection: async () => ({name: 'neo-agent-sessions', get: async () => ({ids: [], embeddings: []})})
                },
                gatherCoverage: async () => ({
                    collections: [{name: 'neo-agent-memory', ok: true, metadataRowCount: 1, missingFromVectorCount: 0, extraInVectorCount: 0}]
                }),
                gatherKbDeadElements: async () => ({status: 'clean'}),
                nowFn               : () => 1_750_000_000_000
            }),
            recoveryActuator: {async applyHeal() { return {status: 'healed'}; }}
        });

        try {
            const cleanRun = runSweep({gatherAndDiagnose: () => cleanService.gatherAndDiagnose()});
            await flush();

            expect(cleanRun.outcomes.at(-1)).toMatchObject({
                status : 'completed',
                details: {
                    status: 'clean',
                    probes: {
                        coverage        : {status: 'ok'},
                        dimensions      : {status: 'ok'},
                        documentPresence: {status: 'ok'},
                        kbDeadElements  : {status: 'clean'}
                    }
                }
            });
        } finally {
            cleanService.destroy();
        }
    });

    test('a throwing gatherAndDiagnose degrades to markFailed and NEVER rethrows (the never-fail guarantee)', async () => {
        const {calls, outcomes, state} = runSweep({
            gatherAndDiagnose: async () => { throw new Error('runner boom'); }
        });
        await flush();

        // The catch records the fault and clears running state; the rejection never propagates into the
        // scheduling loop (runSchedulingPipeline returned normally above).
        expect(calls).toContainEqual(['markFailed', 'data-integrity-sweep', 1]);
        expect(state.lastReason).toBe('runner boom');
        expect(outcomes.at(-1)).toMatchObject({
            status : 'failed',
            details: {phase: 'data-integrity-sweep-error', error: 'runner boom'}
        });
    });
});

test.describe('orchestrator/scheduling/pipeline — heavy-maintenance starvation watchdog runner (#17049)', () => {
    test('production composition: REAL collaborators over a REAL ledger — healthy → degraded → expiry-cleared on the admission clock, verdict terminally persisted', async () => {
        const fs   = (await import('fs')).default;
        const os   = (await import('os')).default;
        const path = (await import('path')).default;

        // Real production classes — stubbing an invented collaborator method
        // (resolveLeasePath) that exists only as a module-import alias in production misses drift; this arm
        // crosses the REAL API surface so a symbol drift fails here, not on a deployed plane.
        await import('neo.mjs/src/Neo.mjs');
        await import('neo.mjs/src/core/_export.mjs');
        const Neo                            = (await import('neo.mjs/src/Neo.mjs')).default;
        const MaintenanceBackpressureService = (await import('../../../../../../../ai/daemons/orchestrator/services/MaintenanceBackpressureService.mjs')).default;
        const TaskStateService               = (await import('../../../../../../../ai/daemons/orchestrator/services/TaskStateService.mjs')).default;

        const dir        = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-starvation-watchdog-'));
        const leasePath  = path.join(dir, 'heavy-maintenance.lease');
        const waitersDir = path.join(dir, 'heavy-maintenance-waiters');
        const stateFile  = path.join(dir, 'task-state.json');
        fs.mkdirSync(waitersDir, {recursive: true});

        const backpressure = Neo.create(MaintenanceBackpressureService, {
            heavyMaintenanceLeasePath: leasePath,
            taskStateService         : TaskStateService
        });

        const originals = {
            stateFile      : TaskStateService.stateFile,
            taskDefinitions: TaskStateService.taskDefinitions,
            taskState      : TaskStateService.taskState,
            writeLogFn     : TaskStateService.writeLogFn
        };

        const outcomes = [];
        const drive    = () => runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'heavy-maintenance-starvation-watchdog',
                    executionKind   : 'health-check',
                    maintenanceClass: 'health-monitor'
                })
            ],
            context : makeContext(),
            services: makeServices({
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        if (status !== 'running') outcomes.push({status, posture: details?.posture});
                    }
                },
                maintenanceBackpressureService: backpressure,
                taskStateService              : TaskStateService
            }),
            runtime: makeRuntime({heavyMaintenanceStarvationDegradeAfterMs: 60 * 60 * 1000})
        }).executed;

        try {
            TaskStateService.configure({
                stateFile,
                taskDefinitions: {
                    'heavy-maintenance-starvation-watchdog': {
                        label          : 'Heavy-maintenance starvation watchdog',
                        pidFileName    : 'heavy-maintenance-starvation-watchdog.pid',
                        expectedCommand: 'HeavyMaintenanceStarvationWatchdog',
                        serviceTask    : true
                    },
                    'tenant-repo-sync': {label: 'Tenant repo sync'}
                },
                writeLogFn: () => {}
            });

            // Healthy: an empty real ledger through the real lease-path resolution.
            await drive();
            expect(TaskStateService.getTaskState('heavy-maintenance-starvation-watchdog').starvation).toMatchObject({
                posture    : 'healthy',
                waiterCount: 0
            });

            // Degraded: a live waiter (fresh heartbeat) deferred two hours against the one-hour bound.
            fs.writeFileSync(path.join(waitersDir, 'backup.json'), JSON.stringify({
                taskName         : 'backup',
                priorityZero     : true,
                bootstrapCritical: false,
                deferredSince    : new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
                updatedAt        : new Date().toISOString(),
                pid              : 999999
            }));
            await drive();

            // Terminal persistence: the verdict must be readable from the REAL state file the
            // real TaskStateService wrote — not from an in-memory double.
            const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            expect(persisted['heavy-maintenance-starvation-watchdog'].starvation.posture).toBe('degraded');
            expect(persisted['heavy-maintenance-starvation-watchdog'].starvation.breaches[0]).toMatchObject({
                taskName    : 'backup',
                priorityZero: true,
                leaseHolder : null
            });

            // `leaseHolder: null` above is FOUR readings collapsed into one word, so on its own it
            // names no cause. `leaseStatus` is the discriminator: here there is genuinely no lease
            // file, which is a different diagnosis from a holder that died without releasing.
            expect(persisted['heavy-maintenance-starvation-watchdog'].starvation.leaseStatus).toBe('missing');

            // Expiry clears on the ADMISSION clock: the same starved waiter whose heartbeat is
            // older than WAITER_ENTRY_STALE_AFTER_MS (10min) is expired for admission, so it must
            // clear health on the very next check — never held red for the 6h lease TTL.
            fs.writeFileSync(path.join(waitersDir, 'backup.json'), JSON.stringify({
                taskName         : 'backup',
                priorityZero     : true,
                bootstrapCritical: false,
                deferredSince    : new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
                updatedAt        : new Date(Date.now() - 11 * 60 * 1000).toISOString(),
                pid              : 999999
            }));
            await drive();
            expect(TaskStateService.getTaskState('heavy-maintenance-starvation-watchdog').starvation.posture).toBe('healthy');

            expect(outcomes.map(outcome => outcome.status)).toEqual(['completed', 'failed', 'completed']);
            expect(outcomes.map(outcome => outcome.posture)).toEqual(['healthy', 'degraded', 'healthy']);

            // Appended AFTER the healthy → degraded → cleared sequence above rather than spliced into
            // it: this drives one more cycle, and the two `outcomes` assertions are order-exact by
            // design. Perturbing a sequence assertion to make room for a new case would weaken the
            // thing it exists to pin.
            //
            // The case `leaseStatus` exists for: a lease written by a DIFFERENT boot is stale by
            // construction (container recreate, machine restart), so `active` is false and
            // `leaseHolder` reports null — while a holder is named right there in the file. Without
            // the status, that starvation and a no-lease-at-all starvation are the same reading, and
            // only one of them means something died holding the lease.
            fs.writeFileSync(leasePath, JSON.stringify({
                owner     : 'kbSync',
                acquiredAt: new Date().toISOString(),
                bootId    : 'a-boot-that-is-not-this-one'
            }));
            await drive();

            const afterStale = JSON.parse(fs.readFileSync(stateFile, 'utf8'))['heavy-maintenance-starvation-watchdog'].starvation;

            expect(afterStale.leaseStatus, 'a stale lease must be distinguishable from an absent one').toBe('stale');
            expect(afterStale.leaseHolder, 'and it still reports no holder — which is exactly why the status is needed').toBe(null);
            // The holder's yield facts travel on the persisted verdict with every field PRESENT: with
            // no active holder there is nothing to read, and the receipt says so as four nulls rather
            // than by omission — a consumer never has to tell "not carried" from "not observed".
            expect(afterStale.holderYield).toEqual({taskName: null, leaseYielded: null, observedYieldCause: null, cycleAt: null});

            // The positive arm the four nulls above cannot exercise: an ACTIVE holder whose task
            // recorded its yield facts. The lease goes through the real acquire primitive (this pid,
            // this boot) and the facts through the real writer, so `holderYield` is read off the same
            // task-state file the verdict is persisted into — a reader bound to a clock the writer
            // does not stamp fails here, not on a plane.
            const {acquireHeavyMaintenanceLeaseSync} = await import('../../../../../../../ai/daemons/orchestrator/services/heavyMaintenanceLeasePrimitives.mjs');

            fs.rmSync(leasePath, {force: true});
            expect(acquireHeavyMaintenanceLeaseSync({owner: 'tenant-repo-sync:scheduler', reason: 'scheduler', leasePath, staleAfterMs: 60 * 60 * 1000}).acquired).toBe(true);
            fs.writeFileSync(path.join(waitersDir, 'backup.json'), JSON.stringify({
                taskName         : 'backup',
                priorityZero     : true,
                bootstrapCritical: false,
                deferredSince    : new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
                updatedAt        : new Date().toISOString(),
                pid              : 999999
            }));
            TaskStateService.markCompleted('tenant-repo-sync', {status: 'yielded', leaseYielded: true, observedYieldCause: 'lease'});
            await drive();

            const afterHeld = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

            expect(typeof afterHeld['tenant-repo-sync'].lastCompletionAt, 'the real writer stamped the cycle').toBe('string');
            expect(afterHeld['heavy-maintenance-starvation-watchdog'].starvation).toMatchObject({
                posture    : 'degraded',
                leaseStatus: 'active',
                leaseHolder: 'tenant-repo-sync:scheduler',
                holderYield: {taskName: 'tenant-repo-sync', leaseYielded: true, observedYieldCause: 'lease', cycleAt: afterHeld['tenant-repo-sync'].lastCompletionAt},
                failing    : []
            });

            // A task that runs and always fails has no ledger entry. Its own streak travels beside the breaches.
            const failingSince = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

            TaskStateService.getTaskState('tenant-repo-sync').failingSince = failingSince;
            TaskStateService.markFailed('tenant-repo-sync', 1);
            await drive();

            const afterFailure = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

            expect(afterFailure['heavy-maintenance-starvation-watchdog'].starvation.failing)
                .toEqual([{taskName: 'tenant-repo-sync', failingSince, lastErrorAt: afterFailure['tenant-repo-sync'].lastErrorAt}]);
        } finally {
            TaskStateService.stateFile       = originals.stateFile;
            TaskStateService.taskDefinitions = originals.taskDefinitions;
            TaskStateService.taskState       = originals.taskState;
            TaskStateService.writeLogFn      = originals.writeLogFn;
            backpressure.destroy?.();
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    test('a due health-check dispatches ALONGSIDE a monopolizing priority-zero winner — the monitor is not starvable by the condition it observes (#17049)', async () => {
        const os   = (await import('os')).default;
        const path = (await import('path')).default;

        const outcomes = [];
        const leased   = [];
        // Non-existent waiters dir → the real ledger read returns an empty reading (ENOENT is a
        // fail-open empty ledger), so the watchdog needs no fs fixture to complete healthily.
        const leasePath = path.join(os.tmpdir(), `neo-starve-proof-${process.pid}`, 'heavy.lease');

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'backup',
                    executionKind   : 'supervised-child-process',
                    maintenanceClass: 'heavy'
                }),
                makeCandidateDescriptor({
                    taskName        : 'heavy-maintenance-starvation-watchdog',
                    executionKind   : 'health-check',
                    maintenanceClass: 'health-monitor'
                })
            ],
            context : makeContext(),
            services: makeServices({
                healthService: {
                    recordTaskOutcome(taskName, status, details) {
                        if (status !== 'running') outcomes.push({taskName, status, posture: details?.posture});
                    }
                },
                maintenanceBackpressureService: {
                    resolveHeavyMaintenanceLeasePath: () => leasePath,
                    getActiveHeavyMaintenanceTask   : () => 'out-of-process-holder',
                    // The monopolizing condition: backup wins the pick every poll and its admission
                    // defers behind the out-of-process lease holder — lastRunAt never advances.
                    acquireLeaseAndExecute({taskName}) { leased.push(taskName); }
                },
                taskStateService: {
                    getState     : () => ({}),
                    getTaskState : () => ({}),
                    markCompleted() {},
                    markFailed() {},
                    markSkipped() {},
                    markStarted() {}
                }
            }),
            runtime: makeRuntime({heavyMaintenanceStarvationDegradeAfterMs: 60 * 60 * 1000})
        });

        await result.executed;

        // The priority-zero task won the single winner slot (admission semantics untouched)...
        expect(result.winner.taskName).toBe('backup');
        expect(leased).toEqual(['backup']);
        // ...and the due health-check STILL ran in the same poll: the starvation monitor cannot be
        // starved by the exact condition it exists to report.
        expect(outcomes.filter(outcome => outcome.taskName === 'heavy-maintenance-starvation-watchdog')).toHaveLength(1);
        expect(outcomes.at(-1)).toMatchObject({taskName: 'heavy-maintenance-starvation-watchdog', status: 'completed', posture: 'healthy'});
    });

    test('the alongside lane preserves same-task overlap protection: an already-running async health-check is NOT re-dispatched', async () => {
        const os   = (await import('os')).default;
        const path = (await import('path')).default;

        const dispatched = [];

        const result = runSchedulingPipeline({
            registry: [
                makeCandidateDescriptor({
                    taskName        : 'heavy-maintenance-starvation-watchdog',
                    executionKind   : 'health-check',
                    maintenanceClass: 'health-monitor'
                })
            ],
            // The check outran its cadence: state still says running. The picker's running-filter
            // rejects it for the winner slot, and the alongside lane must honor the SAME eligibility
            // instead of relaunching it on every poll.
            context : makeContext({state: {'heavy-maintenance-starvation-watchdog': {running: true}}}),
            services: makeServices({
                healthService: {
                    recordTaskOutcome(taskName, status) {
                        dispatched.push({taskName, status});
                    }
                },
                maintenanceBackpressureService: {
                    resolveHeavyMaintenanceLeasePath: () => path.join(os.tmpdir(), `neo-overlap-${process.pid}`, 'heavy.lease'),
                    getActiveHeavyMaintenanceTask   : () => null,
                    isHeavyMaintenanceTask          : () => false
                },
                taskStateService: {
                    getTaskState : () => ({running: true}),
                    markCompleted() {},
                    markFailed() {},
                    markSkipped() {},
                    markStarted() {}
                }
            }),
            runtime: makeRuntime({heavyMaintenanceStarvationDegradeAfterMs: 60 * 60 * 1000})
        });

        await result.executed;

        expect(result.winner).toBeNull();
        expect(dispatched).toEqual([]);
    });
});

// `RECOGNIZED_DEFERRAL_REASON_CODES` must equal the set reachable through a `recordDeferral` call, or
// a designed deferral reads as a stall (pipeline.mjs:1118). Contract: PARSE, because the property is
// behaviour and text scanning measures spelling; DISCOVER callers by walking the tree, because a
// hardcoded list cannot see a new file; and FAIL on an unresolvable `reasonCode`, because silence
// about an emitter the guard cannot read is indistinguishable from approving it.
//
// ⭐ That last rule is the load-bearing one — the mutant tests below name what each rule catches.
test.describe('recognized deferral codes stay in lockstep with their emitters (#239)', () => {
    /**
     * Every `reasonCode` reaching a `recordDeferral(...)` call, plus the ones that resolved to no
     * string. `unresolved` is the load-bearing half: a guard reporting only what it understood always
     * passes on the construct it does not.
     */
    function extractDeferralEmitters(source, acorn) {
        const ast        = acorn.parse(source, {ecmaVersion: 'latest', sourceType: 'module'}),
              codes      = [],
              forwarded  = [],
              unresolved = [],
              constants  = new Map();

        function walk(node, visit, params = []) {
            if (!node || typeof node.type !== 'string') return;

            // Parameter names of every enclosing function, so a `reasonCode` that is this function's
            // OWN parameter can be told apart from one nobody can read. `MaintenanceBackpressureService`
            // has a class method `recordDeferral` that forwards to the module function of the same
            // name; that inner call contributes no code of its own — its callers do, and the walk
            // visits them too. Treating it as a blind spot would make the guard cry wolf on a
            // pass-through; treating it as nothing would be the silence this guard exists to remove.
            // It gets its own bucket instead.
            const own = node.params?.map(param =>
                param.type === 'Identifier' ? param.name
                    : param.type === 'ObjectPattern'
                        ? param.properties.filter(property => property.type === 'Property' && property.key?.type === 'Identifier').map(property => property.key.name)
                        : param.type === 'AssignmentPattern' && param.left?.type === 'Identifier' ? param.left.name
                            : []
            ).flat().filter(Boolean) ?? [];

            const scope = own.length > 0 ? [...params, ...own] : params;

            visit(node, scope);

            for (const key of Object.keys(node)) {
                const child = node[key];

                if (Array.isArray(child)) child.forEach(item => walk(item, visit, scope));
                else if (child && typeof child.type === 'string') walk(child, visit, scope)
            }
        }

        // Pass 1 — string constants, so a shorthand or identifier `reasonCode` can be resolved rather
        // than merely flagged. Named `const X = '...'` only: anything reassignable is not a fact.
        walk(ast, node => {
            if (node.type === 'VariableDeclaration' && node.kind === 'const') {
                for (const declarator of node.declarations) {
                    if (declarator.id?.type === 'Identifier' && declarator.init?.type === 'Literal' && typeof declarator.init.value === 'string') {
                        constants.set(declarator.id.name, declarator.init.value)
                    }
                }
            }
        });

        // Pass 2 — the calls themselves.
        walk(ast, (node, scope) => {
            if (node.type !== 'CallExpression') return;

            const callee = node.callee,
                  name   = callee.type === 'Identifier' ? callee.name
                         : callee.type === 'MemberExpression' && callee.property?.type === 'Identifier' ? callee.property.name
                         : null;

            if (name !== 'recordDeferral') return;

            const argument = node.arguments.find(candidate => candidate.type === 'ObjectExpression');

            if (!argument) {
                unresolved.push('recordDeferral called without an object literal argument');
                return
            }

            const spread   = argument.properties.find(property => property.type === 'SpreadElement');
            const property = argument.properties.find(candidate =>
                candidate.type === 'Property' &&
                ((candidate.key?.type === 'Identifier' && candidate.key.name === 'reasonCode') ||
                 (candidate.key?.type === 'Literal'    && candidate.key.value === 'reasonCode'))
            );

            if (!property) {
                // A spread could be carrying it. Either way this call's code is unknown, and unknown
                // must be loud.
                unresolved.push(spread ? 'reasonCode may arrive via a spread' : 'recordDeferral call with no reasonCode');
                return
            }

            const value = property.value;

            if (value.type === 'Literal' && typeof value.value === 'string') {
                codes.push(value.value)
            } else if (value.type === 'Identifier' && constants.has(value.name)) {
                // Covers BOTH `{reasonCode}` shorthand and `{reasonCode: someConst}` — acorn gives a
                // shorthand property an Identifier value with the same name.
                codes.push(constants.get(value.name))
            } else if (value.type === 'Identifier' && scope.includes(value.name)) {
                forwarded.push(value.name)
            } else {
                unresolved.push(`reasonCode is not a resolvable string (${value.type})`)
            }
        });

        return {codes, forwarded, unresolved}
    }

    async function readOrchestratorSources() {
        const fs       = (await import('node:fs')).default,
              nodePath = (await import('node:path')).default,
              url      = await import('node:url'),
              here     = url.fileURLToPath(import.meta.url),
              root     = here.slice(0, here.indexOf('/test/playwright/')),
              // DISCOVERED, not listed: a new emitter in a file nobody added to an array is exactly
              // the drift this guard exists for, and a hardcoded set cannot see it.
              base = nodePath.join(root, 'ai/daemons/orchestrator'),
              files = [];

        (function collect(dir) {
            for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
                const full = nodePath.join(dir, entry.name);

                if (entry.isDirectory()) collect(full);
                else if (entry.name.endsWith('.mjs')) files.push({rel: nodePath.relative(root, full), source: fs.readFileSync(full, 'utf8')})
            }
        })(base);

        return files
    }

    test('every code emitted through a recordDeferral CALL is recognized', async () => {
        const acorn   = await import('acorn'),
              files   = await readOrchestratorSources(),
              parsed  = files.map(file => ({...file, ...extractDeferralEmitters(file.source, acorn)})),
              emitted = [...new Set(parsed.flatMap(file => file.codes))].sort();

        // Positive controls: the walk must actually reach files and find emitters in more than one,
        // or every assertion below passes vacuously, which is how a text-scanning guard stays green.
        expect(files.length).toBeGreaterThan(10);
        expect(emitted.length).toBeGreaterThanOrEqual(5);
        expect(parsed.filter(file => file.codes.length > 0).length).toBeGreaterThanOrEqual(2);

        const unrecognized = emitted.filter(code => !RECOGNIZED_DEFERRAL_REASON_CODES.includes(code));

        expect(unrecognized, `emitted but not recognized: ${unrecognized.join(', ')}`).toEqual([])
    });

    test('the list carries no code that no recordDeferral call emits', async () => {
        const acorn   = await import('acorn'),
              files   = await readOrchestratorSources(),
              emitted = new Set(files.flatMap(file => extractDeferralEmitters(file.source, acorn).codes)),
              stale   = RECOGNIZED_DEFERRAL_REASON_CODES.filter(code => !emitted.has(code));

        expect(stale, `recognized but never emitted by a recordDeferral call: ${stale.join(', ')}`).toEqual([])
    });

    test('no production emitter passes a reasonCode the guard cannot read', async () => {
        const acorn = await import('acorn'),
              files = await readOrchestratorSources(),
              blind = files.flatMap(file => extractDeferralEmitters(file.source, acorn).unresolved.map(reason => `${file.rel}: ${reason}`));

        // If this ever fires, the guard is not wrong — it is telling you it has stopped being able to
        // answer, which is the state a scanning guard occupies silently.
        expect(blind, `unreadable reasonCode at a recordDeferral call:\n${blind.join('\n')}`).toEqual([])
    });

    // 🔴 NEGATIVE CONTROL. `heavy-maintenance-lease-acquire-error` is a FAILED outcome, not a
    // deferral — it reaches `recordTaskOutcome(…, 'failed')` and can never appear on the `skipped`
    // status this list is consulted against. A literal-matching guard counts it; the parser must not,
    // and the list must not carry it.
    test('a failed-outcome code is neither extracted nor recognized', async () => {
        const acorn   = await import('acorn'),
              files   = await readOrchestratorSources(),
              emitted = new Set(files.flatMap(file => extractDeferralEmitters(file.source, acorn).codes));

        expect(emitted.has('heavy-maintenance-lease-acquire-error')).toBe(false);
        expect(RECOGNIZED_DEFERRAL_REASON_CODES).not.toContain('heavy-maintenance-lease-acquire-error');

        // …and it genuinely exists in that source, so this is a DISCRIMINATION and not an absence.
        // Without this line the assertions above also pass if the string had simply been deleted.
        const service = files.find(file => file.rel.endsWith('MaintenanceBackpressureService.mjs'));

        expect(service.source).toContain('heavy-maintenance-lease-acquire-error')
    });

    // 🔴 RED CONTROLS — each a mutant a text-scanning guard passes, run rather than described.
    // ⚠️ Setup hazard: `brain-unit.yml` executes only the specs it names, so check this file is still
    // named there before reading a green Brain Unit job as evidence about anything in here.
    test.describe('mutants that defeated the text-scanning guards', () => {
        async function extract(source) {
            return extractDeferralEmitters(source, await import('acorn'))
        }

        test('a SHORTHAND emitter is read, not skipped — round 2 saw no literal and reported nothing', async () => {
            const {codes, unresolved} = await extract(`
                const reasonCode = 'heavy-maintenance-new-shorthand';
                service.recordDeferral({taskName, reasonCode, reasonText: 'x'});
            `);

            expect(codes).toEqual(['heavy-maintenance-new-shorthand']);
            expect(unresolved).toEqual([])
        });

        test("a string containing ')' does not truncate the call — round 2 balanced raw parens", async () => {
            const {codes} = await extract(`
                service.recordDeferral({taskName, reasonText: ')', reasonCode: 'heavy-maintenance-after-paren'});
            `);

            expect(codes).toEqual(['heavy-maintenance-after-paren'])
        });

        test('an emitter in a file no list names is still found — discovery is by walk, not by array', async () => {
            const acorn = await import('acorn'),
                  files = await readOrchestratorSources();

            // The discovery half, asserted directly: the walk reaches strictly more modules than the
            // three a hardcoded list named, and every emitter it finds comes from a real parse.
            expect(files.map(file => file.rel)).toEqual(expect.arrayContaining([
                'ai/daemons/orchestrator/services/MaintenanceBackpressureService.mjs',
                'ai/daemons/orchestrator/Orchestrator.mjs',
                'ai/daemons/orchestrator/scheduling/pipeline.mjs'
            ]));
            expect(files.length).toBeGreaterThan(3);

            const emitting = files.filter(file => extractDeferralEmitters(file.source, acorn).codes.length > 0);

            expect(emitting.length).toBeGreaterThanOrEqual(2)
        });

        test('a reasonCode the extractor CANNOT resolve is reported, never silently dropped', async () => {
            const {codes, unresolved} = await extract(`
                service.recordDeferral({taskName, reasonCode: computeIt(taskName)});
            `);

            expect(codes).toEqual([]);
            expect(unresolved).toHaveLength(1);
            expect(unresolved[0]).toMatch(/not a resolvable string/)
        });

        test('a FORWARDED parameter is classified as forwarding, not silenced and not a false alarm', async () => {
            const {codes, forwarded, unresolved} = await extract(`
                function recordDeferral({taskName, reasonCode}) {
                    return inner.recordDeferral({taskName, reasonCode});
                }
            `);

            expect(codes).toEqual([]);
            expect(forwarded).toEqual(['reasonCode']);
            expect(unresolved).toEqual([])
        });

        test('forwarding is NOT an escape hatch — a free identifier is still loud', async () => {
            // The same shape minus the binding: `reasonCode` is neither a const nor a parameter here,
            // so the classification above must not absorb it.
            const {codes, forwarded, unresolved} = await extract(`
                function emit({taskName}) {
                    return inner.recordDeferral({taskName, reasonCode});
                }
            `);

            expect(codes).toEqual([]);
            expect(forwarded).toEqual([]);
            expect(unresolved).toHaveLength(1)
        });

        test('a spread that could carry the code is reported rather than assumed empty', async () => {
            const {unresolved} = await extract(`
                service.recordDeferral({taskName, ...details});
            `);

            expect(unresolved).toEqual(['reasonCode may arrive via a spread'])
        })
    })
});

test.describe('orchestrator/scheduling/pipeline — kbSync cascade authorization (#251)', () => {
    // -------------------------------------------------------------------------------------------
    // Composition seam.
    //
    // The scheduled `kbSync` task and the `primary-dev-sync` cascade are two convergent routes to
    // one destructive-by-default corpus rebuild. Both routes consult the same
    // enable, so `kbSync = false` suppresses both doors.
    //
    // These live at the composition seam ON PURPOSE. The service units inject explicit
    // authorization values — correct, because that is dependency injection and it keeps the four
    // negative controls isolated. But an injected unit cannot witness the two paths reading
    // DIFFERENT sources, which is the actual defect class. Only a spec that builds the real
    // options object can.
    //
    // Named mutant: hardcode the runner's `kbSyncAuthorized` to `true` and the false-arm below
    // reds. A mutant that reds only the service units has not exercised this class.
    // -------------------------------------------------------------------------------------------
    test.describe('#251 kbSync authorization reaches BOTH consumers from one resolution', () => {
        function optionsFor(kbSyncEnabled) {
            return buildOrchestratorSchedulingOptions({
                orchestrator: makeOrchestratorAdapterFixture({kbSyncEnabled}),
                config      : makeAdapterConfig(),
                now         : 10,
                registry    : []
            });
        }

        test('both consumers track the same orchestrator.kbSyncEnabled resolution', () => {
            for (const enabled of [true, false]) {
                const options = optionsFor(enabled);

                // Scheduled consumer — `scheduling/registry.mjs` reads `enables.kbSync`.
                expect(options.context.enables.kbSync).toBe(enabled);
                // Cascade consumer — the `primary-dev-sync` runner reads `runtime.kbSyncEnabled`.
                expect(options.runtime.kbSyncEnabled).toBe(enabled);
            }
        });

        test('the cascade consumes kbSyncEnabled, NOT primaryDevSyncEnabled', () => {
            // The two enables resolve through different paths (`resolveCloudOnlyEnabled` vs
            // `resolveDeploymentEnabled`), and `primaryDevSyncEnabled` is the ergonomic reach at
            // the runner because `runtime` already carries `primaryDevSyncRootsConfig`. Wiring it
            // type-checks, runs, and re-opens the hole while LOOKING gated — so pin them apart.
            const options = buildOrchestratorSchedulingOptions({
                orchestrator: makeOrchestratorAdapterFixture({
                    kbSyncEnabled        : false,
                    primaryDevSyncEnabled: true
                }),
                config  : makeAdapterConfig(),
                now     : 10,
                registry: []
            });

            expect(options.runtime.kbSyncEnabled).toBe(false);
            expect(options.context.enables.primaryDevSync).toBe(true);
        });

        test('the primary-dev-sync runner forwards the resolved enable as kbSyncAuthorized', () => {
            for (const enabled of [true, false]) {
                let forwarded = 'never-called';

                const options = buildOrchestratorSchedulingOptions({
                    orchestrator: makeOrchestratorAdapterFixture({
                        kbSyncEnabled                 : enabled,
                        primaryDevSyncGetDueTask      : () => ({reason: 'primary-dev-sync-reason'}),
                        maintenanceBackpressureService: {
                            acquireLeaseAndExecute: ({taskName, executeFn, reason, onSuccess, taskOptions}) =>
                                executeFn(taskName, reason, onSuccess, taskOptions)
                        },
                        primaryRepoSyncService: {
                            runTask({kbSyncAuthorized}) {
                                forwarded = kbSyncAuthorized;
                                return {status: 'completed', details: {}};
                            }
                        }
                    }),
                    config  : makeAdapterConfig(),
                    now     : 10,
                    registry: []
                });

                executeCandidate({
                    candidate: {
                        taskName  : 'primary-dev-sync',
                        trigger   : {reason: 'primary-dev-sync-reason'},
                        descriptor: {executionKind: 'service-runner', maintenanceClass: 'light'}
                    },
                    activeHeavyTask: {name: null},
                    services       : options.services,
                    runtime        : options.runtime
                });

                expect(forwarded).toBe(enabled);
            }
        });
    });

    test('buildOrchestratorSchedulingOptions forwards embedDrainLivenessWatchdogLaneRecordPath into the live watchdog pipeline', async () => {
        const {appendWalMemory}                         = await import('../../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs');
        const {writeModelLaneDecision}                  = await import('../../../../../../../ai/services/graph/lmsModelLaneStore.mjs');
        const {clearEmbeddingLaneWatchdogFallbackCache} = await import('../../../../../../../ai/daemons/orchestrator/scheduling/embedDrainLivenessWatchdog.mjs');

        const tmpDir         = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-pipeline-lane-record-wire-'));
        const walDir         = path.join(tmpDir, 'wal');
        const laneRecordPath = path.join(tmpDir, 'lms-model-lanes.json');

        try {
            clearEmbeddingLaneWatchdogFallbackCache();
            await writeModelLaneDecision({recordPath: laneRecordPath, lane: 'embedding', enabled: false, by: 'owner:github:1', reason: 'Pause embedding'});
            await appendWalMemory({
                id       : 'm-stale-wire',
                timestamp: Date.now() - 8 * 60 * 60 * 1000,
                metadata : {prompt: 'p', response: 'r', thought: 't'},
                document : 'doc'
            }, {dir: walDir, planeId: 'test-memory-plane'});

            const outcomes         = [];
            const alarmCalls       = [];
            const taskState        = {'embed-drain-liveness-watchdog': {running: false, lastRunAt: 0}};
            const taskStateService = {
                getState()      { return taskState; },
                getTaskState(n) { return taskState[n]; },
                markStarted(n)  { taskState[n].running = true; taskState[n].lastRunAt = Date.now(); },
                markCompleted(n){ taskState[n].running = false; },
                markFailed(n)   { taskState[n].running = false; }
            };

            const orchestrator = makeOrchestratorAdapterFixture({
                taskStateService,
                embedDrainLivenessWatchdogWalDir        : walDir,
                embedDrainLivenessWatchdogThresholdMs   : 6 * 60 * 60 * 1000,
                embedDrainLivenessWatchdogLaneRecordPath: laneRecordPath,
                embedDrainLivenessWatchdogGetDueTask    : () => ({
                    taskName: 'embed-drain-liveness-watchdog',
                    source  : 'periodic-health-check',
                    reason  : 'periodic-health-check:1'
                }),
                embedDrainLivenessAlarmDispatcher: async payload => { alarmCalls.push(payload); },
                healthService                    : {
                    recordTaskOutcome(taskName, status, details) { outcomes.push({taskName, status, details}); }
                },
                maintenanceBackpressureService: {
                    getActiveHeavyMaintenanceTask() { return null; },
                    isHeavyMaintenanceTask()        { return false; },
                    isHeavyMaintenanceConflict()    { return false; },
                    recordDeferral()                {}
                }
            });

            const registry = [TASK_REGISTRY.find(d => d.taskName === 'embed-drain-liveness-watchdog')];
            const options  = buildOrchestratorSchedulingOptions({
                orchestrator,
                config: makeAdapterConfig(),
                now   : Date.now(),
                registry
            });

            // Key assertion: buildOrchestratorSchedulingOptions must wire the laneRecordPath key into runtime.
            expect(options.runtime.embedDrainLivenessWatchdogLaneRecordPath).toBe(laneRecordPath);

            runSchedulingPipeline(options);

            const deadline = Date.now() + 2000;
            while (Date.now() < deadline && (taskState['embed-drain-liveness-watchdog'].running || !outcomes.some(o => o.status === 'completed' || o.status === 'failed'))) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }

            expect(alarmCalls).toHaveLength(0);
            expect(outcomes.some(o => o.status === 'failed')).toBe(false);
            const completed = outcomes.find(o => o.status === 'completed');
            expect(completed).toBeTruthy();
            expect(completed.details.intentionallyPaused).toBe(true);
        } finally {
            clearEmbeddingLaneWatchdogFallbackCache();
            await fs.remove(tmpDir);
        }
    });
});
