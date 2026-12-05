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
    POLICY_WINDOW_RADIUS = 1024,
    // Matches a single-identifier machine-level plist path — template (`${dh()}` / `${dh}`) or concatenation
    // (`+ dh() + ".plist"` / `+ dh + ".plist"`) — excluding multi-segment or single-expression user subpaths.
    DYNAMIC_TEMPLATE_PATH_PATTERN = /`\/Library\/Managed Preferences\/\$\{\s*([A-Za-z_$][\w$]*)(\s*\(\s*\))?\s*\}\.plist`/g,
    DYNAMIC_CONCAT_PATH_PATTERN   = /(['"])\/Library\/Managed Preferences\/\1\s*\+\s*([A-Za-z_$][\w$]*)(\s*\(\s*\))?\s*\+\s*(['"])\.plist\4/g,
    // Static binding extractors for value (`id = "..."`), arrow/fn-expression (`id = () => "..."`), and
    // function declaration (`function id(){ return "..." }`), checked by exact equality against the domain.
    VALUE_BINDING_PATTERN         = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=\s*(['"`])([a-z0-9.-]+)\2(?!\s*[+./])/g,
    ARROW_EXPR_BINDING_PATTERN    = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=\s*\(\s*\)\s*=>\s*(['"`])([a-z0-9.-]+)\2(?!\s*[+./])/g,
    FN_EXPR_BINDING_PATTERN       = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=\s*(?:\(\s*\)\s*=>|function\s*\(\s*\))\s*\{\s*return\s+(['"`])([a-z0-9.-]+)\2(?!\s*[+./])\s*;?\s*\}/g,
    FN_DECL_BINDING_PATTERN       = /(?:^|[^\w$.])function\s+([A-Za-z_$][\w$]*)\s*\(\s*\)\s*\{\s*return\s+(['"`])([a-z0-9.-]+)\2(?!\s*[+./])\s*;?\s*\}/g,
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
 * @summary Verifies that `identifier` is bound directly to `CLAUDE_DESKTOP_POLICY_DOMAIN` within `windowText`,
 * matching value bindings (`id = "..."`) for value references and zero-arg function/arrow bindings
 * (`id = () => "..."`, `function id(){ return "..." }`) for call references.
 * @param {String} windowText UTF-8 slice surrounding one `MANAGED_PREFS_PREFIX` occurrence.
 * @param {String} identifier Single JS identifier extracted from the dynamic plist path expression.
 * @param {Boolean} isCall True when the path invokes `identifier()`, false when it interpolates `identifier`.
 * @returns {Boolean}
 */
function bindsDesktopPolicyDomain(windowText, identifier, isCall) {
    const patterns = isCall
        ? [ARROW_EXPR_BINDING_PATTERN, FN_EXPR_BINDING_PATTERN, FN_DECL_BINDING_PATTERN]
        : [VALUE_BINDING_PATTERN];

    for (const pattern of patterns) {
        for (const [, boundId, , boundDomain] of windowText.matchAll(pattern)) {
            if (boundId === identifier && boundDomain === CLAUDE_DESKTOP_POLICY_DOMAIN) return true
        }
    }

    return false
}

/**
 * @summary Checks whether a bounded window around `/Library/Managed Preferences/` constructs the
 * machine-level `com.anthropic.claudefordesktop` managed plist path, either literally (`<= 6.6395.1`) or via
 * a single-identifier template/concatenation whose identifier binds to `CLAUDE_DESKTOP_POLICY_DOMAIN` in the
 * same window (`>= 6.28899.2`, e.g. `dh=()=>"com.anthropic.claudefordesktop"` + `` `/Library/Managed Preferences/${dh()}.plist` ``).
 * @param {String} windowText UTF-8 slice surrounding one `MANAGED_PREFS_PREFIX` occurrence.
 * @returns {Boolean}
 */
function hasManagedPolicyPath(windowText) {
    if (windowText.includes(CLAUDE_DESKTOP_MANAGED_PLIST)) return true;

    for (const [, identifier, callSuffix] of windowText.matchAll(DYNAMIC_TEMPLATE_PATH_PATTERN)) {
        if (bindsDesktopPolicyDomain(windowText, identifier, Boolean(callSuffix))) return true
    }

    for (const [, , identifier, callSuffix] of windowText.matchAll(DYNAMIC_CONCAT_PATH_PATTERN)) {
        if (bindsDesktopPolicyDomain(windowText, identifier, Boolean(callSuffix))) return true
    }

    return false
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
