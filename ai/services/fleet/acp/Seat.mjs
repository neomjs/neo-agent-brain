import {spawn}                      from 'node:child_process';
import {once}                       from 'node:events';
import {createRequire}              from 'node:module';
import AiConfig                     from '../../../config.mjs';
import Base                         from 'neo.mjs/src/core/Base.mjs';
import Connection                   from './Connection.mjs';
import Transcript                   from './Transcript.mjs';
import {ERROR_CODES, protocolError} from './framing.mjs';
import {
    formatPermissionPrompt,
    normalizePermissionOptions
}                                   from './permissionFormatting.mjs';
import {pickAmbientEnv}             from '../deriveHarnessLaunchSpec.mjs';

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
         * The MCP servers of the session, in the protocol's own form.
         * @member {Object[]|null} mcpServers=null
         */
        mcpServers: null,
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
        transcriptDir: null
    }

    /**
     * What the agent said about itself: `{authMethods, capabilities, info}`, `null` before its first hello.
     * @member {Object|null} agent=null
     */
    agent = null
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
     * Most recent settled permission outcome and reason observed by this seat.
     * @member {Object|null} lastPermissionOutcome=null
     */
    lastPermissionOutcome = null
    /**
     * Prompts that wait for their turn, `{content, reject, resolve}`.
     * @member {Object[]} queue=[]
     */
    queue = []
    /**
     * The number of the last update.
     * @member {Number} seq=0
     */
    seq = 0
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
     * An idle seat takes the next prompt.
     * @param {String} value
     * @param {String} oldValue
     * @protected
     */
    afterSetState(value, oldValue) {
        value === 'idle' && this.queue.length && this.runTurn(this.queue.shift())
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
        child.stderr.setEncoding('utf8').on('data', text => me.isDestroyed || me.fire('log', {seat: me, text}));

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
        let me                        = this,
            {connection, exit, queue} = me;

        Object.assign(me, {
            child     : null,
            connection: null,
            exitReason: me.endState === 'stopped' ? 'the seat was stopped' : message,
            queue     : [],
            turn      : null
        });

        me.pendingPermissions = 0;
        me.state              = me.endState;

        // The pipes can outlive the process, so a turn that still waits hears of the end here
        connection.close(new Error(me.exitReason));
        connection.destroy();
        exit.resolve(true);
        queue.forEach(({reject}) => reject(protocolError('session/prompt', {message: me.exitReason})))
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
            me.fire('update', {
                replay   : me.connection.isWaitingFor('session/load'),
                seat     : me,
                seq      : ++me.seq,
                sessionId: params.sessionId,
                update   : params.update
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
            toolCall : params?.toolCall ?? null
        });

        return result
    }

    /**
     * @summary Opens the session, or continues the one {@link #sessionId} names, without a repetition where the agent
     * can do that. An agent that can't continue at all gets a new session, and `sessionId` changes. {@link #start}
     * calls it; call it again once a login is done.
     * @returns {Promise<String>} The state it led to: `idle`, or `login` if the agent still wants one.
     */
    async openSession() {
        let me               = this,
            {capabilities}   = me.agent,
            {cwd, sessionId} = me,
            method           = 'session/new',
            params           = {cwd, mcpServers: me.mcpServers ?? []},
            state            = 'idle',
            answer;

        if (sessionId && (capabilities.sessionCapabilities?.resume || capabilities.loadSession)) {
            method           = capabilities.sessionCapabilities?.resume ? 'session/resume' : 'session/load';
            params.sessionId = sessionId
        }

        try {
            answer       = await me.connection.request({method, params, signal: AbortSignal.timeout(AiConfig.fleet.acp.startTimeoutMs)});
            me.sessionId = params.sessionId ?? answer.sessionId
        } catch (error) {
            if (error.code !== ERROR_CODES.authRequired) throw error;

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

            me.state === 'idle' ? me.runTurn(turn) : me.queue.push(turn)
        }))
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
        let me = this;

        me.turn  = new AbortController();
        me.state = 'busy';
        me.fire('turnStart', {content, seat: me, sessionId: me.sessionId});

        try {
            const answer = await me.connection.request({method: 'session/prompt', params: {prompt: content, sessionId: me.sessionId}});

            me.isDestroyed || me.fire('turnEnd', {
                answer,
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

            me.isDestroyed || me.fire('turnEnd', {
                answer    : null,
                error     : error?.message ?? String(error),
                seat      : me,
                sessionId : me.sessionId,
                stopReason: 'error',
                usage     : null
            });

            reject(error)
        }

        // A seat that is ending has no next turn, its agent no longer listens
        if (!me.isDestroyed && (me.state === 'busy' || me.state === 'asks') && !me.ending) {
            me.turn  = null;
            me.state = 'idle'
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

                me.exitReason = error.message
            } else if (me.state === 'starting' && !me.isDestroyed) {
                // Without a usable command there never was a process
                me.exitReason = error.message;
                me.state      = 'failed'
            }

            throw error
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
}

export default Neo.setupClass(Seat);
