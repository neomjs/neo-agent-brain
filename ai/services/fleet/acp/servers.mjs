import path                                           from 'node:path';
import {MCP_SERVERS, mcpCatalogFor, resolveMcpMatrix} from '../../../../src/fleet/contract/mcpServers.mjs';
import {MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS}     from '../managedAgentWorkspacePlan.mjs';
import {REMOTE_MCP_CREDENTIAL_ENV_VAR}                from '../mcpServers.mjs';

/**
 * @module ai/services/fleet/acp/servers
 * @summary Pure translation from a Fleet seat's MCP plan to Agent Client Protocol `mcpServers` entries,
 * plus first-prompt institutional working-rules formatting, server usage matching, and secret redaction.
 *
 * No process, no filesystem write, no `AiConfig` read, and no environment lookup lives here: the seat reads
 * deployment addresses from `AiConfig` at its use site and hands resolved coordinates into these pure helpers.
 */

const
    NEO_MCP_NAME_PREFIX = 'neo-mjs-',
    REMOTE_SERVER_KEYS  = new Set(['memory-core', 'knowledge-base']),
    SECRET_HEADER_NAMES = new Set(['authorization', 'proxy-authorization', 'x-api-key']),
    SECRET_ENV_NAMES    = new Set([
        REMOTE_MCP_CREDENTIAL_ENV_VAR,
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'NEO_GITLAB_PAT',
        'NEO_FLEET_BRIDGE_TOKEN',
        'GEMINI_API_KEY',
        'NEO_OPENAI_COMPATIBLE_API_KEY'
    ]);

/**
 * Repository-relative path of the local stdio-to-Streamable-HTTP bridge used when an ACP agent supports
 * `stdio` MCP servers but not `http`.
 * @type {String}
 */
export const BRIDGE_ENTRYPOINT = 'ai/mcp/client/stdioToStreamableHttp.mjs';

/**
 * Canonical URI attached to the institutional working-rules embedded resource block on the first prompt.
 * @type {String}
 */
export const WORKING_RULES_URI = 'neo://institution/working-rules';

/**
 * Canonical server-usage state labels reported by an ACP seat.
 * @type {Readonly<{HANDED_OVER_NOT_USED: String, NONE: String, PARTIALLY_USED: String, USED: String}>}
 */
export const SERVER_USAGE_STATES = Object.freeze({
    HANDED_OVER_NOT_USED: 'handed over, not used',
    NONE                : 'none',
    PARTIALLY_USED      : 'partially used',
    USED                : 'used'
});

/**
 * @summary Normalize a plain `{KEY: value}` record into sorted ACP `EnvVariable[]` entries (`{name, value}`),
 * skipping `undefined`, `null`, and empty values.
 * @param {Object<String, String>|null} [record]
 * @param {Set<String>|null} [allowedKeys=null] Optional allowlist of variable names.
 * @returns {Array<{name: String, value: String}>}
 * @private
 */
function toEnvVariables(record, allowedKeys=null) {
    if (!record || typeof record !== 'object') return [];

    const entries = [];

    for (const key of Object.keys(record).sort()) {
        if (allowedKeys && !allowedKeys.has(key)) continue;

        const value = record[key];

        if (typeof value === 'string' && value.length > 0) {
            entries.push({name: key, value})
        }
    }

    return entries
}

/**
 * @summary Merge multiple ACP `EnvVariable[]` lists in order, keeping the last value for any duplicate `name`.
 * @param {...Array<{name: String, value: String}>} lists
 * @returns {Array<{name: String, value: String}>}
 * @private
 */
function mergeEnvVariables(...lists) {
    const map = new Map();

    for (const list of lists) {
        for (const entry of list || []) {
            if (entry?.name && typeof entry.value === 'string' && entry.value.length > 0) {
                map.set(entry.name, entry.value)
            }
        }
    }

    return [...map.keys()].sort().map(name => ({name, value: map.get(name)}))
}

/**
 * @summary Extract the agent's effective MCP transport support from ACP `initialize` capabilities.
 * Per ACP v1, `stdio` is supported by default unless explicitly disabled (`mcpCapabilities.stdio === false`
 * or `mcp === false`), whereas `http` requires `mcpCapabilities.http === true`.
 * @param {Object|null} [capabilities]
 * @returns {{http: Boolean, stdio: Boolean}}
 */
export function resolveMcpCapabilities(capabilities) {
    const
        mcp      = capabilities?.mcpCapabilities,
        disabled = capabilities?.mcp === false || mcp === false;

    return {
        http : !disabled && mcp?.http === true,
        stdio: !disabled && mcp?.stdio !== false
    }
}

/**
 * @summary Normalize either a `ManagedAgentWorkspacePlan` or a lightweight `{mcpMatrix, forge, resources}` plan
 * into canonical server rows in catalog order.
 * @param {Object} plan Seat MCP plan.
 * @param {Object<String, {url: String}>|null} [resources=null] Optional remote endpoint map (`memory-core`, `knowledge-base`).
 * @returns {Object[]}
 */
export function normalizeServerPlanRows(plan, resources=null) {
    if (!plan || typeof plan !== 'object') {
        throw new TypeError('planToAcpMcpServers requires a seat plan object.')
    }

    if (Array.isArray(plan.mcpServers)) {
        return plan.mcpServers.map(row => ({
            ...row,
            url: row.url || resources?.[row.key]?.url || null
        }))
    }

    const
        forge   = plan.forge ?? plan.agent?.forge ?? 'github',
        catalog = mcpCatalogFor(forge),
        matrix  = resolveMcpMatrix(plan.mcpMatrix ?? null, catalog),
        merged  = {...plan.resources, ...resources};

    return catalog.map(entry => {
        const
            descriptor    = MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[entry.key],
            isPlaneServer = REMOTE_SERVER_KEYS.has(entry.key),
            url           = merged?.[entry.key]?.url ?? null;

        return {
            key               : entry.key,
            name              : `${NEO_MCP_NAME_PREFIX}${entry.key}`,
            enabled           : matrix[entry.key] === true,
            target            : isPlaneServer ? 'tenant' : 'resident',
            transport         : isPlaneServer ? 'streamable-http' : 'stdio',
            entrypoint        : descriptor.entrypoint ?? null,
            url,
            credentialEnvVar  : isPlaneServer ? REMOTE_MCP_CREDENTIAL_ENV_VAR : null,
            runtimeEnv        : [...descriptor.runtimeEnv],
            requiredRuntimeEnv: [...descriptor.requiredRuntimeEnv],
            secretEnv         : [...(descriptor.secretEnv || [])]
        }
    })
}

/**
 * @summary Validate a remote Streamable HTTP URL without embedding secret material in any error.
 * @param {*}      candidate
 * @param {String} serverName
 * @returns {String}
 * @private
 */
function assertHttpServerUrl(candidate, serverName) {
    if (typeof candidate !== 'string' || !candidate.trim()) {
        throw new RangeError(`The seat cannot hand over '${serverName}' because no Streamable HTTP endpoint URL is configured.`)
    }

    let parsed;

    try {
        parsed = new URL(candidate)
    } catch {
        throw new RangeError(`The seat cannot hand over '${serverName}' because its configured endpoint URL is malformed.`)
    }

    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new RangeError(`The seat cannot hand over '${serverName}' because its endpoint URL must be plain http(s) without embedded credentials.`)
    }

    return candidate
}

/**
 * @summary Translate a Fleet seat's MCP plan into ACP v1 `mcpServers` entries for `session/new`, `session/load`,
 * and `session/resume`.
 *
 * Remote Streamable HTTP servers (`memory-core`, `knowledge-base`) become ACP `http` entries when the agent
 * advertises `mcpCapabilities.http: true`, or fall back to a `stdio` bridge (`stdioToStreamableHttp.mjs`) with
 * the bearer token placed strictly in `env` (never in `args`) when the agent supports `stdio` only.
 * Local `stdio` servers (`neural-link`, `github-workflow`, `gitlab-workflow`) receive only their own declared
 * `runtimeEnv` slots; the seat's remote plane token is never copied into local servers.
 * @param {Object} options
 * @param {Object} options.plan `ManagedAgentWorkspacePlan` or `{agentId, forge, mcpMatrix, resources}`.
 * @param {Object|null} [options.capabilities] ACP `agentCapabilities` from `initialize`.
 * @param {String|null} [options.token=null] Seat bearer token for remote Streamable HTTP servers.
 * @param {String|null} [options.agentosRuntimeRoot=null] Absolute path to the installed AgentOS runtime root.
 * @param {String} [options.nodePath=process.execPath] Node executable used for `stdio` MCP servers and the bridge.
 * @param {Object<String, {url: String}>|null} [options.resources=null] Optional resolved remote resource URLs.
 * @param {Object<String, Object<String, String>>|null} [options.envByServer=null] Per-server environment maps keyed by server key.
 * @param {Object<String, String>|null} [options.nodeRuntimeEnv=null] Runtime environment variables required to launch Node children.
 * @param {String|null} [options.agentId=null] Optional seat identity for `NEO_AGENT_IDENTITY` (falls back to `plan.agent?.id` or `plan.agentId`).
 * @returns {Object[]} ACP v1 `mcpServers` entries ready for session setup.
 */
export function planToAcpMcpServers({
    agentId            = null,
    agentosRuntimeRoot = null,
    capabilities       = null,
    envByServer        = null,
    nodePath           = process.execPath,
    nodeRuntimeEnv     = null,
    plan,
    resources          = null,
    token              = null
}) {
    const
        rows    = normalizeServerPlanRows(plan, resources),
        enabled = rows.filter(row => row.enabled);

    if (!enabled.length) return [];

    const
        {http: canHttp, stdio: canStdio} = resolveMcpCapabilities(capabilities),
        names                            = enabled.map(row => row.name).join(', ');

    if (!canHttp && !canStdio) {
        throw new RangeError(`The agent supports neither HTTP nor stdio MCP servers, so the seat cannot hand over ${names}.`)
    }

    const
        stdioOnly = enabled.filter(row => row.transport === 'stdio'),
        seatId    = agentId ?? plan.agent?.id ?? plan.agentId ?? null,
        nodeEnv   = toEnvVariables(nodeRuntimeEnv),
        serverEnv = envByServer ?? plan.envByServer ?? {},
        entries   = [];

    if (!canStdio && stdioOnly.length) {
        throw new RangeError(`The agent does not support stdio MCP servers, so the seat cannot hand over ${stdioOnly.map(row => row.name).join(', ')}.`)
    }

    for (const row of enabled) {
        if (row.transport === 'streamable-http') {
            const url = assertHttpServerUrl(row.url, row.name);

            if (canHttp) {
                entries.push({
                    type   : 'http',
                    name   : row.name,
                    url,
                    headers: typeof token === 'string' && token.length > 0
                        ? [{name: 'Authorization', value: `Bearer ${token}`}]
                        : []
                })
            } else {
                if (typeof agentosRuntimeRoot !== 'string' || !path.isAbsolute(agentosRuntimeRoot)) {
                    throw new RangeError(`The stdio bridge for '${row.name}' requires an absolute agentosRuntimeRoot path.`)
                }

                if (typeof token !== 'string' || token.length === 0) {
                    throw new RangeError(`The stdio bridge for '${row.name}' requires a seat token in the environment.`)
                }

                const tokenEnvVar = row.credentialEnvVar || REMOTE_MCP_CREDENTIAL_ENV_VAR;

                entries.push({
                    name   : row.name,
                    command: nodePath,
                    args   : [
                        path.join(agentosRuntimeRoot, BRIDGE_ENTRYPOINT),
                        '--url',
                        url,
                        '--token-env',
                        tokenEnvVar
                    ],
                    env: mergeEnvVariables(nodeEnv, [{name: tokenEnvVar, value: token}])
                })
            }
        } else {
            if (typeof agentosRuntimeRoot !== 'string' || !path.isAbsolute(agentosRuntimeRoot)) {
                throw new RangeError(`The stdio MCP server '${row.name}' requires an absolute agentosRuntimeRoot path.`)
            }

            const
                descriptor  = MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[row.key],
                entrypoint  = row.entrypoint ?? descriptor?.entrypoint,
                allowedKeys = new Set(row.runtimeEnv ?? descriptor?.runtimeEnv ?? []),
                extraEnv    = toEnvVariables(serverEnv[row.key], allowedKeys),
                identityEnv = seatId && allowedKeys.has('NEO_AGENT_IDENTITY')
                    ? [{name: 'NEO_AGENT_IDENTITY', value: seatId}]
                    : [];

            if (!entrypoint) {
                throw new RangeError(`The stdio MCP server '${row.name}' has no registered entrypoint.`)
            }

            entries.push({
                name   : row.name,
                command: nodePath,
                args   : [
                    path.join(agentosRuntimeRoot, entrypoint),
                    ...(row.key === 'neural-link' ? ['--cwd', agentosRuntimeRoot] : [])
                ],
                env: mergeEnvVariables(nodeEnv, identityEnv, extraEnv)
            })
        }
    }

    return entries
}

/**
 * @summary Build the first-prompt content blocks carrying the institution's working rules.
 * Uses an ACP `resource` embedded-context block when the agent advertises `promptCapabilities.embeddedContext`,
 * and falls back to a universal `text` block otherwise so every ACP v1 agent accepts it.
 * @param {String|null} workingRules Institutional working rules text.
 * @param {Object|null} [capabilities] ACP `agentCapabilities` from `initialize`.
 * @returns {Object[]} Zero or one ACP `ContentBlock`.
 */
export function buildWorkingRulesBlocks(workingRules, capabilities=null) {
    if (typeof workingRules !== 'string' || !workingRules.trim()) return [];

    if (capabilities?.promptCapabilities?.embeddedContext === true) {
        return [{
            type    : 'resource',
            resource: {
                mimeType: 'text/markdown',
                text    : workingRules,
                uri     : WORKING_RULES_URI
            }
        }]
    }

    return [{
        type: 'text',
        text: workingRules
    }]
}

/**
 * @summary Extract public, secret-free metadata for every server handed over to an ACP session.
 * Never retains headers, environment variables, or credentials.
 * @param {Object[]|null} mcpServers Resolved ACP `mcpServers` array.
 * @returns {Array<{key: String, name: String, transport: String}>}
 */
export function describeHandedOverServers(mcpServers) {
    if (!Array.isArray(mcpServers)) return [];

    const byName = new Map(MCP_SERVERS.map(entry => [`${NEO_MCP_NAME_PREFIX}${entry.key}`, entry.key]));

    return mcpServers.filter(entry => typeof entry?.name === 'string' && entry.name.length > 0).map(entry => ({
        key      : byName.get(entry.name) ?? entry.name,
        name     : entry.name,
        transport: entry.type === 'http' ? 'http' : entry.type === 'sse' ? 'sse' : 'stdio'
    }))
}

/**
 * @summary Normalize a server or tool identifier for boundary-safe prefix matching across ACP agents
 * (some agents normalize hyphens to underscores in MCP tool prefixes, e.g. `mcp__neo_mjs_memory_core__add_memory`).
 * @param {String} value
 * @returns {String}
 * @private
 */
function normalizeIdentifier(value) {
    return value.toLowerCase().replace(/-/g, '_')
}

/**
 * @summary Check whether a tool name or title attributes a call to one handed-over MCP server token
 * at a clean delimiter boundary (avoiding substring false positives).
 * @param {String} text
 * @param {String} serverToken
 * @returns {Boolean}
 * @private
 */
function matchesServerToken(text, serverToken) {
    const
        normText  = normalizeIdentifier(text.trim()),
        normToken = normalizeIdentifier(serverToken);

    if (!normText || !normToken) return false;

    const prefixes = [
        `${normToken}__`,
        `${normToken}/`,
        `${normToken}:`,
        `${normToken}.`,
        `mcp__${normToken}__`,
        `mcp_${normToken}_`,
        `mcp:${normToken}:`,
        `mcp/${normToken}/`
    ];

    if (normText === normToken || prefixes.some(prefix => normText.startsWith(prefix))) {
        return true
    }

    return false
}

/**
 * @summary Match a live ACP `tool_call` or `tool_call_update` payload to the handed-over MCP server it invoked,
 * returning that server's canonical handed-over name or `null` for non-MCP / local agent tools.
 * @param {Object|null} update ACP `session/update` `update` payload.
 * @param {Array<{key: String, name: String}>} handedOver Handed-over server descriptors.
 * @returns {String|null}
 */
export function matchCalledMcpServer(update, handedOver) {
    if (!update || !Array.isArray(handedOver) || !handedOver.length) return null;

    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
        return null
    }

    const explicitServer = update.server ?? update._meta?.mcpServer ?? update._meta?.server ?? null;

    if (typeof explicitServer === 'string' && explicitServer.trim()) {
        const
            norm  = normalizeIdentifier(explicitServer.trim()),
            match = handedOver.find(entry => normalizeIdentifier(entry.name) === norm || normalizeIdentifier(entry.key) === norm);

        if (match) return match.name
    }

    for (const candidate of [update.name, update.title]) {
        if (typeof candidate !== 'string' || !candidate.trim()) continue;

        const match = handedOver.find(entry =>
            matchesServerToken(candidate, entry.name) ||
            (entry.key !== entry.name && matchesServerToken(candidate, entry.key))
        );

        if (match) return match.name
    }

    return null
}

/**
 * @summary Build the secret-free server usage report for a seat: which servers were handed over,
 * which the agent actually called, an aggregate state (`"handed over, not used"` when none were
 * called), and whether an updated server/token list is waiting for the next session.
 * @param {Array<{key: String, name: String, transport: String}>} handedOver
 * @param {Map<String, Number>} [calledCounts=new Map()] Map from server `name` to observed call count.
 * @param {Object} [options={}]
 * @param {Boolean} [options.pendingForNextSession=false] True when an updated server/token list waits for the next session.
 * @param {Array<{name: String}>} [options.pendingServers=[]] Public descriptors waiting for the next session.
 * @returns {{called: String[], handedOver: String[], pendingForNextSession: Boolean, pendingServers: String[], servers: Object[], state: String, unused: String[]}}
 */
export function summarizeServerUsage(handedOver, calledCounts=new Map(), {pendingForNextSession=false, pendingServers=[]}={}) {
    const
        servers = (handedOver || []).map(({key, name, transport}) => {
            const
                callCount = calledCounts.get(name) ?? 0,
                called    = callCount > 0;

            return {
                callCount,
                called,
                handedOver: true,
                key,
                name,
                state     : called ? SERVER_USAGE_STATES.USED : SERVER_USAGE_STATES.HANDED_OVER_NOT_USED,
                transport
            }
        }),
        handedOverNames = servers.map(entry => entry.name),
        calledNames     = servers.filter(entry => entry.called).map(entry => entry.name),
        unusedNames     = servers.filter(entry => !entry.called).map(entry => entry.name),
        pending         = Boolean(pendingForNextSession),
        pendingNames    = pending ? (pendingServers || []).map(entry => entry.name) : [];

    let state = SERVER_USAGE_STATES.NONE;

    if (servers.length > 0) {
        if (calledNames.length === 0) {
            state = SERVER_USAGE_STATES.HANDED_OVER_NOT_USED
        } else if (calledNames.length === servers.length) {
            state = SERVER_USAGE_STATES.USED
        } else {
            state = SERVER_USAGE_STATES.PARTIALLY_USED
        }
    }

    return {
        called               : calledNames,
        handedOver           : handedOverNames,
        pendingForNextSession: pending,
        pendingServers       : pendingNames,
        servers,
        state,
        unused               : unusedNames
    }
}

/**
 * @summary Collect all secret values carried inside ACP `mcpServers` headers and secret environment slots,
 * plus any caller-supplied extra secrets, for outbound redaction.
 * @param {Object[]|null} mcpServers
 * @param {Iterable<String>} [extraSecrets=[]]
 * @returns {Set<String>}
 */
export function collectSecretValues(mcpServers, extraSecrets=[]) {
    const secrets = new Set();

    const add = value => {
        if (typeof value !== 'string') return;

        const trimmed = value.trim();

        if (!trimmed) return;

        secrets.add(trimmed);

        if (/^bearer\s+/i.test(trimmed)) {
            const raw = trimmed.replace(/^bearer\s+/i, '').trim();

            if (raw) secrets.add(raw)
        }
    };

    for (const secret of extraSecrets || []) {
        add(secret)
    }

    for (const entry of mcpServers || []) {
        for (const header of entry?.headers || []) {
            if (typeof header?.name === 'string' && SECRET_HEADER_NAMES.has(header.name.toLowerCase())) {
                add(header.value)
            }
        }

        for (const envVar of entry?.env || []) {
            if (typeof envVar?.name === 'string' && SECRET_ENV_NAMES.has(envVar.name)) {
                add(envVar.value)
            }
        }
    }

    return secrets
}

/**
 * @summary Expand an iterable of secret values into deduplicated raw and URI-encoded needles, sorted longest-first.
 * @param {Iterable<String>|null} secrets
 * @returns {String[]}
 * @private
 */
function collectRedactionNeedles(secrets) {
    return [...new Set([...(secrets || [])].filter(s => typeof s === 'string' && s.length > 0).flatMap(s => {
        const encoded = encodeURIComponent(s);

        return encoded !== s ? [s, encoded] : [s]
    }))].sort((a, b) => b.length - a.length)
}

/**
 * @summary Replace every occurrence of `needles` in `input` with `[REDACTED]`.
 * @param {String}   input
 * @param {String[]} needles
 * @returns {String}
 * @private
 */
function scrubStringWithNeedles(input, needles) {
    let output = input;

    for (const needle of needles) {
        if (output.includes(needle)) {
            output = output.split(needle).join('[REDACTED]')
        }
    }

    return output
}

/**
 * @summary Create a streaming string redactor that scrubs secrets even when a secret arrives split
 * across consecutive chunks.
 *
 * After redacting `buffer + chunk` against the active secrets, holds back only the longest trailing
 * suffix that matches a proper non-empty prefix of any active secret needle (zero holdback when no
 * secrets exist or the tail cannot start a secret), emitting all guaranteed-safe text immediately.
 * Call `flush()` at stream boundaries to emit any remaining held suffix cleanly.
 * @param {Function|Iterable<String>} getSecrets Secret iterable or getter returning the current active secrets.
 * @returns {{flush: Function, hasPending: Function, push: Function, reset: Function}}
 */
export function createSecretStreamRedactor(getSecrets) {
    let buffer = '';

    const resolveNeedles = () => collectRedactionNeedles(
        typeof getSecrets === 'function' ? getSecrets() : getSecrets
    );

    return {
        flush() {
            if (!buffer) return '';

            const
                needles = resolveNeedles(),
                output  = needles.length ? scrubStringWithNeedles(buffer, needles) : buffer;

            buffer = '';

            return output
        },

        hasPending() {
            return buffer.length > 0
        },

        push(chunk) {
            if (typeof chunk !== 'string' || !chunk.length) return '';

            const needles = resolveNeedles();

            if (!needles.length) {
                const output = buffer + chunk;

                buffer = '';

                return output
            }

            const
                combined     = buffer + chunk,
                scrubbed     = scrubStringWithNeedles(combined, needles),
                maxNeedleLen = needles[0].length,
                maxCheck     = Math.min(scrubbed.length, maxNeedleLen - 1);

            let holdLen = 0;

            for (let len = maxCheck; len >= 1; len--) {
                const suffix = scrubbed.slice(scrubbed.length - len);

                if (needles.some(needle => needle.length > len && needle.startsWith(suffix))) {
                    holdLen = len;
                    break
                }
            }

            if (holdLen > 0) {
                buffer = scrubbed.slice(scrubbed.length - holdLen);

                return scrubbed.slice(0, scrubbed.length - holdLen)
            }

            buffer = '';

            return scrubbed
        },

        reset() {
            buffer = ''
        }
    }
}

/**
 * @summary Redact every occurrence of `secrets` (raw and URI-encoded forms) from a string, array, or plain object.
 * Leaves non-secret primitives untouched and returns the original string when no secret appears.
 * @param {*} value
 * @param {Iterable<String>} secrets
 * @returns {*}
 */
export function redactSecrets(value, secrets) {
    const needles = collectRedactionNeedles(secrets);

    if (!needles.length) return value;

    const seen = new WeakMap();

    const walk = node => {
        if (typeof node === 'string') return scrubStringWithNeedles(node, needles);
        if (!node || typeof node !== 'object') return node;
        if (seen.has(node)) return seen.get(node);

        if (Array.isArray(node)) {
            const copy = [];

            seen.set(node, copy);

            for (const item of node) {
                copy.push(walk(item))
            }

            return copy
        }

        const copy = {};

        seen.set(node, copy);

        for (const [key, entry] of Object.entries(node)) {
            copy[key] = walk(entry)
        }

        return copy
    };

    return walk(value)
}

/**
 * @summary Returns a shallow copy of a canonical `item_delta` event whose `deltaText`, `item`,
 * and `wireUpdate` text slots carry the redacted stream chunk `text`.
 * @param {Object} templateEvent
 * @param {String} text
 * @returns {Object}
 */
export function replaceStreamEventText(templateEvent, text) {
    const
        wire = templateEvent.wireUpdate,
        item = templateEvent.item;
    let nextWire = wire,
        nextItem = item;

    if (wire && typeof wire === 'object') {
        if (typeof wire.content === 'string') {
            nextWire = {...wire, content: text}
        } else if (wire.content && typeof wire.content === 'object' && !Array.isArray(wire.content) && typeof wire.content.text === 'string') {
            nextWire = {...wire, content: {...wire.content, text}}
        }
    }

    if (item && typeof item === 'object') {
        let nextContent = item.content;

        if (typeof nextContent === 'string') {
            nextContent = text
        } else if (nextContent && typeof nextContent === 'object' && !Array.isArray(nextContent) && typeof nextContent.text === 'string') {
            nextContent = {...nextContent, text}
        }

        nextItem = {...item, content: nextContent, text}
    }

    return {...templateEvent, deltaText: text, ...(nextItem ? {item: nextItem} : {}), wireUpdate: nextWire}
}

/**
 * @summary Reports whether a canonical protocol event is a plain incremental text delta eligible
 * for streaming secret redaction across chunks.
 * @param {Object}  event
 * @param {Boolean} hasSecrets
 * @returns {Boolean}
 */
export function isStreamableTextDelta(event, hasSecrets) {
    return Boolean(
        hasSecrets &&
        (event.type === 'item_change' || event.type === 'item_appear') &&
        (event.itemKind === 'message' || event.itemKind === 'thought') &&
        typeof event.deltaText === 'string' &&
        event.deltaText.length > 0 &&
        !(event.blocks?.length) &&
        !event.replace
    )
}

/**
 * @summary Reports whether `event` continues the active streaming redaction buffer `stream`.
 * @param {Object|null} stream
 * @param {Object}      event
 * @param {String|null} sessionId
 * @param {Boolean}     replay
 * @returns {Boolean}
 */
export function isSameUpdateStream(stream, event, sessionId, replay) {
    return Boolean(
        stream &&
        stream.itemKind === event.itemKind &&
        stream.role === (event.role ?? null) &&
        stream.id === (event.id ?? null) &&
        stream.sessionId === sessionId &&
        stream.replay === replay
    )
}
