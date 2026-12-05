import http from 'node:http';

/**
 * @module ai/services/fleet/loopbackPlaneIngress
 * @summary Loopback-only HTTP path router fronting locally supervised Memory Core (`/mc/*`) and
 * Knowledge Base (`/kb/*`) MCP servers in packaged own mode (`<base>/mc/mcp`, `<base>/kb/mcp`).
 * Pure Node `node:http` with zero Neo imports so both packaged Electron main-process supervision
 * and unit harnesses can embed or import it directly.
 */

const
    ALLOWED_LOOPBACK_HOSTS     = new Set(['127.0.0.1', 'localhost', '::1']),
    ALLOWED_LOOPBACK_URL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * @summary Validates and canonicalizes a locally supervised own-mode HTTP plane base URL.
 * Accepts plain `http:` root origins on exact loopback hosts only, with no embedded credentials,
 * path prefix, query string, or hash fragment, so own-mode seat-token minting can never bind to
 * a remote, prefixed, or untrusted origin.
 * @param {*} candidateUrl Candidate `fleet.localPlaneBase` value.
 * @returns {String|null} Canonical root origin without trailing slash, or `null` when invalid.
 */
export function normalizeLoopbackPlaneBase(candidateUrl) {
    if (typeof candidateUrl !== 'string' || candidateUrl.trim() === '') return null;

    let url;

    try {
        url = new URL(candidateUrl.trim())
    } catch {
        return null
    }

    if (url.protocol !== 'http:' || url.username || url.password) return null;
    if (!ALLOWED_LOOPBACK_URL_HOSTS.has(url.hostname)) return null;
    if ((url.pathname !== '' && url.pathname !== '/') || url.search !== '' || url.hash !== '') return null;
    if (url.href !== `${url.origin}/`) return null;

    return url.origin
}

/**
 * @summary Validates and returns a canonical root loopback origin for `fleet.localPlaneBase`,
 * throwing a redacted diagnostic error without echoing raw input or embedded credentials.
 * @param {*} candidateUrl Candidate `fleet.localPlaneBase` value.
 * @returns {String} Canonical root origin without trailing slash.
 */
export function assertLoopbackPlaneBase(candidateUrl) {
    const normalized = normalizeLoopbackPlaneBase(candidateUrl);

    if (!normalized) {
        throw new Error('[fleet] fleet.localPlaneBase must be a plain http:// root loopback origin (127.0.0.1, localhost, or [::1]) without credentials, path prefix, query, or fragment.')
    }

    return normalized
}

/**
 * @summary Validates a TCP port within an inclusive range.
 * @param {*} value Candidate port value.
 * @param {String} name Parameter label for error messages.
 * @param {Number} min Minimum allowed port.
 * @param {Number} max Maximum allowed port.
 * @returns {Number} Validated integer port.
 * @private
 */
function assertPort(value, name, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new RangeError(`loopbackPlaneIngress: '${name}' must be an integer in [${min}, ${max}].`)
    }

    return value
}

/**
 * @summary Resolves the upstream target port and stripped request path for an ingress request URL.
 * @param {String|undefined} url Incoming HTTP request URL.
 * @param {Number} mcPort Loopback Memory Core port.
 * @param {Number|null} kbPort Optional loopback Knowledge Base port.
 * @returns {{targetPort: Number, upstreamPath: String}|null}
 * @private
 */
function resolveUpstreamRoute(url, mcPort, kbPort) {
    if (typeof url !== 'string') return null;
    if (url.startsWith('/mc/')) return {targetPort: mcPort, upstreamPath: url.slice('/mc'.length)};
    if (kbPort != null && url.startsWith('/kb/')) return {targetPort: kbPort, upstreamPath: url.slice('/kb'.length)};

    return null
}

/**
 * @summary Starts a loopback-only HTTP ingress server that routes `/mc/*` and `/kb/*` to local
 * Memory Core and Knowledge Base ports while streaming both request and SSE response bodies.
 * @param {Object} options
 * @param {Number} options.mcPort Local TCP port of the Memory Core HTTP server (1..65535).
 * @param {Number|null} [options.kbPort=null] Optional local TCP port of the Knowledge Base HTTP server (1..65535).
 * @param {String} [options.host='127.0.0.1'] Loopback bind host (`127.0.0.1`, `localhost`, or `::1`).
 * @param {Number} [options.port=0] Loopback bind port (0 for ephemeral).
 * @returns {Promise<{host: String, port: Number, baseUrl: String, close: Function}>}
 */
export async function startLoopbackPlaneIngress({mcPort, kbPort = null, host = '127.0.0.1', port = 0} = {}) {
    if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
        throw new Error(`loopbackPlaneIngress: non-loopback host '${String(host)}' is forbidden.`)
    }

    assertPort(mcPort, 'mcPort', 1, 65535);
    if (kbPort !== null && kbPort !== undefined) assertPort(kbPort, 'kbPort', 1, 65535);
    assertPort(port, 'port', 0, 65535);

    const normalizedKbPort = kbPort ?? null;

    const server = http.createServer((request, response) => {
        const route = resolveUpstreamRoute(request.url, mcPort, normalizedKbPort);

        if (!route) {
            response.writeHead(404).end();
            return
        }

        const upstream = http.request({
            host   : '127.0.0.1',
            port   : route.targetPort,
            method : request.method,
            path   : route.upstreamPath,
            headers: {...request.headers, host: `127.0.0.1:${route.targetPort}`}
        }, reply => {
            response.writeHead(reply.statusCode ?? 502, reply.headers);
            response.flushHeaders();
            reply.on('error', () => response.destroy());
            reply.pipe(response)
        });

        upstream.on('error', () => {
            if (response.headersSent) response.destroy();
            else response.writeHead(502).end()
        });

        request.on('error', () => upstream.destroy());
        response.on('close', () => {
            if (!response.writableEnded) upstream.destroy()
        });

        request.pipe(upstream)
    });

    await new Promise((resolve, reject) => {
        const onError = error => {
            server.off('listening', onListening);
            reject(error)
        };
        const onListening = () => {
            server.off('error', onError);
            resolve()
        };

        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host)
    });

    const address = server.address();

    return {
        host,
        port   : address.port,
        baseUrl: `http://${host === '::1' ? '[::1]' : host}:${address.port}`,
        close  : () => new Promise((resolve, reject) => {
            if (!server.listening) {
                resolve();
                return
            }

            server.close(error => error ? reject(error) : resolve());
            server.closeAllConnections?.()
        })
    }
}

export default startLoopbackPlaneIngress;
