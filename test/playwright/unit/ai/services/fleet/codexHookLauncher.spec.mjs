import {test, expect} from '@playwright/test';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import {
    CODEX_HOOK_LAUNCHER_DIR,
    CODEX_HOOK_LAUNCHER_NAME,
    buildCodexHelperGuardCommand,
    buildCodexWakeHookCommand,
    isMigratableLegacyCodexWakeCommand,
    probeCodexHookLauncher,
    resolveCodexHookLauncherPath,
    verifyCodexHookLauncherCustody
} from '../../../../../../ai/services/fleet/codexHookLauncher.mjs';

test.describe('Codex host hook launcher contract', () => {
    let root, hooksDir, launcherPath;

    test.beforeEach(async () => {
        root         = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-hook-launcher-')));
        hooksDir     = path.join(root, 'brain', CODEX_HOOK_LAUNCHER_DIR);
        launcherPath = path.join(hooksDir, CODEX_HOOK_LAUNCHER_NAME);
    });

    test.afterEach(async () => {
        await fs.chmod(hooksDir, 0o700).catch(() => {});
        await fs.chmod(launcherPath, 0o600).catch(() => {});
        await fs.rm(root, {recursive: true, force: true})
    });

    test('resolves fixed launcher paths and formats deterministic version-free wake and helper commands', () => {
        const brainRoot           = path.join(root, 'brain');
        const runtimeDirectory    = path.join(brainRoot, 'runtime');
        const generationDirectory = path.join(runtimeDirectory, 'a'.repeat(64));

        expect(resolveCodexHookLauncherPath({hooksDir})).toBe(launcherPath);
        expect(resolveCodexHookLauncherPath({brainRoot})).toBe(launcherPath);
        expect(resolveCodexHookLauncherPath({runtimeDirectory})).toBe(launcherPath);
        expect(resolveCodexHookLauncherPath({generationDirectory})).toBe(launcherPath);
        expect(() => resolveCodexHookLauncherPath({})).toThrow('CODEX_HOOK_LAUNCHER_BINDING_INVALID');
        expect(() => resolveCodexHookLauncherPath({hooksDir: 'relative/hooks'})).toThrow('CODEX_HOOK_LAUNCHER_BINDING_INVALID');

        const wakeCmd = buildCodexWakeHookCommand({
            launcherPath,
            manifestPath: path.join(root, "seat's", 'routes.json'),
            stateDir    : path.join(root, 'state'),
            agentId     : 'neo-gpt-euclid'
        });
        expect(wakeCmd).toBe(
            `'${launcherPath}' wake --manifest '${root}/seat'\\''s/routes.json' --state-dir '${root}/state' --agent-id 'neo-gpt-euclid'`
        );
        expect(wakeCmd).not.toContain('wake-artifacts-v1');
        expect(wakeCmd).not.toContain('a'.repeat(64));

        const helperCmd = buildCodexHelperGuardCommand({
            launcherPath,
            codexHome: path.join(root, "euclid's-home")
        });
        expect(helperCmd).toBe(
            `'${launcherPath}' helper-guard --home '${root}/euclid'\\''s-home' || { echo 'Neo helper policy unavailable; refusing helper call.' >&2; exit 2; }`
        );
        expect(() => buildCodexWakeHookCommand({launcherPath: path.join(hooksDir, 'other'), manifestPath: '/a', stateDir: '/b', agentId: 'seat'})).toThrow();
        expect(() => buildCodexHelperGuardCommand({launcherPath: path.join(hooksDir, 'other'), codexHome: '/a'})).toThrow()
    });

    test('verifies owner-only 0500 launcher custody and fails closed on missing, writable, group-readable, symlinked, or hardlinked targets', async () => {
        // Unmaterialized host (hooks/ absent) probes as absent without error.
        expect(await probeCodexHookLauncher(launcherPath)).toEqual({present: false});
        await expect(verifyCodexHookLauncherCustody(launcherPath)).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});

        // hooks/ exists without launcher -> fails closed (never silently falls back).
        await fs.mkdir(hooksDir, {recursive: true, mode: 0o700});
        await expect(probeCodexHookLauncher(launcherPath)).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});

        // Valid 0700 hooks dir + 0500 regular file passes.
        await fs.writeFile(launcherPath, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
        const verified = await probeCodexHookLauncher(launcherPath);
        expect(verified).toMatchObject({present: true, path: launcherPath, stamp: expect.any(String)});

        // Writable launcher fails closed.
        await fs.chmod(launcherPath, 0o700);
        await expect(verifyCodexHookLauncherCustody(launcherPath)).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});

        // Group/world-readable launcher fails closed.
        await fs.chmod(launcherPath, 0o550);
        await expect(verifyCodexHookLauncherCustody(launcherPath)).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});

        // Non-executable launcher fails closed.
        await fs.chmod(launcherPath, 0o400);
        await expect(verifyCodexHookLauncherCustody(launcherPath)).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});

        // Restore 0500, test group-accessible parent dir -> fails closed.
        await fs.chmod(launcherPath, 0o500);
        await fs.chmod(hooksDir, 0o755);
        await expect(verifyCodexHookLauncherCustody(launcherPath)).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});
        await fs.chmod(hooksDir, 0o700);

        // Hardlinked launcher (nlink > 1) fails closed.
        const hardlink = path.join(hooksDir, 'alias');
        await fs.link(launcherPath, hardlink);
        await expect(verifyCodexHookLauncherCustody(launcherPath)).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'});
        await fs.unlink(hardlink);

        // Symlinked launcher fails closed.
        const target = path.join(root, 'outside-launcher');
        await fs.writeFile(target, '#!/usr/bin/python3 -IS\n', {mode: 0o500});
        await fs.chmod(launcherPath, 0o600);
        await fs.unlink(launcherPath);
        await fs.symlink(target, launcherPath);
        await expect(verifyCodexHookLauncherCustody(launcherPath)).rejects.toMatchObject({code: 'CODEX_HOOK_LAUNCHER_CUSTODY_UNPROVEN'})
    });

    test('matches only exact legacy wake-artifacts-v1 and generation-bound seat commands for migration', () => {
        const binding = {manifestPath: '/opt/neo/routes.json', stateDir: '/opt/neo/state', agentId: 'neo-gpt-euclid'};
        const hex     = 'a'.repeat(64);
        const artifactCmd = `/usr/bin/env ELECTRON_RUN_AS_NODE=1 '/Users/u/runtime/wake-artifacts-v1/${hex}/Contents/MacOS/Neo Harness' '/Users/u/runtime/wake-artifacts-v1/${hex}/Contents/Resources/organism/ai/daemons/wake/codexWakeHook.mjs' --manifest '/opt/neo/routes.json' --state-dir '/opt/neo/state' --agent-id 'neo-gpt-euclid'`;
        const genCmd      = `/usr/bin/env ELECTRON_RUN_AS_NODE=1 '/Users/u/runtime/${hex}/host.runtime/Contents/MacOS/Neo Harness' '/Users/u/runtime/${hex}/host.runtime/Contents/Resources/organism/ai/daemons/wake/codexWakeHook.mjs' --manifest '/opt/neo/routes.json' --state-dir '/opt/neo/state' --agent-id 'neo-gpt-euclid'`;

        expect(isMigratableLegacyCodexWakeCommand(artifactCmd, binding)).toBe(true);
        expect(isMigratableLegacyCodexWakeCommand(genCmd, binding)).toBe(true);
        expect(isMigratableLegacyCodexWakeCommand(artifactCmd + ' --extra', binding)).toBe(false);
        expect(isMigratableLegacyCodexWakeCommand(artifactCmd.replace('neo-gpt-euclid', 'other'), binding)).toBe(false);
        expect(isMigratableLegacyCodexWakeCommand(
            `/usr/bin/env ELECTRON_RUN_AS_NODE=1 '/old/node' '/old/codexWakeHook.mjs' --manifest '/opt/neo/routes.json' --state-dir '/opt/neo/state' --agent-id 'neo-gpt-euclid'`,
            binding
        )).toBe(false)
    })
});
