import fsSync       from 'node:fs';
import path         from 'node:path';

/**
 * @module ai/services/fleet/codexHookLauncher
 * @summary Shared Brain-side contract and fail-closed custody verifier for the version-free
 * host Codex hook launcher materialized by Fleet Manager (`<userData>/brain/hooks/codex-hook-launcher`).
 * Matches the host launcher CLI so Codex `hooks.json` never embeds runtime generation IDs,
 * `wake-artifacts-v1` digests, or inline policy bodies.
 */

const fs               = fsSync.promises;
const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** Subdirectory under `<userData>/brain/` holding the version-free host launcher. */
export const CODEX_HOOK_LAUNCHER_DIR = 'hooks';

/** Fixed executable filename referenced by Codex `hooks.json` across all generations. */
export const CODEX_HOOK_LAUNCHER_NAME = 'codex-hook-launcher';

/** @summary Creates a named custody or binding refusal without falling back. */
function refusal(code, detail, cause) {
    return Object.assign(new Error(`${code}: ${detail}`, cause ? {cause} : undefined), {code})
}

/** @summary Requires one canonical absolute path without NUL bytes or root-only target. */
function absolute(value) {
    return typeof value === 'string' && value.length > 0 && !value.includes('\0') &&
        path.isAbsolute(value) && path.resolve(value) === value && value !== path.parse(value).root
}

/** @summary Escapes one POSIX single-quoted shell argument identically across all generations. */
export function shellQuote(value) {
    return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * @summary Resolves the fixed host launcher path from an explicit hooks, runtime, generation, or brain root directory.
 * @param {Object} options
 * @param {String} [options.hooksDir] Canonical `<userData>/brain/hooks` directory.
 * @param {String} [options.brainRoot] Canonical `<userData>/brain` directory.
 * @param {String} [options.runtimeDirectory] Canonical `<userData>/brain/runtime` directory.
 * @param {String} [options.generationDirectory] Canonical `<userData>/brain/runtime/<generation-id>` directory.
 * @returns {String} Canonical absolute path to `codex-hook-launcher`.
 */
export function resolveCodexHookLauncherPath({hooksDir, brainRoot, runtimeDirectory, generationDirectory} = {}) {
    let parent;

    if (hooksDir !== undefined) {
        if (!absolute(hooksDir)) throw refusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'hooksDir must be a canonical absolute path');
        parent = hooksDir
    } else if (brainRoot !== undefined) {
        if (!absolute(brainRoot)) throw refusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'brainRoot must be a canonical absolute path');
        parent = path.join(brainRoot, CODEX_HOOK_LAUNCHER_DIR)
    } else if (runtimeDirectory !== undefined) {
        if (!absolute(runtimeDirectory)) throw refusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'runtimeDirectory must be a canonical absolute path');
        parent = path.join(path.dirname(runtimeDirectory), CODEX_HOOK_LAUNCHER_DIR)
    } else if (generationDirectory !== undefined) {
        if (!absolute(generationDirectory)) throw refusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'generationDirectory must be a canonical absolute path');
        parent = path.join(path.dirname(path.dirname(generationDirectory)), CODEX_HOOK_LAUNCHER_DIR)
    } else {
        throw refusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'an explicit hooksDir, brainRoot, runtimeDirectory or generationDirectory is required')
    }

    return path.join(parent, CODEX_HOOK_LAUNCHER_NAME)
}

/**
 * @summary Formats the permanently stable Codex `UserPromptSubmit` wake command string.
 * Contains zero generation IDs, zero content digests, and zero replaceable app-bundle paths.
 * @param {Object} options
 * @param {String} options.launcherPath Canonical absolute path to `codex-hook-launcher`.
 * @param {String} options.manifestPath Canonical absolute wake receiver manifest path.
 * @param {String} options.stateDir Canonical absolute wake receiver state directory.
 * @param {String} options.agentId Managed seat identifier.
 * @returns {String} Version-free shell command for Codex `hooks.json`.
 */
export function buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId}) {
    if (![launcherPath, manifestPath, stateDir].every(absolute) ||
        path.basename(launcherPath) !== CODEX_HOOK_LAUNCHER_NAME ||
        typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId)) {
        throw refusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'wake command requires canonical absolute paths and a valid agentId')
    }

    return `${shellQuote(launcherPath)} wake --manifest ${shellQuote(manifestPath)} --state-dir ${shellQuote(stateDir)} --agent-id ${shellQuote(agentId)}`
}

/**
 * @summary Formats the permanently stable Codex `PreToolUse` helper-guard command string.
 * Keeps `fresh-helpers.py` and Fleet's allowed helper models outside Codex's hashed declaration.
 * @param {Object} options
 * @param {String} options.launcherPath Canonical absolute path to `codex-hook-launcher`.
 * @param {String} options.codexHome Canonical absolute Codex home directory.
 * @returns {String} Version-free shell command for Codex `hooks.json`.
 */
export function buildCodexHelperGuardCommand({launcherPath, codexHome}) {
    if (!absolute(launcherPath) || path.basename(launcherPath) !== CODEX_HOOK_LAUNCHER_NAME || !absolute(codexHome)) {
        throw refusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'helper-guard command requires canonical absolute paths')
    }

    return `${shellQuote(launcherPath)} helper-guard --home ${shellQuote(codexHome)} || { echo 'Neo helper policy unavailable; refusing helper call.' >&2; exit 2; }`
}

/**
 * @summary Proves fail-closed owner-only, non-symlink, non-writable custody of the host launcher and its parent directory.
 * Refuses symlinks, foreign owners, hardlinks, writable bits, missing execute bits, or group/world-accessible parents.
 * @param {String} launcherPath Canonical absolute path to `codex-hook-launcher`.
 * @returns {Promise<{path: String, stamp: String}>} Verified path and kernel identity stamp for cheap rechecks.
 */
export async function verifyCodexHookLauncherCustody(launcherPath) {
    if (!absolute(launcherPath) || path.basename(launcherPath) !== CODEX_HOOK_LAUNCHER_NAME) {
        throw refusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher path must be canonical and named codex-hook-launcher')
    }

    const uid = process.getuid(), dir = path.dirname(launcherPath);

    let dirStat;
    try {
        dirStat = await fs.lstat(dir)
    } catch (error) {
        throw refusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher hooks directory is unavailable', error)
    }

    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== uid ||
        (dirStat.mode & 0o077) !== 0 || await fs.realpath(dir) !== dir) {
        throw refusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher hooks directory fails owner-only non-symlink custody')
    }

    let handle;
    try {
        handle = await fs.open(launcherPath, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW)
    } catch (error) {
        throw refusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher executable cannot be opened without following links', error)
    }

    try {
        const before = await handle.stat({bigint: true});
        const mode   = Number(before.mode & 0o777n);

        if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n ||
            (mode & 0o077) !== 0 || (mode & 0o222) !== 0 || (mode & 0o100) === 0) {
            throw refusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher executable fails 0500 owner-only non-writable custody')
        }

        if (await fs.realpath(launcherPath) !== launcherPath) {
            throw refusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher path resolves through a symlink')
        }

        const named = await fs.lstat(launcherPath, {bigint: true});
        const keys  = ['dev', 'ino', 'uid', 'mode', 'size', 'mtimeNs', 'ctimeNs'];

        if (named.isSymbolicLink() || keys.some(key => named[key] !== before[key])) {
            throw refusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher changed during custody verification')
        }

        const stamp = [before.dev, before.ino, before.ctimeNs, before.mtimeNs, before.mode, before.size].join(':');
        return {path: launcherPath, stamp}
    } finally {
        await handle.close()
    }
}

/**
 * @summary Distinguishes an unmaterialized pre-launcher host (both `hooks/` and launcher absent)
 * from any present, partial, or tampered launcher state (which always fails closed).
 * @param {String} launcherPath Canonical absolute candidate path to `codex-hook-launcher`.
 * @returns {Promise<{present: false}|{present: true, path: String, stamp: String}>}
 */
export async function probeCodexHookLauncher(launcherPath) {
    if (!absolute(launcherPath) || path.basename(launcherPath) !== CODEX_HOOK_LAUNCHER_NAME) {
        throw refusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher path must be canonical and named codex-hook-launcher')
    }

    const dir = path.dirname(launcherPath);

    try {
        await fs.lstat(dir)
    } catch (error) {
        if (error.code === 'ENOENT') return {present: false};
        throw refusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher hooks directory cannot be inspected', error)
    }

    const verified = await verifyCodexHookLauncherCustody(launcherPath);
    return {present: true, ...verified}
}

/**
 * @summary Matches only a Fleet-formatted legacy `wake-artifacts-v1` or generation-bound `UserPromptSubmit`
 * wake command targeting this exact seat (`manifestPath`, `stateDir`, `agentId`) so migration onto the
 * version-free host launcher never throws an ambiguous-hook error and never claims foreign commands.
 * @param {String} command Existing `hooks.json` command string.
 * @param {Object} binding Exact seat coordinates (`manifestPath`, `stateDir`, `agentId`).
 * @returns {Boolean}
 */
export function isMigratableLegacyCodexWakeCommand(command, {manifestPath, stateDir, agentId}) {
    if (typeof command !== 'string') return false;

    const prefix = '/usr/bin/env ELECTRON_RUN_AS_NODE=1 ';
    const suffix = ` --manifest ${shellQuote(manifestPath)} --state-dir ${shellQuote(stateDir)} --agent-id ${shellQuote(agentId)}`;

    if (!command.startsWith(prefix) || !command.endsWith(suffix)) return false;

    const middle = command.slice(prefix.length, command.length - suffix.length);
    const args   = [];
    let   index  = 0;

    while (index < middle.length) {
        if (middle[index] !== "'") return false;
        index++;
        let value = '';
        while (index < middle.length) {
            if (middle[index] === "'") {
                if (middle.slice(index, index + 4) === "'\\''") {
                    value += "'";
                    index += 4;
                    continue
                }
                index++;
                break
            }
            value += middle[index++]
        }
        args.push(value);
        if (index < middle.length) {
            if (middle[index] !== ' ') return false;
            index++
        }
    }

    if (args.length !== 2 || !absolute(args[0]) || !absolute(args[1])) return false;

    return /(?:\/wake-artifacts-v1\/[a-f0-9]{64}\/Contents\/Resources\/organism|\/[a-f0-9]{64}\/host\.runtime(?:\/[^/\0]+)*)\/ai\/daemons\/wake\/codexWakeHook\.mjs$/.test(args[1])
}

/**
 * @summary Validates the Codex-specific hook fields on a `primarySession` receiver route config.
 * @param {Object} config `route.adapterConfig.primarySession` object.
 * @returns {Boolean}
 */
export function hasValidPrimarySessionHookFields(config) {
    if (config.family === 'codex-desktop') {
        return absolute(config.hookNodePath) && absolute(config.hookModulePath) &&
            (config.hookLauncherPath === undefined || (absolute(config.hookLauncherPath) && path.basename(config.hookLauncherPath) === CODEX_HOOK_LAUNCHER_NAME))
    }

    return config.hookNodePath === undefined && config.hookModulePath === undefined && config.hookLauncherPath === undefined
}

/**
 * @summary Checks whether a resolved Codex wake route matches a `primarySession` config's hook tuple.
 * @param {Object} route Resolved route (`{nodePath, hookModulePath, launcherPath}`).
 * @param {Object} config `primarySession` config (`{hookNodePath, hookModulePath, hookLauncherPath}`).
 * @returns {Boolean}
 */
export function matchesCodexWakeRouteConfig(route, config) {
    return route.nodePath === config.hookNodePath &&
        route.hookModulePath === config.hookModulePath &&
        (route.launcherPath ?? undefined) === (config.hookLauncherPath ?? undefined)
}
