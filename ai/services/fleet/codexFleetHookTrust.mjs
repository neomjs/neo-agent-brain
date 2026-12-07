import fs                        from 'node:fs/promises';
import path                      from 'node:path';
import {withCodexAppServer}      from './codexAppServer.mjs';
import {deriveAgentInstanceHome} from './deriveAgentInstanceHome.mjs';
import {deriveAgentRepoPath}     from './deriveAgentRepoPath.mjs';
import {deriveCodexHome}         from './deriveHarnessLaunchSpec.mjs';
import {
    buildCodexHelperGuardCommand,
    buildCodexWakeHookCommand,
    probeCodexHookLauncher,
    resolveCodexHookLauncherPath,
    verifyCodexHookLauncherCustody
} from './codexHookLauncher.mjs';
import {
    canConfigureCodexHelpers,
    ensureManagedCodexHome,
    HELPER_GUARD_LABEL,
    HELPER_GUARD_MATCHER,
    isCodexHelperPolicyEnrolled,
    reconcileCodexHelperPolicy
} from './codexHelperPolicy.mjs';

/**
 * @module ai/services/fleet/codexFleetHookTrust
 * @summary Operator-initiated in-app trust approval and structured pre-Start refusal projection for
 * Fleet-owned Codex Desktop hooks (`PreToolUse` helper-guard and `UserPromptSubmit` wake admission).
 *
 * Background provisioning never silently writes Codex's `[hooks.state]` trust hashes. Instead,
 * Start fails closed with a path-free `FLEET_CODEX_HOOK_APPROVAL_REQUIRED` refusal naming the
 * exact pending Fleet hooks and their live `sha256` fingerprints, and the operator-admitted
 * `approveCodexFleetHooks` verb applies explicit operator consent through Codex's own
 * `app-server` `config/batchWrite` RPC — strictly scoped to custody-verified (`0500` non-symlink)
 * `codex-hook-launcher` user hooks inside `<codex-home>/hooks.json`.
 */

/** Closed Start refusal code when one or more Fleet-owned Codex hooks await operator approval. */
export const CODEX_HOOK_APPROVAL_REQUIRED_CODE = 'FLEET_CODEX_HOOK_APPROVAL_REQUIRED';

/** Closed Start refusal code when Codex `hooks/list` omits a prepared Fleet wake hook entry. */
export const CODEX_HOOK_INVENTORY_UNVERIFIED_CODE = 'FLEET_CODEX_HOOK_INVENTORY_UNVERIFIED';

/** Closed slot identifiers for Fleet-owned user hooks in `<codex-home>/hooks.json`. */
export const CODEX_FLEET_HOOK_SLOTS = Object.freeze({
    helperGuard  : 'helper-guard',
    wakeAdmission: 'wake-admission'
});

/** Codex native trust statuses that permit hook execution without further review. */
export const CODEX_HOOK_TRUSTED_STATUSES = Object.freeze(['trusted', 'managed']);

/** Display label of Fleet's `UserPromptSubmit` wake-admission hook. */
export const WAKE_ADMISSION_LABEL = 'Neo Codex wake admission';

const
    AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/,
    HASH_PATTERN     = /^sha256:[a-f0-9]{64}$/,
    VALID_SLOTS      = new Set(Object.values(CODEX_FLEET_HOOK_SLOTS)),
    SLOT_META        = Object.freeze({
        [CODEX_FLEET_HOOK_SLOTS.helperGuard]  : Object.freeze({eventName: 'preToolUse',       label: HELPER_GUARD_LABEL}),
        [CODEX_FLEET_HOOK_SLOTS.wakeAdmission]: Object.freeze({eventName: 'userPromptSubmit', label: WAKE_ADMISSION_LABEL})
    });

const absolute = value => typeof value === 'string' && value.length > 0 && !value.includes('\0') &&
    path.isAbsolute(value) && path.resolve(value) === value;

/**
 * @summary Formats a concise human-readable refusal reason without leaking local paths.
 * @param {Object[]} hooks Sanitized pending hook descriptors.
 * @returns {String}
 */
export function formatCodexHookRefusalReason(hooks) {
    if (!Array.isArray(hooks) || hooks.length === 0) {
        return 'Fleet Codex hooks need approval before Start.'
    }
    if (hooks.length === 1) {
        return `Fleet Codex hook “${hooks[0].label}” needs approval before Start.`
    }
    return `${hooks.length} Fleet Codex hooks need approval before Start.`
}

/**
 * @summary Sanitizes one pending hook descriptor so no local filesystem paths cross the wire.
 * @param {Object} entry Raw hook descriptor.
 * @returns {Object|null}
 */
function sanitizePendingHook(entry) {
    if (!entry || typeof entry !== 'object' || !VALID_SLOTS.has(entry.slot) ||
        typeof entry.currentHash !== 'string' || !entry.currentHash) {
        return null
    }
    const meta = SLOT_META[entry.slot];
    return {
        slot       : entry.slot,
        eventName  : meta.eventName,
        label      : meta.label,
        trustStatus: typeof entry.trustStatus === 'string' ? entry.trustStatus : 'untrusted',
        enabled    : Boolean(entry.enabled),
        currentHash: entry.currentHash
    }
}

/**
 * @summary Projects a Fleet Codex hook trust error into the canonical wire Start refusal envelope.
 * Returns `null` for unrelated errors so `startOutcome` keeps ordinary dispatch behavior.
 * @param {Error|Object} error Thrown error from `startAgentProvisioned`.
 * @returns {Object|null}
 */
export function codexHookStartRefusalOf(error) {
    const code = error?.code;
    if (code === CODEX_HOOK_INVENTORY_UNVERIFIED_CODE) {
        return {
            status: 'rejected',
            code  : CODEX_HOOK_INVENTORY_UNVERIFIED_CODE,
            reason: 'Codex hook inventory did not report the prepared Fleet wake hook; retry Start or check the seat hook configuration.'
        }
    }
    if (code !== CODEX_HOOK_APPROVAL_REQUIRED_CODE && code !== 'FLEET_CODEX_HELPER_TRUST_REQUIRED') {
        return null
    }
    const rawHooks = Array.isArray(error.codexHookApproval?.hooks)
        ? error.codexHookApproval.hooks
        : typeof error.fingerprint === 'string' && error.fingerprint
            ? [{
                slot       : CODEX_FLEET_HOOK_SLOTS.helperGuard,
                trustStatus: error.trustStatus ?? 'untrusted',
                enabled    : Boolean(error.enabled),
                currentHash: error.fingerprint
            }]
            : [];
    const hooks = rawHooks.map(sanitizePendingHook).filter(Boolean);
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

/**
 * @summary Parses and strictly validates the wire payload for `approveCodexFleetHooks`.
 * Rejects unknown fields, duplicate slots, non-SHA-256 hashes, and invalid seat identifiers.
 * @param {*} params Wire params.
 * @returns {{agentId: String, approvals: Array<{slot: String, currentHash: String}>}|null}
 */
export function parseApproveCodexFleetHooksRequest(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
    if (Object.keys(params).sort().join(',') !== 'agentId,approvals') return null;
    const {agentId, approvals} = params;
    if (typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId) ||
        !Array.isArray(approvals) || approvals.length === 0 || approvals.length > VALID_SLOTS.size) {
        return null
    }
    const seen = new Set(), normalized = [];
    for (const item of approvals) {
        if (!item || typeof item !== 'object' || Array.isArray(item) ||
            Object.keys(item).sort().join(',') !== 'currentHash,slot') return null;
        if (!VALID_SLOTS.has(item.slot) || seen.has(item.slot) ||
            typeof item.currentHash !== 'string' || !HASH_PATTERN.test(item.currentHash)) {
            return null
        }
        seen.add(item.slot);
        normalized.push({slot: item.slot, currentHash: item.currentHash})
    }
    return {agentId, approvals: normalized}
}

/**
 * @summary Matches one Fleet-owned user hook inside a `hooks/list` report for `cwd`.
 * Refuses project hooks, foreign source paths, missing hashes, or ambiguous duplicates.
 * @param {Object[]} hooks `hooks/list` entries for the seat's workspace.
 * @param {Object} expected `{hookPath, eventName, command, matcher?}`.
 * @returns {Object|null} Single matched entry or `null` when absent.
 */
function findExactUserHook(hooks, {hookPath, eventName, command, matcher = null}) {
    const matches = (hooks ?? []).filter(entry =>
        entry?.sourcePath === hookPath &&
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
 * @summary Collects sanitized pending Fleet-owned Codex hooks from a live `hooks/list` report.
 * @param {Object} options
 * @param {Object} options.report Single `cwd` report from `hooks/list`.
 * @param {String} options.hookPath Canonical `<codex-home>/hooks.json` path.
 * @param {String|null} [options.helperCommand=null] Expected `PreToolUse` helper-guard command.
 * @param {String|null} [options.helperMatcher=null] Expected `PreToolUse` matcher when `helperCommand` is checked.
 * @param {String|null} [options.wakeCommand=null] Expected `UserPromptSubmit` wake-admission command.
 * @returns {{pendingHooks: Object[], helper: Object|null, wake: Object|null}}
 */
export function collectPendingCodexFleetHooks({report, hookPath, helperCommand = null, helperMatcher = null, wakeCommand = null}) {
    if (!report || report.errors?.length) {
        throw new Error('Codex could not verify the installed Fleet hook declarations')
    }
    const pendingHooks = [];
    let   helper       = null, wake = null;
    if (helperCommand) {
        helper = findExactUserHook(report.hooks, {hookPath, eventName: 'preToolUse', command: helperCommand, matcher: helperMatcher});
        if (!helper) throw new Error('Codex could not verify the installed helper declaration');
        if (!helper.enabled || !CODEX_HOOK_TRUSTED_STATUSES.includes(helper.trustStatus)) {
            pendingHooks.push(sanitizePendingHook({
                slot       : CODEX_FLEET_HOOK_SLOTS.helperGuard,
                trustStatus: helper.trustStatus,
                enabled    : helper.enabled,
                currentHash: helper.currentHash
            }))
        }
    }
    if (wakeCommand) {
        wake = findExactUserHook(report.hooks, {hookPath, eventName: 'userPromptSubmit', command: wakeCommand});
        if (!wake) {
            throw Object.assign(
                new Error('Codex hook inventory did not report the prepared Fleet wake hook; retry Start or check the seat hook configuration.'),
                {code: CODEX_HOOK_INVENTORY_UNVERIFIED_CODE}
            )
        }
        if (!wake.enabled || !CODEX_HOOK_TRUSTED_STATUSES.includes(wake.trustStatus)) {
            pendingHooks.push(sanitizePendingHook({
                slot       : CODEX_FLEET_HOOK_SLOTS.wakeAdmission,
                trustStatus: wake.trustStatus,
                enabled    : wake.enabled,
                currentHash: wake.currentHash
            }))
        }
    }
    return {pendingHooks, helper, wake}
}

/**
 * @summary Before a managed Start, reconciles any enrolled helper-guard hook and verifies trust for
 * all materialized Fleet-owned Codex user hooks (`helper-guard` and `wake-admission`). Never writes
 * `trusted_hash` silently; throws a structured `FLEET_CODEX_HOOK_APPROVAL_REQUIRED` refusal when
 * any Fleet hook requires explicit operator approval in Fleet Manager.
 * @param {Object} options Seat definition, instance root, checkout, launcher, optional wake command, binary resolver, signal.
 * @returns {Promise<void>}
 */
export async function requireCodexFleetHooks({
    agent,
    instanceRoot,
    cwd,
    resolveBinary,
    launcherPath = null,
    wakeCommand  = null,
    signal
}) {
    if (!canConfigureCodexHelpers(agent)) return;
    const enrolled  = await isCodexHelperPolicyEnrolled(agent.seatHome);
    const checkWake = Boolean(launcherPath && wakeCommand);
    if (!enrolled && !checkWake) return;
    if (launcherPath) await verifyCodexHookLauncherCustody(launcherPath);

    const home = deriveCodexHome({harnessType: agent.harnessType, instanceHome: deriveAgentInstanceHome({
        instanceRoot, agentId: agent.id, harnessType: agent.harnessType
    })});
    const resolvedCwd = cwd ?? agent.seatHome;
    const hookPath    = path.join(home, 'hooks.json');

    await ensureManagedCodexHome({instanceRoot, home});
    signal?.throwIfAborted();

    const {pendingHooks, helper} = await withCodexAppServer({binary: resolveBinary(), home, cwd: resolvedCwd, signal}, async request => {
        let helperCommand = null;
        if (enrolled) {
            const reconciled = await reconcileCodexHelperPolicy({home, cwd: resolvedCwd, request, launcherPath});
            if (!launcherPath) {
                const pending = (!reconciled.enabled || !CODEX_HOOK_TRUSTED_STATUSES.includes(reconciled.trustStatus))
                    ? [sanitizePendingHook({
                        slot       : CODEX_FLEET_HOOK_SLOTS.helperGuard,
                        trustStatus: reconciled.trustStatus,
                        enabled    : reconciled.enabled,
                        currentHash: reconciled.fingerprint
                    })].filter(Boolean)
                    : [];
                return {pendingHooks: pending, helper: reconciled}
            }
            helperCommand = buildCodexHelperGuardCommand({launcherPath, codexHome: home})
        }
        const report = (await request('hooks/list', {cwds: [resolvedCwd]})).data?.find(entry => entry.cwd === resolvedCwd);
        return collectPendingCodexFleetHooks({
            report,
            hookPath,
            helperCommand,
            helperMatcher: helperCommand ? HELPER_GUARD_MATCHER : null,
            wakeCommand  : checkWake ? wakeCommand : null
        })
    });

    if (pendingHooks.length > 0) {
        const canApproveInApp = Boolean(launcherPath && pendingHooks.every(hook => HASH_PATTERN.test(hook.currentHash)));
        throw Object.assign(new Error(formatCodexHookRefusalReason(pendingHooks)), {
            code             : CODEX_HOOK_APPROVAL_REQUIRED_CODE,
            codexHookApproval: {canApproveInApp, hooks: pendingHooks},
            ...(helper ? {enabled: helper.enabled, trustStatus: helper.trustStatus, fingerprint: helper.currentHash ?? helper.fingerprint} : {})
        })
    }
}

/**
 * @summary Verifies canonical private Codex home custody without creating or mutating directories.
 * @param {String} instanceRoot Canonical Fleet instance root.
 * @param {String} home Derived `<codex-home>` path.
 * @returns {Promise<String>} Verified `<codex-home>/config.toml` path.
 */
async function verifyExistingCodexHome(instanceRoot, home) {
    if (!absolute(instanceRoot) || await fs.realpath(instanceRoot) !== instanceRoot) {
        throw Object.assign(new Error('Unexpected Codex instance root'), {code: 'codex-hook-home-unproven'})
    }
    if (await fs.realpath(home) !== home || !(await fs.lstat(home)).isDirectory()) {
        throw Object.assign(new Error('Managed Codex home is unavailable'), {code: 'codex-hook-home-unproven'})
    }
    const configPath = path.join(home, 'config.toml');
    const stat       = await fs.lstat(configPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
        throw Object.assign(new Error('Expected a regular Codex home config'), {code: 'codex-hook-home-unproven'})
    }
    return configPath
}

/**
 * @summary Applies explicit operator hook approvals through Codex's native `app-server` RPC,
 * strictly scoped to custody-verified `codex-hook-launcher` user hooks in `<codex-home>/hooks.json`.
 * Never approves repository `.codex/hooks.json` hooks, arbitrary user hooks, or mismatched hashes.
 * @param {Object} options
 * @returns {Promise<{status: 'approved', agentId: String, hooks: Object[]}>}
 */
export async function approveCodexFleetHooks({
    agent,
    instanceRoot,
    cwd,
    resolveBinary,
    launcherPath,
    wakeBinding = null,
    approvals,
    signal
}) {
    if (!canConfigureCodexHelpers(agent)) {
        throw Object.assign(new Error('This seat does not use Fleet-managed Codex hooks.'), {code: 'codex-hook-seat-unsupported'})
    }
    if (!launcherPath) {
        throw Object.assign(new Error('Version-free host Codex hook launcher is unavailable.'), {code: 'codex-hook-launcher-unavailable'})
    }
    await verifyCodexHookLauncherCustody(launcherPath);

    const parsed = parseApproveCodexFleetHooksRequest({agentId: agent.id, approvals});
    if (!parsed) {
        throw Object.assign(new Error('Invalid Codex hook approval payload.'), {code: 'codex-hook-approval-invalid'})
    }

    const home = deriveCodexHome({harnessType: agent.harnessType, instanceHome: deriveAgentInstanceHome({
        instanceRoot, agentId: agent.id, harnessType: agent.harnessType
    })});
    const configPath  = await verifyExistingCodexHome(instanceRoot, home);
    const hookPath    = path.join(home, 'hooks.json');
    const resolvedCwd = cwd ?? agent.seatHome;

    const expectedCommands = new Map();
    for (const item of parsed.approvals) {
        if (item.slot === CODEX_FLEET_HOOK_SLOTS.helperGuard) {
            if (!await isCodexHelperPolicyEnrolled(agent.seatHome)) {
                throw Object.assign(new Error('Codex helper policy is not enrolled for this seat.'), {code: 'codex-hook-not-enrolled'})
            }
            expectedCommands.set(item.slot, {
                eventName: 'preToolUse',
                command  : buildCodexHelperGuardCommand({launcherPath, codexHome: home})
            })
        } else if (item.slot === CODEX_FLEET_HOOK_SLOTS.wakeAdmission) {
            if (!wakeBinding || !absolute(wakeBinding.manifestPath) || !absolute(wakeBinding.stateDir)) {
                throw Object.assign(new Error('Codex wake hook binding is unavailable for this seat.'), {code: 'codex-hook-wake-unavailable'})
            }
            expectedCommands.set(item.slot, {
                eventName: 'userPromptSubmit',
                command  : buildCodexWakeHookCommand({
                    launcherPath,
                    manifestPath: wakeBinding.manifestPath,
                    stateDir    : wakeBinding.stateDir,
                    agentId     : agent.id
                })
            })
        }
    }

    signal?.throwIfAborted();
    const verified = await withCodexAppServer({binary: resolveBinary(), home, cwd: resolvedCwd, signal}, async request => {
        const beforeReport = (await request('hooks/list', {cwds: [resolvedCwd]})).data?.find(entry => entry.cwd === resolvedCwd);
        if (!beforeReport || beforeReport.errors?.length) {
            throw Object.assign(new Error('Codex could not list hooks for this seat.'), {code: 'codex-hook-inventory-unavailable'})
        }
        const settings = await request('config/read', {includeLayers: true, cwd: resolvedCwd});
        const layer    = settings.layers?.find(entry => entry.name?.file === configPath);
        if (!layer?.version) {
            throw Object.assign(new Error('Missing Codex user configuration layer.'), {code: 'codex-hook-config-unavailable'})
        }

        const edits = [];
        for (const item of parsed.approvals) {
            const spec  = expectedCommands.get(item.slot);
            const match = findExactUserHook(beforeReport.hooks, {hookPath, eventName: spec.eventName, command: spec.command});
            if (!match || typeof match.key !== 'string' || !match.key.startsWith(`${hookPath}:`)) {
                throw Object.assign(new Error(`Fleet Codex hook '${item.slot}' was not found in this seat’s hooks.json.`), {code: 'codex-hook-not-found'})
            }
            if (match.currentHash !== item.currentHash) {
                throw Object.assign(new Error(`Fleet Codex hook '${item.slot}' changed before approval; retry Start to review the current fingerprint.`), {code: 'codex-hook-hash-mismatch'})
            }
            const baseKey = `hooks.state.${JSON.stringify(match.key)}`;
            edits.push(
                {keyPath: `${baseKey}.trusted_hash`, value: match.currentHash, mergeStrategy: 'replace'},
                {keyPath: `${baseKey}.enabled`,      value: true,              mergeStrategy: 'replace'}
            )
        }

        await request('config/batchWrite', {
            edits,
            expectedVersion : layer.version,
            filePath        : configPath,
            reloadUserConfig: true
        });

        const afterReport = (await request('hooks/list', {cwds: [resolvedCwd]})).data?.find(entry => entry.cwd === resolvedCwd);
        if (!afterReport || afterReport.errors?.length) {
            throw Object.assign(new Error('Codex could not verify hooks after approval.'), {code: 'codex-hook-verify-failed'})
        }

        const results = [];
        for (const item of parsed.approvals) {
            const spec  = expectedCommands.get(item.slot);
            const after = findExactUserHook(afterReport.hooks, {hookPath, eventName: spec.eventName, command: spec.command});
            if (!after || !after.enabled || !CODEX_HOOK_TRUSTED_STATUSES.includes(after.trustStatus) || after.currentHash !== item.currentHash) {
                throw Object.assign(new Error(`Codex did not confirm trust for '${item.slot}'.`), {code: 'codex-hook-verify-failed'})
            }
            results.push(sanitizePendingHook({
                slot       : item.slot,
                trustStatus: after.trustStatus,
                enabled    : after.enabled,
                currentHash: after.currentHash
            }))
        }
        return results
    });

    return {status: 'approved', agentId: agent.id, hooks: verified}
}

/**
 * @summary Manager-side orchestrator for operator-admitted `approveCodexFleetHooks` requests.
 * Serializes against concurrent Start via `manager.withSeatHome`, verifies launch authority and
 * stopped state, derives canonical paths/binary server-side, and returns a bounded domain outcome.
 * @param {Object} options `{manager, request, admission}`.
 * @returns {Promise<Object>}
 */
export async function approveManagedSeatCodexHooks({manager, request, admission}) {
    if (!admission?.ownerPrincipal) {
        return {status: 'rejected', code: 'codex-hook-operator-required', reason: 'Operator admission is required to approve Fleet Codex hooks.'}
    }
    const parsed = parseApproveCodexFleetHooksRequest(request);
    if (!parsed) {
        return {status: 'rejected', code: 'codex-hook-approval-invalid', reason: 'The Codex hook approval request is invalid.'}
    }

    const {agentId, approvals} = parsed;
    const lifecycle            = manager.getLifecycleService();
    const registry             = lifecycle.getRegistry();
    const agent                = registry.getDefinition?.(agentId) ?? registry.getAgent(agentId);
    if (!agent) {
        return {status: 'rejected', code: 'codex-hook-seat-unknown', reason: `Unknown agent '${agentId}'.`}
    }
    if (!canConfigureCodexHelpers(agent)) {
        return {status: 'rejected', code: 'codex-hook-seat-unsupported', reason: 'This seat does not use Fleet-managed Codex hooks.'}
    }

    return manager.withSeatHome(agentId, async () => {
        try {
            manager.assertStartPermitted('approveCodexFleetHooks', agentId, await manager.seatParticipation(agentId));
        } catch (error) {
            return {status: 'rejected', code: 'codex-hook-start-refused', reason: error.message.replace(/^(?:FleetManager\.)?approveCodexFleetHooks:\s*/, '')}
        }
        if (lifecycle.isRunning?.(agentId) === true) {
            return {status: 'rejected', code: 'codex-hook-seat-running', reason: 'Stop the seat before approving Fleet Codex hooks.'}
        }

        let launcherPath = manager.codexHookLauncherPath ?? null;
        if (!launcherPath) {
            const generationDirectory = lifecycle.installedRuntime?.generation?.directory;
            if (generationDirectory) {
                try {
                    const probed = await probeCodexHookLauncher(resolveCodexHookLauncherPath({generationDirectory}));
                    launcherPath = probed.present ? probed.path : null
                } catch (error) {
                    return {status: 'rejected', code: error.code || 'codex-hook-launcher-unproven', reason: 'The host Codex hook launcher failed custody verification.'}
                }
            }
        }

        const wakeOpts    = manager.wakeStateOptions || {};
        const wakeBinding = absolute(wakeOpts.wakeReceiverManifestPath) && absolute(wakeOpts.wakeReceiverStateDir)
            ? {manifestPath: wakeOpts.wakeReceiverManifestPath, stateDir: wakeOpts.wakeReceiverStateDir}
            : null;
        let cwd = agent.seatHome;
        if (agent.metadata?.repo?.repoSlug && absolute(manager.getManagedRoot?.())) {
            const candidate = deriveAgentRepoPath({
                managedRoot: manager.getManagedRoot(),
                agentId    : agent.id,
                repoSlug   : agent.metadata.repo.repoSlug
            });
            try {
                if ((await fs.lstat(candidate)).isDirectory()) cwd = candidate
            } catch { /* fall back to seatHome when checkout does not exist yet */ }
        }

        try {
            return await approveCodexFleetHooks({
                agent,
                instanceRoot : lifecycle.getInstanceRoot(),
                cwd,
                launcherPath,
                wakeBinding,
                approvals,
                resolveBinary: () => {
                    const generation = lifecycle.selectedHarnessGeneration?.(agent.harnessType);
                    return generation ? lifecycle.harnessGenerationLaunch(agent.harnessType, generation).binaryPath
                        : lifecycle.getHarnessBinaryPath('codex')
                }
            })
        } catch (error) {
            const safeCodes = new Set([
                'codex-hook-seat-unsupported', 'codex-hook-launcher-unavailable', 'codex-hook-approval-invalid',
                'codex-hook-home-unproven', 'codex-hook-not-enrolled', 'codex-hook-wake-unavailable',
                'codex-hook-inventory-unavailable', 'codex-hook-config-unavailable', 'codex-hook-not-found',
                'codex-hook-hash-mismatch', 'codex-hook-verify-failed', 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'
            ]);
            if (safeCodes.has(error?.code)) {
                return {status: 'rejected', code: error.code, reason: error.message}
            }
            throw error
        }
    })
}
