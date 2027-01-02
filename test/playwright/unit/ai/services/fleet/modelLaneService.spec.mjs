import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'FleetModelLaneServiceTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect}  from '@playwright/test';
import {spawn}         from 'node:child_process';
import crypto          from 'node:crypto';
import fs              from 'node:fs';
import {mkdtemp, rm}   from 'node:fs/promises';
import http            from 'node:http';
import net             from 'node:net';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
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
import FleetControlBridge         from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import {generateLocalBearerToken} from '../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';
import {
    createModelLaneService,
    FORGED_MODEL_LANE_PROVENANCE_KEYS,
    wireModelLaneService
} from '../../../../../../ai/services/fleet/modelLaneService.mjs';

const
    BRAIN_ROOT  = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
    CHAT_MODEL  = 'google/gemma-4-26b-a4b',
    EMBED_MODEL = 'text-embedding-qwen3-embedding-8b',
    CHAT_BYTES  = 15641352350,
    EMBED_BYTES = 4680000000;

test.describe('Fleet wire model-lane verbs — live lms ps read, atomic record writes, and admission', () => {
    let tmpDir, recordPath, priorModelLaneService, priorRegistry;

    test.beforeEach(async () => {
        tmpDir                = await mkdtemp(path.join(os.tmpdir(), 'neo-fleet-model-lane-'));
        recordPath            = path.join(tmpDir, 'lms-model-lanes.json');
        priorModelLaneService = FleetControlBridge.modelLaneService;
        priorRegistry         = FleetControlBridge.registry;
    });

    test.afterEach(async () => {
        FleetControlBridge.modelLaneService = priorModelLaneService;
        FleetControlBridge.registry         = priorRegistry;
        await rm(tmpDir, {recursive: true, force: true});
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

    test('AC-4: reports not-applicable when unwired or when laneRecordPath is empty (cloud/Ollama host)', async () => {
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
            reason    : 'not-applicable',
            lanes     : {
                embedding: {status: null, queued: null, lastUsedTime: null},
                chat     : {status: null, queued: null, lastUsedTime: null}
            }
        });

        const unwiredWrite = await dispatchFleetS1Request(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false}),
            FleetControlBridge,
            {ownerPrincipal: 'owner:github:1'}
        );

        expect(unwiredWrite.ok).toBe(true);
        expect(unwiredWrite.result).toMatchObject({ok: false, status: 'refused', code: 'not-applicable'});

        // Service with empty laneRecordPath reports not-applicable without touching the filesystem or lms CLI.
        let   lmsProbes = 0;
        const service   = createModelLaneService({
            laneRecordPath   : '',
            fetchLoadedModels: async () => { lmsProbes++; return []; }
        });

        expect(await service.getModelLaneState()).toMatchObject({
            applicable: false,
            reason    : 'not-applicable',
            lanes     : {
                embedding: {status: null, queued: null, lastUsedTime: null},
                chat     : {status: null, queued: null, lastUsedTime: null}
            }
        });
        expect(await service.setModelLaneState(
            {lane: 'chat', enabled: false},
            {ownerPrincipal: 'owner:github:1'}
        )).toMatchObject({ok: false, status: 'refused', code: 'not-applicable'});
        expect(lmsProbes).toBe(0);
    });

    test('AC-3 & AC-4: queries live lms ps --json via execFileFn, avoids false loadedAgainstDecision right after clicking off, flags it past settle window, degrades when lms is down, and preserves last valid state on corrupt record', async () => {
        let
            tick     = Date.UTC(2026, 11, 18, 14, 15, 0),
            lmsDown  = false,
            liveRows = [
                {identifier: EMBED_MODEL, contextLength: 32768,  parallel: 1, sizeBytes: EMBED_BYTES},
                {identifier: CHAT_MODEL,  contextLength: 131072, parallel: 1, sizeBytes: CHAT_BYTES}
            ];
        const
            execCalls     = [],
            triggerEvents = [],
            execFileFn    = (cmd, args, opts, cb) => {
                execCalls.push({cmd, args});
                if (lmsDown) return cb(new Error('lms daemon unavailable'));
                cb(null, JSON.stringify(liveRows), '');
            };

        wireModelLaneService({
            bridge               : FleetControlBridge,
            laneRecordPath       : recordPath,
            configuredModels     : {embedding: EMBED_MODEL, chat: CHAT_MODEL},
            host                 : 'http://127.0.0.1:1234',
            execFileFn,
            unloadSettleWindowMs : 30_000,
            now                  : () => tick,
            listRegisteredSeatIds: () => ['neo-opus-ada', 'neo-gemini-maryam'],
            onDecisionChanged    : event => { triggerEvents.push(event); }
        });

        // 1. Missing decision file -> both lanes on, live lms ps queried fresh.
        const initial = await dispatchFleetRequest(createFleetWireRequest('getModelLaneState'), FleetControlBridge);
        expect(initial.ok).toBe(true);
        expect(execCalls).toEqual([{cmd: 'lms', args: ['ps', '--json']}]);
        expect(initial.result.applicable).toBe(true);
        expect(initial.result.lmsReachable).toBe(true);
        expect(initial.result.observedAt).toBe('2026-12-18T14:15:00.000Z');
        expect(initial.result.lanes.embedding).toMatchObject({
            enabled              : true,
            since                : null,
            by                   : null,
            model                : EMBED_MODEL,
            loaded               : true,
            memoryBytes          : EMBED_BYTES,
            pendingUnload        : false,
            loadedAgainstDecision: false
        });
        expect(initial.result.lanes.chat).toMatchObject({
            enabled              : true,
            model                : CHAT_MODEL,
            loaded               : true,
            memoryBytes          : CHAT_BYTES,
            pendingUnload        : false,
            loadedAgainstDecision: false
        });

        // 2. Immediately after clicking "off", model is still unloading -> pendingUnload=true, loadedAgainstDecision=false!
        tick += 5_000;
        const setOff = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false, reason: 'Open House render', confirmed: true}),
            FleetControlBridge,
            {ownerPrincipal: 'owner:github:99'}
        );

        expect(setOff.ok).toBe(true);
        expect(setOff.result).toMatchObject({ok: true, status: 'ok', changed: true, lane: 'chat', enabled: false});
        expect(setOff.result.lanes.chat).toMatchObject({
            enabled              : false,
            since                : '2026-12-18T14:15:05.000Z',
            by                   : 'owner:github:99',
            reason               : 'Open House render',
            loaded               : true,
            memoryBytes          : CHAT_BYTES,
            pendingUnload        : true,
            loadedAgainstDecision: false
        });
        expect(triggerEvents).toEqual([{
            lane   : 'chat',
            enabled: false,
            by     : 'owner:github:99',
            since  : '2026-12-18T14:15:05.000Z'
        }]);

        // 3. Clicking "off" a second time is idempotent and does NOT move `since` or fire onDecisionChanged again.
        tick += 10_000;
        const repeatOff = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false, reason: 'Duplicate click'}),
            FleetControlBridge,
            {ownerPrincipal: 'owner:github:99'}
        );
        expect(repeatOff.result.changed).toBe(false);
        expect(repeatOff.result.lanes.chat.since).toBe('2026-12-18T14:15:05.000Z');
        expect(triggerEvents).toHaveLength(1);

        // 4. Past the settle window, if chat is STILL loaded (JIT reload or host-edge down), loadedAgainstDecision flips true.
        tick += 35_000;
        const stillLoaded = await dispatchFleetRequest(createFleetWireRequest('getModelLaneState'), FleetControlBridge);
        expect(stillLoaded.result.lanes.chat).toMatchObject({
            enabled              : false,
            loaded               : true,
            pendingUnload        : false,
            loadedAgainstDecision: true
        });

        // 5. Once LM Studio unloads chat, live query reflects loaded=false, memoryBytes=0 immediately.
        liveRows = [{identifier: EMBED_MODEL, contextLength: 32768, parallel: 1, sizeBytes: EMBED_BYTES}];
        tick    += 5_000;
        const unloaded = await dispatchFleetRequest(createFleetWireRequest('getModelLaneState'), FleetControlBridge);
        expect(unloaded.result.lanes.chat).toMatchObject({
            enabled              : false,
            loaded               : false,
            memoryBytes          : 0,
            pendingUnload        : false,
            loadedAgainstDecision: false
        });

        // 6. When LM Studio is unreachable, read degrades honestly (never stale cached residency).
        lmsDown = true;
        const downRead = await dispatchFleetRequest(createFleetWireRequest('getModelLaneState'), FleetControlBridge);
        expect(downRead.result.lmsReachable).toBe(false);
        expect(downRead.result.lmsError).toContain('lms daemon unavailable');
        expect(downRead.result.observedAt).toBeNull();
        expect(downRead.result.lanes.chat).toMatchObject({
            enabled              : false,
            loaded               : null,
            memoryBytes          : null,
            loadedAgainstDecision: false
        });

        // 7. Corrupt decision record keeps last valid state (`chat: off`) and surfaces brokenRecord.
        lmsDown = false;
        fs.writeFileSync(recordPath, '{broken', 'utf8');
        const brokenRead = await dispatchFleetRequest(createFleetWireRequest('getModelLaneState'), FleetControlBridge);
        expect(brokenRead.result.brokenRecord).toBe(true);
        expect(brokenRead.result.recordHealth.status).toBe('broken');
        expect(brokenRead.result.recordError).toContain('invalid JSON');
        expect(brokenRead.result.lanes.chat.enabled).toBe(false);
        expect(brokenRead.result.lanes.embedding.enabled).toBe(true);
    });

    test('AC-5: admission check refuses seats, seat tokens, unstamped callers, non-operators, and forged provenance keys', async () => {
        wireModelLaneService({
            bridge               : FleetControlBridge,
            laneRecordPath       : recordPath,
            fetchLoadedModels    : async () => [],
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

        // 2. Direct dispatch with null admission is refused.
        const directUnstamped = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false}),
            FleetControlBridge,
            null
        );
        expect(directUnstamped.result).toMatchObject({ok: false, status: 'refused', code: 'no-principal'});

        // 3. Seat token credential is refused.
        const seatToken = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false}),
            FleetControlBridge,
            {ownerPrincipal: 'owner:github:99', source: 'seat-token'}
        );
        expect(seatToken.result).toMatchObject({ok: false, status: 'refused', code: 'seat-credential-refused'});

        // 4. Local transport bound to a registered seat identity is refused.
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
            laneRecordPath   : recordPath,
            fetchLoadedModels: async () => [],
            isOperator       : actor => actor === 'owner:github:1'
        });
        expect(await restrictedService.setModelLaneState(
            {lane: 'chat', enabled: false},
            {ownerPrincipal: 'owner:github:2'}
        )).toMatchObject({ok: false, status: 'refused', code: 'not-operator'});

        // 7. Verified local non-seat viewer requires confirmed:true before mutating, then succeeds and stamps server-owned actor.
        for (const badConfirmed of ['yes', 1, null]) {
            const rejected = await dispatchFleetRequest(
                createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false, confirmed: badConfirmed}),
                FleetControlBridge,
                {local: true, viewer: '@tobiu', runsHere: () => true}
            );
            expect(rejected.result).toMatchObject({ok: false, status: 'rejected', code: 'invalid-confirmed'});
        }

        const unconfirmed = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false, reason: 'Local cockpit click'}),
            FleetControlBridge,
            {local: true, viewer: '@tobiu', runsHere: () => true}
        );
        expect(unconfirmed.result).toMatchObject({
            ok                  : false,
            requiresConfirmation: true,
            status              : 'confirmation-required',
            reason              : 'confirmation-required',
            lane                : 'chat',
            enabled             : false
        });
        expect(Object.keys(unconfirmed.result.asked).sort()).toEqual([
            'agentTitle', 'command', 'details', 'hasHiddenCharacters', 'hiddenCodePoints', 'kind', 'paths', 'summary'
        ]);
        expect(unconfirmed.result.asked).toMatchObject({
            agentTitle         : null,
            command            : null,
            hasHiddenCharacters: false,
            hiddenCodePoints   : [],
            kind               : 'model_lane',
            paths              : []
        });
        expect(unconfirmed.result.asked.summary).toMatch(
            /^Chat model(?: \([^)]+\))?: On -> Off — When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again\.$/
        );
        expect(unconfirmed.result.asked.summary).not.toContain('Local cockpit click');
        expect(unconfirmed.result.asked.details).toBe([
            unconfirmed.result.asked.summary.split(' — ')[0],
            'When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.',
            '',
            'Reason:',
            'Local cockpit click'
        ].join('\n'));
        expect(fs.existsSync(recordPath)).toBe(false);

        const localOperator = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false, reason: 'Local cockpit click', confirmed: true}),
            FleetControlBridge,
            {local: true, viewer: '@tobiu', runsHere: () => true}
        );
        expect(localOperator.result).toMatchObject({ok: true, status: 'ok', changed: true});
        expect(localOperator.result.lanes.chat.by).toBe('local:@tobiu');
        expect(fs.existsSync(recordPath)).toBe(true);

        // 8. A repeat that changes nothing answers as today even without confirmed.
        const repeatUnconfirmed = await dispatchFleetRequest(
            createFleetWireRequest('setModelLaneState', {lane: 'chat', enabled: false}),
            FleetControlBridge,
            {local: true, viewer: '@tobiu', runsHere: () => true}
        );
        expect(repeatUnconfirmed.result).toMatchObject({ok: true, status: 'ok', changed: false, lane: 'chat', enabled: false});
    });

    test('AC-1 & AC-2 (#3138): preserves live lms ps status/queued/lastUsedTime for hung vs idle models, clears on unloaded/unreachable, and aggregates multi-row matches defensively', async () => {
        let
            lmsDown  = false,
            liveRows = [
                {
                    identifier   : EMBED_MODEL,
                    sizeBytes    : EMBED_BYTES,
                    contextLength: 32768,
                    status       : 'idle',
                    queued       : 0,
                    parallel     : 1,
                    lastUsedTime : 1798881108294
                },
                {
                    identifier   : CHAT_MODEL,
                    sizeBytes    : CHAT_BYTES,
                    contextLength: 131072,
                    status       : 'processingPrompt',
                    queued       : 1,
                    parallel     : 1,
                    lastUsedTime : null
                }
            ];

        const service = createModelLaneService({
            laneRecordPath  : recordPath,
            configuredModels: {embedding: EMBED_MODEL, chat: CHAT_MODEL},
            execFileFn      : (cmd, args, opts, cb) => {
                if (lmsDown) return cb(new Error('lms daemon unavailable'));
                cb(null, JSON.stringify(liveRows), '');
            }
        });

        // 1. Real lms ps --json path: hung chat model + healthy idle embedding model.
        const liveState = await service.getModelLaneState();
        expect(liveState.lanes.chat).toMatchObject({
            loaded      : true,
            status      : 'processingPrompt',
            queued      : 1,
            lastUsedTime: null
        });
        expect(liveState.lanes.embedding).toMatchObject({
            loaded      : true,
            status      : 'idle',
            queued      : 0,
            lastUsedTime: 1798881108294
        });

        // 2. Unloaded lane returns null for status, queued, and lastUsedTime.
        liveRows = [liveRows[0]];
        const chatUnloaded = await service.getModelLaneState();
        expect(chatUnloaded.lanes.chat).toMatchObject({
            loaded      : false,
            memoryBytes : 0,
            status      : null,
            queued      : null,
            lastUsedTime: null
        });

        // 3. Unreachable lms returns null for all three fields on every lane.
        lmsDown = true;
        const downState = await service.getModelLaneState();
        expect(downState.lanes.chat).toMatchObject({loaded: null, status: null, queued: null, lastUsedTime: null});
        expect(downState.lanes.embedding).toMatchObject({loaded: null, status: null, queued: null, lastUsedTime: null});

        // 4. Multi-row aggregation prefers non-'idle' status, sums finite non-negative integer queued,
        // takes latest finite non-negative lastUsedTime, and ignores invalid values.
        const multiRowService = createModelLaneService({
            laneRecordPath   : recordPath,
            configuredModels : {embedding: EMBED_MODEL, chat: CHAT_MODEL},
            fetchLoadedModels: async () => [
                {id: `${CHAT_MODEL}:1`,  sizeBytes: 1000, status: '  idle  ',           queued: 0,    lastUsedTime: 1000},
                {id: `${CHAT_MODEL}:2`,  sizeBytes: 2000, status: ' processingPrompt ', queued: 2,    lastUsedTime: 2500},
                {id: `${CHAT_MODEL}:3`,  sizeBytes: 3000, status: '   ',                queued: -1,   lastUsedTime: null},
                {id: `${CHAT_MODEL}:4`,  sizeBytes: 4000, status: 42,                   queued: 1.5,  lastUsedTime: -5},
                {id: `${CHAT_MODEL}:5`,  sizeBytes: 5000, status: null,                 queued: NaN,  lastUsedTime: Infinity},
                {id: `${EMBED_MODEL}:1`, sizeBytes: 1000, status: '  idle  ',           queued: -2,   lastUsedTime: null},
                {id: `${EMBED_MODEL}:2`, sizeBytes: 2000, status: 'idle',               queued: '3',  lastUsedTime: NaN}
            ]
        });

        const aggregated = await multiRowService.getModelLaneState();
        expect(aggregated.lanes.chat).toMatchObject({
            loaded      : true,
            status      : 'processingPrompt',
            queued      : 2,
            lastUsedTime: 2500
        });
        expect(aggregated.lanes.embedding).toMatchObject({
            loaded      : true,
            status      : 'idle',
            queued      : null,
            lastUsedTime: null
        });

        // 5. Rows with zero valid status/queued/lastUsedTime fields yield null (while epoch 0 is valid).
        const boundaryService = createModelLaneService({
            laneRecordPath   : recordPath,
            configuredModels : {embedding: EMBED_MODEL, chat: CHAT_MODEL},
            fetchLoadedModels: async () => [
                {id: CHAT_MODEL,  status: '   ', queued: 'invalid', lastUsedTime: 0},
                {id: EMBED_MODEL, status: null,  queued: 0,         lastUsedTime: '1798881108294'}
            ]
        });
        const boundary = await boundaryService.getModelLaneState();
        expect(boundary.lanes.chat).toMatchObject({loaded: true, status: null, queued: null, lastUsedTime: 0});
        expect(boundary.lanes.embedding).toMatchObject({loaded: true, status: null, queued: 0, lastUsedTime: null});
    });

    test('AC-3 (#3138): confirmation prompts name configured model, On/Off transition, plain-English agent impact, and place caller reason below our header without redaction', async () => {
        const
            admission = {ownerPrincipal: 'owner:github:1'},
            service   = createModelLaneService({
                laneRecordPath   : recordPath,
                configuredModels : {embedding: EMBED_MODEL, chat: CHAT_MODEL},
                fetchLoadedModels: async () => []
            });

        // 1. Chat On -> Off without reason.
        const chatOffNoReason = await service.setModelLaneState({lane: 'chat', enabled: false}, admission);
        expect(chatOffNoReason).toMatchObject({
            ok                  : false,
            requiresConfirmation: true,
            status              : 'confirmation-required',
            lane                : 'chat',
            enabled             : false
        });
        expect(chatOffNoReason.asked).toEqual({
            agentTitle: null,
            command   : null,
            details   : [
                `Chat model (${CHAT_MODEL}): On -> Off`,
                'When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.'
            ].join('\n'),
            hasHiddenCharacters: false,
            hiddenCodePoints   : [],
            kind               : 'model_lane',
            paths              : [],
            summary            : `Chat model (${CHAT_MODEL}): On -> Off — When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.`
        });
        expect(Object.isFrozen(chatOffNoReason.asked)).toBe(true);
        expect(Object.isFrozen(chatOffNoReason.asked.paths)).toBe(true);
        expect(Object.isFrozen(chatOffNoReason.asked.hiddenCodePoints)).toBe(true);

        // 2. Chat On -> Off with plain-prose reason containing redaction keywords ("digest for") must stay verbatim without redaction.
        const chatOffPlainProse = await service.setModelLaneState(
            {lane: 'chat', enabled: false, reason: 'Pause digest for render'},
            admission
        );
        expect(chatOffPlainProse.asked).toEqual({
            agentTitle: null,
            command   : null,
            details   : [
                `Chat model (${CHAT_MODEL}): On -> Off`,
                'When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.',
                '',
                'Reason:',
                'Pause digest for render'
            ].join('\n'),
            hasHiddenCharacters: false,
            hiddenCodePoints   : [],
            kind               : 'model_lane',
            paths              : [],
            summary            : `Chat model (${CHAT_MODEL}): On -> Off — When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.`
        });
        expect(chatOffPlainProse.asked.summary).not.toContain('Pause digest');

        // 2b. Chat On -> Off with reason carrying unredacted prose words + hidden bidi character.
        const chatOffWithReason = await service.setModelLaneState(
            {lane: 'chat', enabled: false, reason: 'Pause digest\u202Efor render'},
            admission
        );
        expect(chatOffWithReason.asked).toEqual({
            agentTitle: null,
            command   : null,
            details   : [
                `Chat model (${CHAT_MODEL}): On -> Off`,
                'When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.',
                '',
                'Reason:',
                'Pause digest[U+202E]for render'
            ].join('\n'),
            hasHiddenCharacters: true,
            hiddenCodePoints   : ['U+202E'],
            kind               : 'model_lane',
            paths              : [],
            summary            : `Chat model (${CHAT_MODEL}): On -> Off — When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.`
        });
        expect(chatOffWithReason.asked.summary).not.toContain('Pause digest');

        // 3. Flip chat off, then check Chat Off -> On prompt.
        expect((await service.setModelLaneState({lane: 'chat', enabled: false, confirmed: true}, admission)).ok).toBe(true);
        const chatOn = await service.setModelLaneState({lane: 'chat', enabled: true, reason: 'Render complete'}, admission);
        expect(chatOn.asked).toEqual({
            agentTitle: null,
            command   : null,
            details   : [
                `Chat model (${CHAT_MODEL}): Off -> On`,
                'When on: LM Studio can load this chat model again for Knowledge Base answers and session summaries configured to use it.',
                '',
                'Reason:',
                'Render complete'
            ].join('\n'),
            hasHiddenCharacters: false,
            hiddenCodePoints   : [],
            kind               : 'model_lane',
            paths              : [],
            summary            : `Chat model (${CHAT_MODEL}): Off -> On — When on: LM Studio can load this chat model again for Knowledge Base answers and session summaries configured to use it.`
        });
        expect(chatOn.asked.summary).not.toContain('Render complete');

        // 4. Embedding On -> Off and Off -> On prompts.
        const embedOff = await service.setModelLaneState({lane: 'embedding', enabled: false}, admission);
        expect(embedOff.asked).toEqual({
            agentTitle: null,
            command   : null,
            details   : [
                `Embedding model (${EMBED_MODEL}): On -> Off`,
                'When off: semantic memory search using this LM Studio model waits until it is on again.'
            ].join('\n'),
            hasHiddenCharacters: false,
            hiddenCodePoints   : [],
            kind               : 'model_lane',
            paths              : [],
            summary            : `Embedding model (${EMBED_MODEL}): On -> Off — When off: semantic memory search using this LM Studio model waits until it is on again.`
        });

        expect((await service.setModelLaneState({lane: 'embedding', enabled: false, confirmed: true}, admission)).ok).toBe(true);
        const embedOn = await service.setModelLaneState({lane: 'embedding', enabled: true, reason: 'Back to normal'}, admission);
        expect(embedOn.asked).toEqual({
            agentTitle: null,
            command   : null,
            details   : [
                `Embedding model (${EMBED_MODEL}): Off -> On`,
                'When on: LM Studio can load this embedding model again for semantic memory search configured to use it.',
                '',
                'Reason:',
                'Back to normal'
            ].join('\n'),
            hasHiddenCharacters: false,
            hiddenCodePoints   : [],
            kind               : 'model_lane',
            paths              : [],
            summary            : `Embedding model (${EMBED_MODEL}): Off -> On — When on: LM Studio can load this embedding model again for semantic memory search configured to use it.`
        });
        expect(embedOn.asked.summary).not.toContain('Back to normal');

        // 5. Unset configured models omit parenthesized model id cleanly.
        const unsetModelService = createModelLaneService({
            laneRecordPath   : path.join(tmpDir, 'unset-lanes.json'),
            configuredModels : {embedding: null, chat: ''},
            fetchLoadedModels: async () => []
        });

        const unsetChatOff = await unsetModelService.setModelLaneState({lane: 'chat', enabled: false}, admission);
        expect(unsetChatOff.asked.summary).toBe(
            'Chat model: On -> Off — When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.'
        );
        expect(unsetChatOff.asked.details).toBe([
            'Chat model: On -> Off',
            'When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.'
        ].join('\n'));

        const unsetEmbedOff = await unsetModelService.setModelLaneState({lane: 'embedding', enabled: false}, admission);
        expect(unsetEmbedOff.asked.summary).toBe(
            'Embedding model: On -> Off — When off: semantic memory search using this LM Studio model waits until it is on again.'
        );
        expect(unsetEmbedOff.asked.details).toBe([
            'Embedding model: On -> Off',
            'When off: semantic memory search using this LM Studio model waits until it is on again.'
        ].join('\n'));
    });
});

/**
 * @summary Real-wiring integration test for `ai/services/fleet/devFleetServer.mjs`: boots the real
 * Fleet server child process with `NEO_ORCHESTRATOR_LMS_LANE_RECORD_PATH` and a fake `lms` binary
 * on `PATH`, then exercises `getModelLaneState` and `setModelLaneState` over live HTTP `/fleet`.
 */
test.describe('devFleetServer real wiring — model-lane verbs over live HTTP /fleet', () => {
    test.setTimeout(120_000);

    function allocatePort() {
        return new Promise((resolve, reject) => {
            const server = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
                const {port} = server.address();
                server.close(() => resolve(port));
            });
        });
    }

    async function startStubPlane(bearer, viewer) {
        let   sessions = 0;
        const server   = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                const token      = (req.headers.authorization ?? '').replace(/^Bearer /, '');
                const rpc        = body ? JSON.parse(body) : null;
                const {pathname} = new URL(req.url, 'http://plane');

                if (token !== bearer) return res.writeHead(401).end();
                if (pathname === '/fleet/events') {
                    res.writeHead(200, {'content-type': 'text/event-stream'});
                    return res.write(`event: state\ndata: ${JSON.stringify({armedForViewer: true})}\n\n`);
                }
                if (req.method !== 'POST') return res.writeHead(req.method === 'DELETE' ? 200 : 405).end();
                if (rpc?.id === undefined) return res.writeHead(202).end();

                const headers = {'content-type': 'application/json'};
                const result  = rpc.method === 'initialize'
                    ? {protocolVersion: rpc.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'neo-memory-core', version: '0.0.0'}}
                    : rpc.method === 'tools/call'
                        ? {content: [{type: 'text', text: rpc.params.name === 'list_permissions' ? JSON.stringify({identity: viewer}) : '{}'}]}
                        : {};

                if (rpc.method === 'initialize') headers['mcp-session-id'] = `session-${++sessions}`;
                res.writeHead(200, headers).end(JSON.stringify({jsonrpc: '2.0', id: rpc.id, result}));
            });
        });

        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        return {
            base : `http://127.0.0.1:${server.address().port}`,
            close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })
        };
    }

    function stopChild(child) {
        return !child || child.exitCode !== null || child.signalCode !== null
            ? Promise.resolve()
            : new Promise(resolve => { child.once('exit', () => resolve()); child.kill('SIGKILL'); });
    }

    test('real devFleetServer wires getModelLaneState and setModelLaneState to AiConfig.orchestrator.lms.laneRecordPath and live lms ps', async () => {
        const
            root           = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'neo-dev-fleet-model-lane-'))),
            binDir         = path.join(root, 'bin'),
            laneRecordPath = path.join(root, 'host-edge', 'lms-model-lanes.json'),
            viewer         = '@tobiu-model-lane-test',
            planeBearer    = 'ghp_model_lane_wire_fixture',
            fleetBearer    = generateLocalBearerToken(),
            keys           = crypto.generateKeyPairSync('ed25519'),
            plane          = await startStubPlane(planeBearer, viewer),
            fleetPort      = await allocatePort(),
            nlPort         = await allocatePort();

        let   bridge = null;
        let   fleet  = null;
        const output = [];

        try {
            fs.mkdirSync(binDir, {recursive: true});
            const fakeLmsPath = path.join(binDir, 'lms');
            const fakeRows    = JSON.stringify([
                {
                    identifier   : EMBED_MODEL,
                    contextLength: 32768,
                    parallel     : 1,
                    sizeBytes    : EMBED_BYTES,
                    status       : 'idle',
                    queued       : 0,
                    lastUsedTime : 1798881108294
                },
                {
                    identifier   : CHAT_MODEL,
                    contextLength: 131072,
                    parallel     : 1,
                    sizeBytes    : CHAT_BYTES,
                    status       : 'processingPrompt',
                    queued       : 1,
                    lastUsedTime : null
                }
            ]);

            fs.writeFileSync(fakeLmsPath, `#!/bin/sh\nif [ "$1" = "ps" ] && [ "$2" = "--json" ]; then\n  printf '%s\\n' '${fakeRows}'\n  exit 0\nfi\nexit 1\n`, {mode: 0o755});

            bridge = spawn(process.execPath, [path.join(BRAIN_ROOT, 'ai/mcp/server/neural-link/run-bridge.mjs')], {
                cwd  : BRAIN_ROOT,
                stdio: ['ignore', 'ignore', 'ignore'],
                env  : {
                    PATH                       : process.env.PATH,
                    HOME                       : process.env.HOME,
                    UNIT_TEST_MODE             : '1',
                    NEO_NL_PORT                : String(nlPort),
                    NEO_FLEET_BRIDGE_PUBLIC_KEY: keys.publicKey.export({type: 'spki', format: 'pem'})
                }
            });

            fleet = spawn(process.execPath, [path.join(BRAIN_ROOT, 'ai/services/fleet/devFleetServer.mjs')], {
                cwd  : BRAIN_ROOT,
                stdio: ['ignore', 'pipe', 'pipe'],
                env  : {
                    PATH                                 : `${binDir}:${process.env.PATH}`,
                    HOME                                 : process.env.HOME,
                    TMPDIR                               : os.tmpdir(),
                    LANG                                 : 'C.UTF-8',
                    UNIT_TEST_MODE                       : '1',
                    NEO_AI_DEPLOYMENT_MODE               : 'local',
                    NEO_PLANE_DATA_ROOT                  : path.join(root, 'plane'),
                    NEO_AI_DB_PATH                       : path.join(root, 'sqlite', 'memory-core-graph.sqlite'),
                    NEO_MEMORY_DB_PATH_TEST              : path.join(root, 'sqlite', 'memory-core-graph.sqlite'),
                    NEO_AI_ORCHESTRATOR_DIR              : path.join(root, 'orchestrator'),
                    NEO_BACKUP_PATH                      : path.join(root, 'backups'),
                    NEO_CHROMA_DATA_DIR_TEST             : path.join(root, 'chroma'),
                    NEO_REM_RUN_STATE_DIR                : path.join(root, 'rem-runs'),
                    NEO_FLEET_DATA_DIR                   : path.join(root, 'fleet'),
                    NEO_FLEET_AGENTS_ROOT                : path.join(root, 'fleet', 'agents'),
                    NEO_FLEET_PORT                       : String(fleetPort),
                    NEO_FLEET_BEARER                     : fleetBearer,
                    NEO_FLEET_SIGNING_KEY                : keys.privateKey.export({type: 'pkcs8', format: 'pem'}),
                    NEO_FLEET_PLANE_BASE                 : plane.base,
                    NEO_FLEET_PLANE_BEARER               : planeBearer,
                    NEO_AGENT_IDENTITY                   : viewer,
                    NEO_NL_PORT                          : String(nlPort),
                    NEO_OPENAI_COMPATIBLE_MODEL          : CHAT_MODEL,
                    NEO_OPENAI_COMPATIBLE_EMBEDDING_MODEL: EMBED_MODEL,
                    NEO_ORCHESTRATOR_LMS_LANE_RECORD_PATH: laneRecordPath
                }
            });

            fleet.stdout.on('data', chunk => output.push(String(chunk)));
            fleet.stderr.on('data', chunk => output.push(String(chunk)));

            await expect.poll(() => output.join(''), {timeout: 60_000, message: () => output.join('').slice(-3000)})
                .toContain('[fleet] authenticated app<->fleet transport listening');

            const fleetUrl = `http://127.0.0.1:${fleetPort}/fleet`;
            const postWire = async (method, params) => {
                const res = await fetch(fleetUrl, {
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

            // Real HTTP read queries the fake `lms ps --json` live and reads the configured leaf.
            const readRes = await postWire('getModelLaneState');
            expect(readRes.ok).toBe(true);
            expect(readRes.result.applicable).toBe(true);
            expect(readRes.result.lmsReachable).toBe(true);
            expect(readRes.result.lanes.chat).toMatchObject({
                enabled     : true,
                model       : CHAT_MODEL,
                loaded      : true,
                memoryBytes : CHAT_BYTES,
                status      : 'processingPrompt',
                queued      : 1,
                lastUsedTime: null
            });
            expect(readRes.result.lanes.embedding).toMatchObject({
                enabled     : true,
                model       : EMBED_MODEL,
                loaded      : true,
                memoryBytes : EMBED_BYTES,
                status      : 'idle',
                queued      : 0,
                lastUsedTime: 1798881108294
            });

            // Real HTTP write without confirmed returns confirmation-required with 8-key asked and writes nothing.
            const confirmRes = await postWire('setModelLaneState', {
                lane   : 'chat',
                enabled: false,
                reason : 'Real devFleetServer HTTP switch'
            });
            expect(confirmRes.ok).toBe(true);
            expect(confirmRes.result).toMatchObject({
                ok                  : false,
                requiresConfirmation: true,
                status              : 'confirmation-required',
                reason              : 'confirmation-required',
                lane                : 'chat',
                enabled             : false
            });
            expect(Object.keys(confirmRes.result.asked).sort()).toEqual([
                'agentTitle', 'command', 'details', 'hasHiddenCharacters', 'hiddenCodePoints', 'kind', 'paths', 'summary'
            ]);
            expect(confirmRes.result.asked.summary).toBe(
                `Chat model (${CHAT_MODEL}): On -> Off — When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.`
            );
            expect(confirmRes.result.asked.summary).not.toContain('Real devFleetServer HTTP switch');
            expect(confirmRes.result.asked.details).toBe([
                `Chat model (${CHAT_MODEL}): On -> Off`,
                'When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.',
                '',
                'Reason:',
                'Real devFleetServer HTTP switch'
            ].join('\n'));
            expect(fs.existsSync(laneRecordPath)).toBe(false);

            // Real HTTP write with confirmed: true persists the single JSON record to NEO_ORCHESTRATOR_LMS_LANE_RECORD_PATH.
            const writeRes = await postWire('setModelLaneState', {
                lane     : 'chat',
                enabled  : false,
                reason   : 'Real devFleetServer HTTP switch',
                confirmed: true
            });
            expect(writeRes.ok).toBe(true);
            expect(writeRes.result).toMatchObject({ok: true, changed: true, lane: 'chat', enabled: false});
            expect(writeRes.result.lanes.chat).toMatchObject({
                enabled              : false,
                by                   : `local:${viewer}`,
                reason               : 'Real devFleetServer HTTP switch',
                pendingUnload        : true,
                loadedAgainstDecision: false
            });

            const persisted = JSON.parse(fs.readFileSync(laneRecordPath, 'utf8'));
            expect(persisted.chat).toMatchObject({
                enabled: false,
                by     : `local:${viewer}`,
                reason : 'Real devFleetServer HTTP switch'
            });
            expect(persisted.embedding.enabled).toBe(true);
        } finally {
            await Promise.allSettled([stopChild(fleet), stopChild(bridge), plane.close()]);
            fs.rmSync(root, {recursive: true, force: true});
        }
    });
});
