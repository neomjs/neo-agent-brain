import fs                                                                    from 'node:fs';
import fsPromises                                                            from 'node:fs/promises';
import path                                                                  from 'node:path';
import {WORKSPACE_ARTIFACT_STATES, convergeJsonSetting, withdrawJsonSetting} from './residentFile.mjs';

/**
 * @module ai/services/fleet/seatCompactWindow
 * @summary A Claude seat's compact window in its checkout: how full a session's context gets before Claude Code
 * compacts it. The seat's own window is `autoCompactWindow` in `.claude/settings.local.json`, which outranks the
 * repository's default in `.claude/settings.json`. The one top-level key covers every model, where Claude Code's own
 * `/autocompact` saves one entry per model version. A running session takes the changed file without a restart.
 */

const
    LOCAL_SETTINGS   = 'settings.local.json',
    PROJECT_SETTINGS = 'settings.json',
    SETTING          = 'autoCompactWindow';

/**
 * @summary Brings the seat's local settings to its record. A declared window replaces whatever window stands
 * there; a withdrawn one goes only while the file still holds it, so a window set by hand since then stays.
 * @param {Object}      options
 * @param {String}      options.repoRoot             The seat's checkout.
 * @param {Number|null} [options.compactWindow=null] The window the seat declares now.
 * @param {Number|null} [options.withdrawn=null]     The window it declared until now, read without a new one.
 * @param {Object}      [options.fileSystem]         Promise filesystem seam.
 * @returns {Promise<Boolean>} Whether the file changed.
 * @throws {Error} `FLEET_WORKSPACE_DIVERGENT` for a file that cannot take the change without touching anything else.
 */
export async function convergeSeatCompactWindow({repoRoot, compactWindow = null, withdrawn = null, fileSystem = fsPromises}) {
    const setting = {filePath: path.join(repoRoot, '.claude', LOCAL_SETTINGS), key: SETTING, trustedRoot: repoRoot, fileSystem};

    if (compactWindow === null) {
        return withdrawn !== null && withdrawJsonSetting({...setting, value: withdrawn})
    }

    const {status} = await convergeJsonSetting({...setting, value: compactWindow, replace: true});

    return status !== WORKSPACE_ARTIFACT_STATES.MATCH
}

/**
 * @summary The window the checkout's settings give a session now: the seat's own before the repository's default.
 * @param {String} repoRoot The seat's checkout.
 * @returns {Number|null} `null` where neither file names one, so Claude Code's own default applies.
 */
export function readSeatCompactWindow(repoRoot) {
    for (const name of [LOCAL_SETTINGS, PROJECT_SETTINGS]) {
        try {
            const value = JSON.parse(fs.readFileSync(path.join(repoRoot, '.claude', name), 'utf8'))?.[SETTING];

            if (Number.isSafeInteger(value)) return value
        } catch { /* a missing or unreadable file names no window */ }
    }

    return null
}
