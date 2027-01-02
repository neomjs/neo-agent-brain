import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'FleetModelLaneServiceTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import {mkdtemp, rm}  from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    createFleetWireRequest,
    FLEET_WIRE_METHODS,
    FLEET_WIRE_RESPONSE_STATES
} from '../../../../../../src/fleet/contract/wire.mjs';
import {
    ADMISSION_BEARING_METHODS,
    dispatchFleetRequest
} from '../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {
    dispatchFleetS1Request,
    FLEET_METHOD_SCOPE_CLASSES,
    FLEET_S1_METHOD_POLICY
} from '../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import FleetControlBridge from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import {
    createModelLaneService,
    FORGED_MODEL_LANE_PROVENANCE_KEYS,
    wireModelLaneService
} from '../../../../../../ai/services/fleet/modelLaneService.mjs';
import {
    createLmsModelLaneStore,
    LMS_MODEL_LANE_DECISIONS_FILENAME
} from '../../../../../../ai/services/graph/lmsModelLaneStore.mjs';

test.describe('Fleet wire model-lane verbs — policy, operator admission, residency read, and CAS writes', () => {
    let stateDir, priorModelLaneService, priorRegistry;

    test.beforeEach(async () => {
        stateDir              = await mkdtemp(path.join(os.tmpdir(), 'neo-fleet-model-lane-'));
        priorModelLaneService = FleetControlBridge.modelLaneService;
        priorRegistry         = FleetControlBridge.registry;
    });

    test.afterEach(async () => {
        FleetControlBridge.modelLaneService = priorModelLaneService;
        FleetControlBridge.registry         = priorRegistry;
        await rm(stateDir, {recursive: true, force: true});
    });

    test('wire contract and policy ledgers classify getModelLaneState (read-observe, ready) and setModelLaneState (lifecycle-write, ready, admission-bearing)', () => {
        expect(FLEET_WIRE_METHODS).toContain('getModelLaneState');
        expect(FLEET_WIRE_METHODS).toContain('setModelLaneState');

        expect(FLEET_S1_METHOD_POLICY.getModelLaneState).toBe('ready');
        expect(FLEET_S1_METHOD_POLICY.setModelLaneState).toBe('ready');

        expect(FLEET_METHOD_SCOPE_CLASSES.getModelLaneState).toBe('read-observe');
        expect(FLEET_METHOD_SCOPE_CLASSES.setModelLaneState).toBe('lifecycle-write');

        expect(ADMISSION_BEARING_METHODS).toContain('setModelLaneState');
        expect(ADMISSION_BEARING_METHODS).not.toContain('getModelLaneState');
    });

    test('AC-4: reports not-applicable on a host without the lms task (unwired bridge or Ollama/cloud state dir)', async () => {
        // Unwired FleetControlBridge (e.g. cloud / container-only fleet-server).
        FleetControlBridge.modelLaneService = null;
        FleetControlBridge.registry         = {listAgents: () => [{id: 'neo-opus-ada'}]};

        const unwiredRead = await dispatchFleetS1Request(
            createFleetWireRequest('getModelLaneState'),
            FleetControlBridge,
            null
        );

        expect(unwiredRead.ok).toBe(true);
        expect(unwiredRead.result).toMatchObject({
            applicable: false,
            reason    : 'not-applicable'
        });

        // Operator write on unwired host is refused with not-applicable (after passing admission).
        const unwiredWrite = await dispatchFleetS1Request(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false}),
            FleetControlBridge,
            {ownerPrincipal: 'owner:github:1'}
        );

        expect(unwiredWrite.ok).toBe(true);
        expect(unwiredWrite.result).toMatchObject({
            ok    : false,
            status: 'refused',
            code  : 'not-applicable'
        });

        // Host stateDir with no lms residency snapshot, no lms entry in orchestrator-state.json, and lmsEnabled=false.
        const service = createModelLaneService({stateDir, lmsEnabled: false});
        expect(service.getModelLaneState()).toMatchObject({applicable: false, reason: 'not-applicable'});

        const nonLmsWrite = await service.setModelLaneState(
            {lane: 'chat', enabled: false},
            {ownerPrincipal: 'owner:github:1'}
        );
        expect(nonLmsWrite).toMatchObject({ok: false, status: 'refused', code: 'not-applicable'});
    });

    test('AC-3 & AC-4: getModelLaneState reports per-lane decision, timestamps, model, loaded, memoryBytes, loadedAgainstDecision, and brokenRecord health', async () => {
        const store = createLmsModelLaneStore({stateDir});

        store.writeObservationSync({
            schemaVersion: 1,
            applicable   : true,
            host         : 'http://127.0.0.1:1234',
            observedAt   : '2026-12-18T14:15:00.000Z',
            lanes        : {
                embedding: {
                    model                : 'text-embedding-qwen3-embedding-8b',
                    models               : ['text-embedding-qwen3-embedding-8b'],
                    loaded               : true,
                    memoryBytes          : 4680000000,
                    contextLength        : 32768,
                    observedAt           : '2026-12-18T14:15:00.000Z',
                    loadedAgainstDecision: false
                },
                chat: {
                    model                : 'google/gemma-4-26b-a4b',
                    models               : ['google/gemma-4-26b-a4b'],
                    loaded               : true,
                    memoryBytes          : 15641352350,
                    contextLength        : 131072,
                    observedAt           : '2026-12-18T14:15:00.000Z',
                    loadedAgainstDecision: false
                }
            }
        });

        let triggerEvents = [];
        wireModelLaneService({
            bridge               : FleetControlBridge,
            stateDir,
            listRegisteredSeatIds: () => ['neo-opus-ada', 'neo-gemini-maryam'],
            onDecisionChanged    : event => { triggerEvents.push(event); }
        });

        // Missing decision file -> both lanes on, applicable=true (proved by observed snapshot).
        const initial = await dispatchFleetRequest(createFleetWireRequest('getModelLaneState'), FleetControlBridge);
        expect(initial.ok).toBe(true);
        expect(initial.result.applicable).toBe(true);
        expect(initial.result.brokenRecord).toBe(false);
        expect(initial.result.recordHealth).toEqual({status: 'ok', error: null});
        expect(initial.result.lanes.embedding).toMatchObject({
            enabled              : true,
            model                : 'text-embedding-qwen3-embedding-8b',
            loaded               : true,
            memoryBytes          : 4680000000,
            observedAt           : '2026-12-18T14:15:00.000Z',
            loadedAgainstDecision: false
        });
        expect(initial.result.lanes.chat).toMatchObject({
            enabled              : true,
            model                : 'google/gemma-4-26b-a4b',
            loaded               : true,
            memoryBytes          : 15641352350,
            loadedAgainstDecision: false
        });

        // Operator turns chat off -> decision updates immediately, and while LM Studio still holds it loaded
        // (before next host-edge unload pass or on JIT reload), read verb flags loadedAgainstDecision=true.
        const setOff = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {
                lane            : 'chat',
                enabled         : false,
                expectedRevision: 0,
                reason          : 'Open House render'
            }),
            FleetControlBridge,
            {ownerPrincipal: 'owner:github:99'}
        );

        expect(setOff.ok).toBe(true);
        expect(setOff.result).toMatchObject({
            ok      : true,
            status  : 'ok',
            changed : true,
            lane    : 'chat',
            enabled : false,
            revision: 1
        });
        expect(setOff.result.lanes.chat).toMatchObject({
            enabled              : false,
            updatedBy            : 'owner:github:99',
            reason               : 'Open House render',
            model                : 'google/gemma-4-26b-a4b',
            loaded               : true,
            memoryBytes          : 15641352350,
            loadedAgainstDecision: true
        });
        expect(typeof setOff.result.lanes.chat.updatedAt).toBe('string');
        expect(triggerEvents).toEqual([{lane: 'chat', enabled: false, revision: 1, updatedBy: 'owner:github:99'}]);

        // Corrupt decision record on disk -> read verb keeps last state (`chat: off`) and surfaces brokenRecord.
        fs.writeFileSync(path.join(stateDir, LMS_MODEL_LANE_DECISIONS_FILENAME), '{broken', 'utf8');
        const brokenRead = await dispatchFleetRequest(createFleetWireRequest('getModelLaneState'), FleetControlBridge);

        expect(brokenRead.ok).toBe(true);
        expect(brokenRead.result.brokenRecord).toBe(true);
        expect(brokenRead.result.recordHealth.status).toBe('broken');
        expect(brokenRead.result.recordError).toContain('invalid JSON');
        expect(brokenRead.result.lanes.chat.enabled).toBe(false);
        expect(brokenRead.result.lanes.embedding.enabled).toBe(true);
    });

    test('AC-5: only the operator can set a lane — refuses seats, seat tokens, unstamped viewers, non-operators, and forged provenance', async () => {
        wireModelLaneService({
            bridge               : FleetControlBridge,
            stateDir,
            applicable           : true,
            listRegisteredSeatIds: () => ['neo-opus-ada', 'neo-gemini-maryam']
        });

        // 1. S1 composed server refuses lifecycle-write without forge-resolved ownerPrincipal.
        const s1Unstamped = await dispatchFleetS1Request(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false}),
            FleetControlBridge,
            null
        );
        expect(s1Unstamped.ok).toBe(false);
        expect(s1Unstamped.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused);

        // 2. Direct dispatch with null/unstamped admission is refused.
        const directUnstamped = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false}),
            FleetControlBridge,
            null
        );
        expect(directUnstamped.result).toMatchObject({ok: false, status: 'refused', code: 'no-principal'});

        // 3. Seat token credential is refused even if ownerPrincipal were attached.
        const seatToken = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false}),
            FleetControlBridge,
            {ownerPrincipal: 'owner:github:99', source: 'seat-token'}
        );
        expect(seatToken.result).toMatchObject({ok: false, status: 'refused', code: 'seat-credential-refused'});

        // 4. Local host transport bound to a registered seat identity is refused (seat conflation defense).
        const seatViewer = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false}),
            FleetControlBridge,
            {local: true, viewer: '@neo-opus-ada', runsHere: () => true}
        );
        expect(seatViewer.result).toMatchObject({ok: false, status: 'refused', code: 'seat-identity-refused'});

        // 5. Caller-supplied forged provenance keys are strictly refused.
        for (const forgedKey of FORGED_MODEL_LANE_PROVENANCE_KEYS) {
            const spoofed = await dispatchFleetRequest(
                createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false, [forgedKey]: 'spoof'}),
                FleetControlBridge,
                {ownerPrincipal: 'owner:github:1'}
            );
            expect(spoofed.result).toMatchObject({ok: false, status: 'refused', code: 'forged-provenance'});
        }

        // 6. Custom isOperator predicate refusing a non-operator principal is honored.
        const restrictedService = createModelLaneService({
            stateDir,
            applicable: true,
            isOperator: actor => actor === 'owner:github:1'
        });
        expect(await restrictedService.setModelLaneState(
            {lane: 'chat', enabled: false},
            {ownerPrincipal: 'owner:github:2'}
        )).toMatchObject({ok: false, status: 'refused', code: 'not-operator'});

        // 7. Verified local human operator (non-seat viewer) succeeds and stamps server-owned actor.
        const localOperator = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false, reason: 'Local cockpit click'}),
            FleetControlBridge,
            {local: true, viewer: '@tobiu', runsHere: () => true}
        );
        expect(localOperator.result).toMatchObject({
            ok      : true,
            status  : 'ok',
            changed : true,
            revision: 1
        });
        expect(localOperator.result.lanes.chat.updatedBy).toBe('local:@tobiu');

        // 8. Stale expectedRevision CAS conflict is refused cleanly over the wire.
        const staleCas = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'embedding', enabled: false, expectedRevision: 0}),
            FleetControlBridge,
            {local: true, viewer: '@tobiu', runsHere: () => true}
        );
        expect(staleCas.result).toMatchObject({
            ok             : false,
            status         : 'conflict',
            code           : 'revision-conflict',
            currentRevision: 1
        });
    });
});
