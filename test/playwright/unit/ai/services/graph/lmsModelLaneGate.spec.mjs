import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'LmsModelLaneGateTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import {mkdtemp, rm}  from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    createLmsModelLaneStore,
    LMS_MODEL_LANE_DECISIONS_FILENAME
} from '../../../../../../ai/services/graph/lmsModelLaneStore.mjs';
import {clearLmsModelLaneStoreCache} from '../../../../../../ai/services/graph/lmsModelLaneGate.mjs';

const
    CHAT_MODEL  = 'google/gemma-4-26b-a4b',
    EMBED_MODEL = 'text-embedding-qwen3-embedding-8b',
    CHAT_BYTES  = 15641352350,
    EMBED_BYTES = 4680000000;

/**
 * @summary Creates a stateful fake LM Studio environment (resident model map + fake `lms` CLI +
 * `/v1/models` probe) with deterministic load/unload tracking and optional JIT reload simulation.
 * @param {Object} [options={}]
 * @returns {Object}
 */
function createFakeLmsEnv({initialLoaded = [], jitKeepLoaded = new Set()} = {}) {
    const
        residents   = new Map(),
        loadCalls   = [],
        unloadCalls = [],
        specs       = {
            [CHAT_MODEL] : {id: CHAT_MODEL, contextLength: 131072, parallel: 1, sizeBytes: CHAT_BYTES},
            [EMBED_MODEL]: {id: EMBED_MODEL, contextLength: 32768, parallel: 1, sizeBytes: EMBED_BYTES}
        };

    for (const model of initialLoaded) {
        residents.set(model, {...specs[model]});
    }

    return {
        residents,
        loadCalls,
        unloadCalls,
        fetchModelIds    : async () => [...residents.keys()],
        fetchLoadedModels: async () => [...residents.values()].map(row => ({...row})),
        loadModel        : async (model, options) => {
            loadCalls.push({model, options});
            residents.set(model, {
                id           : model,
                contextLength: options?.contextLength ?? specs[model]?.contextLength ?? 32768,
                parallel     : options?.parallel ?? specs[model]?.parallel ?? 1,
                sizeBytes    : specs[model]?.sizeBytes ?? 1000
            });
            return {stdout: '', stderr: ''};
        },
        unloadModel: async identifier => {
            unloadCalls.push(identifier);
            if (!jitKeepLoaded.has(identifier)) {
                residents.delete(identifier);
            }
            return {stdout: '', stderr: ''};
        }
    };
}

test.describe('ensureLmsModelsLoaded + repairProviderRoleSetResidency — operator model-lane gate', () => {
    let createLmsReadinessHelper, ensureLmsModelsLoaded, repairProviderRoleSetResidency, getLmsLoadedModels, stateDir;

    test.beforeAll(async () => {
        const mod = await import('../../../../../../ai/services/graph/providerReadinessHelper.mjs');

        createLmsReadinessHelper       = mod.createLmsReadinessHelper;
        ensureLmsModelsLoaded          = mod.ensureLmsModelsLoaded;
        repairProviderRoleSetResidency = mod.repairProviderRoleSetResidency;
        getLmsLoadedModels             = mod.getLmsLoadedModels;
    });

    test.beforeEach(async () => {
        clearLmsModelLaneStoreCache();
        stateDir = await mkdtemp(path.join(os.tmpdir(), 'neo-lms-model-lane-gate-'));
    });

    test.afterEach(async () => {
        clearLmsModelLaneStoreCache();
        await rm(stateDir, {recursive: true, force: true});
    });

    const baseRepairConfig = () => ({
        modelProvider    : 'openAiCompatible',
        graphProvider    : 'openAiCompatible',
        embeddingProvider: 'openAiCompatible',
        openAiCompatible : {
            host          : 'http://127.0.0.1:1234',
            model         : CHAT_MODEL,
            embeddingModel: EMBED_MODEL
        },
        localModels: {
            chat     : {contextLimitTokens: 131072, parallel: 1},
            embedding: {contextLimitTokens: 32768, parallel: 1}
        },
        orchestrator: {
            dataDir: stateDir,
            lms    : {enabled: true}
        }
    });

    test('getLmsLoadedModels preserves sizeBytes from lms ps --json', () => {
        const rows = getLmsLoadedModels([
            {identifier: CHAT_MODEL, contextLength: 131072, parallel: 1, sizeBytes: CHAT_BYTES}
        ], {strict: true});

        expect(rows).toEqual([{
            id           : CHAT_MODEL,
            contextLength: 131072,
            parallel     : 1,
            sizeBytes    : CHAT_BYTES
        }]);
    });

    test('AC-1 & AC-2 (chat off -> restart -> back on): chat unloads in 1 pass, stays unloaded across 3+ passes & repair & restart while embedding stays untouched, and reloads in 1 pass when re-enabled', async () => {
        const store = createLmsModelLaneStore({stateDir});
        const lms   = createFakeLmsEnv({initialLoaded: [CHAT_MODEL, EMBED_MODEL]});

        const baseOpts = () => ({
            host             : 'http://127.0.0.1:1234',
            models           : [CHAT_MODEL, EMBED_MODEL],
            roleByModel      : {[CHAT_MODEL]: 'chat', [EMBED_MODEL]: 'embedding'},
            contextLengths   : {[CHAT_MODEL]: 131072, [EMBED_MODEL]: 32768},
            parallels        : {[CHAT_MODEL]: 1, [EMBED_MODEL]: 1},
            attempts         : 1,
            delayMs          : 0,
            timeoutMs        : 50,
            allowPartial     : true,
            fetchModelIds    : lms.fetchModelIds,
            fetchLoadedModels: lms.fetchLoadedModels,
            loadModel        : lms.loadModel,
            unloadModel      : lms.unloadModel,
            log              : {info() {}, warn() {}}
        });

        // Operator switches chat lane off (no process restart).
        await store.setLane({lane: 'chat', enabled: false, updatedBy: 'owner:github:1', reason: 'Render take'});

        // Pass 1: chat is unloaded in 1 pass; embedding is untouched.
        const helper1 = createLmsReadinessHelper({modelLaneStateDir: stateDir, replacementStatePath: null});
        const pass1   = await helper1.ensureLmsModelsLoaded(baseOpts());

        expect(pass1.ready).toBe(true);
        expect(pass1.unloadedModels).toEqual([CHAT_MODEL]);
        expect(pass1.loadedModels).toEqual([]);
        expect(pass1.disabledLanes).toEqual(['chat']);
        expect(lms.unloadCalls).toEqual([CHAT_MODEL]);
        expect(lms.loadCalls).toEqual([]);
        expect([...lms.residents.keys()]).toEqual([EMBED_MODEL]);

        // Passes 2 & 3: neither liveness passes nor repairProviderRoleSetResidency reload chat.
        const pass2 = await helper1.ensureLmsModelsLoaded(baseOpts());
        const pass3 = await helper1.ensureLmsModelsLoaded(baseOpts());

        expect(pass2.ready).toBe(true);
        expect(pass3.ready).toBe(true);
        expect(lms.loadCalls).toEqual([]);
        expect(lms.unloadCalls).toEqual([CHAT_MODEL]);

        const repairPass = await repairProviderRoleSetResidency({
            config     : baseRepairConfig(),
            attempts   : 1,
            delayMs    : 0,
            timeoutMs  : 50,
            log        : {info() {}, warn() {}},
            lmsRepairFn: opts => ensureLmsModelsLoaded({
                ...opts,
                fetchModelIds       : lms.fetchModelIds,
                fetchLoadedModels   : lms.fetchLoadedModels,
                loadModel           : lms.loadModel,
                unloadModel         : lms.unloadModel,
                replacementStatePath: null
            })
        });

        expect(repairPass.ready).toBe(true);
        expect(lms.loadCalls).toEqual([]);
        expect([...lms.residents.keys()]).toEqual([EMBED_MODEL]);

        // Simulated restart of host edge (brand-new helper + fresh store over the same stateDir).
        clearLmsModelLaneStoreCache();
        const restartedHelper = createLmsReadinessHelper({modelLaneStateDir: stateDir, replacementStatePath: null});
        const afterRestart    = await restartedHelper.ensureLmsModelsLoaded(baseOpts());

        expect(afterRestart.ready).toBe(true);
        expect(lms.loadCalls).toEqual([]);
        expect([...lms.residents.keys()]).toEqual([EMBED_MODEL]);

        // Observed residency snapshot reflects embedding loaded with memoryBytes and chat unloaded.
        const obsOff = store.readObservationSync().observation;
        expect(obsOff.applicable).toBe(true);
        expect(obsOff.lanes.embedding).toMatchObject({model: EMBED_MODEL, loaded: true, memoryBytes: EMBED_BYTES, loadedAgainstDecision: false});
        expect(obsOff.lanes.chat).toMatchObject({model: CHAT_MODEL, loaded: false, memoryBytes: 0, loadedAgainstDecision: false});

        // Operator switches chat back on (no restart) -> chat loads within 1 pass!
        await store.setLane({lane: 'chat', enabled: true, updatedBy: 'owner:github:1'});
        const passOn = await restartedHelper.ensureLmsModelsLoaded(baseOpts());

        expect(passOn.ready).toBe(true);
        expect(passOn.loadedModels).toEqual([CHAT_MODEL]);
        expect(lms.loadCalls.map(call => call.model)).toEqual([CHAT_MODEL]);
        expect([...lms.residents.keys()].sort()).toEqual([CHAT_MODEL, EMBED_MODEL].sort());

        const obsOn = store.readObservationSync().observation;
        expect(obsOn.lanes.chat).toMatchObject({model: CHAT_MODEL, loaded: true, memoryBytes: CHAT_BYTES, loadedAgainstDecision: false});
    });

    test('AC-1 & AC-2 mirror (embedding off): unloads embedding in 1 pass, leaves chat untouched across 3+ passes & restart, skips embeddingServingProbe, and reloads when back on', async () => {
        const store               = createLmsModelLaneStore({stateDir});
        const lms                 = createFakeLmsEnv({initialLoaded: [CHAT_MODEL, EMBED_MODEL]});
        let   embeddingProbeCalls = 0;

        await store.setLane({lane: 'embedding', enabled: false, updatedBy: 'owner:github:1'});

        const runPass = helper => helper.ensureLmsModelsLoaded({
            host                 : 'http://127.0.0.1:1234',
            models               : [CHAT_MODEL, EMBED_MODEL],
            roleByModel          : {[CHAT_MODEL]: 'chat', [EMBED_MODEL]: 'embedding'},
            contextLengths       : {[CHAT_MODEL]: 131072, [EMBED_MODEL]: 32768},
            parallels            : {[CHAT_MODEL]: 1, [EMBED_MODEL]: 1},
            attempts             : 1,
            delayMs              : 0,
            timeoutMs            : 50,
            allowPartial         : true,
            fetchModelIds        : lms.fetchModelIds,
            fetchLoadedModels    : lms.fetchLoadedModels,
            loadModel            : lms.loadModel,
            unloadModel          : lms.unloadModel,
            embeddingServingProbe: async () => { embeddingProbeCalls++; return {ready: true}; },
            log                  : {info() {}, warn() {}}
        });

        const helper = createLmsReadinessHelper({modelLaneStateDir: stateDir, replacementStatePath: null});
        const p1     = await runPass(helper);
        const p2     = await runPass(helper);
        const p3     = await runPass(helper);

        expect(p1.ready).toBe(true);
        expect(p2.ready).toBe(true);
        expect(p3.ready).toBe(true);
        expect(lms.unloadCalls).toEqual([EMBED_MODEL]);
        expect(lms.loadCalls).toEqual([]);
        expect(embeddingProbeCalls).toBe(0);
        expect([...lms.residents.keys()]).toEqual([CHAT_MODEL]);

        // Simulated restart keeps embedding off and chat untouched.
        const restarted = createLmsReadinessHelper({modelLaneStateDir: stateDir, replacementStatePath: null});
        const p4        = await runPass(restarted);
        expect(p4.ready).toBe(true);
        expect(lms.loadCalls).toEqual([]);
        expect([...lms.residents.keys()]).toEqual([CHAT_MODEL]);

        // Switch embedding back on -> reloads in 1 pass and resumes embeddingServingProbe.
        await store.setLane({lane: 'embedding', enabled: true, updatedBy: 'owner:github:1'});
        const p5 = await runPass(restarted);
        expect(p5.ready).toBe(true);
        expect(p5.loadedModels).toEqual([EMBED_MODEL]);
        expect(embeddingProbeCalls).toBe(1);
    });

    test('both lanes off unloads both residents cleanly without loading anything', async () => {
        const store = createLmsModelLaneStore({stateDir});
        const lms   = createFakeLmsEnv({initialLoaded: [CHAT_MODEL, EMBED_MODEL]});

        await store.setLane({lane: 'chat', enabled: false, updatedBy: 'owner:github:1'});
        await store.setLane({lane: 'embedding', enabled: false, updatedBy: 'owner:github:1'});

        const result = await ensureLmsModelsLoaded({
            host                : 'http://127.0.0.1:1234',
            models              : [CHAT_MODEL, EMBED_MODEL],
            roleByModel         : {[CHAT_MODEL]: 'chat', [EMBED_MODEL]: 'embedding'},
            contextLengths      : {[CHAT_MODEL]: 131072, [EMBED_MODEL]: 32768},
            parallels           : {[CHAT_MODEL]: 1, [EMBED_MODEL]: 1},
            attempts            : 1,
            delayMs             : 0,
            timeoutMs           : 50,
            allowPartial        : true,
            modelLaneStateDir   : stateDir,
            replacementStatePath: null,
            fetchModelIds       : lms.fetchModelIds,
            fetchLoadedModels   : lms.fetchLoadedModels,
            loadModel           : lms.loadModel,
            unloadModel         : lms.unloadModel,
            log                 : {info() {}, warn() {}}
        });

        expect(result.ready).toBe(true);
        expect(result.requiredModels).toEqual([]);
        expect(result.disabledLanes).toEqual(['embedding', 'chat']);
        expect(lms.unloadCalls.sort()).toEqual([CHAT_MODEL, EMBED_MODEL].sort());
        expect(lms.loadCalls).toEqual([]);
        expect([...lms.residents.keys()]).toEqual([]);
    });

    test('AC-3: corrupt decision record preserves last effective state in loader without crashing', async () => {
        const store = createLmsModelLaneStore({stateDir});
        const lms   = createFakeLmsEnv({initialLoaded: [EMBED_MODEL]});

        await store.setLane({lane: 'chat', enabled: false, updatedBy: 'owner:github:1'});

        const helper = createLmsReadinessHelper({modelLaneStateDir: stateDir, replacementStatePath: null});
        const pass1  = await helper.ensureLmsModelsLoaded({
            host             : 'http://127.0.0.1:1234',
            models           : [CHAT_MODEL, EMBED_MODEL],
            roleByModel      : {[CHAT_MODEL]: 'chat', [EMBED_MODEL]: 'embedding'},
            contextLengths   : {[CHAT_MODEL]: 131072, [EMBED_MODEL]: 32768},
            parallels        : {[CHAT_MODEL]: 1, [EMBED_MODEL]: 1},
            attempts         : 1,
            delayMs          : 0,
            timeoutMs        : 50,
            allowPartial     : true,
            fetchModelIds    : lms.fetchModelIds,
            fetchLoadedModels: lms.fetchLoadedModels,
            loadModel        : lms.loadModel,
            unloadModel      : lms.unloadModel,
            log              : {info() {}, warn() {}}
        });

        expect(pass1.ready).toBe(true);
        expect(lms.loadCalls).toEqual([]);

        // Corrupt the decision file mid-run -> loader keeps chat off and does NOT crash or reload chat.
        fs.writeFileSync(path.join(stateDir, LMS_MODEL_LANE_DECISIONS_FILENAME), '{corrupt', 'utf8');

        const pass2 = await helper.ensureLmsModelsLoaded({
            host             : 'http://127.0.0.1:1234',
            models           : [CHAT_MODEL, EMBED_MODEL],
            roleByModel      : {[CHAT_MODEL]: 'chat', [EMBED_MODEL]: 'embedding'},
            contextLengths   : {[CHAT_MODEL]: 131072, [EMBED_MODEL]: 32768},
            parallels        : {[CHAT_MODEL]: 1, [EMBED_MODEL]: 1},
            attempts         : 1,
            delayMs          : 0,
            timeoutMs        : 50,
            allowPartial     : true,
            fetchModelIds    : lms.fetchModelIds,
            fetchLoadedModels: lms.fetchLoadedModels,
            loadModel        : lms.loadModel,
            unloadModel      : lms.unloadModel,
            log              : {info() {}, warn() {}}
        });

        expect(pass2.ready).toBe(true);
        expect(lms.loadCalls).toEqual([]);
        expect(pass2.disabledLanes).toEqual(['chat']);
    });

    test('JIT reload observation: when LM Studio keeps/reloads an off-lane model resident, observation flags loadedAgainstDecision', async () => {
        const store = createLmsModelLaneStore({stateDir});
        // Simulate LM Studio JIT immediately keeping/reloading chat even after unload.
        const lms = createFakeLmsEnv({
            initialLoaded: [CHAT_MODEL, EMBED_MODEL],
            jitKeepLoaded: new Set([CHAT_MODEL])
        });

        await store.setLane({lane: 'chat', enabled: false, updatedBy: 'owner:github:1'});

        const result = await ensureLmsModelsLoaded({
            host                : 'http://127.0.0.1:1234',
            models              : [CHAT_MODEL, EMBED_MODEL],
            roleByModel         : {[CHAT_MODEL]: 'chat', [EMBED_MODEL]: 'embedding'},
            contextLengths      : {[CHAT_MODEL]: 131072, [EMBED_MODEL]: 32768},
            parallels           : {[CHAT_MODEL]: 1, [EMBED_MODEL]: 1},
            attempts            : 1,
            delayMs             : 0,
            timeoutMs           : 50,
            allowPartial        : true,
            modelLaneStateDir   : stateDir,
            replacementStatePath: null,
            fetchModelIds       : lms.fetchModelIds,
            fetchLoadedModels   : lms.fetchLoadedModels,
            loadModel           : lms.loadModel,
            unloadModel         : lms.unloadModel,
            log                 : {info() {}, warn() {}}
        });

        expect(result.ready).toBe(true);
        const obs = store.readObservationSync().observation;
        expect(obs.lanes.chat).toMatchObject({
            model                : CHAT_MODEL,
            loaded               : true,
            memoryBytes          : CHAT_BYTES,
            loadedAgainstDecision: true
        });
        expect(obs.lanes.embedding).toMatchObject({
            model                : EMBED_MODEL,
            loaded               : true,
            memoryBytes          : EMBED_BYTES,
            loadedAgainstDecision: false
        });
    });
});
