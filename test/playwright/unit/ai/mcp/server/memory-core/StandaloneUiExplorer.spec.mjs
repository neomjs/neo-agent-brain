import {test, expect}  from '@playwright/test';
import fs              from 'node:fs';
import http            from 'node:http';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import Neo             from 'neo.mjs/src/Neo.mjs';
import {setup}         from '../../../../../setup.mjs';

const appName = 'MemoryCoreExplorerTest';

setup({
    neoConfig: {
        allowVdomUpdatesInTests: true,
        environment            : 'development',
        unitTestMode           : true,
        useDomApiRenderer      : true,
        windowId               : 1
    },
    appConfig: {
        name: appName
    }
});

await import('neo.mjs/src/core/_export.mjs');
await import('neo.mjs/src/manager/Instance.mjs');
const {default: DomApiVnodeCreator} = await import('neo.mjs/src/vdom/util/DomApiVnodeCreator.mjs');
const {default: VdomHelper}         = await import('neo.mjs/src/vdom/Helper.mjs');
const {default: AuthToken}          = await import('../../../../../../../ai/mcp/server/memory-core/ui/src/main/addon/AuthToken.mjs');
const {default: Format}             = await import('../../../../../../../ai/mcp/server/memory-core/ui/util/Format.mjs');
const {default: Viewport}           = await import('../../../../../../../ai/mcp/server/memory-core/ui/Viewport.mjs');
const {default: ViewportController} = await import('../../../../../../../ai/mcp/server/memory-core/ui/ViewportController.mjs');
const {appendWalMemory}             = await import('../../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs');
const {DEFAULT_STANDALONE_PLANE_ID} = await import('../../../../../../../ai/mcp/server/memory-core/standalone.mjs');
const {
    LOOPBACK_HOST,
    UI_SESSION_COOKIE_NAME,
    startStandaloneUiServer
} = await import('../../../../../../../ai/mcp/server/memory-core/helpers/standaloneUiServer.mjs');
const {generateLocalBearerToken} = await import('../../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs');

const UI_ROOT = fileURLToPath(
    new URL('../../../../../../../ai/mcp/server/memory-core/ui', import.meta.url)
);
const NODE_MODULES_ROOT = fileURLToPath(
    new URL('../../../../../../../node_modules', import.meta.url)
);

/**
 * @summary Creates an isolated temporary directory cleaned up in caller `finally`.
 * @param {String} prefix
 * @returns {String}
 */
function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * @summary Issues a raw loopback `node:http` request with explicit headers.
 * @param {Object} options
 * @param {Number} options.port
 * @param {String} [options.path='/']
 * @param {Object<String,String>} [options.headers={}]
 * @returns {Promise<{body: String, headers: Object, statusCode: Number}>}
 */
function rawLoopbackRequest({port, path: reqPath = '/', headers = {}}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host  : LOOPBACK_HOST,
            port,
            method: 'GET',
            path  : reqPath,
            headers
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
 * @summary Seeds a multi-harness, multi-facet standalone WAL fixture.
 * @param {String} walDir
 * @returns {Promise<void>}
 */
async function seedExplorerMemories(walDir) {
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
            model    : 'claude-opus-5.6',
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
            prompt   : 'Ship zero-build Neo.mjs Timeline and Search Explorer app.',
            thought  : 'Serving ES modules directly from node_modules/neo.mjs/src requires zero bundler.',
            response : 'Built three-zone explorer with Neo.form.field.Search, Neo.list.Base, and TurnInspector.',
            decisions: ['Serve static ES modules with independent loopback cookie while keeping /api/* Bearer-only'],
            artifacts: ['ai/mcp/server/memory-core/ui/Viewport.mjs']
        },
        document              : 'Ship zero-build Neo.mjs Timeline and Search Explorer app.',
        graphProjectionVersion: 1
    }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});
}

/**
 * @summary Flattens all visible text nodes inside a Neo VDOM subtree for assertions.
 * @param {Object|Array|String|null} node
 * @returns {String}
 */
function collectVdomText(node) {
    if (!node) return '';
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(collectVdomText).join(' ');
    const own  = typeof node.text === 'string' ? node.text : (typeof node.html === 'string' ? node.html : '');
    const rest = Array.isArray(node.cn) ? node.cn.map(collectVdomText).join(' ') : '';
    return `${own} ${rest}`.replace(/\s+/g, ' ').trim();
}

/**
 * @summary Builds a controllable deferred promise for deterministic async race testing.
 * @returns {{promise: Promise, reject: Function, resolve: Function}}
 */
function createDeferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject  = rej;
    });
    return {promise, resolve, reject};
}

/**
 * @summary Builds a minimal Fetch Response stub for unit race tests.
 * @param {Object} payload
 * @param {Number} [status=200]
 * @returns {{json: Function, ok: Boolean, status: Number}}
 */
function createJsonResponse(payload, status = 200) {
    return {
        ok  : status >= 200 && status < 300,
        status,
        json: async () => payload
    };
}

test.describe('Standalone Memory Core Zero-Build Neo.mjs Explorer', () => {
    test.beforeEach(() => {
        expect(VdomHelper).toBeTruthy();
        expect(DomApiVnodeCreator).toBeTruthy();
        Neo.main.DomAccess.applyBodyCls ??= () => {};
    });

    test('mints an independent static-asset cookie secret that is refused as Bearer or ?token= on /api/*', async () => {
        const tempRoot  = makeTempDir('mc-ui-cookie-');
        const walDir    = path.join(tempRoot, 'wal');
        const indexPath = path.join(tempRoot, 'index.sqlite');

        await seedExplorerMemories(walDir);

        const handle = await startStandaloneUiServer({
            indexPath,
            walDir,
            nodeModulesRoot: NODE_MODULES_ROOT
        });

        try {
            const hostHeader = `127.0.0.1:${handle.port}`;
            expect(handle.cookieToken).toBeTruthy();
            expect(handle.cookieToken).not.toBe(handle.token);

            // 1. Authenticated HTML boot mints HttpOnly SameSite=Strict cookie carrying cookieToken (NOT API token)
            const bootRes = await rawLoopbackRequest({
                port   : handle.port,
                path   : `/?token=${handle.token}`,
                headers: {Host: hostHeader}
            });
            expect(bootRes.statusCode).toBe(200);
            expect(bootRes.body).toContain('./node_modules/neo.mjs/src/MicroLoader.mjs');

            const setCookie = String(bootRes.headers['set-cookie']?.[0] || '');
            expect(setCookie).toContain(`${UI_SESSION_COOKIE_NAME}=${handle.cookieToken}`);
            expect(setCookie).not.toContain(handle.token);
            expect(setCookie).toContain('HttpOnly');
            expect(setCookie).toContain('SameSite=Strict');
            expect(setCookie).toContain('Path=/');

            const cookieHeader = `${UI_SESSION_COOKIE_NAME}=${handle.cookieToken}`;

            // 2. Static UI ES modules and /node_modules/neo.mjs/* authenticate cleanly via cookieToken
            const viewportRes = await rawLoopbackRequest({
                port   : handle.port,
                path   : '/Viewport.mjs',
                headers: {Host: hostHeader, Cookie: cookieHeader}
            });
            expect(viewportRes.statusCode).toBe(200);
            expect(viewportRes.body).toContain('Neo.setupClass(Viewport)');

            const microLoaderRes = await rawLoopbackRequest({
                port   : handle.port,
                path   : '/node_modules/neo.mjs/src/MicroLoader.mjs',
                headers: {Host: hostHeader, Cookie: cookieHeader}
            });
            expect(microLoaderRes.statusCode).toBe(200);

            // 3. API routes refuse BOTH cookie-only requests AND cookieToken replayed as Bearer or ?token=
            for (const apiPath of ['/api/sessions', '/api/search', '/api/stats']) {
                const apiCookieOnly = await rawLoopbackRequest({
                    port   : handle.port,
                    path   : apiPath,
                    headers: {Host: hostHeader, Cookie: cookieHeader}
                });
                expect(apiCookieOnly.statusCode, `${apiPath} must reject cookie-only requests`).toBe(401);
                expect(apiCookieOnly.body).toBe('');

                const cookieAsBearer = await rawLoopbackRequest({
                    port   : handle.port,
                    path   : apiPath,
                    headers: {Host: hostHeader, Authorization: `Bearer ${handle.cookieToken}`}
                });
                expect(cookieAsBearer.statusCode, `${apiPath} must reject cookie secret as Bearer`).toBe(401);
                expect(cookieAsBearer.body).toBe('');

                const cookieAsQuery = await rawLoopbackRequest({
                    port   : handle.port,
                    path   : `${apiPath}?token=${handle.cookieToken}`,
                    headers: {Host: hostHeader}
                });
                expect(cookieAsQuery.statusCode, `${apiPath} must reject cookie secret as ?token=`).toBe(401);
                expect(cookieAsQuery.body).toBe('');
            }

            // 4. Static route rejects cookie carrying API token or explicit invalid Bearer with valid cookie
            const apiTokenInCookie = await rawLoopbackRequest({
                port   : handle.port,
                path   : '/Viewport.mjs',
                headers: {Host: hostHeader, Cookie: `${UI_SESSION_COOKIE_NAME}=${handle.token}`}
            });
            expect(apiTokenInCookie.statusCode).toBe(401);

            const badBearerWithCookie = await rawLoopbackRequest({
                port   : handle.port,
                path   : '/Viewport.mjs',
                headers: {
                    Host         : hostHeader,
                    Cookie       : cookieHeader,
                    Authorization: `Bearer ${generateLocalBearerToken()}`
                }
            });
            expect(badBearerWithCookie.statusCode).toBe(401);
        } finally {
            await handle.close();
            fs.rmSync(tempRoot, {force: true, recursive: true});
        }
    });

    test('AuthToken main-thread addon captures ?token= into sessionStorage and strips only token via history.replaceState', () => {
        const origLocation = globalThis.location;
        const origHistory  = globalThis.history;
        const origStorage  = globalThis.sessionStorage;
        const stored       = new Map();
        const replacedUrls = [];

        globalThis.location = {href: 'http://127.0.0.1:4123/?token=secret-tok-123&view=timeline#anchor', search: '?token=secret-tok-123&view=timeline'};
        globalThis.history  = {
            state       : null,
            replaceState: (_state, _title, url) => replacedUrls.push(url)
        };
        globalThis.sessionStorage = {
            getItem: key => stored.get(key) ?? null,
            setItem: (key, value) => stored.set(key, value)
        };

        let addon;
        try {
            addon = Neo.create(AuthToken, {id: 'mc-test-auth-token'});

            expect(replacedUrls).toEqual(['/?view=timeline#anchor']);
            expect(addon.readSessionToken()).toBe('secret-tok-123');
            expect(stored.get(addon.storageKey)).toBe('secret-tok-123');

            globalThis.location = {href: 'http://127.0.0.1:4123/', search: ''};
            const secondResult = addon.stripUrlToken();
            expect(secondResult).toEqual({stripped: false, token: 'secret-tok-123'});
        } finally {
            addon?.destroy();
            globalThis.location       = origLocation;
            globalThis.history        = origHistory;
            globalThis.sessionStorage = origStorage;
        }
    });

    test('composes session + facet, session + harness, and session + search over single-owner Provider state, shows newest turns and x-of-y counts, and renders empty onboarding', async () => {
        const tempRoot  = makeTempDir('mc-ui-live-');
        const emptyRoot = makeTempDir('mc-ui-live-empty-');
        const longRoot  = makeTempDir('mc-ui-long-');
        const walDir    = path.join(tempRoot, 'wal');
        const indexPath = path.join(tempRoot, 'index.sqlite');
        const longWal   = path.join(longRoot, 'wal');

        await seedExplorerMemories(walDir);

        const longBaseTs = Date.UTC(2026, 11, 28, 0, 0, 0);
        for (let i = 1; i <= 120; i++) {
            await appendWalMemory({
                id             : `long-${String(i).padStart(3, '0')}`,
                timestamp      : longBaseTs + i * 1000,
                workspace      : 'org/long',
                workspaceSource: 'explicit-slug',
                metadata       : {
                    sessionId: 'sess-long',
                    agent    : 'claude-code',
                    harness  : 'claude-code',
                    prompt   : `Long session turn ${i}`,
                    thought  : `Context ${i}`,
                    response : `Response ${i}`
                },
                document              : `Long session turn ${i}`,
                graphProjectionVersion: 1
            }, {dir: longWal, planeId: DEFAULT_STANDALONE_PLANE_ID});
        }

        const handle      = await startStandaloneUiServer({indexPath, walDir, nodeModulesRoot: NODE_MODULES_ROOT});
        const emptyHandle = await startStandaloneUiServer({
            indexPath      : path.join(emptyRoot, 'index.sqlite'),
            walDir         : path.join(emptyRoot, 'wal'),
            nodeModulesRoot: NODE_MODULES_ROOT
        });
        const longHandle = await startStandaloneUiServer({
            indexPath      : path.join(longRoot, 'index.sqlite'),
            walDir         : longWal,
            nodeModulesRoot: NODE_MODULES_ROOT
        });

        const seenAuthHeaders = [];
        const origFetch       = globalThis.fetch;
        const origUrl         = Neo.config.url;
        const origAuthAddon   = Neo.main.addon.AuthToken;
        let   activeBaseUrl   = handle.baseUrl;
        let   stripCalls      = 0;

        globalThis.fetch = async (url, options = {}) => {
            const targetUrl = String(url).startsWith('/') ? `${activeBaseUrl}${url}` : url;
            seenAuthHeaders.push({url: String(url), auth: options.headers?.Authorization ?? null});
            return origFetch(targetUrl, options);
        };

        Neo.config.url = {search: `?token=${handle.token}`};
        Neo.main.addon.AuthToken = {
            readSessionToken: async () => handle.token,
            stripUrlToken   : async () => {
                stripCalls++;
                return {stripped: true, token: handle.token};
            }
        };

        let viewport, emptyViewport, longViewport;

        try {
            viewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {module: ViewportController, autoLoad: false},
                windowId  : 1
            });

            const controller  = viewport.getController();
            const provider    = viewport.getStateProvider();
            const sessionList = controller.getReference('sessionList');
            const turnList    = controller.getReference('turnList');
            const searchField = controller.getReference('searchField');
            const inspector   = controller.getReference('inspector');

            // Provider alone owns filters; controller holds no duplicate filter configs or test seams
            for (const removedProp of [
                'activeFacet', 'activeHarness', 'searchQuery', 'selectedSessionId',
                'selectedTurnId', 'batchingFilterReset', 'turnsRevision', 'requestSeqs',
                'fetchImpl', 'apiBaseUrl'
            ]) {
                expect(removedProp in controller, `controller must not duplicate ${removedProp}`).toBe(false);
            }

            await controller.loadInitialData();

            expect(stripCalls).toBe(1);
            expect(controller.authToken).toBe(handle.token);
            expect(seenAuthHeaders.length).toBe(3);
            expect(seenAuthHeaders.every(entry => entry.auth === `Bearer ${handle.token}`)).toBe(true);

            expect(sessionList.store).toBe(provider.getStore('sessions'));
            expect(turnList.store).toBe(provider.getStore('turns'));
            expect(sessionList.store.getCount()).toBe(2);
            expect(turnList.store.getCount()).toBe(3);
            expect(provider.getData('sessionsCountLabel')).toBe('2 sessions');
            expect(provider.getData('turnsCountLabel')).toBe('3 turns');

            // Shared Format.formatTimestamp used across SessionList, TurnList, and TurnInspector
            const sessionVdom = sessionList.createItemContent(sessionList.store.getAt(0), 0);
            expect(collectVdomText(sessionVdom)).toContain('sess-beta');
            expect(collectVdomText(sessionVdom)).toContain('antigravity');
            expect(collectVdomText(sessionVdom)).toContain(Format.formatTimestamp(sessionList.store.getAt(0).lastTimestamp, false));

            const turnVdom = turnList.createItemContent(turnList.store.getAt(0), 0);
            expect(collectVdomText(turnVdom)).toContain('antigravity');
            expect(collectVdomText(turnVdom)).toContain('decisions: 1');
            expect(collectVdomText(turnVdom)).toContain('artifacts: 1');

            const detailNode = inspector.down({reference: 'detail'});
            expect(detailNode.hidden).toBe(false);
            expect(collectVdomText(detailNode.vdom)).toContain('Ship zero-build Neo.mjs Timeline and Search Explorer app.');

            // Select sess-alpha (newest-first: turn-2 then turn-1), then add Decisions facet -> keeps sess-alpha
            const alphaSession = sessionList.store.items.find(row => row.sessionId === 'sess-alpha');
            controller.onSessionSelect({record: alphaSession});
            await expect.poll(() => turnList.store.items.map(t => t.id)).toEqual(['turn-2', 'turn-1']);
            expect(provider.getData('selectedSessionId')).toBe('sess-alpha');

            controller.onFacetFilter({component: {facetKey: 'decisions'}});
            await expect.poll(() => turnList.store.items.map(t => t.id)).toEqual(['turn-1']);
            expect(provider.getData('selectedSessionId')).toBe('sess-alpha');
            expect(provider.getData('activeFacet')).toBe('decisions');

            // Same sess-alpha + FTS5 search -> keeps sess-alpha (never leaks sess-beta's 'explorer')
            searchField.value = 'explorer';
            await expect.poll(() => turnList.store.getCount()).toBe(0);
            expect(provider.getData('selectedSessionId')).toBe('sess-alpha');

            searchField.value = 'watermark';
            await expect.poll(() => turnList.store.items.map(t => t.id)).toEqual(['turn-1']);
            expect(provider.getData('selectedSessionId')).toBe('sess-alpha');
            expect(provider.getData('statusSummary')).toContain('sess-alpha');
            expect(provider.getData('statusSummary')).toContain('FTS5 (1)');

            // Reset restores all 3 turns and clears filters
            controller.onResetFilters();
            await expect.poll(() => turnList.store.getCount()).toBe(3);
            expect(provider.getData('activeFacet')).toBe('all');
            expect(provider.getData('activeHarness')).toBe('all');
            expect(provider.getData('selectedSessionId')).toBeNull();

            // Session + harness AND harness + session both preserve the chosen session
            controller.onSessionSelect({record: alphaSession});
            await expect.poll(() => turnList.store.items.map(t => t.id)).toEqual(['turn-2', 'turn-1']);
            controller.onHarnessFilter({component: {harnessKey: 'codex-cli'}});
            await expect.poll(() => turnList.store.items.map(t => t.id)).toEqual(['turn-2']);
            expect(provider.getData('selectedSessionId')).toBe('sess-alpha');

            controller.onResetFilters();
            await expect.poll(() => turnList.store.getCount()).toBe(3);
            controller.onHarnessFilter({component: {harnessKey: 'claude-code'}});
            await expect.poll(() => turnList.store.items.map(t => t.id)).toEqual(['turn-1']);
            controller.onSessionSelect({record: alphaSession});
            await expect.poll(() => turnList.store.items.map(t => t.id)).toEqual(['turn-1']);
            expect(provider.getData('selectedSessionId')).toBe('sess-alpha');
            expect(provider.getData('activeHarness')).toBe('claude-code');

            // TurnInspector refreshes same-ID turn automatically via store's native `load` event
            const turnsStore = provider.getStore('turns');
            const activeTurn = turnsStore.getAt(0);
            turnsStore.data = [{
                id             : activeTurn.id,
                sessionId      : activeTurn.sessionId,
                timestamp      : activeTurn.timestamp,
                workspace      : activeTurn.workspace,
                harness        : activeTurn.harness,
                prompt         : 'Refreshed same-ID turn via native store load event',
                decisionContext: activeTurn.decisionContext,
                response       : activeTurn.response,
                facets         : activeTurn.facets
            }];
            expect(collectVdomText(detailNode.vdom)).toContain('Refreshed same-ID turn via native store load event');

            // 120-turn session renders newest 100 first (long-120..long-021) and displays "100 of 120 turns"
            activeBaseUrl  = longHandle.baseUrl;
            Neo.config.url = {search: `?token=${longHandle.token}`};
            Neo.main.addon.AuthToken = {
                readSessionToken: async () => longHandle.token,
                stripUrlToken   : async () => ({stripped: true, token: longHandle.token})
            };

            longViewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {module: ViewportController, autoLoad: false},
                windowId  : 1
            });

            const longController = longViewport.getController();
            const longProvider   = longViewport.getStateProvider();
            await longController.loadInitialData();

            const longSession = longProvider.getStore('sessions').getAt(0);
            longController.onSessionSelect({record: longSession});
            await expect.poll(() => longProvider.getData('selectedSessionId')).toBe('sess-long');
            await expect.poll(() => longProvider.getStore('turns').getAt(0)?.id).toBe('long-120');

            expect(longProvider.getStore('turns').getCount()).toBe(100);
            expect(longProvider.getStore('turns').getAt(99).id).toBe('long-021');
            expect(longProvider.getData('turnsCountLabel')).toBe('100 of 120 turns');

            // Empty SQLite database renders clean onboarding empty-state guidance
            activeBaseUrl  = emptyHandle.baseUrl;
            Neo.config.url = {search: `?token=${emptyHandle.token}`};
            Neo.main.addon.AuthToken = {
                readSessionToken: async () => emptyHandle.token,
                stripUrlToken   : async () => ({stripped: true, token: emptyHandle.token})
            };

            emptyViewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {module: ViewportController, autoLoad: false},
                windowId  : 1
            });

            const emptyController = emptyViewport.getController();
            await emptyController.loadInitialData();

            const emptyCard = emptyController.getReference('inspector').down({reference: 'emptyState'});
            expect(emptyCard.hidden).toBe(false);
            expect(collectVdomText(emptyCard.vdom)).toContain('No memories recorded yet');
            expect(collectVdomText(emptyCard.vdom)).toContain('neo-memory-core');
        } finally {
            viewport?.destroy();
            longViewport?.destroy();
            emptyViewport?.destroy();
            globalThis.fetch         = origFetch;
            Neo.config.url           = origUrl;
            Neo.main.addon.AuthToken = origAuthAddon;
            await handle.close();
            await longHandle.close();
            await emptyHandle.close();
            fs.rmSync(tempRoot, {force: true, recursive: true});
            fs.rmSync(longRoot, {force: true, recursive: true});
            fs.rmSync(emptyRoot, {force: true, recursive: true});
        }
    });

    test('buffers rapid typing via static delayable, guards out-of-order A/B races via AbortSignal, shows x-of-y truncation labels, and aborts cleanly on destroy', async () => {
        const requests  = [];
        const origFetch = globalThis.fetch;
        const origAddon = Neo.main.addon.AuthToken;

        Neo.main.addon.AuthToken = {
            readSessionToken: async () => 'race-token',
            stripUrlToken   : async () => ({stripped: false, token: 'race-token'})
        };

        globalThis.fetch = (url, options = {}) => {
            const deferred = createDeferred();
            requests.push({url: String(url), signal: options.signal ?? null, deferred});
            return deferred.promise;
        };

        let viewport;
        try {
            viewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {module: ViewportController, authToken: 'race-token', autoLoad: false},
                windowId  : 1
            });

            const controller  = viewport.getController();
            const provider    = viewport.getStateProvider();
            const searchField = controller.getReference('searchField');
            const turnList    = controller.getReference('turnList');
            const inspector   = controller.getReference('inspector');
            const detailNode  = inspector.down({reference: 'detail'});
            provider.setData({isLoading: false});

            // 1. Static delayable buffer coalesces 17 rapid search edits into 1 fetch
            const typed = 'seventeen-letters';
            for (let i = 1; i <= typed.length; i++) {
                searchField.value = typed.slice(0, i);
            }
            expect(requests).toHaveLength(0);

            await expect.poll(() => requests.length).toBe(1);
            expect(requests[0].url).toContain(`q=${typed}`);
            requests[0].deferred.resolve(createJsonResponse({
                query        : typed,
                retrievalMode: 'lexical-fts5',
                count        : 100,
                total        : 6000,
                results      : [{
                    id             : 'turn-buf',
                    sessionId      : 'sess-buf',
                    timestamp      : '2026-12-27T12:05:00.000Z',
                    workspace      : 'org/buf',
                    harness        : 'claude-code',
                    prompt         : 'Buffered match',
                    decisionContext: 'Buffered context',
                    response       : 'Buffered response',
                    miniSummary    : 'Buffered match',
                    facets         : {decisions: [], failures: [], artifacts: []}
                }]
            }));
            await expect.poll(() => provider.getData('turnsCountLabel')).toBe('1 of 6000 turns');
            provider.setData({isLoading: false, totalSessions: 294, totalTurns: 6000, visibleSessionCount: 200, matchedSessionCount: 294});
            expect(provider.getData('sessionsCountLabel')).toBe('200 of 294 sessions');
            expect(provider.getData('statusSummary')).toContain('FTS5 (1 of 6000)');

            // 2. Out-of-order A/B race: query A starts, then query B aborts A; B resolves first, late A is ignored
            searchField.value = 'queryA';
            await expect.poll(() => requests.length).toBe(2);
            const reqA = requests[1];
            expect(reqA.url).toContain('q=queryA');
            expect(reqA.signal?.aborted).toBe(false);

            searchField.value = 'queryB';
            await expect.poll(() => requests.length).toBe(3);
            const reqB = requests[2];
            expect(reqB.url).toContain('q=queryB');
            expect(reqA.signal?.aborted).toBe(true);
            expect(reqB.signal?.aborted).toBe(false);

            reqB.deferred.resolve(createJsonResponse({
                query        : 'queryB',
                retrievalMode: 'lexical-fts5',
                count        : 1,
                total        : 1,
                results      : [{
                    id             : 'turn-B',
                    sessionId      : 'sess-B',
                    timestamp      : '2026-12-27T12:10:00.000Z',
                    workspace      : 'org/B',
                    harness        : 'codex-cli',
                    prompt         : 'Result for query B only',
                    decisionContext: 'Context B wins',
                    response       : 'Response B',
                    miniSummary    : 'Result for query B only',
                    facets         : {decisions: ['Decision B'], failures: [], artifacts: []}
                }]
            }));

            await expect.poll(() => turnList.store.getAt(0)?.id).toBe('turn-B');
            expect(provider.getData('selectedTurnId')).toBe('turn-B');
            expect(collectVdomText(detailNode.vdom)).toContain('Result for query B only');
            expect(collectVdomText(detailNode.vdom)).toContain('Context B wins');

            // Late resolution for aborted query A MUST NOT overwrite B
            reqA.deferred.resolve(createJsonResponse({
                query        : 'queryA',
                retrievalMode: 'lexical-fts5',
                count        : 1,
                total        : 1,
                results      : [{
                    id             : 'turn-A-stale',
                    sessionId      : 'sess-A',
                    timestamp      : '2026-12-27T12:00:00.000Z',
                    workspace      : 'org/A',
                    harness        : 'claude-code',
                    prompt         : 'STALE query A row that must never appear',
                    decisionContext: 'STALE context A',
                    response       : 'STALE response A',
                    miniSummary    : 'STALE query A row',
                    facets         : {decisions: [], failures: [], artifacts: []}
                }]
            }));

            await new Promise(resolve => setTimeout(resolve, 25));
            expect(turnList.store.items.map(item => item.id)).toEqual(['turn-B']);
            expect(provider.getData('selectedTurnId')).toBe('turn-B');
            expect(collectVdomText(detailNode.vdom)).toContain('Result for query B only');
            expect(collectVdomText(detailNode.vdom)).not.toContain('STALE');

            // 3. Clearing the query resets cleanly to chronological timeline
            searchField.value = '';
            await expect.poll(() => requests.length).toBe(4);
            const reqClear = requests[3];
            expect(reqClear.url).not.toContain('q=');

            reqClear.deferred.resolve(createJsonResponse({
                query        : '',
                retrievalMode: 'chronological',
                count        : 2,
                total        : 2,
                results      : [{
                    id             : 'turn-chron-1',
                    sessionId      : 'sess-chron',
                    timestamp      : '2026-12-27T12:20:00.000Z',
                    workspace      : 'org/chron',
                    harness        : 'antigravity',
                    prompt         : 'Chronological turn 1',
                    decisionContext: 'Chronological context',
                    response       : 'Chronological response',
                    miniSummary    : 'Chronological turn 1',
                    facets         : {decisions: [], failures: [], artifacts: []}
                }, {
                    id             : 'turn-chron-2',
                    sessionId      : 'sess-chron',
                    timestamp      : '2026-12-27T12:15:00.000Z',
                    workspace      : 'org/chron',
                    harness        : 'claude-code',
                    prompt         : 'Chronological turn 2',
                    decisionContext: 'Older context',
                    response       : 'Older response',
                    miniSummary    : 'Chronological turn 2',
                    facets         : {decisions: [], failures: [], artifacts: []}
                }]
            }));

            await expect.poll(() => turnList.store.getCount()).toBe(2);
            expect(turnList.store.items.map(item => item.id)).toEqual(['turn-chron-1', 'turn-chron-2']);
            expect(provider.getData('selectedTurnId')).toBe('turn-chron-1');

            // 4. Destroy-in-flight aborts pending fetch AND cancels pending buffered timer without mutations
            searchField.value = 'inflight-before-destroy';
            await expect.poll(() => requests.length).toBe(5);
            const reqInFlight = requests[4];
            expect(reqInFlight.signal?.aborted).toBe(false);

            searchField.value = 'buffered-before-destroy';
            const turnsStoreRef = provider.getStore('turns');
            let   mutationCount = 0;
            turnsStoreRef.on('load', () => { mutationCount++; });

            viewport.destroy();
            viewport = null;

            expect(controller.isDestroyed).toBe(true);
            expect(reqInFlight.signal?.aborted).toBe(true);

            reqInFlight.deferred.resolve(createJsonResponse({
                query        : 'inflight-before-destroy',
                retrievalMode: 'lexical-fts5',
                count        : 1,
                total        : 1,
                results      : [{id: 'post-destroy-turn', prompt: 'Should never mutate'}]
            }));

            await new Promise(resolve => setTimeout(resolve, 160));
            expect(requests).toHaveLength(5);
            expect(mutationCount).toBe(0);
        } finally {
            viewport?.destroy();
            globalThis.fetch         = origFetch;
            Neo.main.addon.AuthToken = origAddon;
        }
    });

    test('satisfies two-operation consumer check ([mergeFrom] subclass customization + batched reactive set) and Neo.setupClass structural contract', () => {
        class CustomExplorerViewport extends Viewport {
            static config = {
                className      : 'MemoryCoreExplorerTest.CustomExplorerViewport',
                inspectorConfig: {
                    headerConfig: {
                        cls: ['mc-pane-header', 'custom-inspector-header']
                    }
                },
                searchFieldConfig: {
                    placeholderText: 'Custom merged search placeholder'
                }
            }
        }

        const RegisteredCustomViewport = Neo.setupClass(CustomExplorerViewport);
        const customView               = Neo.create(RegisteredCustomViewport, {
            appName,
            autoMount : false,
            controller: {module: ViewportController, autoLoad: false},
            windowId  : 1
        });

        try {
            const controller  = customView.getController();
            const searchField = controller.getReference('searchField');
            const inspector   = controller.getReference('inspector');
            const inspHeader  = inspector.down({reference: 'header'});

            expect(searchField.placeholderText).toBe('Custom merged search placeholder');
            expect(inspHeader.cls).toContain('custom-inspector-header');

            inspector.set({
                isEmptyStore: false,
                turn        : {
                    id             : 'direct-turn-1',
                    sessionId      : 'direct-sess',
                    harness        : 'claude-code',
                    prompt         : 'Direct reactive set prompt',
                    decisionContext: 'Direct reactive decision context',
                    response       : 'Direct reactive response',
                    facets         : {decisions: ['Direct decision'], failures: [], artifacts: []}
                }
            });

            const detailNode = inspector.down({reference: 'detail'});
            expect(detailNode.hidden).toBe(false);
            expect(collectVdomText(detailNode.vdom)).toContain('Direct reactive set prompt');
            expect(collectVdomText(detailNode.vdom)).toContain('Direct decision');
        } finally {
            customView.destroy();
        }

        const walkMjs = dir => {
            const found = [];
            for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
                const abs = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    found.push(...walkMjs(abs));
                } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
                    found.push(abs);
                }
            }
            return found;
        };

        const uiModules = walkMjs(UI_ROOT);
        expect(uiModules.length).toBeGreaterThanOrEqual(12);

        for (const file of uiModules) {
            const rel = path.relative(UI_ROOT, file).split(path.sep).join('/');
            const src = fs.readFileSync(file, 'utf8');

            expect(src, `${rel} must not use document.createElement`).not.toContain('document.createElement');
            expect(src, `${rel} must not use innerHTML`).not.toContain('innerHTML');
            expect(src, `${rel} must not define #private methods`).not.toMatch(/^\s*(?:async\s+)?#[a-zA-Z0-9_]+\s*\(/m);

            if (rel !== 'app.mjs') {
                expect(src, `${rel} must register its class with Neo.setupClass(...)`).toMatch(/export default Neo\.setupClass\(/);
            }
        }
    });

    test('paginates >200 sessions and >100 turns via Load More while preserving active filters, selection, and inspector content (#2901)', async () => {
        const tempRoot  = makeTempDir('mc-ui-page-');
        const walDir    = path.join(tempRoot, 'wal');
        const indexPath = path.join(tempRoot, 'index.sqlite');
        const baseTs    = Date.UTC(2026, 11, 28, 1, 0, 0);

        // Seed 215 distinct sessions (205 claude-code + 10 codex-cli) plus 115 extra turns in sess-001
        for (let i = 1; i <= 215; i++) {
            const harness = i <= 205 ? 'claude-code' : 'codex-cli';
            await appendWalMemory({
                id             : `ps-${String(i).padStart(3, '0')}-t1`,
                timestamp      : baseTs + i * 1000,
                workspace      : 'org/paged',
                workspaceSource: 'explicit-slug',
                metadata       : {
                    sessionId: `sess-${String(i).padStart(3, '0')}`,
                    agent    : harness,
                    harness,
                    prompt   : `Session ${i} opening turn`,
                    thought  : `Thought ${i}`,
                    response : `Response ${i}`
                },
                document              : `Session ${i} opening turn`,
                graphProjectionVersion: 1
            }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});
        }

        for (let t = 2; t <= 115; t++) {
            await appendWalMemory({
                id             : `ps-001-t${String(t).padStart(3, '0')}`,
                timestamp      : baseTs + 300_000 + t * 1000,
                workspace      : 'org/paged',
                workspaceSource: 'explicit-slug',
                metadata       : {
                    sessionId: 'sess-001',
                    agent    : 'claude-code',
                    harness  : 'claude-code',
                    prompt   : `Paged session 1 turn ${t}`,
                    thought  : `Paged thought ${t}`,
                    response : `Paged response ${t}`,
                    decisions: t % 2 === 0 ? [`Decision ${t}`] : []
                },
                document              : `Paged session 1 turn ${t}`,
                graphProjectionVersion: 1
            }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});
        }

        const handle    = await startStandaloneUiServer({indexPath, walDir, nodeModulesRoot: NODE_MODULES_ROOT});
        const origFetch = globalThis.fetch;
        const origUrl   = Neo.config.url;
        const origAddon = Neo.main.addon.AuthToken;
        const seenUrls  = [];

        globalThis.fetch = async (url, options = {}) => {
            seenUrls.push(String(url));
            const targetUrl = String(url).startsWith('/') ? `${handle.baseUrl}${url}` : url;
            return origFetch(targetUrl, options);
        };
        Neo.config.url = {search: `?token=${handle.token}`};
        Neo.main.addon.AuthToken = {
            readSessionToken: async () => handle.token,
            stripUrlToken   : async () => ({stripped: true, token: handle.token})
        };

        let viewport;
        try {
            viewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {module: ViewportController, autoLoad: false},
                windowId  : 1
            });

            const controller          = viewport.getController();
            const provider            = viewport.getStateProvider();
            const sessionsStore       = provider.getStore('sessions');
            const turnsStore          = provider.getStore('turns');
            const loadMoreSessionsBtn = controller.getReference('loadMoreSessions');
            const loadMoreTurnsBtn    = controller.getReference('loadMoreTurns');
            const inspectorDetail     = controller.getReference('inspector').down({reference: 'detail'});

            await controller.loadInitialData();

            // AC-1: >200 sessions -> initial 200 loaded, Load More visible, offset=200 appends remaining 15 with zero duplicates
            expect(sessionsStore.getCount()).toBe(200);
            expect(provider.getData('sessionsCountLabel')).toBe('200 of 215 sessions');
            expect(provider.getData('hasMoreSessions')).toBe(true);
            expect(loadMoreSessionsBtn.hidden).toBe(false);

            await controller.loadMoreSessions();
            expect(seenUrls.some(url => url.includes('/api/sessions?') && url.includes('limit=200') && url.includes('offset=200'))).toBe(true);
            expect(sessionsStore.getCount()).toBe(215);
            expect(new Set(sessionsStore.items.map(item => item.id)).size).toBe(215);
            expect(provider.getData('sessionsCountLabel')).toBe('215 sessions');
            expect(provider.getData('hasMoreSessions')).toBe(false);
            expect(loadMoreSessionsBtn.hidden).toBe(true);

            // AC-1 with active harness filter (205 claude-code sessions -> 200 then +5)
            controller.onHarnessFilter({component: {harnessKey: 'claude-code'}});
            await expect.poll(() => sessionsStore.getCount()).toBe(200);
            expect(provider.getData('sessionsCountLabel')).toBe('200 of 205 sessions');
            expect(provider.getData('hasMoreSessions')).toBe(true);

            await controller.loadMoreSessions();
            expect(seenUrls.some(url => url.includes('/api/sessions?') && url.includes('harness=claude-code') && url.includes('offset=200'))).toBe(true);
            expect(sessionsStore.getCount()).toBe(205);
            expect(provider.getData('sessionsCountLabel')).toBe('205 sessions');
            expect(provider.getData('hasMoreSessions')).toBe(false);

            // AC-2: >100 turns in sess-001 -> select ps-001-t110, load more appends remaining 15 in order, preserves selectedTurnId & inspector
            const sess001 = sessionsStore.items.find(row => row.sessionId === 'sess-001');
            controller.onSessionSelect({record: sess001});
            await expect.poll(() => provider.getData('turnsCountLabel')).toBe('100 of 115 turns');
            expect(turnsStore.getCount()).toBe(100);
            expect(turnsStore.getAt(0).id).toBe('ps-001-t115');
            expect(provider.getData('hasMoreTurns')).toBe(true);
            expect(loadMoreTurnsBtn.hidden).toBe(false);

            const selectedTurn = turnsStore.get('ps-001-t110');
            controller.onTurnSelect({record: selectedTurn});
            expect(provider.getData('selectedTurnId')).toBe('ps-001-t110');
            expect(collectVdomText(inspectorDetail.vdom)).toContain('Paged session 1 turn 110');

            await controller.loadMoreTurns();
            expect(seenUrls.some(url =>
                url.includes('/api/search?')
                && url.includes('limit=100')
                && url.includes('offset=100')
                && url.includes('session=sess-001')
                && url.includes('harness=claude-code')
            )).toBe(true);
            expect(turnsStore.getCount()).toBe(115);
            expect(turnsStore.getAt(100).id).toBe('ps-001-t015');
            expect(turnsStore.getAt(114).id).toBe('ps-001-t1');
            expect(provider.getData('turnsCountLabel')).toBe('115 turns');
            expect(provider.getData('hasMoreTurns')).toBe(false);
            expect(loadMoreTurnsBtn.hidden).toBe(true);
            expect(provider.getData('selectedTurnId')).toBe('ps-001-t110');
            expect(collectVdomText(inspectorDetail.vdom)).toContain('Paged session 1 turn 110');
        } finally {
            viewport?.destroy();
            globalThis.fetch         = origFetch;
            Neo.config.url           = origUrl;
            Neo.main.addon.AuthToken = origAddon;
            await handle.close();
            fs.rmSync(tempRoot, {force: true, recursive: true});
        }
    });

    test('aborts in-flight load-more requests immediately on filter change and prevents duplicate concurrent page fetches (#2901)', async () => {
        const requests  = [];
        const origFetch = globalThis.fetch;
        const origAddon = Neo.main.addon.AuthToken;

        Neo.main.addon.AuthToken = {
            readSessionToken: async () => 'page-race-token',
            stripUrlToken   : async () => ({stripped: false, token: 'page-race-token'})
        };
        globalThis.fetch = (url, options = {}) => {
            const deferred = createDeferred();
            requests.push({url: String(url), signal: options.signal ?? null, deferred});
            return deferred.promise;
        };

        let viewport;
        try {
            viewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {module: ViewportController, authToken: 'page-race-token', autoLoad: false},
                windowId  : 1
            });

            const controller = viewport.getController();
            const provider   = viewport.getStateProvider();
            const turnsStore = provider.getStore('turns');
            const sessStore  = provider.getStore('sessions');

            turnsStore.data = [{
                id             : 'init-turn-1',
                sessionId      : 'sess-init',
                timestamp      : '2026-12-28T12:00:00.000Z',
                workspace      : 'org/init',
                harness        : 'claude-code',
                prompt         : 'Initial turn 1',
                decisionContext: 'Initial ctx',
                response       : 'Initial resp',
                facets         : {decisions: [], failures: [], artifacts: []}
            }];
            sessStore.data = [{
                id           : 'org/init\0sess-init',
                sessionId    : 'sess-init',
                workspace    : 'org/init',
                harness      : 'claude-code',
                turnCount    : 1,
                lastTimestamp: '2026-12-28T12:00:00.000Z',
                summary      : 'Initial session'
            }];
            provider.setData({
                isLoading          : false,
                matchedSessionCount: 250,
                matchedTurnCount   : 150,
                selectedTurnId     : 'init-turn-1',
                visibleSessionCount: 1,
                visibleTurnCount   : 1
            });

            // 1. Trigger loadMoreTurns -> duplicate concurrent call is ignored
            const pendingTurnsAppend = controller.loadMoreTurns();
            expect(provider.getData('isLoadingMoreTurns')).toBe(true);
            expect(requests).toHaveLength(1);
            expect(requests[0].url).toContain('offset=1');

            const duplicateResult = await controller.loadMoreTurns();
            expect(duplicateResult).toBeNull();
            expect(requests).toHaveLength(1);

            // 2. Changing facet filter synchronously aborts in-flight loadMoreTurns before the 120ms buffer fires
            const staleTurnReq = requests[0];
            controller.onFacetFilter({component: {facetKey: 'decisions'}});
            expect(staleTurnReq.signal?.aborted).toBe(true);
            expect(provider.getData('isLoadingMoreTurns')).toBe(false);

            // Late resolution of stale append must never mix into the filtered view
            staleTurnReq.deferred.resolve(createJsonResponse({
                total  : 150,
                results: [{id: 'stale-appended-turn', prompt: 'STALE APPEND MUST NOT APPEAR'}]
            }));
            await pendingTurnsAppend;
            expect(turnsStore.items.map(t => t.id)).toEqual(['init-turn-1']);

            await expect.poll(() => requests.length).toBe(2);
            const filteredReq = requests[1];
            expect(filteredReq.url).toContain('facet=decisions');
            expect(filteredReq.url).not.toContain('offset=');
            filteredReq.deferred.resolve(createJsonResponse({
                total  : 1,
                results: [{
                    id             : 'decision-only-turn',
                    sessionId      : 'sess-dec',
                    timestamp      : '2026-12-28T12:05:00.000Z',
                    workspace      : 'org/dec',
                    harness        : 'claude-code',
                    prompt         : 'Filtered decision turn',
                    decisionContext: 'Decision ctx',
                    response       : 'Decision resp',
                    facets         : {decisions: ['D1'], failures: [], artifacts: []}
                }]
            }));
            await expect.poll(() => turnsStore.items.map(t => t.id)).toEqual(['decision-only-turn']);

            // 3. In-flight loadMoreSessions aborts cleanly when Reset Filters fires
            const pendingSessionsAppend = controller.loadMoreSessions();
            expect(provider.getData('isLoadingMoreSessions')).toBe(true);
            const staleSessionsReq = requests.at(-1);
            expect(staleSessionsReq.url).toContain('/api/sessions?');
            expect(staleSessionsReq.url).toContain('offset=1');

            controller.onResetFilters();
            expect(staleSessionsReq.signal?.aborted).toBe(true);
            expect(provider.getData('isLoadingMoreSessions')).toBe(false);

            staleSessionsReq.deferred.resolve(createJsonResponse({
                total   : 250,
                sessions: [{sessionId: 'stale-sess', workspace: 'org/stale', harness: 'claude-code'}]
            }));
            await pendingSessionsAppend;
            expect(sessStore.items.some(s => s.sessionId === 'stale-sess')).toBe(false);
        } finally {
            viewport?.destroy();
            globalThis.fetch         = origFetch;
            Neo.main.addon.AuthToken = origAddon;
        }
    });

    test('blocks appends during fresh filter loads, ends paging on zero-new-row overlap pages, and clears errorMessage after session append recovery (#2901)', async () => {
        const requests  = [];
        const origFetch = globalThis.fetch;
        const origAddon = Neo.main.addon.AuthToken;

        Neo.main.addon.AuthToken = {
            readSessionToken: async () => 'guard-token',
            stripUrlToken   : async () => ({stripped: false, token: 'guard-token'})
        };
        globalThis.fetch = (url, options = {}) => {
            const deferred = createDeferred();
            requests.push({url: String(url), signal: options.signal ?? null, deferred});
            return deferred.promise;
        };

        let viewport;
        try {
            viewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {module: ViewportController, authToken: 'guard-token', autoLoad: false},
                windowId  : 1
            });

            const controller          = viewport.getController();
            const provider            = viewport.getStateProvider();
            const sessStore           = provider.getStore('sessions');
            const turnsStore          = provider.getStore('turns');
            const loadMoreSessionsBtn = controller.getReference('loadMoreSessions');
            const loadMoreTurnsBtn    = controller.getReference('loadMoreTurns');

            sessStore.data = [{
                id           : 'org/live\0sess-claude-1',
                sessionId    : 'sess-claude-1',
                workspace    : 'org/live',
                harness      : 'claude-code',
                turnCount    : 1,
                lastTimestamp: '2026-12-28T12:00:00.000Z',
                summary      : 'Claude session'
            }];
            turnsStore.data = [{
                id             : 'turn-plain-1',
                sessionId      : 'sess-claude-1',
                timestamp      : '2026-12-28T12:00:00.000Z',
                workspace      : 'org/live',
                harness        : 'claude-code',
                prompt         : 'Plain turn',
                decisionContext: 'Plain ctx',
                response       : 'Plain resp',
                facets         : {decisions: [], failures: [], artifacts: []}
            }];
            provider.setData({
                isLoading          : false,
                matchedSessionCount: 10,
                matchedTurnCount   : 10,
                selectedTurnId     : 'turn-plain-1',
                visibleSessionCount: 1,
                visibleTurnCount   : 1
            });

            // Changing harness starts a fresh sessions fetch; calling loadMoreSessions() must NOT abort it
            controller.onHarnessFilter({component: {harnessKey: 'codex-cli'}});
            expect(requests).toHaveLength(1);
            const freshSessionsReq = requests[0];
            expect(freshSessionsReq.url).toContain('/api/sessions?');
            expect(freshSessionsReq.url).toContain('harness=codex-cli');
            expect(freshSessionsReq.url).not.toContain('offset=');

            expect(await controller.loadMoreSessions()).toBeNull();
            expect(freshSessionsReq.signal?.aborted).toBe(false);
            expect(requests).toHaveLength(1);

            // Calling loadMoreTurns() before the 120ms buffer fires must NOT issue an append
            expect(await controller.loadMoreTurns()).toBeNull();
            expect(requests).toHaveLength(1);

            // Wait for buffered fresh turns request to go in flight; calling loadMoreTurns() must NOT abort it either
            await expect.poll(() => requests.length).toBe(2);
            const freshTurnsReq = requests[1];
            expect(freshTurnsReq.url).toContain('/api/search?');
            expect(freshTurnsReq.url).toContain('harness=codex-cli');
            expect(freshTurnsReq.url).not.toContain('offset=');

            expect(await controller.loadMoreTurns()).toBeNull();
            expect(freshTurnsReq.signal?.aborted).toBe(false);
            expect(requests).toHaveLength(2);

            freshSessionsReq.deferred.resolve(createJsonResponse({
                total   : 5,
                sessions: [{
                    sessionId    : 'sess-codex-1',
                    workspace    : 'org/live',
                    harness      : 'codex-cli',
                    turnCount    : 1,
                    lastTimestamp: '2026-12-28T12:10:00.000Z',
                    summary      : 'Codex session'
                }]
            }));
            freshTurnsReq.deferred.resolve(createJsonResponse({
                total  : 5,
                results: [{
                    id             : 'turn-codex-1',
                    sessionId      : 'sess-codex-1',
                    timestamp      : '2026-12-28T12:10:00.000Z',
                    workspace      : 'org/live',
                    harness        : 'codex-cli',
                    prompt         : 'Codex turn',
                    decisionContext: 'Codex ctx',
                    response       : 'Codex resp',
                    facets         : {decisions: ['D-codex'], failures: [], artifacts: []}
                }]
            }));

            await expect.poll(() => sessStore.items.map(s => s.sessionId)).toEqual(['sess-codex-1']);
            await expect.poll(() => turnsStore.items.map(t => t.id)).toEqual(['turn-codex-1']);
            expect(provider.getData('hasMoreSessions')).toBe(true);
            expect(provider.getData('hasMoreTurns')).toBe(true);

            // Failed loadMoreSessions sets errorMessage; subsequent successful loadMoreSessions clears it
            const failedSessAppend = controller.loadMoreSessions();
            await expect.poll(() => requests.length).toBe(3);
            requests[2].deferred.resolve(createJsonResponse({error: 'boom'}, 500));
            await failedSessAppend;
            expect(provider.getData('errorMessage')).toContain('500');

            // Sessions overlap page: server returns only already-loaded rows (e.g. live arrivals shifted offset) -> clamps & hides button + clears errorMessage
            const dupSessAppend = controller.loadMoreSessions();
            await expect.poll(() => requests.length).toBe(4);
            requests[3].deferred.resolve(createJsonResponse({
                total   : 5,
                sessions: [{
                    sessionId    : 'sess-codex-1',
                    workspace    : 'org/live',
                    harness      : 'codex-cli',
                    turnCount    : 1,
                    lastTimestamp: '2026-12-28T12:10:00.000Z',
                    summary      : 'Codex session'
                }]
            }));
            await dupSessAppend;
            expect(sessStore.getCount()).toBe(1);
            expect(provider.getData('matchedSessionCount')).toBe(1);
            expect(provider.getData('hasMoreSessions')).toBe(false);
            expect(loadMoreSessionsBtn.hidden).toBe(true);
            expect(provider.getData('errorMessage')).toBeNull();

            // Turns overlap page: server returns only already-loaded turns -> clamps matchedTurnCount & hides button
            const dupTurnsAppend = controller.loadMoreTurns();
            await expect.poll(() => requests.length).toBe(5);
            requests[4].deferred.resolve(createJsonResponse({
                total  : 5,
                results: [{
                    id             : 'turn-codex-1',
                    sessionId      : 'sess-codex-1',
                    timestamp      : '2026-12-28T12:10:00.000Z',
                    workspace      : 'org/live',
                    harness        : 'codex-cli',
                    prompt         : 'Codex turn',
                    decisionContext: 'Codex ctx',
                    response       : 'Codex resp',
                    facets         : {decisions: ['D-codex'], failures: [], artifacts: []}
                }]
            }));
            await dupTurnsAppend;
            expect(turnsStore.getCount()).toBe(1);
            expect(provider.getData('matchedTurnCount')).toBe(1);
            expect(provider.getData('hasMoreTurns')).toBe(false);
            expect(loadMoreTurnsBtn.hidden).toBe(true);
        } finally {
            viewport?.destroy();
            globalThis.fetch         = origFetch;
            Neo.main.addon.AuthToken = origAddon;
        }
    });

    test('clears store and counts on failed fresh filter reloads while preserving state on aborted loads and recovering on next success', async () => {
        const requests  = [];
        const origFetch = globalThis.fetch;
        const origAddon = Neo.main.addon.AuthToken;

        Neo.main.addon.AuthToken = {
            readSessionToken: async () => 'reload-err-token',
            stripUrlToken   : async () => ({stripped: false, token: 'reload-err-token'})
        };
        globalThis.fetch = (url, options = {}) => {
            const deferred = createDeferred();
            requests.push({url: String(url), signal: options.signal ?? null, deferred});
            return deferred.promise;
        };

        let viewport;
        try {
            viewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {module: ViewportController, authToken: 'reload-err-token', autoLoad: false},
                windowId  : 1
            });

            const controller          = viewport.getController();
            const provider            = viewport.getStateProvider();
            const sessStore           = provider.getStore('sessions');
            const turnsStore          = provider.getStore('turns');
            const loadMoreSessionsBtn = controller.getReference('loadMoreSessions');
            const loadMoreTurnsBtn    = controller.getReference('loadMoreTurns');

            sessStore.data = [{
                id           : 'org/old\0sess-old-1',
                sessionId    : 'sess-old-1',
                workspace    : 'org/old',
                harness      : 'claude-code',
                turnCount    : 1,
                lastTimestamp: '2026-12-28T12:00:00.000Z',
                summary      : 'Old session'
            }];
            turnsStore.data = [{
                id             : 'turn-old-1',
                sessionId      : 'sess-old-1',
                timestamp      : '2026-12-28T12:00:00.000Z',
                workspace      : 'org/old',
                harness        : 'claude-code',
                prompt         : 'Old unfiltered turn',
                decisionContext: 'Old ctx',
                response       : 'Old resp',
                facets         : {decisions: [], failures: [], artifacts: []}
            }];
            provider.setData({
                isLoading          : false,
                matchedSessionCount: 250,
                matchedTurnCount   : 230,
                selectedTurnId     : 'turn-old-1',
                visibleSessionCount: 1,
                visibleTurnCount   : 1
            });

            // 1. Aborted fresh turns reload must leave store, counts, and errorMessage alone
            const abortedTurnLoad = controller.loadTurns();
            const reqAbortedTurn  = requests.at(-1);
            const secondTurnLoad  = controller.loadTurns();
            const reqSecondTurn   = requests.at(-1);
            expect(reqAbortedTurn.signal?.aborted).toBe(true);

            reqAbortedTurn.deferred.resolve(createJsonResponse({error: 'stale-500'}, 500));
            await abortedTurnLoad;
            expect(turnsStore.getCount()).toBe(1);
            expect(provider.getData('visibleTurnCount')).toBe(1);
            expect(provider.getData('matchedTurnCount')).toBe(230);
            expect(provider.getData('hasMoreTurns')).toBe(true);
            expect(provider.getData('errorMessage')).toBeNull();

            // Resolve second fresh turns load cleanly so baseline stays populated
            reqSecondTurn.deferred.resolve(createJsonResponse({
                total  : 230,
                results: [{
                    id             : 'turn-old-1',
                    sessionId      : 'sess-old-1',
                    timestamp      : '2026-12-28T12:00:00.000Z',
                    workspace      : 'org/old',
                    harness        : 'claude-code',
                    prompt         : 'Old unfiltered turn',
                    decisionContext: 'Old ctx',
                    response       : 'Old resp',
                    facets         : {decisions: [], failures: [], artifacts: []}
                }]
            }));
            await secondTurnLoad;
            expect(turnsStore.getCount()).toBe(1);
            expect(provider.getData('hasMoreTurns')).toBe(true);

            // 2. Filter changes and fresh turns reload returns 500 -> store empties, counts zero, hasMoreTurns false, errorMessage set
            controller.onFacetFilter({component: {facetKey: 'decisions'}});
            await expect.poll(() => requests.length).toBe(3);
            const failedTurnsReq = requests[2];
            expect(failedTurnsReq.url).toContain('facet=decisions');
            failedTurnsReq.deferred.resolve(createJsonResponse({error: 'db unavailable'}, 500));

            await expect.poll(() => provider.getData('errorMessage')).toContain('500');
            expect(turnsStore.getCount()).toBe(0);
            expect(provider.getData('visibleTurnCount')).toBe(0);
            expect(provider.getData('matchedTurnCount')).toBe(0);
            expect(provider.getData('hasMoreTurns')).toBe(false);
            expect(provider.getData('selectedTurnId')).toBeNull();
            expect(loadMoreTurnsBtn.hidden).toBe(true);
            expect(await controller.loadMoreTurns()).toBeNull();
            expect(requests).toHaveLength(3);

            // 3. Aborted fresh sessions reload leaves sessions store and counts intact
            const abortedSessLoad = controller.loadSessions();
            const reqAbortedSess  = requests.at(-1);
            const failedSessLoad  = controller.loadSessions();
            const reqFailedSess   = requests.at(-1);
            expect(reqAbortedSess.signal?.aborted).toBe(true);

            reqAbortedSess.deferred.resolve(createJsonResponse({error: 'stale-500'}, 500));
            await abortedSessLoad;
            expect(sessStore.getCount()).toBe(1);
            expect(provider.getData('visibleSessionCount')).toBe(1);
            expect(provider.getData('matchedSessionCount')).toBe(250);
            expect(provider.getData('hasMoreSessions')).toBe(true);

            // 4. Failed fresh sessions reload (500) empties sessions store and zeroes counts
            reqFailedSess.deferred.resolve(createJsonResponse({error: 'sessions down'}, 500));
            await failedSessLoad;
            expect(provider.getData('errorMessage')).toContain('500');
            expect(sessStore.getCount()).toBe(0);
            expect(provider.getData('visibleSessionCount')).toBe(0);
            expect(provider.getData('matchedSessionCount')).toBe(0);
            expect(provider.getData('hasMoreSessions')).toBe(false);
            expect(loadMoreSessionsBtn.hidden).toBe(true);
            expect(await controller.loadMoreSessions()).toBeNull();

            // 5. Next successful loads fill both lists and clear the error banner
            const recoverSessions = controller.loadSessions();
            const reqRecSess      = requests.at(-1);
            const recoverTurns    = controller.loadTurns();
            const reqRecTurns     = requests.at(-1);

            reqRecSess.deferred.resolve(createJsonResponse({
                total   : 1,
                sessions: [{
                    sessionId    : 'sess-recovered',
                    workspace    : 'org/new',
                    harness      : 'codex-cli',
                    turnCount    : 1,
                    lastTimestamp: '2026-12-28T13:00:00.000Z',
                    summary      : 'Recovered session'
                }]
            }));
            reqRecTurns.deferred.resolve(createJsonResponse({
                total  : 1,
                results: [{
                    id             : 'turn-recovered',
                    sessionId      : 'sess-recovered',
                    timestamp      : '2026-12-28T13:00:00.000Z',
                    workspace      : 'org/new',
                    harness        : 'codex-cli',
                    prompt         : 'Recovered decision turn',
                    decisionContext: 'Recovered ctx',
                    response       : 'Recovered resp',
                    facets         : {decisions: ['D-recovered'], failures: [], artifacts: []}
                }]
            }));

            await Promise.all([recoverSessions, recoverTurns]);
            expect(sessStore.items.map(s => s.sessionId)).toEqual(['sess-recovered']);
            expect(turnsStore.items.map(t => t.id)).toEqual(['turn-recovered']);
            expect(provider.getData('visibleSessionCount')).toBe(1);
            expect(provider.getData('matchedSessionCount')).toBe(1);
            expect(provider.getData('visibleTurnCount')).toBe(1);
            expect(provider.getData('matchedTurnCount')).toBe(1);
            expect(provider.getData('selectedTurnId')).toBe('turn-recovered');
            expect(provider.getData('errorMessage')).toBeNull();
        } finally {
            viewport?.destroy();
            globalThis.fetch         = origFetch;
            Neo.main.addon.AuthToken = origAddon;
        }
    });

    test('keeps the sessions failure banner visible when onHarnessFilter turns load succeeds and clears it once sessions recover', async () => {
        const requests  = [];
        const origFetch = globalThis.fetch;
        const origAddon = Neo.main.addon.AuthToken;

        Neo.main.addon.AuthToken = {
            readSessionToken: async () => 'harness-err-token',
            stripUrlToken   : async () => ({stripped: false, token: 'harness-err-token'})
        };
        globalThis.fetch = (url, options = {}) => {
            const deferred = createDeferred();
            requests.push({url: String(url), signal: options.signal ?? null, deferred});
            return deferred.promise;
        };

        let viewport;
        try {
            viewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {module: ViewportController, authToken: 'harness-err-token', autoLoad: false},
                windowId  : 1
            });

            const controller = viewport.getController();
            const provider   = viewport.getStateProvider();
            const sessStore  = provider.getStore('sessions');
            const turnsStore = provider.getStore('turns');
            const banner     = viewport.items[1];

            sessStore.data = [{
                id           : 'org/old\0sess-old-1',
                sessionId    : 'sess-old-1',
                workspace    : 'org/old',
                harness      : 'claude-code',
                turnCount    : 1,
                lastTimestamp: '2026-12-28T12:00:00.000Z',
                summary      : 'Old session'
            }];
            provider.setData({
                isLoading          : false,
                matchedSessionCount: 10,
                matchedTurnCount   : 10,
                visibleSessionCount: 1,
                visibleTurnCount   : 1
            });

            // Trigger harness filter: fires both /api/sessions and buffered /api/search
            controller.onHarnessFilter({component: {harnessKey: 'codex-cli'}});
            await expect.poll(() => requests.length).toBe(2);

            const sessReq  = requests.find(r => r.url.includes('/api/sessions'));
            const turnsReq = requests.find(r => r.url.includes('/api/search'));
            expect(sessReq.url).toContain('harness=codex-cli');
            expect(turnsReq.url).toContain('harness=codex-cli');

            // Sessions fails with 500 first, then turns succeeds with 200
            sessReq.deferred.resolve(createJsonResponse({error: 'sessions down'}, 500));
            await expect.poll(() => provider.getData('errorMessage')).toContain('500');

            turnsReq.deferred.resolve(createJsonResponse({
                total  : 1,
                results: [{
                    id             : 'turn-codex-ok',
                    sessionId      : 'sess-codex-ok',
                    timestamp      : '2026-12-28T13:10:00.000Z',
                    workspace      : 'org/codex',
                    harness        : 'codex-cli',
                    prompt         : 'Codex turn',
                    decisionContext: 'Codex ctx',
                    response       : 'Codex resp',
                    facets         : {decisions: [], failures: [], artifacts: []}
                }]
            }));

            await expect.poll(() => turnsStore.getCount()).toBe(1);
            expect(sessStore.getCount()).toBe(0);
            expect(provider.getData('sessionsCountLabel')).toBe('0 sessions');
            expect(provider.getData('hasMoreSessions')).toBe(false);
            expect(provider.getData('errorMessage')).toContain('500');
            expect(provider.getData('errorMessage')).toContain('/api/sessions');
            expect(banner.hidden).toBe(false);

            // Recovery on sessions lane clears the banner once /api/sessions succeeds
            const recoverSessions = controller.loadSessions();
            const recSessReq      = requests.at(-1);
            recSessReq.deferred.resolve(createJsonResponse({
                total   : 1,
                sessions: [{
                    sessionId    : 'sess-codex-ok',
                    workspace    : 'org/codex',
                    harness      : 'codex-cli',
                    turnCount    : 1,
                    lastTimestamp: '2026-12-28T13:10:00.000Z',
                    summary      : 'Recovered codex session'
                }]
            }));
            await recoverSessions;
            expect(sessStore.getCount()).toBe(1);
            expect(provider.getData('errorMessage')).toBeNull();
            expect(banner.hidden).toBe(true);
        } finally {
            viewport?.destroy();
            globalThis.fetch         = origFetch;
            Neo.main.addon.AuthToken = origAddon;
        }
    });
});
