import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpRegistryServiceTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect}          from '@playwright/test';
import fs                      from 'node:fs';
import os                      from 'node:os';
import path                    from 'node:path';
import process                 from 'node:process';
import Neo                     from 'neo.mjs/src/Neo.mjs';
import * as core               from 'neo.mjs/src/core/_export.mjs';
import AiConfig                from '../../../../../../../ai/config.template.mjs';
import RegistryService         from '../../../../../../../ai/services/fleet/acp/RegistryService.mjs';
import {BUNDLED_SNAPSHOT_DATE} from '../../../../../../../ai/services/fleet/acp/registrySchema.mjs';

const SNAPSHOT_PATH = path.resolve(process.cwd(), 'ai/services/fleet/acp/registrySnapshot.json');

class IsolatedRegistryService extends RegistryService.constructor {
    static config = {
        className: 'Test.Unit.Acp.IsolatedRegistryService',
        singleton: false
    }
}

Neo.setupClass(IsolatedRegistryService);

/**
 * @summary Creates an isolated temporary Fleet data directory inside the run-owned temp root.
 * @returns {String}
 */
function makeTempDataDir() {
    const base = process.env.NEO_TEST_RUN_TMP_ROOT || os.tmpdir();
    return fs.mkdtempSync(path.join(base, 'acp-registry-test-'))
}

/**
 * @summary Creates an isolated non-singleton `RegistryService` instance for one test with an
 * offline default `fetchImpl` so background refreshes never touch the real network.
 * @param {Object} [config]
 * @returns {Neo.ai.services.fleet.acp.RegistryService}
 */
function createService(config = {}) {
    return Neo.create(IsolatedRegistryService, {
        commandChecker: () => true,
        fetchImpl     : async () => { throw new Error('offline test default') },
        ...config
    })
}

/**
 * @summary Builds a minimal mock HTTP `Response`-like object for offline `fetchImpl` stubs.
 * @param {Object} options
 * @param {Number} [options.status=200]
 * @param {String} [options.body='']
 * @param {Object} [options.headers={}]
 * @returns {Object}
 */
function mockResponse({body = '', headers = {}, status = 200} = {}) {
    const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

    return {
        headers: {get: key => headerMap.get(String(key).toLowerCase()) ?? null},
        ok     : status >= 200 && status < 300,
        status,
        text   : async () => body
    }
}

test.describe('Neo.ai.services.fleet.acp.RegistryService', () => {
    test('offline first start serves the bundled 46-entry snapshot with caller-owned sorted records and getAgent()', () => {
        const dataDir = makeTempDataDir();
        const service = createService({dataDir});

        try {
            const list = service.listAgents({arch: 'arm64', platform: 'darwin'});

            expect(list.source).toBe('bundled');
            expect(list.fetchedAt).toBe(BUNDLED_SNAPSHOT_DATE);
            expect(list.version).toBe('1.0.0');
            expect(list.agents).toHaveLength(46);
            expect(list.rejected).toEqual([]);
            expect(list.lastError).toBeNull();

            // Sorted alphabetically by name
            const names  = list.agents.map(agent => agent.name);
            const sorted = [...names].sort((a, b) => a.localeCompare(b, 'en', {sensitivity: 'base'}));
            expect(names).toEqual(sorted);

            // Caller-owned deep copy: mutating the returned record never mutates internal state
            const firstId = list.agents[0].id;
            list.agents[0].name = 'MUTATED_BY_CALLER';
            list.agents[0].authors.push('INTRUDER');

            const fresh = service.getAgent(firstId, {arch: 'arm64', platform: 'darwin'});
            expect(fresh).toBeTruthy();
            expect(fresh.name).not.toBe('MUTATED_BY_CALLER');
            expect(fresh.authors).not.toContain('INTRUDER');
            expect(fresh.runnable).toBe(true);
            expect(fresh.reason).toBeNull();
            expect(fresh.source).toBe('public');
            expect(fresh.overridesPublic).toBe(false);

            expect(service.getAgent('does-not-exist')).toBeNull();
            expect(service.getAgent('')).toBeNull();

            // AiConfig leaves exist at the documented defaults
            expect(AiConfig.fleet.acp.registryUrl).toContain('cdn.agentclientprotocol.com');
            expect(AiConfig.fleet.acp.registryMaxAgeMs).toBe(24 * 60 * 60 * 1000);
            expect(AiConfig.fleet.acp.registryTimeoutMs).toBe(10000)
        } finally {
            service.destroy();
            fs.rmSync(dataDir, {force: true, recursive: true})
        }
    });

    test('fetches with ETag, enforces daily max-age cadence, emits change only when the list changes, and survives restart from disk cache', async () => {
        const dataDir   = makeTempDataDir();
        const rawDoc    = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
        const seenCalls = [];
        const events    = [];
        let   clockMs   = Date.parse('2026-12-28T06:00:00.000Z');
        let   mode      = 'updated';

        const fetchImpl = async (url, init) => {
            seenCalls.push({headers: init.headers, hasSignal: Boolean(init.signal), url});

            if (mode === 'updated') {
                return mockResponse({
                    body   : JSON.stringify({
                        agents : rawDoc.agents.slice(0, 3),
                        version: '1.0.0'
                    }),
                    headers: {ETag: '"v1-etag"'},
                    status : 200
                })
            }

            if (mode === 'not-modified') {
                return mockResponse({headers: {ETag: '"v1-etag"'}, status: 304})
            }

            return mockResponse({
                body   : JSON.stringify({
                    agents : rawDoc.agents.slice(0, 4),
                    version: '1.0.0'
                }),
                headers: {ETag: '"v2-etag"'},
                status : 200
            })
        };

        const service = createService({dataDir, fetchImpl, now: () => clockMs});
        service.on('change', payload => events.push(payload));

        try {
            const r1 = await service.refresh();

            expect(r1).toMatchObject({
                changed  : true,
                error    : null,
                fetchedAt: '2026-12-28T06:00:00.000Z',
                source   : 'live',
                stale    : false,
                status   : 'updated'
            });
            expect(seenCalls).toHaveLength(1);
            expect(seenCalls[0].hasSignal).toBe(true);
            expect(seenCalls[0].url).toBe(AiConfig.fleet.acp.registryUrl);
            expect(events).toHaveLength(1);
            expect(events[0].count).toBe(3);

            // Within 24h max-age window: skipped without hitting the network
            clockMs += 60 * 60 * 1000;
            const rFresh = await service.refresh();
            expect(rFresh.status).toBe('fresh');
            expect(seenCalls).toHaveLength(1);

            // Past 24h: sends If-None-Match ETag and handles 304 Not Modified without firing change
            clockMs += 24 * 60 * 60 * 1000;
            mode = 'not-modified';
            const r304 = await service.refresh();

            expect(r304.status).toBe('not-modified');
            expect(r304.changed).toBe(false);
            expect(r304.stale).toBe(false);
            expect(seenCalls).toHaveLength(2);
            expect(seenCalls[1].headers['If-None-Match']).toBe('"v1-etag"');
            expect(events).toHaveLength(1);

            // Force refresh with new 4th entry emits change and persists cache
            mode = 'v2';
            clockMs += 1000;
            const r2 = await service.refresh({force: true});
            expect(r2.status).toBe('updated');
            expect(r2.changed).toBe(true);
            expect(events).toHaveLength(2);
            expect(events[1].count).toBe(4);

            // Fresh service instance after restart loads the persisted disk cache offline
            const restarted = createService({dataDir, now: () => clockMs});

            try {
                const fromCache = restarted.listAgents({arch: 'arm64', platform: 'darwin'});
                expect(fromCache.source).toBe('cache');
                expect(fromCache.fetchedAt).toBe(r2.fetchedAt);
                expect(fromCache.agents).toHaveLength(4);
                expect(fromCache.stale).toBe(false)
            } finally {
                restarted.destroy()
            }
        } finally {
            service.destroy();
            fs.rmSync(dataDir, {force: true, recursive: true})
        }
    });

    test('AC-2: no network, slow timeout, half a file, and wrong schema version all keep the last good list and report its date', async () => {
        const dataDir  = makeTempDataDir();
        const rawDoc   = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
        let   clockMs  = Date.parse('2026-12-28T08:00:00.000Z');
        let   scenario = 'seed';

        const fetchImpl = async (url, init) => {
            if (scenario === 'seed') {
                return mockResponse({
                    body   : JSON.stringify({agents: rawDoc.agents.slice(0, 5), version: '1.0.0'}),
                    headers: {ETag: '"seed-etag"'},
                    status : 200
                })
            }

            if (scenario === 'no-network') {
                throw new Error('ECONNREFUSED: offline')
            }

            if (scenario === 'slow-timeout') {
                const err = new Error('The operation was aborted due to timeout');
                err.name = 'TimeoutError';
                throw err
            }

            if (scenario === 'half-file') {
                return mockResponse({
                    body  : '{"version":"1.0.0","agents":[{"id":"cut-off"',
                    status: 200
                })
            }

            if (scenario === 'wrong-schema') {
                return mockResponse({
                    body  : JSON.stringify({agents: rawDoc.agents.slice(0, 2), version: '9.0.0'}),
                    status: 200
                })
            }

            if (scenario === 'empty-agents') {
                return mockResponse({
                    body  : JSON.stringify({agents: [], version: '1.0.0'}),
                    status: 200
                })
            }

            if (scenario === 'all-broken') {
                return mockResponse({
                    body  : JSON.stringify({
                        agents : [
                            {id: 'broken-1', name: 123},
                            {distribution: {binary: {'darwin-aarch64': {archive: 'http://insecure.invalid/a.tgz', cmd: './a'}}}, id: 'broken-2', name: 'Bad', version: '1.0.0'}
                        ],
                        version: '1.0.0'
                    }),
                    status: 200
                })
            }

            return mockResponse({status: 503})
        };

        const service = createService({dataDir, fetchImpl, now: () => clockMs});
        const events  = [];
        service.on('change', payload => events.push(payload));

        try {
            const seeded = await service.refresh();
            expect(seeded.status).toBe('updated');
            const seedDate = seeded.fetchedAt;
            expect(events).toHaveLength(1);

            for (const nextScenario of ['no-network', 'slow-timeout', 'half-file', 'wrong-schema', 'empty-agents', 'all-broken']) {
                scenario = nextScenario;
                clockMs += 25 * 60 * 60 * 1000;

                const res  = await service.refresh({force: true});
                const list = service.listAgents({arch: 'arm64', platform: 'darwin'});

                expect(res.status, `${nextScenario} falls back`).toBe('fallback');
                expect(res.changed).toBe(false);
                expect(res.fetchedAt).toBe(seedDate);
                expect(res.stale).toBe(true);
                expect(res.error).toBeTruthy();

                expect(list.agents, `${nextScenario} keeps all 5 seeded agents`).toHaveLength(5);
                expect(list.fetchedAt).toBe(seedDate);
                expect(list.stale).toBe(true);
                expect(list.lastError).toBe(res.error);
                expect(events).toHaveLength(1);

                // Disk cache must still hold the 5 seeded agents (empty/broken answers never overwrite it).
                const disk = JSON.parse(fs.readFileSync(service.getCacheFilePath(), 'utf8'));
                expect(disk.agents, `${nextScenario} keeps disk cache intact`).toHaveLength(5)
            }

            // Corrupt disk cache on cold start falls back cleanly to the bundled 46-entry snapshot
            fs.writeFileSync(service.getCacheFilePath(), '{"broken": true', 'utf8');
            const cold = createService({dataDir, now: () => clockMs});

            try {
                const fallbackList = cold.listAgents({arch: 'arm64', platform: 'darwin'});
                expect(fallbackList.source).toBe('bundled');
                expect(fallbackList.fetchedAt).toBe(BUNDLED_SNAPSHOT_DATE);
                expect(fallbackList.agents).toHaveLength(46)
            } finally {
                cold.destroy()
            }
        } finally {
            service.destroy();
            fs.rmSync(dataDir, {force: true, recursive: true})
        }
    });

    test('AC-4: private entries beside the cache override public entries by id, announce the override, and emit change on edit', () => {
        const dataDir = makeTempDataDir();
        const service = createService({dataDir});
        const events  = [];
        service.on('change', payload => events.push(payload));

        try {
            const baseline = service.listAgents({arch: 'arm64', platform: 'darwin'});
            const targetId = baseline.agents[0].id;
            const origName = baseline.agents[0].name;

            expect(baseline.agents[0].source).toBe('public');
            expect(baseline.agents[0].overridesPublic).toBe(false);

            // Write private overrides file beside cache: one overriding an existing public id,
            // one brand-new private-only agent, and one with an insecure http:// archive (must be refused).
            fs.writeFileSync(service.getPrivateFilePath(), JSON.stringify({
                agents: [
                    {
                        authors     : ['Internal Maintainer'],
                        description : 'Custom private build of public agent',
                        distribution: {
                            npx: {package: '@internal/custom-agent@2.0.0'}
                        },
                        icon   : 'https://internal.example.com/icon.svg',
                        id     : targetId,
                        license: 'MIT',
                        name   : `${origName} (Private)`,
                        version: '9.9.9-local'
                    },
                    {
                        authors     : ['Internal Maintainer'],
                        description : 'Private-only ACP agent',
                        distribution: {
                            binary: {
                                'darwin-aarch64': {
                                    archive: 'https://internal.example.com/private-agent.tar.gz',
                                    cmd    : './private-agent'
                                }
                            }
                        },
                        id     : 'private-only-agent',
                        license: 'Proprietary',
                        name   : 'Private Only Agent',
                        version: '0.1.0'
                    },
                    {
                        authors     : ['Bad'],
                        description : 'Insecure archive must be refused even in private file',
                        distribution: {
                            binary: {
                                'darwin-aarch64': {
                                    archive: 'http://insecure.internal/bad.tar.gz',
                                    cmd    : './bad'
                                }
                            }
                        },
                        id     : 'private-bad-http',
                        license: 'MIT',
                        name   : 'Bad Private',
                        version: '0.1.0'
                    }
                ]
            }, null, 2), 'utf8');

            const updated = service.listAgents({arch: 'arm64', platform: 'darwin'});

            // 46 public (1 overridden in place) + 1 private-only = 47; 1 insecure private entry rejected
            expect(updated.agents).toHaveLength(47);
            expect(events).toHaveLength(1);
            expect(updated.rejected.some(item => item.id === 'private-bad-http' && item.source === 'private')).toBe(true);

            const overridden = service.getAgent(targetId, {arch: 'arm64', platform: 'darwin'});
            expect(overridden).toMatchObject({
                id             : targetId,
                name           : `${origName} (Private)`,
                overridesPublic: true,
                runnable       : true,
                source         : 'private',
                version        : '9.9.9-local'
            });

            const privateOnly = service.getAgent('private-only-agent', {arch: 'arm64', platform: 'darwin'});
            expect(privateOnly).toMatchObject({
                id             : 'private-only-agent',
                method         : 'binary',
                overridesPublic: false,
                runnable       : true,
                source         : 'private',
                target         : 'darwin-aarch64'
            });

            // Private-only binary agent reports non-runnable with clear reason on an uncovered OS
            const onWin = service.getAgent('private-only-agent', {arch: 'x64', platform: 'win32'});
            expect(onWin).toMatchObject({
                method  : null,
                reason  : 'no build for windows-x86_64',
                runnable: false,
                target  : null
            });

            // A trailing comma (unparseable JSON) keeps the last good private override in memory instead of reverting to public.
            const privatePath = service.getPrivateFilePath();
            const priorStat   = fs.statSync(privatePath);

            fs.writeFileSync(privatePath, '{"agents":[{"id":"broken",}]}', 'utf8');
            fs.utimesSync(privatePath, new Date(priorStat.mtimeMs + 2000), new Date(priorStat.mtimeMs + 2000));

            const duringSyntaxError = service.getAgent(targetId, {arch: 'arm64', platform: 'darwin'});
            expect(duringSyntaxError).toMatchObject({
                id             : targetId,
                name           : `${origName} (Private)`,
                overridesPublic: true,
                runnable       : true,
                source         : 'private',
                version        : '9.9.9-local'
            });
            expect(service.listAgents({arch: 'arm64', platform: 'darwin'}).rejected.some(
                item => item.source === 'private' && item.reason.includes('invalid private registry JSON')
            )).toBe(true);

            // A parseable private file with one broken field on a public id marks that id runnable:false with the reason instead of returning the public entry.
            const syntaxStat = fs.statSync(privatePath);

            fs.writeFileSync(privatePath, JSON.stringify({
                agents: [{
                    description : 'Broken private override for public id',
                    distribution: {
                        binary: {
                            'darwin-aarch64': {
                                archive: 'http://insecure.local/bad.tar.gz',
                                cmd    : './bad'
                            }
                        }
                    },
                    id     : targetId,
                    name   : `${origName} (Broken Private)`,
                    version: '9.9.9-broken'
                }]
            }, null, 2), 'utf8');
            fs.utimesSync(privatePath, new Date(syntaxStat.mtimeMs + 2000), new Date(syntaxStat.mtimeMs + 2000));

            const refusedOverride = service.getAgent(targetId, {arch: 'arm64', platform: 'darwin'});
            expect(refusedOverride).toMatchObject({
                id             : targetId,
                method         : null,
                overridesPublic: true,
                runnable       : false,
                source         : 'private',
                target         : null
            });
            expect(refusedOverride.reason).toContain('private override refused');
            expect(refusedOverride.reason).toContain('https')
        } finally {
            service.destroy();
            fs.rmSync(dataDir, {force: true, recursive: true})
        }
    });

    test('stale reads trigger one background refresh, pause after failure, and treat cache from another registryUrl as stale', async () => {
        const dataDir = makeTempDataDir();
        const rawDoc  = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
        let   clockMs = Date.parse('2026-12-28T10:00:00.000Z');

        // 1. Old list + read gives exactly one background request and emits change when updated.
        {
            let   requests = 0;
            const events   = [];

            const service = createService({
                dataDir,
                fetchImpl: async () => {
                    requests++;
                    return mockResponse({
                        body   : JSON.stringify({agents: rawDoc.agents.slice(0, 4), version: '1.0.0'}),
                        headers: {ETag: '"bg-v1"'},
                        status : 200
                    })
                },
                now: () => clockMs
            });
            service.on('change', payload => events.push(payload));

            try {
                const immediate = service.listAgents({arch: 'arm64', platform: 'darwin'});
                expect(immediate.source).toBe('bundled');
                expect(immediate.agents).toHaveLength(46);

                // Second read while in-flight shares the single request.
                service.getAgent(rawDoc.agents[0].id, {arch: 'arm64', platform: 'darwin'});

                await expect.poll(() => events.length).toBe(1);
                expect(requests).toBe(1);
                expect(service.listAgents({arch: 'arm64', platform: 'darwin'}).agents).toHaveLength(4);
                expect(requests).toBe(1)
            } finally {
                service.destroy()
            }
        }

        // 2. Offline failure triggers once and pauses subsequent reads/refreshes instead of hammering.
        {
            const offlineDir = makeTempDataDir();
            let   requests   = 0;

            const service = createService({
                dataDir  : offlineDir,
                fetchImpl: async () => {
                    requests++;
                    throw new Error('ENETUNREACH')
                },
                now: () => clockMs
            });

            try {
                service.listAgents({arch: 'arm64', platform: 'darwin'});
                await expect.poll(() => service.lastError !== null).toBe(true);
                expect(requests).toBe(1);

                for (let i = 0; i < 20; i++) {
                    service.listAgents({arch: 'arm64', platform: 'darwin'});
                    const res = await service.refresh();
                    expect(res.status).toBe('backoff')
                }

                expect(requests).toBe(1);

                // After the failure pause elapses, one retry runs.
                clockMs += 6 * 60 * 1000;
                const retried = await service.refresh();
                expect(retried.status).toBe('fallback');
                expect(requests).toBe(2)
            } finally {
                service.destroy();
                fs.rmSync(offlineDir, {force: true, recursive: true})
            }
        }

        // 3. A disk cache written for a different registryUrl counts as stale and fetches without sending the old ETag.
        {
            const otherUrlDir = makeTempDataDir();
            const seenHeaders = [];

            fs.writeFileSync(path.join(otherUrlDir, 'acp-registry-cache.json'), JSON.stringify({
                agents       : rawDoc.agents.slice(0, 2),
                etag         : '"other-url-etag"',
                fetchedAt    : new Date(clockMs).toISOString(),
                lastCheckedAt: clockMs,
                registryUrl  : 'https://other-registry.example.com/registry.json',
                schemaVersion: 1,
                version      : '1.0.0'
            }, null, 2), 'utf8');

            const service = createService({
                dataDir  : otherUrlDir,
                fetchImpl: async (_url, init) => {
                    seenHeaders.push(init.headers);
                    return mockResponse({
                        body   : JSON.stringify({agents: rawDoc.agents.slice(0, 6), version: '1.0.0'}),
                        headers: {ETag: '"new-url-etag"'},
                        status : 200
                    })
                },
                now: () => clockMs
            });

            try {
                const firstRead = service.listAgents({arch: 'arm64', platform: 'darwin'});
                expect(firstRead.stale).toBe(true);
                expect(firstRead.agents).toHaveLength(2);

                await expect.poll(() => seenHeaders.length).toBe(1);
                expect(seenHeaders[0]['If-None-Match']).toBeUndefined();
                await expect.poll(() => service.listAgents({arch: 'arm64', platform: 'darwin'}).agents.length).toBe(6)
            } finally {
                service.destroy();
                fs.rmSync(otherUrlDir, {force: true, recursive: true})
            }
        }

        // 4. A disk cache from another registryUrl when the new address is unreachable still honors the failure pause.
        {
            const otherOfflineDir = makeTempDataDir();
            let   requests        = 0;

            fs.writeFileSync(path.join(otherOfflineDir, 'acp-registry-cache.json'), JSON.stringify({
                agents       : rawDoc.agents.slice(0, 2),
                etag         : '"other-url-etag"',
                fetchedAt    : new Date(clockMs).toISOString(),
                lastCheckedAt: clockMs,
                registryUrl  : 'https://other-registry.example.com/registry.json',
                schemaVersion: 1,
                version      : '1.0.0'
            }, null, 2), 'utf8');

            const service = createService({
                dataDir  : otherOfflineDir,
                fetchImpl: async () => {
                    requests++;
                    throw new Error('ENOTFOUND')
                },
                now: () => clockMs
            });

            try {
                service.listAgents({arch: 'arm64', platform: 'darwin'});
                await expect.poll(() => service.lastError !== null).toBe(true);
                expect(requests).toBe(1);

                for (let i = 0; i < 20; i++) {
                    service.listAgents({arch: 'arm64', platform: 'darwin'});
                    const res = await service.refresh();
                    expect(res.status).toBe('backoff')
                }

                expect(requests).toBe(1)
            } finally {
                service.destroy();
                fs.rmSync(otherOfflineDir, {force: true, recursive: true})
            }
        }

        fs.rmSync(dataDir, {force: true, recursive: true})
    });

    test('singleton export is an observable Neo.core.Base instance without dead reset() helper', () => {
        expect(RegistryService.className).toBe('Neo.ai.services.fleet.acp.RegistryService');
        expect(typeof RegistryService.on).toBe('function');
        expect(typeof RegistryService.fire).toBe('function');
        expect(typeof RegistryService.listAgents).toBe('function');
        expect(typeof RegistryService.getAgent).toBe('function');
        expect(typeof RegistryService.refresh).toBe('function');
        expect(RegistryService.reset).toBeUndefined()
    });

    test('getAgent({refresh: false}) skips background refresh while default getAgent() preserves catalogue refresh', async () => {
        const dataDir   = makeTempDataDir();
        let   fetchHits = 0;

        const service = createService({
            dataDir,
            fetchImpl: async () => {
                fetchHits++;
                throw new Error('offline')
            }
        });

        try {
            const quiet = service.getAgent('amp-acp', {arch: 'arm64', platform: 'darwin', refresh: false});
            await new Promise(resolve => setTimeout(resolve, 25));

            expect(quiet?.id).toBe('amp-acp');
            expect(fetchHits).toBe(0);

            const normal = service.getAgent('amp-acp', {arch: 'arm64', platform: 'darwin'});
            expect(normal?.id).toBe('amp-acp');
            await expect.poll(() => fetchHits).toBe(1)
        } finally {
            service.destroy();
            fs.rmSync(dataDir, {force: true, recursive: true})
        }
    })
});
