import {test, expect}                                       from '@playwright/test';
import fs                                                   from 'fs-extra';
import path                                                 from 'path';
import Neo                                                  from 'neo.mjs/src/Neo.mjs';
import * as core                                            from 'neo.mjs/src/core/_export.mjs';
import { buildSupervisedTaskEnv, ProcessSupervisorService } from '../../../../../../../ai/daemons/orchestrator/services/ProcessSupervisorService.mjs';
import { TaskStateService }                                 from '../../../../../../../ai/daemons/orchestrator/services/TaskStateService.mjs';
import { buildTaskDefinitions }                              from '../../../../../../../ai/daemons/orchestrator/taskDefinitions.mjs';

function createTestService() {
    const dataDir = `/tmp/process-supervisor-service-test-${Date.now()}-${Math.random()}`;
    fs.ensureDirSync(dataDir);
    const logEntries   = [];
    const stateCalls   = [];
    const taskOutcomes = [];

    const taskDefinitions = {
        mockTask: {
            label          : 'Mock Task',
            command        : 'echo',
            args           : ['hello'],
            pidFileName    : 'mockTask.pid',
            expectedCommand: 'echo'
        },
        'memory-summary-backfill': {
            label            : 'memory miniSummary backfill',
            command          : 'node',
            args             : ['backfill-memory-summaries.mjs'],
            pidFileName      : 'memory-summary-backfill.pid',
            expectedCommand  : 'backfill-memory-summaries.mjs',
            captureStdoutJson: true
        },
        kbSync: {
            label            : 'knowledge base sync',
            command          : 'node',
            args             : ['syncKnowledgeBase.mjs'],
            pidFileName      : 'kb-sync.pid',
            expectedCommand  : 'syncKnowledgeBase.mjs',
            captureStdoutJson: true
        }
    };

    const mockTaskStateService = {
        getTaskState   : (name) => ({ running: false, pid: null }),
        markStarted    : () => {},
        markSpawnFailed: () => {},
        markSpawned    : () => {},
        markFailed     : () => {},
        markCompleted  : taskName => stateCalls.push({action: 'completed', taskName}),
        markSkipped    : taskName => stateCalls.push({action: 'skipped', taskName}),
        markReady      : () => {},
        clearRecovered : () => true,
        adoptRunning   : () => {}
    };

    const mockHealthService = {
        recordTaskOutcome: (taskName, status, details) => taskOutcomes.push({details, status, taskName})
    };

    const service = Neo.create(ProcessSupervisorService, {
        dataDir,
        taskDefinitions,
        taskStateService: mockTaskStateService,
        healthService   : mockHealthService,
        writeLog        : (level, message) => logEntries.push({level, message}),
        spawnFn         : () => ({ pid: 1234, on: () => {} }),
        processCommand  : (pid) => 'echo hello'
    });

    return { service, dataDir, logEntries, mockTaskStateService, stateCalls, taskOutcomes };
}

function createManualChild() {
    let closeHandler;
    let errorHandler;
    let stdoutHandler;

    return {
        child: {
            pid   : 9999,
            stderr: {on: () => {}},
            stdout: {
                on(eventName, handler) {
                    if (eventName === 'data') {
                        stdoutHandler = handler;
                    }
                }
            },
            on(eventName, handler) {
                if (eventName === 'close') {
                    closeHandler = handler;
                }
                if (eventName === 'error') errorHandler = handler;
            }
        },
        close(code = 0) {
            closeHandler?.(code);
        },
        error(error) {
            errorHandler?.(error);
        },
        writeStdout(payload) {
            stdoutHandler?.(Buffer.from(payload));
        }
    };
}

test.describe('Neo.ai.daemons.services.ProcessSupervisorService', () => {
    test('getChildLogLevel honors the [LOG]/[INFO]/[WARN] prefix contract; unprefixed child stderr fails safe to ERROR', () => {
        const { service } = createTestService();

        // Prefixed progress — the contract the supervised maintenance children (syncKnowledgeBase,
        // reconcileActiveChunks) now honor — classifies to its declared level.
        expect(service.getChildLogLevel('[INFO]    Waiting for Lifecycle Service...')).toBe('INFO');
        expect(service.getChildLogLevel('[INFO] ✅ Services Ready. Starting Synchronization...')).toBe('INFO');
        expect(service.getChildLogLevel('[LOG] Processed and embedded batch 2 of 328')).toBe('INFO');
        expect(service.getChildLogLevel('[WARN] [reconcileActiveChunks] removed duplicate pr-1.md')).toBe('WARN');

        // Unprefixed → ERROR fail-safe: a genuine unprefixed failure must never be silently downgraded.
        expect(service.getChildLogLevel('❌ Synchronization Failed: Error: boom')).toBe('ERROR');
        expect(service.getChildLogLevel('some unexpected line')).toBe('ERROR');
    });

    test('writeChildStderr trims to [ProcessSupervisor] [childSource] message — single level stamp, level preserved, no task/stderr framing', () => {
        const { service, logEntries } = createTestService();

        // The child line already carries [LEVEL] [source]; the relay strips the duplicate [LEVEL] + the
        // `<task> stderr:` framing, logging once as [ProcessSupervisor] [<childSource>] <message>.
        service.writeChildStderr('[INFO] [MemoryService] miniSummary backfill complete: 9/9');
        expect(logEntries.at(-1)).toEqual({level: 'INFO', message: '[ProcessSupervisor] [MemoryService] miniSummary backfill complete: 9/9'});

        // The child's severity is preserved (not hardcoded INFO) and never duplicated in the message.
        service.writeChildStderr('[WARN] [reconcileActiveChunks] removed duplicate pr-1.md');
        expect(logEntries.at(-1)).toEqual({level: 'WARN', message: '[ProcessSupervisor] [reconcileActiveChunks] removed duplicate pr-1.md'});

        // Unprefixed child failure → ERROR fail-safe, passed through unstripped (nothing to strip).
        service.writeChildStderr('❌ Synchronization Failed: Error: boom');
        expect(logEntries.at(-1)).toEqual({level: 'ERROR', message: '[ProcessSupervisor] ❌ Synchronization Failed: Error: boom'});
    });

    test('getTaskPidFile returns correct path', () => {
        const { service, dataDir } = createTestService();
        const pidFile              = service.getTaskPidFile('mockTask');

        expect(pidFile).toBe(path.join(dataDir, 'mockTask.pid'));
    });

    test('recoverTask clears a dead Chroma pidfile instead of adopting it (#14297)', () => {
        const {service, dataDir} = createTestService();
        const adopted            = [];
        const watched            = [];
        const probed             = [];
        const pidFile            = path.join(dataDir, 'chroma.pid');
        const originalKill       = process.kill;

        service.taskDefinitions.chroma = {
            label          : 'chroma daemon',
            command        : 'chroma',
            args           : ['run'],
            pidFileName    : 'chroma.pid',
            expectedCommand: 'chroma'
        };
        service.taskStateService.adoptRunning = (taskName, pid) => adopted.push({pid, taskName});
        service.watchRecoveredTask            = (taskName, pid) => watched.push({pid, taskName});
        fs.writeFileSync(pidFile, '4242');

        process.kill = (pid, signal) => {
            probed.push({pid, signal});
            throw Object.assign(new Error('stale pid'), {code: 'ESRCH'});
        };

        try {
            service.recoverTask('chroma');
        } finally {
            process.kill = originalKill;
        }

        expect(probed).toEqual([{pid: 4242, signal: 0}]);
        expect(fs.existsSync(pidFile)).toBe(false);
        expect(adopted).toEqual([]);
        expect(watched).toEqual([]);
    });

    test('runTask spawns child and updates state', () => {
        const { service, mockTaskStateService } = createTestService();

        let spawnCalled       = false;
        let markSpawnedCalled = false;

        service.spawnFn = () => {
            spawnCalled = true;
            return { pid: 9999, on: () => {} };
        };

        service.taskStateService.markSpawned = (name, pid) => {
            if (name === 'mockTask' && pid === 9999) {
                markSpawnedCalled = true;
            }
        };

        const result = service.runTask('mockTask', 'test-reason');

        expect(result).toBe(true);
        expect(spawnCalled).toBe(true);
        expect(markSpawnedCalled).toBe(true);
    });

    for (const rejectHook of [false, true]) {
        test(`runTask holds completion until the success hook ${rejectHook ? 'rejects' : 'resolves'}`, async () => {
            const {service, stateCalls, taskOutcomes, logEntries} = createTestService(),
                  manualChild                                     = createManualChild(),
                  hookError                                       = new Error('success hook unavailable');
            let resolveHook, rejectPending, resolveCompleted, releases = 0, failures = 0;
            const pending   = new Promise((resolve, reject) => {resolveHook = resolve; rejectPending = reject}),
                  completed = new Promise(resolve => {resolveCompleted = resolve});

            service.spawnFn = () => manualChild.child;
            service.taskStateService.markFailed = () => { failures++ };
            expect(service.runTask('mockTask', 'hook-witness', () => pending, {
                onComplete() { releases++; resolveCompleted() }
            })).toBe(true);

            manualChild.close(0);
            manualChild.error(new Error('late child event after exit'));
            await Promise.resolve();
            expect(stateCalls).toEqual([]);
            expect(taskOutcomes.filter(entry => ['completed', 'failed'].includes(entry.status))).toEqual([]);
            expect(failures).toBe(0);
            expect(releases).toBe(0);

            rejectHook ? rejectPending(hookError) : resolveHook();
            await completed;
            expect(releases).toBe(1);

            if (rejectHook) {
                expect(failures).toBe(1);
                expect(stateCalls).toEqual([]);
                expect(taskOutcomes.filter(entry => entry.status === 'failed')).toEqual([
                    expect.objectContaining({taskName: 'mockTask', details: expect.objectContaining({
                        phase: 'success-hook', error: hookError.message
                    })})
                ]);
                expect(logEntries.some(entry => entry.message.includes('success hook failed'))).toBe(true)
            } else {
                expect(failures).toBe(0);
                expect(stateCalls).toEqual([{action: 'completed', taskName: 'mockTask'}]);
                expect(taskOutcomes.filter(entry => entry.status === 'completed')).toHaveLength(1)
            }
        })
    }

    test('runTask preserves synchronous success-hook completion', () => {
        const {service, stateCalls} = createTestService(), manualChild = createManualChild(), events = [];
        service.spawnFn = () => manualChild.child;

        expect(service.runTask('mockTask', 'sync-hook', () => events.push('success'), {
            onComplete() { events.push('release') }
        })).toBe(true);
        manualChild.close(0);

        expect(events).toEqual(['success', 'release']);
        expect(stateCalls).toEqual([{action: 'completed', taskName: 'mockTask'}])
    });

    test('watchdog aborts a stalled success hook without killing the closed child or finalizing twice', async () => {
        const {service, stateCalls, taskOutcomes} = createTestService(), manualChild = createManualChild();
        let resolveHook, signal, kills = 0, releases = 0, failures = 0;
        const pending = new Promise(resolve => {resolveHook = resolve});

        service.taskDefinitions.mockTask.maxRuntimeMs = 40;
        manualChild.child.kill = () => { kills++ };
        service.spawnFn = () => manualChild.child;
        service.taskStateService.markFailed = () => { failures++ };

        expect(service.runTask('mockTask', 'stalled-hook', context => {
            signal = context.signal;
            return pending
        }, {onComplete() { releases++ }})).toBe(true);
        manualChild.close(0);

        expect(signal.aborted).toBe(false);
        expect(releases).toBe(0);
        await expect.poll(() => releases).toBe(1);
        expect(signal.aborted).toBe(true);
        expect(kills).toBe(0);
        expect(failures).toBe(1);
        expect(stateCalls).toEqual([]);
        expect(taskOutcomes.filter(entry => entry.status === 'failed')).toEqual([
            expect.objectContaining({taskName: 'mockTask', details: expect.objectContaining({phase: 'watchdog-timeout'})})
        ]);

        resolveHook();
        await new Promise(resolve => setImmediate(resolve));
        expect(releases).toBe(1);
        expect(failures).toBe(1);
        expect(stateCalls).toEqual([]);
        expect(taskOutcomes.filter(entry => ['failed', 'completed'].includes(entry.status))).toHaveLength(1)
    });

    test('runTask watchdog kills a child that exceeds maxRuntimeMs and finalizes it as failed', async () => {
        const { service, taskOutcomes } = createTestService();
        let   killed                    = false;

        service.taskDefinitions = {
            ...service.taskDefinitions,
            watchdogTask: {
                label          : 'Watchdog Task',
                command        : 'sleep',
                args           : ['999'],
                pidFileName    : 'watchdog.pid',
                expectedCommand: 'sleep',
                maxRuntimeMs   : 40
            }
        };

        // Fake child that never fires 'close' — simulates a hung child (e.g. a downstream call
        // with no timeout). The watchdog must kill it rather than let its running flag stick.
        service.spawnFn = () => ({pid: 4242, on: () => {}, kill: () => { killed = true; }, stderr: {on: () => {}}});

        const result = service.runTask('watchdogTask', 'watchdog-test');
        expect(result).toBe(true);

        await new Promise(resolve => setTimeout(resolve, 150));

        expect(killed).toBe(true);
        const failed = taskOutcomes.find(o => o.status === 'failed' && o.details?.phase === 'watchdog-timeout');
        expect(failed).toBeTruthy();
    });

    test('runTask does NOT arm a watchdog when maxRuntimeMs is unset (opt-in)', async () => {
        const { service } = createTestService();
        let   killed      = false;

        // mockTask has no maxRuntimeMs → no watchdog → a long-lived child is left alone.
        service.spawnFn = () => ({pid: 4243, on: () => {}, kill: () => { killed = true; }, stderr: {on: () => {}}});

        service.runTask('mockTask', 'no-watchdog-test');
        await new Promise(resolve => setTimeout(resolve, 80));

        expect(killed).toBe(false);
    });

    test('runTask skips if already running', () => {
        const { service, mockTaskStateService } = createTestService();

        service.taskStateService.getTaskState = () => ({ running: true, pid: 1234 });

        let spawnCalled = false;
        service.spawnFn = () => {
            spawnCalled = true;
            return { pid: 9999, on: () => {} };
        };

        const result = service.runTask('mockTask', 'test-reason');

        expect(result).toBe(false);
        expect(spawnCalled).toBe(false);
    });

    test('runTask classifies child stderr log prefixes', () => {
        const { service, logEntries } = createTestService();
        let stderrHandler;

        service.spawnFn = () => ({
            pid   : 9999,
            stderr: {
                on: (eventName, handler) => {
                    if (eventName === 'data') {
                        stderrHandler = handler;
                    }
                }
            },
            on: () => {}
        });

        service.runTask('mockTask', 'test-reason');

        stderrHandler(Buffer.from([
            '[LOG] Processed and embedded batch 83 of 237',
            '[INFO] Sync still running',
            '[WARN] Slow embedding batch',
            '[ERROR] Failed embedding batch',
            'plain stderr output'
        ].join('\n')));

        // The relay strips each child line's [LEVEL] + the `<task> stderr:` framing, logging once as
        // [ProcessSupervisor] <message> at the child's parsed severity (unprefixed → ERROR fail-safe).
        const childLogs = logEntries.filter(entry => /^\[ProcessSupervisor\] (Processed|Sync|Slow|Failed|plain)/.test(entry.message));

        expect(childLogs).toEqual([
            {level: 'INFO',  message: '[ProcessSupervisor] Processed and embedded batch 83 of 237'},
            {level: 'INFO',  message: '[ProcessSupervisor] Sync still running'},
            {level: 'WARN',  message: '[ProcessSupervisor] Slow embedding batch'},
            {level: 'ERROR', message: '[ProcessSupervisor] Failed embedding batch'},
            {level: 'ERROR', message: '[ProcessSupervisor] plain stderr output'}
        ]);
    });

    test('#13777: opted-in stdout JSON is recorded on successful child completion', () => {
        const { service, stateCalls, taskOutcomes } = createTestService();
        const manualChild                           = createManualChild();

        service.taskDefinitions.mockTask.captureStdoutJson = true;
        service.spawnFn = (command, args, options) => {
            expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
            return manualChild.child;
        };

        expect(service.runTask('mockTask', 'test-reason')).toBe(true);
        manualChild.writeStdout(JSON.stringify({
            success       : true,
            processed     : 8,
            updated       : 2,
            deferred      : 6,
            missingContent: 0,
            runBudgetHit  : false
        }));
        manualChild.close(0);

        expect(stateCalls).toContainEqual({action: 'completed', taskName: 'mockTask'});
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'completed',
            taskName: 'mockTask',
            details : expect.objectContaining({
                processed     : 8,
                updated       : 2,
                deferred      : 6,
                missingContent: 0,
                runBudgetHit  : false
            })
        }));
    });

    test('#13777: memory-summary-backfill lease-held stdout marks skipped with child reason', () => {
        const { service, stateCalls, taskOutcomes } = createTestService();
        const manualChild                           = createManualChild();

        service.spawnFn = () => manualChild.child;

        expect(service.runTask('memory-summary-backfill', 'pending-memory-minisummary:50')).toBe(true);
        manualChild.writeStdout(JSON.stringify({
            success : true,
            deferred: true,
            reason  : 'heavy-maintenance-lease-held',
            holder  : {owner: 'summary'}
        }));
        manualChild.close(0);

        expect(stateCalls).toContainEqual({action: 'skipped', taskName: 'memory-summary-backfill'});
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'skipped',
            taskName: 'memory-summary-backfill',
            details : expect.objectContaining({
                reasonCode : 'heavy-maintenance-lease-held',
                childReason: 'heavy-maintenance-lease-held',
                deferred   : true
            })
        }));
    });

    test('#13777: malformed opted-in stdout fails soft and preserves success classification', () => {
        const { service, stateCalls, taskOutcomes } = createTestService();
        const manualChild                           = createManualChild();

        service.taskDefinitions.mockTask.captureStdoutJson = true;
        service.spawnFn = () => manualChild.child;

        expect(service.runTask('mockTask', 'test-reason')).toBe(true);
        manualChild.writeStdout('{not-json');
        manualChild.close(0);

        expect(stateCalls).toContainEqual({action: 'completed', taskName: 'mockTask'});
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status : 'completed',
            details: expect.objectContaining({
                stdoutJsonParseError: expect.any(String),
                stdoutJsonBytes     : 9
            })
        }));
    });

    test('#13784: kbSync lease-held stdout records skipped, not false-green completed', () => {
        const { service, stateCalls, taskOutcomes } = createTestService();
        const manualChild                           = createManualChild();

        service.spawnFn = () => manualChild.child;

        expect(service.runTask('kbSync', 'periodic-sync:1800000')).toBe(true);
        manualChild.writeStdout(JSON.stringify({
            deferred: true,
            reason  : 'heavy-maintenance-lease-held',
            holder  : {owner: 'summary', reason: 'periodic-sweep', pid: 6988}
        }));
        manualChild.close(0);

        expect(stateCalls).toContainEqual({action: 'skipped', taskName: 'kbSync'});
        expect(stateCalls).not.toContainEqual({action: 'completed', taskName: 'kbSync'});
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'skipped',
            taskName: 'kbSync',
            details : expect.objectContaining({
                reasonCode : 'heavy-maintenance-lease-held',
                childReason: 'heavy-maintenance-lease-held',
                deferred   : true
            })
        }));
    });

    test('#13784: kbSync real sync (deferred:false) records completed with embed counts', () => {
        const { service, stateCalls, taskOutcomes } = createTestService();
        const manualChild                           = createManualChild();

        service.spawnFn = () => manualChild.child;

        expect(service.runTask('kbSync', 'periodic-sync:1800000')).toBe(true);
        manualChild.writeStdout(JSON.stringify({deferred: false, added: 2566, deleted: 1513}));
        manualChild.close(0);

        expect(stateCalls).toContainEqual({action: 'completed', taskName: 'kbSync'});
        expect(stateCalls).not.toContainEqual({action: 'skipped', taskName: 'kbSync'});
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'completed',
            taskName: 'kbSync',
            details : expect.objectContaining({added: 2566, deleted: 1513})
        }));
    });

    test('runTask dedupes repeated already-running skip logs', () => {
        const { service, logEntries, taskOutcomes } = createTestService();

        service.taskStateService.getTaskState = () => ({ running: true, pid: 1234 });

        service.runTask('mockTask', 'same-reason');
        service.runTask('mockTask', 'same-reason');
        service.runTask('mockTask', 'different-reason');

        const skipLogs        = logEntries.filter(entry => entry.message.includes('task already running'));
        const skippedOutcomes = taskOutcomes.filter(entry => entry.status === 'skipped');

        expect(skipLogs.length).toBe(2);
        expect(skippedOutcomes.length).toBe(3);
    });

    test('runTask records ready state after a post-spawn hook succeeds', async () => {
        const { service, taskOutcomes } = createTestService();
        let   readyMarked               = false;

        service.taskDefinitions.mockTask.postSpawn = async () => ({models: ['chat', 'embedding']});
        service.taskStateService.markReady = taskName => {
            readyMarked = taskName === 'mockTask';
        };
        service.spawnFn = () => ({
            pid   : 9999,
            stderr: {on: () => {}},
            on    : () => {}
        });

        expect(service.runTask('mockTask', 'test-reason')).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(readyMarked).toBe(true);
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'ready',
            taskName: 'mockTask',
            details : expect.objectContaining({
                readiness: {models: ['chat', 'embedding']}
            })
        }));
    });

    test('recordTaskOutcome records failed backup outcomes without breaking HealthService', async () => {
        const { service, taskOutcomes } = createTestService();
        const escalations               = [];

        service.recoveryActuatorService = {
            async recordDiagnosis(diagnosisEvent, options) {
                escalations.push({diagnosisEvent, options});
                return {status: 'recorded'};
            }
        };

        service.recordTaskOutcome('backup', 'failed', {
            reason: 'periodic-backup',
            code  : 1
        });
        service.recordTaskOutcome('kbSync', 'failed', {reason: 'other-task'});

        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            taskName: 'backup',
            status  : 'failed',
            details : expect.objectContaining({code: 1})
        }));
        expect(escalations).toHaveLength(1);
        expect(escalations[0].options).toMatchObject({
            now   : expect.any(Number),
            reason: 'maintenance-task-failure'
        });
        expect(escalations[0].diagnosisEvent).toMatchObject({
            type          : 'recovery-diagnosis',
            recoveryClass : 'ambiguous',
            targetIdentity: {kind: 'supervised-task', id: 'backup'},
            source        : 'task-outcome-diagnostics',
            details       : expect.objectContaining({
                actionClass   : 'record',
                reasonCode    : 'maintenance-task-failure',
                taskName      : 'backup',
                taskStatus    : 'failed',
                outcomeDetails: expect.objectContaining({code: 1})
            })
        });
    });

    test('recordTaskOutcome logs but swallows backup record failures', async () => {
        const { service, logEntries } = createTestService();

        service.recoveryActuatorService = {
            async recordDiagnosis() {
                throw new Error('page unavailable');
            }
        };

        service.recordTaskOutcome('backup', 'failed', {reason: 'periodic-backup'});
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(logEntries).toContainEqual(expect.objectContaining({
            level  : 'ERROR',
            message: expect.stringContaining('Failed to escalate backup failure: page unavailable')
        }));
    });

    test('runTask records degraded state when a post-spawn hook returns partial readiness (#12264)', async () => {
        const { service, logEntries, taskOutcomes } = createTestService();
        let   readyMarked                           = false;
        let closeHandler;

        service.taskDefinitions.mockTask.postSpawn = async () => ({
            ready             : false,
            degraded          : true,
            missingModels     : ['chat-model'],
            operatorDiagnostic: {
                code   : 'LMS_LOAD_FAILURE_CIRCUIT_OPEN',
                summary: 'chat-model load blocked after three equal failures'
            }
        });
        service.taskStateService.markReady = () => {
            readyMarked = true;
        };
        service.spawnFn = () => ({
            pid   : 9999,
            stderr: {on: () => {}},
            on    : (eventName, handler) => {
                if (eventName === 'close') {
                    closeHandler = handler;
                }
            }
        });

        expect(service.runTask('mockTask', 'test-reason')).toBe(true);
        closeHandler(0);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(readyMarked).toBe(false);
        expect(logEntries).toContainEqual(expect.objectContaining({
            level  : 'WARN',
            message: expect.stringContaining('degraded readiness — chat-model load blocked after three equal failures.')
        }));
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'degraded',
            taskName: 'mockTask',
            details : expect.objectContaining({
                readiness: expect.objectContaining({
                    ready        : false,
                    missingModels: ['chat-model']
                })
            })
        }));
        expect(taskOutcomes.filter(entry => entry.status === 'completed')).toEqual([]);
    });

    test('runTask fails and terminates the child when a post-spawn hook fails', async () => {
        const { service, taskOutcomes } = createTestService();
        let   killed                    = false;
        let   failed                    = false;

        service.taskDefinitions.mockTask.postSpawn = async () => {
            throw new Error('models missing');
        };
        service.taskStateService.markFailed = taskName => {
            failed = taskName === 'mockTask';
        };
        service.spawnFn = () => ({
            pid   : 9999,
            stderr: {on: () => {}},
            kill  : () => { killed = true; },
            on    : () => {}
        });

        expect(service.runTask('mockTask', 'test-reason')).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(killed).toBe(true);
        expect(failed).toBe(true);
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status : 'failed',
            details: expect.objectContaining({
                phase: 'post-spawn-readiness',
                error: 'models missing'
            })
        }));
    });

    test('#13954: liveness-readiness hook dedupes repeated success logs but records each outcome', async () => {
        const { service, logEntries, taskOutcomes } = createTestService();
        let   readyMarks                            = 0;

        service.taskDefinitions.mockTask.postSpawn = async () => ({ready: true, loadedModels: ['embedding-model']});
        service.taskStateService.markReady = taskName => {
            if (taskName === 'mockTask') {
                readyMarks++;
            }
        };

        await service.runLivenessReadinessHook('mockTask', service.taskDefinitions.mockTask, 'liveness-confirmed');
        await service.runLivenessReadinessHook('mockTask', service.taskDefinitions.mockTask, 'liveness-confirmed');

        const successLogs   = logEntries.filter(entry => entry.message.includes('completed successfully after liveness confirmation'));
        const readyOutcomes = taskOutcomes.filter(entry => entry.status === 'ready' && entry.taskName === 'mockTask');

        expect(successLogs.length).toBe(1);
        expect(readyMarks).toBe(2);
        expect(readyOutcomes.length).toBe(2);
    });

    test('#13954: liveness-readiness success logs again after degraded readiness recovers', async () => {
        const { service, logEntries } = createTestService();
        let   onFailureCalls          = 0;
        const readinessResults        = [
            {ready: true},
            {ready: true},
            {
                ready             : false,
                degraded          : true,
                missingModels     : ['chat-model'],
                operatorDiagnostic: {
                    code   : 'LMS_LOAD_FAILURE_CIRCUIT_OPEN',
                    summary: 'chat-model load blocked after three equal failures'
                }
            },
            {ready: true}
        ];

        service.taskDefinitions.mockTask.postSpawn = async () => readinessResults.shift();

        const onFailure = () => { onFailureCalls++ };

        await service.runLivenessReadinessHook('mockTask', service.taskDefinitions.mockTask, 'liveness-confirmed', onFailure);
        await service.runLivenessReadinessHook('mockTask', service.taskDefinitions.mockTask, 'liveness-confirmed', onFailure);
        await service.runLivenessReadinessHook('mockTask', service.taskDefinitions.mockTask, 'liveness-confirmed', onFailure);
        await service.runLivenessReadinessHook('mockTask', service.taskDefinitions.mockTask, 'liveness-confirmed', onFailure);

        const successLogs  = logEntries.filter(entry => entry.message.includes('completed successfully after liveness confirmation'));
        const degradedLogs = logEntries.filter(entry => entry.message.includes('degraded readiness after liveness confirmation'));

        expect(successLogs.length).toBe(2);
        expect(degradedLogs.length).toBe(1);
        expect(onFailureCalls).toBe(0);
        expect(degradedLogs[0].message).toContain('chat-model load blocked after three equal failures.');
    });

    test('the degraded readiness line carries the LM Studio heal receipt without operator imperatives (#493)', async () => {
        const {ensureLmsModelsLoaded} = await import('../../../../../../../ai/services/graph/providerReadinessHelper.mjs');
        const {service, logEntries}   = createTestService();

        service.taskDefinitions.mockTask.postSpawn = () => ensureLmsModelsLoaded({
            host                  : 'http://127.0.0.1:1234',
            models                : ['embed-model'],
            contextLengths        : {'embed-model': 32768},
            roleByModel           : {'embed-model': 'embedding'},
            replacementStatePath  : null,
            maxReplacementFailures: 1,
            allowPartial          : true,
            attempts              : 1,
            delayMs               : 0,
            timeoutMs             : 10,
            fetchModelIds         : async () => ['embed-model'],
            fetchLoadedModels     : async () => [{id: 'embed-model', contextLength: 8192, ttlMs: 3600000}],
            unloadModel           : async () => {},
            loadModel             : async () => { throw new Error('lms load embed-model failed: insufficient memory'); },
            log                   : {info() {}, warn() {}}
        });

        await service.runLivenessReadinessHook('mockTask', service.taskDefinitions.mockTask, 'liveness-confirmed');

        const degraded = logEntries.find(entry => entry.message.includes('degraded readiness after liveness confirmation'));

        expect(degraded.message).toContain("LM Studio resident heal exhausted for role 'embedding' ('embed-model') after 1/1 failed replacement(s)");
        expect(degraded.message).not.toMatch(/lms unload|lms load|operator action/i);
    });

    test('reconcileSingletonPort SIGKILLs extra listeners but keeps the canonical pid', () => {
        const { service, taskOutcomes } = createTestService();
        const killed                    = [];

        service.taskDefinitions.mockTask.singletonPort = 8000;
        service.taskStateService.getTaskState = () => ({running: true, pid: 100});
        service.listPortListeners = () => [100, 200, 300];
        service.processCommand    = () => 'echo serving';
        service.killProcess       = pid => killed.push(pid);

        const reaped = service.reconcileSingletonPort('mockTask');

        expect(reaped).toBe(2);
        expect(killed).toEqual([200, 300]);
        expect(taskOutcomes.filter(o => o.status === 'reaped-duplicate').length).toBe(2);
    });

    test('reconcileSingletonPort leaves a process whose command is not the task command', () => {
        const { service } = createTestService();
        const killed      = [];

        service.taskDefinitions.mockTask.singletonPort = 8000;
        service.taskStateService.getTaskState = () => ({running: true, pid: 100});
        service.listPortListeners = () => [200];
        service.processCommand    = () => 'unrelated-process';
        service.killProcess       = pid => killed.push(pid);

        expect(service.reconcileSingletonPort('mockTask')).toBe(0);
        expect(killed).toEqual([]);
    });

    test('reconcileSingletonPort is a no-op for tasks without a singletonPort', () => {
        const { service } = createTestService();
        let   probed      = false;

        service.listPortListeners = () => { probed = true; return [200]; };

        expect(service.reconcileSingletonPort('mockTask')).toBe(0);
        expect(probed).toBe(false);
    });

    test('reconcileSingletonPort (defer) adopts the live expectedCommand holder instead of re-spawning', () => {
        const { service, taskOutcomes } = createTestService();
        const killed                    = [];
        const adopted                   = [];
        const watched                   = [];

        service.taskDefinitions.mockTask.singletonPort           = 8000;
        service.taskDefinitions.mockTask.duplicateListenerPolicy = 'defer';
        service.taskDefinitions.mockTask.expectedCommand         = 'serve';
        service.taskStateService.getTaskState = () => ({running: false, pid: null});
        service.taskStateService.adoptRunning = (name, pid) => adopted.push({name, pid});
        service.watchRecoveredTask = (name, pid) => watched.push({name, pid});
        service.getTaskPidFile     = () => null; // pidfile write is try-guarded; skip the real FS write
        service.listPortListeners  = () => [200];
        service.processCommand     = () => 'node serve --port 8000';
        service.killProcess        = pid => killed.push(pid);

        const reaped = service.reconcileSingletonPort('mockTask');

        expect(reaped).toBe(0);                                   // defer never reaps
        expect(killed).toEqual([]);                              // never kills the externally-owned holder
        expect(adopted).toEqual([{name: 'mockTask', pid: 200}]); // adopts the live holder into tracked state
        expect(watched).toEqual([{name: 'mockTask', pid: 200}]); // watches it for exit
        expect(taskOutcomes.filter(o => o.status === 'adopted').length).toBe(1);
    });

    test('reconcileSingletonPort (defer) is a no-op when the task is already tracked-running', () => {
        const { service } = createTestService();
        const adopted     = [];
        let   probed      = false;

        service.taskDefinitions.mockTask.singletonPort           = 8000;
        service.taskDefinitions.mockTask.duplicateListenerPolicy = 'defer';
        service.taskStateService.getTaskState = () => ({running: true, pid: 100});
        service.taskStateService.adoptRunning = (name, pid) => adopted.push({name, pid});
        service.listPortListeners = () => { probed = true; return [200]; };

        expect(service.reconcileSingletonPort('mockTask')).toBe(0);
        expect(probed).toBe(false); // already running → does not probe the port or adopt
        expect(adopted).toEqual([]);
    });

    test('reconcileSingletonPort (defer) does not adopt a foreign command holding the port', () => {
        const { service } = createTestService();
        const adopted     = [];
        const killed      = [];

        service.taskDefinitions.mockTask.singletonPort           = 8000;
        service.taskDefinitions.mockTask.duplicateListenerPolicy = 'defer';
        service.taskDefinitions.mockTask.expectedCommand         = 'serve';
        service.taskStateService.getTaskState = () => ({running: false, pid: null});
        service.taskStateService.adoptRunning = (name, pid) => adopted.push({name, pid});
        service.listPortListeners  = () => [200];
        service.processCommand     = () => 'some-unrelated-process';
        service.killProcess        = pid => killed.push(pid);

        expect(service.reconcileSingletonPort('mockTask')).toBe(0);
        expect(adopted).toEqual([]); // foreign command → not adopted
        expect(killed).toEqual([]);  // defer → never killed either
    });

    test('full poll (reconcileSingletonPort → superviseTask): a defer task with a FOREIGN port holder never adopts, kills, or spawns', async () => {
        const { service, taskOutcomes } = createTestService();
        const spawned                   = [];
        const adopted                   = [];
        const killed                    = [];

        service.taskDefinitions.mockTask.singletonPort           = 8000;
        service.taskDefinitions.mockTask.duplicateListenerPolicy = 'defer';
        // mockTask.expectedCommand is 'echo'; the holder below is a foreign command.
        service.taskDefinitions.mockTask.livenessProbe           = async () => false; // down → the restart path (the pre-fix spawn trigger)
        service.taskStateService.getTaskState = () => ({running: false, pid: null, lastRunAt: 0});
        service.taskStateService.adoptRunning = (name, pid) => adopted.push({name, pid});
        service.listPortListeners = () => [4321];            // a process holds the port
        service.processCommand    = () => 'node server.mjs'; // FOREIGN (does not include 'echo')
        service.killProcess       = pid => killed.push(pid);
        service.spawnFn           = (command, args) => { spawned.push({command, args}); return {pid: 9999, on: () => {}, stderr: {on: () => {}}, stdout: {on: () => {}}}; };

        // Production poll order: reconcile THEN supervise.
        service.reconcileSingletonPort('mockTask');
        service.superviseTask('mockTask', 1000000, 0);

        // Flush the async liveness-gate path — where the pre-fix code spawned into the held port.
        await new Promise(resolve => setTimeout(resolve, 0));
        await Promise.resolve();

        expect(adopted).toEqual([]); // foreign command → not adopted
        expect(killed).toEqual([]);  // defer → never killed
        expect(spawned).toEqual([]); // gated on port occupancy → no spawn-into the held port (no EADDRINUSE)
        expect(taskOutcomes.filter(o => o.status === 'deferred-port-held').length).toBe(1);
    });

    test('reconcileSingletonPort reaps every matching listener when no canonical pid is tracked', () => {
        const { service } = createTestService();
        const killed      = [];

        service.taskDefinitions.mockTask.singletonPort = 8000;
        service.taskStateService.getTaskState = () => ({running: false, pid: null});
        service.listPortListeners = () => [200, 300];
        service.processCommand    = () => 'echo';
        service.killProcess       = pid => killed.push(pid);

        expect(service.reconcileSingletonPort('mockTask')).toBe(2);
        expect(killed).toEqual([200, 300]);
    });

    test('killTask SIGKILLs the tracked pid, marks the task recycled, and records the outcome (#12138)', () => {
        const {service, taskOutcomes} = createTestService();
        const killed                  = [];
        const recycled                = [];

        service.taskStateService.getTaskState = () => ({running: true, pid: 4242});
        service.taskStateService.markRecycled = name => recycled.push(name);
        service.killProcess                   = pid => killed.push(pid);

        service.killTask('mockTask', 'max-runtime:test');

        expect(killed).toEqual([4242]);
        expect(recycled).toEqual(['mockTask']);
        expect(taskOutcomes).toContainEqual(
            expect.objectContaining({taskName: 'mockTask', status: 'recycled'})
        );
    });

    test('killTask is safe when no pid is tracked: no kill attempted, still marks recycled (#12138)', () => {
        const {service, taskOutcomes} = createTestService();
        const killed                  = [];
        const recycled                = [];

        service.taskStateService.getTaskState = () => ({running: false, pid: null});
        service.taskStateService.markRecycled = name => recycled.push(name);
        service.killProcess                   = pid => killed.push(pid);

        service.killTask('mockTask', 'max-runtime:test');

        expect(killed).toEqual([]);
        expect(recycled).toEqual(['mockTask']);
        expect(taskOutcomes).toContainEqual(
            expect.objectContaining({taskName: 'mockTask', status: 'recycled'})
        );
    });

    test('killProcess is a no-op under UNIT_TEST_MODE — no real process is touched (#12138 AC)', () => {
        const {service} = createTestService();
        // Unit tests run with UNIT_TEST_MODE=true; killProcess must return before any process.kill.
        expect(process.env.UNIT_TEST_MODE).toBe('true');
        expect(() => service.killProcess(999999999)).not.toThrow();
    });

    // === superviseTask: liveness-gated (re)start decision (moved out of the orchestrator poll loop) ===

    test('superviseTask restarts a down process-match task once the cooldown elapses', () => {
        const {service} = createTestService();
        const calls     = [];
        service.runTask = (taskName, reason) => { calls.push({taskName, reason}); return true; };
        service.taskStateService.getTaskState = () => ({running: false, lastRunAt: 0});

        service.superviseTask('mockTask', 1_000_000, 15000);

        expect(calls).toEqual([{taskName: 'mockTask', reason: 'supervisor-restart'}]);
    });

    test('superviseTask leaves a running task alone — no restart', () => {
        const {service} = createTestService();
        const calls     = [];
        service.runTask = (taskName, reason) => { calls.push({taskName, reason}); return true; };
        service.taskStateService.getTaskState = () => ({running: true, lastRunAt: 0, pid: 1234});

        service.superviseTask('mockTask', 1_000_000, 15000);

        expect(calls).toEqual([]);
    });

    test('superviseTask holds off within the cooldown window', () => {
        const {service} = createTestService();
        const calls     = [];
        service.runTask = (taskName, reason) => { calls.push({taskName, reason}); return true; };
        // lastRunAt only 5s before `now`: still inside the 15s cooldown.
        service.taskStateService.getTaskState = () => ({running: false, lastRunAt: 995_000});

        service.superviseTask('mockTask', 1_000_000, 15000);

        expect(calls).toEqual([]);
    });

    test('superviseTask gates a fire-and-exit lane on its liveness probe — UP yields a silent no-op', async () => {
        const {service} = createTestService();
        const calls     = [];
        service.runTask = (taskName, reason) => { calls.push({taskName, reason}); return true; };
        service.taskStateService.getTaskState = () => ({running: false, lastRunAt: 0});
        service.taskDefinitions = {probeTask: {label: 'Probe Task', livenessProbe: async () => true}};

        service.superviseTask('probeTask', 1_000_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(calls).toEqual([]);
        expect(service._livenessConfirmedAt.probeTask).toBeTruthy();
    });

    test('superviseTask runs readiness hook when fire-and-exit liveness is already UP (#13944)', async () => {
        const {service, taskOutcomes} = createTestService();
        const calls                   = [];
        let   readyMarked             = false;
        let   readinessCalls          = 0;

        service.runTask = (taskName, reason) => { calls.push({taskName, reason}); return true; };
        service.taskStateService.getTaskState = () => ({running: false, lastRunAt: 0});
        service.taskStateService.markReady = taskName => {
            readyMarked = taskName === 'probeTask';
        };
        service.taskDefinitions = {
            probeTask: {
                label        : 'Probe Task',
                livenessProbe: async () => true,
                postSpawn    : async () => {
                    readinessCalls++;
                    return {ready: true, loadedModels: ['embedding-model']};
                }
            }
        };

        service.superviseTask('probeTask', 1_000_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(calls).toEqual([]);
        expect(readinessCalls).toBe(1);
        expect(readyMarked).toBe(true);
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'ready',
            taskName: 'probeTask',
            details : expect.objectContaining({
                readiness: {ready: true, loadedModels: ['embedding-model']}
            })
        }));
    });

    test('#17051: liveness admission remains held until deferred readiness settles', async () => {
        const {service} = createTestService();
        const calls     = [];
        const cooldown  = 15000;
        let   rejectReadiness;
        let livenessCalls  = 0;
        let readinessCalls = 0;

        service.runTask = (taskName, reason) => { calls.push({taskName, reason}); return true; };
        service.taskStateService.getTaskState = () => ({running: false, lastRunAt: 0});
        service.taskDefinitions = {
            probeTask: {
                label        : 'Probe Task',
                livenessProbe: async () => { livenessCalls++; return true; },
                postSpawn    : async () => {
                    readinessCalls++;

                    if (readinessCalls === 1) {
                        return new Promise((resolve, reject) => { rejectReadiness = reject; });
                    }

                    return {ready: true};
                }
            }
        };

        const firstPollAt = Date.now();

        service.superviseTask('probeTask', firstPollAt, cooldown);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(service._livenessProbeInFlight.probeTask).toBe(true);
        expect({livenessCalls, readinessCalls}).toEqual({livenessCalls: 1, readinessCalls: 1});

        service.superviseTask('probeTask', firstPollAt + cooldown + 1, cooldown);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect({livenessCalls, readinessCalls}).toEqual({livenessCalls: 1, readinessCalls: 1});

        rejectReadiness(new Error('readiness failed'));
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(service._livenessProbeInFlight.probeTask).toBe(false);
        expect(calls).toEqual([{taskName: 'probeTask', reason: 'supervisor-restart'}]);

        service.superviseTask('probeTask', Date.now() + cooldown + 1, cooldown);
        await new Promise(resolve => setTimeout(resolve, 0));
        await new Promise(resolve => setTimeout(resolve, 0));

        expect({livenessCalls, readinessCalls}).toEqual({livenessCalls: 2, readinessCalls: 2});
        expect(service._livenessProbeInFlight.probeTask).toBe(false);
    });

    test('superviseTask gates a fire-and-exit lane on its liveness probe — DOWN triggers a restart', async () => {
        const {service} = createTestService();
        const calls     = [];
        service.runTask = (taskName, reason) => { calls.push({taskName, reason}); return true; };
        service.taskStateService.getTaskState = () => ({running: false, lastRunAt: 0});
        service.taskDefinitions = {probeTask: {label: 'Probe Task', livenessProbe: async () => false}};

        service.superviseTask('probeTask', 1_000_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(calls).toEqual([{taskName: 'probeTask', reason: 'supervisor-restart'}]);
    });

    test('superviseTask recycles a RUNNING task whose healthProbe reports sustained-stuck', async () => {
        const {service} = createTestService();
        const killed    = [];
        service.killProcess = pid => killed.push(pid);
        service.taskStateService.getTaskState = () => ({running: true, pid: 9999});
        service.taskStateService.markRecycled = () => {};
        service.taskDefinitions = {stuckTask: {label: 'Stuck Task', healthProbe: async () => false}};

        service.superviseTask('stuckTask', 1_000_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));

        // The running-but-stuck child is killed → respawned next poll. This is the live recycle
        // path the detector-only tests never exercised (superviseTask early-returned on running).
        expect(killed).toEqual([9999]);
    });

    test('superviseTask recycles adopted/running Chroma when its service health fails (#14297)', async () => {
        const {service, taskOutcomes} = createTestService();
        const killed                  = [];
        const recycled                = [];
        const started                 = [];
        const state                   = {running: true, lastRunAt: 0, pid: 4242};

        service.taskDefinitions = {
            chroma: {
                label      : 'chroma daemon',
                healthProbe: async () => false
            }
        };
        service.taskStateService.getTaskState = () => state;
        service.taskStateService.markRecycled = taskName => {
            recycled.push(taskName);
            state.running = false;
            state.pid     = null;
        };
        service.killProcess = pid => killed.push(pid);
        service.runTask     = (taskName, reason) => {
            started.push({taskName, reason});
            return true;
        };

        service.superviseTask('chroma', 1_000_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(killed).toEqual([4242]);
        expect(recycled).toEqual(['chroma']);
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'recycled',
            taskName: 'chroma',
            details : expect.objectContaining({
                reason: 'supervisor-health-recycle',
                pid   : 4242
            })
        }));

        service.superviseTask('chroma', 1_020_000, 15000);
        expect(started).toEqual([{taskName: 'chroma', reason: 'supervisor-restart'}]);
    });

    test('superviseTask does not probe a running task during its startup grace (#16017)', async () => {
        const {service} = createTestService();
        const killed    = [];
        let   probes    = 0;

        service.taskStateService.getTaskState = () => ({
            running  : true,
            pid      : 4242,
            lastRunAt: 1_000_000
        });
        service.taskDefinitions = {
            chroma: {
                label               : 'chroma daemon',
                healthStartupGraceMs: 60000,
                healthProbe         : async () => {
                    probes++;
                    return false;
                }
            }
        };
        service.killTask = (taskName, reason) => killed.push({reason, taskName});

        service.superviseTask('chroma', 1_030_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(probes).toBe(0);
        expect(killed).toEqual([]);

        service.superviseTask('chroma', 1_061_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(probes).toBe(1);
        expect(killed).toEqual([{
            reason  : 'supervisor-health-recycle',
            taskName: 'chroma'
        }]);
    });

    test('superviseTask leaves a RUNNING task healthy per its healthProbe (no recycle)', async () => {
        const {service} = createTestService();
        const killed    = [];
        service.killProcess = pid => killed.push(pid);
        service.taskStateService.getTaskState = () => ({running: true, pid: 9999});
        service.taskStateService.markRecycled = () => {};
        service.taskDefinitions = {stuckTask: {label: 'Stuck Task', healthProbe: async () => true}};

        service.superviseTask('stuckTask', 1_000_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(killed).toEqual([]);
    });

    test('superviseTask leaves a RUNNING task WITHOUT a healthProbe alone (no recycle, no respawn)', async () => {
        const {service} = createTestService();
        const killed    = [];
        let   spawned   = false;
        service.killProcess = pid => killed.push(pid);
        service.runTask     = () => { spawned = true; return true; };
        service.taskStateService.getTaskState = () => ({running: true, pid: 9999});
        service.taskDefinitions = {plainTask: {label: 'Plain Task'}};

        service.superviseTask('plainTask', 1_000_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(killed).toEqual([]);
        expect(spawned).toBe(false);
    });

    test('a healthProbe fault never recycles a running child', async () => {
        const {service} = createTestService();
        const killed    = [];
        service.killProcess = pid => killed.push(pid);
        service.taskStateService.getTaskState = () => ({running: true, pid: 9999});
        service.taskStateService.markRecycled = () => {};
        service.taskDefinitions = {stuckTask: {label: 'Stuck Task', healthProbe: async () => { throw new Error('probe fault'); }}};

        service.superviseTask('stuckTask', 1_000_000, 15000);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(killed).toEqual([]);
    });
});

test.describe('#16459 — the parent/child heap boundary', () => {
    /**
     * The defect this pins: a container memory limit budgets the whole process tree, but a V8 heap
     * ceiling is per process. Children are spawned with `{...process.env}`, so a ceiling set once at
     * the service level is silently re-spent by every concurrent child. Measured on the maintainer
     * plane: 2 concurrent Node processes in the orchestrator container, the child larger than the
     * parent.
     */
    test('a child never inherits the parent heap ceiling — it receives its own', () => {
        const env = buildSupervisedTaskEnv({
            baseEnv: {NODE_OPTIONS: '--max-old-space-size=1024', PATH: '/usr/bin'}
        });

        expect(env.NODE_OPTIONS).toBe('--max-old-space-size=384');
        expect(env.NODE_OPTIONS).not.toContain('1024');
        expect(env.PATH).toBe('/usr/bin');
    });

    /**
     * The inverse leak, and why sizing the container alone cannot fix this: with no explicit ceiling
     * Node derives its default old-space from the cgroup, so raising the container limit raises every
     * unbounded child's implicit ceiling too. An unbounded child must not exist.
     */
    test('a child with no inherited ceiling still gets an explicit one', () => {
        const env = buildSupervisedTaskEnv({baseEnv: {PATH: '/usr/bin'}});

        expect(env.NODE_OPTIONS).toBe('--max-old-space-size=384');
    });

    test('a task that declares its own ceiling keeps it — the definition is not overridden', () => {
        const env = buildSupervisedTaskEnv({
            baseEnv: {NODE_OPTIONS: '--max-old-space-size=1024'},
            taskEnv: {NODE_OPTIONS: '--max-old-space-size=2048'}
        });

        expect(env.NODE_OPTIONS).toBe('--max-old-space-size=2048');
    });

    test('a call-site ceiling is narrowest and wins over the task definition', () => {
        const env = buildSupervisedTaskEnv({
            baseEnv  : {NODE_OPTIONS: '--max-old-space-size=1024'},
            taskEnv  : {NODE_OPTIONS: '--max-old-space-size=2048'},
            callerEnv: {NODE_OPTIONS: '--max-old-space-size=256'}
        });

        expect(env.NODE_OPTIONS).toBe('--max-old-space-size=256');
    });

    /**
     * The deployment override resolves through the AiConfig leaf and is INJECTED. This helper must
     * not read the env var itself: doing so is the A1 antipattern, and the hand-rolled
     * `Number(env) || 384` it replaced also accepted `-1`, which Node turns into a heap LARGER than
     * the cgroup after reporting the flag out of bounds and exiting 0.
     */
    test('the helper ignores the env var — that resolution belongs to the leaf', () => {
        const env = buildSupervisedTaskEnv({baseEnv: {NEO_SUPERVISED_TASK_HEAP_MB: '768'}});

        expect(env.NODE_OPTIONS).toBe('--max-old-space-size=384');
        expect(env.NODE_OPTIONS).not.toContain('768');
    });

    test('the injected resolved ceiling is what applies', () => {
        const env = buildSupervisedTaskEnv({defaultHeapMb: 768});

        expect(env.NODE_OPTIONS).toBe('--max-old-space-size=768');
    });

    test('non-NODE_OPTIONS task and caller env still merge normally', () => {
        const env = buildSupervisedTaskEnv({
            baseEnv  : {PATH: '/usr/bin', KEEP: 'base'},
            taskEnv  : {TASK_ONLY: 'yes'},
            callerEnv: {CALLER_ONLY: 'yes'}
        });

        expect(env.KEEP).toBe('base');
        expect(env.TASK_ONLY).toBe('yes');
        expect(env.CALLER_ONLY).toBe('yes');
    });
});

test.describe('backup completion payload — the child stdout to ledger readback', () => {
    /**
     * Wires a real TaskStateService (disposable state file) behind a real supervisor whose child
     * is simulated, so the completion details can be read back from the reopened state file —
     * the same seam the orchestrator's health event and ledger write travel through.
     */
    function createLedgerBackedSupervisor() {
        const dataDir = `/tmp/process-supervisor-ledger-test-${Date.now()}-${Math.random()}`;
        fs.ensureDirSync(dataDir);

        const stateFile = path.join(dataDir, 'orchestrator-state.json');
        const taskDefinitions = {
            backup: {
                label                 : 'agent OS backup',
                command               : 'node',
                args                  : ['backup.mjs'],
                pidFileName           : 'backup.pid',
                expectedCommand       : 'backup.mjs',
                captureStdoutJson     : true,
                completionDetailFields: ['offHostSync', 'durability'],
                completionDetailValues: {
                    durability : ['unmet'],
                    offHostSync: ['disabled', 'validation-failed']
                }
            },
            summary: buildTaskDefinitions().summary
        };

        const taskStateService = Neo.create(TaskStateService, {stateFile, taskDefinitions, writeLogFn: () => {}});
        taskStateService.configure({stateFile, taskDefinitions, writeLogFn: () => {}});

        const taskOutcomes = [];
        const service = Neo.create(ProcessSupervisorService, {
            dataDir,
            taskDefinitions,
            taskStateService,
            healthService  : {recordTaskOutcome: (taskName, status, details) => taskOutcomes.push({details, status, taskName})},
            writeLog       : () => {},
            spawnFn        : () => { throw new Error('spawnFn must be replaced per test'); },
            processCommand : () => 'node backup.mjs'
        });

        // Reopens the persisted state through the service's own reader, not its in-memory cache.
        const readBack = (taskName = 'backup') => taskStateService.readState()[taskName];

        return {readBack, service, stateFile, taskOutcomes, taskStateService};
    }

    const flush = () => new Promise(resolve => setImmediate(resolve));

    test('the shipped backup task definition opts into stdout JSON capture and declares the bounded completion fields with their closed vocabularies', () => {
        const {backup} = buildTaskDefinitions();

        expect(backup.captureStdoutJson).toBe(true);
        expect(backup.completionDetailFields).toEqual(['offHostSync', 'durability']);
        expect(backup.completionDetailValues.durability).toEqual(['unmet']);
        // The vocabulary is narrowed to the two QUALIFYING policy statuses — a configured
        // sync that failed or timed out must not persist as a completion record.
        expect(backup.completionDetailValues.offHostSync).toEqual(['disabled', 'validation-failed']);
    });

    test('a run that achieved nothing has failed: the streak opens, the last success stays, and its handover is acknowledged', async () => {
        const {readBack, service, taskOutcomes} = createLedgerBackedSupervisor();
        let   acknowledged                      = 0,
              manualChild;

        // Set once: a config takes two functions with the same source for the same value.
        service.spawnFn = () => manualChild.child;

        const run = async outcome => {
            manualChild = createManualChild();
            expect(service.runTask('summary', 'sunset-handover:1', () => { acknowledged++ })).toBe(true);
            manualChild.writeStdout(JSON.stringify(outcome));
            manualChild.close(0);
            await flush();

            return readBack('summary')
        };

        const nothing = {processed: 0, reason: 'no-session-summarized', success: false},
              written = await run({backoff: 0, failed: 0, processed: 2, success: true}),
              failed  = await run({backoff: 0, failed: 5, ...nothing}),
              paused  = await run({backoff: 5, failed: 0, ...nothing});

        expect(written).toMatchObject({failingSince: null, lastSuccessAt: expect.any(String)});
        expect(failed.failingSince).toEqual(expect.any(String));
        expect(failed.lastErrorAt).toBe(failed.failingSince);
        expect(paused.failingSince).toBe(failed.failingSince);
        expect([failed.lastSuccessAt, paused.lastSuccessAt]).toEqual([written.lastSuccessAt, written.lastSuccessAt]);
        expect(acknowledged).toBe(3);
        expect(taskOutcomes.filter(({status}) => status === 'failed').map(({details}) => [details.reasonCode, details.failed, details.backoff]))
            .toEqual([['no-session-summarized', 5, 0], ['no-session-summarized', 0, 5]]);

        expect((await run({backoff: 4, failed: 1, processed: 1, success: true})).failingSince).toBeNull();
    });

    test('an exit-0 child emitting the bounded payload persists it as lastCompletion on the reopened state', async () => {
        const {readBack, service} = createLedgerBackedSupervisor();
        const manualChild         = createManualChild();
        service.spawnFn           = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        manualChild.writeStdout(JSON.stringify({durability: 'unmet', offHostSync: 'disabled'}));
        manualChild.close(0);
        await flush();

        const backup = readBack();
        expect(backup.lastExitCode).toBe(0);
        expect(backup.lastSuccessAt).toEqual(expect.any(String));
        expect(backup.failureStreakStartedAt).toBeNull();
        expect(backup.lastCompletion).toEqual({durability: 'unmet', offHostSync: 'disabled'});
    });

    test('the same payload preceded by diagnostic text records a parse error, persists no completion details, and stamps no success', async () => {
        const {readBack, service, taskOutcomes} = createLedgerBackedSupervisor();
        const manualChild                      = createManualChild();
        service.spawnFn                        = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        manualChild.writeStdout(`[Backup] progress line before the outcome\n${JSON.stringify({durability: 'unmet', offHostSync: 'disabled'})}`);
        manualChild.close(0);
        await flush();

        const backup = readBack();
        // The health event still records the completion with its parse diagnostic — a parse
        // failure never rejects the completion — but the ledger write records the terminal edge
        // WITHOUT success evidence: an unreadable outcome proves nothing about what the child did.
        expect(backup.lastSuccessAt).toBeNull();
        expect(backup.lastCompletion).toBeNull();
        expect(backup.running).toBe(false);
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'completed',
            taskName: 'backup',
            details : expect.objectContaining({stdoutJsonParseError: expect.any(String)})
        }));
    });

    test('a structured deferral with a reason marks the task skipped and creates no success timestamp', async () => {
        const {readBack, service, taskOutcomes} = createLedgerBackedSupervisor();
        const manualChild                      = createManualChild();
        service.spawnFn                        = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        manualChild.writeStdout(JSON.stringify({deferred: true, reason: 'heavy-maintenance-lease-held'}));
        manualChild.close(0);
        await flush();

        const backup = readBack();
        expect(backup.running).toBe(false);
        expect(backup.lastSuccessAt).toBeNull();
        expect(backup.lastCompletion).toBeNull();
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'skipped',
            taskName: 'backup',
            details : expect.objectContaining({reasonCode: 'heavy-maintenance-lease-held'})
        }));
    });

    test('a stdout capture overflow records the bound, persists no completion details, and stamps no success', async () => {
        const {readBack, service, taskOutcomes} = createLedgerBackedSupervisor();
        const manualChild                      = createManualChild();
        service.spawnFn                        = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        // Past the 64 KiB capture bound the buffer discards every chunk, so no outcome can parse.
        manualChild.writeStdout(`${JSON.stringify({durability: 'unmet', offHostSync: 'disabled'})}${'x'.repeat(70 * 1024)}`);
        manualChild.close(0);
        await flush();

        const backup = readBack();
        expect(backup.lastSuccessAt).toBeNull();
        expect(backup.lastCompletion).toBeNull();
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'completed',
            taskName: 'backup',
            details : expect.objectContaining({stdoutJsonOverflow: true})
        }));
    });

    test('a payload carrying undeclared fields persists only the declared bounded fields', async () => {
        const {readBack, service} = createLedgerBackedSupervisor();
        const manualChild         = createManualChild();
        service.spawnFn           = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        manualChild.writeStdout(JSON.stringify({
            bundleRoot : '/absolute/path/that/must/not/reach/the/ledger',
            durability : 'unmet',
            offHostSync: 'disabled',
            stderrTail : 'diagnostic noise'
        }));
        manualChild.close(0);
        await flush();

        expect(readBack().lastCompletion).toEqual({durability: 'unmet', offHostSync: 'disabled'});
    });

    test('an unreadable exit-0 after a failed run preserves the open retry streak and stamps no success', async () => {
        const {readBack, service, taskOutcomes} = createLedgerBackedSupervisor();

        // First child exits 1: the retry streak opens and no success exists yet.
        const failedChild = createManualChild();
        service.spawnFn   = () => failedChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        failedChild.close(1);
        await flush();

        const afterFailure = readBack();
        expect(afterFailure.failureStreakStartedAt).toEqual(expect.any(String));
        expect(afterFailure.lastSuccessAt).toBeNull();

        // Second child exits 0 with truncated JSON: the health event still records the completion
        // with its parse diagnostic, but the ledger must not manufacture a success or retire the
        // streak — the outcome never parsed, so it proves nothing about what the child did.
        const unreadableChild = createManualChild();
        service.spawnFn       = () => unreadableChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        unreadableChild.writeStdout('{"durability":"unmet","offHostSync":"disab');
        unreadableChild.close(0);
        await flush();

        const backup = readBack();
        expect(backup.lastSuccessAt).toBe(afterFailure.lastSuccessAt);
        expect(backup.failureStreakStartedAt).toBe(afterFailure.failureStreakStartedAt);
        expect(backup.lastCompletion).toBeNull();
        expect(backup.running).toBe(false);
        expect(taskOutcomes).toContainEqual(expect.objectContaining({
            status  : 'completed',
            taskName: 'backup',
            details : expect.objectContaining({stdoutJsonParseError: expect.any(String)})
        }));
    });

    test('a completion payload with values outside the declared vocabularies persists no details, stamps no success, and preserves an open retry streak', async () => {
        const invalidPayloads = [
            ['an object-valued sync status beside a numeric durability', {durability: 7, offHostSync: {unexpected: 'x'}}],
            ['null fields', {durability: null, offHostSync: null}],
            ['an unrecognized sync status string', {durability: 'unmet', offHostSync: 'unrecognized'}],
            ['an unrecognized durability string', {durability: 'unknown', offHostSync: 'disabled'}]
        ];

        for (const [label, payload] of invalidPayloads) {
            const {readBack, service} = createLedgerBackedSupervisor();

            // Open a retry streak first: a failed run, so the clocks have a prior state to preserve.
            const failedChild = createManualChild();
            service.spawnFn   = () => failedChild.child;

            expect(service.runTask('backup', 'test-reason')).toBe(true);
            failedChild.close(1);
            await flush();

            const afterFailure = readBack();
            expect(afterFailure.failureStreakStartedAt, `${label} pre-condition`).toEqual(expect.any(String));
            expect(afterFailure.lastSuccessAt, `${label} pre-condition`).toBeNull();

            // Now the exit-0 child emitting the vocabulary-invalid payload.
            const manualChild = createManualChild();
            service.spawnFn   = () => manualChild.child;

            expect(service.runTask('backup', 'test-reason')).toBe(true);
            manualChild.writeStdout(JSON.stringify(payload));
            manualChild.close(0);
            await flush();

            // A parsed-but-vocabulary-invalid payload is NOT a proven completion. The ledger
            // records the terminal edge WITHOUT success evidence — both clocks are asserted on the
            // REOPENED state, not the details field alone.
            const backup = readBack();
            expect(backup.lastCompletion, label).toBeNull();
            expect(backup.lastSuccessAt, `${label} lastSuccessAt`).toBe(afterFailure.lastSuccessAt);
            expect(backup.failureStreakStartedAt, `${label} failureStreakStartedAt`).toBe(afterFailure.failureStreakStartedAt);
            expect(backup.running, label).toBe(false);
        }
    });

    test('a lone offHostSync without durability is a PARTIAL pair — no success stamped, open streak preserved', async () => {
        const {readBack, service} = createLedgerBackedSupervisor();

        const failedChild = createManualChild();
        service.spawnFn   = () => failedChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        failedChild.close(1);
        await flush();

        const afterFailure = readBack();
        expect(afterFailure.failureStreakStartedAt).toEqual(expect.any(String));

        const manualChild = createManualChild();
        service.spawnFn   = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        manualChild.writeStdout(JSON.stringify({offHostSync: 'disabled'}));
        manualChild.close(0);
        await flush();

        const backup = readBack();
        expect(backup.lastCompletion).toBeNull();
        expect(backup.lastSuccessAt).toBe(afterFailure.lastSuccessAt);
        expect(backup.failureStreakStartedAt).toBe(afterFailure.failureStreakStartedAt);
    });

    test('a lone durability without offHostSync is a PARTIAL pair — no success stamped, open streak preserved', async () => {
        const {readBack, service} = createLedgerBackedSupervisor();

        const failedChild = createManualChild();
        service.spawnFn   = () => failedChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        failedChild.close(1);
        await flush();

        const afterFailure = readBack();
        expect(afterFailure.failureStreakStartedAt).toEqual(expect.any(String));

        const manualChild = createManualChild();
        service.spawnFn   = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        manualChild.writeStdout(JSON.stringify({durability: 'unmet'}));
        manualChild.close(0);
        await flush();

        const backup = readBack();
        expect(backup.lastCompletion).toBeNull();
        expect(backup.lastSuccessAt).toBe(afterFailure.lastSuccessAt);
        expect(backup.failureStreakStartedAt).toBe(afterFailure.failureStreakStartedAt);
    });

    test('offHostSync failed paired with durability unmet is NOT the qualifying pair — no success stamped, open streak preserved', async () => {
        const {readBack, service} = createLedgerBackedSupervisor();

        const failedChild = createManualChild();
        service.spawnFn   = () => failedChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        failedChild.close(1);
        await flush();

        const afterFailure = readBack();
        expect(afterFailure.failureStreakStartedAt).toEqual(expect.any(String));

        // Both values are individually in the WIDE sync-status vocabulary, but 'failed' is not a
        // qualifying policy status — only 'disabled' and 'validation-failed' complete local.
        const manualChild = createManualChild();
        service.spawnFn   = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        manualChild.writeStdout(JSON.stringify({durability: 'unmet', offHostSync: 'failed'}));
        manualChild.close(0);
        await flush();

        const backup = readBack();
        expect(backup.lastCompletion).toBeNull();
        expect(backup.lastSuccessAt).toBe(afterFailure.lastSuccessAt);
        expect(backup.failureStreakStartedAt).toBe(afterFailure.failureStreakStartedAt);
    });

    test('offHostSync unknown paired with durability unmet stamps no success and clears no streak', async () => {
        const {readBack, service} = createLedgerBackedSupervisor();

        const failedChild = createManualChild();
        service.spawnFn   = () => failedChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        failedChild.close(1);
        await flush();

        const afterFailure = readBack();
        expect(afterFailure.failureStreakStartedAt).toEqual(expect.any(String));
        expect(afterFailure.lastSuccessAt).toBeNull();

        // Exit 0 with {"durability":"unmet","offHostSync":"unknown"}
        // must not stamp success or clear the streak despite persisting no details.
        const manualChild = createManualChild();
        service.spawnFn   = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        manualChild.writeStdout(JSON.stringify({durability: 'unmet', offHostSync: 'unknown'}));
        manualChild.close(0);
        await flush();

        const backup = readBack();
        expect(backup.lastCompletion).toBeNull();
        expect(backup.lastSuccessAt).toBeNull();
        expect(backup.failureStreakStartedAt).toBe(afterFailure.failureStreakStartedAt);
    });

    test('an ordinary success payload without any declared completion field still stamps success', async () => {
        const {readBack, service} = createLedgerBackedSupervisor();

        const failedChild = createManualChild();
        service.spawnFn   = () => failedChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        failedChild.close(1);
        await flush();

        const afterFailure = readBack();
        expect(afterFailure.failureStreakStartedAt).toEqual(expect.any(String));

        // The full backup result carries none of the declared completion fields — this is the
        // ordinary success path, which must keep stamping success and clearing the streak.
        const manualChild = createManualChild();
        service.spawnFn   = () => manualChild.child;

        expect(service.runTask('backup', 'test-reason')).toBe(true);
        manualChild.writeStdout(JSON.stringify({bundleRoot: '/tmp/bundle', status: 'success'}));
        manualChild.close(0);
        await flush();

        const backup = readBack();
        expect(backup.lastSuccessAt).toEqual(expect.any(String));
        expect(backup.lastSuccessAt).not.toBe(afterFailure.lastSuccessAt);
        expect(backup.failureStreakStartedAt).toBeNull();
        expect(backup.lastCompletion).toBeNull();
    });
});
