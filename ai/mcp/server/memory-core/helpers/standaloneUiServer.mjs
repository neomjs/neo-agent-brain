/**
 * @module ai/mcp/server/memory-core/helpers/standaloneUiServer
 * @summary Opt-in loopback-only (`127.0.0.1`) read-only HTTP server for `neo-memory-core ui`,
 * guarded by exact loopback `Host` validation and constant-time per-start bearer tokens.
 */

import fs              from 'node:fs';
import http            from 'node:http';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import Neo             from 'neo.mjs/src/Neo.mjs';
import Base            from 'neo.mjs/src/core/Base.mjs';
import 'neo.mjs/src/manager/Instance.mjs';
import {
    generateLocalBearerToken,
    isLocalBearerToken,
    matchesLocalBearerToken
}                                      from '../../shared/helpers/localBearer.mjs';
import StandaloneSqliteIndex, {
    extractMetadataFacets,
    resolveTurnHarness
}                                      from '../../../../services/memory-core/helpers/standaloneSqliteIndex.mjs';

const __filename         = fileURLToPath(import.meta.url);
const DEFAULT_STATIC_DIR = path.resolve(path.dirname(__filename), '..', 'ui');

/**
 * Loopback interface address bound unconditionally by the standalone UI server.
 * @type {String}
 */
export const LOOPBACK_HOST = '127.0.0.1';

/**
 * HttpOnly SameSite=Strict loopback cookie minted on authenticated HTML shell boot with its own
 * independent random 32-byte secret so browser ES module, stylesheet, and Web Worker subresources
 * authenticate without exposing or sharing the `/api/*` bearer token across loopback ports.
 * API routes (`/api/*`) strictly require `Authorization: Bearer <token>` or `?token=<token>` and
 * refuse this cookie value everywhere.
 * @type {String}
 */
export const UI_SESSION_COOKIE_NAME = 'neo_mc_ui_token';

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
    '    <li><code>GET /api/search?q=&amp;session=&amp;agent=&amp;harness=&amp;facet=&amp;limit=</code></li>',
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
 * @summary Extracts the loopback static-asset session token from `Cookie` headers, if present.
 * @param {import('node:http').IncomingMessage} req HTTP request.
 * @returns {String|null}
 */
export function extractCookieToken(req) {
    const cookieHeader = req?.headers?.cookie;

    if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
        return null;
    }

    const prefix = `${UI_SESSION_COOKIE_NAME}=`;

    for (const part of cookieHeader.split(';')) {
        const trimmed = part.trim();
        if (trimmed.startsWith(prefix)) {
            const value = trimmed.slice(prefix.length).trim();
            return value.length > 0 ? value : null;
        }
    }

    return null;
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
 * @param {Object<String,String>} [extraHeaders={}] Optional response headers (e.g. `Set-Cookie`).
 */
function serveStaticFile(res, filePath, isHead, extraHeaders = {}) {
    const ext         = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const body        = fs.readFileSync(filePath);

    res.writeHead(200, {
        ...SECURITY_HEADERS,
        ...extraHeaders,
        'Content-Length': String(body.length),
        'Content-Type'  : contentType
    });
    res.end(isHead ? undefined : body);
}

/**
 * @summary Replaceable Neo lifecycle owner for the opt-in `neo-memory-core ui` loopback HTTP server.
 *
 * Owns the bound `node:http` server, optional self-created `StandaloneSqliteIndex`, per-start local
 * bearer credential, and a single shared shutdown completion promise so concurrent `close()` callers
 * all wait until the listener and owned SQLite handle have finished closing.
 *
 * @class Neo.ai.mcp.server.memory-core.helpers.StandaloneUiServer
 * @extends Neo.core.Base
 */
class StandaloneUiServer extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.mcp.server.memory-core.helpers.StandaloneUiServer'
         * @protected
         */
        className: 'Neo.ai.mcp.server.memory-core.helpers.StandaloneUiServer',
        /**
         * Absolute path to standalone `index.sqlite` (used when `sqliteIndex` is not injected).
         * @member {String|null} indexPath=null
         */
        indexPath: null,
        /**
         * Optional `node_modules` directory exposing read-only `/node_modules/neo.mjs/*`.
         * @member {String|null} nodeModulesRoot=null
         */
        nodeModulesRoot: null,
        /**
         * Requested TCP port (`0` selects an ephemeral OS port on `127.0.0.1`).
         * @member {Number} port=0
         */
        port: 0,
        /**
         * Optional caller-owned `StandaloneSqliteIndex` instance; left open on `close()`.
         * @member {StandaloneSqliteIndex|null} sqliteIndex=null
         */
        sqliteIndex: null,
        /**
         * Static asset root for the local explorer shell.
         * @member {String} staticRoot
         */
        staticRoot: DEFAULT_STATIC_DIR,
        /**
         * Optional canonical 32-byte local bearer token (generated automatically when omitted).
         * @member {String|null} token=null
         */
        token: null,
        /**
         * Absolute path to standalone WAL directory (used when `sqliteIndex` is not injected).
         * @member {String|null} walDir=null
         */
        walDir: null,
        /**
         * Default workspace filter when requests omit `?workspace=`.
         * @member {String} workspace='*'
         */
        workspace: '*'
    }

    baseUrl      = null
    closePromise = null
    cookieToken  = null
    host         = LOOPBACK_HOST
    ownsIndex    = false
    server       = null
    startPromise = null
    url          = null

    /**
     * @summary Creates the loopback HTTP server with `requireHostHeader: false` so omitted-Host requests reach the `403` guard.
     * @returns {import('node:http').Server}
     * @protected
     */
    createHttpServer() {
        return http.createServer({requireHostHeader: false}, (req, res) => {
            this.handleRequest(req, res);
        });
    }

    /**
     * @summary Enforces loopback `Host` (`403`), bearer/query token (`401`), `GET`/`HEAD` (`405`), and dispatches read-only routes.
     * @param {import('node:http').IncomingMessage} req Incoming request.
     * @param {import('node:http').ServerResponse} res Outgoing response.
     * @protected
     */
    handleRequest(req, res) {
        const boundPort = this.port;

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

        const pathname              = parsedUrl.pathname;
        const isApiRoute            = pathname === '/api' || pathname.startsWith('/api/');
        const hasExplicitCredential = (typeof req.headers?.authorization === 'string' && req.headers.authorization.length > 0)
            || parsedUrl.searchParams.has('token');
        const explicitToken         = extractRequestToken(req, parsedUrl);
        const authorized            = (isApiRoute || hasExplicitCredential)
            ? matchesLocalBearerToken(explicitToken, this.token)
            : matchesLocalBearerToken(extractCookieToken(req), this.cookieToken);

        if (!authorized) {
            writeEmptyResponse(res, 401);
            return;
        }

        const method = String(req.method || '').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
            writeEmptyResponse(res, 405, {Allow: 'GET, HEAD'});
            return;
        }

        const isHead             = method === 'HEAD';
        const params             = parsedUrl.searchParams;
        const defaultWs          = typeof this.workspace === 'string' && this.workspace.trim() ? this.workspace.trim() : '*';
        const effectiveWorkspace = params.get('workspace')?.trim() || defaultWs;
        const activeIndex        = this.sqliteIndex;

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
                session  : params.get('session') ?? undefined,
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

        if (this.nodeModulesRoot && pathname.startsWith('/node_modules/neo.mjs/')) {
            const neoRoot  = path.join(this.nodeModulesRoot, 'neo.mjs');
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
        const resolvedFile  = resolveSafeStaticFile(this.staticRoot, relStaticPath);
        const bootHeaders   = (pathname === '/' || pathname === '/index.html') && hasExplicitCredential
            ? {'Set-Cookie': `${UI_SESSION_COOKIE_NAME}=${this.cookieToken}; HttpOnly; SameSite=Strict; Path=/`}
            : {};

        if (resolvedFile) {
            serveStaticFile(res, resolvedFile, isHead, bootHeaders);
            return;
        }

        if (pathname === '/' || pathname === '/index.html') {
            const body = Buffer.from(FALLBACK_INDEX_HTML, 'utf8');
            res.writeHead(200, {
                ...SECURITY_HEADERS,
                ...bootHeaders,
                'Content-Length': String(body.length),
                'Content-Type'  : 'text/html; charset=utf-8'
            });
            res.end(isHead ? undefined : body);
            return;
        }

        writeEmptyResponse(res, 404);
    }

    /**
     * @summary Opens an owned index if needed, binds strictly to `127.0.0.1`, and cleans up on startup failure.
     * @returns {Promise<StandaloneUiServer>}
     */
    start() {
        if (this.startPromise) {
            return this.startPromise;
        }

        this.startPromise = this.performStart();
        return this.startPromise;
    }

    /**
     * @summary Internal startup sequence invoked once by {@link #start}.
     * @returns {Promise<StandaloneUiServer>}
     * @protected
     */
    async performStart() {
        if (!Number.isInteger(this.port) || this.port < 0 || this.port > 65535) {
            throw new RangeError(`standaloneUiServer: port must be an integer between 0 and 65535; received "${this.port}".`);
        }

        const sessionToken = this.token ?? generateLocalBearerToken();
        if (!isLocalBearerToken(sessionToken)) {
            throw new TypeError('standaloneUiServer: token must be a canonical 32-byte unpadded-base64url local bearer token.');
        }

        let cookieToken = generateLocalBearerToken();
        while (cookieToken === sessionToken) {
            cookieToken = generateLocalBearerToken();
        }

        this.token       = sessionToken;
        this.cookieToken = cookieToken;

        if (!this.sqliteIndex) {
            this.sqliteIndex = new StandaloneSqliteIndex({
                indexPath: this.indexPath,
                walDir   : this.walDir
            });
            this.ownsIndex = true;
        }

        const server = this.createHttpServer();
        this.server  = server;

        try {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(this.port, LOOPBACK_HOST, () => {
                    server.off('error', reject);
                    resolve();
                });
            });
        } catch (error) {
            this.server = null;
            if (this.ownsIndex && this.sqliteIndex) {
                this.sqliteIndex.close();
                this.sqliteIndex = null;
                this.ownsIndex   = false;
            }
            throw error;
        }

        const address = server.address();
        this.port     = typeof address === 'object' && address ? address.port : this.port;
        this.baseUrl  = `http://${LOOPBACK_HOST}:${this.port}`;
        this.url      = `${this.baseUrl}/?token=${this.token}`;

        return this;
    }

    /**
     * @summary Closes the HTTP listener and any server-owned SQLite handle, sharing one completion promise across concurrent callers.
     * @returns {Promise<void>}
     */
    close() {
        if (this.closePromise) {
            return this.closePromise;
        }

        this.closePromise = this.performClose();
        return this.closePromise;
    }

    /**
     * @summary Internal shutdown sequence invoked once by {@link #close}.
     * @returns {Promise<void>}
     * @protected
     */
    async performClose() {
        const activeServer = this.server;
        this.server        = null;

        if (activeServer) {
            await new Promise(resolve => {
                activeServer.closeAllConnections?.();
                activeServer.close(() => resolve());
            });
        }

        if (this.ownsIndex && this.sqliteIndex) {
            this.sqliteIndex.close();
            this.sqliteIndex = null;
            this.ownsIndex   = false;
        }
    }

    /**
     * @summary Releases listener and owned SQLite resources when the Neo instance is destroyed.
     * @param {...*} args
     * @override
     */
    destroy(...args) {
        this.close().catch(() => {});
        super.destroy(...args);
    }
}

const RegisteredStandaloneUiServer = Neo.setupClass(StandaloneUiServer);

/**
 * @summary Thin factory constructing and starting one {@link StandaloneUiServer} lifecycle owner.
 * @param {Object} [options={}] Configuration forwarded to {@link StandaloneUiServer}, plus optional `ServerClass` override.
 * @returns {Promise<StandaloneUiServer>}
 */
export async function startStandaloneUiServer({ServerClass = RegisteredStandaloneUiServer, ...config} = {}) {
    const instance = Neo.create(ServerClass, config);

    try {
        await instance.start();
        return instance;
    } catch (error) {
        instance.destroy();
        throw error;
    }
}

export {RegisteredStandaloneUiServer as StandaloneUiServer};
export default RegisteredStandaloneUiServer;
