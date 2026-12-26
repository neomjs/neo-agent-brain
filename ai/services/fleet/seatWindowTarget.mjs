import {listHarnessTypes}        from '../../../src/fleet/contract/harnessTypes.mjs';
import {deriveAgentInstanceHome} from './deriveAgentInstanceHome.mjs';
import {
    assistiveAccessRefusal,
    isWindowRect,
    isWindowRefusal,
    listHostDisplays,
    matchDisplayForRect,
    normalizeDisplayId,
    readSeatWindowRecord,
    sameWindowRect,
    waitForSeatWindowRect,
    windowRefusalRemedy,
    writeSeatWindowRecord,
    writeSeatWindowTarget
} from './seatWindowRect.mjs';

/**
 * @module ai/services/fleet/seatWindowTarget
 * @summary Orchestration for GUI seat window capture, Start restore, explicit target persistence,
 * live adopt-current-rectangle, and display-validated apply. Kept free of `AiConfig` imports (all
 * instance roots and window/display adapters flow through the owning `FleetLifecycleService` seams)
 * so lifecycle, manager, and bridge callers stay lean and every host effect remains hermetic in specs.
 */

const
    GUI_HARNESS_TYPES = new Set(listHarnessTypes().filter(entry => entry.runsAs === 'app').map(entry => entry.type)),
    UNIX_PATH_RE      = /(?:^|[\s(:='"])(?:\/[\w.@+-]+){2,}/g,
    WIN_PATH_RE       = /[A-Za-z]:\\[^\s)'"]+/g;

/**
 * @summary Logs a single structured warning when a seat window capture, restore, adopt, or apply is
 * refused by macOS TCC / System Events, attaching a System Settings remedy only when the denial class
 * names its pane (`-25211` Accessibility, `-1743` Automation of System Events).
 * @param {String} seatId
 * @param {'capture'|'restore'|'adopt'|'apply'} action
 * @param {{reason: String}} refusal
 */
export function warnSeatWindowRefusal(seatId, action, refusal) {
    const remedy = windowRefusalRemedy(refusal?.reason);

    console.warn(`[FleetLifecycleService] seat '${seatId}' window ${action} refused: ${refusal?.reason}${remedy ? ` (${remedy})` : ''}.`)
}

/**
 * @summary Strips absolute filesystem paths from an arbitrary error or reason string and bounds it.
 * @param {*} value
 * @returns {String|null}
 */
export function sanitizeWindowReason(value) {
    if (typeof value !== 'string') return null;

    const cleaned = value
        .replace(UNIX_PATH_RE, match => `${match[0] === '/' ? '' : match[0]}[path]`)
        .replace(WIN_PATH_RE, '[path]')
        .trim()
        .slice(0, 200);

    return cleaned || null
}

/**
 * @summary Sanitizes a window placement record for wire and cockpit projection: allows only
 * `{state, reason, source, rect, at, displayId}`, guaranteeing zero raw `pid` and zero private paths.
 * @param {Object|null} placement
 * @returns {Object|null}
 */
export function sanitizeWindowPlacement(placement) {
    if (!placement || typeof placement !== 'object' || Array.isArray(placement) || typeof placement.state !== 'string' || !placement.state.trim()) {
        return null
    }

    const
        rectCandidate = placement.rect ?? placement.observed,
        rect          = isWindowRect(rectCandidate)
            ? {
                x     : Math.round(rectCandidate.x),
                y     : Math.round(rectCandidate.y),
                width : Math.round(rectCandidate.width),
                height: Math.round(rectCandidate.height)
            }
            : null,
        idCheck       = normalizeDisplayId(placement.displayId),
        source        = ['target', 'last-captured'].includes(placement.source) ? placement.source : null,
        at            = typeof placement.at === 'string' && !Number.isNaN(Date.parse(placement.at)) ? placement.at : null;

    return {
        state    : placement.state.trim(),
        reason   : sanitizeWindowReason(placement.reason),
        source,
        rect,
        at,
        displayId: idCheck.valid ? idCheck.displayId : null
    }
}

/**
 * @summary Sanitizes a persisted window target for wire and cockpit projection: `{displayId, rect, setAt}` or `null`.
 * @param {Object|null} target
 * @returns {Object|null}
 */
export function sanitizeWindowTarget(target) {
    if (!target || typeof target !== 'object' || Array.isArray(target) || !isWindowRect(target.rect)) return null;

    const idCheck = normalizeDisplayId(target.displayId);

    return {
        displayId: idCheck.valid ? idCheck.displayId : null,
        rect     : {
            x     : Math.round(target.rect.x),
            y     : Math.round(target.rect.y),
            width : Math.round(target.rect.width),
            height: Math.round(target.rect.height)
        },
        setAt: typeof target.setAt === 'string' && !Number.isNaN(Date.parse(target.setAt)) ? target.setAt : null
    }
}

/**
 * @summary Resolves the registered seat definition and its derived GUI instance home when it is a
 * curated GUI harness seat.
 * @param {Object} lifecycle `FleetLifecycleService` instance.
 * @param {*} agentId
 * @returns {{ok: Boolean, agent?: Object, instanceHome?: String, supported?: Boolean, reason?: String, code?: String}}
 * @private
 */
function resolveGuiSeat(lifecycle, agentId) {
    if (typeof agentId !== 'string' || !agentId.trim()) {
        return {ok: false, code: 'invalid-agent-id', reason: 'agentId must be a non-empty string'}
    }

    const
        id       = agentId.trim(),
        registry = lifecycle.getRegistry?.(),
        agent    = registry?.getDefinition?.(id) ?? registry?.getAgent?.(id) ?? null;

    if (!agent) {
        return {ok: false, code: 'unknown-agent', reason: `Unknown agent '${id}'.`}
    }

    if (!GUI_HARNESS_TYPES.has(agent.harnessType) || agent.metadata?.launch != null) {
        return {ok: true, agent, instanceHome: null, supported: false, reason: 'unsupported-harness'}
    }

    const record = lifecycle.processes?.get(id);

    try {
        const instanceHome = record?.instanceHome && lifecycle.keepsWindowRect(record)
            ? record.instanceHome
            : deriveAgentInstanceHome({instanceRoot: lifecycle.getInstanceRoot(), agentId: agent.id, harnessType: agent.harnessType});

        return {ok: true, agent, instanceHome, supported: true}
    } catch {
        return {ok: true, agent, instanceHome: null, supported: false, reason: 'unavailable-instance-home'}
    }
}

/**
 * @summary Reads the live running lifecycle record for `agentId`, verifying adopted PID ownership so
 * neither adopt nor apply can ever inspect or move a recycled or sibling PID.
 * @param {Object} lifecycle
 * @param {String} agentId
 * @returns {Object|null} Verified running record, or `null`.
 * @private
 */
function liveRunningSeatRecord(lifecycle, agentId) {
    lifecycle.adoptLeasedSeats?.();

    const record = lifecycle.processes?.get(agentId) ?? null;

    if (!record) return null;

    lifecycle.refreshAdoptedSeat?.(record);

    if (record.state !== 'running' || !Number.isInteger(record.pid) || record.pid <= 0) return null;
    if (record.adopted && lifecycle.probeSeat?.(record) !== 'live') return null;

    return record
}

/**
 * @summary Reads the persisted explicit window target (`{displayId, rect, setAt}` or `null`) for a
 * seat, even when the seat is currently stopped. Never throws.
 * @param {Object} lifecycle
 * @param {String} agentId
 * @param {Object|null} [record=null]
 * @returns {Object|null}
 */
export function readSeatWindowTargetForAgent(lifecycle, agentId, record = null) {
    try {
        let instanceHome = record?.instanceHome && lifecycle.keepsWindowRect?.(record) ? record.instanceHome : null;

        if (!instanceHome) {
            const registry = lifecycle.getRegistry?.();
            const agent    = registry?.getDefinition?.(agentId) ?? registry?.getAgent?.(agentId) ?? null;

            if (!agent || !GUI_HARNESS_TYPES.has(agent.harnessType) || agent.metadata?.launch != null) return null;

            instanceHome = deriveAgentInstanceHome({instanceRoot: lifecycle.getInstanceRoot(), agentId: agent.id, harnessType: agent.harnessType})
        }

        return sanitizeWindowTarget(readSeatWindowRecord(instanceHome)?.target ?? null)
    } catch {
        return null
    }
}

/**
 * @summary Enumerates live host displays via the lifecycle's injectable `hostDisplaysReadFn` seam
 * (defaulting to zero-TCC AppKit `NSScreen` enumeration on macOS).
 * @param {Object} lifecycle
 * @returns {Promise<{supported: Boolean, degraded?: Boolean, reason?: String, displays: Object[]}>}
 */
export async function listHostDisplaysForFleet(lifecycle) {
    const readDisplays = lifecycle.getHostDisplaysReadFn?.();

    if (typeof readDisplays === 'function') {
        return readDisplays()
    }

    return listHostDisplays({platform: lifecycle.windowPlatform})
}

/**
 * @summary Validates that `target.displayId` (when set) exists among the live host displays.
 * Never mutates the persisted target.
 * @param {Object} lifecycle
 * @param {Object} target
 * @returns {Promise<{ok: Boolean, state?: 'refused'|'unavailable', reason?: String}>}
 * @private
 */
async function validateTargetDisplayPresence(lifecycle, target) {
    if (!target?.displayId) return {ok: true};

    let host;

    try {
        host = await listHostDisplaysForFleet(lifecycle)
    } catch (error) {
        return {ok: false, state: 'unavailable', reason: sanitizeWindowReason(error?.message) ?? 'display-enumeration-failed'}
    }

    if (!host?.supported) {
        return {ok: false, state: 'unavailable', reason: host?.reason || 'unsupported-platform'}
    }

    if (host.degraded) {
        return {ok: false, state: 'unavailable', reason: host.reason || 'display-enumeration-failed'}
    }

    const present = Array.isArray(host.displays) && host.displays.some(display => display?.displayId === target.displayId);

    return present ? {ok: true} : {ok: false, state: 'refused', reason: 'display-missing'}
}

/**
 * @summary Records a GUI seat's window rectangle before Stop signals the process, updating
 * `rect` / `capturedAt` while preserving any explicit `target` intact. A failed or empty read, or a
 * macOS TCC refusal (`-25211`, `-1743`, `-10004`), keeps `.neo-fleet-window.json` untouched on disk.
 * @param {Object} lifecycle
 * @param {Object} record
 * @returns {Promise<Object|null>}
 */
export async function captureSeatWindowForRecord(lifecycle, record) {
    if (!lifecycle.keepsWindowRect(record) || record.pid == null) return null;

    const read = lifecycle.getWindowRectReadFn();

    if (!read) return null;

    let rect = null;

    try { rect = await read(record.pid) } catch (error) { rect = assistiveAccessRefusal(error) }

    if (isWindowRefusal(rect)) {
        record.windowCapture = {state: 'refused', reason: rect.reason};
        warnSeatWindowRefusal(record.id, 'capture', rect);
        return null
    }

    if (!isWindowRect(rect)) return null;

    const failure = writeSeatWindowRecord({instanceHome: record.instanceHome, agentId: record.id, harnessType: record.harnessType, rect});

    record.windowCapture = failure ? {state: 'failed', reason: failure} : {state: 'recorded', rect: {...rect}};

    return failure ? null : rect
}

/**
 * @summary Restores a started GUI seat's window once its window appears:
 * - When an explicit `target` is persisted: validates `target.displayId` against live host displays
 *   (retaining `target` untouched and returning `state: 'refused', reason: 'display-missing'` or
 *   `state: 'unavailable'` without moving any window), then places strictly this seat's exact PID and
 *   confirms from observed native bounds (`state: 'applied', source: 'target'`).
 * - When `target` is absent: preserves automatic last-captured `rect` restore (`kept` / `restored` / `refused`).
 * @param {Object} lifecycle
 * @param {Object} record
 * @returns {Promise<Object>}
 */
export async function restoreSeatWindowForRecord(lifecycle, record) {
    const placement = record.windowPlacement = {
        state    : 'none',
        source   : null,
        displayId: null,
        requested: null,
        observed : null,
        rect     : null,
        reason   : null,
        at       : null
    };

    if (!lifecycle.keepsWindowRect(record) || record.pid == null) return placement;

    const
        saved = readSeatWindowRecord(record.instanceHome),
        read  = lifecycle.getWindowRectReadFn(),
        place = lifecycle.getWindowRectPlaceFn();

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

        return Object.assign(placement, {state: 'unsupported', reason: `no window adapter on ${lifecycle.windowPlatform}`})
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
        const displayCheck = await validateTargetDisplayPresence(lifecycle, saved.target);

        if (!displayCheck.ok) {
            return Object.assign(placement, {
                state : displayCheck.state,
                reason: displayCheck.reason,
                at    : new Date().toISOString()
            })
        }
    }

    try {
        const observed = await waitForSeatWindowRect(record.pid, {
            readFn   : read,
            timeoutMs: lifecycle.windowRestoreTimeoutMs,
            pollMs   : lifecycle.windowRestorePollMs
        });

        if (lifecycle.processes.get(record.id) !== record || record.state !== 'running') {
            return Object.assign(placement, {state: 'refused', reason: 'the seat stopped before its window appeared', at: new Date().toISOString()})
        }

        if (isWindowRefusal(observed)) {
            warnSeatWindowRefusal(record.id, 'restore', observed);
            return Object.assign(placement, {state: 'refused', reason: observed.reason, at: new Date().toISOString()})
        }

        if (!observed) {
            return Object.assign(placement, {state: 'refused', reason: `no window appeared within ${lifecycle.windowRestoreTimeoutMs} ms`, at: new Date().toISOString()})
        }

        placement.observed = {...observed};
        placement.rect     = {...observed};

        if (sameWindowRect(observed, desiredRect)) {
            return Object.assign(placement, {state: usingTarget ? 'applied' : 'kept', at: new Date().toISOString()})
        }

        const after = await place(record.pid, desiredRect, {
            instanceHome   : record.instanceHome,
            harnessType    : record.harnessType,
            expectedProcess: {pid: record.pid, startedAt: record.pidStartedAt}
        });

        placement.at = new Date().toISOString();

        if (isWindowRefusal(after)) {
            warnSeatWindowRefusal(record.id, 'restore', after);
            return Object.assign(placement, {state: 'refused', reason: after.reason})
        }

        if (isWindowRect(after)) {
            placement.observed = {...after};
            placement.rect     = {...after}
        }

        if (isWindowRect(after) && sameWindowRect(after, desiredRect)) {
            return Object.assign(placement, {state: usingTarget ? 'applied' : 'restored'})
        }

        const mismatchReason = usingTarget
            ? 'the window did not take the target frame (a display missing, or the frame clamped)'
            : 'the window did not take the recorded frame (a display missing, or the frame clamped)';

        return Object.assign(placement, {
            state : 'refused',
            reason: isWindowRect(after) ? mismatchReason : 'the window could not be placed or read back'
        })
    } catch (error) {
        const refusal = assistiveAccessRefusal(error);

        if (refusal) {
            warnSeatWindowRefusal(record.id, 'restore', refusal);
            return Object.assign(placement, {state: 'refused', reason: refusal.reason, at: new Date().toISOString()})
        }

        return Object.assign(placement, {state: 'refused', reason: sanitizeWindowReason(error?.message ?? String(error)), at: new Date().toISOString()})
    }
}

/**
 * @summary Builds the sanitized per-seat window state snapshot (`{agentId, supported, displays,
 * target, lastCaptured, windowPlacement}`).
 * @param {Object} lifecycle
 * @param {Object} params `{agentId}`.
 * @returns {Promise<Object>}
 */
export async function getSeatWindowStateForFleet(lifecycle, params = {}) {
    const seat = resolveGuiSeat(lifecycle, params?.agentId);

    if (!seat.ok) {
        return {status: 'rejected', reason: seat.reason}
    }

    const agentId = seat.agent.id;

    if (!seat.supported) {
        return {
            agentId,
            supported      : false,
            reason         : seat.reason,
            displays       : [],
            target         : null,
            lastCaptured   : null,
            windowPlacement: null
        }
    }

    const
        host   = await listHostDisplaysForFleet(lifecycle),
        saved  = readSeatWindowRecord(seat.instanceHome),
        status = lifecycle.status(agentId);

    return {
        agentId,
        supported      : Boolean(host?.supported),
        ...(host?.degraded ? {degraded: true} : {}),
        ...(host?.reason   ? {reason: host.reason} : {}),
        displays       : Array.isArray(host?.displays) ? host.displays : [],
        target         : sanitizeWindowTarget(saved?.target ?? null),
        lastCaptured   : saved?.rect ? {rect: {...saved.rect}, capturedAt: saved.capturedAt ?? null} : null,
        windowPlacement: sanitizeWindowPlacement(status?.windowPlacement ?? null)
    }
}

/**
 * @summary Sets (`{displayId?, rect}`) or clears (`target: null`) a GUI seat's explicit window
 * target, preserving any previously captured `rect` / `capturedAt`, and returns the updated window state.
 * @param {Object} lifecycle
 * @param {Object} params `{agentId, target}`.
 * @returns {Promise<Object>}
 */
export async function setSeatWindowTargetForFleet(lifecycle, params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params) || !Object.hasOwn(params, 'target')) {
        return {status: 'rejected', reason: 'setSeatWindowTarget requires {agentId, target}'}
    }

    const seat = resolveGuiSeat(lifecycle, params.agentId);

    if (!seat.ok) {
        return {status: 'rejected', reason: seat.reason}
    }

    if (!seat.supported) {
        return {status: 'rejected', reason: `Seat '${seat.agent.id}' does not manage a GUI window (${seat.reason}).`}
    }

    const written = writeSeatWindowTarget({
        instanceHome: seat.instanceHome,
        agentId     : seat.agent.id,
        harnessType : seat.agent.harnessType,
        target      : params.target
    });

    if (written.error) {
        return {status: 'rejected', reason: sanitizeWindowReason(written.error) ?? 'failed to save window target'}
    }

    const state = await getSeatWindowStateForFleet(lifecycle, {agentId: seat.agent.id});

    return {status: 'accepted', ...state}
}

/**
 * @summary Reads the running seat's exact-PID native window bounds via `readSeatWindowRect`, matches
 * the containing/best-overlap host display from `listHostDisplays`, persists it as the seat's
 * explicit `target`, and returns the updated window state. On any failure (seat not running, window
 * unreadable, TCC denial, unsupported platform), returns an honest refusal without modifying any
 * previously saved `target`.
 * @param {Object} lifecycle
 * @param {Object} params `{agentId}`.
 * @returns {Promise<Object>}
 */
export async function adoptSeatWindowTargetForFleet(lifecycle, params = {}) {
    const seat = resolveGuiSeat(lifecycle, params?.agentId);

    if (!seat.ok) {
        return {status: 'rejected', reason: seat.reason}
    }

    const agentId = seat.agent.id;

    if (!seat.supported) {
        return {status: 'unavailable', reason: seat.reason, agentId, target: null}
    }

    const
        existingTarget = sanitizeWindowTarget(readSeatWindowRecord(seat.instanceHome)?.target ?? null),
        read           = lifecycle.getWindowRectReadFn();

    if (!read) {
        return {status: 'unavailable', reason: 'unsupported-platform', agentId, target: existingTarget}
    }

    const record = liveRunningSeatRecord(lifecycle, agentId);

    if (!record) {
        return {status: 'refused', reason: 'seat-not-running', agentId, target: existingTarget}
    }

    let observed = null;

    try {
        observed = await read(record.pid)
    } catch (error) {
        observed = assistiveAccessRefusal(error)
    }

    if (isWindowRefusal(observed)) {
        warnSeatWindowRefusal(agentId, 'adopt', observed);
        return {status: 'refused', reason: observed.reason, agentId, target: existingTarget}
    }

    if (!isWindowRect(observed)) {
        return {status: 'refused', reason: 'window-not-found', agentId, target: existingTarget}
    }

    const
        host    = await listHostDisplaysForFleet(lifecycle),
        matched = host?.supported && !host.degraded ? matchDisplayForRect(observed, host.displays) : null,
        written = writeSeatWindowTarget({
            instanceHome: seat.instanceHome,
            agentId,
            harnessType : seat.agent.harnessType,
            target      : {displayId: matched?.displayId ?? null, rect: observed}
        });

    if (written.error) {
        return {status: 'rejected', reason: sanitizeWindowReason(written.error) ?? 'failed to save window target', agentId, target: existingTarget}
    }

    const state = await getSeatWindowStateForFleet(lifecycle, {agentId});

    return {status: 'adopted', ...state}
}

/**
 * @summary Applies the seat's persisted `target` to the addressed running seat's exact PID/window
 * with live display-presence validation and observed bounds readback. Never modifies `target` on
 * failure and never touches any sibling seat.
 * @param {Object} lifecycle
 * @param {Object} params `{agentId}`.
 * @returns {Promise<Object>}
 */
export async function applySeatWindowTargetForFleet(lifecycle, params = {}) {
    const
        at   = () => new Date().toISOString(),
        seat = resolveGuiSeat(lifecycle, params?.agentId);

    if (!seat.ok) {
        return {state: 'refused', reason: seat.code === 'unknown-agent' ? 'unknown-agent' : seat.reason, source: 'target', displayId: null, target: null, rect: null, at: at()}
    }

    const agentId = seat.agent.id;

    if (!seat.supported) {
        return {state: 'unavailable', reason: seat.reason, source: 'target', displayId: null, target: null, rect: null, at: at()}
    }

    const
        saved  = readSeatWindowRecord(seat.instanceHome),
        target = sanitizeWindowTarget(saved?.target ?? null);

    if (!target) {
        return {state: 'refused', reason: 'no-target', source: 'target', displayId: null, target: null, rect: null, at: at()}
    }

    const
        read  = lifecycle.getWindowRectReadFn(),
        place = lifecycle.getWindowRectPlaceFn();

    if (!read || !place) {
        return {state: 'unavailable', reason: 'unsupported-platform', source: 'target', displayId: target.displayId, target, rect: null, at: at()}
    }

    const record = liveRunningSeatRecord(lifecycle, agentId);

    const recordOutcome = outcome => {
        if (record && lifecycle.processes.get(agentId) === record) {
            record.windowPlacement = {
                state    : outcome.state,
                source   : 'target',
                displayId: target.displayId,
                requested: {...target.rect},
                observed : outcome.rect ? {...outcome.rect} : null,
                rect     : outcome.rect ? {...outcome.rect} : null,
                reason   : outcome.reason ?? null,
                at       : outcome.at
            }
        }
        return outcome
    };

    if (target.displayId) {
        const displayCheck = await validateTargetDisplayPresence(lifecycle, target);

        if (!displayCheck.ok) {
            return recordOutcome({
                state    : displayCheck.state,
                source   : 'target',
                reason   : displayCheck.reason,
                displayId: target.displayId,
                target,
                rect     : null,
                at       : at()
            })
        }
    }

    if (!record) {
        return {state: 'refused', source: 'target', reason: 'seat-not-running', displayId: target.displayId, target, rect: null, at: at()}
    }

    let after = null;

    try {
        after = await place(record.pid, target.rect, {
            instanceHome   : record.instanceHome,
            harnessType    : record.harnessType,
            expectedProcess: {pid: record.pid, startedAt: record.pidStartedAt}
        })
    } catch (error) {
        after = assistiveAccessRefusal(error) ?? {error}
    }

    if (after?.error) {
        return recordOutcome({
            state    : 'refused',
            source   : 'target',
            reason   : sanitizeWindowReason(after.error?.message ?? String(after.error)) ?? 'window-apply-failed',
            displayId: target.displayId,
            target,
            rect     : null,
            at       : at()
        })
    }

    if (isWindowRefusal(after)) {
        warnSeatWindowRefusal(agentId, 'apply', after);
        return recordOutcome({
            state    : 'refused',
            source   : 'target',
            reason   : after.reason,
            displayId: target.displayId,
            target,
            rect     : null,
            at       : at()
        })
    }

    let observed = isWindowRect(after) ? {x: Math.round(after.x), y: Math.round(after.y), width: Math.round(after.width), height: Math.round(after.height)} : null;

    if (!observed) {
        let probe = null;
        try { probe = await read(record.pid) } catch (error) { probe = assistiveAccessRefusal(error) }

        if (isWindowRefusal(probe)) {
            warnSeatWindowRefusal(agentId, 'apply', probe);
            return recordOutcome({
                state    : 'refused',
                source   : 'target',
                reason   : probe.reason,
                displayId: target.displayId,
                target,
                rect     : null,
                at       : at()
            })
        }

        if (isWindowRect(probe)) {
            observed = {x: Math.round(probe.x), y: Math.round(probe.y), width: Math.round(probe.width), height: Math.round(probe.height)}
        }
    }

    if (observed && sameWindowRect(observed, target.rect)) {
        return recordOutcome({
            state    : 'applied',
            source   : 'target',
            reason   : null,
            displayId: target.displayId,
            target,
            rect     : observed,
            at       : at()
        })
    }

    return recordOutcome({
        state    : 'refused',
        source   : 'target',
        reason   : observed
            ? 'the window did not take the target frame (a display missing, or the frame clamped)'
            : 'window-not-found',
        displayId: target.displayId,
        target,
        rect     : observed,
        at       : at()
    })
}
