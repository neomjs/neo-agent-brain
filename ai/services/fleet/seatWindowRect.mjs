import {execFile}                         from 'node:child_process';
import fs                                 from 'node:fs';
import path                               from 'node:path';
import {promisify}                        from 'node:util';
import { writeFileAtomicSync }            from '../shared/atomicFileWrite.mjs';
import { withOwnedAntigravityCdp }        from './antigravityProjectBinding.mjs';
import {verifyAntigravityProfileListener} from './probeAntigravityRuntime.mjs';

/**
 * @module ai/services/fleet/seatWindowRect
 * @summary A managed GUI seat's window rectangle and explicit window target, kept by the Fleet across
 * stop, start, and live apply. Two of the three GUI harness families do not persist their own main
 * window where the Fleet's stop lets them (Codex Desktop writes its bounds only at a quit the
 * SIGTERM→SIGKILL stop never completes; Antigravity writes none), so the lifecycle captures the
 * rectangle by pid before it signals a stop and puts it back once the next start has a window.
 *
 * Host display enumeration (`listHostDisplays`) queries AppKit `NSScreen` and `CGMainDisplayID` via
 * JXA without touching System Events or Accessibility/Screen Recording TCC, converting AppKit's
 * bottom-left Y-up screen coordinates into CoreGraphics/CDP top-left Y-down screen coordinates
 * (`yTop = primaryHeight - (frame.origin.y + frame.size.height)`).
 *
 * Window bounds are read without macOS TCC via CoreGraphics (`CGWindowListCopyWindowInfo(1 | 16, 0)`,
 * which lists on-screen layer-0 windows only so a minimized or other-Space seat reads as `""` at Stop
 * and preserves its previous recorded frame). For Antigravity seats, after
 * `verifyAntigravityProfileListener` proves the profile-local `DevToolsActivePort` endpoint belongs to
 * the seat's Start process (`{pid, startedAt}`), a fixed integer-only `window.moveTo`/`window.resizeTo`
 * expression runs in the seat's own renderer with `windowManagement` granted to that page origin for the
 * browser session, and no vendor state file is written. Non-Antigravity harnesses and failed CDP
 * placements fall back to `System Events`; when macOS TCC or System Events denies fallback access
 * (`-25211`, `-1743`, `-10004`), `readSeatWindowRect`, `placeSeatWindow`, and `waitForSeatWindowRect`
 * return `{refused: true, reason}` immediately without polling.
 *
 * `.neo-fleet-window.json` (`version: 1`, mode `0600`, atomic write + fsync) carries optional explicit
 * `target: {displayId, rect, setAt}` alongside `rect` / `capturedAt`: Stop capture updates `rect` /
 * `capturedAt` while preserving `target` intact, and setting/clearing `target` preserves `rect` /
 * `capturedAt` and any unrelated record fields. This module also coordinates seat-level capture
 * (`captureSeatWindow`), target-aware restore (`restoreSeatWindow`), `windowPlacement` projection
 * (`projectWindowPlacement`), and bounded refusal warnings (`warnWindowRefusal`). Every host effect
 * is injectable for hermetic unit specs.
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
    DISPLAY_ID_MAX_LENGTH  = 128,
    DISPLAY_ID_CONTROL_RE  = /[\u0000-\u001F\u007F]/,
    TARGET_ALLOWED_KEYS    = new Set(['displayId', 'rect', 'setAt']),
    RECORD_CORE_KEYS       = new Set(['version', 'agentId', 'harnessType', 'rect', 'capturedAt', 'target']),
    RECT_KEYS              = ['x', 'y', 'width', 'height'],
    execFileAsync          = promisify(execFile);

/**
 * @summary Normalizes an optional display identifier into a trimmed non-empty string or `null`,
 * rejecting malformed identifiers (empty strings, non-positive numbers, control chars, objects).
 * @param {*} value
 * @returns {{valid: Boolean, displayId: String|null}}
 */
export function normalizeDisplayId(value) {
    if (value === undefined || value === null) return {valid: true, displayId: null};

    if (typeof value === 'number') {
        return Number.isInteger(value) && value > 0
            ? {valid: true, displayId: String(value)}
            : {valid: false, displayId: null}
    }

    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length > 0 && trimmed.length <= DISPLAY_ID_MAX_LENGTH && !DISPLAY_ID_CONTROL_RE.test(trimmed)
            ? {valid: true, displayId: trimmed}
            : {valid: false, displayId: null}
    }

    return {valid: false, displayId: null}
}

/**
 * @summary Converts an AppKit `NSScreen` bottom-left Y-up rectangle into CoreGraphics / CDP top-left
 * Y-down screen coordinates using the primary display's height:
 * `yTop = primaryHeight - (cocoaRect.y + cocoaRect.height)`.
 * Works uniformly for the primary display and for secondary displays placed above, below, left, or
 * right of the primary display.
 * @param {Object} cocoaRect `{x, y, width, height}` in `NSScreen` coordinates.
 * @param {Number} primaryHeight Height of the primary `NSScreen` (`screens[0].frame.size.height`).
 * @returns {Object|null} Rounded top-left `{x, y, width, height}`, or `null` if invalid.
 */
export function convertNsScreenRectToTopLeft(cocoaRect, primaryHeight) {
    if (!isWindowRect(cocoaRect) || !Number.isFinite(primaryHeight) || primaryHeight <= 0) return null;

    const converted = {
        x     : Math.round(cocoaRect.x),
        y     : Math.round(primaryHeight - (cocoaRect.y + cocoaRect.height)),
        width : Math.round(cocoaRect.width),
        height: Math.round(cocoaRect.height)
    };

    return isWindowRect(converted) ? converted : null
}

/**
 * @summary The `osascript` JXA argv that enumerates live macOS displays and work areas via AppKit
 * `NSScreen` and `CoreGraphics` `CGMainDisplayID`, requiring zero Accessibility or Screen Recording TCC.
 * Emits raw `NSScreen` bottom-left coordinates so {@link parseHostDisplays} performs deterministic
 * top-left conversion in Node.
 * @returns {String[]}
 */
export function listHostDisplaysArgs() {
    return [
        '-l', 'JavaScript',
        '-e', 'ObjC.import("AppKit"); ObjC.import("CoreGraphics");',
        '-e', 'const screens = $.NSScreen.screens, count = Number(screens.count), mainId = Number($.CGMainDisplayID());',
        '-e', 'const displays = []; for (let i = 0; i < count; i++) { const s = screens.objectAtIndex(i), f = s.frame, v = s.visibleFrame, num = s.deviceDescription.objectForKey($("NSScreenNumber")); const id = num ? Number(num.unsignedIntValue) : 0; const name = s.localizedName ? ObjC.unwrap(s.localizedName) : ""; displays.push({displayId: id, name, isPrimary: id === mainId || (i === 0 && !mainId), frame: {x: f.origin.x, y: f.origin.y, width: f.size.width, height: f.size.height}, visibleFrame: {x: v.origin.x, y: v.origin.y, width: v.size.width, height: v.size.height}}); }',
        '-e', 'const primary = displays.find(d => d.isPrimary) || displays[0];',
        '-e', 'JSON.stringify({coordinateSpace: "nsscreen", primaryHeight: primary ? primary.frame.height : 0, displays});'
    ]
}

/**
 * @summary Parses and normalizes host display enumeration output (either raw `NSScreen` bottom-left
 * payload from {@link listHostDisplaysArgs} or already top-left `{bounds, workArea}` entries).
 * @param {String|Object|Array} output JXA stdout string, `{stdout}`, or pre-parsed payload.
 * @returns {Object[]|null} Normalized `[{displayId, name, isPrimary, bounds, workArea}]`, or `null` on invalid payload.
 */
export function parseHostDisplays(output) {
    let parsed = output;

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.stdout === 'string') {
        parsed = parsed.stdout
    }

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
        primaryHeight = Number.isFinite(parsed?.primaryHeight) && parsed.primaryHeight > 0
            ? parsed.primaryHeight
            : (primaryEntry?.frame?.height ?? 0);

    if (usesCocoa && (!Number.isFinite(primaryHeight) || primaryHeight <= 0)) return null;

    const normalized = [];

    for (let index = 0; index < rawList.length; index++) {
        const entry = rawList[index];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;

        const idCheck = normalizeDisplayId(entry.displayId);
        if (!idCheck.valid || !idCheck.displayId) return null;

        const
            bounds   = usesCocoa ? convertNsScreenRectToTopLeft(entry.frame, primaryHeight) : (isWindowRect(entry.bounds) ? roundRect(entry.bounds) : null),
            rawWork  = usesCocoa ? (entry.visibleFrame ?? entry.frame) : (entry.workArea ?? entry.bounds),
            workArea = usesCocoa ? convertNsScreenRectToTopLeft(rawWork, primaryHeight) : (isWindowRect(rawWork) ? roundRect(rawWork) : null);

        if (!bounds || !workArea) return null;

        const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';

        normalized.push({
            displayId: idCheck.displayId,
            name     : rawName || `Display ${idCheck.displayId}`,
            isPrimary: Boolean(entry.isPrimary),
            bounds,
            workArea
        })
    }

    return normalized
}

/**
 * @summary Enumerates live host displays and usable work areas in top-left CoreGraphics coordinates.
 * Uses AppKit `NSScreen` + `CGMainDisplayID` via JXA on macOS (zero TCC), answers honest
 * `{supported: false, reason: 'unsupported-platform', displays: []}` on non-darwin, and honest
 * `{supported: true, degraded: true, reason, displays: []}` if JXA execution or parsing fails.
 * @param {Object} [options]
 * @param {String} [options.platform=process.platform]
 * @param {Function} [options.runJxa] Optional injectable `(args, {timeoutMs}) => Promise<String|Object>` runner.
 * @param {Function} [options.execFileFn] Optional injectable `(file, args, options) => Promise<{stdout}>`.
 * @param {Number} [options.timeoutMs=3000]
 * @returns {Promise<{supported: Boolean, degraded?: Boolean, reason?: String, displays: Object[]}>}
 */
export async function listHostDisplays({
    platform   = process.platform,
    runJxa     = null,
    execFileFn = execFileAsync,
    timeoutMs  = 3000
} = {}) {
    if (platform !== 'darwin') {
        return {supported: false, reason: 'unsupported-platform', displays: []}
    }

    try {
        const
            args     = listHostDisplaysArgs(),
            raw      = typeof runJxa === 'function'
                ? await runJxa(args, {timeoutMs})
                : (await execFileFn('osascript', args, {timeout: timeoutMs}))?.stdout,
            displays = parseHostDisplays(raw);

        if (!displays) {
            return {supported: true, degraded: true, reason: 'invalid-display-payload', displays: []}
        }

        return {supported: true, displays}
    } catch (error) {
        const
            refusal = assistiveAccessRefusal(error),
            reason  = refusal?.reason ?? sanitizeHostError(error) ?? 'display-enumeration-failed';

        return {supported: true, degraded: true, reason, displays: []}
    }
}

/**
 * @summary Picks the host display whose `bounds` has the largest positive intersection area with
 * `rect` (breaking exact ties by center-point containment, then `isPrimary`). Returns `null` when
 * `rect` does not intersect any display.
 * @param {Object} rect `{x, y, width, height}` in top-left screen coordinates.
 * @param {Object[]} displays Normalized host displays from {@link listHostDisplays}.
 * @returns {Object|null} The matched display object, or `null`.
 */
export function matchDisplayForRect(rect, displays) {
    if (!isWindowRect(rect) || !Array.isArray(displays) || displays.length === 0) return null;

    const
        cx = rect.x + rect.width  / 2,
        cy = rect.y + rect.height / 2;

    let best       = null,
        bestArea   = 0,
        bestCenter = false;

    for (const display of displays) {
        const b = display?.bounds;
        if (!isWindowRect(b)) continue;

        const
            overlapX = Math.max(0, Math.min(rect.x + rect.width,  b.x + b.width)  - Math.max(rect.x, b.x)),
            overlapY = Math.max(0, Math.min(rect.y + rect.height, b.y + b.height) - Math.max(rect.y, b.y)),
            area     = overlapX * overlapY;

        if (area <= 0) continue;

        const containsCenter = cx >= b.x && cx <= b.x + b.width && cy >= b.y && cy <= b.y + b.height;

        if (area > bestArea ||
            (area === bestArea && containsCenter && !bestCenter) ||
            (area === bestArea && containsCenter === bestCenter && display.isPrimary && !best?.isPrimary)) {
            best       = display;
            bestArea   = area;
            bestCenter = containsCenter
        }
    }

    return best
}

/**
 * @summary Validates and normalizes an explicit window target input (`{displayId?, rect, setAt?}`).
 * @param {*} input
 * @param {Object} [options]
 * @param {String} [options.setAt] ISO timestamp applied when absent or when `preserveSetAt` is false.
 * @param {Boolean} [options.preserveSetAt=false] Whether to keep a valid `input.setAt` verbatim.
 * @returns {{valid: Boolean, target: Object|null, reason: String|null}}
 */
export function normalizeWindowTarget(input, {setAt = new Date().toISOString(), preserveSetAt = false} = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {valid: false, target: null, reason: 'window target must be an object or null'}
    }

    for (const key of Object.keys(input)) {
        if (!TARGET_ALLOWED_KEYS.has(key)) {
            return {valid: false, target: null, reason: `unsupported window target field '${key}'`}
        }
    }

    if (!input.rect || typeof input.rect !== 'object' || Array.isArray(input.rect)) {
        return {valid: false, target: null, reason: 'window target rect must be an object with finite x, y, width, height'}
    }

    const rectKeys = Object.keys(input.rect);
    if (rectKeys.some(key => !RECT_KEYS.includes(key)) || !isWindowRect(input.rect)) {
        return {valid: false, target: null, reason: 'window target rect must have finite x, y and positive width, height'}
    }

    const rounded = roundRect(input.rect);
    if (!isWindowRect(rounded)) {
        return {valid: false, target: null, reason: 'window target rect must round to positive integer width and height'}
    }

    const idCheck = normalizeDisplayId(input.displayId);
    if (!idCheck.valid) {
        return {valid: false, target: null, reason: 'window target displayId must be a non-empty string, positive integer, or null'}
    }

    const resolvedSetAt = preserveSetAt && typeof input.setAt === 'string' && !Number.isNaN(Date.parse(input.setAt))
        ? input.setAt
        : setAt;

    return {
        valid : true,
        reason: null,
        target: {
            displayId: idCheck.displayId,
            rect     : rounded,
            setAt    : resolvedSetAt
        }
    }
}

/**
 * @summary Whether a value is a usable window rectangle: four finite numbers and a positive size.
 * @param {*} rect
 * @returns {Boolean}
 */
export function isWindowRect(rect) {
    return Boolean(rect) && typeof rect === 'object' && RECT_KEYS.every(key => Number.isFinite(rect[key])) && rect.width > 0 && rect.height > 0
}

/**
 * @summary Whether a value is an explicit host window-access refusal (`{refused: true, reason}`).
 * @param {*} value
 * @returns {Boolean}
 */
export function isWindowRefusal(value) {
    return Boolean(value) && typeof value === 'object' && value.refused === true && typeof value.reason === 'string' && value.reason.length > 0
}

/**
 * @summary Maps a deterministic macOS Accessibility / AppleEvents denial (`-25211`, `-1743`, `-10004`) to
 * `{refused: true, reason}` with the matched class's code preserved, or `null` otherwise.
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

/**
 * @summary Whether an `osascript` error reflects a deterministic macOS Accessibility / AppleEvents denial
 * (`-25211`, `-1743`, `-10004`, `not allowed assistive access`) rather than a missing window (`-1719`).
 * @param {*} error
 * @returns {Boolean}
 */
export function isAssistiveAccessError(error) {
    return Boolean(assistiveAccessRefusal(error))
}

/**
 * @summary Returns the System Settings permission remedy when `reason` names its grant (`-25211` Accessibility,
 * `-1743` Automation of System Events), or `null` when the denial class names no single pane (`-10004`).
 * @param {String} reason
 * @returns {String|null}
 */
export function windowRefusalRemedy(reason) {
    const text = String(reason ?? '');

    if (ASSISTIVE_ACCESS_RE.test(text))  return 'grant Accessibility permission to Neo Harness.app in System Settings';
    if (AUTOMATION_ACCESS_RE.test(text)) return 'grant Automation of System Events permission to Neo Harness.app in System Settings';

    return null
}

/**
 * @summary Whether two rectangles name the same window frame, to the point (the host answers whole points).
 * @param {Object} a
 * @param {Object} b
 * @returns {Boolean}
 */
export function sameWindowRect(a, b) {
    return isWindowRect(a) && isWindowRect(b) && RECT_KEYS.every(key => Math.round(a[key]) === Math.round(b[key]))
}

/**
 * @summary The `osascript` argv that reads the main on-screen layer-0 window's position and size of the
 * process with the unix id via CoreGraphics (`CGWindowListCopyWindowInfo`), requiring no macOS Accessibility
 * or Automation TCC grant and answered as four comma-separated integers.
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
 * @summary Moves and sizes an Antigravity seat window via its ownership-proven profile `DevToolsActivePort`
 * loopback WebSocket (`withOwnedAntigravityCdp` + `Browser.grantPermissions` for `windowManagement` +
 * `Runtime.evaluate` with `userGesture: true`), requiring zero macOS Accessibility / AppleEvents TCC grants.
 * @param {Object} rect
 * @param {Object} [options]
 * @param {String} [options.instanceHome]
 * @param {{pid: Number, startedAt: String}} [options.expectedProcess]
 * @param {Function} [options.verifyProfileListener=verifyAntigravityProfileListener]
 * @param {Number} [options.timeoutMs=3000]
 * @param {Number} [options.pollMs=100]
 * @param {Object} [options.fileSystem=fs.promises]
 * @param {Function} [options.WebSocketCtor]
 * @param {Function} [options.now=Date.now]
 * @param {Function} [options.sleep]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<Boolean>} `true` when the CDP window move/resize executed without `exceptionDetails`.
 */
export async function placeDevToolsWindowRect(rect, {
    instanceHome,
    expectedProcess,
    verifyProfileListener = verifyAntigravityProfileListener,
    timeoutMs             = 3000,
    pollMs                = 100,
    fileSystem            = fs.promises,
    WebSocketCtor,
    now                   = Date.now,
    sleep                 = ms => new Promise(resolve => setTimeout(resolve, ms)),
    signal
} = {}) {
    if (!isWindowRect(rect)) return false;

    const
        {x, y, width, height} = roundRect(rect),
        deadline              = now() + Math.max(1, Math.trunc(timeoutMs));

    try {
        return await withOwnedAntigravityCdp({
            profileDirectory: instanceHome,
            expectedProcess,
            verifyProfileListener,
            fileSystem,
            ...(WebSocketCtor !== undefined ? {WebSocketCtor} : {}),
            now,
            signal,
            deadline
        }, async ({cdp, deadline: opDeadline, signal: opSignal}) => {
            for (;;) {
                const
                    targets    = (await cdp.call('Target.getTargets', {}, null, opDeadline, opSignal))?.targetInfos ?? [],
                    pageTarget = targets.find(t => t?.type === 'page' && /^https?:\/\//i.test(t.url ?? ''));

                if (pageTarget) {
                    const origin = new URL(pageTarget.url).origin;

                    try {
                        await cdp.call('Browser.grantPermissions', {permissions: ['windowManagement'], origin}, null, opDeadline, opSignal)
                    } catch {}

                    const {sessionId} = await cdp.call('Target.attachToTarget', {targetId: pageTarget.targetId, flatten: true}, null, opDeadline, opSignal) ?? {};

                    if (!sessionId) return false;

                    const evalResult = await cdp.call('Runtime.evaluate', {
                        expression   : `window.moveTo(${x}, ${y}); window.resizeTo(${width}, ${height}); window.moveTo(${x}, ${y});`,
                        userGesture  : true,
                        returnByValue: true
                    }, sessionId, opDeadline, opSignal);

                    return !evalResult?.exceptionDetails
                }

                const remainingMs = opDeadline - now();
                if (remainingMs <= 0) return false;

                await sleep(Math.min(pollMs, remainingMs))
            }
        })
    } catch {
        return false
    }
}

/**
 * @summary The `osascript` argv that moves and sizes the front window of the process with the unix id.
 * @param {Number} pid
 * @param {Object} rect
 * @returns {String[]}
 */
export function placeWindowRectArgs(pid, rect) {
    const {x, y, width, height} = roundRect(rect);

    return [
        '-e', 'tell application "System Events"',
        '-e', `  tell (first process whose unix id is ${assertPid(pid)})`,
        '-e', `    set position of window 1 to {${x}, ${y}}`,
        '-e', `    set size of window 1 to {${width}, ${height}}`,
        '-e', '  end tell',
        '-e', 'end tell'
    ]
}

/**
 * @summary Parses the answer to {@link readWindowRectArgs}.
 * @param {String} stdout
 * @returns {Object|null} `{x, y, width, height}`, or `null` for anything that is not four finite numbers with a positive size.
 */
export function parseWindowRect(stdout) {
    const parts = String(stdout ?? '').trim().split(',').map(part => Number(part.trim()));

    if (parts.length !== 4 || parts.some(part => !Number.isFinite(part))) return null;

    const rect = {x: parts[0], y: parts[1], width: parts[2], height: parts[3]};

    return isWindowRect(rect) ? rect : null
}

/**
 * @summary Reads a seat window's rectangle by pid. `null` when the process has no window yet (`-1719`) or the
 * platform has no adapter; `{refused: true, reason}` when macOS denies Accessibility / AppleEvents (`-25211`,
 * `-1743`, `-10004`); never throws.
 * @param {Number} pid
 * @param {Object} [options]
 * @param {Function} [options.execFileFn] `(file, args, options) => Promise<{stdout}>`; defaults to `execFile`.
 * @param {String} [options.platform=process.platform]
 * @param {Number} [options.timeoutMs=3000]
 * @returns {Promise<Object|null>}
 */
export async function readSeatWindowRect(pid, {execFileFn = execFileAsync, platform = process.platform, timeoutMs = 3000} = {}) {
    if (platform !== 'darwin') return null;

    try {
        const {stdout} = await execFileFn('osascript', readWindowRectArgs(pid), {timeout: timeoutMs});

        return parseWindowRect(stdout)
    } catch (error) {
        return assistiveAccessRefusal(error)
    }
}

/**
 * @summary Places a seat window by pid and reads the settled frame back. For `antigravity` seats with an
 * `instanceHome`, placement runs over the ownership-proven loopback CDP seam first (`placeDevToolsWindowRect`)
 * and polls `readSeatWindowRect` until the requested frame settles or the settle budget expires, falling back
 * to `System Events` when CDP placement fails or does not reach the requested rectangle. The read-back is the
 * proof: the OS may clamp or refuse the frame (a display no longer attached), and only the observed rectangle
 * or TCC refusal is reported.
 * @param {Number} pid
 * @param {Object} rect
 * @param {Object} [options] As {@link readSeatWindowRect}, plus optional Antigravity CDP seams.
 * @returns {Promise<Object|null>} The observed rectangle after the move, `{refused: true, reason}`, or `null`.
 */
export async function placeSeatWindow(pid, rect, {
    execFileFn            = execFileAsync,
    platform              = process.platform,
    timeoutMs             = 3000,
    pollMs                = 100,
    instanceHome          = null,
    harnessType           = null,
    expectedProcess       = null,
    verifyProfileListener = verifyAntigravityProfileListener,
    placeDevToolsFn       = placeDevToolsWindowRect,
    now                   = Date.now,
    sleep                 = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
    if (platform !== 'darwin' || !isWindowRect(rect)) return null;

    const placedByDevTools = harnessType === 'antigravity' && Boolean(instanceHome)
        ? await placeDevToolsFn(rect, {
            instanceHome,
            expectedProcess,
            verifyProfileListener,
            timeoutMs,
            pollMs,
            now,
            sleep
        })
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
        await execFileFn('osascript', placeWindowRectArgs(pid, rect), {timeout: timeoutMs})
    } catch (error) {
        return assistiveAccessRefusal(error)
    }

    return readSeatWindowRect(pid, {execFileFn, platform, timeoutMs})
}

/**
 * @summary Waits for the process's first window and answers its rectangle, polling the reader unless macOS
 * denies Accessibility / AppleEvents (`-25211`, `-1743`, `-10004`), which short-circuits immediately on the
 * first denied attempt.
 * @param {Number} pid
 * @param {Object} options
 * @param {Function} options.readFn `(pid) => Promise<Object|null>`.
 * @param {Number} [options.timeoutMs=20000]
 * @param {Number} [options.pollMs=500]
 * @param {Function} [options.now=Date.now]
 * @param {Function} [options.sleep] `(ms) => Promise`; defaults to a timer.
 * @returns {Promise<Object|null>} Observed rectangle, `{refused: true, reason}`, or `null` on timeout.
 */
export async function waitForSeatWindowRect(pid, {readFn, timeoutMs = 20000, pollMs = 500, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms))}) {
    const deadline = now() + timeoutMs;

    for (;;) {
        let rect;

        try {
            rect = await readFn(pid)
        } catch (error) {
            const refusal = assistiveAccessRefusal(error);
            if (refusal) return refusal;
            throw error
        }

        if (isWindowRect(rect) || isWindowRefusal(rect)) return rect;
        if (now() >= deadline) return null;

        await sleep(pollMs)
    }
}

/**
 * @summary The record's path in a harness home.
 * @param {String} instanceHome
 * @returns {String}
 */
export function seatWindowRecordPath(instanceHome) {
    return path.join(instanceHome, SEAT_WINDOW_FILE)
}

/**
 * @summary Reads the seat's window record. `null` when it is absent or carries neither a valid
 * captured `rect` nor a valid explicit `target`; never throws. Backward-compatible with existing
 * `v1` files without `target` (`target: null`).
 * @param {String} instanceHome
 * @returns {Object|null} `{version, agentId, harnessType, rect, capturedAt, target}`.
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
    } catch {
        return null
    }
}

/**
 * @summary Writes the seat's captured window rectangle atomically (mode 0600, fsynced), updating
 * `rect` / `capturedAt` while preserving any explicit `target` and unrelated fields already on disk.
 * @param {Object} options
 * @param {String} options.instanceHome
 * @param {String} options.agentId
 * @param {String} options.harnessType
 * @param {Object} options.rect
 * @param {String} [options.capturedAt] ISO time; defaults to now.
 * @returns {String|null} Why it could not be written, or `null` once it is on disk.
 */
export function writeSeatWindowRecord({instanceHome, agentId, harnessType, rect, capturedAt = new Date().toISOString()}) {
    if (!isWindowRect(rect)) return 'the rectangle is not usable';

    try {
        const
            extras   = readExtraRecordFields(instanceHome),
            existing = readSeatWindowRecord(instanceHome),
            payload  = {
                ...extras,
                version: SEAT_WINDOW_RECORD_VERSION,
                agentId,
                harnessType,
                rect   : roundRect(rect),
                capturedAt,
                ...(existing?.target ? {target: existing.target} : {})
            };

        writeFileAtomicSync(seatWindowRecordPath(instanceHome), JSON.stringify(payload, null, 4), {mode: 0o600, fsync: true});

        return null
    } catch (error) {
        return error?.message ?? String(error)
    }
}

/**
 * @summary Persists or clears the seat's explicit window target atomically (mode 0600, fsynced)
 * in `.neo-fleet-window.json` while preserving any previously captured `rect` / `capturedAt` and
 * unrelated fields. Passing `target: null` clears `target` cleanly without erasing `rect` /
 * `capturedAt` or unrelated fields (removing the file only when neither `target`, `rect`, nor
 * unrelated fields remain).
 * @param {Object} options
 * @param {String} options.instanceHome
 * @param {String} options.agentId
 * @param {String} options.harnessType
 * @param {Object|null} options.target `{displayId?, rect}` or `null` to clear.
 * @param {String} [options.setAt] ISO time; defaults to now.
 * @returns {{error: String|null, target: Object|null}}
 */
export function writeSeatWindowTarget({instanceHome, agentId, harnessType, target, setAt = new Date().toISOString()}) {
    const
        filePath = seatWindowRecordPath(instanceHome),
        extras   = readExtraRecordFields(instanceHome),
        existing = readSeatWindowRecord(instanceHome);

    if (target === null) {
        try {
            if (existing?.rect || Object.keys(extras).length > 0) {
                writeFileAtomicSync(filePath, JSON.stringify({
                    ...extras,
                    version    : SEAT_WINDOW_RECORD_VERSION,
                    agentId    : agentId ?? existing?.agentId ?? null,
                    harnessType: harnessType ?? existing?.harnessType ?? null,
                    ...(existing?.rect ? {rect: existing.rect, capturedAt: existing.capturedAt ?? null} : {})
                }, null, 4), {mode: 0o600, fsync: true})
            } else {
                fs.rmSync(filePath, {force: true})
            }

            return {error: null, target: null}
        } catch (error) {
            return {error: error?.message ?? String(error), target: null}
        }
    }

    const check = normalizeWindowTarget(target, {setAt, preserveSetAt: false});

    if (!check.valid) {
        return {error: check.reason, target: null}
    }

    try {
        fs.mkdirSync(instanceHome, {recursive: true, mode: 0o700});

        const payload = {
            ...extras,
            version    : SEAT_WINDOW_RECORD_VERSION,
            agentId    : agentId ?? existing?.agentId ?? null,
            harnessType: harnessType ?? existing?.harnessType ?? null,
            ...(existing?.rect ? {rect: existing.rect, capturedAt: existing.capturedAt ?? null} : {}),
            target     : check.target
        };

        writeFileAtomicSync(filePath, JSON.stringify(payload, null, 4), {mode: 0o600, fsync: true});

        return {error: null, target: check.target}
    } catch (error) {
        return {error: error?.message ?? String(error), target: null}
    }
}

/**
 * @summary Logs one bounded warning when macOS refuses a seat window capture or restore, attaching
 * a System Settings remedy only when the refusal class names its grant (`-25211`, `-1743`).
 * @param {Object} options `{seatId, action, refusal, source}`
 * @returns {void}
 */
export function warnWindowRefusal({seatId, action, refusal, source = 'FleetLifecycleService'}) {
    const remedy = windowRefusalRemedy(refusal?.reason);

    console.warn(`[${source}] seat '${seatId}' window ${action} refused: ${refusal?.reason}${remedy ? ` (${remedy})` : ''}.`)
}

/**
 * @summary Returns a deep-cloned `windowPlacement` projection for a seat record, or `null`.
 * @param {Object|null} record
 * @returns {Object|null}
 */
export function projectWindowPlacement(record) {
    return record?.windowPlacement ? structuredClone(record.windowPlacement) : null
}

/** @summary Resolves an injectable window adapter override or its darwin default. */
const resolveWindowAdapter = (override, platform, fallback) => override || (platform === 'darwin' ? fallback : null);

/**
 * @summary Records a GUI seat's window rectangle before stop, preserving any prior `.neo-fleet-window.json`
 * record on empty reads, missing adapters, or macOS Accessibility / AppleEvents refusals (`-25211`, `-1743`, `-10004`).
 * @param {Object} options `{record, keepsWindow, readFn, platform}`
 * @returns {Promise<Object|null>} Recorded rectangle, or `null` when nothing was recorded.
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
 * @summary Restores a started GUI seat's window once its first window appears:
 * - When an explicit `target` is persisted: validates `target.displayId` (when set) against live host
 *   displays (retaining `target` untouched and returning `state: 'refused', reason: 'display-missing'`
 *   or `state: 'unavailable'` without moving any window), then places strictly this seat's exact PID and
 *   confirms from observed native bounds (`state: 'applied', source: 'target'`).
 * - When `target` is absent: preserves automatic last-captured `rect` restore (`kept` / `restored` /
 *   `refused` / `unsupported` / `none`).
 * @param {Object} options `{record, keepsWindow, readFn, placeFn, displaysReadFn, platform, timeoutMs, pollMs, isRunning}`
 * @returns {Promise<Object>} `{state, source, displayId, requested, observed, rect, reason, at}`.
 */
export async function restoreSeatWindow({
    record, keepsWindow = true, readFn = null, placeFn = null, displaysReadFn = null,
    platform = process.platform, timeoutMs = 20000, pollMs = 500, isRunning = () => true
}) {
    const
        placement = record.windowPlacement = {
            state    : 'none',
            source   : null,
            displayId: null,
            requested: null,
            observed : null,
            rect     : null,
            reason   : null,
            at       : null
        },
        settle    = (state, reason = null) => Object.assign(placement, {state, ...(reason !== null && {reason}), at: new Date().toISOString()}),
        refuse    = value => {
            if (!isWindowRefusal(value)) return null;
            warnWindowRefusal({seatId: record.id, action: 'restore', refusal: value});
            return settle('refused', value.reason)
        };

    if (!keepsWindow || record.pid == null) return placement;

    const
        saved = readSeatWindowRecord(record.instanceHome),
        read  = resolveWindowAdapter(readFn, platform, readSeatWindowRect),
        place = resolveWindowAdapter(placeFn, platform, placeSeatWindow);

    if (!read || !place) {
        if (saved?.target) {
            return Object.assign(placement, {
                state    : 'unavailable',
                source   : 'target',
                displayId: saved.target.displayId,
                requested: {...saved.target.rect},
                reason   : 'unsupported-platform',
                at       : new Date().toISOString()
            })
        }

        return Object.assign(placement, {state: 'unsupported', reason: `no window adapter on ${platform}`})
    }

    if (!saved) return placement;

    const
        usingTarget = Boolean(saved.target),
        desiredRect = usingTarget ? saved.target.rect : saved.rect,
        displayId   = usingTarget ? saved.target.displayId : null,
        source      = usingTarget ? 'target' : 'last-captured';

    if (!isWindowRect(desiredRect)) return placement;

    Object.assign(placement, {state: 'pending', source, displayId, requested: {...desiredRect}});

    if (usingTarget && displayId) {
        let host;

        try {
            host = typeof displaysReadFn === 'function' ? await displaysReadFn() : await listHostDisplays({platform})
        } catch (error) {
            return settle('unavailable', sanitizeHostError(error) ?? 'display-enumeration-failed')
        }

        if (!host?.supported) return settle('unavailable', host?.reason || 'unsupported-platform');
        if (host.degraded)    return settle('unavailable', host.reason || 'display-enumeration-failed');

        const present = Array.isArray(host.displays) && host.displays.some(display => display?.displayId === displayId);
        if (!present) return settle('refused', 'display-missing')
    }

    try {
        const observed = await waitForSeatWindowRect(record.pid, {readFn: read, timeoutMs, pollMs});

        if (!isRunning()) return settle('refused', 'the seat stopped before its window appeared');
        if (refuse(observed)) return placement;
        if (!observed) return settle('refused', `no window appeared within ${timeoutMs} ms`);

        placement.observed = {...observed};
        placement.rect     = {...observed};
        if (sameWindowRect(observed, desiredRect)) return settle(usingTarget ? 'applied' : 'kept');

        const after = await place(record.pid, desiredRect, {
            instanceHome   : record.instanceHome,
            harnessType    : record.harnessType,
            expectedProcess: {pid: record.pid, startedAt: record.pidStartedAt}
        });

        if (refuse(after)) return placement;
        if (isWindowRect(after)) {
            placement.observed = {...after};
            placement.rect     = {...after}
        }

        if (isWindowRect(after) && sameWindowRect(after, desiredRect)) {
            return settle(usingTarget ? 'applied' : 'restored')
        }

        const mismatchReason = usingTarget
            ? 'the window did not take the target frame (a display missing, or the frame clamped)'
            : 'the window did not take the recorded frame (a display missing, or the frame clamped)';

        return settle('refused', isWindowRect(after) ? mismatchReason : 'the window could not be placed or read back')
    } catch (error) {
        return refuse(assistiveAccessRefusal(error)) ?? settle('refused', sanitizeHostError(error) ?? 'window-restore-failed')
    }
}

/**
 * @summary Reads non-core top-level keys from a valid v1 window record on disk so target/capture
 * writes never clobber unrelated fields.
 * @param {String} instanceHome
 * @returns {Object}
 * @private
 */
function readExtraRecordFields(instanceHome) {
    try {
        const parsed = JSON.parse(fs.readFileSync(seatWindowRecordPath(instanceHome), 'utf8'));

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== SEAT_WINDOW_RECORD_VERSION) {
            return {}
        }

        return Object.fromEntries(Object.entries(parsed).filter(([key]) => !RECORD_CORE_KEYS.has(key)))
    } catch {
        return {}
    }
}

/**
 * @param {Error} error
 * @returns {String|null} Bounded single-line reason stripped of absolute filesystem paths.
 * @private
 */
function sanitizeHostError(error) {
    const raw = String(error?.code || error?.message || '').trim().replace(/\s+/g, ' ');
    if (!raw) return null;
    return raw.replace(/(?:\/[\w.@+-]+){2,}/g, '[path]').replace(/[A-Za-z]:\\[^\s)'"]+/g, '[path]').slice(0, 200)
}

/**
 * @param {Object} rect
 * @returns {Object} The rectangle in whole points.
 * @private
 */
function roundRect(rect) {
    return Object.fromEntries(RECT_KEYS.map(key => [key, Math.round(rect[key])]))
}

/**
 * @param {*} pid
 * @returns {Number}
 * @private
 */
function assertPid(pid) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`seatWindowRect: a positive integer pid is required, received '${pid}'.`);

    return pid
}
