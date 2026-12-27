/**
 * @summary Read-only starvation watchdog for the heavy-maintenance lease's waiter ledger.
 *
 * Lease fairness shipped in two halves: the durable waiter ledger (who is waiting, since
 * when) and the three-rank yield gate that bounds how long a fair system defers anyone. What no
 * surface reported was the case where fairness itself fails: a waiter deferred PAST the yield bound
 * while the plane's health reads green — on the observed incident plane, priority-0 backup starved
 * 8.5 hours as nothing but per-deferral log lines. This lane converts that state into a health fact:
 * any live waiter whose unbroken deferral streak exceeds `starvationDegradeAfterMs` degrades the
 * orchestrator health surface with a receipt naming the waiter, its class, `deferredSince`, and the
 * current lease holder. A task that runs and always fails never waits, so no ledger entry shows it;
 * {@link findFailingTasks} names it from its own task state, in the same receipt.
 *
 * ## Hard constraints (mirroring the sibling liveness watchdogs)
 *
 * - **Read-only.** It only READS the waiter ledger and the lease file; it never registers, clears,
 *   acquires, or influences admission — the fairness gate owns scheduling.
 * - **Never-fail, never falsely green.** The ledger read is fail-open by construction (unreadable
 *   entries are reported, never thrown); an unreadable reading with no readable breach — or a
 *   watchdog fault — resolves to the `unknown` posture, which neither degrades health nor asserts
 *   it: inconclusive is a first-class verdict, not a default to green. Readable breaches beside
 *   unreadable noise still degrade. Waiter freshness reads the ADMISSION authority
 *   (`WAITER_ENTRY_STALE_AFTER_MS`), so health expires a dead waiter on the same clock the
 *   fairness gate does.
 * - **No latched red.** Unlike the stall watchdogs' one-shot alarm latch, the degrade is recomputed
 *   from the live ledger on every check: a waiter that acquires (its entry is cleared) or whose
 *   entry expires past the ledger TTL drops out of the reading, and health returns to green on the
 *   next check with no state to clear.
 *
 * The cadence projection (`getDueTask`) is pure and I/O-free; the ledger read happens only in the
 * pipeline's execute branch.
 *
 * @module ai/daemons/orchestrator/scheduling/heavyMaintenanceStarvationWatchdog
 * @see ai/daemons/orchestrator/services/heavyMaintenanceWaiterLedger.mjs — `listActiveWaitersSync` (the read primitive)
 * @see ai/daemons/orchestrator/scheduling/remConsolidationLivenessWatchdog.mjs — the sibling watchdog shape
 * @see ai/daemons/orchestrator/scheduling/pipeline.mjs — the `health-check` execute branch + outcome record
 */

/**
 * @summary Pure starvation evaluation over one waiter-ledger reading. No latch — every call stands alone.
 *
 * A breach is a live waiter whose `deferredSince` streak exceeds `degradeAfterMs`. The bound is the
 * backstop ABOVE `fairnessYieldAfterMs`: fairness yields the lease at that bound, so a waiter still
 * deferred past THIS one means the fairness machinery is not working (holder not yielding, waiter
 * never admitted, or the lease wedged), which is precisely the fact the health surface must carry.
 * Stale and unreadable ledger entries never reach the breach scan: `listActiveWaitersSync` expires
 * the former and reports the latter, and this evaluator surfaces `unreadableCount` so the caller can
 * log the fail-open skip instead of silently losing a waiter.
 *
 * The verdict is a four-state `posture`, because a corrupt reading and a clean reading must never
 * share a word: `degraded` (at least one READABLE breach — readable evidence always wins, even
 * beside unreadable noise) · `healthy` (a clean reading with no breach) · `unknown` (nothing
 * breached but part of the ledger was unreadable — the reading cannot assert green, and it never
 * authorizes degradation) · `disabled` (the bound is off; nothing was judged).
 *
 * @param {Object} options
 * @param {{waiters: Object[], unreadable: String[]}} options.ledgerReading Verbatim `listActiveWaitersSync` output.
 * @param {Number} options.now Current epoch milliseconds (injected clock).
 * @param {Number} options.degradeAfterMs Starvation bound; `<= 0` (or non-finite) disables — never degraded.
 * @param {String|null} [options.leaseHolder=null] Owner of the currently ACTIVE lease, or null when none.
 * @param {String|null} [options.leaseStatus=null] Lease-file reading at check time (`active`, `missing`,
 * `stale`, `unreadable`, `malformed`). Four of those five report a null holder, so this is the
 * discriminator a holderless breach needs.
 * @returns {{posture: String, degraded: Boolean, breaches: Object[], waiterCount: Number,
 *   unreadableCount: Number, degradeAfterMs: Number, leaseHolder: (String|null), leaseStatus: (String|null)}}
 *   `breaches` entries carry `{taskName, priorityZero, bootstrapCritical, deferredSince, starvedForMs,
 *   leaseHolder, reasonCode, blockingTaskName, leaseOwner, leaseStatus}` — the receipt the consumed
 *   health projection publishes.
 *
 *   Two clocks live in that shape and confusing them is the whole reason it exists. `leaseHolder` and
 *   `leaseStatus` are CHECK-time facts: identical on every breach in one receipt, and therefore unable
 *   to say why any individual waiter is queued. `reasonCode`, `blockingTaskName` and `leaseOwner` are
 *   copied from the waiter's OWN registration, so they stay true after the holder changed or the lease
 *   went stale — exactly when the check-time pair stops explaining the queue. Three mechanisms can
 *   register a waiter and they take different remedies; `reasonCode` is the only field that separates
 *   them, and it reads `null` rather than guessing when a waiter's cause was never recorded.
 */
export function evaluateWaiterStarvation({ledgerReading, now, degradeAfterMs, leaseHolder = null, leaseStatus = null} = {}) {
    const waiters    = Array.isArray(ledgerReading?.waiters)    ? ledgerReading.waiters    : [];
    const unreadable = Array.isArray(ledgerReading?.unreadable) ? ledgerReading.unreadable : [];
    const breaches   = [];
    const enabled    = Number.isFinite(degradeAfterMs) && degradeAfterMs > 0;

    if (enabled) {
        for (const entry of waiters) {
            const starvedForMs = now - Date.parse(entry.deferredSince);

            if (starvedForMs > degradeAfterMs) {
                breaches.push({
                    taskName         : entry.taskName,
                    priorityZero     : entry.priorityZero === true,
                    bootstrapCritical: entry.bootstrapCritical === true,
                    deferredSince    : entry.deferredSince,
                    starvedForMs,
                    leaseHolder,
                    // `leaseHolder` describes ONE of the three reason classes that can register a
                    // waiter, so on its own a breach cannot tell a lease-held waiter from an
                    // intra-process-backpressure one or a fairness abstention. These three fields are
                    // the waiter's own cause, carried from the emitter that knew it.
                    reasonCode      : entry.reasonCode ?? null,
                    blockingTaskName: entry.blockingTaskName ?? null,
                    // The lease class's blocker, a DIFFERENT field from the intra-process one on
                    // purpose: a backpressure conflict names a TASK, a lease hold names an OWNER. One
                    // field carrying both would have to lie about one of them.
                    leaseOwner      : entry.leaseOwner ?? null,
                    // The holder-side discriminator belongs on the breach and not only on the
                    // maintenance block: a null `leaseHolder` is unreadable without it, and the two
                    // halves of one question are useless on separate objects.
                    leaseStatus     : leaseStatus ?? null
                });
            }
        }
    }

    const posture = !enabled
        ? 'disabled'
        : breaches.length > 0
            ? 'degraded'
            : unreadable.length > 0
                ? 'unknown'
                : 'healthy';

    return {
        posture,
        degraded       : posture === 'degraded',
        breaches,
        waiterCount    : waiters.length,
        leaseStatus,
        unreadableCount: unreadable.length,
        degradeAfterMs,
        leaseHolder
    };
}

/**
 * @summary Names the tasks whose failures span more than the bound, with no better end since the last one.
 *
 * The start of a failure streak is not enough: a skipped run and a service that came up both leave an
 * old streak open. A single failure spans nothing, so it never counts, however long ago it was.
 *
 * @param {Object} options
 * @param {Object<String,Object>} options.taskStates `TaskStateService#getState()`.
 * @param {Number} options.degradeAfterMs The starvation bound; `<= 0` (or non-finite) names nothing.
 * @returns {{taskName: String, failingSince: String, lastErrorAt: String}[]}
 */
export function findFailingTasks({taskStates, degradeAfterMs}) {
    const failing = [];

    if (degradeAfterMs > 0) {
        for (const [taskName, state] of Object.entries(taskStates)) {
            const failingSince = state.failureStreakStartedAt,
                  lastErrorAt  = state.lastErrorAt,
                  endedBetter  = state.lastCompletionAt > lastErrorAt || state.lastSuccessAt > lastErrorAt;

            if (Date.parse(lastErrorAt) - Date.parse(failingSince) > degradeAfterMs && !endedBetter) {
                failing.push({taskName, failingSince, lastErrorAt});
            }
        }
    }

    return failing;
}

/**
 * @summary Cadence due-trigger projection. Returns a trigger descriptor when the configured check
 * interval has elapsed since `lastRunAt`; null otherwise. Pure — no I/O (the ledger read happens in
 * the execute branch, never here), mirroring the sibling watchdog projections.
 *
 * @param {Object} options
 * @param {Object} [options.state] Current task state for this lane (`{lastRunAt}`).
 * @param {Number} options.now Current epoch milliseconds.
 * @param {Number} options.heavyMaintenanceStarvationWatchdogCheckMs Check cadence; `<= 0` disables the lane.
 * @returns {Object|null} A watchdog task trigger or null when no check is due.
 */
export function getDueTask({state, now, heavyMaintenanceStarvationWatchdogCheckMs}) {
    const lastRunAt = state?.lastRunAt ?? 0;

    if (heavyMaintenanceStarvationWatchdogCheckMs > 0 && now - lastRunAt >= heavyMaintenanceStarvationWatchdogCheckMs) {
        return {
            taskName: 'heavy-maintenance-starvation-watchdog',
            source  : 'periodic-health-check',
            reason  : `periodic-health-check:${heavyMaintenanceStarvationWatchdogCheckMs}`
        };
    }

    return null;
}

/**
 * @summary Is the starvation verdict readable on every poll, or only just after each stamp?
 * A receipt is restamped once per watchdog run and consumed only while inside `staleAfterMs`, so a
 * window shorter than the cadence leaves a gap in which a continuously starved plane reports
 * healthy — the detector fires, and almost nobody sees it. That is the unspannable-geometry class
 * `describeMemoryWindowReachability` refuses for the memory window, arriving through a second door:
 * a bound sized against the wrong producer rather than a window nothing can span.
 *
 * Shipped once as 600,000ms restamped against a 120,000ms window — readable ~20% of the time, with
 * green CI throughout.
 *
 * Disabled lanes are reachable by definition: `checkMs <= 0` stops the producer, and a verdict that
 * is never stamped cannot go unread. A disabled detector is a loud, deliberate state; a live one
 * nobody can observe is the quiet failure this refuses.
 * @param {Object} options
 * @param {Number} options.checkMs Producer cadence — `intervals.heavyMaintenanceStarvationWatchdogCheckMs`.
 * @param {Number} options.staleAfterMs Consumer window — `heavyMaintenanceLease.starvationReceiptStaleAfterMs`.
 * @returns {{reachable: Boolean, checkMs: Number, staleAfterMs: Number, unreadableMs: Number}}
 *   `unreadableMs` is the gap per cycle in which a stamped verdict is already stale.
 */
export function describeStarvationReceiptReachability({checkMs, staleAfterMs}) {
    const finite = [checkMs, staleAfterMs].every(Number.isFinite);

    if (!finite) {
        return {reachable: false, checkMs, staleAfterMs, unreadableMs: NaN};
    }

    if (checkMs <= 0) {
        return {reachable: true, checkMs, staleAfterMs, unreadableMs: 0};
    }

    // A window equal to the cadence is the floor, not a safe setting — it leaves zero tolerance for
    // a late run. Equality passes; the config default buys a second cadence of slack on purpose.
    return {
        reachable   : staleAfterMs >= checkMs,
        checkMs,
        staleAfterMs,
        unreadableMs: Math.max(0, checkMs - staleAfterMs)
    };
}

/**
 * @summary Reads the current lease holder's LAST FINISHED cycle for the yield facts its task recorded.
 *
 * The receipt can say who holds the lease and who waits; it could not say why the holder keeps or
 * releases it — `tenant-repo-sync` records `leaseYielded` and `observedYieldCause` on every cycle,
 * and nothing carried them to the observation surface, so the re-acquisition failure had to be
 * inferred from two samples. This reads them off the holder's persisted task state.
 *
 * Two clocks, again: the holder is a CHECK-time fact, the yield facts belong to that task's last
 * finished cycle. `cycleAt` is the writer's `lastCompletionAt` — stamped in the same terminal mark
 * that persists `lastCompletion`, whichever disposition — so the two can never describe different
 * cycles; it may still predate the current hold, and the reader compares it with `checkedAt` before
 * treating the cause as current. Every field is present and `null` when the holder records nothing
 * (a record persisted before the stamp existed carries its facts with a null `cycleAt`), so a
 * consumer never has to distinguish "absent" from "not observed".
 * A lease owner is stamped `<taskName>` or `<taskName>:<mode>`; the task name is the first segment.
 *
 * @param {Object} options
 * @param {String|null} options.leaseHolder Owner of the currently active lease, or null.
 * @param {Function} options.readTaskState `taskName => state|undefined` over the durable task-state store.
 * @returns {{taskName: (String|null), leaseYielded: (Boolean|null), observedYieldCause: (String|null), cycleAt: (String|null)}}
 */
export function describeHolderYield({leaseHolder, readTaskState} = {}) {
    const
        taskName   = typeof leaseHolder === 'string' && leaseHolder.trim() ? leaseHolder.split(':')[0] : null,
        state      = taskName && typeof readTaskState === 'function' ? readTaskState(taskName) : null,
        completion = state?.lastCompletion,
        cycleMs    = typeof state?.lastCompletionAt === 'string' ? Date.parse(state.lastCompletionAt) : NaN;

    return {
        taskName,
        leaseYielded      : typeof completion?.leaseYielded === 'boolean' ? completion.leaseYielded : null,
        observedYieldCause: typeof completion?.observedYieldCause === 'string' && completion.observedYieldCause ? completion.observedYieldCause : null,
        cycleAt           : Number.isFinite(cycleMs) ? new Date(cycleMs).toISOString() : null
    };
}
