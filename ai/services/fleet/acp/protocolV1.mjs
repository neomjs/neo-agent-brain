/**
 * @module ai/services/fleet/acp/protocolV1
 * @summary Pure ACP protocol version 1 translator: converts v1 wire notifications and client operations
 * into the single canonical inner event vocabulary consumed by `Connection`, `Seat`, `Transcript`, and `Walk`.
 *
 * Imported only by `Connection.mjs`; no downstream module branches on protocol version.
 */

import {DROPPED_UPDATE_KINDS} from './transcriptParts.mjs';

/**
 * Protocol version implemented by this translator.
 * @type {Number}
 */
export const PROTOCOL_VERSION = 1;

/**
 * In protocol version 1, `session/prompt` resolves only once the agent's turn has finished.
 * @type {Boolean}
 */
export const completesPromptOnResponse = true;

/**
 * Incoming JSON-RPC method used by v1 agents to request permission.
 * @type {String}
 */
export const permissionMethod = 'session/request_permission';

const
    DROPPED_SET = new Set(DROPPED_UPDATE_KINDS),
    CHUNK_KINDS = Object.freeze({
        agent_message_chunk: Object.freeze({itemKind: 'message', role: 'agent'}),
        agent_thought_chunk: Object.freeze({itemKind: 'thought', role: null}),
        user_message_chunk : Object.freeze({itemKind: 'message', role: 'user'})
    });

/**
 * @summary Creates fresh per-connection translator state for one v1 connection.
 * @returns {Object}
 */
export function createState() {
    return {}
}

/**
 * @summary Decodes a v1 `initialize` response (`agentInfo`, `agentCapabilities`, `authMethods`) into
 * the canonical agent metadata shape consumed by `Seat` and `Walk`.
 * @param {Object} answer
 * @returns {{authMethods: Object[], capabilities: Object, info: Object|null, protocolVersion: Number, supportsHttpMcp: Boolean, supportsLoad: Boolean, supportsResume: Boolean}}
 */
export function decodeInitialize(answer) {
    const capabilities = answer?.agentCapabilities ?? {};

    return {
        authMethods    : answer?.authMethods ?? [],
        capabilities,
        info           : answer?.agentInfo ?? null,
        protocolVersion: PROTOCOL_VERSION,
        supportsHttpMcp: Boolean(capabilities.mcpCapabilities?.http),
        supportsLoad   : Boolean(capabilities.loadSession),
        supportsLogout : Boolean(capabilities.auth?.logout != null),
        supportsResume : Boolean(capabilities.sessionCapabilities?.resume)
    }
}

/**
 * @summary Encodes a v1 `initialize` request using `clientInfo` and `clientCapabilities`.
 * @param {Object} data
 * @param {Object} [data.capabilities={}]
 * @param {Object} data.info
 * @returns {{method: String, params: Object}}
 */
export function encodeInitialize({capabilities={}, info}) {
    return {
        method: 'initialize',
        params: {
            clientCapabilities: capabilities,
            clientInfo        : info,
            protocolVersion   : PROTOCOL_VERSION
        }
    }
}

/**
 * @summary Encodes a v1 authentication call (`authenticate`).
 * @param {Object} [params={}]
 * @returns {{method: String, params: Object}}
 */
export function encodeAuthenticate(params={}) {
    return {method: 'authenticate', params}
}

/**
 * @summary Encodes a v1 logout call (`logout`).
 * @param {Object} [params={}]
 * @returns {{method: String, params: Object}}
 */
export function encodeLogout(params={}) {
    return {method: 'logout', params}
}

/**
 * @summary Encodes a v1 turn cancellation notification (`session/cancel`).
 * @param {Object} data
 * @param {String} data.sessionId
 * @returns {{method: String, params: Object}}
 */
export function encodeCancel({sessionId}) {
    return {method: 'session/cancel', params: {sessionId}}
}

/**
 * @summary Encodes a v1 prompt turn (`session/prompt`, completing when the response resolves).
 * @param {Object}   data
 * @param {Object[]} data.content
 * @param {String}   data.sessionId
 * @returns {{completesOnResponse: Boolean, method: String, params: Object}}
 */
export function encodePrompt({content, sessionId}) {
    return {
        completesOnResponse: true,
        method             : 'session/prompt',
        params             : {prompt: content, sessionId}
    }
}

/**
 * @summary Encodes a v1 config option change (`session/set_config_option` for select and boolean
 * options, or legacy `session/set_mode` / `session/set_model` for agents without `configOptions`).
 * @param {Object}         data
 * @param {String}         data.configId
 * @param {String|null}    [data.legacyMethod=null]
 * @param {String}         data.sessionId
 * @param {String|null}    [data.type=null]
 * @param {String|Boolean} data.value
 * @returns {{method: String, params: Object}}
 */
export function encodeSetConfigOption({configId, legacyMethod=null, sessionId, type=null, value}) {
    if (legacyMethod === 'session/set_mode') {
        return {method: 'session/set_mode', params: {modeId: value, sessionId}}
    }

    if (legacyMethod === 'session/set_model') {
        return {method: 'session/set_model', params: {modelId: value, sessionId}}
    }

    if (type === 'boolean' || typeof value === 'boolean') {
        return {
            method: 'session/set_config_option',
            params: {configId, sessionId, type: 'boolean', value: Boolean(value)}
        }
    }

    return {
        method: 'session/set_config_option',
        params: {configId, sessionId, value}
    }
}

/**
 * @summary Encodes a v1 session open or continuation call (`session/resume`, `session/load`, or `session/new`).
 * @param {Object}      data
 * @param {Object}      [data.capabilities]
 * @param {String}      data.cwd
 * @param {Object[]}    [data.mcpServers]
 * @param {String|null} [data.sessionId]
 * @returns {{method: String, params: Object}}
 */
export function encodeSessionOpen({capabilities, cwd, mcpServers, sessionId}) {
    const params = {cwd, mcpServers: mcpServers ?? []};

    if (sessionId && (capabilities?.sessionCapabilities?.resume || capabilities?.loadSession)) {
        return {
            method: capabilities.sessionCapabilities?.resume ? 'session/resume' : 'session/load',
            params: {...params, sessionId}
        }
    }

    return {method: 'session/new', params}
}

/**
 * @summary Reports whether a notification arriving now is a v1 `session/load` history replay.
 * @param {Neo.ai.services.fleet.acp.Connection} connection
 * @returns {Boolean}
 */
export function isReplayNotification(connection) {
    return connection.isWaitingFor('session/load')
}

/**
 * @summary Translates one v1 JSON-RPC notification into zero or more canonical inner events.
 * @param {Object} message
 * @param {String} message.method
 * @param {Object} [message.params]
 * @returns {Object[]}
 */
export function translateNotification({method, params}) {
    if (method === 'auth/url' || method === 'authenticate/url') {
        const url = params?.url ?? params?.verificationUriComplete ?? params?.verificationUri ?? null;

        return typeof url === 'string' && url.trim()
            ? [{sessionId: params?.sessionId ?? null, type: 'auth_url', url: url.trim()}]
            : []
    }

    if (method !== 'session/update' || !params?.update || typeof params.update !== 'object') {
        return []
    }

    const
        {sessionId = null, update} = params,
        kind                       = update.sessionUpdate;

    if (DROPPED_SET.has(kind)) {
        return [{kind, sessionId, type: 'dropped', wireUpdate: update}]
    }

    if (Object.hasOwn(CHUNK_KINDS, kind)) {
        const
            {itemKind, role} = CHUNK_KINDS[kind],
            content          = update.content,
            isText           = typeof content === 'string' || (content?.type === 'text' && typeof content.text === 'string'),
            deltaText        = typeof content === 'string' ? content : (isText ? content.text : '');

        return [{
            blocks        : isText || content == null ? [] : [content],
            contentChanged: true,
            deltaText,
            id            : update.messageId ?? null,
            item          : {
                blocks: isText || content == null ? [] : [content],
                content,
                itemKind,
                role,
                text  : deltaText
            },
            itemKind,
            replace   : false,
            role,
            sessionId,
            type      : 'item_change',
            wireUpdate: update
        }]
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
        return [{
            item      : {...update, itemKind: 'tool_call'},
            itemKind  : 'tool_call',
            sessionId,
            type      : kind === 'tool_call' ? 'item_appear' : 'item_change',
            wireUpdate: update
        }]
    }

    if (kind === 'plan') {
        return [{
            id        : null,
            item      : {entries: update.entries ?? [], itemKind: 'plan', planId: null, planType: 'items'},
            itemKind  : 'plan',
            replace   : true,
            sessionId,
            type      : 'item_change',
            wireUpdate: update
        }]
    }

    if (kind === 'plan_update' && update.plan && typeof update.plan === 'object') {
        const
            {plan}   = update,
            planId   = plan.planId ?? null,
            planType = plan.type ?? 'items',
            item     = planType === 'markdown'
                ? {
                    content : plan.content ?? '',
                    itemKind: 'plan',
                    ...(plan.path != null ? {path: plan.path} : {}),
                    planId,
                    planType
                }
                : {
                    entries : plan.entries ?? [],
                    itemKind: 'plan',
                    planId,
                    planType
                };

        return [{
            id        : planId,
            item,
            itemKind  : 'plan',
            replace   : true,
            sessionId,
            type      : 'item_change',
            wireUpdate: update
        }]
    }

    if (kind === 'plan_removed') {
        const planId = update.planId ?? null;

        return [{
            id        : planId,
            item      : {itemKind: 'plan', planId, removed: true},
            itemKind  : 'plan',
            removed   : true,
            sessionId,
            type      : 'item_remove',
            wireUpdate: update
        }]
    }

    if (kind === 'usage_update') {
        const {sessionUpdate: _ignored, ...usage} = update;

        return [{
            item      : {itemKind: 'usage', usage},
            itemKind  : 'usage',
            sessionId,
            type      : 'item_change',
            wireUpdate: update
        }]
    }

    if (kind === 'config_option_update') {
        return [{
            configOptions: Array.isArray(update.configOptions) ? update.configOptions : [],
            sessionId,
            type         : 'config_options',
            wireUpdate   : update
        }]
    }

    if (kind === 'current_mode_update') {
        return [{
            currentModeId: update.currentModeId ?? null,
            sessionId,
            type         : 'current_mode',
            wireUpdate   : update
        }]
    }

    if (kind === 'session_info_update') {
        return [{
            item      : {itemKind: 'session_info', title: update.title ?? null},
            itemKind  : 'session_info',
            sessionId,
            type      : 'item_change',
            wireUpdate: update
        }]
    }

    const {sessionUpdate: _kind, ...payload} = update;

    return [{
        payload,
        sessionId,
        type      : 'unknown',
        updateKind: kind ?? null,
        wireUpdate: update
    }]
}

/**
 * @summary Translates one incoming v1 agent request into a canonical inner `question` event when recognized.
 * @param {Object} message
 * @param {String} message.method
 * @param {Object} [message.params]
 * @returns {Object|null}
 */
export function translateRequest({method, params}) {
    if (method !== permissionMethod) return null;

    return {
        method,
        options  : params?.options ?? [],
        params   : params ?? {},
        sessionId: params?.sessionId ?? null,
        toolCall : params?.toolCall ?? null,
        type     : 'question'
    }
}
