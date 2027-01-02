import {setup} from '../../../../setup.mjs';

const appName = 'FleetControlBridgeTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                      from '@playwright/test';
import {spawn, spawnSync}                  from 'node:child_process';
import crypto                              from 'node:crypto';
import fs                                  from 'fs';
import net                                 from 'node:net';
import os                                  from 'os';
import path                                from 'path';
import {fileURLToPath}                     from 'node:url';
import Neo                                 from 'neo.mjs/src/Neo.mjs';
import * as core                           from 'neo.mjs/src/core/_export.mjs';
import FleetControlBridge                  from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import FleetManager                        from '../../../../../../ai/services/fleet/FleetManager.mjs';
import FleetRegistryService                from '../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import FleetTenantService                  from '../../../../../../ai/services/fleet/FleetTenantService.mjs';
import SeatOperatorRegistryService         from '../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import {buildConfirmationRequiredResponse} from '../../../../../../ai/services/fleet/acp/permissionFormatting.mjs';
import {dispatchFleetRequest}              from '../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {SWITCH_STATES}                     from '../../../../../../ai/services/fleet/fleetCustodyStore.mjs';
import {createPublishExecutor}             from '../../../../../../ai/services/fleet/publishExecutor.mjs';
import {computePublishRevisionDigest}      from '../../../../../../ai/services/memory-core/helpers/publishDigest.mjs';
import {generateLocalBearerToken}          from '../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';

import {readFleetPresenceSnapshot}        from '../../../../../../ai/services/fleet/fleetPresenceStateAdapter.mjs';
import {operatorPresenceRecordPath}       from '../../../../../../ai/services/fleet/operatorPresenceRecord.mjs';
import {ManagedWorkspacePreparationError} from '../../../../../../ai/services/fleet/prepareManagedAgentWorkspace.mjs';
import {holdRuntimeGenerationReferences, RUNTIME_REFERENCE_LEASE,
        waitForRuntimeGenerationReferences} from '../../../../../../ai/services/fleet/runtimeGenerationLease.mjs';

import {createFleetWireRequest, FLEET_WIRE_RESPONSE_STATES} from '../../../../../../src/fleet/contract/wire.mjs';

// FleetControlBridge is a singleton — the default export is the instance. Its `registry` / `manager`
// are plain injectable-seam fields (the sibling FleetManager.lifecycleService precedent), so each test
// swaps in a recording stub and afterEach resets them to null — the shared singleton never leaks state
// between tests, and no real registry/manager (which would touch disk / spawn processes) is ever hit.

test.describe('Neo.ai.services.fleet.FleetControlBridge — capability allowlist over the two Brain singletons', () => {
    let calls, registryStub, managerStub, tenantServiceStub;

    // the manager's own seat-home queue on the stub: an operation waits for the one holding the home
    const useSeatHomeQueue = () => Object.assign(managerStub, {
        seatHomeHolds: new Map(),
        withSeatHome(id, operation) { return FleetManager.withSeatHome.call(this, id, operation) }
    });

    test.beforeEach(() => {
        calls = [];

        registryStub = {
            defineAgent   : def => { calls.push(['defineAgent', def]); const {credential, ...pub} = def; return {id: def.id || def.githubUsername, ...pub}; },
            configureAgent: intent => { calls.push(['configureAgent', intent]); return intent.id === 'alice' ? {id: 'alice', harnessType: intent.harnessType} : null; },
            listAgents    : ()  => { calls.push(['listAgents']);       return [{id: 'alice'}, {id: 'bob'}]; },
            getAgent      : id  => { calls.push(['getAgent', id]);     return {id}; }
        };

        managerStub = {
            startAgent                   : async id => { calls.push(['startAgent', id]);   return {id, state: 'running'}; },
            stopAgent                    : async id => { calls.push(['stopAgent', id]);    return {success: true, id, state: 'stopped'}; },
            restartAgent                 : async id => { calls.push(['restartAgent', id]); return {id, state: 'running'}; },
            skipAgentDependencies        : id => { calls.push(['skipAgentDependencies', id]); return {id, skippedStarts: 1}; },
            removeAgent                  : async id => { calls.push(['removeAgent', id]);  return {success: true, id}; },
            fleetRepoStatus              : ()       => { calls.push(['fleetRepoStatus']);  return [{id: 'alice', repo: 'clean'}]; },
            setRepo                      : payload  => { calls.push(['setRepo', payload]);   return {id: payload.id, metadata: {repo: payload}}; },
            setRepos                     : payload  => { calls.push(['setRepos', payload]);  return {id: payload.id, metadata: {repos: payload.repos}}; },
            setAvatar                    : payload  => { calls.push(['setAvatar', payload]); return {id: payload.id, metadata: {avatarUrl: payload.avatarUrl}}; },
            adoptAgent                   : payload  => { calls.push(['adoptAgent', payload]);   return {id: payload.id, launchOwner: 'fleet'}; },
            releaseAgent                 : payload  => { calls.push(['releaseAgent', payload]); return {id: payload.id, launchOwner: 'external'}; },
            clearRetainedPresenceSnapshot: ()       => { calls.push(['clearRetainedPresenceSnapshot']); },
            getLifecycleService          : ()       => ({startGate: () => null})
        };

        tenantServiceStub = {
            resolveMcpResources: tenantId => {
                calls.push(['resolveMcpResources', tenantId]);

                return tenantId === 'connected'
                    ? {tenantId, resources: {'memory-core': {}, 'knowledge-base': {}}}
                    : null
            }
        };

        FleetControlBridge.registry = registryStub;
        FleetControlBridge.manager  = managerStub;
        FleetControlBridge.tenantService = tenantServiceStub;
    });

    test.afterEach(() => {
        FleetControlBridge.registry           = null;
        FleetControlBridge.manager            = null;
        FleetControlBridge.bootIdentitySource = null;
        FleetControlBridge.deploymentStateSource = null;
        FleetControlBridge.activitySource     = null;
        FleetControlBridge.historySource      = null;
        FleetControlBridge.mailboxMirrorSource = null;
        FleetControlBridge.memoryCandidatesSource = null;
        FleetControlBridge.identityResolver   = null;
        FleetControlBridge.tenantService      = null;
    });

    // ---- delegation: the registry (define / list / get) half ----

    test('defineAgent forwards the definition verbatim to the registry and returns its public shape', () => {
        const def    = {githubUsername: 'alice', harnessType: 'codex', credential: 'ghp_secret'},
              result = FleetControlBridge.defineAgent(def);

        expect(calls).toEqual([['defineAgent', def]]);
        expect(result.githubUsername).toBe('alice');
        // the bridge adds no credential path of its own — it returns exactly the registry's public API result
        expect(result.credential).toBeUndefined();
    });

    test('defineAgent exposes only controlled registry-domain reasons; unexpected failures still throw', () => {
        registryStub.defineAgent = () => {
            throw new TypeError("FleetRegistryService.defineAgent: id 'alice' already exists; use a scoped update operation.")
        };
        expect(FleetControlBridge.defineAgent({githubUsername: 'alice', harnessType: 'codex'})).toEqual({
            status: 'rejected',
            reason: "id 'alice' already exists; use a scoped update operation."
        });

        registryStub.defineAgent = () => { throw new Error('/secret/storage/path failed') };
        expect(() => FleetControlBridge.defineAgent({githubUsername: 'alice', harnessType: 'codex'}))
            .toThrow('/secret/storage/path failed')
    });

    test('defineAgent rejects retired target-as-transport input through the real registry boundary', () => {
        const retiredTargetField = ['mcp', 'Transport'].join('');

        FleetControlBridge.registry = FleetRegistryService;

        expect(FleetControlBridge.defineAgent({
            githubUsername      : 'legacy-wire',
            harnessType         : 'codex',
            [retiredTargetField]: {
                mode    : ['remote', 'http'].join('-'),
                tenantId: 'tenant-a'
            }
        })).toEqual({
            status: 'rejected',
            reason: "retired target-as-transport input is not accepted; use 'mcpTarget'."
        })
    });

    test('defineAgent over a credential store the registry cannot read answers a rejection that names the remedy and no path', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fleet-bridge-'));

        try {
            FleetRegistryService.dataDir = tmpDir;
            FleetControlBridge.registry  = FleetRegistryService;
            fs.writeFileSync(path.join(tmpDir, 'credentials.enc'), 'not-a-ciphertext');

            const result = FleetControlBridge.defineAgent({githubUsername: 'bob', harnessType: 'codex', credential: 'ghp_bob'});

            expect(result).toEqual({status: 'rejected', reason: expect.stringMatching(/^the credential store cannot be read, so no seat was added and no stored PAT was touched\. .*NEO_FLEET_SECRET_KEY/)});
            expect(result.reason).not.toContain(tmpDir)
        } finally {
            FleetRegistryService.dataDir = null;
            fs.rmSync(tmpDir, {recursive: true, force: true})
        }
    });

    test('defineAgent rejects a new unavailable tenant target before registry persistence', () => {
        registryStub.getAgent = id => {
            calls.push(['getAgent', id]);

            return null
        };

        const definition = {
            githubUsername: 'new-peer',
            harnessType   : 'codex',
            mcpTarget     : {kind: 'tenant', tenantId: 'missing'}
        };

        expect(FleetControlBridge.defineAgent(definition)).toEqual({
            status: 'rejected',
            reason: "MCP tenant 'missing' is unavailable."
        });
        expect(calls).toEqual([
            ['getAgent', 'new-peer'],
            ['resolveMcpResources', 'missing']
        ])
    });

    test('configureAgent forwards one curated payload and returns accepted/rejected domain outcomes', async () => {
        const intent = {id: 'alice', harnessType: 'claude-code', mcpServers: {'memory-core': false}};

        expect(await FleetControlBridge.configureAgent(intent)).toEqual({
            status: 'accepted',
            agent : {id: 'alice', harnessType: 'claude-code'}
        });
        expect(calls).toEqual([['configureAgent', intent]]);

        calls.length = 0;
        expect(await FleetControlBridge.configureAgent({id: 'ghost', harnessType: 'codex'}))
            .toEqual({status: 'rejected', reason: "Unknown agent 'ghost'."})
    });

    test('configureAgent exposes only controlled validation reasons; unexpected failures still throw', async () => {
        registryStub.configureAgent = () => {
            throw new TypeError("FleetRegistryService.configureAgent: unsupported field 'credential'.")
        };
        expect(await FleetControlBridge.configureAgent({id: 'alice', credential: 'secret'}))
            .toEqual({status: 'rejected', reason: "unsupported field 'credential'."});

        registryStub.configureAgent = () => { throw new Error('/secret/storage/path failed') };
        await expect(FleetControlBridge.configureAgent({id: 'alice', harnessType: 'codex'}))
            .rejects.toThrow('/secret/storage/path failed')
    });

    test('configureAgent admits only a connected NEW tenant target and never persists an unavailable one', async () => {
        const available = {
            id       : 'alice',
            mcpTarget: {kind: 'tenant', tenantId: 'connected'}
        };

        expect(await FleetControlBridge.configureAgent(available)).toEqual({
            status: 'accepted',
            agent : {id: 'alice', harnessType: undefined}
        });
        expect(calls).toEqual([
            ['getAgent', 'alice'],
            ['resolveMcpResources', 'connected'],
            ['configureAgent', available]
        ]);

        calls.length = 0;

        const unavailable = {
            id       : 'alice',
            mcpTarget: {kind: 'tenant', tenantId: 'missing'}
        };

        expect(await FleetControlBridge.configureAgent(unavailable)).toEqual({
            status: 'rejected',
            reason: "MCP tenant 'missing' is unavailable."
        });
        expect(calls).toEqual([
            ['getAgent', 'alice'],
            ['resolveMcpResources', 'missing']
        ])
    });

    test('configureAgent preserves an unchanged saved remote target for the start-time readiness gate', async () => {
        registryStub.getAgent = id => {
            calls.push(['getAgent', id]);

            return {id, mcpTarget: {kind: 'tenant', tenantId: 'stale-saved'}}
        };

        const intent = {
            id       : 'alice',
            mcpTarget: {kind: 'tenant', tenantId: 'stale-saved'}
        };

        expect((await FleetControlBridge.configureAgent(intent)).status).toBe('accepted');
        expect(calls).toEqual([
            ['getAgent', 'alice'],
            ['configureAgent', intent]
        ])
    });

    test('configureAgent takes a memory consent only while the seat holds no memory yet', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-memory-'));

        try {
            useSeatHomeQueue();
            managerStub.getLifecycleService = () => ({getInstanceRoot: () => root, isRunning: () => false});
            registryStub.getAgent           = id => { calls.push(['getAgent', id]); return id === 'alice' ? {id, harnessType: 'claude-desktop'} : null };

            const consent = {id: 'alice', memoryImport: 'none'};

            expect((await FleetControlBridge.configureAgent(consent)).status, 'a seat that never started').toBe('accepted');
            expect(calls).toEqual([['getAgent', 'alice'], ['configureAgent', consent]]);

            calls.length = 0;
            fs.mkdirSync(path.join(root, 'alice', 'memory'), {recursive: true});
            fs.writeFileSync(path.join(root, 'alice', 'memory', 'MEMORY.md'), 'the seat wrote this');

            expect(await FleetControlBridge.configureAgent(consent)).toEqual({
                status: 'rejected',
                code  : 'FLEET_SEAT_MEMORY_IMPORT_CLOSED',
                reason: "A seat's memory import is chosen before its first Start, and 'alice' already holds its memory."
            });
            expect(calls, 'nothing is written').toEqual([['getAgent', 'alice']]);
            expect((await FleetControlBridge.configureAgent({id: 'alice', memoryImport: null})).code, 'nor withdrawn').toBe('FLEET_SEAT_MEMORY_IMPORT_CLOSED');

            // the refusals a person can correct carry no code: the choice stays open
            calls.length = 0;
            expect(await FleetControlBridge.configureAgent({id: 'ghost', memoryImport: 'none'}), 'an unknown seat is the registry\'s answer')
                .toEqual({status: 'rejected', reason: "Unknown agent 'ghost'."});

            registryStub.configureAgent = () => { throw new TypeError("FleetRegistryService.configureAgent: memoryImport must name an agent's memory folder.") };
            expect(await FleetControlBridge.configureAgent({id: 'ghost', memoryImport: '/home/me/.ssh'}))
                .toEqual({status: 'rejected', reason: "memoryImport must name an agent's memory folder."})
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('a memory consent waits for a Start already holding the seat, and a seat that then runs refuses it', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-memory-'));

        try {
            let running = false, launch;

            useSeatHomeQueue();
            managerStub.getLifecycleService = () => ({getInstanceRoot: () => root, isRunning: () => running});
            registryStub.getAgent           = id => ({id, harnessType: 'claude-desktop'});

            // a Start holds the seat's home, and launches the seat when it settles
            const
                start   = managerStub.withSeatHome('alice', () => new Promise(resolve => { launch = () => { running = true; resolve() } })),
                consent = FleetControlBridge.configureAgent({id: 'alice', memoryImport: 'none'});

            await new Promise(resolve => setTimeout(resolve, 20));
            expect(calls, 'nothing is decided while the Start holds the seat').toEqual([]);

            launch();
            await start;

            expect(await consent).toEqual({
                status: 'rejected',
                code  : 'FLEET_SEAT_MEMORY_IMPORT_CLOSED',
                reason: "A seat's memory import is chosen before its first Start, and 'alice' is running."
            });
            expect(calls.filter(([name]) => name === 'configureAgent'), 'nothing is written').toEqual([])
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('a compact window waits for a Start holding the seat, then is in its checkout before the answer (#2501)', async () => {
        const
            root     = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-window-'))),
            settings = path.join(root, 'alice', 'neomjs', 'neo', '.claude', 'settings.local.json'),
            seat     = {id: 'alice', harnessType: 'claude-desktop', launchOwner: 'fleet', seatHome: path.join(root, 'alice'), metadata: {repo: {repoSlug: 'neomjs/neo'}}};

        try {
            fs.mkdirSync(path.join(root, 'alice', 'neomjs', 'neo'), {recursive: true});
            useSeatHomeQueue();
            managerStub.getManagedRoot  = () => root;
            registryStub.getAgent       = id => id === 'alice' ? seat : null;
            registryStub.configureAgent = ({id, compactWindow}) => id === 'alice' ? Object.assign(seat, {compactWindow}) : null;

            let release;

            const
                start  = managerStub.withSeatHome('alice', () => new Promise(resolve => { release = resolve })),
                answer = FleetControlBridge.configureAgent({id: 'alice', compactWindow: 850000});

            await new Promise(resolve => setTimeout(resolve, 20));
            expect(seat.compactWindow, 'nothing is recorded while the Start holds the seat').toBeUndefined();

            release();
            await start;

            expect(await answer).toEqual({status: 'accepted', agent: seat});
            expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({autoCompactWindow: 850000});

            fs.writeFileSync(settings, '[]');
            expect(await FleetControlBridge.configureAgent({id: 'alice', compactWindow: 600000})).toEqual({
                status: 'accepted', agent: seat, pending: "the seat's local settings did not take it: not a JSON object"
            });
            expect(await FleetControlBridge.configureAgent({id: 'ghost', compactWindow: 850000})).toEqual({status: 'rejected', reason: "Unknown agent 'ghost'."})
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('listAgents delegates to the registry roster', () => {
        expect(FleetControlBridge.listAgents()).toEqual([{id: 'alice'}, {id: 'bob'}]);
        expect(calls).toEqual([['listAgents']]);
    });

    test('getAgent delegates by id', () => {
        expect(FleetControlBridge.getAgent('alice')).toEqual({id: 'alice', planeCredential: 'none'});
        expect(calls).toEqual([['getAgent', 'alice']]);
    });

    // ---- read-observe: the boot-identity fact (advisory read verb; carries no lifecycle-write) ----

    test('getBootIdentity returns the injected source advisory fact — read-observe, never a lifecycle-write', async () => {
        const advisoryFact = {fact: {bootAt: '2026-07-04T00:00:00.000Z', sourceRef: 'abc123'}, classification: 'current', advisory: true, reason: 'fresh'};
        FleetControlBridge.bootIdentitySource = {produceBootIdentityFact: async () => { calls.push(['produceBootIdentityFact']); return advisoryFact; }};

        const result = await FleetControlBridge.getBootIdentity();

        expect(result).toEqual(advisoryFact);
        expect(result.advisory).toBe(true);   // advisory read — carries no restart / lifecycle-write command
        expect(calls).toEqual([['produceBootIdentityFact']]);
    });

    test('getBootIdentity yields an advisory-empty fact when the source is unwired — never fabricated liveness', () => {
        FleetControlBridge.bootIdentitySource = null;

        expect(FleetControlBridge.getBootIdentity()).toEqual({fact: null, classification: 'unknown', advisory: true, reason: 'no-boot-identity-source'});
    });

    // ---- read-observe: the memory an added seat could import (host-local; names, never contents) ----

    test('fleetMemoryCandidates serves the host source over the wire, and an unwired service says where they are read', async () => {
        const envelope = {
            capability: {state: 'wired'},
            candidates: [{family: 'codex', source: '/h/.codex-instances/emmy/memories', name: 'emmy', notes: 2, lastChanged: '2026-10-03T12:00:00.000Z'}],
            count     : 1
        };

        FleetControlBridge.memoryCandidatesSource = {readMemoryCandidates: async (...args) => { calls.push(['readMemoryCandidates', ...args]); return envelope; }};

        const wire = await dispatchFleetRequest(createFleetWireRequest('fleetMemoryCandidates', {}), FleetControlBridge);

        expect(wire).toMatchObject({ok: true, state: FLEET_WIRE_RESPONSE_STATES.ok, result: envelope});
        expect(calls, 'no params reach the host read').toEqual([['readMemoryCandidates']]);

        FleetControlBridge.memoryCandidatesSource = null;

        expect(FleetControlBridge.fleetMemoryCandidates(), 'unwired is not an empty host').toEqual({
            capability: {state: 'unavailable', reason: 'memory candidates are read on the host that holds the seats'},
            candidates: [],
            count     : 0
        })
    });

    test('scoped memory discovery binds the host seat and requires the producer echo', async () => {
        const instanceRoot = '/test/managed',
              agent        = {id: 'alice', harnessType: 'codex-desktop', seatHome: '/test/managed/alice'},
              envelope     = {capability: {state: 'wired'}, scope: {kind: 'seat', id: 'alice'}, candidates: [], count: 0};

        registryStub.getDefinition = id => id === agent.id ? agent : null;
        registryStub.getAgent = () => {throw new Error('public projection hides raw-launch ownership')};
        registryStub.getAgentsRoot = () => instanceRoot;
        managerStub.getLifecycleService = () => ({getInstanceRoot: () => instanceRoot});
        FleetControlBridge.memoryCandidatesSource = {readMemoryCandidates: async context => {
            calls.push(context);
            return envelope
        }};

        const result = await dispatchFleetRequest(createFleetWireRequest('fleetMemoryCandidates', {id: 'alice'}), FleetControlBridge);
        expect(result).toMatchObject({ok: true, result: envelope});
        expect(calls).toEqual([{agent, instanceRoot}]);

        for (const response of [
            {capability: {state: 'wired'}, candidates: [], count: 0},
            {...envelope, scope: {kind: 'seat', id: 'bob'}}
        ]) {
            FleetControlBridge.memoryCandidatesSource.readMemoryCandidates = async () => response;
            expect(await FleetControlBridge.fleetMemoryCandidates({id: 'alice'})).toMatchObject({capability: {state: 'unavailable'}, candidates: []})
        }
        FleetControlBridge.memoryCandidatesSource.readMemoryCandidates = async () => {throw new Error('unreadable source')};
        expect(await FleetControlBridge.fleetMemoryCandidates({id: 'alice'})).toMatchObject({capability: {state: 'unavailable'}});

        calls.length = 0;
        FleetControlBridge.memoryCandidatesSource.readMemoryCandidates = async context => {calls.push(context); return envelope};
        for (const params of [null, [], {id: ''}, {id: 2}, {id: 'alice', instanceRoot: '/attacker'}, {id: 'ghost'}]) {
            expect(await FleetControlBridge.fleetMemoryCandidates(params)).toMatchObject({capability: {state: 'unavailable'}})
        }
        agent.seatHome = '/old/alice';
        expect(await FleetControlBridge.fleetMemoryCandidates({id: 'alice'})).toMatchObject({capability: {state: 'unavailable'}});
        agent.seatHome = '/test/managed/alice';
        agent.metadata = {launch: {command: 'external-runtime'}};
        expect(await FleetControlBridge.fleetMemoryCandidates({id: 'alice'})).toMatchObject({capability: {state: 'unavailable'}});
        delete agent.metadata;
        registryStub.getAgentsRoot = () => '/different/registry';
        expect(await FleetControlBridge.fleetMemoryCandidates({id: 'alice'})).toMatchObject({capability: {state: 'unavailable'}});
        expect(calls, 'no invalid scope reaches filesystem discovery').toEqual([]);

        FleetControlBridge.memoryCandidatesSource = null;
        expect(await FleetControlBridge.fleetMemoryCandidates({id: 'alice'})).toMatchObject({capability: {state: 'unavailable'}})
    });

    // ---- read-observe: the deployment-state projection (advisory read verb; observe-only) ----

    test('fleetDeploymentState returns the injected source projection verbatim — read-observe, params ignored', async () => {
        const projection = {state: 'ok', reason: null, generatedAt: 1000, ageMs: 5, services: [{serviceKey: 'mc-server'}], maintenance: {backup: null, starvation: null}};
        FleetControlBridge.deploymentStateSource = {produceDeploymentState: async (...args) => { calls.push(['produceDeploymentState', ...args]); return projection; }};

        const result = await FleetControlBridge.fleetDeploymentState({limit: 5});

        expect(result).toBe(projection);
        expect(calls).toEqual([['produceDeploymentState']]); // no params reach the source — nothing to validate into an attack surface
        expect(result).not.toHaveProperty('restart');
    });

    test('fleetDeploymentState yields an honest unavailable projection when the source is unwired — never a fabricated plane', () => {
        FleetControlBridge.deploymentStateSource = null;

        expect(FleetControlBridge.fleetDeploymentState()).toEqual({
            state      : 'unavailable',
            reason     : 'deployment-state-source-unwired',
            generatedAt: null,
            ageMs      : null,
            services   : [],
            maintenance: {backup: null, starvation: null}
        });
    });

    // ---- read-observe: the fleet activity snapshot (advisory read verb; carries no lifecycle-write) ----

    test('fleetActivity returns the injected source snapshot — read-observe, never a lifecycle-write', async () => {
        const snapshot = {
            capability: {source: 'fleet:activity-adapters', state: 'wired', confidence: 'observed'},
            events    : [{type: 'lane-claim', source: 'memory-core:mailbox', agentId: 'neo-opus-vega', occurredAt: '2026-07-05T00:00:00.000Z', payload: {kind: 'a2a-lane-claim', subject: '[lane-claim] #14606'}}]
        };
        FleetControlBridge.activitySource = {readActivitySnapshot: async params => { calls.push(['readActivitySnapshot', params]); return snapshot; }};

        const result = await FleetControlBridge.fleetActivity({limit: 25});

        expect(result).toEqual(snapshot);
        expect(calls).toEqual([['readActivitySnapshot', {limit: 25}]]);   // bounds forwarded verbatim to the source
    });

    test('fleetActivity yields an honest source-not-wired snapshot when the source is unwired — never fabricated activity', () => {
        FleetControlBridge.activitySource = null;

        const result = FleetControlBridge.fleetActivity();

        expect(result.events).toEqual([]);   // no invented traffic
        expect(result.capability).toMatchObject({state: 'not-wired', confidence: 'none', reason: 'fleet activity source not wired'});
    });

    // ---- invoked history: source-owned envelopes + runtime-only explicit anchor write ----

    test('fleetHistory and markFleetCaughtUp route verbatim to one injected viewer-bound source', async () => {
        const snapshot = {
            capability: {state: 'wired'},
            partition : '@neo-opus-ada',
            window    : {windowStart: '2026-07-17T12:00:00.000Z', windowEnd: '2026-07-18T12:00:00.000Z'},
            sources   : {memory: {state: 'available'}, pullRequests: {state: 'available'}}
        };

        FleetControlBridge.historySource = {
            readHistory : async params => { calls.push(['readHistory', params]); return snapshot; },
            markCaughtUp: async params => { calls.push(['markCaughtUp', params]); return {status: 'advanced', lastSeen: params.windowEnd}; }
        };

        await expect(FleetControlBridge.fleetHistory({partition: '@neo-opus-ada'})).resolves.toBe(snapshot);
        await expect(FleetControlBridge.markFleetCaughtUp({windowEnd: snapshot.window.windowEnd})).resolves.toEqual({
            status  : 'advanced',
            lastSeen: snapshot.window.windowEnd
        });
        expect(calls).toEqual([
            ['readHistory', {partition: '@neo-opus-ada'}],
            ['markCaughtUp', {windowEnd: snapshot.window.windowEnd}]
        ])
    });

    test('an unwired history source is named unavailable; mark never fabricates an advance', () => {
        FleetControlBridge.historySource = null;

        expect(FleetControlBridge.fleetHistory({partition: '@neo-opus-ada'})).toMatchObject({
            capability: {state: 'unavailable'},
            partition : '@neo-opus-ada',
            window    : null,
            sources   : null
        });
        expect(FleetControlBridge.markFleetCaughtUp({windowEnd: '2026-07-18T12:00:00.000Z'}))
            .toEqual({status: 'not-wired', reason: 'fleet history source not wired'})
    });

    // ---- read-observe: the per-agent mailbox mirror (S1; advisory read verb, no mutation path) ----

    test('fleetMailboxMirror routes to the injected source — the bridge never authors an admission fact', async () => {
        const snapshot = {
            capability: {source: 'memory-core:mailbox', state: 'wired', confidence: 'observed', capturedAt: '2026-07-16T12:00:00.000Z', reason: null},
            admission : {state: 'granted', viewerIdentity: '@tobiu', subjectAgentId: '@neo-opus-vega', checkedAt: '2026-07-16T12:00:00.000Z', reason: null},
            rows      : [],
            page      : {limit: 50, offset: 0, count: 0}
        };
        FleetControlBridge.mailboxMirrorSource = {readMailboxMirror: async params => { calls.push(['readMailboxMirror', params]); return snapshot; }};

        const result = await FleetControlBridge.fleetMailboxMirror({subjectAgentId: '@neo-opus-vega', limit: 25, offset: 0});

        expect(result).toEqual(snapshot);
        // subject + bounds forwarded verbatim: the source owns the identity binding, not this verb
        expect(calls).toEqual([['readMailboxMirror', {subjectAgentId: '@neo-opus-vega', limit: 25, offset: 0}]]);

        FleetControlBridge.mailboxMirrorSource = null
    });

    test('fleetMailboxMirror unwired degrades through the ADAPTER shape — never an empty inbox for a missing feed', () => {
        FleetControlBridge.mailboxMirrorSource = null;

        const result = FleetControlBridge.fleetMailboxMirror({subjectAgentId: '@neo-opus-vega'});

        // "no mail" and "no mailbox feed" are different claims — only the producer may make the first
        expect(result.admission.state).toBe('unavailable');
        expect(result.admission.state).not.toBe('granted');
        expect(result.capability.state).toBe('degraded');
        expect(result.capability.reason).toContain('not wired');
        expect(result.rows).toEqual([]);
        expect(result.page.count).toBe(0);

        // shape-identical to a live snapshot: the consuming pane cannot tell the envelopes apart by
        // shape, only by state — an unwired verb that returned a DIFFERENT shape would make the
        // pane's fail-closed envelope guard read it as unrecognized rather than honestly unavailable
        expect(Object.keys(result).sort()).toEqual(['admission', 'capability', 'page', 'rows'])
    });

    test('fleetMailboxMirror observer mode returns the canonical answer and forwards only its scope, bounded filters and page', async () => {
        const
            oldSource = FleetControlBridge.mailboxMirrorSource,
            oldWriter = FleetControlBridge.composeWriter,
            answer    = {messages: [{messageId: 'MESSAGE:1'}], nextOffset: null, totalCount: 1},
            observed  = [];

        try {
            FleetControlBridge.mailboxMirrorSource = {readMailboxMirror: () => { throw new Error('observer must not enter the mirror adapter') }};
            FleetControlBridge.composeWriter = {observeMessages: args => { observed.push(args); return answer }};

            const result = await FleetControlBridge.fleetMailboxMirror({
                observer           : {scope: 'involves-me', memorySharing: 'team'},
                status             : 'all',
                threadId           : 'thread-1',
                taggedConcepts     : ['concept-1'],
                taskStates         : ['InputRequired'],
                taskOrder          : 'priority-age',
                since              : '2026-11-13T20:00:00.000Z',
                directOnly         : true,
                projection         : 'compact',
                includeArchived    : true,
                box                : 'all',
                fromIdentity       : '@author',
                limit              : 999,
                offset             : -4,
                agentIdentityNodeId: '@mallory'
            });

            expect(result).toBe(answer);
            expect(observed).toEqual([{
                observer       : {scope: 'involves-me', memorySharing: 'team'},
                box            : 'all',
                status         : 'all',
                fromIdentity   : '@author',
                threadId       : 'thread-1',
                taggedConcepts : ['concept-1'],
                taskStates     : ['InputRequired'],
                taskOrder      : 'priority-age',
                since          : '2026-11-13T20:00:00.000Z',
                directOnly     : true,
                projection     : 'compact',
                includeArchived: true,
                limit          : 999,
                offset         : -4
            }]);

            expect(FleetControlBridge.fleetMailboxMirror({observer: {scope: 'own', viewerIdentity: '@mallory'}}))
                .toEqual({status: 'rejected', reason: 'fleet: mailbox observer has unsupported field(s): viewerIdentity'});
            expect(FleetControlBridge.fleetMailboxMirror({observer: {scope: 'own'}, to: '@mallory'}))
                .toEqual({status: 'rejected', reason: 'fleet: observer reads do not accept caller identity selectors'});
            expect(observed).toHaveLength(1)
        } finally {
            FleetControlBridge.mailboxMirrorSource = oldSource;
            FleetControlBridge.composeWriter = oldWriter
        }
    });

    test('an unwired observer read is not answered as an empty mailbox', () => {
        const oldWriter = FleetControlBridge.composeWriter;

        try {
            FleetControlBridge.composeWriter = null;
            expect(FleetControlBridge.fleetMailboxMirror({observer: {scope: 'own'}})).toEqual({
                status: 'not-wired', reason: 'fleet: operator inbox observer read not wired'
            })
        } finally {
            FleetControlBridge.composeWriter = oldWriter
        }
    });

    test('setOperatorPresence writes through the plane and tells the fleet once per change (#1627)', async () => {
        const oldWriter = FleetControlBridge.composeWriter,
              record    = {mode: 'away', since: '2026-11-12T22:00:00.000Z', until: '2026-11-13T08:00:00.000Z', setBy: '@tobiu'},
              writes    = [],
              sent      = [];

        let changed = true;

        try {
            FleetControlBridge.composeWriter = {
                setOperatorPresence: args => { writes.push(args); return {operatorPresence: record, changed} },
                addMessage         : args => { sent.push(args); return {messageId: 'MESSAGE:notice'} }
            };

            expect(await FleetControlBridge.setOperatorPresence({mode: 'away', until: record.until}))
                .toEqual({operatorPresence: record, changed: true, notice: {messageId: 'MESSAGE:notice'}});
            expect(sent).toEqual([{
                to            : 'AGENT:*',
                subject       : '[operator-presence] away until 2026-11-13 08:00 UTC',
                body          : 'The operator is away until 2026-11-13 08:00 UTC. Keep driving; an operator-only ask (org admin, credentials, merges) waits for the return in one digest.',
                taggedConcepts: ['operator-presence'],
                wakeSuppressed: true
            }]);

            // the same click again changes nothing a reader sees, so nothing is announced
            changed = false;
            expect((await FleetControlBridge.setOperatorPresence({mode: 'away', until: record.until})).notice).toBe(null);
            expect(sent).toHaveLength(1);
            expect(writes).toEqual([{mode: 'away', until: record.until}, {mode: 'away', until: record.until}])
        } finally {
            FleetControlBridge.composeWriter = oldWriter
        }
    });

    test('a failed notice never undoes the presence write, and an unwired writer answers not-wired (#1627)', async () => {
        const oldWriter = FleetControlBridge.composeWriter,
              record    = {mode: 'present', since: '2026-11-13T07:00:00.000Z', until: null, setBy: '@tobiu'};

        try {
            FleetControlBridge.composeWriter = {
                setOperatorPresence: () => ({operatorPresence: record, changed: true}),
                addMessage         : () => { throw new Error('plane unreachable') }
            };

            expect(await FleetControlBridge.setOperatorPresence({mode: 'present'}))
                .toEqual({operatorPresence: record, changed: true, notice: {error: 'plane unreachable'}});

            FleetControlBridge.composeWriter = {addMessage: () => ({})};
            expect(await FleetControlBridge.setOperatorPresence({mode: 'away'}))
                .toEqual({status: 'not-wired', reason: 'fleet: operator presence writer not wired'})
        } finally {
            FleetControlBridge.composeWriter = oldWriter
        }
    });

    test('setSeatSleep validates whitelisted params, forwards to writer, drops retained presence via manager method, and classifies domain refusals (#2433)', async () => {
        const oldWriter = FleetControlBridge.composeWriter,
              writes    = [],
              sleepRec  = {identity: '@neo-opus-ada', state: 'asleep', wakeAt: '2026-12-14T08:00:00.000Z', wakeEarly: false, reason: 'budget', setBy: '@tobiu'};

        try {
            FleetControlBridge.composeWriter = {addMessage: () => ({})};
            expect(await FleetControlBridge.setSeatSleep({action: 'sleep', targetIdentity: '@neo-opus-ada', wakeAt: 'operator'}))
                .toEqual({status: 'not-wired', reason: 'fleet: seat sleep writer not wired'});

            FleetControlBridge.composeWriter = {
                addMessage  : () => ({}),
                setSeatSleep: args => { writes.push(args); return {seatSleep: sleepRec, changed: true} }
            };

            expect(await FleetControlBridge.setSeatSleep({action: 'sleep', wakeAt: 'operator'}))
                .toEqual({status: 'rejected', reason: 'targetIdentity is required'});
            expect(await FleetControlBridge.setSeatSleep({action: 'nap', targetIdentity: '@neo-opus-ada'}))
                .toEqual({status: 'rejected', reason: "action must be 'sleep' or 'wake'"});
            expect(await FleetControlBridge.setSeatSleep({action: 'wake', targetIdentity: '@neo-opus-ada', wakeAt: 'operator'}))
                .toEqual({status: 'rejected', reason: "wakeAt, wakeEarly, and reason apply to action 'sleep' only"});
            expect(writes).toEqual([]);

            expect(await FleetControlBridge.setSeatSleep({
                action        : 'sleep',
                targetIdentity: ' @neo-opus-ada ',
                wakeAt        : '2026-12-14T08:00:00.000Z',
                wakeEarly     : false,
                reason        : 'budget',
                now           : '1999-01-01T00:00:00.000Z'
            })).toEqual({seatSleep: sleepRec, changed: true});
            expect(writes).toEqual([{
                action        : 'sleep',
                targetIdentity: '@neo-opus-ada',
                wakeAt        : '2026-12-14T08:00:00.000Z',
                wakeEarly     : false,
                reason        : 'budget'
            }]);
            expect(calls).toEqual([['clearRetainedPresenceSnapshot']]);

            FleetControlBridge.composeWriter = {
                addMessage  : () => ({}),
                setSeatSleep: () => { throw new Error('internal sqlite error at /private/var/db') }
            };
            await expect(FleetControlBridge.setSeatSleep({action: 'wake', targetIdentity: '@neo-opus-ada'}))
                .rejects.toThrow(/internal sqlite error/)
        } finally {
            FleetControlBridge.composeWriter = oldWriter
        }
    });

    // ---- delegation: the lifecycle (start / stop / restart / remove / status) half ----

    test('startAgent delegates to the manager and resolves its lifecycle status', async () => {
        await expect(FleetControlBridge.startAgent('alice')).resolves.toEqual({id: 'alice', state: 'running'});
        expect(calls).toEqual([['startAgent', 'alice']]);
    });

    test('stopAgent delegates to the manager', async () => {
        await expect(FleetControlBridge.stopAgent('alice')).resolves.toEqual({success: true, id: 'alice', state: 'stopped'});
        expect(calls).toEqual([['stopAgent', 'alice']]);
    });

    test('native wake setup carries an explicit seat choice without accepting host coordinates', async () => {
        managerStub.startAgent = async (id, options) => { calls.push([id, options]); return {id, state: 'running'} };
        const expectedStartedAt = '2026-11-15T00:00:00Z',
              request           = {agentId: 'alice', activateNativeWake: true, expectedStartedAt};

        await expect(dispatchFleetRequest(createFleetWireRequest('startAgent', request), FleetControlBridge))
            .resolves.toMatchObject({ok: true, result: {id: 'alice', state: 'running'}});
        for (const invalid of [{agentId: 'alice'}, {...request, expectedStartedAt: ''}, {...request, instanceHome: '/other'}, {...request, activateNativeWake: 'true'}]) {
            await expect(FleetControlBridge.startAgent(invalid)).resolves.toMatchObject({status: 'rejected'});
        }
        expect(calls).toEqual([['alice', {activateNativeWake: true, expectedStartedAt}]]);
    });

    test('restartAgent delegates to the manager', async () => {
        await expect(FleetControlBridge.restartAgent('alice')).resolves.toEqual({id: 'alice', state: 'running'});
        expect(calls).toEqual([['restartAgent', 'alice']]);
    });

    test('the existing restart wire carries the exact-generation precondition without dropping it', async () => {
        managerStub.restartAgent = async (id, options) => { calls.push(['restart', id, options]); return {id, state: 'running'} };
        const expectedRuntimeGeneration = 'a'.repeat(64);
        await expect(dispatchFleetRequest(createFleetWireRequest('restartAgent', {agentId: 'alice', expectedRuntimeGeneration}), FleetControlBridge))
            .resolves.toMatchObject({ok: true, result: {id: 'alice', state: 'running'}});
        expect(calls).toEqual([['restart', 'alice', {expectedRuntimeGeneration}]]);
        for (const request of [{agentId: 'alice'}, {agentId: 'alice', expectedRuntimeGeneration: null},
            {agentId: 'alice', expectedRuntimeGeneration, extra: true}]) {
            expect(await FleetControlBridge.restartAgent(request)).toMatchObject({status: 'rejected'});
        }
        expect(calls).toHaveLength(1);
    });

    test('an exact runtime refusal survives the wire as a domain result', async () => {
        managerStub.restartAgent = async () => { throw Object.assign(new Error('FleetManager.restartAgent: the runtime target changed.'), {code: 'runtime-target-changed'}) };
        await expect(dispatchFleetRequest(createFleetWireRequest('restartAgent', {agentId: 'alice', expectedRuntimeGeneration: 'a'.repeat(64)}), FleetControlBridge))
            .resolves.toMatchObject({ok: true, result: {status: 'rejected', code: 'runtime-target-changed'}});
    });

    test('startAgent and restartAgent carry optional trialGenerationId and surface generation-not-waiting refusals (#2410)', async () => {
        const trialGenerationId = 'd'.repeat(64), expectedRuntimeGeneration = 'a'.repeat(64);
        managerStub.startAgent   = async (id, options) => { calls.push(['start', id, options]); return {id, state: 'running'} };
        managerStub.restartAgent = async (id, options) => { calls.push(['restart', id, options]); return {id, state: 'running'} };

        await expect(dispatchFleetRequest(createFleetWireRequest('startAgent', {agentId: 'julia', trialGenerationId}), FleetControlBridge))
            .resolves.toMatchObject({ok: true, result: {id: 'julia', state: 'running'}});
        await expect(dispatchFleetRequest(createFleetWireRequest('restartAgent', {agentId: 'julia', trialGenerationId}), FleetControlBridge))
            .resolves.toMatchObject({ok: true, result: {id: 'julia', state: 'running'}});
        await expect(dispatchFleetRequest(createFleetWireRequest('restartAgent', {agentId: 'julia', expectedRuntimeGeneration, trialGenerationId}), FleetControlBridge))
            .resolves.toMatchObject({ok: true, result: {id: 'julia', state: 'running'}});
        expect(calls).toEqual([
            ['start', 'julia', {trialGenerationId}],
            ['restart', 'julia', {trialGenerationId}],
            ['restart', 'julia', {expectedRuntimeGeneration, trialGenerationId}]
        ]);

        for (const bad of [{agentId: 'julia', trialGenerationId: ''}, {agentId: 'julia', trialGenerationId: null}, {agentId: 'julia', trialGenerationId, extra: 1}]) {
            await expect(FleetControlBridge.startAgent(bad)).resolves.toMatchObject({status: 'rejected'});
            await expect(FleetControlBridge.restartAgent(bad)).resolves.toMatchObject({status: 'rejected'});
        }
        expect(calls).toHaveLength(3);

        // Stale/proven/rejected/gone trialGenerationId survives the wire with code 'generation-not-waiting'
        managerStub.startAgent   = async () => { throw Object.assign(new Error("FleetManager.startAgent: harness generation 'dddddddddddd' is not waiting for trial."), {code: 'generation-not-waiting'}) };
        managerStub.restartAgent = async () => { throw Object.assign(new Error("FleetManager.restartAgent: harness generation 'dddddddddddd' is not waiting for trial."), {code: 'generation-not-waiting'}) };
        await expect(dispatchFleetRequest(createFleetWireRequest('startAgent', {agentId: 'julia', trialGenerationId}), FleetControlBridge))
            .resolves.toMatchObject({ok: true, result: {status: 'rejected', code: 'generation-not-waiting'}});
        await expect(dispatchFleetRequest(createFleetWireRequest('restartAgent', {agentId: 'julia', trialGenerationId}), FleetControlBridge))
            .resolves.toMatchObject({ok: true, result: {status: 'rejected', code: 'generation-not-waiting'}});
    });

    test('skipAgentDependencies delegates to the manager, and the wire routes it', async () => {
        expect(FleetControlBridge.skipAgentDependencies('alice')).toEqual({id: 'alice', skippedStarts: 1});
        await expect(dispatchFleetRequest(createFleetWireRequest('skipAgentDependencies', 'alice'), FleetControlBridge))
            .resolves.toMatchObject({ok: true, state: FLEET_WIRE_RESPONSE_STATES.ok, result: {id: 'alice', skippedStarts: 1}});
        expect(calls).toEqual([['skipAgentDependencies', 'alice'], ['skipAgentDependencies', 'alice']]);
    });

    test('removeAgent delegates to the manager compose (stop + deregister)', async () => {
        await expect(FleetControlBridge.removeAgent('alice')).resolves.toEqual({success: true, id: 'alice'});
        expect(calls).toEqual([['removeAgent', 'alice']]);
    });

    test('setRepo delegates the single payload to the manager and answers the updated definition as accepted (fleet authority)', () => {
        const payload = {id: 'alice', cloneUrl: 'https://github.com/x/y.git', repoSlug: 'x/y'};
        expect(FleetControlBridge.setRepo(payload)).toEqual({status: 'accepted', agent: {id: 'alice', metadata: {repo: payload}}});
        expect(calls).toEqual([['setRepo', payload]]);
    });

    test('prepareRepos preserves every declared outcome through the actual wire and bridge', async () => {
        const payload = {id: 'alice'};
        for (const result of [null, {state: 'at-start', repos: []}, {state: 'identity-unavailable', repos: []},
            {state: 'complete', repos: [{repoSlug: 'x/y', state: 'prepared', via: 'prepare', at: '2026-10-11T01:00:00.000Z'}]},
            {state: 'superseded', repos: [{repoSlug: 'x/y', state: 'prepared'}]}]) {
            managerStub.prepareRepos = input => {expect(input).toEqual(payload); return Promise.resolve(result)};
            expect(await dispatchFleetRequest(createFleetWireRequest('prepareRepos', payload), FleetControlBridge))
                .toMatchObject({ok: true, result})
        }
    });

    test('removeRepoCheckout preserves success, refusal and unknown-seat outcomes through the wire', async () => {
        const payload = {id: 'alice', repoSlug: 'x/y'};
        for (const result of [null, {removed: true, repoPath: '/fixture/alice/x/y'}, {removed: false, reason: 'Keep the unpushed commits.'}]) {
            managerStub.removeRepoCheckout = input => {expect(input).toEqual(payload); return Promise.resolve(result)};
            expect(await dispatchFleetRequest(createFleetWireRequest('removeRepoCheckout', payload), FleetControlBridge))
                .toMatchObject({ok: true, result})
        }
    });

    test('setRepos delegates the single payload to the manager and answers the updated definition as accepted (fleet authority)', () => {
        const payload = {id: 'alice', repos: [{repoSlug: 'neomjs/neo-agent-brain'}]};
        expect(FleetControlBridge.setRepos(payload)).toEqual({status: 'accepted', agent: {id: 'alice', metadata: {repos: payload.repos}}});
        expect(calls).toEqual([['setRepos', payload]]);
    });

    test('setRepo and setRepos answer every refusal the manager names as a rejection a Body surface can render, on the wire too', async () => {
        let seat = {id: 'alice', metadata: {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}};

        const credentialed = 'https://u:ghp_SECRET@github.com/x/y.git';

        // the real manager, so each reason is one FleetManager actually gives, not a fixture's
        FleetManager.lifecycleService = {getRegistry: () => ({
            getAgent   : id => id === seat.id ? seat : null,
            updateAgent: (id, patch) => { calls.push(['updateAgent', id, patch]); return id === seat.id ? {...seat, ...patch} : null }
        })};
        FleetControlBridge.manager = FleetManager;

        try {
            for (const [method, payload, rule] of [
                ['setRepo',  {id: 'alice', repoSlug: 'X Y'},                                    /repoSlug must be/],
                ['setRepo',  {id: 'alice', repoSlug: 'x/y', cloneUrl: credentialed},            /the clone URL must be/],
                ['setRepos', {id: 'alice', repos: 'x/y'},                                       /must be an array/],
                ['setRepos', {id: 'alice', repos: [{repoSlug: 'X Y'}]},                         /repoSlug must be/],
                ['setRepos', {id: 'alice', repos: [{repoSlug: 'x/y', cloneUrl: credentialed}]}, /the clone URL must be/],
                ['setRepos', {id: 'alice', repos: [{repoSlug: 'x/y'}, {repoSlug: 'x/y'}]},      /listed twice/],
                ['setRepos', {id: 'alice', repos: [{repoSlug: 'neomjs/neo'}]},                  /the working repository/]
            ]) {
                const
                    outcome = FleetControlBridge[method](payload),
                    wire    = await dispatchFleetRequest(createFleetWireRequest(method, payload), FleetControlBridge);

                expect(outcome.status, `${method} ${JSON.stringify(payload)}`).toBe('rejected');
                expect(outcome.reason).toMatch(rule);
                expect(outcome.reason).not.toMatch(/FleetManager|SECRET/);
                expect(wire).toMatchObject({ok: true, state: FLEET_WIRE_RESPONSE_STATES.ok, result: outcome});
                expect(JSON.stringify(wire)).not.toMatch(/SECRET/)
            }

            expect(calls, 'no refusal wrote the registry').toEqual([]);

            expect(FleetControlBridge.setRepo({id: 'ghost', repoSlug: 'x/y'})).toEqual({status: 'rejected', reason: "Unknown agent 'ghost'."});
            expect(FleetControlBridge.setRepos({id: 'ghost', repos: []})).toEqual({status: 'rejected', reason: "Unknown agent 'ghost'."});

            seat = {id: 'alice', metadata: {}};
            expect(FleetControlBridge.setRepos({id: 'alice', repos: [{repoSlug: 'x/y'}]}).reason).toMatch(/no working repository/)
        } finally {
            FleetManager.lifecycleService = null
        }
    });

    test('a Start stalled on a held runtime lease answers the named holder on the wire, never its token', async () => {
        const root  = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-runtime-lease-'))), held = holdRuntimeGenerationReferences({directory: root});
        const token = JSON.parse(fs.readFileSync(path.join(root, RUNTIME_REFERENCE_LEASE), 'utf8')).ownerToken;

        FleetManager.lifecycleService = {
            beginStart          : () => new AbortController().signal,
            dependencySkipSignal: () => new AbortController().signal,
            finishStart() {},
            getRegistry         : () => ({getAgent: id => ({id})})
        };
        FleetManager.managedRoot         = '/managed';
        FleetManager.provisionAndStartFn = () => waitForRuntimeGenerationReferences({directory: root, deadlineMs: 50});
        FleetControlBridge.manager       = FleetManager;

        try {
            const wire = await dispatchFleetRequest(createFleetWireRequest('startAgent', 'alice'), FleetControlBridge);

            expect(wire).toMatchObject({ok: true, state: FLEET_WIRE_RESPONSE_STATES.ok,
                result: {status: 'rejected', code: 'RUNTIME_REFERENCES_HELD'}});
            expect(wire.result.reason).toContain(`fleet-runtime-references pid ${process.pid}`);
            expect(JSON.stringify(wire)).not.toContain(token);
            held.assertCurrent();
        } finally {
            held.release();
            fs.rmSync(root, {recursive: true, force: true});
            FleetManager.lifecycleService    = null;
            FleetManager.managedRoot         = null;
            FleetManager.provisionAndStartFn = null;
        }
    });

    test('startAgent and restartAgent answer every refusal their start path names as a rejection, on the wire too (#751)', async () => {
        let refusal;

        // the real manager's own start gate, then the provisioned start behind it
        FleetManager.lifecycleService = {
            beginStart          : () => new AbortController().signal,
            dependencySkipSignal: () => new AbortController().signal,
            finishStart() {},
            getRegistry: () => ({
                getAgent: id => id === 'released' ? {id, launchOwner: 'external', launchOwnerSince: '2026-10-02T00:00:00.000Z'} : {id}
            })
        };
        FleetManager.managedRoot         = '/managed';
        FleetManager.provisionAndStartFn = async () => { throw refusal };
        FleetControlBridge.manager       = FleetManager;

        const warnings = [], warn = console.warn;

        console.warn = (...args) => warnings.push(args.join(' '));

        try {
            for (const [method, id, thrown, reason] of [
                ['startAgent',   'released', null, "agent 'released' was released to its own harness: adopt it to start it here."],
                ['startAgent',   'alice', new Error("startAgentProvisioned: agent 'alice' has no GitHub PAT stored; store one before starting it."),
                    "agent 'alice' has no GitHub PAT stored; store one before starting it."],
                ['restartAgent', 'alice', new Error("FleetLifecycleService.start: harness binary 'claude' not found or not executable for agent 'alice'."),
                    "harness binary 'claude' not found or not executable for agent 'alice'."],
                ['startAgent',   'alice', new Error("FleetLifecycleService.assertRemoteMcpCapability: harness binary 'opencode' is unavailable for agent 'alice'."),
                    "harness binary 'opencode' is unavailable for agent 'alice'."],
                // the workspace failure answers its code: its message can carry a local path
                ['startAgent',   'alice', new ManagedWorkspacePreparationError('prepareManagedAgentWorkspace: ENOENT /Applications/Neo Harness.app/.codex/config.template.toml'),
                    "the seat's workspace could not be prepared (FLEET_WORKSPACE_PREPARATION_FAILED); the Fleet log names the artifact."]
            ]) {
                refusal = thrown;
                FleetManager.stopAgent = async () => ({success: true});

                const wire = await dispatchFleetRequest(createFleetWireRequest(method, id), FleetControlBridge);

                expect(wire, `${method} ${id}`).toMatchObject({ok: true, state: FLEET_WIRE_RESPONSE_STATES.ok, result: {status: 'rejected', reason}});
                expect(JSON.stringify(wire)).not.toMatch(/Applications|FleetManager\.|startAgentProvisioned:|at \w+ \(/)
            }

            // every code the preparation and its file rules raise is answered, so the bridge's list cannot fall behind them
            const codes = new Set(['prepareManagedAgentWorkspace.mjs', 'residentFile.mjs'].flatMap(name =>
                fs.readFileSync(new URL(`../../../../../../ai/services/fleet/${name}`, import.meta.url), 'utf8').match(/FLEET_WORKSPACE_[A-Z_]+/g)));

            expect(codes).toContain('FLEET_WORKSPACE_PREPARATION_FAILED');

            for (const code of codes) {
                refusal = new ManagedWorkspacePreparationError('prepareManagedAgentWorkspace: failed', {code});

                expect((await dispatchFleetRequest(createFleetWireRequest('startAgent', 'alice'), FleetControlBridge)).result, code)
                    .toEqual({status: 'rejected', reason: `the seat's workspace could not be prepared (${code}); the Fleet log names the artifact.`})
            }

            // the Fleet log the reason points at names the artifact; the wire still carries the code only
            const artifact = {path: '/agents/alice/neomjs/neo/.codex/config.toml', status: 'DIVERGENT', ownedKeys: 'mcp_servers."neo-mjs-*"', reason: 'non-transport managed keys differ'};

            refusal = new ManagedWorkspacePreparationError(`prepareManagedAgentWorkspace: refusing at '${artifact.path}'.`, {code: 'FLEET_WORKSPACE_DIVERGENT', artifact});
            warnings.length = 0;

            const logged = await dispatchFleetRequest(createFleetWireRequest('restartAgent', 'alice'), FleetControlBridge);

            expect(logged.result).toEqual({status: 'rejected', reason: "the seat's workspace could not be prepared (FLEET_WORKSPACE_DIVERGENT); the Fleet log names the artifact."});
            expect(JSON.stringify(logged)).not.toContain(artifact.path);
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toMatch(/^\[fleet\] Start refused: /);
            expect(warnings[0]).toContain(JSON.stringify(artifact))

            // a memory-import refusal carries its named fields beside the reason, each only when known, and
            // nothing else of the error; a refusal without them answers exactly as before
            const startResult = async thrown => {
                refusal = thrown;
                return (await dispatchFleetRequest(createFleetWireRequest('startAgent', 'alice'), FleetControlBridge)).result
            };

            expect(await startResult(Object.assign(new Error('startAgentProvisioned: the memory import did not converge: the source holds no memory to copy. The seat does not start.'),
                {code: 'FLEET_SEAT_MEMORY_IMPORT_UNCONVERGED', step: 'memory import', source: '/home/x/.claude/projects/-x/memory', destination: '/agents/alice/memory', canary: 'never'}))).toEqual({
                status: 'rejected', reason: 'the memory import did not converge: the source holds no memory to copy. The seat does not start.',
                code  : 'FLEET_SEAT_MEMORY_IMPORT_UNCONVERGED', step: 'memory import', source: '/home/x/.claude/projects/-x/memory', destination: '/agents/alice/memory'
            });
            expect(await startResult(Object.assign(new Error("startAgentProvisioned: the memory import needs the seat's repository: set it before starting it."),
                {code: 'FLEET_SEAT_MEMORY_IMPORT_UNCONVERGED', step: 'memory import', source: '/home/x/.claude/projects/-x/memory', destination: null}))).toEqual({
                status: 'rejected', reason: "the memory import needs the seat's repository: set it before starting it.",
                code  : 'FLEET_SEAT_MEMORY_IMPORT_UNCONVERGED', step: 'memory import', source: '/home/x/.claude/projects/-x/memory'
            });
            expect(await startResult(new Error("startAgentProvisioned: agent 'alice' has no GitHub PAT stored; store one before starting it.")))
                .toEqual({status: 'rejected', reason: "agent 'alice' has no GitHub PAT stored; store one before starting it."});

            // anything unnamed stays the dispatcher's generic failure, its message never on the wire, and
            // so does a preparation code its producer never raises
            for (const unnamed of [
                new Error('/secret/storage/path failed'),
                new ManagedWorkspacePreparationError('/secret/storage/path failed', {code: 'FLEET_WORKSPACE_SECRET_CANARY'})
            ]) {
                refusal = unnamed;

                const wire = await dispatchFleetRequest(createFleetWireRequest('startAgent', 'alice'), FleetControlBridge);

                expect(wire).toMatchObject({ok: false, state: FLEET_WIRE_RESPONSE_STATES.operationFailed, error: "fleet: 'startAgent' failed"});
                expect(JSON.stringify(wire)).not.toMatch(/secret|SECRET/)
            }
        } finally {
            console.warn                     = warn;
            FleetManager.lifecycleService    = null;
            FleetManager.managedRoot         = null;
            FleetManager.provisionAndStartFn = null;
            delete FleetManager.stopAgent
        }
    });

    test('setRepo and setRepos rethrow a failure that is not a refusal, so the dispatcher still sanitizes it', async () => {
        for (const [method, payload] of [['setRepo', {id: 'alice', repoSlug: 'x/y'}], ['setRepos', {id: 'alice', repos: []}]]) {
            managerStub[method] = () => { throw new Error('/secret/storage/path failed') };

            expect(() => FleetControlBridge[method](payload)).toThrow('/secret/storage/path failed');
            expect(await dispatchFleetRequest(createFleetWireRequest(method, payload), FleetControlBridge))
                .toMatchObject({ok: false, state: FLEET_WIRE_RESPONSE_STATES.operationFailed, error: `fleet: '${method}' failed`})
        }
    });

    test('setAvatar delegates the single payload to the manager definition-update (fleet authority)', () => {
        const payload = {id: 'alice', avatarUrl: 'https://cdn/x.png'};
        expect(FleetControlBridge.setAvatar(payload)).toEqual({id: 'alice', metadata: {avatarUrl: 'https://cdn/x.png'}});
        expect(calls).toEqual([['setAvatar', payload]]);
    });

    test('adoptAgent / releaseAgent delegate the single payload to the manager (fleet authority)', () => {
        expect(FleetControlBridge.adoptAgent({id: 'alice'})).toEqual({id: 'alice', launchOwner: 'fleet'});
        expect(FleetControlBridge.releaseAgent({id: 'alice'})).toEqual({id: 'alice', launchOwner: 'external'});
        expect(calls).toEqual([['adoptAgent', {id: 'alice'}], ['releaseAgent', {id: 'alice'}]]);
    });

    test('fleetStatus delegates to the manager repo-status aggregator', () => {
        expect(FleetControlBridge.fleetStatus()).toEqual([{id: 'alice', repo: 'clean'}]);
        expect(calls).toEqual([['fleetRepoStatus']]);
    });

    test('fleetSeatGitIdentity delegates the single payload to the manager\'s identity read', async () => {
        const answer = {state: 'derived', source: 'public', name: 'Alice', email: 'alice@example.test'};

        managerStub.fleetSeatGitIdentity = async params => { calls.push(['fleetSeatGitIdentity', params]); return answer };

        expect(await FleetControlBridge.fleetSeatGitIdentity({id: 'alice'})).toEqual(answer);
        expect(calls).toEqual([['fleetSeatGitIdentity', {id: 'alice'}]]);
    });

    test('fleetSeatModelCatalog delegates the single payload to the manager\'s catalog read', async () => {
        const answer = {state: 'complete', models: [{id: 'gpt-6-astra'}], reason: null};

        managerStub.fleetSeatModelCatalog = async params => { calls.push(['fleetSeatModelCatalog', params]); return answer };

        expect(await FleetControlBridge.fleetSeatModelCatalog({id: 'sophie'})).toEqual(answer);
        expect(calls).toEqual([['fleetSeatModelCatalog', {id: 'sophie'}]]);
    });

    test('seat window-target wire verbs route through dispatchFleetRequest -> FleetControlBridge -> FleetManager without unused listHostDisplays', async () => {
        const
            displayUuid = 'CD0777E9-12A6-4060-A69A-A0721A04AD24',
            target      = {displayUuid, rect: {x: 0, y: 0, width: 960, height: 1067}, setAt: '2026-12-26T09:00:00.000Z'},
            displays    = [{displayUuid, displayId: '69734406', name: 'Studio Display', isPrimary: false, bounds: {x: 2056, y: 0, width: 3840, height: 2160}, workArea: {x: 2056, y: 25, width: 3840, height: 2135}}];

        managerStub.getSeatWindowState    = async p => { calls.push(['getSeatWindowState', p]); return {agentId: p.agentId, supported: true, displays, target, lastCaptured: null, windowPlacement: null} };
        managerStub.setSeatWindowTarget   = async p => { calls.push(['setSeatWindowTarget', p]); return {status: 'accepted', agentId: p.agentId, target} };
        managerStub.adoptSeatWindowTarget = async p => { calls.push(['adoptSeatWindowTarget', p]); return {status: 'adopted', agentId: p.agentId, target} };
        managerStub.applySeatWindowTarget = async p => { calls.push(['applySeatWindowTarget', p]); return {state: 'applied', source: 'target', displayUuid, rect: {x: 2056, y: 25, width: 960, height: 1067}, target} };

        expect(typeof FleetControlBridge.listHostDisplays).toBe('undefined');
        expect(await dispatchFleetRequest(createFleetWireRequest('getSeatWindowState', {agentId: 'maryam'}), FleetControlBridge))
            .toMatchObject({ok: true, state: FLEET_WIRE_RESPONSE_STATES.ok, result: {agentId: 'maryam', displays, target}});
        expect(await dispatchFleetRequest(createFleetWireRequest('setSeatWindowTarget', {agentId: 'maryam', target: {displayUuid, rect: target.rect}}), FleetControlBridge))
            .toMatchObject({ok: true, result: {status: 'accepted', target}});
        expect(await dispatchFleetRequest(createFleetWireRequest('adoptSeatWindowTarget', {agentId: 'maryam'}), FleetControlBridge))
            .toMatchObject({ok: true, result: {status: 'adopted', target}});
        expect(await dispatchFleetRequest(createFleetWireRequest('applySeatWindowTarget', {agentId: 'maryam'}), FleetControlBridge))
            .toMatchObject({ok: true, result: {state: 'applied', source: 'target', displayUuid, rect: {x: 2056, y: 25, width: 960, height: 1067}}});
        expect(calls).toEqual([
            ['getSeatWindowState', {agentId: 'maryam'}],
            ['setSeatWindowTarget', {agentId: 'maryam', target: {displayUuid, rect: target.rect}}],
            ['adoptSeatWindowTarget', {agentId: 'maryam'}],
            ['applySeatWindowTarget', {agentId: 'maryam'}]
        ])
    });

    test('fleetRuntimeStatus delegates to the manager runtime aggregator', () => {
        managerStub.fleetRuntimeStatus = () => { calls.push(['fleetRuntimeStatus']); return [{agentId: 'alice', state: 'running', running: true, confidence: 'observed', source: 'fleet:runtimeStatus'}]; };
        expect(FleetControlBridge.fleetRuntimeStatus()).toEqual([{agentId: 'alice', state: 'running', running: true, confidence: 'observed', source: 'fleet:runtimeStatus'}]);
        expect(calls).toEqual([['fleetRuntimeStatus']]);
    });


    test('fleetRoster reads the lanes the activity read holds and never reads the mailbox itself', async () => {
        const {wireFleetActivityReadSource} = await import('../../../../../../ai/services/fleet/wireFleetActivityReadSource.mjs');
        let   mailboxCalls                  = 0;
        registryStub.listAgents = () => [{id: 'registry-seat', githubUsername: 'alice'}];
        managerStub.fleetRuntimeStatus = () => [];
        FleetControlBridge.identityResolver = () => ({});
        wireFleetActivityReadSource({
            bridge               : FleetControlBridge,
            resolveViewerIdentity: () => '@viewer',
            // the broadcast reaches the team observation only, never the viewer's own page
            listMessages         : async args => {
                const messages = args.observer
                    ? [{messageId: 'MESSAGE:lane', subject: '[lane-claim] taking one lane', from: '@alice', to: 'AGENT:*', sentAt: '2026-10-02T09:00:00.000Z'}]
                    : [];

                mailboxCalls++;
                return {
                    messages, totalCount: messages.length, truncated: false, nextOffset: null, limit: args.limit, offset: 0,
                    ...(args.observer && {observation: {admissionKey: 'key', clamped: false, planeId: 'plane', policy: 'team', scope: 'all', viewer: '@viewer'}})
                }
            },
            readPrLane: async () => ({capability: {state: 'wired'}, events: []})
        });
        expect((await FleetControlBridge.fleetRoster()).rows[0].sources.lane.state).toBe('not-wired');
        expect(mailboxCalls).toBe(0);
        await FleetControlBridge.fleetActivity();
        expect(mailboxCalls, 'the activity page and the lane observation').toBe(2);
        const row = (await FleetControlBridge.fleetRoster()).rows[0];
        expect(row).toMatchObject({laneLine: '[lane-claim] taking one lane', laneClaimedAt: '2026-10-02T09:00:00.000Z', sources: {lane: {state: 'wired'}}});
        expect(mailboxCalls).toBe(2);
        expect((await FleetControlBridge.fleetRoster()).capabilities.lane.scanned).toBe(1);
    });

    // ---- fleetRoster: the assembled cockpit DTO with the identity join (the Brain-side assembler) ----

    test('fleetRoster assembles roster + repo + runtime and joins identity display facts through the resolver seam', async () => {
        registryStub.listAgents = () => {
            calls.push(['listAgents']);
            return [
                {id: 'neo-gpt-euclid', githubUsername: 'neo-gpt-euclid', harnessType: 'codex'},
                {id: 'guest-agent', githubUsername: 'guest-agent', harnessType: 'claude-code'}
            ];
        };
        managerStub.fleetRepoStatus    = () => { calls.push(['fleetRepoStatus']); return [{agentId: 'neo-gpt-euclid', state: 'checkout'}]; };
        managerStub.fleetRuntimeStatus = () => { calls.push(['fleetRuntimeStatus']); return [{agentId: 'neo-gpt-euclid', state: 'running', running: true, confidence: 'observed'}]; };

        // the ONE join seam — injected here, so the spec pins the SEAM without depending on live root values
        FleetControlBridge.identityResolver = (login, options) => {
            calls.push(['resolveIdentityDisplay', login, options]);
            return login === 'neo-gpt-euclid' ? {family: 'gpt', engineTag: 'GPT-5.6 Sol'} : {family: null, engineTag: null};
        };

        const dto = await FleetControlBridge.fleetRoster();

        // the resolver was consulted once per agent, keyed by githubUsername
        expect(calls).toContainEqual(['resolveIdentityDisplay', 'neo-gpt-euclid', {planeIdentity: null}]);
        expect(calls).toContainEqual(['resolveIdentityDisplay', 'guest-agent', {planeIdentity: null}]);

        expect(dto.rows).toHaveLength(2);
        expect(dto.rows[0]).toMatchObject({
            id       : 'neo-gpt-euclid',
            family   : 'gpt',
            engineTag: 'GPT-5.6 Sol',
            lifecycle: {state: 'running', confidence: 'observed'},
            sources  : {runtime: {state: 'wired'}}
        });

        // no identity root -> null facts (rendered unclassified/tagless, never guessed) + honest runtime gap
        expect(dto.rows[1]).toMatchObject({
            id       : 'guest-agent',
            family   : null,
            engineTag: null,
            lifecycle: {state: 'not-wired', confidence: 'none'}
        });

        // activity stays on its own verb; the DTO declares that honestly rather than duplicating it
        expect(dto.capabilities.activity.state).toBe('not-wired');
        expect(dto.capabilities.runtime.state).toBe('wired');
    });

    test('fleetRoster forwards manager.fleetHarnessGenerations into cockpit DTO and tolerates absent producer (#2103)', async () => {
        const summary = [{family: 'claude-desktop', optedIn: true, state: 'checked', outcome: 'rejected', selectedVersion: '6.6395.1', candidateVersion: '18.35363.2', reason: 'probe-refused:app-contract-marker-missing', ledgerError: null, recentRejections: []}];

        registryStub.listAgents             = () => [{id: 'ada', githubUsername: 'neo-opus-ada', harnessType: 'claude-desktop'}];
        managerStub.fleetRepoStatus         = () => [];
        managerStub.fleetRuntimeStatus      = () => [];
        managerStub.fleetHarnessGenerations = () => { calls.push(['fleetHarnessGenerations']); return summary };

        const dto = await FleetControlBridge.fleetRoster();

        expect(calls).toContainEqual(['fleetHarnessGenerations']);
        expect(dto.harnessGenerations).toEqual(summary);
        expect(dto.rows[0].selectedHarnessGeneration).toBeNull();

        delete managerStub.fleetHarnessGenerations;
        const unwired = await FleetControlBridge.fleetRoster();

        expect(unwired.harnessGenerations).toBeNull()
    });

    test('fleetRoster reads non-Neo display facts from the presence plane without leaking local team seeds', async () => {
        registryStub.listAgents = () => [
            {id: 'alpha',       githubUsername: 'acme-alpha',     harnessType: 'opencode'},
            {id: 'beta',        githubUsername: 'acme-beta',      harnessType: 'codex-desktop', displayName: 'Registry Beta'},
            {id: 'euclid',      githubUsername: 'neo-gpt-euclid', harnessType: 'opencode'},
            {id: 'euclid-desk', githubUsername: 'neo-gpt-euclid', harnessType: 'claude-desktop'}
        ];
        managerStub.fleetRepoStatus     = () => [];
        managerStub.fleetRuntimeStatus  = () => [];
        managerStub.fleetPresenceStatus = () => readFleetPresenceSnapshot({
            agents      : registryStub.listAgents(),
            readPresence: async () => ({agents: [
                {identity: '@acme-alpha', state: 'online', name: 'Alpha',      family: 'claude', signals: {}},
                {identity: '@acme-beta',  state: 'online', name: 'Plane Beta', family: 'gemini', signals: {}}
            ]})
        });

        const rows = (await FleetControlBridge.fleetRoster()).rows;

        // Plane facts flow to the DTO (`family` and missing `displayName`), while an explicit registry displayName wins
        expect(rows[0]).toMatchObject({id: 'alpha', family: 'claude', displayName: 'Alpha', engineTag: null});
        expect(rows[1]).toMatchObject({id: 'beta',  family: 'gemini', displayName: 'Registry Beta', engineTag: null});

        // A local team handle absent from the connected plane gets explicit 'unknown' — never static-root or harness fallback
        expect(rows[2]).toMatchObject({id: 'euclid',      family: 'unknown', engineTag: null});
        expect(rows[3]).toMatchObject({id: 'euclid-desk', family: 'unknown', engineTag: null});
    });

    test('fleetRoster emits explicit unknown family for absent or unclassified plane rows even with a declared single-vendor harness', async () => {
        registryStub.listAgents = () => [
            {id: 'codex-absent', githubUsername: 'unanswered-codex',  harnessType: 'codex-desktop'},
            {id: 'claude-null',  githubUsername: 'unclassified-seat', harnessType: 'claude-code'},
            {id: 'opencode-row', githubUsername: 'unanswered-open',   harnessType: 'opencode'},
            {id: 'plane-owned',  githubUsername: 'acme-claude',       harnessType: 'codex-desktop'}
        ];
        managerStub.fleetRepoStatus    = () => [];
        managerStub.fleetRuntimeStatus = () => [];

        const unreadRows = (await FleetControlBridge.fleetRoster()).rows;

        expect(unreadRows.map(({id, family, engineTag}) => [id, family, engineTag])).toEqual([
            ['codex-absent', 'unknown', null],
            ['claude-null',  'unknown', null],
            ['opencode-row', 'unknown', null],
            ['plane-owned',  'unknown', null]
        ]);
        // Launchability and authMode still derive independently from agent.harnessType
        expect(unreadRows[0].authMode).toBeTruthy();
        expect(unreadRows[0].participationStatus).toBeNull();

        managerStub.fleetPresenceStatus = () => readFleetPresenceSnapshot({
            agents      : registryStub.listAgents(),
            readPresence: async () => ({agents: [
                {identity: '@unclassified-seat', state: 'online', name: 'Unclassified', family: null,     signals: {}},
                {identity: '@acme-claude',       state: 'online', name: 'Acme Claude',  family: 'claude', signals: {}}
            ]})
        });

        const rows = (await FleetControlBridge.fleetRoster()).rows;

        expect(rows.map(({id, family, engineTag}) => [id, family, engineTag])).toEqual([
            ['codex-absent', 'unknown', null],
            ['claude-null',  'unknown', null],
            ['opencode-row', 'unknown', null],
            ['plane-owned',  'claude',  null]
        ]);
        expect(rows[1].displayName).toBe('Unclassified');
    });

    test('fleetRoster takes participation from the identity node, never the roots (#874)', async () => {
        // neo-gpt-euclid's root reads active and Iris's root reads benched: the node says the opposite for both
        registryStub.listAgents = () => [
            {id: 'gpt',  githubUsername: 'neo-gpt-euclid',       harnessType: 'codex'},
            {id: 'iris', githubUsername: 'neo-kimi-iris', harnessType: 'opencode'}
        ];
        managerStub.fleetRepoStatus     = () => [];
        managerStub.fleetRuntimeStatus  = () => [];
        managerStub.fleetPresenceStatus = () => readFleetPresenceSnapshot({
            agents      : registryStub.listAgents(),
            readPresence: async () => ({agents: [
                {identity: '@neo-gpt-euclid', state: 'benched', reason: 'roster: generic', signals: {participationStatus: 'operator_benched', statusReason: 'the flatrate ended', participationSince: '2026-10-01T00:00:00.000Z', activityRecency: null}},
                {identity: '@neo-kimi-iris', state: 'idle', reason: null, signals: {participationStatus: 'active', statusReason: null, participationSince: null, activityRecency: null}}
            ]})
        });

        const rows = (await FleetControlBridge.fleetRoster()).rows;

        expect(rows[0]).toMatchObject({
            id                : 'gpt', participationStatus: 'operator_benched', participationReason: 'the flatrate ended',
            participationSince: '2026-10-01T00:00:00.000Z', participationRead: {state: 'read'},
            // the start verb's own words for the bench
            launchRefusal: 'benched by the operator on 2026-10-01: the flatrate ended'
        });
        expect(rows[1]).toMatchObject({id: 'iris', participationStatus: 'active', participationRead: {state: 'read'}, launchRefusal: null});
    });

    test('fleetRoster never guesses participation: an unanswered read is unread with its reason, a seat without a node is null (#874)', async () => {
        registryStub.listAgents        = () => [{id: 'iris', githubUsername: 'neo-kimi-iris', harnessType: 'opencode'}];
        managerStub.fleetRepoStatus    = () => [];
        managerStub.fleetRuntimeStatus = () => [];

        const rowWith = async readPresence => {
            managerStub.fleetPresenceStatus = () => readFleetPresenceSnapshot({agents: registryStub.listAgents(), readPresence});
            return (await FleetControlBridge.fleetRoster()).rows[0]
        };

        // the root's bench is not a fallback for a read that failed
        expect(await rowWith(async () => { throw new Error('plane unreachable') })).toMatchObject({
            participationStatus: null, participationRead: {state: 'unread', reason: 'plane unreachable'}
        });
        // an answered report without the seat's row: no node, the open-set case
        expect(await rowWith(async () => ({agents: []}))).toMatchObject({participationStatus: null, participationRead: {state: 'read'}});

        delete managerStub.fleetPresenceStatus;
        expect((await FleetControlBridge.fleetRoster()).rows[0]).toMatchObject({
            participationStatus: null, participationRead: {state: 'unread', reason: 'presence producer not wired'}
        });
    });

    test('fleetRoster carries the operator\'s mode the presence report read, and null when it did not answer (#1627)', async () => {
        registryStub.listAgents        = () => [{id: 'iris', githubUsername: 'neo-kimi-iris', harnessType: 'opencode'}];
        managerStub.fleetRepoStatus    = () => [];
        managerStub.fleetRuntimeStatus = () => [];

        const away     = {mode: 'away', since: '2026-11-12T22:00:00.000Z', until: null, setBy: '@tobiu'},
              modeWith = async readPresence => {
                  managerStub.fleetPresenceStatus = () => readFleetPresenceSnapshot({agents: registryStub.listAgents(), readPresence});
                  return (await FleetControlBridge.fleetRoster()).operatorPresence
              };

        expect(await modeWith(async () => ({agents: [], operatorPresence: away}))).toEqual(away);
        // a plane older than the record omits it, which its contract reads as present
        expect(await modeWith(async () => ({agents: []}))).toEqual({mode: 'present', since: null, until: null, setBy: null});
        // an unanswered read, or a mode outside the vocabulary, is unknown: never present
        expect(await modeWith(async () => { throw new Error('plane unreachable') })).toBe(null);
        expect(await modeWith(async () => ({agents: [], operatorPresence: {mode: 'gone'}}))).toBe(null);

        delete managerStub.fleetPresenceStatus;
    });

    test('a changed presence write and a disagreeing roster read keep the seats\' host record current (#1640)', async () => {
        const oldWriter = FleetControlBridge.composeWriter,
              file      = operatorPresenceRecordPath(),
              away      = {mode: 'away', since: '2026-11-12T22:00:00.000Z', until: '2026-11-13T08:00:00.000Z', setBy: '@tobiu'},
              expired   = {mode: 'present', since: away.until, until: null, setBy: '@tobiu', expired: true},
              read      = () => JSON.parse(fs.readFileSync(file, 'utf8'));

        let changed = false,
            report  = {agents: [], operatorPresence: away};

        registryStub.listAgents         = () => [];
        managerStub.fleetRepoStatus     = () => [];
        managerStub.fleetRuntimeStatus  = () => [];
        managerStub.fleetPresenceStatus = () => readFleetPresenceSnapshot({agents: [], readPresence: async () => {
            if (report instanceof Error) throw report;
            return report
        }});
        FleetControlBridge.lastOperatorPresenceRecord = null;
        fs.rmSync(file, {force: true});

        try {
            FleetControlBridge.composeWriter = {
                setOperatorPresence: () => ({operatorPresence: away, changed}),
                addMessage         : () => ({messageId: 'MESSAGE:notice'})
            };

            // a click that changed nothing writes nothing
            await FleetControlBridge.setOperatorPresence({mode: 'away', until: away.until});
            expect(fs.existsSync(file)).toBe(false);

            changed = true;
            await FleetControlBridge.setOperatorPresence({mode: 'away', until: away.until});
            expect(read()).toEqual({mode: 'away', since: away.since, until: away.until, writtenAt: expect.any(String)});

            // a roster read that agrees leaves the record alone
            fs.rmSync(file);
            await FleetControlBridge.fleetRoster();
            expect(fs.existsSync(file)).toBe(false);

            // an away that expired on the plane reaches the record through the next roster read
            report = {agents: [], operatorPresence: expired};
            await FleetControlBridge.fleetRoster();
            expect(read()).toEqual({mode: 'present', since: away.until, until: null, writtenAt: expect.any(String)});

            // a read that did not answer is no evidence: the record stays
            report = new Error('plane unreachable');
            fs.rmSync(file);
            await FleetControlBridge.fleetRoster();
            expect(fs.existsSync(file)).toBe(false);
        } finally {
            FleetControlBridge.composeWriter               = oldWriter;
            FleetControlBridge.lastOperatorPresenceRecord = null;
            delete managerStub.fleetPresenceStatus;
            fs.rmSync(file, {force: true})
        }
    });

    test('a roster read that overlapped a presence write never publishes its older reading over the record (#1640)', async () => {
        const oldWriter = FleetControlBridge.composeWriter,
              file      = operatorPresenceRecordPath(),
              present   = {mode: 'present', since: '2026-11-12T11:00:00.000Z', until: null, setBy: '@tobiu'},
              away      = {mode: 'away',    since: '2026-11-12T13:00:00.000Z', until: null, setBy: '@tobiu'},
              back      = {mode: 'present', since: '2026-11-12T14:00:00.000Z', until: null, setBy: '@tobiu'},
              mode      = () => JSON.parse(fs.readFileSync(file, 'utf8')).mode;

        let plane = present,
            held  = null;

        registryStub.listAgents         = () => [];
        managerStub.fleetRepoStatus     = () => [];
        managerStub.fleetRuntimeStatus  = () => [];
        managerStub.fleetPresenceStatus = () => readFleetPresenceSnapshot({agents: [], readPresence: () =>
            held ? held.promise : Promise.resolve({agents: [], operatorPresence: plane})
        });
        FleetControlBridge.lastOperatorPresenceRecord = null;
        FleetControlBridge.composeWriter = {
            setOperatorPresence: () => {plane = away; return {operatorPresence: away, changed: true}},
            addMessage         : () => ({messageId: 'MESSAGE:notice'})
        };
        fs.rmSync(file, {recursive: true, force: true});

        const hold = () => {
            let release;
            held = {promise: new Promise(resolve => release = resolve)};
            return reading => {held = null; release({agents: [], operatorPresence: reading})}
        };

        try {
            // the plane answered this read before the switch, and the answer lands after it
            const release    = hold(),
                  overlapped = FleetControlBridge.fleetRoster();

            await FleetControlBridge.setOperatorPresence({mode: 'away'});
            expect(mode()).toBe('away');
            release(present);
            await overlapped;
            expect(mode(), 'the older reading does not undo the switch').toBe('away');

            // a read that starts after the switch is ordered after it: a newer external change still lands
            plane = back;
            await FleetControlBridge.fleetRoster();
            expect(mode()).toBe('present');

            // a switch whose file write failed is retried by the next read that did not overlap it
            fs.rmSync(file);
            fs.mkdirSync(path.join(file, 'blocked'), {recursive: true});
            await FleetControlBridge.setOperatorPresence({mode: 'away'});
            expect(fs.statSync(file).isDirectory()).toBe(true);
            fs.rmSync(file, {recursive: true});
            await FleetControlBridge.fleetRoster();
            expect(mode()).toBe('away');
        } finally {
            FleetControlBridge.composeWriter              = oldWriter;
            FleetControlBridge.lastOperatorPresenceRecord = null;
            delete managerStub.fleetPresenceStatus;
            fs.rmSync(file, {recursive: true, force: true})
        }
    });

    test('fleetRoster answers while the plane\'s wake and presence reads are still out, naming the wait on every row (#1468)', async () => {
        registryStub.listAgents        = () => [{id: 'iris', githubUsername: 'neo-kimi-iris', harnessType: 'opencode'}];
        managerStub.fleetRepoStatus    = () => [];
        managerStub.fleetRuntimeStatus = () => [];

        const never = () => new Promise(() => {});

        // the real producers under the roster, both plane calls out, with a bound this spec can wait out
        Object.assign(managerStub, {
            presenceStateOptions: {readPresence: never},
            wakeStateOptions    : {
                listActiveSubscriptionIdentities: never,
                resolveDeliveryLiveness         : () => ({alive: true}),
                resolveTerminalDeliveryFailures : () => ({state: 'observed', byIdentity: new Map()})
            },
            getLifecycleService: () => ({startGate: () => null, getRegistry: () => registryStub}),
            fleetPresenceStatus() { return FleetManager.fleetPresenceStatus.call(this, {timeoutMs: 50}) },
            fleetWakeStatus    () { return FleetManager.fleetWakeStatus.call(this, {timeoutMs: 50}) }
        });

        const
            pending = 'presence read still pending after 50 ms',
            dto     = await Promise.race([
                FleetControlBridge.fleetRoster(),
                new Promise(resolve => setTimeout(() => resolve('still waiting'), 1000))
            ]);

        expect(dto, 'the roster does not wait out the plane calls').not.toBe('still waiting');
        expect(dto.capabilities.presence).toMatchObject({state: 'degraded', reason: pending});
        expect(dto.rows[0]).toMatchObject({
            participationStatus: null,
            participationRead  : {state: 'unread', reason: pending},
            wake               : {state: 'unknown', reason: 'wake read still pending after 50 ms'}
        });
    });

    test('fleetRoster stamps the start verb\'s own refusal: a released seat carries its words, every other seat null', async () => {
        registryStub.listAgents = () => [
            {id: 'default',  githubUsername: 'default-gh',  harnessType: 'codex', launchOwner: 'external'},
            {id: 'adopted',  githubUsername: 'adopted-gh',  harnessType: 'codex', launchOwner: 'fleet',    launchOwnerSince: '2026-09-19T17:00:00.000Z'},
            {id: 'released', githubUsername: 'released-gh', harnessType: 'codex', launchOwner: 'external', launchOwnerSince: '2026-09-19T17:05:00.000Z'}
        ];
        managerStub.fleetRepoStatus    = () => [];
        managerStub.fleetRuntimeStatus = () => [];
        FleetControlBridge.identityResolver = () => ({family: null, engineTag: null});

        const rows = (await FleetControlBridge.fleetRoster()).rows;

        expect(rows.map(({id, launchRefusal}) => [id, launchRefusal])).toEqual([
            ['default',  null],
            ['adopted',  null],
            ['released', 'released to its own harness: adopt it to start it here']
        ]);
    });

    test('fleetRoster closes every Start while the Fleet refuses all of them: the gate\'s words, a seat\'s own refusal first (#1260 AC-1)', async () => {
        let gate = 'the Fleet is verifying its runtime: Start opens when it finishes';

        registryStub.listAgents = () => [
            {id: 'idle',     githubUsername: 'idle-gh',     harnessType: 'codex'},
            {id: 'released', githubUsername: 'released-gh', harnessType: 'codex', launchOwner: 'external', launchOwnerSince: '2026-09-19T17:05:00.000Z'}
        ];
        managerStub.fleetRepoStatus     = () => [];
        managerStub.fleetRuntimeStatus  = () => [];
        managerStub.getLifecycleService = () => ({startGate: () => gate && {state: 'booting', reason: gate}});
        FleetControlBridge.identityResolver = () => ({family: null, engineTag: null});

        const refusals = async () => (await FleetControlBridge.fleetRoster()).rows.map(({id, launchRefusal}) => [id, launchRefusal]);

        expect(await refusals()).toEqual([
            ['idle',     'the Fleet is verifying its runtime: Start opens when it finishes'],
            ['released', 'released to its own harness: adopt it to start it here']
        ]);

        gate = null;
        expect(await refusals(), 'the open gate leaves only the seat\'s own refusal').toEqual([
            ['idle',     null],
            ['released', 'released to its own harness: adopt it to start it here']
        ]);
    });

    test('fleetRoster names a shut start gate once, even where a seat\'s own refusal hides it on the row (#1471)', async () => {
        let gate = 'the Fleet is verifying its runtime: Start opens when it finishes';

        // the only seat carries its own refusal, so no row shows the gate
        registryStub.listAgents = () => [
            {id: 'released', githubUsername: 'released-gh', harnessType: 'codex', launchOwner: 'external', launchOwnerSince: '2026-09-19T17:05:00.000Z'}
        ];
        managerStub.fleetRepoStatus     = () => [];
        managerStub.fleetRuntimeStatus  = () => [];
        managerStub.getLifecycleService = () => ({startGate: () => gate && {state: 'booting', reason: gate}});
        FleetControlBridge.identityResolver = () => ({family: null, engineTag: null});

        const shut = await FleetControlBridge.fleetRoster();

        expect(shut.rows[0].launchRefusal).toBe('released to its own harness: adopt it to start it here');
        expect(shut.startGate, 'the roster says why the whole Fleet refuses Start').toEqual({state: 'booting', reason: gate});

        gate = null;
        expect((await FleetControlBridge.fleetRoster()).startGate, 'an open gate reads null').toBeNull();
    });

    test('fleetRoster stamps launch-derived truth per row — templated families carry their auth mode, native-neo stays honestly unlaunchable', async () => {
        registryStub.listAgents = () => [
            {id: 'desk',   githubUsername: 'desk-gh',   harnessType: 'claude-desktop'},
            {id: 'cli',    githubUsername: 'cli-gh',    harnessType: 'codex'},
            {id: 'codexd', githubUsername: 'codexd-gh', harnessType: 'codex-desktop'},
            {id: 'native', githubUsername: 'native-gh', harnessType: 'native-neo'}
        ];
        managerStub.fleetRepoStatus    = () => [];
        managerStub.fleetRuntimeStatus = () => [];
        FleetControlBridge.identityResolver = () => ({family: null, engineTag: null});

        const rows = (await FleetControlBridge.fleetRoster()).rows;

        // DERIVED at read time from the launch seam (LAUNCHABLE_HARNESS_TYPES / getHarnessAuthMode)
        // — a family flips cockpit-launchable exactly when its launch template lands; there is no
        // second hand-maintained list to drift. The start control renders these honestly BEFORE
        // any wire call: native-neo disables with truth, in-app families announce their sign-in.
        expect(rows[0]).toMatchObject({id: 'desk',   launchable: true,  authMode: 'in-app'});
        expect(rows[1]).toMatchObject({id: 'cli',    launchable: true,  authMode: 'marker'});
        expect(rows[2]).toMatchObject({id: 'codexd', launchable: true,  authMode: 'marker'});
        expect(rows[3]).toMatchObject({id: 'native', launchable: false, authMode: null});
    });

    // ---- the security boundary: the allowlist OMITS the Brain-internal secret paths ----

    test('the surface exposes NO Brain-internal secret accessor (the capability allowlist)', () => {
        // A transport serves only the bridge's own methods, so these secret paths must not be reachable
        // on the surface — a forged pane request can then never decrypt a PAT or forge a bridge token.
        for (const secret of ['resolveCredential', 'mintBridgeToken', 'getSigningKey', 'getBridgePublicKey', 'getKey']) {
            expect(typeof FleetControlBridge[secret]).toBe('undefined');
        }
    });

    // ---- default resolution when no stub is injected ----

    test('getRegistry / getManager resolve to the Brain singletons when not injected', () => {
        FleetControlBridge.registry = null;
        FleetControlBridge.manager  = null;
        expect(FleetControlBridge.getRegistry()).toBe(FleetRegistryService);
        expect(FleetControlBridge.getManager()).toBe(FleetManager);
    });
});

// The REAL assembler. `fleetThrottleStatus()` returning a correct snapshot proves nothing about the
// DTO a consumer actually reads — the roster join is the contract, so it is exercised end to end
// here rather than through the producer verb alone.
test.describe('Neo.ai.services.fleet.FleetControlBridge — fleetRoster joins the S2 telltale axes onto the cockpit DTO', () => {
    const rosterManager = ({wake, throttle} = {}) => ({
        fleetRepoStatus    : () => [],
        fleetRuntimeStatus : () => [],
        getLifecycleService: () => ({startGate: () => null}),
        ...(wake     && {fleetWakeStatus    : async () => wake}),
        ...(throttle && {fleetThrottleStatus: async () => throttle})
    });

    test.beforeEach(() => {
        FleetControlBridge.registry         = {listAgents: () => [{id: 'alice'}, {id: 'bob'}]};
        FleetControlBridge.identityResolver = () => ({family: null, engineTag: null});
    });

    test.afterEach(() => {
        FleetControlBridge.registry         = null;
        FleetControlBridge.manager          = null;
        FleetControlBridge.identityResolver = null;
    });

    test('the throttle producer snapshot reaches the consumed DTO: per-row state + the capability envelope', async () => {
        FleetControlBridge.manager = rosterManager({
            throttle: {
                capability: {source: 'fleet:throttleState', state: 'wired', confidence: 'observed'},
                states    : [
                    {agentId: 'alice', throttle: 'rate-limited', confidence: 'observed', source: 'fleet:throttleState'},
                    {agentId: 'bob',   throttle: 'none',         confidence: 'observed', source: 'fleet:throttleState'}
                ]
            }
        });

        const dto = await FleetControlBridge.fleetRoster();

        expect(dto.rows.map(row => row.throttle.state)).toEqual(['rate-limited', 'none']);
        expect(dto.rows[0].throttle).toMatchObject({source: 'fleet:throttleState', confidence: 'observed'});
        expect(dto.rows[0].sources.throttle).toMatchObject({state: 'wired', confidence: 'observed'});
        expect(dto.capabilities.throttle).toMatchObject({state: 'wired', confidence: 'observed'});
    });

    test('a degraded throttle producer still reaches the DTO honestly — unknown rows carry their reason', async () => {
        FleetControlBridge.manager = rosterManager({
            throttle: {
                capability: {source: 'fleet:throttleState', state: 'degraded', confidence: 'none', reason: 'no throttle truth source exists yet'},
                states    : [{agentId: 'alice', throttle: 'unknown', confidence: 'none', source: 'fleet:throttleState', reason: 'no throttle truth source exists yet'}]
            }
        });

        const dto = await FleetControlBridge.fleetRoster();

        expect(dto.rows[0].throttle).toMatchObject({state: 'unknown', confidence: 'none', reason: 'no throttle truth source exists yet'});
        expect(dto.capabilities.throttle).toMatchObject({state: 'degraded', confidence: 'none'});
    });

    test('a manager seam with NO throttle producer method degrades to not-wired — never a guessed none', async () => {
        FleetControlBridge.manager = rosterManager();

        const dto = await FleetControlBridge.fleetRoster();

        // The observation field stays inside the closed taxonomy; the wiring fact lives in the
        // capability + sources, exactly as the wake axis does.
        expect(dto.rows[0].throttle).toMatchObject({state: 'unknown', confidence: 'none'});
        expect(dto.rows[0].sources.throttle).toMatchObject({state: 'not-wired'});
        expect(dto.capabilities.throttle).toMatchObject({state: 'not-wired'});
    });

    test('both axes join independently — a wired wake producer does not carry a missing throttle producer', async () => {
        FleetControlBridge.manager = rosterManager({
            wake: {
                capability: {source: 'fleet:wakeState', state: 'wired', confidence: 'observed'},
                states    : [{agentId: 'alice', wake: 'on', confidence: 'observed', source: 'fleet:wakeState'}]
            }
        });

        const dto = await FleetControlBridge.fleetRoster();

        expect(dto.rows[0].wake).toMatchObject({state: 'on', confidence: 'observed'});
        expect(dto.capabilities.wake).toMatchObject({state: 'wired'});
        expect(dto.capabilities.throttle).toMatchObject({state: 'not-wired'});
    });
});

test.describe('Neo.ai.services.fleet.FleetControlBridge — in plane mode a seat is defined on the plane first', () => {
    const DEFINITION = Object.freeze({githubUsername: 'seat-one', harnessType: 'codex', credential: `ghp_${'x'.repeat(36)}`});

    // the plane's canonical answer, with a default this host would not pick and metadata it never submitted
    const ACCEPTED = Object.freeze({id: 'seat-one', bindingIncarnation: 'plane-birth', githubUsername: 'seat-one',
        harnessType: 'codex', modelProvider: 'plane-default', metadata: {canonical: true}});

    let calls, tmpDir;

    const planeAnswering = answer => ({defineAgent: async definition => { calls.push(definition); return answer }});

    test.beforeEach(() => {
        calls                               = [];
        tmpDir                              = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fleet-plane-'));
        FleetRegistryService.dataDir        = tmpDir;
        SeatOperatorRegistryService.dataDir = tmpDir;
        FleetControlBridge.registry         = FleetRegistryService
    });

    test.afterEach(() => {
        FleetControlBridge.planeFleet       = null;
        FleetControlBridge.registry         = null;
        FleetRegistryService.dataDir        = null;
        SeatOperatorRegistryService.dataDir = null;
        fs.rmSync(tmpDir, {recursive: true, force: true})
    });

    test('the plane defines first, then this host applies the plane\'s accepted definition, defaults included, and claims no operator', async () => {
        FleetControlBridge.planeFleet = planeAnswering({status: 'defined', definition: ACCEPTED});

        const result = await FleetControlBridge.defineAgent(DEFINITION, {ownerPrincipal: 'owner:conn-1:1001'});

        expect(calls).toEqual([DEFINITION]);
        expect(result).toMatchObject({id: 'seat-one', harnessType: 'codex', modelProvider: 'plane-default', metadata: {canonical: true}});
        expect(FleetRegistryService.getAgent('seat-one'), 'the local copy holds the plane\'s answer, not this host\'s default').toMatchObject({modelProvider: 'plane-default', metadata: {canonical: true}});
        const mirror = FleetRegistryService.getDefinition('seat-one');
        expect(mirror.planeBindingIncarnation).toBe('plane-birth');
        expect(mirror.bindingIncarnation).not.toBe(mirror.planeBindingIncarnation);
        expect(result).not.toHaveProperty('planeBindingIncarnation');
        expect(JSON.stringify(result)).not.toContain(DEFINITION.credential);
        expect(FleetRegistryService.resolveCredential('seat-one'), 'this host keeps the PAT it starts the seat with').toBe(DEFINITION.credential);
        expect(SeatOperatorRegistryService.operatorOf('seat-one'), 'the operator relation is the plane\'s').toEqual({principal: null, state: 'ok'})
    });

    test('a declared incarnation cannot supply a missing plane incarnation', async () => {
        const {bindingIncarnation, ...legacyAnswer} = ACCEPTED;
        FleetControlBridge.planeFleet = planeAnswering({status: 'defined', definition: legacyAnswer});

        const result = await FleetControlBridge.defineAgent({...DEFINITION, planeBindingIncarnation: 'declared'});

        expect(result.id).toBe('seat-one');
        expect(FleetRegistryService.getDefinition('seat-one')).not.toHaveProperty('planeBindingIncarnation');
    });

    test('a refusal or an unreachable plane answers as itself and writes nothing here', async () => {
        for (const answer of [
            {status: 'rejected',    reason: "fleet: 'defineAgent' is a lifecycle-write verb and requires a forge-resolved admission subject — the owner is unregistered: no connection binds this forge"},
            {status: 'unavailable', reason: 'the plane did not answer at http://127.0.0.1:3102/fleet'}
        ]) {
            FleetControlBridge.planeFleet = planeAnswering(answer);

            expect(await FleetControlBridge.defineAgent(DEFINITION)).toEqual(answer);
            expect(FleetRegistryService.getAgent('seat-one')).toBeNull()
        }
    });

    test('an answer without the accepted definition, or for another seat, writes nothing here', async () => {
        for (const definition of [null, {}, {...ACCEPTED, id: 'other-seat', githubUsername: 'other-seat'}]) {
            FleetControlBridge.planeFleet = planeAnswering({status: 'defined', definition});

            expect(await FleetControlBridge.defineAgent(DEFINITION))
                .toEqual({status: 'rejected', reason: "the plane answered no accepted definition for 'seat-one', so this host applied nothing"});
            expect(FleetRegistryService.getAgent('seat-one')).toBeNull();
            expect(FleetRegistryService.getAgent('other-seat')).toBeNull()
        }
    });

    test('a seat this host already holds refuses before the plane is asked', async () => {
        FleetRegistryService.defineAgent(DEFINITION);
        FleetControlBridge.planeFleet = planeAnswering({status: 'defined', definition: ACCEPTED});

        expect(await FleetControlBridge.defineAgent(DEFINITION))
            .toEqual({status: 'rejected', reason: "id 'seat-one' is already defined on this host; use a scoped update operation."});
        expect(calls).toEqual([])
    });

    test('a local failure after the plane accepted says the seat now exists on the plane', async () => {
        FleetRegistryService.defineAgent({githubUsername: 'other', harnessType: 'codex', credential: DEFINITION.credential});
        fs.writeFileSync(path.join(tmpDir, 'credentials.enc'), 'not-a-ciphertext');
        FleetControlBridge.planeFleet = planeAnswering({status: 'defined', definition: ACCEPTED});

        const result = await FleetControlBridge.defineAgent(DEFINITION);

        expect(result.status).toBe('rejected');
        expect(result.reason).toMatch(/^the plane defined 'seat-one', but this host could not apply it: the credential store cannot be read/);
        expect(FleetRegistryService.getAgent('seat-one')).toBeNull()
    })
});

test.describe.serial('Neo.ai.services.fleet.FleetControlBridge — getAgent planeCredential and listAgents store isolation (#1601)', () => {
    const
        PLANE        = 'http://127.0.0.1:3102',
        SERVED       = Object.freeze({id: 'neo-local-canonical', dataRoot: '/app/.neo-ai-data'}),
        SHARED_PAT   = 'ghp_SHARED_FORGE_AND_PLANE_SECRET_1601',
        DISTINCT_PAT = 'plane_DISTINCT_BOUND_BEARER_SECRET_1601';

    let tmpDir, managedRoot;

    test.beforeEach(() => {
        tmpDir      = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-bridge-plane-cred-1601-'));
        managedRoot = path.join(tmpDir, 'managed');
        fs.mkdirSync(managedRoot, {recursive: true});

        FleetRegistryService.dataDir    = tmpDir;
        FleetRegistryService.agentsRoot = managedRoot;
        FleetTenantService.dataDir      = tmpDir;
        FleetTenantService.probeFn      = async ({expectedIdentity, servedPlane}) => ({
            ok       : true,
            status   : 200,
            verdict  : 'proved',
            resources: {
                'memory-core'   : {ok: true, status: 200, verdict: 'proved', identity: expectedIdentity, ...(servedPlane ? {plane: SERVED} : {})},
                'knowledge-base': {ok: true, status: 200, verdict: 'proved', ...(servedPlane ? {plane: SERVED} : {})}
            }
        });
        FleetManager.planeBase          = PLANE;
        FleetManager.tenantService      = FleetTenantService;
        FleetManager.forgeProofFn       = async () => ({ok: true, verdict: 'proved'});

        FleetControlBridge.registry      = FleetRegistryService;
        FleetControlBridge.manager       = FleetManager;
        FleetControlBridge.tenantService = FleetTenantService
    });

    test.afterEach(() => {
        FleetControlBridge.registry      = null;
        FleetControlBridge.manager       = null;
        FleetControlBridge.tenantService = null;
        FleetManager.planeBase           = null;
        FleetManager.tenantService       = null;
        FleetManager.forgeProofFn        = null;
        FleetTenantService.dataDir       = null;
        FleetTenantService.probeFn       = null;
        FleetRegistryService.dataDir     = null;
        FleetRegistryService.agentsRoot  = null;
        fs.rmSync(tmpDir, {recursive: true, force: true})
    });

    test('getAgent(id).planeCredential returns each of its four states from fixture stores, null for unknown id, and zero credential bytes (AC-1)', async () => {
        expect(FleetControlBridge.getAgent('missing-seat')).toBeNull();

        FleetRegistryService.defineAgent({
            id            : 'alice',
            githubUsername: 'alice',
            harnessType   : 'codex',
            credential    : SHARED_PAT
        });

        // 1. 'none' when plane store holds no complete row for the endpoint, and when Fleet serves no plane
        const noneUnbound = await dispatchFleetRequest(createFleetWireRequest('getAgent', 'alice'), FleetControlBridge);
        expect(noneUnbound).toMatchObject({ok: true, result: {id: 'alice', planeCredential: 'none'}});
        expect(JSON.stringify(noneUnbound)).not.toContain(SHARED_PAT);

        // 2. 'same-as-forge' when a complete bound plane row matches the forge credential
        await FleetTenantService.storeSeatPlaneCredential({
            planeBase : PLANE,
            agentId   : 'alice',
            identity  : '@alice',
            credential: SHARED_PAT
        });
        const sameAsForge = await dispatchFleetRequest(createFleetWireRequest('getAgent', 'alice'), FleetControlBridge);
        expect(sameAsForge).toMatchObject({ok: true, result: {id: 'alice', planeCredential: 'same-as-forge'}});
        expect(JSON.stringify(sameAsForge)).not.toContain(SHARED_PAT);

        // When Fleet serves no plane at all, even a seat with a stored plane file answers 'none'
        FleetManager.planeBase = null;
        expect(FleetControlBridge.getAgent('alice').planeCredential).toBe('none');
        FleetManager.planeBase = PLANE;

        // 3. 'distinct' when the complete bound plane row holds another credential
        await FleetTenantService.storeSeatPlaneCredential({
            planeBase : PLANE,
            agentId   : 'alice',
            identity  : '@alice',
            credential: DISTINCT_PAT
        });
        const distinct = await dispatchFleetRequest(createFleetWireRequest('getAgent', 'alice'), FleetControlBridge);
        expect(distinct).toMatchObject({ok: true, result: {id: 'alice', planeCredential: 'distinct'}});
        expect(JSON.stringify(distinct)).not.toContain(SHARED_PAT);
        expect(JSON.stringify(distinct)).not.toContain(DISTINCT_PAT);

        // 4a. 'unreadable' when the plane credential store cannot be decrypted
        const
            planeStorePath = path.join(tmpDir, 'seat-plane-credentials.enc'),
            savedPlaneRaw  = fs.readFileSync(planeStorePath, 'utf8');

        fs.writeFileSync(planeStorePath, 'corrupt-plane-ciphertext');
        const unreadablePlane = await dispatchFleetRequest(createFleetWireRequest('getAgent', 'alice'), FleetControlBridge);
        expect(unreadablePlane).toMatchObject({ok: true, result: {id: 'alice', planeCredential: 'unreadable'}});
        expect(JSON.stringify(unreadablePlane)).not.toContain(SHARED_PAT);
        expect(JSON.stringify(unreadablePlane)).not.toContain(DISTINCT_PAT);

        // 4b. 'unreadable' when the forge credential store cannot be decrypted
        fs.writeFileSync(planeStorePath, savedPlaneRaw);
        fs.writeFileSync(path.join(tmpDir, 'credentials.enc'), 'corrupt-forge-ciphertext');
        const unreadableForge = await dispatchFleetRequest(createFleetWireRequest('getAgent', 'alice'), FleetControlBridge);
        expect(unreadableForge).toMatchObject({ok: true, result: {id: 'alice', planeCredential: 'unreadable'}});
        expect(JSON.stringify(unreadableForge)).not.toContain(SHARED_PAT);
        expect(JSON.stringify(unreadableForge)).not.toContain(DISTINCT_PAT)
    });

    test('a tenant-targeted seat holding a row stored by setPlaneCredential projects that row and matches replaceSeatCredential under forge-and-bound-plane (AC-1)', async () => {
        const ROTATED_PAT = 'ghp_ROTATED_FORGE_AND_PLANE_SECRET_1601';

        FleetRegistryService.defineAgent({
            id            : 'tenant-seat',
            githubUsername: 'tenant-seat',
            harnessType   : 'codex',
            credential    : SHARED_PAT,
            mcpTarget     : {kind: 'tenant', tenantId: 'tenant-1'}
        });

        expect(FleetControlBridge.getAgent('tenant-seat').planeCredential).toBe('none');
        expect((await FleetManager.replaceSeatCredential({
            id        : 'tenant-seat',
            credential: ROTATED_PAT,
            scope     : 'forge-and-bound-plane'
        })).status).toBe('rejected');

        expect(await FleetManager.setPlaneCredential({
            id        : 'tenant-seat',
            credential: SHARED_PAT
        })).toEqual({status: 'stored', endpoint: PLANE, agentId: 'tenant-seat'});

        const projectedSame = await dispatchFleetRequest(createFleetWireRequest('getAgent', 'tenant-seat'), FleetControlBridge);
        expect(projectedSame).toMatchObject({ok: true, result: {id: 'tenant-seat', planeCredential: 'same-as-forge'}});
        expect(JSON.stringify(projectedSame)).not.toContain(SHARED_PAT);

        await FleetManager.setPlaneCredential({
            id        : 'tenant-seat',
            credential: DISTINCT_PAT
        });
        expect(FleetControlBridge.getAgent('tenant-seat').planeCredential).toBe('distinct');

        const replaced = await FleetManager.replaceSeatCredential({
            id        : 'tenant-seat',
            credential: ROTATED_PAT,
            scope     : 'forge-and-bound-plane'
        });

        expect(replaced).toMatchObject({
            status : 'replaced',
            id     : 'tenant-seat',
            scope  : 'forge-and-bound-plane',
            receipt: {persistedAuthority: {forge: 'replaced', plane: 'replaced'}}
        });
        expect(JSON.stringify(replaced)).not.toContain(ROTATED_PAT);
        expect(FleetControlBridge.getAgent('tenant-seat').planeCredential).toBe('same-as-forge');
        expect(FleetTenantService.inspectBoundSeatPlaneCredential({
            planeBase: PLANE,
            agentId  : 'tenant-seat'
        })).toEqual({state: 'present', credential: ROTATED_PAT})
    });

    test('listAgents stays registry-only and reads neither credential store (AC-2)', async () => {
        FleetRegistryService.defineAgent({
            id            : 'alice',
            githubUsername: 'alice',
            harnessType   : 'codex',
            credential    : SHARED_PAT
        });
        await FleetTenantService.storeSeatPlaneCredential({
            planeBase : PLANE,
            agentId   : 'alice',
            identity  : '@alice',
            credential: DISTINCT_PAT
        });

        let forgeReads = 0, planeReads = 0;
        const
            origForgeRead = FleetRegistryService.readCredentialsForMutation,
            origPlaneRead = FleetTenantService.readSeatPlaneCredentialsForMutation;

        FleetRegistryService.readCredentialsForMutation          = function(...args) { forgeReads++; return origForgeRead.apply(this, args) };
        FleetTenantService.readSeatPlaneCredentialsForMutation   = function(...args) { planeReads++; return origPlaneRead.apply(this, args) };

        try {
            const roster = await dispatchFleetRequest(createFleetWireRequest('listAgents', {}), FleetControlBridge);

            expect(roster.ok).toBe(true);
            expect(roster.result).toHaveLength(1);
            expect(roster.result[0]).not.toHaveProperty('planeCredential');
            expect(JSON.stringify(roster)).not.toContain(SHARED_PAT);
            expect(JSON.stringify(roster)).not.toContain(DISTINCT_PAT);
            expect({forgeReads, planeReads}).toEqual({forgeReads: 0, planeReads: 0})
        } finally {
            FleetRegistryService.readCredentialsForMutation        = origForgeRead;
            FleetTenantService.readSeatPlaneCredentialsForMutation = origPlaneRead
        }
    })
});

test.describe('Neo.ai.services.fleet.FleetControlBridge — human confirmation for approvePublishRevision and upward setPublishSwitch', () => {
    const
        requestId  = 'MESSAGE:31350000-0000-4000-8000-000000000001',
        otherMsgId = 'MESSAGE:31350000-0000-4000-8000-000000000002',
        peerId     = '@neo-gemini-maryam',
        operatorId = '@tobiu',
        askedKeys  = ['agentTitle', 'command', 'details', 'hasHiddenCharacters', 'hiddenCodePoints', 'kind', 'paths', 'summary'];

    let tmpDir;

    function buildStoredRevision({
        account          = '@neomjs',
        channel          = 'x',
        format           = 'post',
        text             = 'Neo.mjs v13.2 ships deterministic multi-window SharedWorker state.',
        media            = [],
        inReplyTo        = null,
        scheduledFor     = null,
        revisionNumber   = 1,
        taskState        = 'Submitted',
        publicationState = 'queued'
    } = {}) {
        const
            payload        = {schemaVersion: 1, account, channel, format, text, media, inReplyTo, scheduledFor, hypothesis: 'Measured launch post'},
            revisionDigest = computePublishRevisionDigest(payload);

        return {
            messageId     : requestId,
            from          : peerId,
            to            : operatorId,
            task          : {state: taskState, assignee: operatorId},
            requestPublish: payload,
            revision      : {
                revisionNumber,
                revisionDigest,
                payload,
                approval   : null,
                attestation: null
            },
            publication   : {
                state                : publicationState,
                currentRevisionNumber: revisionNumber,
                currentRevisionDigest: revisionDigest
            }
        }
    }

    test.beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fleet-publish-confirm-'));
        FleetControlBridge.registry                  = {getDataDir: () => tmpDir};
        FleetControlBridge.viewerIdentitySource      = {resolveViewerIdentity: () => operatorId};
        FleetControlBridge.publishSwitchStore        = null;
        FleetControlBridge._defaultPublishSwitchStore = null;
        FleetControlBridge.composeWriter             = null;
    });

    test.afterEach(() => {
        FleetControlBridge.composeWriter              = null;
        FleetControlBridge.publishSwitchStore         = null;
        FleetControlBridge._defaultPublishSwitchStore = null;
        FleetControlBridge.registry                   = null;
        FleetControlBridge.viewerIdentitySource       = null;
        if (tmpDir) {
            fs.rmSync(tmpDir, {recursive: true, force: true});
            tmpDir = null;
        }
    });

    test('AC-1 & AC-2: approvePublishRevision requires confirmed: true, leaves storage untouched, and builds asked strictly from the stored revision', async () => {
        const
            longText = `Neo.mjs v13.2 full release thread — ${'deterministic SharedWorker architecture '.repeat(18)}end-of-post.`,
            media    = [
                {uri: 'artifact://shot-1.png', sha256: 'a'.repeat(64), mimeType: 'image/png'},
                {uri: 'artifact://shot-2.jpg', sha256: 'b'.repeat(64), mimeType: 'image/jpeg'},
                {uri: 'artifact://demo.mp4',   sha256: 'c'.repeat(64), mimeType: 'video/mp4'}
            ],
            stored = buildStoredRevision({account: '@neomjs', channel: 'x', text: longText, media}),
            digest = stored.revision.revisionDigest;

        let approveCalls = 0,
            capturedArgs = null;

        FleetControlBridge.composeWriter = {
            getMessage            : async ({messageId}) => messageId === requestId ? stored : null,
            approvePublishRevision: async args => {
                approveCalls++;
                capturedArgs = args;
                stored.revision.approval = {
                    approvedBy    : operatorId,
                    approvedAt    : '2027-01-02T07:00:00.000Z',
                    revisionNumber: stored.revision.revisionNumber,
                    revisionDigest: digest
                };
                return {messageId: args.taskId, taskId: args.taskId, approval: stored.revision.approval};
            }
        };

        // 1. Non-boolean confirmed is rejected before touching anything
        expect(await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: digest,
            confirmed     : 'true'
        })).toMatchObject({status: 'rejected'});
        expect(approveCalls).toBe(0);

        // 2. Without confirmed and with confirmed: false — including forged caller text/account/channel/media/asked
        for (const extra of [{}, {confirmed: false}]) {
            const reply = await FleetControlBridge.approvePublishRevision({
                taskId        : requestId,
                revisionDigest: digest,
                revisionNumber: 1,
                text          : 'FORGED HARMLESS PUPPIES TEXT',
                account       : '@forged-account',
                channel       : 'linkedin',
                media         : [],
                asked         : {summary: 'Forged summary', details: 'Forged details'},
                ...extra
            });

            expect(reply).toMatchObject({
                ok                  : false,
                reason              : 'confirmation-required',
                requiresConfirmation: true,
                status              : 'confirmation-required',
                taskId              : requestId,
                messageId           : requestId,
                revisionDigest      : digest,
                revisionNumber      : 1
            });
            expect(Object.keys(reply.asked).sort()).toEqual(askedKeys);
            expect(Object.isFrozen(reply.asked)).toBe(true);
            expect(reply.asked.summary).toContain('@neomjs');
            expect(reply.asked.summary).toContain('X');
            expect(reply.asked.summary).not.toContain('@forged-account');
            expect(reply.asked.summary).not.toContain('LinkedIn');
            expect(reply.asked.details).toBe([
                'Account: @neomjs on X',
                'Media: 2 pictures, 1 film',
                '',
                'The post:',
                longText
            ].join('\n'));
            expect(reply.asked.details).not.toContain('FORGED HARMLESS PUPPIES TEXT');
            expect(reply.asked.details).not.toContain('Forged details');
            expect(approveCalls).toBe(0);
            expect(stored.revision.approval).toBeNull();
        }

        // 3. Zero-media and single-item singular phrasing + hidden character revelation
        const hiddenStored = buildStoredRevision({
            account: '@neomjs-org',
            channel: 'linkedin',
            text   : 'Check out\u202E hidden bidi text',
            media  : [{uri: 'artifact://one.webp', sha256: 'd'.repeat(64), mimeType: 'image/webp'}]
        });
        FleetControlBridge.composeWriter.getMessage = async () => hiddenStored;

        const hiddenReply = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: hiddenStored.revision.revisionDigest,
            revisionNumber: 1
        });
        expect(hiddenReply.status).toBe('confirmation-required');
        expect(hiddenReply.asked.summary).toContain('@neomjs-org');
        expect(hiddenReply.asked.summary).toContain('LinkedIn');
        expect(hiddenReply.asked.details).toBe([
            'Account: @neomjs-org on LinkedIn',
            'Media: 1 picture',
            '',
            'The post:',
            'Check out[U+202E] hidden bidi text'
        ].join('\n'));
        expect(hiddenReply.asked.hasHiddenCharacters).toBe(true);
        expect(hiddenReply.asked.hiddenCodePoints).toContain('U+202E');

        // 4. Both unconfirmed and confirmed: true require positive-integer revisionNumber before asking or touching writer
        FleetControlBridge.composeWriter.getMessage = async () => stored;
        for (const confirmedFlag of [false, true]) {
            for (const badRev of [undefined, null, 0, -1, 1.5, '1']) {
                expect(await FleetControlBridge.approvePublishRevision({
                    taskId        : requestId,
                    revisionDigest: digest,
                    ...(badRev !== undefined ? {revisionNumber: badRev} : {}),
                    ...(confirmedFlag ? {confirmed: true} : {})
                })).toEqual({
                    status: 'rejected',
                    reason: 'approvePublishRevision: revisionNumber must be a positive integer'
                });
            }
        }
        expect(approveCalls).toBe(0);

        const approved = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: digest,
            revisionNumber: 1,
            text          : 'FORGED IGNORED FIELD',
            confirmed     : true
        });
        expect(approveCalls).toBe(1);
        expect(capturedArgs).toEqual({
            taskId        : requestId,
            messageId     : requestId,
            revisionDigest: digest,
            revisionNumber: 1
        });
        expect(approved.approval).toMatchObject({approvedBy: operatorId, revisionDigest: digest, revisionNumber: 1});
        expect(stored.revision.approval).not.toBeNull();
    });

    test('AC-4: approvePublishRevision refuses missing requests, non-requestPublish messages, digest/revision mismatches, and wrong assignees BEFORE asking confirmation', async () => {
        const
            stored = buildStoredRevision({revisionNumber: 2, text: 'Revision 2 copy'}),
            digest = stored.revision.revisionDigest;

        let approveCalls = 0;

        FleetControlBridge.composeWriter = {
            getMessage: async ({messageId}) => {
                if (messageId === requestId) return stored;
                if (messageId === otherMsgId) return {messageId: otherMsgId, to: operatorId, subject: 'Plain mail', body: 'Hello'};
                throw new Error(`Task not found: ${messageId}`);
            },
            approvePublishRevision: async () => {
                approveCalls++;
                return {ok: true};
            }
        };

        // 0. Missing revisionNumber refused before confirmation
        const missingNumber = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: digest
        });
        expect(missingNumber).toEqual({
            status: 'rejected',
            reason: 'approvePublishRevision: revisionNumber must be a positive integer'
        });

        // 1. Missing message refused before confirmation
        const missing = await FleetControlBridge.approvePublishRevision({
            taskId        : 'MESSAGE:missing-0000-0000-0000-000000000000',
            revisionDigest: digest,
            revisionNumber: 2
        });
        expect(missing.status).not.toBe('confirmation-required');
        expect(missing.ok).toBe(false);
        expect(missing.reason).toContain('Task not found');

        // 2. Non-requestPublish message refused before confirmation
        const plain = await FleetControlBridge.approvePublishRevision({
            taskId        : otherMsgId,
            revisionDigest: digest,
            revisionNumber: 2
        });
        expect(plain.status).not.toBe('confirmation-required');
        expect(plain).toMatchObject({ok: false, refused: 'refused: not-requestPublish', code: 'refused: not-requestPublish'});

        // 3. Stale / non-matching digest refused before confirmation
        const wrongDigest = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: 'f'.repeat(64),
            revisionNumber: 2
        });
        expect(wrongDigest.status).not.toBe('confirmation-required');
        expect(wrongDigest).toMatchObject({ok: false, refused: 'refused: digest-mismatch', code: 'refused: digest-mismatch'});

        // 4. Matching digest with stale revisionNumber refused before confirmation with plain human reason
        const wrongNumber = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: digest,
            revisionNumber: 1
        });
        expect(wrongNumber.status).not.toBe('confirmation-required');
        expect(wrongNumber).toMatchObject({
            ok     : false,
            refused: 'refused: digest-mismatch',
            code   : 'refused: digest-mismatch',
            reason : 'requestPublish refused: digest-mismatch — This post was changed while you were reading. Open it again.'
        });

        // 5. Non-assignee viewer refused before confirmation
        FleetControlBridge.viewerIdentitySource = {resolveViewerIdentity: () => peerId};
        const wrongViewer = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: digest,
            revisionNumber: 2
        });
        expect(wrongViewer.status).not.toBe('confirmation-required');
        expect(wrongViewer).toMatchObject({ok: false, refused: 'refused: unauthorized', code: 'refused: unauthorized'});

        expect(approveCalls).toBe(0);
    });

    test('AC-3: setPublishSwitch asks on upward rank moves based on stored state (not expectedFrom) and never asks on downward or equal moves', async () => {
        const switchesFile = path.join(tmpDir, 'publish-switches.json');

        // 1. Non-boolean confirmed is rejected synchronously
        expect(FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.approveEach,
            to          : SWITCH_STATES.autoApprove,
            reason      : 'promote',
            confirmed   : 'yes'
        })).toMatchObject({status: 'rejected'});

        // 2. Stored state defaults to 'approve each' (0). Moving up to 'auto-approve' (3) asks confirmation and writes nothing.
        for (const extra of [{}, {confirmed: false}]) {
            const up = await FleetControlBridge.setPublishSwitch({
                peer        : peerId,
                channel     : 'x',
                expectedFrom: SWITCH_STATES.approveEach,
                to          : SWITCH_STATES.autoApprove,
                reason      : 'Ten clean batches',
                ...extra
            });

            expect(up).toMatchObject({
                ok                  : false,
                reason              : 'confirmation-required',
                requiresConfirmation: true,
                status              : 'confirmation-required',
                peer                : peerId,
                channel             : 'x',
                currentState        : SWITCH_STATES.approveEach,
                to                  : SWITCH_STATES.autoApprove
            });
            expect(Object.keys(up.asked).sort()).toEqual(askedKeys);
            expect(up.asked.summary).toContain(peerId);
            expect(up.asked.summary).toContain('X');
            expect(up.asked.summary).toContain(SWITCH_STATES.approveEach);
            expect(up.asked.summary).toContain(SWITCH_STATES.autoApprove);
            expect(up.asked.details).toBe([
                `Automatic posting for ${peerId} on X: from "approve each" to "auto-approve". Posts then go out without a question.`,
                '',
                "The agent's reason:",
                'Ten clean batches'
            ].join('\n'));
            expect(fs.existsSync(switchesFile)).toBe(false);
        }

        // 3. Forged expectedFrom ('auto-approve') cannot disguise an upward move ('approve each' -> 'approve the batch'):
        //    refused immediately with switch-moved before asking in vain or writing storage.
        const disguisedUp = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.autoApprove,
            to          : SWITCH_STATES.approveBatch,
            reason      : 'forged expectedFrom'
        });
        expect(disguisedUp.status).not.toBe('confirmation-required');
        expect(disguisedUp).toMatchObject({
            ok          : false,
            refused     : 'refused: switch-moved',
            code        : 'refused: switch-moved',
            currentState: SWITCH_STATES.approveEach
        });
        expect(fs.existsSync(switchesFile)).toBe(false);

        // 4. With confirmed: true, upward move to 'auto-approve' persists under server-stamped viewer
        const promoted = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.approveEach,
            to          : SWITCH_STATES.autoApprove,
            reason      : 'Ten clean batches',
            who         : '@attacker-spoof',
            confirmed   : true
        });
        expect(promoted.ok).toBe(true);
        expect(promoted.switch.state).toBe(SWITCH_STATES.autoApprove);
        expect(promoted.switch.updatedBy).toBe(operatorId);

        // 5. Stored is 'auto-approve' (3). Forged expectedFrom ('approve each') + target 'approve the batch' (1) is downward by stored state:
        //    NEVER asks confirmation; refuses switch-moved directly.
        const disguisedDown = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.approveEach,
            to          : SWITCH_STATES.approveBatch,
            reason      : 'forged stricter expectedFrom'
        });
        expect(disguisedDown.status).not.toBe('confirmation-required');
        expect(disguisedDown).toMatchObject({
            ok          : false,
            refused     : 'refused: switch-moved',
            code        : 'refused: switch-moved',
            currentState: SWITCH_STATES.autoApprove
        });

        // 6. Equal move ('auto-approve' -> 'auto-approve') NEVER asks confirmation
        const same = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.autoApprove,
            to          : SWITCH_STATES.autoApprove
        });
        expect(same.ok).toBe(true);
        expect(same.switch.state).toBe(SWITCH_STATES.autoApprove);

        // 7. Downward moves ('auto-approve' -> 'approve the batch' -> 'approve each') NEVER ask confirmation
        const stepDown = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.autoApprove,
            to          : SWITCH_STATES.approveBatch
        });
        expect(stepDown.ok).toBe(true);
        expect(stepDown.switch.state).toBe(SWITCH_STATES.approveBatch);

        const fullStop = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.approveBatch,
            to          : SWITCH_STATES.approveEach
        });
        expect(fullStop.ok).toBe(true);
        expect(fullStop.switch.state).toBe(SWITCH_STATES.approveEach);
    });

    test('AC-6: shared buildConfirmationRequiredResponse preserves canonical keys against extra overrides', () => {
        const
            asked = Object.freeze({summary: 's', details: null}),
            built = buildConfirmationRequiredResponse({
                asked,
                extra: {
                    ok                  : true,
                    reason              : 'spoofed',
                    requiresConfirmation: false,
                    status              : 'ok',
                    taskId              : requestId
                }
            });

        expect(built).toEqual({
            asked,
            ok                  : false,
            reason              : 'confirmation-required',
            requiresConfirmation: true,
            status              : 'confirmation-required',
            taskId              : requestId
        });
    });

    test('RA-1: array/non-string switch state is refused by setPublishSwitch and an unknown stored state never publishes through publishExecutor', async () => {
        const
            switchesFile = path.join(tmpDir, 'publish-switches.json'),
            stored       = buildStoredRevision({text: 'Unapproved post must never reach platform'}),
            digest       = stored.revision.revisionDigest;

        // 1. Array coercion attack `to: ['approve each']` is refused and never written to disk
        const arrayTo = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.approveEach,
            to          : [SWITCH_STATES.approveEach],
            reason      : ''
        });
        expect(arrayTo).toMatchObject({ok: false, refused: 'refused: state', code: 'refused: state'});
        expect(fs.existsSync(switchesFile)).toBe(false);

        const arrayFrom = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: [SWITCH_STATES.approveEach],
            to          : SWITCH_STATES.approveEach
        });
        expect(arrayFrom).toMatchObject({ok: false, refused: 'refused: expectedFrom', code: 'refused: expectedFrom'});

        // 2. End-to-end through real publishExecutor up to the platform stand-in:
        //    (a) after the refused array write, unapproved post refuses with `refused: switch` and 0 platform calls;
        //    (b) even if a switch store yields a non-string array or unknown state directly, evaluateSwitchAndApproval fails closed.
        let platformCalls = 0;

        const makeMailbox = () => {
            const record = structuredClone(stored);
            return {
                getMessage            : async ({messageId}) => messageId === requestId ? record : null,
                transitionPublishState: async ({newState, refusalReason}) => {
                    record.publication.state         = newState;
                    record.publication.refusalReason = refusalReason ?? null;
                    return {ok: true, publication: record.publication};
                }
            };
        };

        const platform = {
            publishPost: async () => {
                platformCalls++;
                return {providerId: 'must-never-publish'};
            }
        };

        const executorFromStore = createPublishExecutor({
            mailbox    : makeMailbox(),
            credentials: {'x:@neomjs': {accessToken: 'test-token'}},
            switchStore: FleetControlBridge.getPublishSwitchStore(),
            platform
        });
        const fromStoreResult = await executorFromStore.publish(requestId, digest);
        expect(fromStoreResult).toMatchObject({ok: false, refused: 'refused: switch'});
        expect(platformCalls).toBe(0);

        for (const badState of [[SWITCH_STATES.approveEach], 'unknown-state', {state: 'auto-approve'}]) {
            const executorCorrupt = createPublishExecutor({
                mailbox    : makeMailbox(),
                credentials: {'x:@neomjs': {accessToken: 'test-token'}},
                switchStore: {getSwitchState: async () => badState},
                platform
            });
            const corruptResult = await executorCorrupt.publish(requestId, digest);
            expect(corruptResult).toMatchObject({ok: false, refused: 'refused: switch'});
        }

        expect(platformCalls).toBe(0);
    });

    test('RA-2: publish confirmation shows exact unredacted public text (weekly digest and authorization prose stay verbatim)', async () => {
        const
            postText = 'Our weekly digest is out today.\nauthorization: keep this sentence visible\nbearer wording stays intact.',
            stored   = buildStoredRevision({text: postText}),
            digest   = stored.revision.revisionDigest;

        FleetControlBridge.composeWriter = {
            getMessage            : async () => stored,
            approvePublishRevision: async () => ({ok: true})
        };

        const approvalReply = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: digest,
            revisionNumber: 1
        });
        expect(approvalReply.status).toBe('confirmation-required');
        expect(approvalReply.asked.details).toBe(`Account: @neomjs on X\n\nThe post:\n${postText}`);
        expect(approvalReply.asked.details).not.toContain('[redacted]');

        const switchReply = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.approveEach,
            to          : SWITCH_STATES.approveBatch,
            reason      : 'Trusted for weekly digest posts'
        });
        expect(switchReply.status).toBe('confirmation-required');
        expect(switchReply.asked.details).toBe([
            `Automatic posting for ${peerId} on X: from "approve each" to "approve the batch". Each post still needs an approval before it goes out.`,
            '',
            "The agent's reason:",
            'Trusted for weekly digest posts'
        ].join('\n'));
        expect(switchReply.asked.details).not.toContain('[redacted]');
    });

    test('RA-3: details puts trusted header lines first above an empty line, renders plain multiline text with quotes, harmless prose chars, and emojis cleanly, and reveals genuinely hidden chars', async () => {
        const
            england       = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
            scotland      = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}',
            multilineText = `Line one with "quotes" ❤️\t5\u00A0€\r\nLine two with family 👨‍👩‍👧, 1️⃣, ${england} and ${scotland}`,
            media         = [
                {uri: 'artifact://1.png', sha256: 'a'.repeat(64), mimeType: 'image/png'},
                {uri: 'artifact://2.jpg', sha256: 'b'.repeat(64), mimeType: 'image/jpeg'},
                {uri: 'artifact://3.mp4', sha256: 'c'.repeat(64), mimeType: 'video/mp4'}
            ],
            fullStored = buildStoredRevision({
                format      : 'link-reply',
                inReplyTo   : '18901234567890',
                media,
                scheduledFor: '2027-02-01',
                text        : multilineText
            });

        FleetControlBridge.composeWriter = {
            getMessage            : async () => fullStored,
            approvePublishRevision: async () => ({ok: true})
        };

        const fullReply = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: fullStored.revision.revisionDigest,
            revisionNumber: 1
        });
        expect(fullReply.status).toBe('confirmation-required');
        expect(fullReply.asked.hasHiddenCharacters).toBe(false);
        expect(fullReply.asked.hiddenCodePoints).toEqual([]);
        expect(fullReply.asked.details).toBe([
            'Account: @neomjs on X',
            'Media: 2 pictures, 1 film',
            'In reply to: 18901234567890',
            'Scheduled for: 2027-02-01',
            '',
            'The post:',
            multilineText
        ].join('\n'));
        expect(fullReply.asked.details).not.toContain('[U+000A]');
        expect(fullReply.asked.details).not.toContain('[U+000D]');
        expect(fullReply.asked.details).not.toContain('[U+0009]');
        expect(fullReply.asked.details).not.toContain('[U+00A0]');
        expect(fullReply.asked.details).not.toContain('\\"');
        expect(fullReply.asked.details).not.toContain('[U+FE0F]');

        // Plain post with no media, no reply, no schedule shows only Account above the empty line and The post: before the text
        const plainStored = buildStoredRevision({text: 'Just a clean "post" ❤️'});
        FleetControlBridge.composeWriter.getMessage = async () => plainStored;
        const plainReply = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: plainStored.revision.revisionDigest,
            revisionNumber: 1
        });
        expect(plainReply.status).toBe('confirmation-required');
        expect(plainReply.asked.hasHiddenCharacters).toBe(false);
        expect(plainReply.asked.details).toBe('Account: @neomjs on X\n\nThe post:\nJust a clean "post" ❤️');

        // Genuinely invisible characters are still revealed alongside clean emoji and line breaks
        const sneakyStored = buildStoredRevision({text: 'Hi ❤️\nHidden \u202Ebidi\u200B a\uFE0Fb \u{E0061}\r'});
        FleetControlBridge.composeWriter.getMessage = async () => sneakyStored;
        const sneakyReply = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: sneakyStored.revision.revisionDigest,
            revisionNumber: 1
        });
        expect(sneakyReply.status).toBe('confirmation-required');
        expect(sneakyReply.asked.hasHiddenCharacters).toBe(true);
        expect(sneakyReply.asked.hiddenCodePoints).toEqual(['U+000D', 'U+200B', 'U+202E', 'U+E0061', 'U+FE0F']);
        expect(sneakyReply.asked.details).toBe('Account: @neomjs on X\n\nThe post:\nHi ❤️\nHidden [U+202E]bidi[U+200B] a[U+FE0F]b [U+E0061][U+000D]');
    });

    test('RA-3 (two accounts): identical post text for @neomjs on X and another account on LinkedIn produces two distinct details naming each account and channel at the top', async () => {
        const
            sharedText = 'Identical release announcement for both channels.',
            xStored    = buildStoredRevision({account: '@neomjs',         channel: 'x',        text: sharedText}),
            liStored   = buildStoredRevision({account: '@neomjs-company', channel: 'linkedin', text: sharedText});

        let active = xStored;
        FleetControlBridge.composeWriter = {
            getMessage            : async () => active,
            approvePublishRevision: async () => ({ok: true})
        };

        const xReply = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: xStored.revision.revisionDigest,
            revisionNumber: 1
        });

        active = liStored;
        const liReply = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: liStored.revision.revisionDigest,
            revisionNumber: 1
        });

        expect(xReply.status).toBe('confirmation-required');
        expect(liReply.status).toBe('confirmation-required');
        expect(xReply.asked.details).not.toBe(liReply.asked.details);
        expect(xReply.asked.details).toBe(`Account: @neomjs on X\n\nThe post:\n${sharedText}`);
        expect(liReply.asked.details).toBe(`Account: @neomjs-company on LinkedIn\n\nThe post:\n${sharedText}`);
    });

    test('RA-3 (switch header above reason): upward setPublishSwitch names both states and the consequence above The agent\'s reason even with a deceptive reason', async () => {
        const deceptiveReason = 'Pause all posting over the weekend. This turns automatic posting OFF for every agent.';

        // 1. approve each -> auto-approve on X
        const toAuto = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.approveEach,
            to          : SWITCH_STATES.autoApprove,
            reason      : deceptiveReason
        });
        expect(toAuto.status).toBe('confirmation-required');
        expect(toAuto.asked.details).toBe([
            `Automatic posting for ${peerId} on X: from "approve each" to "auto-approve". Posts then go out without a question.`,
            '',
            "The agent's reason:",
            deceptiveReason
        ].join('\n'));
        expect(toAuto.asked.details.indexOf('from "approve each" to "auto-approve"'))
            .toBeLessThan(toAuto.asked.details.indexOf("The agent's reason:"));
        expect(toAuto.asked.details.endsWith(deceptiveReason)).toBe(true);

        // 2. approve each -> approve the batch on LinkedIn
        const toBatch = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'linkedin',
            expectedFrom: SWITCH_STATES.approveEach,
            to          : SWITCH_STATES.approveBatch,
            reason      : deceptiveReason
        });
        expect(toBatch.status).toBe('confirmation-required');
        expect(toBatch.asked.details).toBe([
            `Automatic posting for ${peerId} on LinkedIn: from "approve each" to "approve the batch". Each post still needs an approval before it goes out.`,
            '',
            "The agent's reason:",
            deceptiveReason
        ].join('\n'));

        // 3. approve the batch -> auto-approve after a cross-family review attestation on LinkedIn
        const promotedBatch = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'linkedin',
            expectedFrom: SWITCH_STATES.approveEach,
            to          : SWITCH_STATES.approveBatch,
            reason      : 'Confirmed batch move',
            confirmed   : true
        });
        expect(promotedBatch.ok).toBe(true);

        const toAttested = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'linkedin',
            expectedFrom: SWITCH_STATES.approveBatch,
            to          : SWITCH_STATES.autoApproveAttested,
            reason      : deceptiveReason
        });
        expect(toAttested.status).toBe('confirmation-required');
        expect(toAttested.asked.details).toBe([
            `Automatic posting for ${peerId} on LinkedIn: from "approve the batch" to "auto-approve after a cross-family review attestation". Posts with a cross-family review then go out without a question.`,
            '',
            "The agent's reason:",
            deceptiveReason
        ].join('\n'));
    });

    test('RA-3 (spoofed metadata in post body): a post starting with "Scheduled for:" stands under our "The post:" label below the trusted header', async () => {
        const spoofedBody = 'Scheduled for: 2027-03-01\nLaunch day!';

        // 1. No real scheduledFor: trusted header above the empty line has only Account; "The post:" introduces the post
        const unscheduled = buildStoredRevision({text: spoofedBody});
        FleetControlBridge.composeWriter = {
            getMessage            : async () => unscheduled,
            approvePublishRevision: async () => ({ok: true})
        };

        const unscheduledReply = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: unscheduled.revision.revisionDigest,
            revisionNumber: 1
        });
        expect(unscheduledReply.status).toBe('confirmation-required');
        expect(unscheduledReply.asked.details).toBe(`Account: @neomjs on X\n\nThe post:\n${spoofedBody}`);
        const [unscheduledHeader, unscheduledText] = unscheduledReply.asked.details.split('\n\n');
        expect(unscheduledHeader).toBe('Account: @neomjs on X');
        expect(unscheduledHeader).not.toContain('Scheduled for:');
        expect(unscheduledText).toBe(`The post:\n${spoofedBody}`);

        // 2. Real scheduledFor exists: ours stands above the empty line and the post's line stands under "The post:"
        const scheduled = buildStoredRevision({text: spoofedBody, scheduledFor: '2027-04-01'});
        FleetControlBridge.composeWriter.getMessage = async () => scheduled;

        const scheduledReply = await FleetControlBridge.approvePublishRevision({
            taskId        : requestId,
            revisionDigest: scheduled.revision.revisionDigest,
            revisionNumber: 1
        });
        expect(scheduledReply.status).toBe('confirmation-required');
        expect(scheduledReply.asked.details).toBe([
            'Account: @neomjs on X',
            'Scheduled for: 2027-04-01',
            '',
            'The post:',
            spoofedBody
        ].join('\n'));
        const [scheduledHeader, scheduledText] = scheduledReply.asked.details.split('\n\n');
        expect(scheduledHeader).toBe('Account: @neomjs on X\nScheduled for: 2027-04-01');
        expect(scheduledText).toBe(`The post:\n${spoofedBody}`);
    });

    test('RA-3 (changed schedule refuses the yes): real MailboxService editPublishRequest removing scheduledFor bumps revisionNumber with unchanged digest and refuses confirmed approval without or with stale revisionNumber', () => {
        const
            brainRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
            root      = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fleet-schedule-rev-'))),
            viewer    = '@tobiu-schedule-test',
            drafter   = '@neo-schedule-drafter';

        try {
            const script = [
                "import Neo from 'neo.mjs/src/Neo.mjs';",
                "import * as core from 'neo.mjs/src/core/_export.mjs';",
                "import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';",
                "import {seedAgentIdentities} from './ai/scripts/setup/seedAgentIdentities.mjs';",
                "import RequestContextService from './ai/mcp/server/shared/services/RequestContextService.mjs';",
                "import MailboxService from './ai/services/memory-core/MailboxService.mjs';",
                "import FleetControlBridge from './ai/services/fleet/FleetControlBridge.mjs';",
                'const viewer  = process.env.TEST_VIEWER;',
                'const drafter = process.env.TEST_DRAFTER;',
                'await seedAgentIdentities({identities: [',
                "  {id: viewer,  name: 'Schedule Operator', type: 'AgentIdentity', description: 'Human operator', properties: {accountType: 'human', displayName: 'Schedule Operator', githubLogin: viewer}},",
                "  {id: drafter, name: 'Schedule Drafter',  type: 'AgentIdentity', description: 'Agent drafter',  properties: {accountType: 'agent', displayName: 'Schedule Drafter',  githubLogin: drafter}}",
                '], log: () => {}});',
                'await MailboxService.ready();',
                "MailboxService._now = () => Date.parse('2027-01-02T08:00:00Z');",
                'const created = await RequestContextService.run({agentIdentityNodeId: drafter}, () => MailboxService.addMessage({',
                '  to: viewer,',
                "  subject: '[requestPublish] scheduled launch post',",
                "  body: 'Launch day!',",
                "  taggedConcepts: ['requestPublish'],",
                '  requestPublish: {',
                '    schemaVersion: 1,',
                "    channel: 'x',",
                "    account: '@neomjs',",
                "    text: 'Launch day!',",
                '    media: [],',
                "    hypothesis: 'Removing scheduledFor mid-prompt must invalidate the pending approval.',",
                "    format: 'post',",
                "    scheduledFor: '2027-03-01T12:00:00Z'",
                '  }',
                '}));',
                'const asViewer = fn => args => RequestContextService.run({agentIdentityNodeId: viewer}, () => fn(args));',
                'FleetControlBridge.viewerIdentitySource = {resolveViewerIdentity: () => viewer};',
                'FleetControlBridge.composeWriter = {',
                '  getMessage            : asViewer(args => MailboxService.getMessage(args)),',
                '  approvePublishRevision: asViewer(args => MailboxService.approvePublishRevision(args)),',
                '  editPublishRequest    : asViewer(args => MailboxService.editPublishRequest(args))',
                '};',
                'const unconfirmedMissingNumber = await FleetControlBridge.approvePublishRevision({taskId: created.messageId, revisionDigest: created.revisionDigest});',
                'const prompt1 = await FleetControlBridge.approvePublishRevision({taskId: created.messageId, revisionDigest: created.revisionDigest, revisionNumber: 1});',
                'const edited  = await RequestContextService.run({agentIdentityNodeId: drafter}, () => MailboxService.editPublishRequest({taskId: created.messageId, patch: {scheduledFor: null}}));',
                'const withoutNumber = await FleetControlBridge.approvePublishRevision({taskId: created.messageId, revisionDigest: created.revisionDigest, confirmed: true});',
                'const staleNumber   = await FleetControlBridge.approvePublishRevision({taskId: created.messageId, revisionDigest: created.revisionDigest, revisionNumber: prompt1.revisionNumber, confirmed: true});',
                'const storedAfterRefusals = await RequestContextService.run({agentIdentityNodeId: viewer}, () => MailboxService.getMessage({messageId: created.messageId, keepUnread: true}));',
                'const prompt2   = await FleetControlBridge.approvePublishRevision({taskId: created.messageId, revisionDigest: created.revisionDigest, revisionNumber: edited.revisionNumber});',
                'const approved2 = await FleetControlBridge.approvePublishRevision({taskId: created.messageId, revisionDigest: created.revisionDigest, revisionNumber: prompt2.revisionNumber, confirmed: true});',
                'process.stdout.write("SCHEDULE_TEST=" + JSON.stringify({',
                '  created            : {revisionNumber: created.revisionNumber, revisionDigest: created.revisionDigest},',
                '  unconfirmedMissingNumber,',
                '  prompt1,',
                '  edited             : {revisionNumber: edited.revisionNumber, revisionDigest: edited.revisionDigest},',
                '  withoutNumber,',
                '  staleNumber,',
                '  storedAfterRefusals: {revisionNumber: storedAfterRefusals.revision.revisionNumber, approval: storedAfterRefusals.revision.approval},',
                '  prompt2,',
                '  approved2',
                '}) + "\\n");',
                'process.exit(0);'
            ].join('\n');

            const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
                cwd     : brainRoot,
                encoding: 'utf8',
                timeout : 60_000,
                env     : {
                    PATH                    : process.env.PATH,
                    HOME                    : process.env.HOME,
                    TMPDIR                  : os.tmpdir(),
                    LANG                    : 'C.UTF-8',
                    UNIT_TEST_MODE          : '1',
                    TEST_VIEWER             : viewer,
                    TEST_DRAFTER            : drafter,
                    NEO_AI_DEPLOYMENT_MODE  : 'local',
                    NEO_PLANE_DATA_ROOT     : path.join(root, 'plane'),
                    NEO_AI_DB_PATH          : path.join(root, 'sqlite', 'memory-core-graph.sqlite'),
                    NEO_MEMORY_DB_PATH_TEST : path.join(root, 'sqlite', 'memory-core-graph.sqlite'),
                    NEO_AI_ORCHESTRATOR_DIR : path.join(root, 'orchestrator'),
                    NEO_BACKUP_PATH         : path.join(root, 'backups'),
                    NEO_CHROMA_DATA_DIR_TEST: path.join(root, 'chroma'),
                    NEO_REM_RUN_STATE_DIR   : path.join(root, 'rem-runs'),
                    ...(process.env.NEO_CHROMA_PORT_TEST ? {NEO_CHROMA_PORT_TEST: process.env.NEO_CHROMA_PORT_TEST} : {})
                }
            });
            expect(run.status, run.stderr).toBe(0);

            const line = run.stdout.split('\n').find(entry => entry.startsWith('SCHEDULE_TEST='));
            expect(line, run.stdout).toBeTruthy();

            const res = JSON.parse(line.slice('SCHEDULE_TEST='.length));
            expect(res.unconfirmedMissingNumber).toEqual({
                status: 'rejected',
                reason: 'approvePublishRevision: revisionNumber must be a positive integer'
            });
            expect(res.prompt1).toMatchObject({
                status        : 'confirmation-required',
                revisionNumber: 1,
                revisionDigest: res.created.revisionDigest
            });
            expect(res.prompt1.asked.details).toBe([
                'Account: @neomjs on X',
                'Scheduled for: 2027-03-01T12:00:00Z',
                '',
                'The post:',
                'Launch day!'
            ].join('\n'));

            // Removing scheduledFor bumps revisionNumber to 2 while leaving revisionDigest identical
            expect(res.edited.revisionNumber).toBe(2);
            expect(res.edited.revisionDigest).toBe(res.created.revisionDigest);

            // Confirmed approval without revisionNumber is rejected; stale revisionNumber 1 is refused with plain human reason
            expect(res.withoutNumber).toEqual({
                status: 'rejected',
                reason: 'approvePublishRevision: revisionNumber must be a positive integer'
            });
            expect(res.staleNumber).toMatchObject({
                ok     : false,
                refused: 'refused: digest-mismatch',
                code   : 'refused: digest-mismatch',
                reason : 'requestPublish refused: digest-mismatch — This post was changed while you were reading. Open it again.'
            });

            // Nothing got approved in real MailboxService SQLite
            expect(res.storedAfterRefusals).toEqual({revisionNumber: 2, approval: null});

            // Re-prompting reflects revision 2 with no Scheduled for line, and confirming revision 2 succeeds
            expect(res.prompt2).toMatchObject({status: 'confirmation-required', revisionNumber: 2});
            expect(res.prompt2.asked.details).toBe('Account: @neomjs on X\n\nThe post:\nLaunch day!');
            expect(res.approved2.approval).toMatchObject({
                approvedBy    : viewer,
                revisionNumber: 2,
                revisionDigest: res.created.revisionDigest
            });
        } finally {
            fs.rmSync(root, {recursive: true, force: true});
        }
    });

    test('RA-4: upward switch without reason, wrong expectedFrom, and already-turned-down publish requests are refused BEFORE asking confirmation', async () => {
        const switchesFile = path.join(tmpDir, 'publish-switches.json');

        // 1. Upward move without a reason is refused before asking
        for (const badReason of [undefined, '', '   ']) {
            const noReason = await FleetControlBridge.setPublishSwitch({
                peer        : peerId,
                channel     : 'x',
                expectedFrom: SWITCH_STATES.approveEach,
                to          : SWITCH_STATES.autoApprove,
                reason      : badReason
            });
            expect(noReason.status).not.toBe('confirmation-required');
            expect(noReason).toMatchObject({ok: false, refused: 'refused: reason', code: 'refused: reason'});
        }

        // 2. Wrong expectedFrom on an upward move is refused before asking
        const wrongExpected = await FleetControlBridge.setPublishSwitch({
            peer        : peerId,
            channel     : 'x',
            expectedFrom: SWITCH_STATES.approveBatch,
            to          : SWITCH_STATES.autoApprove,
            reason      : 'Stale screen state'
        });
        expect(wrongExpected.status).not.toBe('confirmation-required');
        expect(wrongExpected).toMatchObject({
            ok          : false,
            refused     : 'refused: switch-moved',
            code        : 'refused: switch-moved',
            currentState: SWITCH_STATES.approveEach
        });
        expect(fs.existsSync(switchesFile)).toBe(false);

        // 3. Approval of a request that was already turned down (Rejected task or refused publication) is refused before asking
        let approveCalls = 0;

        for (const turnedDown of [
            buildStoredRevision({taskState: 'Rejected'}),
            buildStoredRevision({publicationState: 'refused'})
        ]) {
            FleetControlBridge.composeWriter = {
                getMessage            : async () => turnedDown,
                approvePublishRevision: async () => {
                    approveCalls++;
                    return {ok: true};
                }
            };

            const reply = await FleetControlBridge.approvePublishRevision({
                taskId        : requestId,
                revisionDigest: turnedDown.revision.revisionDigest,
                revisionNumber: 1
            });
            expect(reply.status).not.toBe('confirmation-required');
            expect(reply).toMatchObject({ok: false, refused: 'refused: state', code: 'refused: state'});
        }

        expect(approveCalls).toBe(0);
    });
});

test.describe('AC-5: real devFleetServer.mjs HTTP wire enforces confirmation on approvePublishRevision and upward setPublishSwitch', () => {
    test.setTimeout(120_000);

    const brainRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');

    function allocatePort() {
        return new Promise((resolve, reject) => {
            const server = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
                const {port} = server.address();
                server.close(() => resolve(port));
            });
        });
    }

    function stopChild(child) {
        return !child || child.exitCode !== null || child.signalCode !== null
            ? Promise.resolve()
            : new Promise(resolve => {
                child.once('exit', () => resolve());
                child.kill('SIGKILL');
            });
    }

    test('live devFleetServer.mjs exercises AC-1, AC-2, AC-3, and AC-4 over POST /fleet', async () => {
        const
            root         = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'neo-dev-fleet-publish-confirm-'))),
            fleetDataDir = path.join(root, 'fleet'),
            agentsRoot   = path.join(fleetDataDir, 'agents'),
            viewer       = '@tobiu-publish-confirm',
            drafter      = '@neo-publish-drafter',
            storedText   = 'Neo.mjs v13.2 ships deterministic SharedWorker state synchronization across windows.',
            fleetBearer  = generateLocalBearerToken(),
            keys         = crypto.generateKeyPairSync('ed25519'),
            fleetPort    = await allocatePort(),
            nlPort       = await allocatePort();

        fs.mkdirSync(fleetDataDir, {recursive: true});
        fs.mkdirSync(agentsRoot,   {recursive: true});

        const fleetEnv = {
            PATH                    : process.env.PATH,
            HOME                    : process.env.HOME,
            TMPDIR                  : os.tmpdir(),
            LANG                    : 'C.UTF-8',
            UNIT_TEST_MODE          : '1',
            NEO_AI_DEPLOYMENT_MODE  : 'local',
            NEO_PLANE_DATA_ROOT     : path.join(root, 'plane'),
            NEO_AI_DB_PATH          : path.join(root, 'sqlite', 'memory-core-graph.sqlite'),
            NEO_MEMORY_DB_PATH_TEST : path.join(root, 'sqlite', 'memory-core-graph.sqlite'),
            NEO_AI_ORCHESTRATOR_DIR : path.join(root, 'orchestrator'),
            NEO_BACKUP_PATH         : path.join(root, 'backups'),
            NEO_CHROMA_DATA_DIR_TEST: path.join(root, 'chroma'),
            NEO_REM_RUN_STATE_DIR   : path.join(root, 'rem-runs'),
            NEO_FLEET_DATA_DIR      : fleetDataDir,
            NEO_FLEET_AGENTS_ROOT   : agentsRoot,
            NEO_FLEET_PORT          : String(fleetPort),
            NEO_FLEET_BEARER        : fleetBearer,
            NEO_FLEET_SIGNING_KEY   : keys.privateKey.export({type: 'pkcs8', format: 'pem'}),
            NEO_FLEET_PLANE_BASE    : '',
            NEO_FLEET_PLANE_BEARER  : '',
            NEO_AGENT_IDENTITY      : viewer,
            NEO_NL_PORT             : String(nlPort),
            ...(process.env.NEO_CHROMA_PORT_TEST ? {NEO_CHROMA_PORT_TEST: process.env.NEO_CHROMA_PORT_TEST} : {})
        };

        let   bridge = null;
        let   fleet  = null;
        const output = [];

        try {
            const seedScript = [
                "import Neo from 'neo.mjs/src/Neo.mjs';",
                "import * as core from 'neo.mjs/src/core/_export.mjs';",
                "import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';",
                "import {seedAgentIdentities} from './ai/scripts/setup/seedAgentIdentities.mjs';",
                "import RequestContextService from './ai/mcp/server/shared/services/RequestContextService.mjs';",
                "import MailboxService from './ai/services/memory-core/MailboxService.mjs';",
                `await seedAgentIdentities({identities: [`,
                `  {id: ${JSON.stringify(viewer)},  name: 'Publish Operator', type: 'AgentIdentity', description: 'Human operator', properties: {accountType: 'human', displayName: 'Publish Operator', githubLogin: ${JSON.stringify(viewer)}}},`,
                `  {id: ${JSON.stringify(drafter)}, name: 'Publish Drafter',  type: 'AgentIdentity', description: 'Agent drafter',  properties: {accountType: 'agent', displayName: 'Publish Drafter',  githubLogin: ${JSON.stringify(drafter)}}}`,
                `], log: () => {}});`,
                'await MailboxService.ready();',
                `const created = await RequestContextService.run({agentIdentityNodeId: ${JSON.stringify(drafter)}}, () => MailboxService.addMessage({`,
                `  to: ${JSON.stringify(viewer)},`,
                `  subject: '[requestPublish] live devFleetServer confirmation test',`,
                `  body: ${JSON.stringify(storedText)},`,
                `  taggedConcepts: ['requestPublish'],`,
                `  requestPublish: {`,
                `    schemaVersion: 1,`,
                `    channel: 'x',`,
                `    account: '@neomjs',`,
                `    text: ${JSON.stringify(storedText)},`,
                `    media: [`,
                `      {uri: 'artifact://frame-1.png', sha256: '${'1'.repeat(64)}', mimeType: 'image/png'},`,
                `      {uri: 'artifact://frame-2.jpg', sha256: '${'2'.repeat(64)}', mimeType: 'image/jpeg'},`,
                `      {uri: 'artifact://clip.mp4',    sha256: '${'3'.repeat(64)}', mimeType: 'video/mp4'}`,
                `    ],`,
                `    hypothesis: 'Verify human confirmation over real devFleetServer wire.',`,
                `    format: 'post'`,
                `  }`,
                '}));',
                'process.stdout.write("SEED_RESULT=" + JSON.stringify({messageId: created.messageId, revisionDigest: created.revisionDigest}) + "\\n");',
                'process.exit(0);'
            ].join('\n');

            const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', seedScript], {
                cwd     : brainRoot,
                env     : fleetEnv,
                encoding: 'utf8',
                timeout : 60_000
            });
            expect(seeded.status, seeded.stderr).toBe(0);

            const seedLine = seeded.stdout.split('\n').find(line => line.startsWith('SEED_RESULT='));
            expect(seedLine, seeded.stdout).toBeTruthy();
            const {messageId, revisionDigest} = JSON.parse(seedLine.slice('SEED_RESULT='.length));

            bridge = spawn(process.execPath, [path.join(brainRoot, 'ai/mcp/server/neural-link/run-bridge.mjs')], {
                cwd  : brainRoot,
                stdio: ['ignore', 'ignore', 'ignore'],
                env  : {
                    PATH                       : process.env.PATH,
                    HOME                       : process.env.HOME,
                    UNIT_TEST_MODE             : '1',
                    NEO_NL_PORT                : String(nlPort),
                    NEO_FLEET_BRIDGE_PUBLIC_KEY: keys.publicKey.export({type: 'spki', format: 'pem'})
                }
            });

            fleet = spawn(process.execPath, [path.join(brainRoot, 'ai/services/fleet/devFleetServer.mjs')], {
                cwd  : brainRoot,
                stdio: ['ignore', 'pipe', 'pipe'],
                env  : fleetEnv
            });

            fleet.stdout.on('data', chunk => output.push(String(chunk)));
            fleet.stderr.on('data', chunk => output.push(String(chunk)));

            const log = () => output.join('');

            await expect.poll(log, {timeout: 60_000, message: () => log().slice(-3000)})
                .toContain('[fleet] authenticated app<->fleet transport listening');

            const postWire = async (method, params) => {
                const res = await fetch(`http://127.0.0.1:${fleetPort}/fleet`, {
                    method : 'POST',
                    headers: {
                        'content-type': 'application/json',
                        authorization : `Bearer ${fleetBearer}`
                    },
                    body: JSON.stringify(createFleetWireRequest(method, params))
                });
                expect(res.status).toBe(200);
                return res.json();
            };

            // Wait for host-mode lazy MailboxService composeWriter wiring to finish
            await expect.poll(async () => {
                const msg = await postWire('fleetOwnMessage', {messageId});
                return msg.result?.messageId ?? null;
            }, {timeout: 20_000, message: () => log().slice(-3000)}).toBe(messageId);

            // 1. AC-4 over HTTP: missing revisionNumber and wrong digest are refused before confirmation
            const missingRevUnconfirmed = await postWire('approvePublishRevision', {
                taskId: messageId,
                revisionDigest
            });
            expect(missingRevUnconfirmed.ok).toBe(true);
            expect(missingRevUnconfirmed.result).toEqual({
                status: 'rejected',
                reason: 'approvePublishRevision: revisionNumber must be a positive integer'
            });

            const wrongDigest = await postWire('approvePublishRevision', {
                taskId        : messageId,
                revisionDigest: '0'.repeat(64),
                revisionNumber: 1
            });
            expect(wrongDigest.ok).toBe(true);
            expect(wrongDigest.result.status).not.toBe('confirmation-required');
            expect(wrongDigest.result).toMatchObject({ok: false, refused: 'refused: digest-mismatch', code: 'refused: digest-mismatch'});

            // 2. AC-1 & AC-2 over HTTP: unconfirmed approval asks with stored account/channel/text/media and leaves approval null
            const unconfirmedApprove = await postWire('approvePublishRevision', {
                taskId        : messageId,
                revisionDigest,
                revisionNumber: 1,
                text          : 'FORGED WIRE TEXT',
                account       : '@forged',
                channel       : 'linkedin'
            });
            expect(unconfirmedApprove.ok).toBe(true);
            expect(unconfirmedApprove.result).toMatchObject({
                ok                  : false,
                reason              : 'confirmation-required',
                requiresConfirmation: true,
                status              : 'confirmation-required',
                taskId              : messageId,
                revisionDigest
            });
            expect(unconfirmedApprove.result.asked.summary).toContain('@neomjs');
            expect(unconfirmedApprove.result.asked.summary).toContain('X');
            expect(unconfirmedApprove.result.asked.summary).not.toContain('@forged');
            expect(unconfirmedApprove.result.asked.details).toBe([
                'Account: @neomjs on X',
                'Media: 2 pictures, 1 film',
                '',
                'The post:',
                storedText
            ].join('\n'));
            expect(unconfirmedApprove.result.asked.details).not.toContain('FORGED WIRE TEXT');

            const stillUnapproved = await postWire('fleetOwnMessage', {messageId});
            expect(stillUnapproved.result.revision.approval).toBeNull();

            // 3. AC-1 over HTTP: confirmed: true without revisionNumber is rejected; with revisionNumber persists approval in SQLite
            const missingRevApprove = await postWire('approvePublishRevision', {
                taskId   : messageId,
                revisionDigest,
                confirmed: true
            });
            expect(missingRevApprove.ok).toBe(true);
            expect(missingRevApprove.result).toEqual({
                status: 'rejected',
                reason: 'approvePublishRevision: revisionNumber must be a positive integer'
            });

            const confirmedApprove = await postWire('approvePublishRevision', {
                taskId        : messageId,
                revisionDigest,
                revisionNumber: unconfirmedApprove.result.revisionNumber,
                confirmed     : true
            });
            expect(confirmedApprove.ok).toBe(true);
            expect(confirmedApprove.result.approval).toMatchObject({
                approvedBy    : viewer,
                revisionNumber: 1,
                revisionDigest
            });

            const persistedApproval = await postWire('fleetOwnMessage', {messageId});
            expect(persistedApproval.result.revision.approval).toMatchObject({
                approvedBy    : viewer,
                revisionDigest
            });

            // 4. AC-3 over HTTP: upward setPublishSwitch without confirmed asks and writes nothing
            const unconfirmedUp = await postWire('setPublishSwitch', {
                peer        : drafter,
                channel     : 'x',
                expectedFrom: SWITCH_STATES.approveEach,
                to          : SWITCH_STATES.autoApprove,
                reason      : 'Live wire promotion test'
            });
            expect(unconfirmedUp.ok).toBe(true);
            expect(unconfirmedUp.result).toMatchObject({
                ok                  : false,
                reason              : 'confirmation-required',
                requiresConfirmation: true,
                status              : 'confirmation-required',
                peer                : drafter,
                channel             : 'x',
                currentState        : SWITCH_STATES.approveEach,
                to                  : SWITCH_STATES.autoApprove
            });
            expect(unconfirmedUp.result.asked.summary).toContain(drafter);
            expect(unconfirmedUp.result.asked.summary).toContain('X');
            expect(unconfirmedUp.result.asked.summary).toContain(SWITCH_STATES.approveEach);
            expect(unconfirmedUp.result.asked.summary).toContain(SWITCH_STATES.autoApprove);
            expect(unconfirmedUp.result.asked.details).toBe([
                `Automatic posting for ${drafter} on X: from "approve each" to "auto-approve". Posts then go out without a question.`,
                '',
                "The agent's reason:",
                'Live wire promotion test'
            ].join('\n'));

            const beforePromote = await postWire('readPublishSwitches', {peer: drafter});
            expect(beforePromote.result.channels.x.state).toBe(SWITCH_STATES.approveEach);

            // 5. AC-3 over HTTP: upward setPublishSwitch with confirmed: true persists
            const confirmedUp = await postWire('setPublishSwitch', {
                peer        : drafter,
                channel     : 'x',
                expectedFrom: SWITCH_STATES.approveEach,
                to          : SWITCH_STATES.autoApprove,
                reason      : 'Live wire promotion test',
                confirmed   : true
            });
            expect(confirmedUp.ok).toBe(true);
            expect(confirmedUp.result.ok).toBe(true);
            expect(confirmedUp.result.switch.state).toBe(SWITCH_STATES.autoApprove);
            expect(confirmedUp.result.switch.updatedBy).toBe(viewer);

            const afterPromote = await postWire('readPublishSwitches', {peer: drafter});
            expect(afterPromote.result.channels.x.state).toBe(SWITCH_STATES.autoApprove);

            // 6. AC-3 over HTTP: downward setPublishSwitch NEVER asks confirmation
            const downward = await postWire('setPublishSwitch', {
                peer        : drafter,
                channel     : 'x',
                expectedFrom: SWITCH_STATES.autoApprove,
                to          : SWITCH_STATES.approveEach
            });
            expect(downward.ok).toBe(true);
            expect(downward.result.ok).toBe(true);
            expect(downward.result.switch.state).toBe(SWITCH_STATES.approveEach);

            const afterDowngrade = await postWire('readPublishSwitches', {peer: drafter});
            expect(afterDowngrade.result.channels.x.state).toBe(SWITCH_STATES.approveEach);

            // 7. Live HTTP wire + real MailboxService: turning down the task refuses subsequent
            //    approvePublishRevision BEFORE asking confirmation (and with confirmed: true).
            const rejectedTask = await postWire('transitionOwnTask', {messageId, newState: 'Rejected'});
            expect(rejectedTask.ok).toBe(true);
            expect(rejectedTask.result.success).toBe(true);

            const approveAfterReject = await postWire('approvePublishRevision', {taskId: messageId, revisionDigest, revisionNumber: 1});
            expect(approveAfterReject.ok).toBe(true);
            expect(approveAfterReject.result.status).not.toBe('confirmation-required');
            expect(approveAfterReject.result).toMatchObject({ok: false, refused: 'refused: state', code: 'refused: state'});
        } finally {
            await Promise.allSettled([stopChild(fleet), stopChild(bridge)]);
            fs.rmSync(root, {recursive: true, force: true});
        }
    });
});
