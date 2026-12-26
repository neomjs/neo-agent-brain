import {setup} from '../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'FleetLifecycleServiceTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                                                                                                                from '@playwright/test';
import {execFile, execFileSync, spawn}                                                                                               from 'child_process';
import {EventEmitter}                                                                                                                from 'events';
import fs                                                                                                                            from 'fs';
import os                                                                                                                            from 'os';
import path                                                                                                                          from 'path';
import {WebSocketServer}                                                                                                             from 'ws';
import {once}                                                                                                                        from 'node:events';
import {createHash, generateKeyPairSync, sign as cryptoSign}                                                                         from 'node:crypto';
import {verifyBridgeToken}                                                                                                           from '../../../../ai/mcp/server/neural-link/verifyBridgeToken.mjs';
import {generateAntigravityMcpFiles}                                                                                                 from '../../../../ai/services/fleet/generateAntigravityMcpFiles.mjs';
import {AntigravityProjectBindingRefusal}                                                                                            from '../../../../ai/services/fleet/antigravityProjectBinding.mjs';
import {createBridgeVerifierPayload}                                                                                                 from '../../../../ai/mcp/server/neural-link/BridgeProtocol.mjs';
import {holdRuntimeGenerationReferences}                                                                                             from '../../../../ai/services/fleet/runtimeGenerationLease.mjs';
import {LISTENER_STATE_RELATIVE}                                                                                                     from '../../../../ai/scripts/lifecycle/hooks/claude/wakeListenerHook.mjs';
import {bindCurrentRuntime, formatRuntimeVerificationProof, readRuntimeGeneration, runtimeGenerationArguments, runtimeGenerationPin} from '../../../../ai/services/fleet/runtimeGeneration.mjs';
import {createRetainedRuntimePrefetch}                                                                                               from '../../../../ai/services/fleet/runtimeGenerationRecovery.mjs';
import {addEscapingLink, changePayloadBytes, removeSealed, sealRuntimeGeneration}                                                    from './services/fleet/fixtures/sealedRuntimeGeneration.mjs';


import Neo                                                                                                                 from 'neo.mjs/src/Neo.mjs';
import * as core                                                                                                           from 'neo.mjs/src/core/_export.mjs';
import AiConfig                                                                                                            from '../../../../ai/config.template.mjs';
import neuralLinkConfig                                                                                                    from '../../../../ai/mcp/server/neural-link/config.template.mjs';
import FleetControlBridge                                                                                                  from '../../../../ai/services/fleet/FleetControlBridge.mjs';
import FleetLifecycleService                                                                                               from '../../../../ai/services/fleet/FleetLifecycleService.mjs';
import FleetManager                                                                                                        from '../../../../ai/services/fleet/FleetManager.mjs';
import McpLaunchAdmissionService                                                                                           from '../../../../ai/services/fleet/McpLaunchAdmissionService.mjs';
import ToolService                                                                                                         from '../../../../ai/mcp/ToolService.mjs';
import {dispatchFleetRequest}                                                                                              from '../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {generateOpenCodeSeatConfig}                                                                                        from '../../../../ai/services/fleet/generateOpenCodeSeatConfig.mjs';
import {createManagedAgentWorkspacePlan}                                                                                   from '../../../../ai/services/fleet/managedAgentWorkspacePlan.mjs';
import {startAgentProvisioned}                                                                                             from '../../../../ai/services/fleet/startAgentProvisioned.mjs';
import {writeFileAtomicSync}                                                                                               from '../../../../ai/services/shared/atomicFileWrite.mjs';
import {createAntigravityLaunchBinding, createCodexLaunchBinding, createDesktopLaunchBinding, createOpenCodeLaunchBinding} from '../../../../ai/services/fleet/launchProfileCustody.mjs';
import {composeTargetEnv}                                                                                                  from '../../../../ai/mcp/client/fleetMcpLauncher.mjs';
import {materializeHarnessGeneration}                                                                                      from '../../../../ai/services/fleet/harnessGeneration.mjs';
import {
    createLaunchRequest,
    mintLaunchGrant,
    parseLaunchCapability,
    verifyLaunchResponse
}                                   from '../../../../ai/services/fleet/mcpLaunchAdmission.mjs';

import {createFleetWireRequest, FLEET_WIRE_RESPONSE_STATES} from '../../../../src/fleet/contract/wire.mjs';

/** @summary Keeps the real fixture guard through synchronous or asynchronous reference publication. */
function withTestRuntimeReferences(runtime, invoke) {
    const guard = holdRuntimeGenerationReferences({directory: path.dirname(runtime.directory)});
    try {
        const result = invoke(guard);
        if (result?.then) return result.finally(() => guard.release());
        guard.release();
        return result;
    } catch (error) { guard.release(); throw error; }
}
/** @summary Calls the real synchronous lifecycle with an acquired generation-parent guard. */
function startWithRuntimeReferences(id, options) {
    return withTestRuntimeReferences(options.runtimeGeneration, runtimeReferenceGuard =>
        FleetLifecycleService.start(id, {...options, runtimeReferenceGuard}));
}
/** @summary Gives the admission owner the same real exclusion used by managed preparation. */
function reserveWithRuntimeReferences(options) {
    return withTestRuntimeReferences(options.runtimeGeneration, runtimeReferenceGuard =>
        McpLaunchAdmissionService.reserve({...options, runtimeReferenceGuard}));
}

let nextPid = 1000;

/** @summary Writes only this test's original invoker/receipt/workspace carrier, using the real compiler. */
function writeAntigravityProfile({home, workspace, rows, identity, issuer}) {
    const generated = generateAntigravityMcpFiles({profileHome: home, rows, processEnvironment: {HOME: home, PATH: '/usr/bin:/bin'}});
    fs.mkdirSync(path.join(home, '.neo-fleet-mcp'), {recursive: true, mode: 0o700});
    fs.mkdirSync(path.join(workspace, '.agents'), {recursive: true, mode: 0o700});
    for (const file of generated.files) {
        fs.writeFileSync(file.path, file.content, {mode: 0o600});
        fs.writeFileSync(path.join(home, `.neo-fleet-antigravity-${path.basename(file.path, '.sh')}.json`),
            JSON.stringify({version: 1, artifact: path.basename(file.path), sha256: createHash('sha256').update(file.content).digest('hex')}), {mode: 0o600});
    }
    fs.writeFileSync(path.join(workspace, '.agents/mcp_config.json'), JSON.stringify({mcpServers: generated.mcpServers}), {mode: 0o600});
    return createAntigravityLaunchBinding({instanceHome: home, workspaceRoot: workspace, identity, issuer, files: generated.files});
}

/**
 * A stub child process: an EventEmitter that dies (emits `exit`) on the first `kill()`, recording
 * the signals it received. No real process is ever launched.
 */
class FakeChild extends EventEmitter {
    constructor() {
        super();
        this.pid     = ++nextPid;
        this.signals = [];
        this.stderr  = new EventEmitter();
        this.stdout  = new EventEmitter();
    }

    kill(signal) {
        this.signals.push(signal);
        queueMicrotask(() => this.emit('exit', 0, signal));
        return true;
    }

    unref() {
        this.unrefed = true
    }
}

/** A recording spawn stub (the supervisor test seam). */
function makeSpawnStub() {
    const calls = [];
    const fn    = (command, args, opts) => {
        const child = new FakeChild();
        calls.push({command, args, opts, child});
        return child;
    };
    fn.calls = calls;
    return fn;
}

/** Every agent holds a GitHub PAT; a known agent resolves this one unless `creds` names another. */
const FIXTURE_PAT = 'ghp_fixture_only';

/** App-bundle seats lease their pid in the harness home, so their agents root must be writable. */
const DESKTOP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-desktop-instances-'));
const CHECKOUT     = '/srv/checkouts/agent-a';

/** A minimal registry stub so lifecycle specs never touch the real on-disk credential store. */
function makeRegistry(agents, creds) {
    return {
        getDataDir: () => DESKTOP_ROOT,
        getAgent  : id => agents[id] || null,
        // The spawn path reads the RAW definition (launch visible) — the public getAgent
        // projection redacts metadata.launch, so the service consumes this surface instead.
        getDefinition    : id => agents[id] || null,
        // `creds: {id: null}` models an agent stored without a PAT.
        resolveCredential: id => (Object.hasOwn(creds, id) ? creds[id] : (agents[id] ? FIXTURE_PAT : null)),
        // Stub the Bridge-token mint with a deterministic per-id token, so spawn-injection specs can
        // assert env carriage without touching the real registry's crypto store.
        mintBridgeToken  : (id, {withAuthority = false} = {}) => ({token: `bridge_${id}_token`, expiresAt: Date.now() + 3_600_000,
            ...(withAuthority ? {authority: {version: 1, source: 'registry-file', registryRoot: fs.realpathSync(DESKTOP_ROOT),
                publicKeySha256: 'e'.repeat(64)}} : {})})
    };
}

// A REAL path-shaped binary: the spawn stays stubbed, but the executable preflight stats the
// command for path-shaped AND bare forms, so the fixture must exist on disk.
const LAUNCH = {command: process.execPath, args: ['--serve']};

function agentDef(id, extra = {}) {
    return {id, githubUsername: id, harnessType: 'codex', metadata: {launch: LAUNCH}, ...extra};
}

/** Exact non-secret renderer input returned by prepareManagedAgentWorkspace for a tenant Codex seat. */
function tenantMcpPlan(resources, matrix) {
    return Object.entries(matrix).map(([key, enabled]) => {
        const remote = ['memory-core', 'knowledge-base'].includes(key);

        return {
            key,
            name              : `neo-mjs-${key}`,
            enabled,
            target            : remote ? 'tenant' : 'resident',
            transport         : remote ? 'streamable-http' : 'stdio',
            url               : remote ? resources[key].url : null,
            credentialEnvVar  : remote ? 'NEO_MCP_REMOTE_TOKEN' : null,
            command           : process.execPath,
            sourceRoot        : '/installed/neo',
            args              : [`/installed/neo/ai/mcp/server/${key}/mcp-server.mjs`],
            runtimeEnv        : ['NEO_AGENT_IDENTITY'],
            requiredRuntimeEnv: ['NEO_AGENT_IDENTITY'],
            secretEnv         : [],
            unsupportedReason : null
        }
    })
}

/** The doubles {@link install} puts on the singleton's seams: the one list of what this file owns. */
function testSeams({spawnStub, registry} = {}) {
    return {
        installedRuntime: null,
        spawnFn         : spawnStub,
        // Stub the version probe by default so no spec spawns a real auxiliary subprocess; the
        // env-boundary test injects its own recorder.
        execFileFn                : () => {},
        residentMcpEnvSource      : () => ({NEO_PLANE_DATA_ROOT: path.join(DESKTOP_ROOT, 'plane')}),
        fetchFn                   : null,
        openCodeHookExecFileFn    : null,
        openCodeBootstrapTimeoutMs: 10000,
        registry,
        sigkillTimeoutMs          : 50,
        // Reset the configurable env-key fields to their defaults so a collision test cannot bleed into
        // the next serial sibling (singleton-stateful service).
        credentialEnvVar : 'GH_TOKEN',
        bridgeTokenEnvVar: 'NEO_FLEET_BRIDGE_TOKEN',
        // Reset the curated-launch resolution fields too — fallback tests set them explicitly.
        instanceRoot      : null,
        harnessBinaryPaths: null,
        // Start specs run the installed binaries unless they opt a family in, whatever the shipped defaults are
        harnessGenerationOptIns: {antigravity: false, 'claude-desktop': false, 'codex-desktop': false},
        // a store no host holds: the profile check reads the ledger of every Desktop family
        harnessGenerationRoot    : '/nonexistent/fleet-spec-harness-generations',
        harnessGenerationStore   : null,
        harnessGenerationAttempts: new Map(),
        // no spec reads the host's managed preferences; one opts in to a gate that refuses
        harnessHostGate              : () => ({ready: true, reason: null}),
        codexDesktopCapabilityProbeFn: null,
        antigravityRuntimeProbeFn    : null,
        codexDesktopCleanupFn        : null,
        // Seat-lease seams: no spec reads or signals a host process unless it opts in. Every stub child
        // reads as born at one fixed time, so an app-bundle start can lease it.
        processInspectFn: () => ({startedAt: 'Thu Oct  1 08:00:00 2026', command: ''}),
        processSignalFn : () => { throw Object.assign(new Error('no such process'), {code: 'ESRCH'}) },
        // Window seams: no spec queries or moves a host window unless it opts in.
        windowRectReadFn      : async () => null,
        windowRectPlaceFn     : async () => null,
        hostDisplaysReadFn    : async () => ({supported: true, displays: []}),
        windowPlatform        : process.platform,
        windowRestoreTimeoutMs: 20000,
        windowRestorePollMs   : 500,
        adoptedExitPollMs     : 5,
        leasesAdopted         : false,
        processListFn         : null,
        launchAdmission       : null,
        readStartBindingTarget: null
    }
}

/** The admission singleton's fields {@link install} resets beside them. */
const ADMISSION_SEAMS = {handoffPromise: null, continuityPhase: 'ready'};

/** The `keys` of `target`, by value. */
function pick(target, keys) {
    return Object.fromEntries(keys.map(key => [key, target[key]]))
}

// What the seams held before this file ran. install() resets BEFORE each test, so without the
// hand-back below, the last test's doubles are what the next spec file in this worker reads.
const SEAM_ORIGINALS = {
    admission: pick(McpLaunchAdmissionService, Object.keys(ADMISSION_SEAMS)),
    lifecycle: pick(FleetLifecycleService,     Object.keys(testSeams()))
};

/** Clear every process record's bootstrap timer, then drop the records. */
function clearProcesses() {
    for (const record of FleetLifecycleService.processes.values()) {
        clearTimeout(record.openCodeBootstrapTimer);
    }
    FleetLifecycleService.processes.clear();
}

/** Reset the singleton + inject fresh test doubles. Returns the spawn stub. */
function install({agents = {}, creds = {}} = {}) {
    const spawnStub = makeSpawnStub();
    clearProcesses();
    Object.assign(McpLaunchAdmissionService, ADMISSION_SEAMS);
    Object.assign(FleetLifecycleService, testSeams({spawnStub, registry: makeRegistry(agents, creds)}));
    return spawnStub;
}

// Singleton-stateful service → run serially in one worker so per-test install() resets are not
// raced by Playwright's parallel worker reuse.
test.describe.configure({mode: 'serial'});

test.afterAll(() => {
    clearProcesses();
    Object.assign(McpLaunchAdmissionService, SEAM_ORIGINALS.admission);
    Object.assign(FleetLifecycleService,     SEAM_ORIGINALS.lifecycle)
});

test.describe('Neo.ai.services.fleet.FleetLifecycleService', () => {
    test('idle old and new runtime pins survive installed changes; unknown ownership retains its generation', () => {
        install();
        FleetLifecycleService.leasesAdopted = true;
        const generations = ['a', 'b'].map(letter => {
            const id = letter.repeat(64), directory = `/runtime/${id}`;
            return {id, directory, runtimeRoot: `${directory}/host.runtime/organism`,
                executable: `${directory}/host.runtime/node`, payloadDigest: 'c'.repeat(64)};
        });
        for (const [index, runtimeGeneration] of generations.entries()) {
            FleetLifecycleService.processes.set(String(index), {id: String(index), state: 'running',
                runtimeGeneration, pid: 100 + index, startedAt: '2026-10-14T00:00:00Z'});
        }
        FleetLifecycleService.installedRuntime = {generation: generations[1]};
        expect(FleetLifecycleService.status('0').runtimeGeneration).toEqual({...generations[0], pin: 'held'});
        expect(FleetLifecycleService.status('1').runtimeGeneration).toEqual({...generations[1], pin: 'held'});
        const old = FleetLifecycleService.processes.get('0');
        FleetLifecycleService.processSignalFn = () => {};
        FleetLifecycleService.processInspectFn = () => null;
        old.ownershipUnresolved = true;
        expect(FleetLifecycleService.status('0').runtimeGeneration).toEqual({...generations[0], pin: 'unknown'});
        old.ownershipUnresolved = false;
        old.state = 'stopped';
        expect(FleetLifecycleService.status('0').runtimeGeneration.pin).toBe('released');
        delete old.runtimeGeneration;
        expect(FleetLifecycleService.status('0').runtimeGeneration).toMatchObject({id: null, pin: 'unknown'});
    });

    test('a packaged Fleet does not infer a runtime for raw starts or accept a foreign prepared generation', () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.installedRuntime = {generation: {id: 'current'}};
        expect(() => FleetLifecycleService.start('a', {runtimeGeneration: {id: 'other'}}))
            .toThrow(/prepared runtime does not match/);
        expect(() => FleetLifecycleService.start('a', {runtimeGeneration: FleetLifecycleService.installedRuntime.generation}))
            .toThrow(/runtime custody is not attached/);
        expect(spawn.calls).toHaveLength(0);
        expect(() => FleetLifecycleService.start('a')).toThrow(/packaged Start requires its prepared runtime/);
        expect(spawn.calls).toHaveLength(0);
    });

    test('a direct packaged restart refuses before stopping its existing seat', async () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.start('a');
        FleetLifecycleService.installedRuntime = {generation: {id: 'current'}};
        await expect(FleetLifecycleService.restart('a')).rejects.toThrow(/prepared managed restart/);
        expect(spawn.calls).toHaveLength(1);
        expect(spawn.calls[0].child.signals).toEqual([]);
        expect(FleetLifecycleService.status('a').state).toBe('running');
    });

    test('start spawns the launch command and reports running', () => {
        const spawn  = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}}),
              status = FleetLifecycleService.start('a');

        expect(spawn.calls).toHaveLength(1);
        expect(spawn.calls[0].command).toBe(process.execPath);
        expect(spawn.calls[0].args).toEqual(['--serve']);
        expect(status.running).toBe(true);
        expect(status.state).toBe('running');
        expect(status.pid).toBeGreaterThan(0);
    });

    test('start passes opts.cwd through to the spawn options (the harness runs in its provisioned repo)', () => {
        const spawn = install({agents: {a: agentDef('a')}});
        FleetLifecycleService.start('a', {cwd: '/managed/a/neomjs-neo'});

        expect(spawn.calls[0].opts.cwd).toBe('/managed/a/neomjs-neo');
    });

    test('start without opts.cwd spawns with no cwd (inherited — unchanged legacy behavior)', () => {
        const spawn = install({agents: {a: agentDef('a')}});
        FleetLifecycleService.start('a');

        expect(spawn.calls[0].opts.cwd).toBeUndefined();
    });

    test('a spawn that throws leaves a failed record that names why, as every failed record does (#1201)', () => {
        install({agents: {a: agentDef('a')}});
        FleetLifecycleService.spawnFn = () => { throw Object.assign(new Error('spawn ENOENT'), {code: 'ENOENT'}) };

        expect(() => FleetLifecycleService.start('a')).toThrow(/ENOENT/);
        expect(FleetLifecycleService.status('a')).toMatchObject({
            state        : 'failed',
            running      : false,
            pid          : null,
            failureReason: 'the seat process could not be spawned: ENOENT'
        });
    });

    test('SECURITY: PAT injected into the child env copy only — never argv / record / live parent env', () => {
        const pat    = 'ghp_SECRET_injected_value',
              spawn  = install({agents: {a: agentDef('a')}, creds: {a: pat}}),
              status = FleetLifecycleService.start('a'),
              call   = spawn.calls[0];

        // injected under the configured var, on a COPY of process.env (not the live object)
        expect(call.opts.env.GH_TOKEN).toBe(pat);
        expect(call.opts.env.NEO_MCP_REMOTE_TOKEN).toBeUndefined();
        expect(call.opts.env).not.toBe(process.env);
        // never in argv or the command
        expect(JSON.stringify(call.args)).not.toContain(pat);
        expect(call.command).not.toContain(pat);
        // never in the status snapshot
        expect(JSON.stringify(status)).not.toContain(pat);
        // the live parent env was not mutated to carry the secret
        expect(process.env.GH_TOKEN).not.toBe(pat);
    });

    test('start provisions Bridge authentication without imposing an NL projection', () => {
        const pat   = 'ghp_dual_class';
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: pat}});
        FleetLifecycleService.start('a');
        const env = spawn.calls[0].opts.env;

        // Bridge token under its OWN var — a credential class distinct from the PAT
        expect(env.NEO_FLEET_BRIDGE_TOKEN).toBe('bridge_a_token');
        expect(env.NEO_FLEET_BRIDGE_TOKEN).not.toBe(env.GH_TOKEN);
        expect(env.NEO_FLEET_BRIDGE_TOKEN).not.toBe(env.NEO_MCP_REMOTE_TOKEN);
        expect(env.NEO_NL_TOOL_PROJECTION_MODE).toBeUndefined();
        // the PAT injection is unaffected
        expect(env.GH_TOKEN).toBe(pat);
        // injected on a COPY of process.env; parent env never mutated to carry the bridge token
        expect(env).not.toBe(process.env);
        expect(process.env.NEO_FLEET_BRIDGE_TOKEN).not.toBe('bridge_a_token');
    });

    test('SECURITY: the injected Bridge token never enters the process record / status', () => {
        const spawn  = install({agents: {a: agentDef('a')}}),
              status = FleetLifecycleService.start('a'),
              token  = spawn.calls[0].opts.env.NEO_FLEET_BRIDGE_TOKEN;

        expect(token).toBe('bridge_a_token');                                       // it WAS injected
        expect(JSON.stringify(status)).not.toContain(token);                        // never via status
        expect(JSON.stringify(FleetLifecycleService.status('a'))).not.toContain(token);
    });

    test('an FM-launched agent can list and call an NL mutation while explicit restrictions still apply', async () => {
        const spawn = install({agents: {a: agentDef('a')}});
        FleetLifecycleService.start('a');

        const target = {text: 'before'},
              tools  = Neo.create(ToolService, {
                  openApiFilePath: path.resolve(import.meta.dirname, '../../../../ai/mcp/server/neural-link/openapi.yaml'),
                  serviceMapping : {
                      set_instance_properties: async ({properties}) => Object.assign(target, properties)
                  }
              }),
              options = {toolProjection: spawn.calls[0].opts.env.NEO_NL_TOOL_PROJECTION_MODE};

        try {
            expect(tools.listTools(options).tools.some(tool => tool.name === 'set_instance_properties')).toBe(true);
            await tools.callTool('set_instance_properties', {id: 'fixture', properties: {text: 'after'}}, options);
            expect(target.text).toBe('after');

            for (const mode of ['harness-embedded', 'local-readonly-probe', 'unknown-profile']) {
                const restricted = {toolProjection: mode};
                expect(tools.listTools(restricted).tools.some(tool => tool.name === 'set_instance_properties')).toBe(false);
                await expect(tools.callTool('set_instance_properties', {
                    id: 'fixture', properties: {text: 'forbidden'}
                }, restricted)).rejects.toThrow(/not visible/);
                expect(target.text).toBe('after');
            }
        } finally {
            tools.destroy();
        }
    });

    test('SECURITY: start fails fast when bridgeTokenEnvVar collides with credentialEnvVar (Bridge token would land in the PAT slot)', () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.bridgeTokenEnvVar = 'GH_TOKEN'; // === credentialEnvVar ⇒ credential classes collapse
        expect(() => FleetLifecycleService.start('a')).toThrow(/env-key contract/);
        expect(spawn.calls).toHaveLength(0); // guard is fail-fast: never spawned, no secret injected
    });

    test('SECURITY: start fails fast when a key collides with the reserved NL-policy var, or is empty', () => {
        install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.bridgeTokenEnvVar = 'NEO_NL_TOOL_PROJECTION_MODE'; // reserved NL policy slot
        expect(() => FleetLifecycleService.start('a')).toThrow(/env-key contract/);

        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}}); // fresh install resets the keys
        FleetLifecycleService.credentialEnvVar = 'NEO_MCP_REMOTE_TOKEN'; // repository PAT cannot collapse onto the fixed remote plane slot
        expect(() => FleetLifecycleService.start('a')).toThrow(/env-key contract/);
        expect(spawn.calls).toHaveLength(0); // never spawned

        install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.credentialEnvVar = ''; // empty key ⇒ contract violation
        expect(() => FleetLifecycleService.start('a')).toThrow(/env-key contract/)
    });

    test('an agent without a GitHub PAT is refused before the spawn — it never runs on the parent\'s ambient token', () => {
        // untokened, the seat's `gh` would fall back to the machine's keyring account: refused, not
        // spawned with an empty slot. A blank value stored before the requirement is no PAT either.
        for (const stored of [null, '', '   ']) {
            const spawn = install({agents: {a: agentDef('a')}, creds: {a: stored}});

            expect(() => FleetLifecycleService.start('a')).toThrow(/agent 'a' has no GitHub PAT stored/);
            expect(spawn.calls).toHaveLength(0);
            expect(FleetLifecycleService.isRunning('a')).toBe(false)
        }
    });

    test('start refuses an unknown agent', () => {
        install({agents: {}, creds: {}});
        expect(() => FleetLifecycleService.start('ghost')).toThrow(/unknown agent/);
    });

    test('start refuses an agent with no launch override and no built-in launch template (untemplated harnessType)', () => {
        install({agents: {a: {id: 'a', githubUsername: 'a', harnessType: 'gemini-cli', metadata: {}}}, creds: {}});
        expect(() => FleetLifecycleService.start('a')).toThrow(/no launch template/);
    });

    test('start refuses an agent whose explicit metadata.launch carries no command', () => {
        install({agents: {a: {id: 'a', githubUsername: 'a', harnessType: 'codex', metadata: {launch: {args: ['--serve']}}}}, creds: {}});
        expect(() => FleetLifecycleService.start('a')).toThrow(/no launch spec/);
    });

    test('start is idempotent while running (no double spawn)', () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.start('a');
        FleetLifecycleService.start('a');
        expect(spawn.calls).toHaveLength(1);
    });

    test('raw compatibility launches expose neither launchCommand nor authCommand through status', () => {
        install({agents: {a: agentDef('a')}, creds: {}});

        const status = FleetLifecycleService.start('a');

        expect(status.launchCommand).toBeNull();
        expect(status.authCommand).toBeNull();
        expect(status.authHome).toBeNull();
    });

    test('stop sends SIGTERM and transitions to stopped', async () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.start('a');

        const res = await FleetLifecycleService.stop('a');
        expect(res.success).toBe(true);
        expect(spawn.calls[0].child.signals).toContain('SIGTERM');
        expect(FleetLifecycleService.isRunning('a')).toBe(false);
        expect(FleetLifecycleService.status('a').state).toBe('stopped');
    });

    test('stop of a non-running agent is a no-op (success:false)', async () => {
        install({agents: {a: agentDef('a')}, creds: {}});
        const res = await FleetLifecycleService.stop('a');
        expect(res.success).toBe(false);
    });

    test('restart stops the old process and starts a fresh one', async () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}}),
              first = FleetLifecycleService.start('a'),
              after = await FleetLifecycleService.restart('a');

        expect(spawn.calls).toHaveLength(2);
        expect(after.running).toBe(true);
        expect(after.pid).not.toBe(first.pid);
    });

    test('restart re-spawns at the cwd the agent was started with (provisioned restart preserves the checkout)', async () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.start('a', {cwd: '/managed/a/neomjs-neo'});
        await FleetLifecycleService.restart('a');

        expect(spawn.calls).toHaveLength(2);
        // The re-spawn re-uses the recorded cwd → it lands in the agent's checkout, not the FM dir
        // (otherwise the checkout-path-keyed auto-memory would silently fork).
        expect(spawn.calls[1].opts.cwd).toBe('/managed/a/neomjs-neo');
    });

    test('restart of a cwd-less agent re-spawns with no cwd (unchanged legacy behavior)', async () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.start('a');
        await FleetLifecycleService.restart('a');

        expect(spawn.calls[1].opts.cwd).toBeUndefined();
    });

    test('listRunning reflects the running set', () => {
        install({agents: {a: agentDef('a'), b: agentDef('b')}, creds: {a: 'x', b: 'y'}});
        FleetLifecycleService.start('a');
        FleetLifecycleService.start('b');

        expect(FleetLifecycleService.listRunning().map(s => s.id).sort()).toEqual(['a', 'b']);
    });

    test('status of a never-started agent is stopped', () => {
        install({agents: {a: agentDef('a')}, creds: {}});
        expect(FleetLifecycleService.status('a')).toMatchObject({state: 'stopped', running: false});
    });

    test('drains stderr (no backpressure) but never surfaces its content through status — counts bytes only', () => {
        install({agents: {a: agentDef('a')}, creds: {a: 'ghp_x'}});
        FleetLifecycleService.start('a');
        const child = FleetLifecycleService.processes.get('a').child;

        // a misbehaving harness echoes its injected token to stderr — status must NOT surface it
        child.stderr.emit('data', Buffer.from('[ERROR] auth failed with token ghp_LEAKED_via_stderr\n'));

        const status = FleetLifecycleService.status('a');
        expect(JSON.stringify(status)).not.toContain('ghp_LEAKED_via_stderr');  // content never surfaced
        expect(status.recentStderr).toBeUndefined();                            // no raw-content field at all
        expect(status.stderrBytes).toBeGreaterThan(0);                          // but it WAS drained (counted)
    });
});

// The positive lifecycle matrix: curated launch derivation, the minimal-env credential boundary,
// reserved/prototype env-key rejection, identity injection, the stdio liveness topology, and the
// live per-home authRequired surface. The final case is a REAL-process falsifier: it spawns an
// actual `node` child through the service's exact spawn path and proves the held-open-stdin
// topology keeps it alive — pure launch-shape tests cannot establish process liveness (the exact
// gap the cycle-1 review demonstrated on the real harness binaries).
test.describe('Neo.ai.services.fleet.FleetLifecycleService — curated launch + security matrix', () => {
    const curatedAgent = (id, harnessType = 'codex') => ({id, githubUsername: id, harnessType, metadata: {}});

    test('a Codex seat reads back what its config is set to now, running or stopped; other families read nothing', () => {
        install();
        FleetLifecycleService.instanceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-seat-readback-'));

        const
            seat     = curatedAgent('gpt-seat', 'codex-desktop'),
            home     = path.join(FleetLifecycleService.getInstanceRoot(), 'gpt-seat', 'harness', 'codex-desktop', 'codex-home'),
            readBack = () => FleetLifecycleService.harnessSettingsFor(seat);

        expect(readBack(), 'no home provisioned yet').toBeNull();

        fs.mkdirSync(home, {recursive: true});
        fs.writeFileSync(path.join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\nmodel = "gpt-6-astra"\n\n[features]\nmemories = true\n');
        expect(readBack()).toEqual({model: 'gpt-6-astra', reasoningEffort: null});

        fs.writeFileSync(path.join(home, 'config.toml'), 'model = "gpt-6-sol"\nmodel_reasoning_effort = "max"\n');
        expect(readBack(), 'a pick made in the app shows on the next read').toEqual({model: 'gpt-6-sol', reasoningEffort: 'max'});

        expect(FleetLifecycleService.harnessSettingsFor(curatedAgent('app-seat', 'claude-desktop'))).toBeNull();
        expect(FleetLifecycleService.harnessSettingsFor(curatedAgent('cli-seat', 'claude-code')), 'flags, no config file to read').toBeNull()
    });

    test('a Claude seat with a repository reads back the compact window its checkout is set to now (#2501)', () => {
        install();
        FleetLifecycleService.instanceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-seat-window-'));

        const
            seat     = {...curatedAgent('app-seat', 'claude-desktop'), metadata: {repo: {repoSlug: 'neomjs/neo'}}},
            settings = path.join(FleetLifecycleService.getInstanceRoot(), 'app-seat', 'neomjs', 'neo', '.claude'),
            readBack = () => FleetLifecycleService.harnessSettingsFor(seat);

        expect(readBack(), 'no checkout yet, so no window').toEqual({model: null, reasoningEffort: null, compactWindow: null, compactWindowDefault: null});

        fs.mkdirSync(settings, {recursive: true});
        fs.writeFileSync(path.join(settings, 'settings.json'), '{"autoCompactWindow": 850000}');
        expect(readBack(), 'the repository\'s default').toMatchObject({compactWindow: 850000, compactWindowDefault: 850000});

        fs.writeFileSync(path.join(settings, 'settings.local.json'), '{"autoCompactWindow": 1000000}');
        expect(readBack(), 'the seat\'s own, beside what handing it back leaves').toMatchObject({compactWindow: 1000000, compactWindowDefault: 850000});

        expect(FleetLifecycleService.harnessSettingsFor({...seat, metadata: {...seat.metadata, launch: {command: 'x'}}}), 'a raw launch').toBeNull()
    });

    test('a curated launch carries the seat\'s declared model and effort to the harness that reads them on its command line', () => {
        install();
        FleetLifecycleService.instanceRoot       = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-seat-model-'));
        FleetLifecycleService.harnessBinaryPaths = {'claude-code': process.execPath};

        const declared = {...curatedAgent('cli-seat', 'claude-code'), model: 'claude-opus-5-5', reasoningEffort: 'max'};

        expect(FleetLifecycleService.resolveLaunch(declared).args.join(' ')).toContain('--model claude-opus-5-5 --effort max');
        expect(FleetLifecycleService.resolveLaunch(curatedAgent('cli-seat', 'claude-code')).args, 'undeclared: the harness default')
            .not.toContain('--model')
    });

    test('without an injected root, harness homes derive under the AiConfig agents root', () => {
        install();

        expect(FleetLifecycleService.instanceRoot).toBeNull();
        expect(FleetLifecycleService.getInstanceRoot()).toBe(AiConfig.fleet.agentsRoot);
        expect(path.isAbsolute(FleetLifecycleService.getInstanceRoot())).toBe(true)
    });

    test('curated codex derivation: template args + isolated CODEX_HOME under instanceRoot, keyed by agent id', () => {
        const spawn = install({agents: {peer2: curatedAgent('peer2')}, creds: {}});
        FleetLifecycleService.instanceRoot       = '/srv/fleet/instances';
        // a REAL path-shaped binary so the existence preflight passes (spawn itself is stubbed)
        FleetLifecycleService.harnessBinaryPaths = {codex: process.execPath};

        FleetLifecycleService.start('peer2');

        const {command, args, opts} = spawn.calls[0];
        expect(command).toBe(process.execPath);
        expect(args).toEqual(['app-server']);                                   // the long-lived mode is template-owned
        expect(opts.env.CODEX_HOME.startsWith('/srv/fleet/instances/')).toBe(true);
        expect(opts.env.CODEX_HOME).toContain('peer2');                         // agent.id keys the home, never githubUsername-only grain
    });

    test('Fleet-managed OpenCode boot creates one top-level owner session before publishing the generated wake envelope', async () => {
        const
            root       = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-opencode-owner-')),
            cwd        = path.join(root, 'repo'),
            agent      = curatedAgent('open-owner', 'opencode'),
            spawn      = install({agents: {'open-owner': agent}, creds: {}}),
            fetchCalls = [],
            hookCalls  = [];

        fs.mkdirSync(cwd);
        FleetLifecycleService.instanceRoot       = path.join(root, 'instances');
        FleetLifecycleService.harnessBinaryPaths = {opencode: process.execPath};

        const launch       = FleetLifecycleService.resolveLaunch(agent, {cwd});
        const hookPath     = path.join(launch.instanceHome, 'write-wake-envelope.mjs');
        const envelopePath = path.join(launch.instanceHome, 'opencode', 'wake-envelope.json');

        fs.mkdirSync(launch.instanceHome, {recursive: true});
        fs.writeFileSync(hookPath, '// generated test hook\n');

        FleetLifecycleService.fetchFn = async (url, opts) => {
            fetchCalls.push({url, opts});
            return {
                ok    : true,
                status: 200,
                json  : async () => ({
                    id       : 'ses_owner',
                    projectID: 'project_owner',
                    directory: fs.realpathSync(cwd)
                })
            };
        };
        FleetLifecycleService.openCodeHookExecFileFn = (command, args, opts, callback) => {
            hookCalls.push({command, args, opts});
            fs.mkdirSync(path.dirname(envelopePath), {recursive: true});
            fs.writeFileSync(envelopePath, JSON.stringify({
                agentIdentity: `@${opts.env.NEO_AGENT_IDENTITY}`,
                hostname     : '127.0.0.1',
                port         : 45678,
                sessionId    : 'ses_owner',
                projectId    : 'project_owner',
                directory    : fs.realpathSync(cwd),
                username     : opts.env.OPENCODE_SERVER_USERNAME,
                password     : opts.env.OPENCODE_SERVER_PASSWORD,
                updatedAt    : new Date().toISOString()
            }));
            fs.chmodSync(envelopePath, 0o600);
            callback(null, '', '');
        };

        const starting = FleetLifecycleService.start('open-owner', {cwd});
        const call     = spawn.calls[0];
        const password = call.opts.env.OPENCODE_SERVER_PASSWORD;

        expect(starting.wakeRoute).toMatchObject({state: 'starting', directory: fs.realpathSync(cwd), envelopePath});
        expect(call.opts.stdio).toEqual(['pipe', 'pipe', 'pipe']);
        expect(call.opts.env.OPENCODE_SERVER_USERNAME).toBe('opencode');
        expect(password).toMatch(/^[A-Za-z0-9_-]{40,}$/);
        expect(JSON.stringify(starting)).not.toContain(password);

        // Chunk boundary is deliberate: only a complete newline-terminated authoritative banner
        // may start the bootstrap.
        call.child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.'));
        expect(fetchCalls).toHaveLength(0);
        call.child.stdout.emit('data', Buffer.from('1:45678\n'));

        await expect.poll(() => FleetLifecycleService.status('open-owner').wakeRoute?.state).toBe('ready');

        expect(fetchCalls).toHaveLength(1);
        const createUrl = new URL(fetchCalls[0].url);
        expect(createUrl.pathname).toBe('/api/session');
        expect(createUrl.searchParams.get('directory')).toBe(fs.realpathSync(cwd));
        expect(fetchCalls[0].opts).toMatchObject({method: 'POST', body: '{}', redirect: 'error'});
        expect(fetchCalls[0].opts.headers.authorization)
            .toBe('Basic ' + Buffer.from(`opencode:${password}`).toString('base64'));

        expect(hookCalls).toHaveLength(1);
        expect(hookCalls[0].command).toBe(process.execPath);
        expect(hookCalls[0].args).toEqual([
            hookPath,
            '--data-home', launch.instanceHome,
            '--port', '45678',
            '--session-id', 'ses_owner',
            '--project-id', 'project_owner',
            '--directory', fs.realpathSync(cwd)
        ]);
        expect(JSON.stringify(hookCalls[0].args)).not.toContain(password);
        expect(hookCalls[0].opts.env.NEO_FLEET_BRIDGE_TOKEN).toBeUndefined();
        expect(hookCalls[0].opts.env.NEO_MCP_REMOTE_TOKEN).toBeUndefined();
        expect(hookCalls[0].opts.env.GH_TOKEN).toBeUndefined();
        // Beyond the verbatim ambient allowlist, the hook receives exactly the identity it stamps and
        // its own server credential pair.
        expect(Object.keys(hookCalls[0].opts.env).filter(key => hookCalls[0].opts.env[key] !== process.env[key]).sort())
            .toEqual(['NEO_AGENT_IDENTITY', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_SERVER_USERNAME']);
        expect(hookCalls[0].opts.env.NEO_AGENT_IDENTITY).toBe('open-owner');

        const ready = FleetLifecycleService.status('open-owner');
        expect(ready.wakeRoute).toMatchObject({
            state: 'ready', port: 45678, sessionId: 'ses_owner', projectId: 'project_owner'
        });
        expect(JSON.stringify(ready)).not.toContain(password);
        expect(fs.statSync(envelopePath).mode & 0o777).toBe(0o600);

        call.child.emit('exit', 0, 'SIGTERM');
        await expect.poll(() => FleetLifecycleService.status('open-owner').state).toBe('stopped');
        expect(FleetLifecycleService.status('open-owner').wakeRoute).toMatchObject({
            state: 'degraded', port: null, sessionId: null, projectId: null
        });
        expect(fs.existsSync(envelopePath)).toBe(false);

        FleetLifecycleService.processes.clear();
        fs.rmSync(root, {recursive: true, force: true});
    });

    test('Fleet-managed OpenCode runs the REAL generated wake hook with the env it builds, and the envelope carries the seat identity', async () => {
        // The arm above fakes the hook, so it cannot see what the generated script refuses: the
        // real hook throws without NEO_AGENT_IDENTITY. Only the real script, run by the real
        // execFile with the env the service builds, proves the route can reach `ready`.
        const
            root  = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-opencode-real-hook-')),
            cwd   = path.join(root, 'repo'),
            agent = curatedAgent('open-real', 'opencode'),
            spawn = install({agents: {'open-real': agent}, creds: {}}),
            envs  = [];

        fs.mkdirSync(cwd);
        FleetLifecycleService.instanceRoot       = path.join(root, 'instances');
        FleetLifecycleService.harnessBinaryPaths = {opencode: process.execPath};

        const
            launch       = FleetLifecycleService.resolveLaunch(agent, {cwd}),
            hookPath     = path.join(launch.instanceHome, 'write-wake-envelope.mjs'),
            envelopePath = path.join(launch.instanceHome, 'opencode', 'wake-envelope.json'),
            {files}      = generateOpenCodeSeatConfig({
                agentosRuntimeRoot: root,
                targetRepoRoot    : cwd,
                seatEnvFile       : path.join(cwd, '.env'),
                memoryDir         : path.join(launch.instanceHome, 'memory'),
                nodeBinary        : process.execPath,
                wakeHookPath      : hookPath
            });

        fs.mkdirSync(launch.instanceHome, {recursive: true});
        fs.writeFileSync(hookPath, files.find(file => file.path === hookPath).content);

        FleetLifecycleService.fetchFn = async () => ({
            ok  : true,
            json: async () => ({id: 'ses_real', projectID: 'project_real', directory: fs.realpathSync(cwd)})
        });
        // Records the env, then runs the real hook through the real execFile.
        FleetLifecycleService.openCodeHookExecFileFn = (command, args, opts, callback) => {
            envs.push(opts.env);
            return execFile(command, args, opts, callback);
        };

        FleetLifecycleService.start('open-real', {cwd});
        spawn.calls[0].child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:45679\n'));

        await expect.poll(() => FleetLifecycleService.status('open-real').wakeRoute?.state, {timeout: 10000}).not.toBe('starting');
        expect(FleetLifecycleService.status('open-real').wakeRoute).toMatchObject({state: 'ready', reason: null, sessionId: 'ses_real'});
        expect(envs).toHaveLength(1);
        expect(envs[0].ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(envelopePath, 'utf8')).agentIdentity).toBe('@open-real');

        spawn.calls[0].child.emit('exit', 0, 'SIGTERM');
        await expect.poll(() => FleetLifecycleService.status('open-real').state).toBe('stopped');

        // Packaged Electron hosts run process.execPath as Electron, so hookEnv must pass ELECTRON_RUN_AS_NODE=1.
        const electronDesc = Object.getOwnPropertyDescriptor(process.versions, 'electron');
        Object.defineProperty(process.versions, 'electron', {value: '35.0.0', configurable: true});

        try {
            FleetLifecycleService.start('open-real', {cwd});
            spawn.calls[1].child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:45680\n'));

            await expect.poll(() => FleetLifecycleService.status('open-real').wakeRoute?.state, {timeout: 10000}).not.toBe('starting');
            expect(envs).toHaveLength(2);
            expect(envs[1].ELECTRON_RUN_AS_NODE).toBe('1');
        } finally {
            if (electronDesc) Object.defineProperty(process.versions, 'electron', electronDesc);
            else delete process.versions.electron;
        }

        spawn.calls[1].child.emit('exit', 0, 'SIGTERM');
        await expect.poll(() => FleetLifecycleService.status('open-real').state).toBe('stopped');

        FleetLifecycleService.processes.clear();
        fs.rmSync(root, {recursive: true, force: true});
    });

    test('Fleet-managed OpenCode accepts nested location.directory and {data} session envelopes and rejects mismatched location.directory', async () => {
        const
            root  = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-opencode-nested-')),
            cwd   = path.join(root, 'repo'),
            real  = (fs.mkdirSync(cwd), fs.realpathSync(cwd)),
            agent = curatedAgent('open-nested', 'opencode'),
            spawn = install({agents: {'open-nested': agent}, creds: {}});

        FleetLifecycleService.instanceRoot       = path.join(root, 'instances');
        FleetLifecycleService.harnessBinaryPaths = {opencode: process.execPath};

        const launch       = FleetLifecycleService.resolveLaunch(agent, {cwd});
        const hookPath     = path.join(launch.instanceHome, 'write-wake-envelope.mjs');
        const envelopePath = path.join(launch.instanceHome, 'opencode', 'wake-envelope.json');
        fs.mkdirSync(launch.instanceHome, {recursive: true});
        fs.writeFileSync(hookPath, '// stub\n');
        FleetLifecycleService.openCodeHookExecFileFn = (_cmd, args, opts, cb) => {
            const flag = name => args[args.indexOf(name) + 1];
            fs.mkdirSync(path.dirname(envelopePath), {recursive: true});
            fs.writeFileSync(envelopePath, JSON.stringify({
                agentIdentity: `@${opts.env.NEO_AGENT_IDENTITY}`,
                hostname     : '127.0.0.1',
                port         : Number(flag('--port')),
                sessionId    : flag('--session-id'),
                projectId    : flag('--project-id'),
                directory    : flag('--directory'),
                username     : opts.env.OPENCODE_SERVER_USERNAME,
                password     : opts.env.OPENCODE_SERVER_PASSWORD,
                updatedAt    : new Date().toISOString()
            }));
            fs.chmodSync(envelopePath, 0o600);
            cb(null, '', '');
        };

        for (const [idx, payload] of [
            {id: 'ses_loc', projectID: 'proj_loc', location: {directory: real}},
            {data: {id: 'ses_wrap', projectID: 'proj_wrap', location: {directory: real}}}
        ].entries()) {
            FleetLifecycleService.fetchFn = async () => ({ok: true, json: async () => payload});
            FleetLifecycleService.start('open-nested', {cwd});
            spawn.calls[idx].child.stdout.emit('data', Buffer.from(`opencode server listening on http://127.0.0.1:${45690 + idx}\n`));
            await expect.poll(() => FleetLifecycleService.status('open-nested').wakeRoute?.state).toBe('ready');
            spawn.calls[idx].child.emit('exit', 0, 'SIGTERM');
            await expect.poll(() => FleetLifecycleService.status('open-nested').state).toBe('stopped');
        }

        FleetLifecycleService.fetchFn = async () => ({ok: true, json: async () => ({data: {id: 'ses_bad', projectID: 'proj_bad', location: {directory: '/wrong/dir'}}})});
        FleetLifecycleService.start('open-nested', {cwd});
        spawn.calls[2].child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:45692\n'));
        await expect.poll(() => FleetLifecycleService.status('open-nested').wakeRoute?.state).toBe('degraded');
        spawn.calls[2].child.emit('exit', 0, 'SIGTERM');
        await expect.poll(() => FleetLifecycleService.status('open-nested').state).toBe('stopped');

        FleetLifecycleService.processes.clear();
        fs.rmSync(root, {recursive: true, force: true});
    });

    test('Fleet-managed OpenCode rejects sibling-workspace, child, or malformed creation tuples and never invokes the hook', async () => {
        const cases = [
            {
                id            : 'open-sibling',
                response      : {id: 'ses_sibling', projectID: 'project_sibling'},
                wrongDirectory: true
            },
            {
                id      : 'open-child',
                response: {id: 'ses_child', projectID: 'project_child', parentID: 'ses_parent'}
            },
            {
                id      : 'open-missing',
                response: {id: '', projectID: 'project_missing'}
            }
        ];

        for (const entry of cases) {
            const
                root  = fs.mkdtempSync(path.join(os.tmpdir(), `fleet-${entry.id}-`)),
                cwd   = path.join(root, 'repo'),
                agent = curatedAgent(entry.id, 'opencode'),
                spawn = install({agents: {[entry.id]: agent}, creds: {}});

            fs.mkdirSync(cwd);
            FleetLifecycleService.instanceRoot       = path.join(root, 'instances');
            FleetLifecycleService.harnessBinaryPaths = {opencode: process.execPath};

            const launch       = FleetLifecycleService.resolveLaunch(agent, {cwd});
            const hookPath     = path.join(launch.instanceHome, 'write-wake-envelope.mjs');
            const envelopePath = path.join(launch.instanceHome, 'opencode', 'wake-envelope.json');
            let   hookCalls    = 0;

            fs.mkdirSync(launch.instanceHome, {recursive: true});
            fs.writeFileSync(hookPath, '// generated test hook\n');
            FleetLifecycleService.fetchFn = async () => ({
                ok  : true,
                json: async () => ({
                    ...entry.response,
                    directory: entry.wrongDirectory ? path.join(root, 'sibling-repo') : fs.realpathSync(cwd)
                })
            });
            FleetLifecycleService.openCodeHookExecFileFn = () => { hookCalls++ };

            FleetLifecycleService.start(entry.id, {cwd});
            spawn.calls[0].child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:45679\n'));

            await expect.poll(() => FleetLifecycleService.status(entry.id).wakeRoute?.state).toBe('degraded');
            expect(hookCalls).toBe(0);
            expect(fs.existsSync(envelopePath)).toBe(false);

            FleetLifecycleService.processes.clear();
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    test('Fleet-managed OpenCode removes stale coordinates and degrades fail-closed when owner-session creation fails', async () => {
        const
            root  = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-opencode-create-fail-')),
            cwd   = path.join(root, 'repo'),
            agent = curatedAgent('open-fail', 'opencode'),
            spawn = install({agents: {'open-fail': agent}, creds: {}});

        fs.mkdirSync(cwd);
        FleetLifecycleService.instanceRoot       = path.join(root, 'instances');
        FleetLifecycleService.harnessBinaryPaths = {opencode: process.execPath};

        const launch       = FleetLifecycleService.resolveLaunch(agent, {cwd});
        const hookPath     = path.join(launch.instanceHome, 'write-wake-envelope.mjs');
        const envelopePath = path.join(launch.instanceHome, 'opencode', 'wake-envelope.json');
        let   hookCalls    = 0;

        fs.mkdirSync(path.dirname(envelopePath), {recursive: true});
        fs.writeFileSync(hookPath, '// generated test hook\n');
        fs.writeFileSync(envelopePath, '{"port":1234}\n');
        FleetLifecycleService.fetchFn = async () => { throw new Error('fetch leaked-secret-value') };
        FleetLifecycleService.openCodeHookExecFileFn = () => { hookCalls++ };

        FleetLifecycleService.start('open-fail', {cwd});
        expect(fs.existsSync(envelopePath)).toBe(false);

        spawn.calls[0].child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:45680\n'));

        await expect.poll(() => FleetLifecycleService.status('open-fail').wakeRoute?.state).toBe('degraded');
        const status = FleetLifecycleService.status('open-fail');

        expect(hookCalls).toBe(0);
        expect(fs.existsSync(envelopePath)).toBe(false);
        expect(status.running).toBe(true);
        expect(status.failureReason).toBe('OpenCode wake bootstrap failed during session creation');
        expect(JSON.stringify(status)).not.toContain('leaked-secret-value');

        FleetLifecycleService.processes.clear();
        fs.rmSync(root, {recursive: true, force: true});
    });

    test('curated codex-desktop derivation composes exact cwd, dual homes, typed auth, and direct packaged-main supervision', () => {
        const
            cwd   = '/srv/checkouts/peer-desktop/neomjs/neo',
            spawn = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: '/bin/sh'};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({
            available         : true,
            reason            : null,
            crashpadExecutable: '/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/browser_crashpad_handler'
        });
        FleetLifecycleService.codexDesktopCleanupFn = async () => ({terminated: [], escalated: []});

        const status       = FleetLifecycleService.start('desktop', {cwd});
        const {args, opts} = spawn.calls[0];

        expect(args).toEqual([
            `--user-data-dir=${opts.env.CODEX_ELECTRON_USER_DATA_PATH}`,
            `--open-project=${cwd}`
        ]);
        expect(opts.cwd).toBe(cwd);
        expect(opts.env.CODEX_HOME).toBe(status.authHome);
        expect(opts.env.CODEX_ELECTRON_USER_DATA_PATH).toContain('electron-profile');
        expect(opts.env.CODEX_SPARKLE_ENABLED).toBe('false');
        expect(opts.env.CODEX_THREAD_ID).toBeUndefined();
        expect(status.instanceHome).not.toBe(status.authHome);
        expect(status.launchCommand).toBe(process.execPath);
        expect(status.authCommand).toBe('/bin/sh');
        expect(status.authCommand).not.toBe(status.launchCommand);
        expect(status.authRequired).toBe(true);
    });

    test('codex-desktop places resident NL/GW capabilities in the supervised child env', async () => {
        const agent = {...curatedAgent('placement-seat', 'codex-desktop'), mcpServers: {
            'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': true
        }};
        const spawn = install({agents: {'placement-seat': agent}});
        FleetLifecycleService.instanceRoot = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: '/bin/sh'};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({available: true, crashpadExecutable: '/app/crashpad'});
        FleetLifecycleService.codexDesktopCleanupFn = async () => ({terminated: [], escalated: []});
        const requested = [];
        FleetLifecycleService.residentMcpEnvSource = key => {
            requested.push(key);
            return {NEO_PLANE_DATA_ROOT: path.join(DESKTOP_ROOT, 'plane'),
                ...(key === 'neural-link' ? {NEO_NL_LOG_PATH: path.join(DESKTOP_ROOT, 'plane/logs')} : {})};
        };
        await FleetLifecycleService.start('placement-seat', {cwd: '/managed/placement-seat/neomjs/neo'});
        expect(requested).toEqual(['neural-link', 'github-workflow']);
        expect(spawn.calls).toHaveLength(1);
        expect(spawn.calls[0].opts.env.NEO_PLANE_DATA_ROOT).toBe(path.join(DESKTOP_ROOT, 'plane'));
        expect(spawn.calls[0].opts.env.NEO_NL_LOG_PATH).toBe(path.join(DESKTOP_ROOT, 'plane/logs'));
        expect(spawn.calls[0].opts.env.GH_TOKEN).toBe(FIXTURE_PAT);
        expect(FleetLifecycleService.status('placement-seat').env).toBeUndefined();
        await FleetLifecycleService.stop('placement-seat');
    });

    test('codex-desktop refuses before capability probe/spawn when the final provisioned cwd is absent', () => {
        const spawn = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => {
            throw new Error('must not run');
        };

        expect(() => FleetLifecycleService.start('desktop')).toThrow(/cwd.*absolute provisioned checkout/);
        expect(spawn.calls).toHaveLength(0);
    });

    test('codex-desktop capability failure publishes unavailable and never spawns', () => {
        const spawn = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({available: false, reason: 'updater-disable-predicate-missing'});

        expect(() => FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'})).toThrow(/codex-desktop is unavailable.*updater-disable-predicate-missing/);
        expect(spawn.calls).toHaveLength(0);
        expect(FleetLifecycleService.status('desktop')).toMatchObject({
            state        : 'unavailable',
            running      : false,
            failureReason: 'updater-disable-predicate-missing'
        });
    });

    test('codex-desktop missing bundled CLI publishes unavailable before capability probing or spawn', () => {
        const spawn  = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});
        let   probed = false;

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: '/definitely/missing/codex'};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => {
            probed = true;
            return {available: true, crashpadExecutable: '/app/browser_crashpad_handler'};
        };

        expect(() => FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'})).toThrow(/bundled Codex CLI auth command is unavailable/);
        expect(probed).toBe(false);
        expect(spawn.calls).toHaveLength(0);
        expect(FleetLifecycleService.status('desktop')).toMatchObject({
            state        : 'unavailable',
            failureReason: 'bundled Codex CLI auth command is unavailable'
        });
    });

    test('codex-desktop child never inherits an ambient CODEX_THREAD_ID', () => {
        const
            previous = process.env.CODEX_THREAD_ID,
            spawn    = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({
            available         : true,
            crashpadExecutable: '/app/browser_crashpad_handler'
        });
        process.env.CODEX_THREAD_ID = 'ambient-thread-must-not-cross';

        try {
            FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'});
            expect(spawn.calls[0].opts.env.CODEX_THREAD_ID).toBeUndefined();
        } finally {
            if (previous === undefined) delete process.env.CODEX_THREAD_ID;
            else process.env.CODEX_THREAD_ID = previous;
        }
    });

    test('codex-desktop auth marker is scoped to the nested authHome, never the parent instanceHome', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-codex-desktop-auth-'));

        try {
            install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});
            FleetLifecycleService.instanceRoot       = root;
            FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
            FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({
                available         : true,
                crashpadExecutable: '/app/browser_crashpad_handler'
            });

            const started = FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'});

            fs.mkdirSync(started.instanceHome, {recursive: true});
            fs.writeFileSync(path.join(started.instanceHome, 'auth.json'), '{}');
            expect(FleetLifecycleService.status('desktop').authRequired).toBe(true);

            fs.mkdirSync(started.authHome, {recursive: true});
            fs.writeFileSync(path.join(started.authHome, 'auth.json'), '{}');
            expect(FleetLifecycleService.status('desktop').authRequired).toBe(false);
        } finally {
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    test('codex-desktop stop waits for exact-profile helper cleanup before reporting stopped', async () => {
        const spawn = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}}),
              calls = [];

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({
            available         : true,
            crashpadExecutable: '/app/browser_crashpad_handler'
        });
        FleetLifecycleService.codexDesktopCleanupFn = async options => {
            calls.push(options);
            await Promise.resolve();
            return {terminated: [1, 2], escalated: []};
        };

        FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'});
        const stopped = await FleetLifecycleService.stop('desktop');

        expect(spawn.calls[0].child.signals).toContain('SIGTERM');
        expect(calls).toHaveLength(1);
        expect(calls[0].electronProfile).toContain('electron-profile');
        expect(stopped).toMatchObject({success: true, state: 'stopped'});
        expect(FleetLifecycleService.status('desktop').state).toBe('stopped');
    });

    test('codex-desktop stop joins helper finalization already started by a natural main exit', async () => {
        const spawn = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});
        let releaseCleanup;

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({
            available         : true,
            crashpadExecutable: '/app/browser_crashpad_handler'
        });
        FleetLifecycleService.codexDesktopCleanupFn = () => new Promise(resolve => { releaseCleanup = resolve });

        FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'});
        spawn.calls[0].child.emit('exit', 0, null);
        await Promise.resolve();

        expect(FleetLifecycleService.status('desktop').state).toBe('stopping');
        expect(() => FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'})).toThrow(/still being finalized/);
        expect(spawn.calls).toHaveLength(1);

        let   settled = false;
        const stop    = FleetLifecycleService.stop('desktop').then(result => {
            settled = true;
            return result;
        });

        await Promise.resolve();
        expect(settled).toBe(false);

        releaseCleanup({terminated: [], escalated: []});

        await expect(stop).resolves.toMatchObject({success: true, state: 'stopped'});
    });

    test('codex-desktop ambiguous helper ownership fails stop status instead of broadening cleanup, and a subsequent start re-proves and spawns without a Fleet restart (#1074 AC-1)', async () => {
        const spawn           = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});
        let   cleanupAttempts = 0;

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({
            available         : true,
            crashpadExecutable: '/app/browser_crashpad_handler'
        });
        FleetLifecycleService.codexDesktopCleanupFn = async () => {
            if (++cleanupAttempts === 1) throw new Error('cleanupCodexDesktopCrashpad: ambiguous profile-owned process identity (pid 4242); refusing cleanup.');
            return {terminated: [], escalated: []};
        };

        FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'});
        const stopped = await FleetLifecycleService.stop('desktop');

        expect(stopped).toMatchObject({success: false, state: 'failed', cleanupUnresolved: true});
        // the refusal is worded for the operator; only its caller's name stays out of the status
        expect(FleetLifecycleService.status('desktop').failureReason).toBe('Codex Desktop helper cleanup failed: ambiguous profile-owned process identity (pid 4242); refusing cleanup.');

        await expect(FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'})).resolves.toMatchObject({
            state            : 'running',
            cleanupUnresolved: false,
            failureReason    : null
        });
        expect(cleanupAttempts).toBe(2);
        expect(spawn.calls).toHaveLength(2);
    });

    test('a recovered codex-desktop seat that exited owing its helper cleanup is not held as alive: the next start runs the cleanup once and spawns', async () => {
        const spawn        = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});
        const instanceHome = path.join(DESKTOP_ROOT, 'desktop', 'harness', 'codex-desktop'), cleanups = [];

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
        // the helper is found only from the app the seat was started with
        FleetLifecycleService.codexDesktopCapabilityProbeFn = ({binaryPath}) => ['/app/ChatGPT', process.execPath].includes(binaryPath)
            ? {available: true, crashpadExecutable: '/app/browser_crashpad_handler'} : {available: false};
        FleetLifecycleService.codexDesktopCleanupFn         = async options => { cleanups.push(options); return {terminated: [], escalated: []} };
        // the seat's pid is gone at the next Fleet boot; the new Start's process reads live
        FleetLifecycleService.processInspectFn = pid => pid === 4242 ? null : {startedAt: 'Thu Oct  1 09:05:00 2026', command: process.execPath};
        FleetLifecycleService.processSignalFn  = pid => { if (pid === 4242) throw Object.assign(new Error('no such process'), {code: 'ESRCH'}) };
        // the journal the previous Fleet left: the seat stopped, its helper cleanup unproved; the saved Start
        // in the seat runtime record's own shape (`launchCommand` is one absolute path, the profile its own arg)
        FleetLifecycleService.getLaunchAdmission = () => ({
            journal: {previous: {handoffProved: false, snapshot: {generations: [], seats: [{
                state: 'stopped', ownershipUnresolved: true, cleanupUnresolved: true,
                start: {agentId: 'desktop', harnessType: 'codex-desktop', instanceHome, pid: 4242, startedAt: 'Thu Oct  1 09:00:00 2026',
                    launchCommand: '/app/ChatGPT', profileArg: `--user-data-dir=${instanceHome}/electron-profile`,
                    runtime      : {directory: '/runtime'}, admissionGeneration: 'generation'}
            }]}}},
            recover: async () => [],
            persistAdmission() {}
        });
        try {
            await FleetLifecycleService.recoverRuntimeCustodyUnderGuard({verifyRuntime: async () => null}, null);
        } finally {
            delete FleetLifecycleService.getLaunchAdmission
        }

        expect(FleetLifecycleService.processes.get('desktop')).toMatchObject({ownershipUnresolved: false, cleanupUnresolved: true,
            electronProfile: path.join(instanceHome, 'electron-profile'), launchCommand: '/app/ChatGPT'});
        await expect(FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'})).resolves.toMatchObject({
            state: 'running', cleanupUnresolved: false
        });
        expect(cleanups).toEqual([{electronProfile: path.join(instanceHome, 'electron-profile'), crashpadExecutable: '/app/browser_crashpad_handler'}]);
        expect(spawn.calls).toHaveLength(1);
    });

    test('codex-desktop start refuses with the live-helper or process-table reason when helper cleanup keeps failing, and status carries cleanupUnresolved + failureReason (#1074 AC-2)', async () => {
        for (const [errorMessage, expectedReason] of [
            [
                'cleanupCodexDesktopCrashpad: ambiguous profile-owned process identity (pid 4242); refusing cleanup.',
                'Codex Desktop helper cleanup failed: ambiguous profile-owned process identity (pid 4242); refusing cleanup.'
            ],
            [
                'cleanupCodexDesktopCrashpad: 1 exact-profile helper process(es) (pid 4242) survived SIGKILL.',
                'Codex Desktop helper cleanup failed: 1 exact-profile helper process(es) (pid 4242) survived SIGKILL.'
            ],
            [
                'inspectCodexDesktopCrashpadProcesses: process-table inspection unavailable; ownership is ambiguous.',
                'Codex Desktop helper cleanup failed: process-table inspection unavailable; ownership is ambiguous.'
            ]
        ]) {
            const spawn      = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});
            let   shouldFail = true;

            FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
            FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
            FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({
                available         : true,
                crashpadExecutable: '/app/browser_crashpad_handler'
            });
            FleetLifecycleService.codexDesktopCleanupFn = async () => {
                if (shouldFail) throw new Error(errorMessage);
                return {terminated: [], escalated: []};
            };

            FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'});
            const stopped = await FleetLifecycleService.stop('desktop');

            expect(stopped).toMatchObject({success: false, state: 'failed', cleanupUnresolved: true});

            await expect(FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'})).rejects.toThrow(
                `FleetLifecycleService.start: refusing to spawn agent 'desktop' while Codex Desktop helper ownership is unresolved after a lifecycle failure (${expectedReason}).`
            );
            expect(spawn.calls).toHaveLength(1);
            expect(FleetLifecycleService.status('desktop')).toMatchObject({
                state            : 'failed',
                cleanupUnresolved: true,
                failureReason    : expectedReason
            });

            shouldFail = false;
            await expect(FleetLifecycleService.stop('desktop')).resolves.toMatchObject({success: true, state: 'stopped', cleanupUnresolved: false});
        }
    });

    test('a cleanup failure reaches the status as its refusal\'s words or its system code, never another message; the Fleet log keeps the cause', async () => {
        const
            canary   = '/Users/private-canary/profile',
            logError = console.error,
            logged   = [],
            inspect  = new Error('inspectCodexDesktopCrashpadProcesses: process-table inspection unavailable; ownership is ambiguous.', {cause: new Error(`pgrep failed under ${canary}`)}),
            unworded = new Error(`helper scan broke under ${canary}`);

        console.error = (...args) => logged.push(...args);

        try {
            for (const [failure, reason] of [
                [inspect,                                                 'Codex Desktop helper cleanup failed: process-table inspection unavailable; ownership is ambiguous.'],
                [Object.assign(new Error('kill EPERM'), {code: 'EPERM'}), 'Codex Desktop helper cleanup failed: EPERM'],
                [unworded,                                                'Codex Desktop helper cleanup failed; the Fleet log names the cause']
            ]) {
                install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});
                FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
                FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
                FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({available: true, crashpadExecutable: '/app/browser_crashpad_handler'});
                FleetLifecycleService.codexDesktopCleanupFn         = async () => { throw failure };

                FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'});
                await FleetLifecycleService.stop('desktop');

                expect(FleetLifecycleService.status('desktop').failureReason, reason).toBe(reason);
                expect(JSON.stringify(FleetLifecycleService.status('desktop')), reason).not.toContain('private-canary')
            }

            // the unworded message and the refusal's own cause are kept where only the operator reads them
            expect(logged).toContain(unworded);
            expect(logged).toContain(inspect)
        } finally {
            console.error = logError
        }
    });

    test('codex-desktop child error after spawn preserves stop authority until helper cleanup succeeds', async () => {
        const spawn = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({
            available         : true,
            crashpadExecutable: '/app/browser_crashpad_handler'
        });
        FleetLifecycleService.codexDesktopCleanupFn = async () => ({terminated: [], escalated: []});

        FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'});
        spawn.calls[0].child.emit('error', new Error('synthetic child error'));

        expect(FleetLifecycleService.status('desktop')).toMatchObject({state: 'failed', cleanupUnresolved: true});
        expect(() => FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'})).toThrow(/unresolved after a lifecycle failure/);

        await expect(FleetLifecycleService.stop('desktop')).resolves.toMatchObject({state: 'stopped', cleanupUnresolved: false});
    });

    test('curated claude-code derivation pins strict per-home MCP config plus stream-json mode', () => {
        const spawn = install({agents: {c2: curatedAgent('c2', 'claude-code')}, creds: {}});
        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'claude-code': process.execPath};

        FleetLifecycleService.start('c2');

        const {args, opts} = spawn.calls[0];
        expect(args).toEqual([
            '--mcp-config', path.join(FleetLifecycleService.instanceRoot, 'c2', 'harness', 'claude-code', 'mcp-config.json'),
            '--strict-mcp-config',
            '--input-format', 'stream-json',
            '--output-format', 'stream-json',
            '--print',
            '--verbose'
        ]);
        expect(Object.keys(opts.env)).toContain('CLAUDE_CONFIG_DIR');
    });

    test('SECURITY: the child env is the minimal allowlist — an ambient parent secret NEVER crosses into a peer', () => {
        process.env.NEO_TEST_AMBIENT_SECRET = 'sk_parent_secret';
        try {
            const spawn = install({agents: {a: agentDef('a')}, creds: {}});
            FleetLifecycleService.start('a');

            const env = spawn.calls[0].opts.env;
            expect(env.NEO_TEST_AMBIENT_SECRET).toBeUndefined();  // a peer cannot inherit parent secrets
            expect(env.PATH).toBe(process.env.PATH);              // benign runtime vars DO cross (the allowlist)
            expect(env.GH_TOKEN).toBe(FIXTURE_PAT);               // the agent's own PAT, never the parent's GH_TOKEN
            expect(env.NEO_MCP_REMOTE_TOKEN).toBeUndefined();     // no selected plane credential ⇒ remote slot stays empty
        } finally {
            delete process.env.NEO_TEST_AMBIENT_SECRET;
        }
    });

    test('SECURITY: codex-desktop never inherits the packaged parent Node execution mode', () => {
        const previous = process.env.ELECTRON_RUN_AS_NODE;
        const spawn    = install({agents: {desktop: curatedAgent('desktop', 'codex-desktop')}, creds: {}});

        FleetLifecycleService.instanceRoot       = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'codex-desktop': process.execPath, codex: process.execPath};
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({
            available         : true,
            crashpadExecutable: '/app/browser_crashpad_handler'
        });
        process.env.ELECTRON_RUN_AS_NODE = '1';

        try {
            FleetLifecycleService.start('desktop', {cwd: '/srv/checkouts/desktop'});
            expect(spawn.calls).toHaveLength(1);
            expect(spawn.calls[0].opts.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
        } finally {
            if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
            else process.env.ELECTRON_RUN_AS_NODE = previous;
        }
    });

    test('SECURITY: a launch env naming a reserved slot is rejected fail-fast, before any secret is minted', () => {
        install({agents: {a: agentDef('a', {metadata: {launch: {command: 'x', args: [], env: {NEO_AGENT_IDENTITY: 'spoofed'}}}})}, creds: {}});
        expect(() => FleetLifecycleService.start('a')).toThrow(/collides with a reserved env slot/);
    });

    test('SECURITY: a prototype-mutating launch env key is rejected, never assigned', () => {
        // JSON.parse creates `__proto__` as an OWN key — exactly what registry-authored JSON yields
        const launch = JSON.parse('{"command": "x", "args": [], "env": {"__proto__": "polluted"}}');
        install({agents: {a: agentDef('a', {metadata: {launch}})}, creds: {}});
        expect(() => FleetLifecycleService.start('a')).toThrow(/prototype-mutating key/);
    });

    test('every FM spawn binds NEO_AGENT_IDENTITY to githubUsername, never the per-instance fleet id', () => {
        const spawn = install({
            agents: {
                'codex-2': agentDef('codex-2', {githubUsername: 'neo-gpt'})
            },
            creds: {}
        });

        FleetLifecycleService.start('codex-2');

        expect(spawn.calls[0].opts.env.NEO_AGENT_IDENTITY).toBe('neo-gpt');
    });

    test('a start given the seat\'s Git identity names it as author and committer in the child env', () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {}});

        FleetLifecycleService.start('a', {gitIdentity: {name: 'Seat Agent', email: 'seat@example.test'}});

        expect(spawn.calls[0].opts.env).toMatchObject({
            GIT_AUTHOR_NAME    : 'Seat Agent',
            GIT_AUTHOR_EMAIL   : 'seat@example.test',
            GIT_COMMITTER_NAME : 'Seat Agent',
            GIT_COMMITTER_EMAIL: 'seat@example.test'
        });
    });

    test('SECURITY: a launch env naming a Git identity slot is rejected fail-fast', () => {
        install({agents: {a: agentDef('a', {metadata: {launch: {command: 'x', args: [], env: {GIT_AUTHOR_EMAIL: 'spoofed@example.test'}}}})}, creds: {}});
        expect(() => FleetLifecycleService.start('a')).toThrow(/collides with a reserved env slot/);
    });

    test('the stdio topology holds stdin open as a pipe — the liveness contract for CLI harnesses', () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {}});
        FleetLifecycleService.start('a');
        expect(spawn.calls[0].opts.stdio).toEqual(['pipe', 'ignore', 'pipe']);
    });

    test('start fails loud (pre-spawn, pre-secret) on a path-shaped binary that does not exist', () => {
        install({agents: {ghostbin: curatedAgent('ghostbin')}, creds: {}});
        FleetLifecycleService.instanceRoot       = os.tmpdir();
        FleetLifecycleService.harnessBinaryPaths = {codex: '/definitely/not/a/real/binary'};
        expect(() => FleetLifecycleService.start('ghostbin')).toThrow(/harness binary .* not found/);
    });

    test('a remote start launches the exact binary snapshot carried by its capability proof', () => {
        const spawn = install({agents: {remote: curatedAgent('remote')}, creds: {}});

        FleetLifecycleService.instanceRoot       = os.tmpdir();
        FleetLifecycleService.harnessBinaryPaths = {codex: '/mutated/after-capability-probe'};

        FleetLifecycleService.start('remote', {
            remoteMcpCapability: {
                harnessType     : 'codex',
                binaryPath      : process.execPath,
                launchBinaryPath: process.execPath
            }
        });

        expect(spawn.calls).toHaveLength(1);
        expect(spawn.calls[0].command).toBe(process.execPath)
    });

    test('a malformed or cross-family capability proof rejects before spawn', () => {
        const spawn = install({agents: {remote: curatedAgent('remote')}, creds: {}});

        FleetLifecycleService.instanceRoot = os.tmpdir();

        expect(() => FleetLifecycleService.start('remote', {
            remoteMcpCapability: {
                harnessType     : 'claude-code',
                binaryPath      : process.execPath,
                launchBinaryPath: process.execPath
            }
        })).toThrow(/invalid remote MCP capability proof/);
        expect(spawn.calls).toEqual([])
    });

    test('authRequired surfaces the LIVE per-home auth-marker state for curated launches — and flips without a restart', () => {
        const root  = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-auth-')),
              spawn = install({agents: {peer2: curatedAgent('peer2')}, creds: {}});
        FleetLifecycleService.instanceRoot       = root;
        FleetLifecycleService.harnessBinaryPaths = {codex: process.execPath};  // any real path-shaped binary passes preflight

        FleetLifecycleService.start('peer2');

        const
            home   = spawn.calls[0].opts.env.CODEX_HOME,
            status = FleetLifecycleService.status('peer2');

        expect(status.authRequired).toBe(true);  // fresh home: login pending
        expect(status.instanceHome).toBe(home); // exact non-secret owner path for the login handoff
        expect(status.launchCommand).toBe(process.execPath); // actual AiConfig/lifecycle binary, not PATH

        fs.mkdirSync(home, {recursive: true});
        fs.writeFileSync(path.join(home, 'auth.json'), '{}');

        expect(FleetLifecycleService.status('peer2').authRequired).toBe(false); // marker present: recomputed live

        fs.rmSync(root, {recursive: true, force: true});
    });

    test('a seat whose last turn failed on an auth error reads authRequired from its listener record; any other failure stays unknown', () => {
        // A Desktop seat has no auth marker, so its sign-in state read null even while it was signed out.
        // The engine's own StopFailure error, kept in the seat's listener record, is the first positive evidence.
        const
            homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-listener-')),
            dir     = path.join(homeDir, LISTENER_STATE_RELATIVE),
            write   = (login, content) => fs.writeFileSync(path.join(dir, `${login}.json`), content);

        fs.mkdirSync(dir, {recursive: true});
        write('neo-signed-out',   JSON.stringify({failure: {error: 'authentication_failed', count: 1}}));
        write('neo-rate-limited', JSON.stringify({failure: {error: 'rate_limit', count: 2}}));
        write('neo-healthy',      JSON.stringify({watermark: 10}));
        write('neo-garbled',      '{not json');

        expect(FleetLifecycleService.authRequiredFromListener('neo-signed-out', {homeDir})).toBe(true);
        expect(FleetLifecycleService.authRequiredFromListener('@neo-signed-out', {homeDir})).toBe(true);

        for (const login of ['neo-rate-limited', 'neo-healthy', 'neo-garbled', 'neo-absent', null]) {
            expect(FleetLifecycleService.authRequiredFromListener(login, {homeDir}), String(login)).toBe(null)
        }

        fs.rmSync(homeDir, {recursive: true, force: true});
    });

    test('status() lets a recorded auth failure outrank a credentials file, and a healthy seat keeps what its marker says', () => {
        // A CLI credentials file proves a credential exists, not that it works: the marker answered false and
        // the listener's authentication_failed was never read.
        const
            homeDir   = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-status-auth-')),
            authHome  = path.join(homeDir, 'auth-home'),
            listeners = path.join(homeDir, LISTENER_STATE_RELATIVE),
            original  = FleetLifecycleService.authRequiredFromListener;

        fs.mkdirSync(authHome, {recursive: true});
        fs.writeFileSync(path.join(authHome, '.credentials.json'), '{}');
        fs.mkdirSync(listeners, {recursive: true});
        FleetLifecycleService.authRequiredFromListener = identity => original.call(FleetLifecycleService, identity, {homeDir});

        try {
            install({agents: {a: agentDef('a')}, creds: {}});
            FleetLifecycleService.start('a');

            const record    = FleetLifecycleService.processes.get('a'),
                  authAfter = (harnessType, listener) => {
                      fs.writeFileSync(path.join(listeners, 'neo-seat.json'), JSON.stringify(listener));
                      Object.assign(record, {harnessType, authHome, runtimeStart: {identity: '@neo-seat'}});

                      return FleetLifecycleService.status('a').authRequired
                  };

            expect(authAfter('claude-code',    {failure: {error: 'authentication_failed', count: 1}})).toBe(true);
            expect(authAfter('claude-code',    {watermark: 10})).toBe(false);
            expect(authAfter('claude-desktop', {failure: {error: 'authentication_failed', count: 1}})).toBe(true);
            expect(authAfter('claude-desktop', {watermark: 10})).toBe(null)
        } finally {
            FleetLifecycleService.authRequiredFromListener = original;
            fs.rmSync(homeDir, {recursive: true, force: true})
        }
    });

    test('the version probe runs under the SAME minimal env as the supervised child — no ambient-secret leak through the auxiliary subprocess', () => {
        const spawn     = install({agents: {a: agentDef('a')}, creds: {}}),
              execCalls = [];

        FleetLifecycleService.execFileFn = (command, args, opts) => execCalls.push({command, args, opts});

        FleetLifecycleService.start('a');

        expect(execCalls).toHaveLength(1);
        expect(execCalls[0].args).toEqual(['--version']);
        // identity, not similarity: the probe must receive the exact child-env object — a probe
        // built from process.env would carry every ambient provider secret to the probed binary
        expect(execCalls[0].opts.env).toBe(spawn.calls[0].opts.env);
    });

    test('a BARE command missing from the child PATH fails synchronously — never a transient running/pid:null state', () => {
        const spawn = install({agents: {ghost: {id: 'ghost', githubUsername: 'ghost', harnessType: 'codex', metadata: {launch: {
            command: 'definitely-not-a-real-harness-xyz',
            args   : [],
            env    : {}
        }}}}, creds: {}});

        expect(() => FleetLifecycleService.start('ghost')).toThrow(/harness binary .* not found/);
        expect(spawn.calls).toHaveLength(0);                        // preflight fired BEFORE any spawn
        expect(FleetLifecycleService.isRunning('ghost')).toBe(false);
        expect(FleetLifecycleService.processes.has('ghost')).toBe(false);   // no zombie/false-running record
    });

    test('a bare command that DOES resolve on the child PATH passes preflight', () => {
        const spawn = install({agents: {bare: {id: 'bare', githubUsername: 'bare', harnessType: 'codex', metadata: {launch: {
            command: 'node',
            args   : ['--version'],
            env    : {}
        }}}}, creds: {}});

        FleetLifecycleService.start('bare');

        expect(spawn.calls).toHaveLength(1);
        expect(FleetLifecycleService.isRunning('bare')).toBe(true);
    });

    test('EXECUTABILITY, not existence: a mode-0644 PATH candidate fails synchronously — no record, no async permission-flip', () => {
        // the exact falsifier shape: a real file that EXISTS on the child PATH but is not
        // executable — an existence-only preflight passes it, publishes running/pid:null, then
        // flips to failed on the child's asynchronous permission error
        const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-noexec-'));
        fs.writeFileSync(path.join(binDir, 'plainfile-harness'), '#!/bin/sh\nexit 0\n', {mode: 0o644});

        const spawn = install({agents: {noexec: {id: 'noexec', githubUsername: 'noexec', harnessType: 'codex', metadata: {launch: {
            command: 'plainfile-harness',
            args   : [],
            env    : {PATH: binDir}
        }}}}, creds: {}});

        expect(() => FleetLifecycleService.start('noexec')).toThrow(/not found or not executable/);
        expect(spawn.calls).toHaveLength(0);
        expect(FleetLifecycleService.processes.has('noexec')).toBe(false);

        fs.rmSync(binDir, {recursive: true, force: true});
    });

    test('REAL-PROCESS child-cwd resolution: a relative ./bin command under opts.cwd preflights AND spawns consistently', async () => {
        // spawn-equivalence end-to-end: the resolver accepts the relative command against the
        // CHILD's cwd, and the real spawn (which chdirs before exec) resolves it identically —
        // the child stays alive on the held-open stdin pipe, then stops on SIGTERM
        const childCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-relcwd-'));
        fs.mkdirSync(path.join(childCwd, 'bin'));
        fs.writeFileSync(path.join(childCwd, 'bin', 'h'), '#!/bin/sh\ncat\n', {mode: 0o755});

        install({agents: {rel: {id: 'rel', githubUsername: 'rel', harnessType: 'codex', metadata: {launch: {
            command: './bin/h',
            args   : [],
            env    : {}
        }}}}, creds: {}});
        FleetLifecycleService.spawnFn = null;   // the REAL child_process.spawn

        FleetLifecycleService.start('rel', {cwd: childCwd});

        await new Promise(resolve => setTimeout(resolve, 300));
        expect(FleetLifecycleService.isRunning('rel')).toBe(true);

        const stopped = await FleetLifecycleService.stop('rel');
        expect(stopped.success).toBe(true);

        fs.rmSync(childCwd, {recursive: true, force: true});
    });

    test('REAL-PROCESS relative child PATH: spawn and version probe reuse the same resolved executable', async () => {
        const childCwd       = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-relpath-')),
              executablePath = path.join(childCwd, 'bin', 'h'),
              processCalls   = {spawn: [], execFile: []};

        fs.mkdirSync(path.dirname(executablePath));
        fs.writeFileSync(executablePath, '#!/bin/sh\nif [ "$1" = "--version" ]; then\n    echo relpath-v1\n    exit 0\nfi\nIFS= read -r line\n', {mode: 0o755});

        install({agents: {relpath: {id: 'relpath', githubUsername: 'relpath', harnessType: 'codex', metadata: {launch: {
            command: 'h',
            args   : [],
            env    : {PATH: 'bin'}
        }}}}, creds: {}});
        FleetLifecycleService.spawnFn = (command, args, opts) => {
            processCalls.spawn.push({command, args, opts});
            return spawn(command, args, opts);
        };
        FleetLifecycleService.execFileFn = (command, args, opts, callback) => {
            processCalls.execFile.push({command, args, opts});
            return execFile(command, args, opts, callback);
        };

        try {
            FleetLifecycleService.start('relpath', {cwd: childCwd});

            await expect.poll(() => FleetLifecycleService.status('relpath').binaryVersion).toBe('relpath-v1');
            expect(FleetLifecycleService.isRunning('relpath')).toBe(true);
            expect(processCalls.spawn).toHaveLength(1);
            expect(processCalls.execFile).toHaveLength(1);
            expect(processCalls.spawn[0].command).toBe(executablePath);
            expect(processCalls.execFile[0].command).toBe(executablePath);
        } finally {
            if (FleetLifecycleService.isRunning('relpath')) await FleetLifecycleService.stop('relpath');
            fs.rmSync(childCwd, {recursive: true, force: true});
        }
    });

    test('REAL-PROCESS liveness falsifier: the service topology keeps an actual child alive; SIGTERM stops it', async () => {
        // Through the service's EXACT spawn path (no stub): a real `node` child that only survives
        // if stdin stays open — precisely the property the harness CLIs demand. A regression to
        // stdio 'ignore' makes this child exit instantly and the assertion below fail.
        install({agents: {live: {id: 'live', githubUsername: 'live', harnessType: 'codex', metadata: {launch: {
            command: process.execPath,
            args   : ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'],
            env    : {}
        }}}}, creds: {}});
        FleetLifecycleService.spawnFn = null;  // the REAL child_process.spawn

        FleetLifecycleService.start('live');

        await new Promise(resolve => setTimeout(resolve, 400));
        expect(FleetLifecycleService.isRunning('live')).toBe(true);             // alive BECAUSE stdin is a held pipe

        const stopped = await FleetLifecycleService.stop('live');
        expect(stopped.success).toBe(true);
        expect(FleetLifecycleService.isRunning('live')).toBe(false);
    });
});

test.describe('Neo.ai.services.fleet.FleetLifecycleService — remote MCP capability admission', () => {
    test('Antigravity Start context snapshots only benign env and reuses its measured runtime proof', async () => {
        const
            root        = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-antigravity-context-')),
            binDir      = path.join(root, 'bin'),
            binary      = path.join(binDir, 'antigravity'),
            home        = path.join(root, 'seat-home'),
            envKeys     = ['HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'],
            priorEnv    = Object.fromEntries(envKeys.map(key => [key, process.env[key]])),
            secretKey   = 'NEO_TEST_ANTIGRAVITY_CONTEXT_SECRET',
            priorSecret = process.env[secretKey],
            spawn       = install({agents: {seat: agentDef('seat', {harnessType:'antigravity', metadata:{}})}}),
            probeCalls  = [];
        let runtime = {available:true, reason:null, fingerprints:{buildVersion:'measured-fixture'}};

        fs.mkdirSync(binDir, {recursive:true});
        fs.symlinkSync(process.execPath, binary);
        for (const key of envKeys) delete process.env[key];
        process.env.HOME = home;
        process.env.PATH = binDir;
        process.env[secretKey] = 'never-snapshotted';
        FleetLifecycleService.harnessBinaryPaths = {antigravity:'antigravity'};
        FleetLifecycleService.antigravityRuntimeProbeFn = async options => { probeCalls.push(options); return runtime };

        try {
            const agent   = FleetLifecycleService.getRegistry().getDefinition('seat');
            const context = await FleetLifecycleService.resolveAntigravityStartContext(agent);

            expect(context).toMatchObject({
                capability:{harnessType:'antigravity', binaryPath:binary, launchBinaryPath:binary, nativeRuntime:runtime},
                processEnvironment:{HOME:home, PATH:binDir},
                registryDirectory:path.join(home, '.gemini', 'config', 'projects')
            });
            expect(Object.keys(context.processEnvironment).sort()).toEqual(['HOME', 'PATH']);
            expect(context.processEnvironment[secretKey]).toBeUndefined();
            expect(probeCalls).toEqual([{selectedBinaryPath:binary}]);
            expect(fs.existsSync(path.join(root, 'instances'))).toBe(false);

            runtime = {available:false, reason:'unsupported-app-version'};
            await expect(FleetLifecycleService.resolveAntigravityStartContext(agent))
                .rejects.toThrow(/unsupported-app-version/);
            expect(spawn.calls).toHaveLength(0)
        } finally {
            for (const [key, value] of Object.entries(priorEnv)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            if (priorSecret === undefined) delete process.env[secretKey];
            else process.env[secretKey] = priorSecret;
            fs.rmSync(root, {recursive:true, force:true})
        }
    });

    test('Antigravity context refuses a missing absolute HOME before probing the selected binary', async () => {
        const
            root      = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-antigravity-home-')),
            binDir    = path.join(root, 'bin'),
            binary    = path.join(binDir, 'antigravity'),
            priorHome = process.env.HOME,
            priorPath = process.env.PATH,
            agent     = agentDef('seat', {harnessType:'antigravity', metadata:{}}),
            spawn     = install({agents: {seat:agent}});

        fs.mkdirSync(binDir, {recursive:true});
        fs.symlinkSync(process.execPath, binary);
        delete process.env.HOME;
        process.env.PATH = binDir;
        FleetLifecycleService.harnessBinaryPaths = {antigravity:'antigravity'};
        let probes = 0;
        FleetLifecycleService.antigravityRuntimeProbeFn = async () => { probes++; return {available:true} };

        try {
            await expect(FleetLifecycleService.resolveAntigravityStartContext(agent))
                .rejects.toThrow(/absolute HOME is required/);
            expect(probes).toBe(0);
            expect(spawn.calls).toHaveLength(0)
        } finally {
            if (priorHome === undefined) delete process.env.HOME;
            else process.env.HOME = priorHome;
            if (priorPath === undefined) delete process.env.PATH;
            else process.env.PATH = priorPath;
            fs.rmSync(root, {recursive:true, force:true})
        }
    });

    test('Start uses a validated resolved process environment while default launches still snapshot the parent', async () => {
        const
            root      = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-resolved-process-env-')),
            spawn     = install({agents: {seat:agentDef('seat')}, creds:{seat:'fixture-pat'}}),
            priorHome = process.env.HOME,
            priorPath = process.env.PATH;

        process.env.HOME = path.join(root, 'parent-home');
        process.env.PATH = '/parent/path';
        FleetLifecycleService.harnessBinaryPaths = {codex:process.execPath};

        try {
            FleetLifecycleService.start('seat', {resolvedProcessEnvironment:{HOME:path.join(root, 'resolved-home'), PATH:'/resolved/path', LANG:'C'}});
            expect(spawn.calls[0].opts.env).toMatchObject({HOME:path.join(root, 'resolved-home'), PATH:'/resolved/path', LANG:'C'});
            expect(spawn.calls[0].opts.env.GH_TOKEN).toBe('fixture-pat');
            await FleetLifecycleService.stop('seat');

            FleetLifecycleService.start('seat');
            expect(spawn.calls[1].opts.env).toMatchObject({HOME:path.join(root, 'parent-home'), PATH:'/parent/path'});
            await FleetLifecycleService.stop('seat');

            for (const invalid of [
                {HOME:'/seat/home', GH_TOKEN:'forbidden'},
                {HOME:'/seat/home', PATH:42}
            ]) {
                expect(() => FleetLifecycleService.start('seat', {resolvedProcessEnvironment:invalid}))
                    .toThrow(/resolvedProcessEnvironment contains an invalid/)
            }
            expect(spawn.calls).toHaveLength(2)
        } finally {
            if (priorHome === undefined) delete process.env.HOME;
            else process.env.HOME = priorHome;
            if (priorPath === undefined) delete process.env.PATH;
            else process.env.PATH = priorPath;
            fs.rmSync(root, {recursive:true, force:true})
        }
    });

    test('snapshotAmbientProcessEnvironment appends Homebrew and local bin directories to stripped launchd GUI PATHs without duplication and leaves non-launchd PATHs unchanged', () => {
        const priorPath = process.env.PATH;

        try {
            process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
            expect(FleetLifecycleService.snapshotAmbientProcessEnvironment().PATH)
                .toBe('/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin');

            process.env.PATH = '/Applications/Neo Harness.app/Contents/Resources/organism/shims:/Applications/Neo Harness.app/Contents/Resources/organism/node_modules/.bin:/usr/bin:/bin:/usr/sbin:/sbin';
            expect(FleetLifecycleService.snapshotAmbientProcessEnvironment().PATH)
                .toBe('/Applications/Neo Harness.app/Contents/Resources/organism/shims:/Applications/Neo Harness.app/Contents/Resources/organism/node_modules/.bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin');

            process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin';
            expect(FleetLifecycleService.snapshotAmbientProcessEnvironment().PATH)
                .toBe('/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin');

            process.env.PATH = '/Users/me/bin:/usr/bin:/bin:/usr/sbin:/sbin';
            expect(FleetLifecycleService.snapshotAmbientProcessEnvironment().PATH)
                .toBe('/Users/me/bin:/usr/bin:/bin:/usr/sbin:/sbin');
        } finally {
            if (priorPath === undefined) delete process.env.PATH;
            else process.env.PATH = priorPath;
        }
    });

    test('Claude Desktop native Code-tab transport needs no command bridge', async () => {
        install();
        FleetLifecycleService.harnessBinaryPaths = {'claude-desktop': process.execPath};
        const proof = await FleetLifecycleService.assertRemoteMcpCapability({
            id: 'seat-claude-desktop', harnessType: 'claude-desktop'
        }, {mainCheckout: '/missing/bridge-root', nodePath: '/missing/node'});
        expect(proof).toEqual({harnessType: 'claude-desktop', binaryPath: process.execPath, launchBinaryPath: process.execPath});
    });

    test('Desktop child env carries only enabled resident capabilities and never a parent credential', async () => {
        const spawnStub = install({agents: {a: agentDef('a', {harnessType: 'claude-desktop', metadata: {}})}});
        FleetLifecycleService.instanceRoot = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'claude-desktop': process.execPath};
        const calls = [];
        FleetLifecycleService.residentMcpEnvSource = key => {
            calls.push(key);
            return {NEO_PLANE_DATA_ROOT: path.join(DESKTOP_ROOT, 'plane'), NEO_CHROMA_PORT: '3456'};
        };
        await FleetLifecycleService.start('a', {cwd: CHECKOUT});
        expect(calls).toEqual(['memory-core', 'knowledge-base', 'neural-link', 'github-workflow']);
        const env = spawnStub.calls[0].opts.env;
        expect(env.NEO_PLANE_DATA_ROOT).toBe(path.join(DESKTOP_ROOT, 'plane'));
        expect(env.NEO_CHROMA_PORT).toBe('3456');
        expect(env.GH_TOKEN).toBe(FIXTURE_PAT);
        expect(env.NEO_AGENT_IDENTITY).toBe('a');
        await FleetLifecycleService.stop('a');
        FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_DATA_ROOT: path.join(DESKTOP_ROOT, 'plane'), GH_TOKEN: 'parent-token'});
        expect(() => FleetLifecycleService.start('a', {cwd: CHECKOUT})).toThrow(/reserved resident MCP/);
        expect(spawnStub.calls).toHaveLength(1);
    });

    test('default resident producer exports declaring metadata without another env resolver', () => {
        install();
        FleetLifecycleService.residentMcpEnvSource = null;
        const records = FleetLifecycleService.resolveResidentMcpEnvironment({id: 'a', harnessType: 'claude-desktop', mcpServers: null});
        expect(Object.keys(records)).toEqual(['memory-core', 'knowledge-base', 'neural-link', 'github-workflow']);
        expect(records['memory-core'].NEO_PLANE_DATA_ROOT).toBe(AiConfig.plane.dataRoot);
        expect(Object.keys(records['memory-core'])).toContain('NEO_MEMORY_WAL_DIR');
        expect(Object.keys(records['knowledge-base'])).toContain('NEO_KB_LOG_PATH');
        expect(Object.keys(records['neural-link'])).toContain('NEO_NL_LOG_PATH');
        expect(records['neural-link'].NEO_NL_PORT).toBe(String(neuralLinkConfig.port));
        expect(Object.values(records).every(values => !Object.keys(values).some(key => [
            'GH_TOKEN', 'GITHUB_TOKEN', 'NEO_AGENT_IDENTITY', 'NEO_MCP_REMOTE_TOKEN', 'NEO_SEAT_PLANE_BASE', 'NEO_SEAT_PLANE_TARGET'
        ].includes(key)))).toBe(true);
    });

    test('every resident server receives the tenant family roster with the other plane members', () => {
        install();
        FleetLifecycleService.residentMcpEnvSource = null;
        const records = FleetLifecycleService.resolveResidentMcpEnvironment({id: 'a', harnessType: 'claude-desktop', mcpServers: null});
        expect(AiConfig.auth.tenantFamilyRosterPath).toMatch(/tenant-family-roster\.json$/);
        for (const values of Object.values(records)) {
            expect(values.NEO_TENANT_FAMILY_ROSTER_PATH).toBe(AiConfig.auth.tenantFamilyRosterPath)
        }
    });

    test('packaged input capture reads one resolved export and keeps only its original config binding', () => {
        install();
        let key = 'original-provider-key', plane = 'original-plane', reads = 0;
        FleetLifecycleService.residentMcpEnvSource = () => {
            reads++;
            return {NEO_PLANE_ID: plane, NEO_PLANE_DATA_ROOT: path.join(DESKTOP_ROOT, 'plane'), NEO_OPENAI_COMPATIBLE_API_KEY: key};
        };
        const captured = FleetLifecycleService.captureResidentMcpInputs({id: 'a', harnessType: 'claude-desktop',
            mcpServers: {'memory-core': true, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false, 'gitlab-workflow': false}});
        expect(reads).toBe(1);
        const input = captured.owners['memory-core'];
        expect(input.binding).toMatchObject({kind: 'resident-config', server: 'memory-core', plane: {id: plane},
            providers: {model: AiConfig.modelProvider, embedding: AiConfig.embeddingProvider, ask: null}});
        expect(JSON.stringify(input.binding)).not.toContain(key);
        key = 'rotated-provider-key';
        expect(input.read().NEO_OPENAI_COMPATIBLE_API_KEY).toBe(key);
        expect(captured.environment['memory-core'].NEO_OPENAI_COMPATIBLE_API_KEY).toBe('original-provider-key');
        plane = 'different-plane';
        expect(input.read()).toBeNull();
    });

    test('a seat the start placed on a remote plane gets no resident Memory Core or Knowledge Base envelope, tenant row or not', () => {
        install();
        FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_DATA_ROOT: path.join(DESKTOP_ROOT, 'plane')});

        const
            seat   = {id: 'a', harnessType: 'claude-desktop', mcpServers: null},
            tenant = {...seat, mcpTarget: {kind: 'tenant', tenantId: 't'}},
            keys   = (agent, options) => Object.keys(FleetLifecycleService.resolveResidentMcpEnvironment(agent, options));

        expect(keys(seat, {remote: true})).toEqual(['neural-link', 'github-workflow']);
        expect(keys(seat)).toEqual(['memory-core', 'knowledge-base', 'neural-link', 'github-workflow']);
        // omitted, only a tenant row is remote
        expect(keys(tenant)).toEqual(['neural-link', 'github-workflow']);
    });

    test("a GitLab seat's default envelope carries its own forge's workflow server, not GitHub's", () => {
        install();
        FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_DATA_ROOT: path.join(DESKTOP_ROOT, 'plane')});
        expect(Object.keys(FleetLifecycleService.resolveResidentMcpEnvironment({
            id: 'a', harnessType: 'claude-desktop', forge: 'gitlab', forgeHost: 'https://gitlab.example.com', mcpServers: null
        }))).toEqual(['memory-core', 'knowledge-base', 'neural-link', 'gitlab-workflow']);
    });

    test("the default producer gives the GitLab workflow server its plane slots and never a GitLab seat value", () => {
        install();
        FleetLifecycleService.residentMcpEnvSource = null;
        const records = FleetLifecycleService.resolveResidentMcpEnvironment({
            id        : 'a', harnessType: 'claude-desktop', forge: 'gitlab', forgeHost: 'https://gitlab.example.com',
            mcpServers: {'github-workflow': false, 'gitlab-workflow': true}
        });
        expect(Object.keys(records)).toEqual(['memory-core', 'knowledge-base', 'neural-link', 'gitlab-workflow']);
        expect(records['gitlab-workflow'].NEO_PLANE_DATA_ROOT).toBe(AiConfig.plane.dataRoot);
        // the host's own GitLab host, token and project are config; a seat's are injected at spawn
        expect(Object.keys(records['gitlab-workflow']).filter(key => key.startsWith('NEO_GITLAB_'))).toEqual([]);
    });

    test('a GitLab seat starts with its own PAT, instance and project in the GitLab slots, never under GH_TOKEN', async () => {
        const
            ORIGIN    = 'https://gitlab.example.com',
            spawnStub = install({agents: {a: agentDef('a', {
                harnessType: 'claude-desktop', forge: 'gitlab', forgeHost: ORIGIN,
                mcpServers : {'github-workflow': false, 'gitlab-workflow': true},
                metadata   : {repo: {repoSlug: 'group/sub/project', cloneUrl: `${ORIGIN}/group/sub/project.git`, forge: 'gitlab'}}
            })}}),
            calls     = [];
        FleetLifecycleService.instanceRoot = DESKTOP_ROOT;
        FleetLifecycleService.harnessBinaryPaths = {'claude-desktop': process.execPath};
        FleetLifecycleService.residentMcpEnvSource = key => {
            calls.push(key);
            return {NEO_PLANE_DATA_ROOT: path.join(DESKTOP_ROOT, 'plane')};
        };
        await FleetLifecycleService.start('a', {cwd: CHECKOUT});
        const env = spawnStub.calls[0].opts.env;
        expect(calls).toEqual(['memory-core', 'knowledge-base', 'neural-link', 'gitlab-workflow']);
        expect(env).toMatchObject({NEO_GITLAB_PAT: FIXTURE_PAT, NEO_GITLAB_HOST: ORIGIN, NEO_GITLAB_PROJECT: 'group/sub/project'});
        expect(env.GH_TOKEN).toBeUndefined();
        await FleetLifecycleService.stop('a');
        // a host GitLab token in the envelope is refused, never spawned
        FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_DATA_ROOT: path.join(DESKTOP_ROOT, 'plane'), NEO_GITLAB_PAT: 'host-token'});
        expect(() => FleetLifecycleService.start('a', {cwd: CHECKOUT})).toThrow(/reserved resident MCP/);
        expect(spawnStub.calls).toHaveLength(1);
    });

    test("a GitLab seat's project is named only when its working repository is on the seat's instance", async () => {
        const cases = [ // [the seat's instance, the working clone, is the project named]
            ['https://gitlab.example.com',      'git@gitlab.example.com:group/project.git',            true],
            ['https://gitlab.example.com',      'https://gitlab.other.example/group/project.git',      false],
            ['https://gitlab.example.com',      'https://gitlab.example.com:443/group/project.git',    true],  // the default port, spelled out
            ['https://gitlab.example.com:8443', 'https://gitlab.example.com:8443/group/project.git',   true],
            ['https://gitlab.example.com:8443', 'https://gitlab.example.com:9443/group/project.git',   false], // another port is another instance
            ['https://gitlab.example.com:8443', 'https://gitlab.example.com/group/project.git',        false], // and so is the implicit 443
            ['https://gitlab.example.com:8443', 'ssh://git@gitlab.example.com:2222/group/project.git', true],  // SSH has its own port
            ['https://gitlab.example.com:8443', 'git@GitLab.Example.com:group/project.git',            true],
            ['https://[2001:db8::1]:8443',      'https://[2001:DB8::1]:8443/group/project.git',        true],
            ['https://[2001:db8::1]:8443',      'https://[2001:db8::2]:8443/group/project.git',        false],
            ['https://[2001:db8::1]:8443',      'git@[2001:db8::1]:group/project.git',                 true]
        ];
        const spawnStub = install({agents: Object.fromEntries(cases.map(([forgeHost, cloneUrl], index) => [`s${index}`, agentDef(`s${index}`, {
            forge   : 'gitlab', forgeHost,
            metadata: {launch: LAUNCH, repo: {repoSlug: 'group/project', cloneUrl, forge: 'gitlab'}}
        })]))});

        for (const index of cases.keys()) await FleetLifecycleService.start(`s${index}`);

        cases.forEach(([forgeHost, cloneUrl, named], index) => {
            const env = spawnStub.calls[index].opts.env;

            named ? expect(env.NEO_GITLAB_PROJECT, `${cloneUrl} on ${forgeHost}`).toBe('group/project')
                  : expect(env, `${cloneUrl} on ${forgeHost}`).not.toHaveProperty('NEO_GITLAB_PROJECT');
            expect(env).toMatchObject({NEO_GITLAB_PAT: FIXTURE_PAT, NEO_GITLAB_HOST: forgeHost})
        });
    });

    test('SECURITY: a seat\'s .env cannot set a slot the Fleet fills itself, the configured PAT slot included; its own keys start normally', async () => {
        const seatHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-seat-env-')),
              envFile  = path.join(seatHome, '.env'),
              original = FleetLifecycleService.credentialEnvVar;

        try {
            for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'NEO_AGENT_IDENTITY', 'NEO_FLEET_BRIDGE_TOKEN', 'NEO_GITLAB_PAT', 'NEO_OPERATOR_PRESENCE_PATH']) {
                fs.writeFileSync(envFile, `# a second forge\nSECOND_FORGE_TOKEN=x\nexport ${key}=spoofed\n`);

                const spawnStub = install({agents: {a: agentDef('a', {seatHome, metadata: {launch: LAUNCH}})}});

                expect(() => FleetLifecycleService.start('a'), key).toThrow(`the seat's .env sets '${key}'`);
                expect(spawnStub.calls, key).toHaveLength(0)
            }

            // the reserved set is the lifecycle's own: a renamed PAT slot is reserved under its new name
            fs.writeFileSync(envFile, 'NEO_SEAT_PAT=spoofed\n');
            install({agents: {a: agentDef('a', {seatHome, metadata: {launch: LAUNCH}})}});
            FleetLifecycleService.credentialEnvVar = 'NEO_SEAT_PAT'; // after install(), which resets it
            expect(() => FleetLifecycleService.start('a')).toThrow("the seat's .env sets 'NEO_SEAT_PAT'");

            fs.writeFileSync(envFile, '# a second forge\nSECOND_FORGE_TOKEN=x\n');

            const spawnStub = install({agents: {a: agentDef('a', {seatHome, metadata: {launch: LAUNCH}})}});

            await FleetLifecycleService.start('a');
            expect(spawnStub.calls).toHaveLength(1)
        } finally {
            FleetLifecycleService.credentialEnvVar = original;
            fs.rmSync(seatHome, {recursive: true, force: true})
        }
    });

    test('SECURITY: a reserved name inside a quoted .env value sets nothing and the seat starts; a linked .env refuses before any spawn', async () => {
        const root     = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-seat-env-')),
              seatHome = path.join(root, 'seat'),
              envFile  = path.join(seatHome, '.env'),
              outside  = path.join(root, 'outside.env');

        try {
            fs.mkdirSync(seatHome);
            fs.writeFileSync(envFile, 'SECOND_FORGE_NOTE="first\nGH_TOKEN=ordinary text\nlast"\n');

            let spawnStub = install({agents: {a: agentDef('a', {seatHome, metadata: {launch: LAUNCH}})}});

            await FleetLifecycleService.start('a');
            expect(spawnStub.calls).toHaveLength(1);

            fs.rmSync(envFile);
            fs.writeFileSync(outside, 'SECOND_FORGE_TOKEN=x\n');
            fs.symlinkSync(outside, envFile);
            spawnStub = install({agents: {a: agentDef('a', {seatHome, metadata: {launch: LAUNCH}})}});

            expect(() => FleetLifecycleService.start('a')).toThrow("FleetLifecycleService.start: agent 'a' cannot start: the seat's .env is a link");
            expect(spawnStub.calls).toHaveLength(0)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('SECURITY: a launch env cannot pre-load a GitLab seat slot', () => {
        for (const key of ['NEO_GITLAB_PAT', 'NEO_GITLAB_HOST', 'NEO_GITLAB_PROJECT']) {
            install({agents: {a: agentDef('a', {metadata: {launch: {command: 'x', args: [], env: {[key]: 'spoofed'}}}})}, creds: {}});
            expect(() => FleetLifecycleService.start('a'), key).toThrow(/collides with a reserved env slot/);
        }
    });

    test('accepts only the exact adapter grammar for every supported harness family', async () => {
        install();
        FleetLifecycleService.harnessBinaryPaths = {
            codex             : process.execPath,
            'codex-desktop'   : process.execPath,
            'claude-code'     : process.execPath,
            'claude-desktop'  : process.execPath,
            'kimi-code'       : process.execPath,
            opencode          : process.execPath,
            'opencode-desktop': process.execPath
        };

        const
            outputs       = new Map([
                ['codex',            'Usage: mcp add --url <URL> --bearer-token-env-var <ENV>'],
                ['codex-desktop',    'Usage: mcp add --url <URL> --bearer-token-env-var <ENV>'],
                ['claude-desktop',   null],
                ['claude-code',      'Usage: mcp add --transport http --header Header'],
                ['kimi-code',        'kimi 0.29.1'],
                ['opencode',         'opencode 2.4.5'],
                ['opencode-desktop', null]
            ]),
            calls   = [];

        FleetLifecycleService.execFileFn = (command, args, opts, callback) => {
            const harnessType = calls.at(-1)?.pendingHarness;
            calls.push({command, args, opts, harnessType});
            callback(null, outputs.get(harnessType), '')
        };

        for (const harnessType of outputs.keys()) {
            calls.push({pendingHarness: harnessType});

            const expected = {
                harnessType,
                binaryPath      : process.execPath,
                launchBinaryPath: process.execPath
            };


            await expect(FleetLifecycleService.assertRemoteMcpCapability({
                id: `seat-${harnessType}`, harnessType
            })).resolves.toEqual(expected)
        }

        const probeCalls = calls.filter(call => call.command);

        expect(probeCalls.map(call => call.args)).toEqual([
            ['mcp', 'add', '--help'],
            ['mcp', 'add', '--help'],
            ['mcp', 'add', '--help'],
            ['--version'],
            ['--version']
        ])
    });

    /**
     * An installed ChatGPT.app under `root` with an executable main binary and bundled CLI, plus a generation
     * store double that admits by copying the bundle (or refuses with `rejectAs`), and the store's call log.
     * `admitted` seeds builds the store already holds, each with its copy present.
     */
    function harnessGenerationFixture(root, {rejectAs = null, admitted = []} = {}) {
        const
            installed = path.join(root, 'Applications', 'ChatGPT.app'),
            storeRoot = path.join(root, 'harnesses'),
            ledger    = {version: 1, admitted: [], rejected: []},
            calls     = [],
            binaries  = ['Contents/MacOS/ChatGPT', 'Contents/Resources/codex-cli/bin/codex'];

        for (const appBundle of [installed, ...admitted.map(({id}) => path.join(storeRoot, 'codex-desktop', id, 'ChatGPT.app'))]) {
            for (const relative of binaries) {
                fs.mkdirSync(path.dirname(path.join(appBundle, relative)), {recursive: true});
                fs.symlinkSync(process.execPath, path.join(appBundle, relative));
            }
        }
        admitted.forEach(entry => ledger.admitted.push({appName: 'ChatGPT.app', executable: 'ChatGPT', ...entry}));

        FleetLifecycleService.harnessBinaryPaths     = {'codex-desktop': path.join(installed, 'Contents/MacOS/ChatGPT'),
            codex: path.join(installed, 'Contents/Resources/codex-cli/bin/codex')};
        FleetLifecycleService.harnessGenerationRoot  = storeRoot;
        FleetLifecycleService.harnessGenerationStore = {
            readBundleInfo: bundle => { calls.push(['readBundleInfo', bundle]); return {shortVersion: '26.1103', buildVersion: '25894'} },
            readLedger    : ({root: at, family}) => { calls.push(['readLedger', at, family]); return structuredClone(ledger) },
            materialize   : async ({root: at, family, sourceBundle, source}) => {
                calls.push(['materialize', at, family, sourceBundle, source]);
                if (rejectAs) {
                    ledger.rejected.push({id: null, shortVersion: '26.1103', buildVersion: '25894', source, reason: rejectAs});
                    return {admitted: false, reason: rejectAs}
                }
                const id = 'a'.repeat(64);
                fs.cpSync(sourceBundle, path.join(at, family, id, 'ChatGPT.app'), {recursive: true, verbatimSymlinks: true});
                // as the engine: a known build regains its copy without a second ledger entry
                if (!ledger.admitted.some(entry => entry.id === id)) {
                    ledger.admitted.push({id, appName: 'ChatGPT.app', executable: 'ChatGPT', shortVersion: '26.1103', buildVersion: '25894'})
                }
                return {admitted: true, id}
            },
            // as the engine: only generations whose copy is present
            list          : ({root: at, family}) => [...ledger.admitted].reverse().map(entry => {
                const appBundle = path.join(at, family, entry.id, entry.appName);
                return {id: entry.id, appBundle, binaryPath: path.join(appBundle, 'Contents', 'MacOS', entry.executable),
                    shortVersion: entry.shortVersion, buildVersion: entry.buildVersion}
            }).filter(generation => fs.existsSync(generation.binaryPath))
        };
        FleetLifecycleService.execFileFn = (command, args, opts, callback) => callback(null, 'Usage: mcp add --url <URL> --bearer-token-env-var <ENV>', '');

        return {installed, storeRoot, calls}
    }

    test('the background acquisition reads the same opt-in, store root and installed bundle a Start reads', () => {
        install();
        FleetLifecycleService.harnessGenerationOptIns = {'codex-desktop': true, antigravity: false};
        FleetLifecycleService.harnessBinaryPaths      = {
            'codex-desktop': '/Vendor/ChatGPT.app/Contents/MacOS/ChatGPT',
            antigravity    : '/Vendor/Antigravity.app/Contents/MacOS/Electron'
        };

        expect(FleetLifecycleService.harnessAcquisitionContext('codex-desktop')).toEqual({
            optedIn: true, reason: null, root: '/nonexistent/fleet-spec-harness-generations', installedBundle: '/Vendor/ChatGPT.app'
        });
        expect(FleetLifecycleService.harnessAcquisitionContext('antigravity')).toEqual({
            optedIn: false, reason: null, root: '/nonexistent/fleet-spec-harness-generations', installedBundle: '/Vendor/Antigravity.app'
        })
    });

    test('a family that has not opted in to harness generations proves its harnessBinaries paths and never reads the store', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-generation-off-'));
        install();
        try {
            const {installed, calls} = harnessGenerationFixture(root);
            await expect(FleetLifecycleService.assertRemoteMcpCapability({id: 'seat', harnessType: 'codex-desktop'})).resolves.toEqual({
                harnessType     : 'codex-desktop',
                binaryPath      : path.join(installed, 'Contents/Resources/codex-cli/bin/codex'),
                launchBinaryPath: path.join(installed, 'Contents/MacOS/ChatGPT')
            });
            expect(calls).toEqual([])
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('an opted-in Codex Desktop Start admits a new installed build once, then proves the app and its CLI inside the selected generation', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-generation-on-'));
        install();
        try {
            const {installed, storeRoot, calls} = harnessGenerationFixture(root), copy = path.join(storeRoot, 'codex-desktop', 'a'.repeat(64), 'ChatGPT.app');
            FleetLifecycleService.harnessGenerationOptIns = {'codex-desktop': true};

            const expected = {
                harnessType      : 'codex-desktop',
                binaryPath       : path.join(copy, 'Contents/Resources/codex-cli/bin/codex'),
                launchBinaryPath : path.join(copy, 'Contents/MacOS/ChatGPT'),
                harnessGeneration: {family: 'codex-desktop', generationId: 'a'.repeat(64), shortVersion: '26.1103', buildVersion: '25894'}
            };
            await expect(FleetLifecycleService.assertRemoteMcpCapability({id: 'seat', harnessType: 'codex-desktop'})).resolves.toEqual(expected);
            await expect(FleetLifecycleService.assertRemoteMcpCapability({id: 'peer', harnessType: 'codex-desktop'}), 'the same installed build again')
                .resolves.toEqual(expected);
            expect(calls.filter(([call]) => call === 'materialize')).toEqual([['materialize', storeRoot, 'codex-desktop', installed, 'installed']])
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('an opted-in Start whose family already holds an admitted build starts from it and never admits the older installed bundle', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-generation-held-'));
        install();
        try {
            // the store holds a newer build from the vendor feed; the installed 26.1103 is new to its ledger
            const
                fed                = {id: 'b'.repeat(64), shortVersion: '26.1110', buildVersion: '26001'},
                {storeRoot, calls} = harnessGenerationFixture(root, {admitted: [fed]}),
                copy               = path.join(storeRoot, 'codex-desktop', fed.id, 'ChatGPT.app');

            FleetLifecycleService.harnessGenerationOptIns = {'codex-desktop': true};

            await expect(FleetLifecycleService.assertRemoteMcpCapability({id: 'seat', harnessType: 'codex-desktop'})).resolves.toEqual({
                harnessType      : 'codex-desktop',
                binaryPath       : path.join(copy, 'Contents/Resources/codex-cli/bin/codex'),
                launchBinaryPath : path.join(copy, 'Contents/MacOS/ChatGPT'),
                harnessGeneration: {family: 'codex-desktop', generationId: fed.id, shortVersion: '26.1110', buildVersion: '26001'}
            });
            expect(calls.filter(([call]) => call === 'materialize'), 'the installed bundle is only the bootstrap candidate').toEqual([])
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('an opted-in Start whose admitted copy is gone bootstraps from the installed bundle again instead of refusing', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-generation-gone-'));
        install();
        try {
            // the ledger still lists the installed build, but its copy was removed from the store
            const
                known              = {id: 'a'.repeat(64), shortVersion: '26.1103', buildVersion: '25894'},
                {storeRoot, calls} = harnessGenerationFixture(root, {admitted: [known]});

            fs.rmSync(path.join(storeRoot, 'codex-desktop', known.id), {recursive: true});
            FleetLifecycleService.harnessGenerationOptIns = {'codex-desktop': true};

            await expect(FleetLifecycleService.assertRemoteMcpCapability({id: 'seat', harnessType: 'codex-desktop'}))
                .resolves.toMatchObject({harnessGeneration: {generationId: known.id}});
            expect(calls.filter(([call]) => call === 'materialize')).toHaveLength(1)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('a unit run never reaches the host\'s harness-generation store: the root resolves beneath the run\'s own Fleet root', () => {
        expect(AiConfig.fleet.harnessGenerations.root).toBe(path.join(AiConfig.fleet.dataDir, 'harnesses'));
        expect(AiConfig.fleet.harnessGenerations.root).not.toBe(path.resolve(os.homedir(), '.neo-ai', 'harnesses'))
    });

    test('an opted-in Start with no admitted generation refuses by name with the latest rejection and never proves the installed bundle', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-generation-none-'));
        install();
        try {
            const {calls} = harnessGenerationFixture(root, {rejectAs: 'probe-refused:updater-disable-predicate-missing'});
            FleetLifecycleService.harnessGenerationOptIns = {'codex-desktop': true};

            for (const id of ['seat', 'peer']) {
                await expect(FleetLifecycleService.assertRemoteMcpCapability({id, harnessType: 'codex-desktop'}))
                    .rejects.toThrow("'codex-desktop' starts from admitted harness generations and has none; the latest rejection: probe-refused:updater-disable-predicate-missing.")
            }
            expect(calls.filter(([call]) => call === 'materialize'), 'a rejected build is tried once per Fleet process').toHaveLength(1)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('an admission that throws instead of refusing is not kept: the next Start admits the build', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-generation-throw-'));
        install();
        try {
            const {calls} = harnessGenerationFixture(root), store = FleetLifecycleService.harnessGenerationStore, admit = store.materialize;
            let   full    = true;

            FleetLifecycleService.harnessGenerationOptIns = {'codex-desktop': true};
            store.materialize = async options => {
                if (full) { full = false; calls.push(['materialize']); throw Object.assign(new Error('ENOSPC: no space left on device'), {code: 'ENOSPC'}) }
                return admit(options)
            };

            await expect(FleetLifecycleService.assertRemoteMcpCapability({id: 'seat', harnessType: 'codex-desktop'})).rejects.toThrow('ENOSPC');
            await expect(FleetLifecycleService.assertRemoteMcpCapability({id: 'seat', harnessType: 'codex-desktop'}), 'once the disk has room')
                .resolves.toMatchObject({harnessGeneration: {generationId: 'a'.repeat(64)}});
            expect(calls.filter(([call]) => call === 'materialize')).toHaveLength(2)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('the shipped default opts Antigravity in: its context proves the selected generation and carries its pin; one without the pin does not validate', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-generation-antigravity-'));
        install({agents: {seat: agentDef('seat', {harnessType: 'antigravity', metadata: {}})}});
        try {
            const
                appBundle = path.join(root, 'antigravity', 'a'.repeat(64), 'Antigravity.app'),
                binary    = path.join(appBundle, 'Contents', 'MacOS', 'Electron');

            fs.mkdirSync(path.dirname(binary), {recursive: true});
            fs.symlinkSync(process.execPath, binary);
            FleetLifecycleService.harnessBinaryPaths        = {antigravity: process.execPath};
            FleetLifecycleService.harnessGenerationOptIns   = null; // the `fleet.harnessGenerations` leaves decide
            FleetLifecycleService.harnessGenerationRoot     = root;
            FleetLifecycleService.harnessGenerationStore    = {
                list      : () => [{id: 'a'.repeat(64), appBundle, binaryPath: binary, shortVersion: '1.23', buildVersion: '1.23.0'}],
                readLedger: () => ({version: 1, admitted: [], rejected: []})
            };
            FleetLifecycleService.antigravityRuntimeProbeFn = async () => ({available: true, reason: null, fingerprints: {}});

            const
                agent               = FleetLifecycleService.getRegistry().getDefinition('seat'),
                context             = await FleetLifecycleService.resolveAntigravityStartContext(agent),
                {harnessGeneration} = context.capability;

            expect(context.capability).toMatchObject({binaryPath: binary, launchBinaryPath: binary});
            expect(harnessGeneration).toEqual({family: 'antigravity', generationId: 'a'.repeat(64), shortVersion: '1.23', buildVersion: '1.23.0'});
            await expect(FleetLifecycleService.assertRemoteMcpCapability(agent)).resolves.toEqual(context.capability)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('normal Antigravity Start selects the newest proven build, explicit trialGenerationId pins only a waiting build, and binding retry stays pinned to newest proven (#2410)', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-generation-retry-')), origWarn = console.warn;
        install({agents: {seat: agentDef('seat', {harnessType: 'antigravity', metadata: {}})}});
        console.warn = () => {};
        try {
            const
                ids        = {newer: 'b'.repeat(64), proven: 'a'.repeat(64), older: 'c'.repeat(64)},
                generation = (id, version, provenAt) => {
                    const appBundle = path.join(root, 'antigravity', id, 'Antigravity.app'), binaryPath = path.join(appBundle, 'Contents', 'MacOS', 'Electron');

                    fs.mkdirSync(path.dirname(binaryPath), {recursive: true});
                    fs.symlinkSync(process.execPath, binaryPath);
                    return {id, appBundle, binaryPath, shortVersion: version, buildVersion: version, ...(provenAt ? {provenAt} : {})}
                },
                generations = [generation(ids.newer, '2.33.0'), generation(ids.proven, '2.32.2', '2026-11-22T07:00:00.000Z'),
                    generation(ids.older, '2.31.0', '2026-11-10T07:00:00.000Z')],
                recorded    = [];

            FleetLifecycleService.harnessBinaryPaths        = {antigravity: process.execPath};
            FleetLifecycleService.harnessGenerationOptIns   = {antigravity: true};
            FleetLifecycleService.harnessGenerationRoot     = root;
            FleetLifecycleService.harnessGenerationStore    = {
                list                : () => generations,
                readLedger          : () => ({version: 1, admitted: [], rejected: []}),
                recordBindingRefusal: async options => { recorded.push(options); return {rejected: true} }
            };
            FleetLifecycleService.antigravityRuntimeProbeFn = async () => ({available: true, reason: null, fingerprints: {}});

            const
                agent   = FleetLifecycleService.getRegistry().getDefinition('seat'),
                refusal = (generationId, code) => Object.assign(new Error('binding failed'), {code: 'ANTIGRAVITY_BINDING_FAILED',
                    harnessBindingRefusal: {family: 'antigravity', generationId, code}}),
                retry   = FleetLifecycleService.harnessBindingRetry(refusal(ids.newer, 'route-mismatch'));

            // AC-1: normal Start takes newest proven when both proven and unproven exist
            const normalContext = await FleetLifecycleService.resolveAntigravityStartContext(agent);
            expect(normalContext.capability.harnessGeneration.generationId).toBe(ids.proven);

            // AC-2: explicit trialGenerationId selects the waiting unproven build
            const trialContext = await FleetLifecycleService.resolveAntigravityStartContext(agent, null, {trialGenerationId: ids.newer});
            expect(trialContext.capability.harnessGeneration.generationId).toBe(ids.newer);

            // AC-3: proven or gone trialGenerationId refuses with generation-not-waiting
            await expect(FleetLifecycleService.resolveAntigravityStartContext(agent, null, {trialGenerationId: ids.proven}))
                .rejects.toMatchObject({code: 'generation-not-waiting'});
            await expect(FleetLifecycleService.resolveAntigravityStartContext(agent, null, {trialGenerationId: 'f'.repeat(64)}))
                .rejects.toMatchObject({code: 'generation-not-waiting'});

            // Binding retry semantics remain unchanged
            expect(retry).toEqual({family: 'antigravity', refusedGenerationId: ids.newer, code: 'route-mismatch', weight: 'late', generationId: ids.proven});
            expect(FleetLifecycleService.harnessBindingRetry(refusal(ids.newer, 'listener-unproven')).weight).toBe('early');
            expect(FleetLifecycleService.harnessBindingRetry(refusal(ids.newer, 'canceled')), 'a Stop counts against no build').toBeNull();
            expect(FleetLifecycleService.harnessBindingRetry(refusal(ids.proven, 'route-mismatch')), 'a proven build\'s refusal is not the build\'s').toBeNull();
            expect(FleetLifecycleService.harnessBindingRetry(Object.assign(new Error('x'), {code: 'ANTIGRAVITY_BINDING_FAILED'})), 'no refusal, no retry').toBeNull();

            const retryContext = await FleetLifecycleService.resolveAntigravityStartContext(agent, retry);
            expect(retryContext.capability.harnessGeneration.generationId).toBe(ids.proven);
            await expect(FleetLifecycleService.resolveAntigravityStartContext(agent, {...retry}), 'a retry this service did not grant pins nothing')
                .rejects.toThrow('a binding retry pins only the newest proven generation it was granted');

            expect(await FleetLifecycleService.recordHarnessBindingRefusal({...retry})).toBeNull();
            expect(await FleetLifecycleService.recordHarnessBindingRefusal(retry)).toEqual({rejected: true});
            expect(recorded).toEqual([{root, family: 'antigravity', id: ids.newer, code: 'route-mismatch', weight: 'late'}])
        } finally {
            console.warn = origWarn;
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('rejects missing flags, wrong bridge kinds, unknown families, and unavailable binaries', async () => {
        install();
        FleetLifecycleService.harnessBinaryPaths = {
            codex           : process.execPath,
            'claude-code'   : process.execPath,
            'claude-desktop': process.execPath,
            'kimi-code'     : process.execPath,
            opencode        : process.execPath
        };

        const rejects = [
            {harnessType: 'codex',       output: '--url only'},
            {harnessType: 'claude-code', output: '--transport only'},
            {harnessType: 'kimi-code',   output: 'kimi 0.29.0'},
            {harnessType: 'opencode',    output: 'opencode 1.18.4'}
        ];

        for (const {harnessType, output} of rejects) {
            FleetLifecycleService.execFileFn = (command, args, opts, callback) => callback(null, output, '');

            await expect(FleetLifecycleService.assertRemoteMcpCapability({
                id: `seat-${harnessType}`, harnessType
            })).rejects.toThrow(/does not expose Fleet's required remote MCP grammar/)
        }


        FleetLifecycleService.harnessBinaryPaths['native-neo'] = process.execPath;

        await expect(FleetLifecycleService.assertRemoteMcpCapability({
            id: 'seat-native', harnessType: 'native-neo'
        })).rejects.toThrow(/has no remote MCP artifact grammar/)

        FleetLifecycleService.harnessBinaryPaths = {codex: '/definitely/missing/codex'};

        await expect(FleetLifecycleService.assertRemoteMcpCapability({
            id: 'seat-missing', harnessType: 'codex'
        })).rejects.toThrow(/harness binary .* is unavailable/)
    });

    test('capability probes receive only the benign runtime env allowlist', async () => {
        install();
        FleetLifecycleService.harnessBinaryPaths = {codex: process.execPath};

        const
            secretKey    = 'NEO_TEST_REMOTE_CAPABILITY_SECRET',
            priorSecret  = process.env[secretKey],
            capturedEnvs = [];

        process.env[secretKey] = 'must-not-cross';
        FleetLifecycleService.execFileFn = (command, args, opts, callback) => {
            capturedEnvs.push(opts.env);
            callback(null, '--url --bearer-token-env-var', '')
        };

        try {
            await FleetLifecycleService.assertRemoteMcpCapability({
                id: 'seat-codex', harnessType: 'codex'
            })
        } finally {
            if (priorSecret === undefined) {
                delete process.env[secretKey]
            } else {
                process.env[secretKey] = priorSecret
            }
        }

        expect(capturedEnvs).toHaveLength(1);
        expect(capturedEnvs[0][secretKey]).toBeUndefined();
        expect(capturedEnvs[0].GH_TOKEN).toBeUndefined();
        expect(capturedEnvs[0].NEO_MCP_REMOTE_TOKEN).toBeUndefined();
        expect(Object.keys(capturedEnvs[0]).every(key =>
            ['HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'].includes(key)
        )).toBe(true)
    });

    test('the installed Codex parser must consume the exact generated remote projection before spawn', async () => {
        install();

        const
            resources = {
                'memory-core'   : {url: 'https://tenant.example.com/mc/mcp'},
                'knowledge-base': {url: 'https://tenant.example.com/kb/mcp'}
            },
            matrix = {
                'memory-core'    : true,
                'knowledge-base' : true,
                'neural-link'    : true,
                'github-workflow': false,
                'gitlab-workflow': false
            },
            rows = Object.entries(matrix).map(([key, enabled]) => ({
                name     : `neo-mjs-${key}`,
                enabled,
                transport: ['memory-core', 'knowledge-base'].includes(key)
                    ? {
                        type                : 'streamable_http',
                        url                 : resources[key].url,
                        bearer_token_env_var: 'NEO_MCP_REMOTE_TOKEN',
                        http_headers        : null,
                        env_http_headers    : null
                    }
                    : {type: 'stdio'}
            })),
            calls = [];

        FleetLifecycleService.execFileFn = (command, args, opts, callback) => {
            calls.push({command, args, opts});
            callback(null, JSON.stringify(rows), 'WARNING: benign launcher warning')
        };

        await expect(FleetLifecycleService.inspectPreparedRemoteMcpAdapter({
            agent       : {id: 'seat-codex', githubUsername: 'neo-gpt', harnessType: 'codex'},
            binaryPath  : process.execPath,
            repoPath    : '/managed/seat-codex/neo',
            instanceHome: '/instances/seat-codex',
            mcpMatrix   : matrix,
            mcpTarget   : {kind: 'tenant', resources},
            mcpPlan     : tenantMcpPlan(resources, matrix)
        })).resolves.toEqual({
            harnessType: 'codex',
            inspected  : true,
            serverNames: Object.keys(matrix).map(key => `neo-mjs-${key}`)
        });

        expect(calls).toHaveLength(1);
        expect(calls[0].command).toBe(process.execPath);
        expect(calls[0].args).toEqual(['mcp', 'list', '--json']);
        expect(calls[0].opts.cwd).toBe('/managed/seat-codex/neo');
        expect(calls[0].opts.env.CODEX_HOME).toBe('/instances/seat-codex');
        expect(calls[0].opts.env.GH_TOKEN).toBeUndefined();
        expect(calls[0].opts.env.NEO_MCP_REMOTE_TOKEN).toBeUndefined();

        const mcpPlan = tenantMcpPlan(resources, matrix).map(server => ({
            ...server, environment: {ELECTRON_RUN_AS_NODE: '1'}
        }));
        for (const row of rows) {
            if (row.transport.type === 'stdio') row.transport.env = {ELECTRON_RUN_AS_NODE: '1'};
        }
        const inspection = {
            agent       : {id: 'seat-codex', githubUsername: 'neo-gpt', harnessType: 'codex'},
            binaryPath  : process.execPath,
            repoPath    : '/managed/seat-codex/neo',
            instanceHome: '/instances/seat-codex',
            mcpMatrix   : matrix,
            mcpTarget   : {kind: 'tenant', resources},
            mcpPlan
        };
        const receipt = await FleetLifecycleService.inspectPreparedRemoteMcpAdapter(inspection);
        expect(receipt).toMatchObject({harnessType: 'codex', inspected: true});

        delete rows.find(row => row.transport.type === 'stdio').transport.env;
        await expect(FleetLifecycleService.inspectPreparedRemoteMcpAdapter(inspection)).rejects.toThrow(/stdio execution contract/);
    });

    test('a server launched through the issuer passes as Fleet\'s launcher table, and any drift from it refuses', async () => {
        install();
        const
            resources = {
                'memory-core'   : {url: 'https://tenant.example.com/mc/mcp'},
                'knowledge-base': {url: 'https://tenant.example.com/kb/mcp'}
            },
            matrix  = {'memory-core': true, 'knowledge-base': true, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false},
            mcpPlan = tenantMcpPlan(resources, matrix).map(server => ({...server, environment: {ELECTRON_RUN_AS_NODE: '1'},
                ...(server.key === 'neural-link' ? {runtimeEnv: ['NEO_AGENT_IDENTITY', 'NEO_PLANE_ID']} : {})})),
            launcher = () => ({
                type   : 'stdio',
                command: process.execPath,
                args   : ['/installed/neo/ai/mcp/client/fleetMcpLauncher.mjs', '--server', 'neural-link'],
                env    : {ELECTRON_RUN_AS_NODE: '1', NEO_AGENT_IDENTITY: 'neo-gpt', NEO_PLANE_ID: 'plane-a',
                    NEO_FLEET_LAUNCH_ISSUER: 'http://127.0.0.1:47123', NEO_FLEET_LAUNCH_GRANT: 'grant-minted-for-this-start'},
                env_vars: [],
                cwd     : null
            }),
            rows = Object.entries(matrix).map(([key, enabled]) => ({
                name     : `neo-mjs-${key}`,
                enabled,
                transport: ['memory-core', 'knowledge-base'].includes(key)
                    ? {type: 'streamable_http', url: resources[key].url, bearer_token_env_var: 'NEO_MCP_REMOTE_TOKEN', http_headers: null, env_http_headers: null}
                    : key === 'neural-link' ? launcher() : {type: 'stdio', env: {ELECTRON_RUN_AS_NODE: '1'}}
            })),
            nl         = rows.find(row => row.name === 'neo-mjs-neural-link'),
            inspection = {
                agent       : {id: 'seat-codex', githubUsername: 'neo-gpt', harnessType: 'codex-desktop'},
                binaryPath  : process.execPath,
                repoPath    : '/managed/seat-codex/neo',
                instanceHome: '/instances/seat-codex',
                mcpMatrix   : matrix,
                mcpTarget   : {kind: 'tenant', resources},
                mcpPlan,
                launched    : ['neural-link']
            };
        FleetLifecycleService.execFileFn = (command, args, opts, callback) => callback(null, JSON.stringify(rows), '');

        await expect(FleetLifecycleService.inspectPreparedRemoteMcpAdapter(inspection)).resolves.toMatchObject({inspected: true});
        // Not launched, the same row is a stdio server whose env is not the plain Node runtime: refused, as before.
        await expect(FleetLifecycleService.inspectPreparedRemoteMcpAdapter({...inspection, launched: []})).rejects.toThrow(/stdio execution contract/);

        for (const drift of [
            transport => { transport.env.NEO_FOREIGN = 'x' },
            transport => { transport.args[2] = 'memory-core' },
            transport => { transport.command = '/other/node' },
            transport => { transport.env.NEO_AGENT_IDENTITY = 'neo-other' },
            transport => { delete transport.env.NEO_FLEET_LAUNCH_GRANT },
            transport => { transport.env.ELECTRON_RUN_AS_NODE = '0' },
            transport => { transport.env_vars = ['HOME'] }
        ]) {
            nl.transport = launcher();
            drift(nl.transport);
            await expect(FleetLifecycleService.inspectPreparedRemoteMcpAdapter(inspection)).rejects.toThrow(/stdio execution contract/);
        }
    });

    test('the installed Codex projection fails closed on residue, wrong routing, or static auth', async () => {
        install();

        const
            resources = {
                'memory-core'   : {url: 'https://tenant.example.com/mc/mcp'},
                'knowledge-base': {url: 'https://tenant.example.com/kb/mcp'}
            },
            matrix = {
                'memory-core'    : true,
                'knowledge-base' : true,
                'neural-link'    : true,
                'github-workflow': false,
                'gitlab-workflow': false
            },
            canonicalRows = Object.entries(matrix).map(([key, enabled]) => ({
                name     : `neo-mjs-${key}`,
                enabled,
                transport: ['memory-core', 'knowledge-base'].includes(key)
                    ? {
                        type                : 'streamable_http',
                        url                 : resources[key].url,
                        bearer_token_env_var: 'NEO_MCP_REMOTE_TOKEN',
                        http_headers        : null,
                        env_http_headers    : null
                    }
                    : {type: 'stdio'}
            })),
            mutations = [
                rows => rows.slice(1),
                rows => [...rows, structuredClone(rows[0])],
                rows => { rows[0].enabled = false; return rows; },
                rows => { rows[0].transport.url = 'https://wrong.example.com/mc/mcp'; return rows; },
                rows => { rows[0].transport.bearer_token_env_var = 'GH_TOKEN'; return rows; },
                rows => { rows[0].transport.http_headers = {Authorization: 'Bearer static'}; return rows; },
                rows => { rows[2].transport = {type: 'streamable_http', url: 'https://wrong.example.com/nl'}; return rows; }
            ];

        for (const mutate of mutations) {
            const rows = mutate(structuredClone(canonicalRows));

            FleetLifecycleService.execFileFn = (command, args, opts, callback) => {
                callback(null, JSON.stringify(rows), '')
            };

            await expect(FleetLifecycleService.inspectPreparedRemoteMcpAdapter({
                agent       : {id: 'seat-codex', githubUsername: 'neo-gpt', harnessType: 'codex'},
                binaryPath  : process.execPath,
                repoPath    : '/managed/seat-codex/neo',
                instanceHome: '/instances/seat-codex',
                mcpMatrix   : matrix,
                mcpTarget   : {kind: 'tenant', resources},
                mcpPlan     : tenantMcpPlan(resources, matrix)
            })).rejects.toThrow(/inspectPreparedRemoteMcpAdapter/)
        }

        FleetLifecycleService.execFileFn = (command, args, opts, callback) => {
            callback(new Error('adapter read failed'))
        };

        await expect(FleetLifecycleService.inspectPreparedRemoteMcpAdapter({
            agent       : {id: 'seat-codex', githubUsername: 'neo-gpt', harnessType: 'codex'},
            binaryPath  : process.execPath,
            repoPath    : '/managed/seat-codex/neo',
            instanceHome: '/instances/seat-codex',
            mcpMatrix   : matrix,
            mcpTarget   : {kind: 'tenant', resources},
            mcpPlan     : tenantMcpPlan(resources, matrix)
        })).rejects.toThrow(/could not consume the generated MCP projection/)
    });

    test('explicit repository and plane credentials are injected verbatim without authority collapse or a second registry read', () => {
        const
            repositoryPat = 'ghp_exact_authenticated_value',
            planePat      = 'glpat_exact_authenticated_value',
            spawn         = install({agents: {a: agentDef('a')}, creds: {a: 'stale-registry-value'}}),
            registry      = FleetLifecycleService.registry;
        let credentialReads = 0;

        registry.resolveCredential = () => {
            credentialReads++;
            return 'unexpected-second-read'
        };

        FleetLifecycleService.start('a', {
            resolvedCredential   : repositoryPat,
            resolvedMcpCredential: planePat
        });

        expect(credentialReads).toBe(0);
        expect(spawn.calls[0].opts.env.GH_TOKEN).toBe(repositoryPat);
        expect(spawn.calls[0].opts.env.NEO_MCP_REMOTE_TOKEN).toBe(planePat);
        expect(spawn.calls[0].opts.env.GH_TOKEN).not.toBe(spawn.calls[0].opts.env.NEO_MCP_REMOTE_TOKEN)
    });

    // The seat's hooks reach its plane as the seat (AiConfig.seat), so the plane travels with the
    // credential proven on it, and a seat is never told a plane it holds no credential for.
    test('the seat plane rides with the plane credential, never alone, and a launch env cannot pre-load it', () => {
        const target = {planeId: 'independently-bound-plane', dataRoot: '/remote/accepted-store'},
              spawn  = install({agents: {a: agentDef('a'), b: agentDef('b'), c: agentDef('c')}, creds: {a: 'ghp_a', b: 'ghp_b', c: 'ghp_c'}});

        FleetLifecycleService.start('a', {resolvedMcpCredential: 'seat-plane-pat', resolvedMcpEndpoint: 'http://127.0.0.1:3102', resolvedMcpTarget: target});
        FleetLifecycleService.start('b', {resolvedMcpEndpoint: 'http://127.0.0.1:3102', resolvedMcpTarget: target});
        FleetLifecycleService.start('c', {resolvedMcpCredential: 'legacy-tenant-pat', resolvedMcpEndpoint: 'https://tenant.example.com'});

        expect(spawn.calls[0].opts.env).toMatchObject({NEO_MCP_REMOTE_TOKEN: 'seat-plane-pat', NEO_SEAT_PLANE_BASE: 'http://127.0.0.1:3102'});
        expect(JSON.parse(spawn.calls[0].opts.env.NEO_SEAT_PLANE_TARGET)).toEqual(target);
        expect(spawn.calls[1].opts.env).not.toHaveProperty('NEO_SEAT_PLANE_BASE');
        expect(spawn.calls[1].opts.env).not.toHaveProperty('NEO_MCP_REMOTE_TOKEN');
        expect(spawn.calls[1].opts.env).not.toHaveProperty('NEO_SEAT_PLANE_TARGET');
        expect(spawn.calls[2].opts.env).not.toHaveProperty('NEO_SEAT_PLANE_TARGET');

        for (const [key, value] of [['NEO_SEAT_PLANE_BASE', 'https://elsewhere.example'], ['NEO_SEAT_PLANE_TARGET', JSON.stringify(target)]]) {
            const blocked = install({agents: {c: agentDef('c', {metadata: {launch: {...LAUNCH, env: {[key]: value}}}})}, creds: {}});
            expect(() => FleetLifecycleService.start('c')).toThrow(/collides with a reserved env slot/);
            expect(blocked.calls).toHaveLength(0)
        }
    });

    test('a malformed supplied plane target refuses before the spawn', () => {
        for (const resolvedMcpTarget of [undefined, null, {}, {id: 'plane', dataRoot: '/remote/store'},
            {planeId: 'plane', dataRoot: 'relative'}, {planeId: 'plane', dataRoot: '/remote/store', extra: true}]) {
            const spawn = install({agents: {a: agentDef('a')}});
            expect(() => FleetLifecycleService.start('a', {resolvedMcpCredential: 'seat-plane-pat',
                resolvedMcpEndpoint: 'http://127.0.0.1:3102', resolvedMcpTarget})).toThrow(/invalid resolved MCP plane target/);
            expect(spawn.calls).toHaveLength(0)
        }
    });

    // The seat's Stop hook reads the Fleet's host record of the operator's presence (AiConfig.seat): every start
    // hands it the record's path beneath the Fleet's data directory, and a launch env cannot point it elsewhere.
    test('every start hands the seat the operator presence record path, and a launch env cannot pre-load it (#1640)', () => {
        const spawn = install({agents: {a: agentDef('a')}, creds: {a: 'ghp_a'}});

        FleetLifecycleService.start('a');
        expect(spawn.calls[0].opts.env.NEO_OPERATOR_PRESENCE_PATH).toBe(path.join(AiConfig.fleet.dataDir, 'operator-presence.json'));

        install({agents: {c: agentDef('c', {metadata: {launch: {command: 'x', args: [], env: {NEO_OPERATOR_PRESENCE_PATH: '/tmp/elsewhere.json'}}}})}, creds: {}});
        expect(() => FleetLifecycleService.start('c')).toThrow(/collides with a reserved env slot/)
    });
});

// A seat outlives the Fleet server: the app-bundle families spawn detached and lease their pid; a
// later Fleet server re-adopts a lease the live process still matches, and Stop ends it.
test.describe('Neo.ai.services.fleet.FleetLifecycleService — seat survival', () => {
    const
        LEASE_FILE   = '.neo-fleet-seat-lease.json',
        STARTED_AT   = 'Thu Oct  1 09:00:00 2026',
        CHECKOUT     = '/srv/checkouts/seat/neomjs/neo',
        CRASHPAD     = '/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/browser_crashpad_handler',
        curatedAgent = (id, harnessType) => ({id, githubUsername: id, harnessType, metadata: {}});

    /** One registered seat under a fresh agents root; returns its derived harness home. */
    function installSeat(harnessType) {
        const
            root  = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-seat-survival-')),
            spawn = install({agents: {seat: curatedAgent('seat', harnessType)}}),
            home  = path.join(root, 'seat', 'harness', harnessType);

        fs.mkdirSync(home, {recursive: true});
        FleetLifecycleService.instanceRoot        = root;
        FleetLifecycleService.harnessBinaryPaths  = {[harnessType]: process.execPath, codex: '/bin/sh'};
        FleetLifecycleService.registry.listAgents = () => [{id: 'seat'}];
        FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({available: true, reason: null, crashpadExecutable: CRASHPAD});

        return {spawn, home, profile: harnessType === 'codex-desktop' ? path.join(home, 'electron-profile') : home}
    }

    for (const harnessType of ['claude-desktop', 'antigravity', 'codex-desktop']) {
        for (const control of ['success', 'birth', 'profile', 'runtime', 'protocol', ...(harnessType !== 'claude-desktop' ? ['workspace'] : [])]) {
            test(`original runtime recovery corroborates the lease, profile and input owners: ${harnessType}/${control}`, async () => {
                const {spawn, home: initialHome} = installSeat(harnessType), service = McpLaunchAdmissionService;
                const root                       = fs.realpathSync(FleetLifecycleService.instanceRoot), home = fs.realpathSync(initialHome), directory = path.join(root, 'custody');
                FleetLifecycleService.instanceRoot = root;
                const workspace = harnessType === 'claude-desktop' ? CHECKOUT : path.join(root, 'workspace');
                if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
                service.httpServer = service.listening = service.issuerOrigin = null;
                service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready';
                const id         = 'a'.repeat(64), runtimeDirectory = path.join(root, id);
                const generation = {id, directory: runtimeDirectory, payloadDigest: 'b'.repeat(64),
                    runtimeRoot: `${runtimeDirectory}/host.runtime/organism`, executable: `${runtimeDirectory}/host.runtime/node`};
                const server = new WebSocketServer({host: '127.0.0.1', port: 0});
                server.on('connection', socket => { socket.send(JSON.stringify(createBridgeVerifierPayload('e'.repeat(64)))); socket.close(); });
                await once(server, 'listening');
                const agent = FleetLifecycleService.registry.getDefinition('seat');
                agent.mcpServers = {'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false};
                const plan = createManagedAgentWorkspacePlan({agent: {id: 'seat', harnessType}, mcpMatrix: agent.mcpServers}).mcpServers.map(row => ({...row,
                    sourceRoot: generation.runtimeRoot, command: generation.executable,
                    args      : [path.join(generation.runtimeRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', generation.runtimeRoot] : [])]}));
                FleetLifecycleService.installedRuntime = {...generation, generation};
                FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_ID: 'fixture-plane', NEO_PLANE_DATA_ROOT: path.join(root, 'plane'), NEO_NL_PORT: String(server.address().port)});
                const captured = FleetLifecycleService.captureResidentMcpInputs(agent);
                try {
                    FleetLifecycleService.openRuntimeCustody({directory});
                    const reserved = await reserveWithRuntimeReferences({agent, runtimeGeneration: generation});
                    const rows     = {'neo-mjs-neural-link': {command: generation.executable,
                        args              : [path.join(generation.runtimeRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'neural-link'], env: {
                        NEO_AGENT_IDENTITY: 'seat', NEO_FLEET_LAUNCH_ISSUER: reserved.issuer, NEO_FLEET_LAUNCH_GRANT: reserved.grants['neural-link']}}};
                    let profile;
                    if (harnessType === 'antigravity') {
                        profile = writeAntigravityProfile({home, workspace, rows, identity: 'seat', issuer: reserved.issuer});
                    } else if (harnessType === 'codex-desktop') {
                        const codexHome = path.join(home, 'codex-home'), row = rows['neo-mjs-neural-link'];
                        const source    = ['[mcp_servers."neo-mjs-neural-link"]', `command = ${JSON.stringify(row.command)}`, `args = ${JSON.stringify(row.args)}`,
                            `env = { ${Object.entries(row.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')} }`, ''].join('\n');
                        fs.mkdirSync(codexHome, {recursive: true, mode: 0o700});
                        fs.mkdirSync(workspace, {recursive: true, mode: 0o755});
                        fs.writeFileSync(path.join(codexHome, 'config.toml'), source, {mode: 0o600});
                        profile = createCodexLaunchBinding({identity: 'seat', issuer: reserved.issuer, codexHome, workspaceRoot: workspace, source});
                    } else {
                        profile = createDesktopLaunchBinding({identity: 'seat', issuer: reserved.issuer, rows});
                        fs.writeFileSync(path.join(home, 'claude_desktop_config.json'), JSON.stringify({mcpServers: rows}), {mode: 0o600});
                        fs.writeFileSync(path.join(home, '.neo-fleet-claude-desktop-profile.json'), JSON.stringify({version: 2,
                            artifact: 'claude_desktop_config.json', sha256: profile.projectionSha256}), {mode: 0o600});
                    }
                    const carrier       = path.join(home, {antigravity: '.neo-fleet-mcp/neural-link.sh', 'codex-desktop': 'codex-home/config.toml'}[harnessType] ?? 'claude_desktop_config.json');
                    const originalBytes = fs.readFileSync(carrier, 'utf8');
                    startWithRuntimeReferences('seat', {cwd: workspace, runtimeGeneration: generation, runtimePlan: plan,
                        resolvedResidentMcpEnv: captured.environment,
                        launchAdmission       : {generation: reserved.generation, plan, profile, residentInputs: captured.owners}});
                    const original = FleetLifecycleService.processes.get('seat');
                    FleetLifecycleService.registry.getBridgeSigningAuthority = () => original.bridgeAuthority;
                    FleetLifecycleService.registry.renewBridgeToken = () => ({token: 'renewed-fixture-token'});
                    FleetLifecycleService.processInspectFn = () => ({startedAt: original.pidStartedAt,
                        command: [spawn.calls[0].command, ...spawn.calls[0].args].join(' ')});
                    FleetLifecycleService.processSignalFn = () => {};
                    expect(await FleetLifecycleService.handoffRuntimeCustody({verifyRuntime: async () => ({...generation,
                        compatibility: {launchProtocol: 'neo-fleet-mcp-launch/v1'}})})).toEqual({state: 'handed-off'});
                    service.issuerOrigin = null;
                    service.continuityPhase = 'ready'; service.handoffPromise = null;
                    service.journal = null; service.generations.clear(); service.grants.clear();
                    FleetLifecycleService.processes.clear(); FleetLifecycleService.leasesAdopted = false;
                    if (control === 'birth') FleetLifecycleService.processInspectFn = () => ({startedAt: original.pidStartedAt + '-other',
                        command: [spawn.calls[0].command, ...spawn.calls[0].args].join(' ')});
                    if (control === 'profile') {
                        fs.writeFileSync(carrier, originalBytes + '\n');
                        if (harnessType === 'claude-desktop') fs.writeFileSync(carrier, JSON.stringify({mcpServers: {}}));
                        else if (harnessType === 'codex-desktop') fs.writeFileSync(carrier, originalBytes.replace(generation.executable, '/other/node'));
                        else fs.writeFileSync(path.join(home, '.neo-fleet-antigravity-neural-link.json'), JSON.stringify({
                            version: 1, artifact: 'neural-link.sh', sha256: createHash('sha256').update(originalBytes + '\n').digest('hex')
                        }));
                    }
                    if (control === 'workspace' && harnessType === 'codex-desktop') {
                        // a project table outranks the home one, so the seat would no longer run the bound row
                        fs.mkdirSync(path.join(workspace, '.codex'), {recursive: true, mode: 0o755});
                        fs.writeFileSync(path.join(workspace, '.codex/config.toml'), originalBytes.replace(generation.executable, '/other/node'), {mode: 0o600});
                    } else if (control === 'workspace') fs.writeFileSync(path.join(workspace, '.agents/mcp_config.json'), JSON.stringify({mcpServers: {}}));
                    FleetLifecycleService.openRuntimeCustody({directory});
                    const result = await FleetLifecycleService.recoverRuntimeCustody({verifyRuntime: async () => control === 'runtime' ? null : ({...generation,
                        compatibility: {launchProtocol: control === 'protocol' ? 'unsupported' : 'neo-fleet-mcp-launch/v1'}})});
                    expect(result[0].state).toBe(control === 'success' ? 'active' : 'stale');
                    expect(spawn.calls).toHaveLength(1); // Recovery never starts or rewrites a surviving harness.
                    if (control === 'success') {
                        const grant   = parseLaunchCapability(reserved.grants['neural-link']);
                        const request = createLaunchRequest({grant, identity: 'seat', server: 'neural-link'});
                        expect(verifyLaunchResponse(grant.secret, request, await service.redeem(request))).toMatchObject({outcome: 'admitted',
                            env: {NEO_NL_PORT: String(server.address().port), NEO_FLEET_BRIDGE_TOKEN: 'renewed-fixture-token'}});
                        expect(FleetLifecycleService.status('seat').runtimeGeneration.pin).toBe('held');
                        expect(fs.readFileSync(carrier, 'utf8')).toBe(originalBytes);
                    } else {
                        expect(service.grants.size).toBe(0);
                        if (control !== 'birth') expect(FleetLifecycleService.status('seat').state).toBe('running');
                        if (['runtime', 'protocol'].includes(control)) expect(FleetLifecycleService.status('seat').runtimeGeneration.pin).toBe('unknown');
                    }
                } finally {
                    service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
                    service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready';
                    if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
                    service.httpServer = service.listening = service.issuerOrigin = null;
                    FleetLifecycleService.processes.clear();
                    server.clients.forEach(socket => socket.terminate());
                    await new Promise(resolve => server.close(resolve));
                    fs.rmSync(root, {recursive: true, force: true});
                }
            });
        }
    }

    // Admission's owner renews the Bridge token at every launch, so a static copy in the seat's env would be the
    // one credential there that stops working an hour after Start.
    test('a Start whose admission owns the Neural Link bridge token puts no static copy in the seat env', async () => {
        const {spawn, home: initialHome} = installSeat('claude-desktop'), service = McpLaunchAdmissionService;
        const root                       = fs.realpathSync(FleetLifecycleService.instanceRoot), home = fs.realpathSync(initialHome), directory = path.join(root, 'custody');
        FleetLifecycleService.instanceRoot = root;
        if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
        service.httpServer = service.listening = service.issuerOrigin = null;
        service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready';
        const id         = 'a'.repeat(64), runtimeDirectory = path.join(root, id);
        const generation = {id, directory: runtimeDirectory, payloadDigest: 'b'.repeat(64),
            runtimeRoot: `${runtimeDirectory}/host.runtime/organism`, executable: `${runtimeDirectory}/host.runtime/node`};
        const server = new WebSocketServer({host: '127.0.0.1', port: 0});
        server.on('connection', socket => { socket.send(JSON.stringify(createBridgeVerifierPayload('e'.repeat(64)))); socket.close(); });
        await once(server, 'listening');
        const agent = FleetLifecycleService.registry.getDefinition('seat');
        agent.mcpServers = {'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false};
        const plan = createManagedAgentWorkspacePlan({agent: {id: 'seat', harnessType: 'claude-desktop'}, mcpMatrix: agent.mcpServers}).mcpServers.map(row => ({...row,
            sourceRoot: generation.runtimeRoot, command: generation.executable,
            args      : [path.join(generation.runtimeRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', generation.runtimeRoot] : [])]}));
        FleetLifecycleService.installedRuntime     = {...generation, generation};
        FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_ID: 'fixture-plane', NEO_PLANE_DATA_ROOT: path.join(root, 'plane'), NEO_NL_PORT: String(server.address().port)});
        const captured = FleetLifecycleService.captureResidentMcpInputs(agent);
        try {
            FleetLifecycleService.openRuntimeCustody({directory});
            const reserved = await reserveWithRuntimeReferences({agent, runtimeGeneration: generation});
            const rows     = {'neo-mjs-neural-link': {command: generation.executable,
                args              : [path.join(generation.runtimeRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'neural-link'], env: {
                NEO_AGENT_IDENTITY: 'seat', NEO_FLEET_LAUNCH_ISSUER: reserved.issuer, NEO_FLEET_LAUNCH_GRANT: reserved.grants['neural-link']}}};
            const profile = createDesktopLaunchBinding({identity: 'seat', issuer: reserved.issuer, rows});
            fs.writeFileSync(path.join(home, 'claude_desktop_config.json'), JSON.stringify({mcpServers: rows}), {mode: 0o600});
            fs.writeFileSync(path.join(home, '.neo-fleet-claude-desktop-profile.json'), JSON.stringify({version: 2,
                artifact: 'claude_desktop_config.json', sha256: profile.projectionSha256}), {mode: 0o600});
            // the seat reads live as the exact command it was spawned with
            FleetLifecycleService.processSignalFn  = () => {};
            FleetLifecycleService.processInspectFn = () => ({startedAt: STARTED_AT,
                command: spawn.calls[0] ? [spawn.calls[0].command, ...spawn.calls[0].args].join(' ') : ''});
            startWithRuntimeReferences('seat', {cwd: CHECKOUT, runtimeGeneration: generation, runtimePlan: plan,
                resolvedResidentMcpEnv: captured.environment,
                launchAdmission       : {generation: reserved.generation, plan, profile, residentInputs: captured.owners}});

            expect(Object.hasOwn(spawn.calls[0].opts.env, 'NEO_FLEET_BRIDGE_TOKEN')).toBe(false);

            // the credential is the owner's: each launch redeems a token minted for it
            const original = FleetLifecycleService.processes.get('seat');
            FleetLifecycleService.registry.getBridgeSigningAuthority = () => original.bridgeAuthority;
            FleetLifecycleService.registry.renewBridgeToken          = () => ({token: 'renewed-fixture-token'});
            const grant   = parseLaunchCapability(reserved.grants['neural-link']);
            const request = createLaunchRequest({grant, identity: 'seat', server: 'neural-link'});
            expect(verifyLaunchResponse(grant.secret, request, await service.redeem(request))).toMatchObject({outcome: 'admitted',
                env: {NEO_FLEET_BRIDGE_TOKEN: 'renewed-fixture-token'}});
        } finally {
            service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
            service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready';
            if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
            service.httpServer = service.listening = service.issuerOrigin = null;
            FleetLifecycleService.processes.clear();
            server.clients.forEach(socket => socket.terminate());
            await new Promise(resolve => server.close(resolve));
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    // A Codex seat's Neural Link outlives a token's lifetime: every launch redeems a token minted then, never at Start.
    test('a Codex Desktop seat redeems a Bridge token the verifier accepts more than a token lifetime after Start', async () => {
        const {spawn, home: initialHome} = installSeat('codex-desktop'), service = McpLaunchAdmissionService;
        const root                       = fs.realpathSync(FleetLifecycleService.instanceRoot), home = fs.realpathSync(initialHome), directory = path.join(root, 'custody');
        const workspace                  = path.join(root, 'workspace'), codexHome = path.join(home, 'codex-home');
        const {publicKey, privateKey}    = generateKeyPairSync('ed25519');
        const ttl                        = 60 * 60 * 1000, started = Date.now(), later = started + ttl + 60_000;
        const sign                       = (agentId, at) => {
            const payload = Buffer.from(JSON.stringify({agentId, expiresAt: at + ttl}));
            return `${payload.toString('base64url')}.${cryptoSign(null, payload, privateKey).toString('base64url')}`
        };
        FleetLifecycleService.instanceRoot = root;
        if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
        service.httpServer = service.listening = service.issuerOrigin = null;
        service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready';
        const id         = 'a'.repeat(64), runtimeDirectory = path.join(root, id);
        const generation = {id, directory: runtimeDirectory, payloadDigest: 'b'.repeat(64),
            runtimeRoot: `${runtimeDirectory}/host.runtime/organism`, executable: `${runtimeDirectory}/host.runtime/node`};
        const server = new WebSocketServer({host: '127.0.0.1', port: 0});
        server.on('connection', socket => { socket.send(JSON.stringify(createBridgeVerifierPayload('e'.repeat(64)))); socket.close(); });
        await once(server, 'listening');
        const agent = FleetLifecycleService.registry.getDefinition('seat');
        agent.mcpServers = {'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false};
        const plan = createManagedAgentWorkspacePlan({agent: {id: 'seat', harnessType: 'codex-desktop'}, mcpMatrix: agent.mcpServers}).mcpServers.map(row => ({...row,
            sourceRoot: generation.runtimeRoot, command: generation.executable,
            args      : [path.join(generation.runtimeRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', generation.runtimeRoot] : [])]}));
        FleetLifecycleService.installedRuntime     = {...generation, generation};
        FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_ID: 'fixture-plane', NEO_PLANE_DATA_ROOT: path.join(root, 'plane'), NEO_NL_PORT: String(server.address().port)});
        const captured = FleetLifecycleService.captureResidentMcpInputs(agent);
        try {
            FleetLifecycleService.openRuntimeCustody({directory});
            const reserved = await reserveWithRuntimeReferences({agent, runtimeGeneration: generation, servers: ['neural-link']});
            const env      = {NEO_AGENT_IDENTITY: 'seat', NEO_FLEET_LAUNCH_ISSUER: reserved.issuer, NEO_FLEET_LAUNCH_GRANT: reserved.grants['neural-link']};
            const source   = ['[mcp_servers."neo-mjs-neural-link"]', `command = ${JSON.stringify(generation.executable)}`,
                `args = ${JSON.stringify([path.join(generation.runtimeRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'neural-link'])}`,
                `env = { ${Object.entries(env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')} }`, ''].join('\n');
            fs.mkdirSync(codexHome, {recursive: true, mode: 0o700});
            fs.mkdirSync(workspace, {recursive: true, mode: 0o755});
            fs.writeFileSync(path.join(codexHome, 'config.toml'), source, {mode: 0o600});
            const profile = createCodexLaunchBinding({identity: 'seat', issuer: reserved.issuer, codexHome, workspaceRoot: workspace, source});
            // the seat reads live as the exact command it was spawned with
            FleetLifecycleService.processSignalFn  = () => {};
            FleetLifecycleService.processInspectFn = () => ({startedAt: STARTED_AT,
                command: spawn.calls[0] ? [spawn.calls[0].command, ...spawn.calls[0].args].join(' ') : ''});
            startWithRuntimeReferences('seat', {cwd: workspace, runtimeGeneration: generation, runtimePlan: plan,
                resolvedResidentMcpEnv: captured.environment,
                launchAdmission       : {generation: reserved.generation, plan, profile, residentInputs: {'neural-link': captured.owners['neural-link']}}});

            expect(Object.hasOwn(spawn.calls[0].opts.env, 'NEO_FLEET_BRIDGE_TOKEN')).toBe(false);

            // the launch comes a token lifetime after Start; its owner mints for that moment
            const original = FleetLifecycleService.processes.get('seat');
            FleetLifecycleService.registry.getBridgeSigningAuthority = () => original.bridgeAuthority;
            FleetLifecycleService.registry.renewBridgeToken          = agentId => ({token: sign(agentId, later)});
            const grant    = parseLaunchCapability(reserved.grants['neural-link']);
            const request  = createLaunchRequest({grant, identity: 'seat', server: 'neural-link'});
            const response = verifyLaunchResponse(grant.secret, request, await service.redeem(request));
            const realNow  = Date.now;

            try {
                Date.now = () => later;
                expect(verifyBridgeToken(response.env.NEO_FLEET_BRIDGE_TOKEN, publicKey)).toBe('seat');
                // the control: what a token minted at Start answers at that moment
                expect(verifyBridgeToken(sign('seat', started), publicKey)).toBeNull();
            } finally {
                Date.now = realNow
            }
        } finally {
            service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
            service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready';
            if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
            service.httpServer = service.listening = service.issuerOrigin = null;
            FleetLifecycleService.processes.clear();
            server.clients.forEach(socket => socket.terminate());
            await new Promise(resolve => server.close(resolve));
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    test('an OpenCode Desktop seat redeems a Bridge token the verifier accepts more than a token lifetime after Start (#2230)', async () => {
        const {spawn, home: initialHome} = installSeat('opencode-desktop'), service = McpLaunchAdmissionService;
        const root                       = fs.realpathSync(FleetLifecycleService.instanceRoot), home = fs.realpathSync(initialHome), directory = path.join(root, 'custody');
        const workspace                  = path.join(root, 'workspace'), opencodeConfigDir = path.join(home, 'opencode');
        const {publicKey, privateKey}    = generateKeyPairSync('ed25519');
        const ttl                        = 60 * 60 * 1000, started = Date.now(), later = started + ttl + 60_000;
        const sign                       = (agentId, at) => {
            const payload = Buffer.from(JSON.stringify({agentId, expiresAt: at + ttl}));
            return `${payload.toString('base64url')}.${cryptoSign(null, payload, privateKey).toString('base64url')}`
        };
        FleetLifecycleService.instanceRoot = root;
        if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
        service.httpServer = service.listening = service.issuerOrigin = null;
        service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready';
        const id         = 'a'.repeat(64), runtimeDirectory = path.join(root, id);
        const generation = {id, directory: runtimeDirectory, payloadDigest: 'b'.repeat(64),
            runtimeRoot: `${runtimeDirectory}/host.runtime/organism`, executable: `${runtimeDirectory}/host.runtime/node`};
        const server = new WebSocketServer({host: '127.0.0.1', port: 0});
        server.on('connection', socket => { socket.send(JSON.stringify(createBridgeVerifierPayload('e'.repeat(64)))); socket.close(); });
        await once(server, 'listening');
        const agent = FleetLifecycleService.registry.getDefinition('seat');
        agent.mcpServers = {'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false};
        const plan = createManagedAgentWorkspacePlan({agent: {id: 'seat', harnessType: 'opencode-desktop'}, mcpMatrix: agent.mcpServers}).mcpServers.map(row => ({...row,
            sourceRoot: generation.runtimeRoot, command: generation.executable,
            args      : [path.join(generation.runtimeRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', generation.runtimeRoot] : [])]}));
        FleetLifecycleService.installedRuntime     = {...generation, generation};
        FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_ID: 'fixture-plane', NEO_PLANE_DATA_ROOT: path.join(root, 'plane'), NEO_NL_PORT: String(server.address().port)});
        const captured = FleetLifecycleService.captureResidentMcpInputs(agent);
        try {
            FleetLifecycleService.openRuntimeCustody({directory});
            const reserved = await reserveWithRuntimeReferences({agent, runtimeGeneration: generation, servers: ['neural-link']});
            const source   = JSON.stringify({
                $schema: 'https://opencode.ai/config.json',
                mcp    : {
                    'neo-mjs-neural-link': {
                        type       : 'local',
                        command    : [generation.executable, path.join(generation.runtimeRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'neural-link'],
                        enabled    : true,
                        environment: {
                            NEO_AGENT_IDENTITY     : 'seat',
                            NEO_FLEET_LAUNCH_ISSUER: reserved.issuer,
                            NEO_FLEET_LAUNCH_GRANT : reserved.grants['neural-link']
                        }
                    }
                }
            }, null, 2) + '\n';
            fs.mkdirSync(opencodeConfigDir, {recursive: true, mode: 0o700});
            fs.mkdirSync(workspace, {recursive: true, mode: 0o755});
            fs.writeFileSync(path.join(opencodeConfigDir, 'opencode.jsonc'), source, {mode: 0o600});
            const profile = createOpenCodeLaunchBinding({identity: 'seat', issuer: reserved.issuer, opencodeConfigDir, workspaceRoot: workspace, source});
            FleetLifecycleService.processSignalFn  = () => {};
            FleetLifecycleService.processInspectFn = () => ({startedAt: STARTED_AT,
                command: spawn.calls[0] ? [spawn.calls[0].command, ...spawn.calls[0].args].join(' ') : ''});
            startWithRuntimeReferences('seat', {cwd: workspace, runtimeGeneration: generation, runtimePlan: plan,
                resolvedResidentMcpEnv: captured.environment,
                launchAdmission       : {generation: reserved.generation, plan, profile, residentInputs: {'neural-link': captured.owners['neural-link']}}});

            expect(Object.hasOwn(spawn.calls[0].opts.env, 'NEO_FLEET_BRIDGE_TOKEN')).toBe(false);
            expect(Object.hasOwn(spawn.calls[0].opts.env, 'NEO_NL_PORT')).toBe(false);

            const original = FleetLifecycleService.processes.get('seat');
            FleetLifecycleService.registry.getBridgeSigningAuthority = () => original.bridgeAuthority;
            FleetLifecycleService.registry.renewBridgeToken          = agentId => ({token: sign(agentId, later)});
            const grant    = parseLaunchCapability(reserved.grants['neural-link']);
            const request  = createLaunchRequest({grant, identity: 'seat', server: 'neural-link'});
            const response = verifyLaunchResponse(grant.secret, request, await service.redeem(request));
            const realNow  = Date.now;

            try {
                Date.now = () => later;
                expect(verifyBridgeToken(response.env.NEO_FLEET_BRIDGE_TOKEN, publicKey)).toBe('seat');
                expect(verifyBridgeToken(sign('seat', started), publicKey)).toBeNull();
            } finally {
                Date.now = realNow
            }
        } finally {
            service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
            service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready';
            if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
            service.httpServer = service.listening = service.issuerOrigin = null;
            FleetLifecycleService.processes.clear();
            server.clients.forEach(socket => socket.terminate());
            await new Promise(resolve => server.close(resolve));
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    // A seat whose process is gone at the next boot reads `stopped`, the state the roster starts from;
    // `exited` is what the first durable-custody builds wrote for it.
    for (const saved of ['stopped', 'exited', 'running']) {
        test(`boot recovery reads a seat whose process is gone as stopped: saved ${saved}`, async () => {
            const {spawn}    = installSeat('claude-desktop'), service = McpLaunchAdmissionService;
            const root       = fs.realpathSync(FleetLifecycleService.instanceRoot), directory = path.join(root, 'custody'), file = path.join(directory, 'issuer.json');
            const id         = 'a'.repeat(64), runtimeDirectory = path.join(root, id);
            const generation = {id, directory: runtimeDirectory, payloadDigest: 'b'.repeat(64),
                runtimeRoot: `${runtimeDirectory}/host.runtime/organism`, executable: `${runtimeDirectory}/host.runtime/node`};
            const agent = FleetLifecycleService.registry.getDefinition('seat');
            agent.mcpServers = {'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false};
            const plan = createManagedAgentWorkspacePlan({agent: {id: agent.id, harnessType: agent.harnessType}, mcpMatrix: agent.mcpServers}).mcpServers.map(row => ({...row,
                sourceRoot: generation.runtimeRoot, command: generation.executable,
                args      : [path.join(generation.runtimeRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', generation.runtimeRoot] : [])]}));
            FleetLifecycleService.instanceRoot     = root;
            FleetLifecycleService.installedRuntime = {...generation, generation};
            try {
                FleetLifecycleService.openRuntimeCustody({directory});
                const reserved = await reserveWithRuntimeReferences({agent, runtimeGeneration: generation});
                const profile  = createDesktopLaunchBinding({identity: 'seat', issuer: reserved.issuer, rows: {
                    'neo-mjs-neural-link': {env: {NEO_AGENT_IDENTITY: 'seat', NEO_FLEET_LAUNCH_ISSUER: reserved.issuer,
                        NEO_FLEET_LAUNCH_GRANT: reserved.grants['neural-link']}}
                }});
                startWithRuntimeReferences('seat', {cwd: CHECKOUT, runtimeGeneration: generation, runtimePlan: plan,
                    launchAdmission: {generation: reserved.generation, plan, profile}});
                if (saved === 'running') {
                    service.journal.close(); // the Fleet ends without a handoff while the seat runs
                } else {
                    await FleetLifecycleService.stop('seat');
                    expect(await FleetLifecycleService.handoffRuntimeCustody()).toEqual({state: 'handed-off'});
                }
                if (saved === 'exited') {
                    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
                    state.snapshot.seats[0].state = 'exited';
                    fs.writeFileSync(file, JSON.stringify(state) + '\n', {mode: 0o600});
                }
                expect(JSON.parse(fs.readFileSync(file, 'utf8')).snapshot.seats[0].state).toBe(saved);

                // The next Fleet boot; the install() seams read every pid as gone.
                if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
                service.httpServer = service.listening = service.issuerOrigin = service.journal = service.handoffPromise = null;
                service.continuityPhase = 'ready'; service.generations.clear(); service.grants.clear();
                FleetLifecycleService.processes.clear(); FleetLifecycleService.leasesAdopted = false;
                FleetLifecycleService.openRuntimeCustody({directory});
                await FleetLifecycleService.recoverRuntimeCustody({verifyRuntime: async () => null});

                expect(FleetLifecycleService.status('seat')).toMatchObject({state: 'stopped', running: false,
                    failureReason: saved === 'running' ? 'the seat exited while no Fleet server supervised it' : null});
                expect(JSON.parse(fs.readFileSync(file, 'utf8')).snapshot.seats[0].state).toBe('stopped');
                expect(spawn.calls).toHaveLength(1);
            } finally {
                service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
                service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready'; service.handoffPromise = null;
                if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
                service.httpServer = service.listening = service.issuerOrigin = null;
                FleetLifecycleService.processes.clear();
                fs.rmSync(root, {recursive: true, force: true});
            }
        });
    }

    test('a seat still running after an unclean predecessor recovers stale, and the next handoff carries it stale instead of refusing', async () => {
        const {spawn}    = installSeat('claude-desktop'), service = McpLaunchAdmissionService;
        const root       = fs.realpathSync(FleetLifecycleService.instanceRoot), directory = path.join(root, 'custody'), file = path.join(directory, 'issuer.json');
        const id         = 'a'.repeat(64), runtimeDirectory = path.join(root, id);
        const generation = {id, directory: runtimeDirectory, payloadDigest: 'b'.repeat(64),
            runtimeRoot: `${runtimeDirectory}/host.runtime/organism`, executable: `${runtimeDirectory}/host.runtime/node`};
        const runtime = async () => ({...generation, compatibility: {launchProtocol: 'neo-fleet-mcp-launch/v1'}});
        const agent   = FleetLifecycleService.registry.getDefinition('seat');
        agent.mcpServers = {'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false};
        const plan = createManagedAgentWorkspacePlan({agent: {id: agent.id, harnessType: agent.harnessType}, mcpMatrix: agent.mcpServers}).mcpServers.map(row => ({...row,
            sourceRoot: generation.runtimeRoot, command: generation.executable,
            args      : [path.join(generation.runtimeRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', generation.runtimeRoot] : [])]}));
        FleetLifecycleService.instanceRoot     = root;
        FleetLifecycleService.installedRuntime = {...generation, generation};
        try {
            FleetLifecycleService.openRuntimeCustody({directory});
            const reserved = await reserveWithRuntimeReferences({agent, runtimeGeneration: generation});
            const profile  = createDesktopLaunchBinding({identity: 'seat', issuer: reserved.issuer, rows: {
                'neo-mjs-neural-link': {env: {NEO_AGENT_IDENTITY: 'seat', NEO_FLEET_LAUNCH_ISSUER: reserved.issuer,
                    NEO_FLEET_LAUNCH_GRANT: reserved.grants['neural-link']}}
            }});
            startWithRuntimeReferences('seat', {cwd: CHECKOUT, runtimeGeneration: generation, runtimePlan: plan,
                launchAdmission: {generation: reserved.generation, plan, profile}});
            const original = FleetLifecycleService.processes.get('seat');
            service.journal.close(); // the Fleet ends without a handoff while the seat runs

            // The next Fleet boot finds the seat alive, but without a proved handoff its generation is stale.
            if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
            service.httpServer = service.listening = service.issuerOrigin = service.journal = service.handoffPromise = null;
            service.continuityPhase = 'ready'; service.generations.clear(); service.grants.clear();
            FleetLifecycleService.processes.clear(); FleetLifecycleService.leasesAdopted = false;
            FleetLifecycleService.processInspectFn = () => ({startedAt: original.pidStartedAt,
                command: [spawn.calls[0].command, ...spawn.calls[0].args].join(' ')});
            FleetLifecycleService.processSignalFn  = () => {};
            FleetLifecycleService.openRuntimeCustody({directory});

            expect((await FleetLifecycleService.recoverRuntimeCustody({verifyRuntime: runtime}))[0].state).toBe('stale');
            expect(FleetLifecycleService.status('seat').state).toBe('running');
            expect(await FleetLifecycleService.handoffRuntimeCustody({verifyRuntime: runtime})).toEqual({state: 'handed-off'});
            expect(JSON.parse(fs.readFileSync(file, 'utf8')).snapshot.generations.map(row => [row.agentId, row.state])).toEqual([['seat', 'stale']]);
            expect(spawn.calls).toHaveLength(1)
        } finally {
            service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
            service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready'; service.handoffPromise = null;
            if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
            service.httpServer = service.listening = service.issuerOrigin = null;
            FleetLifecycleService.processes.clear();
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    /**
     * Admitted, running Claude Desktop seats with Neural Link through Fleet's launcher, under one root and one
     * issuer, ready for a handoff. The Bridge answers each connection with the next queued key fingerprint, or
     * the right one once the queue is empty; a seat's `birth` overrides what its pid reads as. With `sealed`, each
     * seat pins its own real sealed generation, read by the default verifiers; otherwise `runtime` stands in for them.
     * With `remote`, each seat plans every server and the issuer admits Neural Link alone: the Codex Desktop shape.
     * With `answerDelayMs`, the Bridge holds each answer that long, the way a slow credential owner holds a proof.
     */
    async function admittedDesktopSeats(ids, {sealed = false, remote = false, answerDelayMs = 0} = {}) {
        const
            initialRoot       = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-handoff-per-seat-')),
            spawn             = install({agents: Object.fromEntries(ids.map(id => [id, curatedAgent(id, 'claude-desktop')]))}),
            root              = fs.realpathSync(initialRoot),
            directory         = path.join(root, 'custody'),
            service           = McpLaunchAdmissionService,
            id                = 'a'.repeat(64),
            runtimeDir        = path.join(root, id),
            sealedGenerations = sealed ? Object.fromEntries(await Promise.all(ids.map(async (agentId, index) =>
                [agentId, await sealRuntimeGeneration(root, {revision: (index + 10).toString(16)})]))) : null,
            pins              = sealedGenerations && Object.fromEntries(await Promise.all(Object.entries(sealedGenerations).map(async ([agentId, sealedGeneration]) =>
                [agentId, runtimeGenerationPin(await readRuntimeGeneration({directory: sealedGeneration.directory}))]))),
            generation        = pins?.[ids[0]] ?? {id, directory: runtimeDir, payloadDigest: 'b'.repeat(64),
                runtimeRoot: `${runtimeDir}/host.runtime/organism`, executable: `${runtimeDir}/host.runtime/node`},
            runtime           = async () => ({...generation, compatibility: {launchProtocol: 'neo-fleet-mcp-launch/v1'}}),
            answers           = [],
            bridge            = new WebSocketServer({host: '127.0.0.1', port: 0}),
            seats             = {};

        bridge.on('connection', socket => {
            const answer = () => { socket.send(JSON.stringify(createBridgeVerifierPayload(answers.shift() ?? 'e'.repeat(64)))); socket.close() };
            answerDelayMs ? setTimeout(answer, answerDelayMs) : answer()
        });
        await once(bridge, 'listening');
        FleetLifecycleService.instanceRoot         = root;
        FleetLifecycleService.harnessBinaryPaths   = {'claude-desktop': process.execPath};
        FleetLifecycleService.registry.listAgents  = () => ids.map(agentId => ({id: agentId}));
        FleetLifecycleService.installedRuntime     = {...generation, generation};
        FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_ID: 'fixture-plane', NEO_PLANE_DATA_ROOT: path.join(root, 'plane'), NEO_NL_PORT: String(bridge.address().port)});
        if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
        service.httpServer = service.listening = service.issuerOrigin = null;
        service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready';
        FleetLifecycleService.openRuntimeCustody({directory});

        for (const agentId of ids) {
            const home = path.join(root, agentId, 'harness', 'claude-desktop'), agent = FleetLifecycleService.registry.getDefinition(agentId);
            const pin  = pins?.[agentId] ?? generation;
            FleetLifecycleService.installedRuntime = {...pin, generation: pin}; // each seat was Started by a boot of its own runtime
            fs.mkdirSync(home, {recursive: true});
            agent.mcpServers = {'memory-core': remote, 'knowledge-base': remote, 'neural-link': true, 'github-workflow': remote, 'gitlab-workflow': false};
            const mcpTarget = remote ? {kind: 'tenant', credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN', resources: {
                'memory-core': {url: 'https://plane.example.test/mc/mcp'}, 'knowledge-base': {url: 'https://plane.example.test/kb/mcp'}
            }} : null;
            const plan = createManagedAgentWorkspacePlan({agent: {id: agentId, harnessType: 'claude-desktop'}, mcpMatrix: agent.mcpServers, mcpTarget}).mcpServers.map(row => ({...row,
                sourceRoot: pin.runtimeRoot, command: pin.executable,
                args      : [path.join(pin.runtimeRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', pin.runtimeRoot] : [])]}));
            const captured = FleetLifecycleService.captureResidentMcpInputs(agent, {remote});
            const reserved = await reserveWithRuntimeReferences({agent, runtimeGeneration: pin, servers: remote ? ['neural-link'] : null});
            const rows     = {'neo-mjs-neural-link': {command: pin.executable,
                args: [path.join(pin.runtimeRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'neural-link'],
                env : {NEO_AGENT_IDENTITY: agentId, NEO_FLEET_LAUNCH_ISSUER: reserved.issuer, NEO_FLEET_LAUNCH_GRANT: reserved.grants['neural-link']}}};
            const profile = createDesktopLaunchBinding({identity: agentId, issuer: reserved.issuer, rows});
            fs.writeFileSync(path.join(home, 'claude_desktop_config.json'), JSON.stringify({mcpServers: rows}), {mode: 0o600});
            fs.writeFileSync(path.join(home, '.neo-fleet-claude-desktop-profile.json'), JSON.stringify({version: 2,
                artifact: 'claude_desktop_config.json', sha256: profile.projectionSha256}), {mode: 0o600});
            startWithRuntimeReferences(agentId, {cwd: CHECKOUT, runtimeGeneration: pin, runtimePlan: plan,
                resolvedResidentMcpEnv: captured.environment,
                launchAdmission       : {generation: reserved.generation, plan, profile, residentInputs: captured.owners}});
            seats[agentId] = {reserved, record: FleetLifecycleService.processes.get(agentId), call: spawn.calls.at(-1), birth: null};
        }
        FleetLifecycleService.installedRuntime = {...generation, generation};

        const byPid = new Map(Object.values(seats).map(seat => [seat.record.pid, seat]));
        FleetLifecycleService.processInspectFn = pid => {
            const seat = byPid.get(pid);
            return seat && {startedAt: seat.birth ?? seat.record.pidStartedAt, command: [seat.call.command, ...seat.call.args].join(' ')}
        };
        FleetLifecycleService.processSignalFn = () => {};
        FleetLifecycleService.registry.getBridgeSigningAuthority = () => seats[ids[0]].record.bridgeAuthority;
        FleetLifecycleService.registry.renewBridgeToken          = () => ({token: 'renewed-fixture-token'});

        return {
            seats, spawn, runtime, answers, sealedGenerations, directory,
            sealed: () => JSON.parse(fs.readFileSync(path.join(directory, 'issuer.json'), 'utf8')).snapshot,
            /** The next Fleet boot, recovering from what the handoff sealed; `{}` recovers with the default verifier. */
            async reboot(options = {verifyRuntime: runtime}) {
                service.issuerOrigin = null; service.continuityPhase = 'ready'; service.handoffPromise = null;
                service.journal = null; service.generations.clear(); service.grants.clear();
                FleetLifecycleService.processes.clear(); FleetLifecycleService.leasesAdopted = false;
                FleetLifecycleService.openRuntimeCustody({directory, awaitRecovery: true});
                return FleetLifecycleService.recoverRuntimeCustody(options)
            },
            /** What a launch with this seat's Start-time grant receives now: the verified answer, else the unattributed refusal. */
            async redeem(agentId) {
                const grant   = parseLaunchCapability(seats[agentId].reserved.grants['neural-link']);
                const request = createLaunchRequest({grant, identity: agentId, server: 'neural-link'});
                const answer  = await service.redeem(request);
                return verifyLaunchResponse(grant.secret, request, answer) ?? answer
            },
            async teardown() {
                service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
                service.generations.clear(); service.grants.clear(); service.continuityPhase = 'ready'; service.handoffPromise = null;
                if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
                service.httpServer = service.listening = service.issuerOrigin = null;
                FleetLifecycleService.processes.clear();
                bridge.clients.forEach(socket => socket.terminate());
                await new Promise(resolve => bridge.close(resolve));
                for (const sealedGeneration of Object.values(sealedGenerations ?? {})) await removeSealed(sealedGeneration.directory);
                fs.rmSync(root, {recursive: true, force: true})
            }
        }
    }

    /** Each sealed generation as `[state, {server: state}]`, keyed by seat. */
    const dispositions = snapshot => Object.fromEntries(snapshot.generations.map(row =>
        [row.agentId, [row.state, Object.fromEntries(row.servers.map(server => [server.key, server.state]))]]));

    // Real pins are proved by their record at handoff; their bytes are the successor's to verify before authority returns.
    for (const [title, damage] of [
        ['real pins seal by their record and the successor\'s full read restores every seat', null],
        ['a pin whose payload bytes changed after Start still seals; the successor keeps only that seat stale', changePayloadBytes],
        ['a pin that gained an escaping link after Start still seals; the successor keeps only that seat stale', addEscapingLink]
    ]) {
        test(title, async () => {
            const fixture = await admittedDesktopSeats(['seat', 'peer'], {sealed: true}), stages = [];
            try {
                if (damage) await damage(fixture.sealedGenerations.seat);
                expect(await FleetLifecycleService.handoffRuntimeCustody({onStage: stage => stages.push(stage)})).toEqual({state: 'handed-off'});
                // the seats prove at once, so their witness lines arrive in the order their proofs settle
                expect([stages[0], ...stages.slice(1, 3).sort(), stages[3]])
                    .toEqual(['survivor-validation', 'survivor peer: verified', 'survivor seat: verified', 'proof-drain']);
                expect(dispositions(fixture.sealed())).toEqual({seat: ['active', {'neural-link': 'active'}], peer: ['active', {'neural-link': 'active'}]});
                expect((await fixture.reboot({})).map(row => [row.agentId, row.state, row.detail])).toEqual([
                    ['seat', damage ? 'stale' : 'active', damage ? 'runtime pin unverified' : null], ['peer', 'active', null]]);
                expect(await fixture.redeem('peer')).toMatchObject({outcome: 'admitted'});
                expect(await fixture.redeem('seat'), 'the bad pin keeps no grant').toMatchObject(damage ? {outcome: 'refused', code: 'unknown-grant'} : {outcome: 'admitted'})
            } finally {
                await fixture.teardown()
            }
        });
    }

    test('after an unclean issuer exit, recovery runs no payload inventory and a verifyRuntime spy sees zero full reads (#1198 AC-1)', async () => {
        const fixture = await admittedDesktopSeats(['seat', 'peer'], {sealed: true}), fullReads = [];
        try {
            McpLaunchAdmissionService.journal.close();
            if (McpLaunchAdmissionService.httpServer) {
                await new Promise(resolve => McpLaunchAdmissionService.httpServer.close(resolve));
            }
            McpLaunchAdmissionService.httpServer = McpLaunchAdmissionService.listening = null;
            const verifyRuntime = options => {
                fullReads.push(options.directory);
                return readRuntimeGeneration(options)
            };
            const recovered = await fixture.reboot({verifyRuntime});
            expect(recovered.map(row => [row.agentId, row.state])).toEqual([['seat', 'stale'], ['peer', 'stale']]);
            expect(fullReads).toEqual([]);
            expect(FleetLifecycleService.processes.get('seat').runtimeUnresolved).toBe(false);
            expect(FleetLifecycleService.processes.get('peer').runtimeUnresolved).toBe(false)
        } finally {
            await fixture.teardown()
        }
    });

    test('a seat pinned to the running generation causes no second inventory of it, and Start is refused until verification settles (#1198 AC-3, AC-4)', async () => {
        const fixture = await admittedDesktopSeats(['seat', 'peer'], {sealed: true}), fullReads = [];
        try {
            expect(await FleetLifecycleService.handoffRuntimeCustody()).toEqual({state: 'handed-off'});
            const verifyRuntime = options => {
                fullReads.push(options.directory);
                return readRuntimeGeneration(options)
            };
            FleetLifecycleService.installedRuntime = await bindCurrentRuntime({
                args       : runtimeGenerationArguments(fixture.sealedGenerations.seat),
                runtimeRoot: fixture.sealedGenerations.seat.runtimeRoot,
                executable : fixture.sealedGenerations.seat.executable,
                verifyRuntime
            });
            expect(fullReads, 'record bind at boot performs zero full reads').toEqual([]);
            expect(() => FleetLifecycleService.start('seat', {
                cwd              : CHECKOUT,
                runtimeGeneration: FleetLifecycleService.installedRuntime.generation
            })).toThrow('Fleet Start refused: running runtime generation is not verified.');
            expect(FleetLifecycleService.startGate(), 'the roster closes Start while the bound runtime is unverified')
                .toEqual({state: 'booting', reason: 'the Fleet is verifying its runtime: Start opens when it finishes'});

            await FleetLifecycleService.installedRuntime.verify();
            expect(fullReads).toEqual([fixture.sealedGenerations.seat.directory]);

            McpLaunchAdmissionService.journal?.close();
            McpLaunchAdmissionService.journal = null;
            McpLaunchAdmissionService.generations.clear();
            McpLaunchAdmissionService.grants.clear();
            FleetLifecycleService.processes.clear();
            FleetLifecycleService.leasesAdopted = false;
            FleetLifecycleService.openRuntimeCustody({directory: fixture.directory, awaitRecovery: true});
            expect(McpLaunchAdmissionService.continuityPhase).toBe('pending-recovery');
            expect(() => FleetLifecycleService.start('seat', {
                cwd              : CHECKOUT,
                runtimeGeneration: FleetLifecycleService.installedRuntime.generation
            })).toThrow('Fleet Start refused: launch continuity is not ready.');
            expect(FleetLifecycleService.startGate(), 'the roster closes Start while recovery is pending, the runtime verified')
                .toEqual({state: 'booting', reason: 'the Fleet is verifying its runtime: Start opens when it finishes'});

            const recovered = await FleetLifecycleService.recoverRuntimeCustody({verifyRuntime});
            expect(McpLaunchAdmissionService.continuityPhase).toBe('ready');
            expect(FleetLifecycleService.startGate(), 'the gate opens once recovery settles').toBeNull();
            expect(recovered.map(row => [row.agentId, row.state])).toEqual([['seat', 'active'], ['peer', 'active']]);
            expect(fullReads, 'running generation is not inventoried a second time during recovery').toEqual([
                fixture.sealedGenerations.seat.directory,
                fixture.sealedGenerations.peer.directory
            ]);

            const brokenRuntime = await bindCurrentRuntime({
                args         : runtimeGenerationArguments(fixture.sealedGenerations.seat),
                runtimeRoot  : fixture.sealedGenerations.seat.runtimeRoot,
                executable   : fixture.sealedGenerations.seat.executable,
                verifyRuntime: async () => {
                    throw Object.assign(new Error('digest mismatch'), {code: 'runtime-integrity-failed'});
                }
            });
            FleetLifecycleService.installedRuntime = brokenRuntime;
            await expect(brokenRuntime.verify()).rejects.toMatchObject({code: 'runtime-integrity-failed'});
            McpLaunchAdmissionService.failRuntimeVerification();
            expect(McpLaunchAdmissionService.continuityPhase).toBe('unavailable');
            expect(() => FleetLifecycleService.start('seat', {
                cwd              : CHECKOUT,
                runtimeGeneration: brokenRuntime.generation
            })).toThrow('Fleet Start refused: running runtime generation failed verification (runtime-integrity-failed).');
            expect(FleetLifecycleService.startGate(), 'a failed verification is named, not read as still verifying').toEqual({
                state : 'refused',
                reason: 'the Fleet refuses Starts: running runtime generation failed verification (runtime-integrity-failed)'
            });

            FleetLifecycleService.installedRuntime = null;
            expect(FleetLifecycleService.startGate(), 'an unavailable continuity names its phase')
                .toEqual({state: 'refused', reason: 'the Fleet refuses Starts: launch continuity is unavailable'})
        } finally {
            await fixture.teardown()
        }
    });

    test('host-verified boot skips re-hashing current runtime while parallel prefetch isolates a tampered retained runtime', async () => {
        const fixture  = await admittedDesktopSeats(['seat', 'peer', 'third'], {sealed: true}), fullReads = [];
        let   prefetch = null;
        try {
            expect(await FleetLifecycleService.handoffRuntimeCustody()).toEqual({state: 'handed-off'});
            await changePayloadBytes(fixture.sealedGenerations.peer);

            const verifyRuntime = options => {
                fullReads.push(options.directory);
                return readRuntimeGeneration(options)
            };
            const verifiedSeat = await readRuntimeGeneration({directory: fixture.sealedGenerations.seat.directory});
            const proofText    = JSON.stringify(formatRuntimeVerificationProof(verifiedSeat));
            FleetLifecycleService.installedRuntime = await bindCurrentRuntime({
                args          : runtimeGenerationArguments(fixture.sealedGenerations.seat),
                runtimeRoot   : fixture.sealedGenerations.seat.runtimeRoot,
                executable    : fixture.sealedGenerations.seat.executable,
                verificationFd: 4,
                readProofFd   : async () => proofText,
                verifyRuntime
            });

            McpLaunchAdmissionService.journal?.close();
            McpLaunchAdmissionService.journal = null;
            McpLaunchAdmissionService.generations.clear();
            McpLaunchAdmissionService.grants.clear();
            FleetLifecycleService.processes.clear();
            FleetLifecycleService.leasesAdopted = false;
            FleetLifecycleService.openRuntimeCustody({directory: fixture.directory, awaitRecovery: true});

            prefetch = createRetainedRuntimePrefetch({
                previous  : McpLaunchAdmissionService.journal.previous,
                currentPin: runtimeGenerationPin(FleetLifecycleService.installedRuntime.generation),
                verifyRuntime
            });
            expect(prefetch).not.toBeNull();

            await FleetLifecycleService.installedRuntime.verify();
            expect(FleetLifecycleService.installedRuntime.verifiedByHost).toBe(true);

            const recovered = await FleetLifecycleService.recoverRuntimeCustody({prefetch, verifyRuntime});
            expect(recovered).toEqual([
                {agentId: 'seat',  state: 'active', reason: null,                  detail: null},
                {agentId: 'peer',  state: 'stale',  reason: 'recovery-unverified', detail: 'runtime pin unverified'},
                {agentId: 'third', state: 'active', reason: null,                  detail: null}
            ]);
            expect(FleetLifecycleService.processes.get('peer').runtimeUnresolved).toBe(true);
            expect(FleetLifecycleService.processes.get('third').runtimeUnresolved).toBe(false);
            expect(fullReads.slice().sort()).toEqual([
                fixture.sealedGenerations.peer.directory,
                fixture.sealedGenerations.third.directory
            ].sort());
        } finally {
            await prefetch?.release?.();
            await fixture.teardown()
        }
    });

    test('a survivor that plans every server but was admitted only Neural Link seals and recovers active', async () => {
        const fixture = await admittedDesktopSeats(['seat'], {remote: true}), stages = [];
        try {
            expect(fixture.seats.seat.record.runtimeStart.targets.map(row => row.key).sort())
                .toEqual(['github-workflow', 'knowledge-base', 'memory-core', 'neural-link']);
            expect(await FleetLifecycleService.handoffRuntimeCustody({verifyRuntime: fixture.runtime, onStage: stage => stages.push(stage)})).toEqual({state: 'handed-off'});
            expect(stages).toContain('survivor seat: verified');
            expect(dispositions(fixture.sealed())).toEqual({seat: ['active', {'neural-link': 'active'}]});
            expect((await fixture.reboot()).map(row => [row.agentId, row.state])).toEqual([['seat', 'active']]);
            expect(await fixture.redeem('seat')).toMatchObject({outcome: 'admitted'})
        } finally {
            await fixture.teardown()
        }
    });

    // Only a planned target the issuer never granted is set aside: the granted servers stay the check.
    for (const [title, change, reason] of [
        ['a granted server without its target row', start => { start.targets = start.targets.filter(row => row.key !== 'neural-link') },
            'server set changed'],
        ['a grant the issuer never minted', start => { start.profile.grants['github-workflow'] = structuredClone(start.profile.grants['neural-link']) },
            'Launch profile is unverified: row-set-mismatch.']
    ]) {
        test(`a survivor with ${title} is still refused`, async () => {
            const fixture = await admittedDesktopSeats(['seat'], {remote: true}), stages = [];
            try {
                change(fixture.seats.seat.record.runtimeStart);
                expect(await FleetLifecycleService.handoffRuntimeCustody({verifyRuntime: fixture.runtime, onStage: stage => stages.push(stage)})).toEqual({state: 'handed-off'});
                expect(stages).toContain(`survivor seat: unresolved (${reason})`);
                expect(dispositions(fixture.sealed())).toEqual({seat: ['revoked', {'neural-link': 'revoked'}]})
            } finally {
                await fixture.teardown()
            }
        });
    }

    test('one seat whose Neural Link proof fails loses only that grant; the handoff seals and the successor recovers both seats', async () => {
        const fixture = await admittedDesktopSeats(['seat', 'peer']), stages = [];
        try {
            // the seats prove at once: the first connection is proved and the second refused, whichever seat made it
            fixture.answers.push('e'.repeat(64), 'f'.repeat(64));
            expect(await FleetLifecycleService.handoffRuntimeCustody({verifyRuntime: fixture.runtime, onStage: stage => stages.push(stage)})).toEqual({state: 'handed-off'});
            const [refused, proved] = stages.includes('survivor peer: neural-link revoked') ? ['peer', 'seat'] : ['seat', 'peer'];
            expect(stages).toEqual(expect.arrayContaining([`survivor ${refused}: neural-link revoked`, `survivor ${proved}: verified`]));
            expect(dispositions(fixture.sealed())).toEqual({[proved]: ['active', {'neural-link': 'active'}], [refused]: ['active', {'neural-link': 'revoked'}]});

            expect((await fixture.reboot()).map(row => [row.agentId, row.state])).toEqual([['seat', 'active'], ['peer', 'active']]);
            expect(await fixture.redeem(proved)).toMatchObject({outcome: 'admitted', env: {NEO_FLEET_BRIDGE_TOKEN: 'renewed-fixture-token'}});
            expect(await fixture.redeem(refused), 'the revoked server waits for the seat\'s next Start').toMatchObject({outcome: 'refused', code: 'revoked', reason: 'recovery-unverified'});
            expect(fixture.spawn.calls).toHaveLength(2) // neither seat was started again
        } finally {
            await fixture.teardown()
        }
    });

    // a refused handoff strands every running seat, so the survivor stage may cost the slowest seat, never the sum
    test('three survivors whose proofs each take 400 ms seal inside a 1000 ms deadline, on one runtime verify', async () => {
        const fixture = await admittedDesktopSeats(['seat', 'peer', 'third'], {answerDelayMs: 400}), stages = [], runtimeReads = [];
        try {
            const verifyRuntime = options => (runtimeReads.push(options.directory), fixture.runtime(options));
            expect(await FleetLifecycleService.handoffRuntimeCustody({verifyRuntime, deadlineMs: 1000, onStage: stage => stages.push(stage)}))
                .toEqual({state: 'handed-off'});
            expect(stages.filter(stage => stage.startsWith('survivor ')).sort())
                .toEqual(['survivor peer: verified', 'survivor seat: verified', 'survivor third: verified']);
            expect(runtimeReads, 'seats on one pin share its verify').toHaveLength(1)
        } finally {
            await fixture.teardown()
        }
    });

    test('a seat that fails its original-Start check loses its generation and is carried unresolved; seen again, its old grant still refuses', async () => {
        const fixture = await admittedDesktopSeats(['seat', 'peer']), stages = [];
        try {
            fixture.seats.peer.birth = 'Thu Oct  1 09:30:00 2026'; // peer's pid now answers as another process
            expect(await FleetLifecycleService.handoffRuntimeCustody({verifyRuntime: fixture.runtime, onStage: stage => stages.push(stage)})).toEqual({state: 'handed-off'});
            expect(stages).toContain('survivor peer: unresolved (seat peer is not a live original Start)');
            const sealed = fixture.sealed();
            expect(dispositions(sealed)).toEqual({seat: ['active', {'neural-link': 'active'}], peer: ['revoked', {'neural-link': 'revoked'}]});
            expect(sealed.seats.map(row => [row.start.agentId, row.ownershipUnresolved])).toEqual([['seat', false], ['peer', true]]);

            fixture.seats.peer.birth = null; // the same process reads as its original Start again
            expect((await fixture.reboot()).map(row => [row.agentId, row.state])).toEqual([['seat', 'active'], ['peer', 'revoked']]);
            expect(await fixture.redeem('peer'), 'a later observation cannot resurrect revoked authority').toMatchObject({outcome: 'refused', code: 'unknown-grant'});
            expect(await fixture.redeem('seat')).toMatchObject({outcome: 'admitted'});
            expect(FleetLifecycleService.status('peer').runtimeGeneration.pin, 'its runtime was never treated as retired').not.toBe('released');
            expect(fixture.spawn.calls).toHaveLength(2)
        } finally {
            await fixture.teardown()
        }
    });

    test('a record that a refused Start left holds no process: the handoff passes it over and seals for the running seat', async () => {
        const fixture = await admittedDesktopSeats(['seat']), stages = [];
        try {
            // what a Codex Desktop Start leaves when its capability probe refuses the installed build before spawn
            FleetLifecycleService.publishUnavailable({id: 'refused', launch: {}, resolvedCommand: process.execPath, reason: 'updater-disable-predicate-missing'});
            expect(await FleetLifecycleService.handoffRuntimeCustody({verifyRuntime: fixture.runtime, onStage: stage => stages.push(stage)})).toEqual({state: 'handed-off'});
            expect(stages).toContain('survivor seat: verified');
            expect(dispositions(fixture.sealed())).toEqual({seat: ['active', {'neural-link': 'active'}]})
        } finally {
            await fixture.teardown()
        }
    });

    // The refusals the handoff keeps: none is one seat's unprovable fact. A `failed` label alone never passes a seat over.
    for (const [label, arrange, reason] of [
        ['a Start still pending', () => FleetLifecycleService.pendingStarts.set('late', new Map()), 'a Start is pending'],
        ['a seat without a generation-bound Start', ({seats}) => { delete seats.peer.record.runtimeStart }, 'seat peer is not a live original Start'],
        ['a held seat without a generation-bound Start', ({seats}) => {
            delete seats.peer.record.runtimeStart;
            FleetLifecycleService.holdUnidentifiedSeat(seats.peer.record)
        }, 'seat peer is not a live original Start']
    ]) {
        test(`${label} still refuses the whole handoff, and the refusal revokes nothing`, async () => {
            const fixture = await admittedDesktopSeats(['seat', 'peer']), stages = [];
            try {
                arrange(fixture);
                await expect(FleetLifecycleService.handoffRuntimeCustody({verifyRuntime: fixture.runtime, onStage: stage => stages.push(stage)}))
                    .rejects.toThrow('Fleet continuity refused: survivor-validation.');
                expect(stages.at(-1)).toBe(`refused at survivor-validation: ${reason}`);
                expect(dispositions(fixture.sealed())).toEqual({seat: ['active', {'neural-link': 'active'}], peer: ['active', {'neural-link': 'active'}]})
            } finally {
                FleetLifecycleService.pendingStarts.delete('late');
                await fixture.teardown()
            }
        });
    }

    test('Desktop activation commits its exact process/profile binding before admission; an exit write failure still completes physical cleanup', async () => {
        const {spawn}    = installSeat('claude-desktop'), service = McpLaunchAdmissionService;
        const root       = fs.realpathSync(FleetLifecycleService.instanceRoot), directory = path.join(root, 'custody');
        const id         = 'a'.repeat(64), runtimeDirectory = path.join(root, id);
        const generation = {id, directory: runtimeDirectory, payloadDigest: 'b'.repeat(64),
            runtimeRoot: `${runtimeDirectory}/host.runtime/organism`, executable: `${runtimeDirectory}/host.runtime/node`};
        const agent = FleetLifecycleService.registry.getDefinition('seat');
        agent.mcpServers = {'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false};
        const plan = createManagedAgentWorkspacePlan({agent: {id: agent.id, harnessType: agent.harnessType}, mcpMatrix: agent.mcpServers}).mcpServers.map(row => ({...row,
            sourceRoot: generation.runtimeRoot, command: generation.executable,
            args      : [path.join(generation.runtimeRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', generation.runtimeRoot] : [])]}));
        FleetLifecycleService.installedRuntime = {...generation, generation};
        let fail = false;
        try {
            FleetLifecycleService.openRuntimeCustody({directory, writeAtomic(file, content, options) {
                if (fail) throw Error('fixture lost revocation write');
                return writeFileAtomicSync(file, content, options);
            }});
            const reserved = await reserveWithRuntimeReferences({agent, runtimeGeneration: generation});
            const profile  = createDesktopLaunchBinding({identity: 'seat', issuer: reserved.issuer, rows: {
                'neo-mjs-neural-link': {env: {NEO_AGENT_IDENTITY: 'seat', NEO_FLEET_LAUNCH_ISSUER: reserved.issuer,
                    NEO_FLEET_LAUNCH_GRANT: reserved.grants['neural-link']}}
            }});
            startWithRuntimeReferences('seat', {cwd: CHECKOUT, runtimeGeneration: generation, runtimePlan: plan,
                launchAdmission: {generation: reserved.generation, plan, profile}});
            const snapshot = JSON.parse(fs.readFileSync(path.join(directory, 'issuer.json'), 'utf8')).snapshot;
            expect(snapshot.generations[0]).toMatchObject({id: reserved.generation, state: 'active', runtime: generation});
            expect(snapshot.seats[0].start).toMatchObject({admissionGeneration: reserved.generation, profile, leaseRequired: true,
                bridgeAuthority: {source: 'registry-file', publicKeySha256: 'e'.repeat(64)},
                targets        : [{key: 'neural-link', target: 'resident', args: plan.find(row => row.key === 'neural-link').args,
                    slots: [{name: 'NEO_NL_PORT', required: false, state: 'absent'},
                        {name: 'NEO_FLEET_BRIDGE_TOKEN', required: true, state: 'owner'}]}]});
            expect(snapshot.generations[0].credentialBindings.NEO_FLEET_BRIDGE_TOKEN).toMatchObject({
                kind: 'bridge-token', agentId: 'seat', authority: snapshot.seats[0].start.bridgeAuthority});
            expect(service.generations.get('seat').servers.get('neural-link').env).not.toHaveProperty('NEO_FLEET_BRIDGE_TOKEN');
            expect(JSON.stringify(snapshot)).not.toContain('bridge_seat_token');
            expect(JSON.stringify(snapshot)).not.toContain(reserved.grants['neural-link']);
            fail = true;
            spawn.calls[0].child.emit('exit', 0, null);
            expect(FleetLifecycleService.status('seat')).toMatchObject({state: 'stopped', runtimeGeneration: {pin: 'unknown'}});
            expect(service.journalFailed).toBe(true);
            expect(() => service.journal.handoff(service.admissionSnapshot(), reserved.issuer)).toThrow(/durability-failed/);
        } finally {
            service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
            service.generations.clear(); service.grants.clear();
            if (service.httpServer) await new Promise(resolve => service.httpServer.close(resolve));
            service.httpServer = null; service.listening = null; service.issuerOrigin = null;
            FleetLifecycleService.processes.clear();
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    test('a seat without admission grants publishes its original runtime in the same journal, and a lost exit write retains uncertainty', async () => {
        const {spawn}    = installSeat('codex-desktop'), service = McpLaunchAdmissionService;
        const root       = fs.realpathSync(FleetLifecycleService.instanceRoot), directory = path.join(root, 'custody');
        const id         = 'a'.repeat(64), runtimeDirectory = path.join(root, id);
        const generation = {id, directory: runtimeDirectory, payloadDigest: 'b'.repeat(64),
            runtimeRoot: `${runtimeDirectory}/host.runtime/organism`, executable: `${runtimeDirectory}/host.runtime/node`};
        FleetLifecycleService.installedRuntime = {...generation, generation};
        FleetLifecycleService.codexDesktopCleanupFn = async () => {};
        let fail = false;
        try {
            FleetLifecycleService.openRuntimeCustody({directory, writeAtomic(file, content, options) {
                if (fail) throw Error('fixture lost exit write');
                return writeFileAtomicSync(file, content, options);
            }});
            const mint = FleetLifecycleService.registry.mintBridgeToken;
            expect(() => FleetLifecycleService.start('seat', {cwd: CHECKOUT, runtimeGeneration: generation, runtimePlan: []}))
                .toThrow(/not guarded/);
            expect(spawn.calls).toHaveLength(0);
            FleetLifecycleService.registry.mintBridgeToken = () => ({token: 'unbound-fixture-token'});
            expect(() => startWithRuntimeReferences('seat', {cwd: CHECKOUT, runtimeGeneration: generation, runtimePlan: []}))
                .toThrow(/original Bridge signing authority was not captured/);
            expect(spawn.calls).toHaveLength(0);
            FleetLifecycleService.registry.mintBridgeToken = mint;
            const status   = startWithRuntimeReferences('seat', {cwd: CHECKOUT, runtimeGeneration: generation, runtimePlan: []});
            const file     = path.join(directory, 'issuer.json');
            const snapshot = JSON.parse(fs.readFileSync(file, 'utf8')).snapshot;
            expect(snapshot.generations).toEqual([]);
            expect(snapshot.seats).toHaveLength(1);
            expect(snapshot.seats[0]).toMatchObject({state: 'running', start: {
                agentId: 'seat', identity: 'seat', pid: status.pid, runtime: generation, leaseRequired: true, profile: null
            }});
            expect(JSON.stringify(snapshot)).not.toContain('bridge_seat_token');
            fail = true;
            await FleetLifecycleService.stop('seat');
            expect(spawn.calls[0].child.signals).toContain('SIGTERM');
            expect(service.journalFailed).toBe(true);
            expect(FleetLifecycleService.status('seat').runtimeGeneration.pin).toBe('unknown');
            expect(JSON.parse(fs.readFileSync(file, 'utf8')).snapshot.seats[0].state).toBe('running');
        } finally {
            service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
            FleetLifecycleService.processes.clear();
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    test('a failed original-Start publication stops the new child and never reports a successful Start', async () => {
        const {spawn}    = installSeat('codex-desktop'), service = McpLaunchAdmissionService;
        const root       = fs.realpathSync(FleetLifecycleService.instanceRoot), directory = path.join(root, 'custody');
        const id         = 'a'.repeat(64), runtimeDirectory = path.join(root, id);
        const generation = {id, directory: runtimeDirectory, payloadDigest: 'b'.repeat(64),
            runtimeRoot: `${runtimeDirectory}/host.runtime/organism`, executable: `${runtimeDirectory}/host.runtime/node`};
        FleetLifecycleService.installedRuntime = {...generation, generation};
        FleetLifecycleService.codexDesktopCleanupFn = async () => {};
        let fail = false;
        try {
            FleetLifecycleService.openRuntimeCustody({directory, writeAtomic(file, content, options) {
                if (fail) throw Error('fixture lost Start write');
                return writeFileAtomicSync(file, content, options);
            }});
            fail = true;
            expect(() => startWithRuntimeReferences('seat', {cwd: CHECKOUT, runtimeGeneration: generation, runtimePlan: []}))
                .toThrow(/durability-failed/);
            await expect.poll(() => FleetLifecycleService.processes.get('seat')?.state).toBe('stopped');
            expect(spawn.calls[0].child.signals).toContain('SIGTERM');
            expect(JSON.parse(fs.readFileSync(path.join(directory, 'issuer.json'), 'utf8')).snapshot.seats).toEqual([]);
            expect(() => FleetLifecycleService.start('seat')).toThrow(/runtime custody is frozen/);
            expect(FleetLifecycleService.startGate(), 'the roster closes Start on frozen custody too')
                .toEqual({state: 'refused', reason: 'the Fleet refuses Starts: its runtime custody is frozen'});
        } finally {
            service.journal?.close(); service.journal = null; service.journalFailed = false; service.readSeatStarts = null;
            FleetLifecycleService.processes.clear();
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    /** The lease a previous Fleet server left behind. */
    function writeLease(home, extra = {}) {
        fs.writeFileSync(path.join(home, LEASE_FILE), JSON.stringify({
            version  : 1, agentId: 'seat', harnessType: 'claude-desktop', pid: 4242, pidStartedAt: STARTED_AT,
            startedAt: '2026-10-01T09:00:00.000Z', cwd: null, ...extra
        }))
    }

    /**
     * A host process table behind both seams: `pid → {alive, startedAt, command, dieOn, reusedOn, hidden}`.
     * `reusedOn` hands the pid to a newer process on that signal; `hidden` makes a live row uninspectable.
     */
    function stubProcessTable(rows) {
        const signals = [];

        FleetLifecycleService.processInspectFn = pid => rows[pid]?.alive && !rows[pid].hidden ? {startedAt: rows[pid].startedAt, command: rows[pid].command} : null;
        FleetLifecycleService.processSignalFn  = (pid, signal) => {
            const row = rows[pid];

            if (!row?.alive) throw Object.assign(new Error('no such process'), {code: 'ESRCH'});
            if (signal === 0) return;
            signals.push(signal);
            if (row.dieOn?.includes(signal)) row.alive = false;
            if (row.reusedOn === signal) row.startedAt = 'Thu Oct  1 09:45:00 2026'
        };

        return signals
    }

    /** The leased seat's own main process, exactly as launched. */
    const seatRow = (profile, extra = {}) => ({4242: {alive: true, startedAt: STARTED_AT, command: `${process.execPath} --user-data-dir=${profile}`, ...extra}});

    test('an app-bundle seat spawns detached with no pipe held by the Fleet server; a CLI seat keeps its held stdin', () => {
        for (const harnessType of ['antigravity', 'claude-desktop', 'codex-desktop']) {
            const {spawn} = installSeat(harnessType);

            FleetLifecycleService.start('seat', {cwd: CHECKOUT});

            expect(spawn.calls[0].opts.detached, harnessType).toBe(true);
            expect(spawn.calls[0].opts.stdio, harnessType).toBe('ignore');
            expect(spawn.calls[0].child.unrefed, harnessType).toBe(true)
        }

        const {spawn} = installSeat('codex');

        FleetLifecycleService.start('seat');

        expect(spawn.calls[0].opts.detached).toBeUndefined();
        expect(spawn.calls[0].opts.stdio).toEqual(['pipe', 'ignore', 'pipe']);
        expect(spawn.calls[0].child.unrefed).toBeUndefined()
    });

    test('an app-bundle seat leases its pid at spawn without a secret, and drops the lease when it stops', async () => {
        const {home} = installSeat('claude-desktop');

        FleetLifecycleService.processInspectFn = () => ({startedAt: STARTED_AT, command: `${process.execPath} --user-data-dir=${home}`});

        const
            {pid} = FleetLifecycleService.start('seat', {cwd: CHECKOUT}),
            raw   = fs.readFileSync(path.join(home, LEASE_FILE), 'utf8');

        expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['agentId', 'cwd', 'harnessType', 'pid', 'pidStartedAt', 'startedAt', 'version']);
        expect(JSON.parse(raw)).toMatchObject({agentId: 'seat', harnessType: 'claude-desktop', pid, pidStartedAt: STARTED_AT});
        expect(raw).not.toContain(FIXTURE_PAT);
        expect(raw).not.toContain('bridge_seat_token');

        await FleetLifecycleService.stop('seat');

        expect(fs.existsSync(path.join(home, LEASE_FILE))).toBe(false)
    });

    test('a fresh Fleet server re-adopts a seat whose lease the live process matches: running, adopted, the leased pid', () => {
        const {home, profile} = installSeat('claude-desktop');

        // The seat can write its own lease: a command it names is never what the status reports.
        writeLease(home, {launchCommand: '/tmp/planted', authCommand: '/tmp/planted'});
        stubProcessTable({4242: {alive: true, startedAt: STARTED_AT, command: `${process.execPath} --user-data-dir=${profile}`}});

        expect(FleetLifecycleService.status('seat')).toMatchObject({
            state: 'running', running: true, adopted: true, pid: 4242, instanceHome: home, launchCommand: process.execPath, authCommand: null
        });
        expect(FleetLifecycleService.listRunning().map(row => row.id)).toEqual(['seat'])
    });

    test('a lease whose pid is free or now belongs to a newer process is removed, and the agent reads an observed stop with why', () => {
        const cases = {
            gone  : () => ({}),
            reused: profile => seatRow(profile, {startedAt: 'Thu Oct  1 09:30:00 2026'})
        };

        for (const [name, rows] of Object.entries(cases)) {
            const {home, profile} = installSeat('claude-desktop');

            writeLease(home);
            stubProcessTable(rows(profile));

            expect(FleetLifecycleService.status('seat'), name).toMatchObject({
                state: 'stopped', running: false, adopted: false, failureReason: 'the seat exited while no Fleet server supervised it'
            });
            expect(fs.existsSync(path.join(home, LEASE_FILE)), name).toBe(false);
            // The fleet view: an observed stop with that reason, never "outside fleet supervision".
            expect(FleetManager.fleetRuntimeStatus(), name).toEqual([{
                agentId          : 'seat', state: 'stopped', running: false, confidence: 'observed', source: 'fleet:runtimeStatus',
                failureReason    : 'the seat exited while no Fleet server supervised it',
                runtimeGeneration: {id: null, directory: null, runtimeRoot: null, executable: null, payloadDigest: null, pin: 'unknown'}
            }])
        }
    });

    test('an unreadable or foreign lease is retained and cannot authorize a replacement or completed cleanup', () => {
        const cases = {
            stranger  : home => writeLease(home, {agentId: 'another-seat'}),   // pid, start time and profile all match
            unreadable: home => fs.writeFileSync(path.join(home, LEASE_FILE), '{"pid": 42')
        };

        for (const [name, plant] of Object.entries(cases)) {
            const {home, profile} = installSeat('claude-desktop');

            plant(home);
            stubProcessTable(seatRow(profile));

            expect(FleetLifecycleService.status('seat'), name).toMatchObject({state: 'stopped', adopted: false,
                cleanupUnresolved: true, failureReason: 'the seat lease is invalid'});
            expect(fs.existsSync(path.join(home, LEASE_FILE)), name).toBe(true);
            expect(() => FleetLifecycleService.start('seat'), name).toThrow(/move the invalid lease aside and restart Fleet/);
        }
    });

    test('a held invalid lease clears once its recorded process exits or the PID is reused', () => {
        for (const reused of [false, true]) {
            const {home, profile} = installSeat('claude-desktop');
            const rows            = seatRow(profile), signals = stubProcessTable(rows);
            FleetLifecycleService.processListFn = () => Object.values(rows).filter(row => row.alive).map(row => row.command);
            writeLease(home, {bindingIncarnation: 'older-incarnation'});

            expect(FleetLifecycleService.status('seat').cleanupUnresolved).toBe(true);
            expect(fs.existsSync(path.join(home, LEASE_FILE))).toBe(true);
            if (reused) {
                rows[4242].startedAt = 'Thu Oct 1 11:00:00 2026';
                expect(FleetLifecycleService.status('seat').cleanupUnresolved).toBe(true);
                rows[4242].command = '/usr/bin/sleep 120';
            } else {
                rows[4242].alive = false;
            }

            expect(FleetLifecycleService.status('seat')).toMatchObject({state: 'stopped', cleanupUnresolved: false});
            expect(fs.existsSync(path.join(home, LEASE_FILE))).toBe(false);
            expect(signals).toEqual([]);
        }
    });

    /**
     * A store double over real executable Claude Desktop copies under the seat's agents root, listed newest first. Their
     * ledger is written too, so `harnessGenerationStore = null` hands the same copies to the real store.
     */
    function claudeGenerationCopies() {
        const root = path.join(FleetLifecycleService.instanceRoot, 'harnesses'), generations = [];

        FleetLifecycleService.harnessGenerationRoot  = root;
        FleetLifecycleService.harnessGenerationStore = {
            list      : ({family}) => family === 'claude-desktop' ? [...generations].reverse() : [],
            readLedger: () => ({version: 1, admitted: [], rejected: []})
        };

        return {
            admit(id, buildVersion = '1') {
                const appBundle = path.join(root, 'claude-desktop', id, 'Claude.app'), binaryPath = path.join(appBundle, 'Contents', 'MacOS', 'Claude');

                fs.mkdirSync(path.dirname(binaryPath), {recursive: true});
                fs.symlinkSync(process.execPath, binaryPath);
                generations.push({id, appBundle, binaryPath, shortVersion: '1.0', buildVersion});
                fs.writeFileSync(path.join(root, 'claude-desktop', 'ledger.json'), JSON.stringify({version: 1, rejected: [],
                    admitted: generations.map(entry => ({id: entry.id, appName: 'Claude.app', executable: 'Claude', shortVersion: '1.0', buildVersion: entry.buildVersion}))}));
                return binaryPath
            },
            present: id => fs.existsSync(path.join(root, 'claude-desktop', id))
        }
    }

    const claudePin = (id, buildVersion = '1') => ({family: 'claude-desktop', generationId: id, shortVersion: '1.0', buildVersion});

    test('a Start from a harness generation launches it and pins it in the status and the lease; a later admission never re-pins the running seat', () => {
        const {spawn, home} = installSeat('claude-desktop'), copies = claudeGenerationCopies(), first = copies.admit('a'.repeat(64));

        FleetLifecycleService.harnessGenerationOptIns = {'claude-desktop': true};
        FleetLifecycleService.processInspectFn        = () => ({startedAt: STARTED_AT, command: `${first} --user-data-dir=${home}`});
        FleetLifecycleService.start('seat', {cwd: CHECKOUT});

        expect(spawn.calls[0].command).toBe(first);
        expect(FleetLifecycleService.status('seat').harnessGeneration).toEqual(claudePin('a'.repeat(64)));
        expect(JSON.parse(fs.readFileSync(path.join(home, LEASE_FILE), 'utf8')).harnessGenerationId).toBe('a'.repeat(64));

        copies.admit('b'.repeat(64), '2');

        expect(FleetLifecycleService.status('seat').harnessGeneration, 'the seat keeps the build it launched from').toEqual(claudePin('a'.repeat(64)))
    });

    test('an opted-in Start that brings no proof and finds no admitted generation refuses by name and spawns nothing', () => {
        const {spawn} = installSeat('claude-desktop');

        claudeGenerationCopies();
        FleetLifecycleService.harnessGenerationOptIns = {'claude-desktop': true};

        expect(() => FleetLifecycleService.start('seat', {cwd: CHECKOUT})).toThrow("'claude-desktop' starts from admitted harness generations and has none.");
        expect(spawn.calls).toEqual([])
    });

    test('an opted-in Claude family whose host gate does not hold is the vendor\'s: a Start launches the installed bundle and admits nothing', async () => {
        const {spawn} = installSeat('claude-desktop'), copies = claudeGenerationCopies(), store = FleetLifecycleService.harnessGenerationStore, calls = [];

        copies.admit('a'.repeat(64));
        store.readBundleInfo = () => { calls.push('readBundleInfo'); return {} };
        store.materialize    = async () => { calls.push('materialize'); return {admitted: false} };

        FleetLifecycleService.harnessGenerationOptIns = {'claude-desktop': true};
        FleetLifecycleService.harnessHostGate         = ({family}) => ({ready: false, reason: `the ${family} policy is not in force`});

        expect(await FleetLifecycleService.resolveHarnessGeneration('claude-desktop')).toBeNull();
        expect(FleetLifecycleService.harnessAcquisitionContext('claude-desktop')).toMatchObject({optedIn: false, reason: 'the claude-desktop policy is not in force'});

        FleetLifecycleService.start('seat', {cwd: CHECKOUT});

        expect(spawn.calls[0].command, 'the installed binary, never the admitted copy').toBe(process.execPath);
        expect(FleetLifecycleService.status('seat').harnessGeneration ?? null).toBeNull();
        expect(calls, 'no admission ran and no ledger was written').toEqual([])
    });

    test('retirement holds every record pin and every lease pin on disk; a lease that cannot be read, is not the seat\'s own or pins no generation id keeps everything', async () => {
        const {home} = installSeat('claude-desktop'), copies = claudeGenerationCopies(), [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(letter => letter.repeat(64));

        for (const id of [a, b, c, d, e]) copies.admit(id);
        FleetLifecycleService.harnessGenerationStore = null;
        FleetLifecycleService.processes.set('other', {id: 'other', harnessGeneration: claudePin(b)});

        const
            retire     = () => FleetLifecycleService.retireHarnessGenerations('claude-desktop'),
            unprovable = "the lease of seat 'seat' does not prove its harness generation",
            raw        = source => () => fs.writeFileSync(path.join(home, LEASE_FILE), source);

        for (const [name, write, reason] of [
            ...[42, '', 'not-a-generation-id', null].map(pin => [`pin ${JSON.stringify(pin)}`, () => writeLease(home, {harnessGenerationId: pin}), unprovable]),
            ['another seat\'s', () => writeLease(home, {agentId: 'other', harnessGenerationId: a}), unprovable],
            ['JSON null',      raw('null'),       unprovable],
            ['truncated JSON', raw('{"pid": 42'), "the lease of seat 'seat' could not be read"]
        ]) {
            write();
            expect(await retire(), name).toEqual({retired: [], kept: [e, d, c, b, a], reason})
        }

        writeLease(home, {harnessGenerationId: a});
        expect(await retire(), 'the newest two, the record\'s pin and the lease\'s pin').toEqual({retired: [c], kept: [e, d, b, a]});

        writeLease(home);
        expect(await retire(), 'a lease without the key pins nothing').toEqual({retired: [a], kept: [e, d, b]});
        expect([a, b, c].map(copies.present)).toEqual([false, true, false])
    });

    test('retirement reads the pins when it removes, after the admission queued before it: a pin published while it waits keeps its copy', async () => {
        installSeat('claude-desktop');

        const copies = claudeGenerationCopies(), [a, b, c] = ['a', 'b', 'c'].map(letter => letter.repeat(64));
        let release;
        const gate = new Promise(resolve => release = resolve);

        for (const id of [a, b, c]) copies.admit(id);
        FleetLifecycleService.harnessGenerationStore = null;

        // an admission still copying, so the retirement queues behind it on the family's chain
        const
            admission  = materializeHarnessGeneration({root: FleetLifecycleService.harnessGenerationRoot, family: 'claude-desktop',
                sourceBundle: '/nowhere/Claude.app', seams: {copyBundle: () => gate, readBundleInfo: () => ({})}}),
            retirement = FleetLifecycleService.retireHarnessGenerations('claude-desktop');

        FleetLifecycleService.processes.set('other', {id: 'other', harnessGeneration: claudePin(a)});
        release();

        expect(await admission).toMatchObject({admitted: false, reason: 'bundle-metadata-invalid'});
        expect(await retirement).toEqual({retired: [], kept: [c, b, a]});
        expect(copies.present(a)).toBe(true)
    });

    test('a pending Start keeps every copy, since it selects its build before its record pins it; once it publishes the pin or releases its attempt, retirement goes on', async () => {
        const
            {home}          = installSeat('claude-desktop'),
            copies          = claudeGenerationCopies(),
            [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(letter => letter.repeat(64)),
            retire          = () => FleetLifecycleService.retireHarnessGenerations('claude-desktop'),
            pending         = {retired: [], reason: "a Start of seat 'seat' is pending"};

        copies.admit(a);
        FleetLifecycleService.harnessGenerationStore  = null;
        FleetLifecycleService.harnessGenerationOptIns = {'claude-desktop': true};

        // released: the Start selected a, then ended without a pin
        let signal = FleetLifecycleService.beginStart('seat');

        try {
            expect(FleetLifecycleService.selectedHarnessGeneration('claude-desktop').id).toBe(a);
            copies.admit(b, '2');
            copies.admit(c, '3');
            expect(await retire()).toEqual({...pending, kept: [c, b, a]})
        } finally {
            FleetLifecycleService.finishStart('seat', signal)
        }

        expect(await retire()).toEqual({retired: [a], kept: [c, b]});

        // published: the Start selected c, and its record pins c once it launches
        signal = FleetLifecycleService.beginStart('seat');

        try {
            const selected = FleetLifecycleService.selectedHarnessGeneration('claude-desktop');

            copies.admit(d, '4');
            copies.admit(e, '5');
            expect(await retire()).toEqual({...pending, kept: [e, d, c, b]});

            FleetLifecycleService.processInspectFn = () => ({startedAt: STARTED_AT, command: `${selected.binaryPath} --user-data-dir=${home}`});
            FleetLifecycleService.start('seat', {cwd: CHECKOUT, remoteMcpCapability: FleetLifecycleService.harnessGenerationLaunch('claude-desktop', selected)})
        } finally {
            FleetLifecycleService.finishStart('seat', signal)
        }

        expect(FleetLifecycleService.status('seat').harnessGeneration).toEqual(claudePin(c, '3'));
        expect(await retire()).toEqual({retired: [b], kept: [e, d, c]})
    });

    test('a fresh Fleet server re-adopts a seat running from its leased generation, opted in or not; an id the ledger has not admitted voids the lease', () => {
        for (const [name, leasedId] of [['admitted', 'a'.repeat(64)], ['unknown', 'c'.repeat(64)]]) {
            const {home, profile} = installSeat('claude-desktop'), binary = claudeGenerationCopies().admit('a'.repeat(64));

            writeLease(home, {harnessGenerationId: leasedId});
            stubProcessTable({4242: {alive: true, startedAt: STARTED_AT, command: `${binary} --user-data-dir=${profile}`}});

            expect(FleetLifecycleService.status('seat'), name).toMatchObject(name === 'admitted'
                ? {state: 'running', adopted: true, launchCommand: binary, harnessGeneration: claudePin(leasedId)}
                : {state: 'stopped', adopted: false, failureReason: 'the seat lease is invalid'})
        }
    });

    test('a Desktop profile is in use when the configured binary or any admitted generation of the family runs it', () => {
        const {home} = installSeat('claude-desktop'), agent = FleetLifecycleService.registry.getDefinition('seat'), binary = claudeGenerationCopies().admit('a'.repeat(64));

        for (const [lines, expected] of [
            [[`${binary} --user-data-dir=${home}`], true],
            [[`${process.execPath} --user-data-dir=${home}`], true],
            [[`${binary} --user-data-dir=${home}-other`], false]
        ]) {
            FleetLifecycleService.processListFn = () => lines;

            expect(FleetLifecycleService.desktopProfileInUse(agent), JSON.stringify(lines)).toBe(expected)
        }
    });

    test('running 2.32.2 Antigravity seats launched without --remote-debugging-port=0 stay recognised and re-adopted alongside 2.33.0 seats', () => {
        const
            {home, profile} = installSeat('antigravity'),
            agent           = FleetLifecycleService.registry.getDefinition('seat'),
            genId           = '2322'.repeat(16),
            genRoot         = path.join(FleetLifecycleService.instanceRoot, 'harnesses'),
            appBundle       = path.join(genRoot, 'antigravity', genId, 'Antigravity.app'),
            gen2322Bin      = path.join(appBundle, 'Contents', 'MacOS', 'Antigravity'),
            cmd2322         = `${gen2322Bin} --user-data-dir=${profile}`,
            cmd2330         = `${process.execPath} --user-data-dir=${profile} --remote-debugging-port=0`;

        fs.mkdirSync(path.dirname(gen2322Bin), {recursive: true});
        fs.symlinkSync(process.execPath, gen2322Bin);
        FleetLifecycleService.harnessGenerationRoot  = genRoot;
        FleetLifecycleService.harnessGenerationStore = {
            list      : ({family}) => family === 'antigravity' ? [{id: genId, appBundle, binaryPath: gen2322Bin, shortVersion: '2.32.2', buildVersion: '2.32.2'}] : [],
            readLedger: () => ({version: 1, admitted: [], rejected: []})
        };

        for (const [lines, expected] of [
            [[cmd2322], true],
            [[cmd2330], true],
            [[`${appBundle}/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --type=renderer --user-data-dir=${profile}`], false],
            [[`${process.execPath} --user-data-dir=${profile}-other --remote-debugging-port=0`], false]
        ]) {
            FleetLifecycleService.processListFn = () => lines;

            expect(FleetLifecycleService.desktopProfileInUse(agent), JSON.stringify(lines)).toBe(expected)
        }

        writeLease(home, {harnessGenerationId: genId});
        stubProcessTable({4242: {alive: true, startedAt: STARTED_AT, command: cmd2322}});

        expect(FleetLifecycleService.status('seat')).toMatchObject({
            state            : 'running',
            adopted          : true,
            launchCommand    : gen2322Bin,
            harnessGeneration: {family: 'antigravity', generationId: genId, shortVersion: '2.32.2', buildVersion: '2.32.2'}
        })
    });

    test('only the exact main process is adopted: a longer profile, an embedded profile, a helper or another program is held unidentified', () => {
        const cases = {
            prefix  : profile => `${process.execPath} --user-data-dir=${profile}-other`,
            embedded: profile => `/unrelated/app --note=--user-data-dir=${profile}`,
            helper  : profile => `/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=renderer --user-data-dir=${profile}`,
            program : profile => `/unrelated/app --user-data-dir=${profile}`,
            // A binary launch has no interpreter, so another program holding the launch path as an operand is not the seat.
            operand : profile => `/usr/bin/yes ${process.execPath} --user-data-dir=${profile}`
        };

        for (const [name, command] of Object.entries(cases)) {
            const {home, profile} = installSeat('claude-desktop');

            writeLease(home);
            stubProcessTable(seatRow(profile, {command: command(profile)}));

            expect(FleetLifecycleService.status('seat'), name).toMatchObject({
                state: 'failed', running: false, failureReason: 'the leased seat process is alive but cannot be identified as this seat'
            });
            expect(fs.existsSync(path.join(home, LEASE_FILE)), name).toBe(true);
            expect(() => FleetLifecycleService.start('seat'), name).toThrow(/alive but cannot be identified/)
        }
    });

    test('a launched script is adopted only behind the exact interpreter line its shebang names', () => {
        for (const [interpreter, expected] of [['/opt/interp/node --flag', 'running'], ['/usr/bin/yes', 'failed']]) {
            const
                {home, profile} = installSeat('claude-desktop'),
                script          = path.join(home, '..', 'seat-app.mjs');

            fs.writeFileSync(script, '#!/opt/interp/node --flag\n', {mode: 0o755});
            FleetLifecycleService.harnessBinaryPaths = {'claude-desktop': script};
            writeLease(home);
            stubProcessTable(seatRow(profile, {command: `${interpreter} ${script} --user-data-dir=${profile}`}));

            expect(FleetLifecycleService.status('seat'), interpreter).toMatchObject({state: expected})
        }
    });

    test('a seat that cannot be inspected while its pid answers is held, never taken for exited, and runs again once identified', async () => {
        const
            {home, profile} = installSeat('claude-desktop'),
            rows            = seatRow(profile),
            signals         = stubProcessTable(rows);

        writeLease(home);

        expect(FleetLifecycleService.status('seat')).toMatchObject({state: 'running', adopted: true});

        rows[4242].hidden = true;

        expect(FleetLifecycleService.status('seat')).toMatchObject({state: 'failed', failureReason: 'the leased seat process is alive but cannot be identified as this seat'});
        expect(fs.existsSync(path.join(home, LEASE_FILE))).toBe(true);
        expect(() => FleetLifecycleService.start('seat')).toThrow(/alive but cannot be identified/);
        expect(await FleetLifecycleService.stop('seat')).toMatchObject({success: false, state: 'failed'});
        expect(signals).toEqual([]);

        rows[4242].hidden = false;

        expect(FleetLifecycleService.status('seat')).toMatchObject({state: 'running', adopted: true, failureReason: null})
    });

    test('Stop never sends the seat\'s SIGKILL to a newer process that took its pid during the grace period', async () => {
        const {home, profile} = installSeat('claude-desktop');

        writeLease(home);

        // The seat exits on SIGTERM and a newer process takes its pid at once.
        const signals = stubProcessTable(seatRow(profile, {reusedOn: 'SIGTERM'}));

        expect(await FleetLifecycleService.stop('seat')).toMatchObject({success: true, state: 'stopped'});
        expect(signals).toEqual(['SIGTERM'])
    });

    test('a seat that cannot be leased is stopped while the server holds it, and its Start fails with why', () => {
        const cases = {
            birth : ({home}) => {
                FleetLifecycleService.processInspectFn = () => null
            },
            write : ({home, spawn}) => {
                FleetLifecycleService.spawnFn = (...args) => {
                    const child = spawn(...args);
                    fs.rmSync(home, {recursive: true, force: true});
                    fs.writeFileSync(home, '');   // a file where the harness home belongs
                    return child
                }
            },
            rename: ({home}) => {
                fs.mkdirSync(path.join(home, LEASE_FILE, 'occupied'), {recursive: true})
            }
        };

        for (const [name, breakLease] of Object.entries(cases)) {
            const seat = installSeat('claude-desktop');

            FleetLifecycleService.processInspectFn = () => ({startedAt: STARTED_AT, command: ''});
            FleetLifecycleService.status('seat');   // observe the empty home before obstructing the new lease write
            breakLease(seat);

            expect(() => FleetLifecycleService.start('seat', {cwd: CHECKOUT}), name).toThrow(/the seat could not be leased \(.+\), so it was stopped/);
            expect(seat.spawn.calls[0].child.signals, name).toEqual(['SIGTERM']);
            expect(fs.existsSync(path.join(seat.home, `${LEASE_FILE}.${process.pid}.tmp`)), name).toBe(false)
        }
    });

    test('a lease write failure reaches the wire as its system code or bounded words, never its message; the Fleet log keeps the cause (#751)', async () => {
        const
            canary   = '/Users/private-canary/harness',
            write    = fs.writeFileSync,
            logError = console.error,
            logged   = [];

        FleetManager.managedRoot         = '/managed';
        FleetManager.provisionAndStartFn = ({lifecycleService, agentId}) => lifecycleService.start(agentId, {cwd: CHECKOUT});
        FleetControlBridge.manager       = FleetManager;
        console.error                    = (...args) => logged.push(args.map(String).join(' '));

        try {
            for (const [failure, cause] of [
                [Object.assign(new Error(`EACCES: permission denied, open '${canary}'`), {code: 'EACCES'}), 'its lease could not be written: EACCES'],
                [new Error(`write failed under ${canary}`), 'its lease could not be written; the Fleet log names the cause']
            ]) {
                const seat = installSeat('claude-desktop');

                FleetLifecycleService.processInspectFn = () => ({startedAt: STARTED_AT, command: ''});
                fs.writeFileSync = (file, ...rest) => String(file).includes(LEASE_FILE) ? (() => { throw failure })() : write(file, ...rest);

                const wire = await dispatchFleetRequest(createFleetWireRequest('startAgent', 'seat'), FleetControlBridge);

                expect(wire, cause).toMatchObject({ok: true, state: FLEET_WIRE_RESPONSE_STATES.ok, result: {
                    status: 'rejected',
                    reason: `the seat could not be leased (${cause}), so it was stopped — agent 'seat'.`
                }});
                expect(JSON.stringify(wire), cause).not.toContain('private-canary');
                expect(seat.spawn.calls[0].child.signals, cause).toEqual(['SIGTERM'])
            }

            expect(logged.join('\n')).toContain(`write failed under ${canary}`)
        } finally {
            fs.writeFileSync                 = write;
            console.error                    = logError;
            FleetManager.managedRoot         = null;
            FleetManager.provisionAndStartFn = null;
            FleetControlBridge.manager       = null
        }
    });

    test('an adopted Codex Desktop seat whose helper proof is gone is never reported as a clean stop, and retries once the bundle proves it', async () => {
        for (const probe of [() => ({available: false, reason: 'bundle changed'}), () => { throw new Error('unreadable bundle') }]) {
            const
                {home, profile} = installSeat('codex-desktop'),
                cleanups        = [];

            FleetLifecycleService.codexDesktopCapabilityProbeFn = probe;
            FleetLifecycleService.codexDesktopCleanupFn         = async options => {
                cleanups.push(options);
                return {terminated: [], escalated: []}
            };
            writeLease(home, {harnessType: 'codex-desktop', cwd: CHECKOUT});
            stubProcessTable(seatRow(profile, {command: `${process.execPath} --user-data-dir=${profile} --open-project=${CHECKOUT}`, dieOn: ['SIGTERM']}));

            expect(await FleetLifecycleService.stop('seat')).toMatchObject({success: false, state: 'failed', cleanupUnresolved: true});
            expect(cleanups).toEqual([]);
            expect(() => FleetLifecycleService.start('seat')).toThrow(/unresolved/);
            await expect(FleetLifecycleService.restart('seat')).rejects.toThrow(/cleanup failed/);

            FleetLifecycleService.codexDesktopCapabilityProbeFn = () => ({available: true, reason: null, crashpadExecutable: CRASHPAD});

            expect(await FleetLifecycleService.stop('seat')).toMatchObject({success: true, state: 'stopped', cleanupUnresolved: false});
            expect(cleanups).toEqual([{electronProfile: profile, crashpadExecutable: CRASHPAD}])
        }
    });

    test('Stop ends an adopted seat by pid: SIGTERM, then SIGKILL when the seat lingers', async () => {
        for (const [dieOn, sent] of [[['SIGTERM'], ['SIGTERM']], [['SIGKILL'], ['SIGTERM', 'SIGKILL']]]) {
            const {home, profile} = installSeat('claude-desktop');

            writeLease(home);

            const signals = stubProcessTable({4242: {alive: true, startedAt: STARTED_AT, command: `${process.execPath} --user-data-dir=${profile}`, dieOn}});

            expect(await FleetLifecycleService.stop('seat')).toMatchObject({success: true, state: 'stopped'});
            expect(signals).toEqual(sent);
            expect(fs.existsSync(path.join(home, LEASE_FILE))).toBe(false)
        }
    });

    test('an adopted Codex Desktop seat still runs its exact-profile helper finalizer on Stop', async () => {
        const
            {home, profile} = installSeat('codex-desktop'),
            cleanups        = [];

        FleetLifecycleService.codexDesktopCleanupFn = async options => {
            cleanups.push(options);
            return {terminated: [], escalated: []}
        };
        writeLease(home, {harnessType: 'codex-desktop', cwd: CHECKOUT});
        stubProcessTable({4242: {alive: true, startedAt: STARTED_AT, command: `${process.execPath} --user-data-dir=${profile} --open-project=${CHECKOUT}`, dieOn: ['SIGTERM']}});

        expect(await FleetLifecycleService.stop('seat')).toMatchObject({success: true, state: 'stopped', cleanupUnresolved: false});
        expect(cleanups).toEqual([{electronProfile: profile, crashpadExecutable: CRASHPAD}])
    });

    test('an adopted seat that exits on its own reads stopped on the next read, and its lease is gone', () => {
        const
            {home, profile} = installSeat('claude-desktop'),
            rows            = {4242: {alive: true, startedAt: STARTED_AT, command: `${process.execPath} --user-data-dir=${profile}`}};

        writeLease(home);
        stubProcessTable(rows);

        expect(FleetLifecycleService.isRunning('seat')).toBe(true);

        rows[4242].alive = false;

        expect(FleetLifecycleService.status('seat')).toMatchObject({state: 'stopped', running: false, adopted: true});
        expect(fs.existsSync(path.join(home, LEASE_FILE))).toBe(false)
    });

    test('a lease that cannot be read reaches the status as its system code or bounded words, never its message; the Fleet log keeps the cause', () => {
        const
            logError = console.error,
            logged   = [];

        console.error = (...args) => logged.push(...args);

        try {
            // the home cannot even be derived: the refusal names the value it received
            installSeat('claude-desktop');
            FleetLifecycleService.instanceRoot = 'relative/private-canary';

            expect(FleetLifecycleService.status('seat').failureReason).toBe('the seat lease could not be read; the Fleet log names the cause');
            expect(JSON.stringify(FleetLifecycleService.status('seat'))).not.toContain('private-canary');
            expect(logged.map(String).join('\n')).toContain("received 'relative/private-canary'");

            // the leased process cannot be inspected: a system error travels as its code alone
            const {home} = installSeat('claude-desktop');

            writeLease(home);
            FleetLifecycleService.processSignalFn  = () => {};
            FleetLifecycleService.processInspectFn = () => { throw Object.assign(new Error('ps failed under /Users/private-canary'), {code: 'EIO'}) };

            expect(FleetLifecycleService.status('seat').failureReason).toBe('the seat lease could not be read: EIO');
            expect(JSON.stringify(FleetLifecycleService.status('seat'))).not.toContain('private-canary')
        } finally {
            console.error = logError
        }
    });

    test('REAL-PROCESS: an app-bundle seat leaves the Fleet server\'s process group; a fresh server adopts and stops it', async () => {
        const
            root    = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-seat-real-')),
            fakeApp = path.join(root, 'fake-app.mjs'),
            pgidOf  = pid => execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], {encoding: 'utf8'}).trim();

        // A desktop stand-in: it ignores its argv, the profile flag included, and lives until signalled.
        fs.writeFileSync(fakeApp, `#!${process.execPath}\nsetInterval(() => {}, 1 << 30);\n`, {mode: 0o755});
        fs.mkdirSync(path.join(root, 'seat', 'harness', 'claude-desktop'), {recursive: true});

        install({agents: {seat: curatedAgent('seat', 'claude-desktop')}});
        FleetLifecycleService.instanceRoot        = root;
        FleetLifecycleService.harnessBinaryPaths  = {'claude-desktop': fakeApp};
        FleetLifecycleService.registry.listAgents = () => [{id: 'seat'}];
        FleetLifecycleService.spawnFn             = null;  // the REAL child_process.spawn
        FleetLifecycleService.processInspectFn    = null;  // the REAL ps read
        FleetLifecycleService.processSignalFn     = null;  // the REAL process.kill
        FleetLifecycleService.sigkillTimeoutMs    = 2000;

        const
            {pid}  = FleetLifecycleService.start('seat', {cwd: root}),
            // This runner is the seat's parent here, so the seat lingers as a zombie until it is reaped.
            reaped = new Promise(resolve => FleetLifecycleService.processes.get('seat').child.once('exit', resolve));

        try {
            expect(pgidOf(pid)).toBe(String(pid));                // its own group leader,
            expect(pgidOf(pid)).not.toBe(pgidOf(process.pid));    // outside the Fleet server's group

            FleetLifecycleService.processes.clear();              // a fresh Fleet server process
            FleetLifecycleService.leasesAdopted = false;

            expect(FleetLifecycleService.status('seat')).toMatchObject({running: true, adopted: true, pid});
            expect(await FleetLifecycleService.stop('seat')).toMatchObject({success: true, state: 'stopped'});

            await reaped;
            expect(() => process.kill(pid, 0)).toThrow()
        } finally {
            try { process.kill(pid, 'SIGKILL') } catch {}
        }
    });

    test.describe('the window rectangle across stop and start', () => {
        const
            RECT        = {x: 2056, y: 30, width: 892, height: 1055},
            OTHER       = {x: 79, y: 39, width: 1280, height: 820},
            WINDOW_FILE = '.neo-fleet-window.json';

        /** @summary Injects the window seams: a read queue whose last answer repeats, a placement answering what the OS "did". */
        function windowSeams({reads = [null], place = null} = {}) {
            const log = [], queue = [...reads];

            FleetLifecycleService.windowPlatform         = 'darwin';
            FleetLifecycleService.windowRestorePollMs    = 1;
            FleetLifecycleService.windowRestoreTimeoutMs = 200;
            FleetLifecycleService.windowRectReadFn       = async pid => { log.push(['read', pid]); return queue.length > 1 ? queue.shift() : queue[0] ?? null };
            FleetLifecycleService.windowRectPlaceFn      = async (pid, rect, options) => { log.push(['place', pid, {...rect}, options]); return place ? place(rect, options) : null };

            return log
        }

        function writeRecord(home, harnessType, rect = RECT) {
            fs.writeFileSync(path.join(home, WINDOW_FILE), JSON.stringify({version: 1, agentId: 'seat', harnessType, rect, capturedAt: '2026-10-17T15:00:00.000Z'}));
            return path.join(home, WINDOW_FILE)
        }

        test('stop records the window rectangle before the signal for the GUI families; a failed read keeps the file; a CLI seat never asks', async () => {
            for (const harnessType of ['claude-desktop', 'antigravity']) {
                const {spawn, home} = installSeat(harnessType), file = path.join(home, WINDOW_FILE);
                let   signalsAtRead = null;

                windowSeams();
                const {pid} = FleetLifecycleService.start('seat', {cwd: CHECKOUT}), child = spawn.calls.at(-1).child;
                FleetLifecycleService.windowRectReadFn = async () => { signalsAtRead = [...child.signals]; return {...RECT} };

                await FleetLifecycleService.stop('seat');

                const record = JSON.parse(fs.readFileSync(file, 'utf8'));
                expect(signalsAtRead, harnessType).toEqual([]);
                expect(child.signals, harnessType).toContain('SIGTERM');
                expect(Object.keys(record).sort()).toEqual(['agentId', 'capturedAt', 'harnessType', 'rect', 'version']);
                expect(record).toMatchObject({version: 1, agentId: 'seat', harnessType, rect: RECT});
                expect(Date.parse(record.capturedAt)).not.toBeNaN();
                expect(pid).toBe(child.pid);

                // a failed read keeps the previous record byte for byte
                const before = fs.readFileSync(file, 'utf8');
                FleetLifecycleService.start('seat', {cwd: CHECKOUT});
                FleetLifecycleService.windowRectReadFn = async () => null;
                await FleetLifecycleService.stop('seat');
                expect(fs.readFileSync(file, 'utf8'), harnessType).toBe(before)
            }

            expect(FleetLifecycleService.keepsWindowRect({instanceHome: '/agents/seat/harness/codex-desktop', harnessType: 'codex-desktop'})).toBe(true);
            expect(FleetLifecycleService.keepsWindowRect({instanceHome: null, harnessType: 'codex-desktop'})).toBe(false);

            // a CLI seat has no window: the read seam is never asked
            const log = windowSeams({reads: [RECT]});
            install({agents: {a: agentDef('a')}, creds: {a: FIXTURE_PAT}});
            FleetLifecycleService.windowRectReadFn = async pid => { log.push(['read', pid]); return {...RECT} };
            FleetLifecycleService.start('a');
            await FleetLifecycleService.stop('a');
            expect(log).toEqual([]);
        });

        test('start puts the window back once it appears: the record is requested, the placement read back, the row says restored', async () => {
            const {home} = installSeat('claude-desktop');

            writeRecord(home, 'claude-desktop');
            const log = windowSeams({reads: [null, OTHER], place: rect => ({...rect})});

            FleetLifecycleService.start('seat', {cwd: CHECKOUT});

            const record = FleetLifecycleService.processes.get('seat');

            expect(FleetLifecycleService.status('seat').windowPlacement).toMatchObject({state: 'pending', requested: RECT, observed: null});

            const placement = await record.windowRestore;

            expect(placement).toMatchObject({state: 'restored', requested: RECT, observed: RECT, reason: null});
            expect(Date.parse(placement.at)).not.toBeNaN();
            expect(log.filter(row => row[0] === 'place')).toEqual([[
                'place',
                record.pid,
                RECT,
                {
                    instanceHome   : home,
                    harnessType    : 'claude-desktop',
                    expectedProcess: {pid: record.pid, startedAt: record.pidStartedAt}
                }
            ]]);
            expect(FleetLifecycleService.status('seat').windowPlacement).toMatchObject({state: 'restored', observed: RECT});

            await FleetLifecycleService.stop('seat')
        });

        test('a window already at its record is kept without a placement; a read-back that differs is refused with the reason, the record untouched; no record means none; no window means refused', async () => {
            let {home} = installSeat('antigravity');

            writeRecord(home, 'antigravity');
            let log = windowSeams({reads: [RECT], place: rect => ({...rect})});
            FleetLifecycleService.start('seat');
            expect(await FleetLifecycleService.processes.get('seat').windowRestore).toMatchObject({state: 'kept', requested: RECT, observed: RECT});
            expect(log.some(row => row[0] === 'place')).toBe(false);
            await FleetLifecycleService.stop('seat');

            ({home} = installSeat('antigravity'));
            const file = writeRecord(home, 'antigravity'), before = fs.readFileSync(file, 'utf8');
            log = windowSeams({reads: [OTHER], place: () => ({...OTHER})});   // the OS clamps: the read-back stays where it was
            FleetLifecycleService.start('seat');
            const placement = await FleetLifecycleService.processes.get('seat').windowRestore;
            expect(placement).toMatchObject({state: 'refused', requested: RECT, observed: OTHER});
            expect(placement.reason).toContain('did not take');
            expect(log.filter(row => row[0] === 'place')).toHaveLength(1);
            expect(fs.readFileSync(file, 'utf8')).toBe(before);
            FleetLifecycleService.windowRectReadFn = async () => null;
            await FleetLifecycleService.stop('seat');
            expect(fs.readFileSync(file, 'utf8')).toBe(before);

            ({home} = installSeat('claude-desktop'));
            windowSeams({reads: [RECT]});
            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            expect(await FleetLifecycleService.processes.get('seat').windowRestore).toMatchObject({state: 'none', requested: null, observed: null});
            await FleetLifecycleService.stop('seat');

            ({home} = installSeat('claude-desktop'));
            writeRecord(home, 'claude-desktop');
            windowSeams({reads: [null]});
            FleetLifecycleService.windowRestoreTimeoutMs = 20;
            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            const timedOut = await FleetLifecycleService.processes.get('seat').windowRestore;
            expect(timedOut).toMatchObject({state: 'refused', requested: RECT, observed: null});
            expect(timedOut.reason).toContain('no window appeared');
            await FleetLifecycleService.stop('seat')
        });

        test('without a window adapter the stop writes nothing and the row says unsupported', async () => {
            const {home} = installSeat('claude-desktop');

            FleetLifecycleService.windowPlatform    = 'linux';
            FleetLifecycleService.windowRectReadFn  = null;
            FleetLifecycleService.windowRectPlaceFn = null;

            FleetLifecycleService.start('seat', {cwd: CHECKOUT});

            expect(await FleetLifecycleService.processes.get('seat').windowRestore).toMatchObject({state: 'unsupported'});
            expect(FleetLifecycleService.status('seat').windowPlacement.reason).toContain('linux');

            await FleetLifecycleService.stop('seat');

            expect(fs.existsSync(path.join(home, WINDOW_FILE))).toBe(false)
        });

        test('a macOS Accessibility / AppleEvents denial (-25211, -1743, -10004) short-circuits restore with the class-specific reason and requested rect, emits one bounded warning, and leaves the saved file intact on stop (#1301)', async () => {
            let   {home}   = installSeat('antigravity');
            const file     = writeRecord(home, 'antigravity'), before = fs.readFileSync(file, 'utf8');
            const warnings = [];
            const origWarn = console.warn;
            console.warn   = msg => warnings.push(msg);

            try {
                const log = windowSeams({reads: [{refused: true, reason: 'osascript is not allowed assistive access (-25211)'}]});
                FleetLifecycleService.windowRestoreTimeoutMs = 20000;
                FleetLifecycleService.windowRestorePollMs    = 250;

                FleetLifecycleService.start('seat');

                const record    = FleetLifecycleService.processes.get('seat');
                const placement = await record.windowRestore;

                expect(log).toEqual([['read', record.pid]]);
                expect(placement).toMatchObject({
                    state    : 'refused',
                    reason   : 'osascript is not allowed assistive access (-25211)',
                    requested: RECT,
                    observed : null
                });
                expect(Object.hasOwn(placement, 'saved')).toBe(false);
                expect(placement.reason).not.toContain('no window appeared');
                expect(FleetLifecycleService.status('seat').windowPlacement).toMatchObject({
                    state    : 'refused',
                    reason   : 'osascript is not allowed assistive access (-25211)',
                    requested: RECT
                });
                expect(Object.hasOwn(FleetLifecycleService.status('seat').windowPlacement, 'saved')).toBe(false);
                expect(warnings).toContain(
                    "[FleetLifecycleService] seat 'seat' window restore refused: osascript is not allowed assistive access (-25211) (grant Accessibility permission to Neo Harness.app in System Settings)."
                );

                await FleetLifecycleService.stop('seat');
                expect(record.windowCapture).toEqual({
                    state : 'refused',
                    reason: 'osascript is not allowed assistive access (-25211)'
                });
                expect(warnings).toContain(
                    "[FleetLifecycleService] seat 'seat' window capture refused: osascript is not allowed assistive access (-25211) (grant Accessibility permission to Neo Harness.app in System Settings)."
                );
                expect(fs.readFileSync(file, 'utf8')).toBe(before);

                ({home} = installSeat('antigravity'));
                writeRecord(home, 'antigravity');
                windowSeams({reads: [OTHER], place: () => ({refused: true, reason: 'osascript is not authorized to send Apple events to System Events (-1743)'})});
                FleetLifecycleService.start('seat');
                const placeDenied = await FleetLifecycleService.processes.get('seat').windowRestore;
                expect(placeDenied).toMatchObject({
                    state    : 'refused',
                    reason   : 'osascript is not authorized to send Apple events to System Events (-1743)',
                    requested: RECT,
                    observed : OTHER
                });
                expect(Object.hasOwn(placeDenied, 'saved')).toBe(false);
                expect(warnings).toContain(
                    "[FleetLifecycleService] seat 'seat' window restore refused: osascript is not authorized to send Apple events to System Events (-1743) (grant Automation of System Events permission to Neo Harness.app in System Settings)."
                );
                await FleetLifecycleService.stop('seat');

                ({home} = installSeat('antigravity'));
                writeRecord(home, 'antigravity');
                windowSeams({reads: [{refused: true, reason: 'osascript privilege violation querying System Events (-10004)'}]});
                FleetLifecycleService.start('seat');
                const privDenied = await FleetLifecycleService.processes.get('seat').windowRestore;
                expect(privDenied).toMatchObject({
                    state    : 'refused',
                    reason   : 'osascript privilege violation querying System Events (-10004)',
                    requested: RECT,
                    observed : null
                });
                expect(warnings).toContain(
                    "[FleetLifecycleService] seat 'seat' window restore refused: osascript privilege violation querying System Events (-10004)."
                );
                await FleetLifecycleService.stop('seat');
            } finally {
                console.warn = origWarn
            }
        });

        test('two-row 8-seat external-display layout preserves strict wrong-seat PID and file isolation (#2614)', async () => {
            const
                externalDisplay = {
                    displayId: '69734406',
                    name     : 'Studio Display',
                    isPrimary: false,
                    bounds   : {x: 2056, y: 0, width: 3840, height: 2160},
                    workArea : {x: 2056, y: 25, width: 3840, height: 2135}
                },
                primaryDisplay  = {
                    displayId: '1',
                    name     : 'Built-in Retina Display',
                    isPrimary: true,
                    bounds   : {x: 0, y: 0, width: 2056, height: 1329},
                    workArea : {x: 75, y: 25, width: 1981, height: 1304}
                },
                root            = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-seat-grid-')),
                seatIds         = Array.from({length: 8}, (_, index) => `seat-${index}`),
                agents          = Object.fromEntries(seatIds.map(id => [id, curatedAgent(id, 'antigravity')])),
                creds           = Object.fromEntries(seatIds.map(id => [id, FIXTURE_PAT])),
                spawn           = install({agents, creds}),
                cellWidth       = Math.floor(externalDisplay.workArea.width / 4),
                cellHeight      = Math.floor(externalDisplay.workArea.height / 2),
                targetsBySeat   = new Map(),
                boundsByPid     = new Map(),
                placeLog        = [],
                readLog         = [];

            FleetLifecycleService.instanceRoot           = root;
            FleetLifecycleService.harnessBinaryPaths     = {antigravity: process.execPath};
            FleetLifecycleService.registry.listAgents    = () => seatIds.map(id => ({id}));
            FleetLifecycleService.windowPlatform         = 'darwin';
            FleetLifecycleService.windowRestorePollMs    = 1;
            FleetLifecycleService.windowRestoreTimeoutMs = 200;
            FleetLifecycleService.hostDisplaysReadFn     = async () => ({supported: true, displays: [primaryDisplay, externalDisplay]});
            FleetLifecycleService.windowRectReadFn       = async pid => { readLog.push(pid); return boundsByPid.get(pid) ?? {...OTHER} };
            FleetLifecycleService.windowRectPlaceFn      = async (pid, rect) => {
                placeLog.push([pid, {...rect}]);
                boundsByPid.set(pid, {...rect});
                return {...rect}
            };

            // Assign 2 rows x 4 cols on the external display while all 8 seats are stopped
            for (let index = 0; index < seatIds.length; index++) {
                const
                    agentId = seatIds[index],
                    row     = Math.floor(index / 4),
                    col     = index % 4,
                    rect    = {
                        x     : externalDisplay.workArea.x + col * cellWidth,
                        y     : externalDisplay.workArea.y + row * cellHeight,
                        width : cellWidth,
                        height: cellHeight
                    };

                targetsBySeat.set(agentId, rect);
                const saved = await FleetLifecycleService.setSeatWindowTarget({agentId, target: {displayId: externalDisplay.displayId, rect}});
                expect(saved).toMatchObject({
                    status   : 'accepted',
                    agentId,
                    supported: true,
                    target   : {displayId: externalDisplay.displayId, rect}
                });
                expect(FleetLifecycleService.status(agentId).windowTarget).toMatchObject({displayId: externalDisplay.displayId, rect})
            }

            // Start all 8 seats and verify every PID receives strictly its own cell
            const pidBySeat = new Map();
            for (const agentId of seatIds) {
                const status = FleetLifecycleService.start(agentId);
                pidBySeat.set(agentId, status.pid);
                const placement = await FleetLifecycleService.processes.get(agentId).windowRestore;
                expect(placement).toMatchObject({
                    state    : 'applied',
                    source   : 'target',
                    displayId: externalDisplay.displayId,
                    rect     : targetsBySeat.get(agentId)
                })
            }

            // Wrong-seat isolation on Apply: drag seat-0 away, apply seat-0 -> ONLY seat-0's PID is touched
            placeLog.length = 0;
            readLog.length  = 0;
            const seat0Pid  = pidBySeat.get('seat-0');
            boundsByPid.set(seat0Pid, {x: 100, y: 100, width: 800, height: 600});

            const applied = await FleetLifecycleService.applySeatWindowTarget({agentId: 'seat-0'});
            expect(applied).toMatchObject({
                state    : 'applied',
                source   : 'target',
                displayId: externalDisplay.displayId,
                rect     : targetsBySeat.get('seat-0')
            });
            expect(placeLog).toEqual([[seat0Pid, targetsBySeat.get('seat-0')]]);
            expect(JSON.stringify(applied)).not.toContain(String(seat0Pid));
            expect(JSON.stringify(applied)).not.toContain(FleetLifecycleService.instanceRoot);

            // Wrong-seat isolation on Adopt: move seat-3 to primary display and adopt -> ONLY seat-3 updates
            readLog.length = 0;
            const seat3Pid     = pidBySeat.get('seat-3'),
                  adoptedRect  = {x: 100, y: 40, width: 900, height: 800};
            boundsByPid.set(seat3Pid, adoptedRect);

            const adopted = await FleetLifecycleService.adoptSeatWindowTarget({agentId: 'seat-3'});
            expect(adopted).toMatchObject({
                status: 'adopted',
                agentId: 'seat-3',
                target: {displayId: '1', rect: adoptedRect}
            });
            expect(readLog).toEqual([seat3Pid]);

            // Sibling seats keep their original external-display targets untouched
            for (const siblingId of seatIds.filter(id => id !== 'seat-3')) {
                const siblingState = await FleetLifecycleService.getSeatWindowState({agentId: siblingId});
                expect(siblingState.target).toMatchObject({displayId: externalDisplay.displayId, rect: targetsBySeat.get(siblingId)})
            }

            for (const agentId of seatIds) {
                await FleetLifecycleService.stop(agentId)
            }
            expect(spawn.calls).toHaveLength(8)
        });

        test('Stop/Start preserves explicit target across manual moves and falls back to lastCaptured once target is cleared (#2614)', async () => {
            const
                {home}         = installSeat('antigravity'),
                display        = {displayId: '2', name: 'External', isPrimary: false, bounds: {x: 2056, y: 0, width: 2560, height: 1440}, workArea: {x: 2056, y: 25, width: 2560, height: 1415}},
                targetRect     = {x: 2056, y: 25, width: 1280, height: 700},
                manualMoveRect = {x: 300, y: 120, width: 1100, height: 760};

            FleetLifecycleService.windowPlatform         = 'darwin';
            FleetLifecycleService.windowRestorePollMs    = 1;
            FleetLifecycleService.windowRestoreTimeoutMs = 200;
            FleetLifecycleService.hostDisplaysReadFn     = async () => ({supported: true, displays: [display]});

            await FleetLifecycleService.setSeatWindowTarget({agentId: 'seat', target: {displayId: '2', rect: targetRect}});

            // 1. Start restores explicit target
            let currentRect = {...OTHER};
            FleetLifecycleService.windowRectReadFn  = async () => ({...currentRect});
            FleetLifecycleService.windowRectPlaceFn = async (_pid, rect) => { currentRect = {...rect}; return {...rect} };

            FleetLifecycleService.start('seat');
            expect(await FleetLifecycleService.processes.get('seat').windowRestore).toMatchObject({
                state    : 'applied',
                source   : 'target',
                displayId: '2',
                rect     : targetRect
            });

            // 2. Operator manually drags window -> Stop updates lastCaptured WITHOUT overwriting target
            currentRect = {...manualMoveRect};
            await FleetLifecycleService.stop('seat');

            const afterStop = await FleetLifecycleService.getSeatWindowState({agentId: 'seat'});
            expect(afterStop.target).toMatchObject({displayId: '2', rect: targetRect});
            expect(afterStop.lastCaptured).toMatchObject({rect: manualMoveRect});
            expect(Date.parse(afterStop.lastCaptured.capturedAt)).not.toBeNaN();

            // 3. Next Start still restores explicit target (NOT manualMoveRect)
            currentRect = {...OTHER};
            FleetLifecycleService.start('seat');
            expect(await FleetLifecycleService.processes.get('seat').windowRestore).toMatchObject({
                state    : 'applied',
                source   : 'target',
                displayId: '2',
                rect     : targetRect
            });
            await FleetLifecycleService.stop('seat');

            // 4. Re-capture manualMoveRect then clear target -> Start falls back to lastCaptured (manualMoveRect)
            FleetLifecycleService.start('seat');
            await FleetLifecycleService.processes.get('seat').windowRestore;
            currentRect = {...manualMoveRect};
            await FleetLifecycleService.stop('seat');

            const cleared = await FleetLifecycleService.setSeatWindowTarget({agentId: 'seat', target: null});
            expect(cleared).toMatchObject({status: 'accepted', target: null, lastCaptured: {rect: manualMoveRect}});

            currentRect = {...OTHER};
            FleetLifecycleService.start('seat');
            expect(await FleetLifecycleService.processes.get('seat').windowRestore).toMatchObject({
                state    : 'restored',
                source   : 'last-captured',
                requested: manualMoveRect,
                observed : manualMoveRect,
                rect     : manualMoveRect
            });
            await FleetLifecycleService.stop('seat');
            expect(fs.existsSync(path.join(home, WINDOW_FILE))).toBe(true)
        });

        test('missing display, non-darwin/degraded displays, adopt failures, and TCC denial refuse honestly while retaining target (#2614)', async () => {
            const
                {home}         = installSeat('antigravity'),
                primaryDisplay = {displayId: '1', name: 'Built-in', isPrimary: true, bounds: {x: 0, y: 0, width: 2056, height: 1329}, workArea: {x: 75, y: 25, width: 1981, height: 1304}},
                targetRect     = {x: 2056, y: 25, width: 960, height: 1050},
                file           = path.join(home, WINDOW_FILE);

            FleetLifecycleService.windowPlatform         = 'darwin';
            FleetLifecycleService.windowRestorePollMs    = 1;
            FleetLifecycleService.windowRestoreTimeoutMs = 200;
            FleetLifecycleService.hostDisplaysReadFn     = async () => ({supported: true, displays: [primaryDisplay]});

            await FleetLifecycleService.setSeatWindowTarget({agentId: 'seat', target: {displayId: '69734406', rect: targetRect}});
            const targetDiskBefore = fs.readFileSync(file, 'utf8');

            // 1. Disconnected target display on Start: refused display-missing, zero place calls, target retained
            const placeLog = [];
            FleetLifecycleService.windowRectReadFn  = async () => ({...OTHER});
            FleetLifecycleService.windowRectPlaceFn = async (pid, rect) => { placeLog.push([pid, rect]); return {...rect} };

            FleetLifecycleService.start('seat');
            const startMissing = await FleetLifecycleService.processes.get('seat').windowRestore;
            expect(startMissing).toMatchObject({
                state    : 'refused',
                source   : 'target',
                reason   : 'display-missing',
                displayId: '69734406',
                rect     : null
            });
            expect(placeLog).toEqual([]);
            expect(fs.readFileSync(file, 'utf8')).toBe(targetDiskBefore);

            // 2. Disconnected target display on explicit Apply: refused display-missing, zero place calls, target retained
            const applyMissing = await FleetLifecycleService.applySeatWindowTarget({agentId: 'seat'});
            expect(applyMissing).toMatchObject({
                state    : 'refused',
                source   : 'target',
                reason   : 'display-missing',
                displayId: '69734406',
                target   : {displayId: '69734406', rect: targetRect},
                rect     : null
            });
            expect(placeLog).toEqual([]);
            expect(fs.readFileSync(file, 'utf8')).toBe(targetDiskBefore);

            // 3. Degraded display enumeration on Apply returns honest unavailable while retaining target
            FleetLifecycleService.hostDisplaysReadFn = async () => ({supported: true, degraded: true, reason: 'jxa-failed', displays: []});
            expect(await FleetLifecycleService.applySeatWindowTarget({agentId: 'seat'})).toMatchObject({
                state    : 'unavailable',
                source   : 'target',
                reason   : 'jxa-failed',
                displayId: '69734406',
                target   : {displayId: '69734406', rect: targetRect}
            });
            expect(placeLog).toEqual([]);

            // 4. TCC denial during Apply returns honest refused (zero silent success) and retains target
            FleetLifecycleService.hostDisplaysReadFn = async () => ({
                supported: true,
                displays : [primaryDisplay, {displayId: '69734406', name: 'Studio Display', isPrimary: false, bounds: {x: 2056, y: 0, width: 3840, height: 2160}, workArea: {x: 2056, y: 25, width: 3840, height: 2135}}]
            });
            FleetLifecycleService.windowRectPlaceFn = async () => ({refused: true, reason: 'osascript is not allowed assistive access (-25211)'});
            const origWarn = console.warn;
            console.warn   = () => {};
            try {
                const tccApply = await FleetLifecycleService.applySeatWindowTarget({agentId: 'seat'});
                expect(tccApply).toMatchObject({
                    state    : 'refused',
                    source   : 'target',
                    reason   : 'osascript is not allowed assistive access (-25211)',
                    displayId: '69734406',
                    target   : {displayId: '69734406', rect: targetRect},
                    rect     : null
                });

                // 5. Adopt failures (unreadable window, TCC denial, stopped seat) never clobber prior target
                FleetLifecycleService.windowRectReadFn = async () => null;
                expect(await FleetLifecycleService.adoptSeatWindowTarget({agentId: 'seat'})).toMatchObject({
                    status: 'refused',
                    reason: 'window-not-found',
                    target: {displayId: '69734406', rect: targetRect}
                });

                FleetLifecycleService.windowRectReadFn = async () => ({refused: true, reason: 'osascript is not allowed assistive access (-25211)'});
                expect(await FleetLifecycleService.adoptSeatWindowTarget({agentId: 'seat'})).toMatchObject({
                    status: 'refused',
                    reason: 'osascript is not allowed assistive access (-25211)',
                    target: {displayId: '69734406', rect: targetRect}
                });

                await FleetLifecycleService.stop('seat');
                expect(await FleetLifecycleService.adoptSeatWindowTarget({agentId: 'seat'})).toMatchObject({
                    status: 'refused',
                    reason: 'seat-not-running',
                    target: {displayId: '69734406', rect: targetRect}
                });
                expect(await FleetLifecycleService.applySeatWindowTarget({agentId: 'seat'})).toMatchObject({
                    state : 'refused',
                    reason: 'seat-not-running',
                    target: {displayId: '69734406', rect: targetRect}
                });
                expect(fs.readFileSync(file, 'utf8')).toBe(targetDiskBefore);

                // 6. Non-darwin returns honest unavailable while retaining target
                FleetLifecycleService.windowPlatform    = 'linux';
                FleetLifecycleService.windowRectReadFn  = null;
                FleetLifecycleService.windowRectPlaceFn = null;
                expect(await FleetLifecycleService.applySeatWindowTarget({agentId: 'seat'})).toMatchObject({
                    state    : 'unavailable',
                    reason   : 'unsupported-platform',
                    displayId: '69734406',
                    target   : {displayId: '69734406', rect: targetRect}
                });
                expect(fs.readFileSync(file, 'utf8')).toBe(targetDiskBefore)
            } finally {
                console.warn = origWarn
            }
        });
    });
});

test.describe('FleetLifecycleService.setWakeRoute — the route the Fleet armed for a GUI seat', () => {
    test.beforeEach(() => { FleetLifecycleService.leasesAdopted = true; FleetLifecycleService.processes.clear(); });
    test.afterEach(() => { FleetLifecycleService.processes.clear(); FleetLifecycleService.leasesAdopted = false; });

    test('is recorded, and status projects it through the allowlist', () => {
        FleetLifecycleService.processes.set('gui-seat', {
            id          : 'gui-seat',
            state       : 'running',
            pid         : null,
            startedAt   : null,
            harnessType : 'codex-desktop',
            instanceHome: '/agents/gui-seat/harness/codex-desktop',
            wakeRoute   : null
        });

        const route = {
            state          : 'ready',
            reason         : null,
            adapter        : 'osascript',
            addressType    : 'userDataDir',
            instanceAddress: '/agents/gui-seat/harness/codex-desktop/electron-profile',
            subscriptionId : 'WAKE_SUB:gui-seat'
        };

        expect(FleetLifecycleService.setWakeRoute('gui-seat', {...route, signingKey: 'must-never-be-projected'}, {pid: null, startedAt: null})).toBe(true);

        const projected = FleetLifecycleService.status('gui-seat').wakeRoute;

        expect(projected).toEqual({...route, port: null, sessionId: null, projectId: null, directory: null, envelopePath: null});
        expect(projected).not.toHaveProperty('signingKey');
    });

    test('an OpenCode seat keeps its own route, and an unknown seat records nothing', () => {
        const own = {state: 'ready', hookPath: '/h/write-wake-envelope.mjs', envelopePath: '/h/opencode/wake-envelope.json'};

        FleetLifecycleService.processes.set('open-seat', {id: 'open-seat', state: 'running', wakeRoute: own});

        expect(FleetLifecycleService.setWakeRoute('open-seat', {state: 'unarmed', reason: 'x'})).toBe(false);
        expect(FleetLifecycleService.processes.get('open-seat').wakeRoute).toBe(own);
        expect(FleetLifecycleService.setWakeRoute('nobody', {state: 'ready'})).toBe(false);
    });

    test('a route armed for an earlier launch never lands on the launch that replaced it', () => {
        const earlier = {pid: 4101, startedAt: '2026-10-01T18:00:00.000Z'},
              current = {pid: 4202, startedAt: '2026-10-01T18:00:05.000Z'},
              ready   = {state: 'ready', reason: null, subscriptionId: 'WAKE_SUB:current'};

        FleetLifecycleService.processes.set('gui-seat', {id: 'gui-seat', state: 'running', ...current, wakeRoute: null});

        expect(FleetLifecycleService.setWakeRoute('gui-seat', ready, current)).toBe(true);
        expect(FleetLifecycleService.setWakeRoute('gui-seat', {state: 'unarmed', reason: 'late'}, earlier)).toBe(false);
        expect(FleetLifecycleService.setWakeRoute('gui-seat', {state: 'unarmed', reason: 'reused pid'}, {...current, startedAt: earlier.startedAt})).toBe(false);
        expect(FleetLifecycleService.setWakeRoute('gui-seat', {state: 'unarmed', reason: 'no launch named'})).toBe(false);
        expect(FleetLifecycleService.processes.get('gui-seat').wakeRoute).toEqual(ready);
    });

});

test.describe('FleetLifecycleService.setRotationRoute — the route the receiver opens a fresh session through', () => {
    const route = Object.freeze({
        state          : 'ready',
        reason         : null,
        adapter        : 'osascript',
        addressType    : 'userDataDir',
        instanceAddress: '/agents/claude-seat/harness/claude-desktop/profile',
        subscriptionId : 'ROTATE_SUB:claude-seat'
    });

    test.beforeEach(() => { FleetLifecycleService.leasesAdopted = true; FleetLifecycleService.processes.clear(); });
    test.afterEach(() => { FleetLifecycleService.processes.clear(); FleetLifecycleService.leasesAdopted = false; });

    test('is recorded for its launch, and status projects it through the allowlist', () => {
        const launch = {pid: 4301, startedAt: '2026-11-14T00:00:00.000Z'};

        FleetLifecycleService.processes.set('claude-seat', {id: 'claude-seat', state: 'running', ...launch});

        expect(FleetLifecycleService.setRotationRoute('claude-seat', {...route, signingKey: 'must-never-be-projected'}, launch)).toBe(true);
        expect(FleetLifecycleService.status('claude-seat').rotationRoute).toEqual(route);
    });

    test('a route armed for an earlier launch never lands, an unknown seat records nothing, and a stopped seat reads null', () => {
        const earlier = {pid: 4301, startedAt: '2026-11-14T00:00:00.000Z'},
              current = {pid: 4302, startedAt: '2026-11-14T00:00:05.000Z'};

        FleetLifecycleService.processes.set('claude-seat', {id: 'claude-seat', state: 'running', ...current});

        expect(FleetLifecycleService.setRotationRoute('claude-seat', route, earlier)).toBe(false);
        expect(FleetLifecycleService.setRotationRoute('claude-seat', route)).toBe(false);
        expect(FleetLifecycleService.setRotationRoute('nobody', route, current)).toBe(false);
        expect(FleetLifecycleService.status('claude-seat').rotationRoute).toBeNull();
        expect(FleetLifecycleService.status('nobody').rotationRoute).toBeNull()
    });
});

test.describe('FleetLifecycleService.setRepoOutcomes — a start\'s per-repository outcome on its launch record', () => {
    test.beforeEach(() => { FleetLifecycleService.leasesAdopted = true; FleetLifecycleService.processes.clear(); });
    test.afterEach(() => { FleetLifecycleService.processes.clear(); FleetLifecycleService.leasesAdopted = false; });

    const launch = {pid: 4202, startedAt: '2026-10-01T20:00:05.000Z'};

    test('status reports the launch\'s outcome after the start\'s answer is gone, and only the outcome fields', () => {
        FleetLifecycleService.processes.set('seat', {id: 'seat', state: 'running', ...launch});

        expect(FleetLifecycleService.status('seat').repos).toBeNull();
        expect(FleetLifecycleService.status('nobody').repos).toBeNull();

        expect(FleetLifecycleService.setRepoOutcomes('seat', [
            {repoSlug: 'neomjs/neo-agent-brain', state: 'prepared'},
            {repoSlug: 'neomjs/missing',         state: 'failed', reason: 'ensureAgentRepo: clone failed', cloneUrl: 'https://u:t@x'}
        ], launch)).toBe(true);

        expect(FleetLifecycleService.status('seat').repos).toEqual([
            {repoSlug: 'neomjs/neo-agent-brain', state: 'prepared'},
            {repoSlug: 'neomjs/missing',         state: 'failed', reason: 'ensureAgentRepo: clone failed'}
        ])
    });

    test('runtime outcomes retain provenance, merge touched rows and refuse a stopped launch', () => {
        const at = '2026-10-11T01:00:00.000Z';
        FleetLifecycleService.processes.set('seat', {id: 'seat', state: 'running', ...launch});
        FleetLifecycleService.setRepoOutcomes('seat', [
            {repoSlug: 'x/kept', state: 'prepared', via: 'start', at},
            {repoSlug: 'x/changed', state: 'failed', reason: 'earlier', via: 'start', at}
        ], launch);
        expect(FleetLifecycleService.setRepoOutcomes('seat', [
            {repoSlug: 'x/changed', state: 'prepared', via: 'prepare', at, credential: 'never'},
            {repoSlug: 'x/new', state: 'prepared', via: 'prepare', at}
        ], launch)).toBe(true);
        const rows = FleetLifecycleService.status('seat').repos;
        expect(rows).toEqual([
            {repoSlug: 'x/kept', state: 'prepared', via: 'start', at},
            {repoSlug: 'x/changed', state: 'prepared', via: 'prepare', at},
            {repoSlug: 'x/new', state: 'prepared', via: 'prepare', at}
        ]);
        FleetLifecycleService.processes.get('seat').state = 'stopped';
        expect(FleetLifecycleService.setRepoOutcomes('seat', [{repoSlug: 'x/new', state: 'failed'}], launch)).toBe(false);
        expect(FleetLifecycleService.status('seat').repos).toEqual(rows);
        expect(FleetLifecycleService.outcomeRows([{repoSlug: 'x/new', state: 'installed', via: 'prepare', at}]))
            .toEqual([{repoSlug: 'x/new', state: 'installed'}]);
    });

    for (const state of ['running', 'stopped']) {
        test(`retiring a removed checkout preserves sibling rows on a ${state} seat`, () => {
            const kept = {repoSlug: 'x/kept', state: 'failed', reason: 'retained'};
            FleetLifecycleService.processes.set('seat', {id: 'seat', state, ...launch, repos: [
                {repoSlug: 'x/removed', state: 'prepared'}, kept
            ]});
            expect(FleetLifecycleService.retireRepoOutcome('seat', 'x/removed')).toBe(true);
            expect(FleetLifecycleService.status('seat').repos).toEqual([kept]);
            expect(FleetLifecycleService.retireRepoOutcome('seat', 'x/absent')).toBe(false);
            expect(FleetLifecycleService.retireRepoOutcome('nobody', 'x/removed')).toBe(false);
            expect(FleetLifecycleService.retireRepoOutcome('seat', 'x/kept')).toBe(true);
            expect(FleetLifecycleService.status('seat').repos).toEqual([])
        })
    }

    test('an outcome for an earlier launch, an unknown seat or no launch at all is refused', () => {
        FleetLifecycleService.processes.set('seat', {id: 'seat', state: 'running', ...launch});

        expect(FleetLifecycleService.setRepoOutcomes('seat', [{repoSlug: 'x/y', state: 'prepared'}], {pid: 4101, startedAt: launch.startedAt})).toBe(false);
        expect(FleetLifecycleService.setRepoOutcomes('seat', [{repoSlug: 'x/y', state: 'prepared'}])).toBe(false);
        expect(FleetLifecycleService.setRepoOutcomes('nobody', [], launch)).toBe(false);
        expect(FleetLifecycleService.status('seat').repos).toBeNull()
    });
});

test.describe('FleetLifecycleService.setPendingDependencies — a Start\'s dependency rows, live while pending and final after', () => {
    test.beforeEach(() => { FleetLifecycleService.leasesAdopted = true; FleetLifecycleService.processes.clear(); FleetLifecycleService.attemptDependencies.clear() });
    test.afterEach(() => { FleetLifecycleService.attemptDependencies.clear(); FleetLifecycleService.processes.clear(); FleetLifecycleService.leasesAdopted = false });

    const live  = [{repoSlug: 'neomjs/neo', state: 'installing'}, {repoSlug: 'neomjs/neo-agent-brain', state: 'present'}],
          final = [{repoSlug: 'neomjs/neo', state: 'canceled', reason: 'stopped during the install'}, {repoSlug: 'neomjs/neo-agent-brain', state: 'present'}];

    test("a pending Start's rows read on the status as they change, only from that attempt and only the outcome fields", () => {
        expect(FleetLifecycleService.status('seat').dependencies).toBeNull();

        const attempt = FleetLifecycleService.beginStart('seat');

        try {
            expect(FleetLifecycleService.setPendingDependencies('seat', new AbortController().signal, live)).toBe(false);
            expect(FleetLifecycleService.status('seat').dependencies).toBeNull();

            const update = {state: 'fast-forwarded', from: 'aaaaaaa', to: 'bbbbbbb'}, seatStart = {state: 'ran'};

            expect(FleetLifecycleService.setPendingDependencies('seat', attempt, [{...live[0], repoPath: '/seat/neomjs/neo', update, seatStart}])).toBe(true);
            expect(FleetLifecycleService.status('seat').dependencies).toEqual([{...live[0], update, seatStart}])
        } finally {
            FleetLifecycleService.finishStart('seat', attempt)
        }
    });

    test('an attempt that ends without a launch keeps its final rows, and no late report of it rewrites them', () => {
        // a seat that ran before: its old process record holds no rows of this attempt
        FleetLifecycleService.processes.set('seat', {id: 'seat', state: 'stopped', pid: 4202, startedAt: '2026-10-01T20:00:05.000Z'});

        const attempt = FleetLifecycleService.beginStart('seat');

        FleetLifecycleService.setPendingDependencies('seat', attempt, live);
        FleetLifecycleService.setPendingDependencies('seat', attempt, final);
        FleetLifecycleService.finishStart('seat', attempt);

        expect(FleetLifecycleService.status('seat').dependencies).toEqual(final);
        expect(FleetLifecycleService.setPendingDependencies('seat', attempt, live)).toBe(false);
        expect(FleetLifecycleService.status('seat').dependencies).toEqual(final);

        const next = FleetLifecycleService.beginStart('seat');

        try {
            // a later attempt's first report replaces them
            FleetLifecycleService.setPendingDependencies('seat', next, [live[1]]);
            expect(FleetLifecycleService.status('seat').dependencies).toEqual([live[1]])
        } finally {
            FleetLifecycleService.finishStart('seat', next)
        }
    });

    test('a finished attempt leaves no row installing: a checkout it never decided reads as unknown', () => {
        const attempt = FleetLifecycleService.beginStart('seat');

        FleetLifecycleService.setPendingDependencies('seat', attempt, live);
        FleetLifecycleService.finishStart('seat', attempt);

        expect(FleetLifecycleService.status('seat').dependencies).toEqual([live[1]])
    });
});

test.describe('FleetLifecycleService.skipDependencies — the operator\'s Skip of a pending Start\'s install', () => {
    test('a Skip aborts each pending attempt\'s skip fence once, never its Stop fence, and answers how many it reached', () => {
        const first  = FleetLifecycleService.beginStart('seat'),
              second = FleetLifecycleService.beginStart('seat'),
              skip   = FleetLifecycleService.dependencySkipSignal('seat', first);

        try {
            expect(skip.aborted).toBe(false);
            expect(FleetLifecycleService.skipDependencies('seat')).toEqual({id: 'seat', skippedStarts: 2});
            expect(skip.aborted).toBe(true);
            expect(FleetLifecycleService.dependencySkipSignal('seat', second).aborted).toBe(true);
            // the Starts go on
            expect(first.aborted).toBe(false);
            expect(second.aborted).toBe(false);
            expect(FleetLifecycleService.skipDependencies('seat')).toEqual({id: 'seat', skippedStarts: 0})
        } finally {
            FleetLifecycleService.finishStart('seat', first);
            FleetLifecycleService.finishStart('seat', second)
        }
    });

    test('a seat with no pending Start answers zero; a finished attempt has no skip fence, and the next Start gets a fresh one', () => {
        expect(FleetLifecycleService.skipDependencies('seat')).toEqual({id: 'seat', skippedStarts: 0});

        const attempt = FleetLifecycleService.beginStart('seat');

        FleetLifecycleService.skipDependencies('seat');
        FleetLifecycleService.finishStart('seat', attempt);
        expect(FleetLifecycleService.dependencySkipSignal('seat', attempt)).toBeNull();

        const next = FleetLifecycleService.beginStart('seat');

        try {
            expect(FleetLifecycleService.dependencySkipSignal('seat', next).aborted).toBe(false)
        } finally {
            FleetLifecycleService.finishStart('seat', next)
        }
    });
});

test.describe('FleetLifecycleService.status — where a running Claude Desktop seat\'s session opened', () => {
    let root;

    test.beforeEach(() => {
        FleetLifecycleService.leasesAdopted = true;
        FleetLifecycleService.processes.clear();
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-folder-status-'))
    });

    test.afterEach(() => {
        FleetLifecycleService.processes.clear();
        FleetLifecycleService.leasesAdopted = false;
        fs.rmSync(root, {recursive: true, force: true})
    });

    test('only a running claude-desktop seat with a checkout, a profile and a start carries one', () => {
        const
            instanceHome = path.join(root, 'profile'),
            clone        = path.join(root, 'agents', 'seat', 'neomjs', 'neo'),
            store        = path.join(instanceHome, 'claude-code-sessions', 'account', 'org'),
            launch       = {pid: 4202, startedAt: '2026-10-03T19:00:00.000Z', cwd: clone, instanceHome},
            seat         = changes => FleetLifecycleService.processes.set('seat', {id: 'seat', state: 'running', harnessType: 'claude-desktop', ...launch, ...changes});

        fs.mkdirSync(store, {recursive: true});
        fs.writeFileSync(path.join(store, 'local_s1.json'), JSON.stringify({originCwd: '/old/neomjs/neo', createdAt: Date.parse('2026-10-03T19:05:00.000Z')}));

        seat({});
        expect(FleetLifecycleService.status('seat').sessionFolder).toEqual({
            state   : 'wrong',
            expected: clone,
            observed: '/old/neomjs/neo',
            next    : {state: 'unknown', reason: 'the seat has no Local Storage store yet'}
        });

        // A hand-moved session answers ok for the current session while next.state reports unset.
        fs.writeFileSync(path.join(store, 'local_s1.json'), JSON.stringify({originCwd: clone, createdAt: Date.parse('2026-10-03T19:06:00.000Z')}));
        const leveldbDir = path.join(instanceHome, 'Local Storage', 'leveldb');
        fs.mkdirSync(leveldbDir, {recursive: true});
        const
            keyBytes = Buffer.concat([Buffer.from('_https://claude.ai\x00\x01ccd-session-store', 'latin1')]),
            valBytes = Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify({state: {selectedFolder: null}, version: 6}), 'utf8')]),
            batchHdr = Buffer.alloc(12),
            varint   = n => {
                const out = [];
                let   v   = n;
                do { out.push((v & 0x7f) | (v >= 0x80 ? 0x80 : 0)); v >>>= 7 } while (v > 0);
                return Buffer.from(out)
            };
        batchHdr.writeBigUInt64LE(10n, 0);
        batchHdr.writeUInt32LE(1, 8);
        const
            batch  = Buffer.concat([batchHdr, Buffer.from([1]), varint(keyBytes.length), keyBytes, varint(valBytes.length), valBytes]),
            walHdr = Buffer.alloc(7);
        walHdr.writeUInt16LE(batch.length, 4);
        walHdr[6] = 1;
        fs.writeFileSync(path.join(leveldbDir, '000001.log'), Buffer.concat([walHdr, batch]));

        expect(FleetLifecycleService.status('seat').sessionFolder).toEqual({
            state   : 'ok',
            expected: clone,
            next    : {state: 'unset'}
        });

        for (const other of [{harnessType: 'codex-desktop'}, {state: 'stopped'}, {cwd: null}, {instanceHome: null}, {startedAt: null}]) {
            seat(other);
            expect(FleetLifecycleService.status('seat').sessionFolder, JSON.stringify(other)).toBeNull()
        }

        expect(FleetLifecycleService.status('nobody').sessionFolder).toBeNull()
    });
});

test.describe('FleetLifecycleService.exitReasonFor — why a seat exited without a Stop', () => {
    let root, logPath;

    test.beforeEach(() => {
        FleetLifecycleService.leasesAdopted     = true;
        FleetLifecycleService.processes.clear();
        root                                    = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-reason-status-'));
        logPath                                 = path.join(root, 'main.log');
        FleetLifecycleService.claudeMainLogPath = logPath
    });

    test.afterEach(() => {
        FleetLifecycleService.processes.clear();
        FleetLifecycleService.leasesAdopted     = false;
        FleetLifecycleService.claudeMainLogPath = null;
        fs.rmSync(root, {recursive: true, force: true})
    });

    test('populated when a spawned or adopted seat exits without stop(id), null when stop(id) was called, and cleared on next start', async () => {
        const
            now  = new Date(),
            pad  = n => String(n).padStart(2, '0'),
            line = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} [info] beforeQuitForUpdate handler fired, going down for update`;

        fs.writeFileSync(logPath, `${line}\n`);

        const unplannedRecord = {
            id           : 'claude-seat',
            state        : 'running',
            harnessType  : 'claude-desktop',
            stopRequested: false,
            exitReason   : null
        };
        FleetLifecycleService.processes.set('claude-seat', unplannedRecord);

        await FleetLifecycleService.finalizeExitedProcess(unplannedRecord, {code: 0, signal: null});

        const unplannedStatus = FleetLifecycleService.status('claude-seat');
        expect(unplannedStatus.state).toBe('stopped');
        expect(unplannedStatus.exitReason).toEqual({
            state      : 'harness-update',
            exitedAt   : unplannedStatus.exitedAt,
            logPath,
            matchedLine: line
        });

        // A redundant stop(id) on an already-stopped seat keeps its captured exitReason
        await FleetLifecycleService.stop('claude-seat');
        expect(FleetLifecycleService.status('claude-seat').exitReason).toEqual({
            state      : 'harness-update',
            exitedAt   : unplannedStatus.exitedAt,
            logPath,
            matchedLine: line
        });

        // A failed Codex Desktop record with cleanupUnresolved stopped again records stopRequested and leaves exitReason null
        const
            origCleanup      = FleetLifecycleService.codexDesktopCleanupFn,
            cleanupRetrySeat = {
                id                : 'codex-cleanup-retry',
                state             : 'failed',
                cleanupUnresolved : true,
                child             : null,
                electronProfile   : path.join(root, 'electron-profile'),
                crashpadExecutable: '/Applications/Codex.app/Contents/Resources/chrome_crashpad_handler',
                harnessType       : 'codex-desktop',
                exitedAt          : unplannedStatus.exitedAt,
                stopRequested     : false,
                exitReason        : null
            };
        FleetLifecycleService.codexDesktopCleanupFn = async () => {};
        FleetLifecycleService.processes.set('codex-cleanup-retry', cleanupRetrySeat);
        try {
            await FleetLifecycleService.stop('codex-cleanup-retry');
            expect(FleetLifecycleService.status('codex-cleanup-retry')).toMatchObject({
                state            : 'stopped',
                cleanupUnresolved: false,
                exitReason       : null
            })
        } finally {
            FleetLifecycleService.codexDesktopCleanupFn = origCleanup
        }

        // Adopted seat exiting without stop(id) when refreshAdoptedSeat observes probeSeat === 'gone'
        const adoptedRecord = {
            id           : 'adopted-seat',
            adopted      : true,
            state        : 'running',
            pid          : 987654,
            pidStartedAt : 'Thu Oct 15 10:00:00 2026',
            harnessType  : 'claude-desktop',
            stopRequested: false,
            exitReason   : null
        };
        FleetLifecycleService.processes.set('adopted-seat', adoptedRecord);
        const
            origSignal  = FleetLifecycleService.processSignalFn,
            origInspect = FleetLifecycleService.processInspectFn;

        FleetLifecycleService.processInspectFn = () => ({startedAt: 'Thu Oct 15 10:00:00 2026', command: ''});
        FleetLifecycleService.processSignalFn  = () => {
            const err = new Error('ESRCH');
            err.code  = 'ESRCH';
            throw err
        };

        try {
            const adoptedStatus = FleetLifecycleService.status('adopted-seat');
            expect(adoptedStatus.state).toBe('stopped');
            expect(adoptedStatus.exitReason).toEqual({
                state      : 'harness-update',
                exitedAt   : adoptedStatus.exitedAt,
                logPath,
                matchedLine: line
            });

            // Adopted seat already gone before stop(id) is called keeps harness-update
            const goneBeforeStop = {
                id           : 'gone-before-stop',
                adopted      : true,
                state        : 'running',
                pid          : 987655,
                pidStartedAt : 'Thu Oct 15 10:00:00 2026',
                harnessType  : 'claude-desktop',
                stopRequested: false,
                exitReason   : null
            };
            FleetLifecycleService.processes.set('gone-before-stop', goneBeforeStop);
            await FleetLifecycleService.stop('gone-before-stop');
            const goneBeforeStopStatus = FleetLifecycleService.status('gone-before-stop');
            expect(goneBeforeStopStatus.state).toBe('stopped');
            expect(goneBeforeStopStatus.exitReason).toEqual({
                state      : 'harness-update',
                exitedAt   : goneBeforeStopStatus.exitedAt,
                logPath,
                matchedLine: line
            });

            // Live adopted seat stopped via stop(id) keeps exitReason null
            let alive = true;
            FleetLifecycleService.processSignalFn = (_pid, sig) => {
                if (sig === 'SIGTERM') {
                    alive = false;
                    return
                }
                if (!alive) {
                    const err = new Error('ESRCH');
                    err.code  = 'ESRCH';
                    throw err
                }
            };
            const stoppedAdopted = {
                id           : 'stopped-adopted',
                adopted      : true,
                state        : 'running',
                pid          : 987656,
                pidStartedAt : 'Thu Oct 15 10:00:00 2026',
                harnessType  : 'claude-desktop',
                stopRequested: false,
                exitReason   : null
            };
            FleetLifecycleService.processes.set('stopped-adopted', stoppedAdopted);
            await FleetLifecycleService.stop('stopped-adopted');
            expect(FleetLifecycleService.status('stopped-adopted').exitReason).toBeNull()
        } finally {
            FleetLifecycleService.processSignalFn  = origSignal;
            FleetLifecycleService.processInspectFn = origInspect
        }

        // Subsequent running record clears exitReason
        FleetLifecycleService.processes.set('claude-seat', {
            id           : 'claude-seat',
            state        : 'running',
            harnessType  : 'claude-desktop',
            stopRequested: false,
            exitReason   : null
        });
        expect(FleetLifecycleService.status('claude-seat').exitReason).toBeNull();
        expect(FleetLifecycleService.status('nobody').exitReason).toBeNull()
    });
});

test.describe('FleetLifecycleService.setGitIdentity — the Git identity a seat\'s last start resolved', () => {
    test.beforeEach(() => { FleetLifecycleService.leasesAdopted = true; FleetLifecycleService.processes.clear(); FleetLifecycleService.gitIdentities.clear(); });
    test.afterEach(() => { FleetLifecycleService.processes.clear(); FleetLifecycleService.gitIdentities.clear(); FleetLifecycleService.leasesAdopted = false; });

    test('status carries it with or without a launch record, and only its own fields', () => {
        FleetLifecycleService.processes.set('seat', {id: 'seat', state: 'running', pid: 4202, startedAt: '2026-10-03T20:00:00.000Z'});

        expect(FleetLifecycleService.status('seat').gitIdentity).toBeNull();

        FleetLifecycleService.setGitIdentity('seat', {state: 'derived', source: 'verified-primary', name: 'Seat Agent', email: 'seat@example.test', reason: 'not a status field'});
        // a refused start leaves no launch record, and the seat's row still shows why
        FleetLifecycleService.setGitIdentity('refused', {state: 'missing', name: 'Refused Seat'});

        expect(FleetLifecycleService.status('seat').gitIdentity).toEqual({state: 'derived', source: 'verified-primary', name: 'Seat Agent', email: 'seat@example.test'});
        expect(FleetLifecycleService.status('refused').gitIdentity).toEqual({state: 'missing', name: 'Refused Seat'});
        expect(FleetLifecycleService.status('nobody').gitIdentity).toBeNull();
    });
});

test.describe('FleetLifecycleService.setSeatModel — what a seat\'s last start found of its declared model', () => {
    test.afterEach(() => { FleetLifecycleService.seatModels.clear(); });

    test('status carries it without a launch record, only its own fields, until a start clears it', () => {
        FleetLifecycleService.setSeatModel('refused', {state: 'refused', model: 'gpt-6-astra', reason: 'model gpt-6-astra is not available', models: ['not a status field']});

        expect(FleetLifecycleService.status('refused').seatModel).toEqual({state: 'refused', model: 'gpt-6-astra', reasoningEffort: null, reason: 'model gpt-6-astra is not available'});

        FleetLifecycleService.setSeatModel('refused', null);

        expect(FleetLifecycleService.status('refused').seatModel).toBeNull();
    });
});

test.describe('Neo.ai.services.fleet.FleetLifecycleService — native MCP launch admission', () => {
    const STARTED_AT = 'Thu Oct  1 09:00:00 2026';

    /** A Claude Desktop seat under a fresh agents root, with a recording issuer and a process table it controls. */
    function installDesktopSeat() {
        const
            root   = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-launch-admission-')),
            spawn  = install({agents: {seat: {id: 'seat', githubUsername: 'neo-opus-ada', harnessType: 'claude-desktop', metadata: {}}}}),
            home   = path.join(root, 'seat', 'harness', 'claude-desktop'),
            events = [],
            calls  = {activate: [], revoke: []},
            table  = {alive: true, startedAt: STARTED_AT};

        fs.mkdirSync(home, {recursive: true});
        FleetLifecycleService.instanceRoot       = root;
        FleetLifecycleService.harnessBinaryPaths = {'claude-desktop': process.execPath};
        FleetLifecycleService.processInspectFn   = () => table.alive ? {startedAt: table.startedAt, command: `${process.execPath} --user-data-dir=${home}`} : null;
        FleetLifecycleService.processSignalFn    = (pid, signal) => { if (!table.alive) throw Object.assign(new Error('no such process'), {code: 'ESRCH'}) };
        FleetLifecycleService.launchAdmission    = {
            continuityPhase: 'ready',
            activate       : options => { events.push('activate'); calls.activate.push(options) },
            revoke         : (id, reason, options = {}) => { events.push(`revoke ${reason}`); calls.revoke.push({id, reason, ...options}); return true },
            holds          : () => false,
            statusOf       : () => null
        };

        return {root, spawn, home, events, calls, table}
    }

    /** A curated Antigravity seat whose reserved admission and process birth are directly observable. */
    function installAntigravitySeat({rawLaunch = false, admissionState = 'reserved'} = {}) {
        const
            root  = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-antigravity-binding-')),
            spawn = install({agents: {seat: {
                id      : 'seat', githubUsername: 'neo-opus-ada', harnessType: 'antigravity',
                metadata: rawLaunch ? {launch: LAUNCH} : {}
            }}}),
            home   = path.join(root, 'seat', 'harness', 'antigravity'),
            events = [],
            calls  = {activate: [], revoke: []},
            table  = {alive: true, startedAt: STARTED_AT, admissionState, generation: ADMISSION.generation};

        fs.mkdirSync(home, {recursive:true});
        const spawnProcess = (...args) => {
            const child = spawn(...args), kill = child.kill.bind(child);
            child.kill = signal => {
                events.push(`signal ${signal}`);
                return kill(signal)
            };
            return child
        };
        spawnProcess.calls = spawn.calls;
        FleetLifecycleService.spawnFn = spawnProcess;
        FleetLifecycleService.instanceRoot = root;
        FleetLifecycleService.harnessBinaryPaths = {antigravity: process.execPath};
        FleetLifecycleService.processInspectFn = () => table.alive
            ? {startedAt: table.startedAt, command: `${process.execPath} --user-data-dir=${home}`}
            : null;
        FleetLifecycleService.processSignalFn = (pid, signal) => {
            if (!table.alive) throw Object.assign(new Error('no such process'), {code: 'ESRCH'})
        };
        FleetLifecycleService.launchAdmission = {
            continuityPhase: 'ready',
            activate(options) {
                events.push('activate');
                calls.activate.push(options);
                table.admissionState = 'active';
                return this.statusOf('seat')
            },
            revoke(id, reason, options = {}) {
                calls.revoke.push({id, reason, ...options});
                if (options.generation && options.generation !== table.generation || table.admissionState === 'revoked') return false;
                events.push(`revoke ${reason}`);
                table.admissionState = 'revoked';
                return true
            },
            statusOf() { return {state: table.admissionState, generation: table.generation} },
            holds() { return true }
        };

        return {root, spawn: spawnProcess, home, events, calls, table}
    }

    const ADMISSION = {generation: 'generation-1', plan: [{key: 'memory-core', enabled: true}]};

    test('Desktop effort reaches the real lifecycle spawn envelope only on a new launch', async () => {
        const {spawn} = installDesktopSeat(),
              agent   = FleetLifecycleService.registry.getDefinition('seat');

        try {
            agent.reasoningEffort = 'max';
            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            expect(spawn.calls[0].opts.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');
            expect(spawn.calls[0].args.some(arg => arg.startsWith('--effort'))).toBe(false);

            agent.reasoningEffort = 'high';
            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            expect(spawn.calls, 'an already-running Start keeps the launched environment').toHaveLength(1);
            expect(spawn.calls[0].opts.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');

            await FleetLifecycleService.stop('seat');
            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            expect(spawn.calls[1].opts.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');

            await FleetLifecycleService.stop('seat');
            delete agent.reasoningEffort;
            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            expect(spawn.calls[2].opts.env).not.toHaveProperty('CLAUDE_CODE_EFFORT_LEVEL');
        } finally {
            await FleetLifecycleService.stop('seat')
        }
    });

    test('claude-desktop Start converges ccd-session-presets.json to cwd before spawn, seeds when signed in, skips when no account, and refuses a missing or relative cwd (#1223)', async () => {
        const
            {spawn, home} = installDesktopSeat(),
            presetPath    = path.join(home, 'ccd-session-presets.json'),
            accountId     = 'd6da8ba9-b0ba-403e-bb82-53fc76bc6a08',
            staleCheckout = '/Users/tobiasuhlig/.neo-ai/agents/neo-fable/neomjs/neo',
            sshPreset     = {
                id        : '11111111-2222-4333-8444-555555555555',
                name      : 'devbox',
                createdAt : 1789984860000,
                lastUsedAt: 1789984860000,
                target    : {
                    kind: 'ssh',
                    host: 'devbox',
                    cwd : '/home/me/neo'
                }
            },
            infoLogs      = [],
            originalInfo  = console.info;

        console.info = (...args) => infoLogs.push(args.map(String).join(' '));

        try {
            // AC-3: missing or relative cwd refuses before spawn and before touching the profile
            for (const badCwd of [undefined, null, '', 'relative/checkout']) {
                expect(() => FleetLifecycleService.start('seat', {cwd: badCwd}))
                    .toThrow(/must be an absolute provisioned checkout for claude-desktop/);
            }
            expect(spawn.calls).toEqual([]);
            expect(fs.existsSync(presetPath)).toBe(false);
            expect(infoLogs).toEqual([]);

            // a profile with no account gets no preset file and logs no-account
            let presetExistsAtSpawn = null;
            let presetAtSpawn       = null;
            FleetLifecycleService.spawnFn = (cmd, args, opts) => {
                presetExistsAtSpawn = fs.existsSync(presetPath);
                presetAtSpawn       = presetExistsAtSpawn ? JSON.parse(fs.readFileSync(presetPath, 'utf8')) : null;
                return spawn(cmd, args, opts)
            };

            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            expect(presetExistsAtSpawn).toBe(false);
            expect(infoLogs).toEqual([
                `[FleetLifecycleService] seat 'seat' preset file no-account for '${CHECKOUT}' (mirror only; new sessions use selectedFolder).`,
                `[FleetLifecycleService] seat 'seat' selectedFolder unknown (the seat has no Local Storage store yet).`
            ]);
            await FleetLifecycleService.stop('seat');

            // AC-2: a signed-in profile with no preset file gets one preset at the checkout before spawn
            infoLogs.length = 0;
            fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({lastKnownAccountUuid: accountId}));

            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            expect(presetAtSpawn?.byAccount?.[accountId]?.presets?.[0]?.target).toEqual({
                kind: 'local',
                cwd : CHECKOUT
            });
            expect(infoLogs).toEqual([
                `[FleetLifecycleService] seat 'seat' preset file created for '${CHECKOUT}' (mirror only; new sessions use selectedFolder).`,
                `[FleetLifecycleService] seat 'seat' selectedFolder unknown (the seat has no Local Storage store yet).`
            ]);
            await FleetLifecycleService.stop('seat');

            // AC-1: stale local preset is rewritten while non-local preset survives; matching preset stays byte-identical and silent
            infoLogs.length = 0;
            fs.writeFileSync(presetPath, `${JSON.stringify({
                byAccount: {
                    [accountId]: {
                        presets: [
                            sshPreset,
                            {
                                id        : '78c5d999-a73b-4239-994f-70d2332da522',
                                name      : 'neo',
                                createdAt : 1789984863649,
                                lastUsedAt: 1789984863649,
                                target    : {
                                    kind: 'local',
                                    cwd : staleCheckout
                                }
                            }
                        ],
                        builtIns       : {},
                        seededFromDraft: true
                    }
                }
            }, null, '\t')}\n`);

            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            expect(presetAtSpawn?.byAccount?.[accountId]?.presets).toEqual([
                sshPreset,
                {
                    id        : '78c5d999-a73b-4239-994f-70d2332da522',
                    name      : 'neo',
                    createdAt : 1789984863649,
                    lastUsedAt: 1789984863649,
                    target    : {
                        kind: 'local',
                        cwd : CHECKOUT
                    }
                }
            ]);
            expect(infoLogs).toEqual([
                `[FleetLifecycleService] seat 'seat' preset file updated for '${CHECKOUT}' (mirror only; new sessions use selectedFolder).`,
                `[FleetLifecycleService] seat 'seat' selectedFolder unknown (the seat has no Local Storage store yet).`
            ]);
            const convergedBytes = fs.readFileSync(presetPath, 'utf8');
            const convergedStat  = fs.statSync(presetPath);
            await FleetLifecycleService.stop('seat');

            infoLogs.length = 0;
            FleetLifecycleService.start('seat', {cwd: CHECKOUT});
            const repeatStat = fs.statSync(presetPath);
            expect(fs.readFileSync(presetPath, 'utf8')).toBe(convergedBytes);
            expect(repeatStat.ino).toBe(convergedStat.ino);
            expect(repeatStat.mtimeMs).toBe(convergedStat.mtimeMs);
            expect(infoLogs).toEqual([
                `[FleetLifecycleService] seat 'seat' preset file unchanged for '${CHECKOUT}' (mirror only; new sessions use selectedFolder).`,
                `[FleetLifecycleService] seat 'seat' selectedFolder unknown (the seat has no Local Storage store yet).`
            ]);
            await FleetLifecycleService.stop('seat')
        } finally {
            console.info = originalInfo
        }
    });

    test('PRODUCTION COMPOSER: Stop cancels a pending managed Start before or after reservation; a later Start is fresh', async () => {
        const
            root     = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-launch-attempt-')),
            home     = path.join(root, 'seat', 'harness', 'claude-desktop'),
            checkout = path.join(root, 'seat', 'neomjs-neo'),
            issuer   = McpLaunchAdmissionService,
            grants   = [],
            matrix   = {'memory-core': true, 'knowledge-base': true, 'neural-link': true, 'github-workflow': true, 'gitlab-workflow': false};

        const spawn = install({agents: {seat: {
            id            : 'seat',
            githubUsername: 'neo-opus-ada',
            harnessType   : 'claude-desktop',
            launchOwner   : 'fleet',
            metadata      : {repo: {cloneUrl: 'https://github.com/neomjs/neo.git', repoSlug: 'neomjs/neo'}},
            seatHome      : path.join(root, 'seat')
        }}});
        fs.mkdirSync(home, {recursive: true});
        Object.assign(FleetLifecycleService, {
            instanceRoot      : root,
            harnessBinaryPaths: {'claude-desktop': process.execPath},
            processListFn     : () => [],
            processInspectFn  : () => ({startedAt: STARTED_AT, command: `${process.execPath} --user-data-dir=${home}`}),
            processSignalFn   : () => {}
        });
        [issuer.generations, issuer.grants, issuer.revocations].forEach(map => map.clear());

        // the actual composer and lifecycle; only the checkout, the files and the forge are stand-ins
        const
            mcpTarget = {
                kind            : 'tenant',
                credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN',
                resources       : {'memory-core': {url: 'https://plane.example.test/mc/mcp'}, 'knowledge-base': {url: 'https://plane.example.test/kb/mcp'}}
            },
            tenantService = {
                getDataDir                : () => root,
                resolveSeatPlaneCredential: () => ({credential: 'seat-plane-token', plane: {id: 'plane', dataRoot: '/plane'}}),
                probeSeatPlaneCredential  : async () => ({ok: true})
            },
            start = ({ensureRepo = async () => ({repoPath: checkout}), beforeImport = async () => {}, beforePrepared = async () => {}} = {}) => startAgentProvisioned({
                lifecycleService  : FleetLifecycleService,
                tenantService,
                planeBase         : 'https://plane.example.test',
                agentId           : 'seat',
                managedRoot       : root,
                agentosRuntimeRoot: root,
                ensureRepo,
                prepareWorkspace  : async args => {
                    grants.push(args.launchAdmission.grants);
                    await beforePrepared();

                    return {
                        agentosRuntimeRoot: args.agentosRuntimeRoot,
                        targetRepoRoot    : args.targetRepoRoot,
                        instanceHome      : home,
                        mcpMatrix         : matrix,
                        mcpPlan           : createManagedAgentWorkspacePlan({agent: {id: 'seat', harnessType: 'claude-desktop'}, mcpMatrix: matrix, mcpTarget}).mcpServers
                            .map(row => ({...row, command: process.execPath, sourceRoot: root, args: [path.join(root, row.entrypoint)]}))
                    }
                },
                resolveGitIdentity : async () => ({state: 'derived', source: 'public', name: 'Ada', email: 'ada@example.test'}),
                convergeGitIdentity: async () => ({state: 'converged', scope: 'local', action: 'kept'}),
                readModelCatalog   : async () => null,
                importMemory       : async () => { await beforeImport(); return {state: 'none'} },
                proveForgeAccount  : async () => ({ok: true})
            }),
            github = async capability => {
                const
                    grant   = parseLaunchCapability(capability),
                    request = createLaunchRequest({grant, server: 'github-workflow', identity: 'neo-opus-ada'});

                return verifyLaunchResponse(grant.secret, request, JSON.parse(JSON.stringify(await issuer.redeem(request))))
            };

        // Stop while the checkout is still being prepared, before anything is reserved
        const checkoutGate = Promise.withResolvers(), inCheckout = Promise.withResolvers();
        const early        = start({ensureRepo: async () => { inCheckout.resolve(); await checkoutGate.promise; return {repoPath: checkout} }});

        await inCheckout.promise;
        expect(await FleetLifecycleService.stop('seat'), 'nothing runs yet').toMatchObject({success: true, state: 'stopped', canceledStarts: 1});
        checkoutGate.resolve();
        const canceledBeforeReservation = await early;

        expect(canceledBeforeReservation).toMatchObject({id: 'seat', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'});
        expect(spawn.calls, 'the canceled checkout attempt never reaches the lifecycle spawn').toEqual([]);
        expect(grants, 'no MCP reservation is created for a canceled pre-reservation attempt').toEqual([]);
        expect(issuer.statusOf('seat').state).toBe('none');
        await FleetLifecycleService.stop('seat');

        // Stop after reservation while memory import is pending: preparation must not start afterward.
        const importGate = Promise.withResolvers(), inImport = Promise.withResolvers();
        const importing  = start({beforeImport: async () => { inImport.resolve(); await importGate.promise }});

        await inImport.promise;
        expect(grants, 'pending memory import has not entered workspace preparation').toEqual([]);
        expect(await FleetLifecycleService.stop('seat'), 'the reserved attempt is canceled').toMatchObject({success: true, state: 'stopped', canceledStarts: 1});
        importGate.resolve();
        const canceledDuringImport = await importing;

        expect(canceledDuringImport).toMatchObject({id: 'seat', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'});
        expect(spawn.calls, 'the canceled import attempt never reaches the lifecycle spawn').toEqual([]);
        expect(grants, 'the canceled import attempt never reaches workspace preparation').toEqual([]);
        expect(issuer.statusOf('seat')).toMatchObject({state: 'revoked', reason: 'stop-requested'});
        await FleetLifecycleService.stop('seat');

        // Stop after reservation while the rows are being written: the grant remains refused, and the process never starts.
        const rowsGate = Promise.withResolvers(), inRows = Promise.withResolvers();
        const late     = start({beforePrepared: async () => { inRows.resolve(); await rowsGate.promise }});

        await inRows.promise;
        await FleetLifecycleService.stop('seat');
        rowsGate.resolve();
        const canceledAfterReservation = await late;

        expect(canceledAfterReservation).toMatchObject({id: 'seat', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'});
        expect(spawn.calls, 'the reserved but canceled attempt never reaches the lifecycle spawn').toEqual([]);
        expect(issuer.statusOf('seat')).toMatchObject({state: 'revoked', reason: 'stop-requested'});
        expect(grants).toHaveLength(1);
        expect(await github(grants[0]['github-workflow'])).toEqual({outcome: 'refused', code: 'revoked', reason: 'stop-requested'});
        await FleetLifecycleService.stop('seat');

        // an explicit later Start is a fresh attempt
        await start();
        expect(spawn.calls).toHaveLength(1);
        expect(await github(grants[1]['github-workflow'])).toMatchObject({outcome: 'admitted', env: {GH_TOKEN: FIXTURE_PAT}});
        await FleetLifecycleService.stop('seat')
    });

    test('PRODUCTION COMPOSER: a Codex Desktop seat reserves and activates only Neural Link through the issuer', async () => {
        const
            root     = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-codex-launch-'))),
            home     = path.join(root, 'seat', 'harness', 'codex-desktop'),
            checkout = path.join(root, 'seat', 'neomjs-neo'),
            issuer   = McpLaunchAdmissionService,
            grants   = [],
            matrix   = {'memory-core': true, 'knowledge-base': true, 'neural-link': true, 'github-workflow': true, 'gitlab-workflow': false};

        const spawn = install({agents: {seat: {
            id            : 'seat',
            githubUsername: 'neo-gpt-fixture',
            harnessType   : 'codex-desktop',
            launchOwner   : 'fleet',
            metadata      : {repo: {cloneUrl: 'https://github.com/neomjs/neo.git', repoSlug: 'neomjs/neo'}},
            seatHome      : path.join(root, 'seat')
        }}});
        fs.mkdirSync(home, {recursive: true});
        Object.assign(FleetLifecycleService, {
            instanceRoot                   : root,
            harnessBinaryPaths             : {'codex-desktop': process.execPath, codex: '/bin/sh'},
            codexDesktopCapabilityProbeFn  : () => ({available: true, reason: null, crashpadExecutable: '/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/browser_crashpad_handler'}),
            codexDesktopCleanupFn          : async () => ({terminated: [], escalated: []}),
            assertRemoteMcpCapability      : async () => ({harnessType: 'codex-desktop', binaryPath: '/bin/sh', launchBinaryPath: process.execPath}),
            inspectPreparedRemoteMcpAdapter: async () => ({harnessType: 'codex-desktop', inspected: true}),
            processListFn                  : () => [],
            // the seat reads live as the exact command it was spawned with
            processInspectFn: () => ({startedAt: STARTED_AT, command: spawn.calls[0] ? [spawn.calls[0].command, ...spawn.calls[0].args].join(' ') : ''}),
            processSignalFn : () => {}
        });
        [issuer.generations, issuer.grants, issuer.revocations].forEach(map => map.clear());

        try {
            const mcpTarget = {
                kind            : 'tenant',
                credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN',
                resources       : {'memory-core': {url: 'https://plane.example.test/mc/mcp'}, 'knowledge-base': {url: 'https://plane.example.test/kb/mcp'}}
            };
            await startAgentProvisioned({
                lifecycleService: FleetLifecycleService,
                tenantService   : {
                    getDataDir                : () => root,
                    resolveSeatPlaneCredential: () => ({credential: 'seat-plane-token', plane: {id: 'plane', dataRoot: '/plane'}}),
                    probeSeatPlaneCredential  : async () => ({ok: true})
                },
                planeBase         : 'https://plane.example.test',
                agentId           : 'seat',
                managedRoot       : root,
                agentosRuntimeRoot: root,
                ensureRepo        : async () => ({repoPath: checkout}),
                prepareWorkspace  : async args => {
                    grants.push(args.launchAdmission?.grants);

                    return {
                        agentosRuntimeRoot: args.agentosRuntimeRoot,
                        targetRepoRoot    : args.targetRepoRoot,
                        instanceHome      : home,
                        mcpMatrix         : matrix,
                        mcpPlan           : createManagedAgentWorkspacePlan({agent: {id: 'seat', harnessType: 'codex-desktop'}, mcpMatrix: matrix, mcpTarget}).mcpServers
                            .map(row => ({...row, command: process.execPath, sourceRoot: root, args: [path.join(root, row.entrypoint)]}))
                    }
                },
                resolveGitIdentity : async () => ({state: 'derived', source: 'public', name: 'Fixture', email: 'fixture@example.test'}),
                convergeGitIdentity: async () => ({state: 'converged', scope: 'local', action: 'kept'}),
                readModelCatalog   : async () => null,
                importMemory       : async () => ({state: 'none'}),
                proveForgeAccount  : async () => ({ok: true})
            });

            expect(spawn.calls).toHaveLength(1);
            expect(Object.keys(grants[0])).toEqual(['neural-link']);
            expect(issuer.statusOf('seat')).toMatchObject({state: 'active', servers: [{key: 'neural-link', state: 'active'}]});
        } finally {
            delete FleetLifecycleService.assertRemoteMcpCapability;
            delete FleetLifecycleService.inspectPreparedRemoteMcpAdapter;
            FleetLifecycleService.residentMcpEnvSource = null;
            await FleetLifecycleService.stop('seat');
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    test('PRODUCTION COMPOSER: an OpenCode Desktop seat reserves and activates only Neural Link through the issuer and keeps spawn env collision-free (#2230)', async () => {
        const
            root              = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-opencode-launch-'))),
            home              = path.join(root, 'seat', 'harness', 'opencode-desktop'),
            opencodeConfigDir = path.join(home, 'opencode'),
            checkout          = path.join(root, 'seat', 'neomjs-neo'),
            issuer            = McpLaunchAdmissionService,
            grants            = [],
            matrix            = {'memory-core': true, 'knowledge-base': true, 'neural-link': true, 'github-workflow': true, 'gitlab-workflow': false};

        const spawn = install({agents: {seat: {
            id            : 'seat',
            githubUsername: 'neo-preview',
            harnessType   : 'opencode-desktop',
            launchOwner   : 'fleet',
            metadata      : {repo: {cloneUrl: 'https://github.com/neomjs/neo.git', repoSlug: 'neomjs/neo'}},
            seatHome      : path.join(root, 'seat')
        }}});
        fs.mkdirSync(opencodeConfigDir, {recursive: true, mode: 0o700});
        fs.mkdirSync(checkout, {recursive: true, mode: 0o755});
        Object.assign(FleetLifecycleService, {
            instanceRoot                   : root,
            harnessBinaryPaths             : {'opencode-desktop': process.execPath},
            residentMcpEnvSource           : () => ({NEO_PLANE_ID: 'fixture-plane', NEO_PLANE_DATA_ROOT: path.join(root, 'plane'), NEO_NL_PORT: '8088'}),
            assertRemoteMcpCapability      : async () => ({harnessType: 'opencode-desktop', binaryPath: process.execPath, launchBinaryPath: process.execPath}),
            inspectPreparedRemoteMcpAdapter: async () => ({harnessType: 'opencode-desktop', inspected: false, serverNames: []}),
            processInspectFn               : () => ({startedAt: STARTED_AT, command: spawn.calls[0] ? [spawn.calls[0].command, ...spawn.calls[0].args].join(' ') : ''}),
            processSignalFn                : () => {}
        });
        [issuer.generations, issuer.grants, issuer.revocations].forEach(map => map.clear());

        try {
            const mcpTarget = {
                kind            : 'tenant',
                credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN',
                resources       : {'memory-core': {url: 'https://plane.example.test/mc/mcp'}, 'knowledge-base': {url: 'https://plane.example.test/kb/mcp'}}
            };
            await startAgentProvisioned({
                lifecycleService: FleetLifecycleService,
                tenantService   : {
                    getDataDir                : () => root,
                    resolveSeatPlaneCredential: () => ({credential: 'seat-plane-token', plane: {id: 'plane', dataRoot: '/plane'}}),
                    probeSeatPlaneCredential  : async () => ({ok: true})
                },
                planeBase         : 'https://plane.example.test',
                agentId           : 'seat',
                managedRoot       : root,
                agentosRuntimeRoot: root,
                ensureRepo        : async () => ({repoPath: checkout}),
                prepareWorkspace  : async args => {
                    grants.push(args.launchAdmission?.grants);
                    const homeSource = JSON.stringify({
                        $schema: 'https://opencode.ai/config.json',
                        mcp    : {
                            'neo-mjs-neural-link': {
                                type       : 'local',
                                command    : [process.execPath, path.join(root, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'neural-link'],
                                enabled    : true,
                                environment: {
                                    NEO_AGENT_IDENTITY     : args.launchAdmission.identity,
                                    NEO_FLEET_LAUNCH_ISSUER: args.launchAdmission.issuer,
                                    NEO_FLEET_LAUNCH_GRANT : args.launchAdmission.grants['neural-link']
                                }
                            }
                        }
                    }, null, 2) + '\n';
                    fs.writeFileSync(path.join(opencodeConfigDir, 'opencode.jsonc'), homeSource, {mode: 0o600});

                    return {
                        agentosRuntimeRoot: args.agentosRuntimeRoot,
                        targetRepoRoot    : args.targetRepoRoot,
                        instanceHome      : home,
                        mcpMatrix         : matrix,
                        mcpPlan           : createManagedAgentWorkspacePlan({agent: {id: 'seat', harnessType: 'opencode-desktop'}, mcpMatrix: matrix, mcpTarget}).mcpServers
                            .map(row => ({...row, command: process.execPath, sourceRoot: root, args: [path.join(root, row.entrypoint)]})),
                        launchAdmissionBinding: createOpenCodeLaunchBinding({
                            identity     : args.launchAdmission.identity,
                            issuer       : args.launchAdmission.issuer,
                            opencodeConfigDir,
                            workspaceRoot: args.targetRepoRoot,
                            source       : homeSource
                        })
                    }
                },
                resolveGitIdentity : async () => ({state: 'derived', source: 'public', name: 'Fixture', email: 'fixture@example.test'}),
                convergeGitIdentity: async () => ({state: 'converged', scope: 'local', action: 'kept'}),
                readModelCatalog   : async () => null,
                importMemory       : async () => ({state: 'none'}),
                proveForgeAccount  : async () => ({ok: true})
            });

            expect(spawn.calls).toHaveLength(1);
            expect(Object.keys(grants[0])).toEqual(['neural-link']);
            expect(spawn.calls[0].opts.env.XDG_STATE_HOME).toBe(path.join(home, 'state'));
            expect(Object.hasOwn(spawn.calls[0].opts.env, 'NEO_FLEET_BRIDGE_TOKEN')).toBe(false);
            expect(Object.hasOwn(spawn.calls[0].opts.env, 'NEO_NL_PORT')).toBe(false);
            expect(issuer.statusOf('seat')).toMatchObject({state: 'active', servers: [{key: 'neural-link', state: 'active'}]});

            // OpenCode forwards parent env to local MCP children: redeeming into spawnEnv must never collide with composeTargetEnv
            const grant    = parseLaunchCapability(grants[0]['neural-link']);
            const request  = createLaunchRequest({grant, identity: 'neo-preview', server: 'neural-link'});
            const response = verifyLaunchResponse(grant.secret, request, await issuer.redeem(request));
            expect(response).toMatchObject({outcome: 'admitted', env: {NEO_NL_PORT: '8088', NEO_FLEET_BRIDGE_TOKEN: expect.any(String)}});
            const composed = composeTargetEnv({
                ...spawn.calls[0].opts.env,
                NEO_FLEET_LAUNCH_ISSUER: issuer.issuerOrigin,
                NEO_FLEET_LAUNCH_GRANT : grants[0]['neural-link']
            }, response.env);
            expect(composed.NEO_NL_PORT).toBe('8088');
            expect(composed.NEO_FLEET_BRIDGE_TOKEN).toBe(response.env.NEO_FLEET_BRIDGE_TOKEN);
        } finally {
            delete FleetLifecycleService.assertRemoteMcpCapability;
            delete FleetLifecycleService.inspectPreparedRemoteMcpAdapter;
            FleetLifecycleService.residentMcpEnvSource = null;
            await FleetLifecycleService.stop('seat');
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    test('Antigravity binding rejects non-curated seats and missing or mismatched reserved generations before spawn', () => {
        const cases = [
            {setup: installDesktopSeat, admission: ADMISSION, reason: /curated Antigravity/},
            {setup: () => installAntigravitySeat({rawLaunch: true}), admission: ADMISSION, reason: /curated Antigravity/},
            {setup: () => installAntigravitySeat({admissionState: 'none'}), admission: ADMISSION, reason: /reserved launch generation/},
            {setup: installAntigravitySeat, admission: null, reason: /reserved launch generation/}
        ];

        for (const {setup, admission, reason} of cases) {
            const fixture = setup(), signal = FleetLifecycleService.beginStart('seat');

            try {
                expect(() => FleetLifecycleService.start('seat', {
                    bindAntigravityProject: () => {},
                    launchAdmission       : admission,
                    startSignal           : signal
                })).toThrow(reason);
                expect(fixture.spawn.calls).toEqual([]);
            } finally {
                FleetLifecycleService.finishStart('seat', signal);
                fixture.root && fs.rmSync(fixture.root, {recursive:true, force:true})
            }
        }
    });

    test('a curated Antigravity binding gets an immutable original lease descriptor before activation', async () => {
        const fixture = installAntigravitySeat(), signal = FleetLifecycleService.beginStart('seat');
        let descriptor;

        try {
            const result = await FleetLifecycleService.start('seat', {
                cwd:'/srv/checkouts/antigravity',
                startSignal:signal,
                launchAdmission:ADMISSION,
                bindAntigravityProject: async original => {
                    descriptor = original;
                    fixture.events.push('bind');
                    expect(Object.isFrozen(original)).toBe(true);
                    expect(Object.keys(original).sort()).toEqual(['cwd', 'id', 'instanceHome', 'pid', 'pidStartedAt', 'signal']);
                    expect(original).toMatchObject({id:'seat', pid:fixture.spawn.calls[0].child.pid, cwd:'/srv/checkouts/antigravity', signal});
                    expect(original.pidStartedAt).toBe(STARTED_AT);
                    expect(fs.existsSync(path.join(original.instanceHome, '.neo-fleet-seat-lease.json'))).toBe(true);
                    expect(fixture.table.admissionState, 'the generation remains reserved during binding').toBe('reserved');
                    expect(fixture.calls.activate).toEqual([])
                }
            });

            expect(descriptor).toBeDefined();
            expect(fixture.events).toEqual(['bind', 'activate']);
            expect(fixture.calls.activate).toHaveLength(1);
            expect(result).toMatchObject({id:'seat', state:'running', pid:descriptor.pid});
        } finally {
            FleetLifecycleService.finishStart('seat', signal);
            await FleetLifecycleService.stop('seat');
            fs.rmSync(fixture.root, {recursive:true, force:true})
        }
    });

    for (const edited of [false, true]) {
        test(`packaged Antigravity captures before binding and ${edited ? 'refuses a changed original profile' : 'activates with original input owners'}`, async () => {
            const fixture = installAntigravitySeat(), signal = FleetLifecycleService.beginStart('seat');
            const home    = fs.realpathSync(fixture.home), workspace = path.join(fs.realpathSync(fixture.root), 'workspace');
            FleetLifecycleService.instanceRoot = fs.realpathSync(fixture.root);
            FleetLifecycleService.processInspectFn = () => fixture.table.alive ? {startedAt: fixture.table.startedAt,
                command: `${process.execPath} --user-data-dir=${home}`} : null;
            const id         = 'a'.repeat(64), directory = path.join(fs.realpathSync(fixture.root), id);
            const generation = {id, directory, payloadDigest: 'b'.repeat(64),
                runtimeRoot: `${directory}/host.runtime/organism`, executable: `${directory}/host.runtime/node`};
            const agent = FleetLifecycleService.registry.getDefinition('seat');
            agent.mcpServers = {'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false};
            const plan = createManagedAgentWorkspacePlan({agent: {id: agent.id, harnessType: agent.harnessType}, mcpMatrix: agent.mcpServers}).mcpServers.map(row => ({...row,
                sourceRoot: generation.runtimeRoot, command: generation.executable,
                args      : [path.join(generation.runtimeRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', generation.runtimeRoot] : [])]}));
            const grant   = mintLaunchGrant(), issuer = 'http://127.0.0.1:47123';
            const profile = writeAntigravityProfile({home, workspace, identity: agent.githubUsername, issuer, rows: {
                'neo-mjs-neural-link': {command: generation.executable, args: [path.join(generation.runtimeRoot, 'ai/mcp/client/fleetMcpLauncher.mjs'), '--server', 'neural-link'],
                    env: {NEO_AGENT_IDENTITY: agent.githubUsername, NEO_FLEET_LAUNCH_ISSUER: issuer, NEO_FLEET_LAUNCH_GRANT: grant.capability}}
            }});
            FleetLifecycleService.installedRuntime = {generation};
            FleetLifecycleService.residentMcpEnvSource = () => ({NEO_PLANE_ID: 'fixture-plane', NEO_PLANE_DATA_ROOT: path.join(fixture.root, 'plane'), NEO_NL_PORT: '19001'});
            const captured = FleetLifecycleService.captureResidentMcpInputs(agent);
            FleetLifecycleService.launchAdmission.journal = {};
            FleetLifecycleService.launchAdmission.persistAdmission = () => { fixture.events.push('persist') };
            try {
                const started = startWithRuntimeReferences('seat', {
                    cwd                   : workspace, startSignal: signal, runtimeGeneration: generation, runtimePlan: plan,
                    resolvedResidentMcpEnv: captured.environment,
                    launchAdmission       : {...ADMISSION, plan, profile, residentInputs: captured.owners},
                    bindAntigravityProject: async () => {
                        fixture.events.push('bind');
                        const record = FleetLifecycleService.processes.get('seat');
                        expect(record.runtimeStart.runtime).toEqual(generation);
                        expect(record.runtimeStart.profile).toEqual(profile);
                        expect(record.runtimeStart.admissionGeneration).toBe(ADMISSION.generation);
                        expect(fixture.calls.activate).toEqual([]);
                        expect(fixture.table.admissionState).toBe('reserved');
                        if (edited) {
                            const file    = path.join(home, '.neo-fleet-mcp/neural-link.sh');
                            const changed = fs.readFileSync(file, 'utf8') + '# changed during project binding\n';
                            fs.writeFileSync(file, changed);
                            fs.writeFileSync(path.join(home, '.neo-fleet-antigravity-neural-link.json'),
                                JSON.stringify({version: 1, artifact: 'neural-link.sh', sha256: createHash('sha256').update(changed).digest('hex')}));
                        }
                    }
                });
                if (edited) {
                    await expect(started).rejects.toThrow(/project binding failed/);
                    expect(fixture.calls.activate).toEqual([]);
                    expect(fixture.table.admissionState).toBe('revoked');
                } else {
                    const result = await started;
                    expect(fixture.events).toEqual(['persist', 'bind', 'activate']);
                    expect(result.runtimeGeneration).toEqual({...generation, pin: 'held'});
                    expect(fixture.calls.activate[0].residentInputs).toBe(captured.owners);
                }
            } finally {
                FleetLifecycleService.finishStart('seat', signal);
                await FleetLifecycleService.stop('seat');
                fs.rmSync(fixture.root, {recursive: true, force: true});
            }
        });
    }

    test('a failed binding revokes before stopping and does not expose callback error text', async () => {
        const fixture = installAntigravitySeat(), signal = FleetLifecycleService.beginStart('seat');
        let failure;

        try {
            try {
                await FleetLifecycleService.start('seat', {
                    startSignal:signal,
                    launchAdmission:ADMISSION,
                    bindAntigravityProject:async () => {
                        fixture.events.push('bind');
                        throw new Error('private endpoint and credential diagnostic')
                    }
                });
            } catch (error) {
                failure = error
            }

            expect(failure?.message).toMatch(/Antigravity project binding failed/);
            expect(failure?.message).not.toContain('private endpoint');
            expect(failure?.cause?.message).toBe('private endpoint and credential diagnostic');
            expect(fixture.events.slice(0, 3)).toEqual(['bind', 'revoke start-failed', 'signal SIGTERM']);
            expect(fixture.calls.activate).toEqual([]);
            expect(fs.existsSync(path.join(fixture.home, '.neo-fleet-seat-lease.json'))).toBe(false)
        } finally {
            FleetLifecycleService.finishStart('seat', signal);
            await FleetLifecycleService.stop('seat');
            fs.rmSync(fixture.root, {recursive:true, force:true})
        }
    });

    test('binding cleanup failure still cannot activate the reserved generation', async () => {
        const fixture      = installAntigravitySeat(), signal = FleetLifecycleService.beginStart('seat'),
              ordinaryStop = FleetLifecycleService.stop;

        FleetLifecycleService.stop = async id => {
            fixture.events.push('stop unresolved');
            return {success:false, id, state:'running', cleanupUnresolved:true}
        };

        try {
            await expect(FleetLifecycleService.start('seat', {
                startSignal:signal,
                launchAdmission:ADMISSION,
                bindAntigravityProject:async () => { throw new Error('binding refused') }
            })).rejects.toThrow(/cleanup .* unresolved/);
            expect(fixture.events).toEqual(['revoke start-failed', 'stop unresolved']);
            expect(fixture.calls.activate).toEqual([])
        } finally {
            FleetLifecycleService.stop = ordinaryStop;
            FleetLifecycleService.finishStart('seat', signal);
            await FleetLifecycleService.stop('seat');
            fs.rmSync(fixture.root, {recursive:true, force:true})
        }
    });

    test('Stop during Antigravity binding revokes before ordinary cleanup and never activates', async () => {
        const
            fixture = installAntigravitySeat(),
            signal  = FleetLifecycleService.beginStart('seat'),
            entered = Promise.withResolvers(),
            gate    = Promise.withResolvers();
        let start;

        try {
            start = FleetLifecycleService.start('seat', {
                startSignal:signal,
                launchAdmission:ADMISSION,
                bindAntigravityProject: async descriptor => {
                    fixture.events.push('bind');
                    expect(Object.isFrozen(descriptor)).toBe(true);
                    entered.resolve();
                    await gate.promise
                }
            });
            await entered.promise;

            const stopped = await FleetLifecycleService.stop('seat');
            expect(stopped.success).toBe(true);
            expect(fixture.events.slice(0, 3)).toEqual(['bind', 'revoke stop-requested', 'signal SIGTERM']);

            gate.resolve();
            expect(await start).toMatchObject({id:'seat', state:'stopped', canceled:true, pid:null});
            expect(fixture.calls.activate).toEqual([]);
        } finally {
            gate.resolve();
            FleetLifecycleService.finishStart('seat', signal);
            await FleetLifecycleService.stop('seat');
            fs.rmSync(fixture.root, {recursive:true, force:true})
        }
    });

    test('a refused binding logs the seat, the refusal code and the generation; a Stop during binding logs nothing', async () => {
        const
            warnings = [],
            origWarn = console.warn,
            pinned   = {family:'antigravity', generationId:'b'.repeat(64), shortVersion:'2.33.0', buildVersion:'2.33.0'};

        console.warn = msg => warnings.push(msg);

        try {
            const fixture = installAntigravitySeat(), signal = FleetLifecycleService.beginStart('seat');

            try {
                await expect(FleetLifecycleService.start('seat', {
                    startSignal           : signal,
                    launchAdmission       : ADMISSION,
                    remoteMcpCapability   : {harnessType:'antigravity', binaryPath:process.execPath, launchBinaryPath:process.execPath, harnessGeneration:pinned},
                    bindAntigravityProject: async () => { throw Object.assign(new Error('Antigravity project binding refused (route-mismatch).'), {code:'route-mismatch'}) }
                })).rejects.toMatchObject({code:'ANTIGRAVITY_BINDING_FAILED'});

                expect(warnings).toEqual([`[FleetLifecycleService] seat 'seat' Antigravity binding refused (route-mismatch) on generation 2.33.0 (${'b'.repeat(12)}); the seat was stopped.`])
            } finally {
                FleetLifecycleService.finishStart('seat', signal);
                await FleetLifecycleService.stop('seat');
                fs.rmSync(fixture.root, {recursive:true, force:true})
            }

            warnings.length = 0;

            const
                fixture2 = installAntigravitySeat(),
                signal2  = FleetLifecycleService.beginStart('seat'),
                entered  = Promise.withResolvers(),
                gate     = Promise.withResolvers();

            try {
                const start = FleetLifecycleService.start('seat', {
                    startSignal           : signal2,
                    launchAdmission       : ADMISSION,
                    bindAntigravityProject: async () => { entered.resolve(); await gate.promise }
                });
                await entered.promise;
                await FleetLifecycleService.stop('seat');
                gate.resolve();

                expect(await start).toMatchObject({canceled:true});
                expect(warnings).toEqual([])
            } finally {
                gate.resolve();
                FleetLifecycleService.finishStart('seat', signal2);
                await FleetLifecycleService.stop('seat');
                fs.rmSync(fixture2.root, {recursive:true, force:true})
            }
        } finally {
            console.warn = origWarn
        }
    });

    test('a bound Start proves its generation; only the binding\'s own refusal carries what a retry needs', async () => {
        const
            pinned     = {family:'antigravity', generationId:'b'.repeat(64), shortVersion:'2.33.0', buildVersion:'2.33.0'},
            capability = {harnessType:'antigravity', binaryPath:process.execPath, launchBinaryPath:process.execPath, harnessGeneration:pinned},
            proofs     = [],
            origWarn   = console.warn;

        console.warn = () => {};

        const run = async bindAntigravityProject => {
            const fixture = installAntigravitySeat(), signal = FleetLifecycleService.beginStart('seat');

            FleetLifecycleService.harnessGenerationStore = {markProven: async options => { proofs.push(options); return {proven: true} }};

            try {
                return await FleetLifecycleService.start('seat', {startSignal:signal, launchAdmission:ADMISSION, remoteMcpCapability:capability, bindAntigravityProject})
                    .catch(error => error)
            } finally {
                FleetLifecycleService.finishStart('seat', signal);
                await FleetLifecycleService.stop('seat');
                fs.rmSync(fixture.root, {recursive:true, force:true})
            }
        };

        try {
            const
                refused  = await run(async () => { throw new AntigravityProjectBindingRefusal('route-mismatch') }),
                imitated = await run(async () => { throw Object.assign(new Error('a mismatched descriptor'), {code:'route-mismatch'}) });

            expect(refused).toMatchObject({code:'ANTIGRAVITY_BINDING_FAILED', harnessBindingRefusal:{family:'antigravity', generationId:'b'.repeat(64), code:'route-mismatch'}});
            expect(imitated.code).toBe('ANTIGRAVITY_BINDING_FAILED');
            expect(imitated.harnessBindingRefusal, 'a failure that is not the binder\'s refusal counts against no build').toBeUndefined();
            expect(proofs, 'a refused Start proves nothing').toEqual([]);

            expect(await run(async () => {})).toMatchObject({id:'seat', state:'running'});
            expect(proofs).toEqual([{root:FleetLifecycleService.getHarnessGenerationRoot(), family:'antigravity', id:'b'.repeat(64)}])
        } finally {
            console.warn = origWarn
        }
    });

    test('a reused process birth after Antigravity binding revokes admission without signaling the new process', async () => {
        const
            fixture = installAntigravitySeat(),
            signal  = FleetLifecycleService.beginStart('seat'),
            entered = Promise.withResolvers(),
            gate    = Promise.withResolvers();

        try {
            const start = FleetLifecycleService.start('seat', {
                startSignal:signal,
                launchAdmission:ADMISSION,
                bindAntigravityProject: async () => { entered.resolve(); await gate.promise }
            });
            await entered.promise;
            const originalChild = FleetLifecycleService.processes.get('seat').child;
            fixture.table.startedAt = 'Thu Oct  1 10:00:00 2026';
            gate.resolve();

            await expect(start).rejects.toThrow(/Antigravity project binding failed/);
            expect(fixture.events).toEqual(['revoke process-exited']);
            expect(originalChild.signals).toEqual([]);
            expect(fixture.calls.activate).toEqual([]);
            expect(fs.existsSync(path.join(fixture.home, '.neo-fleet-seat-lease.json'))).toBe(false)
        } finally {
            gate.resolve();
            FleetLifecycleService.finishStart('seat', signal);
            await FleetLifecycleService.stop('seat');
            fs.rmSync(fixture.root, {recursive:true, force:true})
        }
    });

    test('an unidentifiable Antigravity PID is held and never signaled', async () => {
        const
            fixture = installAntigravitySeat(),
            signal  = FleetLifecycleService.beginStart('seat'),
            entered = Promise.withResolvers(),
            gate    = Promise.withResolvers();
        let record;

        try {
            const start = FleetLifecycleService.start('seat', {
                startSignal:signal,
                launchAdmission:ADMISSION,
                bindAntigravityProject:async () => { entered.resolve(); await gate.promise }
            });
            await entered.promise;
            record = FleetLifecycleService.processes.get('seat');
            FleetLifecycleService.processInspectFn = () => null;
            gate.resolve();

            await expect(start).rejects.toMatchObject({code:'ANTIGRAVITY_BINDING_FAILED'});
            expect(fixture.events).toEqual(['revoke start-failed']);
            expect(record.child.signals).toEqual([]);
            expect(record).toMatchObject({state:'failed', ownershipUnresolved:true});
            expect(FleetLifecycleService.processes.get('seat')).toBe(record);
            expect(() => FleetLifecycleService.start('seat')).toThrow(/cannot be identified/);
            expect(fixture.calls.activate).toEqual([]);
            fixture.table.alive = false;
            FleetLifecycleService.refreshAdoptedSeat(record);
            await record.finalizePromise;
            expect(record.ownershipUnresolved).toBe(false);
            expect(record.state).toBe('stopped');
            expect(record.child).toBeNull()
        } finally {
            gate.resolve();
            FleetLifecycleService.finishStart('seat', signal);
            if (record) {
                fixture.table.alive = false;
                await FleetLifecycleService.finalizeExitedProcess(record, {code:null, signal:null})
            }
            fs.rmSync(fixture.root, {recursive:true, force:true})
        }
    });

    test('a replaced lifecycle record never makes failure cleanup stop the newer record', async () => {
        const
            fixture = installAntigravitySeat(),
            signal  = FleetLifecycleService.beginStart('seat'),
            entered = Promise.withResolvers(),
            gate    = Promise.withResolvers();
        let originalRecord;
        const replacement = {id:'seat', state:'running', pid:99999, child:{signals:[]}};

        try {
            const start = FleetLifecycleService.start('seat', {
                startSignal:signal,
                launchAdmission:ADMISSION,
                bindAntigravityProject:async () => { entered.resolve(); await gate.promise }
            });
            await entered.promise;
            originalRecord = FleetLifecycleService.processes.get('seat');
            FleetLifecycleService.processes.set('seat', replacement);
            gate.resolve();

            await expect(start).rejects.toMatchObject({code:'ANTIGRAVITY_BINDING_FAILED'});
            expect(fixture.events).toEqual(['revoke start-failed']);
            expect(replacement.state).toBe('running');
            expect(originalRecord.child.signals).toEqual([]);
            expect(fixture.calls.activate).toEqual([])
        } finally {
            gate.resolve();
            if (originalRecord) FleetLifecycleService.processes.set('seat', originalRecord);
            FleetLifecycleService.finishStart('seat', signal);
            await FleetLifecycleService.stop('seat');
            fs.rmSync(fixture.root, {recursive:true, force:true})
        }
    });

    test('the seat-home queue cancels only its own non-Desktop Start before preparation or wake arming', async () => {
        const
            root      = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-queued-start-')),
            ids       = ['seat-a', 'seat-b'],
            repoPaths = Object.fromEntries(ids.map(id => [id, path.join(root, id, 'neomjs-neo')])),
            agents    = Object.fromEntries(ids.map(id => [id, {
                id,
                githubUsername: id,
                harnessType   : 'codex',
                launchOwner   : 'fleet',
                metadata      : {repo: {cloneUrl: `https://github.com/neomjs/${id}.git`, repoSlug: `neomjs/${id}`}},
                seatHome      : path.join(root, id)
            }])),
            spawn        = install({agents}),
            previous     = {
                lifecycleService    : FleetManager.lifecycleService,
                managedRoot         : FleetManager.managedRoot,
                provisionAndStartFn : FleetManager.provisionAndStartFn,
                wakeArmFn           : FleetManager.wakeArmFn,
                presenceStateOptions: FleetManager.presenceStateOptions,
                planeBase           : FleetManager.planeBase
            },
            barriers     = Object.fromEntries(ids.map(id => [id, {entered: Promise.withResolvers(), release: Promise.withResolvers()}])),
            holds        = [],
            starts       = [],
            repoCalls    = [],
            wakeCalls    = [];

        Object.assign(FleetLifecycleService, {
            instanceRoot                   : root,
            harnessBinaryPaths             : {codex: process.execPath},
            assertRemoteMcpCapability      : async () => ({harnessType: 'codex', binaryPath: process.execPath, launchBinaryPath: process.execPath}),
            inspectPreparedRemoteMcpAdapter: async () => ({harnessType: 'codex', inspected: true})
        });
        Object.assign(FleetManager, {
            lifecycleService    : FleetLifecycleService,
            managedRoot         : root,
            presenceStateOptions: null,
            planeBase           : 'https://plane.example.test',
            provisionAndStartFn : options => startAgentProvisioned({
                ...options,
                tenantService: {
                    resolveSeatPlaneCredential: () => ({credential: 'seat-plane-token', plane: {id: 'plane', dataRoot: '/plane'}}),
                    probeSeatPlaneCredential  : async () => ({ok: true})
                },
                ensureRepo: async ({agentId}) => {
                    repoCalls.push(agentId);
                    return {repoPath: repoPaths[agentId]}
                },
                prepareWorkspace: async ({agent, targetRepoRoot, agentosRuntimeRoot}) => ({
                    agentosRuntimeRoot: path.resolve(agentosRuntimeRoot),
                    targetRepoRoot,
                    instanceHome      : path.join(root, agent.id, 'harness', agent.harnessType),
                    mcpMatrix         : {},
                    mcpPlan           : []
                }),
                readModelCatalog   : async () => null,
                resolveGitIdentity : async ({agent}) => ({state: 'derived', source: 'test', name: agent.id, email: `${agent.id}@example.test`}),
                convergeGitIdentity: async () => ({state: 'converged', scope: 'local', action: 'kept'}),
                importMemory       : async () => ({state: 'none'}),
                proveForgeAccount  : async () => ({ok: true})
            }),
            wakeArmFn: async ({agent}) => { wakeCalls.push(agent.id); return null }
        });

        FleetManager.seatHomeHolds.clear();

        try {
            for (const id of ids) {
                holds.push(FleetManager.withSeatHome(id, async () => {
                    barriers[id].entered.resolve();
                    await barriers[id].release.promise
                }))
            }
            await Promise.all(ids.map(id => barriers[id].entered.promise));

            starts.push(...ids.map(id => FleetManager.startAgent(id)));

            const stop = await FleetManager.stopAgent('seat-a');

            expect(stop).toMatchObject({success: true, id: 'seat-a', state: 'stopped', canceledStarts: 1});

            ids.forEach(id => barriers[id].release.resolve());
            const [canceled, unaffected] = await Promise.all(starts);
            await Promise.all(holds);

            expect(canceled).toMatchObject({id: 'seat-a', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'});
            expect(unaffected).toMatchObject({id: 'seat-b', state: 'running'});
            expect(repoCalls, 'the canceled queued attempt never begins checkout preparation').toEqual(['seat-b']);
            expect(spawn.calls).toHaveLength(1);
            expect(spawn.calls[0].opts.cwd).toBe(repoPaths['seat-b']);
            expect(wakeCalls, 'only the unaffected launch reaches wake arming').toEqual(['seat-b']);
        } finally {
            delete FleetLifecycleService.assertRemoteMcpCapability;
            delete FleetLifecycleService.inspectPreparedRemoteMcpAdapter;
            ids.forEach(id => barriers[id].release.resolve());
            await Promise.all(holds);
            await Promise.allSettled(starts);
            for (const id of ids) await FleetLifecycleService.stop(id);
            FleetManager.seatHomeHolds.clear();
            Object.assign(FleetManager, previous);
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('cancellation at the final spawn boundary leaves no child or process record', async () => {
        const spawn    = install({agents: {seat: agentDef('seat')}}),
              signal   = FleetLifecycleService.beginStart('seat'),
              original = FleetLifecycleService.getSpawnFn;
        let stopped;

        FleetLifecycleService.getSpawnFn = () => {
            stopped = FleetLifecycleService.stop('seat');
            return spawn
        };

        try {
            expect(FleetLifecycleService.start('seat', {startSignal: signal})).toMatchObject({canceled: true, pid: null});
            await stopped;
            expect(spawn.calls).toEqual([]);
            expect(FleetLifecycleService.processes.has('seat')).toBe(false);
        } finally {
            FleetLifecycleService.getSpawnFn = original;
            FleetLifecycleService.finishStart('seat', signal)
        }
    });

    test('a canceled spawn cleanup cannot revoke the fresh Start that follows it', async () => {
        const
            spawn       = install({agents: {seat: agentDef('seat')}}),
            revocations = [],
            admission   = {
                continuityPhase: 'ready',
                generation     : 'generation-a',
                holds          : () => false,
                revoke(id, reason, {generation = null} = {}) {
                    revocations.push({id, reason, ...(generation ? {generation} : {})});
                    if (!generation || generation === this.generation) this.generation = null;
                    return true
                }
            },
            firstSignal = FleetLifecycleService.beginStart('seat');
        let freshSignal = null,
            stopRequest = null,
            reentered   = false;

        FleetLifecycleService.launchAdmission = admission;
        FleetLifecycleService.spawnFn = (command, args, options) => {
            const child = spawn(command, args, options);

            if (!reentered) {
                reentered   = true;
                stopRequest = FleetLifecycleService.stop('seat');
                freshSignal = FleetLifecycleService.beginStart('seat');
                admission.generation = 'generation-b';
            }

            return child
        };

        try {
            const canceled = FleetLifecycleService.start('seat', {startSignal: firstSignal});

            expect(canceled).toMatchObject({id: 'seat', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'});
            await stopRequest;
            await new Promise(resolve => setImmediate(resolve));

            expect(firstSignal.aborted).toBe(true);
            expect(freshSignal.aborted, 'old-attempt cleanup must not cancel a later Start').toBe(false);
            expect(admission.generation, 'old-attempt cleanup must not revoke a newer generation').toBe('generation-b');
            expect(revocations).toEqual([{id: 'seat', reason: 'stop-requested'}]);

            const later = FleetLifecycleService.start('seat', {startSignal: freshSignal});

            expect(later).toMatchObject({id: 'seat', state: 'running'});
            expect(spawn.calls).toHaveLength(2)
        } finally {
            FleetLifecycleService.finishStart('seat', firstSignal);
            freshSignal && FleetLifecycleService.finishStart('seat', freshSignal);
            await FleetLifecycleService.stop('seat');
            FleetLifecycleService.launchAdmission = null
        }
    });

    test('a Start activates its reserved generation once the seat runs and is leased: its credentials by their owners, the rest as injected, and a proof of the process', () => {
        const
            {calls, events, table} = installDesktopSeat(),
            pat                    = {credential: 'seat-pat'},
            plane                  = {credential: 'plane-bearer'};

        FleetLifecycleService.start('seat', {cwd: CHECKOUT, resolvedMcpCredential: 'plane_fixture_only', launchAdmission: {...ADMISSION, owners: {pat, plane}}});

        const [activation] = calls.activate;

        expect(events).toEqual(['activate']);
        expect(activation).toMatchObject({generation: 'generation-1', agentId: 'seat', plan: ADMISSION.plan});
        expect(activation.owners).toEqual({GH_TOKEN: pat, NEO_MCP_REMOTE_TOKEN: plane});
        expect(activation.env).toMatchObject({NEO_FLEET_BRIDGE_TOKEN: 'bridge_seat_token', NEO_AGENT_IDENTITY: 'neo-opus-ada'});
        expect(activation.env, 'a seat credential reaches a child only through its owner').not.toHaveProperty('GH_TOKEN');
        expect(activation.env).not.toHaveProperty('NEO_MCP_REMOTE_TOKEN');
        expect(activation.probe()).toBe('live');

        table.startedAt = 'Thu Oct  1 09:30:00 2026';
        expect(activation.probe(), 'a reused pid is not the seat').toBe('gone');

        table.alive = false;
        expect(activation.probe()).toBe('gone')
    });

    test('a credential Start named no owner for is held by nobody: never taken from what the seat was given', () => {
        const {calls} = installDesktopSeat();

        FleetLifecycleService.start('seat', {cwd: CHECKOUT, launchAdmission: ADMISSION});

        const [activation] = calls.activate;

        expect(activation.owners).toEqual({});
        expect(activation.env).not.toHaveProperty('GH_TOKEN');
        expect(activation.env).toHaveProperty('NEO_FLEET_BRIDGE_TOKEN')
    });

    test('launchAdmissionOwners binds the Bridge-token owner to getRegistry() when the registry test seam is null (#1140)', () => {
        install();
        const
            authority = {version: 1, source: 'registry-file', registryRoot: fs.realpathSync(DESKTOP_ROOT), publicKeySha256: 'e'.repeat(64)},
            agent     = {id: 'seat', githubUsername: 'neo-opus-ada', harnessType: 'antigravity'},
            registry  = {
                ...FleetLifecycleService.registry,
                getDefinition            : id => id === 'seat' ? agent : null,
                getBridgeSigningAuthority: () => authority,
                renewBridgeToken         : () => ({token: 'fresh-start-bridge-token'})
            },
            getRegistry = FleetLifecycleService.getRegistry;

        FleetLifecycleService.registry    = null;
        FleetLifecycleService.getRegistry = () => registry;

        try {
            const slots = FleetLifecycleService.launchAdmissionOwners({
                agent,
                record         : {runtimeGeneration: {id: 'a'.repeat(64)}, bridgeAuthority: authority},
                launchAdmission: {plan: [{key: 'neural-link', enabled: true}]}
            });

            expect(slots[FleetLifecycleService.bridgeTokenEnvVar].resolve()).toBe('fresh-start-bridge-token')
        } finally {
            FleetLifecycleService.getRegistry = getRegistry
        }
    });

    test('a seat that cannot be leased revokes its generation before it is stopped, and never activates it', () => {
        const {calls, events} = installDesktopSeat();

        FleetLifecycleService.processInspectFn = () => null;

        expect(() => FleetLifecycleService.start('seat', {cwd: CHECKOUT, launchAdmission: ADMISSION})).toThrow('could not be leased');
        expect(events[0]).toBe('revoke lease-failed');
        expect(calls.revoke[0]).toEqual({id: 'seat', reason: 'lease-failed', generation: 'generation-1'});
        expect(calls.activate).toEqual([])
    });

    test('Stop revokes before it signals; the exit that follows only confirms it', async () => {
        const {events} = installDesktopSeat();

        FleetLifecycleService.start('seat', {cwd: CHECKOUT, launchAdmission: ADMISSION});

        const child = FleetLifecycleService.processes.get('seat').child;

        child.kill = signal => {
            events.push(`signal ${signal}`);
            queueMicrotask(() => child.emit('exit', null, signal));
            return true
        };

        await FleetLifecycleService.stop('seat');

        expect(events).toEqual(['activate', 'revoke stop-requested', 'signal SIGTERM', 'revoke process-exited'])
    });

    test('the seat\'s exit, or an error its process emits after the spawn, ends its own generation and only that one', async () => {
        for (const event of ['exit', 'error']) {
            const {calls} = installDesktopSeat();

            FleetLifecycleService.start('seat', {cwd: CHECKOUT, launchAdmission: ADMISSION});
            FleetLifecycleService.processes.get('seat').child.emit(event, ...(event === 'exit' ? [0, null] : [new Error('spawn EACCES')]));

            expect(calls.revoke, event).toEqual([{id: 'seat', reason: 'process-exited', generation: 'generation-1'}])
        }
    });

    test('a running Desktop seat this Fleet holds no generation for reads stale; a stopped one and other families read nothing', () => {
        installDesktopSeat();
        FleetLifecycleService.launchAdmission = null;   // the real issuer, holding nothing for this seat
        McpLaunchAdmissionService.generations.clear();
        FleetLifecycleService.start('seat', {cwd: CHECKOUT});

        expect(FleetLifecycleService.status('seat').launchAdmission).toMatchObject({state: 'stale', reason: 'issuer-replaced'});

        install({agents: {cli: agentDef('cli')}});
        FleetLifecycleService.start('cli');

        expect([FleetLifecycleService.status('cli').launchAdmission, FleetLifecycleService.status('never-started').launchAdmission]).toEqual([null, null])
    });

    test('a Desktop profile is in use only when the seat\'s own binary runs it; an unreadable process table is unknown', () => {
        const {home} = installDesktopSeat(), agent = FleetLifecycleService.registry.getDefinition('seat');

        for (const [lines, expected] of [
            [[`${process.execPath} --user-data-dir=${home}`], true],
            [[`/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=gpu-process --user-data-dir=${home}`], false],
            [[`${process.execPath} --user-data-dir=${home}-other`], false],
            [[`/usr/bin/vi ${process.execPath} --user-data-dir=${home}`], false],
            [null, null]
        ]) {
            FleetLifecycleService.processListFn = () => lines;

            expect(FleetLifecycleService.desktopProfileInUse(agent), JSON.stringify(lines)).toBe(expected)
        }
    });
});
