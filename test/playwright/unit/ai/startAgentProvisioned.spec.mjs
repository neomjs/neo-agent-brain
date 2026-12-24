import {test, expect}                              from '@playwright/test';
import fs                                          from 'node:fs/promises';
import os                                          from 'node:os';
import path                                        from 'node:path';
import {importSeatMemory}                          from '../../../../ai/services/fleet/seatMemoryImport.mjs';
import {CREDENTIAL_FAMILIES}                       from '../../../../ai/services/fleet/redactCredentials.mjs';
import {LAUNCHABLE_HARNESS_TYPES, deriveCodexHome} from '../../../../ai/services/fleet/deriveHarnessLaunchSpec.mjs';
import {deriveAgentInstanceHome}                   from '../../../../ai/services/fleet/deriveAgentInstanceHome.mjs';
import {readCodexModelCatalog}                     from '../../../../ai/services/fleet/codexModelCatalog.mjs';
import {createManagedAgentWorkspacePlan}           from '../../../../ai/services/fleet/managedAgentWorkspacePlan.mjs';
import {startAgentProvisioned as startProvisioned} from '../../../../ai/services/fleet/startAgentProvisioned.mjs';
import {readRuntimeGeneration}                     from '../../../../ai/services/fleet/runtimeGeneration.mjs';
import {sealRuntimeGeneration, removeSealed}       from './services/fleet/fixtures/sealedRuntimeGeneration.mjs';
import {resolveSeatGitIdentity}                    from '../../../../ai/services/fleet/seatGitIdentity.mjs';
import {supportsTenantMcpTarget}                   from '../../../../src/fleet/contract/harnessTypes.mjs';
import {holdRuntimeGenerationReferences, RUNTIME_REFERENCE_START_WAIT_MS,
        waitForRuntimeGenerationReferences}                                   from '../../../../ai/services/fleet/runtimeGenerationLease.mjs';

const runtimeRoots = new Set();
/** @summary Supplies real disposable lease custody while runtime execution itself remains stubbed. */
async function runtimeFixture() {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'provisioned-runtime-')));
    runtimeRoots.add(root);
    const directory = path.join(root, 'generation');
    return {directory, runtimeRoot: path.join(directory, 'organism'), executable: path.join(directory, 'host')};
}
test.afterEach(async () => {
    for (const root of runtimeRoots) await fs.rm(root, {recursive: true, force: true});
    runtimeRoots.clear();
});

/** The Git identity a fixture seat resolves to unless a case says otherwise. */
const SEAT_GIT_IDENTITY           = {state: 'derived', source: 'verified-primary', name: 'Seat Agent', email: 'seat@example.test'};
const ANTIGRAVITY_RUNTIME_FIXTURE = Object.freeze({
    platform     : 'darwin', architecture: 'arm64', bundleId: 'com.google.antigravity',
    shortVersion : '2.24.1', buildVersion: '2.24.1',
    appAsarSha256: 'a'.repeat(64), languageServerSha256: 'b'.repeat(64)
});

const
    DEFAULT_PLANE_BASE   = 'https://plane.example.test',
    DEFAULT_SERVED_PLANE = Object.freeze({id: 'fixture-plane', dataRoot: '/plane'});

function makeDefaultTenantService() {
    return {
        getDataDir                : () => os.tmpdir(),
        resolveSeatPlaneCredential: () => ({credential: 'seat-plane-token', plane: DEFAULT_SERVED_PLANE}),
        probeSeatPlaneCredential  : async () => ({ok: true})
    }
}

/**
 * Every repo-bearing start resolves and converges the seat's Git identity and installs its checkouts' dependencies.
 * Cases about anything else get a resolved identity, converged checkouts and installed dependencies, so no case reads
 * a forge, runs git or runs npm. Unrelated repo-bearing curated starts that do not pass `planeBase` or `mcpTarget`
 * also receive a default served plane fixture.
 */
function startAgentProvisioned(options) {
    const
        registry          = options.lifecycleService?.getRegistry?.(),
        agent             = options.agentId && registry ? (registry.getDefinition?.(options.agentId) ?? registry.getAgent?.(options.agentId)) : null,
        needsDefaultPlane = !Object.hasOwn(options, 'planeBase') && Boolean(agent?.metadata?.repo) && !agent?.mcpTarget && !agent?.metadata?.launch;

    return startProvisioned({
        resolveGitIdentity   : async () => SEAT_GIT_IDENTITY,
        convergeGitIdentity  : async () => ({state: 'converged', scope: 'local', action: 'kept'}),
        fastForwardRepo      : async () => null,
        installDependencies  : async ({checkouts}) => checkouts.map(({repoSlug}) => ({repoSlug, state: 'present'})),
        importMemory         : async () => ({state: 'none'}),
        excludeWorkspaceFiles: ({targetRepoRoot}) => ({repoRoot: targetRepoRoot, paths: [], verified: true}),
        ...(needsDefaultPlane ? {
            planeBase    : DEFAULT_PLANE_BASE,
            tenantService: options.tenantService ?? makeDefaultTenantService()
        } : {}),
        ...options
    })
}

// Pure composer — imported directly with injected stubs (no fs / git / Neo runtime), so the suite has
// no host-runtime side effects and each case is fully isolated. Mirrors deriveAgentRepoPath.spec /
// ensureAgentRepo.spec. The `ensureRepo` + `cloneRepo` seams stand in for the real provisioning chain;
// the `lifecycleService` stub records every `start` call so the cwd-threading contract is assertable.

/** Every agent holds a GitHub PAT; a known agent resolves this one unless `credentials` names another. */
const FIXTURE_PAT = 'ghp_fixture_only';

/**
 * A recording FleetLifecycleService stub: tracks start/capability/credential calls, and for a Claude Desktop seat
 * the profile probe and the launch admission it reserves and revokes.
 */
function makeLifecycle({
    agents = {},
    definitions = agents,
    credentials = {},
    running = {},
    events,
    capabilityError = null,
    inspectionError = null,
    profileInUse = false,
    antigravityContext = null,
    startHandler = null
} = {}) {
    const calls     = {antigravityContext: [], capability: [], credential: [], gitIdentity: [], inspection: [], mark: [], pendingDependencies: [], profile: [], repoOutcomes: [], reserve: [], revoke: [], signals: [], start: [], status: []};
    const admission = {
        revocationMark: id => {
            events?.push('mark');
            calls.mark.push(id);

            return 5
        },
        reserve: async ({agent, registry, since}) => {
            events?.push('reserve');
            calls.reserve.push({id: agent.id, registry, since});

            return {generation: `generation-${agent.id}`, issuer: 'http://127.0.0.1:47123', identity: agent.githubUsername, grants: {'memory-core': 'grant-mc'}}
        },
        revoke: (id, reason, options) => { calls.revoke.push({id, reason, ...options}); return true }
    };
    return {
        calls,
        beginStart: () => {
            const signal = new AbortController().signal;
            calls.signals.push(signal);
            return signal
        },
        finishStart() {},
        canceledStart      : id => ({id, state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'}),
        credentialEnvVar   : 'GH_TOKEN',
        desktopProfileInUse: agent => { calls.profile.push(agent.id); return profileInUse },
        getLaunchAdmission : () => admission,
        isRunning          : id => !!running[id],
        status             : id => { calls.status.push(id); return {id, running: !!running[id], state: running[id] ? 'running' : 'stopped'}; },
        getRegistry        : () => ({
            getDataDir       : () => os.tmpdir(),
            getAgent         : id => agents[id] || null,
            getDefinition    : id => definitions[id] || null,
            resolveCredential: id => {
                events?.push('credential');
                calls.credential.push(id);

                // `credentials: {id: null}` models an agent stored without a PAT
                return Object.hasOwn(credentials, id) ? credentials[id] : (definitions[id] ? FIXTURE_PAT : null)
            }
        }),
        resolveAntigravityStartContext: async agent => {
            events?.push('antigravity-context');
            calls.antigravityContext.push(agent.id);
            return antigravityContext ?? {
                capability: {
                    harnessType     : 'antigravity',
                    binaryPath      : '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
                    launchBinaryPath: '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
                    nativeRuntime   : {available: true, binaryPath: '/Applications/Antigravity.app/Contents/MacOS/Antigravity', fingerprints: ANTIGRAVITY_RUNTIME_FIXTURE}
                },
                processEnvironment: {HOME: '/instances/seat', PATH: '/usr/bin'},
                registryDirectory : '/native/config/projects'
            }
        },
        getInstanceRoot         : () => '/instances',
        resolveHarnessGeneration: async () => null,
        // the default catalog read answers without a harness: no seat home here has a Codex login, and no CLI is there
        authRequiredForHome      : () => true,
        getHarnessBinaryPath     : harnessType => `/nonexistent/${harnessType}`,
        assertRemoteMcpCapability: async (agent, options) => {
            events?.push('capability');
            calls.capability.push({agent, options});

            if (capabilityError) throw capabilityError;

            return {
                harnessType     : agent.harnessType,
                binaryPath      : '/bin/harness',
                launchBinaryPath: '/bin/harness'
            }
        },
        inspectPreparedRemoteMcpAdapter: async args => {
            events?.push('inspect');
            calls.inspection.push(args);

            if (inspectionError) throw inspectionError;

            return {harnessType: args.agent.harnessType, inspected: true}
        },
        resolveResidentMcpEnvironment: () => ({}),
        captureResidentMcpInputs(agent, options) { return {environment: this.resolveResidentMcpEnvironment(agent, options), owners: {}}; },
        setRepoOutcomes       : (id, repos, launch) => { calls.repoOutcomes.push({id, repos, launch}); return true },
        setPendingDependencies: (id, signal, rows) => { calls.pendingDependencies.push({id, signal, rows}); return true },
        setGitIdentity        : (id, gitIdentity) => { calls.gitIdentity.push({id, gitIdentity}); return true },
        start                 : (id, opts) => {
            events?.push('start');
            calls.start.push({id, opts});
            return startHandler ? startHandler(id, opts) : {id, running: true, state: 'running', cwd: opts?.cwd, pid: 4242, startedAt: '2026-10-01T20:00:00.000Z'}
        }
    };
}

/** A recording ensureAgentRepo stub: records its args, returns a fixed repoPath (no fs / git). */
function makeEnsureRepo(repoPath = '/managed/agent/repo', events) {
    const calls = [];
    const fn    = async args => { events?.push('ensure'); calls.push(args); return {repoPath, state: 'absent', action: 'cloned', cloned: true}; };
    fn.calls    = calls;
    return fn;
}

function buildPreparedMcpPlan(args, mcpMatrix) {
    return Object.entries(mcpMatrix).map(([key, enabled]) => {
        const resource = args.mcpTarget?.resources?.[key];

        return {
            key,
            name            : `neo-mjs-${key}`,
            enabled,
            target          : resource ? 'tenant' : 'resident',
            transport       : resource ? 'streamable-http' : 'stdio',
            url             : resource?.url || null,
            credentialEnvVar: resource ? 'NEO_MCP_REMOTE_TOKEN' : null,
            command         : args.nodePath ?? '/usr/bin/node',
            sourceRoot      : args.agentosRuntimeRoot,
            args            : [
                `${args.agentosRuntimeRoot}/ai/mcp/server/${key}/mcp-server.mjs`,
                ...(key === 'neural-link' ? ['--cwd', args.agentosRuntimeRoot] : [])
            ],
            runtimeEnv        : ['NEO_AGENT_IDENTITY'],
            requiredRuntimeEnv: ['NEO_AGENT_IDENTITY'],
            secretEnv         : [],
            unsupportedReason : null
        }
    })
}

/** Recording post-provisioning workspace/home preparation seam. */
function makePrepareWorkspace(events, {antigravityProject, launchAdmissionBinding} = {}) {
    const calls = [];
    const fn    = async args => {
        events?.push('prepare');
        calls.push(args);

        const mcpMatrix = {
            'memory-core'    : true,
            'knowledge-base' : true,
            'neural-link'    : true,
            'github-workflow': false,
            'gitlab-workflow': false
        };

        return {
            agentosRuntimeRoot: args.agentosRuntimeRoot,
            targetRepoRoot    : args.targetRepoRoot,
            instanceHome      : `/instances/${args.agent.id}`,
            mcpMatrix,
            mcpPlan           : buildPreparedMcpPlan(args, mcpMatrix),
            ...(antigravityProject ? {antigravityProject} : {}),
            ...(launchAdmissionBinding ? {launchAdmissionBinding} : {})
        }
    };
    fn.calls    = calls;
    return fn;
}

const REPO = {cloneUrl: 'https://github.com/neomjs/neo.git', repoSlug: 'neomjs/neo'};

/** A row as `defineAgent` writes it today: born with its seat home under the suite's `/managed` root. */
function repoAgent(id = 'a') {
    return {[id]: {id, githubUsername: id, harnessType: 'codex', metadata: {repo: REPO}, seatHome: `/managed/${id}`}};
}

/** A row persisted before Fleet recorded seat homes: no `seatHome`, so a start must adopt or refuse. */
function legacyRepoAgent(id = 'a') {
    const agents = repoAgent(id);

    delete agents[id].seatHome;
    agents[id].createdAt = '2026-09-30T19:46:00.000Z';

    return agents
}

function remoteRepoAgent(id = 'a') {
    const agents = repoAgent(id);

    agents[id].mcpTarget = {kind: 'tenant', tenantId: 'tenant-a'};

    return agents
}

function makeTenantService({
    events,
    resolved   = true,
    readiness  = true,
    credential = 'glpat_exact_plane_credential'
} = {}) {
    const
        resources = {
            'memory-core'   : {url: 'https://tenant.example.com/mc/mcp'},
            'knowledge-base': {url: 'https://tenant.example.com/kb/mcp'}
        },
        calls = {credential: [], resolve: [], probe: []};

    return {
        calls,
        getDataDir: () => os.tmpdir(),
        resolveMcpResources(tenantId) {
            events?.push('resolve-tenant');
            calls.resolve.push(tenantId);

            return resolved ? {tenantId, endpoint: 'https://tenant.example.com', resources} : null
        },
        resolveMcpCredential(tenantId) {
            events?.push('plane-credential');
            calls.credential.push(tenantId);

            return credential
        },
        async probeSeatCredential(args) {
            events?.push('probe');
            calls.probe.push(args);

            return readiness === true
                ? {
                    ok       : true,
                    status   : 200,
                    resources: {
                        'memory-core'   : {
                            ok: true, status: 200, identity: args.expectedIdentity
                        },
                        'knowledge-base': {ok: true, status: 200}
                    }
                }
                : readiness
        }
    }
}

test.describe('startAgentProvisioned (Fleet Manager spawn-time repo provisioning)', () => {
    test('a fresh packaged Codex Start prepares the hook selected by its own generation', async () => {
        const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'wake-fresh-start-')));
        try {
            let pair;
            for (const revision of ['a','b']) {
                const sealed     = await sealRuntimeGeneration(root,{revision,artifactConsumer:'shared consumer'});
                const generation = await readRuntimeGeneration({directory:sealed.directory});
                const agents     = repoAgent('a');
                agents.a.harnessType = 'codex-desktop';
                const lifecycle = makeLifecycle({agents});
                lifecycle.installedRuntime = {...generation,generation};
                let actual;
                const result = await startAgentProvisioned({lifecycleService:lifecycle,agentId:'a',managedRoot:'/managed',
                    ensureRepo:makeEnsureRepo(),prepareWorkspace:makePrepareWorkspace(),
                    prepareNativeWake:async input => { actual = [input.nodePath,input.hookModulePath]; return {state:'prepared'} }});
                expect(result.nativeWakePreparation).toEqual({state:'prepared'});
                expect(actual[0]).toBe(path.join(sealed.artifactRoot,'Contents/MacOS/Neo Harness'));
                expect(actual[1]).toBe(path.join(sealed.artifactRoot,'Contents/Resources/organism/ai/daemons/wake/codexWakeHook.mjs'));
                if (pair) expect(actual).toEqual(pair);
                pair = actual
            }
        } finally { await removeSealed(root) }
    });
    test('a packaged Codex Start selects the materialized version-free host launcher across runtime revisions instead of wake-artifacts-v1', async () => {
        const root         = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wake-launcher-start-')));
        const runtimeDir   = path.join(root, 'brain', 'runtime');
        const hooksDir     = path.join(root, 'brain', 'hooks');
        const launcherPath = path.join(hooksDir, 'codex-hook-launcher');
        try {
            await fs.mkdir(runtimeDir, {recursive: true});
            await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
            await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
            for (const [revision, consumer] of [['a', 'consumer 1'], ['b', 'consumer 2 changed']]) {
                const sealed     = await sealRuntimeGeneration(runtimeDir, {revision, artifactConsumer: consumer});
                const generation = await readRuntimeGeneration({directory: sealed.directory});
                const agents     = repoAgent('a');
                agents.a.harnessType = 'codex-desktop';
                const lifecycle = makeLifecycle({agents});
                lifecycle.installedRuntime = {...generation, generation};
                let actual;
                const result = await startAgentProvisioned({
                    lifecycleService : lifecycle, agentId: 'a', managedRoot: '/managed',
                    ensureRepo       : makeEnsureRepo(), prepareWorkspace: makePrepareWorkspace(),
                    prepareNativeWake: async input => { actual = input; return {state: 'prepared'} }
                });
                expect(result.nativeWakePreparation).toEqual({state: 'prepared'});
                expect(actual.launcherPath).toBe(launcherPath);
                expect(actual.nodePath).toBe(generation.executable);
                expect(actual.hookModulePath).toBe(path.join(generation.runtimeRoot, 'ai/daemons/wake/codexWakeHook.mjs'))
            }
        } finally {
            await fs.chmod(hooksDir, 0o700).catch(() => {});
            await fs.chmod(launcherPath, 0o600).catch(() => {});
            await removeSealed(root)
        }
    });
    test('prepares a native wake after workspace preparation and before the first spawn', async () => {
        const events = [], agents = repoAgent('a');
        agents.a.harnessType = 'codex-desktop';
        const lifecycle = makeLifecycle({agents, events});
        let input;
        const result = await startAgentProvisioned({lifecycleService:lifecycle, agentId:'a', managedRoot:'/managed',
            ensureRepo:makeEnsureRepo(), prepareWorkspace:makePrepareWorkspace(events),
            prepareNativeWake:async value => {events.push('native'); input = value; return {state:'prepared'}}});
        expect(input).toMatchObject({agent:agents.a, instanceHome:'/instances/a', workspaceRoot:'/managed/agent/repo'});
        expect(events.indexOf('native')).toBeGreaterThan(events.indexOf('prepare'));
        expect(events.indexOf('native')).toBeLessThan(events.indexOf('start'));
        expect(result.nativeWakePreparation).toEqual({state:'prepared'})
    });

    test('a wake preparation failure does not prevent Start, but Stop during preparation does', async () => {
        const agents    = repoAgent('a'); agents.a.harnessType = 'codex-desktop';
        const lifecycle = makeLifecycle({agents});
        const args      = {lifecycleService:lifecycle, agentId:'a', managedRoot:'/managed', ensureRepo:makeEnsureRepo(),
            prepareWorkspace:makePrepareWorkspace()};
        const result = await startAgentProvisioned({...args, prepareNativeWake:async () => {throw new Error('private')}});
        expect(result.nativeWakePreparation).toEqual({state:'refused', reason:'preparation-failed'});
        expect(lifecycle.calls.start).toHaveLength(1);
        const stopped  = makeLifecycle({agents}), abort = new AbortController();
        const canceled = await startAgentProvisioned({...args, lifecycleService:stopped, startSignal:abort.signal,
            prepareNativeWake:async () => {abort.abort(); throw new Error('canceled')}});
        expect(canceled).toMatchObject({canceled:true});
        expect(stopped.calls.start).toHaveLength(0)
    });
    test('Stop while waiting for runtime exclusion prevents later preparation and spawn', async () => {
        const lifecycle  = makeLifecycle({agents: repoAgent('a')}), prepare = makePrepareWorkspace();
        const generation = await runtimeFixture(), abort = new AbortController();
        lifecycle.installedRuntime = {...generation, generation};
        const held = holdRuntimeGenerationReferences({directory: path.dirname(generation.directory)});
        let observed;
        const waiting = new Promise(resolve => { observed = resolve; });
        try {
            const pending = startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed',
                ensureRepo: makeEnsureRepo(), prepareWorkspace: prepare, startSignal: abort.signal,
                acquireRuntimeReferences(options) { observed(); return waitForRuntimeGenerationReferences(options); }});
            await waiting;
            abort.abort();
            expect(await pending).toMatchObject({canceled: true, reason: 'stop-requested'});
            expect(prepare.calls).toHaveLength(0);
            expect(lifecycle.calls.start).toHaveLength(0);
            expect(lifecycle.calls.reserve).toHaveLength(0);
            held.assertCurrent();
        } finally { held.release(); }
    });

    test('a Start whose runtime lease never frees refuses within its bound and names the holder', async () => {
        const lifecycle  = makeLifecycle({agents: repoAgent('a')}), prepare = makePrepareWorkspace();
        const generation = await runtimeFixture();
        lifecycle.installedRuntime = {...generation, generation};
        const held = holdRuntimeGenerationReferences({directory: path.dirname(generation.directory)});
        let requested;
        try {
            const pending = startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed',
                ensureRepo: makeEnsureRepo(), prepareWorkspace: prepare,
                acquireRuntimeReferences(options) {
                    requested = options.deadlineMs;
                    return waitForRuntimeGenerationReferences({...options, deadlineMs: 50});
                }});
            await expect(pending).rejects.toMatchObject({code: 'RUNTIME_REFERENCES_HELD', holder: {pid: process.pid}});
            expect(requested).toBe(RUNTIME_REFERENCE_START_WAIT_MS);
            expect(prepare.calls).toHaveLength(0);
            expect(lifecycle.calls.start).toHaveLength(0);
            expect(lifecycle.calls.reserve).toHaveLength(0);
            held.assertCurrent();
        } finally { held.release(); }
    });

    test('runtime exclusion remains held through preparation and process publication', async () => {
        const generation = await runtimeFixture(), prepare = makePrepareWorkspace(), directory = path.dirname(generation.directory);
        const lifecycle  = makeLifecycle({agents: repoAgent('a'), startHandler: () => {
            expect(() => holdRuntimeGenerationReferences({directory})).toThrow(/held/);
            return {id: 'a', state: 'running', pid: 42};
        }});
        lifecycle.installedRuntime = {...generation, generation};
        await startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed', ensureRepo: makeEnsureRepo(),
            prepareWorkspace: async options => {
                expect(() => holdRuntimeGenerationReferences({directory})).toThrow(/held/);
                return prepare(options);
            }});
        const after = holdRuntimeGenerationReferences({directory});
        expect(after.release()).toBe(true);
    });

    test('packaged preparation uses the verified executable and records only a prepared runtime', async () => {
        const lifecycle  = makeLifecycle({agents: repoAgent('a')}), prepare = makePrepareWorkspace();
        const generation = await runtimeFixture();
        lifecycle.installedRuntime = {...generation, generation};
        const options = {lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed',
            ensureRepo: makeEnsureRepo(), prepareWorkspace: prepare};
        await startAgentProvisioned(options);
        expect(prepare.calls[0]).toMatchObject({agentosRuntimeRoot: generation.runtimeRoot, nodePath: generation.executable});
        expect(lifecycle.calls.start[0].opts.runtimeGeneration).toBe(generation);

        for (const override of [{agentosRuntimeRoot: '/other/runtime'}, {nodePath: '/usr/bin/node'}]) {
            await expect(startAgentProvisioned({...options, ...override})).rejects.toThrow(/packaged runtime overrides disagree/);
        }
        expect(prepare.calls).toHaveLength(1);
        expect(lifecycle.calls.start).toHaveLength(1);

        await expect(startAgentProvisioned({...options, prepareWorkspace: async args => {
            const prepared = await prepare(args);
            prepared.mcpPlan[0].command = '/other/node';
            return prepared;
        }})).rejects.toThrow(/prepared MCP commands do not bind/);
        expect(lifecycle.calls.start).toHaveLength(1);
    });

    test('an enrolled Codex seat checks its operator policy after workspace preparation and before spawn', async () => {
        const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-codex-helper-start-')));
        try {
            const agents = repoAgent('a'), seatHome = path.join(root, 'a'), events = [];
            Object.assign(agents.a, {harnessType:'codex-desktop', seatHome});
            await fs.mkdir(seatHome);
            await fs.writeFile(path.join(seatHome, '.neo-codex-helper-policy.json'), '{"policy":"unknown"}');
            const lifecycle = makeLifecycle({agents, events});
            await expect(startAgentProvisioned({
                lifecycleService:lifecycle, agentId:'a', managedRoot:root, instanceRoot:root,
                ensureRepo:makeEnsureRepo(path.join(seatHome, 'repo'), events),
                prepareWorkspace:makePrepareWorkspace(events), agentosRuntimeRoot:'/installed/neo'
            })).rejects.toThrow('Unsupported Fleet Codex helper policy');
            expect(events).toContain('prepare');
            expect(lifecycle.calls.start).toHaveLength(0)
        } finally {
            await fs.rm(root, {recursive:true, force:true})
        }
    });

    test('release and bench refusals precede an invalid Codex policy, including a policy-time race', async () => {
        const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-codex-admission-')));
        try {
            const agents = repoAgent('a'), seatHome = path.join(root, 'a');
            Object.assign(agents.a, {harnessType:'codex-desktop', seatHome});
            await fs.mkdir(seatHome);
            await fs.writeFile(path.join(seatHome, '.neo-codex-helper-policy.json'), '{"policy":"unknown"}');
            const lifecycle = makeLifecycle({agents});
            let   reads     = 0, participation = {status:'operator_benched', reason:'paused', since:'2026-10-05T12:00:00.000Z'};
            const start     = readParticipation => startAgentProvisioned({
                lifecycleService:lifecycle, agentId:'a', managedRoot:root, instanceRoot:root,
                ensureRepo:makeEnsureRepo(path.join(seatHome, 'repo')),
                prepareWorkspace:makePrepareWorkspace(), agentosRuntimeRoot:'/installed/neo', readParticipation
            });
            await expect(start(async () => participation)).rejects.toThrow(/benched while its start was being prepared/);
            Object.assign(agents.a, {launchOwner:'external', launchOwnerSince:'2026-10-05T12:00:00.000Z'});
            await expect(start(async () => null)).rejects.toThrow(/released while its start was being prepared/);
            Object.assign(agents.a, {launchOwner:'fleet', launchOwnerSince:null});
            await expect(start(async () => ++reads === 1 ? {status:'active'} : participation))
                .rejects.toThrow(/benched while its start was being prepared/);
            expect(reads).toBe(2);
            expect(lifecycle.calls.start).toHaveLength(0)
        } finally {
            await fs.rm(root, {recursive:true, force:true})
        }
    });

    test('provisions the target, binds AgentOS runtime, then launches from the target root', async () => {
        const events           = [],
              lifecycle        = makeLifecycle({agents: repoAgent('a'), events}),
              ensureRepo       = makeEnsureRepo('/managed/a/neomjs-neo', events),
              prepareWorkspace = makePrepareWorkspace(events),
              cloneRepo        = () => {},
              status           = await startAgentProvisioned({
                  lifecycleService  : lifecycle,
                  agentId           : 'a',
                  managedRoot       : '/managed',
                  cloneRepo,
                  ensureRepo,
                  prepareWorkspace,
                  agentosRuntimeRoot: '/installed/neo',
                  nodePath          : '/usr/bin/node'
              });

        // provisioning fed the agent's metadata.repo coordinates + the managed root + the clone seam, and the
        // seat's own PAT, so a private repo clones without credentials on the Fleet host
        expect(ensureRepo.calls).toHaveLength(1);
        expect(ensureRepo.calls[0]).toMatchObject({managedRoot: '/managed', agentId: 'a', repoSlug: 'neomjs/neo', cloneUrl: REPO.cloneUrl, credential: FIXTURE_PAT, cloneRepo});
        expect(prepareWorkspace.calls).toHaveLength(1);
        expect(prepareWorkspace.calls[0]).toMatchObject({
            agent             : repoAgent('a').a,
            targetRepoRoot    : '/managed/a/neomjs-neo',
            instanceRoot      : '/instances',
            agentosRuntimeRoot: '/installed/neo',
            nodePath          : '/usr/bin/node'
        });
        // the PAT is resolved once, before the checkout, and that exact value reaches the spawn
        expect(events).toEqual(['credential', 'capability', 'ensure', 'prepare', 'inspect', 'start']);
        // Runtime authority stays AgentOS-owned; the harness cwd stays the provisioned target root.
        expect(lifecycle.calls.start).toHaveLength(1);
        expect(lifecycle.calls.start[0]).toEqual({id: 'a', opts: {
            cwd                   : '/managed/a/neomjs-neo',
            resolvedCredential    : FIXTURE_PAT,
            resolvedResidentMcpEnv: {},
            resolvedMcpCredential : 'seat-plane-token',
            resolvedMcpEndpoint   : DEFAULT_PLANE_BASE,
            resolvedMcpTarget     : {planeId: 'fixture-plane', dataRoot: '/plane'},
            remoteMcpCapability   : {harnessType: 'codex', binaryPath: '/bin/harness', launchBinaryPath: '/bin/harness'},
            gitIdentity           : {name: 'Seat Agent', email: 'seat@example.test'},
            startSignal           : lifecycle.calls.signals[0]
        }});
        expect(status.state).toBe('running');
        expect(status.cwd).toBe('/managed/a/neomjs-neo');
        expect(status).not.toHaveProperty('repos');
    });

    test('a seat\'s other repositories are cloned beside the working checkout, with its PAT, before the spawn', async () => {
        const events = [],
              agents = repoAgent('a');

        agents.a.metadata.repos = [
            {repoSlug: 'neomjs/neo-agent-brain',       cloneUrl: 'https://github.com/neomjs/neo-agent-brain.git'},
            {repoSlug: 'neomjs/neo-agent-institution', cloneUrl: 'https://github.com/neomjs/neo-agent-institution.git'}
        ];

        const lifecycle        = makeLifecycle({agents, events}),
              ensureRepo       = makeEnsureRepo('/managed/a/neomjs/neo', events),
              prepareWorkspace = makePrepareWorkspace(events),
              status           = await startAgentProvisioned({
                  lifecycleService  : lifecycle,
                  agentId           : 'a',
                  managedRoot       : '/managed',
                  ensureRepo,
                  prepareWorkspace,
                  agentosRuntimeRoot: '/installed/neo'
              });

        expect(ensureRepo.calls.map(call => call.repoSlug)).toEqual(['neomjs/neo', 'neomjs/neo-agent-brain', 'neomjs/neo-agent-institution']);
        expect(ensureRepo.calls.every(call => call.managedRoot === '/managed' && call.agentId === 'a' && call.credential === FIXTURE_PAT)).toBe(true);
        expect(ensureRepo.calls[2].cloneUrl).toBe('https://github.com/neomjs/neo-agent-institution.git');
        expect(prepareWorkspace.calls[0].assignedRepos).toEqual([REPO, ...agents.a.metadata.repos]
            .map(repo => ({...repo, repoPath: '/managed/a/neomjs/neo'})));
        expect(events).toEqual(['credential', 'capability', 'ensure', 'ensure', 'ensure', 'prepare', 'inspect', 'start']);
        expect(lifecycle.calls.start[0].opts.cwd).toBe('/managed/a/neomjs/neo');
        expect(status.repos).toEqual([
            {repoSlug: 'neomjs/neo-agent-brain',       state: 'prepared', via: 'start', at: expect.any(String)},
            {repoSlug: 'neomjs/neo-agent-institution', state: 'prepared', via: 'start', at: expect.any(String)}
        ]);

        // the launch record keeps the same outcome for every later read, bound to this launch
        expect(lifecycle.calls.repoOutcomes).toEqual([{id: 'a', repos: status.repos, launch: {pid: 4242, startedAt: '2026-10-01T20:00:00.000Z'}}]);
    });

    test("every clone carries the origin the seat's PAT was stored for: a GitLab seat's host, or none for GitHub's", async () => {
        const
            ORIGIN = 'https://gitlab.example.com',
            agents = repoAgent('a'),
            start  = async (lifecycleAgents, agentId, ensureRepo) => startAgentProvisioned({
                lifecycleService  : makeLifecycle({agents: lifecycleAgents}),
                agentId,
                managedRoot       : '/managed',
                ensureRepo,
                prepareWorkspace  : makePrepareWorkspace(),
                agentosRuntimeRoot: '/installed/neo'
            });

        Object.assign(agents.a, {forge: 'gitlab', forgeHost: ORIGIN});
        agents.a.metadata.repo  = {repoSlug: 'group/sub/project', cloneUrl: `${ORIGIN}/group/sub/project.git`, forge: 'gitlab'};
        agents.a.metadata.repos = [{repoSlug: 'group/tools', cloneUrl: `${ORIGIN}/group/tools.git`, forge: 'gitlab'}];

        const gitlabRepo = makeEnsureRepo('/managed/a/group/sub/project'),
              githubRepo = makeEnsureRepo('/managed/b/neomjs/neo');

        await start(agents, 'a', gitlabRepo);
        await start(repoAgent('b'), 'b', githubRepo);

        expect(gitlabRepo.calls.map(call => [call.repoSlug, call.credentialOrigin])).toEqual([['group/sub/project', ORIGIN], ['group/tools', ORIGIN]]);
        expect(githubRepo.calls[0].credentialOrigin).toBeUndefined() // the clone's own default: github.com
    });

    test('an other repository that cannot be cloned is reported on the status, and the seat still starts', async () => {
        const agents = repoAgent('a');

        agents.a.metadata.repos = [{repoSlug: 'neomjs/missing', cloneUrl: 'https://github.com/neomjs/missing.git'}];

        const lifecycle        = makeLifecycle({agents}),
              prepareWorkspace = makePrepareWorkspace(),
              ensureRepo       = async ({repoSlug}) => {
                  if (repoSlug === 'neomjs/missing') throw new Error('ensureAgentRepo: clone failed');
                  return {repoPath: '/managed/a/neomjs/neo'}
              },
              status     = await startAgentProvisioned({
                  lifecycleService  : lifecycle,
                  agentId           : 'a',
                  managedRoot       : '/managed',
                  ensureRepo,
                  prepareWorkspace,
                  agentosRuntimeRoot: '/installed/neo'
              });

        expect(lifecycle.calls.start).toHaveLength(1);
        expect(status.repos).toEqual([{repoSlug: 'neomjs/missing', state: 'failed', reason: 'ensureAgentRepo: clone failed', via: 'start', at: expect.any(String)}]);
        expect(prepareWorkspace.calls[0].assignedRepos).toEqual([{...REPO, repoPath: '/managed/a/neomjs/neo'}]);
    });

    test('a failed repository\'s reason carries no credential and stays bounded, for every family the redactor knows', async () => {
        const agents = repoAgent('a');

        // one failing repository per family, the secret leading a 4 KB message: redaction, not the bound,
        // is what has to remove it
        agents.a.metadata.repos = CREDENTIAL_FAMILIES.map(({name}) => ({repoSlug: `canary/${name}`, cloneUrl: `https://github.com/canary/${name}.git`}));

        const lifecycle  = makeLifecycle({agents}),
              ensureRepo = async ({repoSlug}) => {
                  const family = CREDENTIAL_FAMILIES.find(({name}) => repoSlug === `canary/${name}`);
                  if (family) throw new Error(`fatal: unable to access ${family.sample} ${'x'.repeat(4096)}`);
                  return {repoPath: '/managed/a/neomjs/neo'}
              },
              status     = await startAgentProvisioned({
                  lifecycleService  : lifecycle,
                  agentId           : 'a',
                  managedRoot       : '/managed',
                  ensureRepo,
                  prepareWorkspace  : makePrepareWorkspace(),
                  agentosRuntimeRoot: '/installed/neo'
              });

        expect(lifecycle.calls.start).toHaveLength(1);
        expect(status.repos.map(({repoSlug, state}) => ({repoSlug, state}))).toEqual(agents.a.metadata.repos.map(({repoSlug}) => ({repoSlug, state: 'failed'})));

        CREDENTIAL_FAMILIES.forEach(({secret}, index) => {
            const {reason} = status.repos[index];

            expect(reason.startsWith('fatal: unable to access')).toBe(true);
            expect(reason).not.toContain(secret);
            expect(reason.length).toBeLessThanOrEqual(240)
        })
    });

    test("every checkout's dependencies go in after its identity and before the preparation and spawn, and the rows stay readable", async () => {
        const events = [],
              agents = repoAgent('a');

        agents.a.metadata.repos = [
            {repoSlug: 'neomjs/neo-agent-brain', cloneUrl: 'https://github.com/neomjs/neo-agent-brain.git'},
            {repoSlug: 'neomjs/missing',         cloneUrl: 'https://github.com/neomjs/missing.git'}
        ];

        const lifecycle           = makeLifecycle({agents, events}),
              installs            = [],
              installDependencies = async args => {
                  events.push('install');
                  installs.push(args);

                  return [{repoSlug: 'neomjs/neo', state: 'installed'}, {repoSlug: 'neomjs/neo-agent-brain', state: 'present'}]
              },
              status              = await startAgentProvisioned({
                  lifecycleService: lifecycle,
                  agentId         : 'a',
                  managedRoot     : '/managed',
                  ensureRepo      : async ({repoSlug}) => {
                      events.push('ensure');
                      if (repoSlug === 'neomjs/missing') throw new Error('ensureAgentRepo: clone failed');
                      return {repoPath: `/managed/a/${repoSlug}`}
                  },
                  convergeGitIdentity: async () => { events.push('identity'); return {state: 'converged', scope: 'local', action: 'kept'} },
                  installDependencies,
                  prepareWorkspace   : makePrepareWorkspace(events),
                  agentosRuntimeRoot : '/installed/neo'
              });

        expect(events).toEqual(['credential', 'capability', 'ensure', 'ensure', 'ensure', 'identity', 'identity', 'install', 'prepare', 'inspect', 'start']);
        // only the checkouts that exist, the working one first, under the Start's own signal
        expect(installs).toEqual([{
            checkouts: [
                {...REPO, repoPath: '/managed/a/neomjs/neo'},
                {repoSlug: 'neomjs/neo-agent-brain', cloneUrl: 'https://github.com/neomjs/neo-agent-brain.git', repoPath: '/managed/a/neomjs/neo-agent-brain'}
            ],
            // the receipt lives in the seat's folder, outside every checkout
            seatRoot  : '/managed/a',
            signal    : lifecycle.calls.signals[0],
            skipSignal: undefined,
            onRows    : expect.any(Function)
        }]);
        expect(status.dependencies).toEqual([{repoSlug: 'neomjs/neo', state: 'installed'}, {repoSlug: 'neomjs/neo-agent-brain', state: 'present'}]);
        // the install's answer is this attempt's outcome on the seat's status, also when its installer reported nothing
        expect(lifecycle.calls.pendingDependencies).toEqual([{id: 'a', signal: lifecycle.calls.signals[0], rows: status.dependencies}]);
    });

    test("every checkout fast-forwards after its identity and before its install, which gets the outcome", async () => {
        const events    = [],
              lifecycle = makeLifecycle({agents: repoAgent('a'), events}),
              forwarded = [],
              installs  = [],
              update    = {state: 'fast-forwarded', from: 'aaaaaaa', to: 'bbbbbbb'},
              status    = await startAgentProvisioned({
                  lifecycleService   : lifecycle,
                  agentId            : 'a',
                  managedRoot        : '/managed',
                  ensureRepo         : makeEnsureRepo('/managed/a/neomjs/neo'),
                  convergeGitIdentity: async () => { events.push('identity'); return {state: 'converged', scope: 'local', action: 'kept'} },
                  fastForwardRepo    : async args => { events.push('fast-forward'); forwarded.push(args); return update },
                  installDependencies: async ({checkouts}) => {
                      events.push('install');
                      installs.push(checkouts);
                      return checkouts.map(({repoSlug, update}) => ({repoSlug, state: 'installed', update}))
                  },
                  prepareWorkspace  : makePrepareWorkspace(events),
                  agentosRuntimeRoot: '/installed/neo'
              });

        expect(events.filter(event => ['identity', 'fast-forward', 'install', 'start'].includes(event))).toEqual(['identity', 'fast-forward', 'install', 'start']);
        // the declared remote and the seat's own PAT, under the Start's signal
        expect(forwarded).toEqual([{repoPath: '/managed/a/neomjs/neo', cloneUrl: REPO.cloneUrl, credential: FIXTURE_PAT,
            credentialOrigin: undefined, signal: lifecycle.calls.signals[0]}]);
        expect(installs).toEqual([[{...REPO, repoPath: '/managed/a/neomjs/neo', update}]]);
        expect(status.dependencies).toEqual([{repoSlug: 'neomjs/neo', state: 'installed', update}]);
    });

    test('a failed fast-forward still reaches the install, and the seat still starts', async () => {
        const lifecycle = makeLifecycle({agents: repoAgent('a')}),
              failed    = {state: 'failed', reason: 'fatal: unable to access the remote'},
              status    = await startAgentProvisioned({
                  lifecycleService   : lifecycle,
                  agentId            : 'a',
                  managedRoot        : '/managed',
                  ensureRepo         : makeEnsureRepo('/managed/a/neomjs/neo'),
                  fastForwardRepo    : async () => failed,
                  installDependencies: async ({checkouts}) => checkouts.map(({repoSlug, update}) => ({repoSlug, state: 'present', update})),
                  prepareWorkspace   : makePrepareWorkspace(),
                  agentosRuntimeRoot : '/installed/neo'
              });

        expect(lifecycle.calls.start).toHaveLength(1);
        expect(status.state).toBe('running');
        expect(status.dependencies).toEqual([{repoSlug: 'neomjs/neo', state: 'present', update: failed}]);
    });

    test('a failed install is reported on the status, and the seat still starts', async () => {
        const lifecycle = makeLifecycle({agents: repoAgent('a')}),
              status    = await startAgentProvisioned({
                  lifecycleService   : lifecycle,
                  agentId            : 'a',
                  managedRoot        : '/managed',
                  ensureRepo         : makeEnsureRepo('/managed/a/neomjs/neo'),
                  installDependencies: async () => [{repoSlug: 'neomjs/neo', state: 'failed', reason: 'npm is not on the PATH of the login shell /bin/zsh'}],
                  prepareWorkspace   : makePrepareWorkspace(),
                  agentosRuntimeRoot : '/installed/neo'
              });

        expect(lifecycle.calls.start).toHaveLength(1);
        expect(status.state).toBe('running');
        expect(status.dependencies).toEqual([{repoSlug: 'neomjs/neo', state: 'failed', reason: 'npm is not on the PATH of the login shell /bin/zsh'}]);
    });

    test("the install's rows reach the pending attempt as they change, and the operator's Skip reaches the install", async () => {
        const lifecycle = makeLifecycle({agents: repoAgent('a')}),
              skip      = new AbortController(),
              installs  = [],
              status    = await startAgentProvisioned({
                  lifecycleService    : lifecycle,
                  agentId             : 'a',
                  managedRoot         : '/managed',
                  ensureRepo          : makeEnsureRepo('/managed/a/neomjs/neo'),
                  dependencySkipSignal: skip.signal,
                  installDependencies : async args => {
                      installs.push(args);
                      args.onRows([{repoSlug: 'neomjs/neo', state: 'installing'}]);
                      return [{repoSlug: 'neomjs/neo', state: 'skipped', reason: 'skipped during the install'}]
                  },
                  prepareWorkspace  : makePrepareWorkspace(),
                  agentosRuntimeRoot: '/installed/neo'
              });

        expect(installs[0].skipSignal).toBe(skip.signal);
        // bound to this attempt's own signal, so a newer Start's rows are never overwritten
        expect(lifecycle.calls.pendingDependencies).toEqual([
            {id: 'a', signal: lifecycle.calls.signals[0], rows: [{repoSlug: 'neomjs/neo', state: 'installing'}]},
            {id: 'a', signal: lifecycle.calls.signals[0], rows: status.dependencies}
        ]);
        // a Skip is not a Stop: the seat launches, and its row says the install was skipped
        expect(lifecycle.calls.start).toHaveLength(1);
        expect(status.dependencies).toEqual([{repoSlug: 'neomjs/neo', state: 'skipped', reason: 'skipped during the install'}]);
    });

    test("a Stop during the install cancels the Start with nothing prepared or spawned, and the attempt keeps its rows", async () => {
        const lifecycle        = makeLifecycle({agents: repoAgent('a')}),
              controller       = new AbortController(),
              prepareWorkspace = makePrepareWorkspace(),
              canceled         = [{repoSlug: 'neomjs/neo', state: 'canceled', reason: 'stopped during the install'}],
              status           = await startAgentProvisioned({
                  lifecycleService: lifecycle,
                  agentId         : 'a',
                  managedRoot     : '/managed',
                  startSignal     : controller.signal,
                  ensureRepo      : makeEnsureRepo('/managed/a/neomjs/neo'),
                  // the install answers only after its npm exited, which runToExit guarantees
                  installDependencies: async () => {
                      controller.abort();
                      return canceled
                  },
                  prepareWorkspace,
                  agentosRuntimeRoot : '/installed/neo'
              });

        expect(status).toEqual({id: 'a', state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'});
        expect(prepareWorkspace.calls).toHaveLength(0);
        expect(lifecycle.calls.start).toHaveLength(0);
        // the stopped attempt's last rows, still under its own signal, before the lifecycle finishes it
        expect(lifecycle.calls.pendingDependencies).toEqual([{id: 'a', signal: controller.signal, rows: canceled}]);
    });

    test('a working checkout that cannot be cloned still refuses the start, and no other repository is tried', async () => {
        const agents = repoAgent('a'),
              tried  = [];

        agents.a.metadata.repos = [{repoSlug: 'neomjs/neo-agent-brain', cloneUrl: 'https://github.com/neomjs/neo-agent-brain.git'}];

        const lifecycle = makeLifecycle({agents});

        await expect(startAgentProvisioned({
            lifecycleService  : lifecycle,
            agentId           : 'a',
            managedRoot       : '/managed',
            ensureRepo        : async ({repoSlug}) => { tried.push(repoSlug); throw new Error('ensureAgentRepo: conflicting checkout') },
            prepareWorkspace  : makePrepareWorkspace(),
            agentosRuntimeRoot: '/installed/neo'
        })).rejects.toThrow('conflicting checkout');

        expect(tried).toEqual(['neomjs/neo']);
        expect(lifecycle.calls.start).toHaveLength(0);
    });

    test('an agent with no metadata.repo starts in the inherited cwd (backward-compatible)', async () => {
        const lifecycle        = makeLifecycle({agents: {a: {id: 'a', metadata: {launch: {command: 'h'}}}}}),
              ensureRepo       = makeEnsureRepo(),
              prepareWorkspace = makePrepareWorkspace();

        await startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed', ensureRepo, prepareWorkspace});

        // nothing to provision; start carries the resolved PAT and NO cwd
        expect(ensureRepo.calls).toHaveLength(0);
        expect(prepareWorkspace.calls).toHaveLength(0);
        expect(lifecycle.calls.start).toHaveLength(1);
        expect(lifecycle.calls.start[0].id).toBe('a');
        expect(lifecycle.calls.start[0].opts).toEqual({resolvedCredential: FIXTURE_PAT, startSignal: lifecycle.calls.signals[0]});
    });

    test('an agent without a GitHub PAT is refused before any checkout, preparation or spawn', async () => {
        // a blank value stored before the requirement is no PAT either
        for (const [agents, stored] of [
            [repoAgent('a'), null], [repoAgent('a'), ''], [repoAgent('a'), '   '],
            [{a: {id: 'a', metadata: {launch: {command: 'h'}}}}, null], [{a: {id: 'a', metadata: {launch: {command: 'h'}}}}, '  ']
        ]) {
            const events           = [],
                  lifecycle        = makeLifecycle({agents, credentials: {a: stored}, events}),
                  ensureRepo       = makeEnsureRepo('/managed/a/neomjs-neo', events),
                  prepareWorkspace = makePrepareWorkspace(events);

            await expect(startAgentProvisioned({
                lifecycleService  : lifecycle,
                agentId           : 'a',
                managedRoot       : '/managed',
                ensureRepo,
                prepareWorkspace,
                agentosRuntimeRoot: '/installed/neo'
            })).rejects.toThrow(/agent 'a' has no GitHub PAT stored/);

            expect(events).toEqual(['credential']);
            expect(lifecycle.calls.start).toEqual([])
        }
    });

    test('a plane-attached Codex Desktop Start hands the inspection exactly the servers its binding launches', async () => {
        const
            agents           = remoteRepoAgent('a'),
            lifecycle        = makeLifecycle({agents, credentials: {a: 'ghp_exact_repository_pat'}}),
            tenantService    = makeTenantService({credential: 'glpat_exact_plane_pat'}),
            prepareWorkspace = makePrepareWorkspace(null, {launchAdmissionBinding: {kind: 'codex', grants: {'neural-link': 'a'.repeat(64)}}});

        agents.a.harnessType = 'codex-desktop';
        await startAgentProvisioned({
            lifecycleService  : lifecycle,
            tenantService,
            agentId           : 'a',
            managedRoot       : '/managed',
            agentosRuntimeRoot: '/installed/neo',
            ensureRepo        : makeEnsureRepo('/managed/a/neomjs-neo'),
            prepareWorkspace
        });

        expect(lifecycle.calls.inspection.map(call => call.launched)).toEqual([['neural-link']]);
    });

    test('a remote seat keeps repository and plane credentials distinct through readiness and spawn', async () => {
        const
            events           = [],
            repositoryPat    = 'ghp_exact_repository_pat',
            planePat         = 'glpat_exact_plane_pat',
            agents           = remoteRepoAgent('a'),
            lifecycle        = makeLifecycle({agents, credentials: {a: repositoryPat}, events}),
            tenantService    = makeTenantService({events, credential: planePat}),
            ensureRepo       = makeEnsureRepo('/managed/a/neomjs-neo', events),
            prepareWorkspace = makePrepareWorkspace(events);

        await startAgentProvisioned({
            lifecycleService  : lifecycle,
            tenantService,
            agentId           : 'a',
            managedRoot       : '/managed',
            agentosRuntimeRoot: '/installed/neo',
            ensureRepo,
            prepareWorkspace
        });

        expect(events).toEqual([
            'credential',
            'resolve-tenant',
            'plane-credential',
            'capability',
            'probe',
            'ensure',
            'prepare',
            'inspect',
            'start'
        ]);
        expect(lifecycle.calls.credential).toEqual(['a']);
        expect(lifecycle.calls.capability).toEqual([{
            agent  : agents.a,
            options: {mainCheckout: '/installed/neo', nodePath: undefined}
        }]);
        expect(tenantService.calls.resolve).toEqual(['tenant-a']);
        expect(tenantService.calls.credential).toEqual(['tenant-a']);
        expect(tenantService.calls.probe).toEqual([{
            tenantId        : 'tenant-a',
            credential      : planePat,
            expectedIdentity: '@a',
            servedPlane     : true
        }]);
        expect(prepareWorkspace.calls[0].mcpTarget).toEqual({
            kind            : 'tenant',
            credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN',
            resources       : {
                'memory-core'   : {url: 'https://tenant.example.com/mc/mcp'},
                'knowledge-base': {url: 'https://tenant.example.com/kb/mcp'}
            }
        });
        expect(prepareWorkspace.calls[0].remoteMcpCapability).toEqual({
            harnessType     : 'codex',
            binaryPath      : '/bin/harness',
            launchBinaryPath: '/bin/harness'
        });
        expect(lifecycle.calls.inspection).toEqual([{
            agent       : agents.a,
            binaryPath  : '/bin/harness',
            repoPath    : '/managed/a/neomjs-neo',
            instanceHome: '/instances/a',
            launched    : [],
            mcpMatrix   : {
                'memory-core'    : true,
                'knowledge-base' : true,
                'neural-link'    : true,
                'github-workflow': false,
                'gitlab-workflow': false
            },
            mcpPlan: buildPreparedMcpPlan(prepareWorkspace.calls[0], {
                'memory-core'    : true,
                'knowledge-base' : true,
                'neural-link'    : true,
                'github-workflow': false,
                'gitlab-workflow': false
            }),
            mcpTarget: {
                kind     : 'tenant',
                resources: {
                    'memory-core'   : {url: 'https://tenant.example.com/mc/mcp'},
                    'knowledge-base': {url: 'https://tenant.example.com/kb/mcp'}
                }
            }
        }]);
        expect(lifecycle.calls.start).toEqual([{
            id  : 'a',
            opts: {
                startSignal           : lifecycle.calls.signals[0],
                cwd                   : '/managed/a/neomjs-neo',
                resolvedCredential    : repositoryPat,
                resolvedResidentMcpEnv: {},
                gitIdentity           : {name: 'Seat Agent', email: 'seat@example.test'},
                resolvedMcpCredential : planePat,
                resolvedMcpEndpoint   : 'https://tenant.example.com',
                remoteMcpCapability   : {
                    harnessType     : 'codex',
                    binaryPath      : '/bin/harness',
                    launchBinaryPath: '/bin/harness'
                }
            }
        }])
    });

    test('a tenant Start retains the complete authenticated bootstrap target before preparation', async () => {
        const plane         = {id: 'tenant-bootstrap-plane', dataRoot: '/tenant/accepted-store'},
              target        = {planeId: plane.id, dataRoot: plane.dataRoot},
              lifecycle     = makeLifecycle({agents: remoteRepoAgent('a')}),
              tenantService = makeTenantService({readiness: {ok: true, resources: {
                  'memory-core': {ok: true, identity: '@a', plane}, 'knowledge-base': {ok: true, plane}
              }}}),
              prepare = makePrepareWorkspace();

        await startAgentProvisioned({lifecycleService: lifecycle, tenantService, agentId: 'a', managedRoot: '/managed',
            ensureRepo: makeEnsureRepo(), prepareWorkspace: args => {
                plane.id = 'changed-after-proof';
                plane.dataRoot = '/changed-after-proof';
                return prepare(args)
            }});

        expect(tenantService.calls.probe).toEqual([{tenantId: 'tenant-a', credential: 'glpat_exact_plane_credential',
            expectedIdentity: '@a', servedPlane: true}]);
        expect(lifecycle.calls.start[0].opts.resolvedMcpTarget).toEqual(target);
        expect(Object.isFrozen(lifecycle.calls.start[0].opts.resolvedMcpTarget)).toBe(true)
    });

    test('a tenant without optional plane proof keeps ordinary readiness and carries no target', async () => {
        for (const failedPlaneRead of [false, true]) {
            const lifecycle     = makeLifecycle({agents: remoteRepoAgent('a')}),
                  tenantService = makeTenantService(),
                  probe         = tenantService.probeSeatCredential;

            tenantService.probeSeatCredential = async args => {
                const readiness = await probe(args);
                return args.servedPlane && failedPlaneRead ? {ok: false, resources: {
                    'memory-core'   : {ok: true, identity: '@a', plane: {id: 'discarded-plane', dataRoot: '/discarded'}},
                    'knowledge-base': {ok: false, plane: {id: 'discarded-plane', dataRoot: '/discarded'}}
                }} : readiness
            };
            await startAgentProvisioned({lifecycleService: lifecycle, tenantService, agentId: 'a', managedRoot: '/managed',
                ensureRepo: makeEnsureRepo(), prepareWorkspace: makePrepareWorkspace()});

            expect(tenantService.calls.probe).toEqual([
                {tenantId: 'tenant-a', credential: 'glpat_exact_plane_credential', expectedIdentity: '@a', servedPlane: true},
                ...(failedPlaneRead ? [{tenantId: 'tenant-a', credential: 'glpat_exact_plane_credential', expectedIdentity: '@a'}] : [])
            ]);
            expect(lifecycle.calls.start).toHaveLength(1);
            expect(lifecycle.calls.start[0].opts).not.toHaveProperty('resolvedMcpTarget')
        }
    });

    test('remote readiness binds the provider AgentIdentity, not the per-instance fleet id', async () => {
        const agents = remoteRepoAgent('codex-2');

        agents['codex-2'].githubUsername = 'neo-gpt';

        const
            lifecycle        = makeLifecycle({agents}),
            tenantService    = makeTenantService(),
            ensureRepo       = makeEnsureRepo('/managed/codex-2/neomjs-neo'),
            prepareWorkspace = makePrepareWorkspace();

        await startAgentProvisioned({
            lifecycleService: lifecycle,
            tenantService,
            agentId         : 'codex-2',
            managedRoot     : '/managed',
            ensureRepo,
            prepareWorkspace
        });

        expect(tenantService.calls.probe).toEqual([{
            tenantId        : 'tenant-a',
            credential      : 'glpat_exact_plane_credential',
            expectedIdentity: '@neo-gpt',
            servedPlane     : true
        }])
    });

    test('a remote seat carries its own PAT to the spawn, never its plane bearer in its place', async () => {
        const
            agents           = remoteRepoAgent('a'),
            lifecycle        = makeLifecycle({agents, credentials: {a: 'ghp_seat_only'}}),
            tenantService    = makeTenantService({credential: 'glpat_plane_only'}),
            ensureRepo       = makeEnsureRepo('/managed/a/neomjs-neo'),
            prepareWorkspace = makePrepareWorkspace();

        await startAgentProvisioned({
            lifecycleService: lifecycle,
            tenantService,
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo,
            prepareWorkspace
        });

        expect(lifecycle.calls.credential).toEqual(['a']);
        expect(lifecycle.calls.start).toEqual([{
            id  : 'a',
            opts: {
                startSignal           : lifecycle.calls.signals[0],
                cwd                   : '/managed/a/neomjs-neo',
                resolvedCredential    : 'ghp_seat_only',
                resolvedResidentMcpEnv: {},
                gitIdentity           : {name: 'Seat Agent', email: 'seat@example.test'},
                resolvedMcpCredential : 'glpat_plane_only',
                resolvedMcpEndpoint   : 'https://tenant.example.com',
                remoteMcpCapability   : {
                    harnessType     : 'codex',
                    binaryPath      : '/bin/harness',
                    launchBinaryPath: '/bin/harness'
                }
            }
        }])
    });

    test('a remote seat without a managed repo rejects before credential, capability, tenant, or filesystem work', async () => {
        const
            lifecycle        = makeLifecycle({
                agents: {
                    a: {
                        id       : 'a', harnessType: 'codex', metadata: {},
                        mcpTarget: {kind: 'tenant', tenantId: 'tenant-a'}
                    }
                },
                credentials: {a: 'ghp_x'}
            }),
            tenantService    = makeTenantService(),
            ensureRepo       = makeEnsureRepo(),
            prepareWorkspace = makePrepareWorkspace();

        await expect(startAgentProvisioned({
            lifecycleService: lifecycle,
            tenantService,
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo,
            prepareWorkspace
        })).rejects.toThrow(/requires a managed repo/);

        expect(lifecycle.calls.credential).toEqual([]);
        expect(lifecycle.calls.capability).toEqual([]);
        expect(tenantService.calls.resolve).toEqual([]);
        expect(tenantService.calls.credential).toEqual([]);
        expect(tenantService.calls.probe).toEqual([]);
        expect(ensureRepo.calls).toEqual([]);
        expect(prepareWorkspace.calls).toEqual([]);
        expect(lifecycle.calls.start).toEqual([])
    });

    test('every remote admission failure leaves checkout, workspace, and spawn untouched', async () => {
        const scenarios = [{
            name       : 'unavailable tenant',
            credentials: {},
            tenant     : {resolved: false},
            error      : /tenant 'tenant-a' is unavailable/
        }, {
            name       : 'missing plane credential',
            credentials: {a: 'ghp_x'},
            tenant     : {credential: null},
            error      : /tenant 'tenant-a' has no plane credential/
        }, {
            name           : 'unsupported installed capability',
            credentials    : {a: 'ghp_x'},
            tenant         : {},
            capabilityError: new Error('missing remote grammar'),
            error          : /missing remote grammar/
        }, {
            name       : 'one plane not ready',
            credentials: {a: 'ghp_x'},
            tenant     : {
                readiness: {
                    ok       : false,
                    status   : 503,
                    resources: {
                        'memory-core'   : {ok: true, status: 200},
                        'knowledge-base': {ok: false, status: 503}
                    }
                }
            },
            error: /credential readiness failed/
        }];

        for (const scenario of scenarios) {
            const
                lifecycle        = makeLifecycle({
                    agents         : remoteRepoAgent('a'),
                    credentials    : scenario.credentials,
                    capabilityError: scenario.capabilityError
                }),
                tenantService    = makeTenantService(scenario.tenant),
                ensureRepo       = makeEnsureRepo(),
                prepareWorkspace = makePrepareWorkspace();

            await expect(startAgentProvisioned({
                lifecycleService: lifecycle,
                tenantService,
                agentId         : 'a',
                managedRoot     : '/managed',
                ensureRepo,
                prepareWorkspace
            }), scenario.name).rejects.toThrow(scenario.error);

            expect(ensureRepo.calls, scenario.name).toEqual([]);
            expect(prepareWorkspace.calls, scenario.name).toEqual([]);
            expect(lifecycle.calls.start, scenario.name).toEqual([])
        }
    });

    test('a declared model the harness\'s complete catalog lacks refuses before anything changes, and the seat says why', async () => {
        const
            agents    = repoAgent('a'),
            lifecycle = makeLifecycle({agents}),
            ensure    = makeEnsureRepo('/managed/a/neomjs-neo'),
            seatModel = new Map(),
            catalog   = state => async ({agent}) => ({state, models: [{id: 'gpt-6-luna', slug: 'gpt-6-luna', efforts: ['low', 'max']}], reason: state === 'complete' ? null : 'rate limited', agent});

        lifecycle.setSeatModel = (id, outcome) => outcome ? seatModel.set(id, outcome) : seatModel.delete(id);
        Object.assign(agents.a, {model: 'gpt-6-astra', reasoningEffort: 'ultra'});

        await expect(startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed', ensureRepo: ensure, readModelCatalog: catalog('complete')}))
            .rejects.toMatchObject({code: 'FLEET_SEAT_MODEL_UNAVAILABLE', message: expect.stringContaining('cannot start: model gpt-6-astra is not available. Nothing was cloned or configured and the harness did not start.')});
        expect([ensure.calls.length, lifecycle.calls.start.length], 'nothing cloned, nothing spawned').toEqual([0, 0]);
        expect(seatModel.get('a')).toEqual({state: 'refused', model: 'gpt-6-astra', reasoningEffort: 'ultra', reason: 'model gpt-6-astra is not available'});

        // a read that could not say refuses nothing: the start goes on, and the seat records the read's state
        await startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed', ensureRepo: ensure, prepareWorkspace: makePrepareWorkspace(), readModelCatalog: catalog('partial'), agentosRuntimeRoot: '/installed/neo'});
        expect(lifecycle.calls.start).toHaveLength(1);
        expect(seatModel.get('a')).toMatchObject({state: 'partial', reason: 'rate limited'});
    });

    test('a seat\'s model refusal belongs to its latest start: a later start never inherits it', async () => {
        const
            agents    = repoAgent('a'),
            lifecycle = makeLifecycle({agents}),
            seatModel = new Map(),
            refusing  = async () => ({state: 'complete', models: [{id: 'gpt-6-luna', slug: 'gpt-6-luna', efforts: ['low']}], reason: null}),
            start     = options => startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed', ensureRepo: makeEnsureRepo('/managed/a/neomjs-neo'), readModelCatalog: refusing, ...options});

        lifecycle.setSeatModel = (id, outcome) => outcome ? seatModel.set(id, outcome) : seatModel.delete(id);
        Object.assign(agents.a, {model: 'gpt-6-astra'});

        await expect(start()).rejects.toMatchObject({code: 'FLEET_SEAT_MODEL_UNAVAILABLE'});
        expect(seatModel.get('a')?.state).toBe('refused');

        // refused before the model is read: the seat says nothing about its model, never the earlier refusal
        await expect(start({resolveGitIdentity: async () => ({state: 'missing', reason: 'no commit identity declared'})}))
            .rejects.toMatchObject({code: 'FLEET_SEAT_GIT_IDENTITY_MISSING'});
        expect(seatModel.has('a'), 'cleared by the start that never read a catalog').toBe(false);

        await expect(start()).rejects.toMatchObject({code: 'FLEET_SEAT_MODEL_UNAVAILABLE'});

        // the declaration withdrawn: the start runs, and no refusal outlives it
        agents.a.model = null;
        await start({prepareWorkspace: makePrepareWorkspace(), agentosRuntimeRoot: '/installed/neo'});
        expect([lifecycle.calls.start.length, seatModel.has('a')]).toEqual([1, false]);
    });

    test('a declared compact window goes into the prepared checkout before the spawn; a seat without one writes nothing (#2501)', async () => {
        const
            agents    = repoAgent('a'),
            events    = [],
            lifecycle = makeLifecycle({agents, events, startHandler: () => { events.push('start'); return {id: 'a', state: 'running'} }}),
            start     = () => startAgentProvisioned({
                lifecycleService     : lifecycle, agentId: 'a', managedRoot: '/managed', agentosRuntimeRoot: '/installed/neo',
                ensureRepo           : makeEnsureRepo('/managed/a/neomjs-neo'), prepareWorkspace: makePrepareWorkspace(),
                convergeCompactWindow: async options => { events.push(options); return true }
            });

        await start();
        expect(events.some(event => event?.repoRoot)).toBe(false);

        events.length = 0;
        agents.a.compactWindow = 850000;
        await start();

        const written = events.findIndex(event => event?.repoRoot);

        expect(events[written]).toEqual({repoRoot: '/managed/a/neomjs-neo', compactWindow: 850000});
        expect(events.indexOf('start'), 'the harness starts on it').toBeGreaterThan(written)
    });

    test('a default start reads and keeps the catalog for the running seat\'s first Change; a family Fleet does not configure this way keeps none', async () => {
        const kept = new Map();

        for (const harnessType of ['codex', 'claude-desktop']) {
            const
                agents    = repoAgent(harnessType),
                lifecycle = makeLifecycle({agents}),
                reads     = [];

            lifecycle.setSeatCatalog = (id, catalog) => kept.set(id, catalog);
            lifecycle.setSeatModel   = (id, outcome) => { if (outcome) throw new Error('nothing was declared') };
            Object.assign(agents[harnessType], {harnessType});

            await startAgentProvisioned({
                lifecycleService  : lifecycle,
                agentId           : harnessType,
                managedRoot       : '/managed',
                ensureRepo        : makeEnsureRepo(`/managed/${harnessType}/neomjs-neo`),
                prepareWorkspace  : makePrepareWorkspace(),
                agentosRuntimeRoot: '/installed/neo',
                readModelCatalog  : async args => {
                    reads.push(args.agent.id);
                    return harnessType === 'codex' ? {state: 'complete', models: [{id: 'gpt-6-luna', slug: 'gpt-6-luna', efforts: ['high']}], reason: null} : {state: 'unsupported', models: [], reason: 'set per session in the app'}
                }
            });

            expect([reads, lifecycle.calls.start.length], harnessType).toEqual([[harnessType], 1])
        }

        expect([...kept.keys()]).toEqual(['codex']);
        expect(kept.get('codex').models.map(model => model.id)).toEqual(['gpt-6-luna']);
    });

    test('a Claude Desktop Start reserves launch admission before preparing, then hands its grants to the rows and its generation to the spawn', async () => {
        const run = async (harnessType, events = []) => {
            const
                agents    = repoAgent('seat'),
                lifecycle = makeLifecycle({agents, events}),
                prepare   = makePrepareWorkspace(events);

            agents.seat.harnessType = harnessType;

            await startAgentProvisioned({
                lifecycleService  : lifecycle,
                agentId           : 'seat',
                managedRoot       : '/managed',
                ensureRepo        : makeEnsureRepo('/managed/seat/neomjs-neo'),
                prepareWorkspace  : prepare,
                agentosRuntimeRoot: '/installed/neo'
            });

            return {events, lifecycle, prepare}
        };

        const {events, lifecycle, prepare} = await run('claude-desktop');

        expect(lifecycle.calls.profile).toEqual(['seat']);
        expect(events.indexOf('reserve')).toBeLessThan(events.indexOf('prepare'));
        // the attempt's revocation mark is read before anything is awaited, and the reservation is held to it
        expect(events.indexOf('mark')).toBeLessThan(events.indexOf('credential'));
        expect(lifecycle.calls.reserve[0].since).toBe(5);
        // the registry whose definition changes the issuer follows from here on
        expect(lifecycle.calls.reserve[0].registry).toEqual(expect.objectContaining({getDefinition: expect.any(Function)}));
        expect(prepare.calls[0].launchAdmission).toEqual({issuer: 'http://127.0.0.1:47123', identity: 'seat', grants: {'memory-core': 'grant-mc'}});
        expect(lifecycle.calls.start[0].opts.launchAdmission).toEqual({
            generation: 'generation-seat',
            plan      : expect.any(Array),
            owners    : {
                pat  : expect.objectContaining({credential: 'seat-pat'}),
                plane: expect.objectContaining({binding: expect.objectContaining({kind: 'seat-plane-bearer', agentId: 'seat', endpoint: DEFAULT_PLANE_BASE})})
            }
        });
        expect(lifecycle.calls.revoke).toEqual([]);

        // every other family neither probes a profile nor reserves a grant
        const codex = await run('codex');

        expect([codex.lifecycle.calls.profile, codex.lifecycle.calls.mark, codex.lifecycle.calls.reserve, codex.prepare.calls[0].launchAdmission, codex.lifecycle.calls.start[0].opts.launchAdmission])
            .toEqual([[], [], [], undefined, undefined])
        expect(codex.lifecycle.calls.antigravityContext).toEqual([])
    });

    test('a Claude Desktop Start holds its reservation to the mark the managed Start read where it began', async () => {
        const
            agents    = repoAgent('seat'),
            lifecycle = makeLifecycle({agents});

        agents.seat.harnessType = 'claude-desktop';

        await startAgentProvisioned({
            lifecycleService  : lifecycle,
            agentId           : 'seat',
            managedRoot       : '/managed',
            ensureRepo        : makeEnsureRepo('/managed/seat/neomjs-neo'),
            prepareWorkspace  : makePrepareWorkspace(),
            agentosRuntimeRoot: '/installed/neo',
            admissionMark     : 2
        });

        expect([lifecycle.calls.mark, lifecycle.calls.reserve[0].since]).toEqual([[], 2])
    });

    test('Antigravity resolves its context first, excludes before prepare, and binds the supplied project against the selected runtime', async () => {
        const
            events             = [], agents = repoAgent('seat'), targetRepoRoot = '/managed/seat/neomjs-neo',
            project            = {id: '154e7ad7-ab8c-4445-bd6b-9ac6bdddcd0f', name: 'seat', root: targetRepoRoot},
            binaryPath         = '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
            processEnvironment = {HOME: '/instances/seat', PATH: '/usr/bin'},
            context            = {
                capability: {
                    harnessType  : 'antigravity', binaryPath, launchBinaryPath: binaryPath,
                    nativeRuntime: {available: true, binaryPath, fingerprints: ANTIGRAVITY_RUNTIME_FIXTURE}
                },
                processEnvironment,
                registryDirectory: '/native/config/projects'
            },
            exclusion = {repoRoot: targetRepoRoot, paths: ['.agents/mcp_config.json', 'GEMINI.md'], verified: true},
            bindCalls = [], probeCalls = [], nativeCalls = [],
            lifecycle = makeLifecycle({
                agents,
                events,
                antigravityContext: context,
                startHandler      : async (id, opts) => {
                    const binding = await opts.bindAntigravityProject({
                        id, pid: 4242, pidStartedAt: 'pid-birth-4242', instanceHome: '/instances/seat',
                        cwd: targetRepoRoot, signal: opts.startSignal
                    });
                    return {id, running: true, state: 'running', cwd: opts.cwd, pid: 4242, startedAt: '2026-10-01T20:00:00.000Z', binding}
                }
            });

        agents.seat.harnessType = 'antigravity';

        const ensureRepo = makeEnsureRepo(targetRepoRoot, events), prepareWorkspace = makePrepareWorkspace(events, {antigravityProject: project}),
              status     = await startAgentProvisioned({
                  lifecycleService     : lifecycle,
                  agentId              : 'seat',
                  managedRoot          : '/managed',
                  ensureRepo,
                  prepareWorkspace,
                  prepareNativeWake    : async input => {events.push('native'); nativeCalls.push(input); return {state:'prepared'}},
                  agentosRuntimeRoot   : '/installed/neo',
                  excludeWorkspaceFiles: input => {events.push('exclude'); expect(input).toEqual({targetRepoRoot}); return exclusion},
                  bindProject          : async args => {
                      bindCalls.push(args);
                      return args.verifyNativeCapability({
                          profileDirectory      : '/instances/seat',
                          project               : args.project,
                          registeredProjectProof: {verified: true, profileDirectory: '/instances/seat', projectId: project.id, projectName: project.name, projectRoot: project.root},
                          browserProduct        : 'Chrome/128.0.0.0'
                      })
                  },
                  probeAntigravityRuntimeFn: async args => {
                      probeCalls.push(args);
                      return {available: true, binaryPath, fingerprints: ANTIGRAVITY_RUNTIME_FIXTURE}
                  }
              });

        expect(events.indexOf('antigravity-context')).toBeLessThan(events.indexOf('credential'));
        expect(events.indexOf('exclude')).toBeLessThan(events.indexOf('prepare'));
        expect(events.indexOf('prepare')).toBeLessThan(events.indexOf('start'));
        expect(events.indexOf('native')).toBeGreaterThan(events.indexOf('prepare'));
        expect(events.indexOf('native')).toBeLessThan(events.indexOf('start'));
        expect(nativeCalls).toEqual([{
            agent             : agents.seat,
            instanceHome      : '/instances/seat',
            workspaceRoot     : targetRepoRoot,
            configDir         : '/native/config',
            antigravityProject: project,
            appDataDir        : '/instances/seat/.gemini/antigravity'
        }]);
        expect(status.nativeWakePreparation).toEqual({state:'prepared'});
        expect(lifecycle.calls.profile).toEqual(['seat']);
        expect(lifecycle.calls.reserve).toHaveLength(1);
        expect(lifecycle.calls.capability).toEqual([]); // the selected Start context already proved the runtime
        expect(prepareWorkspace.calls[0].antigravityStart).toEqual({
            capability: context.capability, processEnvironment, registryDirectory: context.registryDirectory, exclusion
        });
        expect(status.binding).toMatchObject({verified: true, projectId: project.id, projectName: project.name, projectRoot: project.root});
        expect(lifecycle.calls.start[0].opts).toMatchObject({
            cwd                       : targetRepoRoot,
            remoteMcpCapability       : context.capability,
            resolvedProcessEnvironment: processEnvironment,
            launchAdmission           : {generation: 'generation-seat'}
        });
        expect(typeof lifecycle.calls.start[0].opts.bindAntigravityProject).toBe('function');
        expect(bindCalls).toHaveLength(1);
        expect(bindCalls[0]).toMatchObject({
            profileDirectory : '/instances/seat',
            expectedProcess  : {pid: 4242, startedAt: 'pid-birth-4242'},
            project,
            registryDirectory: context.registryDirectory
        });
        expect(typeof bindCalls[0].verifyProfileListener).toBe('function');
        expect(probeCalls).toEqual([{selectedBinaryPath: binaryPath}])
    });

    /**
     * @summary An Antigravity seat Start whose lifecycle answers each attempt from `answers` (an Error refuses it) and
     * grants the binding retries `retryFor` returns.
     */
    async function startWithBindingAnswers({answers, retryFor}) {
        const
            agents         = repoAgent('seat'),
            targetRepoRoot = '/managed/seat/neomjs-neo',
            project        = {id: '154e7ad7-ab8c-4445-bd6b-9ac6bdddcd0f', name: 'seat', root: targetRepoRoot},
            resolved       = [], granted = [], recorded = [],
            lifecycle      = makeLifecycle({agents, startHandler: async (id, opts) => {
                const answer = answers[lifecycle.calls.start.length - 1];

                if (answer instanceof Error) throw answer;
                return {id, running: true, state: 'running', cwd: opts.cwd, pid: 4242, startedAt: '2026-10-01T20:00:00.000Z'}
            }}),
            resolve        = lifecycle.resolveAntigravityStartContext;

        agents.seat.harnessType = 'antigravity';
        lifecycle.resolveAntigravityStartContext = async (agent, retry) => { resolved.push(retry); return resolve(agent) };
        lifecycle.harnessBindingRetry            = error => { granted.push(error); return retryFor(error) };
        lifecycle.recordHarnessBindingRefusal    = async retry => { recorded.push(retry); return {rejected: true} };

        const result = await startAgentProvisioned({
            lifecycleService     : lifecycle,
            agentId              : 'seat',
            managedRoot          : '/managed',
            ensureRepo           : makeEnsureRepo(targetRepoRoot),
            prepareWorkspace     : makePrepareWorkspace(undefined, {antigravityProject: project}),
            agentosRuntimeRoot   : '/installed/neo',
            excludeWorkspaceFiles: () => ({repoRoot: targetRepoRoot, paths: [], verified: true})
        }).catch(error => error);

        return {result, lifecycle, resolved, granted, recorded}
    }

    const
        bindingFailure = (generationId, code) => Object.assign(new Error(`binding refused (${code})`), {
            code: 'ANTIGRAVITY_BINDING_FAILED', harnessBindingRefusal: {family: 'antigravity', generationId, code}
        }),
        RETRY          = Object.freeze({family: 'antigravity', refusedGenerationId: 'new', code: 'route-mismatch', weight: 'late', generationId: 'proven'});

    test('a binding a new build refused runs the Start once more on the proven build, which counts the refusal when it binds', async () => {
        const
            refusal                                          = bindingFailure('new', 'route-mismatch'),
            {result, lifecycle, resolved, granted, recorded} = await startWithBindingAnswers({answers: [refusal, 'bound'], retryFor: () => RETRY});

        expect(result).toMatchObject({id: 'seat', state: 'running'});
        expect(lifecycle.calls.start).toHaveLength(2);
        expect(lifecycle.calls.reserve, 'each attempt reserves its own launch').toHaveLength(2);
        expect(resolved).toEqual([null, RETRY]);
        expect(granted).toEqual([refusal]);
        expect(recorded).toEqual([RETRY])
    });

    test('a refused retry is final: its error answers the Start, and nothing counts against either build', async () => {
        const
            second                                 = bindingFailure('proven', 'route-mismatch'),
            {result, lifecycle, granted, recorded} = await startWithBindingAnswers({answers: [bindingFailure('new', 'route-mismatch'), second], retryFor: () => RETRY});

        expect(result).toBe(second);
        expect(lifecycle.calls.start).toHaveLength(2);
        expect(granted, 'the retry\'s own refusal is never offered another').toHaveLength(1);
        expect(recorded).toEqual([])
    });

    test('a refusal the lifecycle grants no retry answers the Start unchanged', async () => {
        const
            refusal                                 = bindingFailure('new', 'canceled'),
            {result, lifecycle, resolved, recorded} = await startWithBindingAnswers({answers: [refusal], retryFor: () => null});

        expect(result).toBe(refusal);
        expect(lifecycle.calls.start).toHaveLength(1);
        expect(resolved).toEqual([null]);
        expect(recorded).toEqual([])
    });

    test('explicit trialGenerationId runs the waiting build on attempt 1, and retries on proven without trialGenerationId when binding fails (#2410)', async () => {
        const
            agents         = repoAgent('seat'),
            targetRepoRoot = '/managed/seat/neomjs-neo',
            project        = {id: '154e7ad7-ab8c-4445-bd6b-9ac6bdddcd0f', name: 'seat', root: targetRepoRoot},
            trialId        = 'd'.repeat(64),
            resolveArgs    = [],
            recorded       = [],
            refusal        = bindingFailure(trialId, 'route-mismatch'),
            retry          = Object.freeze({family: 'antigravity', refusedGenerationId: trialId, code: 'route-mismatch', weight: 'late', generationId: 'a'.repeat(64)}),
            lifecycle      = makeLifecycle({agents, startHandler: async (id, opts) => {
                if (lifecycle.calls.start.length === 1) throw refusal;
                return {id, running: true, state: 'running', cwd: opts.cwd, pid: 4242, startedAt: '2026-10-01T20:00:00.000Z'}
            }}),
            baseResolve    = lifecycle.resolveAntigravityStartContext;

        agents.seat.harnessType = 'antigravity';
        lifecycle.resolveAntigravityStartContext = async (agent, retryArg, opts) => {
            resolveArgs.push({retry: retryArg ?? null, trialGenerationId: opts?.trialGenerationId ?? null});
            return baseResolve(agent)
        };
        lifecycle.harnessBindingRetry         = () => retry;
        lifecycle.recordHarnessBindingRefusal = async granted => { recorded.push(granted); return {rejected: true} };

        const status = await startAgentProvisioned({
            lifecycleService     : lifecycle,
            agentId              : 'seat',
            managedRoot          : '/managed',
            trialGenerationId    : trialId,
            ensureRepo           : makeEnsureRepo(targetRepoRoot),
            prepareWorkspace     : makePrepareWorkspace(undefined, {antigravityProject: project}),
            agentosRuntimeRoot   : '/installed/neo',
            excludeWorkspaceFiles: () => ({repoRoot: targetRepoRoot, paths: [], verified: true})
        });

        expect(status).toMatchObject({id: 'seat', state: 'running'});
        expect(resolveArgs).toEqual([
            {retry: null, trialGenerationId: trialId},
            {retry, trialGenerationId: null}
        ]);
        expect(recorded).toEqual([retry])
    });

    test('Antigravity refuses project binding when the selected runtime fingerprint changes during the same Start', async () => {
        const
            agents     = repoAgent('seat'), targetRepoRoot = '/managed/seat/neomjs-neo',
            project    = {id: '154e7ad7-ab8c-4445-bd6b-9ac6bdddcd0f', name: 'seat', root: targetRepoRoot},
            binaryPath = '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
            context    = {
                capability: {
                    harnessType  : 'antigravity', binaryPath, launchBinaryPath: binaryPath,
                    nativeRuntime: {available: true, binaryPath, fingerprints: ANTIGRAVITY_RUNTIME_FIXTURE}
                },
                processEnvironment: {HOME: '/instances/seat', PATH: '/usr/bin'},
                registryDirectory : '/native/config/projects'
            },
            changedFingerprint = {...ANTIGRAVITY_RUNTIME_FIXTURE, appAsarSha256: 'c'.repeat(64)},
            bindCalls = [], lifecycle = makeLifecycle({
                agents,
                antigravityContext: context,
                startHandler      : async (id, opts) => ({
                    id, running: true, state: 'running', cwd: opts.cwd, pid: 4242,
                    binding: await opts.bindAntigravityProject({
                        id, pid: 4242, pidStartedAt: 'pid-birth-4242', instanceHome: '/instances/seat',
                        cwd: targetRepoRoot, signal: opts.startSignal
                    })
                })
            });

        agents.seat.harnessType = 'antigravity';

        const status = await startAgentProvisioned({
            lifecycleService     : lifecycle,
            agentId              : 'seat',
            managedRoot          : '/managed',
            ensureRepo           : makeEnsureRepo(targetRepoRoot),
            prepareWorkspace     : makePrepareWorkspace([], {antigravityProject: project}),
            agentosRuntimeRoot   : '/installed/neo',
            excludeWorkspaceFiles: () => ({repoRoot: targetRepoRoot, verified: true}),
            bindProject          : async args => {
                bindCalls.push(args);
                return args.verifyNativeCapability({
                    profileDirectory      : '/instances/seat',
                    project               : args.project,
                    registeredProjectProof: {
                        verified : true, profileDirectory: '/instances/seat',
                        projectId: project.id, projectName: project.name, projectRoot: project.root
                    },
                    browserProduct: 'Chrome/128.0.0.0'
                })
            },
            probeAntigravityRuntimeFn: async () => ({available: true, binaryPath, fingerprints: changedFingerprint})
        });

        expect(status.binding).toMatchObject({verified: false, reason: 'runtime-changed-during-start'});
        expect(bindCalls).toHaveLength(1);
        expect(lifecycle.calls.start).toHaveLength(1)
    });

    test('Antigravity Stop during preparation revokes its reservation without invoking project binding or Start', async () => {
        const controller = new AbortController(), events = [], agents = repoAgent('seat'),
              project    = {id: '154e7ad7-ab8c-4445-bd6b-9ac6bdddcd0f', name: 'seat', root: '/managed/seat/neomjs-neo'},
              lifecycle  = makeLifecycle({agents, events}), basePrepare = makePrepareWorkspace(events, {antigravityProject: project}),
              bindings   = [];
        agents.seat.harnessType = 'antigravity';

        const status = await startAgentProvisioned({
            lifecycleService     : lifecycle,
            agentId              : 'seat',
            managedRoot          : '/managed',
            startSignal          : controller.signal,
            ensureRepo           : makeEnsureRepo(project.root, events),
            excludeWorkspaceFiles: () => ({repoRoot: project.root, verified: true}),
            prepareWorkspace     : async args => {
                const prepared = await basePrepare(args);
                controller.abort();
                return prepared
            },
            bindProject: async args => {bindings.push(args); return {verified: true}}
        });

        expect(status).toMatchObject({state: 'stopped', canceled: true});
        expect(bindings).toEqual([]);
        expect(lifecycle.calls.start).toEqual([]);
        expect(lifecycle.calls.revoke).toEqual([{id: 'seat', reason: 'stop-requested', generation: 'generation-seat'}])
    });

    test('a Claude Desktop seat\'s rows redeem its PAT from the registry, proved as the seat\'s own account even when a Git identity is declared', async () => {
        const
            agents    = repoAgent('seat'),
            lifecycle = makeLifecycle({agents}),
            proofs    = [];

        Object.assign(agents.seat, {harnessType: 'claude-desktop', gitName: 'Seat Agent', gitEmail: 'seat@example.test'});

        await startAgentProvisioned({
            lifecycleService  : lifecycle,
            agentId           : 'seat',
            managedRoot       : '/managed',
            ensureRepo        : makeEnsureRepo('/managed/seat/neomjs-neo'),
            prepareWorkspace  : makePrepareWorkspace(),
            agentosRuntimeRoot: '/installed/neo',
            proveForgeAccount : async args => { proofs.push(args); return {ok: args.credential === FIXTURE_PAT} }
        });

        const {owners} = lifecycle.calls.start[0].opts.launchAdmission;

        expect(proofs, 'the Start itself takes the declaration').toEqual([]);

        lifecycle.calls.credential.length = 0;
        expect(owners.pat.resolve()).toBe(FIXTURE_PAT);
        expect(lifecycle.calls.credential, 'read from the registry when redeemed, never kept').toEqual(['seat']);

        expect(await owners.pat.prove('ghp_another_account')).toEqual({ok: false});
        expect(proofs).toEqual([{agent: expect.objectContaining({id: 'seat', githubUsername: 'seat', gitName: 'Seat Agent'}), credential: 'ghp_another_account'}])
    });

    test('a Claude Desktop seat on a tenant redeems its plane credential from that tenant, proved as its Start proves it', async () => {
        const
            agents        = remoteRepoAgent('seat'),
            lifecycle     = makeLifecycle({agents, credentials: {seat: 'ghp_repository_only'}}),
            tenantService = makeTenantService({credential: 'tenant_plane_credential'});

        agents.seat.harnessType = 'claude-desktop';

        await startAgentProvisioned({
            lifecycleService  : lifecycle,
            tenantService,
            agentId           : 'seat',
            managedRoot       : '/managed',
            ensureRepo        : makeEnsureRepo('/managed/seat/neomjs-neo'),
            prepareWorkspace  : makePrepareWorkspace(),
            agentosRuntimeRoot: '/installed/neo'
        });

        const {plane} = lifecycle.calls.start[0].opts.launchAdmission.owners;

        expect(plane.credential).toBe('plane-bearer');
        expect(plane.resolve()).toBe('tenant_plane_credential');
        expect(tenantService.calls.credential.at(-1)).toBe('tenant-a');
        expect(await plane.prove('tenant_plane_credential')).toEqual({verdict: 'proved'});
        expect(tenantService.calls.probe.at(-1)).toEqual({tenantId: 'tenant-a', credential: 'tenant_plane_credential', expectedIdentity: '@seat'});

        // the Start's own acceptance: both resources answer and the Memory Core names the seat
        for (const resources of [
            {'memory-core': {ok: true, identity: '@seat'}, 'knowledge-base': {ok: false}},
            {'memory-core': {ok: true, identity: '@someone-else'}, 'knowledge-base': {ok: true}}
        ]) {
            tenantService.probeSeatCredential = async () => ({ok: true, resources});
            expect(await plane.prove('tenant_plane_credential')).toEqual({verdict: 'refused'})
        }
    });

    test('a packaged tenant Start requires matching served-plane facts before preparation and binds their owner', async () => {
        const plane = {id: 'original-plane', dataRoot: '/tenant/data'};
        for (const [kbPlane, ok] of [[null, true], [{...plane, id: 'other-plane'}, true], [{...plane}, true], [{...plane}, false]]) {
            const agents = remoteRepoAgent('seat');
            agents.seat.harnessType = 'claude-desktop';
            const lifecycle  = makeLifecycle({agents}), ensure = makeEnsureRepo(), prepare = makePrepareWorkspace();
            const generation = await runtimeFixture();
            lifecycle.installedRuntime = {...generation, generation};
            const inputOwners = {'neural-link': {binding: {kind: 'fixture'}, read: () => ({})}};
            lifecycle.captureResidentMcpInputs = () => ({environment: {}, owners: inputOwners});
            const tenantService = makeTenantService({readiness: {ok, resources: {
                'memory-core': {ok: true, identity: '@seat', plane}, 'knowledge-base': {ok: true, plane: kbPlane}
            }}});
            const start = startAgentProvisioned({lifecycleService: lifecycle, tenantService, agentId: 'seat',
                managedRoot: '/managed', ensureRepo: ensure, prepareWorkspace: prepare});
            if (ok && kbPlane?.id === plane.id) {
                await start;
                expect(lifecycle.calls.start[0].opts.launchAdmission.residentInputs).toBe(inputOwners);
                expect(lifecycle.calls.start[0].opts.launchAdmission.owners.plane.binding).toMatchObject({
                    kind    : 'tenant-bearer', agentId: 'seat', identity: 'seat', tenantId: 'tenant-a',
                    endpoint: 'https://tenant.example.com', plane
                });
            } else {
                await expect(start).rejects.toThrow(ok ? /did not prove one original plane/ : /credential readiness failed/);
                expect([ensure.calls.length, prepare.calls.length, lifecycle.calls.start.length]).toEqual([0, 0, 0]);
            }
            expect(tenantService.calls.probe[0].servedPlane).toBe(true);
            expect(tenantService.calls.probe).toHaveLength(1);
        }
    });

    test('a Claude Desktop profile another process holds, or a process table that cannot be read, refuses before anything is cloned', async () => {
        for (const profileInUse of [true, null]) {
            const
                agents    = repoAgent('seat'),
                lifecycle = makeLifecycle({agents, profileInUse}),
                ensure    = makeEnsureRepo('/managed/seat/neomjs-neo');

            agents.seat.harnessType = 'claude-desktop';

            await expect(startAgentProvisioned({lifecycleService: lifecycle, agentId: 'seat', managedRoot: '/managed', ensureRepo: ensure}), String(profileInUse))
                .rejects.toMatchObject({code: 'FLEET_SEAT_PROFILE_IN_USE', message: expect.stringContaining('Nothing was cloned or configured')});
            expect([ensure.calls.length, lifecycle.calls.reserve.length, lifecycle.calls.start.length], String(profileInUse)).toEqual([0, 0, 0])
        }
    });

    test('a Claude Desktop Start that fails after its reservation revokes it, so the rows it wrote admit nothing', async () => {
        for (const failing of ['prepare', 'start']) {
            const
                agents    = repoAgent('seat'),
                lifecycle = makeLifecycle({agents}),
                broken    = async () => { throw new Error(`${failing} broke`) };

            agents.seat.harnessType = 'claude-desktop';
            if (failing === 'start') lifecycle.start = () => { throw new Error('start broke') };

            await expect(startAgentProvisioned({
                lifecycleService  : lifecycle,
                agentId           : 'seat',
                managedRoot       : '/managed',
                ensureRepo        : makeEnsureRepo('/managed/seat/neomjs-neo'),
                prepareWorkspace  : failing === 'prepare' ? broken : makePrepareWorkspace(),
                agentosRuntimeRoot: '/installed/neo'
            }), failing).rejects.toThrow(`${failing} broke`);

            expect(lifecycle.calls.revoke, failing).toEqual([{id: 'seat', reason: 'start-failed', generation: 'generation-seat'}])
        }
    });

    test('a catalog read whose app-server outlived its signals refuses the start: the home is not free', async () => {
        const
            lifecycle = makeLifecycle({agents: repoAgent('a')}),
            ensure    = makeEnsureRepo('/managed/a/neomjs-neo');

        await expect(startAgentProvisioned({
            lifecycleService: lifecycle,
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo      : ensure,
            readModelCatalog: async () => ({state: 'unavailable', models: [], reason: 'the app-server did not exit when told to, so the seat\'s home is still in use', stillRunning: true})
        })).rejects.toMatchObject({code: 'FLEET_SEAT_HOME_IN_USE', message: expect.stringContaining('cannot start: the app-server did not exit when told to')});

        expect([ensure.calls.length, lifecycle.calls.start.length], 'nothing cloned, nothing spawned').toEqual([0, 0]);
    });

    test('while a server an earlier read started still runs in the home, the start refuses before asking for a login', async () => {
        const
            {EventEmitter} = await import('node:events'),
            lifecycle      = makeLifecycle({agents: repoAgent('held')}),
            codexHome      = deriveCodexHome({harnessType: 'codex', instanceHome: deriveAgentInstanceHome({instanceRoot: '/instances', agentId: 'held', harnessType: 'codex'})}),
            // a Configuration read whose app-server never answers and ignores both signals
            deaf           = Object.assign(new EventEmitter(), {pid: 5150, kill: () => {}, stdin: Object.assign(new EventEmitter(), {write: () => {}}), stdout: new EventEmitter()});

        await readCodexModelCatalog({binaryPath: '/opt/codex', codexHome, timeoutMs: 10, graceMs: 10, spawnFn: () => deaf});

        // the default catalog read: this fixture's homes have no login, so only the held home can refuse here
        await expect(startAgentProvisioned({lifecycleService: lifecycle, agentId: 'held', managedRoot: '/managed'}))
            .rejects.toMatchObject({code: 'FLEET_SEAT_HOME_IN_USE', message: expect.stringContaining('(pid 5150) has not exited')});
        expect(lifecycle.calls.start, 'the harness did not start beside it').toHaveLength(0);

        deaf.emit('exit', null, 'SIGKILL');
    });

    test('a raw launch seat without a repository reads its catalog, while a curated seat without a repository refuses before reading it', async () => {
        const
            rawAgents    = {a: {id: 'a', githubUsername: 'a', harnessType: 'codex', metadata: {launch: {command: 'h'}}, model: 'gpt-6-astra'}},
            rawLifecycle = makeLifecycle({agents: rawAgents}),
            kept         = [];

        rawLifecycle.setSeatCatalog = id => kept.push(id);

        await expect(startAgentProvisioned({
            lifecycleService: rawLifecycle,
            agentId         : 'a',
            managedRoot     : '/managed',
            readModelCatalog: async () => ({state: 'complete', models: [{id: 'gpt-6-luna', slug: 'gpt-6-luna', efforts: []}], reason: null})
        })).rejects.toMatchObject({code: 'FLEET_SEAT_MODEL_UNAVAILABLE'});

        expect([kept, rawLifecycle.calls.start.length]).toEqual([['a'], 0]);

        const
            curatedAgents    = {a: {id: 'a', githubUsername: 'a', harnessType: 'codex', metadata: {}, seatHome: '/managed/a', model: 'gpt-6-astra'}},
            curatedLifecycle = makeLifecycle({agents: curatedAgents});
        let catalogCalls = 0;

        for (const [planeBase, pattern] of [
            ['https://plane.example.test', /requires a managed repo/],
            [null, /the Fleet serves no plane/]
        ]) {
            await expect(startAgentProvisioned({
                lifecycleService: curatedLifecycle,
                tenantService   : makeDefaultTenantService(),
                planeBase,
                agentId         : 'a',
                managedRoot     : '/managed',
                readModelCatalog: async () => { catalogCalls++; return {state: 'complete', models: [], reason: null} }
            })).rejects.toThrow(pattern);
        }

        expect(catalogCalls).toBe(0);
        expect(curatedLifecycle.calls.start).toHaveLength(0)
    });

    test('a provisioning failure propagates and the harness is NEVER spawned (fail-closed)', async () => {
        const lifecycle = makeLifecycle({agents: repoAgent('a')}),
              boom      = async () => { throw new Error('conflict: foreign occupant'); };

        await expect(startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed', ensureRepo: boom}))
            .rejects.toThrow('conflict: foreign occupant');

        expect(lifecycle.calls.start).toHaveLength(0);
    });

    test('planner and apply rejections both propagate before start (fail-closed)', async () => {
        for (const stage of ['planner', 'apply']) {
            const
                lifecycle        = makeLifecycle({agents: repoAgent('a')}),
                prepareWorkspace = async () => { throw new Error(`${stage} rejected workspace preparation`); };

            await expect(startAgentProvisioned({
                lifecycleService: lifecycle,
                agentId         : 'a',
                managedRoot     : '/managed',
                ensureRepo      : makeEnsureRepo('/managed/a/neomjs-neo'),
                prepareWorkspace
            }), stage).rejects.toThrow(`${stage} rejected workspace preparation`);

            expect(lifecycle.calls.start, stage).toHaveLength(0)
        }
    });

    test('an installed-adapter readback rejection propagates after preparation and before spawn', async () => {
        const
            events    = [],
            lifecycle = makeLifecycle({
                agents         : remoteRepoAgent('a'),
                events,
                inspectionError: new Error('installed adapter rejected generated projection')
            }),
            ensureRepo       = makeEnsureRepo('/managed/a/neomjs-neo', events),
            prepareWorkspace = makePrepareWorkspace(events);

        await expect(startAgentProvisioned({
            lifecycleService: lifecycle,
            tenantService   : makeTenantService({events}),
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo,
            prepareWorkspace
        })).rejects.toThrow(/installed adapter rejected generated projection/);

        expect(events).toEqual([
            'credential',
            'resolve-tenant',
            'plane-credential',
            'capability',
            'probe',
            'ensure',
            'prepare',
            'inspect'
        ]);
        expect(lifecycle.calls.start).toEqual([])
    });

    test('a repo-bearing raw launch override refuses before clone, prepare, or start', async () => {
        const
            publicAgent = repoAgent('a'),
            rawAgent    = structuredClone(publicAgent);

        rawAgent.a.metadata.launch = {command: '/custom/harness'};

        const
            lifecycle        = makeLifecycle({agents: publicAgent, definitions: rawAgent}),
            ensureRepo       = makeEnsureRepo(),
            prepareWorkspace = makePrepareWorkspace();

        await expect(startAgentProvisioned({
            lifecycleService: lifecycle,
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo,
            prepareWorkspace
        })).rejects.toThrow(/raw metadata\.launch override/);

        expect(ensureRepo.calls).toHaveLength(0);
        expect(prepareWorkspace.calls).toHaveLength(0);
        expect(lifecycle.calls.start).toHaveLength(0);
    });

    test('an already-running agent short-circuits to status without provisioning or re-spawning', async () => {
        const lifecycle        = makeLifecycle({agents: repoAgent('a'), running: {a: true}}),
              ensureRepo       = makeEnsureRepo(),
              prepareWorkspace = makePrepareWorkspace(),
              status           = await startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/managed', ensureRepo, prepareWorkspace});

        expect(status.running).toBe(true);
        expect(ensureRepo.calls).toHaveLength(0);
        expect(prepareWorkspace.calls).toHaveLength(0);
        expect(lifecycle.calls.start).toHaveLength(0);
    });

    test('missing lifecycleService / agentId throw clear errors', async () => {
        await expect(startAgentProvisioned({agentId: 'a'})).rejects.toThrow(/lifecycleService/);
        await expect(startAgentProvisioned({lifecycleService: makeLifecycle()})).rejects.toThrow(/agentId/);
    });

    test('a repo-bearing agent with no managedRoot throws and never provisions or starts', async () => {
        const lifecycle  = makeLifecycle({agents: repoAgent('a')}),
              ensureRepo = makeEnsureRepo();

        await expect(startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', ensureRepo}))
            .rejects.toThrow(/managedRoot/);

        expect(ensureRepo.calls).toHaveLength(0);
        expect(lifecycle.calls.start).toHaveLength(0);
    });

    test('a relative AgentOS runtime root rejects before repo or harness effects', async () => {
        const
            lifecycle        = makeLifecycle({agents: repoAgent('a')}),
            ensureRepo       = makeEnsureRepo(),
            prepareWorkspace = makePrepareWorkspace();

        await expect(startAgentProvisioned({
            lifecycleService  : lifecycle,
            agentId           : 'a',
            managedRoot       : '/managed',
            agentosRuntimeRoot: 'relative/agentos',
            ensureRepo,
            prepareWorkspace
        })).rejects.toThrow(/agentosRuntimeRoot.*absolute/);

        expect(ensureRepo.calls).toEqual([]);
        expect(prepareWorkspace.calls).toEqual([]);
        expect(lifecycle.calls.start).toEqual([])
    });

    test('an unknown agent throws', async () => {
        const lifecycle = makeLifecycle({agents: {}});

        await expect(startAgentProvisioned({lifecycleService: lifecycle, agentId: 'ghost', managedRoot: '/managed'}))
            .rejects.toThrow(/unknown agent/);
    });

    test('a preparation result cannot substitute a second checkout path', async () => {
        const lifecycle = makeLifecycle({agents: repoAgent('a')});

        await expect(startAgentProvisioned({
            lifecycleService: lifecycle,
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo      : makeEnsureRepo('/managed/a/neomjs-neo'),
            prepareWorkspace: async args => ({
                agentosRuntimeRoot: args.agentosRuntimeRoot,
                targetRepoRoot    : '/other/repo'
            })
        })).rejects.toThrow(/exact AgentOS runtime and target repo roots/);

        expect(lifecycle.calls.start).toHaveLength(0);
    });

    // Admission at the manager's entry cannot speak for the spawn: provisioning and preparation are
    // asynchronous, so the authority admitted at entry may be released while they run. These two arms
    // drive the release and the adoption THROUGH the real composer — the refusal has to come from a
    // registry read at the spawn, not from state captured on the way in.
    test('a release published while preparation runs refuses the spawn', async () => {
        const
            agents      = repoAgent('a'),
            events      = [],
            lifecycle   = makeLifecycle({agents, events}),
            ensureRepo  = makeEnsureRepo('/managed/a/neomjs-neo', events),
            basePrepare = makePrepareWorkspace(events);

        await expect(startAgentProvisioned({
            lifecycleService: lifecycle,
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo,
            prepareWorkspace: async args => {
                Object.assign(agents.a, {launchOwner: 'external', launchOwnerSince: '2026-09-19T18:00:00.000Z'});
                events.push('release');

                return basePrepare(args)
            }
        })).rejects.toThrow(/released while its start was being prepared/);

        expect(events).toEqual(['credential', 'capability', 'ensure', 'release', 'prepare', 'inspect']);
        expect(lifecycle.calls.start).toEqual([])
    });

    test('a seat adopted back while preparation runs spawns', async () => {
        const
            agents    = repoAgent('a'),
            lifecycle = makeLifecycle({agents});

        Object.assign(agents.a, {launchOwner: 'external', launchOwnerSince: '2026-09-19T18:00:00.000Z'});

        const status = await startAgentProvisioned({
            lifecycleService: lifecycle,
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo      : makeEnsureRepo('/managed/a/neomjs-neo'),
            prepareWorkspace: async args => {
                Object.assign(agents.a, {launchOwner: 'fleet', launchOwnerSince: null});

                return makePrepareWorkspace()(args)
            }
        });

        expect(status.running).toBe(true);
        expect(lifecycle.calls.start).toHaveLength(1);
        expect(lifecycle.calls.start[0].opts.cwd).toBe('/managed/a/neomjs-neo')
    });

    test('a bench recorded while preparation runs refuses the spawn; an active seat spawns (#885)', async () => {
        const
            agents      = repoAgent('a'),
            events      = [],
            lifecycle   = makeLifecycle({agents, events}),
            basePrepare = makePrepareWorkspace(events);

        let participation = {status: 'active', reason: null, since: null};

        const start = prepareWorkspace => startAgentProvisioned({
            lifecycleService : lifecycle,
            agentId          : 'a',
            managedRoot      : '/managed',
            ensureRepo       : makeEnsureRepo('/managed/a/neomjs-neo', events),
            prepareWorkspace,
            readParticipation: async () => participation
        });

        await expect(start(async args => {
            participation = {status: 'operator_benched', reason: 'the flatrate ended', since: '2026-10-05T12:00:00.000Z'};
            events.push('bench');

            return basePrepare(args)
        })).rejects.toThrow("agent 'a' was benched by the operator on 2026-10-05: the flatrate ended; it was benched while its start was being prepared");

        expect(events).toEqual(['credential', 'capability', 'ensure', 'bench', 'prepare', 'inspect']);
        expect(lifecycle.calls.start).toEqual([]);

        participation = {status: 'active', reason: null, since: '2026-10-05T12:30:00.000Z'};

        expect((await start(basePrepare)).running).toBe(true);
        expect(lifecycle.calls.start).toHaveLength(1)
    });

    test('a row born with its record starts under its root; the record is read, never written, by a start', async () => {
        const
            agents    = repoAgent('a'),
            lifecycle = makeLifecycle({agents});

        expect(agents.a.seatHome).toBe('/managed/a');   // defineAgent wrote it at registration

        const status = await startAgentProvisioned({
            lifecycleService  : lifecycle,
            agentId           : 'a',
            managedRoot       : '/managed',
            ensureRepo        : makeEnsureRepo('/managed/a/neomjs-neo'),
            prepareWorkspace  : makePrepareWorkspace(),
            agentosRuntimeRoot: '/installed/neo'
        });

        expect(status.running).toBe(true);
        expect(lifecycle.calls.start).toHaveLength(1);
        expect(agents.a.seatHome).toBe('/managed/a')
    });

    test('a changed agents root is refused before the PAT read and any checkout, naming the recorded home and both remedies', async () => {
        const
            events     = [],
            agents     = repoAgent('a'),
            lifecycle  = makeLifecycle({agents, events}),
            ensureRepo = makeEnsureRepo('/moved/a/neomjs-neo', events),
            prepare    = makePrepareWorkspace(events);

        agents.a.seatHome = '/managed/a';   // materialized under the previous root

        const failure = await startAgentProvisioned({
            lifecycleService  : lifecycle,
            agentId           : 'a',
            managedRoot       : '/moved',
            ensureRepo,
            prepareWorkspace  : prepare,
            agentosRuntimeRoot: '/installed/neo'
        }).catch(error => error);

        expect(failure).toBeInstanceOf(Error);
        expect(failure.code).toBe('FLEET_SEAT_HOME_MISMATCH');
        expect(failure.recordedSeatHome).toBe('/managed/a');
        expect(failure.derivedSeatHome).toBe('/moved/a');
        expect(failure.message).toContain("records its seat home at '/managed/a'");
        expect(failure.message).toContain("derives '/moved/a'");
        expect(failure.message).toMatch(/Restore the previous agents root, or move the seat deliberately and relocate its record/);
        // nothing was created, read or spawned under the new root
        expect(events).toEqual([]);
        expect(ensureRepo.calls).toEqual([]);
        expect(prepare.calls).toEqual([]);
        expect(lifecycle.calls.start).toEqual([]);
        expect(agents.a.seatHome).toBe('/managed/a')
    });

    test('a deliberate move rewrote the record, so the start proceeds under the new root without touching it', async () => {
        const
            agents    = repoAgent('a'),
            lifecycle = makeLifecycle({agents});

        agents.a.seatHome = '/moved/a';   // what relocateSeatHome wrote after the files moved

        const status = await startAgentProvisioned({
            lifecycleService  : lifecycle,
            agentId           : 'a',
            managedRoot       : '/moved',
            ensureRepo        : makeEnsureRepo('/moved/a/neomjs-neo'),
            prepareWorkspace  : makePrepareWorkspace(),
            agentosRuntimeRoot: '/installed/neo'
        });

        expect(status.running).toBe(true);
        expect(lifecycle.calls.start[0].opts.cwd).toBe('/moved/a/neomjs-neo');
        expect(agents.a.seatHome).toBe('/moved/a')
    });

    test('a moved seat\'s start hands the preparation the root its home left, where Fleet rendered the files its copy carries', async () => {
        const
            agents = repoAgent('a'),
            start  = async ({instanceRoot} = {}) => {
                const prepare = makePrepareWorkspace();

                await startAgentProvisioned({
                    lifecycleService: makeLifecycle({agents}),
                    agentId         : 'a',
                    managedRoot     : '/moved',
                    ...(instanceRoot && {instanceRoot}),
                    ensureRepo        : makeEnsureRepo('/moved/a/neomjs-neo'),
                    prepareWorkspace  : prepare,
                    agentosRuntimeRoot: '/installed/neo'
                });

                return prepare.calls[0].previousInstanceRoot
            };

        // what relocateSeatHome(id, {from: '/managed/a', to: '/moved/a'}) wrote after the copy
        Object.assign(agents.a, {seatHome: '/moved/a', previousSeatHome: '/managed/a'});

        expect(await start({instanceRoot: '/moved'})).toBe('/managed');
        // harness homes kept under another root were never in the seat folder the copy carried
        expect(await start()).toBeNull();

        delete agents.a.previousSeatHome;

        expect(await start({instanceRoot: '/moved'})).toBeNull()
    });

    test('a registration that predates the record is refused until its home is bound, even when a directory already exists under the current root', async () => {
        // the stray empty home an earlier start minted under the changed root also "exists" — a
        // directory carries no binding authority, so the composer never consults the filesystem
        for (const managedRoot of ['/managed', '/moved']) {
            const
                events     = [],
                agents     = legacyRepoAgent('a'),
                lifecycle  = makeLifecycle({agents, events}),
                ensureRepo = makeEnsureRepo(`${managedRoot}/a/neomjs-neo`, events),
                prepare    = makePrepareWorkspace(events);

            const failure = await startAgentProvisioned({
                lifecycleService  : lifecycle,
                agentId           : 'a',
                managedRoot,
                ensureRepo,
                prepareWorkspace  : prepare,
                agentosRuntimeRoot: '/installed/neo'
            }).catch(error => error);

            expect(failure).toBeInstanceOf(Error);
            expect(failure.code).toBe('FLEET_SEAT_HOME_UNBOUND');
            expect(failure.derivedSeatHome).toBe(`${managedRoot}/a`);
            expect(failure.message).toContain(`was registered before Fleet recorded seat homes and names none; the current agents root derives '${managedRoot}/a'`);
            expect(failure.message).toMatch(/bind its home deliberately \(relocateSeatHome from null\) to the directory its files live in/);
            expect(events).toEqual([]);
            expect(ensureRepo.calls).toEqual([]);
            expect(prepare.calls).toEqual([]);
            expect(lifecycle.calls.start).toEqual([]);
            expect(agents.a.seatHome).toBeUndefined()
        }
    });

    test('a legacy row bound to the directory its files live in starts there, and nowhere else', async () => {
        const
            agents    = legacyRepoAgent('a'),
            lifecycle = makeLifecycle({agents});

        agents.a.seatHome = '/managed/a';   // relocateSeatHome(id, {from: null, to: '/managed/a'}) — the deliberate bind

        const status = await startAgentProvisioned({
            lifecycleService  : lifecycle,
            agentId           : 'a',
            managedRoot       : '/managed',
            ensureRepo        : async () => ({repoPath: '/managed/a/neomjs-neo', state: 'present', action: 'reused', cloned: false}),
            prepareWorkspace  : makePrepareWorkspace(),
            agentosRuntimeRoot: '/installed/neo'
        });

        expect(status.running).toBe(true);
        expect(lifecycle.calls.start[0].opts.cwd).toBe('/managed/a/neomjs-neo');

        const elsewhere = await startAgentProvisioned({
            lifecycleService  : makeLifecycle({agents}),
            agentId           : 'a',
            managedRoot       : '/moved',
            ensureRepo        : makeEnsureRepo('/moved/a/neomjs-neo'),
            prepareWorkspace  : makePrepareWorkspace(),
            agentosRuntimeRoot: '/installed/neo'
        }).catch(error => error);

        expect(elsewhere.code).toBe('FLEET_SEAT_HOME_MISMATCH')
    });

    test('a curated seat without a managed repo refuses structurally before touching secrets or seat home', async () => {
        for (const [planeBase, pattern] of [
            ['https://plane.example.test', /requires a managed repo/],
            [null, /the Fleet serves no plane/]
        ]) {
            const
                events    = [],
                agents    = {a: {id: 'a', githubUsername: 'a', harnessType: 'codex-desktop', metadata: {}, seatHome: '/managed/a'}},
                lifecycle = makeLifecycle({agents, events});

            await expect(startAgentProvisioned({
                lifecycleService: lifecycle,
                tenantService   : makeDefaultTenantService(),
                planeBase,
                agentId         : 'a',
                managedRoot     : '/moved'
            })).rejects.toThrow(pattern);

            expect(lifecycle.calls.credential).toEqual([]);
            expect(lifecycle.calls.start).toEqual([]);
            expect(events).toEqual([])
        }
    });

    test('a raw metadata.launch override derives no home, so it is the one row the guard leaves alone', async () => {
        const
            agents    = {a: {id: 'a', metadata: {launch: {command: 'h'}}}},
            lifecycle = makeLifecycle({agents});

        expect(agents.a.seatHome).toBeUndefined();

        const status = await startAgentProvisioned({lifecycleService: lifecycle, agentId: 'a', managedRoot: '/moved'});

        expect(status.running).toBe(true);
        expect(lifecycle.calls.start).toHaveLength(1)
    });
});

/**
 * A seat on the plane the Fleet serves (`planeBase`) reaches that plane's Memory Core and Knowledge
 * Base with its own stored plane credential, proven again at every start on the plane it was stored
 * against. A seat that cannot get there refuses and says why; a private per-seat store is no fallback.
 */
test.describe('startAgentProvisioned — a seat\'s Memory Core is the plane the Fleet serves', () => {
    const
        PLANE      = 'http://127.0.0.1:3102',
        SERVED     = Object.freeze({id: 'neo-local-canonical', dataRoot: '/app/.neo-ai-data'}),
        RESOURCES  = Object.freeze({'memory-core': {url: `${PLANE}/mc/mcp`}, 'knowledge-base': {url: `${PLANE}/kb/mcp`}}),
        CAPABILITY = Object.freeze({harnessType: 'codex', binaryPath: '/bin/harness', launchBinaryPath: '/bin/harness'});

    /** The seat-plane half of the tenant service: existing-PAT binding and the start's proof of it. */
    function makePlaneService({events, stored = {credential: 'seat-plane-pat', plane: SERVED}, readiness = {ok: true}, storeResult = {status: 'stored'}, storeReadback} = {}) {
        const calls         = {resolve: [], probe: [], store: []};
        let   currentStored = stored;

        return {
            calls,
            getDataDir: () => os.tmpdir(),
            resolveSeatPlaneCredential(args) {
                events?.push('plane-credential');
                calls.resolve.push(args);

                return currentStored
            },
            async storeSeatPlaneCredential(args) {
                events?.push('store');
                calls.store.push(args);

                if (storeReadback !== undefined) currentStored = storeReadback;
                else if (storeResult?.status === 'stored') currentStored = {credential: args.credential, plane: SERVED};

                return storeResult
            },
            async probeSeatPlaneCredential(args) {
                events?.push('probe');
                calls.probe.push(args);

                return readiness
            }
        }
    }

    /** A lifecycle that also records which placement the resident envelope was resolved for. */
    function makePlaneLifecycle(options) {
        const lifecycle = makeLifecycle(options);

        lifecycle.calls.resident = [];
        lifecycle.resolveResidentMcpEnvironment = (agent, placed) => { lifecycle.calls.resident.push(placed); return {} };

        return lifecycle
    }

    function start({lifecycle, planeService, planeBase = PLANE, ensureRepo = makeEnsureRepo('/managed/a/neomjs-neo'), prepareWorkspace = makePrepareWorkspace()}) {
        return startAgentProvisioned({
            lifecycleService: lifecycle,
            tenantService   : planeService,
            agentId         : 'a',
            managedRoot     : '/managed',
            planeBase,
            ensureRepo,
            prepareWorkspace
        })
    }

    test('a seat starts with its own plane credential, proven on its plane before any checkout', async () => {
        const
            events           = [],
            boundPlane       = {id: 'independently-bound-plane', dataRoot: '/remote/accepted-store'},
            lifecycle        = makePlaneLifecycle({agents: repoAgent('a'), credentials: {a: 'ghp_seat_checkout'}, events}),
            planeService     = makePlaneService({events, stored: {credential: 'seat-plane-pat', plane: boundPlane}}),
            prepareWorkspace = makePrepareWorkspace(events);

        await start({lifecycle, planeService, ensureRepo: makeEnsureRepo('/managed/a/neomjs-neo', events), prepareWorkspace});

        expect(events).toEqual(['credential', 'plane-credential', 'capability', 'probe', 'ensure', 'prepare', 'inspect', 'start']);
        expect(lifecycle.calls.resident).toEqual([{remote: true}]);
        expect(planeService.calls.resolve).toEqual([{planeBase: PLANE, agentId: 'a'}]);
        expect(planeService.calls.probe).toEqual([{
            planeBase       : PLANE,
            credential      : 'seat-plane-pat',
            expectedIdentity: '@a',
            expectedPlane   : boundPlane
        }]);
        expect(planeService.calls.store).toEqual([]);
        expect(prepareWorkspace.calls[0].mcpTarget).toEqual({kind: 'tenant', credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN', resources: RESOURCES});
        expect(lifecycle.calls.inspection[0].mcpTarget).toEqual({kind: 'tenant', resources: RESOURCES});
        // An existing explicit plane binding remains separate and is only re-proven.
        expect(lifecycle.calls.start[0].opts.resolvedMcpTarget).toEqual({planeId: boundPlane.id, dataRoot: boundPlane.dataRoot});
        expect(lifecycle.calls.start[0].opts).toEqual({
            startSignal           : lifecycle.calls.signals[0],
            cwd                   : '/managed/a/neomjs-neo',
            resolvedCredential    : 'ghp_seat_checkout',
            resolvedResidentMcpEnv: {},
            gitIdentity           : {name: 'Seat Agent', email: 'seat@example.test'},
            resolvedMcpCredential : 'seat-plane-pat',
            resolvedMcpEndpoint   : PLANE,
            resolvedMcpTarget     : {planeId: boundPlane.id, dataRoot: boundPlane.dataRoot},
            remoteMcpCapability   : CAPABILITY
        })
    });

    test('a Claude Desktop seat redeems its plane credential from its binding, proved on the plane this Start met', async () => {
        const
            agents       = repoAgent('a'),
            lifecycle    = makePlaneLifecycle({agents, credentials: {a: 'ghp_seat_checkout'}}),
            planeService = makePlaneService();

        agents.a.harnessType = 'claude-desktop';

        await start({lifecycle, planeService});

        const {owners} = lifecycle.calls.start[0].opts.launchAdmission;

        expect(owners.plane.credential).toBe('plane-bearer');
        expect(owners.plane.resolve(), 'the binding, never the registry PAT').toBe('seat-plane-pat');
        expect(planeService.calls.resolve.at(-1)).toEqual({planeBase: PLANE, agentId: 'a'});

        expect(await owners.plane.prove('rebound_plane_credential')).toEqual({ok: true});
        expect(planeService.calls.probe.at(-1)).toEqual({planeBase: PLANE, credential: 'rebound_plane_credential', expectedIdentity: '@a', expectedPlane: SERVED});
        expect(planeService.calls.store, 'a redemption never binds').toEqual([])
    });

    test('a missing default-plane binding uses the existing registry PAT once, then re-proves it before checkout', async () => {
        const
            events           = [],
            lifecycle        = makePlaneLifecycle({agents: repoAgent('a'), credentials: {a: 'ghp_seat_checkout'}, events}),
            planeService     = makePlaneService({events, stored: null}),
            ensureRepo       = makeEnsureRepo('/managed/a/neomjs-neo', events),
            prepareWorkspace = makePrepareWorkspace(events);

        await start({lifecycle, planeService, ensureRepo, prepareWorkspace});

        expect(events).toEqual(['credential', 'plane-credential', 'capability', 'store', 'plane-credential', 'probe', 'ensure', 'prepare', 'inspect', 'start']);
        expect(planeService.calls.store).toEqual([{
            planeBase : PLANE,
            agentId   : 'a',
            identity  : '@a',
            credential: 'ghp_seat_checkout',
            ifAbsent  : true
        }]);
        expect(planeService.calls.resolve).toEqual([
            {planeBase: PLANE, agentId: 'a'},
            {planeBase: PLANE, agentId: 'a'}
        ]);
        expect(planeService.calls.probe).toEqual([{
            planeBase       : PLANE,
            credential      : 'ghp_seat_checkout',
            expectedIdentity: '@a',
            expectedPlane   : SERVED
        }]);
        expect(lifecycle.calls.start[0].opts).toMatchObject({
            resolvedCredential   : 'ghp_seat_checkout',
            resolvedMcpCredential: 'ghp_seat_checkout',
            resolvedMcpEndpoint  : PLANE
        });

        // Once written, a later start reuses and re-proves the binding rather than creating another.
        await start({lifecycle, planeService});

        expect(planeService.calls.store).toHaveLength(1);
        expect(planeService.calls.probe).toHaveLength(2);
        expect(lifecycle.calls.start).toHaveLength(2);
        expect(lifecycle.calls.start.map(({opts}) => opts.resolvedMcpCredential)).toEqual([
            'ghp_seat_checkout',
            'ghp_seat_checkout'
        ])
    });

    test('failed default-plane identity, reachability or persistence proof refuses before clone and spawn', async () => {
        for (const reason of [
            'the credential resolves to another identity',
            'plane endpoint unreachable',
            'seat plane credential could not be persisted'
        ]) {
            const
                lifecycle        = makePlaneLifecycle({agents: repoAgent('a'), credentials: {a: 'ghp_seat_checkout'}}),
                planeService     = makePlaneService({stored: null, storeResult: {status: 'rejected', reason}}),
                ensureRepo       = makeEnsureRepo(),
                prepareWorkspace = makePrepareWorkspace(),
                failure          = await start({lifecycle, planeService, ensureRepo, prepareWorkspace}).then(() => null, error => error);

            expect(failure?.message, reason).toContain(reason);
            expect(failure?.message, reason).not.toContain('ghp_seat_checkout');
            expect(planeService.calls.store[0].credential, reason).toBe('ghp_seat_checkout');
            expect(ensureRepo.calls, reason).toEqual([]);
            expect(prepareWorkspace.calls, reason).toEqual([]);
            expect(lifecycle.calls.start, reason).toEqual([])
        }
    });

    test('a successful create-only store that cannot be read back refuses before checkout and spawn', async () => {
        const
            lifecycle        = makePlaneLifecycle({agents: repoAgent('a'), credentials: {a: 'ghp_seat_checkout'}}),
            planeService     = makePlaneService({stored: null, storeReadback: null}),
            ensureRepo       = makeEnsureRepo(),
            prepareWorkspace = makePrepareWorkspace(),
            failure          = await start({lifecycle, planeService, ensureRepo, prepareWorkspace}).then(() => null, error => error);

        expect(failure?.message).toContain('plane binding was not readable after storage');
        expect(planeService.calls.store).toHaveLength(1);
        expect(ensureRepo.calls).toEqual([]);
        expect(prepareWorkspace.calls).toEqual([]);
        expect(lifecycle.calls.start).toEqual([])
    });

    test('a binding already present at the store snapshot is re-read and re-proved instead of replaced', async () => {
        const
            registryPat      = 'ghp_seat_checkout',
            explicitBinding  = 'explicit-plane-binding',
            lifecycle        = makePlaneLifecycle({agents: repoAgent('a'), credentials: {a: registryPat}}),
            planeService     = makePlaneService({stored: null, storeReadback: {credential: explicitBinding, plane: SERVED}}),
            prepareWorkspace = makePrepareWorkspace();

        await start({lifecycle, planeService, prepareWorkspace});

        expect(planeService.calls.store).toEqual([{
            planeBase : PLANE,
            agentId   : 'a',
            identity  : '@a',
            credential: registryPat,
            ifAbsent  : true
        }]);
        expect(planeService.calls.resolve).toHaveLength(2);
        expect(planeService.calls.probe[0]).toEqual({
            planeBase       : PLANE,
            credential      : explicitBinding,
            expectedIdentity: '@a',
            expectedPlane   : SERVED
        });
        expect(lifecycle.calls.start[0].opts.resolvedCredential).toBe(registryPat);
        expect(lifecycle.calls.start[0].opts.resolvedMcpCredential).toBe(explicitBinding)
    });

    test('a binding that appears during a failed registry-PAT proof is re-read and re-proved before checkout', async () => {
        const
            registryPat     = 'ghp_seat_checkout',
            explicitBinding = 'explicit-plane-binding',
            lifecycle       = makePlaneLifecycle({agents: repoAgent('a'), credentials: {a: registryPat}}),
            planeService    = makePlaneService({
                stored       : null,
                storeResult  : {status: 'rejected', reason: 'plane rejected the credential'},
                storeReadback: {credential: explicitBinding, plane: SERVED}
            }),
            ensureRepo       = makeEnsureRepo(),
            prepareWorkspace = makePrepareWorkspace();

        await start({lifecycle, planeService, ensureRepo, prepareWorkspace});

        expect(planeService.calls.resolve).toHaveLength(2);
        expect(planeService.calls.probe[0]).toMatchObject({
            credential      : explicitBinding,
            expectedIdentity: '@a',
            expectedPlane   : SERVED
        });
        expect(ensureRepo.calls).toHaveLength(1);
        expect(lifecycle.calls.start[0].opts.resolvedCredential).toBe(registryPat);
        expect(lifecycle.calls.start[0].opts.resolvedMcpCredential).toBe(explicitBinding)
    });

    test('every launchable family either renders no local Memory Core or Knowledge Base on the plane, or refuses', async () => {
        // `plan` is the real planner over exactly what the start hands preparation
        const
            ON   = {'memory-core': true, 'knowledge-base': true, 'neural-link': false, 'github-workflow': false, 'gitlab-workflow': false},
            rows = {},
            plan = async args => {
                const {mcpServers} = createManagedAgentWorkspacePlan({agent: {id: args.agent.id, harnessType: args.agent.harnessType}, mcpMatrix: ON, mcpTarget: args.mcpTarget});

                rows[args.agent.harnessType] = mcpServers.filter(server => ['memory-core', 'knowledge-base'].includes(server.key));

                return {
                    agentosRuntimeRoot: args.agentosRuntimeRoot,
                    targetRepoRoot    : args.targetRepoRoot,
                    instanceHome      : `/instances/${args.agent.id}`,
                    mcpMatrix         : ON,
                    mcpPlan           : buildPreparedMcpPlan(args, ON),
                    ...(args.agent.harnessType === 'antigravity' ? {antigravityProject: {id: 'fixture-project', name: args.agent.id, root: args.targetRepoRoot}} : {})
                }
            };

        for (const harnessType of LAUNCHABLE_HARNESS_TYPES) {
            const agents = repoAgent('a');

            agents.a.harnessType = harnessType;

            const lifecycle = makePlaneLifecycle({agents}),
                  run       = start({lifecycle, planeService: makePlaneService(), prepareWorkspace: plan});

            if (!supportsTenantMcpTarget(harnessType)) {
                await expect(run, harnessType).rejects.toThrow(`agent 'a' cannot start: ${harnessType} cannot reach a remote Memory Core`);
                continue
            }

            await run;

            if (harnessType === 'antigravity') expect(lifecycle.calls.capability, 'the Start context is the single runtime proof').toEqual([]);

            expect(rows[harnessType].map(({key, target, transport, url}) => ({key, target, transport, url})), harnessType).toEqual([
                {key: 'memory-core',    target: 'tenant', transport: 'streamable-http', url: RESOURCES['memory-core'].url},
                {key: 'knowledge-base', target: 'tenant', transport: 'streamable-http', url: RESOURCES['knowledge-base'].url}
            ])
        }
    });

    test('a seat that cannot get to the plane refuses before checkout, workspace and spawn, and names why', async () => {
        const scenarios = [{
            name : 'another identity',
            plane: {readiness: {ok: false, reason: 'the credential resolves to another identity'}},
            error: `agent 'a' cannot use its plane at ${PLANE}: the credential resolves to another identity.`
        }, {
            name : 'an unreachable plane',
            plane: {readiness: {ok: false, reason: 'plane endpoint unreachable'}},
            error: `agent 'a' cannot use its plane at ${PLANE}: plane endpoint unreachable.`
        }, {
            name : 'a plane recreated behind the same URL',
            plane: {readiness: {ok: false, reason: 'the plane at this endpoint is not the one the credential was stored for'}},
            error: 'the plane at this endpoint is not the one the credential was stored for'
        }, {
            name           : 'a harness without the remote grammar',
            plane          : {},
            capabilityError: new Error('missing remote grammar'),
            error          : 'missing remote grammar'
        }];

        for (const scenario of scenarios) {
            const
                lifecycle        = makePlaneLifecycle({agents: repoAgent('a'), capabilityError: scenario.capabilityError}),
                ensureRepo       = makeEnsureRepo(),
                prepareWorkspace = makePrepareWorkspace();

            await expect(start({lifecycle, planeService: makePlaneService(scenario.plane), ensureRepo, prepareWorkspace}), scenario.name)
                .rejects.toThrow(scenario.error);

            expect(ensureRepo.calls, scenario.name).toEqual([]);
            expect(prepareWorkspace.calls, scenario.name).toEqual([]);
            expect(lifecycle.calls.start, scenario.name).toEqual([])
        }
    });

    test('a seat the plane cannot host refuses before any secret is read', async () => {
        const repoLess = repoAgent('a');

        delete repoLess.a.metadata.repo;

        for (const [name, agents, planeBase, error] of [
            ['a seat without a managed repo', repoLess,                                                     PLANE,                      /reaches its Memory Core remotely and requires a managed repo/],
            ['a harness with no remote Memory Core', {a: {...repoAgent('a').a, harnessType: 'native-neo'}}, PLANE,                      /cannot start: native-neo cannot reach a remote Memory Core/],
            ['a plane that is no secure endpoint', repoAgent('a'),                                          'http://plane.example.com', /cannot start: fleet\.planeBase is not a secure MCP endpoint/]
        ]) {
            const
                lifecycle    = makePlaneLifecycle({agents}),
                planeService = makePlaneService();

            await expect(start({lifecycle, planeService, planeBase}), name).rejects.toThrow(error);

            expect(lifecycle.calls.credential, name).toEqual([]);
            expect(planeService.calls.resolve, name).toEqual([]);
            expect(lifecycle.calls.start, name).toEqual([])
        }
    });

    test('a Fleet that serves no plane refuses curated non-tenant starts before reading secrets, while a raw launch override has no placement', async () => {
        const
            lifecycle        = makePlaneLifecycle({agents: repoAgent('a')}),
            planeService     = makePlaneService(),
            prepareWorkspace = makePrepareWorkspace();

        await expect(start({lifecycle, planeService, planeBase: null, prepareWorkspace}))
            .rejects.toThrow(/the Fleet serves no plane.*private per-seat stdio Memory Core and Knowledge Base fallback is retired/);

        expect(lifecycle.calls.credential).toEqual([]);
        expect(planeService.calls.resolve).toEqual([]);
        expect(prepareWorkspace.calls).toEqual([]);
        expect(lifecycle.calls.start).toEqual([]);

        const raw = makePlaneLifecycle({agents: {a: {id: 'a', githubUsername: 'a', metadata: {launch: {command: 'h'}}}}});

        expect((await start({lifecycle: raw, planeService, planeBase: null})).running).toBe(true);
        expect(planeService.calls.resolve).toEqual([])
    });

    test('with planeBase: null, a repo-bearing curated seat disabling both MC and KB starts without tenant/mcpTarget, while enabling either refuses before reading secrets', async () => {
        const
            localOnlyAgents = {
                a: {
                    ...repoAgent('a').a,
                    mcpServers: {
                        'memory-core'    : false,
                        'knowledge-base' : false,
                        'neural-link'    : true,
                        'github-workflow': false,
                        'gitlab-workflow': false
                    }
                }
            },
            lifecycle        = makePlaneLifecycle({agents: localOnlyAgents}),
            planeService     = makePlaneService(),
            prepareWorkspace = makePrepareWorkspace();

        const status = await start({lifecycle, planeService, planeBase: null, prepareWorkspace});

        expect(status.running).toBe(true);
        expect(planeService.calls.resolve).toEqual([]);
        expect(planeService.calls.probe).toEqual([]);
        expect(prepareWorkspace.calls[0].mcpTarget).toBeNull();

        for (const server of ['memory-core', 'knowledge-base']) {
            const
                partialAgents = {
                    a: {
                        ...localOnlyAgents.a,
                        mcpServers: {
                            ...localOnlyAgents.a.mcpServers,
                            [server]: true
                        }
                    }
                },
                refusedLifecycle = makePlaneLifecycle({agents: partialAgents}),
                refusedPlane     = makePlaneService(),
                refusedPrepare   = makePrepareWorkspace();

            await expect(start({
                lifecycle       : refusedLifecycle,
                planeService    : refusedPlane,
                planeBase       : null,
                prepareWorkspace: refusedPrepare
            }), `${server}: true with planeBase: null`).rejects.toThrow(
                /the Fleet serves no plane.*private per-seat stdio Memory Core and Knowledge Base fallback is retired/
            );

            expect(refusedLifecycle.calls.credential, server).toEqual([]);
            expect(refusedPlane.calls.resolve, server).toEqual([]);
            expect(refusedPrepare.calls, server).toEqual([]);
            expect(refusedLifecycle.calls.start, server).toEqual([])
        }
    });
});

test.describe('startAgentProvisioned — an adopted seat\'s memory import', () => {
    const
        SOURCE  = '/Users/x/.codex/memories',
        adopted = (id = 'a') => {
            const agents = repoAgent(id);

            agents[id] = {...agents[id], memoryImport: SOURCE};

            return agents
        },
        start = ({lifecycle, events, importMemory}) => startAgentProvisioned({
            lifecycleService: lifecycle,
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo      : makeEnsureRepo('/managed/a/neomjs-neo', events),
            prepareWorkspace: makePrepareWorkspace(events),
            nodePath        : '/usr/bin/node',
            ...(importMemory ? {importMemory} : {})
        });

    test('the import precedes preparation so birth files cannot block it, and its result rides the status', async () => {
        const
            events       = [],
            calls        = [],
            lifecycle    = makeLifecycle({agents: adopted(), events}),
            importMemory = async args => {
                events.push('import');
                calls.push(args);

                return {state: 'copied', source: SOURCE, destination: '/instances/a/memory', files: 33}
            },
            status = await start({lifecycle, events, importMemory});

        expect(events).toEqual(['credential', 'capability', 'ensure', 'import', 'prepare', 'inspect', 'start']);
        expect(calls).toEqual([{agent: adopted().a, instanceRoot: '/instances'}]);
        expect(status.memoryImport).toEqual({state: 'copied', source: SOURCE, destination: '/instances/a/memory', files: 33})
    });

    test('a refused import stops the start: nothing is spawned', async () => {
        const
            events    = [],
            lifecycle = makeLifecycle({agents: adopted(), events}),
            refusal   = Object.assign(new Error("startAgentProvisioned: agent 'a' consented to import its memory, but its seat holds none."), {code: 'FLEET_SEAT_MEMORY_IMPORT_UNCONVERGED'});

        await expect(start({lifecycle, events, importMemory: async () => {throw refusal}})).rejects.toBe(refusal);
        expect(events).not.toContain('prepare');
        expect(lifecycle.calls.start).toHaveLength(0)
    });

    test('real managed native notes without consent stop before preparation; explicit none starts', async () => {
        const root      = await fs.mkdtemp(path.join(os.tmpdir(), 'native-memory-start-')),
              events    = [], agents = repoAgent('a'),
              source    = path.join(root, 'a', 'harness', 'codex', 'memories'),
              lifecycle = makeLifecycle({agents, events});

        agents.a.seatHome = path.join(root, 'a');
        lifecycle.getInstanceRoot = () => root;
        try {
            await fs.mkdir(source, {recursive: true});
            await fs.writeFile(path.join(source, 'MEMORY.md'), 'native source stays intact');
            const invoke = () => startAgentProvisioned({
                lifecycleService: lifecycle, agentId: 'a', managedRoot: root,
                ensureRepo      : makeEnsureRepo(path.join(root, 'a', 'neomjs', 'neo'), events),
                prepareWorkspace: makePrepareWorkspace(events), importMemory: importSeatMemory,
                nodePath        : '/usr/bin/node'
            });

            await expect(invoke()).rejects.toMatchObject({code: 'FLEET_SEAT_MEMORY_IMPORT_UNCONVERGED'});
            expect(events).not.toContain('prepare');
            expect(lifecycle.calls.start).toHaveLength(0);
            await expect(fs.stat(path.join(root, 'a', 'memory'))).rejects.toMatchObject({code: 'ENOENT'});
            expect(await fs.readFile(path.join(source, 'MEMORY.md'), 'utf8')).toBe('native source stays intact');

            agents.a.memoryImport = 'none';
            expect((await invoke()).state).toBe('running');
            expect(events).toContain('prepare');
            expect(lifecycle.calls.start).toHaveLength(1);
        } finally {
            await fs.rm(root, {recursive: true, force: true})
        }
    });

    test('a fresh seat imports nothing and its status carries no import', async () => {
        const status = await start({lifecycle: makeLifecycle({agents: repoAgent('a')})});

        expect(status.state).toBe('running');
        expect(status).not.toHaveProperty('memoryImport')
    });

    test('a seat without a managed repository cannot converge a consented import, so it is refused before the spawn', async () => {
        const lifecycle = makeLifecycle({agents: {a: {id: 'a', metadata: {launch: {command: 'h'}}, memoryImport: SOURCE}}});

        await expect(start({lifecycle})).rejects.toMatchObject({
            code   : 'FLEET_SEAT_MEMORY_IMPORT_UNCONVERGED', source: SOURCE, step: 'memory import',
            message: "startAgentProvisioned: the memory import needs the seat's repository: set it before starting it."
        });
        expect(lifecycle.calls.start).toHaveLength(0)
    });
});

test.describe('startAgentProvisioned — the seat commits as itself', () => {
    const
        BRAIN     = {repoSlug: 'neomjs/neo-agent-brain', cloneUrl: 'https://github.com/neomjs/neo-agent-brain.git'},
        MISSING   = {state: 'missing', name: 'Seat Agent', reason: 'its forge account offers no email this PAT can read'},
        CONVERGED = {state: 'converged', scope: 'local', action: 'written'},
        withRepos = (...repos) => ({a: {...repoAgent('a').a, metadata: {repo: REPO, repos}}}),
        // each repository lands in its own checkout; a slug listed in `failing` cannot be cloned
        ensureRepo = (events, failing = []) => async ({repoSlug}) => {
            events.push('ensure');

            if (failing.includes(repoSlug)) throw new Error(`clone of ${repoSlug} failed`);

            return {repoPath: `/managed/a/${repoSlug.replace('/', '-')}`}
        },
        recorder   = (events, name, answer) => {
            const fn = async args => { events.push(name); fn.calls.push(args); return answer };

            fn.calls = [];
            return fn
        },
        start      = ({lifecycle, events, resolveGitIdentity, convergeGitIdentity, failing}) => startAgentProvisioned({
            lifecycleService: lifecycle,
            agentId         : 'a',
            managedRoot     : '/managed',
            ensureRepo      : ensureRepo(events, failing),
            prepareWorkspace: makePrepareWorkspace(events),
            nodePath        : '/usr/bin/node',
            importMemory    : async () => ({state: 'none'}),
            resolveGitIdentity,
            convergeGitIdentity
        });

    test('the identity is resolved with the seat\'s PAT before anything is cloned, and every checkout converges before preparation', async () => {
        const
            events    = [],
            lifecycle = makeLifecycle({agents: withRepos(BRAIN), events}),
            resolve   = recorder(events, 'resolve', SEAT_GIT_IDENTITY),
            converge  = recorder(events, 'converge', CONVERGED);

        await start({lifecycle, events, resolveGitIdentity: resolve, convergeGitIdentity: converge});

        expect(events).toEqual(['credential', 'resolve', 'capability', 'ensure', 'ensure', 'converge', 'converge', 'prepare', 'inspect', 'start']);
        expect(resolve.calls).toEqual([{agent: withRepos(BRAIN).a, credential: FIXTURE_PAT}]);
        expect(converge.calls).toEqual([
            {repoPath: '/managed/a/neomjs-neo',             identity: {name: 'Seat Agent', email: 'seat@example.test'}},
            {repoPath: '/managed/a/neomjs-neo-agent-brain', identity: {name: 'Seat Agent', email: 'seat@example.test'}}
        ]);
        expect(lifecycle.calls.start[0].opts.gitIdentity).toEqual({name: 'Seat Agent', email: 'seat@example.test'});
        expect(lifecycle.calls.gitIdentity).toEqual([{id: 'a', gitIdentity: SEAT_GIT_IDENTITY}]);
    });

    test('with no identity to commit under, Start refuses before anything is cloned, names the next step and records it', async () => {
        const
            events    = [],
            lifecycle = makeLifecycle({agents: repoAgent('a'), events}),
            converge  = recorder(events, 'converge', CONVERGED);

        await expect(start({lifecycle, events, resolveGitIdentity: async () => MISSING, convergeGitIdentity: converge})).rejects.toMatchObject({
            code   : 'FLEET_SEAT_GIT_IDENTITY_MISSING',
            message: "startAgentProvisioned: agent 'a' has no Git identity to commit under: its forge account offers no email this PAT can read. Nothing was changed. Declare the name and email its commits carry (gitName and gitEmail), then start it again."
        });
        expect(events).toEqual(['credential']);
        expect(lifecycle.calls.start).toHaveLength(0);
        expect(lifecycle.calls.gitIdentity).toEqual([{id: 'a', gitIdentity: MISSING}]);
    });

    test('an account that could not be read stops the start the same way, as unknown rather than missing', async () => {
        const
            events    = [],
            lifecycle = makeLifecycle({agents: repoAgent('a'), events}),
            unknown   = {state: 'unknown', reason: 'its forge account could not be read (HTTP 401)'};

        await expect(start({lifecycle, events, resolveGitIdentity: async () => unknown, convergeGitIdentity: recorder(events, 'converge', CONVERGED)})).rejects.toMatchObject({
            code   : 'FLEET_SEAT_GIT_IDENTITY_UNKNOWN',
            message: "startAgentProvisioned: agent 'a' cannot start until its Git identity is known: its forge account could not be read (HTTP 401). Nothing was changed. Check its PAT and its forge, or declare the name and email its commits carry (gitName and gitEmail), then start it again."
        });
        expect(events).toEqual(['credential']);
        expect(lifecycle.calls.gitIdentity).toEqual([{id: 'a', gitIdentity: unknown}]);
    });

    test('a PAT that answers for another account stops the start before anything is cloned: the real derivation over a fixture forge', async () => {
        const
            events    = [],
            lifecycle = makeLifecycle({agents: repoAgent('a'), events}),
            converge  = recorder(events, 'converge', CONVERGED),
            // the stored PAT reads an account that is not the seat's `a`
            fetchFn   = async url => ({ok: true, status: 200, json: async () => url === 'https://api.github.com/user'
                ? {login: 'different-account', name: 'Different Account', email: 'different@example.test'}
                : [{email: 'different@example.test', primary: true, verified: true, visibility: 'public'}]}),
            resolve   = args => resolveSeatGitIdentity({...args, fetchFn});

        await expect(start({lifecycle, events, resolveGitIdentity: resolve, convergeGitIdentity: converge})).rejects.toMatchObject({
            code   : 'FLEET_SEAT_GIT_IDENTITY_MISMATCH',
            message: "startAgentProvisioned: agent 'a' would commit as another account: its PAT belongs to the forge account 'different-account', not to the seat's 'a'. Nothing was changed. Store the seat's own PAT, or declare the name and email its commits carry (gitName and gitEmail), then start it again."
        });
        expect(events).toEqual(['credential']);
        expect(converge.calls).toEqual([]);
        expect(lifecycle.calls.start).toHaveLength(0);
        expect(lifecycle.calls.gitIdentity).toEqual([{id: 'a', gitIdentity: expect.objectContaining({state: 'mismatch', found: 'different-account'})}]);
    });

    test('a checkout holding another identity stops the start before preparation, left as it is, and records the mismatch', async () => {
        const
            events    = [],
            lifecycle = makeLifecycle({agents: repoAgent('a'), events}),
            found     = 'Operator <operator@example.test>',
            converge  = recorder(events, 'converge', {state: 'mismatch', scope: 'local', found, reason: `holds '${found}' in its local config, which the Fleet did not write`});

        await expect(start({lifecycle, events, resolveGitIdentity: async () => SEAT_GIT_IDENTITY, convergeGitIdentity: converge})).rejects.toMatchObject({
            code    : 'FLEET_SEAT_GIT_IDENTITY_MISMATCH',
            repoPath: '/managed/a/neomjs-neo',
            found,
            message : "startAgentProvisioned: agent 'a' commits as 'Seat Agent <seat@example.test>', but its checkout '/managed/a/neomjs-neo' holds 'Operator <operator@example.test>' in its local config, which the Fleet did not write. The harness is not spawned, and no identity the Fleet did not write was changed. Declare the identity the seat commits as, or remove the other one from that checkout's Git config, then start it again."
        });
        expect(events).toEqual(['credential', 'capability', 'ensure', 'converge']);
        expect(lifecycle.calls.start).toHaveLength(0);
        expect(lifecycle.calls.gitIdentity).toEqual([{id: 'a', gitIdentity: {...SEAT_GIT_IDENTITY, state: 'mismatch'}}]);
    });

    test('a repository that could not be cloned is reported and not converged; the others are', async () => {
        const
            events    = [],
            lifecycle = makeLifecycle({agents: withRepos(BRAIN, {repoSlug: 'neomjs/missing', cloneUrl: 'https://github.com/neomjs/missing.git'}), events}),
            converge  = recorder(events, 'converge', CONVERGED),
            status    = await start({lifecycle, events, resolveGitIdentity: async () => SEAT_GIT_IDENTITY, convergeGitIdentity: converge, failing: ['neomjs/missing']});

        expect(converge.calls.map(call => call.repoPath)).toEqual(['/managed/a/neomjs-neo', '/managed/a/neomjs-neo-agent-brain']);
        expect(status.repos.map(repo => repo.state)).toEqual(['prepared', 'failed']);
    });

    test('a seat without a managed repository resolves no identity', async () => {
        const
            events    = [],
            lifecycle = makeLifecycle({agents: {a: {id: 'a', githubUsername: 'a', harnessType: 'codex', metadata: {launch: {command: 'h'}}}}, events}),
            resolve   = recorder(events, 'resolve', SEAT_GIT_IDENTITY);

        await start({lifecycle, events, resolveGitIdentity: resolve, convergeGitIdentity: recorder(events, 'converge', CONVERGED)});

        expect(resolve.calls).toHaveLength(0);
        expect(lifecycle.calls.start[0].opts).not.toHaveProperty('gitIdentity');
    });
});
