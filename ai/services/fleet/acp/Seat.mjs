import {spawn}                                         from 'node:child_process';
import {once}                                          from 'node:events';
import {createRequire}                                 from 'node:module';
import AiConfig                                        from '../../../config.mjs';
import Base                                            from 'neo.mjs/src/core/Base.mjs';
import Connection                                      from './Connection.mjs';
import Transcript                                      from './Transcript.mjs';
import {ERROR_CODES, protocolError}                    from './framing.mjs';
import {
    formatPermissionPrompt,
    normalizePermissionOptions
}                                                      from './permissionFormatting.mjs';
import {
    buildWorkingRulesBlocks,
    collectSecretValues,
    describeHandedOverServers,
    matchCalledMcpServer,
    normalizeServerPlanRows,
    planToAcpMcpServers,
    redactSecrets,
    summarizeServerUsage
}                                                      from './servers.mjs';
import {pickAmbientEnv}                                from '../deriveHarnessLaunchSpec.mjs';
import {normalizeSecureMcpEndpoint, planeMcpResources} from '../mcpWireParsing.mjs';

const PROTOCOL_VERSION = 1;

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
 * `{content, seat, sessionId}` and `turnEnd` `{answer, error, seat, sessionId, stopReason, usage}` around each prompt.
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
     * What the agent said about itself: `{authMethods, capabilities, info}`, `null` before its first hello.
     * @member {Object|null} agent=null
     */
    agent = null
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
     * Most recent settled permission outcome and reason observed by this seat.
     * @member {Object|null} lastPermissionOutcome=null
     */
    lastPermissionOutcome = null
    /**
     * Deferred server/token reload waiters queued while a turn or another reload is active.
     * @member {{waiters: Array<{reject: Function, resolve: Function}>}|null} pendingReload=null
     * @protected
     */
    pendingReload = null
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
     * An idle seat flushes any deferred server reload first, then takes the next queued prompt.
     * @param {String} value
     * @param {String} oldValue
     * @protected
     */
    afterSetState(value, oldValue) {
        if (value === 'idle' && !this.reloading) {
            if (this.pendingReload) {
                this.flushPendingReload().catch(Neo.emptyFn)
            } else if (this.queue.length) {
                this.runTurn(this.queue.shift())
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
     * @summary Ends the running turn. Its {@link #prompt} resolves with the stop reason `cancelled` as soon as the
     * agent has stopped, and the next one in the queue follows.
     * @returns {Boolean} `false` if no turn was running.
     */
    cancel() {
        let me = this;

        if (me.state !== 'busy' && me.state !== 'asks') return false;

        me.connection.notify('session/cancel', {sessionId: me.sessionId});
        me.turn.abort();

        return true
    }

    /**
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);

        this.rememberSecrets(this.mcpServers);
        this.serverState = summarizeServerUsage([], this.serverCalls);

        if (this.transcriptDir) {
            this.transcript = Neo.create(Transcript, {
                agentId: this.agentId,
                dir    : this.transcriptDir,
                seat   : this
            })
        }
    }

    /**
     * Kills the agent. {@link #stop} is the gentle way.
     * @param {...*} args
     */
    destroy(...args) {
        this.pendingReload = null;
        this.signal('SIGKILL');
        this.connection?.destroy();
        this.transcript?.destroy();
        this.transcript = null;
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
     * @returns {Promise<void>}
     * @protected
     */
    async flushPendingReload() {
        let me = this;

        if (me.reloading) return me.reloading;

        const run = (async () => {
            while (me.pendingReload && !me.isDestroyed && !me.ending && me.child) {
                const {waiters} = me.pendingReload;

                me.pendingReload = null;

                try {
                    const state = await me.trap(me.openSession());

                    waiters.forEach(({resolve}) => resolve(state))
                } catch (error) {
                    const scrubbed = me.redactError(error);

                    if (!me.isDestroyed && !me.ending && me.child && me.state === 'busy') {
                        me.state = 'idle'
                    }

                    waiters.forEach(({reject}) => reject(scrubbed))
                }
            }
        })();

        me.reloading = run;

        try {
            await run
        } finally {
            me.reloading = null;

            if (!me.isDestroyed && !me.ending && me.state === 'idle' && !me.pendingReload && me.queue.length) {
                me.runTurn(me.queue.shift())
            }
        }
    }

    /**
     * @summary Says hello and learns what the agent can do.
     * @returns {Promise<void>}
     * @protected
     */
    async hello() {
        let me     = this,
            answer = await me.connection.request({
                method: 'initialize',
                params: {
                    clientCapabilities: {},
                    clientInfo        : {
                        name   : 'neo-fleet',
                        title  : 'Neo Fleet',
                        version: createRequire(import.meta.url)('../../../../package.json').version
                    },
                    protocolVersion   : PROTOCOL_VERSION
                },
                signal: AbortSignal.timeout(AiConfig.fleet.acp.startTimeoutMs)
            });

        if (answer?.protocolVersion !== PROTOCOL_VERSION) {
            throw protocolError('initialize', {
                message: `the agent speaks version ${answer?.protocolVersion} of the protocol, the seat speaks ${PROTOCOL_VERSION}`
            })
        }

        me.agent = {
            authMethods : answer.authMethods       ?? [],
            capabilities: answer.agentCapabilities ?? {},
            info        : answer.agentInfo         ?? null
        }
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

        Object.assign(me, {
            child,
            connection: Neo.create(Connection, {
                handlers : {'session/request_permission': me.onPermissionRequest.bind(me)},
                input    : child.stdin,
                listeners: {close: me.onConnectionClose, notification: me.onNotification, scope: me},
                output   : child.stdout
            }),
            endState  : 'failed',
            ending    : null,
            exit      : Promise.withResolvers(),
            exitReason: null
        });

        child.on('error', Neo.emptyFn);
        child.stderr.setEncoding('utf8').on('data', text => me.isDestroyed || me.fire('log', {seat: me, text: me.redact(text)}));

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
     * @summary The process is gone. The state says so first, then the waiting prompts are rejected.
     * @param {String} message
     * @protected
     */
    onExit(message) {
        let me                                       = this,
            {connection, exit, pendingReload, queue} = me;

        Object.assign(me, {
            child        : null,
            connection   : null,
            exitReason   : me.redact(me.endState === 'stopped' ? 'the seat was stopped' : message),
            pendingReload: null,
            queue        : [],
            turn         : null
        });

        me.pendingPermissions = 0;
        me.state              = me.endState;

        // The pipes can outlive the process, so a turn that still waits hears of the end here
        connection.close(new Error(me.exitReason));
        connection.destroy();
        exit.resolve(true);
        queue.forEach(({reject}) => reject(protocolError('session/prompt', {message: me.exitReason})));
        pendingReload?.waiters.forEach(({reject}) => reject(protocolError('session/load', {message: me.exitReason})))
    }

    /**
     * @param {Object} data
     * @param {String} data.method
     * @param {Object} data.params
     * @protected
     */
    onNotification({method, params}) {
        let me = this;

        if (method === 'session/update' && params?.update) {
            const
                replay = me.connection.isWaitingFor('session/load'),
                update = me.redact(params.update);

            if (!replay) {
                const serverName = matchCalledMcpServer(update, me.handedOverServers);

                if (serverName) {
                    const callId = update.toolCallId;

                    if (!callId || !me.calledToolCallIds.has(callId)) {
                        callId && me.calledToolCallIds.add(callId);
                        me.recordServerCall(serverName)
                    }
                }
            }

            me.fire('update', {
                replay,
                seat     : me,
                seq      : ++me.seq,
                sessionId: params.sessionId,
                update
            })
        }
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
        let me         = this,
            options    = params?.options ?? [],
            turnSignal = me.turn?.signal ?? null,
            chosen, decisionObj, optionId, rawResult, reason;

        signal = AbortSignal.any([signal, turnSignal].filter(Boolean));
        me.pendingPermissions++;

        if (me.state === 'busy') {
            me.state = 'asks'
        }

        let abortTimer = null,
            onAbort    = null;

        try {
            const
                pending     = me.permissionFn?.(params, {seat: me, signal, turnSignal}),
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
            asked     = decisionObj?.asked ?? formatPermissionPrompt(params?.toolCall ?? null),
            decidedAt = decisionObj?.decidedAt ?? new Date().toISOString(),
            decidedBy = signal.aborted
                ? (decisionObj?.decidedBy ?? (seatGone ? 'system:seat-exit' : 'system:cancelled'))
                : (decisionObj?.decidedBy ?? (chosen ? 'seat:default' : 'system:cancelled')),
            outcome   = chosen ? {optionId: chosen.optionId, outcome: 'selected'} : {outcome: 'cancelled'},
            result    = reason === 'permission-timeout' ? {_meta: {reason}, outcome} : {outcome};

        me.lastPermissionOutcome = Object.freeze({
            asked,
            decidedAt,
            decidedBy,
            option   : chosen ?? null,
            optionId : chosen?.optionId ?? null,
            outcome  : outcome.outcome,
            reason,
            requestId: decisionObj?.requestId ?? null
        });

        me.isDestroyed || me.fire('permission', {
            asked,
            decidedAt,
            decidedBy,
            decision : outcome,
            option   : chosen ?? null,
            options  : normalizePermissionOptions(options),
            reason,
            requestId: decisionObj?.requestId ?? null,
            seat     : me,
            sessionId: params?.sessionId ?? me.sessionId,
            toolCall : me.redact(params?.toolCall ?? null)
        });

        return result
    }

    /**
     * @summary Opens the session, or continues the one {@link #sessionId} names, without a repetition where the agent
     * can do that. An agent that can't continue at all gets a new session, and `sessionId` changes. {@link #start}
     * calls it; call it again once a login is done or after {@link #updateServers}.
     * @returns {Promise<String>} The state it led to: `idle`, or `login` if the agent still wants one.
     */
    async openSession() {
        let me               = this,
            {capabilities}   = me.agent,
            {cwd, sessionId} = me,
            mcpServers       = me.resolveSessionServers(),
            method           = 'session/new',
            params           = {cwd, mcpServers},
            state            = 'idle',
            answer, nextSessionId;

        if (sessionId && (capabilities.sessionCapabilities?.resume || capabilities.loadSession)) {
            method           = capabilities.sessionCapabilities?.resume ? 'session/resume' : 'session/load';
            params.sessionId = sessionId
        }

        try {
            answer        = await me.connection.request({method, params, signal: AbortSignal.timeout(AiConfig.fleet.acp.startTimeoutMs)});
            nextSessionId = params.sessionId ?? answer.sessionId;

            if (nextSessionId !== sessionId) {
                me.calledToolCallIds.clear();
                me.serverCalls.clear();
                me.rulesDeliveredSessionId = null
            }

            me.handedOverServers = describeHandedOverServers(mcpServers);
            me.serverState       = summarizeServerUsage(me.handedOverServers, me.serverCalls);
            me.sessionId         = nextSessionId
        } catch (error) {
            if (error.code !== ERROR_CODES.authRequired) throw me.redactError(error);

            state = 'login'
        }

        me.state = state;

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

            me.state === 'idle' && !me.reloading && !me.pendingReload ? me.runTurn(turn) : me.queue.push(turn)
        }))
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
        me.serverState = summarizeServerUsage(me.handedOverServers, me.serverCalls)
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
                rows         = normalizeServerPlanRows(me.serverPlan),
                needsPlane   = rows.some(row => row.enabled && row.transport === 'streamable-http' && !row.url),
                resources    = needsPlane ? me.resolvePlaneResources() : null;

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
     * @param {Object}   turn
     * @param {Object[]} turn.content
     * @param {Function} turn.reject
     * @param {Function} turn.resolve
     * @returns {Promise<void>}
     * @protected
     */
    async runTurn({content, reject, resolve}) {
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

        me.turn  = new AbortController();
        me.state = 'busy';
        me.fire('turnStart', {content: me.redact(content), seat: me, sessionId: me.sessionId});

        try {
            answer = await me.connection.request({method: 'session/prompt', params: {prompt: promptBlocks, sessionId: me.sessionId}});

            if (deliverRules) {
                me.rulesDeliveredSessionId = me.sessionId
            }

            me.isDestroyed || me.fire('turnEnd', {
                answer    : me.redact(answer),
                error     : null,
                seat      : me,
                sessionId : me.sessionId,
                stopReason: answer?.stopReason ?? null,
                usage     : answer?.usage ?? null
            });

            resolve(answer)
        } catch (error) {
            if (me.connection?.closeReason) {
                // The process ends with its connection. The sender hears of it once the state says so too
                await me.exit.promise;
                error = protocolError('session/prompt', {message: me.exitReason})
            }

            const scrubbed = me.redactError(error);

            me.isDestroyed || me.fire('turnEnd', {
                answer    : null,
                error     : scrubbed?.message ?? me.redact(String(error)),
                seat      : me,
                sessionId : me.sessionId,
                stopReason: 'error',
                usage     : null
            });

            reject(scrubbed)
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
     * losing the turn or the session; if idle, the session reloads immediately.
     * @param {Object} [updates={}]
     * @param {Object[]|null} [updates.mcpServers] Explicit ACP `mcpServers` list (when not using `serverPlan`).
     * @param {Object|null} [updates.serverPlan] Updated seat MCP plan.
     * @param {String|null} [updates.serverToken] Updated bearer token for remote Streamable HTTP plane servers.
     * @returns {Promise<String>} Resolves with the resulting seat state once the updated servers are active.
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
