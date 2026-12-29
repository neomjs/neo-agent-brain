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
    VERIFIED_FREE_TO_START_EVIDENCE,
    classifyGalleryGroup,
    hasFreeToStartEvidence,
    isSafeAgentId,
    summarizeInstalledState,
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
    test('pure helpers classify free-start evidence, install state, groups, agent IDs, and SSRF-safe icon URLs deterministically', () => {
        expect(VERIFIED_FREE_TO_START_EVIDENCE.opencode).toContain('ADR 0044');

        expect(hasFreeToStartEvidence({id: 'opencode', license: 'MIT'})).toBe(true);
        expect(hasFreeToStartEvidence({id: 'amp-acp', license: 'Apache-2.0'})).toBe(false);
        expect(hasFreeToStartEvidence({id: 'custom-free', freeToStart: true, license: 'proprietary'})).toBe(true);
        expect(hasFreeToStartEvidence({id: 'opencode', freeToStart: false, license: 'MIT'})).toBe(false);
        expect(hasFreeToStartEvidence(null)).toBe(false);

        expect(summarizeInstalledState('1.3.1', [])).toEqual({
            alreadyInstalled       : false,
            currentVersionInstalled: false,
            installedVersions      : []
        });
        expect(summarizeInstalledState('1.3.1', ['0.8.8'])).toEqual({
            alreadyInstalled       : true,
            currentVersionInstalled: false,
            installedVersions      : ['0.8.8']
        });
        expect(summarizeInstalledState('1.3.1', ['1.3.1', '0.8.8', '1.3.1'])).toEqual({
            alreadyInstalled       : true,
            currentVersionInstalled: true,
            installedVersions      : ['0.8.8', '1.3.1']
        });

        expect(classifyGalleryGroup({alreadyInstalled: true, agent: {id: 'auggie', license: 'proprietary'}, runnable: true}))
            .toEqual({freeToStart: false, group: 'installed'});
        expect(classifyGalleryGroup({alreadyInstalled: false, agent: {id: 'opencode', license: 'MIT'}, runnable: true}))
            .toEqual({freeToStart: true, group: 'free'});
        expect(classifyGalleryGroup({alreadyInstalled: false, agent: {id: 'opencode', license: 'MIT'}, runnable: false}))
            .toEqual({freeToStart: false, group: 'other'});
        expect(classifyGalleryGroup({alreadyInstalled: false, agent: {id: 'amp-acp', license: 'Apache-2.0'}, runnable: true}))
            .toEqual({freeToStart: false, group: 'other'});
        expect(classifyGalleryGroup({alreadyInstalled: false, agent: {id: 'custom', freeToStart: true}, runnable: true}))
            .toEqual({freeToStart: true, group: 'free'});
        expect(classifyGalleryGroup({alreadyInstalled: false, agent: {id: 'opencode', freeToStart: false}, runnable: true}))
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
            expect(auggie.currentVersionInstalled).toBe(true);
            expect(auggie.installedVersions).toEqual(['1.3.1']);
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

            // Evidence-backed runnable agent (opencode) lands in 'free'
            const opencode = list.agents.find(a => a.id === 'opencode');
            expect(opencode.alreadyInstalled).toBe(false);
            expect(opencode.currentVersionInstalled).toBe(false);
            expect(opencode.freeToStart).toBe(true);
            expect(opencode.group).toBe('free');

            // Open-source runnable adapter without no-cost-start evidence (amp-acp, Apache-2.0) lands in 'other'
            const amp = list.agents.find(a => a.id === 'amp-acp');
            expect(amp.alreadyInstalled).toBe(false);
            expect(amp.currentVersionInstalled).toBe(false);
            expect(amp.freeToStart).toBe(false);
            expect(amp.group).toBe('other');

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
                agentId                : 'amp-acp',
                alreadyInstalled       : false,
                currentVersionInstalled: false,
                found                  : true,
                freeToStart            : false,
                group                  : 'other',
                hasChecksum            : true,
                hasIcon                : true,
                iconPath               : '/fleet/acp/registry/icons/amp-acp.svg',
                installedVersions      : [],
                license                : 'Apache-2.0',
                method                 : 'binary',
                name                   : 'Amp',
                packageName            : null,
                runnable               : true,
                sizeBytes              : null,
                sizeKnown              : false,
                target                 : 'darwin-aarch64'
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

            // 3. Script-only and definitions-only SVGs return {available: false} and never write cache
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

            const defsOnly = await gallery.getCleanedIcon('auggie', {
                fetchImpl: async () => mockResponse({
                    body  : '<svg viewBox="0 0 16 16"><defs><circle id="c" cx="8" cy="8" r="6"/></defs></svg>',
                    status: 200
                })
            });

            expect(defsOnly).toEqual({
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
    });

    test('listGalleryAgents and inspectGalleryAgent agree on installedVersions, alreadyInstalled, currentVersionInstalled, and group for absent, older-only, and current receipts', async () => {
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
            fetchImpl      : async () => { throw new Error('offline') },
            installRoot,
            registryService: registry
        });
        const gallery = Neo.create(IsolatedGalleryService, {
            dataDir,
            installService : installs,
            registryService: registry
        });

        const readBoth = async () => {
            const [list, detail] = await Promise.all([
                gallery.listGalleryAgents({arch: 'arm64', platform: 'darwin'}),
                gallery.inspectGalleryAgent({agentId: 'auggie', arch: 'arm64', platform: 'darwin', probeSize: false})
            ]);

            return {
                detail,
                listed: list.agents.find(a => a.id === 'auggie')
            }
        };

        try {
            // 1. Absent receipt
            const absent = await readBoth();

            for (const view of [absent.listed, absent.detail]) {
                expect(view.alreadyInstalled).toBe(false);
                expect(view.currentVersionInstalled).toBe(false);
                expect(view.installedVersions).toEqual([]);
                expect(view.group).toBe('other')
            }

            // 2. Older-only receipt (0.8.8 while registry advertises 1.3.1)
            seedInstalledAgent(installRoot, 'auggie', '0.8.8');
            const olderOnly = await readBoth();

            for (const view of [olderOnly.listed, olderOnly.detail]) {
                expect(view.alreadyInstalled).toBe(true);
                expect(view.currentVersionInstalled).toBe(false);
                expect(view.installedVersions).toEqual(['0.8.8']);
                expect(view.group).toBe('installed')
            }

            // 3. Both older and current receipts (0.8.8 + 1.3.1)
            seedInstalledAgent(installRoot, 'auggie', '1.3.1');
            const olderAndCurrent = await readBoth();

            for (const view of [olderAndCurrent.listed, olderAndCurrent.detail]) {
                expect(view.alreadyInstalled).toBe(true);
                expect(view.currentVersionInstalled).toBe(true);
                expect(view.installedVersions).toEqual(['0.8.8', '1.3.1']);
                expect(view.group).toBe('installed')
            }

            // 4. Current-only receipt (1.3.1)
            fs.rmSync(path.join(installRoot, 'auggie', '0.8.8'), {force: true, recursive: true});
            const currentOnly = await readBoth();

            for (const view of [currentOnly.listed, currentOnly.detail]) {
                expect(view.alreadyInstalled).toBe(true);
                expect(view.currentVersionInstalled).toBe(true);
                expect(view.installedVersions).toEqual(['1.3.1']);
                expect(view.group).toBe('installed')
            }
        } finally {
            gallery.destroy();
            installs.destroy();
            registry.destroy();
            fs.rmSync(tmpDir, {force: true, recursive: true})
        }
    });

    test('evidence-backed freeToStart keeps unverified open-source adapters out of free and honors explicit private overrides in both list and detail', async () => {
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
            fetchImpl      : async () => { throw new Error('offline') },
            installRoot,
            registryService: registry
        });
        const gallery = Neo.create(IsolatedGalleryService, {
            dataDir,
            installService : installs,
            registryService: registry
        });

        try {
            const [list, ampDetail, openCodeDetail, unrunnableList, unrunnableDetail] = await Promise.all([
                gallery.listGalleryAgents({arch: 'arm64', platform: 'darwin'}),
                gallery.inspectGalleryAgent({agentId: 'amp-acp', arch: 'arm64', platform: 'darwin', probeSize: false}),
                gallery.inspectGalleryAgent({agentId: 'opencode', arch: 'arm64', platform: 'darwin', probeSize: false}),
                gallery.listGalleryAgents({arch: 'sparc', platform: 'freebsd'}),
                gallery.inspectGalleryAgent({agentId: 'opencode', arch: 'sparc', platform: 'freebsd', probeSize: false})
            ]);

            // Runnable Apache-2.0 adapter without no-cost-start evidence stays out of 'free'
            const ampListed = list.agents.find(a => a.id === 'amp-acp');

            for (const view of [ampListed, ampDetail]) {
                expect(view.runnable).toBe(true);
                expect(view.license).toBe('Apache-2.0');
                expect(view.freeToStart).toBe(false);
                expect(view.group).toBe('other')
            }

            // Runnable opencode (verified no-cost-start evidence) lands in 'free'
            const openCodeListed = list.agents.find(a => a.id === 'opencode');

            for (const view of [openCodeListed, openCodeDetail]) {
                expect(view.runnable).toBe(true);
                expect(view.freeToStart).toBe(true);
                expect(view.group).toBe('free')
            }

            // Non-runnable opencode drops to 'other'
            const unrunnableListed = unrunnableList.agents.find(a => a.id === 'opencode');

            for (const view of [unrunnableListed, unrunnableDetail]) {
                expect(view.runnable).toBe(false);
                expect(view.freeToStart).toBe(false);
                expect(view.group).toBe('other')
            }

            // Private overrides can explicitly grant or revoke freeToStart evidence
            fs.writeFileSync(path.join(dataDir, 'acp-registry-private.json'), JSON.stringify([
                {
                    description : 'Local free test agent',
                    distribution: {npx: {package: '@local/free-agent@1.0.0'}},
                    freeToStart : true,
                    id          : 'local-free-agent',
                    license     : 'proprietary',
                    name        : 'Local Free Agent',
                    version     : '1.0.0'
                },
                {
                    description : 'OpenCode override requiring paid proxy',
                    distribution: {npx: {package: '@local/opencode-paid@2.6.7'}},
                    freeToStart : false,
                    id          : 'opencode',
                    license     : 'MIT',
                    name        : 'OpenCode',
                    version     : '2.6.7'
                }
            ], null, 2));

            const [overrideList, customDetail, overriddenOpenCodeDetail] = await Promise.all([
                gallery.listGalleryAgents({arch: 'arm64', platform: 'darwin'}),
                gallery.inspectGalleryAgent({agentId: 'local-free-agent', arch: 'arm64', platform: 'darwin', probeSize: false}),
                gallery.inspectGalleryAgent({agentId: 'opencode', arch: 'arm64', platform: 'darwin', probeSize: false})
            ]);

            const customListed           = overrideList.agents.find(a => a.id === 'local-free-agent');
            const overriddenOpenCodeList = overrideList.agents.find(a => a.id === 'opencode');

            for (const view of [customListed, customDetail]) {
                expect(view.freeToStart).toBe(true);
                expect(view.group).toBe('free')
            }

            for (const view of [overriddenOpenCodeList, overriddenOpenCodeDetail]) {
                expect(view.freeToStart).toBe(false);
                expect(view.group).toBe('other')
            }
        } finally {
            gallery.destroy();
            installs.destroy();
            registry.destroy();
            fs.rmSync(tmpDir, {force: true, recursive: true})
        }
    });

    test('getCleanedIcon serves a valid cached icon after recreating both services with zero calls to both fetchers while preserving catalogue refresh', async () => {
        const tmpDir            = makeTempDir();
        const dataDir           = path.join(tmpDir, 'data');
        let   warmRegistryCalls = 0;
        let   warmIconCalls     = 0;

        fs.mkdirSync(dataDir, {recursive: true});

        const warmRegistry = Neo.create(IsolatedRegistryService, {
            commandChecker: () => true,
            dataDir,
            fetchImpl     : async () => {
                warmRegistryCalls++;
                throw new Error('registry refresh must not fire during icon fetch')
            }
        });
        const warmGallery = Neo.create(IsolatedGalleryService, {
            dataDir,
            fetchImpl      : async () => {
                warmIconCalls++;
                return mockResponse({
                    body  : '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="#09f"/></svg>',
                    status: 200
                })
            },
            registryService: warmRegistry
        });

        let seededIcon;

        try {
            seededIcon = await warmGallery.getCleanedIcon('amp-acp');
            await new Promise(resolve => setTimeout(resolve, 25));

            expect(seededIcon.available).toBe(true);
            expect(seededIcon.cached).toBe(false);
            expect(warmIconCalls).toBe(1);
            expect(warmRegistryCalls).toBe(0)
        } finally {
            warmGallery.destroy();
            warmRegistry.destroy()
        }

        // Recreate both services cold on the exact same cache directory with fresh counting fetchers
        let coldRegistryCalls = 0;
        let coldIconCalls     = 0;

        const coldRegistry = Neo.create(IsolatedRegistryService, {
            commandChecker: () => true,
            dataDir,
            fetchImpl     : async () => {
                coldRegistryCalls++;
                throw new Error('offline registry')
            }
        });
        const coldGallery = Neo.create(IsolatedGalleryService, {
            dataDir,
            fetchImpl      : async () => {
                coldIconCalls++;
                throw new Error('must not fetch icon on cache hit')
            },
            registryService: coldRegistry
        });

        try {
            const coldIcon = await coldGallery.getCleanedIcon('amp-acp');
            await new Promise(resolve => setTimeout(resolve, 25));

            expect(coldIcon.available).toBe(true);
            expect(coldIcon.cached).toBe(true);
            expect(coldIcon.sha256).toBe(seededIcon.sha256);
            expect(coldIcon.svg).toBe(seededIcon.svg);
            expect(coldRegistryCalls).toBe(0);
            expect(coldIconCalls).toBe(0);

            // Normal catalogue read (default refresh: true) still triggers background registry refresh
            await coldGallery.listGalleryAgents({arch: 'arm64', platform: 'darwin'});
            await expect.poll(() => coldRegistryCalls).toBe(1)
        } finally {
            coldGallery.destroy();
            coldRegistry.destroy();
            fs.rmSync(tmpDir, {force: true, recursive: true})
        }
    })
});
