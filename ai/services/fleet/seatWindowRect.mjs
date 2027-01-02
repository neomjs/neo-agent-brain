import {execFile}                         from 'node:child_process';
import fs                                 from 'node:fs';
import path                               from 'node:path';
import {promisify}                        from 'node:util';
import {writeFileAtomicSync}              from '../shared/atomicFileWrite.mjs';
import {withOwnedAntigravityCdp}          from './antigravityProjectBinding.mjs';
import {verifyAntigravityProfileListener} from './probeAntigravityRuntime.mjs';
import {redactReadFailure}                from './redactReadFailure.mjs';

/**
 * @module ai/services/fleet/seatWindowRect
 * @summary A managed GUI seat's window rectangle and monitor-anchored target, kept by the Fleet
 * across stop, start, and live apply.
 *
 * Host display enumeration (`listHostDisplays`) queries AppKit `NSScreen`, `CGMainDisplayID`, and
 * `CGDisplayCreateUUIDFromDisplayID` via JXA with zero macOS TCC, returning hardware-stable
 * `displayUuid` entries in top-left CoreGraphics coordinates. Saved targets in
 * `.neo-fleet-window.json` (`version: 1`, mode `0600`) store `{displayUuid, rect, setAt}` with
 * `rect` relative to that monitor's top-left `workArea` origin; desktop coordinates are resolved
 * and clamped only at placement time.
 *
 * CoreGraphics (`CGWindowListCopyWindowInfo`) measures the process's largest on-screen layer-0
 * window; Antigravity seats place via ownership-proven loopback CDP and fall back to `System Events`
 * targeting the exact measured window (with a largest-window fallback so a front dialog is never
 * moved). One unified function (`settleSeatWindowPlacement`) drives both Start restore (wait for
 * window first, then re-read the saved target) and explicit Apply (immediate placement).
 */

/** @summary The Fleet-owned record beside the seat lease in the harness home. */
export const SEAT_WINDOW_FILE = '.neo-fleet-window.json';

/** @summary The record's schema version. */
export const SEAT_WINDOW_RECORD_VERSION = 1;

/** @summary Reason recorded when macOS TCC / System Events denies `osascript` assistive access (`-25211`). */
export const ASSISTIVE_ACCESS_REFUSAL_REASON = 'osascript is not allowed assistive access (-25211)';

/** @summary Reason recorded when macOS TCC denies `osascript` Automation of System Events (`-1743`). */
export const AUTOMATION_ACCESS_REFUSAL_REASON = 'osascript is not authorized to send Apple events to System Events (-1743)';

/** @summary Reason recorded when System Events reports an AppleEvents privilege violation (`-10004`). */
export const PRIVILEGE_VIOLATION_REFUSAL_REASON = 'osascript privilege violation querying System Events (-10004)';

const
    ASSISTIVE_ACCESS_RE    = /not allowed assistive access|\(-25211\)/i,
    AUTOMATION_ACCESS_RE   = /not authorized to send apple events|\(-1743\)/i,
    PRIVILEGE_VIOLATION_RE = /\(-10004\)/,
    WINDOW_MISSING_RE      = /\(-1719\)|\(-1728\)|window-not-found/i,
    TIMEOUT_RE             = /timed?\s*out/i,
    OSASCRIPT_CMD_FAIL_RE  = /^Command failed:\s*osascript\b/i,
    DIGITS_ONLY_RE         = /^\d+$/,
    DISPLAY_ID_MAX_LENGTH  = 128,
    DISPLAY_ID_CONTROL_RE  = /[\u0000-\u001F\u007F]/,
    TARGET_ALLOWED_KEYS    = new Set(['displayUuid', 'rect', 'setAt']),
    RECORD_CORE_KEYS       = new Set(['version', 'agentId', 'harnessType', 'rect', 'capturedAt', 'target']),
    RECT_KEYS              = ['x', 'y', 'width', 'height'],
    execFileAsync          = promisify(execFile);

/** @private */
const cleanDisplayToken = value => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= DISPLAY_ID_MAX_LENGTH && !DISPLAY_ID_CONTROL_RE.test(trimmed) ? trimmed : null
};

/**
 * @summary Normalizes an optional diagnostic display identifier into a trimmed non-empty string or `null`.
 * @param {*} value
 * @returns {{valid: Boolean, displayId: String|null}}
 */
export function normalizeDisplayId(value) {
    if (value === undefined || value === null) return {valid: true, displayId: null};
    if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? {valid: true, displayId: String(value)} : {valid: false, displayId: null};
    const token = cleanDisplayToken(value);
    return token ? {valid: true, displayId: token} : {valid: false, displayId: null}
}

/**
 * @summary Validates and normalizes a stable monitor UUID string (`CGDisplayCreateUUIDFromDisplayID`).
 * @param {*} value
 * @returns {{valid: Boolean, displayUuid: String|null}}
 */
export function normalizeDisplayUuid(value) {
    const token = cleanDisplayToken(value);
    return token ? {valid: true, displayUuid: token} : {valid: false, displayUuid: null}
}

/**
 * @summary Converts an AppKit `NSScreen` bottom-left Y-up rectangle into top-left Y-down screen coordinates.
 * @param {Object} cocoaRect
 * @param {Number} primaryHeight
 * @returns {Object|null}
 */
export function convertNsScreenRectToTopLeft(cocoaRect, primaryHeight) {
    if (!isWindowRect(cocoaRect) || !Number.isFinite(primaryHeight) || primaryHeight <= 0) return null;
    const converted = {x: Math.round(cocoaRect.x), y: Math.round(primaryHeight - (cocoaRect.y + cocoaRect.height)), width: Math.round(cocoaRect.width), height: Math.round(cocoaRect.height)};
    return isWindowRect(converted) ? converted : null
}

/** @private */
function fitInWorkArea(rect, display, fromDesktop) {
    if (!isWindowRect(rect) || !isWindowRect(display?.workArea)) return null;
    const
        area   = roundRect(display.workArea),
        width  = Math.min(Math.round(rect.width),  area.width),
        height = Math.min(Math.round(rect.height), area.height),
        relX   = Math.max(0, Math.min(Math.round(rect.x) - (fromDesktop ? area.x : 0), area.width  - width)),
        relY   = Math.max(0, Math.min(Math.round(rect.y) - (fromDesktop ? area.y : 0), area.height - height)),
        out    = {x: fromDesktop ? relX : area.x + relX, y: fromDesktop ? relY : area.y + relY, width, height};
    return isWindowRect(out) ? out : null
}

/**
 * @summary Converts a desktop-coordinate window rectangle into clamped monitor-relative coordinates anchored to `display.workArea`.
 * @param {Object} desktopRect
 * @param {Object} display
 * @returns {Object|null}
 */
export function desktopRectToDisplayRelative(desktopRect, display) { return fitInWorkArea(desktopRect, display, true) }

/**
 * @summary Converts a monitor-relative target rectangle into clamped top-left desktop coordinates on `display.workArea`.
 * @param {Object} targetRect
 * @param {Object} display
 * @returns {Object|null}
 */
export function resolveTargetRectOnDisplay(targetRect, display) { return fitInWorkArea(targetRect, display, false) }

/**
 * @summary The `osascript` JXA argv that enumerates live macOS displays, hardware UUIDs, and work areas with zero TCC.
 * @returns {String[]}
 */
export function listHostDisplaysArgs() {
    return [
        '-l', 'JavaScript',
        '-e', 'ObjC.import("AppKit"); ObjC.import("CoreGraphics"); ObjC.import("CoreFoundation");',
        '-e', 'const screens = $.NSScreen.screens, count = Number(screens.count), mainId = Number($.CGMainDisplayID());',
        '-e', 'const displays = []; for (let i = 0; i < count; i++) { const s = screens.objectAtIndex(i), f = s.frame, v = s.visibleFrame, num = s.deviceDescription.objectForKey($("NSScreenNumber")); const id = num ? Number(num.unsignedIntValue) : 0; const u = id ? $.CGDisplayCreateUUIDFromDisplayID(id) : null; const uObj = u ? ObjC.castRefToObject(u) : null; const cs = uObj && !uObj.isNil() ? $.CFUUIDCreateString($.kCFAllocatorDefault, u) : null; const csObj = cs ? ObjC.castRefToObject(cs) : null; const displayUuid = csObj && !csObj.isNil() ? ObjC.unwrap(csObj) : null; const name = s.localizedName ? ObjC.unwrap(s.localizedName) : ""; displays.push({displayUuid, displayId: id, name, isPrimary: id === mainId || (i === 0 && !mainId), frame: {x: f.origin.x, y: f.origin.y, width: f.size.width, height: f.size.height}, visibleFrame: {x: v.origin.x, y: v.origin.y, width: v.size.width, height: v.size.height}}); }',
        '-e', 'const primary = displays.find(d => d.isPrimary) || displays[0];',
        '-e', 'JSON.stringify({coordinateSpace: "nsscreen", primaryHeight: primary ? primary.frame.height : 0, displays});'
    ]
}

/**
 * @summary Parses and normalizes host display enumeration output, requiring a valid `displayUuid` on every entry.
 * @param {String|Object|Array} output
 * @returns {Object[]|null}
 */
export function parseHostDisplays(output) {
    let parsed = output && typeof output === 'object' && !Array.isArray(output) && typeof output.stdout === 'string' ? output.stdout : output;
    if (typeof parsed === 'string') {
        const trimmed = parsed.trim();
        if (!trimmed) return null;
        try { parsed = JSON.parse(trimmed) } catch { return null }
    }

    const
        rawList         = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' && Array.isArray(parsed.displays) ? parsed.displays : null),
        coordinateSpace = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.coordinateSpace : null;
    if (!rawList) return null;
    if (rawList.length === 0) return [];

    const
        usesCocoa     = coordinateSpace === 'nsscreen' || rawList.some(item => item && typeof item === 'object' && item.frame && !item.bounds),
        primaryEntry  = rawList.find(item => item?.isPrimary) || rawList[0],
        primaryHeight = Number.isFinite(parsed?.primaryHeight) && parsed.primaryHeight > 0 ? parsed.primaryHeight : (primaryEntry?.frame?.height ?? 0);
    if (usesCocoa && (!Number.isFinite(primaryHeight) || primaryHeight <= 0)) return null;

    const normalized = [];
    for (let index = 0; index < rawList.length; index++) {
        const entry = rawList[index];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
        const uuidCheck = normalizeDisplayUuid(entry.displayUuid);
        if (!uuidCheck.valid) return null;

        const
            idCheck  = normalizeDisplayId(entry.displayId),
            bounds   = usesCocoa ? convertNsScreenRectToTopLeft(entry.frame, primaryHeight) : (isWindowRect(entry.bounds) ? roundRect(entry.bounds) : null),
            rawWork  = usesCocoa ? (entry.visibleFrame ?? entry.frame) : (entry.workArea ?? entry.bounds),
            workArea = usesCocoa ? convertNsScreenRectToTopLeft(rawWork, primaryHeight) : (isWindowRect(rawWork) ? roundRect(rawWork) : null);
        if (!bounds || !workArea) return null;

        normalized.push({
            displayUuid: uuidCheck.displayUuid,
            displayId  : idCheck.valid ? idCheck.displayId : null,
            name       : (typeof entry.name === 'string' && entry.name.trim()) || `Display ${idCheck.displayId ?? index + 1}`,
            isPrimary  : Boolean(entry.isPrimary),
            bounds,
            workArea
        })
    }

    return normalized
}

/**
 * @summary Enumerates live host displays and usable work areas in top-left CoreGraphics coordinates.
 * @param {Object} [options]
 * @returns {Promise<{supported: Boolean, degraded?: Boolean, reason?: String, displays: Object[]}>}
 */
export async function listHostDisplays({platform = process.platform, runJxa = null, execFileFn = execFileAsync, timeoutMs = 3000} = {}) {
    if (platform !== 'darwin') {
        return {supported: false, reason: `Window placement is not supported on ${platform}.`, displays: []}
    }

    try {
        const
            args     = listHostDisplaysArgs(),
            raw      = typeof runJxa === 'function' ? await runJxa(args, {timeoutMs}) : (await execFileFn('osascript', args, {timeout: timeoutMs}))?.stdout,
            displays = parseHostDisplays(raw);

        return displays
            ? {supported: true, displays}
            : {supported: true, degraded: true, reason: 'Host display list could not be read.', displays: []}
    } catch (error) {
        return {supported: true, degraded: true, reason: formatHostWindowError(error, 'Host display list is unavailable.'), displays: []}
    }
}

/**
 * @summary Queries host displays through an optional injectable reader and normalizes unsupported or degraded outcomes.
 * @param {Object} options `{displaysReadFn, platform}`
 * @returns {Promise<{ok: Boolean, displays?: Object[], state?: String, reason?: String}>}
 */
export async function readUsableHostDisplays({displaysReadFn = null, platform = process.platform} = {}) {
    let host;
    try {
        host = typeof displaysReadFn === 'function' ? await displaysReadFn() : await listHostDisplays({platform})
    } catch (error) {
        return {ok: false, state: 'unavailable', reason: formatHostWindowError(error, 'Host display list is unavailable.')}
    }

    if (!host?.supported) return {ok: false, state: 'unavailable', reason: host?.reason || `Window placement is not supported on ${platform}.`};
    if (host.degraded)    return {ok: false, state: 'unavailable', reason: redactReadFailure(host.reason, {stripPaths: true, maxLength: 200}) ?? 'Host display list is unavailable.'};
    if (!Array.isArray(host.displays)) return {ok: false, state: 'unavailable', reason: 'Host display list could not be read.'};

    return {ok: true, displays: host.displays}
}

/**
 * @summary Picks the host display whose `bounds` has the largest positive intersection area with `rect`.
 * @param {Object} rect
 * @param {Object[]} displays
 * @returns {Object|null}
 */
export function matchDisplayForRect(rect, displays) {
    if (!isWindowRect(rect) || !Array.isArray(displays) || displays.length === 0) return null;
    const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
    let best = null, bestArea = 0, bestCenter = false;

    for (const display of displays) {
        const b = display?.bounds;
        if (!isWindowRect(b)) continue;
        const area = Math.max(0, Math.min(rect.x + rect.width, b.x + b.width) - Math.max(rect.x, b.x)) *
            Math.max(0, Math.min(rect.y + rect.height, b.y + b.height) - Math.max(rect.y, b.y));
        if (area <= 0) continue;

        const containsCenter = cx >= b.x && cx <= b.x + b.width && cy >= b.y && cy <= b.y + b.height;
        if (area > bestArea || (area === bestArea && containsCenter && !bestCenter) || (area === bestArea && containsCenter === bestCenter && display.isPrimary && !best?.isPrimary)) {
            best = display; bestArea = area; bestCenter = containsCenter
        }
    }
    return best
}

/**
 * @summary Validates and normalizes an explicit monitor-anchored window target (`{displayUuid, rect, setAt?}`).
 * @param {*} input
 * @param {Object} [options]
 * @returns {{valid: Boolean, target: Object|null, reason: String|null}}
 */
export function normalizeWindowTarget(input, {setAt = new Date().toISOString(), preserveSetAt = false} = {}) {
    const fail = reason => ({valid: false, target: null, reason});
    if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('Window target must be an object or null.');

    const extraKey = Object.keys(input).find(key => !TARGET_ALLOWED_KEYS.has(key));
    if (extraKey) return fail(`Unsupported window target field '${extraKey}'.`);

    const uuidCheck = normalizeDisplayUuid(input.displayUuid);
    if (!uuidCheck.valid) return fail('Window target requires a non-empty displayUuid.');

    if (!input.rect || typeof input.rect !== 'object' || Array.isArray(input.rect)) return fail('Window target rect must have finite x, y, width, and height.');
    if (Object.keys(input.rect).some(key => !RECT_KEYS.includes(key)) || !isWindowRect(input.rect)) return fail('Window target rect must have finite x, y and positive width, height.');

    const rounded = roundRect(input.rect);
    if (!isWindowRect(rounded) || rounded.x < 0 || rounded.y < 0) return fail('Window target rect must use non-negative monitor-relative x, y and positive width, height.');

    const resolvedSetAt = preserveSetAt && typeof input.setAt === 'string' && !Number.isNaN(Date.parse(input.setAt)) ? input.setAt : setAt;
    return {valid: true, reason: null, target: {displayUuid: uuidCheck.displayUuid, rect: rounded, setAt: resolvedSetAt}}
}

/** @summary Whether a value is a usable window rectangle: four finite numbers and a positive size. */
export function isWindowRect(rect) { return Boolean(rect) && typeof rect === 'object' && RECT_KEYS.every(key => Number.isFinite(rect[key])) && rect.width > 0 && rect.height > 0 }

/** @summary Whether a value is an explicit host window-access refusal (`{refused: true, reason}`). */
export function isWindowRefusal(value) { return Boolean(value) && typeof value === 'object' && value.refused === true && typeof value.reason === 'string' && value.reason.length > 0 }

/**
 * @summary Maps a deterministic macOS Accessibility / AppleEvents denial (`-25211`, `-1743`, `-10004`) to `{refused: true, reason}`, or `null`.
 * @param {*} error
 * @returns {{refused: Boolean, reason: String}|null}
 */
export function assistiveAccessRefusal(error) {
    const text = `${error?.message ?? ''}\n${error?.stderr ?? ''}`;
    if (ASSISTIVE_ACCESS_RE.test(text))    return {refused: true, reason: ASSISTIVE_ACCESS_REFUSAL_REASON};
    if (AUTOMATION_ACCESS_RE.test(text))   return {refused: true, reason: AUTOMATION_ACCESS_REFUSAL_REASON};
    if (PRIVILEGE_VIOLATION_RE.test(text)) return {refused: true, reason: PRIVILEGE_VIOLATION_REFUSAL_REASON};
    return null
}

/** @summary Whether an `osascript` error reflects a deterministic macOS Accessibility / AppleEvents denial. */
export function isAssistiveAccessError(error) { return Boolean(assistiveAccessRefusal(error)) }

/**
 * @summary Maps a host scripting or adapter error to a plain-English, path-redacted reason. Never surfaces numeric exit codes.
 * @param {*} error
 * @param {String} [fallback='Desktop window operation failed.']
 * @returns {String}
 */
export function formatHostWindowError(error, fallback = 'Desktop window operation failed.') {
    const refusal = assistiveAccessRefusal(error);
    if (refusal) return refusal.reason;

    const text = `${error?.message ?? ''}\n${error?.stderr ?? ''}`;
    if (error?.killed === true || error?.code === 'ETIMEDOUT' || TIMEOUT_RE.test(text)) return 'Timed out waiting for macOS window scripting.';
    if (WINDOW_MISSING_RE.test(text)) return 'No visible window was found for this seat.';
    if (error?.code === 'ENOENT') return 'macOS scripting tool (osascript) is unavailable.';
    if (typeof error?.code === 'number' || OSASCRIPT_CMD_FAIL_RE.test(String(error?.message ?? ''))) return fallback;

    const cleaned = redactReadFailure(error, {stripPaths: true, maxLength: 200});
    return cleaned && !DIGITS_ONLY_RE.test(cleaned) ? cleaned : fallback
}

/**
 * @summary Returns the System Settings permission remedy when `reason` names its grant (`-25211`, `-1743`), or `null`.
 * @param {String} reason
 * @returns {String|null}
 */
export function windowRefusalRemedy(reason) {
    const text = String(reason ?? '');
    if (ASSISTIVE_ACCESS_RE.test(text))  return 'grant Accessibility permission to Neo Harness.app in System Settings';
    if (AUTOMATION_ACCESS_RE.test(text)) return 'grant Automation of System Events permission to Neo Harness.app in System Settings';
    return null
}

/** @summary Whether two rectangles name the same window frame to the point. */
export function sameWindowRect(a, b) { return isWindowRect(a) && isWindowRect(b) && RECT_KEYS.every(key => Math.round(a[key]) === Math.round(b[key])) }

/**
 * @summary The `osascript` argv that reads the main on-screen layer-0 window's rectangle via CoreGraphics (`CGWindowListCopyWindowInfo`).
 * @param {Number} pid
 * @returns {String[]}
 */
export function readWindowRectArgs(pid) {
    const id = assertPid(pid);
    return [
        '-l', 'JavaScript',
        '-e', 'ObjC.import("CoreGraphics");',
        '-e', 'const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];',
        '-e', `const win = list.filter(w => w.kCGWindowOwnerPID === ${id} && w.kCGWindowLayer === 0 && w.kCGWindowBounds && w.kCGWindowBounds.Width > 0 && w.kCGWindowBounds.Height > 0).sort((a, b) => (b.kCGWindowBounds.Width * b.kCGWindowBounds.Height) - (a.kCGWindowBounds.Width * a.kCGWindowBounds.Height))[0];`,
        '-e', 'const b = win && win.kCGWindowBounds;',
        '-e', 'b ? `${Math.round(b.X)},${Math.round(b.Y)},${Math.round(b.Width)},${Math.round(b.Height)}` : "";'
    ]
}

/**
 * @summary Moves and sizes an Antigravity seat window via its ownership-proven profile `DevToolsActivePort` WebSocket.
 * @param {Object} rect
 * @param {Object} [options]
 * @returns {Promise<Boolean>}
 */
export async function placeDevToolsWindowRect(rect, {
    instanceHome, expectedProcess, verifyProfileListener = verifyAntigravityProfileListener,
    timeoutMs = 3000, pollMs = 100, fileSystem = fs.promises, WebSocketCtor, now = Date.now, sleep = defaultSleep, signal
} = {}) {
    if (!isWindowRect(rect)) return false;
    const {x, y, width, height} = roundRect(rect), deadline = now() + Math.max(1, Math.trunc(timeoutMs));

    try {
        return await withOwnedAntigravityCdp({
            profileDirectory: instanceHome, expectedProcess, verifyProfileListener, fileSystem,
            ...(WebSocketCtor !== undefined ? {WebSocketCtor} : {}), now, signal, deadline
        }, async ({cdp, deadline: opDeadline, signal: opSignal}) => {
            for (;;) {
                const targets = (await cdp.call('Target.getTargets', {}, null, opDeadline, opSignal))?.targetInfos ?? [],
                      page    = targets.find(t => t?.type === 'page' && /^https?:\/\//i.test(t.url ?? ''));
                if (page) {
                    try { await cdp.call('Browser.grantPermissions', {permissions: ['windowManagement'], origin: new URL(page.url).origin}, null, opDeadline, opSignal) } catch {}
                    const {sessionId} = await cdp.call('Target.attachToTarget', {targetId: page.targetId, flatten: true}, null, opDeadline, opSignal) ?? {};
                    if (!sessionId) return false;
                    const res = await cdp.call('Runtime.evaluate', {
                        expression: `window.moveTo(${x}, ${y}); window.resizeTo(${width}, ${height}); window.moveTo(${x}, ${y});`,
                        userGesture: true, returnByValue: true
                    }, sessionId, opDeadline, opSignal);
                    return !res?.exceptionDetails
                }
                const remainingMs = opDeadline - now();
                if (remainingMs <= 0) return false;
                await sleep(Math.min(pollMs, remainingMs))
            }
        })
    } catch { return false }
}

/**
 * @summary The `osascript` argv that moves and sizes the measured main window of `pid` (matching
 * `currentRect` first and falling back to the process's largest window by area, never `window 1`).
 * @param {Number} pid
 * @param {Object} rect
 * @param {Object|null} [currentRect=null]
 * @returns {String[]}
 */
export function placeWindowRectArgs(pid, rect, currentRect = null) {
    const
        id                    = assertPid(pid),
        {x, y, width, height} = roundRect(rect),
        measured              = isWindowRect(currentRect) ? roundRect(currentRect) : null,
        lines                 = [
            'tell application "System Events"',
            `  tell (first process whose unix id is ${id})`,
            '    set targetWin to missing value',
            ...(measured ? [
                '    try',
                `      set targetWin to first window whose position is {${measured.x}, ${measured.y}} and size is {${measured.width}, ${measured.height}}`,
                '    on error errMsg number errNum',
                '      if errNum is not -1719 and errNum is not -1728 then error errMsg number errNum',
                '    end try'
            ] : []),
            '    if targetWin is missing value then',
            '      set bestArea to -1',
            '      repeat with w in windows',
            '        set s to size of w',
            '        set a to (item 1 of s) * (item 2 of s)',
            '        if a > bestArea then',
            '          set bestArea to a',
            '          set targetWin to w',
            '        end if',
            '      end repeat',
            '    end if',
            '    if targetWin is missing value then error "window-not-found" number -1719',
            `    set position of targetWin to {${x}, ${y}}`,
            `    set size of targetWin to {${width}, ${height}}`,
            '  end tell',
            'end tell'
        ];
    return lines.flatMap(line => ['-e', line])
}

/** @summary Parses the answer to {@link readWindowRectArgs}. */
export function parseWindowRect(stdout) {
    const parts = String(stdout ?? '').trim().split(',').map(part => Number(part.trim()));
    if (parts.length !== 4 || parts.some(part => !Number.isFinite(part))) return null;
    const rect = {x: parts[0], y: parts[1], width: parts[2], height: parts[3]};
    return isWindowRect(rect) ? rect : null
}

/**
 * @summary Reads a seat window's rectangle by pid; returns `null` when absent or `{refused: true, reason}` on TCC denial/timeout.
 * @param {Number} pid
 * @param {Object} [options]
 * @returns {Promise<Object|null>}
 */
export async function readSeatWindowRect(pid, {execFileFn = execFileAsync, platform = process.platform, timeoutMs = 3000} = {}) {
    if (platform !== 'darwin') return null;
    try {
        return parseWindowRect((await execFileFn('osascript', readWindowRectArgs(pid), {timeout: timeoutMs})).stdout)
    } catch (error) {
        return hostScriptRefusal(error, 'Timed out reading the seat window.')
    }
}

/**
 * @summary Places a seat window by pid (CDP first for Antigravity, System Events fallback targeting `currentRect`) and reads it back.
 * @param {Number} pid
 * @param {Object} rect
 * @param {Object} [options]
 * @returns {Promise<Object|null>}
 */
export async function placeSeatWindow(pid, rect, {
    execFileFn = execFileAsync, platform = process.platform, timeoutMs = 3000, pollMs = 100,
    instanceHome = null, harnessType = null, expectedProcess = null, currentRect = null,
    verifyProfileListener = verifyAntigravityProfileListener, placeDevToolsFn = placeDevToolsWindowRect,
    now = Date.now, sleep = defaultSleep
} = {}) {
    if (platform !== 'darwin' || !isWindowRect(rect)) return null;

    const placedByDevTools = harnessType === 'antigravity' && Boolean(instanceHome)
        ? await placeDevToolsFn(rect, {instanceHome, expectedProcess, verifyProfileListener, timeoutMs, pollMs, now, sleep})
        : false;

    if (placedByDevTools) {
        const settleDeadline = now() + Math.min(timeoutMs, 1000);
        for (;;) {
            const observed = await readSeatWindowRect(pid, {execFileFn, platform, timeoutMs});
            if (isWindowRefusal(observed) || sameWindowRect(observed, rect)) return observed;
            if (now() >= settleDeadline) break;
            await sleep(Math.min(pollMs, Math.max(1, settleDeadline - now())))
        }
    }

    try {
        await execFileFn('osascript', placeWindowRectArgs(pid, rect, currentRect), {timeout: timeoutMs})
    } catch (error) {
        return hostScriptRefusal(error, 'Timed out moving the seat window.')
    }

    return readSeatWindowRect(pid, {execFileFn, platform, timeoutMs})
}

/**
 * @summary Polls `readFn` until a window appears, macOS refuses access, `isRunning()` flips false, or `timeoutMs` expires.
 * @param {Number} pid
 * @param {Object} options
 * @returns {Promise<Object|null>}
 */
export async function waitForSeatWindowRect(pid, {readFn, timeoutMs = 20000, pollMs = 500, isRunning = () => true, now = Date.now, sleep = defaultSleep}) {
    const deadline = now() + timeoutMs;
    for (;;) {
        if (!isRunning()) return null;
        let rect;
        try { rect = await readFn(pid) } catch (error) {
            const refusal = assistiveAccessRefusal(error);
            if (refusal) return refusal;
            throw error
        }
        if (isWindowRect(rect) || isWindowRefusal(rect)) return rect;
        if (now() >= deadline || !isRunning()) return null;
        await sleep(pollMs)
    }
}

/** @summary The record's path in a harness home. */
export function seatWindowRecordPath(instanceHome) { return path.join(instanceHome, SEAT_WINDOW_FILE) }

/**
 * @summary Reads the seat's window record (`rect`/`capturedAt` and optional monitor-anchored `target`).
 * @param {String} instanceHome
 * @returns {Object|null}
 */
export function readSeatWindowRecord(instanceHome) {
    try {
        const parsed = JSON.parse(fs.readFileSync(seatWindowRecordPath(instanceHome), 'utf8'));
        if (parsed?.version !== SEAT_WINDOW_RECORD_VERSION) return null;

        const
            hasRect     = isWindowRect(parsed.rect) && isWindowRect(roundRect(parsed.rect)),
            targetCheck = parsed.target != null ? normalizeWindowTarget(parsed.target, {setAt: null, preserveSetAt: true}) : null,
            target      = targetCheck?.valid ? targetCheck.target : null;
        if (!hasRect && !target) return null;

        return {
            version    : SEAT_WINDOW_RECORD_VERSION,
            agentId    : typeof parsed.agentId === 'string' ? parsed.agentId : null,
            harnessType: typeof parsed.harnessType === 'string' ? parsed.harnessType : null,
            rect       : hasRect ? roundRect(parsed.rect) : null,
            capturedAt : hasRect && typeof parsed.capturedAt === 'string' ? parsed.capturedAt : null,
            target
        }
    } catch { return null }
}

/**
 * @summary Writes the seat's captured window rectangle atomically (mode 0600, fsynced), preserving any explicit `target` and unrelated fields.
 * @param {Object} options
 * @returns {String|null}
 */
export function writeSeatWindowRecord({instanceHome, agentId, harnessType, rect, capturedAt = new Date().toISOString()}) {
    if (!isWindowRect(rect)) return 'the rectangle is not usable';
    const existing = readSeatWindowRecord(instanceHome);
    return writeWindowRecordPayload(instanceHome, {
        agentId, harnessType, rect: roundRect(rect), capturedAt,
        ...(existing?.target ? {target: existing.target} : {})
    })
}

/**
 * @summary Persists or clears (`target: null`) the seat's explicit monitor-anchored target atomically while preserving `rect` / `capturedAt` and unrelated fields.
 * @param {Object} options
 * @returns {{error: String|null, target: Object|null}}
 */
export function writeSeatWindowTarget({instanceHome, agentId, harnessType, target, setAt = new Date().toISOString()}) {
    const
        filePath = seatWindowRecordPath(instanceHome),
        extras   = readExtraRecordFields(instanceHome),
        existing = readSeatWindowRecord(instanceHome),
        base     = {
            agentId    : agentId ?? existing?.agentId ?? null,
            harnessType: harnessType ?? existing?.harnessType ?? null,
            ...(existing?.rect ? {rect: existing.rect, capturedAt: existing.capturedAt ?? null} : {})
        };

    if (target === null) {
        if (!existing?.rect && Object.keys(extras).length === 0) {
            try { fs.rmSync(filePath, {force: true}); return {error: null, target: null} } catch (error) { return {error: error?.message ?? String(error), target: null} }
        }
        return {error: writeWindowRecordPayload(instanceHome, base, {extras}), target: null}
    }

    const check = normalizeWindowTarget(target, {setAt, preserveSetAt: false});
    if (!check.valid) return {error: check.reason, target: null};

    const error = writeWindowRecordPayload(instanceHome, {...base, target: check.target}, {extras, mkdir: true});
    return {error, target: error ? null : check.target}
}

/** @summary Logs one bounded warning when macOS refuses a seat window capture or placement. */
export function warnWindowRefusal({seatId, action, refusal, source = 'FleetLifecycleService'}) {
    const remedy = windowRefusalRemedy(refusal?.reason);
    console.warn(`[${source}] seat '${seatId}' window ${action} refused: ${refusal?.reason}${remedy ? ` (${remedy})` : ''}.`)
}

/** @summary Returns a deep-cloned `windowPlacement` projection for a seat record, or `null`. */
export function projectWindowPlacement(record) { return record?.windowPlacement ? structuredClone(record.windowPlacement) : null }

/**
 * @summary Records a GUI seat's window rectangle before stop, preserving any prior record on empty reads or refusals.
 * @param {Object} options `{record, keepsWindow, readFn, platform}`
 * @returns {Promise<Object|null>}
 */
export async function captureSeatWindow({record, keepsWindow = true, readFn = null, platform = process.platform}) {
    if (!keepsWindow || record?.pid == null) return null;
    const read = resolveWindowAdapter(readFn, platform, readSeatWindowRect);
    if (!read) return null;

    let rect = null;
    try { rect = await read(record.pid) } catch (error) { rect = assistiveAccessRefusal(error) }

    if (isWindowRefusal(rect)) {
        record.windowCapture = {state: 'refused', reason: rect.reason};
        warnWindowRefusal({seatId: record.id, action: 'capture', refusal: rect});
        return null
    }
    if (!isWindowRect(rect)) return null;

    const failure = writeSeatWindowRecord({instanceHome: record.instanceHome, agentId: record.id, harnessType: record.harnessType, rect});
    record.windowCapture = failure ? {state: 'failed', reason: failure} : {state: 'recorded', rect: {...rect}};
    return failure ? null : rect
}

/**
 * @summary Unified placement for both Start restore (`waitForWindow: true`, `allowLastCaptured: true`)
 * and explicit Apply (`waitForWindow: false`, `allowLastCaptured: false`). On Start, waits for the
 * window first and re-reads `.neo-fleet-window.json` afterward so a target saved during Start wins.
 * Returns `state: 'kept'` without calling `placeFn` when the observed window already matches the
 * resolved rectangle, and `state: 'applied'` (`'restored'` for `last-captured`) after a move.
 * @param {Object} options
 * @returns {Promise<Object>}
 */
export async function settleSeatWindowPlacement({
    instanceHome, record = null, keepsWindow = true, readFn = null, placeFn = null, displaysReadFn = null,
    platform = process.platform, waitForWindow = false, allowLastCaptured = false,
    timeoutMs = 20000, pollMs = 500, isRunning = () => true, action = waitForWindow ? 'restore' : 'apply'
}) {
    const
        placement = {state: 'none', source: allowLastCaptured ? null : 'target', displayUuid: null, requested: null, observed: null, rect: null, reason: null, at: null},
        hasPlan   = saved => Boolean(saved?.target) || (allowLastCaptured && isWindowRect(saved?.rect)),
        attach    = () => { if (record && isRunning()) record.windowPlacement = placement },
        resetNone = () => Object.assign(placement, {state: 'none', source: null, displayUuid: null, requested: null, observed: null, rect: null, reason: null, at: null}),
        settle    = (state, reason = null) => Object.assign(placement, {state, reason, at: new Date().toISOString()}),
        stampMeta = saved => {
            if (saved?.target) Object.assign(placement, {source: 'target', displayUuid: saved.target.displayUuid});
            else if (allowLastCaptured && isWindowRect(saved?.rect)) Object.assign(placement, {source: 'last-captured', displayUuid: null, requested: {...saved.rect}})
        },
        refuse    = value => {
            if (!isWindowRefusal(value)) return null;
            warnWindowRefusal({seatId: record?.id ?? 'unknown', action, refusal: value});
            return settle('refused', value.reason)
        };

    if (waitForWindow) attach();
    if (!keepsWindow) return placement;

    const
        read         = resolveWindowAdapter(readFn, platform, readSeatWindowRect),
        place        = resolveWindowAdapter(placeFn, platform, placeSeatWindow),
        initialSaved = readSeatWindowRecord(instanceHome);

    if (!allowLastCaptured && !initialSaved?.target) return settle('refused', 'No saved window target is set for this seat.');
    if (!read || !place) {
        if (initialSaved?.target || !allowLastCaptured) {
            stampMeta(initialSaved);
            return settle('unavailable', `Window placement is not supported on ${platform}.`)
        }
        return Object.assign(placement, {state: 'unsupported', reason: `no window adapter on ${platform}`})
    }
    if (!record || !Number.isInteger(record.pid) || record.pid <= 0) {
        if (waitForWindow) return placement;
        stampMeta(initialSaved);
        return settle('refused', 'The seat is not running.')
    }

    if (!waitForWindow) attach();
    else if (hasPlan(initialSaved)) { stampMeta(initialSaved); placement.state = 'pending' }

    try {
        let observed = null;
        if (waitForWindow) {
            observed = await waitForSeatWindowRect(record.pid, {readFn: read, timeoutMs, pollMs, isRunning});
            if (!isRunning()) {
                const latest = readSeatWindowRecord(instanceHome);
                if (!hasPlan(latest)) return resetNone();
                stampMeta(latest);
                return settle('refused', 'The seat stopped before its window appeared.')
            }
            if (isWindowRefusal(observed)) { stampMeta(readSeatWindowRecord(instanceHome)); return refuse(observed) }
        }

        const saved = readSeatWindowRecord(instanceHome);
        if (!hasPlan(saved)) return waitForWindow ? resetNone() : settle('refused', 'No saved window target is set for this seat.');
        stampMeta(saved);
        if (waitForWindow && !observed) return settle('refused', `no window appeared within ${timeoutMs} ms`);

        const usingTarget = Boolean(saved.target);
        let desiredRect   = usingTarget ? null : {...saved.rect};

        if (usingTarget) {
            const host = await readUsableHostDisplays({displaysReadFn, platform});
            if (!host.ok) return settle(host.state, host.reason);
            const display = host.displays.find(entry => entry?.displayUuid === saved.target.displayUuid);
            if (!display) return settle('refused', 'The target display is not currently connected.');
            desiredRect = resolveTargetRectOnDisplay(saved.target.rect, display);
            if (!desiredRect) return settle('refused', 'The target rectangle cannot fit on the matched display.')
        }

        placement.requested = {...desiredRect};

        if (!waitForWindow) {
            observed = await read(record.pid);
            if (refuse(observed)) return placement;
            if (!isWindowRect(observed)) return settle('refused', 'No visible window was found for this seat.')
        }

        placement.observed = {...observed};
        placement.rect     = {...observed};
        if (sameWindowRect(observed, desiredRect)) return settle('kept');

        const after = await place(record.pid, desiredRect, {
            instanceHome: record.instanceHome, harnessType: record.harnessType,
            expectedProcess: {pid: record.pid, startedAt: record.pidStartedAt}, currentRect: observed
        });
        if (refuse(after)) return placement;
        if (isWindowRect(after)) {
            placement.observed = {...after};
            placement.rect     = {...after};
            if (sameWindowRect(after, desiredRect)) return settle(usingTarget ? 'applied' : 'restored')
        }

        return settle('refused', isWindowRect(after)
            ? 'The window did not take the requested frame (the display may have clamped or rejected it).'
            : 'The window could not be moved or read back.')
    } catch (error) {
        return refuse(assistiveAccessRefusal(error)) ?? settle('refused', formatHostWindowError(error, 'The seat window could not be placed.'))
    }
}

/** @private */
const resolveWindowAdapter = (override, platform, fallback) => override || (platform === 'darwin' ? fallback : null);

/** @private */
function hostScriptRefusal(error, timeoutReason) {
    const refusal = assistiveAccessRefusal(error);
    if (refusal) return refusal;
    const text = `${error?.message ?? ''}\n${error?.stderr ?? ''}`;
    return (error?.killed === true || error?.code === 'ETIMEDOUT' || TIMEOUT_RE.test(text)) ? {refused: true, reason: timeoutReason} : null
}

/** @private */
const defaultSleep = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.() });

/** @private */
function readExtraRecordFields(instanceHome) {
    try {
        const parsed = JSON.parse(fs.readFileSync(seatWindowRecordPath(instanceHome), 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== SEAT_WINDOW_RECORD_VERSION) return {};
        return Object.fromEntries(Object.entries(parsed).filter(([key]) => !RECORD_CORE_KEYS.has(key)))
    } catch { return {} }
}

/** @private */
function writeWindowRecordPayload(instanceHome, fields, {extras = readExtraRecordFields(instanceHome), mkdir = false} = {}) {
    try {
        if (mkdir) fs.mkdirSync(instanceHome, {recursive: true, mode: 0o700});
        writeFileAtomicSync(seatWindowRecordPath(instanceHome), JSON.stringify({...extras, version: SEAT_WINDOW_RECORD_VERSION, ...fields}, null, 4), {mode: 0o600, fsync: true});
        return null
    } catch (error) {
        return error?.message ?? String(error)
    }
}

/** @private */
const roundRect = rect => Object.fromEntries(RECT_KEYS.map(key => [key, Math.round(rect[key])]));

/** @private */
function assertPid(pid) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`seatWindowRect: a positive integer pid is required, received '${pid}'.`);
    return pid
}
