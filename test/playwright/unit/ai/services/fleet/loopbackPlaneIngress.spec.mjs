import {test, expect}                                                                    from '@playwright/test';
import fs                                                                                from 'node:fs';
import http                                                                              from 'node:http';
import {assertLoopbackPlaneBase, normalizeLoopbackPlaneBase, startLoopbackPlaneIngress} from '../../../../../../ai/services/fleet/loopbackPlaneIngress.mjs';

/**
 * @summary Starts a disposable loopback HTTP server and returns `{port, requests, close}`.
 * @param {Function} handler Request listener `(req, res) => void`.
 * @returns {Promise<{port: Number, close: Function}>}
 */
async function startEchoServer(handler) {
    const server = http.createServer(handler);

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve)
    });

    return {
        port : server.address().port,
        close: () => new Promise((resolve, reject) => {
            server.close(err => err ? reject(err) : resolve());
            server.closeAllConnections?.()
        })
    }
}

test.describe('loopbackPlaneIngress', () => {
    const closers = [];

    test.afterEach(async () => {
        while (closers.length > 0) {
            await closers.pop()()
        }
    });

    test('routes /mc/* and /kb/* cleanly, strips prefixes, and forwards method, headers, query, and body', async () => {
        const mcRequests = [];
        const kbRequests = [];

        const mc = await startEchoServer((req, res) => {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                mcRequests.push({
                    method : req.method,
                    url    : req.url,
                    headers: req.headers,
                    body   : Buffer.concat(chunks).toString('utf8')
                });
                res.writeHead(200, {'Content-Type': 'application/json', 'x-upstream': 'mc'});
                res.end(JSON.stringify({service: 'mc', path: req.url}))
            })
        });
        closers.push(mc.close);

        const kb = await startEchoServer((req, res) => {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                kbRequests.push({
                    method : req.method,
                    url    : req.url,
                    headers: req.headers,
                    body   : Buffer.concat(chunks).toString('utf8')
                });
                res.writeHead(201, {'Content-Type': 'application/json', 'x-upstream': 'kb'});
                res.end(JSON.stringify({service: 'kb', path: req.url}))
            })
        });
        closers.push(kb.close);

        const ingress = await startLoopbackPlaneIngress({mcPort: mc.port, kbPort: kb.port});
        closers.push(ingress.close);

        expect(ingress.host).toBe('127.0.0.1');
        expect(ingress.baseUrl).toBe(`http://127.0.0.1:${ingress.port}`);

        const mcResp = await fetch(`${ingress.baseUrl}/mc/mcp?session=abc`, {
            method : 'POST',
            headers: {
                Authorization : 'Bearer test-mc-token',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ping: 'mc'})
        });

        expect(mcResp.status).toBe(200);
        expect(mcResp.headers.get('x-upstream')).toBe('mc');
        expect(await mcResp.json()).toEqual({service: 'mc', path: '/mcp?session=abc'});
        expect(mcRequests).toHaveLength(1);
        expect(mcRequests[0].method).toBe('POST');
        expect(mcRequests[0].headers.authorization).toBe('Bearer test-mc-token');
        expect(mcRequests[0].headers.host).toBe(`127.0.0.1:${mc.port}`);
        expect(mcRequests[0].body).toBe('{"ping":"mc"}');

        const kbResp = await fetch(`${ingress.baseUrl}/kb/mcp`, {
            method : 'POST',
            headers: {Authorization: 'Bearer test-kb-token'},
            body   : 'kb-payload'
        });

        expect(kbResp.status).toBe(201);
        expect(kbResp.headers.get('x-upstream')).toBe('kb');
        expect(await kbResp.json()).toEqual({service: 'kb', path: '/mcp'});
        expect(kbRequests).toHaveLength(1);
        expect(kbRequests[0].body).toBe('kb-payload')
    });

    test('streams chunked SSE responses unbuffered and aborts upstream on client disconnect', async () => {
        let upstreamDestroyed = false;
        let serverRes         = null;

        const mc = await startEchoServer((req, res) => {
            serverRes = res;
            res.on('close', () => {
                if (!res.writableEnded) upstreamDestroyed = true
            });
            res.writeHead(200, {
                'Content-Type' : 'text/event-stream',
                'Cache-Control': 'no-cache'
            });
            res.write('data: first\n\n');
            setTimeout(() => {
                if (!res.destroyed) res.write('data: second\n\n')
            }, 30)
        });
        closers.push(mc.close);

        const ingress = await startLoopbackPlaneIngress({mcPort: mc.port});
        closers.push(ingress.close);

        const controller = new AbortController();
        const response   = await fetch(`${ingress.baseUrl}/mc/mcp`, {
            headers: {Accept: 'text/event-stream'},
            signal : controller.signal
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('text/event-stream');

        const reader = response.body.getReader();
        const first  = await reader.read();

        expect(Buffer.from(first.value).toString('utf8')).toContain('data: first');

        const second = await reader.read();

        expect(Buffer.from(second.value).toString('utf8')).toContain('data: second');

        controller.abort();
        await reader.cancel().catch(() => {});

        await expect.poll(() => upstreamDestroyed, {timeout: 2_000}).toBe(true);
        serverRes?.destroy()
    });

    test('returns 404 for unknown paths, supports kbPort: null (MC-only), and returns 502 on dead upstream', async () => {
        const mc = await startEchoServer((req, res) => {
            res.writeHead(200).end('ok')
        });

        const ingress = await startLoopbackPlaneIngress({mcPort: mc.port, kbPort: null});
        closers.push(ingress.close);

        for (const unknownPath of ['/', '/mc', '/kb', '/kb/mcp', '/mcx/mcp', '/fleet']) {
            const resp = await fetch(`${ingress.baseUrl}${unknownPath}`);
            expect(resp.status, unknownPath).toBe(404)
        }

        const okResp = await fetch(`${ingress.baseUrl}/mc/health`);
        expect(okResp.status).toBe(200);

        await mc.close();

        const badGateway = await fetch(`${ingress.baseUrl}/mc/mcp`);
        expect(badGateway.status).toBe(502)
    });

    test('refuses non-loopback hosts and invalid port numbers', async () => {
        for (const host of ['0.0.0.0', '192.168.1.10', 'example.com', '']) {
            await expect(startLoopbackPlaneIngress({mcPort: 3100, host})).rejects.toThrow(/non-loopback host/)
        }

        for (const mcPort of [0, -1, 65536, 1.5, '3100', null]) {
            await expect(startLoopbackPlaneIngress({mcPort})).rejects.toThrow(/mcPort/)
        }

        for (const kbPort of [0, -1, 65536, 1.5, '3101']) {
            await expect(startLoopbackPlaneIngress({mcPort: 3100, kbPort})).rejects.toThrow(/kbPort/)
        }

        for (const port of [-1, 65536, 1.5, '8080']) {
            await expect(startLoopbackPlaneIngress({mcPort: 3100, port})).rejects.toThrow(/port/)
        }
    });

    test('normalizeLoopbackPlaneBase accepts plain-http root loopback origins and refuses path prefixes, queries, fragments, remote, https, or credentialed URLs', () => {
        expect(normalizeLoopbackPlaneBase('http://127.0.0.1:41234')).toBe('http://127.0.0.1:41234');
        expect(normalizeLoopbackPlaneBase('http://127.0.0.1:41234/')).toBe('http://127.0.0.1:41234');
        expect(normalizeLoopbackPlaneBase('  http://localhost:41234/  ')).toBe('http://localhost:41234');
        expect(normalizeLoopbackPlaneBase('http://[::1]:41234')).toBe('http://[::1]:41234');
        expect(normalizeLoopbackPlaneBase('http://[::1]:41234/')).toBe('http://[::1]:41234');

        for (const bad of [
            '',
            '   ',
            null,
            'https://127.0.0.1:41234',
            'https://plane.example.com',
            'http://192.168.1.5:3102',
            'http://user:secret@127.0.0.1:43123',
            'http://127.0.0.1:43123/prefix',
            'http://127.0.0.1:43123/mc',
            'http://localhost:3102/plane/',
            'http://127.0.0.1:43123/?x=1',
            'http://127.0.0.1:43123/?',
            'http://127.0.0.1:43123/#x',
            'http://127.0.0.1:43123/#',
            'not-a-url'
        ]) {
            expect(normalizeLoopbackPlaneBase(bad), String(bad)).toBeNull()
        }
    });

    test('assertLoopbackPlaneBase refuses credential-bearing and non-root inputs without echoing them, and devFleetServer delegates to it', () => {
        const secretUrl = 'http://alice:super-secret-token-value@127.0.0.1:43123';
        let   thrown    = null;

        try {
            assertLoopbackPlaneBase(secretUrl)
        } catch (error) {
            thrown = error
        }

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown.message).toBe('[fleet] fleet.localPlaneBase must be a plain http:// root loopback origin (127.0.0.1, localhost, or [::1]) without credentials, path prefix, query, or fragment.');
        expect(thrown.message).not.toContain('alice');
        expect(thrown.message).not.toContain('super-secret-token-value');
        expect(thrown.message).not.toContain('43123');

        expect(() => assertLoopbackPlaneBase('http://127.0.0.1:43123/prefix')).toThrow(thrown.message);
        expect(() => assertLoopbackPlaneBase('http://127.0.0.1:43123/?x=1')).toThrow(thrown.message);
        expect(assertLoopbackPlaneBase('http://127.0.0.1:43123/')).toBe('http://127.0.0.1:43123');

        const source = fs.readFileSync(new URL('../../../../../../ai/services/fleet/devFleetServer.mjs', import.meta.url), 'utf8');
        expect(source).toContain('assertLoopbackPlaneBase(rawLocalPlaneBase)');
        expect(source).not.toMatch(/\$\{rawLocalPlaneBase\}/)
    })
});
