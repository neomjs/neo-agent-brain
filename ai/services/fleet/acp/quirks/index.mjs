/**
 * @module ai/services/fleet/acp/quirks/index
 * @summary Agent-keyed environment and launch quirks applied to self-owning ACP seats and the
 * standalone ACP walk. Keeps per-vendor protocol defaults isolated in one place rather than
 * scattering agent-name switches across Fleet lifecycle code.
 */

import {applyKiroQuirks} from './kiro.mjs';

export {applyKiroQuirks, KIRO_HOME_ENV_VAR} from './kiro.mjs';

/**
 * Legacy Fleet-owned MCP server keys written into checkout `opencode.jsonc` files before the ACP
 * migration. Disabling them in `OPENCODE_CONFIG_CONTENT` prevents stale checkout rows from booting
 * alongside or overriding the ACP-supplied `mcpServers` list (and keeps switched-off servers off).
 * @type {ReadonlyArray<String>}
 */
export const OPENCODE_LEGACY_MCP_SERVERS = Object.freeze([
    'neo-mjs-memory-core',
    'neo-mjs-knowledge-base',
    'neo-mjs-github-workflow',
    'neo-mjs-neural-link'
]);

const OPENCODE_DISABLED_LEGACY_MCP = Object.freeze(
    Object.fromEntries(OPENCODE_LEGACY_MCP_SERVERS.map(name => [name, Object.freeze({enabled: false})]))
);

/**
 * @summary Merges `permission.edit = 'ask'` and disabled entries (`{enabled: false}`) for the four
 * retired Fleet `opencode.jsonc` MCP server keys into `OPENCODE_CONFIG_CONTENT` without overriding
 * explicit caller-provided keys, so OpenCode routes file writes through ACP permissions and never
 * boots stale checkout MCP rows behind the ACP session's `mcpServers` list.
 * @param {Object} env Shallow-cloned process environment for the ACP child.
 * @returns {Object} Updated environment map.
 * @private
 */
function applyOpenCodeQuirks(env) {
    const raw = env.OPENCODE_CONFIG_CONTENT;

    if (raw == null || String(raw).trim() === '') {
        return {
            ...env,
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
                permission: {edit: 'ask'},
                mcp       : OPENCODE_DISABLED_LEGACY_MCP
            })
        }
    }

    let parsed;

    try {
        parsed = JSON.parse(String(raw))
    } catch {
        return env
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return env
    }

    const next    = {...parsed};
    let   changed = false;

    if (!Object.hasOwn(parsed, 'permission')) {
        next.permission = {edit: 'ask'};
        changed = true
    } else if (parsed.permission && typeof parsed.permission === 'object' && !Array.isArray(parsed.permission) &&
        !Object.hasOwn(parsed.permission, 'edit')) {
        next.permission = {...parsed.permission, edit: 'ask'};
        changed = true
    }

    if (!Object.hasOwn(parsed, 'mcp')) {
        next.mcp = {...OPENCODE_DISABLED_LEGACY_MCP};
        changed = true
    } else if (parsed.mcp && typeof parsed.mcp === 'object' && !Array.isArray(parsed.mcp)) {
        const missing = OPENCODE_LEGACY_MCP_SERVERS.some(name => !Object.hasOwn(parsed.mcp, name));

        if (missing) {
            next.mcp = {...OPENCODE_DISABLED_LEGACY_MCP, ...parsed.mcp};
            changed = true
        }
    }

    return changed ? {...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(next)} : env
}

/**
 * @summary Keeps Kimi Code state, sessions, and terminal-auth credentials inside the seat's
 * isolated home by setting `KIMI_CODE_HOME` from `instanceHome`, `XDG_CONFIG_HOME`, or an
 * explicit isolated `HOME` (as passed by `Walk --fresh-home`) without overriding an explicit
 * caller-provided `KIMI_CODE_HOME`.
 * @param {Object}      env
 * @param {Object}      [context]
 * @param {String|null} [context.instanceHome=null]
 * @returns {Object}
 * @private
 */
function applyKimiCodeQuirks(env, {instanceHome = null} = {}) {
    if (typeof env.KIMI_CODE_HOME === 'string' && env.KIMI_CODE_HOME.trim()) {
        return env
    }

    const candidate = [instanceHome, env.XDG_CONFIG_HOME, env.HOME]
        .find(value => typeof value === 'string' && value.trim());

    return candidate ? {...env, KIMI_CODE_HOME: candidate.trim()} : env
}

/**
 * Frozen registry of per-agent ACP quirk handlers keyed by canonical `acpAgent` identifier.
 * @type {Readonly<Record<String, Function>>}
 */
export const ACP_AGENT_QUIRKS = Object.freeze({
    'kimi-code': applyKimiCodeQuirks,
    kiro       : applyKiroQuirks,
    opencode   : applyOpenCodeQuirks
});

/**
 * @summary Applies any registered vendor quirk defaults for `acpAgent` to a seat's environment
 * without mutating the caller's object or overriding explicit caller-provided settings.
 * @param {Object}      options
 * @param {String|null} [options.acpAgent]     Canonical ACP registry agent identifier.
 * @param {Object}      [options.env={}]       Base environment key/value map for the spawned process.
 * @param {String|null} [options.instanceHome] Optional seat isolated harness home directory.
 * @returns {Object} New environment map with applicable agent quirks applied.
 */
export function applyAcpAgentQuirks({acpAgent = null, env = {}, instanceHome = null} = {}) {
    const base = env && typeof env === 'object' ? {...env} : {};

    if (typeof acpAgent !== 'string') return base;

    const
        key     = acpAgent.trim(),
        handler = key && Object.hasOwn(ACP_AGENT_QUIRKS, key) ? ACP_AGENT_QUIRKS[key] : null;

    return handler ? handler(base, {instanceHome}) : base
}
