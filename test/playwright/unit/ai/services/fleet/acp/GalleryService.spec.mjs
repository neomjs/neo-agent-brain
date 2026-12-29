import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpGalleryServiceTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import process        from 'node:process';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import GalleryService, {
    classifyGalleryGroup,
    isOpenSourceLicense,
    isSafeAgentId,
    validateSafeIconUrl
}                              from '../../../../../../../ai/services/fleet/acp/GalleryService.mjs';
import InstallService  from '../../../../../../../ai/services/fleet/acp/InstallService.mjs';
import RegistryService from '../../../../../../../ai/services/fleet/acp/RegistryService.mjs';

class IsolatedRegistryService extends RegistryService.constructor {
    static config = {
        className: 'Test.Unit.Acp.GalleryIsolatedRegistryService',
        singleton: false
    }
}

class IsolatedInstallService extends InstallService.constructor {
    static config = {
        className: 'Test.Unit.Acp.GalleryIsolatedInstallService',
        singleton: false
    }
}

class IsolatedGalleryService extends GalleryService.constructor {
    static config = {
        className: 'Test.Unit.Acp.IsolatedGalleryService',
        singleton: false
    }
}

Neo.setupClass(IsolatedRegistryService);
Neo.setupClass(IsolatedInstallService);
Neo.setupClass(IsolatedGalleryService);

/**
 * @summary Creates an isolated temporary directory for one test case.
 * @returns {String}
 */
function makeTempDir() {
    const base = process.env.NEO_TEST_RUN_TMP_ROOT || os.tmpdir();
    return fs.mkdtempSync(path.join(base, 'acp-gallery-test-'))
}

/**
 * @summary Creates a mock `Response`-like object for offline icon/registry `fetchImpl` stubs.
 * @param {Object} [options={}]
 * @returns {Object}
 */
function mockResponse({body = '', headers = {}, status = 200} = {}) {
    const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

    return {
        arrayBuffer: async () => Buffer.from(body, 'utf8'),
        headers    : {get: key => map.get(String(key).toLowerCase()) ?? null},
        ok         : status >= 200 && status < 300,
        status,
        text       : async () => body
    }
}

/**
 * @summary Seeds a valid local installed version receipt + executable so `InstallService.listInstalled`
 * recognizes the agent offline with zero network calls.
 * @param {String} installRoot
 * @param {String} id
 * @param {String} version
 */
function seedInstalledAgent(installRoot, id, version) {
    const versionDir = path.join(installRoot, id, version);
    const binPath    = path.join(versionDir, id);

    fs.mkdirSync(versionDir, {recursive: true});
    fs.writeFileSync(binPath, '#!/bin/sh\necho ok\n', {mode: 0o755});
    fs.writeFileSync(path.join(versionDir, 'install.json'), JSON.stringify({
        args            : [],
        checksumAgreed  : false,
        checksumProvided: true,
        cmdRelative     : `./${id}`,
        env             : {},
        id,
        installedAt     : '2026-12-29T00:00:00.000Z',
        license         : 'Apache-2.0',
        licenseUrl      : null,
        method          : 'binary',
        packageSpec     : null,
        schemaVersion   : 1,
        scriptsAllowed  : false,
        sha256          : 'a'.repeat(64),
        skippedScripts  : [],
        source          : `https://example.test/${id}.tar.gz`,
        target          : 'darwin-aarch64',
        version
    }, null, 2))
}

test.describe('Neo.ai.services.fleet.acp.GalleryService', () => {
    test('pure helpers classify licenses, groups, agent IDs, and SSRF-safe icon URLs deterministically', () => {
        expect(isOpenSourceLicense('Apache-2.0')).toBe(true);
        expect(isOpenSourceLicense('Apache 2.0')).toBe(true);
        expect(isOpenSourceLicense('MIT')).toBe(true);
        expect(isOpenSourceLicense('GPL-3.0-or-later')).toBe(true);
        expect(isOpenSourceLicense('AGPL-3.0')).toBe(true);
        expect(isOpenSourceLicense('MIT OR Apache-2.0')).toBe(true);
        expect(isOpenSourceLicense('proprietary')).toBe(false);
        expect(isOpenSourceLicense('Proprietary')).toBe(false);
        expect(isOpenSourceLicense('commercial')).toBe(false);
        expect(isOpenSourceLicense('')).toBe(false);

        expect(classifyGalleryGroup({alreadyInstalled: true, license: 'proprietary', runnable: true}))
            .toEqual({freeToStart: false, group: 'installed'});
        expect(classifyGalleryGroup({alreadyInstalled: false, license: 'MIT', runnable: true}))
            .toEqual({freeToStart: true, group: 'free'});
        expect(classifyGalleryGroup({alreadyInstalled: false, license: 'MIT', runnable: false}))
            .toEqual({freeToStart: false, group: 'other'});
        expect(classifyGalleryGroup({alreadyInstalled: false, license: 'proprietary', runnable: true}))
            .toEqual({freeToStart: false, group: 'other'});

        expect(isSafeAgentId('amp-acp')).toBe(true);
        expect(isSafeAgentId('agent_v1.2')).toBe(true);
        expect(isSafeAgentId('../etc/passwd')).toBe(false);
        expect(isSafeAgentId('a..b')).toBe(false);
        expect(isSafeAgentId('foo/bar')).toBe(false);
        expect(isSafeAgentId('')).toBe(false);

        expect(validateSafeIconUrl('https://cdn.agentclientprotocol.com/registry/v1/latest/amp-acp.svg').ok).toBe(true);

        for (const bad of [
            'http://cdn.agentclientprotocol.com/a.svg',
            'file:///etc/passwd',
            'data:image/svg+xml,<svg/>',
            'https://localhost/icon.svg',
            'https://foo.localhost/icon.svg',
            'https://printer.local/icon.svg',
            'https://127.0.0.1/icon.svg',
            'https://0x7f000001/icon.svg',
            'https://2130706433/icon.svg',
            'https://10.0.0.1/icon.svg',
            'https://172.16.0.1/icon.svg',
            'https://192.168.1.5/icon.svg',
            'https://169.254.169.254/latest/meta-data/',
            'https://0.0.0.0/icon.svg',
            'https://[::1]/icon.svg',
            'https://[fc00::1]/icon.svg',
            'https://[fd12:3456::1]/icon.svg',
            'https://[fe80::1]/icon.svg',
            'https://[::ffff:127.0.0.1]/icon.svg',
            'https://intranet/icon.svg',
            'https://user:pass@cdn.example.com/icon.svg'
        ]) {
            expect(validateSafeIconUrl(bad).ok, `expected ${bad} to be blocked`).toBe(false)
        }
    });

    test('listGalleryAgents projects all 46 bundled agents offline with installed -> free -> other ordering and iconPath', async () => {
        const tmpDir                  = makeTempDir();
        const dataDir                 = path.join(tmpDir, 'data');
        const installRoot             = path.join(tmpDir, 'installs');
        let   installOrIconFetchCalls = 0;

        fs.mkdirSync(dataDir, {recursive: true});
        fs.mkdirSync(installRoot, {recursive: true});

        // Mark one proprietary agent as already installed locally to prove installed group wins.
        seedInstalledAgent(installRoot, 'auggie', '1.3.1');

        const registry = Neo.create(IsolatedRegistryService, {
            commandChecker: () => true,
            dataDir,
            fetchImpl     : async () => { throw new Error('offline') }
        });
        const installs = Neo.create(IsolatedInstallService, {
            fetchImpl      : async () => { installOrIconFetchCalls++; throw new Error('offline') },
            installRoot,
            registryService: registry
        });
        const gallery = Neo.create(IsolatedGalleryService, {
            dataDir,
            fetchImpl      : async () => { installOrIconFetchCalls++; throw new Error('offline') },
            installService : installs,
            registryService: registry
        });

        try {
            const list = await gallery.listGalleryAgents({arch: 'arm64', platform: 'darwin'});

            expect(list.agents).toHaveLength(46);
            expect(list.source).toBe('bundled');
            expect(list.version).toBe('1.0.0');

            // Installed agent is first in group 'installed'
            const auggie = list.agents.find(a => a.id === 'auggie');

            expect(auggie).toBeTruthy();
            expect(auggie.alreadyInstalled).toBe(true);
            expect(auggie.group).toBe('installed');
            expect(auggie.hasIcon).toBe(true);
            expect(auggie.iconPath).toBe('/fleet/acp/registry/icons/auggie.svg');
            expect(list.agents[0].id).toBe('auggie');

            // Verify group monotonicity: installed (0) -> free (1) -> other (2), alphabetical within each group
            const rank = {installed: 0, free: 1, other: 2};

            for (let i = 1; i < list.agents.length; i++) {
                const prev = list.agents[i - 1];
                const curr = list.agents[i];

                expect(rank[prev.group]).toBeLessThanOrEqual(rank[curr.group]);
                if (prev.group === curr.group) {
                    const cmp = prev.name.localeCompare(curr.name, 'en', {sensitivity: 'base'});
                    expect(cmp <= 0 || (cmp === 0 && prev.id.localeCompare(curr.id, 'en') <= 0)).toBe(true)
                }
            }

            // Open-source runnable agent (amp-acp, Apache-2.0) lands in 'free'
            const amp = list.agents.find(a => a.id === 'amp-acp');
            expect(amp.alreadyInstalled).toBe(false);
            expect(amp.freeToStart).toBe(true);
            expect(amp.group).toBe('free');

            // Proprietary un-installed agent (antigravity-acp) lands in 'other'
            const agy = list.agents.find(a => a.id === 'antigravity-acp');
            expect(agy.alreadyInstalled).toBe(false);
            expect(agy.freeToStart).toBe(false);
            expect(agy.group).toBe('other');
            expect(installOrIconFetchCalls).toBe(0)
        } finally {
            gallery.destroy();
            installs.destroy();
            registry.destroy();
            fs.rmSync(tmpDir, {force: true, recursive: true})
        }
    });

    test('inspectGalleryAgent returns combined metadata (sizeBytes, sizeKnown, sourceUrl, license, packageName) and {found:false} for unknown/invalid IDs', async () => {
        const tmpDir      = makeTempDir();
        const dataDir     = path.join(tmpDir, 'data');
        const installRoot = path.join(tmpDir, 'installs');

        fs.mkdirSync(dataDir, {recursive: true});
        fs.mkdirSync(installRoot, {recursive: true});

        const registry = Neo.create(IsolatedRegistryService, {
            commandChecker: () => true,
            dataDir,
            fetchImpl     : async () => { throw new Error('offline') }
        });
        const installs = Neo.create(IsolatedInstallService, {
            fetchImpl      : async (url, init) => {
                if (init?.method === 'HEAD') {
                    return mockResponse({headers: {'content-length': '1234567'}, status: 200})
                }
                throw new Error(`unexpected fetch ${url}`)
            },
            installRoot,
            registryService: registry
        });
        const gallery = Neo.create(IsolatedGalleryService, {
            dataDir,
            installService : installs,
            registryService: registry
        });

        try {
            // Binary agent without HEAD probe -> sizeKnown: false
            const offlineInspect = await gallery.inspectGalleryAgent({
                agentId  : 'amp-acp',
                arch     : 'arm64',
                platform : 'darwin',
                probeSize: false
            });

            expect(offlineInspect).toMatchObject({
                agentId         : 'amp-acp',
                alreadyInstalled: false,
                found           : true,
                freeToStart     : true,
                group           : 'free',
                hasChecksum     : true,
                hasIcon         : true,
                iconPath        : '/fleet/acp/registry/icons/amp-acp.svg',
                license         : 'Apache-2.0',
                method          : 'binary',
                name            : 'Amp',
                packageName     : null,
                runnable        : true,
                sizeBytes       : null,
                sizeKnown       : false,
                target          : 'darwin-aarch64'
            });
            expect(offlineInspect.sourceUrl).toMatch(/^https:\/\//);
            expect(offlineInspect.sha256).toMatch(/^[0-9a-f]{64}$/);

            // Binary agent with HEAD probe -> sizeBytes populated
            const probed = await gallery.inspectGalleryAgent({
                agentId  : 'amp-acp',
                arch     : 'arm64',
                platform : 'darwin',
                probeSize: true
            });
            expect(probed.sizeBytes).toBe(1234567);
            expect(probed.sizeKnown).toBe(true);

            // npx agent exposes packageName and sourceUrl
            const npxInspect = await gallery.inspectGalleryAgent({
                agentId : 'auggie',
                arch    : 'arm64',
                platform: 'darwin'
            });
            expect(npxInspect.found).toBe(true);
            expect(npxInspect.method).toBe('npx');
            expect(npxInspect.packageName).toBe('@augmentcode/auggie@1.3.1');
            expect(npxInspect.sourceUrl).toBe('npm:@augmentcode/auggie@1.3.1');

            // Unknown & path-traversal IDs fail cleanly without throwing
            expect(await gallery.inspectGalleryAgent({agentId: 'does-not-exist'})).toEqual({
                agentId: 'does-not-exist',
                found  : false
            });
            expect(await gallery.inspectGalleryAgent({agentId: '../etc/passwd'})).toEqual({
                agentId: '../etc/passwd',
                found  : false
            })
        } finally {
            gallery.destroy();
            installs.destroy();
            registry.destroy();
            fs.rmSync(tmpDir, {force: true, recursive: true})
        }
    });

    test('getCleanedIcon fetches, sanitizes, caches with mode 0600, serves offline on hit, blocks SSRF, and rejects script-only SVGs', async () => {
        const tmpDir  = makeTempDir();
        const dataDir = path.join(tmpDir, 'data');

        fs.mkdirSync(dataDir, {recursive: true});

        const registry = Neo.create(IsolatedRegistryService, {
            commandChecker: () => true,
            dataDir,
            fetchImpl     : async () => { throw new Error('offline') }
        });
        const gallery = Neo.create(IsolatedGalleryService, {
            dataDir,
            registryService: registry
        });

        try {
            let fetchCount = 0;

            const dirtySvg = '<svg viewBox="0 0 24 24" onload="alert(1)"><script>evil()</script><circle cx="12" cy="12" r="8" fill="#09f"/></svg>';

            // 1. First fetch sanitizes and caches to disk with 0600 permissions
            const first = await gallery.getCleanedIcon('amp-acp', {
                fetchImpl: async () => {
                    fetchCount++;
                    return mockResponse({body: dirtySvg, status: 200})
                }
            });

            expect(fetchCount).toBe(1);
            expect(first.available).toBe(true);
            expect(first.cached).toBe(false);
            expect(first.contentType).toBe('image/svg+xml');
            expect(first.svg).toContain('<circle cx="12" cy="12" r="8" fill="#09f"/>');
            expect(first.svg).not.toContain('script');
            expect(first.svg).not.toContain('onload');
            expect(first.dataUri).toMatch(/^data:image\/svg\+xml;base64,/);
            expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);

            const cacheFile = path.join(dataDir, 'acp-icons', 'amp-acp.svg');
            expect(fs.existsSync(cacheFile)).toBe(true);
            if (process.platform !== 'win32') {
                expect(fs.statSync(cacheFile).mode & 0o777).toBe(0o600)
            }

            // 2. Second call serves from disk cache with ZERO network calls
            const second = await gallery.getCleanedIcon('amp-acp', {
                fetchImpl: async () => {
                    fetchCount++;
                    throw new Error('must not hit network on cache hit')
                }
            });

            expect(fetchCount).toBe(1);
            expect(second.available).toBe(true);
            expect(second.cached).toBe(true);
            expect(second.svg).toBe(first.svg);
            expect(second.sha256).toBe(first.sha256);

            // 3. Script-only SVG returns {available: false} and never writes cache
            const scriptOnly = await gallery.getCleanedIcon('auggie', {
                fetchImpl: async () => mockResponse({
                    body  : '<svg><script>alert(1)</script></svg>',
                    status: 200
                })
            });

            expect(scriptOnly).toEqual({
                agentId  : 'auggie',
                available: false,
                reason   : 'empty-svg'
            });
            expect(fs.existsSync(path.join(dataDir, 'acp-icons', 'auggie.svg'))).toBe(false);

            // 4. Open redirect to private IP (SSRF) is blocked before hitting target
            const ssrfRedirect = await gallery.getCleanedIcon('auggie', {
                fetchImpl: async url => {
                    if (url.includes('169.254.169.254')) {
                        throw new Error('SSRF target must never be requested')
                    }
                    return mockResponse({
                        headers: {location: 'https://169.254.169.254/latest/meta-data/'},
                        status : 302
                    })
                }
            });

            expect(ssrfRedirect).toEqual({
                agentId  : 'auggie',
                available: false,
                reason   : 'blocked-private-ip'
            });

            // 5. Private registry override with SSRF/non-HTTPS icon URL is refused before fetch
            const stubGallery = Neo.create(IsolatedGalleryService, {
                dataDir,
                fetchImpl      : async () => { throw new Error('must not fetch blocked URL') },
                registryService: {
                    getAgent: id => id === 'ssrf-agent'
                        ? {id: 'ssrf-agent', icon: 'https://127.0.0.1/evil.svg'}
                        : (id === 'http-agent' ? {id: 'http-agent', icon: 'http://cdn.example.com/a.svg'} : null)
                }
            });

            try {
                expect(await stubGallery.getCleanedIcon('ssrf-agent')).toEqual({
                    agentId  : 'ssrf-agent',
                    available: false,
                    reason   : 'blocked-private-ip'
                });
                expect(await stubGallery.getCleanedIcon('http-agent')).toEqual({
                    agentId  : 'http-agent',
                    available: false,
                    reason   : 'icon-url-must-be-https'
                });
                expect(await stubGallery.getCleanedIcon('../escape')).toEqual({
                    agentId  : '../escape',
                    available: false,
                    reason   : 'invalid-agent-id'
                })
            } finally {
                stubGallery.destroy()
            }
        } finally {
            gallery.destroy();
            registry.destroy();
            fs.rmSync(tmpDir, {force: true, recursive: true})
        }
    })
});
