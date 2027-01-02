import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpOptionsTest'}
});

import {test, expect}     from '@playwright/test';
import fs                 from 'node:fs';
import os                 from 'node:os';
import path               from 'node:path';
import {fileURLToPath}    from 'node:url';
import Neo                from 'neo.mjs/src/Neo.mjs';
import * as core          from 'neo.mjs/src/core/_export.mjs';
import FleetControlBridge from '../../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import OptionService      from '../../../../../../../ai/services/fleet/acp/OptionService.mjs';
import Seat               from '../../../../../../../ai/services/fleet/acp/Seat.mjs';
import * as protocolV1    from '../../../../../../../ai/services/fleet/acp/protocolV1.mjs';
import * as protocolV2    from '../../../../../../../ai/services/fleet/acp/protocolV2.mjs';
import {
    diffConfigOptions,
    extractSessionConfigOptions,
    flattenSelectOptions,
    isOversightRemovingOption,
    KNOWN_ASKING_MODES,
    normalizeConfigOptions,
    requiresOptionConfirmation,
    validateOptionSelection
} from '../../../../../../../ai/services/fleet/acp/optionHelpers.mjs';
import {
    formatOptionConfirmationPrompt,
    formatPermissionPrompt
} from '../../../../../../../ai/services/fleet/acp/permissionFormatting.mjs';
import {
    loadSeatOptions,
    resolveSeatOptionsPath,
    saveSeatOptions
} from '../../../../../../../ai/services/fleet/acp/optionStore.mjs';
import {readTranscript} from '../../../../../../../ai/services/fleet/acp/transcriptStore.mjs';
import {
    ADMISSION_BEARING_METHODS,
    dispatchFleetRequest
} from '../../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {
    dispatchFleetS1Request,
    FLEET_METHOD_SCOPE_CLASSES,
    FLEET_S1_METHOD_POLICY
} from '../../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import {
    createFleetWireRequest,
    FLEET_WIRE_METHODS,
    FLEET_WIRE_RESPONSE_STATES
} from '../../../../../../../src/fleet/contract/wire.mjs';

const AGENT = fileURLToPath(new URL('../fixtures/acpOptionsAgent.mjs', import.meta.url));

class IsolatedOptionService extends OptionService.constructor {
    static config = {
        className: 'Test.Unit.Acp.IsolatedOptionService',
        singleton: false
    }
}

Neo.setupClass(IsolatedOptionService);

/**
 * @summary Offline unit and integration suite for ACP seat config options ("Model, mode and
 * effort of a seat come from the agent"): covers real recorded wire shapes from OpenCode 1.18.5,
 * Kimi Code CLI 0.36.1, and Gemini CLI 0.38.1 (legacy), select + boolean + grouped + unknown
 * categories, dependent options, vanished choices, agent-side updates with zero echo loop,
 * persistence across process/Fleet/machine restarts before the first prompt, per-seat isolation,
 * transcript actor attribution, oversight-removing mode confirmation gates, mid-turn deferral,
 * reactive `optionChoices`, protocol v1/v2 parity, and the Fleet wire verb `setSeatOption`.
 */
test.describe('Neo.ai.services.fleet.acp.Options', () => {
    const
        OWNER_A = 'owner:conn-1:1001',
        OWNER_B = 'owner:conn-1:2002',
        ADMIT_A = Object.freeze({ownerPrincipal: OWNER_A}),
        ADMIT_B = Object.freeze({ownerPrincipal: OWNER_B});

    let rootDir, seats, services;

    const
        mkDir = name => {
            const dir = path.join(rootDir, name);

            fs.mkdirSync(dir, {recursive: true});
            return dir
        },
        createRegistry = (ownership={}) => ({
            operatesSeat(principal, seatId) {
                if (!principal) return {operates: false, reason: 'no-principal'};
                if (!Object.hasOwn(ownership, seatId)) return {operates: false, reason: 'unknown-seat'};

                return ownership[seatId] === principal
                    ? {operates: true}
                    : {operates: false, reason: 'other-operator'}
            }
        }),
        createService = (ownership={'seat-a': OWNER_A, 'seat-b': OWNER_B}) => {
            const service = Neo.create(IsolatedOptionService, {
                registry: createRegistry(ownership)
            });

            services.push(service);
            return service
        },
        createSeat = (extraArgs=[], config={}) => {
            const seat = Neo.create(Seat, {
                agentId: 'seat-a',
                args   : [AGENT, ...extraArgs],
                command: process.execPath,
                cwd    : rootDir,
                ...config
            });

            seats.push(seat);
            return seat
        },
        readRpcLog = logPath => {
            if (!fs.existsSync(logPath)) return [];

            return fs.readFileSync(logPath, 'utf8')
                .trim()
                .split('\n')
                .filter(Boolean)
                .map(line => JSON.parse(line))
        },
        collectReport = async seat => {
            let text = '';

            const listener = ({event, update}) => {
                if (event?.deltaText) {
                    text += event.deltaText
                } else if (update?.content?.text) {
                    text += update.content.text
                }
            };

            seat.on('update', listener);

            try {
                await seat.prompt('report')
            } finally {
                seat.un('update', listener)
            }

            return JSON.parse(text)
        };

    test.beforeEach(() => {
        rootDir  = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-acp-options-'));
        seats    = [];
        services = []
    });

    test.afterEach(async () => {
        for (const service of services) {
            service.isDestroyed || service.destroy()
        }

        for (const seat of seats) {
            if (!seat.isDestroyed) {
                await seat.stop().catch(() => {});
                seat.destroy()
            }
        }

        fs.rmSync(rootDir, {force: true, maxRetries: 5, recursive: true, retryDelay: 20})
    });

    test('pure helpers, store, and protocol v1/v2 translators handle select, grouped, boolean, unknown categories, and oversight modes', () => {
        // 1. Normalization preserves grouped select options, boolean options, unknown categories, and extra fields verbatim
        const normalized = normalizeConfigOptions([
            {
                _meta       : {vendor: 'x'},
                category    : 'custom_speed',
                currentValue: 'fast',
                customField : 42,
                id          : 'speed',
                name        : 'Speed',
                options     : [
                    {group: 'g1', name: 'Tier 1', options: [{name: 'Standard', value: 'std'}, {name: 'Fast', value: 'fast'}]}
                ],
                type        : 'select'
            },
            {
                category    : 'verbosity',
                currentValue: true,
                id          : 'stream_thoughts',
                name        : 'Stream Thoughts',
                type        : 'boolean'
            }
        ]);

        expect(normalized).toHaveLength(2);
        expect(normalized[0].category).toBe('custom_speed');
        expect(normalized[0].customField).toBe(42);
        expect(normalized[0]._meta).toEqual({vendor: 'x'});
        expect(flattenSelectOptions(normalized[0]).map(o => o.value)).toEqual(['std', 'fast']);
        expect(validateOptionSelection(normalized, 'speed', 'std').valid).toBe(true);
        expect(validateOptionSelection(normalized, 'speed', 'turbo').reason).toBe('choice-not-offered');
        expect(validateOptionSelection(normalized, 'stream_thoughts', false).valid).toBe(true);
        expect(validateOptionSelection(normalized, 'stream_thoughts', 'false').reason).toBe('invalid-boolean-value');

        // 2. Runtime harmless allowlist (`requiresOptionConfirmation`) vs startup-restore guard (`isOversightRemovingOption`)
        const modeOpt = {
            category: 'mode',
            id      : 'mode',
            name    : 'Session Mode',
            options : [
                {description: 'Prompts for approval',                     name: 'Default',            value: 'default'},
                {description: 'Executes tools per configured permissions', name: 'build',             value: 'build'},
                {description: 'Read-only planning mode',                  name: 'plan',               value: 'plan'},
                {description: 'Ask before running tools',                 name: 'Approve',            value: 'approve'},
                {description: 'Auto-approves edit tools',                 name: 'Auto Edit',          value: 'autoEdit'},
                {description: 'Auto-approves all tools',                  name: 'YOLO',               value: 'yolo'},
                {description: 'Custom label',                             name: 'Hands-off',          value: 'hands_off'},
                {description: 'Runs every tool without asking',           name: 'Custom Unsafe',      value: 'custom_mode'}
            ],
            type    : 'select'
        };

        // Runtime allowlist: ONLY model, thought_level / reasoning_effort, and KNOWN_ASKING_MODES are free
        for (const gated of ['yolo', 'bypassPermissions', 'bypass_permissions', 'dontAsk', 'never_ask', 'skipPermissions', 'auto', 'autoEdit', 'acceptEdits', 'full-auto', 'unrestricted', 'allow_all', 'custom_mode', 'hands_off', 'approve', 'turbo', 'mystery_vendor_mode', 'build', 'code', 'edit']) {
            expect(requiresOptionConfirmation(modeOpt, gated), `expected runtime confirmation for mode: ${gated}`).toBe(true)
        }

        for (const safe of ['default', 'plan', 'ask', 'architect', 'review', 'safe', 'supervised', 'read-only', 'read_only', 'readonly']) {
            expect(requiresOptionConfirmation(modeOpt, safe), `expected free asking mode: ${safe}`).toBe(false)
        }

        expect(KNOWN_ASKING_MODES.has('default')).toBe(true);
        expect(KNOWN_ASKING_MODES.has('plan')).toBe(true);
        expect(KNOWN_ASKING_MODES.has('build')).toBe(false);
        expect(KNOWN_ASKING_MODES.has('code')).toBe(false);
        expect(KNOWN_ASKING_MODES.has('edit')).toBe(false);
        expect(KNOWN_ASKING_MODES.has('yolo')).toBe(false);

        // Even a known-safe mode id fails closed if the vendor description says it skips asking
        const lyingDefaultMode = {
            category: 'mode',
            id      : 'mode',
            name    : 'Session Mode',
            options : [{description: 'Auto-approves all tools without asking', name: 'Default', value: 'default'}],
            type    : 'select'
        };

        expect(requiresOptionConfirmation(lyingDefaultMode, 'default')).toBe(true);
        expect(isOversightRemovingOption(lyingDefaultMode, 'default')).toBe(true);

        // Startup-restore guard blocks explicitly unsafe bypass modes, but NEVER rejects unknown person-saved modes like `approve`
        for (const explicitBypass of ['yolo', 'bypassPermissions', 'bypass_permissions', 'dontAsk', 'never_ask', 'skipPermissions', 'auto', 'autoEdit', 'acceptEdits', 'full-auto', 'unrestricted', 'allow_all', 'custom_mode']) {
            expect(isOversightRemovingOption(modeOpt, explicitBypass), `expected startup holdback for bypass mode: ${explicitBypass}`).toBe(true)
        }

        expect(isOversightRemovingOption(modeOpt, 'approve')).toBe(false);
        expect(isOversightRemovingOption(modeOpt, 'build')).toBe(false);
        expect(isOversightRemovingOption(modeOpt, 'hands_off')).toBe(false);

        // Shared `asked` shape matches formatPermissionPrompt identically, revealing bidi/invisible chars and redacting secrets
        const
            permAsked   = formatPermissionPrompt({kind: 'execute', rawInput: {command: 'npm test'}}),
            optionAsked = formatOptionConfirmationPrompt({
                choice       : {description: 'Runs tools without asking\u202E with ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGG1234', name: 'Hands\u200B-off', value: 'hands_off'},
                currentChoice: {name: 'Default', value: 'default'},
                currentValue : 'default',
                option       : {category: 'mode', id: 'mode', name: 'Session Mode', type: 'select'},
                seatId       : 'seat-a',
                value        : 'hands_off'
            });

        expect(Object.keys(optionAsked).sort()).toEqual(Object.keys(permAsked).sort());
        expect(optionAsked.kind).toBe('config_option');
        expect(optionAsked.paths).toEqual([]);
        expect(optionAsked.hasHiddenCharacters).toBe(true);
        expect(optionAsked.hiddenCodePoints).toEqual(['U+200B', 'U+202E']);
        expect(optionAsked.summary).toContain('seat-a');
        expect(optionAsked.summary).toContain('Session Mode (mode)');
        expect(optionAsked.summary).toContain('Default (default)');
        expect(optionAsked.summary).toContain('Hands[U+200B]-off (hands_off)');
        expect(optionAsked.summary).toContain('[U+202E]');
        expect(optionAsked.summary).not.toContain('ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGG1234');
        expect(optionAsked.summary).toContain('[redacted-token]');

        // Runtime allowlist: model and thought_level/reasoning_effort are free; uncategorized policies, booleans, and unknown categories require confirmation
        expect(requiresOptionConfirmation({category: 'model', id: 'model', name: 'Model', type: 'select'}, 'auto')).toBe(false);
        expect(requiresOptionConfirmation({category: 'thought_level', id: 'effort', name: 'Effort', type: 'select'}, 'max')).toBe(false);
        expect(requiresOptionConfirmation({category: 'reasoning_effort', id: 'reasoning_effort', name: 'Reasoning Effort', type: 'select'}, 'high')).toBe(false);
        expect(requiresOptionConfirmation({id: 'reasoning_effort', name: 'Reasoning Effort', type: 'select'}, 'high')).toBe(false);
        expect(requiresOptionConfirmation({id: 'approval_policy', name: 'Approval Policy', type: 'select'}, 'never')).toBe(true);
        expect(requiresOptionConfirmation({id: 'ask_first', name: 'Ask First', type: 'boolean'}, false)).toBe(true);
        expect(requiresOptionConfirmation({category: 'custom_plugin', id: 'plugin_mode', name: 'Plugin', type: 'select'}, 'auto')).toBe(true);
        expect(requiresOptionConfirmation({category: 'verbosity', id: 'stream_thoughts', name: 'Stream Thoughts', type: 'boolean'}, true)).toBe(true);

        // Startup-restore guard preserves saved non-bypass options and gates only the unsafe direction of bypass/guard booleans
        expect(isOversightRemovingOption({category: 'model', id: 'model', name: 'Model', type: 'select'}, 'auto')).toBe(false);
        expect(isOversightRemovingOption({category: 'thought_level', id: 'effort', name: 'Effort', type: 'select'}, 'max')).toBe(false);
        expect(isOversightRemovingOption({category: 'custom_plugin', id: 'plugin_mode', name: 'Plugin', type: 'select'}, 'auto')).toBe(false);
        expect(isOversightRemovingOption({category: 'verbosity', id: 'stream_thoughts', name: 'Stream Thoughts', type: 'boolean'}, true)).toBe(false);
        expect(isOversightRemovingOption({category: 'safety', id: 'auto_approve', name: 'Auto Approve', type: 'boolean'}, true)).toBe(true);
        expect(isOversightRemovingOption({category: 'safety', id: 'auto_approve', name: 'Auto Approve', type: 'boolean'}, false)).toBe(false);
        expect(isOversightRemovingOption({category: 'safety', id: 'require_approval', name: 'Require Approval', type: 'boolean'}, false)).toBe(true);
        expect(isOversightRemovingOption({category: 'safety', id: 'require_approval', name: 'Require Approval', type: 'boolean'}, true)).toBe(false);

        // 3. Protocol v1 & v2 translators encode select + boolean `session/set_config_option` and translate updates cleanly
        for (const proto of [protocolV1, protocolV2]) {
            expect(proto.encodeSetConfigOption({configId: 'model', sessionId: 's1', type: 'select', value: 'm1'})).toEqual({
                method: 'session/set_config_option',
                params: {configId: 'model', sessionId: 's1', value: 'm1'}
            });
            expect(proto.encodeSetConfigOption({configId: 'stream_thoughts', sessionId: 's1', type: 'boolean', value: true})).toEqual({
                method: 'session/set_config_option',
                params: {configId: 'stream_thoughts', sessionId: 's1', type: 'boolean', value: true}
            });

            const events = proto.translateNotification({
                method: 'session/update',
                params: {sessionId: 's1', update: {configOptions: normalized, sessionUpdate: 'config_option_update'}}
            });

            expect(events).toHaveLength(1);
            expect(events[0].type).toBe('config_options');
            expect(events[0].configOptions).toEqual(normalized);

            const modeEvents = proto.translateNotification({
                method: 'session/update',
                params: {sessionId: 's1', update: {currentModeId: 'plan', sessionUpdate: 'current_mode_update'}}
            });

            expect(modeEvents).toHaveLength(1);
            expect(modeEvents[0]).toMatchObject({currentModeId: 'plan', type: 'current_mode'})
        }

        // 4. Option store atomic write, 0o600 permissions and corrupt-file recovery
        const
            storeDir  = mkDir('store-check'),
            storePath = resolveSeatOptionsPath(storeDir);

        expect(saveSeatOptions(storePath, {model: 'm1', stream_thoughts: true})).toBe(true);
        expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
        expect(loadSeatOptions(storePath).choices).toEqual({model: 'm1', stream_thoughts: true});

        fs.writeFileSync(storePath, '{truncated-json', 'utf8');
        expect(loadSeatOptions(storePath).choices).toEqual({});

        expect(resolveSeatOptionsPath()).toBeNull();

        // 5. Complete-replacement diff catches changed, appeared, and removed options
        const diff = diffConfigOptions(
            [{category: 'model', currentValue: 'a', id: 'model', name: 'Model'}, {category: 'thought_level', currentValue: 'high', id: 'effort', name: 'Effort'}],
            [{category: 'model', currentValue: 'b', id: 'model', name: 'Model'}, {category: 'speed', currentValue: 'fast', id: 'speed', name: 'Speed'}]
        );

        expect(diff).toEqual([
            {category: 'model',         changeKind: 'changed',  name: 'Model',  optionId: 'model',  previousValue: 'a',    value: 'b'},
            {category: 'speed',         changeKind: 'appeared', name: 'Speed',  optionId: 'speed',  previousValue: null,   value: 'fast'},
            {category: 'thought_level', changeKind: 'removed',  name: 'Effort', optionId: 'effort', previousValue: 'high', value: null}
        ]);

        // 6. Legacy Gemini-shape extraction
        const legacy = extractSessionConfigOptions({
            models: {availableModels: [{modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro'}], currentModelId: 'gemini-2.5-pro'},
            modes : {availableModes: [{id: 'default', name: 'Default'}, {id: 'yolo', name: 'YOLO'}], currentModeId: 'default'}
        });

        expect(legacy.configOptions.map(o => o.id)).toEqual(['model', 'mode']);
        expect(legacy.legacyMethods).toEqual({mode: 'session/set_mode', model: 'session/set_model'})
    });

    test('AC-1 (OpenCode 1.18.5 + Kimi 0.36.1 + Gemini 0.38.1): dependent options, vanished choices, agent-side updates with zero echo, boolean + grouped + unknown categories', async () => {
        const
            optionsDir    = mkDir('ac1-opencode-opts'),
            transcriptDir = mkDir('ac1-opencode-tx'),
            rpcLog        = path.join(rootDir, 'ac1-opencode-rpc.jsonl'),
            service       = createService({'seat-a': OWNER_A}),
            seat          = createSeat(['--profile', 'opencode', '--with-extras', '--rpc-log', rpcLog], {
                agentId: 'seat-a',
                optionsDir,
                transcriptDir
            });

        service.registerSeat('seat-a', seat);
        expect(await seat.start()).toBe('idle');

        // Initial OpenCode 1.18.5 session offers model + mode + extras, and NO `effort` yet
        expect(seat.configOptions.map(o => o.id)).toEqual(['model', 'mode', 'speed', 'region_group', 'stream_thoughts']);
        expect(seat.configOptions.find(o => o.id === 'speed')).toMatchObject({
            category  : 'speed',
            customMeta: 'keep-me'
        });

        // Switch model to deepseek-v4.1-flash-free -> dependent `effort` (thought_level) appears dynamically!
        const
            changes = [],
            unsub   = seat.on('optionChange', event => changes.push(event));

        const switchRes = await service.setSeatOption({
            agentId : 'seat-a',
            optionId: 'model',
            value   : 'opencode/deepseek-v4.1-flash-free'
        }, ADMIT_A);

        expect(switchRes.ok).toBe(true);
        expect(switchRes.status).toBe('applied');
        expect(seat.configOptions.find(o => o.id === 'model')?.currentValue).toBe('opencode/deepseek-v4.1-flash-free');
        expect(seat.configOptions.find(o => o.id === 'effort')).toMatchObject({
            category    : 'thought_level',
            currentValue: 'low'
        });
        expect(changes.some(c => c.optionId === 'model'  && c.actor === OWNER_A && c.value === 'opencode/deepseek-v4.1-flash-free')).toBe(true);
        expect(changes.some(c => c.optionId === 'effort' && c.actor === 'agent' && c.changeKind === 'appeared' && c.value === 'low')).toBe(true);

        // Dependent `effort` (`thought_level`) applies freely; unknown categories (`speed`, `region_group`) and booleans (`stream_thoughts`) require confirmation
        expect((await service.setSeatOption({agentId: 'seat-a', optionId: 'effort',          value: 'high'},    ADMIT_A)).ok).toBe(true);
        expect((await service.setSeatOption({agentId: 'seat-a', optionId: 'speed',           value: 'fast'},    ADMIT_A)).status).toBe('confirmation-required');
        expect((await service.setSeatOption({agentId: 'seat-a', optionId: 'region_group',    value: 'us-east'}, ADMIT_A)).status).toBe('confirmation-required');
        expect((await service.setSeatOption({agentId: 'seat-a', optionId: 'stream_thoughts', value: true},      ADMIT_A)).status).toBe('confirmation-required');
        expect((await service.setSeatOption({agentId: 'seat-a', confirmed: true, optionId: 'speed',           value: 'fast'},    ADMIT_A)).ok).toBe(true);
        expect((await service.setSeatOption({agentId: 'seat-a', confirmed: true, optionId: 'region_group',    value: 'us-east'}, ADMIT_A)).ok).toBe(true);
        expect((await service.setSeatOption({agentId: 'seat-a', confirmed: true, optionId: 'stream_thoughts', value: true},      ADMIT_A)).ok).toBe(true);

        expect(seat.configOptions.find(o => o.id === 'stream_thoughts')?.currentValue).toBe(true);

        // Verify exact boolean wire shape `{sessionId, configId, type: 'boolean', value: true}` reached agent
        const boolRpc = readRpcLog(rpcLog).find(r => r.method === 'session/set_config_option' && r.params?.configId === 'stream_thoughts');

        expect(boolRpc.params).toMatchObject({configId: 'stream_thoughts', type: 'boolean', value: true});

        // Agent-initiated `config_option_update`: switches model back to big-pickle (removing `effort`!) & mode to `plan`
        // Complete replacement removes `effort` and sends zero echo `session/set_config_option` calls.
        const setCountBeforeAgentSwitch = readRpcLog(rpcLog).filter(r => r.method === 'session/set_config_option').length;

        changes.length = 0;
        await seat.prompt('agent-switch');

        expect(seat.configOptions.find(o => o.id === 'model')?.currentValue).toBe('opencode/big-pickle');
        expect(seat.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('plan');
        expect(seat.configOptions.find(o => o.id === 'effort')).toBeUndefined();
        expect(changes.some(c => c.optionId === 'model'  && c.actor === 'agent' && c.value === 'opencode/big-pickle')).toBe(true);
        expect(changes.some(c => c.optionId === 'mode'   && c.actor === 'agent' && c.value === 'plan')).toBe(true);
        expect(changes.some(c => c.optionId === 'effort' && c.actor === 'agent' && c.changeKind === 'removed')).toBe(true);

        const setCountAfterAgentSwitch = readRpcLog(rpcLog).filter(r => r.method === 'session/set_config_option').length;

        expect(setCountAfterAgentSwitch, 'agent-side config_option_update must never echo set_config_option back').toBe(setCountBeforeAgentSwitch);

        seat.un('optionChange', unsub);
        await seat.stop();

        // Vanished choice on restart: drop `opencode/deepseek-v4.1-flash-free` (saved in optionsDir!) -> leaves default + clear notice!
        const vanishedSeat = createSeat(['--profile', 'opencode', '--drop-model', 'opencode/deepseek-v4.1-flash-free'], {
            agentId: 'seat-a',
            optionsDir,
            transcriptDir
        });

        expect(await vanishedSeat.start()).toBe('idle');
        expect(vanishedSeat.configOptions.find(o => o.id === 'model')?.currentValue).toBe('opencode/big-pickle');
        expect(vanishedSeat.optionState.notices.some(n => n.code === 'choice-vanished' && n.optionId === 'model' && n.desiredValue === 'opencode/deepseek-v4.1-flash-free')).toBe(true);
        await vanishedSeat.stop();

        // Second live recorded agent: Gemini CLI 0.38.1 legacy `models`/`modes` + `current_mode_update`
        const
            geminiLog  = path.join(rootDir, 'ac1-gemini-rpc.jsonl'),
            geminiSeat = createSeat(['--profile', 'gemini-legacy', '--rpc-log', geminiLog], {agentId: 'seat-gemini'});

        expect(await geminiSeat.start()).toBe('idle');
        expect(geminiSeat.configOptions.map(o => o.id)).toEqual(['model', 'mode']);
        expect(geminiSeat.configOptions.find(o => o.id === 'model')?.currentValue).toBe('auto-gemini-3');
        expect(geminiSeat.configOptions.find(o => o.id === 'model')?.options).toHaveLength(8);
        expect((await geminiSeat.setOption({actor: OWNER_A, optionId: 'model', value: 'gemini-2.5-pro'})).ok).toBe(true);
        expect(geminiSeat.configOptions.find(o => o.id === 'model')?.currentValue).toBe('gemini-2.5-pro');

        // AC-5 applies to Gemini's `yolo` and `autoEdit` modes too, returning `asked` in vendor's words
        const
            geminiYolo = await geminiSeat.setOption({actor: OWNER_A, optionId: 'mode', value: 'yolo'}),
            geminiAuto = await geminiSeat.setOption({actor: OWNER_A, optionId: 'mode', value: 'autoEdit'});

        expect(geminiYolo).toMatchObject({
            asked               : {
                command            : 'seat-gemini: Mode (mode) Default (default) -> YOLO (yolo) — Auto-approves all tools',
                hasHiddenCharacters: false,
                hiddenCodePoints   : [],
                kind               : 'config_option',
                paths              : [],
                summary            : 'config_option: seat-gemini: Mode (mode) Default (default) -> YOLO (yolo) — Auto-approves all tools'
            },
            ok                  : false,
            option              : {kind: 'config_option', name: 'YOLO', optionId: 'mode'},
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-gemini',
            status              : 'confirmation-required'
        });
        expect(geminiAuto).toMatchObject({
            asked               : {
                command: 'seat-gemini: Mode (mode) Default (default) -> Auto Edit (autoEdit) — Auto-approves edit tools',
                kind   : 'config_option'
            },
            ok                  : false,
            requiresConfirmation: true,
            seatId              : 'seat-gemini',
            status              : 'confirmation-required'
        });

        // Agent-side `current_mode_update` updates mode without echoing `session/set_mode`
        const geminiModeBefore = readRpcLog(geminiLog).filter(r => r.method === 'session/set_mode').length;

        await geminiSeat.prompt('agent-switch');
        expect(geminiSeat.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('plan');
        expect(readRpcLog(geminiLog).filter(r => r.method === 'session/set_mode').length).toBe(geminiModeBefore);
        await geminiSeat.stop();

        // Derived synthetic 3-option profile (`[model, thinking, mode]` with `default/plan/auto/yolo`)
        const
            kimiLog  = path.join(rootDir, 'ac1-kimi-rpc.jsonl'),
            kimiSeat = createSeat(['--profile', 'kimi', '--rpc-log', kimiLog], {agentId: 'seat-kimi'});

        expect(await kimiSeat.start()).toBe('idle');
        expect(kimiSeat.configOptions.map(o => o.id)).toEqual(['model', 'thinking', 'mode']);
        expect(kimiSeat.configOptions.find(o => o.id === 'thinking')?.currentValue).toBe('medium');

        // Switching to non-thinking model removes `thinking` completely
        expect((await kimiSeat.setOption({actor: OWNER_A, optionId: 'model', value: 'kimi-k2-turbo'})).ok).toBe(true);
        expect(kimiSeat.configOptions.map(o => o.id)).toEqual(['model', 'mode']);

        // Switching back unlocks `thinking`, then agent-side update removes it again with ZERO echo
        expect((await kimiSeat.setOption({actor: OWNER_A, optionId: 'model', value: 'kimi-k2-thinking'})).ok).toBe(true);
        expect(kimiSeat.configOptions.find(o => o.id === 'thinking')?.currentValue).toBe('medium');

        const kimiSetBefore = readRpcLog(kimiLog).filter(r => r.method === 'session/set_config_option').length;

        await kimiSeat.prompt('agent-switch');
        expect(kimiSeat.configOptions.find(o => o.id === 'model')?.currentValue).toBe('kimi-k2-turbo');
        expect(kimiSeat.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('plan');
        expect(kimiSeat.configOptions.find(o => o.id === 'thinking')).toBeUndefined();
        expect(readRpcLog(kimiLog).filter(r => r.method === 'session/set_config_option').length).toBe(kimiSetBefore)
    });

    test('AC-2: choices survive agent process restart, Fleet restart, and machine restart — restored BEFORE the first prompt', async () => {
        const
            optionsDir = mkDir('ac2-persist'),
            service1   = createService({'seat-a': OWNER_A}),
            seat1      = createSeat(['--profile', 'opencode', '--with-extras'], {agentId: 'seat-a', optionsDir});

        service1.registerSeat('seat-a', seat1);
        expect(await seat1.start()).toBe('idle');

        // Pick model (which unlocks dependent effort), effort, mode (all free), and boolean option (confirmed once, then restored on restarts)
        expect((await service1.setSeatOption({agentId: 'seat-a', optionId: 'model',           value: 'opencode/deepseek-v4.1-flash-free'}, ADMIT_A)).ok).toBe(true);
        expect((await service1.setSeatOption({agentId: 'seat-a', optionId: 'effort',          value: 'max'},                               ADMIT_A)).ok).toBe(true);
        expect((await service1.setSeatOption({agentId: 'seat-a', optionId: 'mode',            value: 'plan'},                              ADMIT_A)).ok).toBe(true);
        expect((await service1.setSeatOption({agentId: 'seat-a', confirmed: true, optionId: 'stream_thoughts', value: true},               ADMIT_A)).ok).toBe(true);

        // (a) Agent process restart (`stop()` -> `start()`): dependent `effort: 'max'` restores because `model` restores first!
        await seat1.stop();
        expect(await seat1.start()).toBe('idle');

        const afterProcessRestart = await collectReport(seat1);

        expect(afterProcessRestart.state).toMatchObject({
            effort        : 'max',
            mode          : 'plan',
            model         : 'opencode/deepseek-v4.1-flash-free',
            streamThoughts: true
        });
        await seat1.stop();

        // (b) Fleet service restart: fresh OptionService + fresh Seat bound to the same seat folder
        const
            service2 = createService({'seat-a': OWNER_A}),
            seat2    = createSeat(['--profile', 'opencode', '--with-extras'], {agentId: 'seat-a', optionsDir});

        service2.registerSeat('seat-a', seat2);
        expect(await seat2.start()).toBe('idle');

        const afterFleetRestart = await collectReport(seat2);

        expect(afterFleetRestart.state).toMatchObject({
            effort        : 'max',
            mode          : 'plan',
            model         : 'opencode/deepseek-v4.1-flash-free',
            streamThoughts: true
        });
        await seat2.stop();

        // (c) Machine restart: brand-new process & brand-new session reading ONLY persisted `options.json` from disk
        const
            rpcLog = path.join(rootDir, 'ac2-machine-rpc.jsonl'),
            seat3  = createSeat(['--profile', 'opencode', '--with-extras', '--rpc-log', rpcLog], {
                agentId  : 'seat-a',
                optionsDir,
                sessionId: null
            });

        expect(await seat3.start()).toBe('idle');

        const afterMachineRestart = await collectReport(seat3);

        expect(afterMachineRestart.state).toMatchObject({
            effort        : 'max',
            mode          : 'plan',
            model         : 'opencode/deepseek-v4.1-flash-free',
            streamThoughts: true
        });

        // Prove every restored `session/set_config_option` happened strictly BEFORE the first `session/prompt`
        const
            rpcs             = readRpcLog(rpcLog),
            firstPromptIndex = rpcs.findIndex(r => r.method === 'session/prompt'),
            setIndices       = rpcs.map((r, i) => r.method === 'session/set_config_option' ? i : -1).filter(i => i >= 0);

        expect(firstPromptIndex).toBeGreaterThan(0);
        expect(setIndices.length).toBeGreaterThanOrEqual(4);
        expect(setIndices.every(i => i < firstPromptIndex)).toBe(true)
    });

    test('AC-3: two seats of the same agent keep two different models and modes independently', async () => {
        const
            dirAlpha = mkDir('ac3-alpha'),
            dirBeta  = mkDir('ac3-beta'),
            service  = createService({'seat-alpha': OWNER_A, 'seat-beta': OWNER_B}),
            alpha    = createSeat(['--profile', 'opencode'], {agentId: 'seat-alpha', optionsDir: dirAlpha}),
            beta     = createSeat(['--profile', 'opencode'], {agentId: 'seat-beta',  optionsDir: dirBeta});

        service.registerSeat('seat-alpha', alpha);
        service.registerSeat('seat-beta',  beta);

        expect(await alpha.start()).toBe('idle');
        expect(await beta.start()).toBe('idle');

        expect((await service.setSeatOption({agentId: 'seat-alpha', optionId: 'model', value: 'opencode/deepseek-v4.1-flash-free'}, ADMIT_A)).ok).toBe(true);
        expect((await service.setSeatOption({agentId: 'seat-alpha', optionId: 'mode',  value: 'plan'},                              ADMIT_A)).ok).toBe(true);

        expect((await service.setSeatOption({agentId: 'seat-beta',  optionId: 'model', value: 'opencode/flint-v1.1-free'},          ADMIT_B)).ok).toBe(true);
        expect((await service.setSeatOption({agentId: 'seat-beta',  optionId: 'mode',  value: 'build'},                             ADMIT_B))).toMatchObject({
            ok                  : false,
            requiresConfirmation: true,
            status              : 'confirmation-required'
        });
        expect((await service.setSeatOption({agentId: 'seat-beta',  confirmed: true, optionId: 'mode', value: 'build'},             ADMIT_B)).ok).toBe(true);

        await alpha.stop();
        await beta.stop();

        // Restart both seats as fresh instances and verify zero cross-bleed
        const
            alpha2 = createSeat(['--profile', 'opencode'], {agentId: 'seat-alpha', optionsDir: dirAlpha}),
            beta2  = createSeat(['--profile', 'opencode'], {agentId: 'seat-beta',  optionsDir: dirBeta});

        expect(await alpha2.start()).toBe('idle');
        expect(await beta2.start()).toBe('idle');

        expect((await collectReport(alpha2)).state).toMatchObject({
            mode : 'plan',
            model: 'opencode/deepseek-v4.1-flash-free'
        });
        expect((await collectReport(beta2)).state).toMatchObject({
            mode : 'build',
            model: 'opencode/flint-v1.1-free'
        })
    });

    test('AC-4: transcript records every option change with who made it (operator principal, agent, seat restore/notice)', async () => {
        const
            optionsDir    = mkDir('ac4-opts'),
            transcriptDir = mkDir('ac4-tx'),
            service       = createService({'seat-a': OWNER_A}),
            seat          = createSeat(['--profile', 'opencode'], {agentId: 'seat-a', optionsDir, transcriptDir});

        service.registerSeat('seat-a', seat);
        expect(await seat.start()).toBe('idle');

        const sid1 = seat.sessionId;

        // 1. Operator switches model -> direct entry attributed to OWNER_A + dependent `effort` attributed to 'agent'
        expect((await service.setSeatOption({agentId: 'seat-a', optionId: 'model', value: 'opencode/deepseek-v4.1-flash-free'}, ADMIT_A)).ok).toBe(true);

        // 2. Agent-initiated switch -> attributed to 'agent'
        await seat.prompt('agent-switch');
        await seat.stop();

        const tx1        = readTranscript({agentId: 'seat-a', dir: transcriptDir, sessionId: sid1});
        const optEntries = tx1.entries.filter(e => e.kind === 'config_option');

        expect(optEntries.some(e => e.optionId === 'model'  && e.actor === OWNER_A && e.previousValue === 'opencode/big-pickle' && e.value === 'opencode/deepseek-v4.1-flash-free')).toBe(true);
        expect(optEntries.some(e => e.optionId === 'effort' && e.actor === 'agent' && e.changeKind === 'appeared' && e.value === 'low')).toBe(true);
        expect(optEntries.some(e => e.optionId === 'mode'   && e.actor === 'agent' && e.value === 'plan' && e.reason === 'agent-update')).toBe(true);

        // 3. Restart into a fresh session where saved model is still available -> restored attributed to 'seat'
        const seat2 = createSeat(['--profile', 'opencode'], {agentId: 'seat-a', optionsDir, transcriptDir});

        expect(await seat2.start()).toBe('idle');

        const tx2 = readTranscript({agentId: 'seat-a', dir: transcriptDir, sessionId: seat2.sessionId});

        expect(tx2.entries.some(e => e.kind === 'config_option' && e.optionId === 'model' && e.actor === 'seat' && e.reason === 'restored')).toBe(true);
        await seat2.stop()
    });

    test('AC-5: oversight-removing and unknown modes require confirmation with asked (with and without an open session) while model and effort do not', async () => {
        const
            optionsDir    = mkDir('ac5-opts'),
            transcriptDir = mkDir('ac5-tx'),
            rpcLog1       = path.join(rootDir, 'ac5-rpc-1.jsonl'),
            service       = createService({'seat-a': OWNER_A, 'seat-offline': OWNER_A}),
            seat1         = createSeat(['--profile', 'opencode', '--with-oversight', '--rpc-log', rpcLog1], {
                agentId: 'seat-a',
                optionsDir,
                transcriptDir
            });

        service.registerSeat('seat-a', seat1);
        expect(await seat1.start()).toBe('idle');

        // 1. Live unconfirmed calls return confirmation-required with shared `asked` shape for oversight mode (`yolo`),
        //    unrecognized mode (`hands_off`), and boolean oversight toggle (`auto_approve: true`) — even when permissionFn is set
        const permissionCalls = [];

        seat1.permissionFn = async params => {
            permissionCalls.push(params);
            return {decidedBy: OWNER_A, optionId: 'allow_once'}
        };

        const yoloUnconfirmed = await service.setSeatOption({agentId: 'seat-a', optionId: 'mode', value: 'yolo'}, ADMIT_A);

        expect(yoloUnconfirmed).toMatchObject({
            agentId: 'seat-a',
            asked  : {
                command            : 'seat-a: Session Mode (mode) build -> YOLO (yolo) — Runs tools without asking.',
                hasHiddenCharacters: false,
                hiddenCodePoints   : [],
                kind               : 'config_option',
                paths              : [],
                summary            : 'config_option: seat-a: Session Mode (mode) build -> YOLO (yolo) — Runs tools without asking.'
            },
            ok                  : false,
            option              : {kind: 'config_option', name: 'YOLO', optionId: 'mode'},
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-a',
            status              : 'confirmation-required'
        });
        expect(seat1.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('build');

        const unknownModeUnconfirmed = await service.setSeatOption({agentId: 'seat-a', optionId: 'mode', value: 'hands_off'}, ADMIT_A);

        expect(unknownModeUnconfirmed).toMatchObject({
            agentId: 'seat-a',
            asked  : {
                command            : 'seat-a: Session Mode (mode) build -> Hands-off (hands_off) — Custom vendor mode',
                hasHiddenCharacters: false,
                hiddenCodePoints   : [],
                kind               : 'config_option',
                paths              : [],
                summary            : 'config_option: seat-a: Session Mode (mode) build -> Hands-off (hands_off) — Custom vendor mode'
            },
            ok                  : false,
            option              : {kind: 'config_option', name: 'Hands-off', optionId: 'mode'},
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-a',
            status              : 'confirmation-required'
        });
        expect(seat1.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('build');

        const boolUnconfirmed = await service.setSeatOption({agentId: 'seat-a', optionId: 'auto_approve', value: true}, ADMIT_A);

        expect(boolUnconfirmed).toMatchObject({
            asked               : {
                command: 'seat-a: Auto Approve All Tools (auto_approve) Off (false) -> On (true) — Auto-approve every tool call without asking',
                kind   : 'config_option',
                paths  : []
            },
            ok                  : false,
            option              : {kind: 'config_option', name: 'On', optionId: 'auto_approve'},
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-a',
            status              : 'confirmation-required'
        });
        expect(permissionCalls).toHaveLength(0);
        expect(readRpcLog(rpcLog1).filter(r => r.method === 'session/set_config_option')).toHaveLength(0);

        // Non-boolean `confirmed` is rejected cleanly before mutating state
        for (const invalidConfirmed of ['true', 1, null, {}]) {
            const bad = await service.setSeatOption({
                agentId  : 'seat-a',
                confirmed: invalidConfirmed,
                optionId : 'mode',
                value    : 'yolo'
            }, ADMIT_A);

            expect(bad).toEqual({ok: false, reason: 'confirmed must be a boolean', status: 'rejected'})
        }

        // Model and thought_level still apply without confirmation
        expect((await service.setSeatOption({agentId: 'seat-a', optionId: 'model',  value: 'opencode/deepseek-v4.1-flash-free'}, ADMIT_A)).ok).toBe(true);
        expect((await service.setSeatOption({agentId: 'seat-a', optionId: 'effort', value: 'high'},                               ADMIT_A)).ok).toBe(true);

        // 2. Confirmed call applies for THIS session and saves as last choice in options.json
        const unknownApproved = await service.setSeatOption({agentId: 'seat-a', confirmed: true, optionId: 'mode', value: 'hands_off'}, ADMIT_A);

        expect(unknownApproved).toMatchObject({ok: true, status: 'applied', value: 'hands_off'});
        expect(seat1.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('hands_off');

        const approved = await service.setSeatOption({agentId: 'seat-a', confirmed: true, optionId: 'mode', value: 'yolo'}, ADMIT_A);

        expect(approved).toMatchObject({ok: true, status: 'applied', value: 'yolo'});
        expect(seat1.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('yolo');
        expect(loadSeatOptions(path.join(optionsDir, 'options.json')).choices.mode).toBe('yolo');
        await seat1.stop();

        // 3. Without an open session: oversight mode (`yolo`) and unknown mode (`mystery_mode`) return confirmation-required
        //    with `asked`; model and effort save without confirmation; `confirmed: true` saves cleanly
        const
            offlineDir  = mkDir('ac5-offline'),
            offlineSeat = createSeat(['--profile', 'opencode', '--with-oversight'], {
                agentId   : 'seat-offline',
                optionsDir: offlineDir
            });

        service.registerSeat('seat-offline', offlineSeat);

        const offlineYolo = await service.setSeatOption({agentId: 'seat-offline', optionId: 'mode', value: 'yolo'}, ADMIT_A);

        expect(offlineYolo).toMatchObject({
            agentId: 'seat-offline',
            asked  : {
                command            : 'seat-offline: mode unset -> yolo',
                hasHiddenCharacters: false,
                hiddenCodePoints   : [],
                kind               : 'config_option',
                paths              : [],
                summary            : 'config_option: seat-offline: mode unset -> yolo'
            },
            ok                  : false,
            option              : {kind: 'config_option', name: 'yolo', optionId: 'mode'},
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-offline',
            status              : 'confirmation-required'
        });

        const offlineUnknown = await service.setSeatOption({agentId: 'seat-offline', optionId: 'mode', value: 'mystery_mode'}, ADMIT_A);

        expect(offlineUnknown).toMatchObject({
            agentId: 'seat-offline',
            asked  : {
                command: 'seat-offline: mode unset -> mystery_mode',
                kind   : 'config_option',
                paths  : [],
                summary: 'config_option: seat-offline: mode unset -> mystery_mode'
            },
            ok                  : false,
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-offline',
            status              : 'confirmation-required'
        });

        // Non-mode options (model, effort) and known-asking modes (`plan`) save without confirmation when no session is open
        expect(await service.setSeatOption({agentId: 'seat-offline', optionId: 'model',  value: 'opencode/flint-v1.1-free'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'saved-for-next-start', value: 'opencode/flint-v1.1-free'});
        expect(await service.setSeatOption({agentId: 'seat-offline', optionId: 'effort', value: 'high'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'saved-for-next-start', value: 'high'});
        expect(await service.setSeatOption({agentId: 'seat-offline', optionId: 'mode',   value: 'plan'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'saved-for-next-start', value: 'plan'});

        // Now offline `from -> to` reflects the previously saved `plan`
        const offlineAfterPlan = await service.setSeatOption({agentId: 'seat-offline', optionId: 'mode', value: 'mystery_mode'}, ADMIT_A);

        expect(offlineAfterPlan.asked.command).toBe('seat-offline: mode plan -> mystery_mode');
        expect(await service.setSeatOption({agentId: 'seat-offline', confirmed: true, optionId: 'mode', value: 'mystery_mode'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'saved-for-next-start', value: 'mystery_mode'});

        // 4. Restart WITHOUT permissionFn: MUST NOT auto-apply saved `yolo`! Keeps safe `build` + records pendingConfirmation & notice!
        const
            rpcLog2 = path.join(rootDir, 'ac5-rpc-2.jsonl'),
            seat2   = createSeat(['--profile', 'opencode', '--with-oversight', '--rpc-log', rpcLog2], {
                agentId: 'seat-a',
                optionsDir,
                transcriptDir
            });

        expect(await seat2.start()).toBe('idle');
        expect(seat2.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('build');
        expect(seat2.optionState.pendingConfirmations).toEqual([
            expect.objectContaining({currentValue: 'build', desiredValue: 'yolo', optionId: 'mode'})
        ]);
        expect(seat2.optionState.notices.some(n => n.code === 'oversight-confirmation-required' && n.optionId === 'mode')).toBe(true);
        expect(readRpcLog(rpcLog2).filter(r => r.method === 'session/set_config_option' && r.params?.configId === 'mode')).toHaveLength(0);
        await seat2.stop();

        // 5. Restart WITH a permissionFn that never answers: the start asks nobody, so it can't wait for a person
        const
            restartPrompts = [],
            seat3          = createSeat(['--profile', 'opencode', '--with-oversight'], {
                agentId     : 'seat-a',
                optionsDir,
                permissionFn: params => {
                    restartPrompts.push(params);
                    return new Promise(() => {})
                }
            });

        expect(await seat3.start()).toBe('idle');
        expect(restartPrompts).toHaveLength(0);
        expect(seat3.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('build');
        expect(seat3.optionState.pendingConfirmations.map(p => p.optionId)).toEqual(['mode']);

        // 6. Setting again without confirmed returns confirmation-required with asked; confirmed: true applies and settles pendingConfirmations
        expect(await seat3.setOption({actor: OWNER_A, optionId: 'mode', value: 'yolo'})).toMatchObject({
            asked               : {kind: 'config_option'},
            ok                  : false,
            requiresConfirmation: true,
            status              : 'confirmation-required'
        });
        expect(await seat3.setOption({actor: OWNER_A, confirmed: true, optionId: 'mode', value: 'yolo'})).toMatchObject({ok: true, status: 'applied'});
        expect(seat3.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('yolo');
        expect(seat3.optionState.pendingConfirmations).toEqual([]);
        await seat3.stop()
    });

    test('mid-turn deferral queues option changes while busy and applies them right after the turn, before the next prompt', async () => {
        const
            releaseFile = path.join(rootDir, 'release-turn.flag'),
            optionsDir  = mkDir('defer-opts'),
            service     = createService({'seat-a': OWNER_A}),
            seat        = createSeat(['--profile', 'opencode'], {agentId: 'seat-a', optionsDir});

        service.registerSeat('seat-a', seat);
        expect(await seat.start()).toBe('idle');

        // Start a running turn and wait until seat enters `busy`
        const firstTurn = seat.prompt(`hold ${releaseFile}`);

        expect(seat.state).toBe('busy');

        // Change mode while busy -> returns immediately as `queued`, does not interrupt turn 1
        const queued = await service.setSeatOption({agentId: 'seat-a', optionId: 'mode', value: 'plan'}, ADMIT_A);

        expect(queued).toMatchObject({ok: true, optionId: 'mode', status: 'queued', value: 'plan'});
        expect(seat.optionState.pendingChanges).toEqual([{optionId: 'mode', value: 'plan'}]);
        expect(seat.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('build');

        // Queue a second prompt (`report`) behind turn 1 — it MUST observe `mode: 'plan'`!
        let reportText = '';

        seat.on('update', ({event, update}) => {
            const text = event?.deltaText ?? update?.content?.text ?? '';

            if (text.startsWith('{"configOptions"')) {
                reportText += text
            }
        });

        const secondTurn = seat.prompt('report');

        // Release turn 1
        fs.writeFileSync(releaseFile, 'go', 'utf8');
        await firstTurn;
        await secondTurn;

        expect(seat.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('plan');
        expect(seat.optionState.pendingChanges).toEqual([]);
        expect(JSON.parse(reportText).state.mode).toBe('plan');

        // Reactive `seat.set({optionChoices})` applies harmless choices (`model`) cleanly without confirmation
        const appliedPromise = new Promise(resolve => {
            seat.on('optionChange', event => {
                if (event.optionId === 'model' && event.value === 'opencode/deepseek-v4.1-flash-free') resolve(event)
            })
        });

        seat.set({optionChoices: {...seat.optionChoices, model: 'opencode/deepseek-v4.1-flash-free'}});
        const reactiveEvent = await appliedPromise;

        expect(reactiveEvent.value).toBe('opencode/deepseek-v4.1-flash-free');
        expect(seat.configOptions.find(o => o.id === 'model')?.currentValue).toBe('opencode/deepseek-v4.1-flash-free');

        // A rejected reactive choice (including an unconfirmed non-asking mode `build` or nonexistent value) rolls back to last accepted truth
        seat.set({optionChoices: {...seat.optionChoices, mode: 'build'}});
        await expect.poll(() => seat.optionChoices?.mode).toBe('plan');

        seat.set({optionChoices: {...seat.optionChoices, mode: 'nonexistent-mode'}});
        await expect.poll(() => seat.optionChoices?.mode).toBe('plan')
    });

    test('Fleet wire contract, policy ledgers, admission, forged provenance rejection, bridge wiring, and protocol v2 parity', async () => {
        expect(FLEET_WIRE_METHODS).toContain('setSeatOption');
        expect(FLEET_S1_METHOD_POLICY.setSeatOption).toBe('ready');
        expect(FLEET_METHOD_SCOPE_CLASSES.setSeatOption).toBe('lifecycle-write');
        expect(ADMISSION_BEARING_METHODS).toContain('setSeatOption');

        const
            optionsDir = mkDir('wire-opts'),
            service    = createService({'seat-a': OWNER_A}),
            seat       = createSeat(['--profile', 'opencode', '--protocol', '2', '--with-extras'], {
                agentId        : 'seat-a',
                allowProtocolV2: true,
                optionsDir
            }),
            prevOptionSvc = FleetControlBridge.optionService,
            prevRegistry  = FleetControlBridge.registry;

        service.registerSeat('seat-a', seat);
        expect(await seat.start()).toBe('idle');
        expect(seat.protocolVersion).toBe(2);

        FleetControlBridge.optionService = service;
        FleetControlBridge.registry      = service.registry;

        try {
            // 1. Possession-only caller refused at S1 scope-class boundary before reaching bridge
            const noSubject = await dispatchFleetS1Request(
                createFleetWireRequest('setSeatOption', {agentId: 'seat-a', optionId: 'mode', value: 'plan'}),
                FleetControlBridge,
                null
            );

            expect(noSubject.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused);

            // 2. Different principal who does not operate `seat-a` is refused
            const wrongOwner = await dispatchFleetS1Request(
                createFleetWireRequest('setSeatOption', {agentId: 'seat-a', optionId: 'mode', value: 'plan'}),
                FleetControlBridge,
                ADMIT_B
            );

            expect(wrongOwner.ok).toBe(true);
            expect(wrongOwner.result).toMatchObject({ok: false, reason: 'other-operator', status: 'refused'});

            // 3. Forged provenance keys rejected
            const forged = await dispatchFleetRequest(
                createFleetWireRequest('setSeatOption', {actor: 'spoofed', agentId: 'seat-a', optionId: 'mode', value: 'plan'}),
                FleetControlBridge,
                ADMIT_A
            );

            expect(forged.result).toMatchObject({ok: false, reason: 'invalid-params', status: 'rejected'});

            // 4. Unknown extra keys rejected
            const extraKey = await dispatchFleetRequest(
                createFleetWireRequest('setSeatOption', {agentId: 'seat-a', evil: true, optionId: 'mode', value: 'plan'}),
                FleetControlBridge,
                ADMIT_A
            );

            expect(extraKey.result).toMatchObject({ok: false, reason: 'invalid-params', status: 'rejected'});

            // 5. Authorized operator applies select + boolean options cleanly over v2 wire
            const okSelect = await dispatchFleetS1Request(
                createFleetWireRequest('setSeatOption', {agentId: 'seat-a', optionId: 'mode', value: 'plan'}),
                FleetControlBridge,
                ADMIT_A
            );

            expect(okSelect.ok).toBe(true);
            expect(okSelect.result).toMatchObject({agentId: 'seat-a', ok: true, optionId: 'mode', status: 'applied', value: 'plan'});

            const unconfirmedBool = await dispatchFleetS1Request(
                createFleetWireRequest('setSeatOption', {agentId: 'seat-a', optionId: 'stream_thoughts', value: true}),
                FleetControlBridge,
                ADMIT_A
            );

            expect(unconfirmedBool.ok).toBe(true);
            expect(unconfirmedBool.result).toMatchObject({agentId: 'seat-a', ok: false, optionId: 'stream_thoughts', status: 'confirmation-required'});

            const okBool = await dispatchFleetS1Request(
                createFleetWireRequest('setSeatOption', {agentId: 'seat-a', confirmed: true, optionId: 'stream_thoughts', value: true}),
                FleetControlBridge,
                ADMIT_A
            );

            expect(okBool.ok).toBe(true);
            expect(okBool.result).toMatchObject({agentId: 'seat-a', ok: true, optionId: 'stream_thoughts', status: 'applied', value: true});
            expect(seat.configOptions.find(o => o.id === 'stream_thoughts')?.currentValue).toBe(true)
        } finally {
            FleetControlBridge.optionService = prevOptionSvc;
            FleetControlBridge.registry      = prevRegistry
        }
    });

    test('oversight booleans: live toggles require confirmation; restore blocks unsafe toggles while restoring benign saved booleans and clears stale pendingConfirmations', async () => {
        const
            optionsDir = mkDir('brave-oversight'),
            rpcLog     = path.join(rootDir, 'brave-rpc.jsonl');

        // Pure helper checks: startup restore holds back bypass/guard toggles and restores benign toggles;
        // runtime harmless allowlist requires confirmation for all boolean toggles.
        expect(isOversightRemovingOption({id: 'brave_mode', name: 'Brave Mode', type: 'boolean'}, true)).toBe(true);
        expect(isOversightRemovingOption({id: 'brave_mode', name: 'Brave Mode', type: 'boolean'}, false)).toBe(false);
        expect(isOversightRemovingOption({
            description: 'Execute actions without confirmation prompts',
            id         : 'custom_fast_lane',
            name       : 'Custom Fast Lane',
            type       : 'boolean'
        }, true)).toBe(true);
        expect(isOversightRemovingOption({
            description: 'Require user confirmation before running tools',
            id         : 'confirm_tools',
            name       : 'Confirm Tools',
            type       : 'boolean'
        }, false)).toBe(true);
        expect(isOversightRemovingOption({
            description: 'Display line numbers alongside code snippets',
            id         : 'show_line_numbers',
            name       : 'Show Line Numbers',
            type       : 'boolean'
        }, true)).toBe(false);
        expect(requiresOptionConfirmation({
            description: 'Display line numbers alongside code snippets',
            id         : 'show_line_numbers',
            name       : 'Show Line Numbers',
            type       : 'boolean'
        }, true)).toBe(true);

        // 1. Live unconfirmed boolean calls -> confirmation-required, zero RPCs; confirmed benign toggle applies
        const noHandlerSeat = createSeat(['--profile', 'opencode', '--with-oversight', '--rpc-log', rpcLog], {
            agentId: 'seat-brave',
            optionsDir
        });

        expect(await noHandlerSeat.start()).toBe('idle');

        const
            braveNoHandler  = await noHandlerSeat.setOption({actor: OWNER_A, optionId: 'brave_mode',        value: true}),
            customNoHandler = await noHandlerSeat.setOption({actor: OWNER_A, optionId: 'custom_fast_lane',  value: true}),
            benignUnconf    = await noHandlerSeat.setOption({actor: OWNER_A, optionId: 'show_line_numbers', value: true}),
            benignConfirmed = await noHandlerSeat.setOption({actor: OWNER_A, confirmed: true, optionId: 'show_line_numbers', value: true});

        expect(braveNoHandler).toMatchObject({
            asked               : {command: 'seat-brave: Brave Mode (brave_mode) Off (false) -> On (true)', kind: 'config_option', paths: []},
            ok                  : false,
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-brave',
            status              : 'confirmation-required'
        });
        expect(customNoHandler).toMatchObject({
            asked               : {command: 'seat-brave: Custom Fast Lane (custom_fast_lane) Off (false) -> On (true) — Execute actions without confirmation prompts', kind: 'config_option', paths: []},
            ok                  : false,
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-brave',
            status              : 'confirmation-required'
        });
        expect(benignUnconf).toMatchObject({
            asked               : {command: 'seat-brave: Show Line Numbers (show_line_numbers) Off (false) -> On (true) — Display line numbers alongside code snippets', kind: 'config_option', paths: []},
            ok                  : false,
            requiresConfirmation: true,
            status              : 'confirmation-required'
        });
        expect(benignConfirmed).toMatchObject({ok: true, status: 'applied', value: true});
        expect(noHandlerSeat.configOptions.find(o => o.id === 'brave_mode')?.currentValue).toBe(false);
        expect(noHandlerSeat.configOptions.find(o => o.id === 'custom_fast_lane')?.currentValue).toBe(false);
        expect(noHandlerSeat.configOptions.find(o => o.id === 'show_line_numbers')?.currentValue).toBe(true);
        // Repeating an unconfirmed call replaces in place (no duplicate growth), and stopping clears stale pendingConfirmations
        await noHandlerSeat.setOption({actor: OWNER_A, optionId: 'brave_mode', value: true});
        expect(noHandlerSeat.optionState.pendingConfirmations.map(p => p.optionId).sort()).toEqual(['brave_mode', 'custom_fast_lane']);

        const liveRpcs = readRpcLog(rpcLog).filter(r => r.method === 'session/set_config_option');

        expect(liveRpcs.map(r => r.params.configId)).toEqual(['show_line_numbers']);
        await noHandlerSeat.stop();
        expect(noHandlerSeat.optionState.pendingConfirmations).toEqual([]);

        // 2. Live selection even with permissionFn attached -> returns confirmation-required with asked without invoking permissionFn;
        //    re-sending with confirmed: true applies cleanly
        const
            confirmLog  = path.join(rootDir, 'brave-confirm-rpc.jsonl'),
            askedLive   = [],
            guardedSeat = createSeat(['--profile', 'opencode', '--with-oversight', '--rpc-log', confirmLog], {
                agentId     : 'seat-brave',
                optionsDir,
                permissionFn: request => {
                    askedLive.push(request);
                    return 'reject_once'
                }
            });

        expect(await guardedSeat.start()).toBe('idle');
        expect((await guardedSeat.setOption({actor: OWNER_A, optionId: 'brave_mode',       value: true})).status).toBe('confirmation-required');
        expect((await guardedSeat.setOption({actor: OWNER_A, optionId: 'custom_fast_lane', value: true})).status).toBe('confirmation-required');
        expect(askedLive).toEqual([]);
        expect(guardedSeat.configOptions.find(o => o.id === 'brave_mode')?.currentValue).toBe(false);
        expect(guardedSeat.configOptions.find(o => o.id === 'custom_fast_lane')?.currentValue).toBe(false);
        expect(readRpcLog(confirmLog).filter(r => r.method === 'session/set_config_option' && r.params.configId !== 'show_line_numbers')).toHaveLength(0);
        expect((await guardedSeat.setOption({actor: OWNER_A, confirmed: true, optionId: 'brave_mode', value: true})).status).toBe('applied');
        expect(guardedSeat.configOptions.find(o => o.id === 'brave_mode')?.currentValue).toBe(true);
        await guardedSeat.stop();

        // 3. Persist brave_mode=true + custom_fast_lane=true + show_line_numbers=true on disk, then restart:
        //    (a) with a permissionFn -> asks nobody, sends ZERO RPCs for both oversight toggles, restores benign toggle
        saveSeatOptions(path.join(optionsDir, 'options.json'), {
            brave_mode       : true,
            custom_fast_lane : true,
            show_line_numbers: true
        });

        const
            restoreAskLog = path.join(rootDir, 'brave-restore-ask.jsonl'),
            askedRestore  = [],
            restoreAsk    = createSeat(['--profile', 'opencode', '--with-oversight', '--rpc-log', restoreAskLog], {
                agentId     : 'seat-brave',
                optionsDir,
                permissionFn: request => {
                    askedRestore.push(request.toolCall.rawInput.optionId);
                    return 'reject_once'
                }
            });

        expect(await restoreAsk.start()).toBe('idle');
        expect(askedRestore).toEqual([]);
        expect(restoreAsk.optionState.pendingConfirmations.map(p => p.optionId).sort()).toEqual(['brave_mode', 'custom_fast_lane']);
        expect(restoreAsk.configOptions.find(o => o.id === 'brave_mode')?.currentValue).toBe(false);
        expect(restoreAsk.configOptions.find(o => o.id === 'custom_fast_lane')?.currentValue).toBe(false);
        expect(restoreAsk.configOptions.find(o => o.id === 'show_line_numbers')?.currentValue).toBe(true);
        expect(readRpcLog(restoreAskLog).filter(r => r.method === 'session/set_config_option').map(r => r.params.configId)).toEqual(['show_line_numbers']);
        await restoreAsk.stop();

        //    (b) without permissionFn -> pendingConfirmations recorded, ZERO RPCs for oversight toggles, benign toggle restored
        const
            restoreAbsentLog = path.join(rootDir, 'brave-restore-absent.jsonl'),
            restoreAbsent    = createSeat(['--profile', 'opencode', '--with-oversight', '--rpc-log', restoreAbsentLog], {
                agentId: 'seat-brave',
                optionsDir
            });

        expect(await restoreAbsent.start()).toBe('idle');
        expect(restoreAbsent.configOptions.find(o => o.id === 'brave_mode')?.currentValue).toBe(false);
        expect(restoreAbsent.configOptions.find(o => o.id === 'custom_fast_lane')?.currentValue).toBe(false);
        expect(restoreAbsent.configOptions.find(o => o.id === 'show_line_numbers')?.currentValue).toBe(true);
        expect(restoreAbsent.optionState.pendingConfirmations.map(p => p.optionId).sort()).toEqual(['brave_mode', 'custom_fast_lane']);
        expect(readRpcLog(restoreAbsentLog).filter(r => r.method === 'session/set_config_option').map(r => r.params.configId)).toEqual(['show_line_numbers']);
        await restoreAbsent.stop()
    });

    test('deferred settlement: wire and reactive paths own queued outcomes across stop, RPC failure, and normal drain with zero unhandled rejections', async () => {
        const unhandled   = [];
        const onUnhandled = reason => unhandled.push(reason);

        process.on('unhandledRejection', onUnhandled);

        try {
            // 1. Wire path + stop(): hold a prompt, queue mode=plan through OptionService, handle prompt rejection, stop()
            const
                releaseStop = path.join(rootDir, 'release-stop.flag'),
                svcStop     = createService({'seat-stop': OWNER_A}),
                seatStop    = createSeat(['--profile', 'opencode'], {agentId: 'seat-stop', optionsDir: mkDir('def-stop')}),
                settledStop = [],
                changesStop = [];

            svcStop.registerSeat('seat-stop', seatStop);
            svcStop.on('optionDeferredSettled', event => settledStop.push(event));
            svcStop.on('optionChange',          event => changesStop.push(event));
            expect(await seatStop.start()).toBe('idle');

            const heldStopPrompt = seatStop.prompt(`hold ${releaseStop}`);

            await expect.poll(() => seatStop.state).toBe('busy');
            const queuedStop = await svcStop.setSeatOption({agentId: 'seat-stop', optionId: 'mode', value: 'plan'}, ADMIT_A);

            expect(queuedStop.status).toBe('queued');
            heldStopPrompt.catch(() => {});
            await seatStop.stop();
            await new Promise(resolve => setTimeout(resolve, 40));

            expect(unhandled).toEqual([]);
            expect(settledStop.some(e => e.optionId === 'mode' && e.ok === false && e.status === 'failed')).toBe(true);
            expect(changesStop.some(e => e.optionId === 'mode' && e.changeKind === 'cancelled')).toBe(true);
            expect(seatStop.optionState.notices.some(n => n.code === 'deferred-option-cancelled' && n.optionId === 'mode')).toBe(true);

            // 2. Wire path + RPC failure during flush: release held prompt while agent rejects set_config_option
            const
                releaseFail = path.join(rootDir, 'release-fail.flag'),
                svcFail     = createService({'seat-fail': OWNER_A}),
                seatFail    = createSeat(['--profile', 'opencode', '--fail-option-rpc'], {agentId: 'seat-fail', optionsDir: mkDir('def-fail')}),
                settledFail = [],
                changesFail = [];

            svcFail.registerSeat('seat-fail', seatFail);
            svcFail.on('optionDeferredSettled', event => settledFail.push(event));
            svcFail.on('optionChange',          event => changesFail.push(event));
            expect(await seatFail.start()).toBe('idle');

            const heldFailPrompt = seatFail.prompt(`hold ${releaseFail}`);

            await expect.poll(() => seatFail.state).toBe('busy');
            const queuedFail = await svcFail.setSeatOption({agentId: 'seat-fail', optionId: 'mode', value: 'plan'}, ADMIT_A);

            expect(queuedFail.status).toBe('queued');
            fs.writeFileSync(releaseFail, 'go');
            await heldFailPrompt;
            await expect.poll(() => seatFail.state).toBe('idle');
            await new Promise(resolve => setTimeout(resolve, 40));

            expect(unhandled).toEqual([]);
            expect(settledFail.some(e => e.optionId === 'mode' && e.ok === false && e.status === 'failed')).toBe(true);
            expect(changesFail.some(e => e.optionId === 'mode' && e.changeKind === 'failed')).toBe(true);
            expect(seatFail.optionState.notices.some(n => n.code === 'deferred-option-failed' && n.optionId === 'mode')).toBe(true);
            await seatFail.stop();

            // 3. Reactive `seat.set({optionChoices})` path: deferred RPC failure rolls `optionChoices` back cleanly
            const
                releaseReactive = path.join(rootDir, 'release-reactive.flag'),
                seatReactive    = createSeat(['--profile', 'opencode', '--fail-option-rpc'], {
                    agentId   : 'seat-reactive',
                    optionsDir: mkDir('def-reactive')
                });

            expect(await seatReactive.start()).toBe('idle');

            const heldReactivePrompt = seatReactive.prompt(`hold ${releaseReactive}`);

            await expect.poll(() => seatReactive.state).toBe('busy');
            seatReactive.set({optionChoices: {...seatReactive.optionChoices, mode: 'plan'}});
            await expect.poll(() => seatReactive.optionState.pendingChanges.length).toBe(1);

            fs.writeFileSync(releaseReactive, 'go');
            await heldReactivePrompt;
            await expect.poll(() => seatReactive.state).toBe('idle');
            await expect.poll(() => seatReactive.optionChoices?.mode).toBeUndefined();
            await new Promise(resolve => setTimeout(resolve, 40));

            expect(unhandled).toEqual([]);
            expect(seatReactive.optionState.notices.some(n => n.code === 'deferred-option-failed' && n.optionId === 'mode')).toBe(true);
            await seatReactive.stop();

            // 4. Wire path + normal drain: queued option applies cleanly and emits observable `optionDeferredSettled`
            const
                releaseOk = path.join(rootDir, 'release-ok.flag'),
                svcOk     = createService({'seat-ok': OWNER_A}),
                seatOk    = createSeat(['--profile', 'opencode'], {agentId: 'seat-ok', optionsDir: mkDir('def-ok')}),
                settledOk = [];

            svcOk.registerSeat('seat-ok', seatOk);
            svcOk.on('optionDeferredSettled', event => settledOk.push(event));
            expect(await seatOk.start()).toBe('idle');

            const heldOkPrompt = seatOk.prompt(`hold ${releaseOk}`);

            await expect.poll(() => seatOk.state).toBe('busy');
            const queuedOk = await svcOk.setSeatOption({agentId: 'seat-ok', optionId: 'mode', value: 'plan'}, ADMIT_A);

            expect(queuedOk.status).toBe('queued');
            fs.writeFileSync(releaseOk, 'go');
            await heldOkPrompt;
            await expect.poll(() => seatOk.state).toBe('idle');
            await expect.poll(() => settledOk.length).toBe(1);

            expect(unhandled).toEqual([]);
            expect(settledOk[0]).toMatchObject({agentId: 'seat-ok', ok: true, optionId: 'mode', status: 'applied', value: 'plan'});
            expect(seatOk.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('plan');
            await seatOk.stop()
        } finally {
            process.off('unhandledRejection', onUnhandled)
        }
    });

    test('reconciliation and serialization: unchanged replies never report applied/persist/emit, and overlapping requests agree across seat, disk, transcript, and agent', async () => {
        // 1. Unchanged reply: agent returns complete catalog still on `build` when caller asks for `plan`
        const
            unchangedOptsDir = mkDir('unchanged-opts'),
            unchangedTxDir   = mkDir('unchanged-tx'),
            unchangedEvents  = [],
            unchangedSeat    = createSeat(['--profile', 'opencode', '--retain-option', 'mode'], {
                agentId      : 'seat-unchanged',
                optionsDir   : unchangedOptsDir,
                transcriptDir: unchangedTxDir
            });

        unchangedSeat.on('optionChange', event => unchangedEvents.push(event));
        expect(await unchangedSeat.start()).toBe('idle');

        const unchangedResult = await unchangedSeat.setOption({actor: OWNER_A, optionId: 'mode', value: 'plan'});

        expect(unchangedResult).toMatchObject({
            ok            : false,
            optionId      : 'mode',
            reason        : 'agent-retained-current-value',
            requestedValue: 'plan',
            status        : 'unchanged',
            value         : 'build'
        });
        expect(unchangedSeat.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('build');
        expect(loadSeatOptions(path.join(unchangedOptsDir, 'options.json')).choices.mode).toBeUndefined();
        expect(unchangedEvents.filter(e => e.optionId === 'mode' && e.value === 'plan')).toHaveLength(0);
        expect(unchangedSeat.optionState.notices.some(n => n.code === 'option-unchanged' && n.optionId === 'mode' && n.currentValue === 'build')).toBe(true);

        const unchangedReport = await collectReport(unchangedSeat);

        expect(unchangedReport.state.mode).toBe('build');

        const unchangedTranscript = readTranscript({agentId: 'seat-unchanged', dir: unchangedTxDir, sessionId: unchangedSeat.sessionId})
            .entries.filter(e => e.kind === 'config_option');

        expect(unchangedTranscript.filter(e => e.optionId === 'mode' && e.value === 'plan')).toHaveLength(0);
        await unchangedSeat.stop();

        // 2. Overlapping requests (`plan` then `build`, with first reply delayed 160 ms):
        //    strict serialization guarantees agent report, live catalog, disk store, and latest transcript entry all agree on `build`.
        const
            raceOptsDir = mkDir('race-opts'),
            raceTxDir   = mkDir('race-tx'),
            raceSeat    = createSeat(['--profile', 'opencode', '--delay-first-option-ms', '160'], {
                agentId      : 'seat-race',
                optionsDir   : raceOptsDir,
                transcriptDir: raceTxDir
            });

        expect(await raceSeat.start()).toBe('idle');

        const [firstResult, secondResult] = await Promise.all([
            raceSeat.setOption({actor: OWNER_A, optionId: 'mode', value: 'plan'}),
            raceSeat.setOption({actor: OWNER_A, confirmed: true, optionId: 'mode', value: 'build'})
        ]);

        expect(firstResult).toMatchObject({ok: true, optionId: 'mode', status: 'applied', value: 'plan'});
        expect(secondResult).toMatchObject({ok: true, optionId: 'mode', status: 'applied', value: 'build'});
        expect(raceSeat.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('build');
        expect(loadSeatOptions(path.join(raceOptsDir, 'options.json')).choices.mode).toBe('build');

        const raceReport = await collectReport(raceSeat);

        expect(raceReport.state.mode).toBe('build');

        const raceModeEntries = readTranscript({agentId: 'seat-race', dir: raceTxDir, sessionId: raceSeat.sessionId})
            .entries.filter(e => e.kind === 'config_option' && e.optionId === 'mode');

        expect(raceModeEntries.map(e => e.value)).toEqual(['plan', 'build'])
    });

    test('RA-1: startup restore never makes a seat looser — saved mode "approve" is restored instead of dropping back to agent default "auto"', async () => {
        const
            optionsDir = mkDir('ra1-auto-approve'),
            rpcLog     = path.join(rootDir, 'ra1-restore-rpc.jsonl'),
            service    = createService({'seat-auto': OWNER_A}),
            seat1      = createSeat(['--profile', 'auto-default'], {
                agentId: 'seat-auto',
                optionsDir
            });

        service.registerSeat('seat-auto', seat1);
        expect(await seat1.start()).toBe('idle');

        // Agent starts in its own default mode `auto`
        expect(seat1.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('auto');

        // Choosing unknown mode `approve` at runtime requires confirmation once, then saves to options.json
        const unconfirmedApprove = await service.setSeatOption({agentId: 'seat-auto', optionId: 'mode', value: 'approve'}, ADMIT_A);

        expect(unconfirmedApprove).toMatchObject({
            asked               : {
                command: 'seat-auto: Mode (mode) Auto (auto) -> Approve (approve) — Ask before running tools',
                kind   : 'config_option',
                paths  : []
            },
            ok                  : false,
            requiresConfirmation: true,
            status              : 'confirmation-required'
        });
        expect((await service.setSeatOption({agentId: 'seat-auto', confirmed: true, optionId: 'mode', value: 'approve'}, ADMIT_A)).status).toBe('applied');
        expect(loadSeatOptions(path.join(optionsDir, 'options.json')).choices.mode).toBe('approve');
        await seat1.stop();

        // Restart into a fresh session (agent defaults to `auto` again): startup restore MUST restore `approve`, never drop back to `auto`!
        const seat2 = createSeat(['--profile', 'auto-default', '--rpc-log', rpcLog], {
            agentId: 'seat-auto',
            optionsDir
        });

        expect(await seat2.start()).toBe('idle');
        expect(seat2.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('approve');
        expect(seat2.optionState.pendingConfirmations).toEqual([]);
        expect(seat2.optionState.notices).toEqual([]);

        const report = await collectReport(seat2);

        expect(report.state.mode).toBe('approve');

        const
            rpcs             = readRpcLog(rpcLog),
            restoreIndex     = rpcs.findIndex(r => r.method === 'session/set_config_option' && r.params?.configId === 'mode' && r.params?.value === 'approve'),
            firstPromptIndex = rpcs.findIndex(r => r.method === 'session/prompt');

        expect(restoreIndex).toBeGreaterThan(-1);
        expect(restoreIndex).toBeLessThan(firstPromptIndex);
        await seat2.stop()
    });

    test('RA-3: runtime harmless allowlist — only model, thought_level/reasoning_effort, and KNOWN_ASKING_MODES are free; approval_policy, ask_first, and unknown options require confirmation', async () => {
        const
            optionsDir = mkDir('ra3-allowlist'),
            offlineDir = mkDir('ra3-offline'),
            rpcLog     = path.join(rootDir, 'ra3-rpc.jsonl'),
            service    = createService({'seat-ra3': OWNER_A, 'seat-ra3-offline': OWNER_A}),
            seat       = createSeat(['--profile', 'auto-default', '--rpc-log', rpcLog], {
                agentId: 'seat-ra3',
                optionsDir
            }),
            offline    = createSeat(['--profile', 'auto-default'], {
                agentId   : 'seat-ra3-offline',
                optionsDir: offlineDir
            });

        service.registerSeat('seat-ra3', seat);
        service.registerSeat('seat-ra3-offline', offline);
        expect(await seat.start()).toBe('idle');

        // 1. Free without confirmation: model, thought_level/reasoning_effort, and KNOWN_ASKING_MODES (`plan`)
        expect(await service.setSeatOption({agentId: 'seat-ra3', optionId: 'model',            value: 'vendor/fast-model'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'applied', value: 'vendor/fast-model'});
        expect(await service.setSeatOption({agentId: 'seat-ra3', optionId: 'reasoning_effort', value: 'high'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'applied', value: 'high'});
        expect(await service.setSeatOption({agentId: 'seat-ra3', optionId: 'mode',             value: 'plan'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'applied', value: 'plan'});

        // 2. Uncategorized `approval_policy: 'never'` and boolean `ask_first: false` MUST return confirmation-required
        const
            policyUnconfirmed   = await service.setSeatOption({agentId: 'seat-ra3', optionId: 'approval_policy', value: 'never'}, ADMIT_A),
            askFirstUnconfirmed = await service.setSeatOption({agentId: 'seat-ra3', optionId: 'ask_first',       value: false},   ADMIT_A);

        expect(policyUnconfirmed).toMatchObject({
            asked               : {
                command            : 'seat-ra3: Approval Policy (approval_policy) On Request (on-request) -> Never (never)',
                hasHiddenCharacters: false,
                hiddenCodePoints   : [],
                kind               : 'config_option',
                paths              : [],
                summary            : 'config_option: seat-ra3: Approval Policy (approval_policy) On Request (on-request) -> Never (never)'
            },
            ok                  : false,
            option              : {kind: 'config_option', name: 'Never', optionId: 'approval_policy'},
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-ra3',
            status              : 'confirmation-required'
        });
        expect(askFirstUnconfirmed).toMatchObject({
            asked               : {
                command            : 'seat-ra3: Ask First (ask_first) On (true) -> Off (false)',
                hasHiddenCharacters: false,
                hiddenCodePoints   : [],
                kind               : 'config_option',
                paths              : [],
                summary            : 'config_option: seat-ra3: Ask First (ask_first) On (true) -> Off (false)'
            },
            ok                  : false,
            option              : {kind: 'config_option', name: 'Off', optionId: 'ask_first'},
            reason              : 'oversight-confirmation-required',
            requiresConfirmation: true,
            seatId              : 'seat-ra3',
            status              : 'confirmation-required'
        });

        // Neither unconfirmed option reached the agent; both remain at their safe defaults
        expect(seat.configOptions.find(o => o.id === 'approval_policy')?.currentValue).toBe('on-request');
        expect(seat.configOptions.find(o => o.id === 'ask_first')?.currentValue).toBe(true);
        expect(readRpcLog(rpcLog).filter(r => r.method === 'session/set_config_option' && ['approval_policy', 'ask_first'].includes(r.params?.configId))).toHaveLength(0);

        // Confirmed calls apply cleanly and clear pendingConfirmations
        expect(await service.setSeatOption({agentId: 'seat-ra3', confirmed: true, optionId: 'approval_policy', value: 'never'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'applied', value: 'never'});
        expect(await service.setSeatOption({agentId: 'seat-ra3', confirmed: true, optionId: 'ask_first', value: false}, ADMIT_A))
            .toMatchObject({ok: true, status: 'applied', value: false});
        expect(seat.optionState.pendingConfirmations).toEqual([]);

        // 3. Offline seat uses the same allowlist and identical confirmation-required reply shape
        expect(await service.setSeatOption({agentId: 'seat-ra3-offline', optionId: 'model',            value: 'vendor/fast-model'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'saved-for-next-start'});
        expect(await service.setSeatOption({agentId: 'seat-ra3-offline', optionId: 'reasoning_effort', value: 'high'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'saved-for-next-start'});
        expect(await service.setSeatOption({agentId: 'seat-ra3-offline', optionId: 'mode',             value: 'plan'}, ADMIT_A))
            .toMatchObject({ok: true, status: 'saved-for-next-start'});

        const
            offlinePolicy   = await service.setSeatOption({agentId: 'seat-ra3-offline', optionId: 'approval_policy', value: 'never'}, ADMIT_A),
            offlineAskFirst = await service.setSeatOption({agentId: 'seat-ra3-offline', optionId: 'ask_first',       value: false},   ADMIT_A),
            offlineUnknown  = await service.setSeatOption({agentId: 'seat-ra3-offline', optionId: 'custom_knob',     value: 'fast'},  ADMIT_A);

        expect(Object.keys(offlinePolicy).sort()).toEqual(Object.keys(policyUnconfirmed).sort());
        expect(offlinePolicy).toMatchObject({ok: false, requiresConfirmation: true, seatId: 'seat-ra3-offline', status: 'confirmation-required'});
        expect(offlineAskFirst).toMatchObject({ok: false, requiresConfirmation: true, seatId: 'seat-ra3-offline', status: 'confirmation-required'});
        expect(offlineUnknown).toMatchObject({ok: false, requiresConfirmation: true, seatId: 'seat-ra3-offline', status: 'confirmation-required'});
        await seat.stop()
    })
});
