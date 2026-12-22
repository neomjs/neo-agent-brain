import fs                                                      from 'node:fs';
import path                                                    from 'node:path';
import {resolveHarnessSeatSetting, resolveHarnessSeatSettings} from '../../../src/fleet/contract/harnessTypes.mjs';
import {readCodexSeatSettings}                                 from './codexConfigToml.mjs';
import {deriveAgentInstanceHome}                               from './deriveAgentInstanceHome.mjs';
import {deriveAgentRepoPath}                                   from './deriveAgentRepoPath.mjs';
import {deriveCodexHome}                                       from './deriveHarnessLaunchSpec.mjs';
import {readSeatCompactWindow}                                 from './seatCompactWindow.mjs';

/**
 * @summary What a seat's config files are set to now: a Codex home's model and reasoning effort
 * ({@link module:ai/services/fleet/codexConfigToml.readCodexSeatSettings}), a Claude checkout's compact window
 * ({@link module:ai/services/fleet/seatCompactWindow.readSeatCompactWindow}). This is configured state, which a
 * running or resumed thread may override, so never proof of what a chat runs on. Read live, so a pick made in the
 * app shows without a restart, a stopped seat's included.
 * @param {Object} options
 * @param {Object} options.agent        The seat's definition, `{id, harnessType, metadata}`.
 * @param {String} options.instanceRoot The resolved agents root.
 * @returns {{model: String|null, reasoningEffort: String|null, compactWindow?: Number|null, compactWindowDefault?: Number|null}|null}
 * `null` for a family Fleet does not configure through a file, a raw launch, a Claude seat without a repository, and a
 * Codex home with no readable config yet. The two windows are present for a Claude seat only.
 */
export function readSeatSettings({agent, instanceRoot}) {
    if (agent?.metadata?.launch) return null;

    const {id: agentId, harnessType, metadata} = agent ?? {}, repoSlug = metadata?.repo?.repoSlug;

    try {
        if (repoSlug && resolveHarnessSeatSetting(harnessType, 'compactWindow') === 'claude-settings') {
            const repoRoot = deriveAgentRepoPath({managedRoot: instanceRoot, agentId, repoSlug});

            return {model: null, reasoningEffort: null, ...readSeatCompactWindow(repoRoot)}
        }

        if (resolveHarnessSeatSettings(harnessType) !== 'codex-config') return null;

        const instanceHome = deriveAgentInstanceHome({instanceRoot, agentId, harnessType});

        return readCodexSeatSettings(fs.readFileSync(path.join(deriveCodexHome({harnessType, instanceHome}), 'config.toml'), 'utf8'))
    } catch {
        return null
    }
}
