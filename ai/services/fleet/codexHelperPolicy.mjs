import fs                        from 'node:fs/promises';
import {constants}               from 'node:fs';
import path                      from 'node:path';
import {isDeepStrictEqual}       from 'node:util';
import {deriveAgentInstanceHome} from './deriveAgentInstanceHome.mjs';
import {deriveCodexHome}         from './deriveHarnessLaunchSpec.mjs';
import {withCodexAppServer}      from './codexAppServer.mjs';

const marker       = '.neo-codex-helper-policy.json',
      policy       = 'fresh-terra-luna',
      label        = 'Require fresh Terra or Luna helpers',
      matcher      = '^(Agent|((multi_agent_v[12]|collaboration|functions)[_./]*)?(spawn_agent|spawn_agents_on_csv|followup_task|resume_agent|send_input))$',
      instructions = 'GPT helper launches must explicitly select a Terra or Luna model and fork_turns="none". Each GPT peer may choose and experiment with either model family for any task. Give each helper a short self-contained brief. Never copy the parent transcript into the brief.',
      source       = new URL('../../scripts/lifecycle/hooks/codex/fresh-helpers.py', import.meta.url);

const quote = value => /^[\w@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** @summary Read the operator's bounded, non-executable enrollment outside the replaceable harness home. */
async function enrolled(seatHome) {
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
 * @summary Reconcile only the enrolled seat's helper declaration by optimistic native config update.
 * Codex hashes the inline command and home binding. A definition change requires its own native review.
 * @param {Object} options Private Codex home, checkout and sequential native request function.
 * @returns {Promise<Object>} Codex's enabled flag, definition fingerprint and native trust status.
 */
export async function reconcileCodexHelperPolicy({home, cwd, request}) {
    const configPath = path.join(home, 'config.toml'),
          command    = '/usr/bin/python3 -I -S -c ' + quote(await fs.readFile(source, 'utf8')) + ' ' + quote(home) +
              " || { echo 'Neo helper policy unavailable; refusing helper call.' >&2; exit 2; }",
          declaration = {matcher, hooks:[{type:'command', command, timeout:5, statusMessage:label}]},
          settings = await request('config/read', {includeLayers:true, cwd}),
          layer = settings.layers.find(entry => entry.name.file === configPath),
          local = layer?.config ?? {},
          groups = local.hooks?.PreToolUse ?? [],
          own = groups.filter(group => group.hooks.some(hook => hook.statusMessage === label)),
          edits = [],
          replace = (keyPath, value) => edits.push({keyPath, value, mergeStrategy:'replace'});

    if (!layer?.version || own.length > 1 || own.some(group => group.hooks.length !== 1)) {
        throw new Error('Ambiguous Codex helper declaration or missing user configuration layer')
    }
    if (!isDeepStrictEqual(own[0], declaration)) {
        replace('hooks.PreToolUse', own.length ? groups.map(group => group === own[0] ? declaration : group) : [...groups, declaration])
    }
    if (local.agents?.default_subagent_model !== 'gpt-6-luna') replace('agents.default_subagent_model', 'gpt-6-luna');
    const existing = local.developer_instructions ?? '';
    if (!existing.includes(instructions)) replace('developer_instructions', [existing, instructions].filter(Boolean).join('\n\n'));
    if (edits.length) {
        await request('config/batchWrite', {edits, expectedVersion:layer.version, filePath:configPath, reloadUserConfig:true})
    }

    const report = (await request('hooks/list', {cwds:[cwd]})).data.find(entry => entry.cwd === cwd);
    const hits   = report?.hooks.filter(h => h.sourcePath === configPath && h.eventName === 'preToolUse' &&
        h.matcher === matcher && h.command === command);
    if (!report || report.errors?.length || hits.length !== 1 || !hits[0].currentHash) {
        throw new Error('Codex could not verify the installed helper declaration')
    }
    const {enabled, trustStatus, currentHash} = hits[0];
    return {enabled, trustStatus, fingerprint:currentHash}
}

/**
 * @summary Before a managed Start, require the enrolled Codex seat's exact guard to be active.
 * Unenrolled and other-harness seats need no Codex CLI operation. Fleet never writes a trust hash.
 * @param {Object} options Seat definition, instance root, checkout, selected CLI resolver and Start signal.
 * @returns {Promise<void>}
 */
export async function requireCodexHelperPolicy({agent, instanceRoot, cwd, resolveBinary, signal}) {
    if (!['codex','codex-desktop'].includes(agent.harnessType) || agent.metadata?.launch || !agent.seatHome ||
        !await enrolled(agent.seatHome)) return;

    const home = deriveCodexHome({harnessType:agent.harnessType, instanceHome:deriveAgentInstanceHome({
        instanceRoot, agentId:agent.id, harnessType:agent.harnessType
    })});
    cwd ??= agent.seatHome;
    // A seat with no assigned checkout skips ordinary workspace preparation on its first Start.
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
    signal?.throwIfAborted();
    const result = await withCodexAppServer({binary:resolveBinary(), home, cwd, signal}, request =>
        reconcileCodexHelperPolicy({home, cwd, request}));
    if (!result.enabled || !['trusted','managed'].includes(result.trustStatus)) {
        throw Object.assign(new Error('Codex helper policy requires native review: in this seat’s /hooks, enable and trust “' +
            label + '” (' + result.fingerprint + '), then retry Start.'), {code:'FLEET_CODEX_HELPER_TRUST_REQUIRED', ...result})
    }
}
