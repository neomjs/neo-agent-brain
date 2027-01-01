import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'KimiAcpMigrationTest'}
});

import {test, expect}                                                       from '@playwright/test';
import fs                                                                   from 'node:fs';
import fsp                                                                  from 'node:fs/promises';
import os                                                                   from 'node:os';
import path                                                                 from 'node:path';
import {fileURLToPath}                                                      from 'node:url';
import Neo                                                                  from 'neo.mjs/src/Neo.mjs';
import * as core                                                            from 'neo.mjs/src/core/_export.mjs';
import FleetLifecycleService                                                from '../../../../../../../ai/services/fleet/FleetLifecycleService.mjs';
import FleetRegistryService                                                 from '../../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import SeatOperatorRegistryService                                          from '../../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import InstallService                                                       from '../../../../../../../ai/services/fleet/acp/InstallService.mjs';
import LoginService                                                         from '../../../../../../../ai/services/fleet/acp/LoginService.mjs';
import PermissionService                                                    from '../../../../../../../ai/services/fleet/acp/PermissionService.mjs';
import SeatStreamHub                                                        from '../../../../../../../ai/services/fleet/acp/SeatStreamHub.mjs';
import WakeService                                                          from '../../../../../../../ai/services/fleet/acp/WakeService.mjs';
import {
    LEGACY_HARNESS_MAP,
    isLegacyHarnessType,
    normalizeLegacyDefinition,
    resolveSeatInstanceHarnessType
}                                                                           from '../../../../../../../ai/services/fleet/acp/legacyDefinitions.mjs';
import {ACP_AGENT_QUIRKS, getAcpAgentQuirk}                                 from '../../../../../../../ai/services/fleet/acp/quirks/index.mjs';
import {buildTerminalLoginEnv}                                              from '../../../../../../../ai/services/fleet/acp/loginHelpers.mjs';
import {deriveHarnessLaunchSpec, resolveRemoteMcpCapabilityProbe}           from '../../../../../../../ai/services/fleet/deriveHarnessLaunchSpec.mjs';
import {prepareManagedAgentWorkspace}                                       from '../../../../../../../ai/services/fleet/prepareManagedAgentWorkspace.mjs';
import {resolveHarnessType}                                                 from '../../../../../../../src/fleet/contract/harnessTypes.mjs';

const AGENT_FIXTURE = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url));

/**
 * @summary Offline continuity, persistence, home-path preservation, `KIMI_CODE_HOME` injection,
 * and terminal-login isolation tests for migrating legacy `kimi-code` seats onto the ACP harness.
 */
test.describe.serial('Kimi Code ACP migration continuity & quirks', () => {
    const
        operatorPrincipal = 'owner:github-primary:2002',
        knownAcpAgents    = Object.freeze([
            {id: 'kimi-code', name: 'Kimi Code', version: '2.11.1'},
            {id: 'opencode',  name: 'OpenCode',  version: '1.18.5'}
        ]);

    let tmpRoot, dataDir, agentsRoot, installRoot,
        installService, loginService, permissionService, seatStreamHub, wakeService,
        fakeAcpRegistry;

    test.beforeEach(() => {
        tmpRoot     = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-kimi-acp-mig-'));
        dataDir     = path.join(tmpRoot, 'data');
        agentsRoot  = path.join(tmpRoot, 'agents');
        installRoot = path.join(tmpRoot, 'acp-installs');

        fs.mkdirSync(dataDir, {recursive: true});
        fs.mkdirSync(agentsRoot, {recursive: true});
        fs.mkdirSync(installRoot, {recursive: true});

        fakeAcpRegistry = {
            getAgent  : id => knownAcpAgents.find(entry => entry.id === id) ?? null,
            listAgents: () => ({agents: knownAcpAgents})
        };

        FleetRegistryService.dataDir     = dataDir;
        FleetRegistryService.agentsRoot  = agentsRoot;
        FleetRegistryService.acpRegistry = fakeAcpRegistry;
        FleetRegistryService.loadedDir   = null;
        SeatOperatorRegistryService.dataDir = dataDir;

        installService    = Neo.create(InstallService.constructor,    {singleton: false, installRoot, registryService: fakeAcpRegistry});
        loginService      = Neo.create(LoginService.constructor,      {singleton: false, registry: FleetRegistryService});
        permissionService = Neo.create(PermissionService.constructor, {singleton: false, dataDir, registry: FleetRegistryService});
        seatStreamHub     = Neo.create(SeatStreamHub,                 {agentsRoot});
        wakeService       = Neo.create(WakeService.constructor,       {singleton: false});

        FleetLifecycleService.registry        = FleetRegistryService;
        FleetLifecycleService.instanceRoot    = agentsRoot;
        FleetLifecycleService.seatStreamHub   = seatStreamHub;
        FleetLifecycleService.acpHostServices = {
            installService,
            loginService,
            permissionService,
            registryService: fakeAcpRegistry,
            seatStreamHub,
            wakeService
        };
        FleetLifecycleService.processes.clear();
        FleetLifecycleService.pendingStarts.clear();
    });

    test.afterEach(async () => {
        await FleetLifecycleService.stopSelfOwningSeats();
        FleetLifecycleService.processes.clear();
        FleetLifecycleService.acpHostServices = null;
        FleetLifecycleService.seatStreamHub   = null;
        FleetLifecycleService.instanceRoot    = null;
        FleetLifecycleService.registry        = null;
        FleetRegistryService.acpRegistry      = null;
        FleetRegistryService.loadedDir        = null;

        wakeService?.destroy();
        seatStreamHub?.destroy();
        permissionService?.destroy();
        loginService?.destroy();
        installService?.destroy();

        fs.rmSync(tmpRoot, {force: true, recursive: true});
    });

    test('legacyDefinitions normalizes kimi-code to ACP with allowlisted legacyHarnessType and strips invalid values', () => {
        expect(LEGACY_HARNESS_MAP).toEqual({'kimi-code': 'kimi-code'});
        expect(isLegacyHarnessType('kimi-code')).toBe(true);
        expect(isLegacyHarnessType('codex')).toBe(false);
        expect(isLegacyHarnessType('__proto__')).toBe(false);

        const raw = {
            id                : 'iris',
            githubUsername    : 'neo-kimi-iris',
            harnessType       : 'kimi-code',
            seatHome          : path.join(agentsRoot, 'iris'),
            bindingIncarnation: 'inc-1',
            launchOwner       : 'fleet',
            metadata          : {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}
        };

        const normalized = normalizeLegacyDefinition(raw);

        expect(normalized).toEqual({
            ...raw,
            harnessType      : 'acp',
            acpAgent         : 'kimi-code',
            legacyHarnessType: 'kimi-code'
        });
        expect(resolveSeatInstanceHarnessType(normalized)).toBe('kimi-code');

        // Fresh ACP seat with acpAgent: 'kimi-code' has no legacyHarnessType -> uses harness/acp
        expect(resolveSeatInstanceHarnessType({harnessType: 'acp', acpAgent: 'kimi-code'})).toBe('acp');

        // Unallowlisted or mismatched legacyHarnessType is stripped fail-closed
        expect(normalizeLegacyDefinition({
            id: 'bad', harnessType: 'acp', acpAgent: 'kimi-code', legacyHarnessType: '../escape'
        })).toEqual({id: 'bad', harnessType: 'acp', acpAgent: 'kimi-code'});
        expect(normalizeLegacyDefinition({
            id: 'other', harnessType: 'acp', acpAgent: 'opencode', legacyHarnessType: 'kimi-code'
        })).toEqual({id: 'other', harnessType: 'acp', acpAgent: 'opencode'});
    });

    test('persisted legacy kimi-code registry row normalizes on load, survives relocateSeatHome and second read after restart', () => {
        const
            oldHome = path.join(agentsRoot, 'iris'),
            newHome = path.join(tmpRoot, 'moved-agents', 'iris');

        fs.writeFileSync(path.join(dataDir, 'registry.json'), JSON.stringify({
            agents: {
                iris: {
                    id            : 'iris',
                    githubUsername: 'neo-kimi-iris',
                    harnessType   : 'kimi-code',
                    seatHome      : oldHome,
                    launchOwner   : 'fleet',
                    mcpServers    : null,
                    mcpTarget     : null,
                    metadata      : {},
                    createdAt     : '2026-07-19T00:00:00.000Z',
                    updatedAt     : '2026-07-19T00:00:00.000Z'
                }
            }
        }, null, 2));

        // First read normalizes in memory
        const firstRead = FleetRegistryService.getDefinition('iris');
        expect(firstRead).toMatchObject({
            id               : 'iris',
            harnessType      : 'acp',
            acpAgent         : 'kimi-code',
            legacyHarnessType: 'kimi-code',
            seatHome         : oldHome
        });

        // Mutating via relocateSeatHome persists the normalized record WITH legacyHarnessType intact
        const relocated = FleetRegistryService.relocateSeatHome('iris', {from: oldHome, to: newHome});
        expect(relocated).toMatchObject({
            harnessType      : 'acp',
            acpAgent         : 'kimi-code',
            legacyHarnessType: 'kimi-code',
            seatHome         : newHome,
            previousSeatHome : oldHome
        });

        const persistedOnDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'registry.json'), 'utf8'));
        expect(persistedOnDisk.agents.iris).toMatchObject({
            harnessType      : 'acp',
            acpAgent         : 'kimi-code',
            legacyHarnessType: 'kimi-code',
            seatHome         : newHome,
            previousSeatHome : oldHome
        });

        // Simulate Fleet restart: force reload from disk and verify second read keeps continuity
        FleetRegistryService.loadedDir = null;
        FleetRegistryService.agents    = new Map();

        const afterRestart = FleetRegistryService.getDefinition('iris');
        expect(afterRestart).toMatchObject({
            id               : 'iris',
            harnessType      : 'acp',
            acpAgent         : 'kimi-code',
            legacyHarnessType: 'kimi-code',
            seatHome         : newHome,
            previousSeatHome : oldHome
        });

        // Configuring unrelated fields keeps legacyHarnessType; switching acpAgent clears it
        const configuredSame = FleetRegistryService.configureAgent({id: 'iris', mcpServers: {'neural-link': false}});
        expect(configuredSame.legacyHarnessType).toBe('kimi-code');

        const configuredOther = FleetRegistryService.configureAgent({id: 'iris', acpAgent: 'opencode'});
        expect(configuredOther.acpAgent).toBe('opencode');
        expect(configuredOther.legacyHarnessType).toBeUndefined();
    });

    test('migrated Kimi seat preserves harness/kimi-code and fresh ACP Kimi seat uses harness/acp in workspace prep, seatLifecycle, and LoginService', async () => {
        expect(ACP_AGENT_QUIRKS['kimi-code']).toEqual({homeEnvVar: 'KIMI_CODE_HOME'});
        expect(getAcpAgentQuirk('kimi-code')).toEqual({homeEnvVar: 'KIMI_CODE_HOME'});
        expect(getAcpAgentQuirk('opencode')).toBeNull();

        const
            runtimeRoot    = path.resolve(process.cwd()),
            migratedRepo   = path.join(tmpRoot, 'repos', 'migrated'),
            freshRepo      = path.join(tmpRoot, 'repos', 'fresh'),
            migratedHome   = path.join(agentsRoot, 'iris-migrated', 'harness', 'kimi-code'),
            freshHome      = path.join(agentsRoot, 'iris-fresh',    'harness', 'acp'),
            residentMcpEnv = {
                'neural-link'    : {NEO_PLANE_DATA_ROOT: dataDir},
                'github-workflow': {NEO_PLANE_DATA_ROOT: dataDir}
            };

        await fsp.mkdir(migratedRepo, {recursive: true});
        await fsp.mkdir(freshRepo,    {recursive: true});

        const migratedPrepared = await prepareManagedAgentWorkspace({
            agent: {
                id               : 'iris-migrated',
                harnessType      : 'acp',
                acpAgent         : 'kimi-code',
                legacyHarnessType: 'kimi-code',
                mcpServers       : {'memory-core': false, 'knowledge-base': false}
            },
            targetRepoRoot  : migratedRepo,
            instanceRoot    : agentsRoot,
            agentosRuntimeRoot: runtimeRoot,
            residentMcpEnv,
            hydrateWorkspace: async () => ({status: 'skipped'})
        });

        const freshPrepared = await prepareManagedAgentWorkspace({
            agent: {
                id         : 'iris-fresh',
                harnessType: 'acp',
                acpAgent   : 'kimi-code',
                mcpServers : {'memory-core': false, 'knowledge-base': false}
            },
            targetRepoRoot  : freshRepo,
            instanceRoot    : agentsRoot,
            agentosRuntimeRoot: runtimeRoot,
            residentMcpEnv,
            hydrateWorkspace: async () => ({status: 'skipped'})
        });

        expect(migratedPrepared.instanceHome).toBe(migratedHome);
        expect(freshPrepared.instanceHome).toBe(freshHome);

        // Start both seats through FleetLifecycleService -> acp/seatLifecycle with offline fake ACP fixture
        FleetLifecycleService.acpHostServices = {
            ...FleetLifecycleService.acpHostServices,
            resolveLaunch: async ({acpAgent}) => ({
                command   : process.execPath,
                args      : [AGENT_FIXTURE],
                env       : {},
                installDir: null,
                version   : acpAgent === 'kimi-code' ? '2.11.1' : '1.0.0'
            })
        };

        // Seed migrated seat via legacy registry.json and fresh seat via defineAgent
        FleetRegistryService.defineAgent({
            id            : 'iris-fresh',
            githubUsername: 'neo-kimi-iris',
            harnessType   : 'acp',
            acpAgent      : 'kimi-code',
            credential    : 'ghp_test_fresh_token',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});

        // Write migrated seat directly as legacy kimi-code row + store its PAT
        FleetRegistryService.defineAgent({
            id            : 'iris-migrated',
            githubUsername: 'neo-kimi-iris',
            harnessType   : 'acp',
            acpAgent      : 'kimi-code',
            credential    : 'ghp_test_migrated_token',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});

        const regPath = path.join(dataDir, 'registry.json');
        const regJson = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        regJson.agents['iris-migrated'].harnessType = 'kimi-code';
        delete regJson.agents['iris-migrated'].acpAgent;
        fs.writeFileSync(regPath, JSON.stringify(regJson, null, 2));
        FleetRegistryService.loadedDir = null;

        // Seed pre-migration wake-envelope.json + prior session file: only the migrated seat should resume from it
        fs.writeFileSync(path.join(migratedHome, 'wake-envelope.json'), JSON.stringify({
            sessionId: 'legacy-kimi-sess-42',
            cwd      : migratedRepo
        }));
        fs.writeFileSync(path.join(migratedRepo, 'legacy-kimi-sess-42.session.json'), JSON.stringify({
            said: [{role: 'agent', value: 'prior-kimi-memory'}],
            word: 'prior-kimi-memory'
        }));
        fs.writeFileSync(path.join(freshHome, 'wake-envelope.json'), JSON.stringify({
            sessionId: 'ignored-fresh-sess',
            cwd      : freshRepo
        }));

        await FleetLifecycleService.start('iris-migrated', {cwd: migratedRepo});
        await FleetLifecycleService.start('iris-fresh',    {cwd: freshRepo});

        const
            migratedRec = FleetLifecycleService.processes.get('iris-migrated'),
            freshRec    = FleetLifecycleService.processes.get('iris-fresh');

        expect(migratedRec.instanceHome).toBe(migratedHome);
        expect(migratedRec.acpSeat.env.KIMI_CODE_HOME).toBe(migratedHome);
        expect(migratedRec.acpSeat.sessionId).toBe('legacy-kimi-sess-42');
        expect(FleetRegistryService.getAgent('iris-migrated').sessionId).toBe('legacy-kimi-sess-42');

        // Verify a stale wake-envelope.json pointing at a deleted session falls back to a new session instead of failing start
        const staleRepo = path.join(tmpRoot, 'repos', 'stale');
        await fsp.mkdir(staleRepo, {recursive: true});
        const staleHome = path.join(agentsRoot, 'iris-stale', 'harness', 'kimi-code');
        await fsp.mkdir(staleHome, {recursive: true});
        FleetRegistryService.defineAgent({
            id            : 'iris-stale',
            githubUsername: 'neo-kimi-iris',
            harnessType   : 'acp',
            acpAgent      : 'kimi-code',
            credential    : 'ghp_test_stale_token',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});
        const regStale = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        regStale.agents['iris-stale'].harnessType = 'kimi-code';
        delete regStale.agents['iris-stale'].acpAgent;
        fs.writeFileSync(regPath, JSON.stringify(regStale, null, 2));
        FleetRegistryService.loadedDir = null;
        fs.writeFileSync(path.join(staleHome, 'wake-envelope.json'), JSON.stringify({
            sessionId: 'deleted-legacy-sess',
            cwd      : staleRepo
        }));
        await FleetLifecycleService.start('iris-stale', {cwd: staleRepo});
        const staleRec = FleetLifecycleService.processes.get('iris-stale');
        expect(staleRec.acpSeat.sessionId).toBeTruthy();
        expect(staleRec.acpSeat.sessionId).not.toBe('deleted-legacy-sess');

        expect(freshRec.instanceHome).toBe(freshHome);
        expect(freshRec.acpSeat.env.KIMI_CODE_HOME).toBe(freshHome);
        expect(freshRec.acpSeat.sessionId).not.toBe('ignored-fresh-sess');

        // Verify LoginService terminal auth environment inherits KIMI_CODE_HOME from seat.env
        // and overrides any ambient/method value pointing at host ~/.kimi-code
        const migratedLoginEnv = buildTerminalLoginEnv({
            ambientEnv: {HOME: '/host/home', PATH: '/usr/bin', KIMI_CODE_HOME: '/host/home/.kimi-code'},
            methodEnv : {KIMI_CODE_HOME: '/host/home/.kimi-code', EXTRA_LOGIN_FLAG: '1'},
            seatEnv   : migratedRec.acpSeat.env
        });
        expect(migratedLoginEnv.KIMI_CODE_HOME).toBe(migratedHome);
        expect(migratedLoginEnv.EXTRA_LOGIN_FLAG).toBe('1');

        const freshLoginEnv = buildTerminalLoginEnv({
            ambientEnv: {HOME: '/host/home', PATH: '/usr/bin', KIMI_CODE_HOME: '/host/home/.kimi-code'},
            methodEnv : {KIMI_CODE_HOME: '/host/home/.kimi-code'},
            seatEnv   : freshRec.acpSeat.env
        });
        expect(freshLoginEnv.KIMI_CODE_HOME).toBe(freshHome);
    });

    test('no Kimi version pin or retired kimi-code harness entry remains in launch spec or contract', () => {
        expect(resolveHarnessType('kimi-code')).toBeNull();
        expect(resolveRemoteMcpCapabilityProbe('kimi-code')).toBeNull();
        expect(() => deriveHarnessLaunchSpec({
            harnessType : 'kimi-code',
            instanceHome: path.join(agentsRoot, 'iris', 'harness', 'kimi-code'),
            binaryPath  : '/usr/local/bin/kimi'
        })).toThrow(/unsupported harnessType 'kimi-code'/);
    });
});
