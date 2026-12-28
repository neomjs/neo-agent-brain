import {test, expect}         from '@playwright/test';
import {Client}               from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {spawn}                from 'node:child_process';
import fs                     from 'node:fs';
import http                   from 'node:http';
import os                     from 'node:os';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';
import Neo                    from 'neo.mjs/src/Neo.mjs';
import {appendWalMemory}      from '../../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs';
import StandaloneSqliteIndex  from '../../../../../../../ai/services/memory-core/helpers/standaloneSqliteIndex.mjs';
import {
    DEFAULT_STANDALONE_PLANE_ID,
    formatStandaloneHelp,
    parseStandaloneArgs
}                                     from '../../../../../../../ai/mcp/server/memory-core/standalone.mjs';
import {
    LOOPBACK_HOST,
    StandaloneUiServer,
    UI_SESSION_COOKIE_NAME,
    extractRequestToken,
    isValidLoopbackHostHeader,
    startStandaloneUiServer
}                                     from '../../../../../../../ai/mcp/server/memory-core/helpers/standaloneUiServer.mjs';
import {generateLocalBearerToken}     from '../../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';

const STANDALONE_BIN = fileURLToPath(
    new URL('../../../../../../../ai/mcp/server/memory-core/standalone.mjs', import.meta.url)
);

/**
 * @summary Creates an isolated temporary directory removed by the caller's `finally` block.
 * @param {String} prefix Directory prefix.
 * @returns {String}
 */
function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * @summary Issues a raw `node:http` request with explicit `Host` header control (including omitted `Host`).
 * @param {Object} options
 * @param {Number} options.port Target loopback TCP port.
 * @param {String} [options.method='GET'] HTTP method.
 * @param {String} [options.path='/'] Request path and query string.
 * @param {Object<String,String>} [options.headers={}] Explicit request headers.
 * @param {Boolean} [options.omitHost=false] Strip the automatic `Host` header before transmitting.
 * @returns {Promise<{body: String, headers: Object, statusCode: Number}>}
 */
function rawLoopbackRequest({
    port,
    method   = 'GET',
    path: reqPath = '/',
    headers  = {},
    omitHost = false
}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host   : LOOPBACK_HOST,
            port,
            method,
            path   : reqPath,
            headers,
            setHost: !omitHost
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                statusCode: res.statusCode,
                headers   : res.headers,
                body      : Buffer.concat(chunks).toString('utf8')
            }));
        });

        req.on('error', reject);
        req.end();
    });
}

/**
 * @summary Seeds a standalone WAL directory with multi-session, multi-harness, and facet-tagged turns.
 * @param {String} walDir Target WAL directory.
 * @returns {Promise<void>}
 */
async function seedSampleMemories(walDir) {
    const baseTs = Date.UTC(2026, 11, 27, 12, 0, 0);

    await appendWalMemory({
        id             : 'turn-1',
        timestamp      : baseTs,
        workspace      : 'org/alpha',
        workspaceSource: 'explicit-slug',
        metadata       : {
            sessionId: 'sess-alpha',
            agent    : 'claude-code',
            harness  : 'claude-code',
            model    : 'claude-opus',
            prompt   : 'Decide on SQLite WAL watermark strategy for standalone indexing.',
            thought  : 'Byte watermark per segment prevents full re-scan on every read.',
            response : 'Adopted stat.size watermark persisted in index_meta.',
            decisions: ['Persist per-segment byte watermark in index_meta'],
            artifacts: ['ai/services/memory-core/helpers/standaloneSqliteIndex.mjs']
        },
        document              : 'Decide on SQLite WAL watermark strategy for standalone indexing.',
        graphProjectionVersion: 1
    }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});

    await appendWalMemory({
        id             : 'turn-2',
        timestamp      : baseTs + 60_000,
        workspace      : 'org/alpha',
        workspaceSource: 'explicit-slug',
        metadata       : {
            sessionId: 'sess-alpha',
            agent    : 'codex-cli',
            harness  : 'codex-cli',
            model    : 'gpt-6',
            prompt   : 'Fix DNS rebinding failure on local preview port.',
            thought  : 'Loopback bind alone is bypassable without Host and token validation.',
            response : 'Enforced strict Host header check and constant-time bearer verification.',
            failures : ['Foreign Host header bypassed bare 127.0.0.1 bind']
        },
        document              : 'Fix DNS rebinding failure on local preview port.',
        graphProjectionVersion: 1
    }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});

    await appendWalMemory({
        id             : 'turn-3',
        timestamp      : baseTs + 120_000,
        workspace      : 'org/beta',
        workspaceSource: 'explicit-slug',
        metadata       : {
            sessionId: 'sess-beta',
            agent    : 'antigravity',
            harness  : 'antigravity',
            model    : 'gemini-4',
            prompt   : 'Document standalone UI launch URL contract.',
            thought  : 'Tokenized loopback URL avoids persistent credentials on disk.',
            response : 'Logged http://127.0.0.1:<port>/?token=<token> on startup.',
            decisions: ['Keep UI bearer token ephemeral per server start'],
            artifacts: ['ai/mcp/server/memory-core/helpers/standaloneUiServer.mjs']
        },
        document              : 'Document standalone UI launch URL contract.',
        graphProjectionVersion: 1
    }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});
}

test.describe('Standalone Memory Core UI Server', () => {
    test('enforces strict loopback Host (403), constant-time token (401), read-only methods (405), and non-CORS no-store headers', async () => {
        const tempRoot  = makeTempDir('mc-ui-security-');
        const walDir    = path.join(tempRoot, 'wal');
        const indexPath = path.join(tempRoot, 'index.sqlite');
        const staticDir = path.join(tempRoot, 'ui');
        const secretDir = path.join(tempRoot, 'outside-secret.txt');

        fs.mkdirSync(staticDir, {recursive: true});
        fs.writeFileSync(path.join(staticDir, 'index.html'), '<h1>Static Shell</h1>\n', 'utf8');
        fs.writeFileSync(path.join(staticDir, 'app.mjs'), 'export const loaded = true;\n', 'utf8');
        fs.writeFileSync(secretDir, 'TOP_SECRET_OUTSIDE_STATIC_ROOT', 'utf8');

        await seedSampleMemories(walDir);

        const handle = await startStandaloneUiServer({
            indexPath,
            walDir,
            staticRoot: staticDir
        });

        try {
            expect(handle.host).toBe('127.0.0.1');
            expect(handle.port).toBeGreaterThan(0);
            expect(handle.url).toBe(`http://127.0.0.1:${handle.port}/?token=${handle.token}`);

            // Unit check of Host validation helper
            expect(isValidLoopbackHostHeader(`127.0.0.1:${handle.port}`, handle.port)).toBe(true);
            expect(isValidLoopbackHostHeader(`localhost:${handle.port}`, handle.port)).toBe(true);
            expect(isValidLoopbackHostHeader(`LOCALHOST:${handle.port}`, handle.port)).toBe(true);
            expect(isValidLoopbackHostHeader(`evil.com:${handle.port}`, handle.port)).toBe(false);
            expect(isValidLoopbackHostHeader(`127.0.0.1.evil.com:${handle.port}`, handle.port)).toBe(false);
            expect(isValidLoopbackHostHeader(`127.0.0.1:${handle.port + 1}`, handle.port)).toBe(false);
            expect(isValidLoopbackHostHeader('', handle.port)).toBe(false);

            // Unit check of Authorization precedence over query token
            const urlWithToken = new URL(`http://127.0.0.1:${handle.port}/api/stats?token=${handle.token}`);
            expect(extractRequestToken({headers: {authorization: 'Bearer wrong-token'}}, urlWithToken)).toBe('wrong-token');
            expect(extractRequestToken({headers: {}}, urlWithToken)).toBe(handle.token);

            // 1. Missing Host -> 403 with empty body
            const missingHost = await rawLoopbackRequest({
                port    : handle.port,
                path    : `/api/sessions?token=${handle.token}`,
                omitHost: true
            });
            expect(missingHost.statusCode).toBe(403);
            expect(missingHost.body).toBe('');
            expect(missingHost.headers['cache-control']).toBe('no-store');
            expect(missingHost.headers['access-control-allow-origin']).toBeUndefined();

            // 2. Foreign Host / DNS rebinding host -> 403 with empty body
            for (const badHost of [
                `evil.example:${handle.port}`,
                `127.0.0.1.evil.example:${handle.port}`,
                `localhost.evil.example:${handle.port}`,
                `127.0.0.1:${handle.port + 1}`
            ]) {
                const res = await rawLoopbackRequest({
                    port   : handle.port,
                    path   : `/api/sessions?token=${handle.token}`,
                    headers: {Host: badHost}
                });
                expect(res.statusCode, `foreign Host ${badHost} must be rejected`).toBe(403);
                expect(res.body).toBe('');
                expect(res.headers['access-control-allow-origin']).toBeUndefined();
            }

            // 3. Missing or invalid token -> 401 with empty body on both API and static routes
            const wrongValidToken = generateLocalBearerToken();
            const unauthCases     = [
                {path: '/api/sessions', headers: {Host: `127.0.0.1:${handle.port}`}},
                {path: '/api/sessions?token=not-a-valid-token', headers: {Host: `127.0.0.1:${handle.port}`}},
                {path: `/api/sessions?token=${wrongValidToken}`, headers: {Host: `127.0.0.1:${handle.port}`}},
                {
                    path   : '/api/stats',
                    headers: {
                        Host         : `127.0.0.1:${handle.port}`,
                        Authorization: `Bearer ${wrongValidToken}`
                    }
                },
                {
                    // Explicit bad Bearer must NOT silently fall back to valid ?token=
                    path   : `/api/stats?token=${handle.token}`,
                    headers: {
                        Host         : `127.0.0.1:${handle.port}`,
                        Authorization: `Bearer ${wrongValidToken}`
                    }
                },
                {path: '/app.mjs', headers: {Host: `127.0.0.1:${handle.port}`}}
            ];

            for (const reqCase of unauthCases) {
                const res = await rawLoopbackRequest({port: handle.port, ...reqCase});
                expect(res.statusCode, `unauthenticated ${reqCase.path} must return 401`).toBe(401);
                expect(res.body).toBe('');
                expect(res.headers['cache-control']).toBe('no-store');
                expect(res.headers['access-control-allow-origin']).toBeUndefined();
            }

            // 4. Non-GET/HEAD methods -> 405 with Allow: GET, HEAD and empty body
            for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
                const res = await rawLoopbackRequest({
                    port   : handle.port,
                    method,
                    path   : '/api/sessions',
                    headers: {
                        Host         : `127.0.0.1:${handle.port}`,
                        Authorization: `Bearer ${handle.token}`
                    }
                });
                expect(res.statusCode, `${method} must be refused with 405`).toBe(405);
                expect(res.headers.allow).toBe('GET, HEAD');
                expect(res.body).toBe('');
                expect(res.headers['cache-control']).toBe('no-store');
                expect(res.headers['access-control-allow-origin']).toBeUndefined();
            }

            // 5. Path traversal refused on static root
            const traversal = await rawLoopbackRequest({
                port   : handle.port,
                path   : `/%2e%2e/outside-secret.txt?token=${handle.token}`,
                headers: {Host: `localhost:${handle.port}`}
            });
            expect(traversal.statusCode).toBe(404);
            expect(traversal.body).not.toContain('TOP_SECRET');

            // 6. Valid static asset served with security headers when authenticated
            const staticJs = await rawLoopbackRequest({
                port   : handle.port,
                path   : '/app.mjs',
                headers: {
                    Host         : `localhost:${handle.port}`,
                    Authorization: `Bearer ${handle.token}`
                }
            });
            expect(staticJs.statusCode).toBe(200);
            expect(staticJs.headers['content-type']).toBe('text/javascript; charset=utf-8');
            expect(staticJs.headers['cache-control']).toBe('no-store');
            expect(staticJs.headers['x-content-type-options']).toBe('nosniff');
            expect(staticJs.headers['referrer-policy']).toBe('no-referrer');
            expect(staticJs.headers['access-control-allow-origin']).toBeUndefined();
            expect(staticJs.body).toContain('export const loaded = true;');

            // 7. Static-asset cookie carries its own separate random secret and is refused as Bearer or ?token=
            expect(handle.cookieToken).toBeTruthy();
            expect(handle.cookieToken).not.toBe(handle.token);

            const bootHtml = await rawLoopbackRequest({
                port   : handle.port,
                path   : `/?token=${handle.token}`,
                headers: {Host: `127.0.0.1:${handle.port}`}
            });
            expect(bootHtml.statusCode).toBe(200);
            const setCookie = String(bootHtml.headers['set-cookie']?.[0] || '');
            expect(setCookie).toContain(`${UI_SESSION_COOKIE_NAME}=${handle.cookieToken}`);
            expect(setCookie).not.toContain(handle.token);

            const staticWithCookie = await rawLoopbackRequest({
                port   : handle.port,
                path   : '/app.mjs',
                headers: {
                    Host  : `127.0.0.1:${handle.port}`,
                    Cookie: `${UI_SESSION_COOKIE_NAME}=${handle.cookieToken}`
                }
            });
            expect(staticWithCookie.statusCode).toBe(200);

            for (const apiPath of ['/api/search', '/api/sessions', '/api/stats']) {
                const cookieAsBearer = await rawLoopbackRequest({
                    port   : handle.port,
                    path   : apiPath,
                    headers: {
                        Host         : `127.0.0.1:${handle.port}`,
                        Authorization: `Bearer ${handle.cookieToken}`
                    }
                });
                expect(cookieAsBearer.statusCode, `${apiPath} must refuse cookie secret as Bearer`).toBe(401);
                expect(cookieAsBearer.body).toBe('');

                const cookieAsQuery = await rawLoopbackRequest({
                    port   : handle.port,
                    path   : `${apiPath}?token=${handle.cookieToken}`,
                    headers: {Host: `127.0.0.1:${handle.port}`}
                });
                expect(cookieAsQuery.statusCode, `${apiPath} must refuse cookie secret as ?token=`).toBe(401);
                expect(cookieAsQuery.body).toBe('');
            }
        } finally {
            await handle.close();
            fs.rmSync(tempRoot, {force: true, recursive: true});
        }
    });

    test('serves accurate read-only JSON routes over populated and fresh empty StandaloneSqliteIndex databases', async () => {
        const populatedRoot = makeTempDir('mc-ui-populated-');
        const emptyRoot     = makeTempDir('mc-ui-empty-');
        const populatedWal  = path.join(populatedRoot, 'wal');
        const populatedIdx  = path.join(populatedRoot, 'index.sqlite');
        const emptyWal      = path.join(emptyRoot, 'wal');
        const emptyIdx      = path.join(emptyRoot, 'index.sqlite');

        await seedSampleMemories(populatedWal);

        const populated = await startStandaloneUiServer({indexPath: populatedIdx, walDir: populatedWal});
        const fresh     = await startStandaloneUiServer({indexPath: emptyIdx, walDir: emptyWal});

        try {
            // Distinct random per-start tokens
            expect(populated.token).not.toBe(fresh.token);

            const authHeaders = {
                Host         : `127.0.0.1:${populated.port}`,
                Authorization: `Bearer ${populated.token}`
            };

            // GET /api/sessions
            const sessionsRes = await rawLoopbackRequest({port: populated.port, path: '/api/sessions', headers: authHeaders});
            expect(sessionsRes.statusCode).toBe(200);
            expect(sessionsRes.headers['cache-control']).toBe('no-store');
            const sessionsJson = JSON.parse(sessionsRes.body);
            expect(sessionsJson.total).toBe(2);
            expect(sessionsJson.sessions.map(s => s.sessionId)).toEqual(['sess-beta', 'sess-alpha']);
            expect(sessionsJson.sessions[1].turnCount).toBe(2);
            expect(sessionsJson.sessions[1].harnesses).toEqual(['claude-code', 'codex-cli']);

            // HEAD /api/sessions returns headers with empty body
            const headRes = await rawLoopbackRequest({
                port   : populated.port,
                method : 'HEAD',
                path   : '/api/sessions',
                headers: authHeaders
            });
            expect(headRes.statusCode).toBe(200);
            expect(headRes.body).toBe('');
            expect(Number(headRes.headers['content-length'])).toBeGreaterThan(0);

            // GET /api/sessions/:id/turns
            const turnsRes = await rawLoopbackRequest({
                port   : populated.port,
                path   : `/api/sessions/sess-alpha/turns?token=${populated.token}`,
                headers: {Host: `localhost:${populated.port}`}
            });
            expect(turnsRes.statusCode).toBe(200);
            const turnsJson = JSON.parse(turnsRes.body);
            expect(turnsJson.sessionId).toBe('sess-alpha');
            expect(turnsJson.total).toBe(2);
            expect(turnsJson.turns.map(t => t.id)).toEqual(['turn-1', 'turn-2']);
            expect(turnsJson.turns[0].facets.decisions).toEqual(['Persist per-segment byte watermark in index_meta']);
            expect(turnsJson.turns[1].facets.failures).toEqual(['Foreign Host header bypassed bare 127.0.0.1 bind']);

            // GET /api/search?q=&agent=&facet=&limit=
            const ftsRes = await rawLoopbackRequest({
                port   : populated.port,
                path   : '/api/search?q=watermark&agent=claude-code&facet=decisions&limit=5',
                headers: authHeaders
            });
            expect(ftsRes.statusCode).toBe(200);
            const ftsJson = JSON.parse(ftsRes.body);
            expect(ftsJson.retrievalMode).toBe('lexical-fts5');
            expect(ftsJson.count).toBe(1);
            expect(ftsJson.results[0].id).toBe('turn-1');
            expect(ftsJson.results[0].harness).toBe('claude-code');

            // Facet filter excludes non-matching turns even on empty query chronological scan
            const failureFacetRes = await rawLoopbackRequest({
                port   : populated.port,
                path   : '/api/search?facet=failures',
                headers: authHeaders
            });
            expect(failureFacetRes.statusCode).toBe(200);
            const failureFacetJson = JSON.parse(failureFacetRes.body);
            expect(failureFacetJson.retrievalMode).toBe('chronological');
            expect(failureFacetJson.results.map(r => r.id)).toEqual(['turn-2']);

            // GET /api/search?session=... keeps reverse-chronological order and composes with facet, harness, and q
            const sessionNewestFirst = JSON.parse((await rawLoopbackRequest({
                port   : populated.port,
                path   : '/api/search?session=sess-alpha',
                headers: authHeaders
            })).body);
            expect(sessionNewestFirst.retrievalMode).toBe('chronological');
            expect(sessionNewestFirst.total).toBe(2);
            expect(sessionNewestFirst.results.map(r => r.id)).toEqual(['turn-2', 'turn-1']);

            const sessionPlusFacet = JSON.parse((await rawLoopbackRequest({
                port   : populated.port,
                path   : '/api/search?session=sess-alpha&facet=decisions',
                headers: authHeaders
            })).body);
            expect(sessionPlusFacet.total).toBe(1);
            expect(sessionPlusFacet.results.map(r => r.id)).toEqual(['turn-1']);

            const sessionPlusHarness = JSON.parse((await rawLoopbackRequest({
                port   : populated.port,
                path   : '/api/search?session=sess-alpha&harness=codex-cli',
                headers: authHeaders
            })).body);
            expect(sessionPlusHarness.total).toBe(1);
            expect(sessionPlusHarness.results.map(r => r.id)).toEqual(['turn-2']);

            const sessionPlusSearchHit = JSON.parse((await rawLoopbackRequest({
                port   : populated.port,
                path   : '/api/search?session=sess-alpha&q=watermark',
                headers: authHeaders
            })).body);
            expect(sessionPlusSearchHit.retrievalMode).toBe('lexical-fts5');
            expect(sessionPlusSearchHit.total).toBe(1);
            expect(sessionPlusSearchHit.results.map(r => r.id)).toEqual(['turn-1']);

            const sessionPlusSearchMiss = JSON.parse((await rawLoopbackRequest({
                port   : populated.port,
                path   : '/api/search?session=sess-beta&q=watermark',
                headers: authHeaders
            })).body);
            expect(sessionPlusSearchMiss.total).toBe(0);
            expect(sessionPlusSearchMiss.results).toEqual([]);

            // GET /api/stats
            const statsRes = await rawLoopbackRequest({port: populated.port, path: '/api/stats', headers: authHeaders});
            expect(statsRes.statusCode).toBe(200);
            const statsJson = JSON.parse(statsRes.body);
            expect(statsJson.totalTurns).toBe(3);
            expect(statsJson.totalSessions).toBe(2);
            expect(statsJson.byHarness).toEqual({
                'antigravity': 1,
                'claude-code': 1,
                'codex-cli'  : 1
            });
            expect(statsJson.byFacet).toEqual({
                decisions: 2,
                failures : 1,
                artifacts: 2
            });
            expect(statsJson.storage.memoryCount).toBe(3);

            // Unknown API route returns 404 JSON
            const notFound = await rawLoopbackRequest({port: populated.port, path: '/api/nope', headers: authHeaders});
            expect(notFound.statusCode).toBe(404);
            expect(JSON.parse(notFound.body)).toEqual({error: 'Not found'});

            // Brand-new empty SQLite database returns empty-safe 200 payloads on all 4 routes
            const freshHeaders = {
                Host         : `127.0.0.1:${fresh.port}`,
                Authorization: `Bearer ${fresh.token}`
            };
            const emptySessions = JSON.parse((await rawLoopbackRequest({port: fresh.port, path: '/api/sessions', headers: freshHeaders})).body);
            const emptyTurns    = JSON.parse((await rawLoopbackRequest({port: fresh.port, path: '/api/sessions/missing/turns', headers: freshHeaders})).body);
            const emptySearch   = JSON.parse((await rawLoopbackRequest({port: fresh.port, path: '/api/search?q=anything', headers: freshHeaders})).body);
            const emptyStats    = JSON.parse((await rawLoopbackRequest({port: fresh.port, path: '/api/stats', headers: freshHeaders})).body);

            expect(emptySessions.sessions).toEqual([]);
            expect(emptySessions.total).toBe(0);
            expect(emptyTurns.turns).toEqual([]);
            expect(emptyTurns.total).toBe(0);
            expect(emptySearch.results).toEqual([]);
            expect(emptySearch.count).toBe(0);
            expect(emptyStats.totalTurns).toBe(0);
            expect(emptyStats.totalSessions).toBe(0);
            expect(emptyStats.byHarness).toEqual({});
            expect(emptyStats.byFacet).toEqual({decisions: 0, failures: 0, artifacts: 0});
        } finally {
            await populated.close();
            await fresh.close();
            fs.rmSync(populatedRoot, {force: true, recursive: true});
            fs.rmSync(emptyRoot, {force: true, recursive: true});
        }
    });

    test('CLI `ui` subcommand prints tokenized loopback URL, serves live routes, shuts down cleanly, and keeps default stdio mode port-free', async () => {
        expect(parseStandaloneArgs(['ui', '--port', '4123', '--data-root', '/tmp/mc-ui'])).toMatchObject({
            mode    : 'ui',
            port    : 4123,
            dataRoot: '/tmp/mc-ui'
        });
        expect(parseStandaloneArgs(['ui', '--port=0'])).toMatchObject({
            mode: 'ui',
            port: 0
        });
        expect(() => parseStandaloneArgs(['ui', '--port', '70000'])).toThrow(/Invalid --port/);
        expect(() => parseStandaloneArgs(['ui', '--bogus'])).toThrow(/Unknown ui argument/);
        expect(formatStandaloneHelp()).toContain('neo-memory-core ui [options]');

        const tempRoot = makeTempDir('mc-ui-cli-');
        const walDir   = path.join(tempRoot, 'wal');

        await seedSampleMemories(walDir);

        try {
            // 1. Spawn `standalone.mjs ui --data-root <tempRoot> --port 0` and verify printed URL + clean SIGTERM shutdown
            const child = spawn(process.execPath, [STANDALONE_BIN, 'ui', '--data-root', tempRoot, '--port', '0'], {
                stdio: ['ignore', 'pipe', 'pipe']
            });

            let stderr = '';
            child.stderr.on('data', chunk => {
                stderr += chunk.toString();
            });

            const printedUrl = await new Promise((resolve, reject) => {
                let   stdout = '';
                const onData = chunk => {
                    stdout += chunk.toString();
                    const newlineIdx = stdout.indexOf('\n');
                    if (newlineIdx !== -1) {
                        child.stdout.off('data', onData);
                        resolve(stdout.slice(0, newlineIdx).trim());
                    }
                };
                child.stdout.on('data', onData);
                child.once('error', reject);
                child.once('exit', code => {
                    if (!stdout.includes('\n')) {
                        reject(new Error(`UI CLI exited early (${code}): ${stderr}`));
                    }
                });
            });

            const parsedUrl = new URL(printedUrl);
            expect(parsedUrl.protocol).toBe('http:');
            expect(parsedUrl.hostname).toBe('127.0.0.1');
            expect(Number(parsedUrl.port)).toBeGreaterThan(0);
            expect(parsedUrl.searchParams.get('token')).toBeTruthy();

            const liveStats = await rawLoopbackRequest({
                port   : Number(parsedUrl.port),
                path   : '/api/stats',
                headers: {
                    Host         : `127.0.0.1:${parsedUrl.port}`,
                    Authorization: `Bearer ${parsedUrl.searchParams.get('token')}`
                }
            });
            expect(liveStats.statusCode).toBe(200);
            expect(JSON.parse(liveStats.body).totalTurns).toBe(3);

            const exitCode = await new Promise(resolve => {
                child.once('exit', code => resolve(code));
                child.kill('SIGTERM');
            });
            expect(exitCode).toBe(0);
            expect(stderr).toBe('');

            // 2. Default stdio mode (no `ui` arg) opens zero HTTP URL output and keeps stdout protocol-clean
            const stdioRoot      = makeTempDir('mc-stdio-clean-');
            const stderrChunks   = [];
            const stdioTransport = new StdioClientTransport({
                command: process.execPath,
                args   : [STANDALONE_BIN, '--data-root', stdioRoot, '--workspace', 'org/clean-stdio'],
                stderr : 'pipe'
            });
            stdioTransport.stderr?.on('data', chunk => stderrChunks.push(chunk.toString()));

            const client = new Client({name: 'stdio-clean-check', version: '1.0.0'});
            try {
                await client.connect(stdioTransport);
                const health = await client.callTool({name: 'healthcheck', arguments: {}});
                expect(health.isError).toBeFalsy();
                expect(health.structuredContent.mode).toBe('standalone');
            } finally {
                await client.close();
                fs.rmSync(stdioRoot, {force: true, recursive: true});
            }
            expect(stderrChunks.join('')).toBe('');

            // Direct StandaloneSqliteIndex check: clean close works with no open handles
            const directIdx = new StandaloneSqliteIndex({
                indexPath: path.join(tempRoot, 'index.sqlite'),
                walDir
            });
            try {
                expect(directIdx.getExplorerStats().totalTurns).toBe(3);
            } finally {
                directIdx.close();
            }
        } finally {
            fs.rmSync(tempRoot, {force: true, recursive: true});
        }
    });

    test('keeps session summaries and stats distinct by workspace and session ID when the same session name spans two workspaces', async () => {
        const tempRoot  = makeTempDir('mc-ui-shared-session-');
        const walDir    = path.join(tempRoot, 'wal');
        const indexPath = path.join(tempRoot, 'index.sqlite');
        const baseTs    = Date.UTC(2026, 11, 27, 14, 0, 0);

        // Three-turn chronological fixture: A1 (org/A), B1 (org/B), A2 (org/A) sharing sessionId
        await appendWalMemory({
            id             : 'A1',
            timestamp      : baseTs,
            workspace      : 'org/A',
            workspaceSource: 'explicit-slug',
            metadata       : {
                sessionId: 'session-alpha-1',
                agent    : 'claude-code',
                prompt   : 'First org/A turn for shared session name.',
                thought  : 'Workspace A initial step.',
                response : 'Recorded A1.'
            },
            document              : 'First org/A turn for shared session name.',
            graphProjectionVersion: 1
        }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});

        await appendWalMemory({
            id             : 'B1',
            timestamp      : baseTs + 60_000,
            workspace      : 'org/B',
            workspaceSource: 'explicit-slug',
            metadata       : {
                sessionId: 'session-alpha-1',
                agent    : 'codex-cli',
                prompt   : 'Single org/B turn reusing session-alpha-1.',
                thought  : 'Workspace B step.',
                response : 'Recorded B1.'
            },
            document              : 'Single org/B turn reusing session-alpha-1.',
            graphProjectionVersion: 1
        }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});

        await appendWalMemory({
            id             : 'A2',
            timestamp      : baseTs + 120_000,
            workspace      : 'org/A',
            workspaceSource: 'explicit-slug',
            metadata       : {
                sessionId: 'session-alpha-1',
                agent    : 'claude-code',
                prompt   : 'Second org/A turn for shared session name.',
                thought  : 'Workspace A follow-up.',
                response : 'Recorded A2.'
            },
            document              : 'Second org/A turn for shared session name.',
            graphProjectionVersion: 1
        }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});

        const handle = await startStandaloneUiServer({indexPath, walDir});

        try {
            const headers = {
                Host         : `127.0.0.1:${handle.port}`,
                Authorization: `Bearer ${handle.token}`
            };

            // Default all-workspace list returns two distinct (workspace, sessionId) rows
            const listJson = JSON.parse((await rawLoopbackRequest({
                port: handle.port,
                path: '/api/sessions',
                headers
            })).body);
            expect(listJson.total).toBe(2);
            expect(listJson.sessions.map(s => ({workspace: s.workspace, sessionId: s.sessionId, turnCount: s.turnCount}))).toEqual([
                {workspace: 'org/A', sessionId: 'session-alpha-1', turnCount: 2},
                {workspace: 'org/B', sessionId: 'session-alpha-1', turnCount: 1}
            ]);

            // Pagination over the all-workspace list stays deterministic
            const page1 = JSON.parse((await rawLoopbackRequest({
                port: handle.port,
                path: '/api/sessions?limit=1&offset=0',
                headers
            })).body);
            const page2 = JSON.parse((await rawLoopbackRequest({
                port: handle.port,
                path: '/api/sessions?limit=1&offset=1',
                headers
            })).body);
            expect(page1.total).toBe(2);
            expect(page1.sessions.map(s => s.workspace)).toEqual(['org/A']);
            expect(page2.total).toBe(2);
            expect(page2.sessions.map(s => s.workspace)).toEqual(['org/B']);

            // Stats match the exact same two workspace-scoped session entries
            const statsJson = JSON.parse((await rawLoopbackRequest({
                port: handle.port,
                path: '/api/stats',
                headers
            })).body);
            expect(statsJson.totalTurns).toBe(3);
            expect(statsJson.totalSessions).toBe(2);
            expect(statsJson.bySession.map(s => ({workspace: s.workspace, sessionId: s.sessionId, turnCount: s.turnCount}))).toEqual([
                {workspace: 'org/A', sessionId: 'session-alpha-1', turnCount: 2},
                {workspace: 'org/B', sessionId: 'session-alpha-1', turnCount: 1}
            ]);

            // Opening each returned (workspace, sessionId) pair matches its exact turn count and IDs
            for (const row of listJson.sessions) {
                const detail = JSON.parse((await rawLoopbackRequest({
                    port: handle.port,
                    path: `/api/sessions/${encodeURIComponent(row.sessionId)}/turns?workspace=${encodeURIComponent(row.workspace)}`,
                    headers
                })).body);
                expect(detail.total).toBe(row.turnCount);
                expect(detail.turns.map(t => t.id)).toEqual(row.workspace === 'org/A' ? ['A1', 'A2'] : ['B1']);
            }

            // Explicit scoped list queries still agree
            const scopedA = JSON.parse((await rawLoopbackRequest({
                port: handle.port,
                path: '/api/sessions?workspace=org%2FA',
                headers
            })).body);
            const scopedB = JSON.parse((await rawLoopbackRequest({
                port: handle.port,
                path: '/api/sessions?workspace=org%2FB',
                headers
            })).body);
            expect(scopedA.sessions.map(s => s.turnCount)).toEqual([2]);
            expect(scopedB.sessions.map(s => s.turnCount)).toEqual([1]);

            // Explicit all-workspace recall still returns all 3 turns in chronological order
            const allTurns = JSON.parse((await rawLoopbackRequest({
                port: handle.port,
                path: '/api/sessions/session-alpha-1/turns',
                headers
            })).body);
            expect(allTurns.total).toBe(3);
            expect(allTurns.turns.map(t => t.id)).toEqual(['A1', 'B1', 'A2']);
        } finally {
            await handle.close();
            fs.rmSync(tempRoot, {force: true, recursive: true});
        }
    });

    test('gives StandaloneUiServer one Neo lifecycle owner, shared concurrent close completion, startup-failure cleanup, and lazy CLI import', async () => {
        const tempRoot = makeTempDir('mc-ui-lifecycle-');
        const walDir   = path.join(tempRoot, 'wal');
        const ownedIdx = path.join(tempRoot, 'owned.sqlite');
        const injIdx   = path.join(tempRoot, 'injected.sqlite');

        await seedSampleMemories(walDir);

        // Preserve optional lazy-import boundary in standalone.mjs (no top-level static UI or http import)
        const standaloneSrc = fs.readFileSync(STANDALONE_BIN, 'utf8');
        expect(standaloneSrc).not.toMatch(/^\s*import\s+.*standaloneUiServer/m);
        expect(standaloneSrc).not.toMatch(/^\s*import\s+.*['"](?:node:)?http['"]/m);

        const injectedIndex = new StandaloneSqliteIndex({indexPath: injIdx, walDir});

        try {
            // 1. Server-owned index: concurrent close() shares one promise and closes owned index before either caller resolves
            const ownedHandle = await startStandaloneUiServer({indexPath: ownedIdx, walDir});
            expect(ownedHandle).toBeInstanceOf(StandaloneUiServer);
            expect(ownedHandle.className).toBe('Neo.ai.mcp.server.memory-core.helpers.StandaloneUiServer');

            const capturedOwnedIndex = ownedHandle.sqliteIndex;
            const firstClose         = ownedHandle.close();
            const secondClose        = ownedHandle.close();
            expect(secondClose).toBe(firstClose);

            await secondClose;
            expect(capturedOwnedIndex.db).toBeNull();
            expect(() => capturedOwnedIndex.getIndexMeta()).toThrow();
            await firstClose;

            // 2. Injected index: concurrent close() shares one promise while keeping caller-owned index usable
            const injectedHandle = await startStandaloneUiServer({sqliteIndex: injectedIndex});
            const injCloseA      = injectedHandle.close();
            const injCloseB      = injectedHandle.close();
            expect(injCloseB).toBe(injCloseA);

            await injCloseB;
            expect(injectedIndex.db).not.toBeNull();
            expect(injectedIndex.getStorageStats().memoryCount).toBe(3);
            await injCloseA;

            // 3. Startup failure on occupied port cleans up owned index without closing an injected index
            const blocker = await startStandaloneUiServer({sqliteIndex: injectedIndex});
            try {
                let capturedFailedOwned = null;

                class CapturingUiServer extends StandaloneUiServer {
                    static config = {
                        className: 'Neo.ai.mcp.server.memory-core.helpers.CapturingUiServer'
                    }

                    createHttpServer() {
                        capturedFailedOwned = this.sqliteIndex;
                        return super.createHttpServer();
                    }
                }

                const RegisteredCapturingUiServer = Neo.setupClass(CapturingUiServer);

                await expect(startStandaloneUiServer({
                    ServerClass: RegisteredCapturingUiServer,
                    indexPath  : path.join(tempRoot, 'fail-owned.sqlite'),
                    walDir,
                    port       : blocker.port
                })).rejects.toThrow();

                expect(capturedFailedOwned).not.toBeNull();
                expect(capturedFailedOwned.db).toBeNull();

                await expect(startStandaloneUiServer({
                    sqliteIndex: injectedIndex,
                    port       : blocker.port
                })).rejects.toThrow();
                expect(injectedIndex.db).not.toBeNull();
            } finally {
                await blocker.close();
            }
        } finally {
            injectedIndex.close();
            fs.rmSync(tempRoot, {force: true, recursive: true});
        }
    });
});
