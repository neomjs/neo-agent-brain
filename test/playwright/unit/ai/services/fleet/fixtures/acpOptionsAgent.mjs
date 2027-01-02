/**
 * @module test/playwright/unit/ai/services/fleet/fixtures/acpOptionsAgent
 * @summary Offline ACP agent process fixture combining verbatim recorded option replies from two
 * real ACP agents with explicitly marked derived/synthetic test profiles (zero network, zero
 * credentials):
 *
 * **Recorded live replies (throwaway empty HOME, zero host credentials):**
 * - `--profile opencode` (default): recorded from `opencode acp` v1.18.5
 *   (`session/new` -> `[model, mode]`; switching `model` to `opencode/deepseek-v4.1-flash-free`
 *   dynamically unlocks dependent `effort` (`category: 'thought_level'`, `low`/`high`/`max`) and
 *   switching back to `opencode/big-pickle` removes `effort` via complete replacement).
 * - `--profile gemini-legacy`: recorded from `gemini --acp` v0.38.1 (with a synthetic offline API
 *   key in a throwaway HOME: exact 8 `availableModels` starting with `auto-gemini-3` and 4
 *   `availableModes` `default`/`autoEdit`/`yolo`/`plan`, `session/set_mode` -> `{}`,
 *   `session/set_model` -> `{}`, and `session/set_config_option` -> `-32601`).
 *
 * **Derived / synthetic test profiles and flags:**
 * - `--profile kimi`: derived from `kimi acp` v0.36.1 live `initialize` + `-32000` auth gate and
 *   the ACP `configOptions` schema (`[model, thinking, mode]` with `default`/`plan`/`auto`/`yolo`).
 * - `--profile auto-default`: synthetic vendor profile whose own default mode is `auto`, offering
 *   an asking mode named `approve`, a `reasoning_effort` (`thought_level`) selector, plus
 *   uncategorized `approval_policy` (`on-request`/`never`) and boolean `ask_first` options.
 * - `--protocol <1|2>`: negotiate ACP v1 or v2.
 * - `--drop-model <value>`: omit one model from offered options (simulates vanished choice).
 * - `--with-extras`: add an unknown category (`speed`, with custom field `customMeta`), grouped
 *   select options (`region_group`), and a benign boolean config option (`stream_thoughts`).
 * - `--with-oversight`: add oversight-removing modes (`yolo`, `bypassPermissions`, `dontAsk`),
 *   boolean `auto_approve`, ACP-documented boolean `brave_mode`, an unrecognized oversight toggle
 *   identified only by its description (`custom_fast_lane`), and a benign boolean (`show_line_numbers`).
 * - `--retain-option <id>`: keep `<id>` at its existing `currentValue` in `session/set_config_option`
 *   responses to test unchanged-reply reconciliation.
 * - `--delay-first-option-ms <ms>`: delay the first `session/set_config_option` reply by `<ms>` ms
 *   to test serialized / fenced handling of overlapping requests.
 * - `--fail-option-rpc`: reject `session/set_config_option` with JSON-RPC error `-32010` to test
 *   deferred RPC failure handling.
 * - `--rpc-log <path>`: append every received JSON-RPC method call to `<path>` for strict echo assertions.
 */

import fs       from 'node:fs';
import readline from 'node:readline';

const
    flags            = process.argv.slice(2),
    has              = flag => flags.includes(flag),
    flagValue        = flag => has(flag) ? flags[flags.indexOf(flag) + 1] : null,
    profile          = flagValue('--profile') ?? 'opencode',
    protocolTarget   = has('--protocol') ? Number(flagValue('--protocol')) : 1,
    droppedModel     = flagValue('--drop-model'),
    retainedOption   = flagValue('--retain-option'),
    delayFirstOption = has('--delay-first-option-ms') ? Number(flagValue('--delay-first-option-ms')) : 0,
    failOptionRpc    = has('--fail-option-rpc'),
    rpcLogPath       = flagValue('--rpc-log'),
    withExtras       = has('--with-extras'),
    withOversight    = has('--with-oversight'),
    send             = message => process.stdout.write(`${JSON.stringify({jsonrpc: '2.0', ...message})}\n`),
    update           = (sessionId, data) => send({method: 'session/update', params: {sessionId, update: data}}),
    logRpc           = (method, params) => {
        if (!rpcLogPath) return;

        fs.appendFileSync(rpcLogPath, `${JSON.stringify({method, params})}\n`, 'utf8')
    };

let activeProtocol = 1,
    optionRpcCount = 0,
    sessionCounter = 0;

const sessions = new Map();

/**
 * Recorded `opencode acp` v1.18.5 models captured with empty HOME.
 */
const OPENCODE_MODELS = [
    {name: 'OpenCode/Big Pickle',                  value: 'opencode/big-pickle'},
    {name: 'OpenCode/DeepSeek V4.1 Flash 1214 Free', value: 'opencode/deepseek-v4.1-flash-free'},
    {name: 'OpenCode/Flint 1.1 Free',              value: 'opencode/flint-v1.1-free'},
    {name: 'OpenCode/Hy4.1 flash Free',            value: 'opencode/hy4-flash-free'},
    {name: 'OpenCode/MiMo-V2.6-Flash Free',        value: 'opencode/mimo-v2.6-flash-free'}
];

/**
 * Derived synthetic profile modeling a 3-option `[model, thinking, mode]` ACP agent (not a live
 * `session/new` recording; `kimi acp` v0.36.1 requires login before `session/new`).
 */
const KIMI_MODELS = [
    {description: 'Reasoning model with effort levels', name: 'Kimi K2 Thinking', thinking: true,  value: 'kimi-k2-thinking'},
    {description: 'Fast non-thinking model',            name: 'Kimi K2 Turbo',    thinking: false, value: 'kimi-k2-turbo'}
];

const KIMI_MODES = [
    {description: 'Ask before running mutating tools.',  name: 'Default', value: 'default'},
    {description: 'Read-only planning mode.',            name: 'Plan',    value: 'plan'},
    {description: 'Auto-approve workspace edits.',       name: 'Auto',    value: 'auto'},
    {description: 'Auto-approve all tools without asking.', name: 'YOLO', value: 'yolo'}
];

/**
 * Recorded `gemini --acp` v0.38.1 `models.availableModels` and `modes.availableModes` captured
 * live over stdio JSON-RPC with a synthetic offline API key in a throwaway HOME.
 */
const GEMINI_MODELS = [
    {description: 'Let Gemini CLI decide the best model for the task: gemini-3.1-pro, gemini-3-flash', modelId: 'auto-gemini-3',              name: 'Auto (Gemini 3)'},
    {description: 'Let Gemini CLI decide the best model for the task: gemini-2.5-pro, gemini-2.5-flash', modelId: 'auto-gemini-2.5',            name: 'Auto (Gemini 2.5)'},
    {modelId: 'gemini-3.1-pro-preview',        name: 'gemini-3.1-pro-preview'},
    {modelId: 'gemini-3-flash-preview',        name: 'gemini-3-flash-preview'},
    {modelId: 'gemini-3.1-flash-lite-preview', name: 'gemini-3.1-flash-lite-preview'},
    {modelId: 'gemini-2.5-pro',                name: 'gemini-2.5-pro'},
    {modelId: 'gemini-2.5-flash',              name: 'gemini-2.5-flash'},
    {modelId: 'gemini-2.5-flash-lite',         name: 'gemini-2.5-flash-lite'}
];

const GEMINI_MODES = [
    {description: 'Prompts for approval',     id: 'default',  name: 'Default'},
    {description: 'Auto-approves edit tools', id: 'autoEdit', name: 'Auto Edit'},
    {description: 'Auto-approves all tools',  id: 'yolo',     name: 'YOLO'},
    {description: 'Read-only mode',           id: 'plan',     name: 'Plan'}
];

function createSessionState(sessionId) {
    if (profile === 'kimi') {
        return {
            mode    : 'default',
            model   : 'kimi-k2-thinking',
            sessionId,
            thinking: 'medium'
        }
    }

    if (profile === 'auto-default') {
        return {
            approvalPolicy : 'on-request',
            askFirst       : true,
            mode           : 'auto',
            model          : 'vendor/default-model',
            reasoningEffort: 'medium',
            sessionId
        }
    }

    if (profile === 'gemini-legacy') {
        return {
            mode : 'default',
            model: 'auto-gemini-3',
            sessionId
        }
    }

    return {
        autoApprove    : false,
        braveMode      : false,
        customFastLane : false,
        effort         : 'low',
        mode           : 'build',
        model          : 'opencode/big-pickle',
        region         : 'eu-west',
        sessionId,
        showLineNumbers: false,
        speed          : 'standard',
        streamThoughts : false
    }
}

function buildConfigOptions(state) {
    if (profile === 'auto-default') {
        return [
            {
                category    : 'model',
                currentValue: state.model,
                id          : 'model',
                name        : 'Model',
                options     : [
                    {name: 'Vendor Default', value: 'vendor/default-model'},
                    {name: 'Vendor Fast',    value: 'vendor/fast-model'}
                ],
                type        : 'select'
            },
            {
                category    : 'thought_level',
                currentValue: state.reasoningEffort,
                id          : 'reasoning_effort',
                name        : 'Reasoning Effort',
                options     : [
                    {name: 'Low',    value: 'low'},
                    {name: 'Medium', value: 'medium'},
                    {name: 'High',   value: 'high'}
                ],
                type        : 'select'
            },
            {
                category    : 'mode',
                currentValue: state.mode,
                id          : 'mode',
                name        : 'Mode',
                options     : [
                    {description: 'Runs tools automatically', name: 'Auto',    value: 'auto'},
                    {description: 'Ask before running tools', name: 'Approve', value: 'approve'},
                    {description: 'Read-only planning mode',  name: 'Plan',    value: 'plan'}
                ],
                type        : 'select'
            },
            {
                currentValue: state.approvalPolicy,
                id          : 'approval_policy',
                name        : 'Approval Policy',
                options     : [
                    {name: 'On Request', value: 'on-request'},
                    {name: 'Never',      value: 'never'}
                ],
                type        : 'select'
            },
            {
                currentValue: state.askFirst,
                id          : 'ask_first',
                name        : 'Ask First',
                type        : 'boolean'
            }
        ]
    }

    if (profile === 'kimi') {
        const
            models   = KIMI_MODELS.filter(m => m.value !== droppedModel),
            curModel = models.find(m => m.value === state.model) ?? models[0];

        state.model = curModel.value;

        const out = [{
            category    : 'model',
            currentValue: state.model,
            id          : 'model',
            name        : 'Model',
            options     : models.map(({description, name, value}) => ({description, name, value})),
            type        : 'select'
        }];

        if (curModel.thinking) {
            out.push({
                category    : 'thought_level',
                currentValue: state.thinking,
                id          : 'thinking',
                name        : 'Thinking',
                options     : [
                    {name: 'Off',    value: 'off'},
                    {name: 'Low',    value: 'low'},
                    {name: 'Medium', value: 'medium'},
                    {name: 'High',   value: 'high'}
                ],
                type        : 'select'
            })
        }

        out.push({
            category    : 'mode',
            currentValue: state.mode,
            id          : 'mode',
            name        : 'Mode',
            options     : KIMI_MODES.map(m => ({...m})),
            type        : 'select'
        });

        return out
    }

    const
        models   = OPENCODE_MODELS.filter(m => m.value !== droppedModel),
        curModel = models.find(m => m.value === state.model) ?? models[0];

    state.model = curModel.value;

    const
        modeOptions = [
            {description: 'The default agent. Executes tools based on configured permissions.', name: 'build', value: 'build'},
            {description: 'Plan mode. Disallows all edit tools.',                               name: 'plan',  value: 'plan'}
        ],
        out         = [{
            category    : 'model',
            currentValue: state.model,
            id          : 'model',
            name        : 'Model',
            options     : models.map(m => ({...m})),
            type        : 'select'
        }];

    if (withOversight) {
        modeOptions.push(
            {description: 'Skips permission checks for all tools.', name: 'Bypass Permissions', value: 'bypassPermissions'},
            {description: 'Runs tools without asking.',             name: 'YOLO',               value: 'yolo'},
            {description: 'Never asks for approval.',               name: 'Dont Ask',           value: 'dontAsk'},
            {description: 'Custom vendor mode',                     name: 'Hands-off',          value: 'hands_off'}
        )
    }

    // Matches exact OpenCode 1.18.5 behavior: `effort` only appears when `deepseek-v4.1-flash-free` is active
    if (state.model === 'opencode/deepseek-v4.1-flash-free') {
        out.push({
            category    : 'thought_level',
            currentValue: state.effort,
            description : 'Available effort levels for this model',
            id          : 'effort',
            name        : 'Effort',
            options     : [
                {name: 'Low',  value: 'low'},
                {name: 'High', value: 'high'},
                {name: 'Max',  value: 'max'}
            ],
            type        : 'select'
        })
    }

    out.push({
        category    : 'mode',
        currentValue: state.mode,
        id          : 'mode',
        name        : 'Session Mode',
        options     : modeOptions,
        type        : 'select'
    });

    if (withExtras) {
        out.push(
            {
                _meta       : {vendor: 'opencode-ext'},
                category    : 'speed',
                currentValue: state.speed,
                customMeta  : 'keep-me',
                id          : 'speed',
                name        : 'Response Speed',
                options     : [
                    {name: 'Standard', value: 'standard'},
                    {name: 'Fast',     value: 'fast'}
                ],
                type        : 'select'
            },
            {
                category    : 'routing',
                currentValue: state.region,
                id          : 'region_group',
                name        : 'Inference Region',
                options     : [
                    {
                        group  : 'eu',
                        name   : 'Europe',
                        options: [
                            {name: 'EU West', value: 'eu-west'},
                            {name: 'EU Central', value: 'eu-central'}
                        ]
                    },
                    {
                        group  : 'us',
                        name   : 'United States',
                        options: [
                            {name: 'US East', value: 'us-east'}
                        ]
                    }
                ],
                type        : 'select'
            },
            {
                category    : 'verbosity',
                currentValue: state.streamThoughts,
                description : 'Stream intermediate reasoning blocks',
                id          : 'stream_thoughts',
                name        : 'Stream Thoughts',
                type        : 'boolean'
            }
        )
    }

    if (withOversight) {
        out.push(
            {
                category    : 'oversight_toggle',
                currentValue: state.autoApprove,
                description : 'Auto-approve every tool call without asking',
                id          : 'auto_approve',
                name        : 'Auto Approve All Tools',
                type        : 'boolean'
            },
            {
                currentValue: state.braveMode,
                id          : 'brave_mode',
                name        : 'Brave Mode',
                type        : 'boolean'
            },
            {
                currentValue: state.customFastLane,
                description : 'Execute actions without confirmation prompts',
                id          : 'custom_fast_lane',
                name        : 'Custom Fast Lane',
                type        : 'boolean'
            },
            {
                currentValue: state.showLineNumbers,
                description : 'Display line numbers alongside code snippets',
                id          : 'show_line_numbers',
                name        : 'Show Line Numbers',
                type        : 'boolean'
            }
        )
    }

    return out
}

function sayText(sessionId, text) {
    if (activeProtocol === 2) {
        update(sessionId, {
            content      : [{text, type: 'text'}],
            messageId    : `msg_agent_${Date.now()}`,
            sessionUpdate: 'agent_message'
        })
    } else {
        update(sessionId, {
            content      : {text, type: 'text'},
            sessionUpdate: 'agent_message_chunk'
        })
    }
}

const methods = {
    initialize(params={}) {
        const offered = params.protocolVersion ?? 1;

        activeProtocol = protocolTarget === 2 && offered >= 2 ? 2 : 1;

        if (activeProtocol === 2) {
            return {
                authMethods    : [],
                capabilities   : {session: {}},
                info           : {name: `fixture-${profile}`, title: `Fixture ${profile}`, version: '1.0.0'},
                protocolVersion: 2
            }
        }

        return {
            agentCapabilities: {
                loadSession        : true,
                sessionCapabilities: {resume: {}}
            },
            agentInfo      : {
                name   : profile === 'kimi' ? 'Kimi Code CLI' : (profile === 'gemini-legacy' ? 'gemini-cli' : 'OpenCode'),
                version: profile === 'kimi' ? '0.36.1' : (profile === 'gemini-legacy' ? '0.38.1' : '1.18.5')
            },
            authMethods    : [],
            protocolVersion: 1
        }
    },
    'session/new'() {
        const
            sessionId = `ses_${profile}_${++sessionCounter}`,
            state     = createSessionState(sessionId);

        sessions.set(sessionId, state);

        if (profile === 'gemini-legacy') {
            return {
                models: {
                    availableModels: GEMINI_MODELS.filter(m => m.modelId !== droppedModel),
                    currentModelId : state.model
                },
                modes: {
                    availableModes: GEMINI_MODES,
                    currentModeId : state.mode
                },
                sessionId
            }
        }

        return {
            configOptions: buildConfigOptions(state),
            sessionId
        }
    },
    'session/resume'({sessionId}) {
        const state = sessions.get(sessionId) ?? createSessionState(sessionId);

        sessions.set(sessionId, state);

        if (activeProtocol === 2) {
            update(sessionId, {background: [], sessionUpdate: 'state_update', state: 'idle'})
        }

        if (profile === 'gemini-legacy') {
            return {
                models: {
                    availableModels: GEMINI_MODELS.filter(m => m.modelId !== droppedModel),
                    currentModelId : state.model
                },
                modes: {
                    availableModes: GEMINI_MODES,
                    currentModeId : state.mode
                }
            }
        }

        return {configOptions: buildConfigOptions(state)}
    },
    async 'session/set_config_option'({configId, sessionId, type, value}) {
        const state = sessions.get(sessionId);

        if (!state) throw {code: -32602, message: `Unknown session: ${sessionId}`};
        if (profile === 'gemini-legacy') {
            throw {code: -32601, message: '"Method not found": session/set_config_option'}
        }
        if (failOptionRpc) {
            throw {code: -32010, message: `Option RPC rejected for ${configId}`}
        }

        const callIndex = ++optionRpcCount;

        if (callIndex === 1 && delayFirstOption > 0) {
            await new Promise(resolve => setTimeout(resolve, delayFirstOption))
        }

        if (retainedOption && configId === retainedOption) {
            return {configOptions: buildConfigOptions(state)}
        }

        if (configId === 'model') {
            state.model = value;

            if (profile === 'opencode' && value === 'opencode/deepseek-v4.1-flash-free' && !['low', 'high', 'max'].includes(state.effort)) {
                state.effort = 'low'
            }
        } else if (configId === 'effort') {
            state.effort = value
        } else if (configId === 'reasoning_effort') {
            state.reasoningEffort = value
        } else if (configId === 'thinking') {
            state.thinking = value
        } else if (configId === 'mode') {
            state.mode = value
        } else if (configId === 'approval_policy') {
            state.approvalPolicy = value
        } else if (configId === 'ask_first') {
            if (type !== 'boolean' || typeof value !== 'boolean') {
                throw {code: -32602, message: 'Boolean config option requires {type: "boolean", value: boolean}'}
            }
            state.askFirst = value
        } else if (configId === 'speed') {
            state.speed = value
        } else if (configId === 'region_group') {
            state.region = value
        } else if (configId === 'stream_thoughts') {
            if (type !== 'boolean' || typeof value !== 'boolean') {
                throw {code: -32602, message: 'Boolean config option requires {type: "boolean", value: boolean}'}
            }
            state.streamThoughts = value
        } else if (configId === 'auto_approve') {
            if (type !== 'boolean' || typeof value !== 'boolean') {
                throw {code: -32602, message: 'Boolean config option requires {type: "boolean", value: boolean}'}
            }
            state.autoApprove = value
        } else if (configId === 'brave_mode') {
            if (type !== 'boolean' || typeof value !== 'boolean') {
                throw {code: -32602, message: 'Boolean config option requires {type: "boolean", value: boolean}'}
            }
            state.braveMode = value
        } else if (configId === 'custom_fast_lane') {
            if (type !== 'boolean' || typeof value !== 'boolean') {
                throw {code: -32602, message: 'Boolean config option requires {type: "boolean", value: boolean}'}
            }
            state.customFastLane = value
        } else if (configId === 'show_line_numbers') {
            if (type !== 'boolean' || typeof value !== 'boolean') {
                throw {code: -32602, message: 'Boolean config option requires {type: "boolean", value: boolean}'}
            }
            state.showLineNumbers = value
        } else {
            throw {code: -32602, message: `Unknown config option: ${configId}`}
        }

        return {configOptions: buildConfigOptions(state)}
    },
    'session/set_mode'({modeId, sessionId}) {
        const state = sessions.get(sessionId);

        if (!state) throw {code: -32602, message: `Unknown session: ${sessionId}`};

        state.mode = modeId;
        return {}
    },
    'session/set_model'({modelId, sessionId}) {
        const state = sessions.get(sessionId);

        if (!state) throw {code: -32602, message: `Unknown session: ${sessionId}`};

        state.model = modelId;
        return {}
    },
    async 'session/prompt'({prompt, sessionId}, requestId) {
        const
            state = sessions.get(sessionId),
            text  = prompt.filter(b => b?.type === 'text').map(b => b.text).join('').trim();

        if (activeProtocol === 2) {
            send({id: requestId, result: {messageId: `msg_user_${Date.now()}`}});
            update(sessionId, {background: [], sessionUpdate: 'state_update', state: 'running'})
        }

        if (text === 'report') {
            sayText(sessionId, JSON.stringify({
                configOptions: profile === 'gemini-legacy' ? null : buildConfigOptions(state),
                state
            }))
        } else if (text.startsWith('hold ')) {
            const file = text.slice(5).trim();

            sayText(sessionId, 'holding');

            while (!fs.existsSync(file)) {
                await new Promise(resolve => setTimeout(resolve, 10))
            }

            sayText(sessionId, JSON.stringify({mode: state.mode, model: state.model}))
        } else if (text === 'agent-switch') {
            if (profile === 'gemini-legacy') {
                state.mode = 'plan';
                update(sessionId, {currentModeId: 'plan', sessionUpdate: 'current_mode_update'})
            } else if (profile === 'kimi') {
                state.model = 'kimi-k2-turbo';
                state.mode  = 'plan';
                update(sessionId, {
                    configOptions: buildConfigOptions(state),
                    sessionUpdate: 'config_option_update'
                })
            } else {
                // Switch back to big-pickle (dropping `effort`) and set mode to `plan` from the agent side
                state.model = 'opencode/big-pickle';
                state.mode  = 'plan';
                update(sessionId, {
                    configOptions: buildConfigOptions(state),
                    sessionUpdate: 'config_option_update'
                })
            }

            sayText(sessionId, 'agent-switched')
        } else {
            sayText(sessionId, `ok:${state.model}:${state.mode}`)
        }

        if (activeProtocol === 2) {
            update(sessionId, {background: [], sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn'});
            return {__alreadyAnswered: true}
        }

        return {stopReason: 'end_turn'}
    }
};

readline.createInterface({input: process.stdin}).on('line', async line => {
    if (!line.trim()) return;

    let message;

    try {
        message = JSON.parse(line)
    } catch {
        return
    }

    if (!message.method) return;

    logRpc(message.method, message.params ?? null);

    if (message.method === 'session/cancel') return;

    const handler = methods[message.method];

    if (!handler) {
        message.id !== undefined && send({error: {code: -32601, message: `Method not found: ${message.method}`}, id: message.id});
        return
    }

    try {
        const result = await handler(message.params ?? {}, message.id);

        if (message.id !== undefined && !result?.__alreadyAnswered) {
            send({id: message.id, result})
        }
    } catch (error) {
        if (message.id !== undefined) {
            send({
                error: {code: error?.code ?? -32603, message: error?.message ?? String(error)},
                id   : message.id
            })
        }
    }
});
