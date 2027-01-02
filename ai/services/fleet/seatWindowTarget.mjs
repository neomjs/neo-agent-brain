import {listHarnessTypes}        from '../../../src/fleet/contract/harnessTypes.mjs';
import {deriveAgentInstanceHome} from './deriveAgentInstanceHome.mjs';
import {redactReadFailure}       from './redactReadFailure.mjs';
import {
    assistiveAccessRefusal,
    captureSeatWindow,
    desktopRectToDisplayRelative,
    formatHostWindowError,
    isWindowRect,
    isWindowRefusal,
    listHostDisplays,
    matchDisplayForRect,
    normalizeDisplayUuid,
    normalizeWindowTarget,
    projectWindowPlacement,
    readSeatWindowRecord,
    readSeatWindowRect,
    readUsableHostDisplays,
    settleSeatWindowPlacement,
    warnWindowRefusal,
    writeSeatWindowTarget
} from './seatWindowRect.mjs';

/**
 * @module ai/services/fleet/seatWindowTarget
 * @summary Orchestration for GUI seat window capture, Start restore, explicit monitor-anchored
 * target persistence, live adopt-current-rectangle, display-validated apply, and cockpit/wire
 * sanitization. Kept free of `AiConfig` imports so lifecycle, manager, and bridge callers stay
 * lean and every host effect remains hermetic in specs.
 */

const GUI_HARNESS_TYPES = new Set(listHarnessTypes().filter(entry => entry.runsAs === 'app').map(entry => entry.type));

/** @summary Strips credentials and absolute filesystem paths (including paths with spaces) via {@link redactReadFailure}. */
export function sanitizeWindowReason(value) {
    return typeof value === 'string' ? redactReadFailure(value, {stripPaths: true, maxLength: 200}) : null
}

/**
 * @summary Sanitizes a window placement record for wire and cockpit projection (`{state, reason, source, rect, at, displayUuid}`).
 * @param {Object|null} placement
 * @returns {Object|null}
 */
export function sanitizeWindowPlacement(placement) {
    if (!placement || typeof placement !== 'object' || Array.isArray(placement) || typeof placement.state !== 'string' || !placement.state.trim()) return null;
    const
        rawRect   = placement.rect ?? placement.observed,
        rect      = isWindowRect(rawRect) ? {x: Math.round(rawRect.x), y: Math.round(rawRect.y), width: Math.round(rawRect.width), height: Math.round(rawRect.height)} : null,
        uuidCheck = normalizeDisplayUuid(placement.displayUuid);

    return {
        state      : placement.state.trim(),
        reason     : sanitizeWindowReason(placement.reason),
        source     : ['target', 'last-captured'].includes(placement.source) ? placement.source : null,
        rect,
        at         : typeof placement.at === 'string' && !Number.isNaN(Date.parse(placement.at)) ? placement.at : null,
        displayUuid: uuidCheck.valid ? uuidCheck.displayUuid : null
    }
}

/**
 * @summary Sanitizes a persisted monitor-anchored window target for wire and cockpit projection (`{displayUuid, rect, setAt}` or `null`).
 * @param {Object|null} target
 * @returns {Object|null}
 */
export function sanitizeWindowTarget(target) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
    const check = normalizeWindowTarget({displayUuid: target.displayUuid, rect: target.rect, setAt: target.setAt}, {setAt: null, preserveSetAt: true});
    return check.valid ? check.target : null
}

/** @private */
const readFnOf = lifecycle => lifecycle.windowRectReadFn || (lifecycle.windowPlatform === 'darwin' ? readSeatWindowRect : null);

/** @private */
async function readHostDisplays(lifecycle) {
    if (typeof lifecycle.hostDisplaysReadFn !== 'function') return listHostDisplays({platform: lifecycle.windowPlatform});
    try {
        const host = await lifecycle.hostDisplaysReadFn();
        return host && typeof host === 'object' ? host : {supported: true, degraded: true, reason: 'Host display list could not be read.', displays: []}
    } catch (error) {
        return {supported: true, degraded: true, reason: formatHostWindowError(error, 'Host display list is unavailable.'), displays: []}
    }
}

/** @private */
function resolveGuiSeat(lifecycle, agentId, record = null) {
    if (typeof agentId !== 'string' || !agentId.trim()) return {ok: false, reason: 'agentId must be a non-empty string.'};
    const
        id       = agentId.trim(),
        registry = lifecycle.getRegistry?.(),
        agent    = registry?.getDefinition?.(id) ?? registry?.getAgent?.(id) ?? null;

    if (!agent) return {ok: false, reason: `Unknown agent '${id}'.`};
    if (!GUI_HARNESS_TYPES.has(agent.harnessType) || agent.metadata?.launch != null) {
        return {ok: true, agent, instanceHome: null, supported: false, reason: 'This seat does not have a managed desktop window.'}
    }

    const tracked = record ?? lifecycle.processes?.get(id);
    try {
        const instanceHome = tracked?.instanceHome && lifecycle.keepsWindowRect?.(tracked)
            ? tracked.instanceHome
            : deriveAgentInstanceHome({instanceRoot: lifecycle.getInstanceRoot(), agentId: agent.id, harnessType: agent.harnessType});
        return {ok: true, agent, instanceHome, supported: true}
    } catch {
        return {ok: true, agent, instanceHome: null, supported: false, reason: 'The seat instance home is unavailable.'}
    }
}

/** @private */
function liveRunningSeatRecord(lifecycle, agentId) {
    lifecycle.adoptLeasedSeats?.();
    const record = lifecycle.processes?.get(agentId) ?? null;
    if (!record) return null;
    lifecycle.refreshAdoptedSeat?.(record);
    if (record.state !== 'running' || !Number.isInteger(record.pid) || record.pid <= 0) return null;
    return record.adopted && lifecycle.probeSeat?.(record) !== 'live' ? null : record
}

/**
 * @summary Reads the persisted explicit window target (`{displayUuid, rect, setAt}` or `null`) for a seat, even while stopped.
 * @param {Object} lifecycle
 * @param {String} agentId
 * @param {Object|null} [record=null]
 * @returns {Object|null}
 */
export function readSeatWindowTargetForAgent(lifecycle, agentId, record = null) {
    try {
        const instanceHome = record?.instanceHome && lifecycle.keepsWindowRect?.(record)
            ? record.instanceHome
            : resolveGuiSeat(lifecycle, agentId, record).instanceHome;
        return instanceHome ? sanitizeWindowTarget(readSeatWindowRecord(instanceHome)?.target ?? null) : null
    } catch { return null }
}

/** @summary Projects `windowPlacement` and `windowTarget` for `FleetLifecycleService#status(id)`. */
export function projectSeatWindowFields(lifecycle, agentId, record = null) {
    return {windowPlacement: projectWindowPlacement(record), windowTarget: readSeatWindowTargetForAgent(lifecycle, agentId, record)}
}

/** @summary Delegates pre-stop window rectangle capture while preserving any explicit `target`. */
export function captureSeatWindowForRecord(lifecycle, record) {
    return captureSeatWindow({record, keepsWindow: lifecycle.keepsWindowRect(record), readFn: lifecycle.windowRectReadFn, platform: lifecycle.windowPlatform})
}

/** @summary Delegates post-start window placement through the shared {@link settleSeatWindowPlacement} path. */
export function restoreSeatWindowForRecord(lifecycle, record) {
    return settleSeatWindowPlacement({
        instanceHome     : record?.instanceHome,
        record,
        keepsWindow      : lifecycle.keepsWindowRect(record),
        readFn           : lifecycle.windowRectReadFn,
        placeFn          : lifecycle.windowRectPlaceFn,
        displaysReadFn   : () => readHostDisplays(lifecycle),
        platform         : lifecycle.windowPlatform,
        waitForWindow    : true,
        allowLastCaptured: true,
        timeoutMs        : lifecycle.windowRestoreTimeoutMs,
        pollMs           : lifecycle.windowRestorePollMs,
        isRunning        : () => lifecycle.isTrackedRunningRecord(record),
        action           : 'restore'
    })
}

/**
 * @summary Builds the sanitized per-seat window state snapshot (`{agentId, supported, displays, target, lastCaptured, windowPlacement}`).
 * @param {Object} lifecycle
 * @param {Object} [params={}]
 * @returns {Promise<Object>}
 */
export async function getSeatWindowStateForFleet(lifecycle, params = {}) {
    const seat = resolveGuiSeat(lifecycle, params?.agentId);
    if (!seat.ok) return {status: 'rejected', reason: seat.reason};

    const agentId = seat.agent.id;
    if (!seat.supported) {
        return {agentId, supported: false, reason: seat.reason, displays: [], target: null, lastCaptured: null, windowPlacement: null}
    }

    const
        host   = await readHostDisplays(lifecycle),
        saved  = readSeatWindowRecord(seat.instanceHome),
        status = lifecycle.status(agentId);

    return {
        agentId,
        supported      : Boolean(host?.supported),
        ...(host?.degraded ? {degraded: true} : {}),
        ...(host?.reason   ? {reason: sanitizeWindowReason(host.reason) ?? host.reason} : {}),
        displays       : Array.isArray(host?.displays) ? host.displays : [],
        target         : sanitizeWindowTarget(saved?.target ?? null),
        lastCaptured   : saved?.rect ? {rect: {...saved.rect}, capturedAt: saved.capturedAt ?? null} : null,
        windowPlacement: sanitizeWindowPlacement(status?.windowPlacement ?? null)
    }
}

/**
 * @summary Sets (`{displayUuid, rect}`) or clears (`target: null`) a GUI seat's explicit window target and returns updated state.
 * @param {Object} lifecycle
 * @param {Object} [params={}]
 * @returns {Promise<Object>}
 */
export async function setSeatWindowTargetForFleet(lifecycle, params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params) || !Object.hasOwn(params, 'target')) {
        return {status: 'rejected', reason: 'setSeatWindowTarget requires {agentId, target}.'}
    }

    const seat = resolveGuiSeat(lifecycle, params.agentId);
    if (!seat.ok || !seat.supported) return {status: 'rejected', reason: seat.reason};

    const written = writeSeatWindowTarget({instanceHome: seat.instanceHome, agentId: seat.agent.id, harnessType: seat.agent.harnessType, target: params.target});
    if (written.error) return {status: 'rejected', reason: sanitizeWindowReason(written.error) ?? 'Could not save the window target.'};

    return {status: 'accepted', ...(await getSeatWindowStateForFleet(lifecycle, {agentId: seat.agent.id}))}
}

/**
 * @summary Adopts the running seat's current native window bounds into monitor-relative coordinates on its matched display UUID.
 * Refuses cleanly without modifying any existing saved target if the window or host displays cannot be read or matched.
 * @param {Object} lifecycle
 * @param {Object} [params={}]
 * @returns {Promise<Object>}
 */
export async function adoptSeatWindowTargetForFleet(lifecycle, params = {}) {
    const seat = resolveGuiSeat(lifecycle, params?.agentId);
    if (!seat.ok) return {status: 'rejected', reason: seat.reason};

    const agentId = seat.agent.id;
    if (!seat.supported) return {status: 'unavailable', reason: seat.reason, agentId, target: null};

    const
        existingTarget = sanitizeWindowTarget(readSeatWindowRecord(seat.instanceHome)?.target ?? null),
        read           = readFnOf(lifecycle);
    if (!read) return {status: 'unavailable', reason: `Window placement is not supported on ${lifecycle.windowPlatform}.`, agentId, target: existingTarget};

    const record = liveRunningSeatRecord(lifecycle, agentId);
    if (!record) return {status: 'refused', reason: 'The seat is not running.', agentId, target: existingTarget};

    let observed = null;
    try { observed = await read(record.pid) } catch (error) { observed = assistiveAccessRefusal(error) ?? {error} }

    if (observed?.error) return {status: 'refused', reason: formatHostWindowError(observed.error, 'Could not read the seat window.'), agentId, target: existingTarget};
    if (isWindowRefusal(observed)) { warnWindowRefusal({seatId: agentId, action: 'adopt', refusal: observed}); return {status: 'refused', reason: observed.reason, agentId, target: existingTarget} }
    if (!isWindowRect(observed)) return {status: 'refused', reason: 'No visible window was found for this seat.', agentId, target: existingTarget};

    const host = await readUsableHostDisplays({displaysReadFn: () => readHostDisplays(lifecycle), platform: lifecycle.windowPlatform});
    if (!host.ok) return {status: host.state, reason: host.reason, agentId, target: existingTarget};

    const
        matched      = matchDisplayForRect(observed, host.displays),
        uuidCheck    = normalizeDisplayUuid(matched?.displayUuid),
        relativeRect = matched ? desktopRectToDisplayRelative(observed, matched) : null;
    if (!matched || !uuidCheck.valid || !relativeRect) {
        return {status: 'refused', reason: 'Could not match the window to a connected display.', agentId, target: existingTarget}
    }

    const written = writeSeatWindowTarget({instanceHome: seat.instanceHome, agentId, harnessType: seat.agent.harnessType, target: {displayUuid: uuidCheck.displayUuid, rect: relativeRect}});
    if (written.error) return {status: 'rejected', reason: sanitizeWindowReason(written.error) ?? 'Could not save the window target.', agentId, target: existingTarget};

    return {status: 'adopted', ...(await getSeatWindowStateForFleet(lifecycle, {agentId}))}
}

/**
 * @summary Applies the seat's persisted monitor-anchored `target` immediately via {@link settleSeatWindowPlacement}.
 * @param {Object} lifecycle
 * @param {Object} [params={}]
 * @returns {Promise<Object>}
 */
export async function applySeatWindowTargetForFleet(lifecycle, params = {}) {
    const
        nowIso = () => new Date().toISOString(),
        seat   = resolveGuiSeat(lifecycle, params?.agentId);
    if (!seat.ok)        return {state: 'refused',     reason: seat.reason, source: 'target', displayUuid: null, target: null, rect: null, at: nowIso()};
    if (!seat.supported) return {state: 'unavailable', reason: seat.reason, source: 'target', displayUuid: null, target: null, rect: null, at: nowIso()};

    const
        agentId = seat.agent.id,
        target  = sanitizeWindowTarget(readSeatWindowRecord(seat.instanceHome)?.target ?? null),
        record  = liveRunningSeatRecord(lifecycle, agentId),
        outcome = await settleSeatWindowPlacement({
            instanceHome     : seat.instanceHome,
            record,
            keepsWindow      : true,
            readFn           : lifecycle.windowRectReadFn,
            placeFn          : lifecycle.windowRectPlaceFn,
            displaysReadFn   : () => readHostDisplays(lifecycle),
            platform         : lifecycle.windowPlatform,
            waitForWindow    : false,
            allowLastCaptured: false,
            isRunning        : () => Boolean(record) && lifecycle.isTrackedRunningRecord(record),
            action           : 'apply'
        });

    return {
        state      : outcome.state,
        source     : 'target',
        reason     : outcome.reason ?? null,
        displayUuid: target?.displayUuid ?? outcome.displayUuid ?? null,
        target,
        rect       : outcome.rect ? {...outcome.rect} : null,
        at         : outcome.at ?? nowIso()
    }
}
