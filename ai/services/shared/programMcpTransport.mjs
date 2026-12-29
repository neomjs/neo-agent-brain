import {StreamableHTTPError} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/**
 * @module ai/services/shared/programMcpTransport
 * @summary Routes a program's own MCP connection while preserving the operator's origin and prefix.
 */

/**
 * @summary Derive the program URL without modifying the agent or seat configuration.
 * @param {String|URL} address Configured Memory Core resource.
 * @returns {URL}
 */
export function programMcpUrl(address) {
    const url = new URL(address);

    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(?:mcp|service)$/, '') + '/service';
    return url;
}

/**
 * @summary Create one transport factory per program client. Only the first sessionless
 * initialize can select an older plane's endpoint. Subsequent requests, including the
 * event stream, teardown and replacement sessions, keep the selected path.
 * @param {String|URL} address Configured Memory Core resource.
 * @returns {Function} Builds an SDK transport with the caller's own options and deadline.
 */
export function createProgramTransportFactory(address) {
    const service = programMcpUrl(address);
    let selected;

    return (Transport, options = {}) => {
        if (selected) return new Transport(new URL(selected), options);

        const send     = options.fetch ?? globalThis.fetch;
        let   endpoint = service;

        return new Transport(new URL(service), {
            ...options,
            async fetch(url, init) {
                // Leave SDK discovery and redirect targets alone. The fallback changes only
                // the final path segment of this client's own MCP resource.
                if (String(url) !== service.href) return send(url, init);

                const response = await send(endpoint, init);

                if (selected || init?.method !== 'POST' || new Headers(init.headers).has('mcp-session-id') ||
                    typeof init.body !== 'string' || JSON.parse(init.body).method !== 'initialize') {
                    return response;
                }

                if (response.status === 404 && !response.headers.get('mcp-session-id')) {
                    await response.body?.cancel();
                    endpoint = new URL(service);
                    endpoint.pathname = service.pathname.replace(/\/service$/, '/mcp');
                    selected = endpoint;
                    return send(endpoint, init);
                }

                if (response.ok) selected = endpoint;
                return response;
            }
        });
    };
}

/**
 * @summary A transport 404 on an established session permits one reconnect at its selected URL.
 * Tool results, connection failures and other HTTP errors cannot authorize replay.
 * @param {Error} error SDK failure.
 * @param {String|undefined} sessionId Session known before dispatch.
 * @returns {Boolean}
 */
export function isExpiredProgramSession(error, sessionId) {
    return Boolean(sessionId) && error instanceof StreamableHTTPError && error.code === 404;
}
