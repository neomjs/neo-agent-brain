import path from 'node:path';

/**
 * @module ai/services/fleet/ambientPath
 * @summary The `PATH` for commands of an app macOS started. The Dock and the Finder hand an app the system's folders only, so
 * nothing a person installed is found: no `docker`, no `node`.
 */

const
    SYSTEM_DIRS = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin']),
    TOOL_DIRS   = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);

/**
 * @summary Append the folders tools are installed to when `PATH` is macOS's bare default (optionally preceded by organism
 * `shims` and `node_modules/.bin`). Any other `PATH` is somebody's choice and comes back unchanged.
 * @param {String} value Raw `PATH` string.
 * @param {String[]} [toolDirs=TOOL_DIRS] The folders, in search order.
 * @returns {String} The caller's segments in their order, then each missing folder once.
 */
export function normalizeAmbientPath(value, toolDirs = TOOL_DIRS) {
    const segments = value.split(path.delimiter).filter(Boolean);

    if (!segments.includes('/usr/bin') || !segments.includes('/bin') ||
        !segments.every(entry => SYSTEM_DIRS.has(entry) || entry.endsWith('/shims') || entry.endsWith('/node_modules/.bin'))) {
        return value
    }

    return [...new Set([...segments, ...toolDirs])].join(path.delimiter)
}

/**
 * @summary The folders the setup's own tools lie in: the standard ones, and those Docker Desktop, OrbStack and LM Studio
 * use in the home folder.
 * @param {String} homeDir
 * @returns {String[]}
 */
export function setupToolDirs(homeDir) {
    return [...TOOL_DIRS, ...['.docker', '.orbstack', '.lmstudio'].map(dir => path.join(homeDir, dir, 'bin'))]
}
