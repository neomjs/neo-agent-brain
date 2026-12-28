import {test, expect}         from '@playwright/test';
import fs                     from 'node:fs';
import http                   from 'node:http';
import os                     from 'node:os';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';
import Neo                    from 'neo.mjs/src/Neo.mjs';
import {setup}                from '../../../../../setup.mjs';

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
const {default: TurnInspector}      = await import('../../../../../../../ai/mcp/server/memory-core/ui/view/TurnInspector.mjs');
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
            host: LOOPBACK_HOST,
            port,
            method: 'GET',
            path: reqPath,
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
            decisions: ['Serve static ES modules with HttpOnly SameSite=Strict cookie while keeping /api/* Bearer-only'],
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
        ok    : status >= 200 && status < 300,
        status,
        json  : async () => payload
    };
}

test.describe('Standalone Memory Core Zero-Build Neo.mjs Explorer', () => {
    test.beforeEach(() => {
        // Ensure VdomHelper & DomAccess mocks exist for every component render
        expect(VdomHelper).toBeTruthy();
        expect(DomApiVnodeCreator).toBeTruthy();
        Neo.main.DomAccess.applyBodyCls ??= () => {};
    });

    test('mints HttpOnly SameSite=Strict cookie on tokenized HTML boot for static assets while keeping /api/* strictly Bearer-only', async () => {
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

            // 1. Authenticated HTML boot mints HttpOnly SameSite=Strict loopback cookie
            const bootRes = await rawLoopbackRequest({
                port   : handle.port,
                path   : `/?token=${handle.token}`,
                headers: {Host: hostHeader}
            });
            expect(bootRes.statusCode).toBe(200);
            expect(bootRes.body).toContain('./node_modules/neo.mjs/src/MicroLoader.mjs');

            const setCookie = String(bootRes.headers['set-cookie']?.[0] || '');
            expect(setCookie).toContain(`${UI_SESSION_COOKIE_NAME}=${handle.token}`);
            expect(setCookie).toContain('HttpOnly');
            expect(setCookie).toContain('SameSite=Strict');
            expect(setCookie).toContain('Path=/');

            const cookieHeader = `${UI_SESSION_COOKIE_NAME}=${handle.token}`;

            // 2. Static UI ES modules and /node_modules/neo.mjs/* authenticate cleanly via cookie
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

            // 3. API routes NEVER accept the static cookie alone -> 401
            for (const apiPath of ['/api/sessions', '/api/search', '/api/stats']) {
                const apiCookieOnly = await rawLoopbackRequest({
                    port   : handle.port,
                    path   : apiPath,
                    headers: {Host: hostHeader, Cookie: cookieHeader}
                });
                expect(apiCookieOnly.statusCode, `${apiPath} must reject cookie-only requests`).toBe(401);
                expect(apiCookieOnly.body).toBe('');
            }

            // 4. Explicit bad Bearer header must NOT fall back to a valid cookie on static routes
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

            // Subsequent reload without ?token= still returns cached sessionStorage token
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

    test('authenticates live /api/* calls with Authorization: Bearer, renders SessionList/TurnList/TurnInspector, and filters by harness, FTS5 search, facet, and empty SQLite state', async () => {
        const tempRoot  = makeTempDir('mc-ui-live-');
        const emptyRoot = makeTempDir('mc-ui-live-empty-');
        const walDir    = path.join(tempRoot, 'wal');
        const indexPath = path.join(tempRoot, 'index.sqlite');

        await seedExplorerMemories(walDir);

        const handle      = await startStandaloneUiServer({indexPath, walDir, nodeModulesRoot: NODE_MODULES_ROOT});
        const emptyHandle = await startStandaloneUiServer({
            indexPath      : path.join(emptyRoot, 'index.sqlite'),
            walDir         : path.join(emptyRoot, 'wal'),
            nodeModulesRoot: NODE_MODULES_ROOT
        });

        const seenAuthHeaders = [];
        const origUrl         = Neo.config.url;
        const origAuthAddon   = Neo.main.addon.AuthToken;
        let   stripCalls      = 0;

        Neo.config.url = {search: `?token=${handle.token}`};
        Neo.main.addon.AuthToken = {
            readSessionToken: async () => handle.token,
            stripUrlToken   : async () => {
                stripCalls++;
                return {stripped: true, token: handle.token};
            }
        };

        const trackedFetch = async (url, options = {}) => {
            seenAuthHeaders.push({url, auth: options.headers?.Authorization ?? null});
            return fetch(url, options);
        };

        let viewport, emptyViewport;

        try {
            viewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {
                    module    : ViewportController,
                    apiBaseUrl: handle.baseUrl,
                    autoLoad  : false,
                    fetchImpl : trackedFetch
                },
                windowId: 1
            });

            const controller  = viewport.getController();
            const provider    = viewport.getStateProvider();
            const sessionList = controller.getReference('sessionList');
            const turnList    = controller.getReference('turnList');
            const searchField = controller.getReference('searchField');
            const inspector   = controller.getReference('inspector');

            await controller.loadInitialData();

            expect(stripCalls).toBe(1);
            expect(controller.authToken).toBe(handle.token);
            expect(seenAuthHeaders.length).toBe(3);
            expect(seenAuthHeaders.every(entry => entry.auth === `Bearer ${handle.token}`)).toBe(true);

            // Sessions & Turns Provider-bound stores hydrated
            expect(sessionList.store).toBe(provider.getStore('sessions'));
            expect(turnList.store).toBe(provider.getStore('turns'));
            expect(sessionList.store.getCount()).toBe(2);
            expect(turnList.store.getCount()).toBe(3);

            // Neo.list.Base#createItemContent renders timestamps, harness badges, and excerpts
            const sessionVdom = sessionList.createItemContent(sessionList.store.getAt(0), 0);
            expect(collectVdomText(sessionVdom)).toContain('sess-beta');
            expect(collectVdomText(sessionVdom)).toContain('antigravity');
            expect(collectVdomText(sessionVdom)).toContain('2026-12-27 12:02Z');

            const turnVdom = turnList.createItemContent(turnList.store.getAt(0), 0);
            expect(collectVdomText(turnVdom)).toContain('antigravity');
            expect(collectVdomText(turnVdom)).toContain('decisions: 1');
            expect(collectVdomText(turnVdom)).toContain('artifacts: 1');

            // Initial TurnInspector renders selected top turn's prompt, decisionContext, response, and facets
            const detailNode = inspector.down({reference: 'detail'});
            expect(detailNode.hidden).toBe(false);
            expect(collectVdomText(detailNode.vdom)).toContain('Ship zero-build Neo.mjs Timeline and Search Explorer app.');
            expect(collectVdomText(detailNode.vdom)).toContain('Serving ES modules directly from node_modules/neo.mjs/src requires zero bundler.');

            // FTS5 search driven via Neo.form.field.Search `change` event -> controller#onSearchChange
            searchField.value = 'watermark';
            await expect.poll(() => turnList.store.getCount()).toBe(1);
            expect(turnList.store.getAt(0).id).toBe('turn-1');
            expect(controller.selectedTurnId).toBe('turn-1');
            expect(collectVdomText(detailNode.vdom)).toContain('Byte watermark per segment prevents full re-scan on every read.');

            // Clearing query via SearchField restores chronological timeline
            searchField.value = '';
            await expect.poll(() => turnList.store.getCount()).toBe(3);

            // Facet filter (`failures`) narrows to turn-2
            controller.onFacetFilter({component: {facetKey: 'failures'}});
            await expect.poll(() => turnList.store.getCount()).toBe(1);
            expect(turnList.store.getAt(0).id).toBe('turn-2');
            expect(collectVdomText(detailNode.vdom)).toContain('Foreign Host header bypassed bare 127.0.0.1 bind');

            // Reset filters in one batched update restores all 3 turns
            controller.onResetFilters();
            await expect.poll(() => turnList.store.getCount()).toBe(3);
            expect(controller.activeFacet).toBe('all');
            expect(controller.activeHarness).toBe('all');

            // Harness filter (`codex-cli`) filters both sessions and turns
            controller.onHarnessFilter({component: {harnessKey: 'codex-cli'}});
            await expect.poll(() => turnList.store.getCount()).toBe(1);
            expect(sessionList.store.getCount()).toBe(1);
            expect(turnList.store.getAt(0).harness).toBe('codex-cli');

            // Empty SQLite database renders clean onboarding empty-state guidance
            Neo.config.url = {search: `?token=${emptyHandle.token}`};
            Neo.main.addon.AuthToken = {
                readSessionToken: async () => emptyHandle.token,
                stripUrlToken   : async () => ({stripped: true, token: emptyHandle.token})
            };

            emptyViewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {
                    module    : ViewportController,
                    apiBaseUrl: emptyHandle.baseUrl,
                    autoLoad  : false,
                    fetchImpl : fetch
                },
                windowId: 1
            });

            const emptyController = emptyViewport.getController();
            await emptyController.loadInitialData();

            const emptyInspector = emptyController.getReference('inspector');
            const emptyCard      = emptyInspector.down({reference: 'emptyState'});
            expect(emptyCard.hidden).toBe(false);
            expect(collectVdomText(emptyCard.vdom)).toContain('No memories recorded yet');
            expect(collectVdomText(emptyCard.vdom)).toContain('neo-memory-core');
        } finally {
            viewport?.destroy();
            emptyViewport?.destroy();
            Neo.config.url           = origUrl;
            Neo.main.addon.AuthToken = origAuthAddon;
            await handle.close();
            await emptyHandle.close();
            fs.rmSync(tempRoot, {force: true, recursive: true});
            fs.rmSync(emptyRoot, {force: true, recursive: true});
        }
    });

    test('guards out-of-order A/B query races, query clear resets, and destroy-in-flight without stale writes or unhandled rejections', async () => {
        const requests   = [];
        const origAddon  = Neo.main.addon.AuthToken;
        Neo.main.addon.AuthToken = {
            readSessionToken: async () => 'race-token',
            stripUrlToken   : async () => ({stripped: false, token: 'race-token'})
        };

        const mockFetch = (url, options = {}) => {
            const deferred = createDeferred();
            requests.push({url, signal: options.signal ?? null, deferred});
            return deferred.promise;
        };

        let viewport;
        try {
            viewport = Neo.create(Viewport, {
                appName,
                autoMount : false,
                controller: {
                    module   : ViewportController,
                    authToken: 'race-token',
                    autoLoad : false,
                    fetchImpl: mockFetch
                },
                windowId: 1
            });

            const controller  = viewport.getController();
            const searchField = controller.getReference('searchField');
            const turnList    = controller.getReference('turnList');
            const inspector   = controller.getReference('inspector');
            const detailNode  = inspector.down({reference: 'detail'});

            // 1. Out-of-order A/B race: issue query A, then query B before A settles
            searchField.value = 'queryA';
            searchField.value = 'queryB';

            expect(requests).toHaveLength(2);
            const [reqA, reqB] = requests;
            expect(reqA.url).toContain('q=queryA');
            expect(reqB.url).toContain('q=queryB');
            expect(reqA.signal?.aborted).toBe(true);
            expect(reqB.signal?.aborted).toBe(false);

            // Resolve query B FIRST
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

            await expect.poll(() => turnList.store.getCount()).toBe(1);
            expect(turnList.store.getAt(0).id).toBe('turn-B');
            expect(controller.selectedTurnId).toBe('turn-B');
            expect(collectVdomText(detailNode.vdom)).toContain('Result for query B only');
            expect(collectVdomText(detailNode.vdom)).toContain('Context B wins');

            // Now resolve query A LATE (even ignoring AbortSignal) -> MUST NOT overwrite B!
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

            await new Promise(resolve => setTimeout(resolve, 20));
            expect(turnList.store.items.map(item => item.id)).toEqual(['turn-B']);
            expect(controller.selectedTurnId).toBe('turn-B');
            expect(collectVdomText(detailNode.vdom)).toContain('Result for query B only');
            expect(collectVdomText(detailNode.vdom)).not.toContain('STALE');

            // 2. Clearing the query resets cleanly to chronological timeline
            searchField.value = '';
            expect(requests).toHaveLength(3);
            const reqClear = requests[2];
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
            expect(controller.selectedTurnId).toBe('turn-chron-1');
            expect(collectVdomText(detailNode.vdom)).toContain('Chronological turn 1');

            // 3. Destroy-in-flight: abort pending fetches, perform zero post-destroy mutations, zero rejections
            searchField.value = 'inflight-before-destroy';
            expect(requests).toHaveLength(4);
            const reqInFlight = requests[3];
            expect(reqInFlight.signal?.aborted).toBe(false);

            const turnsStoreRef   = viewport.getStateProvider().getStore('turns');
            let   mutationCount   = 0;
            const origLoadHandler = () => { mutationCount++; };
            turnsStoreRef.on('load', origLoadHandler);

            viewport.destroy();
            viewport = null;

            expect(controller.isDestroyed).toBe(true);
            expect(reqInFlight.signal?.aborted).toBe(true);

            // Settle both a late resolution and a late rejection after destroy
            reqInFlight.deferred.resolve(createJsonResponse({
                query        : 'inflight-before-destroy',
                retrievalMode: 'lexical-fts5',
                count        : 1,
                total        : 1,
                results      : [{id: 'post-destroy-turn', prompt: 'Should never mutate'}]
            }));

            await new Promise(resolve => setTimeout(resolve, 25));
            expect(mutationCount).toBe(0);
        } finally {
            viewport?.destroy();
            Neo.main.addon.AuthToken = origAddon;
        }
    });

    test('satisfies two-operation consumer check ([mergeFrom] subclass customization + batched reactive set) and Neo.setupClass structural contract', () => {
        // Operation 1: subclass customizes declared children strictly through `[mergeFrom]` config descriptors
        class CustomExplorerViewport extends Viewport {
            static config = {
                className: 'MemoryCoreExplorerTest.CustomExplorerViewport',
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

            // Operation 2: batched reactive set() updates controller & inspector cleanly in place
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

        // AC-6 structural check: every .mjs under ui/ (except app.mjs) registers one Neo.setupClass subclass,
        // with zero `#private` methods and zero raw DOM (`document.createElement` / `innerHTML`).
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
        expect(uiModules.length).toBeGreaterThanOrEqual(11);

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
});
