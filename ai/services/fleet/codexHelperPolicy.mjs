import fs                        from 'node:fs/promises';
import {constants}               from 'node:fs';
import path                      from 'node:path';
import {isDeepStrictEqual}       from 'node:util';
import {deriveAgentInstanceHome} from './deriveAgentInstanceHome.mjs';
import {deriveCodexHome}         from './deriveHarnessLaunchSpec.mjs';
import {withCodexAppServer}      from './codexAppServer.mjs';
import {
    CODEX_HOOK_LAUNCHER_NAME,
    buildCodexHelperGuardCommand,
    hookRefusal,
    isCanonicalPath,
    shellQuote,
    updateCodexHooksFile,
    verifyCodexHookLauncherCustody
} from './codexHookLauncher.mjs';

/**
 * @module ai/services/fleet/codexHelperPolicy
 * @summary Fleet-owned Codex hook policy reconciliation and pre-Start trust verification
 * (`requireCodexFleetHooks`) for both `PreToolUse` helper-guard and `UserPromptSubmit`
 * wake-admission user hooks. When the host's custody-verified (`0700`/`0500` non-symlink)
 * `codex-hook-launcher` is present, Start reconciles and natively trusts only Fleet's exact
 * launcher hooks in `<codex-home>/hooks.json` via Codex's `app-server`, leaving project
 * `.codex/hooks.json` and non-Fleet user hooks untouched.
 */

export const HELPER_GUARD_LABEL                   = 'Require fresh Terra or Luna helpers';
export const HELPER_GUARD_MATCHER                 = '^(Agent|((multi_agent_v[12]|collaboration|functions)[_./]*)?(spawn_agent|spawn_agents_on_csv|followup_task|resume_agent|send_input))$';
export const WAKE_ADMISSION_LABEL                 = 'Neo Codex wake admission';
export const CODEX_HOOK_INVENTORY_UNVERIFIED_CODE = 'FLEET_CODEX_HOOK_INVENTORY_UNVERIFIED';
export const CODEX_HOOK_TRUSTED_STATUSES          = Object.freeze(['trusted', 'managed']);

const
    marker = '.neo-codex-helper-policy.json',
    policy = 'fresh-terra-luna',
    // Keep the array literal below as the first helperModels assignment; the host launcher extracts it from this file.
    helperModels    = ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-luna'],
    modelSlot       = "set()  # Filled from Fleet's allowed helper models before hashing.",
    begin           = '<!-- Fleet Codex helper policy begin -->',
    end             = '<!-- Fleet Codex helper policy end -->',
    instructions    = 'Choose an explicit Terra or Luna model, or the model in an active operator-approved Desktop helper window. Always set fork_turns="none" and give a short, self-contained brief without the parent transcript.',
    unmarked        = 'GPT helper launches must explicitly select a Terra or Luna model and fork_turns="none". Each GPT peer may choose and experiment with either model family for any task. Give each helper a short self-contained brief. Never copy the parent transcript into the brief.',
    earlierUnmarked = unmarked.replace('Each GPT peer may choose and experiment with either model family for any task.', 'Use gpt-6-luna for routine work or gpt-6.1-terra for deeper work.'),
    source          = new URL('../../scripts/lifecycle/hooks/codex/fresh-helpers.py', import.meta.url),
    HASH_PATTERN    = /^sha256:[a-f0-9]{64}$/;

const codexHomeFor = (agent, instanceRoot) => deriveCodexHome({
    harnessType : agent.harnessType,
    instanceHome: deriveAgentInstanceHome({instanceRoot, agentId: agent.id, harnessType: agent.harnessType})
});

const isTrustedHook = hook => Boolean(hook?.enabled && CODEX_HOOK_TRUSTED_STATUSES.includes(hook.trustStatus));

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

/** @summary Find a single Fleet-owned helper group without claiming another hook in the same group. */
function helperGroupIndex(groups, command) {
    let index = -1;
    for (const [i, group] of groups.entries()) {
        if (!group.hooks.some(hook => hook.statusMessage === HELPER_GUARD_LABEL || hook.command === command)) continue;
        if (index !== -1 || group.hooks.length !== 1 || group.hooks[0].statusMessage !== HELPER_GUARD_LABEL ||
            group.hooks[0].type !== 'command' || group.matcher !== HELPER_GUARD_MATCHER) {
            throw new Error('Ambiguous Codex helper declaration')
        }
        index = i
    }
    return index
}

/** @summary Queries Codex `hooks/list` for a single workspace directory. */
async function readHooksReport(request, cwd) {
    return (await request('hooks/list', {cwds: [cwd]})).data?.find(entry => entry.cwd === cwd)
}

/** @summary Matches one Fleet-owned user hook inside a `hooks/list` report, refusing project/foreign/ambiguous hits. */
function findExactUserHook(hooks, {hookPath, eventName, command, matcher = null, sourcePaths = null}) {
    const allowedPaths = sourcePaths ?? [hookPath];
    const matches      = (hooks ?? []).filter(entry =>
        allowedPaths.includes(entry?.sourcePath) &&
        (!entry.source || entry.source === 'user') &&
        entry.eventName === eventName &&
        entry.command === command &&
        (matcher === null || entry.matcher === matcher)
    );
    if (matches.length === 0) return null;
    if (matches.length !== 1 || !matches[0].currentHash) {
        throw new Error('Codex returned an ambiguous or incomplete Fleet hook entry')
    }
    return matches[0]
}

/**
 * @summary Reconcile the enrolled seat's JSON hook and migrate the previous inline declaration.
 * When `launcherPath` is supplied, verifies custody and emits the version-free `codex-hook-launcher helper-guard`
 * command so `fresh-helpers.py` and `helperModels` updates never mutate `hooks.json` or invalidate Codex trust.
 * @param {Object} options Private Codex home, checkout, optional host launcher path, and native request function.
 * @returns {Promise<{enabled: Boolean, trustStatus: String, fingerprint: String}>}
 */
export async function reconcileCodexHelperPolicy({home, cwd, request, launcherPath = null}) {
    let command;
    if (launcherPath) {
        await verifyCodexHookLauncherCustody(launcherPath);
        command = buildCodexHelperGuardCommand({launcherPath, codexHome: home})
    } else {
        const template = await fs.readFile(source, 'utf8');
        if (!template.includes(modelSlot)) throw new Error('Missing model declaration in Codex helper hook template');
        const hook = template.replace(modelSlot, '{' + helperModels.map(m => JSON.stringify(m)).join(', ') + '}');
        command    = `/usr/bin/python3 -I -S -c ${shellQuote(hook)} ${shellQuote(home)} || { echo 'Neo helper policy unavailable; refusing helper call.' >&2; exit 2; }`
    }
    const configPath  = path.join(home, 'config.toml'),
          hookPath    = path.join(home, 'hooks.json'),
          declaration = {matcher: HELPER_GUARD_MATCHER, hooks: [{type: 'command', command, timeout: 5, statusMessage: HELPER_GUARD_LABEL}]},
          settings    = await request('config/read', {includeLayers: true, cwd}),
          layer       = settings.layers.find(entry => entry.name.file === configPath),
          local       = layer?.config ?? {},
          groups      = local.hooks?.PreToolUse ?? [],
          legacy      = helperGroupIndex(groups, command),
          edits       = [],
          replace     = (keyPath, value) => edits.push({keyPath, value, mergeStrategy: 'replace'});

    if (!layer?.version) throw new Error('Missing Codex user configuration layer');
    if (legacy !== -1) {
        const remaining = groups.slice();
        if (legacy === remaining.length - 1) remaining.pop();
        else remaining[legacy] = {hooks: []};
        replace('hooks.PreToolUse', remaining.length ? remaining : null)
    }
    if (!helperModels.includes(local.agents?.default_subagent_model)) replace('agents.default_subagent_model', 'gpt-6-luna');
    const existing = local.developer_instructions ?? '', updated = helperInstructions(existing);
    if (updated !== existing) replace('developer_instructions', updated);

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
        await request('config/batchWrite', {edits, expectedVersion: layer.version, filePath: configPath, reloadUserConfig: true})
    }

    const report = await readHooksReport(request, cwd);
    const hit    = report && !report.errors?.length
        ? findExactUserHook(report.hooks, {hookPath, sourcePaths: [hookPath, configPath], eventName: 'preToolUse', command, matcher: HELPER_GUARD_MATCHER})
        : null;
    if (!hit || hit.sourcePath !== hookPath) throw new Error('Codex could not verify the installed helper declaration');
    return {enabled: hit.enabled, trustStatus: hit.trustStatus, fingerprint: hit.currentHash}
}

/** @summary Whether a managed seat has a Codex home where an operator can enroll a helper policy. */
export function canConfigureCodexHelpers(agent) {
    return ['codex', 'codex-desktop'].includes(agent.harnessType) && !agent.metadata?.launch && Boolean(agent.seatHome)
}

/** @summary Verify (and optionally materialize) a managed Codex home and regular `config.toml` with private custody. */
export async function ensureManagedCodexHome({instanceRoot, home, create = true}) {
    const fail = detail => create ? new Error(detail) : hookRefusal('codex-hook-home-unproven', detail);
    if ((!create && !isCanonicalPath(instanceRoot)) || await fs.realpath(instanceRoot) !== instanceRoot) {
        throw fail('Unexpected helper policy instance root')
    }
    if (create) {
        let dir = instanceRoot;
        for (const part of path.relative(instanceRoot, home).split(path.sep)) {
            dir = path.join(dir, part);
            try { await fs.mkdir(dir, {mode: 0o700}) } catch (error) { if (error.code !== 'EEXIST') throw error }
            if (!(await fs.lstat(dir)).isDirectory()) throw fail('Unexpected managed Codex directory for helper policy')
        }
    }
    if (await fs.realpath(home) !== home || !(await fs.lstat(home)).isDirectory()) {
        throw fail('Unexpected managed Codex home for helper policy')
    }
    const configPath = path.join(home, 'config.toml');
    if (create) {
        try { await fs.writeFile(configPath, '', {flag: 'wx', mode: 0o600}) } catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    const stat = await fs.lstat(configPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw fail('Expected a regular Codex home config for helper policy');
    return {configPath}
}

/**
 * @summary Reconciles Fleet-owned Codex hooks before Start and automatically records native Codex trust
 * strictly for custody-verified (`0700`/`0500`) `codex-hook-launcher` entries in `<codex-home>/hooks.json`.
 * Project `.codex/hooks.json` hooks and non-Fleet user hooks are never touched.
 * @param {Object} options Seat definition, instance root, checkout, optional host launcher path, CLI resolver, and abort signal.
 * @param {String|Object} [options.wakeCommand] A legacy submit command or the prepared launcher commands `{submit, pull}`.
 * @returns {Promise<void>}
 */
export async function requireCodexFleetHooks({agent, instanceRoot, cwd, resolveBinary, launcherPath = null, expectedLauncherSha256 = null, wakeCommand = null, signal}) {
    if (!canConfigureCodexHelpers(agent)) return;
    const enrolled = await isCodexHelperPolicyEnrolled(agent.seatHome), checkWake = Boolean(launcherPath && wakeCommand);
    if (!enrolled && !checkWake) return;
    if (launcherPath) await verifyCodexHookLauncherCustody(launcherPath, {expectedSha256: expectedLauncherSha256});

    const home         = codexHomeFor(agent, instanceRoot), resolvedCwd = cwd ?? agent.seatHome, hookPath = path.join(home, 'hooks.json');
    const {configPath} = await ensureManagedCodexHome({instanceRoot, home});
    signal?.throwIfAborted();

    await withCodexAppServer({binary: resolveBinary(), home, cwd: resolvedCwd, signal}, async request => {
        let helperCommand = null;
        if (enrolled) {
            const reconciled = await reconcileCodexHelperPolicy({home, cwd: resolvedCwd, request, launcherPath});
            if (!launcherPath) {
                if (!isTrustedHook(reconciled)) {
                    throw hookRefusal(
                        'FLEET_CODEX_HELPER_TRUST_REQUIRED',
                        `Codex helper policy requires native review: in this seat’s /hooks, enable and trust “${HELPER_GUARD_LABEL}” (${reconciled.fingerprint}), then retry Start.`
                    )
                }
                return
            }
            helperCommand = buildCodexHelperGuardCommand({launcherPath, codexHome: home})
        }

        const report = await readHooksReport(request, resolvedCwd);
        if (!report || report.errors?.length) {
            throw hookRefusal(CODEX_HOOK_INVENTORY_UNVERIFIED_CODE, 'Codex could not verify the installed Fleet hook declarations.')
        }

        const specs = [
            helperCommand && {
                eventName: 'preToolUse',
                command  : helperCommand,
                matcher  : HELPER_GUARD_MATCHER,
                missing  : () => hookRefusal(CODEX_HOOK_INVENTORY_UNVERIFIED_CODE, 'Codex could not verify the installed Fleet helper hook.')
            },
            checkWake && {
                eventName: 'userPromptSubmit',
                command  : wakeCommand.submit ?? wakeCommand,
                matcher  : null,
                missing  : () => hookRefusal(CODEX_HOOK_INVENTORY_UNVERIFIED_CODE, 'Codex hook inventory did not report the prepared Fleet wake hook; retry Start or check the seat hook configuration.')
            },
            checkWake && wakeCommand.pull && {
                eventName: 'postToolUse',
                command  : wakeCommand.pull,
                missing  : () => hookRefusal(CODEX_HOOK_INVENTORY_UNVERIFIED_CODE, 'Codex could not verify the synchronous Fleet wake hook.')
            }
        ].filter(Boolean);

        const untrusted = [];
        for (const spec of specs) {
            const entry = findExactUserHook(report.hooks, {hookPath, eventName: spec.eventName, command: spec.command, matcher: spec.matcher});
            if (!entry || (spec.eventName === 'postToolUse' && (entry.async !== false || entry.matcher != null))) throw spec.missing();
            if (!isTrustedHook(entry)) untrusted.push({spec, entry})
        }
        if (untrusted.length === 0) return;

        if (!expectedLauncherSha256 || !/^[a-f0-9]{64}$/u.test(expectedLauncherSha256)) {
            throw hookRefusal('CODEX_HOOK_LAUNCHER_IDENTITY_UNPROVEN', 'Package-owned Codex hook launcher digest is required before trusting Fleet hooks.')
        }
        await verifyCodexHookLauncherCustody(launcherPath, {expectedSha256: expectedLauncherSha256});

        for (const {entry} of untrusted) {
            if (typeof entry.key !== 'string' || !entry.key.startsWith(`${hookPath}:`) || !HASH_PATTERN.test(entry.currentHash)) {
                throw hookRefusal('CODEX_HOOK_TRUST_FAILED', 'Codex returned an unexpected Fleet hook key or hash.')
            }
        }

        const layer = (await request('config/read', {includeLayers: true, cwd: resolvedCwd})).layers?.find(e => e.name?.file === configPath);
        if (!layer?.version) throw hookRefusal('CODEX_HOOK_TRUST_FAILED', 'Missing Codex user configuration layer.');

        const edits = untrusted.flatMap(({entry}) => {
            const base = `hooks.state.${JSON.stringify(entry.key)}`;
            return [
                {keyPath: `${base}.trusted_hash`, value: entry.currentHash, mergeStrategy: 'replace'},
                {keyPath: `${base}.enabled`,      value: true,              mergeStrategy: 'replace'}
            ]
        });
        await request('config/batchWrite', {edits, expectedVersion: layer.version, filePath: configPath, reloadUserConfig: true});

        const after = await readHooksReport(request, resolvedCwd);
        if (!after || after.errors?.length) {
            throw hookRefusal('CODEX_HOOK_TRUST_FAILED', 'Codex could not verify Fleet hooks after trusting them.')
        }
        for (const {spec, entry} of untrusted) {
            const verified = findExactUserHook(after.hooks, {hookPath, eventName: spec.eventName, command: spec.command, matcher: spec.matcher});
            if (!isTrustedHook(verified) || verified.currentHash !== entry.currentHash) {
                throw hookRefusal('CODEX_HOOK_TRUST_FAILED', 'Codex did not confirm trust for the Fleet hook.')
            }
        }
    })
}
