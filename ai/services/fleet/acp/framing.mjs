/**
 * @module ai/services/fleet/acp/framing
 * @summary How a message of the Agent Client Protocol travels: JSON-RPC 2.0, one message per line.
 * Pure functions: each takes what it needs and keeps nothing between two calls.
 */

/**
 * The error codes the Fleet reads or sends: a missing login, a withdrawn request, and two of JSON-RPC's own.
 * @type {Readonly<Object<String, Number>>}
 */
export const ERROR_CODES = Object.freeze({
    authRequired  : -32000,
    cancelled     : -32800,
    internal      : -32603,
    methodNotFound: -32601
});

/**
 * @summary One message as it goes over the pipe. JSON has no raw line break, so the message stays on one line.
 * @param {Object} message Without the `jsonrpc` field.
 * @returns {String}
 */
export function encodeMessage(message) {
    return `${JSON.stringify({jsonrpc: '2.0', ...message})}\n`
}

/**
 * @summary An error that says which request failed. `code` and `data` are the agent's own, `null` where the
 * request failed on our side of the pipe.
 * @param {String} method
 * @param {Object} error
 * @param {Number} [error.code=null]
 * @param {*}      [error.data=null]
 * @param {String} error.message
 * @returns {Error}
 */
export function protocolError(method, {code=null, data=null, message}) {
    return Object.assign(new Error(`${method}: ${message}`), {code, data, method})
}

/**
 * @summary Reads one line. A line that is no message, a banner or a warning, reads `foreign` and never throws.
 * @param {String} line
 * @returns {{kind: ('foreign'|'notification'|'request'|'response'), message: Object|null}}
 */
export function readMessage(line) {
    let hasId, kind = 'foreign', message = null;

    try {
        message = JSON.parse(line)
    } catch {
        return {kind, message}
    }

    hasId = Number.isInteger(message?.id) || typeof message?.id === 'string';

    if (typeof message?.method === 'string') {
        kind = hasId ? 'request' : 'notification'
    } else if (hasId && ('result' in message || typeof message.error?.message === 'string')) {
        kind = 'response'
    }

    return {kind, message}
}

/**
 * @summary Cuts what arrived into whole lines. Only the new text is searched, so a long message that comes in
 * many pieces costs its length once.
 * @param {String} rest  What the last call left over.
 * @param {String} chunk What just arrived.
 * @returns {{lines: String[], rest: String}}
 */
export function takeLines(rest, chunk) {
    const lines = chunk.split('\n');

    lines[0] = rest + lines[0];

    return {rest: lines.pop(), lines}
}
