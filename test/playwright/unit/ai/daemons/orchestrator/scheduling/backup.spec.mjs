import {test, expect} from '@playwright/test';
import {
    BACKUP_RETRY_PHASE,
    buildBackupTrigger,
    countRemainingRetries,
    describeBackupMaintenanceHealth,
    describeBackupRetryState,
    doesReceiptSupersedeBackupStreak,
    getDueTask,
    isFailedRunRetryDue,
    reconcileBackupRetryStateWithReceipt
} from '../../../../../../../ai/daemons/orchestrator/scheduling/backup.mjs';

const
    // SHIPPED defaults. Fixtures use these rather than locally convenient numbers: an earlier
    // revision passed every spec with a success-to-failure gap of seconds and still no-opped at the
    // real 24h/1h ratio, because the window was anchored to the prior success.
    DAY_MS    = 86400000,
    DELAY_MS  = 15 * 60 * 1000,
    WINDOW_MS = 60 * 60 * 1000,
    T         = 1700000000000,
    iso       = ms => new Date(ms).toISOString(),

    retryOpts = (overrides = {}) => ({retryDelayMs: DELAY_MS, retryWindowMs: WINDOW_MS, ...overrides}),

    /**
     * The PRODUCTION shape: succeeded at `T`, the periodic sweep fired a full `DAY_MS` later and
     * failed. `failureStreakStartedAt` is what `TaskStateService.markFailed` writes.
     */
    productionFailure = (overrides = {}) => ({
        failureStreakStartedAt: iso(T + DAY_MS + 1000),
        lastErrorAt           : iso(T + DAY_MS + 1000),
        lastRunAt             : T + DAY_MS,
        lastSuccessAt         : iso(T),
        ...overrides
    }),

    /**
     * Runs the clock over an always-failing lane and returns how many retries actually fire. Used
     * instead of restating `floor(window / delay)` — re-deriving the implementation's own formula
     * asserts nothing.
     */
    countActualFirings = ({taskState, from, until, stepMs = 60000}) => {
        let streak = new Date(taskState.failureStreakStartedAt).getTime(),
            runAt  = taskState.lastRunAt,
            fired  = 0;

        for (let now = from; now <= until; now += stepMs) {
            const trigger = buildBackupTrigger({
                now, intervalMs: DAY_MS, lastRunAt: runAt, streakStartedAtMs: streak, ...retryOpts()
            });
            if (trigger?.source === 'failed-run-retry') { fired += 1; runAt = now }
        }
        return fired
    };

test.describe('orchestrator/scheduling/backup (#11864 / Epic #11831)', () => {
    test('buildBackupTrigger fires when the interval has elapsed', () => {
        expect(buildBackupTrigger({now: 86400000, lastRunAt: 0, intervalMs: 86400000})).toEqual({
            taskName: 'backup',
            source  : 'periodic-sweep',
            reason  : 'periodic-sweep:86400000'
        });
    });

    test('buildBackupTrigger returns null when the interval has not elapsed', () => {
        expect(buildBackupTrigger({now: 86399999, lastRunAt: 0, intervalMs: 86400000})).toBeNull();
    });

    test('buildBackupTrigger treats intervalMs <= 0 as disabled', () => {
        expect(buildBackupTrigger({now: 999999999, lastRunAt: 0, intervalMs: 0})).toBeNull();
    });

    test('getDueTask wraps buildBackupTrigger with state mapping', () => {
        expect(getDueTask({
            state           : {backup: {lastRunAt: 1000}},
            now             : 1000 + 86400000,
            backupIntervalMs: 86400000
        })).toEqual({
            taskName: 'backup',
            source  : 'periodic-sweep',
            reason  : 'periodic-sweep:86400000'
        });
    });

    test('getDueTask handles missing state.backup gracefully (lastRunAt defaults to 0)', () => {
        expect(getDueTask({state: {}, now: 86400000, backupIntervalMs: 86400000})).toEqual({
            taskName: 'backup',
            source  : 'periodic-sweep',
            reason  : 'periodic-sweep:86400000'
        });
    });
});

test.describe('orchestrator/scheduling/backup — failed-run retry (#16348 AC5)', () => {
    /**
     * THE production-cadence witness, and the one an earlier revision could not pass.
     *
     * Ordering is deliberately at shipped scale: success at T, the periodic attempt and its failure
     * a full `backupMs` later, the check one `backupRetryDelayMs` after that. A window anchored on
     * `lastSuccessAt` is ~24h stale by this point and already closed, so the whole feature no-opped
     * at its own defaults while every second-scale fixture stayed green.
     */
    test('a run that fails a FULL INTERVAL after the last success still retries', () => {
        const failedAt = T + DAY_MS + 1000,
              now      = failedAt + DELAY_MS;

        // Control: the periodic path alone says "not due" here, so the retry path is what fires.
        expect(buildBackupTrigger({now, lastRunAt: T + DAY_MS, intervalMs: DAY_MS})).toBeNull();

        expect(getDueTask({
            state              : {backup: productionFailure()},
            now,
            backupIntervalMs   : DAY_MS,
            backupRetryDelayMs : DELAY_MS,
            backupRetryWindowMs: WINDOW_MS
        })).toMatchObject({taskName: 'backup', source: 'failed-run-retry'});
    });

    test('the streak anchor does not slide, so a failing lane still terminates', () => {
        const streakAt = T + DAY_MS + 1000,
              fired    = countActualFirings({
                  taskState: productionFailure(), from: streakAt, until: streakAt + WINDOW_MS * 10
              });

        expect(fired).toBeGreaterThan(0);
        expect(fired).toBeLessThanOrEqual(Math.floor(WINDOW_MS / DELAY_MS));

        // Ten windows later nothing fires however long we wait — the livelock assertion proper.
        expect(isFailedRunRetryDue({
            ...retryOpts(),
            lastRunAt        : streakAt + WINDOW_MS * 9,
            streakStartedAtMs: streakAt,
            now              : streakAt + WINDOW_MS * 10
        })).toBe(false);
    });

    test('a lane with no open streak is never retried', () => {
        expect(isFailedRunRetryDue({
            ...retryOpts(), lastRunAt: T, streakStartedAtMs: 0, now: T + DELAY_MS
        })).toBe(false);
    });

    test('the retry respects its spacing — it does not fire one millisecond early', () => {
        const args = {...retryOpts(), lastRunAt: T + DAY_MS, streakStartedAtMs: T + DAY_MS + 1000};

        expect(isFailedRunRetryDue({...args, now: T + DAY_MS + DELAY_MS - 1})).toBe(false);
        expect(isFailedRunRetryDue({...args, now: T + DAY_MS + DELAY_MS})).toBe(true);
    });

    test('either retry value at 0 restores the pre-retry behaviour', () => {
        const args = {
            intervalMs       : DAY_MS,
            lastRunAt        : T + DAY_MS,
            streakStartedAtMs: T + DAY_MS + 1000,
            now              : T + DAY_MS + DELAY_MS
        };

        expect(buildBackupTrigger({...args, retryDelayMs: 0, retryWindowMs: WINDOW_MS})).toBeNull();
        expect(buildBackupTrigger({...args, retryDelayMs: DELAY_MS, retryWindowMs: 0})).toBeNull();
        // Positive control: the same arguments DO fire once both are configured.
        expect(buildBackupTrigger({...args, ...retryOpts()})).not.toBeNull();
    });

    test('the periodic sweep still wins when both paths are due', () => {
        expect(buildBackupTrigger({
            ...retryOpts(),
            intervalMs       : DAY_MS,
            lastRunAt        : T,
            streakStartedAtMs: T + 1000,
            now              : T + DAY_MS
        }).source).toBe('periodic-sweep');
    });

    /**
     * A first-ever backup that fails is covered, not excluded. It has no `lastSuccessAt`, but it
     * does open a streak — so the anchor exists and the window is bounded exactly as for any other
     * failure. The previous last-success anchor could not express this case at all.
     */
    test('a first-ever run that fails is retried — the streak is the anchor, not the success', () => {
        expect(getDueTask({
            state: {backup: {
                failureStreakStartedAt: iso(T + 1000),
                lastErrorAt           : iso(T + 1000),
                lastRunAt             : T,
                lastSuccessAt         : null
            }},
            now                : T + 1000 + DELAY_MS,
            backupIntervalMs   : DAY_MS,
            backupRetryDelayMs : DELAY_MS,
            backupRetryWindowMs: WINDOW_MS
        })).toMatchObject({source: 'failed-run-retry'});
    });
});

test.describe('orchestrator/scheduling/backup — retry phase reporting (#16348 AC5)', () => {
    test('reports healthy when there is no open streak and the lane has succeeded', () => {
        expect(describeBackupRetryState({
            ...retryOpts(),
            now      : T + 5000,
            taskState: {failureStreakStartedAt: null, lastSuccessAt: iso(T)}
        }).phase).toBe(BACKUP_RETRY_PHASE.healthy);
    });

    test('reports unanchored for a lane that has neither succeeded nor opened a streak', () => {
        expect(describeBackupRetryState({...retryOpts(), now: T, taskState: {}}).phase)
            .toBe(BACKUP_RETRY_PHASE.unanchored);
    });

    /**
     * The restart specimen. A crash mid-backup records no terminal outcome; `readState()` normalizes
     * it fail-closed by opening a streak and stamping `interruptedAt`. Before that, the lane read as
     * `healthy` — and the orchestrator crash-loop is the incident class the parent ticket was filed
     * from, so reporting it as healthy was the worst available answer.
     */
    test('an interrupted run reports retrying with its interruption marker, never healthy', () => {
        const state = describeBackupRetryState({
            ...retryOpts(),
            now      : T + DAY_MS + 2000,
            taskState: {
                failureStreakStartedAt: iso(T + DAY_MS + 1000),
                interruptedAt         : iso(T + DAY_MS + 1000),
                lastErrorAt           : iso(T + DAY_MS + 1000),
                lastRunAt             : T + DAY_MS,
                lastSuccessAt         : iso(T)
            }
        });

        expect(state.phase).toBe(BACKUP_RETRY_PHASE.retrying);
        expect(state.phase).not.toBe(BACKUP_RETRY_PHASE.healthy);
        expect(state.interruptedAt).toBe(iso(T + DAY_MS + 1000));
    });

    test('reports exhausted once the window has closed, with no retries remaining', () => {
        const state = describeBackupRetryState({
            ...retryOpts(),
            intervalMs: DAY_MS,
            now       : T + DAY_MS + 1000 + WINDOW_MS + 1,
            taskState : productionFailure()
        });

        expect(state.phase).toBe(BACKUP_RETRY_PHASE.exhausted);
        expect(state.retriesRemaining).toBe(0);
        expect(state.nextAttemptAtMs).toBe(T + DAY_MS * 2);
        expect(state.lastSuccessAt).toBe(iso(T));
        expect(state.lastSuccessAgeMs).toBe(DAY_MS + 1000 + WINDOW_MS + 1);
    });

    test('#17068: exhaustion exposes the existing periodic fallback and becomes due at that cadence', () => {
        const
            lastRunAt   = T + DAY_MS,
            state       = productionFailure({lastRunAt}),
            exhaustedAt = Date.parse(state.failureStreakStartedAt) + WINDOW_MS + 1,
            retry       = describeBackupRetryState({
                ...retryOpts(), intervalMs: DAY_MS, now: exhaustedAt, taskState: state
            });

        expect(retry.phase).toBe(BACKUP_RETRY_PHASE.exhausted);
        expect(retry.nextAttemptAtMs).toBe(lastRunAt + DAY_MS);
        expect(getDueTask({
            state              : {backup: state},
            now                : retry.nextAttemptAtMs,
            backupIntervalMs   : DAY_MS,
            backupRetryDelayMs : DELAY_MS,
            backupRetryWindowMs: WINDOW_MS
        })).toMatchObject({source: 'periodic-sweep'});
    });

    /**
     * `retriesRemaining` must describe actual future firings. The previous
     * `floor((windowEnd - now) / delay)` ignored `lastRunAt`, so a lane whose retry was already due
     * under-reported by one — and my own probe missed it by sampling MID-delay, the single offset
     * where the wrong formula happens to agree. Every offset is swept here for that reason.
     */
    test('retriesRemaining equals the firings that actually occur, at every offset in the delay', () => {
        const streakAt = T + DAY_MS + 1000;

        for (const offsetMs of [0, DELAY_MS / 4, DELAY_MS / 2, DELAY_MS, DELAY_MS * 2]) {
            const now       = streakAt + offsetMs,
                  taskState = productionFailure(),
                  reported  = describeBackupRetryState({...retryOpts(), now, taskState}).retriesRemaining,
                  actual    = countActualFirings({
                      taskState, from: now, until: streakAt + WINDOW_MS * 3, stepMs: 1000
                  });

            expect(reported, `offset ${offsetMs}ms into the window`).toBe(actual)
        }
    });

    test('countRemainingRetries is zero once either retry value is disabled', () => {
        const args = {now: T, lastRunAt: T, streakStartedAtMs: T};

        expect(countRemainingRetries({...args, retryDelayMs: 0, retryWindowMs: WINDOW_MS})).toBe(0);
        expect(countRemainingRetries({...args, retryDelayMs: DELAY_MS, retryWindowMs: 0})).toBe(0);
        expect(countRemainingRetries({...args, ...retryOpts()})).toBeGreaterThan(0);
    });

    test('an unparseable persisted timestamp degrades to unanchored, never to a stray epoch', () => {
        expect(describeBackupRetryState({
            ...retryOpts(),
            now      : T,
            taskState: {failureStreakStartedAt: 'not-a-date', lastSuccessAt: 'not-a-date'}
        }).phase).toBe(BACKUP_RETRY_PHASE.unanchored);
    });
});

test.describe('orchestrator/scheduling/backup — maintenance health (#17068)', () => {
    test('degrades with bounded reason codes for the observed failed/exhausted/unmet shape', () => {
        const health = describeBackupMaintenanceHealth({
            backupIntervalMs: DAY_MS,
            durability      : {posture: 'unmet'},
            lastBackup      : {backup: {status: 'failed'}},
            retryState      : {
                phase           : BACKUP_RETRY_PHASE.exhausted,
                lastSuccessAgeMs: DAY_MS + WINDOW_MS + 1,
                lastSuccessAt   : iso(T)
            },
            retryWindowMs: WINDOW_MS
        });

        expect(health).toEqual({
            observationStatus: 'observed',
            reasonCodes      : [
                'off-host-durability-unmet',
                'backup-retry-exhausted',
                'backup-last-run-failed',
                'backup-success-overdue'
            ],
            staleAfterMs: DAY_MS + WINDOW_MS,
            status      : 'degraded'
        });
    });

    test('reports pending before a first receipt and healthy after a fresh successful run', () => {
        expect(describeBackupMaintenanceHealth({durability: {posture: 'configured'}}).status).toBe('pending');
        expect(describeBackupMaintenanceHealth({
            backupIntervalMs: DAY_MS,
            durability      : {posture: 'configured'},
            lastBackup      : {backup: {status: 'success'}},
            retryState      : {
                phase           : BACKUP_RETRY_PHASE.healthy,
                lastSuccessAgeMs: 1000,
                lastSuccessAt   : iso(T)
            },
            retryWindowMs: WINDOW_MS
        })).toEqual({
            observationStatus: 'observed',
            reasonCodes      : [],
            staleAfterMs     : DAY_MS + WINDOW_MS,
            status           : 'healthy'
        });
    });

    // The affected plane, field for field: `status: healthy`, `reasonCodes: []`, `staleAfterMs:
    // 90000000` — reproduced from the shipped 24h/1h defaults, not from convenient numbers. The
    // receipt is what makes the absent retry state a failure to OBSERVE rather than an absence.
    test('an unread retry state cannot report healthy, and names itself', () => {
        expect(describeBackupMaintenanceHealth({
            backupIntervalMs: DAY_MS,
            durability      : {posture: 'configured'},
            lastBackup      : {backup: {status: 'success'}, status: 'ok'},
            retryState      : null,
            retryWindowMs   : WINDOW_MS
        })).toEqual({
            observationStatus: 'partial',
            reasonCodes      : ['backup-retry-state-unobserved'],
            staleAfterMs     : DAY_MS + WINDOW_MS,
            status           : 'degraded'
        });
    });

    // CONTROL. Without a receipt the same absent retry state is equally consistent with "nothing
    // has run here yet", and `pending` already says so. Degrading it would warn on every first
    // boot, which is the signal-destroying half of the fix rather than the fix.
    test('a first boot stays pending, and reports its coverage rather than a verdict', () => {
        expect(describeBackupMaintenanceHealth({
            backupIntervalMs: DAY_MS,
            durability      : {posture: 'configured'},
            lastBackup      : null,
            retryState      : null,
            retryWindowMs   : WINDOW_MS
        })).toEqual({
            observationStatus: 'partial',
            reasonCodes      : [],
            staleAfterMs     : DAY_MS + WINDOW_MS,
            status           : 'pending'
        });
    });

    // The invariant, not one of its instances: whatever else is in hand, an unread run-dependent
    // input never buys a positive claim. Two routes enforce it — a receipt pushes a reason code, no
    // receipt lands on the pending arm — so a change that removes either one is caught here.
    test('partial coverage never reaches healthy, across every other input', () => {
        const cases = [];

        for (const lastBackup of [null, {backup: {status: 'success'}, status: 'ok'}, {status: 'unreadable'}]) {
            for (const durability of [{}, {posture: 'configured'}, {posture: 'unmet'}, {configErrorCode: 'E'}]) {
                const health = describeBackupMaintenanceHealth({
                    backupIntervalMs: DAY_MS,
                    durability,
                    lastBackup,
                    retryState      : null,
                    retryWindowMs   : WINDOW_MS
                });

                cases.push(health.status);
                expect(health.observationStatus).toBe('partial');
            }
        }

        expect(cases).toHaveLength(12);
        expect(cases).not.toContain('healthy');
    });
});

// Binding only the positive direction — never `healthy` from an unread input — leaves a scorer free
// to emit the opposite unfounded verdict from that same input, and a definite negative is the more
// expensive half: it reads as a finding and gets acted on. These arms bind the negative direction
// without unbinding the positive one, and the reconciliation they cover is between two records of
// one lane that ride the same snapshot — the receipt the lane writes, and the retry ledger derived
// from task state.
test.describe('orchestrator/scheduling/backup — receipt/retry reconciliation (#17785)', () => {
    const
        STREAK_AT = T,
        // The shape measured on pin 467fd122f3: streak open, no ledger success, receipt 21 days newer.
        conflicted = (overrides = {}) => describeBackupMaintenanceHealth({
            backupIntervalMs: DAY_MS,
            durability      : {posture: 'configured'},
            lastBackup      : {backup: {status: 'success'}, finishedAt: iso(STREAK_AT + 21 * DAY_MS), status: 'ok'},
            retryState      : {
                phase            : BACKUP_RETRY_PHASE.exhausted,
                lastSuccessAgeMs : null,
                lastSuccessAt    : null,
                streakStartedAtMs: STREAK_AT
            },
            retryWindowMs: WINDOW_MS,
            ...overrides
        });

    // AC-3 (i). Reddens if the reconciliation is removed: the scorer falls back to the ledger alone
    // and `backup-never-succeeded` returns — the exact string that cost four maintainers an evening.
    test('a success receipt newer than the streak yields a conflict, never a fabricated negative', () => {
        expect(conflicted()).toEqual({
            observationStatus: 'observed',
            reasonCodes      : ['backup-retry-exhausted', 'backup-state-conflict'],
            staleAfterMs     : DAY_MS + WINDOW_MS,
            status           : 'degraded'
        });
    });

    // AC-3 (ii). The first direction stays bound. Reddens if the reconciliation is widened to
    // suppress the negative whenever a receipt is merely PRESENT: here there is none, the lane
    // genuinely has no recorded success, and the definite negative is the honest answer.
    test('a genuinely receipt-less exhausted lane still reports backup-never-succeeded', () => {
        expect(conflicted({lastBackup: null}).reasonCodes).toEqual([
            'backup-retry-exhausted',
            'backup-never-succeeded'
        ]);
    });

    // The receipt's AGE decides nothing, and this arm is where that is enforced. `markFailed()`
    // advances the streak and leaves `lastSuccessAt` standing, so a lane that genuinely succeeded
    // and then began failing never reaches this branch at all — it has a recorded success. Reaching
    // it with a success receipt of ANY age therefore means the two records disagree about whole-lane
    // history, and the whole-history negative is falsified either way. Reddens any implementation
    // that reintroduces a recency comparison to decide between the two codes.
    test('a success receipt older than the streak yields the same conflict, not the negative', () => {
        expect(conflicted({
            lastBackup: {backup: {status: 'success'}, finishedAt: iso(STREAK_AT - DAY_MS), status: 'ok'}
        }).reasonCodes).toEqual(['backup-retry-exhausted', 'backup-state-conflict']);
    });

    // CONTROL, and the discriminator the reconciliation actually turns on: the receipt's STATUS. A
    // failed receipt proves a run happened, never that one succeeded, so the negative must survive
    // it. Reddens any implementation that reads a receipt's mere presence as proof of success —
    // which is the shape a recency test collapses into once the timestamps stop being consulted.
    test('a failed receipt does not suppress the negative', () => {
        expect(conflicted({
            lastBackup: {backup: {status: 'failed'}, finishedAt: iso(STREAK_AT + DAY_MS), status: 'ok'}
        }).reasonCodes).toEqual([
            'backup-retry-exhausted',
            'backup-last-run-failed',
            'backup-never-succeeded'
        ]);
    });

    // AC-3 (iii). The conflict must not launder an unrelated true negative. Reddens if the
    // reconciliation is placed so that it returns early or clears previously pushed codes.
    test('off-host-durability-unmet survives the conflict verdict', () => {
        expect(conflicted({durability: {posture: 'unmet'}}).reasonCodes).toEqual([
            'off-host-durability-unmet',
            'backup-retry-exhausted',
            'backup-state-conflict'
        ]);
    });

    // The divergence is a defect in its own right and must stay visible: reporting the disagreement
    // is not the same as resolving it in the receipt's favour and going quiet.
    test('a conflicted lane never reads healthy', () => {
        expect(conflicted().status).toBe('degraded');
        expect(conflicted({durability: {posture: 'unmet'}}).status).toBe('degraded');
    });

    // The third state. Every arm above reconciles two records the observer CAN read; these
    // bind what happens when it can read neither, which is the deployment that actually shipped the
    // false alarm. `unreachable` is what the reader emits when the backup ROOT is not visible, and
    // the whole point is that it carries no history claim in either direction.
    const unreachable = (overrides = {}) => conflicted({
        lastBackup: {finishedAt: null, kind: 'root-absent', status: 'unreachable'},
        ...overrides
    });

    // The live shape: an exhausted streak, no ledger success, and no way to see the 31 bundles that
    // falsify the negative. Reddens the moment `receiptEvidence` collapses back to a boolean —
    // `unreachable` has no `backup.status`, so a boolean scores it `no-success` and the definite
    // negative returns, which is precisely the escalation this ticket exists to stop.
    test('an unreachable receipt reports its own blindness, never a history claim', () => {
        expect(unreachable().reasonCodes).toEqual([
            'backup-retry-exhausted',
            'backup-receipt-unreachable'
        ]);
    });

    // Neither direction, not just the negative one. A blind observer holds no evidence FOR the lane
    // either, so laundering the silence into `backup-state-conflict` would be the same error wearing
    // the other sign.
    test('an unreachable receipt yields no conflict verdict either', () => {
        expect(unreachable().reasonCodes).not.toContain('backup-never-succeeded');
        expect(unreachable().reasonCodes).not.toContain('backup-state-conflict');
        expect(unreachable().status).toBe('degraded');
    });

    // 🔴 THE ANTI-CHEAP-HALF MUTATION, in the form the ticket specifies. The cheap fix — suppress
    // `backup-never-succeeded` whenever the receipt is not a proven success — passes every arm above
    // and is wrong, because it also silences the code on a lane that genuinely never succeeded. The
    // negative control at `lastBackup: null` is what separates them, and it is the assertion that
    // reddens for a scorer that simply deleted the branch.
    test('suppression is scoped to blindness — an OBSERVED empty root still reports the negative', () => {
        // Reachable, read, and genuinely empty: the honest definite negative survives.
        expect(conflicted({lastBackup: null}).reasonCodes).toContain('backup-never-succeeded');
        // Unreachable: same ledger, same streak, no history claim.
        expect(unreachable().reasonCodes).not.toContain('backup-never-succeeded');
    });

    // The SIBLING unobservable state, and the arm whose absence let the first
    // revision of this fix keep fabricating history one state over. `unreachable` was handled and
    // `unreadable` was not, so an exhausted lane with a corrupt receipt emitted
    // `backup-receipt-unreadable` AND `backup-never-succeeded` in the same array — the second
    // asserting a whole-lane history the first says it could not read.
    //
    // The justification is identical to the unreachable one and worth stating so nobody narrows it
    // back: **a receipt we cannot PARSE may well be a SUCCESS receipt.** Corrupt, oversize and
    // unsupported-version all reach here, and none of them falsifies a success that happened.
    const unreadable = (overrides = {}) => conflicted({
        lastBackup: {finishedAt: null, kind: 'corrupt', status: 'unreadable'},
        ...overrides
    });

    test('an UNREADABLE receipt reports the read failure and makes no history claim either', () => {
        expect(unreadable().reasonCodes).toEqual([
            'backup-retry-exhausted',
            'backup-receipt-unreadable'
        ]);
    });

    test('both unobservable states are bound, and the observed ones still speak', () => {
        // The two that cannot know: neither direction, from either state.
        for (const codes of [unreachable().reasonCodes, unreadable().reasonCodes]) {
            expect(codes).not.toContain('backup-never-succeeded');
            expect(codes).not.toContain('backup-state-conflict')
        }

        // The two that CAN know still do — this is what stops the fix from being "suppress the
        // negative whenever the receipt is not a proven success", which passes every arm above.
        expect(conflicted({lastBackup: null}).reasonCodes).toContain('backup-never-succeeded');
        expect(conflicted().reasonCodes).toContain('backup-state-conflict')
    });

    // Where the two unobservable states PART COMPANY, and the reason a blanket exclusion is wrong.
    // A corrupt receipt is a file that EXISTS — something wrote it, so the lane demonstrably ran and
    // its unread retry posture is a true observation. Nothing was seen at all in the unreachable
    // case. Reddens if a future edit "simplifies" the guard to exclude both.
    test('unreadable still licenses backup-retry-state-unobserved; unreachable does not', () => {
        const unread = lastBackup => describeBackupMaintenanceHealth({
            backupIntervalMs: DAY_MS,
            durability      : {posture: 'configured'},
            lastBackup,
            retryState      : null,
            retryWindowMs   : WINDOW_MS
        }).reasonCodes;

        expect(unread({finishedAt: null, kind: 'corrupt', status: 'unreadable'}))
            .toContain('backup-retry-state-unobserved');
        expect(unread({finishedAt: null, kind: 'root-absent', status: 'unreachable'}))
            .not.toContain('backup-retry-state-unobserved')
    });

    // Mounting the volume must flip the code the FIX emits, never the code the DEFECT emitted. If a
    // reviewer can make this pass by adding a mount rather than by teaching the reader to see, the
    // class is still live in every subsystem the observer cannot reach.
    test('gaining reach removes backup-receipt-unreachable, and never-succeeded was never emitted', () => {
        const blind  = unreachable().reasonCodes,
              seeing = conflicted().reasonCodes;   // same lane, receipt now readable

        expect(blind).toContain('backup-receipt-unreachable');
        expect(seeing).not.toContain('backup-receipt-unreachable');
        expect(blind).not.toContain('backup-never-succeeded');
        expect(seeing).not.toContain('backup-never-succeeded');
    });

    // An unreachable receipt is not proof the lane has run, so it must not license the code that
    // says its retry posture merely went unread. Reddens if `lastBackup` truthiness alone gates it.
    test('an unreachable receipt does not imply an unobserved retry state', () => {
        expect(describeBackupMaintenanceHealth({
            backupIntervalMs: DAY_MS,
            durability      : {posture: 'configured'},
            lastBackup      : {finishedAt: null, kind: 'root-absent', status: 'unreachable'},
            retryState      : null,
            retryWindowMs   : WINDOW_MS
        }).reasonCodes).toEqual(['backup-receipt-unreachable']);
    });
});

test.describe('orchestrator/scheduling/backup — manual qualifying receipt supersedes open streak (#1385)', () => {
    const
        STREAK_AT         = T + DAY_MS,
        MANUAL_AT         = STREAK_AT + 3 * WINDOW_MS,
        NOW_AT            = MANUAL_AT + WINDOW_MS,
        qualifyingReceipt = (overrides = {}) => ({
            backup           : {durationMs: 420, error: null, status: 'success'},
            bundleCompletedAt: iso(MANUAL_AT),
            bundleName       : 'backup-2026-10-30T17-51-10.172Z',
            finishedAt       : iso(MANUAL_AT),
            integrity        : {emptySubsystems: [], restorable: true},
            offHostSync      : {status: 'disabled'},
            schemaVersion    : 1,
            ...overrides
        }),
        exhaustedTaskState = (overrides = {}) => ({
            failureStreakStartedAt: iso(STREAK_AT),
            lastErrorAt           : iso(STREAK_AT + 2 * DELAY_MS),
            lastRunAt             : STREAK_AT + 2 * DELAY_MS,
            lastSuccessAt         : iso(T - DAY_MS),
            ...overrides
        });

    test('AC-1: a qualifying receipt newer than the streak anchor projects retry.phase healthy with supersededBy, ledgerPhase, and receipt lastSuccessAt/lastSuccessAgeMs, and clears exhausted/overdue codes', () => {
        for (const [posture, syncStatus] of [['opted-out', 'disabled'], ['configured', 'success']]) {
            const
                durability = {configErrorCode: null, posture},
                lastBackup = qualifyingReceipt({offHostSync: {status: syncStatus}}),
                retryState = reconcileBackupRetryStateWithReceipt({
                    backupIntervalMs: DAY_MS,
                    durability,
                    lastBackup,
                    now             : NOW_AT,
                    retryState      : describeBackupRetryState({
                        intervalMs: DAY_MS,
                        now       : NOW_AT,
                        taskState : exhaustedTaskState(),
                        ...retryOpts()
                    }),
                    retryWindowMs   : WINDOW_MS
                }),
                health = describeBackupMaintenanceHealth({
                    backupIntervalMs: DAY_MS,
                    durability,
                    lastBackup,
                    retryState,
                    retryWindowMs   : WINDOW_MS
                });

            expect(retryState).toMatchObject({
                lastSuccessAgeMs : NOW_AT - MANUAL_AT,
                lastSuccessAt    : iso(MANUAL_AT),
                ledgerPhase      : BACKUP_RETRY_PHASE.exhausted,
                phase            : BACKUP_RETRY_PHASE.healthy,
                retriesRemaining : 0,
                streakStartedAtMs: STREAK_AT,
                supersededBy     : {
                    bundleName: 'backup-2026-10-30T17-51-10.172Z',
                    finishedAt: iso(MANUAL_AT)
                }
            });
            expect(health).toEqual({
                observationStatus: 'observed',
                reasonCodes      : [],
                restorable       : true,
                staleAfterMs     : DAY_MS + WINDOW_MS,
                status           : 'healthy'
            });
        }
    });

    test('AC-1: an in-window retrying streak superseded by a qualifying receipt preserves ledgerPhase retrying and suppresses backup-retry-open', () => {
        const
            inWindowNow = STREAK_AT + DELAY_MS,
            receiptAt   = STREAK_AT + 5000,
            lastBackup  = qualifyingReceipt({finishedAt: iso(receiptAt)}),
            durability  = {configErrorCode: null, posture: 'opted-out'},
            retryState  = reconcileBackupRetryStateWithReceipt({
                backupIntervalMs: DAY_MS,
                durability,
                lastBackup,
                now             : inWindowNow,
                retryState      : describeBackupRetryState({
                    intervalMs: DAY_MS,
                    now       : inWindowNow,
                    taskState : exhaustedTaskState({lastRunAt: STREAK_AT, lastSuccessAt: null}),
                    ...retryOpts()
                }),
                retryWindowMs   : WINDOW_MS
            }),
            health = describeBackupMaintenanceHealth({
                backupIntervalMs: DAY_MS,
                durability,
                lastBackup,
                retryState,
                retryWindowMs   : WINDOW_MS
            });

        expect(retryState.phase).toBe(BACKUP_RETRY_PHASE.healthy);
        expect(retryState.ledgerPhase).toBe(BACKUP_RETRY_PHASE.retrying);
        expect(retryState.lastSuccessAt).toBe(iso(receiptAt));
        expect(retryState.lastSuccessAgeMs).toBe(inWindowNow - receiptAt);
        expect(retryState.retriesRemaining).toBeGreaterThan(0);
        expect(health.reasonCodes).toEqual([]);
        expect(health.status).toBe('healthy');
    });

    test('AC-2: non-qualifying receipts leave retry projection and health codes unchanged', () => {
        const
            disqualifiedCases = [
                {label: 'no receipt', lastBackup: null},
                {label: 'older than streak anchor', lastBackup: qualifyingReceipt({finishedAt: iso(STREAK_AT - 1000)})},
                {label: 'equal to streak anchor', lastBackup: qualifyingReceipt({finishedAt: iso(STREAK_AT)})},
                {label: 'older than overdue bound', lastBackup: qualifyingReceipt({finishedAt: iso(MANUAL_AT)}), now: MANUAL_AT + DAY_MS + WINDOW_MS + 1000},
                {label: 'older than overdue bound (30d)', lastBackup: qualifyingReceipt({finishedAt: iso(MANUAL_AT)}), now: MANUAL_AT + 30 * DAY_MS},
                {label: 'backup failed', lastBackup: qualifyingReceipt({backup: {status: 'failed'}})},
                {label: 'integrity absent', lastBackup: qualifyingReceipt({integrity: undefined})},
                {label: 'restorable null', lastBackup: qualifyingReceipt({integrity: {emptySubsystems: [], restorable: null}})},
                {label: 'restorable false', lastBackup: qualifyingReceipt({integrity: {emptySubsystems: ['kb'], restorable: false}})},
                {label: 'offHostSync absent', lastBackup: qualifyingReceipt({offHostSync: undefined})},
                {label: 'offHostSync failed', lastBackup: qualifyingReceipt({offHostSync: {status: 'failed'}})},
                {label: 'offHostSync timeout', lastBackup: qualifyingReceipt({offHostSync: {status: 'timeout'}})},
                {label: 'offHostSync validation-failed', lastBackup: qualifyingReceipt({offHostSync: {status: 'validation-failed'}})},
                {label: 'durability unmet', durability: {posture: 'unmet'}, lastBackup: qualifyingReceipt()},
                {label: 'durability configErrorCode', durability: {configErrorCode: 'BAD_CFG', posture: 'configured'}, lastBackup: qualifyingReceipt()}
            ];

        for (const {durability = {posture: 'opted-out'}, label, lastBackup, now = NOW_AT} of disqualifiedCases) {
            const baseRetry = describeBackupRetryState({
                intervalMs: DAY_MS,
                now,
                taskState : exhaustedTaskState(),
                ...retryOpts()
            });

            expect(doesReceiptSupersedeBackupStreak({
                backupIntervalMs: DAY_MS,
                durability,
                lastBackup,
                now,
                retryState      : baseRetry,
                retryWindowMs   : WINDOW_MS
            }), label).toBe(false);

            const reconciled = reconcileBackupRetryStateWithReceipt({
                backupIntervalMs: DAY_MS,
                durability,
                lastBackup,
                now,
                retryState      : baseRetry,
                retryWindowMs   : WINDOW_MS
            });
            expect(reconciled.phase, label).toBe(BACKUP_RETRY_PHASE.exhausted);
            expect(reconciled.supersededBy, label).toBeUndefined();
            expect(reconciled.ledgerPhase, label).toBeUndefined();

            const health = describeBackupMaintenanceHealth({
                backupIntervalMs: DAY_MS,
                durability,
                lastBackup,
                retryState      : reconciled,
                retryWindowMs   : WINDOW_MS
            });
            expect(health.reasonCodes, label).toContain('backup-retry-exhausted');
            expect(health.reasonCodes, label).toContain('backup-success-overdue');
            expect(health.status, label).toBe('degraded');
        }

        const staleNow  = MANUAL_AT + DAY_MS + WINDOW_MS + 1000,
              staleBase = reconcileBackupRetryStateWithReceipt({
                  backupIntervalMs: DAY_MS,
                  durability      : {posture: 'opted-out'},
                  lastBackup      : qualifyingReceipt({finishedAt: iso(MANUAL_AT)}),
                  now             : staleNow,
                  retryState      : describeBackupRetryState({
                      intervalMs: DAY_MS,
                      now       : staleNow,
                      taskState : exhaustedTaskState(),
                      ...retryOpts()
                  }),
                  retryWindowMs   : WINDOW_MS
              }),
              staleHealth = describeBackupMaintenanceHealth({
                  backupIntervalMs: DAY_MS,
                  durability      : {posture: 'opted-out'},
                  lastBackup      : qualifyingReceipt({finishedAt: iso(MANUAL_AT)}),
                  retryState      : staleBase,
                  retryWindowMs   : WINDOW_MS
              });

        expect(staleBase.phase).toBe(BACKUP_RETRY_PHASE.exhausted);
        expect(staleHealth.reasonCodes).toEqual(['backup-retry-exhausted', 'backup-success-overdue']);
        expect(staleHealth.status).toBe('degraded');
    });
});

test.describe('orchestrator/scheduling/backup — a policy-unmet success carries the posture incident, not a false conflict', () => {
    const STREAK_AT = T + DAY_MS;

    // The receipt shape on a plane that requires off-host durability with no usable sync
    // configured: a restorable local bundle whose only unmet leg is the required-but-unconfigured
    // sync.
    const unmetReceipt = (overrides = {}) => ({
        backup           : {durationMs: 42, error: null, status: 'success'},
        bundleCompletedAt: iso(STREAK_AT + 1000),
        bundleName       : 'backup-2026-07-22T12-00-00-000Z',
        finishedAt       : iso(STREAK_AT + 1000),
        integrity        : {emptySubsystems: [], restorable: true},
        offHostSync      : {status: 'disabled'},
        schemaVersion    : 1,
        ...overrides
    });

    const openStreak = {
        phase            : BACKUP_RETRY_PHASE.exhausted,
        lastSuccessAgeMs : null,
        lastSuccessAt    : null,
        streakStartedAtMs: STREAK_AT
    };

    // The GENUINE completion shape, scored from the ACTUAL reopened state: the shipped scheduled
    // task invocation completed, so markCompleted stamped lastSuccessAt AND cleared the open
    // streak in one call. The scorer reads this state and finds no divergence — the unmet
    // posture carries the incident on its own axis. No extra observer rule is needed: the
    // reopened ledger already tells the truth.
    const genuineCompletion = {
        phase            : BACKUP_RETRY_PHASE.healthy,
        lastSuccessAgeMs : 0,
        lastSuccessAt    : iso(STREAK_AT + 1000),
        streakStartedAtMs: 0
    };

    const healthFor = ({durability = {configErrorCode: null, posture: 'unmet'}, lastBackup = unmetReceipt(), retryState = openStreak} = {}) =>
        describeBackupMaintenanceHealth({
            backupIntervalMs: DAY_MS,
            durability,
            lastBackup,
            retryState,
            retryWindowMs: WINDOW_MS
        });

    // A genuine completion — lastSuccessAt stamped, streak cleared — keeps the
    // off-host-durability-unmet posture warning WITHOUT backup-state-conflict.
    test('a genuine policy-unmet completion — lastSuccessAt stamped, streak cleared — emits off-host-durability-unmet and no backup-state-conflict', () => {
        const health = healthFor({retryState: genuineCompletion});

        expect(health.reasonCodes).toContain('off-host-durability-unmet');
        expect(health.reasonCodes).not.toContain('backup-state-conflict');
        expect(health.reasonCodes).not.toContain('backup-never-succeeded');
        expect(health.reasonCodes).not.toContain('backup-retry-exhausted');
        expect(health.status).toBe('degraded');
    });

    test('a genuine validation-failed completion carries the same no-conflict verdict with its config error code', () => {
        const health = healthFor({
            durability : {configErrorCode: 'KB_OFFHOST_SYNC_ARGV_PLACEHOLDER_INVALID', posture: 'unmet'},
            lastBackup : unmetReceipt({offHostSync: {status: 'validation-failed'}}),
            retryState : genuineCompletion
        });

        expect(health.reasonCodes).toContain('off-host-durability-unmet');
        expect(health.reasonCodes).toContain('off-host-config-invalid');
        expect(health.reasonCodes).not.toContain('backup-state-conflict');
        expect(health.reasonCodes).not.toContain('backup-never-succeeded');
    });

    // A missing success timestamp beside a success receipt still reports divergence.
    // The retired suppression manufactured an exhausted streak with a typed pair but no success
    // and silenced the conflict; with the suppression removed, the scorer reads the reopened
    // state and reports the disagreement honestly. This is the exact manufactured shape the
    // suppression's test used — an open streak, a lastCompletion carrying the typed pair, and NO
    // lastSuccessAt — which the old code silenced and the reopened-state scorer must report.
    test('a missing success timestamp beside a success receipt still reports divergence — no manufactured suppression', () => {
        // The manufactured shape: open streak + the typed pair in lastCompletion + NO success
        // timestamp. On the suppressed scorer this combination stayed silent; the reopened-state
        // scorer reports the divergence because the ledger and the receipt disagree.
        const manufacturedShape = {
            ...openStreak,
            lastCompletion: {durability: 'unmet', offHostSync: 'disabled'}
        };

        const health = healthFor({retryState: manufacturedShape});

        expect(health.reasonCodes).toContain('backup-state-conflict');
        expect(health.reasonCodes).toContain('off-host-durability-unmet');
        expect(health.status).toBe('degraded');
    });

    test('a stale success receipt beside an open streak also reports the divergence', () => {
        // Recency decides nothing: an older success receipt beside an open streak with no ledger
        // success is equally a disagreement between the two records.
        const health = healthFor({
            lastBackup: unmetReceipt({finishedAt: iso(STREAK_AT - DAY_MS)})
        });

        expect(health.reasonCodes).toContain('backup-state-conflict');
    });

    test('a success receipt without the qualifying shape still reports the conflict', () => {
        // The receipt carries no integrity verdict and no typed sync status; the divergence
        // stays visible as a conflict.
        const health = healthFor({
            lastBackup: {
                backup   : {status: 'success'},
                finishedAt: iso(STREAK_AT + 1000)
            }
        });

        expect(health.reasonCodes).toContain('backup-state-conflict');
    });

    test('a non-restorable success receipt on an unmet plane still reports the conflict', () => {
        const health = healthFor({
            lastBackup: unmetReceipt({integrity: {emptySubsystems: ['kb'], restorable: false}})
        });

        expect(health.reasonCodes).toContain('backup-state-conflict');
        expect(health.reasonCodes).toContain('backup-bundle-not-restorable');
    });

    test('a real failed backup on an unmet plane still reports the definite negative and the open retry', () => {
        const health = healthFor({
            lastBackup: unmetReceipt({
                backup   : {durationMs: 42, error: 'integrity check failed', status: 'failed'},
                integrity: {emptySubsystems: [], restorable: null},
                offHostSync: {status: 'not-run-backup-failed'}
            })
        });

        expect(health.reasonCodes).toContain('off-host-durability-unmet');
        expect(health.reasonCodes).toContain('backup-retry-exhausted');
        expect(health.reasonCodes).toContain('backup-last-run-failed');
        expect(health.reasonCodes).toContain('backup-never-succeeded');
        expect(health.reasonCodes).not.toContain('backup-state-conflict');
    });
});
