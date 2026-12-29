import crypto                                   from 'crypto';
import Base                                     from 'neo.mjs/src/core/Base.mjs';
import GraphService                             from './GraphService.mjs';
import aiConfig                                 from '../../mcp/server/memory-core/config.mjs';
import RequestContextService, {normalizeUserId} from '../../mcp/server/shared/services/RequestContextService.mjs';
import {writerStamp}                            from '../../daemons/wake/sunsetReceipt.mjs';

/**
 * @summary Graph-backed active-turn presence writer for agent liveness beacons.
 *
 * Records an `AGENT_TURN_PRESENCE` interval for a seat's active turn: a trusted harness turn began,
 * may refresh progress, and eventually expires or terminalizes. The earlier `HARNESS_PRESENCE`
 * wake-routing overlay is retired, leaving this service as the live graph presence surface. `who_is_online` reads `add_memory` recency first and a fresh interval as its mid-turn
 * rescue ({@link TurnPresenceService#getFreshTurnPresence}); both reads are roster-scoped.
 *
 * @class Neo.ai.services.memory-core.TurnPresenceService
 * @extends Neo.core.Base
 * @singleton
 */
class TurnPresenceService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.memory-core.TurnPresenceService'
         * @protected
         */
        className: 'Neo.ai.services.memory-core.TurnPresenceService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @member {String[]} validActions
     * @protected
     */
    validActions = ['start', 'progress', 'terminal', 'capacity']

    /**
     * @member {String[]} validTerminalStates
     * @protected
     */
    validTerminalStates = ['completed', 'blocked', 'aborted', 'stale']

    /**
     * The plan windows a capacity reading may carry: the rolling 5-hour window, the weekly all-models
     * window, and a weekly window that caps one model (it then names that model).
     * @member {String[]} capacityWindowKinds
     * @protected
     */
    capacityWindowKinds = ['five-hour', 'weekly', 'weekly-model', 'seat-quota']

    /**
     * Shape of a capacity reading's `poolKey`: an opaque lowercase hex hash. Matching the shape is what
     * keeps a raw account key off the plane: a UUID carries hyphens, so it cannot pass as a pool key.
     * @member {RegExp} capacityPoolKeyPattern
     * @protected
     */
    capacityPoolKeyPattern = /^[0-9a-f]{16,64}$/

    /**
     * Records a turn-presence event for the request-bound AgentIdentity.
     *
     * The caller may provide `turnId` on progress/terminal updates. When it is omitted, the newest
     * active turn for the bound identity is used. This lets completed-turn signals such as
     * `add_memory` close the interval without inheriting `add_memory` as the liveness primary — and
     * it is what allows a harness hook to emit progress at all: a hook that reaches this service over
     * MCP holds no turn id of its own, and the server is the only party that can answer which turn is
     * the caller's. Requiring the id from a client that cannot know it forces the client to open the
     * store directly, which is precisely the bypass this surface exists to remove.
     *
     * A `progress` or `terminal` event with no open interval is a **no-op, not an error**: the turn it
     * would refresh has already expired or closed, and refusing the call would turn an ordinary race
     * into a failed write. A named turn that closed stays closed, so the tool calls after `add_memory`
     * never re-open it; past its TTL its own progress still joins it, since a long tool call is the turn.
     *
     * @param {Object} options
     * @param {'start'|'progress'|'terminal'|'capacity'} [options.action='start'] Event kind. Capacity-only observations never change a turn interval.
     * @param {String} [options.turnId] Stable active-turn identifier. Optional throughout: `start`
     * mints one, `progress` and `terminal` resolve the newest active interval when it is omitted.
     * @param {'completed'|'blocked'|'aborted'|'stale'} [options.terminalState] Terminal state.
     * @param {String} [options.source] Harness/source emitting the event.
     * @param {String} [options.note] Optional bounded diagnostic note.
     * @param {String} [options.writerKey] Opaque seat-session writer key stored on the interval, never echoed in tool output.
     * @param {String|null} [options.closedBy=null] The memory whose save closes the interval, set by `add_memory` alone. It joins
     * the two by identity, however long the store took between them, and belongs to that one close: the next event clears it.
     * @param {Object} [options.capacity] The seat's plan-capacity reading, stored apart from the turn
     * interval ({@link TurnPresenceService#getCapacity}): it lands even when the event itself is a
     * no-op, and a malformed reading refuses the whole call before anything is written.
     * @param {String|Date|Number} [options.now=new Date()] Clock override for tests.
     * @returns {Object} Persisted turn-presence payload.
     */
    recordTurnPresence({
        action = 'start',
        turnId,
        terminalState = 'completed',
        source = 'mcp-client',
        note,
        writerKey,
        closedBy = null,
        capacity,
        now = new Date()
    } = {}) {
        GraphService.requireDb('TurnPresenceService.recordTurnPresence');

        const agentIdentity = RequestContextService.getAgentIdentityNodeId();
        if (!agentIdentity) {
            throw new Error('Cannot record turn presence: no agent identity context bound.');
        }

        if (!this.validActions.includes(action)) {
            throw new Error(`Invalid turn presence action '${action}'. Must be one of: ${this.validActions.join(', ')}.`);
        }

        if (action === 'terminal' && !this.validTerminalStates.includes(terminalState)) {
            throw new Error(`Invalid terminalState '${terminalState}'. Must be one of: ${this.validTerminalStates.join(', ')}.`);
        }

        const nowDate = this._coerceDate(now),
              nowIso  = nowDate.toISOString(),
              freshMs = aiConfig.turnPresence.freshMs,
              ttlMs   = aiConfig.turnPresence.ttlMs;

        if (!Number.isFinite(freshMs) || freshMs <= 0) {
            throw new Error(`turnPresence.freshMs must be a positive finite number, got ${freshMs}`);
        }
        if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
            throw new Error(`turnPresence.ttlMs must be a positive finite number, got ${ttlMs}`);
        }

        // Validated before any write, stored before the no-op exit: a reading describes the seat's plan,
        // not this turn, so a progress or terminal event that finds no open interval still delivers it.
        if (action === 'capacity' && capacity == null) {
            throw new Error('A capacity-only event requires a capacity reading.');
        }
        if (capacity !== undefined && capacity !== null) {
            this._writeCapacity(agentIdentity, this._normalizeCapacity(capacity, nowDate), nowDate);
        }
        if (action === 'capacity') {
            return {status: 'recorded', action, agentIdentity, id: this._buildCapacityId(agentIdentity)};
        }

        // `start` mints an interval; everything else joins an open one, the named turn or the newest. No
        // turn, or a named one that closed, is the no-op path below, not a failure — see the contract note.
        const targetTurnId = turnId || (action === 'start'
                  ? crypto.randomUUID()
                  : this._findNewestActiveTurn(agentIdentity, nowDate)?.turnId),
              nodeId       = targetTurnId && this._buildTurnPresenceId(agentIdentity, targetTurnId),
              current      = (nodeId && this._getTurnPresenceProperties(nodeId)) || {};

        // A successful memory write is a real turn-end signal even on a beaconless
        // deployment. A closed or missing named interval from a separate session is
        // not a new successful turn. The recovery only retires seat-local quota
        // evidence, not measured pool percentages or the operator's sleep record.
        if (action === 'terminal' && terminalState === 'completed' &&
            (source === 'add_memory' || source === 'acp' || targetTurnId && current.status === 'active')) {
            this._recoverSeatQuota(agentIdentity, nowDate);
        }

        if (!targetTurnId || (action !== 'start' && current.status === 'terminal')) {
            return {
                status: 'noop',
                reason: 'no-active-turn',
                action,
                agentIdentity
            };
        }

        const startedAt  = current.startedAt || nowIso,
              properties = {
                  ...current,
                  agentIdentity,
                  turnId        : targetTurnId,
                  startedAt,
                  lastProgressAt: nowIso,
                  freshUntil    : new Date(nowDate.getTime() + freshMs).toISOString(),
                  expiresAt     : new Date(nowDate.getTime() + ttlMs).toISOString(),
                  terminalState : action === 'terminal' ? terminalState : null,
                  status        : action === 'terminal' ? 'terminal' : 'active',
                  source,
                  note          : typeof note === 'string' ? note.slice(0, aiConfig.turnPresence.noteMaxChars) : null,
                  updatedAt     : nowIso,
                  userId        : normalizeUserId(agentIdentity),   // canonical isolation key (no @-form); agentIdentity above stays the @-form label
                  sharedEntity  : false,
                  closedBy,   // `null` on any other event: the store merges properties, and a turn that starts again is no longer closed
                  ...writerStamp({writerKey})
              };

        GraphService.upsertNode({
            id         : nodeId,
            type       : 'AGENT_TURN_PRESENCE',
            name       : `TurnPresence ${agentIdentity}`,
            description: 'Bounded active-turn liveness interval emitted by a trusted harness hook.',
            properties
        });

        const response = {
            ...properties,
            status: 'recorded',
            action,
            id    : nodeId
        };

        // `terminalState` is meaningful only on a `terminal` close. The declared output schema's enum
        // carries no null member (the MCP structured-content validator does not honor OpenAPI
        // `nullable: true`), so returning a non-terminal `terminalState: null` fails client-side
        // validation — every `start` / `progress` call would error. Omit it off the terminal path.
        if (action !== 'terminal') {
            delete response.terminalState;
        }
        delete response.writerKey;
        delete response.closedBy;

        return response;
    }

    /**
     * @summary Public liveness read — the newest fresh active turn-presence beacon for an agent, or null.
     *
     * The LOCAL-ONLY corroboration primitive for `who_is_online`: where a turn-presence beacon is wired,
     * a fresh one rescues a mid-turn agent whose last `add_memory` write has aged past the recency
     * window — the consolidate-then-save gate lands the memory only at the turn boundary, so a long
     * mid-turn agent can read `add_memory`-stale yet be live. Returns `null` when no beacon exists, so a
     * beaconless deployment's memory-recency verdict is never gated on a signal it cannot emit.
     * The projection comes from the finder's own row: a beacon is private to its writer, so an
     * owner-scoped read would show every reader but the owner nothing; its `note` never crosses.
     *
     * The beacon HORIZONS (`freshUntil` / `expiresAt`) are vouched verbatim alongside the derived
     * boolean: `fresh` answers "is it fresh NOW" for this service's own clock, while a banded
     * consumer (the roster's `active-turn / fresh / recent / dark` vocabulary) needs the horizons
     * themselves to grade recency without minting a second clock authority. A legacy beacon row
     * written before the horizons existed vouches `null` for the absent field — never a fabricated
     * timestamp. `who_is_online`'s verbose rows carry this projection verbatim as
     * `signals.turnPresence`, so the vouching reaches the plane's wire without a projection change.
     *
     * @param {String} agentIdentity AgentIdentity node id.
     * @param {String|Date|Number} [now=new Date()] Clock source.
     * @returns {{turnId: String, startedAt: String, lastProgressAt: String, fresh: Boolean, freshUntil: String|null, expiresAt: String|null}|null}
     */
    getFreshTurnPresence(agentIdentity, now = new Date()) {
        if (!agentIdentity) return null;

        const nowDate = this._coerceDate(now),
              props   = this._findNewestActiveTurn(agentIdentity, nowDate);
        if (!props) return null;

        const fresh = !!props.freshUntil && this._coerceDate(props.freshUntil).getTime() > nowDate.getTime();

        return {
            turnId        : props.turnId,
            startedAt     : props.startedAt,
            lastProgressAt: props.lastProgressAt,
            fresh,
            freshUntil    : props.freshUntil ?? null,
            expiresAt     : props.expiresAt  ?? null
        };
    }

    /**
     * @summary Public capacity read — a seat's newest plan-capacity reading, graded for freshness.
     *
     * One node per seat holds the newest value of each window the seat has reported, each with the
     * instant it was observed. The whole reading is `stale` once its newest observation is older than
     * `turnPresence.capacityStaleMs`, and each window carries its own `stale` flag, because a window the
     * seat reported once (a model window from its usage tool) ages while hook samples keep the rest
     * fresh. Each window keeps its source. For older records only an exactly matching reading time
     * can supply a missing source. A later context report cannot speak for an earlier window.
     * Like {@link #getFreshTurnPresence}, the node is private to its writer and the roster
     * serves every reader.
     *
     * @param {String} agentIdentity AgentIdentity node id.
     * @param {String|Date|Number} [now=new Date()] Clock source.
     * @returns {{state: 'observed'|'stale'|'unobserved', observedAt?: String, source?: String, model?: String|null, poolKey?: String|null, windows?: Object[]}}
     */
    getCapacity(agentIdentity, now = new Date()) {
        const props = agentIdentity ? this._findCapacity(agentIdentity) : null;
        if (!props?.windows?.length && !props?.context) return {state: 'unobserved'};

        const nowMs   = this._coerceDate(now).getTime(),
              staleMs = aiConfig.turnPresence.capacityStaleMs,
              isStale = observedAt => nowMs - Date.parse(observedAt) > staleMs,
              // A hard rejection with an explicit future boundary is a bounded
              // hold, not a sampled percentage that needs refreshing every six
              // hours. Unknown end times still age under the ordinary policy.
              windows = (props.windows ?? []).filter(window =>
                  window.kind !== 'seat-quota' || !window.resetsAt || Date.parse(window.resetsAt) > nowMs
              ).map(window => ({
                  ...window,
                  source: window.source ?? (window.observedAt === props.observedAt ? props.source : null),
                  stale : !(window.kind === 'seat-quota' && window.resetsAt && Date.parse(window.resetsAt) > nowMs) &&
                      isStale(window.observedAt)
              })),
              context = props.context
                  ? {...props.context, stale: isStale(props.context.observedAt ?? props.observedAt)}
                  : null;

        if (!windows.length && !context) return {state: 'unobserved'};
        const observed = windows.some(window => !window.stale) || Boolean(context && !context.stale);
        return {
            state     : observed ? 'observed' : 'stale',
            observedAt: props.observedAt,
            source    : props.source,
            model     : props.model   ?? null,
            poolKey   : props.poolKey ?? null,
            ...(context ? {context} : {}),
            ...(props.quotaRecoveredAt ? {quotaRecoveredAt: props.quotaRecoveredAt} : {}),
            windows
        };
    }

    /**
     * @summary Builds the graph node id holding one seat's capacity reading.
     * @param {String} agentIdentity AgentIdentity node id.
     * @returns {String}
     * @protected
     */
    _buildCapacityId(agentIdentity) {
        return `SEAT_CAPACITY:${agentIdentity}`;
    }

    /**
     * @summary Validates one capacity reading into its stored shape, refusing a malformed one by name.
     *
     * A refusal beats a drop: a discarded reading would read as `unobserved`, which hides a broken
     * producer behind an honest-looking state. Percentages above 100 clamp to 100, the exhausted value.
     *
     * @param {Object} capacity The reading the seat sent.
     * @param {Date} nowDate The call's clock, used when the reading names no `observedAt`.
     * @returns {{observedAt: String, source: String, model: String|null, poolKey: String|null, windows: Object[]}}
     * @protected
     */
    _normalizeCapacity(capacity, nowDate) {
        if (typeof capacity !== 'object' || Array.isArray(capacity)) {
            throw new Error('Invalid capacity: must be an object.');
        }

        const {context: rawContext, model, poolKey = null, source: rawSource = 'unknown', windows: rawWindows} = capacity,
              source     = String(rawSource).slice(0, 64),
              observedAt = this._coerceDate(capacity.observedAt ?? nowDate).toISOString();

        if (poolKey !== null && !this.capacityPoolKeyPattern.test(String(poolKey))) {
            throw new Error('Invalid capacity.poolKey: must be an opaque lowercase hex hash of 16 to 64 characters, never a raw account key.');
        }

        let context = null;

        if (rawContext !== undefined && rawContext !== null) {
            if (typeof rawContext !== 'object' || Array.isArray(rawContext)) {
                throw new Error('Invalid capacity.context: must be an object with used and size.');
            }

            const used = Number(rawContext.used),
                  size = Number(rawContext.size);

            if (!Number.isFinite(used) || used < 0) {
                throw new Error(`Invalid capacity.context.used '${rawContext.used}': must be a finite number >= 0.`);
            }
            if (!Number.isFinite(size) || size <= 0) {
                throw new Error(`Invalid capacity.context.size '${rawContext.size}': must be a finite number > 0.`);
            }

            const rawPct      = rawContext.percentUsed !== undefined && rawContext.percentUsed !== null
                      ? Number(rawContext.percentUsed)
                      : Math.round((used / size) * 1000) / 10,
                  percentUsed = Number.isFinite(rawPct) && rawPct >= 0 ? Math.min(100, rawPct) : null;

            if (percentUsed === null) {
                throw new Error(`Invalid capacity.context.percentUsed '${rawContext.percentUsed}': must be a finite number >= 0.`);
            }

            context = {
                observedAt,
                percentUsed,
                size,
                used
            };
        }

        const windows = rawWindows === undefined && context ? [] : rawWindows;

        if (!Array.isArray(windows) || (!context && windows.length < 1) || windows.length > 8) {
            throw new Error('Invalid capacity.windows: must hold 1 to 8 windows.');
        }

        return {
            observedAt,
            source,
            model  : typeof model === 'string' && model.trim() ? model.trim() : null,
            poolKey,
            ...(context ? {context} : {}),
            windows: windows.map(window => {
                const percentUsed = Number(window?.percentUsed);

                if (!this.capacityWindowKinds.includes(window?.kind)) {
                    throw new Error(`Invalid capacity window kind '${window?.kind}'. Must be one of: ${this.capacityWindowKinds.join(', ')}.`);
                }
                if (!Number.isFinite(percentUsed) || percentUsed < 0) {
                    throw new Error(`Invalid capacity window percentUsed '${window.percentUsed}': must be a finite number >= 0.`);
                }
                if (window.kind === 'weekly-model' && !(typeof window.model === 'string' && window.model.trim())) {
                    throw new Error('Invalid capacity window: a weekly-model window must name its model.');
                }

                if (window.kind === 'seat-quota' && percentUsed !== 100) {
                    throw new Error('A seat-quota window is an observed hard rejection, not an estimated percentage.');
                }

                return {
                    kind       : window.kind,
                    model      : window.kind === 'weekly-model' ? window.model.trim() : null,
                    percentUsed: Math.min(100, percentUsed),
                    resetsAt   : window.resetsAt === undefined || window.resetsAt === null ? null : this._coerceDate(window.resetsAt).toISOString(),
                    observedAt,
                    source
                };
            })
        };
    }

    /**
     * @summary Merges one normalized reading into the seat's capacity node.
     *
     * Each window is keyed by its kind and model. A report replaces only the windows it carries, and
     * never with an older observation than the one stored. A window reported without `resetsAt` keeps
     * the stored reset while that reset still lies ahead of the new observation: the hook's samples
     * carry no reset instants, so without the carry-over every sample would erase what the seat's own
     * usage report supplied. The node's model, pool and source are the newest observation's.
     *
     * Two different pool keys are two accounts, whose windows never mix: a newer report from another
     * pool replaces every window, and an older one is dropped. A report without a pool key is the
     * seat's own and merges.
     *
     * @param {String} agentIdentity AgentIdentity node id.
     * @param {Object} reading A reading from {@link #_normalizeCapacity}.
     * @param {Date} nowDate Clock source.
     * @protected
     */
    _writeCapacity(agentIdentity, reading, nowDate) {
        const current  = this._findCapacity(agentIdentity) || {},
              newer    = !current.observedAt || Date.parse(reading.observedAt) >= Date.parse(current.observedAt),
              samePool = !reading.poolKey || !current.poolKey || reading.poolKey === current.poolKey;

        if (!samePool && !newer) return;

        const key    = window => `${window.kind}:${window.model ?? ''}`,
              merged = new Map(samePool ? (current.windows || []).map(window => [key(window), window]) : []);

        for (const window of reading.windows) {
            const previous = merged.get(key(window));

            if (previous && Date.parse(previous.observedAt) > Date.parse(window.observedAt)) continue;

            if (window.kind === 'seat-quota' && current.quotaRecoveredAt &&
                Date.parse(window.observedAt) <= Date.parse(current.quotaRecoveredAt)) continue;

            // A fresh hard rejection may explicitly lack a reset after the provider
            // moved the window; do not carry a previously guessed/obsolete boundary.
            const carriesReset = window.kind !== 'seat-quota' && !window.resetsAt && previous?.resetsAt &&
                Date.parse(previous.resetsAt) > Date.parse(window.observedAt);

            merged.set(key(window), carriesReset ? {...window, resetsAt: previous.resetsAt} : window);
        }

        const [newest, older] = newer ? [reading, current] : [current, reading];

        // A delayed rejection from before a successful turn must not recreate
        // the retired window or refresh the capacity observation.
        if (!reading.context && reading.windows.length > 0 &&
            reading.windows.every(window => window.kind === 'seat-quota' && current.quotaRecoveredAt &&
                Date.parse(window.observedAt) <= Date.parse(current.quotaRecoveredAt))) return;

        const mergedContext = (() => {
            const incoming = reading.context ?? null,
                  existing = samePool ? (current.context ?? null) : null;

            if (!incoming) return existing;
            if (!existing) return incoming;

            return Date.parse(incoming.observedAt) >= Date.parse(existing.observedAt ?? current.observedAt)
                ? incoming
                : existing;
        })();

        GraphService.upsertNode({
            id         : this._buildCapacityId(agentIdentity),
            type       : 'SEAT_CAPACITY',
            name       : `SeatCapacity ${agentIdentity}`,
            description: 'Newest plan-capacity windows a seat reported: percent used, reset instant, observation time.',
            properties : {
                agentIdentity,
                observedAt: newest.observedAt,
                source    : newest.source,
                model     : newest.model   ?? older.model   ?? null,
                poolKey   : newest.poolKey ?? older.poolKey ?? null,
                ...(mergedContext ? {context: mergedContext} : {}),
                windows   : [...merged.values()],
                ...(current.quotaRecoveredAt ? {quotaRecoveredAt: current.quotaRecoveredAt} : {}),
                updatedAt   : nowDate.toISOString(),
                userId      : normalizeUserId(agentIdentity),
                sharedEntity: false
            }
        });
    }

    /**
     * @summary Retires hard-rejection windows older than a confirmed successful turn; measured percentages remain, but the prior full reading no longer proves this seat is blocked.
     * Retain the recovery fence in the same capacity node to reject late host receipts.
     * No new node or writes on the normal non-quota path.
     * @param {String} agentIdentity
     * @param {Date} nowDate
     * @protected
     */
    _recoverSeatQuota(agentIdentity, nowDate) {
        const current = this._findCapacity(agentIdentity);
        if (!current?.windows?.some(window => window.percentUsed >= 100) && !current?.quotaRecoveredAt) return;
        const now = nowDate.toISOString();
        if (current.quotaRecoveredAt && Date.parse(current.quotaRecoveredAt) >= nowDate.getTime()) return;

        GraphService.upsertNode({
            id         : this._buildCapacityId(agentIdentity),
            type       : 'SEAT_CAPACITY',
            name       : `SeatCapacity ${agentIdentity}`,
            description: 'Newest plan-capacity windows a seat reported: percent used, reset instant, observation time.',
            properties : {
                ...current,
                windows: current.windows.filter(window => window.kind !== 'seat-quota' ||
                    Date.parse(window.observedAt) > nowDate.getTime()),
                quotaRecoveredAt: now,
                updatedAt       : now
            }
        });
    }

    /**
     * @summary Reads a seat's stored capacity properties, or null.
     * @param {String} agentIdentity AgentIdentity node id.
     * @returns {Object|null}
     * @protected
     */
    _findCapacity(agentIdentity) {
        const sqlite = GraphService.db?.storage?.db;
        if (!sqlite) return null;

        const row = sqlite.prepare(`
            SELECT data FROM Nodes
            WHERE json_extract(data, '$.label') = 'SEAT_CAPACITY'
              AND json_extract(data, '$.properties.agentIdentity') = ?
            LIMIT 1
        `).get(agentIdentity);

        if (!row?.data) return null;

        try {
            return JSON.parse(row.data).properties || null;
        } catch {
            return null;
        }
    }

    /**
     * @summary Builds the canonical graph node id for one agent turn interval.
     * @param {String} agentIdentity AgentIdentity node id.
     * @param {String} turnId Stable active-turn id.
     * @returns {String}
     * @protected
     */
    _buildTurnPresenceId(agentIdentity, turnId) {
        return `AGENT_TURN_PRESENCE:${agentIdentity}:${turnId}`;
    }

    /**
     * @summary Coerces supported clock inputs into a valid Date.
     * @param {String|Date|Number} value Clock input.
     * @returns {Date}
     * @protected
     */
    _coerceDate(value) {
        const date = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(date.getTime())) {
            throw new Error(`Invalid turn presence timestamp: ${value}`);
        }
        return date;
    }

    /**
     * @summary Reads one full turn-presence properties payload from the graph.
     * @param {String} nodeId Graph node id.
     * @returns {Object|null}
     * @protected
     */
    _getTurnPresenceProperties(nodeId) {
        return GraphService.getNodeRecord({id: nodeId})?.properties || null;
    }

    /**
     * @summary Finds the newest non-expired active turn for an identity.
     * @param {String} agentIdentity AgentIdentity node id.
     * @param {Date} nowDate Clock source.
     * @returns {Object|null} The turn's properties, carrying its `turnId`.
     * @protected
     */
    _findNewestActiveTurn(agentIdentity, nowDate) {
        const sqlite = GraphService.db?.storage?.db;
        if (!sqlite) return null;

        const row = sqlite.prepare(`
            SELECT data FROM Nodes
            WHERE json_extract(data, '$.label') = 'AGENT_TURN_PRESENCE'
              AND json_extract(data, '$.properties.agentIdentity') = ?
              AND COALESCE(json_extract(data, '$.properties.expiresAt'), '9') > ?
              AND COALESCE(json_extract(data, '$.properties.status'), 'active') = 'active'
            ORDER BY json_extract(data, '$.properties.lastProgressAt') DESC
            LIMIT 1
        `).get(agentIdentity, nowDate.toISOString());

        if (!row?.data) return null;

        try {
            const properties = JSON.parse(row.data).properties;
            return properties?.turnId ? properties : null;
        } catch {
            return null;
        }
    }
}

export default Neo.setupClass(TurnPresenceService);
