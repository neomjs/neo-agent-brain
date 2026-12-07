import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'CodexFleetHookTrustTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect} from '@playwright/test';
import fsSync         from 'node:fs';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    approveCodexFleetHooks,
    approveManagedSeatCodexHooks,
    CODEX_FLEET_HOOK_SLOTS,
    CODEX_HOOK_APPROVAL_REQUIRED_CODE,
    CODEX_HOOK_INVENTORY_UNVERIFIED_CODE,
    codexHookStartRefusalOf,
    collectPendingCodexFleetHooks,
    parseApproveCodexFleetHooksRequest,
    requireCodexFleetHooks,
    WAKE_ADMISSION_LABEL
} from '../../../../../../ai/services/fleet/codexFleetHookTrust.mjs';
import {
    HELPER_GUARD_LABEL,
    HELPER_GUARD_MATCHER
} from '../../../../../../ai/services/fleet/codexHelperPolicy.mjs';
import {
    buildCodexHelperGuardCommand,
    buildCodexWakeHookCommand
} from '../../../../../../ai/services/fleet/codexHookLauncher.mjs';
import {materializeCodexWakeAdmission} from '../../../../../../ai/daemons/wake/codexSessionWake.mjs';
import {deriveAgentInstanceHome}       from '../../../../../../ai/services/fleet/deriveAgentInstanceHome.mjs';
import {deriveCodexHome}               from '../../../../../../ai/services/fleet/deriveHarnessLaunchSpec.mjs';
import {dispatchFleetRequest}          from '../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {createFleetWireOffer}          from '../../../../../../src/fleet/contract/wire.mjs';
import FleetControlBridge              from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';

const HASH_A = 'sha256:' + 'a'.repeat(64);
const HASH_B = 'sha256:' + 'b'.repeat(64);
const HASH_C = 'sha256:' + 'c'.repeat(64);

/**
 * @summary Builds a deterministic fake `codex app-server` executable backed by an on-disk JSON state file
 * so `hooks/list`, `config/read`, and `config/batchWrite` persist across separate process invocations.
 */
async function writeFakeCodexBinary(dir, {projectHooks = []} = {}) {
    const binary    = path.join(dir, 'fake-codex');
    const stateFile = path.join(dir, 'fake-codex-state.json');
    await fs.writeFile(stateFile, JSON.stringify({trusted: {}, enabled: {}, projectHooks}), {mode: 0o600});
    await fs.writeFile(binary, `#!${process.execPath}
const crypto   = require('node:crypto');
const fs       = require('node:fs');
const path     = require('node:path');
const readline = require('node:readline');

const stateFile = ${JSON.stringify(stateFile)};
const loadState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const saveState = s => fs.writeFileSync(stateFile, JSON.stringify(s));
const hashHook  = (eventName, group, hook) => 'sha256:' + crypto.createHash('sha256')
  .update(JSON.stringify({eventName, matcher: group.matcher ?? null, command: hook.command, timeout: hook.timeout, statusMessage: hook.statusMessage}))
  .digest('hex');

let cwd = process.cwd(), localConfig = {}, version = 1;

readline.createInterface({input: process.stdin}).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.id) return;
  const {id, method, params} = msg;
  const codexHome  = process.env.CODEX_HOME;
  const configPath = path.join(codexHome, 'config.toml');
  const hooksPath  = path.join(codexHome, 'hooks.json');
  let result = {};

  if (method === 'initialize') {
    result = {serverInfo: {name: 'fake-codex', version: '1'}};
  } else if (method === 'config/read') {
    cwd = params.cwd;
    result = {layers: [{name: {file: configPath}, version: 'v' + version, config: localConfig}]};
  } else if (method === 'config/batchWrite') {
    const state = loadState();
    for (const edit of params.edits) {
      const m = /^hooks\\.state\\."([^"]+)"\\.(trusted_hash|enabled)$/.exec(edit.keyPath);
      if (m) {
        if (m[2] === 'trusted_hash') state.trusted[m[1]] = edit.value;
        if (m[2] === 'enabled')      state.enabled[m[1]] = edit.value;
      } else {
        const keys = edit.keyPath.split('.'), last = keys.pop();
        let target = localConfig;
        for (const k of keys) target = target[k] ||= {};
        target[last] = edit.value;
      }
    }
    version++;
    saveState(state);
    result = {version: 'v' + version};
  } else if (method === 'hooks/list') {
    const state = loadState();
    const hooks = [];
    let parsed = {};
    try { parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf8')); } catch {}
    const eventMap = {PreToolUse: ['preToolUse', 'pre_tool_use'], UserPromptSubmit: ['userPromptSubmit', 'user_prompt_submit']};
    for (const [section, [eventName, keyEvent]] of Object.entries(eventMap)) {
      const groups = parsed?.hooks?.[section] ?? [];
      groups.forEach((group, gIdx) => {
        (group.hooks ?? []).forEach((hook, hIdx) => {
          const key         = hooksPath + ':' + keyEvent + ':' + gIdx + ':' + hIdx;
          const currentHash = hashHook(eventName, group, hook);
          const prevTrust   = state.trusted[key];
          const trustStatus = !prevTrust ? 'untrusted' : prevTrust === currentHash ? 'trusted' : 'modified';
          const enabled     = Object.hasOwn(state.enabled, key) ? state.enabled[key] : true;
          hooks.push({
            key, eventName, handlerType: 'command', command: hook.command,
            matcher: group.matcher ?? null, timeoutSec: hook.timeout, statusMessage: hook.statusMessage,
            sourcePath: hooksPath, source: 'user', enabled, currentHash, trustStatus
          });
        });
      });
    }
    for (const proj of (state.projectHooks ?? [])) hooks.push(proj);
    result = {data: [{cwd: params.cwds[0], errors: [], hooks}]};
  }
  process.stdout.write(JSON.stringify({id, result}) + '\\n');
});
`, {mode: 0o755});
    return {binary, stateFile}
}

/** @summary Finds an installed managed Codex CLI binary on the host when available for native smoke verification. */
function findInstalledCodexBinary() {
    const root = path.join(os.homedir(), '.neo-ai', 'harnesses', 'codex-desktop');
    try {
        for (const entry of fsSync.readdirSync(root)) {
            const candidate = path.join(root, entry, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex');
            if (fsSync.existsSync(candidate)) return candidate
        }
    } catch { /* CI hosts without Codex Desktop installed */ }
    return null
}

test('parseApproveCodexFleetHooksRequest validates strict closed schema and rejects malformed payloads', () => {
    expect(parseApproveCodexFleetHooksRequest({
        agentId  : 'neo-gpt-euclid',
        approvals: [{slot: 'helper-guard', currentHash: HASH_A}, {slot: 'wake-admission', currentHash: HASH_B}]
    })).toEqual({
        agentId  : 'neo-gpt-euclid',
        approvals: [{slot: 'helper-guard', currentHash: HASH_A}, {slot: 'wake-admission', currentHash: HASH_B}]
    });

    // Rejects unknown keys, duplicate slots, bad hashes, empty approvals, path injection
    expect(parseApproveCodexFleetHooksRequest(null)).toBeNull();
    expect(parseApproveCodexFleetHooksRequest({agentId: 'euclid', approvals: []})).toBeNull();
    expect(parseApproveCodexFleetHooksRequest({agentId: 'euclid', approvals: [{slot: 'helper-guard', currentHash: HASH_A}], extra: 1})).toBeNull();
    expect(parseApproveCodexFleetHooksRequest({agentId: 'euclid', approvals: [{slot: 'helper-guard', currentHash: HASH_A, key: '/etc/passwd'}]})).toBeNull();
    expect(parseApproveCodexFleetHooksRequest({agentId: 'euclid', approvals: [{slot: 'helper-guard', currentHash: HASH_A}, {slot: 'helper-guard', currentHash: HASH_B}]})).toBeNull();
    expect(parseApproveCodexFleetHooksRequest({agentId: 'euclid', approvals: [{slot: 'project-hook', currentHash: HASH_A}]})).toBeNull();
    expect(parseApproveCodexFleetHooksRequest({agentId: 'euclid', approvals: [{slot: 'helper-guard', currentHash: 'not-a-hash'}]})).toBeNull();
    expect(parseApproveCodexFleetHooksRequest({agentId: '../escape', approvals: [{slot: 'helper-guard', currentHash: HASH_A}]})).toBeNull();
});

test('codexHookStartRefusalOf projects structured path-free refusals and ignores unrelated errors', () => {
    expect(codexHookStartRefusalOf(new Error('ordinary failure'))).toBeNull();

    const projected = codexHookStartRefusalOf(Object.assign(new Error('private /Users/secret/path'), {
        code             : CODEX_HOOK_APPROVAL_REQUIRED_CODE,
        codexHookApproval: {
            canApproveInApp: true,
            hooks          : [
                {slot: 'helper-guard', trustStatus: 'modified', enabled: true, currentHash: HASH_A, sourcePath: '/secret/hooks.json'},
                {slot: 'wake-admission', trustStatus: 'untrusted', enabled: true, currentHash: HASH_B}
            ]
        }
    }));

    expect(projected).toEqual({
        status           : 'rejected',
        code             : CODEX_HOOK_APPROVAL_REQUIRED_CODE,
        reason           : '2 Fleet Codex hooks need approval before Start.',
        codexHookApproval: {
            canApproveInApp: true,
            hooks          : [
                {slot: 'helper-guard', eventName: 'preToolUse', label: 'Require fresh Terra or Luna helpers', trustStatus: 'modified', enabled: true, currentHash: HASH_A},
                {slot: 'wake-admission', eventName: 'userPromptSubmit', label: 'Neo Codex wake admission', trustStatus: 'untrusted', enabled: true, currentHash: HASH_B}
            ]
        }
    });
    expect(JSON.stringify(projected)).not.toContain('/Users/secret');
    expect(JSON.stringify(projected)).not.toContain('/secret/hooks.json');

    const legacy = codexHookStartRefusalOf(Object.assign(new Error('legacy'), {
        code       : 'FLEET_CODEX_HELPER_TRUST_REQUIRED',
        enabled    : false,
        trustStatus: 'untrusted',
        fingerprint: 'legacy-hash'
    }));
    expect(legacy).toMatchObject({
        status           : 'rejected',
        code             : CODEX_HOOK_APPROVAL_REQUIRED_CODE,
        codexHookApproval: {canApproveInApp: false, hooks: [{slot: 'helper-guard', currentHash: 'legacy-hash', enabled: false}]}
    });
});

test('requireCodexFleetHooks and approveCodexFleetHooks complete new, modified, and disabled dual-hook flows and fail closed on tampering', async () => {
    const root         = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-hook-trust-')));
    const hooksDir     = path.join(root, 'brain', 'hooks');
    const launcherPath = path.join(hooksDir, 'codex-hook-launcher');
    const instanceRoot = path.join(root, 'instances');
    const seatHome     = path.join(root, 'seat');
    const workspace    = path.join(root, 'workspace');
    const stateDir     = path.join(root, 'wake-state');
    const manifestPath = path.join(root, 'routes.json');

    try {
        await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
        await fs.mkdir(instanceRoot, {recursive: true, mode: 0o700});
        await fs.mkdir(seatHome, {recursive: true, mode: 0o700});
        await fs.mkdir(workspace, {recursive: true, mode: 0o700});
        await fs.mkdir(stateDir, {recursive: true, mode: 0o700});
        await fs.writeFile(manifestPath, '{}', {mode: 0o600});
        await fs.writeFile(path.join(seatHome, '.neo-codex-helper-policy.json'), JSON.stringify({policy: 'fresh-terra-luna'}));

        const agent       = {id: 'neo-gpt-euclid', seatHome, harnessType: 'codex-desktop'};
        const codexHome   = deriveCodexHome({harnessType: agent.harnessType, instanceHome: deriveAgentInstanceHome({instanceRoot, agentId: agent.id, harnessType: agent.harnessType})});
        const wakeBinding = {manifestPath, stateDir};
        const wakeCommand = buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId: agent.id});

        await fs.mkdir(codexHome, {recursive: true, mode: 0o700});
        await fs.writeFile(path.join(codexHome, 'hooks.json'), JSON.stringify({
            hooks: {
                UserPromptSubmit: [{hooks: [{type: 'command', command: wakeCommand, statusMessage: 'Neo Codex wake admission', timeout: 10}]}]
            }
        }, null, 2));

        const {binary, stateFile} = await writeFakeCodexBinary(root, {
            projectHooks: [{
                key        : path.join(workspace, '.codex', 'hooks.json') + ':pre_tool_use:0:0',
                eventName  : 'preToolUse',
                command    : '/bin/echo untrusted-repo-hook',
                sourcePath : path.join(workspace, '.codex', 'hooks.json'),
                source     : 'project',
                enabled    : true,
                currentHash: HASH_C,
                trustStatus: 'untrusted'
            }]
        });

        // 1. Brand-new seat: both helper-guard and wake-admission are untrusted; Start refuses with both hashes.
        let refusal;
        try {
            await requireCodexFleetHooks({agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => binary});
        } catch (error) { refusal = error }
        expect(refusal?.code).toBe(CODEX_HOOK_APPROVAL_REQUIRED_CODE);
        expect(refusal?.codexHookApproval?.canApproveInApp).toBe(true);
        expect(refusal?.codexHookApproval?.hooks.map(h => h.slot)).toEqual(['helper-guard', 'wake-admission']);
        expect(refusal?.codexHookApproval?.hooks.every(h => h.trustStatus === 'untrusted')).toBe(true);

        // 2. Mismatched hash refuses fail-closed without mutating trust state.
        await expect(approveCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeBinding,
            approvals    : [{slot: CODEX_FLEET_HOOK_SLOTS.helperGuard, currentHash: HASH_C}],
            resolveBinary: () => binary
        })).rejects.toMatchObject({code: 'codex-hook-hash-mismatch'});

        // 3. Explicit operator approval with exact reviewed hashes approves both hooks; project hook stays untouched.
        const approvals = refusal.codexHookApproval.hooks.map(({slot, currentHash}) => ({slot, currentHash}));
        const approved  = await approveCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeBinding, approvals,
            resolveBinary: () => binary
        });
        expect(approved.status).toBe('approved');
        expect(approved.hooks.every(h => h.enabled && h.trustStatus === 'trusted')).toBe(true);

        // 4. Subsequent Start check passes cleanly.
        await expect(requireCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => binary
        })).resolves.toBeUndefined();

        // 5. Simulated migration (modified) + disabled hook: Start blocks again, approval restores trusted + enabled=true.
        const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
        for (const key of Object.keys(state.trusted)) {
            state.trusted[key] = HASH_C;
            state.enabled[key] = false;
        }
        await fs.writeFile(stateFile, JSON.stringify(state));

        let modifiedRefusal;
        try {
            await requireCodexFleetHooks({agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => binary});
        } catch (error) { modifiedRefusal = error }
        expect(modifiedRefusal?.code).toBe(CODEX_HOOK_APPROVAL_REQUIRED_CODE);
        expect(modifiedRefusal?.codexHookApproval?.hooks.every(h => h.trustStatus === 'modified' && h.enabled === false)).toBe(true);

        await approveCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeBinding,
            approvals    : modifiedRefusal.codexHookApproval.hooks.map(({slot, currentHash}) => ({slot, currentHash})),
            resolveBinary: () => binary
        });
        await expect(requireCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => binary
        })).resolves.toBeUndefined();

        // 6. Tampered (writable) launcher fails closed before spawning Codex.
        await fs.chmod(launcherPath, 0o700);
        await expect(approveCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeBinding, approvals,
            resolveBinary: () => { throw new Error('must not resolve binary on bad custody') }
        })).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});
    } finally {
        await fs.chmod(hooksDir, 0o700).catch(() => {});
        await fs.chmod(launcherPath, 0o600).catch(() => {});
        await fs.rm(root, {recursive: true, force: true})
    }
});

test('dispatchFleetRequest and FleetControlBridge surface structured Start refusals and gate approveCodexFleetHooks on operator admission', async () => {
    const originalManager = FleetControlBridge.manager;
    const protocol        = createFleetWireOffer();
    try {
        let capturedAdmission = null;
        FleetControlBridge.manager = {
            async startAgent() {
                throw Object.assign(new Error('raw /private/path leak'), {
                    code             : CODEX_HOOK_APPROVAL_REQUIRED_CODE,
                    codexHookApproval: {
                        canApproveInApp: true,
                        hooks          : [{slot: 'helper-guard', trustStatus: 'modified', enabled: true, currentHash: HASH_A}]
                    }
                })
            },
            async approveCodexFleetHooks(request, admission) {
                capturedAdmission = admission;
                if (!admission?.ownerPrincipal) {
                    return {status: 'rejected', code: 'codex-hook-operator-required', reason: 'Operator admission is required to approve Fleet Codex hooks.'}
                }
                return {status: 'approved', agentId: request.agentId, hooks: []}
            }
        };

        const startRes = await dispatchFleetRequest({method: 'startAgent', params: 'neo-gpt-euclid', protocol}, FleetControlBridge);
        expect(startRes.ok).toBe(true);
        expect(startRes.result).toEqual({
            status           : 'rejected',
            code             : CODEX_HOOK_APPROVAL_REQUIRED_CODE,
            reason           : 'Fleet Codex hook “Require fresh Terra or Luna helpers” needs approval before Start.',
            codexHookApproval: {
                canApproveInApp: true,
                hooks          : [{slot: 'helper-guard', eventName: 'preToolUse', label: 'Require fresh Terra or Luna helpers', trustStatus: 'modified', enabled: true, currentHash: HASH_A}]
            }
        });
        expect(JSON.stringify(startRes)).not.toContain('/private/path');

        const unauthRes = await dispatchFleetRequest({
            method: 'approveCodexFleetHooks',
            params: {agentId: 'neo-gpt-euclid', approvals: [{slot: 'helper-guard', currentHash: HASH_A}]},
            protocol
        }, FleetControlBridge, null);
        expect(unauthRes.ok).toBe(true);
        expect(unauthRes.result).toMatchObject({status: 'rejected', code: 'codex-hook-operator-required'});

        const authRes = await dispatchFleetRequest({
            method: 'approveCodexFleetHooks',
            params: {agentId: 'neo-gpt-euclid', approvals: [{slot: 'helper-guard', currentHash: HASH_A}]},
            protocol
        }, FleetControlBridge, {ownerPrincipal: '@tobiu'});
        expect(authRes.ok).toBe(true);
        expect(authRes.result).toEqual({status: 'approved', agentId: 'neo-gpt-euclid', hooks: []});
        expect(capturedAdmission).toEqual({ownerPrincipal: '@tobiu'});
    } finally {
        FleetControlBridge.manager = originalManager
    }
});

test('real native Codex CLI disposable home transitions untrusted and modified Fleet hooks to trusted via approveCodexFleetHooks', async () => {
    const codexBinary = findInstalledCodexBinary();
    test.skip(!codexBinary, 'requires installed managed Codex CLI binary');

    const root         = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-hook-native-')));
    const hooksDir     = path.join(root, 'brain', 'hooks');
    const launcherPath = path.join(hooksDir, 'codex-hook-launcher');
    const instanceRoot = path.join(root, 'instances');
    const seatHome     = path.join(root, 'seat');
    const workspace    = path.join(root, 'workspace');
    const stateDir     = path.join(root, 'wake-state');
    const manifestPath = path.join(root, 'routes.json');

    try {
        await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
        await fs.mkdir(instanceRoot, {recursive: true, mode: 0o700});
        await fs.mkdir(seatHome, {recursive: true, mode: 0o700});
        await fs.mkdir(workspace, {recursive: true, mode: 0o700});
        await fs.mkdir(stateDir, {recursive: true, mode: 0o700});
        await fs.writeFile(manifestPath, '{}', {mode: 0o600});
        await fs.writeFile(path.join(seatHome, '.neo-codex-helper-policy.json'), JSON.stringify({policy: 'fresh-terra-luna'}));

        const agent       = {id: 'neo-gpt-native', seatHome, harnessType: 'codex-desktop'};
        const codexHome   = deriveCodexHome({harnessType: agent.harnessType, instanceHome: deriveAgentInstanceHome({instanceRoot, agentId: agent.id, harnessType: agent.harnessType})});
        const wakeBinding = {manifestPath, stateDir};
        const wakeCommand = buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId: agent.id});

        await fs.mkdir(codexHome, {recursive: true, mode: 0o700});
        await fs.writeFile(path.join(codexHome, 'hooks.json'), JSON.stringify({
            hooks: {
                UserPromptSubmit: [{hooks: [{type: 'command', command: wakeCommand, statusMessage: 'Neo Codex wake admission', timeout: 10}]}]
            }
        }, null, 2), {mode: 0o600});

        let refusal;
        try {
            await requireCodexFleetHooks({agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => codexBinary});
        } catch (error) { refusal = error }
        expect(refusal?.code).toBe(CODEX_HOOK_APPROVAL_REQUIRED_CODE);
        expect(refusal?.codexHookApproval?.canApproveInApp).toBe(true);
        expect(refusal?.codexHookApproval?.hooks.map(h => h.slot)).toEqual(['helper-guard', 'wake-admission']);

        const approved = await approveCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeBinding,
            approvals    : refusal.codexHookApproval.hooks.map(({slot, currentHash}) => ({slot, currentHash})),
            resolveBinary: () => codexBinary
        });
        expect(approved.status).toBe('approved');
        expect(approved.hooks.map(h => [h.slot, h.enabled, h.trustStatus])).toEqual([
            ['helper-guard', true, 'trusted'],
            ['wake-admission', true, 'trusted']
        ]);

        await expect(requireCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => codexBinary
        })).resolves.toBeUndefined();

        // Operator invariant: one-time first approval only — never re-prompt or lock out on updates.
        // Simulate a Fleet/Brain generation update (new launcher bytes on disk + new G2 runtime paths).
        const hooksFile       = path.join(codexHome, 'hooks.json');
        const beforeStat      = await fs.stat(hooksFile, {bigint: true});
        const beforeHooksJson = await fs.readFile(hooksFile, 'utf8');

        await fs.chmod(launcherPath, 0o700);
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n# Fleet update generation 2\n', {mode: 0o500});
        await fs.chmod(launcherPath, 0o500);

        const g1Node   = path.join(root, 'brain', 'runtime', 'gen-1', 'Neo Harness');
        const g1Module = path.join(root, 'brain', 'runtime', 'gen-1', 'ai/daemons/wake/codexWakeHook.mjs');
        const g2Node   = path.join(root, 'brain', 'runtime', 'gen-2', 'Neo Harness');
        const g2Module = path.join(root, 'brain', 'runtime', 'gen-2', 'ai/daemons/wake/codexWakeHook.mjs');

        await materializeCodexWakeAdmission({
            home         : codexHome,
            workspaceRoot: workspace,
            nodePath     : g2Node,
            modulePath   : g2Module,
            launcherPath,
            manifestPath,
            stateDir,
            agentId      : agent.id,
            previous     : {
                home         : codexHome,
                workspaceRoot: workspace,
                family       : 'codex-desktop',
                agentId      : agent.id,
                manifestPath,
                stateDir,
                nodePath     : g1Node,
                modulePath   : g1Module,
                launcherPath
            }
        });

        await expect(requireCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => codexBinary
        })).resolves.toBeUndefined();

        const afterStat      = await fs.stat(hooksFile, {bigint: true});
        const afterHooksJson = await fs.readFile(hooksFile, 'utf8');
        expect(afterHooksJson).toBe(beforeHooksJson);
        expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs);
    } finally {
        await fs.chmod(hooksDir, 0o700).catch(() => {});
        await fs.chmod(launcherPath, 0o600).catch(() => {});
        await fs.rm(root, {recursive: true, force: true})
    }
});

test('approveManagedSeatCodexHooks enforces operator admission, launch authority, and stopped-seat custody', async () => {
    const root         = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-hook-mgr-')));
    const hooksDir     = path.join(root, 'brain', 'hooks');
    const launcherPath = path.join(hooksDir, 'codex-hook-launcher');
    const instanceRoot = path.join(root, 'instances');
    const seatHome     = path.join(root, 'seat');
    const stateDir     = path.join(root, 'wake-state');
    const manifestPath = path.join(root, 'routes.json');

    try {
        await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
        await fs.mkdir(instanceRoot, {recursive: true, mode: 0o700});
        await fs.mkdir(seatHome, {recursive: true, mode: 0o700});
        await fs.mkdir(stateDir, {recursive: true, mode: 0o700});
        await fs.writeFile(manifestPath, '{}', {mode: 0o600});
        await fs.writeFile(path.join(seatHome, '.neo-codex-helper-policy.json'), JSON.stringify({policy: 'fresh-terra-luna'}));

        const agent       = {id: 'neo-gpt-sophie', seatHome, harnessType: 'codex-desktop'};
        const codexHome   = deriveCodexHome({harnessType: agent.harnessType, instanceHome: deriveAgentInstanceHome({instanceRoot, agentId: agent.id, harnessType: agent.harnessType})});
        const wakeCommand = buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId: agent.id});
        await fs.mkdir(codexHome, {recursive: true, mode: 0o700});
        await fs.writeFile(path.join(codexHome, 'hooks.json'), JSON.stringify({
            hooks: {UserPromptSubmit: [{hooks: [{type: 'command', command: wakeCommand, statusMessage: 'Neo Codex wake admission', timeout: 10}]}]}
        }, null, 2));

        const {binary} = await writeFakeCodexBinary(root);
        let refusal;
        try {
            await requireCodexFleetHooks({agent, instanceRoot, cwd: seatHome, launcherPath, wakeCommand, resolveBinary: () => binary});
        } catch (error) { refusal = error }
        const approvals = refusal.codexHookApproval.hooks.map(({slot, currentHash}) => ({slot, currentHash}));

        let   running = false, benched = false;
        const manager = {
            codexHookLauncherPath: launcherPath,
            wakeStateOptions     : {wakeReceiverManifestPath: manifestPath, wakeReceiverStateDir: stateDir},
            getManagedRoot       : () => root,
            withSeatHome         : (_id, fn) => fn(),
            seatParticipation    : async () => null,
            assertStartPermitted : method => { if (benched) throw new Error(`FleetManager.${method}: agent '${agent.id}' was benched.`) },
            getLifecycleService  : () => ({
                getRegistry              : () => ({getDefinition: id => id === agent.id ? agent : null, getAgent: id => id === agent.id ? agent : null}),
                getInstanceRoot          : () => instanceRoot,
                isRunning                : () => running,
                selectedHarnessGeneration: () => null,
                getHarnessBinaryPath     : () => binary
            })
        };

        expect(await approveManagedSeatCodexHooks({manager, request: {agentId: agent.id, approvals}, admission: null}))
            .toMatchObject({status: 'rejected', code: 'codex-hook-operator-required'});

        benched = true;
        expect(await approveManagedSeatCodexHooks({manager, request: {agentId: agent.id, approvals}, admission: {ownerPrincipal: '@tobiu'}}))
            .toMatchObject({status: 'rejected', code: 'codex-hook-start-refused'});
        benched = false;

        running = true;
        expect(await approveManagedSeatCodexHooks({manager, request: {agentId: agent.id, approvals}, admission: {ownerPrincipal: '@tobiu'}}))
            .toMatchObject({status: 'rejected', code: 'codex-hook-seat-running'});
        running = false;

        const ok = await approveManagedSeatCodexHooks({manager, request: {agentId: agent.id, approvals}, admission: {ownerPrincipal: '@tobiu'}});
        expect(ok.status).toBe('approved');
        expect(ok.hooks.map(h => [h.slot, h.enabled, h.trustStatus])).toEqual([
            ['helper-guard', true, 'trusted'],
            ['wake-admission', true, 'trusted']
        ]);
    } finally {
        await fs.chmod(hooksDir, 0o700).catch(() => {});
        await fs.chmod(launcherPath, 0o600).catch(() => {});
        await fs.rm(root, {recursive: true, force: true})
    }
});

test('Fleet Codex hook declarations stay generation-free and hash-stable across Brain/FM updates', async () => {
    // Regression guard for the one-time-approval invariant: mutating these static labels, matchers,
    // or version-free launcher templates would flip Codex hooks.json trusted_hash on every seat update.
    expect(HELPER_GUARD_LABEL).toBe('Require fresh Terra or Luna helpers');
    expect(HELPER_GUARD_MATCHER).toBe('^(Agent|((multi_agent_v[12]|collaboration|functions)[_./]*)?(spawn_agent|spawn_agents_on_csv|followup_task|resume_agent|send_input))$');
    expect(WAKE_ADMISSION_LABEL).toBe('Neo Codex wake admission');

    const root         = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-hook-stable-')));
    const hooksDir     = path.join(root, 'brain', 'hooks');
    const launcherPath = path.join(hooksDir, 'codex-hook-launcher');
    const instanceRoot = path.join(root, 'instances');
    const seatHome     = path.join(root, 'seat');
    const workspace    = path.join(root, 'workspace');
    const stateDir     = path.join(root, 'wake-state');
    const manifestPath = path.join(root, 'routes.json');

    try {
        await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n# gen 1\n', {mode: 0o500});
        await fs.mkdir(instanceRoot, {recursive: true, mode: 0o700});
        await fs.mkdir(seatHome, {recursive: true, mode: 0o700});
        await fs.mkdir(workspace, {recursive: true, mode: 0o700});
        await fs.mkdir(stateDir, {recursive: true, mode: 0o700});
        await fs.writeFile(manifestPath, '{}', {mode: 0o600});
        await fs.writeFile(path.join(seatHome, '.neo-codex-helper-policy.json'), JSON.stringify({policy: 'fresh-terra-luna'}));

        const agent         = {id: 'neo-gpt-euclid', seatHome, harnessType: 'codex-desktop'};
        const codexHome     = deriveCodexHome({harnessType: agent.harnessType, instanceHome: deriveAgentInstanceHome({instanceRoot, agentId: agent.id, harnessType: agent.harnessType})});
        const helperCommand = buildCodexHelperGuardCommand({launcherPath, codexHome});
        const wakeCommand   = buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId: agent.id});
        await fs.mkdir(codexHome, {recursive: true, mode: 0o700});

        // Neither command embeds runtime generation IDs, wake-artifacts digests, or app-bundle paths.
        for (const cmd of [helperCommand, wakeCommand]) {
            expect(cmd).toContain(launcherPath);
            expect(cmd).not.toMatch(/\/runtime\/|wake-artifacts-v1|\.app\/|fresh-helpers\.py|codexWakeHook\.mjs/);
        }

        const g1Node   = path.join(root, 'brain', 'runtime', 'gen-1111', 'Neo Harness');
        const g1Module = path.join(root, 'brain', 'runtime', 'gen-1111', 'ai/daemons/wake/codexWakeHook.mjs');
        const g2Node   = path.join(root, 'brain', 'runtime', 'gen-2222', 'Neo Harness');
        const g2Module = path.join(root, 'brain', 'runtime', 'gen-2222', 'ai/daemons/wake/codexWakeHook.mjs');

        await materializeCodexWakeAdmission({
            home: codexHome, workspaceRoot: workspace, nodePath: g1Node, modulePath: g1Module,
            launcherPath, manifestPath, stateDir, agentId: agent.id
        });

        const {binary} = await writeFakeCodexBinary(root);
        let refusal;
        try {
            await requireCodexFleetHooks({agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => binary});
        } catch (error) { refusal = error }
        expect(refusal?.code).toBe(CODEX_HOOK_APPROVAL_REQUIRED_CODE);

        const approved = await approveCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeBinding: {manifestPath, stateDir},
            approvals    : refusal.codexHookApproval.hooks.map(({slot, currentHash}) => ({slot, currentHash})),
            resolveBinary: () => binary
        });
        expect(approved.status).toBe('approved');

        const hooksFile       = path.join(codexHome, 'hooks.json');
        const beforeStat      = await fs.stat(hooksFile, {bigint: true});
        const beforeHooksJson = await fs.readFile(hooksFile, 'utf8');

        // Simulate Fleet update: launcher bytes updated + Brain runtime advances from gen-1111 to gen-2222.
        await fs.chmod(launcherPath, 0o700);
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n# gen 2 updated launcher\n', {mode: 0o500});
        await fs.chmod(launcherPath, 0o500);

        await materializeCodexWakeAdmission({
            home: codexHome, workspaceRoot: workspace, nodePath: g2Node, modulePath: g2Module,
            launcherPath, manifestPath, stateDir, agentId: agent.id,
            previous: {
                home   : codexHome, workspaceRoot: workspace, family: 'codex-desktop',
                agentId: agent.id, manifestPath, stateDir, nodePath: g1Node, modulePath: g1Module, launcherPath
            }
        });

        // Second Start after update MUST NOT rewrite hooks.json or trigger re-approval.
        await expect(requireCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => binary
        })).resolves.toBeUndefined();

        const afterStat      = await fs.stat(hooksFile, {bigint: true});
        const afterHooksJson = await fs.readFile(hooksFile, 'utf8');
        expect(afterHooksJson).toBe(beforeHooksJson);
        expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs);
    } finally {
        await fs.chmod(hooksDir, 0o700).catch(() => {});
        await fs.chmod(launcherPath, 0o600).catch(() => {});
        await fs.rm(root, {recursive: true, force: true})
    }
});

test('prepared wake hook missing from native inventory fails closed with a path-free refusal while optional no-wake Start still clears', async () => {
    const root         = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-hook-missing-wake-')));
    const hooksDir     = path.join(root, 'brain', 'hooks');
    const launcherPath = path.join(hooksDir, 'codex-hook-launcher');
    const instanceRoot = path.join(root, 'instances');
    const seatHome     = path.join(root, 'seat');
    const workspace    = path.join(root, 'workspace');
    const stateDir     = path.join(root, 'wake-state');
    const manifestPath = path.join(root, 'routes.json');

    try {
        await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
        await fs.mkdir(instanceRoot, {recursive: true, mode: 0o700});
        await fs.mkdir(seatHome, {recursive: true, mode: 0o700});
        await fs.mkdir(workspace, {recursive: true, mode: 0o700});
        await fs.mkdir(stateDir, {recursive: true, mode: 0o700});
        await fs.writeFile(manifestPath, '{}', {mode: 0o600});

        const agent         = {id: 'neo-gpt-euclid', seatHome, harnessType: 'codex-desktop'};
        const codexHome     = deriveCodexHome({harnessType: agent.harnessType, instanceHome: deriveAgentInstanceHome({instanceRoot, agentId: agent.id, harnessType: agent.harnessType})});
        const hookPath      = path.join(codexHome, 'hooks.json');
        const helperCommand = buildCodexHelperGuardCommand({launcherPath, codexHome});
        const wakeCommand   = buildCodexWakeHookCommand({launcherPath, manifestPath, stateDir, agentId: agent.id});

        // 1. Direct collector check: trusted helper + expected wakeCommand with zero wake entry throws unverified refusal.
        let collectedError;
        try {
            collectPendingCodexFleetHooks({
                report       : {
                    cwd  : workspace,
                    hooks: [{
                        source     : 'user',
                        sourcePath : hookPath,
                        eventName  : 'preToolUse',
                        matcher    : HELPER_GUARD_MATCHER,
                        command    : helperCommand,
                        enabled    : true,
                        trustStatus: 'trusted',
                        currentHash: HASH_A
                    }]
                },
                hookPath,
                helperCommand,
                helperMatcher: HELPER_GUARD_MATCHER,
                wakeCommand
            });
        } catch (error) { collectedError = error }
        expect(collectedError?.code).toBe(CODEX_HOOK_INVENTORY_UNVERIFIED_CODE);

        const projected = codexHookStartRefusalOf(collectedError);
        expect(projected).toEqual({
            status: 'rejected',
            code  : CODEX_HOOK_INVENTORY_UNVERIFIED_CODE,
            reason: 'Codex hook inventory did not report the prepared Fleet wake hook; retry Start or check the seat hook configuration.'
        });
        expect(JSON.stringify(projected)).not.toContain(root);

        // 2. End-to-end Start check: unenrolled seat with optional no-wake Start clears without calling Codex CLI.
        let   cliCalls = 0;
        const {binary} = await writeFakeCodexBinary(root);
        await expect(requireCodexFleetHooks({
            agent,
            instanceRoot,
            cwd          : workspace,
            launcherPath,
            wakeCommand  : null,
            resolveBinary: () => { cliCalls += 1; return binary }
        })).resolves.toBeUndefined();
        expect(cliCalls).toBe(0);

        // 3. Unenrolled seat with prepared wakeCommand omitted from hooks.json/hooks/list fails closed.
        await expect(requireCodexFleetHooks({
            agent,
            instanceRoot,
            cwd          : workspace,
            launcherPath,
            wakeCommand,
            resolveBinary: () => binary
        })).rejects.toMatchObject({code: CODEX_HOOK_INVENTORY_UNVERIFIED_CODE});

        // 4. Enrolled seat with trusted helper-guard: optional no-wake Start clears, while missing prepared wakeCommand fails closed.
        await fs.writeFile(path.join(seatHome, '.neo-codex-helper-policy.json'), JSON.stringify({policy: 'fresh-terra-luna'}));
        let helperRefusal;
        try {
            await requireCodexFleetHooks({agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand: null, resolveBinary: () => binary});
        } catch (error) { helperRefusal = error }
        expect(helperRefusal?.code).toBe(CODEX_HOOK_APPROVAL_REQUIRED_CODE);
        expect(helperRefusal.codexHookApproval.hooks.map(h => h.slot)).toEqual(['helper-guard']);

        await approveCodexFleetHooks({
            agent,
            instanceRoot,
            cwd          : workspace,
            launcherPath,
            approvals    : helperRefusal.codexHookApproval.hooks.map(({slot, currentHash}) => ({slot, currentHash})),
            resolveBinary: () => binary
        });

        await expect(requireCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand: null, resolveBinary: () => binary
        })).resolves.toBeUndefined();

        await expect(requireCodexFleetHooks({
            agent, instanceRoot, cwd: workspace, launcherPath, wakeCommand, resolveBinary: () => binary
        })).rejects.toMatchObject({code: CODEX_HOOK_INVENTORY_UNVERIFIED_CODE});

        // 5. FleetControlBridge.startAgent surfaces the refusal path-free.
        const origManager = FleetControlBridge.manager;
        FleetControlBridge.manager = {
            startAgent: async () => { throw collectedError }
        };
        try {
            const wire = await FleetControlBridge.startAgent(agent.id);
            expect(wire).toEqual(projected);
            expect(JSON.stringify(wire)).not.toContain(root);
        } finally {
            FleetControlBridge.manager = origManager
        }
    } finally {
        await fs.chmod(hooksDir, 0o700).catch(() => {});
        await fs.chmod(launcherPath, 0o600).catch(() => {});
        await fs.rm(root, {recursive: true, force: true})
    }
});
