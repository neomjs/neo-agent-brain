/**
 * @module ai/services/fleet/acp/quirks/kiro
 * @summary Kiro CLI quirks applied to ACP seats and the standalone walk.
 *
 * Kiro ignores `XDG_CONFIG_HOME` and keeps its global configuration, sign-in state, sessions,
 * and agent state under `~/.kiro` unless `KIRO_HOME` names an absolute profile directory. ACP
 * seats already provide an isolated `XDG_CONFIG_HOME`; pointing `KIRO_HOME` at it keeps two
 * Kiro seats, and the walk on a fresh home, from sharing the operator's Kiro profile.
 */

/**
 * Environment variable Kiro CLI reads for its isolated global profile directory.
 * @type {String}
 */
export const KIRO_HOME_ENV_VAR = 'KIRO_HOME';

/**
 * @summary Sets `KIRO_HOME` from the seat's isolated `XDG_CONFIG_HOME` when the caller did not
 * provide one explicitly, without mutating the caller's environment object.
 * @param {Object} env Shallow-cloned process environment for the ACP child.
 * @returns {Object} Updated environment map.
 */
export function applyKiroQuirks(env) {
    const base = env && typeof env === 'object' ? env : {};

    if (typeof base[KIRO_HOME_ENV_VAR] === 'string' && base[KIRO_HOME_ENV_VAR].trim()) {
        return base
    }

    const isolated = typeof base.XDG_CONFIG_HOME === 'string' && base.XDG_CONFIG_HOME.trim()
        ? base.XDG_CONFIG_HOME.trim()
        : null;

    return isolated ? {...base, [KIRO_HOME_ENV_VAR]: isolated} : base
}
