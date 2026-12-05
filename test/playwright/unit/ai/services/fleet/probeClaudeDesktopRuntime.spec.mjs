import {test, expect}              from '@playwright/test';
import nodeFs                      from 'node:fs';
import {createRequire}             from 'node:module';
import os                          from 'node:os';
import path                        from 'node:path';
import {probeClaudeDesktopRuntime} from '../../../../../../ai/services/fleet/probeClaudeDesktopRuntime.mjs';

const fs = process.versions.electron ? createRequire(import.meta.url)('original-fs') : nodeFs;

const
    POLICY_DOMAIN    = 'com.anthropic.claudefordesktop',
    POLICY_PATH      = `/Library/Managed Preferences/${POLICY_DOMAIN}.plist`,
    POLICY_TPL       = 'dh=()=>"com.anthropic.claudefordesktop";machine:{path:`/Library/Managed Preferences/${dh()}.plist`,scope:"machine"}',
    POLICY_TPL_REAL  = `dh=()=>"com.anthropic.claudefordesktop",${'a=1;'.repeat(110)}machine:{path:\`/Library/Managed Preferences/\${dh()}.plist\`,scope:"machine"}`,
    POLICY_TPL_CONST = 'const dh="com.anthropic.claudefordesktop";machine:{path:`/Library/Managed Preferences/${dh}.plist`,scope:"machine"}',
    POLICY_TPL_FN    = 'function dh(){return "com.anthropic.claudefordesktop"}machine:{path:`/Library/Managed Preferences/${dh()}.plist`,scope:"machine"}',
    POLICY_CONCAT    = 'dh=()=>"com.anthropic.claudefordesktop";machine:{path:"/Library/Managed Preferences/"+dh()+".plist",scope:"machine"}',
    ASAR_MARKERS     = [POLICY_PATH, 'disableAutoUpdates', 'Auto-updates disabled by enterprise policy'];

/** @summary A physical Claude Desktop bundle whose `app.asar` and Electron Framework hold the given bytes. */
function makeBundle(roots, {asar = ASAR_MARKERS.join('\n'), framework = 'user-data-dir'} = {}) {
    const
        parent        = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-desktop-probe-')),
        appBundle     = path.join(parent, 'Claude.app'),
        main          = path.join(appBundle, 'Contents', 'MacOS', 'Claude'),
        appAsar       = path.join(appBundle, 'Contents', 'Resources', 'app.asar'),
        frameworkPath = path.join(appBundle, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework');

    for (const file of [main, appAsar, frameworkPath]) fs.mkdirSync(path.dirname(file), {recursive: true});

    fs.writeFileSync(main, '#!/bin/sh\n', {mode: 0o755});
    if (asar !== null) fs.writeFileSync(appAsar, asar);
    fs.writeFileSync(frameworkPath, framework);
    roots.push(parent);

    return {appBundle, main}
}

test.describe('probeClaudeDesktopRuntime', () => {
    const roots = [];

    test.afterEach(() => {
        for (const root of roots.splice(0)) fs.rmSync(root, {recursive: true, force: true})
    });

    test('admits a bundle that carries the updater gate, its literal policy path and the profile switch', () => {
        const {appBundle, main} = makeBundle(roots);

        expect(probeClaudeDesktopRuntime({binaryPath: main})).toEqual({
            available : true,
            reason    : null,
            binaryPath: fs.realpathSync(main),
            appBundle : fs.realpathSync(appBundle)
        })
    });

    test('admits builds using dynamic template or concatenation bound to the desktop policy domain', () => {
        for (const [label, pathExpr] of [
            ['template',        POLICY_TPL],
            ['template offset', POLICY_TPL_REAL],
            ['const template',  POLICY_TPL_CONST],
            ['fn template',     POLICY_TPL_FN],
            ['concat',          POLICY_CONCAT]
        ]) {
            const {appBundle, main} = makeBundle(roots, {
                asar: [pathExpr, 'disableAutoUpdates', 'Auto-updates disabled by enterprise policy'].join('\n')
            });

            expect(probeClaudeDesktopRuntime({binaryPath: main}), label).toEqual({
                available : true,
                reason    : null,
                binaryPath: fs.realpathSync(main),
                appBundle : fs.realpathSync(appBundle)
            })
        }
    });

    test('each missing contract marker refuses by name', () => {
        for (const [label, asar, expectedMissing] of [
            ['domain+path',      ['disableAutoUpdates', 'Auto-updates disabled by enterprise policy'].join('\n'), `${POLICY_DOMAIN},${POLICY_PATH}`],
            ['path only',        [POLICY_DOMAIN, 'disableAutoUpdates', 'Auto-updates disabled by enterprise policy'].join('\n'), POLICY_PATH],
            ['unbound template', ['`/Library/Managed Preferences/${dh()}.plist`', 'disableAutoUpdates', 'Auto-updates disabled by enterprise policy'].join('\n'), `${POLICY_DOMAIN},${POLICY_PATH}`],
            ['disableAutoUpdates', [POLICY_PATH, 'Auto-updates disabled by enterprise policy'].join('\n'), 'disableAutoUpdates'],
            ['enterprise gate log', [POLICY_PATH, 'disableAutoUpdates'].join('\n'), 'Auto-updates disabled by enterprise policy']
        ]) {
            const {main} = makeBundle(roots, {asar});

            expect(probeClaudeDesktopRuntime({binaryPath: main}), label)
                .toMatchObject({available: false, reason: `app-contract-marker-missing:${expectedMissing}`})
        }

        const {main} = makeBundle(roots, {framework: 'no switch here'});

        expect(probeClaudeDesktopRuntime({binaryPath: main}))
            .toMatchObject({available: false, reason: 'chromium-contract-marker-missing:user-data-dir'})
    });

    test('refuses unrelated domains, unbound helpers, log-redaction regexes, and per-user paths', () => {
        const base = [POLICY_DOMAIN, 'disableAutoUpdates', 'Auto-updates disabled by enterprise policy'];

        for (const [label, decoy] of [
            ['claudecode literal',      '"/Library/Managed Preferences/com.anthropic.claudecode.plist"'],
            ['claudecode helper',       'cc=()=>"com.anthropic.claudecode";machine:{path:`/Library/Managed Preferences/${cc()}.plist`,scope:"machine"}'],
            ['wrong helper near dh',    'dh=()=>"com.anthropic.claudefordesktop";cc=()=>"com.anthropic.claudecode";path:`/Library/Managed Preferences/${cc()}.plist`'],
            ['concat different domain', 'cc=()=>"com.anthropic.claudecode";path:"/Library/Managed Preferences/"+cc()+".plist"'],
            ['log redactor',            '/(\\/Library\\/Managed Preferences\\/)(?![^/\\n"]*\\.plist)/g'],
            ['per-user two-expr',       'dh=()=>"com.anthropic.claudefordesktop";path:`/Library/Managed Preferences/${user}/${dh()}.plist`'],
            ['per-user single-interp',  'dh=()=>"com.anthropic.claudefordesktop";path:`/Library/Managed Preferences/${user + "/" + dh()}.plist`'],
            ['per-user nested-tpl',     'dh=()=>"com.anthropic.claudefordesktop";path:`/Library/Managed Preferences/${`${user}/${dh()}`}.plist`'],
            ['per-user concat',         'dh=()=>"com.anthropic.claudefordesktop";path:"/Library/Managed Preferences/"+user+"/"+dh()+".plist"']
        ]) {
            const {main} = makeBundle(roots, {asar: [...base, decoy].join('\n')});

            expect(probeClaudeDesktopRuntime({binaryPath: main}), label)
                .toMatchObject({available: false, reason: `app-contract-marker-missing:${POLICY_PATH}`})
        }
    });

    test('literal and templated markers split across the scanner\'s 1 MiB chunk boundary still count', () => {
        for (const [label, asar] of [
            ['literal',        'x'.repeat(1024 * 1024 - 20) + ASAR_MARKERS.join('\n')],
            ['template',       'x'.repeat(1024 * 1024 - 16) + ';' + [POLICY_TPL, 'disableAutoUpdates', 'Auto-updates disabled by enterprise policy'].join('\n')],
            ['template split', 'x'.repeat(1024 * 1024 - 51) + ';' + [POLICY_TPL_REAL, 'disableAutoUpdates', 'Auto-updates disabled by enterprise policy'].join('\n')]
        ]) {
            const {main} = makeBundle(roots, {asar});

            expect(probeClaudeDesktopRuntime({binaryPath: main}), label).toMatchObject({available: true, reason: null})
        }
    });

    test('refuses a path that is not an app bundle\'s main executable, and a bundle without its resources', () => {
        const {appBundle, main} = makeBundle(roots, {asar: null}), outside = path.join(path.dirname(appBundle), 'Claude');

        fs.writeFileSync(outside, '#!/bin/sh\n', {mode: 0o755});

        for (const [binaryPath, reason] of [
            ['Claude.app/Contents/MacOS/Claude',            'binary-path-must-be-absolute'],
            [path.join(path.dirname(main), 'Missing'),      'packaged-main-unavailable'],
            [outside,                                       'binary-is-not-an-app-bundle-main'],
            [main,                                          'required-app-bundle-resource-unavailable']
        ]) {
            expect(probeClaudeDesktopRuntime({binaryPath}), reason).toMatchObject({available: false, reason})
        }
    })
});
