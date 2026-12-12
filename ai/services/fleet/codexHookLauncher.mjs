import {createHash}      from 'node:crypto';
import fsSync            from 'node:fs';
import path              from 'node:path';
import {withOutboxLock}  from '../../daemons/wake/outboxLock.mjs';
import {writeFileAtomic} from '../shared/atomicFileWrite.mjs';

/**
 * @module ai/services/fleet/codexHookLauncher
 * @summary Shared Brain-side contract, fail-closed custody verifier, and locked `hooks.json` I/O
 * for the version-free host Codex hook launcher materialized by Fleet Manager
 * (`<userData>/brain/hooks/codex-hook-launcher`). Keeps Codex `hooks.json` free of runtime
 * generation IDs, `wake-artifacts-v1` digests, and inline policy bodies.
 */

const fs               = fsSync.promises;
const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const SHA256_PATTERN   = /^[a-f0-9]{64}$/u;
const LEGACY_PAIR_RE   = /^'((?:[^']|'\\'')+)' '((?:[^']|'\\'')+)'$/;
const LEGACY_HOOK_RE   = /(?:\/wake-artifacts-v1\/[a-f0-9]{64}\/Contents\/Resources\/organism|\/[a-f0-9]{64}\/host\.runtime(?:\/[^/\0]+)*)\/ai\/daemons\/wake\/codexWakeHook\.mjs$/;

/** Subdirectory under `<userData>/brain/` holding the version-free host launcher. */
export const CODEX_HOOK_LAUNCHER_DIR = 'hooks';

/** Fixed executable filename referenced by Codex `hooks.json` across all generations. */
export const CODEX_HOOK_LAUNCHER_NAME = 'codex-hook-launcher';

/** @summary Creates a typed Codex hook custody, binding, or approval refusal. */
export function hookRefusal(code, detail, cause) {
    const message = code.startsWith('CODEX_HOOK_LAUNCHER_') ? `${code}: ${detail}` : detail;
    return Object.assign(new Error(message, cause ? {cause} : undefined), {code, isCodexHookRefusal: true})
}

/** @summary Requires one canonical absolute path without NUL bytes or a root-only target. */
export function isCanonicalPath(value) {
    return typeof value === 'string' && value.length > 0 && !value.includes('\0') &&
        path.isAbsolute(value) && path.resolve(value) === value && value !== path.parse(value).root
}

/** @summary Escapes one POSIX single-quoted shell argument identically across all generations. */
export function shellQuote(value) {
    return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * @summary Resolves the fixed host launcher path from an explicit hooks, brain, runtime, or generation directory.
 * @param {Object} [options]
 * @returns {String} Canonical absolute path to `codex-hook-launcher`.
 */
export function resolveCodexHookLauncherPath({hooksDir, brainRoot, runtimeDirectory, generationDirectory} = {}) {
    const candidates = [
        ['hooksDir',            hooksDir,            v => v],
        ['brainRoot',           brainRoot,           v => path.join(v, CODEX_HOOK_LAUNCHER_DIR)],
        ['runtimeDirectory',    runtimeDirectory,    v => path.join(path.dirname(v), CODEX_HOOK_LAUNCHER_DIR)],
        ['generationDirectory', generationDirectory, v => path.join(path.dirname(path.dirname(v)), CODEX_HOOK_LAUNCHER_DIR)]
    ];
    const match = candidates.find(([, value]) => value !== undefined);
    if (!match) {
        throw hookRefusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'an explicit hooksDir, brainRoot, runtimeDirectory or generationDirectory is required')
    }
    const [name, value, toDir] = match;
    if (!isCanonicalPath(value)) {
        throw hookRefusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', `${name} must be a canonical absolute path`)
    }
    return path.join(toDir(value), CODEX_HOOK_LAUNCHER_NAME)
}

/** @summary Resolves and custody-verifies the host Codex hook launcher when materialized beside an installed runtime. */
export async function resolveInstalledCodexHookLauncher(installedRuntime) {
    const generationDirectory = installedRuntime?.generation?.directory;
    if (!generationDirectory) return null;
    const expectedSha256 = installedRuntime?.generation?.codexHookLauncherSha256 ?? null;
    const probed         = await probeCodexHookLauncher(resolveCodexHookLauncherPath({generationDirectory}), {expectedSha256});
    return probed.present ? probed.path : null
}

/** @summary Formats the permanently stable Codex `UserPromptSubmit` wake command string. */
export function buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId}) {
    if (![launcherPath, manifestPath, stateDir].every(isCanonicalPath) ||
        path.basename(launcherPath) !== CODEX_HOOK_LAUNCHER_NAME ||
        typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId)) {
        throw hookRefusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'wake command requires canonical absolute paths and a valid agentId')
    }
    return `${shellQuote(launcherPath)} wake --manifest ${shellQuote(manifestPath)} --state-dir ${shellQuote(stateDir)} --agent-id ${shellQuote(agentId)}`
}

/** @summary Formats the permanently stable Codex `PreToolUse` helper-guard command string. */
export function buildCodexHelperGuardCommand({launcherPath, codexHome}) {
    if (!isCanonicalPath(launcherPath) || path.basename(launcherPath) !== CODEX_HOOK_LAUNCHER_NAME || !isCanonicalPath(codexHome)) {
        throw hookRefusal('CODEX_HOOK_LAUNCHER_BINDING_INVALID', 'helper-guard command requires canonical absolute paths')
    }
    return `${shellQuote(launcherPath)} helper-guard --home ${shellQuote(codexHome)} || { echo 'Neo helper policy unavailable; refusing helper call.' >&2; exit 2; }`
}

/** @summary The launcher knows the Fleet id. It need not infer a mailbox principal from that id. */
export function codexWakePullPath(stateDir, agentId) {
    if (!isCanonicalPath(stateDir) || typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId)) {
        throw new Error('Invalid Codex wake pull address')
    }
    return path.join(stateDir, 'primary-sessions', agentId + '.codex-pull.json')
}

/** @summary Skip the sealed launcher and all Brain imports on tool completions without an outstanding pull. */
export function buildCodexWakePullCommand(binding) {
    const file = codexWakePullPath(binding.stateDir, binding.agentId);
    return `if [ -f ${shellQuote(file)} ]; then ${buildCodexWakeHookCommand(binding)}; fi`
}

/**
 * @summary Proves fail-closed owner-only, non-symlink, non-writable custody (and optional package SHA-256 identity)
 * of the host launcher and its parent directory on the same open descriptor without TOCTOU drift.
 * @param {String} launcherPath Canonical absolute path to `codex-hook-launcher`.
 * @param {Object} [options]
 * @param {String|null} [options.expectedSha256=null] Sealed package-owned 64-hex SHA-256 digest of the launcher bytes.
 * @returns {Promise<{path: String, stamp: String, sha256: String}>} Verified path, kernel identity stamp, and SHA-256 digest.
 */
export async function verifyCodexHookLauncherCustody(launcherPath, {expectedSha256 = null} = {}) {
    const fail = (detail, cause) => hookRefusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', detail, cause);
    if (!isCanonicalPath(launcherPath) || path.basename(launcherPath) !== CODEX_HOOK_LAUNCHER_NAME) {
        throw fail('launcher path must be canonical and named codex-hook-launcher')
    }
    if (expectedSha256 !== null && (typeof expectedSha256 !== 'string' || !SHA256_PATTERN.test(expectedSha256))) {
        throw fail('expected launcher sha256 digest is invalid')
    }
    const uid = process.getuid(), dir = path.dirname(launcherPath);

    let dirStat;
    try { dirStat = await fs.lstat(dir) } catch (error) { throw fail('launcher hooks directory is unavailable', error) }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== uid ||
        (dirStat.mode & 0o077) !== 0 || await fs.realpath(dir) !== dir) {
        throw fail('launcher hooks directory fails owner-only non-symlink custody')
    }

    let handle;
    try {
        handle = await fs.open(launcherPath, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW)
    } catch (error) {
        throw fail('launcher executable cannot be opened without following links', error)
    }
    try {
        const before = await handle.stat({bigint: true}), mode = Number(before.mode & 0o777n);
        if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n ||
            (mode & 0o077) !== 0 || (mode & 0o222) !== 0 || (mode & 0o100) === 0) {
            throw fail('launcher executable fails 0500 owner-only non-writable custody')
        }
        if (await fs.realpath(launcherPath) !== launcherPath) throw fail('launcher path resolves through a symlink');

        const bytes  = await handle.readFile();
        const sha256 = createHash('sha256').update(bytes).digest('hex');

        const named = await fs.lstat(launcherPath, {bigint: true});
        if (named.isSymbolicLink() || ['dev', 'ino', 'uid', 'mode', 'size', 'mtimeNs', 'ctimeNs'].some(k => named[k] !== before[k])) {
            throw fail('launcher changed during custody verification')
        }
        if (expectedSha256 !== null && sha256 !== expectedSha256) {
            throw fail('launcher executable bytes do not match the sealed package identity')
        }
        return {path: launcherPath, stamp: [before.dev, before.ino, before.ctimeNs, before.mtimeNs, before.mode, before.size].join(':'), sha256}
    } finally {
        await handle.close()
    }
}

/**
 * @summary Distinguishes an unmaterialized pre-launcher host from any present, partial, or tampered launcher state.
 * @param {String} launcherPath Canonical absolute candidate path to `codex-hook-launcher`.
 * @param {Object} [options]
 * @param {String|null} [options.expectedSha256=null] Optional sealed package-owned SHA-256 digest to enforce.
 * @returns {Promise<{present: false}|{present: true, path: String, stamp: String, sha256: String}>}
 */
export async function probeCodexHookLauncher(launcherPath, {expectedSha256 = null} = {}) {
    if (!isCanonicalPath(launcherPath) || path.basename(launcherPath) !== CODEX_HOOK_LAUNCHER_NAME) {
        throw hookRefusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher path must be canonical and named codex-hook-launcher')
    }
    try {
        await fs.lstat(path.dirname(launcherPath))
    } catch (error) {
        if (error.code === 'ENOENT') return {present: false};
        throw hookRefusal('CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN', 'launcher hooks directory cannot be inspected', error)
    }
    return {present: true, ...(await verifyCodexHookLauncherCustody(launcherPath, {expectedSha256}))}
}

/** @summary Matches only a Fleet-formatted legacy `wake-artifacts-v1` or generation-bound wake command targeting this seat. */
export function isMigratableLegacyCodexWakeCommand(command, {manifestPath, stateDir, agentId}) {
    if (typeof command !== 'string') return false;
    const prefix = '/usr/bin/env ELECTRON_RUN_AS_NODE=1 ';
    const suffix = ` --manifest ${shellQuote(manifestPath)} --state-dir ${shellQuote(stateDir)} --agent-id ${shellQuote(agentId)}`;
    if (!command.startsWith(prefix) || !command.endsWith(suffix)) return false;

    const match = LEGACY_PAIR_RE.exec(command.slice(prefix.length, command.length - suffix.length));
    if (!match) return false;
    const [nodeArg, hookArg] = [match[1], match[2]].map(v => v.replaceAll("'\\''", "'"));
    return isCanonicalPath(nodeArg) && isCanonicalPath(hookArg) && LEGACY_HOOK_RE.test(hookArg)
}

/** @summary Validates the Codex-specific hook fields on a `primarySession` receiver route config. */
export function hasValidPrimarySessionHookFields(config) {
    if (config.family === 'codex-desktop') {
        return isCanonicalPath(config.hookNodePath) && isCanonicalPath(config.hookModulePath) &&
            (config.hookLauncherPath === undefined || (isCanonicalPath(config.hookLauncherPath) && path.basename(config.hookLauncherPath) === CODEX_HOOK_LAUNCHER_NAME))
    }
    return config.hookNodePath === undefined && config.hookModulePath === undefined && config.hookLauncherPath === undefined
}

/** @summary Checks whether a resolved Codex wake route matches a `primarySession` config's hook tuple. */
export function matchesCodexWakeRouteConfig(route, config) {
    return route.nodePath === config.hookNodePath &&
        route.hookModulePath === config.hookModulePath &&
        (route.launcherPath ?? undefined) === (config.hookLauncherPath ?? undefined)
}

/**
 * @summary Edit the seat's user hook declarations under the same lock as earlier Fleet wake writers.
 * @param {String} home Canonical Codex home.
 * @param {Function} update Mutates the event map and returns true only when the file needs writing.
 */
export async function updateCodexHooksFile(home, update) {
    const file = path.join(home, 'hooks.json');
    if (await fs.realpath(home) !== home || !(await fs.lstat(home)).isDirectory()) {
        throw new Error('Codex seat home must be a real directory')
    }
    await withOutboxLock(`${file}.neo-wake`, async () => {
        let config = {}, handle;
        try {
            handle = await fs.open(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW | fsSync.constants.O_NONBLOCK);
            if (!(await handle.stat()).isFile()) throw new Error('Codex hooks config must be a regular file');
            config = JSON.parse(await handle.readFile('utf8'))
        } catch (error) {
            if (error.code === 'ELOOP') throw new Error('Codex hooks config must be a regular file', {cause: error});
            if (error.code !== 'ENOENT') throw error
        } finally {
            await handle?.close()
        }
        if (!config || typeof config !== 'object' || Array.isArray(config) ||
            (config.hooks !== undefined && (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)))) {
            throw new Error('Invalid Codex hooks config')
        }
        config.hooks ??= {};
        if (update(config.hooks)) {
            await writeFileAtomic(file, JSON.stringify(config, null, 2) + '\n', {mode: 0o600, preserveMode: true})
        }
    })
}
