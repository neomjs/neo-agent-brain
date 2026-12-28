/**
 * @module ai/mcp/server/memory-core/helpers/standaloneUiServer
 * @summary Opt-in loopback-only (`127.0.0.1`) read-only HTTP server for `neo-memory-core ui`,
 * guarded by exact loopback `Host` validation and constant-time per-start bearer tokens.
 */

import fs              from 'node:fs';
import http            from 'node:http';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    generateLocalBearerToken,
    isLocalBearerToken,
    matchesLocalBearerToken
}                                           from '../../shared/helpers/localBearer.mjs';
import StandaloneSqliteIndex, {
    extractMetadataFacets,
    resolveTurnHarness
}                                           from '../../../../services/memory-core/helpers/standaloneSqliteIndex.mjs';

const __filename         = fileURLToPath(import.meta.url);
const DEFAULT_STATIC_DIR = path.resolve(path.dirname(__filename), '..', 'ui');

/**
 * Loopback interface address bound unconditionally by the standalone UI server.
 * @type {String}
 */
export const LOOPBACK_HOST = '127.0.0.1';

const SECURITY_HEADERS = Object.freeze({
    'Cache-Control'         : 'no-store',
    'Referrer-Policy'       : 'no-referrer',
    'X-Content-Type-Options': 'nosniff'
});

const MIME_TYPES = Object.freeze({
    '.css'  : 'text/css; charset=utf-8',
    '.html' : 'text/html; charset=utf-8',
    '.ico'  : 'image/x-icon',
    '.js'   : 'text/javascript; charset=utf-8',
    '.json' : 'application/json; charset=utf-8',
    '.mjs'  : 'text/javascript; charset=utf-8',
    '.png'  : 'image/png',
    '.svg'  : 'image/svg+xml',
    '.woff2': 'font/woff2'
});

const FALLBACK_INDEX_HTML = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <title>Neo Memory Core UI API</title>',
    '</head>',
    '<body>',
    '  <h1>Neo Memory Core Local Explorer</h1>',
    '  <p>Read-only localhost API is running on <code>127.0.0.1</code>.</p>',
    '  <ul>',
    '    <li><code>GET /api/sessions</code></li>',
    '    <li><code>GET /api/sessions/:id/turns</code></li>',
    '    <li><code>GET /api/search?q=&amp;agent=&amp;facet=&amp;limit=</code></li>',
    '    <li><code>GET /api/stats</code></li>',
    '  </ul>',
    '</body>',
    '</html>',
    ''
].join('\n');

/**
 * @summary Validates that the HTTP `Host` header strictly matches `127.0.0.1:<port>` or `localhost:<port>`.
 *
 * Rejecting foreign, missing, or wrong-port `Host` headers prevents DNS-rebinding pages in a user's
 * browser from reading private local memories over loopback.
 * @param {*} hostHeader Raw `req.headers.host` value.
 * @param {Number} expectedPort Bound TCP port of the local HTTP listener.
 * @returns {Boolean}
 */
export function isValidLoopbackHostHeader(hostHeader, expectedPort) {
    if (typeof hostHeader !== 'string' || !Number.isInteger(expectedPort) || expectedPort <= 0) {
        return false;
    }

    const normalized = hostHeader.trim().toLowerCase();
    return normalized === `127.0.0.1:${expectedPort}` || normalized === `localhost:${expectedPort}`;
}

/**
 * @summary Extracts a presented bearer token from `Authorization: Bearer <token>` or `?token=<token>`.
 *
 * When an `Authorization` header is present, it takes strict precedence without falling back to the
 * query string so an explicit invalid Bearer credential cannot be bypassed by a query parameter.
 * @param {import('node:http').IncomingMessage} req HTTP request.
 * @param {URL} parsedUrl Parsed request URL.
 * @returns {String|null}
 */
export function extractRequestToken(req, parsedUrl) {
    const authHeader = req?.headers?.authorization;

    if (typeof authHeader === 'string' && authHeader.length > 0) {
        const match = authHeader.match(/^Bearer\s+(\S+)$/i);
        return match ? match[1] : null;
    }

    const queryToken = parsedUrl.searchParams.get('token');
    return typeof queryToken === 'string' && queryToken.length > 0 ? queryToken : null;
}

/**
 * @summary Parses an optional integer query parameter, returning `undefined` when omitted or invalid.
 * @param {URLSearchParams} params Request query parameters.
 * @param {String} key Query key name.
 * @returns {Number|undefined}
 */
function parseOptionalIntParam(params, key) {
    const raw = params.get(key);
    if (raw === null || raw.trim() === '') {
        return undefined;
    }
    const parsed = Number(raw);
    return Number.isInteger(parsed) ? parsed : undefined;
}

/**
 * @summary Writes an empty response body with strict no-store and non-CORS security headers.
 * @param {import('node:http').ServerResponse} res HTTP response.
 * @param {Number} statusCode HTTP status code.
 * @param {Object<String,String>} [extraHeaders={}] Optional additional headers (e.g. `Allow`).
 */
function writeEmptyResponse(res, statusCode, extraHeaders = {}) {
    res.writeHead(statusCode, {
        ...SECURITY_HEADERS,
        ...extraHeaders
    });
    res.end();
}

/**
 * @summary Writes a UTF-8 JSON response while honoring `HEAD` requests without sending a response body.
 * @param {import('node:http').ServerResponse} res HTTP response.
 * @param {Number} statusCode HTTP status code.
 * @param {Object} payload JSON-serializable payload.
 * @param {Boolean} isHead Whether the request method is `HEAD`.
 */
function writeJsonResponse(res, statusCode, payload, isHead) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(statusCode, {
        ...SECURITY_HEADERS,
        'Content-Length': String(body.length),
        'Content-Type'  : 'application/json; charset=utf-8'
    });
    res.end(isHead ? undefined : body);
}

/**
 * @summary Resolves a static URL path strictly within `rootDir`, preventing traversal and symlink escapes.
 * @param {String} rootDir Allowed static root directory.
 * @param {String} relativePathname POSIX pathname relative to `rootDir`.
 * @returns {String|null} Contained file path or null when blocked/absent.
 */
function resolveSafeStaticFile(rootDir, relativePathname) {
    if (!rootDir || !fs.existsSync(rootDir)) {
        return null;
    }

    let decoded;
    try {
        decoded = decodeURIComponent(relativePathname);
    } catch {
        return null;
    }

    if (decoded.includes('\0') || decoded.includes('\\')) {
        return null;
    }

    const segments = decoded.split('/').filter(Boolean);
    if (segments.some(segment => segment === '..' || segment === '.')) {
        return null;
    }

    const canonicalRoot = fs.realpathSync(rootDir);
    const candidate     = path.resolve(canonicalRoot, ...segments);

    if (candidate !== canonicalRoot && !candidate.startsWith(`${canonicalRoot}${path.sep}`)) {
        return null;
    }

    if (!fs.existsSync(candidate)) {
        return null;
    }

    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== canonicalRoot && !realTarget.startsWith(`${canonicalRoot}${path.sep}`)) {
        return null;
    }

    let stat;
    try {
        stat = fs.statSync(realTarget);
    } catch {
        return null;
    }

    return stat.isFile() ? realTarget : null;
}

/**
 * @summary Serves a verified static file with strict security headers and `HEAD` support.
 * @param {import('node:http').ServerResponse} res HTTP response.
 * @param {String} filePath Absolute verified file path.
 * @param {Boolean} isHead Whether the request method is `HEAD`.
 */
function serveStaticFile(res, filePath, isHead) {
    const ext         = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const body        = fs.readFileSync(filePath);

    res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Length': String(body.length),
        'Content-Type'  : contentType
    });
    res.end(isHead ? undefined : body);
}

/**
 * @summary Starts the opt-in read-only localhost HTTP server for `neo-memory-core ui`.
 *
 * Binds exclusively to `127.0.0.1` on an ephemeral free port (or explicit validated `--port`),
 * generates a fresh 32-byte per-start token via {@link generateLocalBearerToken}, and enforces exact
 * loopback `Host` checks (`403`), constant-time token checks (`401`), and `GET`/`HEAD`-only access (`405`)
 * across all JSON API and static asset routes.
 *
 * @param {Object} [options={}]
 * @param {String} [options.indexPath] Absolute path to standalone `index.sqlite` (required when `sqliteIndex` is omitted).
 * @param {String} [options.walDir] Absolute path to standalone WAL directory (required when `sqliteIndex` is omitted).
 * @param {StandaloneSqliteIndex} [options.sqliteIndex] Optional pre-opened index instance (caller retains ownership).
 * @param {String} [options.workspace='*'] Default workspace filter when requests omit `?workspace=`.
 * @param {Number} [options.port=0] TCP port (`0` selects an ephemeral OS port).
 * @param {String} [options.token] Optional canonical 32-byte local bearer token for deterministic tests.
 * @param {String} [options.staticRoot] Optional UI static asset root (defaults to sibling `ui/` directory).
 * @param {String|null} [options.nodeModulesRoot=null] Optional `node_modules` directory exposing read-only `/node_modules/neo.mjs/*`.
 * @returns {Promise<{baseUrl: String, close: Function, host: String, port: Number, server: import('node:http').Server, sqliteIndex: StandaloneSqliteIndex, token: String, url: String}>}
 */
export async function startStandaloneUiServer({
    indexPath,
    walDir,
    sqliteIndex,
    workspace       = '*',
    port            = 0,
    token,
    staticRoot      = DEFAULT_STATIC_DIR,
    nodeModulesRoot = null
} = {}) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new RangeError(`standaloneUiServer: port must be an integer between 0 and 65535; received "${port}".`);
    }

    const sessionToken = token ?? generateLocalBearerToken();
    if (!isLocalBearerToken(sessionToken)) {
        throw new TypeError('standaloneUiServer: token must be a canonical 32-byte unpadded-base64url local bearer token.');
    }

    const ownsIndex   = !sqliteIndex;
    const activeIndex = sqliteIndex ?? new StandaloneSqliteIndex({indexPath, walDir});
    const defaultWs   = typeof workspace === 'string' && workspace.trim() ? workspace.trim() : '*';
    let   boundPort   = port;

    const server = http.createServer({requireHostHeader: false}, (req, res) => {
        if (!isValidLoopbackHostHeader(req.headers?.host, boundPort)) {
            writeEmptyResponse(res, 403);
            return;
        }

        let parsedUrl;
        try {
            parsedUrl = new URL(req.url || '/', `http://${LOOPBACK_HOST}:${boundPort}`);
        } catch {
            writeEmptyResponse(res, 400);
            return;
        }

        const presentedToken = extractRequestToken(req, parsedUrl);
        if (!matchesLocalBearerToken(presentedToken, sessionToken)) {
            writeEmptyResponse(res, 401);
            return;
        }

        const method = String(req.method || '').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
            writeEmptyResponse(res, 405, {Allow: 'GET, HEAD'});
            return;
        }

        const isHead             = method === 'HEAD';
        const pathname           = parsedUrl.pathname;
        const params             = parsedUrl.searchParams;
        const effectiveWorkspace = params.get('workspace')?.trim() || defaultWs;

        if (pathname === '/api/sessions') {
            const payload = activeIndex.listSessions({
                workspace: effectiveWorkspace,
                agent    : params.get('agent')   ?? undefined,
                harness  : params.get('harness') ?? undefined,
                limit    : parseOptionalIntParam(params, 'limit'),
                offset   : parseOptionalIntParam(params, 'offset')
            });
            writeJsonResponse(res, 200, payload, isHead);
            return;
        }

        const sessionTurnsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/turns$/);
        if (sessionTurnsMatch) {
            let sessionId;
            try {
                sessionId = decodeURIComponent(sessionTurnsMatch[1]);
            } catch {
                writeJsonResponse(res, 400, {error: 'Invalid session identifier encoding'}, isHead);
                return;
            }

            const raw = activeIndex.getSessionMemories({
                sessionId,
                workspace: effectiveWorkspace,
                limit    : parseOptionalIntParam(params, 'limit'),
                offset   : parseOptionalIntParam(params, 'offset')
            });
            const turns = raw.memories.map(memory => ({
                ...memory,
                harness: resolveTurnHarness(memory, memory.metadata),
                facets : extractMetadataFacets(memory.metadata)
            }));

            writeJsonResponse(res, 200, {
                sessionId: raw.sessionId,
                workspace: raw.workspace,
                count    : raw.count,
                total    : raw.total,
                limit    : raw.limit,
                offset   : raw.offset,
                turns
            }, isHead);
            return;
        }

        if (pathname === '/api/search') {
            const payload = activeIndex.searchUiMemories({
                query    : params.get('q')       ?? '',
                workspace: effectiveWorkspace,
                agent    : params.get('agent')   ?? undefined,
                harness  : params.get('harness') ?? undefined,
                facet    : params.get('facet')   ?? undefined,
                limit    : parseOptionalIntParam(params, 'limit'),
                offset   : parseOptionalIntParam(params, 'offset')
            });
            writeJsonResponse(res, 200, payload, isHead);
            return;
        }

        if (pathname === '/api/stats') {
            const payload = activeIndex.getExplorerStats({
                workspace: effectiveWorkspace
            });
            writeJsonResponse(res, 200, payload, isHead);
            return;
        }

        if (pathname === '/api' || pathname.startsWith('/api/')) {
            writeJsonResponse(res, 404, {error: 'Not found'}, isHead);
            return;
        }

        if (nodeModulesRoot && pathname.startsWith('/node_modules/neo.mjs/')) {
            const neoRoot  = path.join(nodeModulesRoot, 'neo.mjs');
            const relPath  = pathname.slice('/node_modules/neo.mjs/'.length);
            const resolved = resolveSafeStaticFile(neoRoot, relPath);
            if (resolved) {
                serveStaticFile(res, resolved, isHead);
                return;
            }
            writeEmptyResponse(res, 404);
            return;
        }

        const relStaticPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolvedFile  = resolveSafeStaticFile(staticRoot, relStaticPath);

        if (resolvedFile) {
            serveStaticFile(res, resolvedFile, isHead);
            return;
        }

        if (pathname === '/' || pathname === '/index.html') {
            const body = Buffer.from(FALLBACK_INDEX_HTML, 'utf8');
            res.writeHead(200, {
                ...SECURITY_HEADERS,
                'Content-Length': String(body.length),
                'Content-Type'  : 'text/html; charset=utf-8'
            });
            res.end(isHead ? undefined : body);
            return;
        }

        writeEmptyResponse(res, 404);
    });

    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, LOOPBACK_HOST, () => {
                server.off('error', reject);
                resolve();
            });
        });
    } catch (error) {
        if (ownsIndex) {
            activeIndex.close();
        }
        throw error;
    }

    const address = server.address();
    boundPort     = typeof address === 'object' && address ? address.port : port;

    const baseUrl = `http://${LOOPBACK_HOST}:${boundPort}`;
    const url     = `${baseUrl}/?token=${sessionToken}`;
    let   closed  = false;

    const close = async () => {
        if (closed) {
            return;
        }
        closed = true;

        await new Promise(resolve => {
            server.closeAllConnections?.();
            server.close(() => resolve());
        });

        if (ownsIndex) {
            activeIndex.close();
        }
    };

    return {
        baseUrl,
        close,
        host       : LOOPBACK_HOST,
        port       : boundPort,
        server,
        sqliteIndex: activeIndex,
        token      : sessionToken,
        url
    };
}

export default startStandaloneUiServer;
