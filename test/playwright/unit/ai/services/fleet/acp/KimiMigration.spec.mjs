import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'KimiAcpMigrationTest'}
});

import {test, expect}              from '@playwright/test';
import fs                          from 'node:fs';
import fsp                         from 'node:fs/promises';
import os                          from 'node:os';
import path                        from 'node:path';
import {fileURLToPath}             from 'node:url';
import Neo                         from 'neo.mjs/src/Neo.mjs';
import * as core                   from 'neo.mjs/src/core/_export.mjs';
import FleetLifecycleService       from '../../../../../../../ai/services/fleet/FleetLifecycleService.mjs';
import FleetRegistryService        from '../../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import SeatOperatorRegistryService from '../../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import {startAgentProvisioned}     from '../../../../../../../ai/services/fleet/startAgentProvisioned.mjs';
import InstallService              from '../../../../../../../ai/services/fleet/acp/InstallService.mjs';
import LoginService                from '../../../../../../../ai/services/fleet/acp/LoginService.mjs';
import PermissionService           from '../../../../../../../ai/services/fleet/acp/PermissionService.mjs';
import RegistryService             from '../../../../../../../ai/services/fleet/acp/RegistryService.mjs';
import SeatStreamHub               from '../../../../../../../ai/services/fleet/acp/SeatStreamHub.mjs';
import WakeService                 from '../../../../../../../ai/services/fleet/acp/WakeService.mjs';
import {
    createAcpPresenceWriter,
    installAcpAgentForSeat,
    isProvenMissingSessionError
}                                                                           from '../../../../../../../ai/services/fleet/acp/seatLifecycle.mjs';
import {
    LEGACY_HARNESS_MIGRATIONS,
    isLegacyHarnessType,
    normalizeLegacySeatEntries
}                                                                           from '../../../../../../../ai/services/fleet/acp/legacyDefinitions.mjs';
import {ACP_AGENT_QUIRKS, applyAcpAgentQuirks}                    from '../../../../../../../ai/services/fleet/acp/quirks/index.mjs';
import {buildTerminalLoginEnv}                                    from '../../../../../../../ai/services/fleet/acp/loginHelpers.mjs';
import {deriveAgentInstanceHome}                                  from '../../../../../../../ai/services/fleet/deriveAgentInstanceHome.mjs';
import {SEAT_LEASE_FILE}                                          from '../../../../../../../ai/services/fleet/FleetLifecycleService.mjs';
import {deriveHarnessLaunchSpec, resolveRemoteMcpCapabilityProbe} from '../../../../../../../ai/services/fleet/deriveHarnessLaunchSpec.mjs';
import {prepareManagedAgentWorkspace}                             from '../../../../../../../ai/services/fleet/prepareManagedAgentWorkspace.mjs';
import {resolveHarnessType}                                       from '../../../../../../../src/fleet/contract/harnessTypes.mjs';

const AGENT_FIXTURE = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url));

/**
 * @summary Offline continuity, persistence, home-path preservation, `KIMI_CODE_HOME` injection,
 * and terminal-login isolation tests for migrating legacy `kimi-code` seats onto the ACP harness.
 */
test.describe.serial('Kimi Code ACP migration continuity & quirks', () => {
    const operatorPrincipal = 'owner:github-primary:2002';

    let tmpRoot, dataDir, agentsRoot, installRoot,
        acpRegistryService, installService, loginService, permissionService, seatStreamHub, wakeService;

    /**
     * Installs `@moonshot-ai/kimi-code@2.11.1` through the real `InstallService.install` npx flow
     * using an offline `runCommandImpl` that materializes `node_modules/.bin/kimi` pointing at the
     * real `acpAgent.mjs` fixture (or a fault-injecting proxy around it) and verifies the registry
     * `args: ['acp']` contract.
     */
    async function installOfflineKimiAcp({extraFlags = [], faultSpec = null} = {}) {
        const
            quotedNode    = JSON.stringify(process.execPath),
            quotedFixture = JSON.stringify(AGENT_FIXTURE),
            quotedFlags   = JSON.stringify(extraFlags),
            quotedFault   = JSON.stringify(faultSpec),
            wrapperCode   = [
                `#!${process.execPath}`,
                `import {spawn} from 'node:child_process';`,
                `import fs from 'node:fs';`,
                `import readline from 'node:readline';`,
                `const rawArgs = process.argv.slice(2);`,
                `if (rawArgs[0] !== 'acp') { process.stderr.write('expected acp subcommand\\n'); process.exit(2); }`,
                `const fault = ${quotedFault};`,
                `const child = spawn(${quotedNode}, [${quotedFixture}, ...${quotedFlags}, ...rawArgs.slice(1)], {stdio: fault ? ['pipe', 'pipe', 'inherit'] : 'inherit'});`,
                `process.on('SIGTERM', () => child.kill('SIGTERM'));`,
                `child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });`,
                `if (fault) {`,
                `  child.stdout.pipe(process.stdout);`,
                `  const rl = readline.createInterface({input: process.stdin});`,
                `  rl.on('line', line => {`,
                `    let msg = null;`,
                `    try { msg = JSON.parse(line); } catch {}`,
                `    const shouldTrip = msg && msg.method === fault.method && (!fault.onceMarker || !fs.existsSync(fault.onceMarker));`,
                `    if (shouldTrip) {`,
                `      if (fault.onceMarker) fs.writeFileSync(fault.onceMarker, 'tripped');`,
                `      process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: msg.id, error: {code: fault.code, message: fault.message}}) + '\\n');`,
                `      return;`,
                `    }`,
                `    child.stdin.write(line + '\\n');`,
                `  });`,
                `  rl.on('close', () => child.stdin.end());`,
                `}`,
                ''
            ].join('\n');

        installService.runCommandImpl = async (cmd, args, {cwd}) => {
            if ((cmd === 'npm' || cmd === 'npm.cmd') && args[0] === 'install') {
                const
                    pkgDir = path.join(cwd, 'node_modules', '@moonshot-ai', 'kimi-code'),
                    binDir = path.join(cwd, 'node_modules', '.bin');

                fs.mkdirSync(pkgDir, {recursive: true});
                fs.mkdirSync(binDir, {recursive: true});
                fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
                    name   : '@moonshot-ai/kimi-code',
                    version: '2.11.1',
                    bin    : {kimi: 'bin/kimi.mjs'}
                }, null, 2));
                fs.mkdirSync(path.join(pkgDir, 'bin'), {recursive: true});
                fs.writeFileSync(path.join(pkgDir, 'bin', 'kimi.mjs'), wrapperCode, {mode: 0o755});
                fs.writeFileSync(path.join(binDir, 'kimi'), wrapperCode, {mode: 0o755});

                return {code: 0, stderr: '', stdout: ''}
            }

            throw new Error(`unexpected install command: ${cmd} ${args.join(' ')}`)
        };

        return installAcpAgentForSeat({
            agent          : {id: 'kimi-installer', acpAgent: 'kimi-code'},
            installService,
            registryService: acpRegistryService
        })
    }

    function seedLegacyKimiSeat({id, githubUsername = 'neo-kimi-iris', credential = 'ghp_test_token', metadata = {}, mcpServers = null}) {
        FleetRegistryService.defineAgent({
            id,
            githubUsername,
            harnessType: 'acp',
            acpAgent   : 'kimi-code',
            credential,
            launchOwner: 'fleet',
            ...(mcpServers ? {mcpServers} : {}),
            ...(Object.keys(metadata).length ? {metadata} : {})
        }, {ownerPrincipal: operatorPrincipal});

        const regPath = path.join(dataDir, 'registry.json');
        const regJson = JSON.parse(fs.readFileSync(regPath, 'utf8'));

        regJson.agents[id].harnessType = 'kimi-code';
        delete regJson.agents[id].acpAgent;
        fs.writeFileSync(regPath, JSON.stringify(regJson, null, 2));
        FleetRegistryService.loadedDir = null
    }

    async function collectRecall(seat) {
        const chunks   = [];
        const onUpdate = ({replay, update}) => {
            if (!replay && update?.sessionUpdate === 'agent_message_chunk') {
                chunks.push(update.content?.text ?? '')
            }
        };

        seat.on('update', onUpdate);
        try {
            await seat.prompt('recall')
        } finally {
            seat.un('update', onUpdate)
        }

        return chunks.join('')
    }

    test.beforeEach(() => {
        tmpRoot     = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'neo-kimi-acp-mig-')));
        dataDir     = path.join(tmpRoot, 'data');
        agentsRoot  = path.join(tmpRoot, 'agents');
        installRoot = path.join(tmpRoot, 'acp-installs');

        fs.mkdirSync(dataDir, {recursive: true});
        fs.mkdirSync(agentsRoot, {recursive: true});
        fs.mkdirSync(installRoot, {recursive: true});

        // Use the real RegistryService backed by the bundled registrySnapshot.json (offline: no fetch)
        acpRegistryService = Neo.create(RegistryService.constructor, {
            singleton: false,
            dataDir,
            fetchImpl: async () => { throw new Error('offline test must not fetch registry') }
        });

        FleetRegistryService.dataDir     = dataDir;
        FleetRegistryService.agentsRoot  = agentsRoot;
        FleetRegistryService.acpRegistry = acpRegistryService;
        FleetRegistryService.loadedDir   = null;
        SeatOperatorRegistryService.dataDir = dataDir;

        installService    = Neo.create(InstallService.constructor,    {singleton: false, installRoot, registryService: acpRegistryService});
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
            registryService: acpRegistryService,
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
        acpRegistryService?.destroy();

        fs.rmSync(tmpRoot, {force: true, recursive: true});
    });

    test('legacyDefinitions normalizes kimi-code to ACP with allowlisted legacyHarnessType and strips invalid values', () => {
        expect(LEGACY_HARNESS_MIGRATIONS['kimi-code']).toEqual({
            harnessType      : 'acp',
            acpAgent         : 'kimi-code',
            legacyHarnessType: 'kimi-code'
        });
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

        const {agents, migrated} = normalizeLegacySeatEntries({
            iris : raw,
            bad  : {id: 'bad',   harnessType: 'acp', acpAgent: 'kimi-code', legacyHarnessType: '../escape'},
            other: {id: 'other', harnessType: 'acp', acpAgent: 'opencode',  legacyHarnessType: 'kimi-code'}
        });

        expect(migrated).toBe(true);
        expect(agents.get('iris')).toEqual({
            ...raw,
            harnessType      : 'acp',
            acpAgent         : 'kimi-code',
            legacyHarnessType: 'kimi-code'
        });
        expect(deriveAgentInstanceHome({
            instanceRoot     : agentsRoot,
            agentId          : 'iris',
            harnessType      : 'acp',
            legacyHarnessType: agents.get('iris').legacyHarnessType
        })).toBe(path.join(agentsRoot, 'iris', 'harness', 'kimi-code'));

        // Fresh ACP seat with acpAgent: 'kimi-code' has no legacyHarnessType -> uses harness/acp
        expect(deriveAgentInstanceHome({
            instanceRoot: agentsRoot,
            agentId     : 'iris',
            harnessType : 'acp'
        })).toBe(path.join(agentsRoot, 'iris', 'harness', 'acp'));

        // Unallowlisted or mismatched legacyHarnessType is stripped fail-closed
        expect(agents.get('bad')).toEqual({id: 'bad', harnessType: 'acp', acpAgent: 'kimi-code'});
        expect(agents.get('other')).toEqual({id: 'other', harnessType: 'acp', acpAgent: 'opencode'});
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
        expect(typeof ACP_AGENT_QUIRKS['kimi-code']).toBe('function');
        expect(applyAcpAgentQuirks({
            acpAgent    : 'kimi-code',
            instanceHome: '/tmp/seat/harness/kimi-code',
            env         : {HOME: '/host/home'}
        }).KIMI_CODE_HOME).toBe('/tmp/seat/harness/kimi-code');
        expect(applyAcpAgentQuirks({
            acpAgent: 'kimi-code',
            env     : {HOME: '/tmp/walk-home'}
        }).KIMI_CODE_HOME).toBe('/tmp/walk-home');
        expect(applyAcpAgentQuirks({
            acpAgent    : 'kimi-code',
            instanceHome: '/tmp/seat/harness/kimi-code',
            env         : {KIMI_CODE_HOME: '/explicit/home'}
        }).KIMI_CODE_HOME).toBe('/explicit/home');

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
            targetRepoRoot    : migratedRepo,
            instanceRoot      : agentsRoot,
            agentosRuntimeRoot: runtimeRoot,
            residentMcpEnv,
            hydrateWorkspace  : async () => ({status: 'skipped'})
        });

        const freshPrepared = await prepareManagedAgentWorkspace({
            agent: {
                id         : 'iris-fresh',
                harnessType: 'acp',
                acpAgent   : 'kimi-code',
                mcpServers : {'memory-core': false, 'knowledge-base': false}
            },
            targetRepoRoot    : freshRepo,
            instanceRoot      : agentsRoot,
            agentosRuntimeRoot: runtimeRoot,
            residentMcpEnv,
            hydrateWorkspace  : async () => ({status: 'skipped'})
        });

        expect(migratedPrepared.instanceHome).toBe(migratedHome);
        expect(freshPrepared.instanceHome).toBe(freshHome);

        // Seed migrated seat via legacy registry.json and fresh seat via defineAgent
        FleetRegistryService.defineAgent({
            id            : 'iris-fresh',
            githubUsername: 'neo-kimi-iris',
            harnessType   : 'acp',
            acpAgent      : 'kimi-code',
            credential    : 'ghp_test_fresh_token',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});

        seedLegacyKimiSeat({id: 'iris-migrated', credential: 'ghp_test_migrated_token'});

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

        // Live legacy lease refusal names the exact lease file path so an operator can inspect/remove a stale post-reboot lease
        const liveLeasePath = path.join(migratedHome, SEAT_LEASE_FILE);
        fs.writeFileSync(liveLeasePath, JSON.stringify({version: 1, agentId: 'iris-migrated', pid: process.pid}));
        await expect(FleetLifecycleService.start('iris-migrated', {cwd: migratedRepo})).rejects.toThrow(liveLeasePath);
        fs.rmSync(liveLeasePath);

        // Uninstalled state: without an ACP receipt, real Fleet launch resolver refuses non-destructively
        await expect(FleetLifecycleService.start('iris-migrated', {cwd: migratedRepo})).rejects.toMatchObject({
            acpAgent          : 'kimi-code',
            availableVersion  : '2.11.1',
            code              : 'ACP_AGENT_NOT_INSTALLED',
            distributionMethod: 'npx',
            installRequired   : true,
            legacyHarnessType : 'kimi-code',
            packageSpec       : '@moonshot-ai/kimi-code@2.11.1'
        });

        // Old-only refusal must leave seat home, wake-envelope, session file, and registry untouched
        expect(FleetRegistryService.getAgent('iris-migrated').sessionId).toBeUndefined();
        expect(fs.existsSync(path.join(migratedHome, 'wake-envelope.json'))).toBe(true);
        expect(fs.existsSync(path.join(migratedRepo, 'legacy-kimi-sess-42.session.json'))).toBe(true);
        expect(FleetLifecycleService.status('iris-migrated').running).toBe(false);

        // Explicit non-destructive transition via InstallService (no injected resolveLaunch override!)
        const installed = await installOfflineKimiAcp();

        expect(installed).toMatchObject({
            acpAgent        : 'kimi-code',
            alreadyInstalled: false,
            args            : ['acp'],
            method          : 'npx',
            version         : '2.11.1'
        });

        // Installed state: real Fleet launch resolver starts the installed @moonshot-ai/kimi-code@2.11.1 command
        await FleetLifecycleService.start('iris-migrated', {cwd: migratedRepo});
        await FleetLifecycleService.start('iris-fresh',    {cwd: freshRepo});

        const
            migratedRec = FleetLifecycleService.processes.get('iris-migrated'),
            freshRec    = FleetLifecycleService.processes.get('iris-fresh');

        expect(migratedRec.launchCommand).toContain(path.join('kimi-code', '2.11.1'));
        expect(migratedRec.binaryVersion).toBe('2.11.1');
        expect(migratedRec.instanceHome).toBe(migratedHome);
        expect(migratedRec.acpSeat.env.KIMI_CODE_HOME).toBe(migratedHome);
        expect(migratedRec.acpSeat.sessionId).toBe('legacy-kimi-sess-42');
        expect(FleetRegistryService.getAgent('iris-migrated').sessionId).toBe('legacy-kimi-sess-42');
        expect(await collectRecall(migratedRec.acpSeat)).toBe('prior-kimi-memory');

        // Verify a stale wake-envelope.json pointing at a proven deleted session (ENOENT) falls back to a new session
        const staleRepo = path.join(tmpRoot, 'repos', 'stale');
        await fsp.mkdir(staleRepo, {recursive: true});
        const staleHome = path.join(agentsRoot, 'iris-stale', 'harness', 'kimi-code');
        await fsp.mkdir(staleHome, {recursive: true});
        seedLegacyKimiSeat({id: 'iris-stale', credential: 'ghp_test_stale_token'});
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

    test('transient session/load and session/resume failures preserve conversation until retry; proven missing or freshSession opens new', async () => {
        // Pure classifier checks: indeterminate/transient errors MUST NOT look like missing sessions
        expect(isProvenMissingSessionError({code: -32603, message: 'session/load: Temporary busy, try again', method: 'session/load'})).toBe(false);
        expect(isProvenMissingSessionError({code: -32603, message: 'session/resume: Internal error', method: 'session/resume'})).toBe(false);
        expect(isProvenMissingSessionError({code: -32603, message: 'session/load: Session database missing a required column', method: 'session/load'}, 'amber')).toBe(false);
        expect(isProvenMissingSessionError({code: -32603, message: 'session/resume: Session database missing a required column', method: 'session/resume'}, 'amber')).toBe(false);
        expect(isProvenMissingSessionError({code: -32602, message: 'session/load: Session database is missing', method: 'session/load'}, 'amber')).toBe(false);
        expect(isProvenMissingSessionError({code: -32800, message: 'session/load: timed out', method: 'session/load'})).toBe(false);
        expect(isProvenMissingSessionError({code: null,   message: 'session/load: the agent closed its output', method: 'session/load'})).toBe(false);
        expect(isProvenMissingSessionError({code: -32601, message: 'session/resume: Method not found', method: 'session/resume'})).toBe(false);
        expect(isProvenMissingSessionError({code: -32002, message: 'session/load: File not found: /repo/missing.json', method: 'session/load'}, 'legacy-amber-sess')).toBe(false);
        expect(isProvenMissingSessionError({code: -32002, message: 'session/load: File not found: /fixture/amber/preferences.json', method: 'session/load'}, 'amber')).toBe(false);
        expect(isProvenMissingSessionError({code: -32002, message: 'session/resume: File not found: /fixture/amber/preferences.json', method: 'session/resume'}, 'amber')).toBe(false);
        expect(isProvenMissingSessionError({code: 'ENOENT', message: 'session/load: ENOENT: no such file or directory, open \'/etc/missing.toml\'', method: 'session/load'}, 'legacy-amber-sess')).toBe(false);
        expect(isProvenMissingSessionError({code: 'ENOENT', message: 'session/load: ENOENT: no such file or directory, open \'/fixture/amber/preferences.json\'', method: 'session/load'}, 'amber')).toBe(false);
        expect(isProvenMissingSessionError({code: -32002, message: 'session/load: Session not found', method: 'session/load'}, 'legacy-amber-sess')).toBe(true);
        expect(isProvenMissingSessionError({code: -32002, message: 'session/load: Session amber not found', method: 'session/load'}, 'amber')).toBe(true);
        expect(isProvenMissingSessionError({code: -32002, message: 'session/load: Resource not found', method: 'session/load', data: {sessionId: 'legacy-amber-sess'}}, 'legacy-amber-sess')).toBe(true);
        expect(isProvenMissingSessionError({code: 'ENOENT', message: 'session/load: ENOENT: no such file \'legacy-amber-sess.session.json\'', method: 'session/load'}, 'legacy-amber-sess')).toBe(true);
        expect(isProvenMissingSessionError({code: -32602, message: 'session/resume: Session not found', method: 'session/resume'})).toBe(true);

        // (a) + (b): Test indeterminate errors (-32603 busy, -32603 schema/db missing column, and -32002 unrelated file path
        // containing the session id) on BOTH session/load and session/resume, then recovery on retry
        for (const mode of [
            {name: 'load-busy',       method: 'session/load',   extraFlags: [],           code: -32603, message: 'Temporary busy, try again',                       sessionId: 'legacy-amber-sess'},
            {name: 'resume-busy',     method: 'session/resume', extraFlags: ['--resume'], code: -32603, message: 'Temporary busy, try again',                       sessionId: 'legacy-amber-sess'},
            {name: 'load-db-col',     method: 'session/load',   extraFlags: [],           code: -32603, message: 'Session database missing a required column',      sessionId: 'amber'},
            {name: 'resume-db-col',   method: 'session/resume', extraFlags: ['--resume'], code: -32603, message: 'Session database missing a required column',      sessionId: 'amber'},
            {name: 'load-file-id',    method: 'session/load',   extraFlags: [],           code: -32002, message: 'File not found: /fixture/amber/preferences.json', sessionId: 'amber'},
            {name: 'resume-file-id',  method: 'session/resume', extraFlags: ['--resume'], code: -32002, message: 'File not found: /fixture/amber/preferences.json', sessionId: 'amber'}
        ]) {
            const
                seatId     = `iris-transient-${mode.name}`,
                repoDir    = path.join(tmpRoot, 'repos', `transient-${mode.name}`),
                seatHome   = path.join(agentsRoot, seatId, 'harness', 'kimi-code'),
                onceMarker = path.join(tmpRoot, `tripped-${mode.name}`);

            await fsp.mkdir(repoDir,  {recursive: true});
            await fsp.mkdir(seatHome, {recursive: true});

            // Reinstall disposable version with one-shot indeterminate fault on the target method
            await installService.uninstall({id: 'kimi-code', version: '2.11.1'}).catch(() => {});
            await installOfflineKimiAcp({
                extraFlags: mode.extraFlags,
                faultSpec : {
                    code   : mode.code,
                    message: mode.message,
                    method : mode.method,
                    onceMarker
                }
            });

            seedLegacyKimiSeat({id: seatId, credential: `ghp_transient_${mode.name}`});
            fs.writeFileSync(path.join(seatHome, 'wake-envelope.json'), JSON.stringify({
                sessionId: mode.sessionId,
                cwd      : repoDir
            }));
            fs.writeFileSync(path.join(repoDir, `${mode.sessionId}.session.json`), JSON.stringify({
                said: [{role: 'agent', value: 'amber'}],
                word: 'amber'
            }));

            // First start hits indeterminate fault -> MUST fail start cleanly without session/new or registry overwrite
            await expect(FleetLifecycleService.start(seatId, {cwd: repoDir})).rejects.toThrow(mode.message);

            expect(FleetRegistryService.getAgent(seatId).sessionId).toBeUndefined();
            expect(fs.readdirSync(repoDir).filter(f => f.endsWith('.session.json'))).toEqual([`${mode.sessionId}.session.json`]);
            expect(FleetLifecycleService.status(seatId).state).toBe('failed');

            // Retry after indeterminate fault cleared -> reloads original session and recalls "amber"
            const recovered = await FleetLifecycleService.start(seatId, {cwd: repoDir});
            const seat      = FleetLifecycleService.getSeat(seatId);

            expect(recovered.state).toBe('running');
            expect(seat.sessionId).toBe(mode.sessionId);
            expect(FleetRegistryService.getAgent(seatId).sessionId).toBe(mode.sessionId);
            expect(await collectRecall(seat)).toBe('amber');

            await FleetLifecycleService.stop(seatId);
        }

        // (c) Proven missing session via ACP RESOURCE_NOT_FOUND (-32002) falls back to fresh session
        const
            missingRepo = path.join(tmpRoot, 'repos', 'missing-32002'),
            missingHome = path.join(agentsRoot, 'iris-missing-32002', 'harness', 'kimi-code');

        await fsp.mkdir(missingRepo, {recursive: true});
        await fsp.mkdir(missingHome, {recursive: true});
        await installService.uninstall({id: 'kimi-code', version: '2.11.1'}).catch(() => {});
        await installOfflineKimiAcp({
            faultSpec: {
                code   : -32002,
                message: 'Session not found',
                method : 'session/load'
            }
        });
        seedLegacyKimiSeat({id: 'iris-missing-32002', credential: 'ghp_missing_32002'});
        fs.writeFileSync(path.join(missingHome, 'wake-envelope.json'), JSON.stringify({
            sessionId: 'vanished-sess',
            cwd      : missingRepo
        }));

        await FleetLifecycleService.start('iris-missing-32002', {cwd: missingRepo});
        expect(FleetLifecycleService.getSeat('iris-missing-32002').sessionId).toBe('session-1');
        await FleetLifecycleService.stop('iris-missing-32002');

        // (d) Explicit freshSession: true starts a new session even when the old session exists
        const
            freshOptRepo = path.join(tmpRoot, 'repos', 'explicit-fresh'),
            freshOptHome = path.join(agentsRoot, 'iris-explicit-fresh', 'harness', 'kimi-code');

        await fsp.mkdir(freshOptRepo, {recursive: true});
        await fsp.mkdir(freshOptHome, {recursive: true});
        await installService.uninstall({id: 'kimi-code', version: '2.11.1'}).catch(() => {});
        await installOfflineKimiAcp();
        seedLegacyKimiSeat({id: 'iris-explicit-fresh', credential: 'ghp_explicit_fresh'});
        fs.writeFileSync(path.join(freshOptHome, 'wake-envelope.json'), JSON.stringify({
            sessionId: 'still-present-sess',
            cwd      : freshOptRepo
        }));
        fs.writeFileSync(path.join(freshOptRepo, 'still-present-sess.session.json'), JSON.stringify({
            said: [{role: 'agent', value: 'amber'}],
            word: 'amber'
        }));

        await FleetLifecycleService.start('iris-explicit-fresh', {cwd: freshOptRepo, freshSession: true});
        expect(FleetLifecycleService.getSeat('iris-explicit-fresh').sessionId).not.toBe('still-present-sess');
    });

    test('startAgentProvisioned wires the replacement ACP presence writer and delivers real fixture turn events', async () => {
        await installOfflineKimiAcp();

        const
            seatId         = 'iris-provisioned',
            repoDir        = path.join(tmpRoot, 'repos', 'provisioned'),
            planeBase      = 'http://127.0.0.1:3102',
            presenceEvents = [];

        await fsp.mkdir(repoDir, {recursive: true});

        seedLegacyKimiSeat({
            id        : seatId,
            credential: 'ghp_provisioned_token',
            metadata  : {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}
        });

        const status = await startAgentProvisioned({
            lifecycleService   : FleetLifecycleService,
            agentId            : seatId,
            managedRoot        : agentsRoot,
            planeBase,
            ensureRepo         : async () => ({repoPath: repoDir}),
            fastForwardRepo    : async () => ({state: 'up-to-date'}),
            installDependencies: async () => ([{repoSlug: 'neomjs/neo', state: 'present'}]),
            prepareWorkspace   : prepOpts => prepareManagedAgentWorkspace({...prepOpts, hydrateWorkspace: async () => ({status: 'skipped'})}),
            resolveGitIdentity : async () => ({state: 'resolved', name: 'Iris', email: 'iris@example.test', source: 'declared'}),
            convergeGitIdentity: async () => ({state: 'converged'}),
            readModelCatalog   : async () => null,
            tenantService      : {
                bindSeatPlaneCredential : async () => ({ok: true}),
                probeSeatPlaneCredential: async () => ({
                    ok      : true,
                    identity: '@neo-kimi-iris',
                    plane   : {id: 'neo-local-plane', dataRoot: '/app/.neo-ai-data'}
                }),
                resolveSeatPlaneCredential: () => ({
                    credential: 'seat-plane-token',
                    plane     : {id: 'neo-local-plane', dataRoot: '/app/.neo-ai-data'}
                })
            },
            recordTurnPresence : async payload => {
                presenceEvents.push(payload);
                return {status: 'recorded', agentIdentity: payload.identity, action: payload.action}
            }
        });

        expect(status.running).toBe(true);

        const seat = FleetLifecycleService.getSeat(seatId);

        expect(typeof seat.recordPresence).toBe('function');
        expect(typeof seat.usage.recordPresence).toBe('function');

        await seat.prompt('say hello');

        await expect.poll(() => presenceEvents.some(e => e.action === 'terminal')).toBe(true);

        const startEvent    = presenceEvents.find(e => e.action === 'start');
        const terminalEvent = presenceEvents.find(e => e.action === 'terminal');

        expect(startEvent).toMatchObject({
            action    : 'start',
            baseUrl   : `${planeBase}/mc/mcp`,
            credential: 'seat-plane-token',
            identity  : '@neo-kimi-iris',
            source    : 'acp',
            writerKey : `acp:${seatId}`
        });
        expect(terminalEvent).toMatchObject({
            action       : 'terminal',
            baseUrl      : `${planeBase}/mc/mcp`,
            credential   : 'seat-plane-token',
            identity     : '@neo-kimi-iris',
            source       : 'acp',
            terminalState: 'completed',
            turnId       : startEvent.turnId,
            writerKey    : `acp:${seatId}`
        });

        // Without a configured plane, createAcpPresenceWriter returns a named skip rather than guessing localhost
        const localOnlyWriter = createAcpPresenceWriter({agentId: seatId, baseUrl: '', identity: '@neo-kimi-iris'});
        expect(await localOnlyWriter({action: 'terminal', terminalState: 'completed'})).toMatchObject({
            action       : 'terminal',
            agentIdentity: '@neo-kimi-iris',
            status       : 'skipped'
        })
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
