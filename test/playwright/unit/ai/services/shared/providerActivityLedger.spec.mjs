import {setup} from '../../../../setup.mjs';

const appName = 'ProviderActivityLedgerTest';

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

import {test, expect}  from '@playwright/test';
import Database        from 'better-sqlite3';
import fs              from 'fs';
import os              from 'os';
import path            from 'path';
import {pathToFileURL} from 'url';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import {
    beginProviderActivity,
    completeProviderActivity,
    createProviderActivityLifecycle,
    ensureProviderActivitySchema,
    getProviderActivityMetrics,
    PROVIDER_ACTIVITY_HEARTBEAT_INTERVAL_MS,
    PROVIDER_ACTIVITY_PRODUCER_TTL_MS,
    refineProviderActivity,
    startProviderActivity,
    startProviderActivityHeartbeat,
    stopProviderActivityProducer,
    touchProviderActivityProducer
} from '../../../../../../ai/services/shared/providerActivityLedger.mjs';

test.describe('providerActivityLedger', () => {
    let db;

    test.beforeEach(() => {
        db = new Database(':memory:');
        ensureProviderActivitySchema(db);
    });

    test.afterEach(() => {
        db.close();
    });

    test('persists only bounded structural fields and separates queue wait from execution', () => {
        const localId = beginProviderActivity(db, {
            activityId      : 'caller-controlled-id-must-not-persist',
            service         : 'knowledge-base',
            operationStage  : 'kb-ask-synthesis',
            role            : 'chat',
            provider        : 'openAiCompatible',
            model           : 'google/gemma-4-26b-a4b',
            priority        : 'interactive',
            enqueuedAt      : 100,
            queueDisposition: 'neo-queued',
            prompt          : 'secret prompt',
            operationLabel  : 'session-123 asset-456',
            tenantId        : 'private-tenant',
            userId          : 'private-user',
            endpoint        : 'https://token@example.invalid'
        });

        startProviderActivity(db, localId, 125);
        refineProviderActivity(db, localId, {model: 'dispatch-model'});
        completeProviderActivity(db, localId, {completedAt: 175, success: true});

        const remoteId = beginProviderActivity(db, {
            activityId      : 'remote-caller-id',
            service         : 'memory-core',
            operationStage  : 'mc-session-summary',
            role            : 'chat',
            provider        : 'gemini',
            model           : 'gemini-2.5-flash',
            priority        : 'batch',
            enqueuedAt      : 200,
            startedAt       : 200,
            queueDisposition: 'not-applicable'
        });

        completeProviderActivity(db, remoteId, {completedAt: 250, success: false, failureStage: 'provider'});

        const unknownId = beginProviderActivity(db, {
            activityId      : 'unknown-caller-id',
            service         : 'not-a-service',
            operationStage  : 'session-identity/private',
            role            : 'embedding',
            provider        : 'ollama',
            model           : 'https://credential@example.invalid/model',
            priority        : 'interactive',
            enqueuedAt      : 300,
            queueDisposition: 'not-applicable'
        });

        const rejectedModelIds = [
            'user:secret@host/model',
            'localhost:11434',
            'sk-private-token',
            '/Users/private/model'
        ].map((model, index) => beginProviderActivity(db, {
            service         : 'memory-core',
            operationStage  : 'unknown',
            role            : 'chat',
            provider        : 'ollama',
            model,
            priority        : 'batch',
            enqueuedAt      : 301 + index,
            queueDisposition: 'not-applicable'
        }));

        const columns = db.prepare('PRAGMA table_info(provider_activity_log)').all().map(column => column.name);
        const rows    = db.prepare('SELECT * FROM provider_activity_log ORDER BY activity_id').all();
        const metrics = getProviderActivityMetrics(db, {sinceTs: 0, limit: 10, now: 350});

        expect(columns).toEqual([
            'activity_id',
            'service',
            'operation_stage',
            'role',
            'provider',
            'model',
            'priority',
            'enqueued_at',
            'started_at',
            'completed_at',
            'queue_disposition',
            'queue_wait_ms',
            'execution_ms',
            'success',
            'failure_stage',
            'reaped_at',
            'reap_disposition',
            'producer_epoch'
        ]);
        expect(JSON.stringify(rows)).not.toContain('secret prompt');
        expect(JSON.stringify(rows)).not.toContain('session-123');
        expect(JSON.stringify(rows)).not.toContain('private-tenant');
        expect(JSON.stringify(rows)).not.toContain('private-user');
        expect(JSON.stringify(rows)).not.toContain('example.invalid');
        expect(JSON.stringify(rows)).not.toContain('caller-controlled-id');
        expect(JSON.stringify(rows)).not.toContain('user:secret@host/model');
        expect(JSON.stringify(rows)).not.toContain('localhost:11434');
        expect(JSON.stringify(rows)).not.toContain('sk-private-token');
        expect(JSON.stringify(rows)).not.toContain('/Users/private/model');
        expect(rows.find(row => row.activity_id === localId)).toMatchObject({
            model        : 'dispatch-model',
            queue_wait_ms: 25,
            execution_ms : 50,
            success      : 1
        });
        expect(rows.find(row => row.activity_id === remoteId)).toMatchObject({
            queue_disposition: 'not-applicable',
            queue_wait_ms    : null,
            execution_ms     : 50,
            success          : 0,
            failure_stage    : 'provider'
        });
        expect(rows.find(row => row.activity_id === unknownId)).toMatchObject({
            service        : 'unknown',
            operation_stage: 'unknown',
            model          : 'unknown'
        });
        expect(rows.filter(row => rejectedModelIds.includes(row.activity_id)).every(row => {
            return row.model === 'unknown';
        })).toBe(true);
        expect(metrics).toMatchObject({
            status         : 'ok',
            totalActivities: 7,
            totalInFlight  : 5
        });
        expect(metrics.recentCompletions.find(row => row.activityId === remoteId)).toMatchObject({
            queueDisposition: 'not-applicable',
            queueWaitMs     : null,
            executionMs     : 50,
            success         : false,
            failureStage    : 'provider'
        });
        expect(metrics.inFlight[0]).toMatchObject({
            activityId    : unknownId,
            operationStage: 'unknown',
            elapsedMs     : 50
        });
        expect(metrics.inFlight.filter(row => rejectedModelIds.includes(row.activityId)).every(row => {
            return row.model === 'unknown';
        })).toBe(true);
    });

    test('swallows recorder failures so lifecycle observation stays behavior-neutral', () => {
        const lifecycle = createProviderActivityLifecycle({
            recorder: {
                beginProviderActivity()    { throw new Error('begin failed') },
                startProviderActivity()    { throw new Error('start failed') },
                refineProviderActivity()   { throw new Error('refine failed') },
                completeProviderActivity() { throw new Error('complete failed') }
            },
            activity: {
                operationStage: 'unknown'
            }
        });

        expect(() => lifecycle.onEnqueued({enqueuedAt: 10})).not.toThrow();
        expect(() => lifecycle.onStarted({startedAt: 20})).not.toThrow();
        expect(() => lifecycle.onDispatch({model: 'safe-model'})).not.toThrow();
        expect(() => lifecycle.onSettled({completedAt: 30, success: true})).not.toThrow();
    });

    test('retains unresolved provider work outside the recent-completion lookback', () => {
        const oldInFlightId = beginProviderActivity(db, {
            service         : 'knowledge-base',
            operationStage  : 'kb-tenant-ingestion-embedding',
            role            : 'embedding',
            provider        : 'ollama',
            model           : 'qwen3-embedding:latest',
            priority        : 'batch',
            enqueuedAt      : 100,
            startedAt       : 100,
            queueDisposition: 'not-applicable'
        });

        const metrics = getProviderActivityMetrics(db, {
            sinceTs: 10_000,
            limit  : 10,
            now    : 20_000
        });

        expect(metrics.totalActivities).toBe(0);
        expect(metrics.totalInFlight).toBe(1);
        expect(metrics.inFlightTruncated).toBe(false);
        expect(metrics.totalRecentCompletions).toBe(0);
        expect(metrics.recentCompletionsTruncated).toBe(false);
        expect(metrics.inFlight).toEqual([expect.objectContaining({
            activityId: oldInFlightId,
            provider  : 'ollama',
            role      : 'embedding',
            elapsedMs : 19_900
        })]);
    });

    test('deduplicates retry attribution and degrades a multi-model activity to unknown', () => {
        const refinements = [];
        const lifecycle   = createProviderActivityLifecycle({
            recorder: {
                beginProviderActivity() { return 'retry-activity' },
                refineProviderActivity(id, activity) { refinements.push({id, activity}) }
            },
            activity: {
                model: 'unknown'
            }
        });

        lifecycle.onEnqueued({enqueuedAt: 10});
        lifecycle.onDispatch({model: 'model-a'});
        lifecycle.onDispatch({model: 'model-a'});
        lifecycle.onDispatch({model: 'model-b'});
        lifecycle.onDispatch({model: 'model-b'});

        expect(refinements).toEqual([
            {id: 'retry-activity', activity: {model: 'model-a'}},
            {id: 'retry-activity', activity: {model: 'unknown'}}
        ]);
    });
    /**
     * @summary Live admission demand is DERIVED from the rows, not stored a second time.
     *
     * Once a producer opens its row before admission and starts it only after acquiring a slot, the
     * queue's live state is already in this table: no `started_at` means waiting, started without a
     * completion means executing. The alternative — a process-local getter on the producing service —
     * cannot answer at all, because the observer runs in a different OS process.
     *
     * Driven through the REAL ledger against a real database. The producer-side arms for this feature
     * used injected recorder doubles, and a permissive double is exactly what let an unsupported
     * `failureStage` persist as `unknown` while the suite stayed green.
     */
    test('#16880: waiting and executing are derived from the row boundaries', () => {
        const waitingId = beginProviderActivity(db, {
            service   : 'memory-core', provider: 'ollama', role: 'embedding',
            enqueuedAt: 1000, queueDisposition: 'neo-queued'
        });
        const executingId = beginProviderActivity(db, {
            service   : 'memory-core', provider: 'ollama', role: 'embedding',
            enqueuedAt: 1000, queueDisposition: 'neo-queued'
        });

        startProviderActivity(db, executingId, 1200);

        const {nativeAdmission} = getProviderActivityMetrics(db, {
            sinceTs            : 0, limit: 50, now: 2000,
            nativeAdmissionCaps: {'memory-core::ollama': 1}
        });

        expect(nativeAdmission['memory-core::ollama'])
            .toEqual({service: 'memory-core', provider: 'ollama', cap: 1, executing: 1, waiting: 1});
        expect(waitingId, 'both rows exist').toBeTruthy()
    });

    test('#16880: an ABSENT cap is null, never a fabricated zero', () => {
        // `0` is the most alarming possible value — it reads as "admission is closed". Reporting it
        // when the truth is only "provenance unavailable" would send an operator to fix a queue that
        // is not shut. Unknown must look unknown.
        beginProviderActivity(db, {
            service   : 'memory-core', provider: 'ollama', role: 'embedding',
            enqueuedAt: 1000, queueDisposition: 'neo-queued'
        });

        const {nativeAdmission} = getProviderActivityMetrics(db, {sinceTs: 0, limit: 50, now: 2000});

        expect(nativeAdmission['memory-core::ollama'].cap).toBeNull();
        expect(nativeAdmission['memory-core::ollama'].waiting,
            'demand is still counted without a cap').toBe(1)
    });

    test('#16880: a declared cap with ZERO demand is still reported', () => {
        // Omitting it makes a configured-but-idle queue indistinguishable from one that does not
        // exist — and "no rows at all" is what a wedged plane looks like from the wrong angle.
        const {nativeAdmission} = getProviderActivityMetrics(db, {
            sinceTs            : 0, limit: 50, now: 2000,
            nativeAdmissionCaps: {'memory-core::ollama': 4}
        });

        expect(nativeAdmission['memory-core::ollama'])
            .toEqual({service: 'memory-core', provider: 'ollama', cap: 4, executing: 0, waiting: 0})
    });

    test('#16880 NON-VACUITY: a COMPLETED row is neither waiting nor executing', () => {
        // Without this the counts pass against an implementation that never subtracts, which would
        // report a permanently growing phantom backlog — the exact instrument failure this feature
        // exists to prevent.
        const id = beginProviderActivity(db, {
            service   : 'memory-core', provider: 'ollama', role: 'embedding',
            enqueuedAt: 1000, queueDisposition: 'neo-queued'
        });

        startProviderActivity(db, id, 1100);
        completeProviderActivity(db, id, {completedAt: 1500, success: true});

        const {nativeAdmission} = getProviderActivityMetrics(db, {
            sinceTs            : 0, limit: 50, now: 2000,
            nativeAdmissionCaps: {'memory-core::ollama': 2}
        });

        expect(nativeAdmission['memory-core::ollama'])
            .toEqual({service: 'memory-core', provider: 'ollama', cap: 2, executing: 0, waiting: 0})
    });

    /**
     * @summary THE finding: two processes at their own caps must not project as one cap violation.
     *
     * @neo-gpt constructed this from the deployment topology rather than the row shape. The Knowledge
     * Base and Memory Core are separate OS processes sharing this table, each with its OWN static
     * limiter. Grouping by provider alone sums them, so two perfectly-behaved processes at cap 4
     * project as `{cap: 4, executing: 8}` — an alarm for a violation that never happened, which
     * sends an operator to fix a limiter that is working.
     *
     * My previous arms could not see it: every one used a single service, so the aggregation error
     * was unreachable. Same shape as the permissive double a review earlier — the fixture could not
     * express the condition it needed to falsify.
     */
    test('#16880: two SERVICES at their own caps never project as one shared violation', () => {
        for (const service of ['memory-core', 'knowledge-base']) {
            for (const n of [1, 2, 3, 4]) {
                const id = beginProviderActivity(db, {
                    service, provider: 'ollama', role: 'embedding',
                    enqueuedAt: 1000 + n, queueDisposition: 'neo-queued'
                });

                startProviderActivity(db, id, 1100 + n)
            }
        }

        const {nativeAdmission} = getProviderActivityMetrics(db, {
            sinceTs: 0, limit: 50, now: 2000,
            // The Memory Core reader declares a cap for ITS OWN service only. It has no authority
            // over the Knowledge Base's limiter, and borrowing this ceiling to label those rows
            // would be a guess presented as a measurement.
            nativeAdmissionCaps: {'memory-core::ollama': 4}
        });

        expect(nativeAdmission['memory-core::ollama'],
            'each process is measured against its own ceiling'
        ).toEqual({service: 'memory-core', provider: 'ollama', cap: 4, executing: 4, waiting: 0});

        expect(nativeAdmission['knowledge-base::ollama'],
            "another process's demand is visible, but its cap is unknown to this reader"
        ).toEqual({service: 'knowledge-base', provider: 'ollama', cap: null, executing: 4, waiting: 0})
    });

    test.describe('#17064: class-deadline-derived reaping', () => {
        // deadline 100ms x factor 4 = 400ms bound. Enqueue at 1000, start at 1100, so `now: 1501`
        // is 1ms past the bound for a started row and `now: 1401` for a never-started one.

        test('a started row past factor x its class deadline is reaped unsettled and leaves every demand count', () => {
            const leakedId = beginProviderActivity(db, {
                service   : 'knowledge-base', provider: 'ollama', role: 'embedding',
                enqueuedAt: 1000, queueDisposition: 'neo-queued'
            });

            startProviderActivity(db, leakedId, 1100);

            const metrics = getProviderActivityMetrics(db, {
                sinceTs            : 0, limit: 50, now: 1501,
                nativeAdmissionCaps: {'knowledge-base::ollama': 4},
                activityDeadlineMs : {embedding: 100}
            });

            expect(metrics.reapedThisRead).toEqual({abandoned: 0, unsettled: 1});
            expect(metrics.totalInFlight).toBe(0);
            expect(metrics.nativeAdmission['knowledge-base::ollama'])
                .toEqual({service: 'knowledge-base', provider: 'ollama', cap: 4, executing: 0, waiting: 0});
            expect(metrics.totalReaped).toBe(1);
            expect(metrics.reapedTruncated).toBe(false);
            expect(metrics.reaped).toEqual([expect.objectContaining({
                activityId : leakedId,
                disposition: 'unsettled',
                ageMs      : 501
            })]);
            expect(metrics.aggregates.find(row => row.provider === 'ollama')).toMatchObject({
                calls   : 1,  // retained evidence — the call happened
                inFlight: 0   // but it is not demand
            });
        });

        test('a never-started row past the queue-wait bound is reaped abandoned and leaves waiting', () => {
            const waitingId = beginProviderActivity(db, {
                service   : 'memory-core', provider: 'ollama', role: 'embedding',
                enqueuedAt: 1000, queueDisposition: 'neo-queued'
            });

            const metrics = getProviderActivityMetrics(db, {
                sinceTs            : 0, limit: 50, now: 1401,
                nativeAdmissionCaps: {'memory-core::ollama': 1},
                activityDeadlineMs : {embedding: 100}
            });

            expect(metrics.reapedThisRead).toEqual({abandoned: 1, unsettled: 0});
            expect(metrics.nativeAdmission['memory-core::ollama'])
                .toEqual({service: 'memory-core', provider: 'ollama', cap: 1, executing: 0, waiting: 0});
            expect(metrics.reaped).toEqual([expect.objectContaining({
                activityId : waitingId,
                disposition: 'abandoned',
                startedAt  : null
            })]);
        });

        test('NEGATIVE CONTROL: live-but-slow work inside its deadline is never reaped', () => {
            // The cross-process non-vacuity constraint inside the deadline domain: age alone must
            // not condemn a row whose own class deadline has not been outlived by the factor.
            const slowId = beginProviderActivity(db, {
                service   : 'memory-core', provider: 'ollama', role: 'embedding',
                enqueuedAt: 1000, queueDisposition: 'neo-queued'
            });

            startProviderActivity(db, slowId, 1100);

            const metrics = getProviderActivityMetrics(db, {
                sinceTs           : 0, limit: 50, now: 1500, // exactly AT the bound: 400 elapsed, not past it
                activityDeadlineMs: {embedding: 100}
            });

            expect(metrics.reapedThisRead).toEqual({abandoned: 0, unsettled: 0});
            expect(metrics.totalInFlight).toBe(1);
            expect(metrics.totalReaped).toBe(0);
            expect(metrics.inFlight).toEqual([expect.objectContaining({activityId: slowId})]);
        });

        test('rows of an UNSUPPLIED or unknown class are never reaped — doubt keeps counting', () => {
            const chatId = beginProviderActivity(db, {
                service   : 'memory-core', provider: 'gemini', role: 'chat',
                enqueuedAt: 1000, startedAt: 1000, queueDisposition: 'not-applicable'
            });
            const unknownId = beginProviderActivity(db, {
                service   : 'unknown', provider: 'ollama', role: 'unknown',
                enqueuedAt: 1000, queueDisposition: 'neo-queued'
            });

            const metrics = getProviderActivityMetrics(db, {
                sinceTs           : 0, limit: 50, now: 9_999_999,
                activityDeadlineMs: {embedding: 100} // no chat bound supplied
            });

            expect(metrics.reapedThisRead).toEqual({abandoned: 0, unsettled: 0});
            expect(metrics.totalInFlight).toBe(2);
            expect(metrics.inFlight.map(row => row.activityId).sort())
                .toEqual([chatId, unknownId].sort());
        });

        test('without injected bounds nothing is reaped (back-compat read)', () => {
            beginProviderActivity(db, {
                service   : 'memory-core', provider: 'ollama', role: 'embedding',
                enqueuedAt: 1000, startedAt: 1000, queueDisposition: 'neo-queued'
            });

            const metrics = getProviderActivityMetrics(db, {sinceTs: 0, limit: 50, now: 9_999_999});

            expect(metrics.reapedThisRead).toEqual({abandoned: 0, unsettled: 0});
            expect(metrics.totalInFlight).toBe(1);
            expect(metrics.totalReaped).toBe(0);
        });

        test('a reaped record is terminal bookkeeping: never a completion, never success, never failure', () => {
            const leakedId = beginProviderActivity(db, {
                service   : 'memory-core', provider: 'ollama', role: 'embedding',
                enqueuedAt: 1000, queueDisposition: 'neo-queued'
            });

            startProviderActivity(db, leakedId, 1100);
            getProviderActivityMetrics(db, {sinceTs: 0, limit: 50, now: 1501, activityDeadlineMs: {embedding: 100}});

            // The lost settle finally lands AFTER the reap — it must be absorbed.
            completeProviderActivity(db, leakedId, {completedAt: 1600, success: true});

            const stored  = db.prepare('SELECT * FROM provider_activity_log WHERE activity_id = ?').get(leakedId),
                  metrics = getProviderActivityMetrics(db, {sinceTs: 0, limit: 50, now: 1700});

            expect(stored.completed_at).toBeNull();
            expect(stored.success).toBeNull();
            expect(stored.reap_disposition).toBe('unsettled');
            expect(metrics.recentCompletions).toEqual([]);
            expect(metrics.aggregates[0]).toMatchObject({calls: 1, failures: 0, inFlight: 0});
            // Evidence survives across readers that carry no reap bounds.
            expect(metrics.totalReaped).toBe(1);
            expect(metrics.reaped[0]).toMatchObject({activityId: leakedId, disposition: 'unsettled'});
        });

        test('a start boundary RESURRECTS an abandoned reap — proof of life supersedes the age inference', () => {
            const waitingId = beginProviderActivity(db, {
                service   : 'knowledge-base', provider: 'ollama', role: 'embedding',
                enqueuedAt: 1000, queueDisposition: 'neo-queued'
            });

            getProviderActivityMetrics(db, {sinceTs: 0, limit: 50, now: 1401, activityDeadlineMs: {embedding: 100}});
            expect(getProviderActivityMetrics(db, {sinceTs: 0, limit: 50, now: 1401}).totalReaped).toBe(1);

            startProviderActivity(db, waitingId, 1402);

            const metrics = getProviderActivityMetrics(db, {
                sinceTs            : 0, limit: 50, now: 1403,
                nativeAdmissionCaps: {'knowledge-base::ollama': 2}
            });

            expect(metrics.totalReaped).toBe(0);
            expect(metrics.totalInFlight).toBe(1);
            expect(metrics.nativeAdmission['knowledge-base::ollama'])
                .toEqual({service: 'knowledge-base', provider: 'ollama', cap: 2, executing: 1, waiting: 0});
            expect(metrics.inFlight[0]).toMatchObject({activityId: waitingId, queueWaitMs: 402});
        });

        test('AC-5: an abandoned provider keeps no residual executing count after the reap', () => {
            // The incident shape: a role's provider was switched away, yet the ledger reported
            // thirteen executing on the abandoned provider half a day later.
            for (const n of [1, 2, 3]) {
                const id = beginProviderActivity(db, {
                    service   : 'knowledge-base', provider: 'ollama', role: 'embedding',
                    enqueuedAt: 1000 + n, queueDisposition: 'neo-queued'
                });

                startProviderActivity(db, id, 1100);
            }

            const metrics = getProviderActivityMetrics(db, {
                sinceTs            : 0, limit: 50, now: 1501,
                nativeAdmissionCaps: {'knowledge-base::ollama': 4, 'knowledge-base::gemini': 4},
                activityDeadlineMs : {embedding: 100}
            });

            expect(metrics.reapedThisRead).toEqual({abandoned: 0, unsettled: 3});
            expect(metrics.nativeAdmission['knowledge-base::ollama'],
                'the abandoned provider shows its cap with ZERO demand'
            ).toEqual({service: 'knowledge-base', provider: 'ollama', cap: 4, executing: 0, waiting: 0});
            expect(metrics.nativeAdmission['knowledge-base::gemini'])
                .toEqual({service: 'knowledge-base', provider: 'gemini', cap: 4, executing: 0, waiting: 0});
        });

        test('existing tables gain the reap columns via migration and keep their rows', () => {
            db.close();

            db = new Database(':memory:');
            db.exec(`
                CREATE TABLE provider_activity_log (
                    activity_id       TEXT PRIMARY KEY,
                    service           TEXT NOT NULL,
                    operation_stage   TEXT NOT NULL,
                    role              TEXT NOT NULL,
                    provider          TEXT NOT NULL,
                    model             TEXT NOT NULL,
                    priority          TEXT NOT NULL,
                    enqueued_at       INTEGER NOT NULL,
                    started_at        INTEGER,
                    completed_at      INTEGER,
                    queue_disposition TEXT NOT NULL,
                    queue_wait_ms     INTEGER,
                    execution_ms      INTEGER,
                    success           INTEGER,
                    failure_stage     TEXT
                );
                INSERT INTO provider_activity_log (
                    activity_id, service, operation_stage, role, provider, model, priority,
                    enqueued_at, started_at, queue_disposition
                ) VALUES (
                    'pre-migration-leak', 'memory-core', 'embedding-canary', 'embedding', 'ollama',
                    'qwen3-embedding:latest', 'batch', 1000, 1100, 'neo-queued'
                );
            `);

            ensureProviderActivitySchema(db);

            const columns = db.prepare('PRAGMA table_info(provider_activity_log)').all().map(column => column.name);
            expect(columns).toContain('reaped_at');
            expect(columns).toContain('reap_disposition');

            const metrics = getProviderActivityMetrics(db, {
                sinceTs           : 0, limit: 50, now: 1501,
                activityDeadlineMs: {embedding: 100}
            });

            expect(metrics.reaped).toEqual([expect.objectContaining({
                activityId : 'pre-migration-leak',
                disposition: 'unsettled'
            })]);
        });
    });

    test.describe('#45: producer liveness epochs', () => {
        test('AC-1 + AC-4: 3 distinct module instances share on-disk SQLite and exclude dead producer A while keeping live producer B', async () => {
            const tmpDir    = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-provider-liveness-')),
                  dbFile    = path.join(tmpDir, 'ledger.sqlite'),
                  ledgerUrl = pathToFileURL(
                      path.resolve(process.cwd(), 'ai/services/shared/providerActivityLedger.mjs')
                  ).href;

            const [modA, modB, modC] = await Promise.all([
                import(`${ledgerUrl}?witness=A`),
                import(`${ledgerUrl}?witness=B`),
                import(`${ledgerUrl}?witness=C`)
            ]);

            expect(modA).not.toBe(modB);
            expect(modB).not.toBe(modC);

            const dbA = new Database(dbFile),
                  dbB = new Database(dbFile),
                  dbC = new Database(dbFile);

            try {
                modA.ensureProviderActivitySchema(dbA);
                modB.ensureProviderActivitySchema(dbB);
                modC.ensureProviderActivitySchema(dbC);

                modA.touchProviderActivityProducer(dbA, {
                    producerEpoch: 'epoch-A',
                    producerKey  : 'mc-server:streamable-http:8002',
                    service      : 'memory-core',
                    now          : 1_000
                });
                const actA = modA.beginProviderActivity(dbA, {
                    service         : 'memory-core',
                    operationStage  : 'mc-wal-drain-embedding',
                    role            : 'embedding',
                    provider        : 'ollama',
                    model           : 'qwen3-embedding:latest',
                    priority        : 'batch',
                    enqueuedAt      : 1_000,
                    queueDisposition: 'neo-queued',
                    producerEpoch   : 'epoch-A'
                });
                modA.startProviderActivity(dbA, actA, 1_010);

                modB.touchProviderActivityProducer(dbB, {
                    producerEpoch: 'epoch-B',
                    producerKey  : 'mc-server:streamable-http:8002',
                    service      : 'memory-core',
                    now          : 50_000
                });
                const actB = modB.beginProviderActivity(dbB, {
                    service         : 'memory-core',
                    operationStage  : 'mc-wal-drain-embedding',
                    role            : 'embedding',
                    provider        : 'ollama',
                    model           : 'qwen3-embedding:latest',
                    priority        : 'batch',
                    enqueuedAt      : 50_000,
                    queueDisposition: 'neo-queued',
                    producerEpoch   : 'epoch-B'
                });
                modB.startProviderActivity(dbB, actB, 50_005);

                const metrics = modC.getProviderActivityMetrics(dbC, {
                    sinceTs              : 0,
                    limit                : 50,
                    now                  : 50_000,
                    nativeAdmissionCaps  : {'memory-core::ollama': 1},
                    producerLivenessTtlMs: 35_000
                });

                expect(metrics.status).toBe('ok');
                expect(metrics.nativeAdmission['memory-core::ollama']).toEqual({
                    service  : 'memory-core',
                    provider : 'ollama',
                    cap      : 1,
                    executing: 1,
                    waiting  : 0
                });
                expect(metrics.totalInFlight).toBe(1);
                expect(metrics.unknownLivenessInFlight).toBe(0);
                expect(metrics.inFlight.map(row => row.activityId)).toEqual([actB]);
                expect(dbC.prepare('SELECT COUNT(*) AS count FROM provider_activity_log').get().count).toBe(2);
            } finally {
                dbA.close();
                dbB.close();
                dbC.close();
                fs.rmSync(tmpDir, {recursive: true, force: true});
            }
        });

        test('AC-2: dead producer rows proven gone by successor epoch or explicit stop record leave live demand while retained uncompleted', () => {
            touchProviderActivityProducer(db, {
                producerEpoch: 'dead-crash-epoch',
                producerKey  : 'kb-server:streamable-http:8001',
                service      : 'knowledge-base',
                now          : 10_000
            });
            const executingId = beginProviderActivity(db, {
                service         : 'knowledge-base',
                operationStage  : 'kb-query-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : 10_000,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'dead-crash-epoch'
            });
            startProviderActivity(db, executingId, 10_100);

            const waitingId = beginProviderActivity(db, {
                service         : 'knowledge-base',
                operationStage  : 'kb-query-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : 10_200,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'dead-crash-epoch'
            });

            // Successor boots on the same exclusive producer slot after crash.
            touchProviderActivityProducer(db, {
                producerEpoch: 'successor-kb-epoch',
                producerKey  : 'kb-server:streamable-http:8001',
                service      : 'knowledge-base',
                now          : 50_000
            });

            // Clean-shutdown producer writes its own stop record (even inside the 35s TTL window).
            touchProviderActivityProducer(db, {
                producerEpoch: 'clean-stopped-epoch',
                service      : 'knowledge-base',
                now          : 45_000
            });
            const stoppedId = beginProviderActivity(db, {
                service         : 'knowledge-base',
                operationStage  : 'kb-query-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : 45_000,
                startedAt       : 45_100,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'clean-stopped-epoch'
            });
            stopProviderActivityProducer(db, {
                producerEpoch: 'clean-stopped-epoch',
                now          : 46_000
            });

            // 40s old << reap bound (300s * 4 = 1200s), > 35s liveness TTL with successor + stop proof.
            const metrics = getProviderActivityMetrics(db, {
                sinceTs              : 0,
                limit                : 50,
                now                  : 50_000,
                nativeAdmissionCaps  : {'knowledge-base::ollama': 4},
                activityDeadlineMs   : {embedding: 300_000},
                producerLivenessTtlMs: PROVIDER_ACTIVITY_PRODUCER_TTL_MS
            });

            expect(metrics.totalInFlight).toBe(0);
            expect(metrics.unknownLivenessInFlight).toBe(0);
            expect(metrics.inFlight).toEqual([]);
            expect(metrics.nativeAdmission['knowledge-base::ollama']).toEqual({
                service  : 'knowledge-base',
                provider : 'ollama',
                cap      : 4,
                executing: 0,
                waiting  : 0
            });
            expect(metrics.aggregates[0]).toMatchObject({calls: 3, inFlight: 0});

            const rows = db.prepare('SELECT activity_id, completed_at, reaped_at FROM provider_activity_log').all();
            expect(rows.map(r => r.activity_id).sort()).toEqual([executingId, waitingId, stoppedId].sort());
            expect(rows.every(r => r.completed_at === null && r.reaped_at === null)).toBe(true);
        });

        test('AC-7: host sleep (16 min quiet heartbeat with no successor or stop record) stays counted fail-closed as unknown', () => {
            const t0      = 100_000,
                  sleepMs = 16 * 60_000,
                  readAt  = t0 + sleepMs;

            touchProviderActivityProducer(db, {
                producerEpoch: 'sleeping-mc-epoch',
                producerKey  : 'mc-server:streamable-http:8002',
                service      : 'memory-core',
                now          : t0
            });
            const sleepingId = beginProviderActivity(db, {
                service         : 'memory-core',
                operationStage  : 'mc-wal-drain-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : t0,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'sleeping-mc-epoch'
            });
            startProviderActivity(db, sleepingId, t0);

            // Read at T + 16 min (960s): heartbeat is stale (> 35s TTL), row is within 4 x 300s reap bound,
            // and no successor or stop record exists -> must fail closed as unknown and stay counted.
            const atWake = getProviderActivityMetrics(db, {
                sinceTs              : 0,
                limit                : 50,
                now                  : readAt,
                nativeAdmissionCaps  : {'memory-core::ollama': 2},
                activityDeadlineMs   : {embedding: 300_000},
                producerLivenessTtlMs: PROVIDER_ACTIVITY_PRODUCER_TTL_MS
            });

            expect(atWake.totalInFlight).toBe(1);
            expect(atWake.unknownLivenessInFlight).toBe(1);
            expect(atWake.reapedThisRead).toEqual({abandoned: 0, unsettled: 0});
            expect(atWake.nativeAdmission['memory-core::ollama']).toEqual({
                service  : 'memory-core',
                provider : 'ollama',
                cap      : 2,
                executing: 1,
                waiting  : 0
            });
            expect(atWake.inFlight.map(r => r.activityId)).toEqual([sleepingId]);

            // Once the suspended producer wakes and refreshes its heartbeat, unknownLivenessInFlight clears.
            touchProviderActivityProducer(db, {
                producerEpoch: 'sleeping-mc-epoch',
                producerKey  : 'mc-server:streamable-http:8002',
                service      : 'memory-core',
                now          : readAt + 1_000
            });
            const afterRefresh = getProviderActivityMetrics(db, {
                sinceTs              : 0,
                limit                : 50,
                now                  : readAt + 2_000,
                nativeAdmissionCaps  : {'memory-core::ollama': 2},
                activityDeadlineMs   : {embedding: 300_000},
                producerLivenessTtlMs: PROVIDER_ACTIVITY_PRODUCER_TTL_MS
            });

            expect(afterRefresh.totalInFlight).toBe(1);
            expect(afterRefresh.unknownLivenessInFlight).toBe(0);
        });

        test('AC-7: producer identity is finer than service so restarting one producer never kills concurrent siblings', () => {
            const t0     = 10_000,
                  readAt = 70_000;

            // Server slot epoch A crashes; concurrent maintenance script (null key) and sibling daemon stall.
            touchProviderActivityProducer(db, {
                producerEpoch: 'kb-server-old',
                producerKey  : 'kb-server:streamable-http:8001',
                service      : 'knowledge-base',
                now          : t0
            });
            const serverOldId = beginProviderActivity(db, {
                service         : 'knowledge-base',
                operationStage  : 'kb-query-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : t0,
                startedAt       : t0 + 10,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'kb-server-old'
            });

            touchProviderActivityProducer(db, {
                producerEpoch: 'kb-script-epoch',
                producerKey  : null,
                service      : 'knowledge-base',
                now          : t0
            });
            const scriptId = beginProviderActivity(db, {
                service         : 'knowledge-base',
                operationStage  : 'kb-tenant-ingestion-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : t0,
                startedAt       : t0 + 10,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'kb-script-epoch'
            });

            touchProviderActivityProducer(db, {
                producerEpoch: 'kb-gc-epoch',
                producerKey  : 'kb-gc:worker',
                service      : 'knowledge-base',
                now          : t0
            });
            const gcId = beginProviderActivity(db, {
                service         : 'knowledge-base',
                operationStage  : 'kb-tenant-ingestion-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : t0,
                startedAt       : t0 + 10,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'kb-gc-epoch'
            });

            // Only kb-server restarts on its own exclusive slot.
            touchProviderActivityProducer(db, {
                producerEpoch: 'kb-server-new',
                producerKey  : 'kb-server:streamable-http:8001',
                service      : 'knowledge-base',
                now          : readAt
            });

            const metrics = getProviderActivityMetrics(db, {
                sinceTs              : 0,
                limit                : 50,
                now                  : readAt,
                nativeAdmissionCaps  : {'knowledge-base::ollama': 4},
                producerLivenessTtlMs: PROVIDER_ACTIVITY_PRODUCER_TTL_MS
            });

            expect(metrics.totalInFlight).toBe(2);
            expect(metrics.unknownLivenessInFlight).toBe(2);
            expect(metrics.inFlight.map(r => r.activityId).sort()).toEqual([gcId, scriptId].sort());
            expect(metrics.inFlight.map(r => r.activityId)).not.toContain(serverOldId);
        });

        test('AC-3 + AC-6: live slow producer with fresh heartbeat stays counted', () => {
            touchProviderActivityProducer(db, {
                producerEpoch: 'slow-live-epoch',
                service      : 'memory-core',
                now          : 1_000
            });
            const slowId = beginProviderActivity(db, {
                service         : 'memory-core',
                operationStage  : 'mc-session-summary',
                role            : 'chat',
                provider        : 'ollama',
                enqueuedAt      : 1_000,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'slow-live-epoch'
            });
            startProviderActivity(db, slowId, 1_050);
            touchProviderActivityProducer(db, {
                producerEpoch: 'slow-live-epoch',
                service      : 'memory-core',
                now          : 1_995_000
            });

            const metrics = getProviderActivityMetrics(db, {
                sinceTs              : 0,
                limit                : 50,
                now                  : 2_000_000,
                nativeAdmissionCaps  : {'memory-core::ollama': 2},
                producerLivenessTtlMs: PROVIDER_ACTIVITY_PRODUCER_TTL_MS
            });

            expect(metrics.totalInFlight).toBe(1);
            expect(metrics.unknownLivenessInFlight).toBe(0);
            expect(metrics.nativeAdmission['memory-core::ollama']).toEqual({
                service  : 'memory-core',
                provider : 'ollama',
                cap      : 2,
                executing: 1,
                waiting  : 0
            });
            expect(metrics.inFlight.map(row => row.activityId)).toEqual([slowId]);
        });

        test('AC-5: legacy null epoch, orphan epoch, and missing TTL all fail closed into unknownLivenessInFlight', () => {
            const legacyNullId = beginProviderActivity(db, {
                service         : 'memory-core',
                operationStage  : 'mc-wal-drain-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : 1_000,
                startedAt       : 1_010,
                queueDisposition: 'neo-queued'
            });
            const orphanEpochId = beginProviderActivity(db, {
                service         : 'memory-core',
                operationStage  : 'mc-wal-drain-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : 1_020,
                startedAt       : 1_030,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'unregistered-orphan-epoch'
            });

            const withTtl = getProviderActivityMetrics(db, {
                sinceTs              : 0,
                limit                : 50,
                now                  : 50_000,
                nativeAdmissionCaps  : {'memory-core::ollama': 4},
                producerLivenessTtlMs: PROVIDER_ACTIVITY_PRODUCER_TTL_MS
            });

            expect(withTtl.status).toBe('ok');
            expect(withTtl.totalInFlight).toBe(2);
            expect(withTtl.unknownLivenessInFlight).toBe(2);
            expect(withTtl.nativeAdmission['memory-core::ollama']).toMatchObject({executing: 2, waiting: 0});
            expect(withTtl.inFlight.map(r => r.activityId)).toEqual([legacyNullId, orphanEpochId]);

            touchProviderActivityProducer(db, {
                producerEpoch: 'live-epoch',
                service      : 'memory-core',
                now          : 50_000
            });
            const liveId = beginProviderActivity(db, {
                service         : 'memory-core',
                operationStage  : 'mc-wal-drain-embedding',
                role            : 'embedding',
                provider        : 'ollama',
                enqueuedAt      : 50_000,
                startedAt       : 50_000,
                queueDisposition: 'neo-queued',
                producerEpoch   : 'live-epoch'
            });

            const withoutTtl = getProviderActivityMetrics(db, {
                sinceTs: 0,
                limit  : 50,
                now    : 50_000
            });

            expect(withoutTtl.status).toBe('ok');
            expect(withoutTtl.totalInFlight).toBe(3);
            expect(withoutTtl.unknownLivenessInFlight).toBe(3);
            expect(withoutTtl.inFlight.map(r => r.activityId)).toContain(liveId);
        });

        test('additive migration adds producer_epoch and counts pre-migration uncompleted rows as unknown liveness', () => {
            db.close();

            db = new Database(':memory:');
            db.exec(`
                CREATE TABLE provider_activity_log (
                    activity_id       TEXT PRIMARY KEY,
                    service           TEXT NOT NULL,
                    operation_stage   TEXT NOT NULL,
                    role              TEXT NOT NULL,
                    provider          TEXT NOT NULL,
                    model             TEXT NOT NULL,
                    priority          TEXT NOT NULL,
                    enqueued_at       INTEGER NOT NULL,
                    started_at        INTEGER,
                    completed_at      INTEGER,
                    queue_disposition TEXT NOT NULL,
                    queue_wait_ms     INTEGER,
                    execution_ms      INTEGER,
                    success           INTEGER,
                    failure_stage     TEXT,
                    reaped_at         INTEGER,
                    reap_disposition  TEXT
                );
                INSERT INTO provider_activity_log (
                    activity_id, service, operation_stage, role, provider, model, priority,
                    enqueued_at, started_at, queue_disposition
                ) VALUES (
                    'pre-epoch-row', 'memory-core', 'embedding-canary', 'embedding', 'ollama',
                    'qwen3-embedding:latest', 'batch', 1000, 1100, 'neo-queued'
                );
            `);

            ensureProviderActivitySchema(db);

            const columns         = db.prepare('PRAGMA table_info(provider_activity_log)').all().map(c => c.name),
                  producerColumns = db.prepare('PRAGMA table_info(provider_activity_producers)').all().map(c => c.name);
            expect(columns).toContain('producer_epoch');
            expect(producerColumns).toContain('producer_key');
            expect(producerColumns).toContain('stopped_at');

            const metrics = getProviderActivityMetrics(db, {
                sinceTs              : 0,
                limit                : 50,
                now                  : 90_000,
                producerLivenessTtlMs: PROVIDER_ACTIVITY_PRODUCER_TTL_MS
            });

            expect(metrics.totalInFlight).toBe(1);
            expect(metrics.unknownLivenessInFlight).toBe(1);
            expect(metrics.inFlight.map(r => r.activityId)).toEqual(['pre-epoch-row']);
        });

        test('startProviderActivityHeartbeat registers, ticks, claims slot, reports touch failures, records stopped_at, and leaks no exit listeners', async () => {
            expect(PROVIDER_ACTIVITY_HEARTBEAT_INTERVAL_MS).toBe(10_000);
            expect(PROVIDER_ACTIVITY_PRODUCER_TTL_MS).toBe(35_000);

            const exitListenersBefore = process.listenerCount('exit');
            let   currentNow          = 10_000,
                  touchFailures       = 0;

            const hb = startProviderActivityHeartbeat(db, {
                producerEpoch : 'hb-epoch',
                service       : 'memory-core',
                intervalMs    : 15,
                now           : () => currentNow,
                onTouchFailure: () => { touchFailures++ }
            });

            try {
                expect(process.listenerCount('exit')).toBe(exitListenersBefore + 1);

                const firstRow = db.prepare('SELECT * FROM provider_activity_producers WHERE producer_epoch = ?').get('hb-epoch');
                expect(firstRow).toEqual({
                    producer_epoch: 'hb-epoch',
                    producer_key  : null,
                    service       : 'memory-core',
                    started_at    : 10_000,
                    last_seen_at  : 10_000,
                    stopped_at    : null
                });

                // Advance clock without any activity write and prove the interval timer updates last_seen_at.
                currentNow = 14_000;
                await new Promise(resolve => setTimeout(resolve, 60));

                const tickedRow = db.prepare('SELECT * FROM provider_activity_producers WHERE producer_epoch = ?').get('hb-epoch');
                expect(tickedRow.started_at).toBe(10_000);
                expect(tickedRow.last_seen_at).toBe(14_000);
                expect(tickedRow.stopped_at).toBeNull();

                // Claim exclusive producer slot after start without resetting started_at.
                currentNow = 16_000;
                expect(hb.setProducerKey('mc-server:streamable-http:8002')).toBe(true);
                expect(hb.getProducerKey()).toBe('mc-server:streamable-http:8002');

                currentNow = 18_000;
                expect(hb.touch()).toBe(true);

                const updatedRow = db.prepare('SELECT * FROM provider_activity_producers WHERE producer_epoch = ?').get('hb-epoch');
                expect(updatedRow).toEqual({
                    producer_epoch: 'hb-epoch',
                    producer_key  : 'mc-server:streamable-http:8002',
                    service       : 'memory-core',
                    started_at    : 10_000,
                    last_seen_at  : 18_000,
                    stopped_at    : null
                });

                // Dropping the table triggers a write failure that surfaces through onTouchFailure.
                const failingDb = {open: true, prepare() { throw new Error('SQLITE_BUSY'); }};
                const failingHb = startProviderActivityHeartbeat(failingDb, {
                    producerEpoch : 'failing-epoch',
                    service       : 'memory-core',
                    intervalMs    : 0,
                    now           : () => currentNow,
                    onTouchFailure: () => { touchFailures++ }
                });
                failingHb.stop();
                expect(touchFailures).toBe(1);
            } finally {
                currentNow = 20_000;
                hb.stop();
                hb.stop();
            }

            expect(process.listenerCount('exit')).toBe(exitListenersBefore);

            const stoppedRow = db.prepare('SELECT * FROM provider_activity_producers WHERE producer_epoch = ?').get('hb-epoch');
            expect(stoppedRow.stopped_at).toBe(20_000);
            expect(stoppedRow.last_seen_at).toBe(20_000);

            db.close();
            expect(hb.touch()).toBe(false);
        });
    });

    test('persists every embedding stage in the expanded PROVIDER_ACTIVITY_STAGES vocabulary (#2283)', () => {
        const addedStages = [
            'adr-migration-embedding',
            'graph-ingestion-embedding',
            'kb-stale-embedding-repair',
            'mc-import-reembed',
            'mc-message-backfill-embedding',
            'mc-query-embedding',
            'mc-summary-embedding',
            'orchestrator-recovery-embedding',
            'vector-maintenance-embedding'
        ];

        for (const stage of addedStages) {
            const id = beginProviderActivity(db, {
                service         : 'memory-core',
                operationStage  : stage,
                role            : 'embedding',
                provider        : 'ollama',
                model           : 'qwen3-embedding',
                priority        : 'batch',
                enqueuedAt      : 100,
                queueDisposition: 'neo-queued'
            });

            const row = db.prepare('SELECT operation_stage FROM provider_activity_log WHERE activity_id = ?').get(id);
            expect(row.operation_stage).toBe(stage);
        }
    });
});
