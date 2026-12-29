import AiConfig                                                            from '../../../config.mjs';
import Base                                                                from 'neo.mjs/src/core/Base.mjs';
import {ERROR_CODES, encodeMessage, protocolError, readMessage, takeLines} from './framing.mjs';
import * as protocolV1                                                     from './protocolV1.mjs';
import * as protocolV2                                                     from './protocolV2.mjs';

const TRANSLATORS = Object.freeze({
    1: protocolV1,
    2: protocolV2
});

/**
 * @summary One side of a conversation in the Agent Client Protocol, over the two pipes of an agent's process.
 *
 * Both sides may ask. {@link #request} sends a question of ours and resolves with the agent's answer; a question of
 * the agent goes to the entry of {@link #handlers} for its method, and gets exactly one answer. A method without an
 * entry is answered with "Method not found", which is how the protocol treats what a client did not offer.
 *
 * The connection owns the traffic and never the process: {@link Neo.ai.services.fleet.acp.Seat} starts and ends that.
 * Once a pipe ends, breaks or brings a line without an end, the connection is closed for good. Every open question
 * is then rejected with an error that names its method, and `close` fires once.
 *
 * What an agent writes is foreign text. A line that is no message is counted in {@link #foreignLines} and never kept.
 *
 * Events: `notification` `{connection, method, params}` in the order of arrival, `event` `{connection, event, replay,
 * sessionId}` for each translated inner protocol event, and `close` `{connection, reason}`.
 * @class Neo.ai.services.fleet.acp.Connection
 * @extends Neo.core.Base
 */
class Connection extends Base {
    /**
     * Highest ACP protocol version supported by this connection.
     * @member {Number} maxProtocolVersion=2
     * @static
     */
    static maxProtocolVersion = 2
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true
    /**
     * ACP protocol versions supported by this connection.
     * @member {Number[]} supportedProtocolVersions=[1, 2]
     * @static
     */
    static supportedProtocolVersions = [1, 2]

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.Connection'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.Connection',
        /**
         * Answers to the agent's questions by method: `(params, {signal}) => result`, which may be a promise. The
         * signal aborts once the agent withdraws its question or the connection closes. An error with an integer
         * `code` reaches the agent as it is, any other one as "Internal error".
         * @member {Object<String, Function>|null} handlers=null
         */
        handlers: null,
        /**
         * The agent's standard input.
         * @member {stream.Writable|null} input=null
         */
        input: null,
        /**
         * The agent's standard output.
         * @member {stream.Readable|null} output=null
         */
        output: null,
        /**
         * Negotiated ACP protocol version (`1` or `2`). Updating it selects the matching pure translator in
         * {@link #translator} and resets per-connection translator state.
         * @member {Number} protocolVersion_=1
         * @reactive
         */
        protocolVersion_: 1,
        /**
         * Active pure protocol translator selected from {@link #protocolVersion}.
         * @member {Object|null} translator_=null
         * @reactive
         */
        translator_: null
    }

    /**
     * Why the connection is closed, `null` while it is open.
     * @member {Error|Symbol|null} closeReason=null
     */
    closeReason = null
    /**
     * How many lines of the agent were no message.
     * @member {Number} foreignLines=0
     */
    foreignLines = 0
    /**
     * The agent's questions without an answer yet, `id => AbortController`.
     * @member {Map} incoming
     * @protected
     */
    incoming = new Map()
    /**
     * @member {Number} lastId=0
     * @protected
     */
    lastId = 0
    /**
     * Our questions without an answer yet, `id => {method, reject, resolve}`.
     * @member {Map} outgoing
     * @protected
     */
    outgoing = new Map()
    /**
     * The start of a line whose end has not arrived.
     * @member {String} rest=''
     * @protected
     */
    rest = ''
    /**
     * Per-connection state owned by {@link #translator}.
     * @member {Object|null} translatorState=null
     * @protected
     */
    translatorState = null

    /**
     * @summary Selects the matching pure protocol translator whenever {@link #protocolVersion} changes.
     * @param {Number} value
     * @protected
     */
    afterSetProtocolVersion(value) {
        this.translator      = TRANSLATORS[value];
        this.translatorState = this.translator.createState()
    }

    /**
     * @summary Validates that {@link #protocolVersion} names a supported translator version.
     * @param {Number} value
     * @param {Number} oldValue
     * @returns {Number}
     * @protected
     */
    beforeSetProtocolVersion(value, oldValue) {
        if (!Object.hasOwn(TRANSLATORS, value)) {
            throw new RangeError(`Unsupported ACP protocol version: ${value}`)
        }

        return value
    }

    /**
     * @summary Decodes an `initialize` response using the matching version translator.
     * @param {Object} answer
     * @returns {Object}
     */
    decodeInitialize(answer) {
        const version = answer?.protocolVersion;

        if (!Object.hasOwn(TRANSLATORS, version)) {
            throw new RangeError(`Unsupported ACP protocol version: ${version}`)
        }

        return TRANSLATORS[version].decodeInitialize(answer)
    }

    /**
     * @summary Encodes an authentication call using the negotiated protocol translator.
     * @param {Object} [params={}]
     * @returns {{method: String, params: Object}}
     */
    encodeAuthenticate(params={}) {
        return this.translator.encodeAuthenticate(params)
    }

    /**
     * @summary Encodes a turn cancellation notification using the negotiated protocol translator.
     * @param {Object} options
     * @returns {{method: String, params: Object}}
     */
    encodeCancel(options) {
        return this.translator.encodeCancel(options)
    }

    /**
     * @summary Encodes an `initialize` request for `protocolVersion` using that version's wire fields.
     * @param {Object} options
     * @param {Object} [options.capabilities={}]
     * @param {Object} options.info
     * @param {Number} [options.protocolVersion=this.protocolVersion]
     * @returns {{method: String, params: Object}}
     */
    encodeInitialize({capabilities={}, info, protocolVersion=this.protocolVersion}) {
        if (!Object.hasOwn(TRANSLATORS, protocolVersion)) {
            throw new RangeError(`Unsupported ACP protocol version: ${protocolVersion}`)
        }

        return TRANSLATORS[protocolVersion].encodeInitialize({capabilities, info})
    }

    /**
     * @summary Encodes a logout call using the negotiated protocol translator.
     * @param {Object} [params={}]
     * @returns {{method: String, params: Object}}
     */
    encodeLogout(params={}) {
        return this.translator.encodeLogout(params)
    }

    /**
     * @summary Encodes a prompt turn using the negotiated protocol translator.
     * @param {Object} options
     * @returns {{completesOnResponse: Boolean, method: String, params: Object}}
     */
    encodePrompt(options) {
        return this.translator.encodePrompt(options)
    }

    /**
     * @summary Encodes a config-option change call using the negotiated protocol translator.
     * @param {Object} options
     * @returns {{method: String, params: Object}}
     */
    encodeSetConfigOption(options) {
        return this.translator.encodeSetConfigOption(options)
    }

    /**
     * @summary Encodes a session open/resume/load call using the negotiated protocol translator.
     * @param {Object} options
     * @returns {{method: String, params: Object}}
     */
    encodeSessionOpen(options) {
        return this.translator.encodeSessionOpen(options)
    }

    /**
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);

        let me = this;

        me.onData = me.onData.bind(me);
        me.onEnd  = me.onEnd.bind(me);

        me.input.on('error', me.onEnd);
        me.output.setEncoding('utf8').on('data', me.onData).on('end', me.onEnd).on('error', me.onEnd)
    }

    /**
     * @summary Ends the conversation: rejects our open questions, aborts the handlers of the agent's, fires `close`.
     * A second call does nothing.
     * @param {Error|Symbol} reason An error, or `Neo.isDestroyed`, which the open questions are then rejected with.
     */
    close(reason) {
        let me = this,
            outgoing;

        if (me.closeReason) return;

        me.closeReason = reason;

        // A pipe whose other end is gone may still report an error, and one without a listener ends our process
        me.input.off('error', me.onEnd).on('error', Neo.emptyFn);
        me.output.off('data', me.onData).off('end', me.onEnd).off('error', me.onEnd).on('error', Neo.emptyFn);

        outgoing = [...me.outgoing.entries()];

        me.outgoing.clear();
        outgoing.forEach(([id, {method, params, reject}]) => {
            me.translator?.onRequestEnd?.({error: reason, id, method, params}, me.translatorState);
            reject(reason === Neo.isDestroyed ? reason : protocolError(method, reason))
        });
        me.incoming.forEach(controller => controller.abort());

        me.fire('close', {connection: me, reason})
    }

    /**
     * @param {...*} args
     */
    destroy(...args) {
        this.close(Neo.isDestroyed);
        super.destroy(...args)
    }

    /**
     * @summary Closes the connection on a line that is longer than `AiConfig.fleet.acp.maxLineLength`.
     * @param {String} line With its end or without it.
     * @returns {Boolean} Whether the line may be read.
     * @protected
     */
    fits(line) {
        const fits = line.length <= AiConfig.fleet.acp.maxLineLength;

        fits || this.close(new Error(`the agent sent a line of more than ${AiConfig.fleet.acp.maxLineLength} characters`));

        return fits
    }

    /**
     * @summary Reports whether a notification arriving now is a history replay for the negotiated protocol.
     * @param {Object} [params]
     * @returns {Boolean}
     */
    isReplayNotification(params) {
        return this.translator.isReplayNotification(this, params, this.translatorState)
    }

    /**
     * @summary Translates an incoming agent request using the negotiated protocol translator.
     * @param {Object} message
     * @param {String} message.method
     * @param {Object} [message.params]
     * @returns {Object|null}
     */
    translateRequest({method, params}) {
        return this.translator.translateRequest({method, params})
    }

    /**
     * @summary Whether a question of ours with this method still waits for its answer. It changes with the line that
     * brings the answer, before the asker's promise settles, so it tells what an update belongs to.
     * @param {String} method
     * @returns {Boolean}
     */
    isWaitingFor(method) {
        return [...this.outgoing.values()].some(request => request.method === method)
    }

    /**
     * @summary Resets per-connection translator state (for example when switching to a fresh session).
     */
    resetTranslatorState() {
        this.translatorState = this.translator.createState()
    }

    /**
     * @summary Tells the agent something that has no answer.
     * @param {String} method
     * @param {Object} params
     */
    notify(method, params) {
        this.send({method, params})
    }

    /**
     * @summary Takes what arrived. A line longer than `AiConfig.fleet.acp.maxLineLength` closes the connection,
     * whether it has ended or not, and what came before it is still read.
     * @param {String} chunk
     * @protected
     */
    onData(chunk) {
        let me            = this,
            {lines, rest} = takeLines(me.rest, chunk);

        me.rest = rest;

        for (const line of lines) {
            // Whoever read the last line may have ended the conversation
            if (me.isDestroyed || me.closeReason) return;

            me.fits(line) && me.onLine(line)
        }

        me.isDestroyed || me.fits(rest)
    }

    /**
     * @param {Error} [error] What broke the pipe, nothing if it just ended.
     * @protected
     */
    onEnd(error) {
        let me = this;

        if (!error && me.rest.trim() && readMessage(me.rest).kind === 'foreign') {
            me.foreignLines++
        }

        me.rest = '';
        me.close(error ?? new Error('the agent closed its output'))
    }

    /**
     * @param {String} line
     * @protected
     */
    onLine(line) {
        let me              = this,
            {kind, message} = readMessage(line);

        if (kind === 'foreign') {
            line.trim() && me.foreignLines++
        } else {
            me[{notification: 'onNotification', request: 'onRequest', response: 'onResponse'}[kind]](message)
        }
    }

    /**
     * @param {Object} message
     * @param {String} message.method
     * @param {Object} message.params
     * @protected
     */
    onNotification({method, params}) {
        let me = this;

        if (method === '$/cancel_request') {
            me.incoming.get(params?.requestId)?.abort();
            return
        }

        me.fire('notification', {connection: me, method, params});

        if (me.isDestroyed || me.closeReason) return;

        const
            replay = me.isReplayNotification(params),
            events = me.translator.translateNotification({method, params}, me.translatorState);

        for (const event of events) {
            if (me.isDestroyed || me.closeReason) return;

            me.fire('event', {
                connection: me,
                event,
                replay,
                sessionId : event.sessionId ?? params?.sessionId ?? null
            })
        }
    }

    /**
     * @summary Answers one question of the agent.
     * @param {Object}        message
     * @param {Number|String} message.id
     * @param {String}        message.method
     * @param {Object}        message.params
     * @returns {Promise<void>}
     * @protected
     */
    async onRequest({id, method, params}) {
        let me         = this,
            controller = new AbortController(),
            {signal}   = controller,
            handler    = Object.hasOwn(me.handlers ?? {}, method) ? me.handlers[method] : null,
            answer;

        if (!handler) {
            me.send({id, error: {code: ERROR_CODES.methodNotFound, message: `Method not found: ${method}`}});
            return
        }

        me.incoming.set(id, controller);

        try {
            answer = {result: await handler(params, {signal}) ?? null}
        } catch (error) {
            answer = {error: signal.aborted
                ? {code: ERROR_CODES.cancelled, message: 'Request cancelled'}
                : Number.isInteger(error?.code)
                    ? {code: error.code, message: error.message}
                    : {code: ERROR_CODES.internal, message: 'Internal error'}}
        }

        if (!me.isDestroyed) {
            me.incoming.delete(id);
            me.send({id, ...answer})
        }
    }

    /**
     * @summary Settles the question this answer belongs to. An answer nobody waits for is dropped: its question was
     * withdrawn.
     * @param {Object}        message
     * @param {Object}        [message.error]
     * @param {Number|String} message.id
     * @param {*}             [message.result]
     * @protected
     */
    onResponse({error, id, result}) {
        let me      = this,
            request = me.outgoing.get(id);

        if (request) {
            me.outgoing.delete(id);
            me.translator?.onRequestEnd?.({error, id, method: request.method, params: request.params, result}, me.translatorState);
            error ? request.reject(protocolError(request.method, error)) : request.resolve(result)
        }
    }

    /**
     * @summary Asks the agent.
     * @param {Object}      data
     * @param {String}      data.method
     * @param {Object}      data.params
     * @param {AbortSignal} [data.signal] Withdraws the question: the agent is told, and nobody waits any longer.
     * @returns {Promise<*>} The answer. Rejects with an error that names the method and has the agent's `code`.
     */
    async request({method, params, signal}) {
        let me        = this,
            id        = ++me.lastId,
            cancelled = () => protocolError(method, {code: ERROR_CODES.cancelled, message: signal.reason?.message ?? String(signal.reason)}),
            withdraw;

        if (me.closeReason)  throw protocolError(method, me.closeReason);
        if (signal?.aborted) throw cancelled();

        try {
            return await new Promise((resolve, reject) => {
                withdraw = () => {
                    me.outgoing.delete(id);
                    me.translator?.onRequestEnd?.({error: {code: ERROR_CODES.cancelled}, id, method, params}, me.translatorState);
                    me.notify('$/cancel_request', {requestId: id});
                    reject(cancelled())
                };

                signal?.addEventListener('abort', withdraw, {once: true});
                me.outgoing.set(id, {method, params, reject, resolve});
                me.translator?.onRequestStart?.({id, method, params}, me.translatorState);
                me.send({id, method, params})
            })
        } finally {
            signal?.removeEventListener('abort', withdraw)
        }
    }

    /**
     * @summary Writes one message, nothing once the connection is closed.
     * @param {Object} message
     * @protected
     */
    send(message) {
        this.closeReason || this.input.write(encodeMessage(message))
    }
}

export default Neo.setupClass(Connection);
