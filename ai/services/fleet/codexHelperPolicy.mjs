import fs                        from 'node:fs/promises';
import {constants}               from 'node:fs';
import path                      from 'node:path';
import {isDeepStrictEqual}       from 'node:util';
import {deriveAgentInstanceHome} from './deriveAgentInstanceHome.mjs';
import {deriveCodexHome}         from './deriveHarnessLaunchSpec.mjs';
import {withCodexAppServer}      from './codexAppServer.mjs';
import {updateCodexHooksFile}    from './codexHooksFile.mjs';
import {
    CODEX_HOOK_LAUNCHER_NAME,
    buildCodexHelperGuardCommand,
    verifyCodexHookLauncherCustody
} from './codexHookLauncher.mjs';

export const HELPER_GUARD_LABEL   = 'Require fresh Terra or Luna helpers';
export const HELPER_GUARD_MATCHER = '^(Agent|((multi_agent_v[12]|collaboration|functions)[_./]*)?(spawn_agent|spawn_agents_on_csv|followup_task|resume_agent|send_input))$';

const marker  = '.neo-codex-helper-policy.json',
      policy  = 'fresh-terra-luna',
      label   = HELPER_GUARD_LABEL,
      matcher = HELPER_GUARD_MATCHER,
      // Keep the array literal below as the first helperModels assignment; the host launcher extracts it from this file.
      helperModels    = ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-luna'],
      modelSlot       = "set()  # Filled from Fleet's allowed helper models before hashing.",
      begin           = '<!-- Fleet Codex helper policy begin -->',
      end             = '<!-- Fleet Codex helper policy end -->',
      instructions    = 'Choose an explicit Terra or Luna model for each helper and set fork_turns="none". Give it a short, self-contained brief with useful file paths or symbols. Keep the parent transcript out of the brief.',
      unmarked        = 'GPT helper launches must explicitly select a Terra or Luna model and fork_turns="none". Each GPT peer may choose and experiment with either model family for any task. Give each helper a short self-contained brief. Never copy the parent transcript into the brief.',
      earlierUnmarked = unmarked.replace('Each GPT peer may choose and experiment with either model family for any task.', 'Use gpt-6-luna for routine work or gpt-6.1-terra for deeper work.'),
      source          = new URL('../../scripts/lifecycle/hooks/codex/fresh-helpers.py', import.meta.url);

const quote = value => /^[\w@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** @summary Update only Fleet's delimited paragraph, adopting the exact unmarked pilot text in place. */
function helperInstructions(existing) {
    const newline = existing.includes('\r\n') ? '\r\n' : '\n',
          block   = [begin, instructions, end].join(newline),
          markers = [...existing.matchAll(/^<!-- Fleet Codex helper policy (begin|end) -->$/gm)];

    if (markers.length) {
        if (markers.length !== 2 || markers[0][0] !== begin || markers[1][0] !== end) {
            throw new Error('Ambiguous managed Codex helper instruction block')
        }
        return existing.slice(0, markers[0].index) + block + existing.slice(markers[1].index + end.length)
    }
    let   adopted  = false;
    const migrated = existing.replace(/^GPT helper launches[^\r\n]*$/gm, line => {
        if (line !== unmarked && line !== earlierUnmarked) return line;
        if (adopted) return '';
        adopted = true;
        return block
    });
    return adopted ? migrated : [existing, block].filter(Boolean).join(newline + newline)
}

/** @summary Read the operator's bounded, non-executable enrollment outside the replaceable harness home. */
export async function isCodexHelperPolicyEnrolled(seatHome) {
    const file = path.join(seatHome, marker);
    let handle;
    try {
        handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error
    }
    try {
        const stat = await handle.stat();
        if (stat.isFile() && stat.size <= 256 && isDeepStrictEqual(JSON.parse(await handle.readFile('utf8')), {policy})) return true;
        throw new Error('Unsupported Fleet Codex helper policy in ' + file)
    } finally {
        await handle.close()
    }
}

/**
 * @summary Find a single Fleet-owned helper group without claiming another hook in the same group.
 */
function helperGroupIndex(groups, command) {
    let index = -1;
    for (const [i, group] of groups.entries()) {
        if (!group.hooks.some(hook => hook.statusMessage === label || hook.command === command)) continue;
        if (index !== -1 || group.hooks.length !== 1 || group.hooks[0].statusMessage !== label ||
            group.hooks[0].type !== 'command' || group.matcher !== matcher) {
            throw new Error('Ambiguous Codex helper declaration')
        }
        index = i
    }
    return index
}

/**
 * @summary Reconcile the enrolled seat's JSON hook and migrate the previous inline declaration.
 * When `launcherPath` is supplied, verifies owner-only non-symlink custody and emits the version-free
 * `codex-hook-launcher helper-guard` command so `fresh-helpers.py` and `helperModels` updates never
 * mutate `hooks.json` or invalidate Codex trust. The continuation check reads Codex's `state_5.sqlite`
 * and first rollout record; revalidate those contracts on a Codex upgrade.
 * @param {Object} options Private Codex home, checkout, optional host launcher path, and sequential native request function.
 * @returns {Promise<Object>} Codex's enabled flag, definition fingerprint and native trust status.
 */
export async function reconcileCodexHelperPolicy({home, cwd, request, launcherPath = null}) {
    let command;
    if (launcherPath) {
        await verifyCodexHookLauncherCustody(launcherPath);
        command = buildCodexHelperGuardCommand({launcherPath, codexHome: home})
    } else {
        const template = await fs.readFile(source, 'utf8');
        if (!template.includes(modelSlot)) throw new Error('Missing model declaration in Codex helper hook template');
        const hook = template.replace(modelSlot, '{' + helperModels.map(model => JSON.stringify(model)).join(', ') + '}');
        command    = '/usr/bin/python3 -I -S -c ' + quote(hook) + ' ' + quote(home) +
            " || { echo 'Neo helper policy unavailable; refusing helper call.' >&2; exit 2; }"
    }
    const configPath  = path.join(home, 'config.toml'),
          hookPath    = path.join(home, 'hooks.json'),
          declaration = {matcher, hooks:[{type:'command', command, timeout:5, statusMessage:label}]},
          settings    = await request('config/read', {includeLayers:true, cwd}),
          layer       = settings.layers.find(entry => entry.name.file === configPath),
          local       = layer?.config ?? {},
          groups      = local.hooks?.PreToolUse ?? [],
          legacy      = helperGroupIndex(groups, command),
          edits       = [],
          replace     = (keyPath, value) => edits.push({keyPath, value, mergeStrategy:'replace'});

    if (!layer?.version) throw new Error('Missing Codex user configuration layer');
    if (legacy !== -1) {
        // helperGroupIndex proved the group is Fleet's, so a guard from an earlier template revision migrates too.
        // Codex indexes trust by source and group position. Keep subsequent resident groups at their original indexes.
        const remaining = groups.slice();
        if (legacy === remaining.length - 1) remaining.pop();
        else remaining[legacy] = {hooks: []};
        replace('hooks.PreToolUse', remaining.length ? remaining : null)
    }
    if (!helperModels.includes(local.agents?.default_subagent_model)) replace('agents.default_subagent_model', 'gpt-6-luna');
    const existing = local.developer_instructions ?? '';
    const updated  = helperInstructions(existing);
    if (updated !== existing) replace('developer_instructions', updated);
    // A failed version check leaves the original guard in place. Retry adopts the identical JSON entry.
    await updateCodexHooksFile(home, hooks => {
        const entries = hooks.PreToolUse ?? [], index = helperGroupIndex(entries, command);
        if (!launcherPath && index !== -1 && typeof entries[index]?.hooks?.[0]?.command === 'string' &&
            entries[index].hooks[0].command.includes(`/${CODEX_HOOK_LAUNCHER_NAME}' helper-guard --home `)) {
            throw new Error('Refusing to downgrade Codex helper policy from version-free launcher')
        }
        if (isDeepStrictEqual(entries[index], declaration)) return false;
        if (index === -1) entries.push(declaration);
        else entries[index] = declaration;
        hooks.PreToolUse = entries;
        return true
    });
    if (edits.length) {
        await request('config/batchWrite', {edits, expectedVersion:layer.version, filePath:configPath, reloadUserConfig:true})
    }

    const report = (await request('hooks/list', {cwds:[cwd]})).data.find(entry => entry.cwd === cwd);
    const hits   = report?.hooks.filter(h => [hookPath, configPath].includes(h.sourcePath) && h.eventName === 'preToolUse' &&
        h.matcher === matcher && h.command === command);
    if (!report || report.errors?.length || hits.length !== 1 || hits[0].sourcePath !== hookPath || !hits[0].currentHash) {
        throw new Error('Codex could not verify the installed helper declaration')
    }
    const {enabled, trustStatus, currentHash} = hits[0];
    return {enabled, trustStatus, fingerprint:currentHash}
}

/** @summary Whether a managed seat has a Codex home where an operator can enroll a helper policy. */
export function canConfigureCodexHelpers(agent) {
    return ['codex', 'codex-desktop'].includes(agent.harnessType) && !agent.metadata?.launch && Boolean(agent.seatHome)
}

/** @summary Ensure a managed Codex home directory and regular `config.toml` exist with private custody. */
export async function ensureManagedCodexHome({instanceRoot, home}) {
    let dir = instanceRoot;
    if (await fs.realpath(dir) !== dir) throw new Error('Unexpected helper policy instance root');
    for (const part of path.relative(instanceRoot, home).split(path.sep)) {
        dir = path.join(dir, part);
        try { await fs.mkdir(dir, {mode:0o700}) } catch (error) { if (error.code !== 'EEXIST') throw error }
        if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Unexpected managed Codex directory for helper policy')
    }
    if (await fs.realpath(home) !== home) throw new Error('Unexpected managed Codex home for helper policy');
    const configPath = path.join(home, 'config.toml');
    try { await fs.writeFile(configPath, '', {flag:'wx', mode:0o600}) } catch (error) { if (error.code !== 'EEXIST') throw error }
    if (!(await fs.lstat(configPath)).isFile()) throw new Error('Expected a regular Codex home config for helper policy');
    return {configPath}
}

/**
 * @summary Before a managed Start, require the enrolled Codex seat's exact guard to be active.
 * Unenrolled and other-harness seats need no Codex CLI operation. Fleet never writes a trust hash
 * silently during Start; explicit operator approval runs through `approveCodexFleetHooks`.
 * @param {Object} options Seat definition, instance root, checkout, optional host launcher path, selected CLI resolver and Start signal.
 * @returns {Promise<void>}
 */
export async function requireCodexHelperPolicy({agent, instanceRoot, cwd, resolveBinary, launcherPath = null, signal}) {
    if (!canConfigureCodexHelpers(agent) || !await isCodexHelperPolicyEnrolled(agent.seatHome)) return;
    if (launcherPath) await verifyCodexHookLauncherCustody(launcherPath);

    const home = deriveCodexHome({harnessType:agent.harnessType, instanceHome:deriveAgentInstanceHome({
        instanceRoot, agentId:agent.id, harnessType:agent.harnessType
    })});
    cwd ??= agent.seatHome;
    // A seat with no assigned checkout skips ordinary workspace preparation on its first Start.
    await ensureManagedCodexHome({instanceRoot, home});
    signal?.throwIfAborted();
    const result = await withCodexAppServer({binary:resolveBinary(), home, cwd, signal}, request =>
        reconcileCodexHelperPolicy({home, cwd, request, launcherPath}));
    if (!result.enabled || !['trusted','managed'].includes(result.trustStatus)) {
        throw Object.assign(new Error('Codex helper policy requires native review: in this seat’s /hooks, enable and trust “' +
            label + '” (' + result.fingerprint + '), then retry Start.'), {code:'FLEET_CODEX_HELPER_TRUST_REQUIRED', ...result})
    }
}
