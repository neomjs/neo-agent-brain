import fs                                                                    from 'node:fs';
import fsPromises                                                            from 'node:fs/promises';
import path                                                                  from 'node:path';
import {deriveManagedCheckout}                                               from './deriveAgentRepoPath.mjs';
import {WORKSPACE_ARTIFACT_STATES, convergeJsonSetting, withdrawJsonSetting} from './residentFile.mjs';

/**
 * @module ai/services/fleet/seatCompactWindow
 * @summary A Claude seat's compact window in its checkout: how full a session's context gets before Claude Code
 * compacts it. The seat's own window is `autoCompactWindow` in `.claude/settings.local.json`, which outranks the
 * repository's default in `.claude/settings.json`. The one top-level key covers every model, where Claude Code's own
 * `/autocompact` saves one entry per model version. A session reads it when it starts or resumes, so a change reaches
 * the seat's next session and never the running one.
 */

const
    LOCAL_SETTINGS   = 'settings.local.json',
    PROJECT_SETTINGS = 'settings.json',
    SETTING          = 'autoCompactWindow';

/**
 * @summary Records a seat's configuration and, when the intent names a compact window, hands it to the checkout of a
 * seat this Fleet launches. The record stands whatever the file does, so a file that cannot take the window is no
 * rejection: the answer says why the old one still applies, and the next Start tries again.
 * @param {Object}   options
 * @param {Object}   options.registry       The seat registry.
 * @param {Object}   options.intent         The configuration intent.
 * @param {Function} options.getManagedRoot `() => String`, the resolved agents root, asked only for a named window.
 * @returns {Promise<{agent: Object|null, pending?: String}>} The public definition, `null` for an unknown seat;
 *     `pending` in words without a path. A seat without a checkout yet gets its window at the first Start.
 */
export async function configureCompactWindow({registry, intent, getManagedRoot}) {
    if (!intent || !Object.hasOwn(intent, 'compactWindow')) return {agent: registry.configureAgent(intent)};

    const
        withdrawn = registry.getAgent(intent.id)?.compactWindow ?? null,
        agent     = registry.configureAgent(intent),
        repoRoot  = agent && deriveManagedCheckout({agent: registry.getDefinition?.(intent.id) ?? agent, managedRoot: getManagedRoot()});

    if (!repoRoot || !fs.existsSync(repoRoot)) return {agent};

    try {
        await convergeSeatCompactWindow({repoRoot, compactWindow: agent.compactWindow ?? null, withdrawn});

        return {agent}
    } catch (error) {
        return {agent, pending: `the seat's local settings did not take it: ${error?.artifact?.reason ?? 'the file could not be written'}`}
    }
}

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
 * @summary The windows the checkout's settings name for the next session: the one that counts, the seat's own before the
 * repository's, and the repository's alone, which is what a withdrawn declaration leaves.
 * @param {String} repoRoot The seat's checkout.
 * @returns {{compactWindow: Number|null, compactWindowDefault: Number|null}} `null` where no file names one, so Claude
 *     Code's own default applies.
 */
export function readSeatCompactWindow(repoRoot) {
    const [local, compactWindowDefault] = [LOCAL_SETTINGS, PROJECT_SETTINGS].map(name => {
        try {
            const value = JSON.parse(fs.readFileSync(path.join(repoRoot, '.claude', name), 'utf8'))?.[SETTING];

            return Number.isSafeInteger(value) ? value : null
        } catch {
            return null // a missing or unreadable file names no window
        }
    });

    return {compactWindow: local ?? compactWindowDefault, compactWindowDefault}
}
