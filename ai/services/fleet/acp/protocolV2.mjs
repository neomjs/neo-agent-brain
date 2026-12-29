/**
 * @module ai/services/fleet/acp/protocolV2
 * @summary Pure ACP protocol version 2 translator: converts published v2 wire messages (`initialize`
 * with symmetric `info`/`capabilities`, `session/resume` with `replayFrom` and `replay_complete`,
 * `session/prompt` acceptance with `messageId`, `user_message`/`agent_message`/`agent_thought`
 * upserts and chunks, `tool_call_update`/`tool_call_content_chunk`, `plan_update`/`plan_removed`,
 * idempotent foreground `state_update`, and `auth/login`) into the exact same canonical inner event
 * vocabulary as `protocolV1.mjs`.
 *
 * Imported only by `Connection.mjs`; no downstream module branches on protocol version.
 */

import {DROPPED_UPDATE_KINDS} from './transcriptParts.mjs';

/**
 * Protocol version implemented by this translator.
 * @type {Number}
 */
export const PROTOCOL_VERSION = 2;

/**
 * In protocol version 2, `session/prompt` resolves once the agent inserts the user message and
 * returns `{messageId}`; foreground completion arrives asynchronously via `state_update`.
 * @type {Boolean}
 */
export const completesPromptOnResponse = false;

/**
 * Incoming JSON-RPC method used by v2 agents to request permission.
 * @type {String}
 */
export const permissionMethod = 'session/request_permission';

const
    DROPPED_SET   = new Set(DROPPED_UPDATE_KINDS),
    MESSAGE_KINDS = Object.freeze({
        agent_message      : Object.freeze({isChunk: false, itemKind: 'message', role: 'agent'}),
        agent_message_chunk: Object.freeze({isChunk: true,  itemKind: 'message', role: 'agent'}),
        agent_thought      : Object.freeze({isChunk: false, itemKind: 'thought', role: null}),
        agent_thought_chunk: Object.freeze({isChunk: true,  itemKind: 'thought', role: null}),
        user_message       : Object.freeze({isChunk: false, itemKind: 'message', role: 'user'}),
        user_message_chunk : Object.freeze({isChunk: true,  itemKind: 'message', role: 'user'})
    }),
    LEGACY_CHUNK  = Object.freeze({
        'message:agent': 'agent_message_chunk',
        'message:user' : 'user_message_chunk',
        'thought:null' : 'agent_thought_chunk'
    });

/**
 * @summary Applies an ACP v2 key-level `_meta` patch: omitted keys stay, `null` removes a key,
 * concrete values replace that key, and top-level `null` clears `_meta`.
 * @param {Object|null|undefined} currentMeta
 * @param {*}                     patchValue
 * @returns {*}
 * @private
 */
function applyMetaPatch(currentMeta, patchValue) {
    if (patchValue === undefined) return currentMeta;
    if (patchValue === null)      return null;

    if (typeof patchValue === 'object' && !Array.isArray(patchValue)) {
        const next = currentMeta && typeof currentMeta === 'object' && !Array.isArray(currentMeta)
            ? {...currentMeta}
            : {};

        for (const [key, value] of Object.entries(patchValue)) {
            if (value === undefined) continue;

            if (value === null) {
                delete next[key]
            } else {
                next[key] = value
            }
        }

        return next
    }

    return patchValue
}

/**
 * @summary Flattens a list of ACP content blocks into concatenated text and flat non-text blocks.
 * @param {Array} contentBlocks
 * @returns {{blocks: Object[], text: String}}
 * @private
 */
function summarizeContentBlocks(contentBlocks) {
    const blocks = [];
    let   text   = '';

    for (const block of contentBlocks) {
        if (typeof block === 'string') {
            text += block
        } else if (block && typeof block === 'object') {
            if (block.type === 'text' && typeof block.text === 'string') {
                text += block.text
            } else {
                blocks.push(block)
            }
        }
    }

    return {blocks, text}
}

/**
 * @summary Interprets the optional `background` field of a v2 `state_update`:
 * - Array: empty `[]` means no background work (`false`); non-empty means active (`true`).
 * - Omitted / `null`: background work was not reported on this update (`backgroundReported: false`).
 * @param {*} value
 * @returns {{background: Boolean|null, backgroundItems: Array|null, backgroundReported: Boolean}}
 * @private
 */
function parseBackground(value) {
    if (Array.isArray(value)) {
        return {
            background        : value.length > 0,
            backgroundItems   : value,
            backgroundReported: true
        }
    }

    if (value === undefined || value === null) {
        return {
            background        : null,
            backgroundItems   : null,
            backgroundReported: false
        }
    }

    return {
        background        : Boolean(value),
        backgroundItems   : null,
        backgroundReported: true
    }
}

/**
 * @summary Applies one ACP v2 patch onto an existing item snapshot using the published v2 three-state
 * patch rules:
 * - Omitted (`undefined` or absent key) fields stay unchanged.
 * - Explicit `null` clears the field (for messages, `content: null` or `content: []` clears stored
 *   content blocks).
 * - Any concrete non-null value replaces the field (for whole messages, a `ContentBlock[]` array
 *   replaces all stored blocks cleanly without nesting; top-level `_meta` patches by key).
 * - Chunks (`appendContent: true`) append one `ContentBlock` (messages) or one `ToolCallContent`
 *   item (tool calls) after any existing content.
 * @param {Object|null} current
 * @param {Object}      patch
 * @param {Object}      [options={}]
 * @param {Boolean}     [options.appendContent=false]
 * @param {Boolean}     [options.isMessage=false]
 * @returns {{appendedText: String, blocks: Object[], clearedContent: Boolean, contentChanged: Boolean, item: Object, replacedContent: Boolean}}
 */
export function applyPatch(current, patch, {appendContent=false, isMessage=false}={}) {
    const
        messageMode = isMessage || patch?.messageId != null || current?.messageId != null || Array.isArray(current?.contentBlocks),
        next        = current ? {...current} : {},
        addedBlocks = [];

    if (messageMode) {
        next.contentBlocks = Array.isArray(current?.contentBlocks) ? [...current.contentBlocks] : [];
        next.blocks        = Array.isArray(current?.blocks)        ? [...current.blocks]        : [];
        next.text          = typeof current?.text === 'string'     ? current.text               : ''
    }

    let appendedText    = '',
        clearedContent  = false,
        contentChanged  = false,
        replacedContent = false;

    if (!patch || typeof patch !== 'object') {
        return {appendedText, blocks: addedBlocks, clearedContent, contentChanged, item: next, replacedContent}
    }

    for (const [key, value] of Object.entries(patch)) {
        if (key === 'sessionUpdate' || value === undefined) continue;

        if (key === '_meta') {
            next._meta = applyMetaPatch(next._meta, value);
            continue
        }

        if (key === 'content') {
            if (messageMode) {
                if (appendContent) {
                    if (value != null) {
                        next.contentBlocks.push(value);
                        next.content   = [...next.contentBlocks];
                        contentChanged = true;

                        if (typeof value === 'string') {
                            next.text    += value;
                            appendedText += value
                        } else if (typeof value === 'object') {
                            if (value.type === 'text' && typeof value.text === 'string') {
                                next.text    += value.text;
                                appendedText += value.text
                            } else {
                                next.blocks.push(value);
                                addedBlocks.push(value)
                            }
                        }
                    }
                } else if (value === null || (Array.isArray(value) && value.length === 0)) {
                    next.contentBlocks = [];
                    next.content       = value === null ? null : [];
                    next.text          = '';
                    next.blocks        = [];
                    clearedContent     = true;
                    replacedContent    = true;
                    contentChanged     = true
                } else if (Array.isArray(value)) {
                    const parts = summarizeContentBlocks(value);

                    next.contentBlocks = [...value];
                    next.content       = [...value];
                    next.text          = parts.text;
                    next.blocks        = parts.blocks;
                    replacedContent    = true;
                    contentChanged     = true
                } else {
                    const
                        single = typeof value === 'string' ? {text: value, type: 'text'} : value,
                        parts  = summarizeContentBlocks([single]);

                    next.contentBlocks = [single];
                    next.content       = [single];
                    next.text          = parts.text;
                    next.blocks        = parts.blocks;
                    replacedContent    = true;
                    contentChanged     = true
                }
            } else if (appendContent) {
                if (value != null) {
                    const existing = Array.isArray(next.content) ? [...next.content] : [];

                    existing.push(value);
                    next.content   = existing;
                    contentChanged = true
                }
            } else {
                next.content    = Array.isArray(value) ? [...value] : value;
                clearedContent  = value === null;
                replacedContent = true;
                contentChanged  = true
            }
            continue
        }

        next[key] = value
    }

    return {appendedText, blocks: addedBlocks, clearedContent, contentChanged, item: next, replacedContent}
}

/**
 * @summary Creates fresh per-connection translator state holding id-keyed item snapshots, plans,
 * per-session foreground state, and active history-replay tracking.
 * @returns {{foreground: Map<String, String>, items: Map<String, Object>, plans: Map<String, Object>, replaying: Map<String, Number|String>}}
 */
export function createState() {
    return {
        foreground: new Map(),
        items     : new Map(),
        plans     : new Map(),
        replaying : new Map()
    }
}

/**
 * @summary Decodes a v2 `initialize` response (`info`, `capabilities`, `authMethods`) into the
 * canonical agent metadata shape consumed by `Seat` and `Walk`.
 * @param {Object} answer
 * @returns {{authMethods: Object[], capabilities: Object, info: Object|null, protocolVersion: Number, supportsHttpMcp: Boolean, supportsLoad: Boolean, supportsResume: Boolean}}
 */
export function decodeInitialize(answer) {
    const
        capabilities = answer?.capabilities ?? {},
        hasSession   = capabilities.session != null && typeof capabilities.session === 'object';

    return {
        authMethods    : answer?.authMethods ?? [],
        capabilities,
        info           : answer?.info ?? null,
        protocolVersion: PROTOCOL_VERSION,
        supportsHttpMcp: Boolean(capabilities.session?.mcp?.http != null),
        supportsLoad   : false,
        supportsLogout : Boolean(capabilities.auth?.logout != null),
        supportsResume : hasSession
    }
}

/**
 * @summary Encodes a v2 authentication call (`auth/login`).
 * @param {Object} [params={}]
 * @returns {{method: String, params: Object}}
 */
export function encodeAuthenticate(params={}) {
    return {method: 'auth/login', params}
}

/**
 * @summary Encodes a v2 logout call (`auth/logout`).
 * @param {Object} [params={}]
 * @returns {{method: String, params: Object}}
 */
export function encodeLogout(params={}) {
    return {method: 'auth/logout', params}
}

/**
 * @summary Encodes a v2 turn cancellation notification (`session/cancel`).
 * @param {Object} data
 * @param {String} data.sessionId
 * @returns {{method: String, params: Object}}
 */
export function encodeCancel({sessionId}) {
    return {method: 'session/cancel', params: {sessionId}}
}

/**
 * @summary Encodes a v2 `initialize` request using the published symmetric `info` and `capabilities` fields.
 * @param {Object} data
 * @param {Object} [data.capabilities={}]
 * @param {Object} data.info
 * @returns {{method: String, params: Object}}
 */
export function encodeInitialize({capabilities={}, info}) {
    return {
        method: 'initialize',
        params: {
            capabilities,
            info,
            protocolVersion: PROTOCOL_VERSION
        }
    }
}

/**
 * @summary Encodes a v2 prompt turn (`session/prompt`, which resolves with `{messageId}` on
 * insertion while foreground progress and completion arrive via `state_update`).
 * @param {Object}   data
 * @param {Object[]} data.content
 * @param {String}   data.sessionId
 * @returns {{completesOnResponse: Boolean, method: String, params: Object}}
 */
export function encodePrompt({content, sessionId}) {
    return {
        completesOnResponse: false,
        method             : 'session/prompt',
        params             : {prompt: content, sessionId}
    }
}

/**
 * @summary Encodes a v2 config option change (`session/set_config_option` for select and boolean
 * options, or legacy `session/set_mode` / `session/set_model` when needed).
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
 * @summary Encodes a v2 session open or continuation call. When the agent advertises
 * `capabilities.session` (which guarantees baseline `session/resume` support in v2) and a
 * retained `sessionId` is provided, emits `session/resume` with the optional `replayFrom` cursor;
 * otherwise emits `session/new`.
 * @param {Object}      data
 * @param {Object}      [data.capabilities]
 * @param {String}      data.cwd
 * @param {Object[]}    [data.mcpServers]
 * @param {Object|null} [data.replayFrom]
 * @param {String|null} [data.sessionId]
 * @returns {{method: String, params: Object}}
 */
export function encodeSessionOpen({capabilities, cwd, mcpServers, replayFrom, sessionId}) {
    const
        hasSession = capabilities?.session != null && typeof capabilities.session === 'object',
        params     = {cwd, ...(mcpServers !== undefined ? {mcpServers: mcpServers ?? []} : {})};

    if (sessionId && hasSession) {
        return {
            method: 'session/resume',
            params: {
                ...params,
                sessionId,
                ...(replayFrom != null ? {replayFrom} : {})
            }
        }
    }

    return {method: 'session/new', params}
}

/**
 * @summary Reports whether a notification arriving now belongs to an active v2 history replay
 * (requested via `session/resume` with a non-null `replayFrom` cursor and not yet closed by
 * `replay_complete`).
 * @param {Neo.ai.services.fleet.acp.Connection} connection
 * @param {Object}                               [params]
 * @param {Object}                               [state]
 * @returns {Boolean}
 */
export function isReplayNotification(connection, params, state) {
    if (params?.update?.sessionUpdate === 'replay_complete') return false;
    if (params?.replay) return true;

    const sessionId = params?.sessionId ?? null;

    return Boolean(sessionId && state?.replaying?.has(sessionId))
}

/**
 * @summary Records the start of an outgoing v2 request that requests history replay so notifications
 * arriving before `replay_complete` are marked `replay: true`.
 * @param {Object}        data
 * @param {Number|String} data.id
 * @param {String}        data.method
 * @param {Object}        [data.params]
 * @param {Object}        state
 */
export function onRequestStart({id, method, params}, state) {
    if (method === 'session/resume' && params?.replayFrom != null && params?.sessionId) {
        state.replaying.set(params.sessionId, id)
    }
}

/**
 * @summary Clears active history-replay tracking when the matching `session/resume` request settles
 * (covering failed or truncated resumes where `replay_complete` did not arrive).
 * @param {Object}        data
 * @param {Number|String} data.id
 * @param {String}        data.method
 * @param {Object}        [data.params]
 * @param {Object}        state
 */
export function onRequestEnd({id, method, params}, state) {
    if (method === 'session/resume' && params?.sessionId && state.replaying.get(params.sessionId) === id) {
        state.replaying.delete(params.sessionId)
    }
}

/**
 * @summary Translates one v2 JSON-RPC notification into zero or more canonical inner events.
 * @param {Object} message
 * @param {String} message.method
 * @param {Object} [message.params]
 * @param {Object} [state=createState()]
 * @returns {Object[]}
 */
export function translateNotification({method, params}, state=createState()) {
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

    if (kind === 'replay_complete') {
        sessionId && state.replaying?.delete(sessionId);

        return [{sessionId, type: 'replay_complete', wireUpdate: update}]
    }

    if (kind === 'state_update') {
        const
            phase      = update.state ?? null,
            bg         = parseBackground(update.background),
            sessionKey = sessionId ?? '',
            prev       = state.foreground.get(sessionKey) ?? 'idle';

        if (phase === 'running') {
            state.foreground.set(sessionKey, 'running');

            if (prev === 'idle' || prev === 'unknown') {
                return [{...bg, sessionId, state: 'running', type: 'turn_start', wireUpdate: update}]
            }

            if (prev === 'requires_action' || bg.backgroundReported) {
                return [{...bg, previousState: prev, sessionId, state: 'running', type: 'foreground_state', wireUpdate: update}]
            }

            return []
        }

        if (phase === 'requires_action' || phase === 'unknown') {
            state.foreground.set(sessionKey, phase);

            return [{...bg, previousState: prev, sessionId, state: phase, type: 'foreground_state', wireUpdate: update}]
        }

        if (phase === 'idle') {
            state.foreground.set(sessionKey, 'idle');

            if (prev === 'running' || prev === 'requires_action') {
                return [{
                    ...bg,
                    error     : update.error ?? null,
                    sessionId,
                    state     : 'idle',
                    stopReason: update.stopReason ?? null,
                    type      : 'turn_end',
                    usage     : update.usage ?? null,
                    wireUpdate: update
                }]
            }

            return bg.backgroundReported
                ? [{...bg, previousState: prev, sessionId, state: 'idle', stopReason: update.stopReason ?? null, type: 'foreground_state', wireUpdate: update}]
                : []
        }

        const {sessionUpdate: _kind, ...payload} = update;

        return [{
            payload,
            sessionId,
            type      : 'unknown',
            updateKind: kind,
            wireUpdate: update
        }]
    }

    if (Object.hasOwn(MESSAGE_KINDS, kind)) {
        const
            spec       = MESSAGE_KINDS[kind],
            messageId  = update.messageId ?? null,
            storageKey = messageId != null ? `msg:${sessionId ?? ''}:${spec.itemKind}:${spec.role ?? 'none'}:${messageId}` : null,
            previous   = storageKey ? state.items.get(storageKey) ?? null : null,
            applied    = applyPatch(previous, update, {appendContent: spec.isChunk, isMessage: true}),
            item       = {
                ...applied.item,
                ...(messageId != null ? {id: messageId, messageId} : {}),
                itemKind: spec.itemKind,
                role    : spec.role
            };

        storageKey && state.items.set(storageKey, item);

        const
            legacyKind = LEGACY_CHUNK[`${spec.itemKind}:${spec.role}`] ?? 'agent_message_chunk',
            replace    = Boolean(previous && applied.replacedContent),
            deltaText  = spec.isChunk
                ? applied.appendedText
                : (applied.contentChanged ? item.text : ''),
            blocks     = spec.isChunk
                ? applied.blocks
                : (applied.contentChanged ? [...item.blocks] : []),
            wireUpdate = blocks.length && !deltaText
                ? {content: blocks[0], sessionUpdate: legacyKind}
                : {content: {text: deltaText, type: 'text'}, sessionUpdate: legacyKind};

        return [{
            blocks,
            cleared       : applied.clearedContent,
            contentChanged: applied.contentChanged,
            deltaText,
            id            : messageId,
            item,
            itemKind      : spec.itemKind,
            replace,
            role          : spec.role,
            sessionId,
            type          : previous ? 'item_change' : 'item_appear',
            wireUpdate
        }]
    }

    if (kind === 'tool_call_update' || kind === 'tool_call_content_chunk') {
        const
            toolCallId = update.toolCallId ?? null,
            storageKey = toolCallId != null ? `tool:${sessionId ?? ''}:${toolCallId}` : null,
            previous   = storageKey ? state.items.get(storageKey) ?? null : null,
            applied    = applyPatch(previous, update, {appendContent: kind === 'tool_call_content_chunk', isMessage: false}),
            item       = {...applied.item, itemKind: 'tool_call', toolCallId};

        storageKey && state.items.set(storageKey, item);

        const wireUpdate = {
            ...item,
            sessionUpdate: previous ? 'tool_call_update' : 'tool_call'
        };

        delete wireUpdate.itemKind;

        return [{
            id      : toolCallId,
            item,
            itemKind: 'tool_call',
            replace : true,
            sessionId,
            type    : previous ? 'item_change' : 'item_appear',
            wireUpdate
        }]
    }

    if (kind === 'plan_update' && update.plan && typeof update.plan === 'object') {
        const
            {plan}   = update,
            planId   = plan.planId ?? null,
            planKey  = planId != null ? `plan:${sessionId ?? ''}:${planId}` : null,
            previous = planKey ? state.plans.get(planKey) ?? null : null,
            planType = plan.type ?? 'items',
            item     = planType === 'markdown'
                ? {
                    content : plan.content ?? '',
                    itemKind: 'plan',
                    ...(plan.path != null ? {path: plan.path} : {}),
                    planId,
                    planType
                }
                : planType === 'items'
                    ? {
                        entries : plan.entries ?? [],
                        itemKind: 'plan',
                        planId,
                        planType
                    }
                    : {
                        ...plan,
                        itemKind: 'plan',
                        planId,
                        planType
                    };

        planKey && state.plans.set(planKey, item);

        return [{
            id        : planId,
            item,
            itemKind  : 'plan',
            replace   : Boolean(previous),
            sessionId,
            type      : previous ? 'item_change' : 'item_appear',
            wireUpdate: update
        }]
    }

    if (kind === 'plan_removed') {
        const
            planId  = update.planId ?? null,
            planKey = planId != null ? `plan:${sessionId ?? ''}:${planId}` : null;

        planKey && state.plans.delete(planKey);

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
        const
            storageKey = `usage:${sessionId ?? ''}`,
            previous   = state.items.get(storageKey) ?? null,
            applied    = applyPatch(previous, update, {isMessage: false});

        state.items.set(storageKey, applied.item);

        return [{
            item      : {itemKind: 'usage', usage: {...applied.item}},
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
 * @summary Translates one incoming v2 agent request (`session/request_permission`, separating
 * prompt `title`/`description` from `subject`) into the canonical inner `question` event.
 * @param {Object} message
 * @param {String} message.method
 * @param {Object} [message.params]
 * @returns {Object|null}
 */
export function translateRequest({method, params}) {
    if (method !== permissionMethod) return null;

    const subject  = params?.subject ?? null;
    let   toolCall = null;

    if (subject?.type === 'tool_call') {
        toolCall = subject.toolCall ?? null
    } else if (subject?.type === 'command') {
        toolCall = {
            command: subject.command,
            cwd    : subject.cwd,
            kind   : 'execute',
            ...(subject.terminalId != null ? {terminalId: subject.terminalId} : {}),
            ...(subject.toolCallId != null ? {toolCallId: subject.toolCallId} : {})
        }
    } else if (params?.toolCall != null) {
        toolCall = params.toolCall
    }

    return {
        description: params?.description ?? null,
        method,
        options    : params?.options ?? [],
        params     : params ?? {},
        sessionId  : params?.sessionId ?? null,
        subject,
        title      : params?.title ?? null,
        toolCall,
        type       : 'question'
    }
}
