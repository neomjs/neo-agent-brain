import fs                        from 'node:fs/promises';
import {constants}               from 'node:fs';
import path                      from 'node:path';
import {isDeepStrictEqual}       from 'node:util';
import {deriveAgentInstanceHome} from './deriveAgentInstanceHome.mjs';
import {deriveAgentRepoPath}     from './deriveAgentRepoPath.mjs';
import {deriveCodexHome}         from './deriveHarnessLaunchSpec.mjs';
import {withCodexAppServer}      from './codexAppServer.mjs';
import {
    CODEX_HOOK_LAUNCHER_NAME,
    buildCodexHelperGuardCommand,
    buildCodexWakeHookCommand,
    hookRefusal,
    isCanonicalPath,
    resolveInstalledCodexHookLauncher,
    shellQuote,
    updateCodexHooksFile,
    verifyCodexHookLauncherCustody
} from './codexHookLauncher.mjs';

/**
 * @module ai/services/fleet/codexHelperPolicy
 * @summary Fleet-owned Codex hook policy reconciliation, pre-Start trust gate (`requireCodexFleetHooks`),
 * and operator-admitted in-app approval (`approveCodexFleetHooks` / `approveManagedSeatCodexHooks`) for
 * both `PreToolUse` helper-guard and `UserPromptSubmit` wake-admission user hooks.
 */

export const HELPER_GUARD_LABEL                   = 'Require fresh Terra or Luna helpers';
export const HELPER_GUARD_MATCHER                 = '^(Agent|((multi_agent_v[12]|collaboration|functions)[_./]*)?(spawn_agent|spawn_agents_on_csv|followup_task|resume_agent|send_input))$';
export const WAKE_ADMISSION_LABEL                 = 'Neo Codex wake admission';
export const CODEX_HOOK_APPROVAL_REQUIRED_CODE    = 'FLEET_CODEX_HOOK_APPROVAL_REQUIRED';
export const CODEX_HOOK_INVENTORY_UNVERIFIED_CODE = 'FLEET_CODEX_HOOK_INVENTORY_UNVERIFIED';
export const CODEX_FLEET_HOOK_SLOTS               = Object.freeze({helperGuard: 'helper-guard', wakeAdmission: 'wake-admission'});
export const CODEX_HOOK_TRUSTED_STATUSES          = Object.freeze(['trusted', 'managed']);

const
    marker           = '.neo-codex-helper-policy.json',
    policy           = 'fresh-terra-luna',
    // Keep the array literal below as the first helperModels assignment; the host launcher extracts it from this file.
    helperModels     = ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-luna'],
    modelSlot        = "set()  # Filled from Fleet's allowed helper models before hashing.",
    begin            = '<!-- Fleet Codex helper policy begin -->',
    end              = '<!-- Fleet Codex helper policy end -->',
    instructions     = 'Choose an explicit Terra or Luna model for each helper and set fork_turns="none". Give it a short, self-contained brief with useful file paths or symbols. Keep the parent transcript out of the brief.',
    unmarked         = 'GPT helper launches must explicitly select a Terra or Luna model and fork_turns="none". Each GPT peer may choose and experiment with either model family for any task. Give each helper a short self-contained brief. Never copy the parent transcript into the brief.',
    earlierUnmarked  = unmarked.replace('Each GPT peer may choose and experiment with either model family for any task.', 'Use gpt-6-luna for routine work or gpt-6.1-terra for deeper work.'),
    source           = new URL('../../scripts/lifecycle/hooks/codex/fresh-helpers.py', import.meta.url),
    AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/,
    HASH_PATTERN     = /^sha256:[a-f0-9]{64}$/,
    VALID_SLOTS      = new Set(Object.values(CODEX_FLEET_HOOK_SLOTS)),
    SLOT_META        = Object.freeze({
        [CODEX_FLEET_HOOK_SLOTS.helperGuard]  : Object.freeze({eventName: 'preToolUse',       label: HELPER_GUARD_LABEL}),
        [CODEX_FLEET_HOOK_SLOTS.wakeAdmission]: Object.freeze({eventName: 'userPromptSubmit', label: WAKE_ADMISSION_LABEL})
    });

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

/** @summary Formats a concise human-readable refusal reason without leaking local paths. */
export function formatCodexHookRefusalReason(hooks) {
    if (!Array.isArray(hooks) || hooks.length === 0) return 'Fleet Codex hooks need approval before Start.';
    return hooks.length === 1
        ? `Fleet Codex hook “${hooks[0].label}” needs approval before Start.`
        : `${hooks.length} Fleet Codex hooks need approval before Start.`
}

/** @summary Sanitizes one pending hook descriptor so no local filesystem paths cross the wire. */
function sanitizePendingHook(entry) {
    if (!entry || typeof entry !== 'object' || !VALID_SLOTS.has(entry.slot) ||
        typeof entry.currentHash !== 'string' || !entry.currentHash) return null;
    const {eventName, label} = SLOT_META[entry.slot];
    return {
        slot       : entry.slot,
        eventName,
        label,
        trustStatus: typeof entry.trustStatus === 'string' ? entry.trustStatus : 'untrusted',
        enabled    : Boolean(entry.enabled),
        currentHash: entry.currentHash
    }
}

/** @summary Projects a Fleet Codex hook trust error into the canonical wire Start refusal envelope. */
export function codexHookStartRefusalOf(error) {
    if (error?.code === CODEX_HOOK_INVENTORY_UNVERIFIED_CODE) {
        return {
            status: 'rejected',
            code  : CODEX_HOOK_INVENTORY_UNVERIFIED_CODE,
            reason: 'Codex hook inventory did not report the prepared Fleet wake hook; retry Start or check the seat hook configuration.'
        }
    }
    if (error?.code !== CODEX_HOOK_APPROVAL_REQUIRED_CODE) return null;
    const hooks = (Array.isArray(error.codexHookApproval?.hooks) ? error.codexHookApproval.hooks : [])
        .map(sanitizePendingHook).filter(Boolean);
    return {
        status           : 'rejected',
        code             : CODEX_HOOK_APPROVAL_REQUIRED_CODE,
        reason           : formatCodexHookRefusalReason(hooks),
        codexHookApproval: {
            canApproveInApp: Boolean(error.codexHookApproval?.canApproveInApp && hooks.length > 0 && hooks.every(h => HASH_PATTERN.test(h.currentHash))),
            hooks
        }
    }
}

/** @summary Parses and strictly validates the wire payload for `approveCodexFleetHooks`. */
export function parseApproveCodexFleetHooksRequest(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params) ||
        Object.keys(params).sort().join(',') !== 'agentId,approvals') return null;
    const {agentId, approvals} = params;
    if (typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId) ||
        !Array.isArray(approvals) || approvals.length === 0 || approvals.length > VALID_SLOTS.size) return null;

    const seen = new Set(), normalized = [];
    for (const item of approvals) {
        if (!item || typeof item !== 'object' || Array.isArray(item) ||
            Object.keys(item).sort().join(',') !== 'currentHash,slot' ||
            !VALID_SLOTS.has(item.slot) || seen.has(item.slot) ||
            typeof item.currentHash !== 'string' || !HASH_PATTERN.test(item.currentHash)) return null;
        seen.add(item.slot);
        normalized.push({slot: item.slot, currentHash: item.currentHash})
    }
    return {agentId, approvals: normalized}
}

/** @summary Collects sanitized pending Fleet-owned Codex hooks from a live `hooks/list` report. */
export function collectPendingCodexFleetHooks({report, hookPath, helperCommand = null, helperMatcher = null, wakeCommand = null}) {
    if (!report || report.errors?.length) throw new Error('Codex could not verify the installed Fleet hook declarations');
    const pendingHooks = [], found = {helper: null, wake: null};
    const specs = [
        helperCommand && {key: 'helper', slot: CODEX_FLEET_HOOK_SLOTS.helperGuard, eventName: 'preToolUse', command: helperCommand, matcher: helperMatcher, missing: () => new Error('Codex could not verify the installed helper declaration')},
        wakeCommand   && {key: 'wake',   slot: CODEX_FLEET_HOOK_SLOTS.wakeAdmission, eventName: 'userPromptSubmit', command: wakeCommand, matcher: null, missing: () => hookRefusal(CODEX_HOOK_INVENTORY_UNVERIFIED_CODE, 'Codex hook inventory did not report the prepared Fleet wake hook; retry Start or check the seat hook configuration.')}
    ].filter(Boolean);

    for (const spec of specs) {
        const entry = findExactUserHook(report.hooks, {hookPath, eventName: spec.eventName, command: spec.command, matcher: spec.matcher});
        if (!entry) throw spec.missing();
        found[spec.key] = entry;
        if (!isTrustedHook(entry)) {
            pendingHooks.push(sanitizePendingHook({slot: spec.slot, trustStatus: entry.trustStatus, enabled: entry.enabled, currentHash: entry.currentHash}))
        }
    }
    return {pendingHooks, helper: found.helper, wake: found.wake}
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

/** @summary Reconciles enrolled helper-guard hooks and requires explicit operator trust for all Fleet Codex hooks before Start. */
export async function requireCodexFleetHooks({agent, instanceRoot, cwd, resolveBinary, launcherPath = null, wakeCommand = null, signal}) {
    if (!canConfigureCodexHelpers(agent)) return;
    const enrolled = await isCodexHelperPolicyEnrolled(agent.seatHome), checkWake = Boolean(launcherPath && wakeCommand);
    if (!enrolled && !checkWake) return;
    if (launcherPath) await verifyCodexHookLauncherCustody(launcherPath);

    const home = codexHomeFor(agent, instanceRoot), resolvedCwd = cwd ?? agent.seatHome, hookPath = path.join(home, 'hooks.json');
    await ensureManagedCodexHome({instanceRoot, home});
    signal?.throwIfAborted();

    const {pendingHooks} = await withCodexAppServer({binary: resolveBinary(), home, cwd: resolvedCwd, signal}, async request => {
        let helperCommand = null;
        if (enrolled) {
            const reconciled = await reconcileCodexHelperPolicy({home, cwd: resolvedCwd, request, launcherPath});
            if (!launcherPath) {
                return {
                    pendingHooks: isTrustedHook(reconciled) ? [] : [sanitizePendingHook({
                        slot: CODEX_FLEET_HOOK_SLOTS.helperGuard, trustStatus: reconciled.trustStatus,
                        enabled: reconciled.enabled, currentHash: reconciled.fingerprint
                    })].filter(Boolean)
                }
            }
            helperCommand = buildCodexHelperGuardCommand({launcherPath, codexHome: home})
        }
        return collectPendingCodexFleetHooks({
            report       : await readHooksReport(request, resolvedCwd),
            hookPath,
            helperCommand,
            helperMatcher: helperCommand ? HELPER_GUARD_MATCHER : null,
            wakeCommand  : checkWake ? wakeCommand : null
        })
    });

    if (pendingHooks.length > 0) {
        throw Object.assign(new Error(formatCodexHookRefusalReason(pendingHooks)), {
            code             : CODEX_HOOK_APPROVAL_REQUIRED_CODE,
            codexHookApproval: {canApproveInApp: Boolean(launcherPath && pendingHooks.every(h => HASH_PATTERN.test(h.currentHash))), hooks: pendingHooks}
        })
    }
}

/** @summary Applies explicit operator hook approvals via Codex `app-server` strictly for custody-verified Fleet user hooks. */
export async function approveCodexFleetHooks({agent, instanceRoot, cwd, resolveBinary, launcherPath, wakeBinding = null, approvals, signal}) {
    if (!canConfigureCodexHelpers(agent)) throw hookRefusal('codex-hook-seat-unsupported', 'This seat does not use Fleet-managed Codex hooks.');
    if (!launcherPath) throw hookRefusal('codex-hook-launcher-unavailable', 'Version-free host Codex hook launcher is unavailable.');
    await verifyCodexHookLauncherCustody(launcherPath);

    const parsed = parseApproveCodexFleetHooksRequest({agentId: agent.id, approvals});
    if (!parsed) throw hookRefusal('codex-hook-approval-invalid', 'Invalid Codex hook approval payload.');

    const home = codexHomeFor(agent, instanceRoot), resolvedCwd = cwd ?? agent.seatHome, hookPath = path.join(home, 'hooks.json');
    const {configPath} = await ensureManagedCodexHome({instanceRoot, home, create: false});

    const targets = [];
    for (const item of parsed.approvals) {
        if (item.slot === CODEX_FLEET_HOOK_SLOTS.helperGuard) {
            if (!await isCodexHelperPolicyEnrolled(agent.seatHome)) throw hookRefusal('codex-hook-not-enrolled', 'Codex helper policy is not enrolled for this seat.');
            targets.push({...item, eventName: 'preToolUse', command: buildCodexHelperGuardCommand({launcherPath, codexHome: home})})
        } else {
            if (!wakeBinding || !isCanonicalPath(wakeBinding.manifestPath) || !isCanonicalPath(wakeBinding.stateDir)) {
                throw hookRefusal('codex-hook-wake-unavailable', 'Codex wake hook binding is unavailable for this seat.')
            }
            targets.push({...item, eventName: 'userPromptSubmit', command: buildCodexWakeHookCommand({launcherPath, manifestPath: wakeBinding.manifestPath, stateDir: wakeBinding.stateDir, agentId: agent.id})})
        }
    }

    signal?.throwIfAborted();
    const verified = await withCodexAppServer({binary: resolveBinary(), home, cwd: resolvedCwd, signal}, async request => {
        const before = await readHooksReport(request, resolvedCwd);
        if (!before || before.errors?.length) throw hookRefusal('codex-hook-inventory-unavailable', 'Codex could not list hooks for this seat.');
        const layer = (await request('config/read', {includeLayers: true, cwd: resolvedCwd})).layers?.find(e => e.name?.file === configPath);
        if (!layer?.version) throw hookRefusal('codex-hook-config-unavailable', 'Missing Codex user configuration layer.');

        const edits = targets.flatMap(t => {
            const match = findExactUserHook(before.hooks, {hookPath, eventName: t.eventName, command: t.command});
            if (!match || typeof match.key !== 'string' || !match.key.startsWith(`${hookPath}:`)) {
                throw hookRefusal('codex-hook-not-found', `Fleet Codex hook '${t.slot}' was not found in this seat’s hooks.json.`)
            }
            if (match.currentHash !== t.currentHash) {
                throw hookRefusal('codex-hook-hash-mismatch', `Fleet Codex hook '${t.slot}' changed before approval; retry Start to review the current fingerprint.`)
            }
            const base = `hooks.state.${JSON.stringify(match.key)}`;
            return [
                {keyPath: `${base}.trusted_hash`, value: match.currentHash, mergeStrategy: 'replace'},
                {keyPath: `${base}.enabled`,      value: true,              mergeStrategy: 'replace'}
            ]
        });

        await request('config/batchWrite', {edits, expectedVersion: layer.version, filePath: configPath, reloadUserConfig: true});
        const after = await readHooksReport(request, resolvedCwd);
        if (!after || after.errors?.length) throw hookRefusal('codex-hook-verify-failed', 'Codex could not verify hooks after approval.');

        return targets.map(t => {
            const match = findExactUserHook(after.hooks, {hookPath, eventName: t.eventName, command: t.command});
            if (!isTrustedHook(match) || match.currentHash !== t.currentHash) {
                throw hookRefusal('codex-hook-verify-failed', `Codex did not confirm trust for '${t.slot}'.`)
            }
            return sanitizePendingHook({slot: t.slot, trustStatus: match.trustStatus, enabled: match.enabled, currentHash: match.currentHash})
        })
    });

    return {status: 'approved', agentId: agent.id, hooks: verified}
}

/** @summary Manager-side orchestrator for operator-admitted `approveCodexFleetHooks` requests. */
export async function approveManagedSeatCodexHooks({manager, request, admission}) {
    if (!admission?.ownerPrincipal) return {status: 'rejected', code: 'codex-hook-operator-required', reason: 'Operator admission is required to approve Fleet Codex hooks.'};
    const parsed = parseApproveCodexFleetHooksRequest(request);
    if (!parsed) return {status: 'rejected', code: 'codex-hook-approval-invalid', reason: 'The Codex hook approval request is invalid.'};

    const {agentId, approvals} = parsed, lifecycle = manager.getLifecycleService(), registry = lifecycle.getRegistry();
    const agent = registry.getDefinition?.(agentId) ?? registry.getAgent(agentId);
    if (!agent) return {status: 'rejected', code: 'codex-hook-seat-unknown', reason: `Unknown agent '${agentId}'.`};
    if (!canConfigureCodexHelpers(agent)) return {status: 'rejected', code: 'codex-hook-seat-unsupported', reason: 'This seat does not use Fleet-managed Codex hooks.'};

    return manager.withSeatHome(agentId, async () => {
        try {
            manager.assertStartPermitted('approveCodexFleetHooks', agentId, await manager.seatParticipation(agentId))
        } catch (error) {
            return {status: 'rejected', code: 'codex-hook-start-refused', reason: error.message.replace(/^(?:FleetManager\.)?approveCodexFleetHooks:\s*/, '')}
        }
        if (lifecycle.isRunning?.(agentId) === true) {
            return {status: 'rejected', code: 'codex-hook-seat-running', reason: 'Stop the seat before approving Fleet Codex hooks.'}
        }

        const wakeOpts    = manager.wakeStateOptions || {};
        const wakeBinding = isCanonicalPath(wakeOpts.wakeReceiverManifestPath) && isCanonicalPath(wakeOpts.wakeReceiverStateDir)
            ? {manifestPath: wakeOpts.wakeReceiverManifestPath, stateDir: wakeOpts.wakeReceiverStateDir} : null;
        let cwd = agent.seatHome;
        if (agent.metadata?.repo?.repoSlug && isCanonicalPath(manager.getManagedRoot?.())) {
            const candidate = deriveAgentRepoPath({managedRoot: manager.getManagedRoot(), agentId: agent.id, repoSlug: agent.metadata.repo.repoSlug});
            try { if ((await fs.lstat(candidate)).isDirectory()) cwd = candidate } catch {}
        }

        try {
            const launcherPath = manager.codexHookLauncherPath ?? await resolveInstalledCodexHookLauncher(lifecycle.installedRuntime);
            return await approveCodexFleetHooks({
                agent, instanceRoot: lifecycle.getInstanceRoot(), cwd, launcherPath, wakeBinding, approvals,
                resolveBinary: () => {
                    const generation = lifecycle.selectedHarnessGeneration?.(agent.harnessType);
                    return generation ? lifecycle.harnessGenerationLaunch(agent.harnessType, generation).binaryPath
                        : lifecycle.getHarnessBinaryPath('codex')
                }
            })
        } catch (error) {
            if (error?.isCodexHookRefusal) return {status: 'rejected', code: error.code, reason: error.message};
            throw error
        }
    })
}
