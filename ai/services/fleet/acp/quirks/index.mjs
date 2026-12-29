/**
 * @module ai/services/fleet/acp/quirks/index
 * @summary Agent-keyed environment and launch quirks applied to self-owning ACP seats and the
 * standalone ACP walk. Keeps per-vendor protocol defaults isolated in one place rather than
 * scattering agent-name switches across Fleet lifecycle code.
 */

/**
 * @summary Merges `permission.edit = 'ask'` into `OPENCODE_CONFIG_CONTENT` when the caller has not
 * already specified an explicit edit-permission policy, so OpenCode routes file writes through the
 * ACP `session/request_permission` callback instead of silently auto-allowing edits.
 * @param {Object} env Shallow-cloned process environment for the ACP child.
 * @returns {Object} Updated environment map.
 * @private
 */
function applyOpenCodeQuirks(env) {
    const raw = env.OPENCODE_CONFIG_CONTENT;

    if (raw == null || String(raw).trim() === '') {
        return {
            ...env,
            OPENCODE_CONFIG_CONTENT: JSON.stringify({permission: {edit: 'ask'}})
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

    if (parsed.permission && typeof parsed.permission === 'object' && !Array.isArray(parsed.permission)) {
        if (Object.hasOwn(parsed.permission, 'edit')) {
            return env
        }

        return {
            ...env,
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
                ...parsed,
                permission: {
                    ...parsed.permission,
                    edit: 'ask'
                }
            })
        }
    }

    if (Object.hasOwn(parsed, 'permission')) {
        return env
    }

    return {
        ...env,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...parsed,
            permission: {edit: 'ask'}
        })
    }
}

/**
 * Frozen registry of per-agent ACP quirk handlers keyed by canonical `acpAgent` identifier.
 * @type {Readonly<Record<String, Function>>}
 */
export const ACP_AGENT_QUIRKS = Object.freeze({
    opencode: applyOpenCodeQuirks
});

/**
 * @summary Applies any registered vendor quirk defaults for `acpAgent` to a seat's environment
 * without mutating the caller's object or overriding explicit caller-provided settings.
 * @param {Object}      options
 * @param {String|null} [options.acpAgent] Canonical ACP registry agent identifier.
 * @param {Object}      [options.env={}]   Base environment key/value map for the spawned process.
 * @returns {Object} New environment map with applicable agent quirks applied.
 */
export function applyAcpAgentQuirks({acpAgent = null, env = {}} = {}) {
    const base = env && typeof env === 'object' ? {...env} : {};

    if (typeof acpAgent !== 'string') return base;

    const
        key     = acpAgent.trim(),
        handler = key && Object.hasOwn(ACP_AGENT_QUIRKS, key) ? ACP_AGENT_QUIRKS[key] : null;

    return handler ? handler(base) : base
}
