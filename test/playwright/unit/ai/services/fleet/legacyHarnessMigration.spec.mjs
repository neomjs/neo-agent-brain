import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'LegacyHarnessMigrationTest'}
});

import {test, expect}                 from '@playwright/test';
import fs                             from 'node:fs';
import os                             from 'node:os';
import path                           from 'node:path';
import {fileURLToPath}                from 'node:url';
import Neo                            from 'neo.mjs/src/Neo.mjs';
import * as core                      from 'neo.mjs/src/core/_export.mjs';
import FleetLifecycleService          from '../../../../../../ai/services/fleet/FleetLifecycleService.mjs';
import {SEAT_LEASE_FILE}              from '../../../../../../ai/services/fleet/FleetLifecycleService.mjs';
import FleetRegistryService           from '../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import {deriveAgentInstanceHome}      from '../../../../../../ai/services/fleet/deriveAgentInstanceHome.mjs';
import {leaseEvidence, moveSeatHomes} from '../../../../../../ai/services/fleet/moveSeatHomes.mjs';
import {renameSeat}                   from '../../../../../../ai/services/fleet/renameSeat.mjs';
import {LEGACY_HARNESS_MIGRATIONS}    from '../../../../../../ai/services/fleet/acp/legacyDefinitions.mjs';
import SeatOperatorRegistryService    from '../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import InstallService                 from '../../../../../../ai/services/fleet/acp/InstallService.mjs';
import LoginService                   from '../../../../../../ai/services/fleet/acp/LoginService.mjs';
import PermissionService              from '../../../../../../ai/services/fleet/acp/PermissionService.mjs';
import SeatStreamHub                  from '../../../../../../ai/services/fleet/acp/SeatStreamHub.mjs';
import WakeService                    from '../../../../../../ai/services/fleet/acp/WakeService.mjs';

const AGENT_FIXTURE = fileURLToPath(new URL('./fixtures/acpAgent.mjs', import.meta.url));

/**
 * @summary Offline unit tests verifying one-way legacy OpenCode seat migration at the
 * `FleetRegistryService` read boundary and preserved-home + XDG + wake-envelope session
 * continuity inside `acp/seatLifecycle.mjs`.
 */
test.describe.serial('Legacy harness migration to ACP (#2856)', () => {
    const knownAcpAgents = Object.freeze([
        {id: 'opencode',   name: 'OpenCode',   version: '1.4.12'},
        {id: 'second-acp', name: 'Second ACP', version: '2.0.0'}
    ]);

    let tmpRoot, dataDir, agentsRoot, installRoot, workDir,
        installService, loginService, permissionService, seatStreamHub, wakeService,
        fakeAcpRegistry;

    /**
     * @summary Materializes an offline executable fake ACP agent wrapper for `InstallService`.
     * @param {String} id ACP agent identifier.
     * @param {String} version Semantic version string.
     * @returns {{binPath: String, versionDir: String}}
     */
    function installFakeAgentVersion(id, version) {
        const
            versionDir = path.join(installRoot, id, version),
            binPath    = path.join(versionDir, 'run-agent.mjs'),
            quotedNode = JSON.stringify(process.execPath),
            quotedFix  = JSON.stringify(AGENT_FIXTURE),
            script     = [
                `#!${process.execPath}`,
                `import {spawn} from 'node:child_process';`,
                `const child = spawn(${quotedNode}, [${quotedFix}, ...process.argv.slice(2)], {stdio: 'inherit'});`,
                `child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });`,
                `process.on('SIGTERM', () => child.kill('SIGTERM'));`,
                ''
            ].join('\n');

        fs.mkdirSync(versionDir, {recursive: true});
        fs.writeFileSync(binPath, script, {mode: 0o755});
        fs.writeFileSync(path.join(versionDir, 'install.json'), JSON.stringify({
            args            : [],
            checksumAgreed  : false,
            checksumProvided: false,
            cmdRelative     : 'run-agent.mjs',
            env             : {},
            id,
            installedAt     : '2026-12-28T00:00:00.000Z',
            method          : 'binary',
            schemaVersion   : 1,
            scriptsAllowed  : false,
            sha256          : null,
            skippedScripts  : [],
            source          : `https://example.test/${id}-${version}.tar.gz`,
            target          : null,
            version
        }, null, 2));

        return {binPath, versionDir}
    }

    /**
     * @summary Resets in-memory Fleet singletons to simulate a full daemon restart against disk.
     */
    function simulateFleetRestart() {
        FleetRegistryService.loadedDir = null;
        FleetRegistryService.agents.clear();
        FleetLifecycleService.processes.clear();
        installService.seatPins.clear()
    }

    /**
     * @summary Writes a legacy `registry.json` fixture directly to disk before first load.
     * @param {Object} entries Map of seat id -> stored registry record.
     */
    function writeRawRegistry(entries) {
        fs.writeFileSync(
            path.join(dataDir, 'registry.json'),
            JSON.stringify({version: 1, agents: entries}, null, 2),
            'utf8'
        )
    }

    test.beforeEach(() => {
        tmpRoot     = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-harness-migration-')));
        dataDir     = path.join(tmpRoot, 'fleet-data');
        agentsRoot  = path.join(tmpRoot, 'agents');
        installRoot = path.join(tmpRoot, 'acp-agents');
        workDir     = path.join(tmpRoot, 'workspace');

        fs.mkdirSync(dataDir,     {recursive: true});
        fs.mkdirSync(agentsRoot,  {recursive: true});
        fs.mkdirSync(installRoot, {recursive: true});
        fs.mkdirSync(workDir,     {recursive: true});

        fakeAcpRegistry = {
            getAgent  : id => knownAcpAgents.find(entry => entry.id === id) ?? null,
            listAgents: () => ({agents: knownAcpAgents.map(entry => ({...entry}))})
        };

        FleetRegistryService.dataDir        = dataDir;
        FleetRegistryService.agentsRoot     = agentsRoot;
        FleetRegistryService.loadedDir      = null;
        FleetRegistryService.acpRegistry    = fakeAcpRegistry;
        FleetRegistryService.agents.clear();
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
    });

    test.afterEach(async () => {
        await FleetLifecycleService.stopSelfOwningSeats();

        FleetLifecycleService.processes.clear();
        FleetLifecycleService.acpHostServices = null;
        FleetLifecycleService.seatStreamHub   = null;
        FleetLifecycleService.instanceRoot    = null;
        FleetLifecycleService.registry        = null;
        FleetRegistryService.acpRegistry    = null;
        FleetRegistryService.loadedDir      = null;
        FleetRegistryService.agents.clear();
        SeatOperatorRegistryService.dataDir = null;

        try { installService?.destroy() } catch {}
        try { loginService?.destroy() } catch {}
        try { permissionService?.destroy() } catch {}
        try { seatStreamHub?.destroy() } catch {}
        try { wakeService?.destroy() } catch {}

        try { fs.chmodSync(dataDir, 0o755) } catch {}
        fs.rmSync(tmpRoot, {force: true, recursive: true})
    });

    test('LEGACY_HARNESS_MIGRATIONS normalizes kimi-code, opencode, and opencode-desktop on load, persists new form, and survives restart', () => {
        expect(LEGACY_HARNESS_MIGRATIONS).toEqual({
            'kimi-code'       : {harnessType: 'acp', acpAgent: 'kimi-code', legacyHarnessType: 'kimi-code'},
            'opencode'        : {harnessType: 'acp', acpAgent: 'opencode',  legacyHarnessType: 'opencode'},
            'opencode-desktop': {harnessType: 'acp', acpAgent: 'opencode',  legacyHarnessType: 'opencode-desktop'}
        });

        writeRawRegistry({
            'neo-kimi-phoebe': {
                id            : 'neo-kimi-phoebe',
                name          : 'Phoebe',
                githubUsername: 'neo-kimi-phoebe',
                harnessType   : 'opencode',
                seatHome      : path.join(agentsRoot, 'neo-kimi-phoebe'),
                repos         : [{owner: 'neomjs', repo: 'neo', branch: 'dev'}],
                sessionId     : 'ses_legacy_cli_01',
                metadata      : {role: 'maintainer'}
            },
            'neo-kimi-iris': {
                id            : 'neo-kimi-iris',
                name          : 'Iris',
                githubUsername: 'neo-kimi-iris',
                harnessType   : 'opencode-desktop',
                seatHome      : path.join(agentsRoot, 'neo-kimi-iris'),
                repos         : [{owner: 'neomjs', repo: 'neo-agent-brain', branch: 'dev'}],
                metadata      : {role: 'maintainer'}
            },
            'neo-opus-ada': {
                id            : 'neo-opus-ada',
                name          : 'Ada',
                githubUsername: 'neo-opus-ada',
                harnessType   : 'claude-code',
                seatHome      : path.join(agentsRoot, 'neo-opus-ada')
            }
        });

        const phoebe = FleetRegistryService.getDefinition('neo-kimi-phoebe');
        const iris   = FleetRegistryService.getDefinition('neo-kimi-iris');
        const ada    = FleetRegistryService.getDefinition('neo-opus-ada');

        expect(phoebe).toMatchObject({
            id               : 'neo-kimi-phoebe',
            name             : 'Phoebe',
            githubUsername   : 'neo-kimi-phoebe',
            harnessType      : 'acp',
            acpAgent         : 'opencode',
            legacyHarnessType: 'opencode',
            sessionId        : 'ses_legacy_cli_01',
            metadata         : {role: 'maintainer'}
        });
        expect(iris).toMatchObject({
            id               : 'neo-kimi-iris',
            name             : 'Iris',
            githubUsername   : 'neo-kimi-iris',
            harnessType      : 'acp',
            acpAgent         : 'opencode',
            legacyHarnessType: 'opencode-desktop',
            metadata         : {role: 'maintainer'}
        });
        expect(ada.harnessType).toBe('claude-code');
        expect(ada.legacyHarnessType).toBeUndefined();

        // deriveAgentInstanceHome honors legacyHarnessType for ACP seats and defaults to harness/acp otherwise.
        expect(deriveAgentInstanceHome({
            instanceRoot     : agentsRoot,
            agentId          : 'neo-kimi-phoebe',
            harnessType      : phoebe.harnessType,
            legacyHarnessType: phoebe.legacyHarnessType
        })).toBe(path.join(agentsRoot, 'neo-kimi-phoebe', 'harness', 'opencode'));
        expect(deriveAgentInstanceHome({
            instanceRoot     : agentsRoot,
            agentId          : 'neo-kimi-iris',
            harnessType      : iris.harnessType,
            legacyHarnessType: iris.legacyHarnessType
        })).toBe(path.join(agentsRoot, 'neo-kimi-iris', 'harness', 'opencode-desktop'));
        expect(deriveAgentInstanceHome({
            instanceRoot: agentsRoot,
            agentId     : 'neo-fresh',
            harnessType : 'acp'
        })).toBe(path.join(agentsRoot, 'neo-fresh', 'harness', 'acp'));

        // Persisted back onto registry.json in the new form on load.
        const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'registry.json'), 'utf8'));
        expect(onDisk.agents['neo-kimi-phoebe'].harnessType).toBe('acp');
        expect(onDisk.agents['neo-kimi-phoebe'].acpAgent).toBe('opencode');
        expect(onDisk.agents['neo-kimi-phoebe'].legacyHarnessType).toBe('opencode');
        expect(onDisk.agents['neo-kimi-phoebe'].sessionId).toBe('ses_legacy_cli_01');
        expect(onDisk.agents['neo-kimi-iris'].harnessType).toBe('acp');
        expect(onDisk.agents['neo-kimi-iris'].acpAgent).toBe('opencode');
        expect(onDisk.agents['neo-kimi-iris'].legacyHarnessType).toBe('opencode-desktop');

        // A second read after simulated restart keeps legacyHarnessType intact (never re-points to harness/acp).
        simulateFleetRestart();
        const phoebeAfterRestart = FleetRegistryService.getDefinition('neo-kimi-phoebe');
        const irisAfterRestart   = FleetRegistryService.getDefinition('neo-kimi-iris');

        expect(phoebeAfterRestart).toMatchObject({
            harnessType      : 'acp',
            acpAgent         : 'opencode',
            legacyHarnessType: 'opencode',
            sessionId        : 'ses_legacy_cli_01'
        });
        expect(irisAfterRestart).toMatchObject({
            harnessType      : 'acp',
            acpAgent         : 'opencode',
            legacyHarnessType: 'opencode-desktop'
        });
    });

    test('read-only dataDir still returns normalized legacy definitions without throwing', () => {
        writeRawRegistry({
            'neo-readonly-seat': {
                id            : 'neo-readonly-seat',
                name          : 'ReadOnly',
                githubUsername: 'neo-readonly-seat',
                harnessType   : 'opencode-desktop',
                seatHome      : path.join(agentsRoot, 'neo-readonly-seat')
            }
        });

        fs.chmodSync(dataDir, 0o555);
        try {
            const seat = FleetRegistryService.getDefinition('neo-readonly-seat');
            expect(seat).toMatchObject({
                harnessType      : 'acp',
                acpAgent         : 'opencode',
                legacyHarnessType: 'opencode-desktop'
            });
        } finally {
            fs.chmodSync(dataDir, 0o755);
        }
    });

    test('updateAgent, setSessionId, and same-agent configureAgent preserve legacyHarnessType; switching agent or harness clears it', () => {
        writeRawRegistry({
            'neo-migrated': {
                id            : 'neo-migrated',
                name          : 'Migrated',
                githubUsername: 'neo-migrated',
                harnessType   : 'opencode',
                seatHome      : path.join(agentsRoot, 'neo-migrated')
            }
        });

        expect(FleetRegistryService.getDefinition('neo-migrated').legacyHarnessType).toBe('opencode');

        FleetRegistryService.updateAgent('neo-migrated', {metadata: {role: 'maintainer'}});
        expect(FleetRegistryService.getDefinition('neo-migrated').legacyHarnessType).toBe('opencode');

        FleetRegistryService.setSessionId('neo-migrated', 'ses_next_02', {expectedAcpAgent: 'opencode'});
        expect(FleetRegistryService.getDefinition('neo-migrated')).toMatchObject({
            legacyHarnessType: 'opencode',
            sessionId        : 'ses_next_02'
        });

        // Reconfiguring the same acpAgent preserves legacyHarnessType.
        FleetRegistryService.configureAgent({
            id         : 'neo-migrated',
            harnessType: 'acp',
            acpAgent   : 'opencode',
            acpVersion : '1.4.12'
        });
        expect(FleetRegistryService.getDefinition('neo-migrated')).toMatchObject({
            acpAgent         : 'opencode',
            acpVersion       : '1.4.12',
            legacyHarnessType: 'opencode'
        });

        // Switching to a different ACP agent drops legacyHarnessType so the new agent does not inherit OpenCode's home.
        FleetRegistryService.configureAgent({
            id         : 'neo-migrated',
            harnessType: 'acp',
            acpAgent   : 'second-acp'
        });
        expect(FleetRegistryService.getDefinition('neo-migrated').legacyHarnessType).toBeUndefined();
    });

    test('acp/seatLifecycle preserves <seatRoot>/harness/<legacyHarnessType>, wires XDG env, and seeds sessionId from legacy wake-envelope.json', async () => {
        installFakeAgentVersion('opencode', '1.4.12');

        const
            cliSeatRoot      = path.join(agentsRoot, 'neo-migrated-cli'),
            cliLegacyHome    = path.join(cliSeatRoot, 'harness', 'opencode'),
            deskSeatRoot     = path.join(agentsRoot, 'neo-migrated-desk'),
            deskLegacyHome   = path.join(deskSeatRoot, 'harness', 'opencode-desktop'),
            freshSeatRoot    = path.join(agentsRoot, 'neo-fresh-acp'),
            freshDefaultHome = path.join(freshSeatRoot, 'harness', 'acp');

        // Seed prior OpenCode auth + wake-envelope.json in the legacy CLI seat home, plus the matching
        // fake-agent session file in workDir so `session/load` replays the pre-migration conversation.
        fs.mkdirSync(path.join(cliLegacyHome, 'opencode'), {recursive: true});
        fs.writeFileSync(path.join(cliLegacyHome, 'opencode', 'auth.json'), JSON.stringify({token: 'kept'}), 'utf8');
        fs.writeFileSync(
            path.join(cliLegacyHome, 'opencode', 'wake-envelope.json'),
            JSON.stringify({sessionId: 'ses_from_legacy_envelope', pid: 99999}),
            'utf8'
        );
        fs.writeFileSync(
            path.join(workDir, 'ses_from_legacy_envelope.session.json'),
            JSON.stringify({mcpServers: [], said: [], word: 'kept-across-migration'}),
            'utf8'
        );

        // Seed prior desktop seat home with no wake-envelope.json.
        fs.mkdirSync(deskLegacyHome, {recursive: true});

        writeRawRegistry({
            'neo-migrated-cli': {
                id            : 'neo-migrated-cli',
                name          : 'Migrated CLI',
                githubUsername: 'neo-migrated-cli',
                harnessType   : 'opencode',
                seatHome      : cliSeatRoot
            },
            'neo-migrated-desk': {
                id            : 'neo-migrated-desk',
                name          : 'Migrated Desktop',
                githubUsername: 'neo-migrated-desk',
                harnessType   : 'opencode-desktop',
                seatHome      : deskSeatRoot
            }
        });

        FleetRegistryService.defineAgent({
            id            : 'neo-fresh-acp',
            name          : 'Fresh ACP',
            githubUsername: 'neo-fresh-acp',
            harnessType   : 'acp',
            acpAgent      : 'opencode',
            credential    : 'ghp_test_token_1234567890',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: 'owner:github-primary:1001'});

        for (const id of ['neo-migrated-cli', 'neo-migrated-desk']) {
            FleetRegistryService.storeCredential(id, 'ghp_test_token_1234567890');
        }

        const cliProc   = await FleetLifecycleService.start('neo-migrated-cli', {cwd: workDir});
        const deskProc  = await FleetLifecycleService.start('neo-migrated-desk', {cwd: workDir});
        const freshProc = await FleetLifecycleService.start('neo-fresh-acp', {cwd: workDir});

        const cliSeat   = FleetLifecycleService.getSeat('neo-migrated-cli');
        const deskSeat  = FleetLifecycleService.getSeat('neo-migrated-desk');
        const freshSeat = FleetLifecycleService.getSeat('neo-fresh-acp');

        expect(cliProc.instanceHome).toBe(cliLegacyHome);
        expect(cliSeat.env).toMatchObject({
            XDG_CONFIG_HOME: cliLegacyHome,
            XDG_DATA_HOME  : cliLegacyHome,
            XDG_CACHE_HOME : path.join(cliLegacyHome, 'cache'),
            XDG_STATE_HOME : path.join(cliLegacyHome, 'state')
        });
        expect(cliSeat.sessionId).toBe('ses_from_legacy_envelope');
        // Persisted onto registry.json after start so subsequent restarts resume natively from registry.json.
        expect(FleetRegistryService.getDefinition('neo-migrated-cli').sessionId).toBe('ses_from_legacy_envelope');

        // Verify the spawned child process actually replayed the pre-migration session and received XDG_* env.
        const chunks   = [];
        const onUpdate = ({replay, update}) => {
            if (!replay && update?.sessionUpdate === 'agent_message_chunk') {
                chunks.push(update.content.text);
            }
        };
        cliSeat.on('update', onUpdate);
        await cliSeat.prompt('recall');
        expect(chunks.join('')).toBe('kept-across-migration');
        chunks.length = 0;
        await cliSeat.prompt('env');
        cliSeat.un('update', onUpdate);
        const childEnv = JSON.parse(chunks.join(''));
        expect(childEnv).toMatchObject({
            XDG_CONFIG_HOME: cliLegacyHome,
            XDG_DATA_HOME  : cliLegacyHome,
            XDG_CACHE_HOME : path.join(cliLegacyHome, 'cache'),
            XDG_STATE_HOME : path.join(cliLegacyHome, 'state')
        });

        expect(deskProc.instanceHome).toBe(deskLegacyHome);
        expect(deskSeat.env).toMatchObject({
            XDG_CONFIG_HOME: deskLegacyHome,
            XDG_DATA_HOME  : deskLegacyHome,
            XDG_CACHE_HOME : path.join(deskLegacyHome, 'cache'),
            XDG_STATE_HOME : path.join(deskLegacyHome, 'state')
        });

        expect(freshProc.instanceHome).toBe(freshDefaultHome);
        expect(freshSeat.env).toMatchObject({
            XDG_CONFIG_HOME: freshDefaultHome,
            XDG_DATA_HOME  : freshDefaultHome,
            XDG_CACHE_HOME : path.join(freshDefaultHome, 'cache'),
            XDG_STATE_HOME : path.join(freshDefaultHome, 'state')
        });

        await FleetLifecycleService.stop('neo-migrated-cli', {forceTimeoutMs: 500});
        await FleetLifecycleService.stop('neo-migrated-desk', {forceTimeoutMs: 500});
        await FleetLifecycleService.stop('neo-fresh-acp', {forceTimeoutMs: 500});
    });

    test('live legacy opencode-desktop lease blocks Start, moveSeatHomes, and renameSeat until cleared', async () => {
        installFakeAgentVersion('opencode', '1.4.12');

        const
            seatId       = 'neo-legacy-desk-live',
            seatRoot     = path.join(agentsRoot, seatId),
            legacyHome   = path.join(seatRoot, 'harness', 'opencode-desktop'),
            leasePath    = path.join(legacyHome, SEAT_LEASE_FILE),
            movedRoot    = path.join(tmpRoot, 'agents-moved'),
            liveEvidence = `its lease names live pid ${process.pid}`;

        fs.mkdirSync(legacyHome, {recursive: true});
        fs.writeFileSync(leasePath, JSON.stringify({
            version     : 1,
            agentId     : seatId,
            harnessType : 'opencode-desktop',
            pid         : process.pid,
            pidStartedAt: 'Tue Dec 29 10:00:00 2026',
            startedAt   : '2026-12-29T10:00:00.000Z',
            cwd         : workDir
        }, null, 2), 'utf8');

        writeRawRegistry({
            [seatId]: {
                id            : seatId,
                name          : 'Legacy Desktop Live',
                githubUsername: seatId,
                harnessType   : 'opencode-desktop',
                seatHome      : seatRoot
            }
        });
        FleetRegistryService.storeCredential(seatId, 'ghp_test_token_1234567890');
        SeatOperatorRegistryService.claim({principal: 'owner:github-primary:1001', seatId});

        const migrated = FleetRegistryService.getAgent(seatId);
        expect(migrated).toMatchObject({
            harnessType      : 'acp',
            acpAgent         : 'opencode',
            legacyHarnessType: 'opencode-desktop'
        });

        // leaseEvidence detects the living legacy opencode-desktop lease in harness/opencode-desktop.
        expect(await leaseEvidence({agent: migrated, source: agentsRoot})).toBe(liveEvidence);

        // Start, moveSeatHomes, and renameSeat all refuse with the live-pid sentence while the app runs;
        // Start also names the exact lease file path so an operator after a reboot knows which file to inspect.
        await expect(FleetLifecycleService.start(seatId, {cwd: workDir})).rejects.toThrow(liveEvidence);
        await expect(FleetLifecycleService.start(seatId, {cwd: workDir})).rejects.toThrow(leasePath);

        const refusedMove = await moveSeatHomes({registry: FleetRegistryService, from: agentsRoot, to: movedRoot});
        expect(refusedMove.state).toBe('refused');
        expect(refusedMove.reason).toContain(liveEvidence);

        const refusedRename = await renameSeat({registry: FleetRegistryService, id: seatId, to: 'neo-legacy-desk-renamed'});
        expect(refusedRename.state).toBe('refused');
        expect(refusedRename.reason).toContain(liveEvidence);

        // Once the legacy lease clears, leaseEvidence returns null and Start, move, and rename succeed.
        fs.rmSync(leasePath);
        expect(await leaseEvidence({agent: migrated, source: agentsRoot})).toBeNull();

        const started = await FleetLifecycleService.start(seatId, {cwd: workDir});
        expect(started.running).toBe(true);
        expect(started.instanceHome).toBe(legacyHome);
        await FleetLifecycleService.stop(seatId, {forceTimeoutMs: 500});

        const moved = await moveSeatHomes({registry: FleetRegistryService, from: agentsRoot, to: movedRoot});
        expect(moved.state).toBe('moved');

        const renamed = await renameSeat({registry: FleetRegistryService, id: seatId, to: 'neo-legacy-desk-renamed'});
        expect(renamed.state).toBe('renamed');
        expect(FleetRegistryService.getDefinition('neo-legacy-desk-renamed')).toMatchObject({
            harnessType      : 'acp',
            acpAgent         : 'opencode',
            legacyHarnessType: 'opencode-desktop'
        });
    });

    test('defineAgent rejects caller-supplied legacyHarnessType so new seats cannot target another harness home', () => {
        expect(() => FleetRegistryService.defineAgent({
            id               : 'neo-forged-legacy',
            name             : 'Forged',
            githubUsername   : 'neo-forged-legacy',
            harnessType      : 'acp',
            acpAgent         : 'opencode',
            legacyHarnessType: 'claude-desktop',
            credential       : 'ghp_test_token_1234567890',
            launchOwner      : 'fleet'
        }, {ownerPrincipal: 'owner:github-primary:1001'})).toThrow(/legacyHarnessType/);

        expect(FleetRegistryService.getDefinition('neo-forged-legacy')).toBeNull();
    });
});
