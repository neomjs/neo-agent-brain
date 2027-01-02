import path     from 'node:path';
import AiConfig from '../../../config.mjs';
import Base     from 'neo.mjs/src/core/Base.mjs';
import {
    computeCostDelta,
    detectAcpLimitSignal,
    ensureUsageDir,
    formatUsageDisplay,
    loadDailyLedger,
    mergeDailyCost,
    mergeDailyTokens,
    normalizeContextUpdate,
    normalizeCostUpdate,
    normalizeTurnTokens,
    NOT_REPORTED,
    readSeatUsage,
    recordTurnInLedger,
    toIsoTimestamp
} from './usageStore.mjs';

/**
 * @summary Tracks live context fill, session spend, turns, limit throttling, and per-day usage lines
 * for one ACP seat without inventing a second store of capacity numbers.
 *
 * Listens to a {@link Neo.ai.services.fleet.acp.Seat}'s `update`, `turnStart`, and `turnEnd` events:
 * - keeps live context (`used`, `size`, `percentUsed`), cumulative session cost, and turn history;
 * - writes context and `seat-quota` limit observations into `TurnPresenceService` via the injected
 *   {@link #recordPresence} writer with `source: 'acp'` so `capacityThrottleState` and the roster
 *   project ACP seats identically to Claude seats;
 * - persists one durable line per seat and UTC day via {@link module:ai/services/fleet/acp/usageStore}
 *   so restarts never count a turn twice, sessions crossing midnight split cleanly by turns, and cost
 *   drops or currency switches never produce a negative day.
 *
 * Events: `usage` `{seat, snapshot}` whenever live context, cost, limit, or turn totals change.
 * @class Neo.ai.services.fleet.acp.Usage
 * @extends Neo.core.Base
 */
class Usage extends Base {
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.Usage'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.Usage',
        /**
         * Seat identifier used for daily ledger rows and default folder resolution.
         * @member {String|null} agentId=null
         */
        agentId: null,
        /**
         * Optional explicit directory for this seat's daily usage ledger. When null and {@link #persist}
         * is true, resolved at the use site from `AiConfig.fleet.agentsRoot` and {@link #agentId}.
         * @member {String|null} dir=null
         */
        dir: null,
        /**
         * Optional clock override `() => Date|Number|String` for deterministic testing.
         * @member {Function|null} now=null
         */
        now: null,
        /**
         * Whether to persist per-day usage lines to disk. Automatically disabled when neither
         * {@link #dir} nor {@link #agentId} is configured.
         * @member {Boolean} persist=true
         */
        persist: true,
        /**
         * Optional presence writer `(payload) => Promise|Object` mirroring `TurnPresenceService#recordTurnPresence`.
         * Receives `{action: 'capacity', capacity: {observedAt, source: 'acp', ...}, now}` and recovery
         * `{action: 'terminal', terminalState: 'completed', source: 'acp', now}` calls.
         * @member {Function|null} recordPresence=null
         */
        recordPresence: null,
        /**
         * The ACP seat this tracker observes.
         * @member {Neo.ai.services.fleet.acp.Seat|null} seat=null
         */
        seat: null,
        /**
         * Optional IANA timezone used when parsing provider reset suffixes lacking an explicit zone.
         * @member {String|null} timeZone=null
         */
        timeZone: null,
        /**
         * Reactive snapshot of the seat's latest observed context, session cost, limit state, turns,
         * and honest display strings (`'not reported'` where absent).
         * @member {Object|null} usageSnapshot_=null
         * @reactive
         */
        usageSnapshot_: null
    }

    /**
     * Active turn state between `turnStart` and `turnEnd`, `null` while idle.
     * @member {Object|null} activeTurn=null
     * @protected
     */
    activeTurn = null
    /**
     * Most recent observed context window fill `{used, size, percentUsed, observedAt}`, or `null`.
     * @member {Object|null} context=null
     */
    context = null
    /**
     * Active throttle/limit observation `{limited, reason, resetsAt, observedAt}` if the last turn
     * hit `max_tokens` or a limit error, cleared after a subsequent clean completed turn.
     * @member {Object|null} limitState=null
     */
    limitState = null
    /**
     * Accumulated cost deltas observed during the currently running turn, flushed into the turn's
     * completion day on `turnEnd` so sessions crossing midnight attribute each turn's spend accurately.
     * @member {Array<{amount: Number, currency: String}>} pendingTurnCostDeltas=[]
     * @protected
     */
    pendingTurnCostDeltas = []
    /**
     * Most recent cumulative cost reported by the active session `{amount, currency}`, or `null`.
     * @member {Object|null} sessionCost=null
     */
    sessionCost = null
    /**
     * Per-session cumulative cost watermarks keyed by `sessionId -> {currency: amount}` so falling
     * costs or currency switches never produce a negative day.
     * @member {Map<String, Object<String, Number>>} sessionCostWatermarks
     * @protected
     */
    sessionCostWatermarks = new Map()
    /**
     * Running totals observed in memory across this instance's lifetime.
     * @member {Object|null} sessionTokens=null
     * @protected
     */
    sessionTokens = null
    /**
     * Total cumulative cost across currencies observed by this instance.
     * @member {Object<String, Number>|null} totalCost=null
     * @protected
     */
    totalCost = null
    /**
     * Completed turn records `{turnId, sessionId, startedAt, endedAt, durationMs, stopReason, tokens, cost}`
     * retained in memory for inspection.
     * @member {Object[]} turns=[]
     */
    turns = []

    /**
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);

        let me     = this,
            {seat} = me;

        if (me.canPersist()) {
            const dir  = ensureUsageDir(me.getDir()),
                  rows = [...loadDailyLedger(dir).values()].sort((a, b) => a.date.localeCompare(b.date));

            for (const row of rows) {
                if (row.context) me.context = row.context;
                if (row.tokens)  me.sessionTokens = mergeDailyTokens(me.sessionTokens, row.tokens);

                if (row.cost) {
                    for (const [currency, amount] of Object.entries(row.cost)) {
                        me.totalCost = mergeDailyCost(me.totalCost, {amount, currency})
                    }
                }

                if (row.sessionCostWatermarks) {
                    for (const [sid, map] of Object.entries(row.sessionCostWatermarks)) {
                        me.sessionCostWatermarks.set(sid, {...map})
                    }
                }
            }
        }

        if (seat) {
            seat.on({
                scope    : me,
                turnEnd  : me.onTurnEnd,
                turnStart: me.onTurnStart,
                update   : me.onUpdate
            })
        }

        me.refreshSnapshot()
    }

    /**
     * @summary Reports whether durable per-day persistence is active for this instance.
     * @returns {Boolean}
     * @protected
     */
    canPersist() {
        return Boolean(this.persist && (this.dir || this.agentId))
    }

    /**
     * @summary Current clock timestamp in UTC ISO format.
     * @param {String|Date|Number|null} [override=null]
     * @returns {String}
     * @protected
     */
    currentIso(override = null) {
        if (override != null) return toIsoTimestamp(override);

        return toIsoTimestamp(typeof this.now === 'function' ? this.now() : new Date())
    }

    /**
     * @summary Detaches listeners from {@link #seat} and destroys this tracker.
     * @param {...*} args
     */
    destroy(...args) {
        let me     = this,
            {seat} = me;

        if (seat && !seat.isDestroyed) {
            seat.un({
                scope    : me,
                turnEnd  : me.onTurnEnd,
                turnStart: me.onTurnStart,
                update   : me.onUpdate
            })
        }

        super.destroy(...args)
    }

    /**
     * @summary Emits a presence/capacity update through {@link #recordPresence} when wired, swallowing
     * transport errors so telemetry never breaks a live agent turn.
     * @param {Object} payload
     * @protected
     */
    emitPresence(payload) {
        if (typeof this.recordPresence !== 'function') return;

        try {
            const result = this.recordPresence(payload);

            if (result && typeof result.catch === 'function') {
                result.catch(() => {})
            }
        } catch {
            // Presence is advisory; never crash a seat turn.
        }
    }

    /**
     * @summary Resolves this seat's usage directory on disk.
     * @returns {String}
     */
    getDir() {
        if (this.dir) return this.dir;

        if (!this.agentId) {
            throw new Error('Usage requires either dir or agentId')
        }

        return path.resolve(AiConfig.fleet.agentsRoot, this.agentId, 'usage')
    }

    /**
     * @summary Returns the current in-memory usage snapshot with honest `'not reported'` labels for
     * any metric the agent has not reported.
     * @returns {Object}
     */
    getSnapshot() {
        let me = this;

        return {
            agentId    : me.agentId,
            context    : me.context ? {...me.context} : null,
            cost       : me.totalCost ? {...me.totalCost} : null,
            limit      : me.limitState ? {...me.limitState} : null,
            sessionCost: me.sessionCost ? {...me.sessionCost} : null,
            status     : formatUsageDisplay({
                context: me.context,
                cost   : me.totalCost,
                tokens : me.sessionTokens
            }),
            tokens: me.sessionTokens ? {...me.sessionTokens} : null,
            turns : me.turns.map(turn => ({...turn}))
        }
    }

    /**
     * @summary Applies one `usage_update` or end-of-turn usage payload to live context and session cost
     * watermarks, returning any non-negative cost delta produced.
     * @param {Object}      payload
     * @param {String|null} sessionId
     * @param {String}      observedAt
     * @returns {{contextChanged: Boolean, costDelta: Object|null}}
     * @protected
     */
    ingestUsagePayload(payload, sessionId, observedAt) {
        let me             = this,
            contextChanged = false,
            costDelta      = null;

        if (!payload || typeof payload !== 'object') {
            return {contextChanged, costDelta}
        }

        const nextContext = normalizeContextUpdate(payload, me.context, observedAt);

        if (nextContext) {
            me.context     = nextContext;
            contextChanged = true
        }

        const nextCost = normalizeCostUpdate(payload.cost);

        if (nextCost) {
            const key = sessionId || '__default__';

            let watermarks = me.sessionCostWatermarks.get(key);

            if (!watermarks) {
                watermarks = {};
                me.sessionCostWatermarks.set(key, watermarks)
            }

            costDelta      = computeCostDelta(watermarks, nextCost);
            me.sessionCost = nextCost;
            me.totalCost   = mergeDailyCost(me.totalCost, costDelta)
        }

        return {contextChanged, costDelta}
    }

    /**
     * @summary Handles `Seat#turnEnd`: captures end-of-turn usage, detects `max_tokens` or limit
     * errors to update `TurnPresenceService` throttle state, and records the turn into the UTC day
     * ledger without double-counting across restarts.
     * @param {Object} [data={}]
     * @protected
     */
    onTurnEnd({endedAt = null, error = null, errorData = null, sessionId = null, startedAt = null, stopReason = null, turnId = null, usage = null} = {}) {
        let me = this;

        const
            endIso       = me.currentIso(endedAt),
            startIso     = startedAt ? toIsoTimestamp(startedAt) : (me.activeTurn?.startedAt ?? endIso),
            resolvedId   = turnId ?? me.activeTurn?.turnId ?? `${sessionId ?? 'session'}:${startIso}`,
            resolvedSess = sessionId ?? me.activeTurn?.sessionId ?? null,
            durationMs   = Math.max(0, Date.parse(endIso) - Date.parse(startIso)),
            costDeltas   = [...me.pendingTurnCostDeltas];

        me.activeTurn            = null;
        me.pendingTurnCostDeltas = [];

        const {contextChanged, costDelta} = me.ingestUsagePayload(usage, resolvedSess, endIso);

        if (costDelta) {
            costDeltas.push(costDelta)
        }

        const tokens = normalizeTurnTokens(usage);

        if (tokens) {
            me.sessionTokens = mergeDailyTokens(me.sessionTokens, tokens)
        }

        const limitSignal = detectAcpLimitSignal({
            error,
            errorData,
            observedAt: endIso,
            stopReason,
            timeZone  : me.timeZone
        });

        if (limitSignal) {
            me.limitState = {
                limited   : true,
                observedAt: endIso,
                reason    : limitSignal.reason,
                resetsAt  : limitSignal.resetsAt
            };

            const capacity = {
                ...limitSignal.capacity,
                ...(me.context ? {context: {percentUsed: me.context.percentUsed, size: me.context.size, used: me.context.used}} : {})
            };

            me.emitPresence({action: 'capacity', capacity, now: endIso});
            me.emitPresence({
                action       : 'terminal',
                now          : endIso,
                source       : 'acp',
                terminalState: 'aborted',
                turnId       : resolvedId
            })
        } else {
            const
                cleanCompletion = !error && stopReason !== 'cancelled' && stopReason !== 'interrupted' && stopReason !== 'max_tokens',
                contextCapacity = contextChanged && me.context
                    ? {
                        context   : {percentUsed: me.context.percentUsed, size: me.context.size, used: me.context.used},
                        observedAt: endIso,
                        source    : 'acp',
                        windows   : []
                    }
                    : null;

            if (cleanCompletion) {
                me.limitState = null;
                me.emitPresence({
                    action       : 'terminal',
                    ...(contextCapacity ? {capacity: contextCapacity} : {}),
                    now          : endIso,
                    source       : 'acp',
                    terminalState: 'completed',
                    turnId       : resolvedId
                })
            } else {
                me.emitPresence({
                    action       : 'terminal',
                    ...(contextCapacity ? {capacity: contextCapacity} : {}),
                    now          : endIso,
                    source       : 'acp',
                    terminalState: 'aborted',
                    turnId       : resolvedId
                })
            }
        }

        let turnCost = null;

        for (const delta of costDeltas) {
            turnCost = mergeDailyCost(turnCost, delta)
        }

        let deduped = false;

        if (me.canPersist()) {
            const persisted = recordTurnInLedger({
                agentId              : me.agentId,
                context              : me.context,
                costDeltas,
                dir                  : me.getDir(),
                durationMs,
                endedAt              : endIso,
                sessionCostWatermarks: Object.fromEntries([...me.sessionCostWatermarks.entries()].map(([sid, map]) => [sid, {...map}])),
                tokens,
                turnId               : resolvedId
            });

            deduped = persisted.deduped
        }

        if (!deduped) {
            me.turns.push({
                cost      : turnCost,
                durationMs,
                endedAt   : endIso,
                sessionId : resolvedSess,
                startedAt : startIso,
                stopReason: stopReason ?? 'end_turn',
                tokens,
                turnId    : resolvedId
            })
        }

        me.refreshSnapshot()
    }

    /**
     * @summary Handles `Seat#turnStart`: opens the active turn clock and resets per-turn cost buffer.
     * @param {Object} [data={}]
     * @protected
     */
    onTurnStart({sessionId = null, startedAt = null, turnId = null} = {}) {
        let me = this;

        const
            iso        = me.currentIso(startedAt),
            resolvedId = turnId ?? `${sessionId ?? 'session'}:${iso}`;

        me.pendingTurnCostDeltas = [];
        me.activeTurn            = {
            sessionId,
            startedAt: iso,
            turnId   : resolvedId
        };

        me.emitPresence({
            action: 'start',
            now   : iso,
            source: 'acp',
            turnId: resolvedId
        })
    }

    /**
     * @summary Handles live `session/update` notifications from the seat, tracking `usage_update`
     * frames (skipping replayed history frames from `session/load`).
     * @param {Object} [data={}]
     * @protected
     */
    onUpdate({replay = false, sessionId = null, update = null} = {}) {
        let me = this;

        if (replay || !update || update.sessionUpdate !== 'usage_update') return;

        const
            observedAt                  = me.currentIso(),
            {contextChanged, costDelta} = me.ingestUsagePayload(update, sessionId, observedAt);

        if (costDelta && costDelta.amount > 0) {
            me.pendingTurnCostDeltas.push(costDelta)
        }

        if (contextChanged && me.context) {
            me.emitPresence({
                action  : 'capacity',
                capacity: {
                    context: {percentUsed: me.context.percentUsed, size: me.context.size, used: me.context.used},
                    observedAt,
                    source : 'acp',
                    windows: []
                },
                now: observedAt
            })
        }

        if (contextChanged || costDelta) {
            me.refreshSnapshot()
        }
    }

    /**
     * @summary Reads this seat's persisted daily usage lines.
     * @param {Object} [params={}]
     * @returns {Object}
     */
    read(params = {}) {
        return readSeatUsage({
            agentId: this.agentId,
            dir    : this.canPersist() ? this.getDir() : null,
            ...params
        })
    }

    /**
     * @summary Updates reactive {@link #usageSnapshot} and notifies listeners.
     * @protected
     */
    refreshSnapshot() {
        let me       = this,
            snapshot = me.getSnapshot();

        me.usageSnapshot = snapshot;
        me.isDestroyed || me.fire('usage', {seat: me.seat, snapshot})
    }
}

export {NOT_REPORTED};
export default Neo.setupClass(Usage);
