import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpSeatLifecycleTest'}
});

import {test, expect}                                from '@playwright/test';
import crypto                                        from 'node:crypto';
import fs                                            from 'node:fs';
import os                                            from 'node:os';
import path                                          from 'node:path';
import {fileURLToPath}                               from 'node:url';
import Neo                                           from 'neo.mjs/src/Neo.mjs';
import * as core                                     from 'neo.mjs/src/core/_export.mjs';
import {HARNESS_TYPES, isSelfOwningHarness}          from '../../../../../../../src/fleet/contract/harnessTypes.mjs';
import {armFleetSeatWake}                            from '../../../../../../../ai/services/fleet/armFleetSeatWake.mjs';
import {startAgentProvisioned}                       from '../../../../../../../ai/services/fleet/startAgentProvisioned.mjs';
import {startFleetBridgeServer}                      from '../../../../../../../ai/services/fleet/fleetBridgeServer.mjs';
import FleetControlBridge                            from '../../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import FleetLifecycleService                         from '../../../../../../../ai/services/fleet/FleetLifecycleService.mjs';
import FleetRegistryService                          from '../../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import SeatOperatorRegistryService                   from '../../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import InstallService                                from '../../../../../../../ai/services/fleet/acp/InstallService.mjs';
import LoginService                                  from '../../../../../../../ai/services/fleet/acp/LoginService.mjs';
import OptionService                                 from '../../../../../../../ai/services/fleet/acp/OptionService.mjs';
import PermissionService                             from '../../../../../../../ai/services/fleet/acp/PermissionService.mjs';
import PromptService                                 from '../../../../../../../ai/services/fleet/acp/PromptService.mjs';
import SeatStreamHub                                 from '../../../../../../../ai/services/fleet/acp/SeatStreamHub.mjs';
import WakeService, {createManifestAcpRouteResolver} from '../../../../../../../ai/services/fleet/acp/WakeService.mjs';
import {
    collectPinnedAcpVersions,
    pruneUnusedAcpAgentVersions,
    uninstallAcpAgentVersion
}                                                      from '../../../../../../../ai/services/fleet/acp/seatLifecycle.mjs';
import {dispatchLocalWake}                         from '../../../../../../../ai/daemons/wake/localWakeAdapters.mjs';
import {loadWakeReceiverManifest, signWakePayload} from '../../../../../../../ai/daemons/wake/receiver.mjs';
import {createFleetWireRequest}                    from '../../../../../../../src/fleet/contract/wire.mjs';

const
    AGENT_FIXTURE   = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url)),
    OPTIONS_FIXTURE = fileURLToPath(new URL('../fixtures/acpOptionsAgent.mjs', import.meta.url));

/**
 * @summary End-to-end offline lifecycle, registry validation, host-service wiring, version-pin
 * retention across restarts, and signed wake routing for self-owning (`ownsProcess: true`) ACP seats.
 */
test.describe.serial('ACP registry seat lifecycle in Fleet', () => {
    const
        operatorPrincipal = 'owner:github-primary:1001',
        knownAcpAgents    = Object.freeze([
            {id: 'fake-acp',   name: 'Fake ACP Agent',   version: '1.0.0'},
            {id: 'second-acp', name: 'Second ACP Agent', version: '2.0.0'}
        ]);

    let tmpRoot, dataDir, agentsRoot, installRoot, workDir,
        installService, loginService, optionService, permissionService, promptService, seatStreamHub, wakeService,
        fakeAcpRegistry, servers;

    const
        alive = pid => {
            try {
                return process.kill(pid, 0)
            } catch {
                return false
            }
        },
        until = (predicate, timeout = 5000) => expect.poll(predicate, {timeout}).toBeTruthy();

    /**
     * Materializes an isolated `<installRoot>/<id>/<version>/` folder running the real fake ACP
     * agent fixture via an executable wrapper script so `InstallService.resolveInstalled` works
     * completely offline without network access.
     */
    function installFakeAgentVersion(id, version, extraFlags = [], fixture = AGENT_FIXTURE) {
        const
            versionDir = path.join(installRoot, id, version),
            binPath    = path.join(versionDir, 'run-agent.mjs'),
            quotedNode = JSON.stringify(process.execPath),
            quotedFix  = JSON.stringify(fixture),
            quotedArgs = JSON.stringify(extraFlags),
            script     = [
                `#!${process.execPath}`,
                `import {spawn} from 'node:child_process';`,
                `const child = spawn(${quotedNode}, [${quotedFix}, ...${quotedArgs}, ...process.argv.slice(2)], {stdio: 'inherit'});`,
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

    function simulateFleetRestart() {
        FleetRegistryService.loadedDir = null;
        FleetRegistryService.agents.clear();
        FleetLifecycleService.processes.clear();
        installService.seatPins.clear()
    }

    test.beforeEach(() => {
        tmpRoot     = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-seat-lifecycle-')));
        dataDir     = path.join(tmpRoot, 'fleet-data');
        agentsRoot  = path.join(tmpRoot, 'agents');
        installRoot = path.join(tmpRoot, 'acp-agents');
        workDir     = path.join(tmpRoot, 'workspace');
        servers     = [];

        fs.mkdirSync(dataDir,     {recursive: true});
        fs.mkdirSync(agentsRoot,  {recursive: true});
        fs.mkdirSync(installRoot, {recursive: true});
        fs.mkdirSync(workDir,     {recursive: true});

        fakeAcpRegistry = {
            getAgent  : id => knownAcpAgents.find(entry => entry.id === id) ?? null,
            listAgents: () => ({agents: knownAcpAgents.map(entry => ({...entry}))})
        };

        FleetRegistryService.dataDir     = dataDir;
        FleetRegistryService.agentsRoot  = agentsRoot;
        FleetRegistryService.loadedDir   = null;
        FleetRegistryService.acpRegistry = fakeAcpRegistry;
        FleetRegistryService.agents.clear();

        SeatOperatorRegistryService.dataDir = dataDir;

        installService    = Neo.create(InstallService.constructor,    {singleton: false, installRoot, registryService: fakeAcpRegistry});
        loginService      = Neo.create(LoginService.constructor,      {singleton: false, registry: FleetRegistryService});
        optionService     = Neo.create(OptionService.constructor,     {singleton: false, registry: FleetRegistryService});
        permissionService = Neo.create(PermissionService.constructor, {singleton: false, dataDir, registry: FleetRegistryService});
        promptService     = Neo.create(PromptService.constructor,     {singleton: false, registry: FleetRegistryService});
        seatStreamHub     = Neo.create(SeatStreamHub,                 {agentsRoot});
        wakeService       = Neo.create(WakeService.constructor,       {singleton: false});

        FleetLifecycleService.processes.clear();
        FleetLifecycleService.registry        = FleetRegistryService;
        FleetLifecycleService.instanceRoot    = agentsRoot;
        FleetLifecycleService.seatStreamHub   = seatStreamHub;
        FleetLifecycleService.acpHostServices = {
            installService,
            loginService,
            optionService,
            permissionService,
            promptService,
            registryService: fakeAcpRegistry,
            seatStreamHub,
            wakeService
        }
    });

    test.afterEach(async () => {
        await FleetLifecycleService.stopSelfOwningSeats();

        for (const server of servers) {
            await new Promise(resolve => server.close(resolve))
        }

        FleetLifecycleService.processes.clear();
        FleetLifecycleService.acpHostServices = null;
        FleetLifecycleService.seatStreamHub   = null;
        FleetLifecycleService.instanceRoot    = null;
        FleetLifecycleService.registry        = null;

        FleetRegistryService.acpRegistry = null;
        FleetRegistryService.loadedDir   = null;
        FleetRegistryService.agents.clear();
        FleetRegistryService.dataDir     = null;
        FleetRegistryService.agentsRoot  = null;
        SeatOperatorRegistryService.dataDir = null;

        FleetControlBridge.loginService  = null;
        FleetControlBridge.optionService = null;
        FleetControlBridge.promptService = null;
        FleetControlBridge.registry      = null;
        FleetControlBridge.planeFleet    = null;

        seatStreamHub.destroy();
        loginService.destroy();
        optionService.destroy();
        permissionService.destroy();
        promptService.destroy();
        wakeService.destroy();
        installService.destroy();

        fs.rmSync(tmpRoot, {force: true, recursive: true})
    });

    test('define, start, prompt, stop, and restart preserves sessionId and conversation memory across a Fleet restart', async () => {
        installFakeAgentVersion('fake-acp', '1.0.0');

        const acpEntry = HARNESS_TYPES.find(entry => entry.type === 'acp');

        expect(acpEntry).toMatchObject({label: 'ACP Agent', ownsProcess: true, runsAs: 'cli', tenantMcpTarget: true});
        expect(isSelfOwningHarness('acp')).toBe(true);
        expect(isSelfOwningHarness('codex')).toBe(false);

        const defined = FleetRegistryService.defineAgent({
            acpAgent      : 'fake-acp',
            acpVersion    : '1.0.0',
            credential    : 'ghp_acp_seat_pat',
            githubUsername: 'neo-acp-one',
            harnessType   : 'acp',
            id            : 'neo-acp-one',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});

        expect(defined).toMatchObject({
            acpAgent   : 'fake-acp',
            acpVersion : '1.0.0',
            harnessType: 'acp',
            id         : 'neo-acp-one'
        });

        // First start: resolves installed version, wires the host services, persists sessionId.
        const firstStatus = await FleetLifecycleService.start('neo-acp-one', {cwd: workDir});
        const firstSeat   = FleetLifecycleService.getSeat('neo-acp-one');
        const firstPid    = firstStatus.pid;

        expect(firstStatus).toMatchObject({
            authRequired : false,
            binaryVersion: '1.0.0',
            id           : 'neo-acp-one',
            instanceHome : path.join(agentsRoot, 'neo-acp-one', 'harness', 'acp'),
            running      : true,
            state        : 'running'
        });
        expect(firstPid).toBeGreaterThan(0);
        expect(alive(firstPid)).toBe(true);

        // Verify the host services are attached and sessionId was persisted via observeConfig.
        expect(wakeService.getSeat('neo-acp-one')).toBe(firstSeat);
        expect(seatStreamHub.getStats().attachedSeats).toBe(1);
        expect(loginService.getLoginState({agentId: 'neo-acp-one'}, {ownerPrincipal: operatorPrincipal}).ok).toBe(true);
        expect(optionService.getOptionState({agentId: 'neo-acp-one'}, {ownerPrincipal: operatorPrincipal}).ok).toBe(true);
        expect(installService.isVersionInUse('fake-acp', '1.0.0')).toBe(true);
        expect(FleetRegistryService.getAgent('neo-acp-one').sessionId).toBe('session-1');

        // Verify PermissionService handles permission requests on the live seat (confirming allow_once).
        const permReply = new Promise(resolve => {
            permissionService.on('requestOpen', ({request}) => {
                const yes = request.options.find(option => option.optionId === 'yes');
                resolve(permissionService.answerPermission(
                    {confirmed: true, optionId: yes.optionId, requestId: request.requestId},
                    {ownerPrincipal: operatorPrincipal}
                ))
            })
        });
        const askedChunks = [];
        firstSeat.on('update', ({replay, update}) => {
            if (!replay && update?.sessionUpdate === 'agent_message_chunk') {
                askedChunks.push(update.content.text)
            }
        });
        await firstSeat.prompt('ask');
        expect((await permReply).status).toBe('answered');
        expect(askedChunks.join('')).toBe('yes');

        // Store a word in the agent's session conversation.
        expect(await firstSeat.prompt('remember lighthouse')).toEqual({stopReason: 'end_turn'});

        // Stop cleanly: OS process gone and the host services released.
        const stopped = await FleetLifecycleService.stop('neo-acp-one');

        expect(stopped).toMatchObject({cleanupUnresolved: false, id: 'neo-acp-one', state: 'stopped', success: true});
        expect(FleetLifecycleService.status('neo-acp-one')).toMatchObject({pid: null, running: false, state: 'stopped'});
        expect(alive(firstPid)).toBe(false);
        expect(wakeService.getSeat('neo-acp-one')).toBeNull();
        expect(seatStreamHub.getStats().attachedSeats).toBe(0);
        expect(loginService.getLoginState({agentId: 'neo-acp-one'}, {ownerPrincipal: operatorPrincipal}).status).toBe('unavailable');
        expect(optionService.getOptionState({agentId: 'neo-acp-one'}, {ownerPrincipal: operatorPrincipal}).status).toBe('unavailable');
        expect(installService.isVersionInUse('fake-acp', '1.0.0')).toBe(false);

        // Simulate a Fleet restart: reload definitions strictly from disk.
        simulateFleetRestart();
        expect(FleetRegistryService.getAgent('neo-acp-one')).toMatchObject({
            acpAgent  : 'fake-acp',
            acpVersion: '1.0.0',
            sessionId : 'session-1'
        });

        // Second start: continues the saved sessionId and remembers the word from before.
        const secondStatus = await FleetLifecycleService.start('neo-acp-one', {cwd: workDir});
        const secondSeat   = FleetLifecycleService.getSeat('neo-acp-one');
        const recalled     = [];

        expect(secondStatus).toMatchObject({running: true, state: 'running'});
        expect(secondSeat.sessionId).toBe('session-1');

        secondSeat.on('update', ({replay, update}) => {
            if (!replay && update?.sessionUpdate === 'agent_message_chunk') {
                recalled.push(update.content.text)
            }
        });

        expect(await secondSeat.prompt('recall')).toEqual({stopReason: 'end_turn'});
        expect(recalled.join('')).toBe('lighthouse')
    });

    test('reactive state mapping covers login authRequired, unexpected crash -> failed, and generation-safe replacement', async () => {
        installFakeAgentVersion('fake-acp', '1.0.0', ['--login']);

        FleetRegistryService.defineAgent({
            acpAgent      : 'fake-acp',
            acpVersion    : '1.0.0',
            credential    : 'ghp_acp_login_pat',
            githubUsername: 'neo-acp-login',
            harnessType   : 'acp',
            id            : 'neo-acp-login',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});

        const status = await FleetLifecycleService.start('neo-acp-login', {cwd: workDir});
        const seat   = FleetLifecycleService.getSeat('neo-acp-login');

        expect(status).toMatchObject({authRequired: true, running: true, state: 'running'});

        // Complete login and open the session -> authRequired flips reactively to false.
        fs.writeFileSync(path.join(workDir, 'login'), '');
        expect(await seat.openSession()).toBe('idle');
        expect(FleetLifecycleService.status('neo-acp-login')).toMatchObject({
            authRequired: false,
            running     : true,
            state       : 'running'
        });
        expect(FleetRegistryService.getAgent('neo-acp-login').sessionId).toBe('session-1');

        // Unexpected crash transitions status to failed with failureReason and releases host services.
        const crashedPid = seat.child.pid;
        process.kill(crashedPid, 'SIGKILL');

        await until(() => FleetLifecycleService.status('neo-acp-login').state === 'failed');

        const failedStatus = FleetLifecycleService.status('neo-acp-login');
        expect(failedStatus).toMatchObject({authRequired: null, pid: null, running: false, state: 'failed'});
        expect(failedStatus.failureReason).toContain('SIGKILL');
        expect(wakeService.getSeat('neo-acp-login')).toBeNull();
        expect(promptService.getSeat('neo-acp-login')).toBeNull();
        expect(seatStreamHub.getStats().attachedSeats).toBe(0);
        expect(installService.isVersionInUse('fake-acp', '1.0.0')).toBe(false);

        // Restarting after failure creates a fresh generation; calling the prior record's cleanup must
        // never detach, unregister, or unpin the active successor generation.
        const priorRecord = FleetLifecycleService.processes.get('neo-acp-login');
        const restarted   = await FleetLifecycleService.start('neo-acp-login', {cwd: workDir});
        const nextSeat    = FleetLifecycleService.getSeat('neo-acp-login');

        expect(restarted).toMatchObject({running: true, state: 'running'});
        priorRecord.cleanupAcpSeat?.({destroySeat: true});

        expect(wakeService.getSeat('neo-acp-login')).toBe(nextSeat);
        expect(promptService.getSeat('neo-acp-login')).toBe(nextSeat);
        expect(seatStreamHub.getStats().attachedSeats).toBe(1);
        expect(loginService.getLoginState({agentId: 'neo-acp-login'}, {ownerPrincipal: operatorPrincipal}).ok).toBe(true);
        expect(installService.isVersionInUse('fake-acp', '1.0.0')).toBe(true)
    });

    test('the local server signs a seat in and sets its option for whoever holds its bearer, while the agent runs here', async () => {
        installFakeAgentVersion('fake-acp',   '1.0.0', ['--login-mode', 'agent']);
        installFakeAgentVersion('second-acp', '2.0.0', [], OPTIONS_FIXTURE);

        // As in the packaged app: no principal is stamped, so nobody operates these seats
        for (const [id, acpAgent] of [['neo-acp-login', 'fake-acp'], ['neo-acp-options', 'second-acp']]) {
            FleetRegistryService.defineAgent({acpAgent, credential: `ghp_${id}`, githubUsername: id, harnessType: 'acp', id, launchOwner: 'fleet'});
            await FleetLifecycleService.start(id, {cwd: workDir})
        }

        Object.assign(FleetControlBridge, {loginService, optionService, promptService, registry: FleetRegistryService});

        const
            bearerToken = crypto.randomBytes(32).toString('base64url'),
            changes     = [],
            server      = await startFleetBridgeServer({
                bearerToken,
                port         : 0,
                runInContext : (context, fn) => fn(),
                runsHere     : seatId => Boolean(FleetLifecycleService.getSeat(seatId)?.child),
                viewerContext: {agentIdentityNodeId: '@clio-test', userId: 'clio-test'}
            }),
            send        = async (method, params) => (await (await fetch(`http://127.0.0.1:${server.address().port}/fleet`, {
                body   : JSON.stringify(createFleetWireRequest(method, params)),
                headers: {Authorization: `Bearer ${bearerToken}`, 'Content-Type': 'application/json'},
                method : 'POST'
            })).json()).result,
            option      = {agentId: 'neo-acp-options', optionId: 'mode', value: 'plan'};

        servers.push(server);
        optionService.on('optionChange', change => changes.push(change));

        expect(await send('startSeatLogin', {agentId: 'neo-acp-login', methodId: 'oauth'})).toMatchObject({ok: true, seatState: 'idle', status: 'authenticated'});
        expect(await send('promptSeat', {agentId: 'neo-acp-login', text: 'say hello'})).toMatchObject({ok: true, status: 'started'});
        expect(await send('setSeatOption', option)).toMatchObject({ok: true, status: 'applied', value: 'plan'});
        expect(changes).toMatchObject([{actor: 'local:@clio-test', agentId: 'neo-acp-options', value: 'plan'}]);

        await FleetLifecycleService.stop('neo-acp-options');

        expect(await send('setSeatOption', option)).toMatchObject({ok: false, reason: 'not-running-here'});
        expect(await send('promptSeat', {agentId: 'neo-acp-options', text: 'say nope'})).toMatchObject({ok: false, reason: 'not-running-here'})
    });

    test('what a person chose for a seat survives a Fleet restart, and a mode without oversight waits for a yes without holding the start', async () => {
        installFakeAgentVersion('second-acp', '2.0.0', ['--with-oversight'], OPTIONS_FIXTURE);

        const
            admission = {ownerPrincipal: operatorPrincipal},
            ids       = ['neo-acp-one', 'neo-acp-two'],
            choose    = (agentId, optionId, value, extra = {}) => optionService.setSeatOption({agentId, optionId, value, ...extra}, admission),
            chosen    = agentId => Object.fromEntries(FleetLifecycleService.getSeat(agentId).configOptions
                .filter(({id}) => ['mode', 'model'].includes(id)).map(({currentValue, id}) => [id, currentValue])),
            startAll  = async () => {
                for (const id of ids) await FleetLifecycleService.start(id, {cwd: workDir})
            },
            restart   = async () => {
                await FleetLifecycleService.stopSelfOwningSeats();
                simulateFleetRestart();
                await startAll()
            };

        ids.forEach(id => FleetRegistryService.defineAgent(
            {acpAgent: 'second-acp', credential: `ghp_${id}`, githubUsername: id, harnessType: 'acp', id, launchOwner: 'fleet'}, admission
        ));
        await startAll();

        expect((await choose(ids[0], 'model', 'opencode/deepseek-v4.1-flash-free')).status).toBe('applied');
        expect((await choose(ids[0], 'mode',  'plan')).status).toBe('applied');
        expect((await choose(ids[1], 'model', 'opencode/flint-v1.1-free')).status).toBe('applied');

        await restart();

        expect(ids.map(chosen)).toEqual([
            {mode: 'plan',  model: 'opencode/deepseek-v4.1-flash-free'},
            {mode: 'build', model: 'opencode/flint-v1.1-free'}
        ]);

        // Unconfirmed oversight mode returns confirmation-required with `asked`, never blocking on PermissionService
        expect(await choose(ids[0], 'mode', 'yolo')).toMatchObject({
            asked               : {kind: 'config_option'},
            ok                  : false,
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : ids[0],
            status              : 'confirmation-required'
        });
        expect((await choose(ids[0], 'mode', 'yolo', {confirmed: true})).status).toBe('applied');

        // Nobody is there to answer now. A start that asked would wait until its time is up
        await restart();

        expect(chosen(ids[0])).toEqual({mode: 'build', model: 'opencode/deepseek-v4.1-flash-free'});
        expect(permissionService.listPermissionRequests({}, admission).count).toBe(0);
        expect(optionService.getOptionState({agentId: ids[0]}, admission).optionState.pendingConfirmations)
            .toMatchObject([{currentValue: 'build', desiredValue: 'yolo', optionId: 'mode'}]);

        expect((await choose(ids[0], 'mode', 'yolo')).status).toBe('confirmation-required');
        expect((await choose(ids[0], 'mode', 'yolo', {confirmed: true})).status).toBe('applied');
        expect(optionService.getOptionState({agentId: ids[0]}, admission).optionState.pendingConfirmations).toEqual([])
    });

    test('unknown or missing acpAgent is refused listing known agent IDs and stores nothing; plane-mode preserves acpAgent/acpVersion', async () => {
        expect(() => FleetRegistryService.defineAgent({
            acpAgent      : 'no-such-agent',
            credential    : 'ghp_unused',
            githubUsername: 'neo-acp-bad',
            harnessType   : 'acp',
            id            : 'neo-acp-bad'
        }, {ownerPrincipal: operatorPrincipal})).toThrow(/unknown acpAgent 'no-such-agent'.*fake-acp.*second-acp/);

        expect(() => FleetRegistryService.defineAgent({
            credential    : 'ghp_unused',
            githubUsername: 'neo-acp-missing',
            harnessType   : 'acp',
            id            : 'neo-acp-missing'
        }, {ownerPrincipal: operatorPrincipal})).toThrow(/unknown acpAgent ''.*fake-acp.*second-acp/);

        // Nothing persisted on disk or in credential store.
        expect(FleetRegistryService.getAgent('neo-acp-bad')).toBeNull();
        expect(FleetRegistryService.getAgent('neo-acp-missing')).toBeNull();
        expect(FleetRegistryService.listAgents()).toEqual([]);
        expect(FleetRegistryService.resolveCredential('neo-acp-bad')).toBeNull();
        expect(fs.existsSync(path.join(dataDir, 'registry.json'))).toBe(false);

        // FleetControlBridge maps registry refusal cleanly and passes acpAgent/acpVersion in plane mode.
        FleetControlBridge.registry = FleetRegistryService;

        const rejected = FleetControlBridge.defineAgent({
            acpAgent      : 'bogus',
            credential    : 'ghp_unused',
            githubUsername: 'neo-acp-bad',
            harnessType   : 'acp',
            id            : 'neo-acp-bad'
        }, {ownerPrincipal: operatorPrincipal});

        expect(rejected).toMatchObject({status: 'rejected'});
        expect(rejected.reason).toContain('fake-acp');
        expect(rejected.reason).toContain('second-acp');

        FleetControlBridge.planeFleet = {
            defineAgent: async def => ({
                status    : 'defined',
                definition: {
                    acpAgent          : def.acpAgent,
                    acpVersion        : def.acpVersion,
                    bindingIncarnation: crypto.randomUUID(),
                    githubUsername    : def.githubUsername,
                    harnessType       : def.harnessType,
                    id                : def.id
                }
            })
        };

        const mirrored = await FleetControlBridge.defineAgent({
            acpAgent      : 'fake-acp',
            acpVersion    : '1.0.0',
            credential    : 'ghp_plane_pat',
            githubUsername: 'neo-acp-plane',
            harnessType   : 'acp',
            id            : 'neo-acp-plane'
        });

        expect(mirrored).toMatchObject({
            acpAgent   : 'fake-acp',
            acpVersion : '1.0.0',
            harnessType: 'acp',
            id         : 'neo-acp-plane'
        });

        // configureAgent also refuses unknown acpAgent without mutating the stored definition.
        const badConfig = await FleetControlBridge.configureAgent({
            acpAgent: 'does-not-exist',
            id      : 'neo-acp-plane'
        });

        expect(badConfig).toMatchObject({status: 'rejected'});
        expect(badConfig.reason).toContain('fake-acp');
        expect(FleetRegistryService.getAgent('neo-acp-plane').acpAgent).toBe('fake-acp')
    });

    test('signed wake route has no sessionId and delivers after start, restart, and fresh session, then refuses after stop', async () => {
        installFakeAgentVersion('fake-acp', '1.0.0');
        installFakeAgentVersion('fake-acp', '2.0.0', ['--no-load']);

        const
            seatId         = 'neo-acp-wake',
            agentIdentity  = '@neo-acp-wake',
            subscriptionId = 'WAKE_SUB:acp-seat-lifecycle-1',
            signingKey     = 'd'.repeat(64),
            manifestPath   = path.join(tmpRoot, 'wake-manifest.json'),
            planeBase      = 'http://127.0.0.1:3102',
            receiverBase   = 'http://127.0.0.1:3199';

        const agent = FleetRegistryService.defineAgent({
            acpAgent      : 'fake-acp',
            acpVersion    : '1.0.0',
            credential    : 'ghp_wake_pat',
            githubUsername: 'neo-acp-wake',
            harnessType   : 'acp',
            id            : seatId,
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});

        wakeService.resolveRoute = createManifestAcpRouteResolver({manifestPath});

        const server = await startFleetBridgeServer({
            acpWakeHandler: wakeService.createHttpHandler({logger: {error() {}, log() {}, warn() {}}}),
            bearerToken   : crypto.randomBytes(32).toString('base64url'),
            host          : '127.0.0.1',
            port          : 0,
            runInContext  : (context, fn) => fn(),
            viewerContext : {agentIdentityNodeId: '@operator', userId: 'operator'}
        });
        servers.push(server);

        const fleetBaseUrl = `http://127.0.0.1:${server.address().port}`;
        const storedSubs   = [];

        const armed = await armFleetSeatWake({
            acpWakeHostUrl: fleetBaseUrl,
            agent,
            createClient  : () => ({
                callTool: async (name, args) => {
                    if (args.action === 'subscribe') {
                        storedSubs.length = 0;
                        storedSubs.push({
                            agentIdentity,
                            filters              : args.filters,
                            harnessTarget        : args.harnessTarget,
                            harnessTargetMetadata: {...args.harnessTargetMetadata, signingKey},
                            id                   : subscriptionId,
                            status               : 'active',
                            trigger              : args.trigger
                        });
                        return {subscriptionId}
                    }
                    if (args.action === 'list') return {subscriptions: storedSubs};
                    return {}
                },
                close: async () => {},
                init : async () => ({identity: agentIdentity, ok: true})
            }),
            instanceHome : path.join(agentsRoot, seatId, 'harness', 'acp'),
            logger       : {error() {}, info() {}, log() {}, warn() {}},
            manifestPath,
            planeBase,
            receiverBase,
            tenantService: {
                probeSeatPlaneCredential  : async () => ({ok: true}),
                resolveSeatPlaneCredential: () => ({
                    credential: 'seat-plane-token',
                    plane     : {dataRoot: '/app/.neo-ai-data', id: 'neo-local'}
                })
            }
        });

        expect(armed).toEqual({
            adapter: 'acp-session',
            hostUrl: `${fleetBaseUrl}/wake/acp`,
            reason : null,
            seatId,
            state  : 'ready',
            subscriptionId
        });
        expect(Object.hasOwn(armed, 'sessionId')).toBe(false);
        expect(Object.hasOwn(storedSubs[0].harnessTargetMetadata, 'sessionId')).toBe(false);

        const manifest = await loadWakeReceiverManifest(manifestPath, {logger: {error() {}, log() {}, warn() {}}});
        const route    = manifest.routes[subscriptionId];

        expect(route.harnessTargetMetadata).toEqual({
            adapter: 'acp-session',
            hostUrl: `${fleetBaseUrl}/wake/acp`,
            seatId
        });
        expect(Object.hasOwn(route.harnessTargetMetadata, 'sessionId')).toBe(false);

        const sendSignedWake = async index => {
            const record = {
                digest  : `say wake-${index}`,
                envelope: {
                    agentIdentity,
                    emittedAt    : new Date().toISOString(),
                    eventId      : `wake-event-${index}`,
                    eventType    : 'wake/digest',
                    payload      : {sourceEventIds: [`MESSAGE:w-${index}`], totalEvents: 1},
                    schemaVersion: '1.0',
                    subscriptionId
                },
                recordKey     : `delivery-${index}`,
                route,
                sourceEventIds: [`MESSAGE:w-${index}`],
                subscriptionId
            };
            const deps = {
                log        : {error() {}, log() {}, warn() {}},
                signPayload: rawBody => signWakePayload(rawBody, route.signingKey)
            };

            let outcome = await dispatchLocalWake(record, deps);

            if (outcome?.outcome === 'deferred') {
                await until(async () => {
                    outcome = await dispatchLocalWake(record, deps);
                    return outcome === 'delivered'
                })
            }

            return outcome
        };

        // 1. After initial start (session-1): wake accepted & delivered.
        await FleetLifecycleService.start(seatId, {cwd: workDir});
        expect(FleetLifecycleService.getSeat(seatId).sessionId).toBe('session-1');
        expect(await sendSignedWake(1)).toBe('delivered');

        // 2. After restart (still session-1): SAME route delivers without re-arming.
        await FleetLifecycleService.stop(seatId);
        await FleetLifecycleService.start(seatId, {cwd: workDir});
        expect(FleetLifecycleService.getSeat(seatId).sessionId).toBe('session-1');
        expect(await sendSignedWake(2)).toBe('delivered');

        // 3. After fresh session (--no-load produces session-2): SAME route still delivers!
        await FleetLifecycleService.stop(seatId);
        FleetRegistryService.configureAgent({acpVersion: '2.0.0', id: seatId});
        await FleetLifecycleService.start(seatId, {cwd: workDir});
        expect(FleetLifecycleService.getSeat(seatId).sessionId).toBe('session-2');
        expect(FleetRegistryService.getAgent(seatId).sessionId).toBe('session-2');
        expect(await sendSignedWake(3)).toBe('delivered');

        // 4. After stop: signed wake is refused.
        await FleetLifecycleService.stop(seatId);
        const refused = await sendSignedWake(4);

        expect(refused).toEqual({
            outcome      : 'failed',
            outcomeReason: 'acp-session:seat-stopped'
        })
    });

    test('persisted acpVersion pins survive Fleet restart so pruneUnused and uninstall keep A until repinned to B', async () => {
        installFakeAgentVersion('fake-acp', '1.0.0');
        installFakeAgentVersion('fake-acp', '2.0.0');

        FleetRegistryService.defineAgent({
            acpAgent      : 'fake-acp',
            acpVersion    : '1.0.0',
            credential    : 'ghp_pin_pat',
            githubUsername: 'neo-acp-pin',
            harnessType   : 'acp',
            id            : 'neo-acp-pin',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});

        // Seat is stopped and Fleet restarts — in-memory InstallService.seatPins is empty.
        simulateFleetRestart();
        expect(installService.isVersionInUse('fake-acp', '1.0.0')).toBe(false);
        expect(collectPinnedAcpVersions(FleetRegistryService, 'fake-acp')).toEqual(['1.0.0']);

        // Pruning with persisted registry pins keeps 1.0.0 and removes unused 2.0.0 (unless kept).
        await expect(uninstallAcpAgentVersion({
            id      : 'fake-acp',
            installService,
            registry: FleetRegistryService,
            version : '1.0.0'
        })).rejects.toThrow(/cannot uninstall "fake-acp@1\.0\.0" while in use/);

        const prunedWhilePinnedA = await pruneUnusedAcpAgentVersions({
            id          : 'fake-acp',
            installService,
            keepVersions: ['2.0.0'],
            registry    : FleetRegistryService
        });

        expect(prunedWhilePinnedA).toEqual({
            id     : 'fake-acp',
            kept   : ['1.0.0', '2.0.0'],
            removed: []
        });

        // Repin the seat to 2.0.0 -> 1.0.0 is now safe to prune and uninstall.
        FleetRegistryService.configureAgent({acpVersion: '2.0.0', id: 'neo-acp-pin'});
        simulateFleetRestart();

        const prunedAfterRepin = await pruneUnusedAcpAgentVersions({
            id      : 'fake-acp',
            installService,
            registry: FleetRegistryService
        });

        expect(prunedAfterRepin).toEqual({
            id     : 'fake-acp',
            kept   : ['2.0.0'],
            removed: ['1.0.0']
        });
        expect(await installService.resolveInstalled({id: 'fake-acp', version: '1.0.0'})).toBeNull();
        expect(await installService.resolveInstalled({id: 'fake-acp', version: '2.0.0'})).not.toBeNull()
    });

    test('concurrent start coalesces onto one process and unpinned fallback picks 1.10.0 over 1.9.0 numerically', async () => {
        installFakeAgentVersion('fake-acp', '1.9.0');
        installFakeAgentVersion('fake-acp', '1.10.0');

        FleetRegistryService.defineAgent({
            acpAgent      : 'fake-acp',
            credential    : 'ghp_coalesce_pat',
            githubUsername: 'neo-acp-coal',
            harnessType   : 'acp',
            id            : 'neo-acp-coal',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});

        const [first, second] = await Promise.all([
            FleetLifecycleService.start('neo-acp-coal', {cwd: workDir}),
            FleetLifecycleService.start('neo-acp-coal', {cwd: workDir})
        ]);

        expect(first.pid).toBeGreaterThan(0);
        expect(second.pid).toBe(first.pid);
        expect(first.binaryVersion).toBe('1.10.0');
        expect(second.binaryVersion).toBe('1.10.0');
        expect(installService.isVersionInUse('fake-acp', '1.10.0')).toBe(true);
        expect(installService.isVersionInUse('fake-acp', '1.9.0')).toBe(false)
    });

    test('switching acpAgent during login or while stopped clears omitted version pins and blocks cross-agent session writes', async () => {
        installFakeAgentVersion('fake-acp',   '1.0.0', ['--login']);
        installFakeAgentVersion('second-acp', '2.0.0');

        FleetControlBridge.registry = FleetRegistryService;

        FleetRegistryService.defineAgent({
            acpAgent      : 'fake-acp',
            acpVersion    : '1.0.0',
            credential    : 'ghp_switch_pat',
            githubUsername: 'neo-acp-switch',
            harnessType   : 'acp',
            id            : 'neo-acp-switch',
            launchOwner   : 'fleet'
        }, {ownerPrincipal: operatorPrincipal});

        // 1. Login-wait switch: A starts in login state, operator switches seat to B@2.0.0 before A opens a session.
        const firstStatus = await FleetLifecycleService.start('neo-acp-switch', {cwd: workDir});
        const firstSeat   = FleetLifecycleService.getSeat('neo-acp-switch');

        expect(firstStatus.authRequired).toBe(true);
        expect(firstSeat.state).toBe('login');

        const configured = await FleetControlBridge.configureAgent({
            acpAgent  : 'second-acp',
            acpVersion: '2.0.0',
            id        : 'neo-acp-switch'
        });

        expect(configured.status).toBe('accepted');
        expect(FleetRegistryService.getAgent('neo-acp-switch')).toMatchObject({
            acpAgent  : 'second-acp',
            acpVersion: '2.0.0'
        });

        // Complete login on the still-live A seat and give it memory "amber".
        fs.writeFileSync(path.join(workDir, 'login'), 'ok');
        await firstSeat.openSession();
        await until(() => firstSeat.state === 'idle');
        expect(await firstSeat.prompt('remember amber')).toEqual({stopReason: 'end_turn'});

        // A's session MUST NOT have been written onto B's definition.
        expect(firstSeat.sessionId).toBe('session-1');
        expect(FleetRegistryService.getAgent('neo-acp-switch').sessionId).toBeUndefined();

        await FleetLifecycleService.stop('neo-acp-switch');

        // Starting B must start cleanly on 2.0.0 with its own fresh session and no leaked memory from A.
        const secondStatus = await FleetLifecycleService.start('neo-acp-switch', {cwd: workDir});
        const secondSeat   = FleetLifecycleService.getSeat('neo-acp-switch');

        expect(secondStatus.binaryVersion).toBe('2.0.0');
        expect(secondSeat.state).toBe('idle');

        const replies = [];
        secondSeat.on('update', ({replay, update}) => {
            if (!replay && update?.sessionUpdate === 'agent_message_chunk') {
                replies.push(update.content.text)
            }
        });
        expect(await secondSeat.prompt('recall')).toEqual({stopReason: 'end_turn'});
        expect(replies.join('')).not.toContain('amber');

        // 2. Stopped switch omitting acpVersion: pin from B (2.0.0) clears so A (1.0.0) starts cleanly without looking for A@2.0.0.
        await FleetLifecycleService.stop('neo-acp-switch');
        FleetRegistryService.configureAgent({
            acpAgent: 'fake-acp',
            id      : 'neo-acp-switch'
        });

        const switchedDef = FleetRegistryService.getAgent('neo-acp-switch');
        expect(switchedDef.acpAgent).toBe('fake-acp');
        expect(switchedDef.acpVersion).toBeUndefined();
        expect(switchedDef.sessionId).toBeUndefined();

        const thirdStatus = await FleetLifecycleService.start('neo-acp-switch', {cwd: workDir});
        expect(thirdStatus.binaryVersion).toBe('1.0.0');
        expect(thirdStatus.state).toBe('running')
    });

    test('Stop during starting on provisioned and direct starts and Fleet shutdown keep seat stopped without late spawn or pin leak', async () => {
        // Wrapper that pauses before exec'ing the fake agent so Stop reliably hits the active `starting` handshake.
        const slowDir = path.join(installRoot, 'fake-acp', '1.0.0');
        const slowBin = path.join(slowDir, 'run-agent.mjs');
        fs.mkdirSync(slowDir, {recursive: true});
        fs.writeFileSync(slowBin, [
            `#!${process.execPath}`,
            `import {spawn} from 'node:child_process';`,
            `let child = null;`,
            `process.on('SIGTERM', () => { if (child) child.kill('SIGTERM'); else process.exit(0); });`,
            `const timer = setTimeout(() => {`,
            `  child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(AGENT_FIXTURE)}], {stdio: 'inherit'});`,
            `  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });`,
            `}, 600);`,
            `timer.ref();`,
            ''
        ].join('\n'), {mode: 0o755});
        fs.writeFileSync(path.join(slowDir, 'install.json'), JSON.stringify({
            args            : [],
            checksumAgreed  : false,
            checksumProvided: false,
            cmdRelative     : 'run-agent.mjs',
            env             : {},
            id              : 'fake-acp',
            installedAt     : '2026-12-28T00:00:00.000Z',
            method          : 'binary',
            schemaVersion   : 1,
            scriptsAllowed  : false,
            sha256          : null,
            skippedScripts  : [],
            source          : 'https://example.test/fake-acp-1.0.0.tar.gz',
            target          : null,
            version         : '1.0.0'
        }, null, 2));

        FleetRegistryService.defineAgent({
            acpAgent      : 'fake-acp',
            acpVersion    : '1.0.0',
            credential    : 'ghp_cancel_pat',
            githubUsername: 'neo-acp-cancel',
            harnessType   : 'acp',
            id            : 'neo-acp-cancel',
            launchOwner   : 'fleet',
            mcpServers    : {'knowledge-base': false, 'memory-core': false, 'neural-link': false, 'github-workflow': false}
        }, {ownerPrincipal: operatorPrincipal});

        // 1. Provisioned Start canceled during active `starting` handshake stays `stopped` after both settle.
        const provisionedStart = startAgentProvisioned({
            agentId         : 'neo-acp-cancel',
            lifecycleService: FleetLifecycleService,
            managedRoot     : agentsRoot
        });

        await until(() => FleetLifecycleService.getSeat('neo-acp-cancel')?.state === 'starting');

        const stopOutcome  = await FleetLifecycleService.stop('neo-acp-cancel');
        const startOutcome = await provisionedStart;

        expect(stopOutcome.state).toBe('stopped');
        expect(startOutcome).toMatchObject({canceled: true, id: 'neo-acp-cancel', state: 'stopped'});
        expect(FleetLifecycleService.status('neo-acp-cancel')).toMatchObject({
            failureReason: null,
            pid          : null,
            running      : false,
            state        : 'stopped'
        });
        expect(seatStreamHub.getStats().attachedSeats).toBe(0);
        expect(installService.isVersionInUse('fake-acp', '1.0.0')).toBe(false);
        expect(wakeService.getSeat('neo-acp-cancel')).toBeNull();

        // 2. Direct Start + immediate Stop during launch resolution prevents spawn, stream, and pin.
        let releaseFirstResolve;
        const firstResolve = new Promise(resolve => { releaseFirstResolve = resolve });

        FleetLifecycleService.acpHostServices = {
            ...FleetLifecycleService.acpHostServices,
            resolveLaunch: async () => {
                await firstResolve;
                return {args: [AGENT_FIXTURE], command: process.execPath, env: {}, installDir: slowDir, version: '1.0.0'}
            }
        };

        const directStart = FleetLifecycleService.start('neo-acp-cancel', {cwd: workDir});
        const directStop  = await FleetLifecycleService.stop('neo-acp-cancel');

        releaseFirstResolve();
        const directResult = await directStart;

        expect(directStop.state).toBe('stopped');
        expect(directResult).toMatchObject({canceled: true, id: 'neo-acp-cancel', state: 'stopped'});
        expect(FleetLifecycleService.status('neo-acp-cancel')).toMatchObject({
            failureReason: null,
            pid          : null,
            running      : false,
            state        : 'stopped'
        });
        expect(seatStreamHub.getStats().attachedSeats).toBe(0);
        expect(installService.isVersionInUse('fake-acp', '1.0.0')).toBe(false);

        // 3. Fleet shutdown (stopSelfOwningSeats) during launch resolution cancels the pending start cleanly.
        let releaseSecondResolve;
        const secondResolve = new Promise(resolve => { releaseSecondResolve = resolve });

        FleetLifecycleService.acpHostServices = {
            ...FleetLifecycleService.acpHostServices,
            resolveLaunch: async () => {
                await secondResolve;
                return {args: [AGENT_FIXTURE], command: process.execPath, env: {}, installDir: slowDir, version: '1.0.0'}
            }
        };

        const shutdownStart = FleetLifecycleService.start('neo-acp-cancel', {cwd: workDir});
        const shutdownDone  = FleetLifecycleService.stopSelfOwningSeats();

        releaseSecondResolve();
        const [shutdownStartResult] = await Promise.all([shutdownStart, shutdownDone]);

        expect(shutdownStartResult).toMatchObject({canceled: true, id: 'neo-acp-cancel', state: 'stopped'});
        expect(FleetLifecycleService.status('neo-acp-cancel')).toMatchObject({
            failureReason: null,
            pid          : null,
            running      : false,
            state        : 'stopped'
        });
        expect(seatStreamHub.getStats().attachedSeats).toBe(0);
        expect(installService.isVersionInUse('fake-acp', '1.0.0')).toBe(false);

        // 4. Genuine startup failure (agent exits before hello without Stop) still transitions to `failed`.
        installFakeAgentVersion('second-acp', '2.0.0', ['--exit']);
        FleetLifecycleService.acpHostServices = {
            installService,
            loginService,
            optionService,
            permissionService,
            registryService: fakeAcpRegistry,
            seatStreamHub,
            wakeService
        };
        FleetRegistryService.configureAgent({acpAgent: 'second-acp', acpVersion: '2.0.0', id: 'neo-acp-cancel'});

        await expect(FleetLifecycleService.start('neo-acp-cancel', {cwd: workDir})).rejects.toThrow();
        expect(FleetLifecycleService.status('neo-acp-cancel')).toMatchObject({
            pid    : null,
            running: false,
            state  : 'failed'
        });
        expect(FleetLifecycleService.status('neo-acp-cancel').failureReason).toBeTruthy();
        expect(seatStreamHub.getStats().attachedSeats).toBe(0);
        expect(installService.isVersionInUse('second-acp', '2.0.0')).toBe(false)
    })
});
