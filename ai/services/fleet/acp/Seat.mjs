import {spawn}                      from 'node:child_process';
import {randomUUID}                 from 'node:crypto';
import {once}                       from 'node:events';
import {createRequire}              from 'node:module';
import AiConfig                     from '../../../config.mjs';
import Base                         from 'neo.mjs/src/core/Base.mjs';
import Connection                   from './Connection.mjs';
import Transcript                   from './Transcript.mjs';
import Usage                        from './Usage.mjs';
import {ERROR_CODES, protocolError} from './framing.mjs';
import {
    buildLoginStateSnapshot,
    normalizeAuthMethods
}                                                      from './loginHelpers.mjs';
import {
    formatPermissionPrompt,
    normalizePermissionOptions
}                                                      from './permissionFormatting.mjs';
import {
    buildWorkingRulesBlocks,
    collectSecretValues,
    createSecretStreamRedactor,
    describeHandedOverServers,
    matchCalledMcpServer,
    normalizeServerPlanRows,
    planToAcpMcpServers,
    redactSecrets,
    summarizeServerUsage
}                                                      from './servers.mjs';
import {
    buildWakeStateSnapshot,
    cancelQueuedWakes,
    evaluateWakeDelivery,
    isWakeProgressEvent,
    partitionWakeBatch,
    recordDeliveredWakeReceipt,
    requeueAuthRequiredWakeBatch
}                                                      from './seatWake.mjs';
import {pickAmbientEnv}                                from '../deriveHarnessLaunchSpec.mjs';
import {normalizeSecureMcpEndpoint, planeMcpResources} from '../mcpWireParsing.mjs';

const DEFAULT_PROTOCOL_VERSION = 1;

/**
 * @summary A seat for any agent that speaks the Agent Client Protocol: its process, its session, its turns.
 *
 * The seat starts the agent, says hello, opens the session and then runs one prompt at a time, in the order they
 * came. It holds nothing that has to survive it. The conversation belongs to the agent, which keeps it on disk under
 * {@link #sessionId}, and whoever sent a prompt keeps it until {@link #prompt} has resolved. A new seat with the same
 * `sessionId` continues where the old one ended.
 *
 * {@link #state} and {@link #sessionId} are reactive, so an owner follows them with `observeConfig()`:
 * - `stopped`: no process, because nobody started it or somebody stopped it;
 * - `starting`: the process runs, the session is not open yet;
 * - `login`: the agent wants a login first. {@link #openSession} goes on after it;
 * - `idle`, `busy`, `asks`: between two turns, in one, or waiting on a permission answer;
 * - `failed`: the agent ended by itself or did not start. {@link #exitReason} says more.
 *
 * The agent is a foreign program. It gets the ambient variables of `AMBIENT_ENV_ALLOWLIST` and {@link #env}, nothing
 * else of ours. It runs in a process group of its own, and what it started ends with it.
 *
 * Events: `update` `{replay, seat, seq, sessionId, update}` for each `session/update` as it arrived, `replay` being
 * `true` while the agent repeats an old conversation; `log` `{seat, text}` for what it writes to its error output;
 * `permission` `{decision, options, seat, sessionId, toolCall}` when a permission request settles; `turnStart`
 * `{content, seat, sessionId}` and `turnEnd` `{answer, error, seat, sessionId, stopReason, usage}` around each prompt;
 * `wake` `{coalescedCount, deliveryIds, promptId, seat, sessionId}` once the agent accepts a coalesced wake prompt.
 * @class Neo.ai.services.fleet.acp.Seat
 * @extends Neo.core.Base
 */
class Seat extends Base {
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true
    /**
     * Valid values for {@link #state}
     * @member {String[]} states=['asks', 'busy', 'failed', 'idle', 'login', 'starting', 'stopped']
     * @protected
     * @static
     */
    static states = ['asks', 'busy', 'failed', 'idle', 'login', 'starting', 'stopped']

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.Seat'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.Seat',
        /**
         * Optional seat identifier carried on recorded transcript entries.
         * @member {String|null} agentId=null
         */
        agentId: null,
        /**
         * Absolute path to the installed AgentOS runtime root used for `stdio` MCP servers and the HTTP bridge.
         * @member {String|null} agentosRuntimeRoot=null
         */
        agentosRuntimeRoot: null,
        /**
         * Whether {@link #hello} offers protocol version 2 when starting the agent. When false, the seat
         * negotiates version 1 only; when true, it offers version 2 and accepts version 1 or 2 in response.
         * @member {Boolean} allowProtocolV2=false
         */
        allowProtocolV2: false,
        /**
         * @member {String[]|null} args=null
         */
        args: null,
        /**
         * The agent's program, a path or a name on the `PATH`.
         * @member {String|null} command=null
         */
        command: null,
        /**
         * The absolute path of the folder the agent works in.
         * @member {String|null} cwd=null
         */
        cwd: null,
        /**
         * Variables for the agent on top of the ambient ones. They win over an ambient one with the same name.
         * @member {Object<String, String>|null} env=null
         */
        env: null,
        /**
         * Secret-free summary of login requirements, advertised `authMethods`, browser URL status,
         * and logout support for cards and observers.
         * @member {Object|null} loginState_=null
         * @reactive
         */
        loginState_: null,
        /**
         * Maximum recently delivered wake IDs kept in memory for retry deduplication on this seat.
         * @member {Number} maxDeliveredWakes=512
         */
        maxDeliveredWakes: 512,
        /**
         * The MCP servers of the session, in the protocol's own form. Used directly when {@link #serverPlan} is null.
         * @member {Object[]|null} mcpServers=null
         */
        mcpServers: null,
        /**
         * Node executable path used when launching `stdio` MCP servers or the local HTTP bridge.
         * @member {String|null} nodePath=null
         */
        nodePath: null,
        /**
         * Number of open permission questions this seat is currently waiting on.
         * @member {Number} pendingPermissions_=0
         * @reactive
         */
        pendingPermissions_: 0,
        /**
         * Number of wake digests currently queued in memory waiting for this seat's turn or login.
         * @member {Number} pendingWakes_=0
         * @reactive
         */
        pendingWakes_: 0,
        /**
         * Decides what the agent may do: `(params, {seat, signal}) => optionId | decision`, which may be a promise.
         * `params` has the `toolCall` and the `options`. Without a decider, or with an answer that is none of the
         * options, the seat refuses.
         * @member {Function|null} permissionFn=null
         */
        permissionFn: null,
        /**
         * Optional maximum wait in milliseconds before a pending permission question is automatically refused.
         * `null` waits indefinitely.
         * @member {Number|null} permissionTimeoutMs=null
         */
        permissionTimeoutMs: null,
        /**
         * Negotiated ACP protocol version: `null` before the first hello, then the version agreed last (`1` or `2`).
         * @member {Number|null} protocolVersion_=null
         * @reactive
         */
        protocolVersion_: null,
        /**
         * Optional presence writer `(payload) => Promise|Object` passed to {@link #usage} so live
         * context fill and limit throttling land in `TurnPresenceService` with `source: 'acp'`.
         * @member {Function|null} recordPresence=null
         */
        recordPresence: null,
        /**
         * Seat MCP plan translated via `servers.mjs` against the agent's negotiated capabilities on session setup.
         * @member {Object|null} serverPlan=null
         */
        serverPlan: null,
        /**
         * Secret-free report of which MCP servers were handed over and which the agent actually called.
         * @member {Object|null} serverState_=null
         * @reactive
         */
        serverState_: null,
        /**
         * Seat bearer token handed strictly to remote Streamable HTTP plane servers (header or bridge env).
         * Never exposed in logs, updates, errors, or {@link #serverState}.
         * @member {String|null} serverToken=null
         */
        serverToken: null,
        /**
         * The agent's name for the conversation. Set it before {@link #start} to continue one.
         * @member {String|null} sessionId_=null
         * @reactive
         */
        sessionId_: null,
        /**
         * @member {String} state_='stopped'
         * @reactive
         */
        state_: 'stopped',
        /**
         * Optional folder where a seat-owned {@link Neo.ai.services.fleet.acp.Transcript} persists durable
         * JSONL session transcripts. When null, no transcript is written.
         * @member {String|null} transcriptDir=null
         */
        transcriptDir: null,
        /**
         * Optional folder where this seat's {@link Neo.ai.services.fleet.acp.Usage} tracker persists
         * per-day JSONL usage lines. When null, live usage stays in memory without writing to disk.
         * @member {String|null} usageDir=null
         */
        usageDir: null,
        /**
         * Optional clock function `() => Date|Number|String` passed to {@link #usage} for deterministic tests.
         * @member {Function|null} usageNow=null
         */
        usageNow: null,
        /**
         * Secret-free summary of queued wake digests and login-wait status for cards and observers.
         * @member {Object|null} wakeState_=null
         * @reactive
         */
        wakeState_: null,
        /**
         * Institutional working rules delivered once in the first prompt's embedded context for each session.
         * @member {String|null} workingRules=null
         */
        workingRules: null
    }

    /**
     * All secret values ever passed into this seat's MCP configuration, retained so rotated tokens cannot leak later.
     * @member {Set<String>} activeSecrets
     * @protected
     */
    activeSecrets = new Set()
    /**
     * Currently running coalesced wake prompt batch awaiting agent acceptance, or `null` between wake turns.
     * @member {Object|null} activeWakeTurn=null
     * @protected
     */
    activeWakeTurn = null
    /**
     * What the agent said about itself: `{authMethods, capabilities, info, protocolVersion}`, `null` before its first hello.
     * @member {Object|null} agent=null
     */
    agent = null
    /**
     * Normalized `authMethods` frozen at `initialize` time; mid-session messages never mutate this list.
     * @member {ReadonlyArray<Object>} authMethodsSnapshot=[]
     * @protected
     */
    authMethodsSnapshot = []
    /**
     * Tool call IDs already counted toward server usage so update frames do not double-count one invocation.
     * @member {Set<String>} calledToolCallIds
     * @protected
     */
    calledToolCallIds = new Set()
    /**
     * @member {ChildProcess|null} child=null
     * @protected
     */
    child = null
    /**
     * @member {Neo.ai.services.fleet.acp.Connection|null} connection=null
     * @protected
     */
    connection = null
    /**
     * Bounded in-memory index of wake `deliveryId`s already accepted by this seat's agent.
     * @member {Map<String, Object>} deliveredWakes
     * @protected
     */
    deliveredWakes = new Map()
    /**
     * The state the end of the process leads to. Only {@link #stop} makes it `stopped`.
     * @member {String} endState='failed'
     * @protected
     */
    endState = 'failed'
    /**
     * The one attempt to end the running process, `null` before it.
     * @member {Promise|null} ending=null
     * @protected
     */
    ending = null
    /**
     * Settles once the running process is gone and the state says so: `{promise, resolve}`.
     * @member {Object|null} exit=null
     * @protected
     */
    exit = null
    /**
     * Why there is no process any more, `null` while there is one.
     * @member {String|null} exitReason=null
     */
    exitReason = null
    /**
     * Public descriptors of the MCP servers handed over to the current session.
     * @member {Array<{key: String, name: String, transport: String}>} handedOverServers=[]
     * @protected
     */
    handedOverServers = []
    /**
     * Most recent `-32000` authentication error text reported by the agent.
     * @member {String|null} lastAuthError=null
     * @protected
     */
    lastAuthError = null
    /**
     * Most recent settled permission outcome and reason observed by this seat.
     * @member {Object|null} lastPermissionOutcome=null
     */
    lastPermissionOutcome = null
    /**
     * Temporary login sub-state override (`authenticating` / `cancelled` / `browserUrl`) managed by `LoginService`.
     * @member {Object|null} loginStatusOverride=null
     * @protected
     */
    loginStatusOverride = null
    /**
     * Deferred server/token reload waiters queued while a turn or another reload is active.
     * @member {{waiters: Array<{reject: Function, resolve: Function}>}|null} pendingReload=null
     * @protected
     */
    pendingReload = null
    /**
     * Public descriptors of an updated server list waiting for the next session when the agent cannot continue in place.
     * @member {Array<{key: String, name: String, transport: String}>|null} pendingServers=null
     * @protected
     */
    pendingServers = null
    /**
     * True while {@link #reconnectAfterLogin} restarts the process so queued prompts and wakes stay intact.
     * @member {Boolean} preservingForReconnect=false
     * @protected
     */
    preservingForReconnect = false
    /**
     * Prompts that wait for their turn, `{content, reject, resolve}`.
     * @member {Object[]} queue=[]
     */
    queue = []
    /**
     * Active session-reload promise when re-opening the session with updated servers/token.
     * @member {Promise|null} reloading=null
     * @protected
     */
    reloading = null
    /**
     * Session ID that has already received {@link #workingRules} on its first prompt.
     * @member {String|null} rulesDeliveredSessionId=null
     * @protected
     */
    rulesDeliveredSessionId = null
    /**
     * The number of the last update.
     * @member {Number} seq=0
     */
    seq = 0
    /**
     * Observed tool-call counts per handed-over MCP server name in the current session.
     * @member {Map<String, Number>} serverCalls
     * @protected
     */
    serverCalls = new Map()
    /**
     * Streaming secret redactor bound to the active child process's stderr pipe.
     * @member {{flush: Function, hasPending: Function, push: Function, reset: Function}|null} stderrRedactor=null
     * @protected
     */
    stderrRedactor = null
    /**
     * Durable transcript listener owned by this seat when {@link #transcriptDir} is set.
     * @member {Neo.ai.services.fleet.acp.Transcript|null} transcript=null
     */
    transcript = null
    /**
     * Aborts once the running turn is cancelled, `null` between two turns.
     * @member {AbortController|null} turn=null
     * @protected
     */
    turn = null
    /**
     * Deferred completion resolver for protocols whose `session/prompt` resolves on acceptance and
     * completes asynchronously via a canonical `turn_end` event.
     * @member {Object|null} turnDone=null
     * @protected
     */
    turnDone = null
    /**
     * Active streaming text-chunk redactor and frame metadata held across consecutive `session/update` chunks.
     * @member {Object|null} updateStream=null
     * @protected
     */
    updateStream = null
    /**
     * Usage and cost tracker attached to this seat ({@link Neo.ai.services.fleet.acp.Usage}).
     * @member {Neo.ai.services.fleet.acp.Usage|null} usage=null
     */
    usage = null
    /**
     * Monotonic counter used to identify coalesced wake prompts accepted by this seat.
     * @member {Number} wakePromptSeq=0
     * @protected
     */
    wakePromptSeq = 0
    /**
     * In-memory coalescing queue of wake digests waiting for this seat's turn or login to finish.
     * Ends with the seat; durable work remains in the wake receiver and mailbox.
     * @member {Object[]} wakeQueue=[]
     * @protected
     */
    wakeQueue = []

    /**
     * @summary Runs the negotiated protocol's authentication RPC (`authenticate` or `auth/login`).
     * @param {Object}      [params={}]
     * @param {Object}      [options={}]
     * @param {AbortSignal} [options.signal=null]
     * @returns {Promise<*>}
     */
    authenticate(params={}, {signal=null}={}) {
        let me = this;

        if (!me.connection) {
            return Promise.reject(protocolError('authenticate', {message: `the seat is ${me.state}`}))
        }

        const
            {method, params: wireParams} = me.connection.encodeAuthenticate(params),
            timeoutSignal                = AbortSignal.timeout(AiConfig.fleet.acp.startTimeoutMs);

        return me.connection.request({
            method,
            params: wireParams,
            signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
        })
    }

    /**
     * An idle seat flushes any deferred server reload first, then queued prompts, then coalesced wake digests.
     * Emits one `stateChange` event so roster cards, transcripts, and wake routes share one transition hook.
     * @param {String} value
     * @param {String} oldValue
     * @protected
     */
    afterSetState(value, oldValue) {
        this.updateWakeState();
        this.updateLoginState();

        if (oldValue !== undefined && !this.isDestroyed) {
            this.fire('stateChange', {
                loginState: this.loginState,
                oldState  : oldValue,
                seat      : this,
                state     : value
            })
        }

        if (value === 'idle' && !this.reloading) {
            if (this.pendingReload) {
                this.flushPendingReload().catch(Neo.emptyFn)
            } else if (this.queue.length) {
                this.runTurn(this.queue.shift())
            } else if (this.wakeQueue.length) {
                this.flushWakeQueue()
            }
        }
    }

    /**
     * @param {String} value
     * @param {String} oldValue
     * @returns {String}
     * @protected
     */
    beforeSetState(value, oldValue) {
        return this.beforeSetEnumValue(value, oldValue, 'state')
    }

    /**
     * @summary Compose the current secret-free {@link #serverState} snapshot from active and pending server descriptors.
     * @returns {Object}
     * @protected
     */
    buildServerState() {
        return summarizeServerUsage(this.handedOverServers, this.serverCalls, {
            pendingForNextSession: this.pendingServers !== null,
            pendingServers       : this.pendingServers ?? []
        })
    }

    /**
     * @summary Report whether the connected agent advertises `session/resume` or `session/load` so an open session
     * can be continued without replacing its conversation.
     * @returns {Boolean}
     * @protected
     */
    canContinueSession() {
        const
            agent        = this.agent,
            capabilities = agent?.capabilities;

        return Boolean(
            agent?.supportsResume ||
            agent?.supportsLoad ||
            capabilities?.sessionCapabilities?.resume ||
            capabilities?.loadSession ||
            capabilities?.session != null
        )
    }

    /**
     * @summary Ends the running turn. Its {@link #prompt} resolves with the stop reason `cancelled` as soon as the
     * agent has stopped, and the next one in the queue follows.
     * @returns {Boolean} `false` if no turn was running.
     */
    cancel() {
        let me = this;

        if (me.state !== 'busy' && me.state !== 'asks') return false;

        const {method, params} = me.connection.encodeCancel({sessionId: me.sessionId});

        me.connection.notify(method, params);
        me.turn.abort();

        return true
    }

    /**
     * @summary Removes already-settled wake digests from {@link #wakeQueue} before the next idle turn
     * so messages handled during an active turn never trigger a redundant wake prompt.
     * @param {String[]} deliveryIds
     * @returns {Number} Count of queued wake entries removed.
     */
    cancelPendingWakes(deliveryIds=[]) {
        let me = this;

        const {cleared, queue} = cancelQueuedWakes(me.wakeQueue, deliveryIds);

        if (cleared > 0) {
            me.wakeQueue = queue;
            me.updateWakeState()
        }

        return cleared
    }

    /**
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);

        this.rememberSecrets(this.mcpServers);
        this.serverState = this.buildServerState();
        this.updateWakeState();
        this.updateLoginState();

        if (this.transcriptDir) {
            this.transcript = Neo.create(Transcript, {
                agentId: this.agentId,
                dir    : this.transcriptDir,
                seat   : this
            })
        }

        this.usage = Neo.create(Usage, {
            agentId       : this.agentId,
            dir           : this.usageDir,
            now           : this.usageNow,
            persist       : Boolean(this.usageDir),
            recordPresence: this.recordPresence,
            seat          : this
        })
    }

    /**
     * @summary Delivers or queues a wake digest for this seat with optional session scoping and
     * `deliveryId` idempotency, returning immediately without blocking the caller on agent turn work.
     *
     * When the seat is `idle`, the digest kicks off `session/prompt` immediately and answers
     * `deferred (in-flight)`; a follow-up check returns `delivered` only once the agent has produced
     * genuine turn progress (a non-replay progress `session/update`, `session/request_permission`, or
     * turn completion). While the seat is `busy`, `asks`, `login`, or `starting`, incoming digests
     * accumulate in memory in {@link #wakeQueue} without cancelling any running turn and coalesce into
     * one bounded prompt once the seat becomes `idle`. Digests for a stopped, ending, or failed seat
     * are refused with an explicit reason and never start a second session.
     * @param {Object}        options
     * @param {String|null}   [options.deliveryId=null]     Stable wake delivery identifier (`recordKey`) used for retry deduplication.
     * @param {String}        options.digest                Formatted wake digest text (`formatLocalWakeDigest`).
     * @param {Object|null}   [options.envelope=null]       Structured wake envelope for bounded batch coalescing via `formatPrimaryWakeBatch`.
     * @param {String[]|null} [options.sourceEventIds=null] Source event identifiers belonging to this digest.
     * @returns {Promise<Object>} Immediate non-blocking outcome `{accepted, status, ...}`.
     */
    deliverWake(options={}) {
        let me = this;

        const {entry, immediate} = evaluateWakeDelivery(me, options);

        if (immediate) return Promise.resolve(immediate);

        me.wakeQueue.push(entry);
        me.updateWakeState();

        const startedNow = me.state === 'idle' && !me.reloading && !me.pendingReload;

        if (startedNow) {
            me.flushWakeQueue()
        }

        return Promise.resolve({
            accepted    : false,
            duplicate   : false,
            pendingWakes: me.pendingWakes,
            reason      : startedNow ? 'in-flight' : `seat-${me.state}`,
            state       : me.state,
            status      : 'deferred'
        })
    }

    /**
     * Kills the agent. {@link #stop} is the gentle way.
     * @param {...*} args
     */
    destroy(...args) {
        this.activeWakeTurn = null;
        this.deliveredWakes.clear();
        this.pendingReload  = null;
        this.pendingServers = null;
        this.stderrRedactor = null;
        this.updateStream   = null;
        this.wakeQueue      = [];
        this.signal('SIGKILL');
        this.connection?.destroy();
        this.transcript?.destroy();
        this.transcript = null;
        this.usage?.destroy();
        this.usage = null;
        super.destroy(...args)
    }

    /**
     * @summary Ends the process as gently as the agent allows: its input closes, then it is asked, then it is killed.
     * Each step has `AiConfig.fleet.acp.stopGraceMs`.
     * @returns {Promise<void>}
     * @protected
     */
    async endProcess() {
        let me            = this,
            {child, exit} = me,
            done          = new AbortController(),
            step;

        try {
            for (step of [() => child.stdin.end(), () => me.signal('SIGTERM'), () => me.signal('SIGKILL')]) {
                step();

                if (await Promise.race([
                    exit.promise,
                    me.timeout(AiConfig.fleet.acp.stopGraceMs, {signal: done.signal})
                ])) return
            }

            await me.trap(exit.promise)
        } finally {
            done.abort()
        }
    }

    /**
     * @summary Drain any coalesced {@link #updateServers} reload requests after a turn finishes or while idle.
     * When the agent cannot continue an open session (`!resume && !loadSession`), preserves the live session
     * and records the updated server list as pending for the next session instead of replacing the conversation.
     * @returns {Promise<void>}
     * @protected
     */
    async flushPendingReload() {
        let me = this;

        if (me.reloading) return me.reloading;

        let resolveRun;

        me.reloading = new Promise(resolve => {resolveRun = resolve});

        try {
            while (me.pendingReload && !me.isDestroyed && !me.ending && me.child) {
                const {waiters} = me.pendingReload;

                me.pendingReload = null;

                try {
                    if (me.sessionId && !me.canContinueSession()) {
                        const nextServers = me.resolveSessionServers();

                        me.pendingServers = describeHandedOverServers(nextServers);
                        me.serverState    = me.buildServerState();

                        const settledState = !me.isDestroyed && !me.ending && me.child && me.state === 'busy'
                            ? (me.state = 'idle')
                            : me.state;

                        waiters.forEach(({resolve}) => resolve(settledState))
                    } else {
                        const state = await me.trap(me.openSession());

                        waiters.forEach(({resolve}) => resolve(state))
                    }
                } catch (error) {
                    const scrubbed = me.redactError(error);

                    if (!me.isDestroyed && !me.ending && me.child && me.state === 'busy') {
                        me.state = 'idle'
                    }

                    waiters.forEach(({reject}) => reject(scrubbed))
                }
            }
        } finally {
            me.reloading = null;
            resolveRun();

            if (!me.isDestroyed && !me.ending && me.state === 'idle' && !me.pendingReload) {
                if (me.queue.length) {
                    me.runTurn(me.queue.shift())
                } else if (me.wakeQueue.length) {
                    me.flushWakeQueue()
                }
            }
        }
    }

    /**
     * @summary Drains queued wake digests in {@link #wakeQueue} into one bounded coalesced `session/prompt`
     * turn when the seat is idle, using `formatPrimaryWakeBatch` capped at `MAX_PRIMARY_WAKE_BATCH_EVENTS`
     * events and `MAX_WAKE_BATCH_BYTES` bytes. Overflow entries remain queued for the next idle boundary.
     * @protected
     */
    flushWakeQueue() {
        let me = this;

        if (!me.wakeQueue.length || me.isDestroyed || me.ending || !me.child || me.state !== 'idle' || me.reloading || me.pendingReload) {
            return
        }

        const {overflow, selected, text} = partitionWakeBatch(me.wakeQueue);

        me.wakeQueue = overflow;
        me.updateWakeState();

        const batch = {
            coalescedCount: selected.length,
            deliveryIds   : selected.map(item => item.deliveryId).filter(Boolean),
            items         : selected,
            promptId      : `wake-prompt-${++me.wakePromptSeq}`,
            sessionId     : me.sessionId,
            settled       : false
        };

        me.activeWakeTurn = batch;
        me.runTurn({
            content  : [{type: 'text', text}],
            reject   : Neo.emptyFn,
            resolve  : Neo.emptyFn,
            wakeBatch: batch
        })
    }

    /**
     * @summary Emit any buffered stderr tail held by {@link #stderrRedactor} once the pipe closes or the seat exits.
     * @protected
     */
    flushStderrStream() {
        let me   = this,
            text = me.stderrRedactor?.flush() ?? '';

        if (text && !me.isDestroyed) {
            me.fire('log', {seat: me, text})
        }
    }

    /**
     * @summary Emit any buffered streaming `session/update` text tail held by {@link #updateStream} at stream or turn boundaries.
     * @protected
     */
    flushUpdateStream() {
        let me     = this,
            stream = me.updateStream;

        if (!stream) return;

        me.updateStream = null;

        const text = stream.redactor.flush();

        if (text && !me.isDestroyed) {
            const event = me.replaceStreamEventText(stream.event, text);

            me.fire('update', {
                event,
                replay   : stream.replay,
                seat     : me,
                seq      : ++me.seq,
                sessionId: stream.sessionId,
                update   : event.wireUpdate ?? null
            })
        }
    }

    /**
     * @summary Returns one normalized auth method frozen from `initialize` by `methodId`, or `null`.
     * @param {String} methodId
     * @returns {Object|null}
     */
    getAuthMethod(methodId) {
        if (typeof methodId !== 'string' || !methodId.trim()) return null;

        const target = methodId.trim();

        return this.authMethodsSnapshot.find(item => item.id === target) ?? null
    }

    /**
     * @summary Says hello, negotiates the protocol version (falling back to version 1 when offered
     * version 2 is answered with version 1 or refused by a v1-only agent), and configures the
     * connection's translator.
     * @returns {Promise<void>}
     * @protected
     */
    async hello() {
        let me       = this,
            offered  = me.allowProtocolV2 ? Connection.maxProtocolVersion : DEFAULT_PROTOCOL_VERSION,
            accepted = me.allowProtocolV2 ? Connection.supportedProtocolVersions : [DEFAULT_PROTOCOL_VERSION],
            version  = createRequire(import.meta.url)('../../../../package.json').version,
            info     = {
                name : 'neo-fleet',
                title: 'Neo Fleet',
                version
            },
            send     = protocolVersion => me.connection.request({
                ...me.connection.encodeInitialize({capabilities: {auth: {terminal: true}}, info, protocolVersion}),
                signal: AbortSignal.timeout(AiConfig.fleet.acp.startTimeoutMs)
            }),
            answer;

        try {
            answer = await send(offered)
        } catch (error) {
            // A v1-only agent may reject a v2 hello instead of answering with protocolVersion: 1.
            // Retry once with version 1 on the same live connection without restarting the process.
            if (offered > DEFAULT_PROTOCOL_VERSION && me.connection && !me.connection.closeReason && error?.code !== ERROR_CODES.cancelled) {
                answer = await send(DEFAULT_PROTOCOL_VERSION)
            } else {
                throw error
            }
        }

        if (!accepted.includes(answer?.protocolVersion)) {
            throw protocolError('initialize', {
                message: `the agent speaks version ${answer?.protocolVersion} of the protocol, the seat speaks ${accepted.join(' or ')}`
            })
        }

        me.connection.protocolVersion = answer.protocolVersion;
        me.protocolVersion            = answer.protocolVersion;
        me.agent                      = me.connection.decodeInitialize(answer);
        me.authMethodsSnapshot        = normalizeAuthMethods(me.agent.authMethods);
        me.updateLoginState()
    }

    /**
     * @summary Runs the agent's advertised `logout` / `auth/logout` RPC, clears the active session,
     * and transitions the seat back into `login` (`login-needed`). Refuses when the agent did not
     * advertise `auth.logout`.
     * @param {Object} [params={}]
     * @returns {Promise<*>}
     */
    async logout(params={}) {
        let me = this;

        if (!me.connection) {
            throw protocolError('logout', {message: `the seat is ${me.state}`})
        }

        if (!me.agent?.supportsLogout) {
            throw protocolError('logout', {code: ERROR_CODES.methodNotFound, message: 'the agent does not advertise logout'})
        }

        const
            {method, params: wireParams} = me.connection.encodeLogout(params),
            result                       = await me.connection.request({
                method,
                params: wireParams,
                signal: AbortSignal.timeout(AiConfig.fleet.acp.startTimeoutMs)
            });

        me.sessionId           = null;
        me.lastAuthError       = 'Logged out; sign in again.';
        me.loginStatusOverride = null;
        me.state               = 'login';

        return result
    }

    /**
     * @summary Starts the process and connects to it.
     * @returns {Promise<void>}
     * @protected
     */
    async launch() {
        let me    = this,
            child = spawn(me.command, me.args ?? [], {
                cwd        : me.cwd,
                detached   : true,
                env        : {...pickAmbientEnv(), ...me.env},
                windowsHide: true
            });

        const stderrRedactor = createSecretStreamRedactor(() => me.activeSecrets);

        Object.assign(me, {
            child,
            connection    : Neo.create(Connection, {
                handlers : {'session/request_permission': me.onPermissionRequest.bind(me)},
                input    : child.stdin,
                listeners: {close: me.onConnectionClose, event: me.onProtocolEvent, scope: me},
                output   : child.stdout
            }),
            endState    : 'failed',
            ending      : null,
            exit        : Promise.withResolvers(),
            exitReason  : null,
            stderrRedactor,
            turnDone    : null,
            updateStream: null
        });

        child.on('error', Neo.emptyFn);
        child.stderr.setEncoding('utf8')
            .on('data', chunk => {
                if (me.isDestroyed) return;

                const text = stderrRedactor.push(chunk);

                text && me.fire('log', {seat: me, text})
            })
            .on('end',   () => me.flushStderrStream())
            .on('close', () => me.flushStderrStream());

        child.once('exit', async (code, signal) => {
            // What the agent started and left behind would keep the pipes open. A child that left the group still can
            me.signal('SIGKILL', child);
            await once(child, 'close', {signal: AbortSignal.timeout(AiConfig.fleet.acp.stopGraceMs)}).catch(Neo.emptyFn);
            child.stdout.destroy();
            child.stderr.destroy();

            me.isDestroyed || me.onExit(`${me.connection.closeReason?.message ?? 'the agent is gone'}; it ended with ${signal ?? `code ${code}`}`)
        });

        try {
            await once(child, 'spawn')
        } catch (error) {
            me.isDestroyed || me.onExit(error.message);
            throw error
        }
    }

    /**
     * An agent nobody can talk to any more ends as well.
     * @protected
     */
    onConnectionClose() {
        let me = this;

        me.child && !me.isDestroying && me.shutDown().catch(Neo.emptyFn)
    }

    /**
     * @summary The process is gone. The state says so first, then the waiting prompts and wake digests are rejected.
     * @param {String} message
     * @protected
     */
    onExit(message) {
        let me                                                                       = this,
            {connection, exit, pendingReload, preservingForReconnect, queue, turnDone} = me;

        me.flushStderrStream();
        me.flushUpdateStream();

        Object.assign(me, {
            child         : null,
            connection    : null,
            exitReason    : me.redact(me.endState === 'stopped' ? 'the seat was stopped' : message),
            pendingReload : null,
            queue         : preservingForReconnect ? queue : [],
            stderrRedactor: null,
            turn          : null,
            turnDone      : null,
            updateStream  : null,
            wakeQueue     : preservingForReconnect ? me.wakeQueue : []
        });

        me.pendingPermissions = 0;
        me.state              = me.endState;
        me.updateWakeState();

        // The pipes can outlive the process, so a turn that still waits hears of the end here
        connection.close(new Error(me.exitReason));
        connection.destroy();
        exit.resolve(true);
        turnDone?.reject(protocolError('session/prompt', {message: me.exitReason}));
        preservingForReconnect || queue.forEach(({reject}) => reject(protocolError('session/prompt', {message: me.exitReason})));
        pendingReload?.waiters.forEach(({reject}) => reject(protocolError('session/load', {message: me.exitReason})))
    }

    /**
     * @summary Handles one canonical inner protocol event produced by {@link #connection}'s translator.
     * Applies streaming secret redaction and handed-over MCP server call tracking before firing `update`.
     * @param {Object}  data
     * @param {Object}  data.event
     * @param {Boolean} data.replay
     * @param {String}  data.sessionId
     * @protected
     */
    onProtocolEvent({event, replay, sessionId}) {
        let me = this;

        if (!event) return;

        if (event.type === 'auth_url') {
            !replay && !me.isDestroyed && me.fire('authUrl', {seat: me, sessionId, url: event.url});
            return
        }

        const ownSession = sessionId == null || me.sessionId == null || sessionId === me.sessionId;

        if (event.type === 'turn_start') {
            if (replay || !ownSession) return;

            if (me.turnDone && me.turnDone.sessionId === (sessionId ?? me.sessionId)) {
                me.turnDone.active = true
            }

            return
        }

        if (
            !replay &&
            me.activeWakeTurn &&
            !me.activeWakeTurn.settled &&
            sessionId === me.activeWakeTurn.sessionId &&
            isWakeProgressEvent(event)
        ) {
            me.markActiveWakeAccepted(me.activeWakeTurn)
        }

        if (event.type === 'foreground_state') {
            if (replay || !ownSession) return;

            if (event.state === 'requires_action' && me.turnDone && me.turnDone.sessionId === (sessionId ?? me.sessionId)) {
                me.turnDone.active = true
            }

            return
        }

        if (event.type === 'turn_end') {
            if (replay || !ownSession) return;

            me.flushUpdateStream();

            if (me.turnDone && me.turnDone.active && me.turnDone.sessionId === (sessionId ?? me.sessionId)) {
                const pending = me.turnDone;

                me.turnDone = null;

                if (event.stopReason === 'error' && event.error) {
                    pending.reject(protocolError('session/prompt', me.redact(event.error)))
                } else {
                    pending.resolve({
                        ...(event.background ? {background: true} : {}),
                        stopReason: event.stopReason ?? 'end_turn',
                        ...(event.usage ? {usage: event.usage} : {})
                    })
                }
            }

            return
        }

        const isTextDelta = Boolean(
            me.activeSecrets.size > 0 &&
            (event.type === 'item_change' || event.type === 'item_appear') &&
            (event.itemKind === 'message' || event.itemKind === 'thought') &&
            typeof event.deltaText === 'string' &&
            event.deltaText.length > 0 &&
            !(event.blocks?.length) &&
            !event.replace
        );

        if (isTextDelta) {
            const sameStream = Boolean(
                me.updateStream &&
                me.updateStream.itemKind === event.itemKind &&
                me.updateStream.role === (event.role ?? null) &&
                me.updateStream.id === (event.id ?? null) &&
                me.updateStream.sessionId === sessionId &&
                me.updateStream.replay === replay
            );

            if (!sameStream) {
                me.flushUpdateStream();
                me.updateStream = {
                    event   : me.redact(event),
                    id      : event.id ?? null,
                    itemKind: event.itemKind,
                    redactor: createSecretStreamRedactor(() => me.activeSecrets),
                    replay,
                    role    : event.role ?? null,
                    sessionId
                }
            } else {
                me.updateStream.event = me.redact(event)
            }

            const emitted = me.updateStream.redactor.push(event.deltaText);

            if (!emitted) return;

            const safeEvent = me.replaceStreamEventText(me.updateStream.event, emitted);

            me.fire('update', {
                event : safeEvent,
                replay,
                seat  : me,
                seq   : ++me.seq,
                sessionId,
                update: safeEvent.wireUpdate ?? null
            });
            return
        }

        me.flushUpdateStream();

        const
            safeEvent  = me.activeSecrets.size > 0 ? me.redact(event) : event,
            safeUpdate = safeEvent.wireUpdate ?? null;

        if (!replay && safeUpdate) {
            const serverName = matchCalledMcpServer(safeUpdate, me.handedOverServers);

            if (serverName) {
                const callId = safeUpdate.toolCallId ?? safeEvent.id;

                if (!callId || !me.calledToolCallIds.has(callId)) {
                    callId && me.calledToolCallIds.add(callId);
                    me.recordServerCall(serverName)
                }
            }
        }

        me.fire('update', {
            event : safeEvent,
            replay,
            seat  : me,
            seq   : ++me.seq,
            sessionId,
            update: safeUpdate
        })
    }

    /**
     * @summary Answers whether the agent may do something. Transitions {@link #state} to `asks`
     * with {@link #pendingPermissions} while awaiting a decision; a turn that is cancelled meanwhile
     * answers `cancelled`, as the protocol asks for.
     * @param {Object}      params
     * @param {Object}      options
     * @param {AbortSignal} options.signal
     * @returns {Promise<Object>}
     * @protected
     */
    async onPermissionRequest(params, {signal}) {
        let me           = this,
            question     = me.connection?.translateRequest({method: 'session/request_permission', params}) ?? null,
            options      = question?.options ?? params?.options ?? [],
            toolCall     = question?.toolCall ?? params?.toolCall ?? null,
            reqSessionId = question?.sessionId ?? params?.sessionId ?? me.sessionId,
            hookParams   = toolCall !== params?.toolCall ? {...params, options, sessionId: reqSessionId, toolCall} : params,
            turnSignal   = me.turn?.signal ?? null,
            chosen, decisionObj, optionId, rawResult, reason;

        me.flushUpdateStream();

        if (
            me.activeWakeTurn &&
            !me.activeWakeTurn.settled &&
            (!params?.sessionId || params.sessionId === me.activeWakeTurn.sessionId)
        ) {
            me.markActiveWakeAccepted(me.activeWakeTurn)
        }

        const
            scrubbedToolCall   = me.redact(toolCall),
            scrubbedRawOptions = options.map(option => (
                option && typeof option === 'object'
                    ? {...option, ...(typeof option.name === 'string' ? {name: me.redact(option.name)} : {})}
                    : option
            )),
            scrubbedParams     = hookParams && typeof hookParams === 'object'
                ? {
                    ...hookParams,
                    ...(Object.hasOwn(hookParams, 'options')  || options.length ? {options : scrubbedRawOptions} : {}),
                    ...(Object.hasOwn(hookParams, 'toolCall') || toolCall != null ? {toolCall: scrubbedToolCall} : {})
                }
                : hookParams;

        signal = AbortSignal.any([signal, turnSignal].filter(Boolean));
        me.pendingPermissions++;

        if (me.state === 'busy') {
            me.state = 'asks'
        }

        let abortTimer = null,
            onAbort    = null;

        try {
            const
                pending     = me.permissionFn?.(scrubbedParams, {seat: me, signal, turnSignal}),
                abortResult = new Promise(resolve => {
                    onAbort = () => {
                        // Let an abort-aware permissionFn finish resolving its provenance record on
                        // the microtask queue before falling back to null for opaque callbacks.
                        abortTimer = setImmediate(() => resolve(null))
                    };

                    signal.aborted ? onAbort() : signal.addEventListener('abort', onAbort, {once: true})
                });

            rawResult = await Promise.race([pending, abortResult])
        } finally {
            onAbort && signal.removeEventListener('abort', onAbort);
            abortTimer && clearImmediate(abortTimer);

            if (!me.isDestroyed) {
                me.pendingPermissions = Math.max(0, me.pendingPermissions - 1);

                if (me.pendingPermissions === 0 && me.state === 'asks' && !me.ending) {
                    me.state = 'busy'
                }
            }
        }

        decisionObj = rawResult && typeof rawResult === 'object' ? rawResult : null;
        optionId    = decisionObj ? decisionObj.optionId : rawResult;

        chosen = signal.aborted ? null :
            options.find(option => option.optionId === optionId) ?? options.find(option => option.kind === 'reject_once');

        const
            cancelledByTurn = Boolean(turnSignal?.aborted),
            seatGone        = !cancelledByTurn && (!me.child || Boolean(me.ending) || Boolean(me.connection?.closeReason) || me.state === 'failed' || me.state === 'stopped');

        reason = signal.aborted
            ? (decisionObj?.reason ?? (seatGone ? 'seat-exited' : 'turn-cancelled'))
            : (decisionObj?.reason ?? (chosen ? null : 'cancelled'));

        const
            normalizedPairs   = normalizePermissionOptions(scrubbedRawOptions).map(option => ({
                raw      : option.optionId,
                sanitized: Object.freeze({
                    kind    : option.kind,
                    name    : me.redact(option.name),
                    optionId: me.redact(option.optionId)
                })
            })),
            normalizedOptions = Object.freeze(normalizedPairs.map(pair => pair.sanitized)),
            chosenOption      = chosen
                ? normalizedPairs.find(pair => pair.raw === chosen.optionId)?.sanitized ?? Object.freeze({
                    kind    : typeof chosen.kind === 'string' && chosen.kind.trim() ? chosen.kind.trim() : null,
                    name    : me.redact(typeof chosen.name === 'string' ? chosen.name : chosen.optionId),
                    optionId: me.redact(chosen.optionId)
                })
                : null,
            scrubbedOptionId  = chosen ? me.redact(chosen.optionId) : null,
            asked             = decisionObj?.asked !== undefined && decisionObj?.asked !== null
                ? me.redact(decisionObj.asked)
                : formatPermissionPrompt(scrubbedToolCall),
            decidedAt         = decisionObj?.decidedAt ?? new Date().toISOString(),
            decidedBy         = signal.aborted
                ? (decisionObj?.decidedBy ?? (seatGone ? 'system:seat-exit' : 'system:cancelled'))
                : (decisionObj?.decidedBy ?? (chosen ? 'seat:default' : 'system:cancelled')),
            outcome           = chosen ? {optionId: chosen.optionId, outcome: 'selected'} : {outcome: 'cancelled'},
            publicOutcome     = chosen ? {optionId: scrubbedOptionId, outcome: 'selected'} : {outcome: 'cancelled'},
            result            = reason === 'permission-timeout' ? {_meta: {reason}, outcome} : {outcome};

        me.lastPermissionOutcome = Object.freeze({
            asked,
            decidedAt,
            decidedBy,
            option   : chosenOption,
            optionId : scrubbedOptionId,
            outcome  : publicOutcome.outcome,
            reason,
            requestId: decisionObj?.requestId ?? null
        });

        me.isDestroyed || me.fire('permission', {
            asked,
            decidedAt,
            decidedBy,
            decision : publicOutcome,
            option   : chosenOption,
            options  : normalizedOptions,
            reason,
            requestId: decisionObj?.requestId ?? null,
            seat     : me,
            sessionId: reqSessionId,
            toolCall : scrubbedToolCall
        });

        return result
    }

    /**
     * @summary Opens the session, or continues the one {@link #sessionId} names, without a repetition where the agent
     * can do that. An agent that can't continue at all gets a new session, and `sessionId` changes. {@link #start}
     * calls it; call it again once a login is done or after {@link #updateServers}.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.replayFrom=null] Optional protocol v2 history replay cursor passed to `session/resume`.
     * @returns {Promise<String>} The state it led to: `idle`, or `login` if the agent still wants one.
     */
    async openSession({replayFrom=null}={}) {
        let me               = this,
            {capabilities}   = me.agent,
            {cwd, sessionId} = me,
            mcpServers       = me.resolveSessionServers(),
            {method, params} = me.connection.encodeSessionOpen({
                capabilities,
                cwd,
                mcpServers,
                replayFrom,
                sessionId
            }),
            state            = 'idle',
            answer, nextSessionId;

        me.connection.resetTranslatorState();

        try {
            answer        = await me.connection.request({method, params, signal: AbortSignal.timeout(AiConfig.fleet.acp.startTimeoutMs)});
            me.flushUpdateStream();
            nextSessionId = params.sessionId ?? answer.sessionId;

            if (nextSessionId !== sessionId) {
                me.calledToolCallIds.clear();
                me.serverCalls.clear();
                me.rulesDeliveredSessionId = null
            }

            me.handedOverServers   = describeHandedOverServers(mcpServers);
            me.lastAuthError       = null;
            me.loginStatusOverride = null;
            me.pendingServers      = null;
            me.serverState         = me.buildServerState();
            me.sessionId           = nextSessionId
        } catch (error) {
            me.flushUpdateStream();

            const scrubbed = me.redactError(error);

            if (scrubbed.code !== ERROR_CODES.authRequired) throw scrubbed;

            me.lastAuthError       = scrubbed.message;
            me.loginStatusOverride = null;
            state                  = 'login'
        }

        me.state = state;
        me.updateLoginState();

        return state
    }

    /**
     * @summary Gives the agent something to do. Prompts run one after another.
     * @param {String|Object[]} content Plain text, or content blocks of the protocol.
     * @returns {Promise<Object>} The agent's answer once the turn is over, with its `stopReason`. Rejects if the
     * process ends first; the prompt is then lost, unless its sender keeps it.
     */
    prompt(content) {
        let me = this;

        if (!me.child || me.ending) return Promise.reject(protocolError('session/prompt', {message: `the seat is ${me.child ? 'ending' : me.state}`}));

        return me.trap(new Promise((resolve, reject) => {
            const turn = {content: typeof content === 'string' ? [{type: 'text', text: content}] : content, reject, resolve};

            if (me.state === 'idle' && !me.reloading && !me.pendingReload) {
                me.runTurn(turn)
            } else {
                me.queue.push(turn);
                me.updateLoginState()
            }
        }))
    }

    /**
     * @summary Marks the currently executing coalesced wake prompt as accepted by the agent, records all
     * its `deliveryId`s in {@link #deliveredWakes} for idempotent retry handling, and emits `wake`.
     * @param {Object} batch Active wake batch created by {@link #flushWakeQueue}.
     * @protected
     */
    markActiveWakeAccepted(batch) {
        let me = this;

        if (!batch || batch.settled) return;

        batch.settled = true;

        const acceptedAt = new Date().toISOString();

        for (const deliveryId of batch.deliveryIds) {
            me.recordDeliveredWake(deliveryId, {
                acceptedAt,
                coalescedCount: batch.coalescedCount,
                promptId      : batch.promptId,
                sessionId     : batch.sessionId
            })
        }

        me.updateWakeState();
        me.isDestroyed || me.fire('wake', {
            coalescedCount: batch.coalescedCount,
            deliveryIds   : [...batch.deliveryIds],
            promptId      : batch.promptId,
            seat          : me,
            sessionId     : batch.sessionId
        })
    }

    /**
     * @summary Restarts the agent process after an out-of-band `terminal` login while preserving
     * queued prompts, queued wakes, and `sessionId`, then re-opens the waiting session automatically.
     * @returns {Promise<String>} Resulting seat state (`idle` or `login`).
     */
    async reconnectAfterLogin() {
        let me = this;

        me.preservingForReconnect = true;

        try {
            if (me.child) {
                me.endState = 'stopped';
                await me.shutDown()
            }

            return await me.start()
        } finally {
            me.preservingForReconnect = false;
            me.updateLoginState()
        }
    }

    /**
     * @summary Records an accepted wake delivery id in the bounded in-memory deduplication map.
     * @param {String} deliveryId
     * @param {Object} receipt
     * @protected
     */
    recordDeliveredWake(deliveryId, receipt) {
        recordDeliveredWakeReceipt(this.deliveredWakes, deliveryId, receipt, this.maxDeliveredWakes)
    }

    /**
     * @summary Applies or clears a transient login status override (e.g. `authenticating`, `cancelled`,
     * or surfaced `browserUrl`) and refreshes reactive {@link #loginState}.
     * @param {Object|null} override
     */
    setLoginStatus(override=null) {
        this.loginStatusOverride = override ? {...override} : null;
        this.updateLoginState()
    }

    /**
     * @summary Refreshes reactive {@link #loginState} from the seat's current state, frozen `initialize`
     * `authMethods`, agent error fallback, and queued prompts/wakes.
     * @protected
     */
    updateLoginState() {
        let me       = this,
            override = me.loginStatusOverride;

        me.loginState = buildLoginStateSnapshot({
            browserUrl     : override?.browserUrl ?? null,
            error          : override?.error !== undefined ? override.error : me.lastAuthError,
            inFlight       : Boolean(override?.inFlight),
            logoutSupported: Boolean(me.agent?.supportsLogout),
            methodId       : override?.methodId ?? null,
            methods        : me.authMethodsSnapshot,
            nextStep       : override?.nextStep ?? null,
            overrideState  : override?.overrideState ?? null,
            seatState      : me.state,
            waitingPrompts : me.queue.length,
            waitingWakes   : me.wakeQueue.length
        })
    }

    /**
     * @summary Refreshes reactive {@link #pendingWakes} and {@link #wakeState} from the seat's current
     * state and in-memory wake queue.
     * @protected
     */
    updateWakeState() {
        let me           = this,
            pendingCount = me.wakeQueue.length;

        me.pendingWakes = pendingCount;
        me.wakeState    = buildWakeStateSnapshot({
            deliveredCount: me.deliveredWakes.size,
            pendingCount,
            seatState     : me.state
        });
        me.updateLoginState()
    }

    /**
     * @summary Record a verified call to one handed-over MCP server and refresh {@link #serverState}.
     * @param {String} serverName Handed-over server name or canonical catalog key.
     */
    recordServerCall(serverName) {
        let me    = this,
            entry = me.handedOverServers.find(item => item.name === serverName || item.key === serverName);

        if (!entry) return;

        me.serverCalls.set(entry.name, (me.serverCalls.get(entry.name) ?? 0) + 1);
        me.serverState = me.buildServerState()
    }

    /**
     * @summary Redact every active or previously rotated secret value from outbound text or structured updates.
     * @param {*} value
     * @returns {*}
     * @protected
     */
    redact(value) {
        return redactSecrets(value, this.activeSecrets)
    }

    /**
     * @summary Scrub secrets from an error's message without dropping its protocol error code or method metadata.
     * @param {Error} error
     * @returns {Error}
     * @protected
     */
    redactError(error) {
        if (error instanceof Error && typeof error.message === 'string') {
            const scrubbed = this.redact(error.message);

            if (scrubbed !== error.message) {
                error.message = scrubbed
            }
        }

        return error
    }

    /**
     * @summary Retain all secret values present in `mcpServers` and {@link #serverToken} for outbound redaction.
     * @param {Object[]|null} [mcpServers=null]
     * @protected
     */
    rememberSecrets(mcpServers=null) {
        for (const secret of collectSecretValues(mcpServers, this.serverToken ? [this.serverToken] : [])) {
            this.activeSecrets.add(secret)
        }
    }

    /**
     * @summary Replaces streamed text inside a redacted canonical `item_delta` event and its `wireUpdate`.
     * @param {Object} templateEvent
     * @param {String} text
     * @returns {Object}
     * @protected
     */
    replaceStreamEventText(templateEvent, text) {
        const
            wire = templateEvent.wireUpdate,
            item = templateEvent.item;
        let nextWire = wire,
            nextItem = item;

        if (wire && typeof wire === 'object') {
            if (typeof wire.content === 'string') {
                nextWire = {...wire, content: text}
            } else if (wire.content && typeof wire.content === 'object' && !Array.isArray(wire.content) && typeof wire.content.text === 'string') {
                nextWire = {...wire, content: {...wire.content, text}}
            }
        }

        if (item && typeof item === 'object') {
            let nextContent = item.content;

            if (typeof nextContent === 'string') {
                nextContent = text
            } else if (nextContent && typeof nextContent === 'object' && !Array.isArray(nextContent) && typeof nextContent.text === 'string') {
                nextContent = {...nextContent, text}
            }

            nextItem = {...item, content: nextContent, text}
        }

        return {...templateEvent, deltaText: text, ...(nextItem ? {item: nextItem} : {}), wireUpdate: nextWire}
    }

    /**
     * @summary Resolve remote plane MCP resource URLs directly from `AiConfig.fleet.{planeBase,localPlaneBase}`
     * at the use site, returning `null` when no plane base is configured.
     * @returns {Object<String, {url: String}>|null}
     * @protected
     */
    resolvePlaneResources() {
        const
            configuredBase = AiConfig.fleet.planeBase.trim(),
            planeBase      = configuredBase ? configuredBase : AiConfig.fleet.localPlaneBase.trim(),
            endpoint       = planeBase ? normalizeSecureMcpEndpoint(planeBase) : null;

        return endpoint ? planeMcpResources(endpoint) : null
    }

    /**
     * @summary Resolve the ACP `mcpServers` list for the current session, translating {@link #serverPlan}
     * against the agent's negotiated capabilities when present or falling back to explicit {@link #mcpServers}.
     * @returns {Object[]}
     * @protected
     */
    resolveSessionServers() {
        let me = this,
            resolved;

        if (me.serverPlan) {
            const
                rows       = normalizeServerPlanRows(me.serverPlan),
                needsPlane = rows.some(row => row.enabled && row.transport === 'streamable-http' && !row.url),
                resources  = needsPlane ? me.resolvePlaneResources() : null;

            resolved = planToAcpMcpServers({
                agentosRuntimeRoot: me.agentosRuntimeRoot,
                capabilities      : me.agent?.capabilities ?? null,
                nodePath          : me.nodePath ?? process.execPath,
                plan              : me.serverPlan,
                resources,
                token             : me.serverToken
            })
        } else {
            resolved = me.mcpServers ?? []
        }

        me.rememberSecrets(resolved);

        return resolved
    }

    /**
     * @param {Object}      turn
     * @param {Object[]}    turn.content
     * @param {Function}    turn.reject
     * @param {Function}    turn.resolve
     * @param {Object|null} [turn.wakeBatch=null]
     * @returns {Promise<void>}
     * @protected
     */
    async runTurn({content, reject, resolve, wakeBatch=null}) {
        let me           = this,
            promptBlocks = content,
            deliverRules = Boolean(me.workingRules && me.rulesDeliveredSessionId !== me.sessionId),
            answer;

        if (deliverRules) {
            const ruleBlocks = buildWorkingRulesBlocks(me.workingRules, me.agent?.capabilities ?? null);

            if (ruleBlocks.length) {
                promptBlocks = [...ruleBlocks, ...content]
            }
        }

        const
            turnId    = `${me.sessionId ?? 'session'}:${randomUUID()}`,
            nowFn     = typeof me.usageNow === 'function' ? me.usageNow : () => new Date(),
            startedAt = new Date(nowFn()).toISOString();

        me.turn  = new AbortController();
        me.state = 'busy';
        me.fire('turnStart', {content: me.redact(content), seat: me, sessionId: me.sessionId, startedAt, turnId});

        try {
            const {completesOnResponse, method, params} = me.connection.encodePrompt({content: promptBlocks, sessionId: me.sessionId});

            if (completesOnResponse) {
                answer = await me.connection.request({method, params})
            } else {
                const
                    deferred = Promise.withResolvers(),
                    pending  = me.turnDone = {
                        ...deferred,
                        active   : false,
                        sessionId: me.sessionId
                    };

                pending.promise.catch(Neo.emptyFn);
                const accepted = await me.connection.request({method, params});

                if (accepted?.messageId && !me.isDestroyed) {
                    me.fire('promptAccepted', {
                        messageId: accepted.messageId,
                        seat     : me,
                        sessionId: me.sessionId
                    })
                }

                answer = await pending.promise;

                if (accepted?.messageId && answer && typeof answer === 'object' && answer.messageId == null) {
                    answer = {...answer, messageId: accepted.messageId}
                }
            }

            me.flushUpdateStream();

            if (deliverRules) {
                me.rulesDeliveredSessionId = me.sessionId
            }

            if (wakeBatch && !wakeBatch.settled) {
                me.markActiveWakeAccepted(wakeBatch)
            }

            me.isDestroyed || me.fire('turnEnd', {
                answer    : me.redact(answer),
                background: Boolean(answer?.background),
                endedAt   : new Date(nowFn()).toISOString(),
                error     : null,
                errorData : null,
                seat      : me,
                sessionId : me.sessionId,
                startedAt,
                stopReason: answer?.stopReason ?? null,
                turnId,
                usage     : answer?.usage ?? null
            });

            resolve(answer)
        } catch (error) {
            me.turnDone = null;
            me.flushUpdateStream();

            if (me.connection?.closeReason) {
                // The process ends with its connection. The sender hears of it once the state says so too
                await me.exit.promise;
                error = protocolError('session/prompt', {message: me.exitReason})
            }

            const
                scrubbed     = me.redactError(error),
                authRequired = scrubbed?.code === ERROR_CODES.authRequired;

            if (authRequired) {
                requeueAuthRequiredWakeBatch(me.wakeQueue, wakeBatch);
                me.lastAuthError       = scrubbed.message;
                me.loginStatusOverride = null;

                if (!me.isDestroyed && !me.ending && me.child) {
                    me.turn  = null;
                    me.state = 'login'
                }
            } else if (wakeBatch && !wakeBatch.settled) {
                wakeBatch.settled = true
            }

            me.isDestroyed || me.fire('turnEnd', {
                answer    : null,
                endedAt   : new Date(nowFn()).toISOString(),
                error     : scrubbed?.message ?? me.redact(String(error)),
                errorData : error?.data ? me.redact(error.data) : null,
                seat      : me,
                sessionId : me.sessionId,
                startedAt,
                stopReason: 'error',
                turnId,
                usage     : null
            });

            reject(scrubbed)
        } finally {
            if (wakeBatch && me.activeWakeTurn === wakeBatch) {
                me.activeWakeTurn = null
            }
        }

        // A seat that is ending has no next turn, its agent no longer listens
        if (!me.isDestroyed && (me.state === 'busy' || me.state === 'asks') && !me.ending) {
            me.turn = null;

            if (me.pendingReload) {
                await me.flushPendingReload()
            } else {
                me.state = 'idle'
            }
        }
    }

    /**
     * @summary Ends the running process once, however many ask for it.
     * @returns {Promise<void>}
     * @protected
     */
    shutDown() {
        return this.ending ??= this.endProcess()
    }

    /**
     * @summary Sends a signal to the agent and all it started. Nothing happens if they are gone.
     * @param {String}       name
     * @param {ChildProcess} [child=this.child]
     * @protected
     */
    signal(name, child=this.child) {
        try {
            child?.pid && process.kill(-child.pid, name)
        } catch {
            child.kill(name) // the group is gone, or the platform has none
        }
    }

    /**
     * @summary Starts the agent and opens its session.
     * @returns {Promise<String>} The state it led to: `idle`, or `login` if the agent wants one first. Rejects if the
     * agent did not start; the state is `failed` then and no process is left.
     */
    async start() {
        let me = this,
            broken;

        if (me.child) throw new Error(`The seat is ${me.state} and can't start twice`);

        me.state = 'starting';

        try {
            await me.trap(me.launch());
            await me.trap(me.hello());

            return await me.trap(me.openSession())
        } catch (error) {
            if (me.child) {
                broken = me.connection.closeReason;

                await me.shutDown();

                if (broken) error = protocolError(error.method, {message: me.exitReason});

                me.exitReason = me.redact(error.message)
            } else if (me.state === 'starting' && !me.isDestroyed) {
                // Without a usable command there never was a process
                me.exitReason = me.redact(error.message);
                me.state      = 'failed'
            }

            throw me.redactError(error)
        }
    }

    /**
     * @summary Ends the agent as gently as it allows.
     * @returns {Promise<void>}
     */
    async stop() {
        let me = this;

        me.endState = 'stopped';

        if (me.child) {
            await me.shutDown()
        } else {
            me.state = 'stopped'
        }
    }

    /**
     * @summary Update the seat's MCP server configuration or bearer token. If the seat is in a turn,
     * the running turn finishes first and the session is then reloaded with the new server list without
     * losing the turn or the session; if the agent cannot continue an open session (`!resume && !loadSession`),
     * the live session is kept with its current list and {@link #serverState} reports that the updated
     * list waits for the next session.
     * @param {Object} [updates={}]
     * @param {Object[]|null} [updates.mcpServers] Explicit ACP `mcpServers` list (when not using `serverPlan`).
     * @param {Object|null} [updates.serverPlan] Updated seat MCP plan.
     * @param {String|null} [updates.serverToken] Updated bearer token for remote Streamable HTTP plane servers.
     * @returns {Promise<String>} Resolves with the resulting seat state once the update has settled.
     */
    updateServers(updates={}) {
        let me = this;

        if (Object.hasOwn(updates, 'serverPlan'))  me.serverPlan  = updates.serverPlan;
        if (Object.hasOwn(updates, 'mcpServers'))  me.mcpServers  = updates.mcpServers;
        if (Object.hasOwn(updates, 'serverToken')) me.serverToken = updates.serverToken;

        me.rememberSecrets(me.mcpServers);

        if (!me.child || me.ending || me.state === 'stopped' || me.state === 'failed' || me.state === 'login') {
            return Promise.resolve(me.state)
        }

        return me.trap(new Promise((resolve, reject) => {
            (me.pendingReload ??= {waiters: []}).waiters.push({reject, resolve});

            if (me.state === 'idle' && !me.reloading) {
                me.flushPendingReload().catch(Neo.emptyFn)
            }
        }))
    }
}

export default Neo.setupClass(Seat);
