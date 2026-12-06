/**
 * @summary Validates a resolved MCP server transport against its supported transport list.
 *
 * Throws a named `Error` with `code: 'UNSUPPORTED_TRANSPORT'` when the transport is `'sse'`
 * (renamed to `'streamable-http'`), retired (`'stdio'` on full-plane servers), or otherwise
 * outside `supportedTransports`. Shared by config leaf parsers (env layer) and `BaseServer`
 * (custom `config.mjs` overlay / runtime boot guard).
 *
 * @param {Object} options
 * @param {String} options.transport           Resolved transport string to validate.
 * @param {String} options.serverName          Server metadata name for error context.
 * @param {String[]} [options.supportedTransports=['stdio', 'streamable-http']] Allowed transports.
 * @param {String} [options.retiredStdioHint=''] Optional migration guidance when `'stdio'` is retired.
 * @returns {String} The validated transport value.
 * @throws {Error} With `code: 'UNSUPPORTED_TRANSPORT'`.
 */
export function assertSupportedTransportValue({
    transport,
    serverName,
    supportedTransports = ['stdio', 'streamable-http'],
    retiredStdioHint    = ''
}) {
    if (transport === 'sse') {
        throw Object.assign(new Error(
            `[${serverName}] Server transport "sse" was renamed to "streamable-http". ` +
            'Update the configured transport value before restarting the MCP server.'
        ), {code: 'UNSUPPORTED_TRANSPORT'});
    }

    if (!supportedTransports.includes(transport)) {
        const expected = supportedTransports.map(item => `"${item}"`).join(' or ');

        if (transport === 'stdio') {
            const hint = retiredStdioHint ? ` ${retiredStdioHint}` : '';

            throw Object.assign(new Error(
                `[${serverName}] Transport "stdio" is retired for this full-plane server; ` +
                `only ${expected} is supported.${hint}`
            ), {code: 'UNSUPPORTED_TRANSPORT'});
        }

        throw Object.assign(new Error(
            `[${serverName}] Unsupported server transport "${transport}". Expected ${expected}.`
        ), {code: 'UNSUPPORTED_TRANSPORT'});
    }

    return transport;
}

/**
 * @summary Creates a declarative `leaf(..., {parse})` env parser for `streamable-http`-only servers.
 *
 * Leaves unset/empty `env[envVarName]` as `undefined` so the leaf default (`'streamable-http'`)
 * applies, trims non-empty input, accepts `'streamable-http'`, and fails closed with
 * `UNSUPPORTED_TRANSPORT` for `'stdio'`, `'sse'`, or any other value.
 *
 * @param {Object} options
 * @param {String} options.serverName            Server metadata name for error context.
 * @param {String} [options.retiredStdioHint=''] Optional migration guidance when `'stdio'` is supplied.
 * @returns {Function} ConfigProvider `metadata.parse(envVarName, {env})` decoder.
 */
export function createStreamableHttpTransportParser({serverName, retiredStdioHint = ''}) {
    return (envVarName, {env = process.env} = {}) => {
        const rawValue = env[envVarName];

        if (rawValue === undefined || rawValue === null || rawValue === '') {
            return;
        }

        return assertSupportedTransportValue({
            transport          : String(rawValue).trim(),
            serverName,
            supportedTransports: ['streamable-http'],
            retiredStdioHint
        });
    };
}
