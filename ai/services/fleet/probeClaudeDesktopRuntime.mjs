import path from 'node:path';
import {
    CLAUDE_DESKTOP_MANAGED_PLIST,
    CLAUDE_DESKTOP_POLICY_DOMAIN
} from './claudeDesktopUpdatePolicy.mjs';
import {
    assertExecutableFile,
    assertReadableFile,
    bundleFs,
    physicalRealpath,
    scanBundleMarkers
} from './inspectAppBundle.mjs';

const
    MANAGED_PREFS_PREFIX = '/Library/Managed Preferences/',
    POLICY_WINDOW_RADIUS = 160,
    // Matches `/Library/Managed Preferences/${<expr>}.plist` or string concatenation (`+ <expr> + ".plist"`),
    // rejecting unrelated hardcoded domains such as `com.anthropic.claudecode.plist` and per-user `${u}/${d}.plist`.
    DYNAMIC_MANAGED_PLIST_PATTERN = /\/Library\/Managed Preferences\/(?:\$\{[^}\n]{1,64}\}|['"]\s*\+\s*[^+\n]{1,64}\+\s*['"])\.plist\b/,
    // The updater contract: the desktop policy domain, the policy key, and the startup-gate log line.
    ASAR_MARKERS                  = Object.freeze([
        CLAUDE_DESKTOP_POLICY_DOMAIN,
        'disableAutoUpdates',
        'Auto-updates disabled by enterprise policy'
    ]),
    // The profile contract: each seat's own data folder comes from Chromium's `--user-data-dir` switch,
    // which deriveHarnessLaunchSpec passes. Signed builds ignore `CLAUDE_USER_DATA_DIR`, so it is not pinned.
    FRAMEWORK_MARKERS             = Object.freeze(['user-data-dir']);

/**
 * @summary Checks whether a bounded window around `/Library/Managed Preferences/` constructs the
 * machine-level managed plist path, either literally (`<= 6.6395.1`) or via dynamic domain interpolation
 * (`>= 6.28899.2`, e.g. `` `/Library/Managed Preferences/${dh()}.plist` ``).
 * @param {String} windowText UTF-8 slice surrounding one `MANAGED_PREFS_PREFIX` occurrence.
 * @returns {Boolean}
 */
function hasManagedPolicyPath(windowText) {
    return windowText.includes(CLAUDE_DESKTOP_MANAGED_PLIST) || DYNAMIC_MANAGED_PLIST_PATTERN.test(windowText)
}

/**
 * @summary Probes a Claude Desktop bundle for the contracts the Fleet's seats rely on, statically and
 * without a version allowlist: the updater's gate on the `disableAutoUpdates` policy, read from the
 * machine-level managed-preference file the Fleet's profile writes (matching both literal and dynamic
 * template/concatenation path construction), and Chromium's `--user-data-dir` switch, which gives
 * each seat its own profile. A missing marker refuses by name, so a vendor build that drops a contract is
 * rejected at admission and the selected generation stays.
 * @param {Object} options
 * @param {String} options.binaryPath The bundle's main executable, `<app>/Contents/MacOS/<executable>`.
 * @param {Object} [options.fsImpl] Physical fs reader; defaults to Electron's `original-fs` or Node fs.
 * @returns {{available: Boolean, reason: String|null, binaryPath: String|null, appBundle: String|null}}
 */
export function probeClaudeDesktopRuntime({binaryPath, fsImpl = bundleFs} = {}) {
    if (typeof binaryPath !== 'string' || !path.isAbsolute(binaryPath)) return unavailable('binary-path-must-be-absolute');

    let mainBinary;

    try {
        mainBinary = physicalRealpath(fsImpl, binaryPath);
        assertExecutableFile(fsImpl, mainBinary)
    } catch {
        return unavailable('packaged-main-unavailable')
    }

    const
        macosDir = path.dirname(mainBinary),
        contents = path.dirname(macosDir);

    if (path.basename(macosDir) !== 'MacOS' || path.basename(contents) !== 'Contents') return unavailable('binary-is-not-an-app-bundle-main');

    const
        appBundle = path.dirname(contents),
        found     = {binaryPath: mainBinary, appBundle},
        appAsar   = path.join(contents, 'Resources', 'app.asar'),
        framework = path.join(contents, 'Frameworks', 'Electron Framework.framework', 'Electron Framework');

    try {
        assertReadableFile(fsImpl, appAsar);
        assertReadableFile(fsImpl, framework)
    } catch {
        return unavailable('required-app-bundle-resource-unavailable', found)
    }

    const
        asarScan    = scanBundleMarkers(appAsar, ASAR_MARKERS, fsImpl, {
            windowMarker   : MANAGED_PREFS_PREFIX,
            windowRadius   : POLICY_WINDOW_RADIUS,
            windowPredicate: hasManagedPolicyPath
        }),
        asarMissing = asarScan.windowMatched
            ? asarScan.missing
            : [...asarScan.missing, CLAUDE_DESKTOP_MANAGED_PLIST];

    if (asarMissing.length) return unavailable(`app-contract-marker-missing:${asarMissing.join(',')}`, found);

    const frameworkMissing = scanBundleMarkers(framework, FRAMEWORK_MARKERS, fsImpl).missing;

    if (frameworkMissing.length) return unavailable(`chromium-contract-marker-missing:${frameworkMissing.join(',')}`, found);

    return {available: true, reason: null, ...found}
}

/** @summary A refusal, with whatever paths the probe had resolved. */
function unavailable(reason, {binaryPath = null, appBundle = null} = {}) {
    return {available: false, reason, binaryPath, appBundle}
}
