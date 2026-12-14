/**
 * @module ai/services/fleet/seatSleepControl
 * @summary Write-side Fleet adapter for operator seat-sleep controls (`setSeatSleep`): validates
 * whitelisted request fields, invokes the plane or host `set_seat_sleep` writer, and maps
 * closed-set `SeatSleepService` domain refusals into fixed operator-facing rejection envelopes
 * without leaking raw remote errors across the Fleet wire.
 */

/**
 * @summary Validates whitelisted `setSeatSleep` params, invokes the injected writer, and maps
 * closed-set `SeatSleepService` domain refusals into fixed operator-facing rejection envelopes
 * without leaking raw remote errors across the Fleet wire.
 * @param {Function} writer Bound `set_seat_sleep` writer.
 * @param {Object} [params={}] Seat sleep control parameters.
 * @param {'sleep'|'wake'} [params.action] Requested transition (`'sleep'` to hold wakes, `'wake'` to resume).
 * @param {String} [params.targetIdentity] Target seat identity (`@<login>`).
 * @param {String} [params.wakeAt] UTC ISO timestamp or `'operator'` (`sleep` only).
 * @param {Boolean} [params.wakeEarly] Whether high-priority 1:1 DMs wake early (`sleep` only).
 * @param {String|null} [params.reason] Optional short sleep reason (`sleep` only).
 * @returns {Promise<Object>}
 */
export async function invokeSeatSleep(writer, {action, targetIdentity, wakeAt, wakeEarly, reason} = {}) {
    if (action !== 'sleep' && action !== 'wake') {
        return {status: 'rejected', reason: "action must be 'sleep' or 'wake'"}
    }

    const target = typeof targetIdentity === 'string' ? targetIdentity.trim() : ''

    if (!target) {
        return {status: 'rejected', reason: 'targetIdentity is required'}
    }

    const payload = {action, targetIdentity: target}

    if (action === 'sleep') {
        const normalizedWakeAt = typeof wakeAt === 'string' ? wakeAt.trim() : ''

        if (!normalizedWakeAt) {
            return {status: 'rejected', reason: "wakeAt is required when action is 'sleep'"}
        }

        payload.wakeAt = normalizedWakeAt

        if (wakeEarly !== undefined) {
            if (typeof wakeEarly !== 'boolean') {
                return {status: 'rejected', reason: 'wakeEarly must be a boolean'}
            }

            payload.wakeEarly = wakeEarly
        }

        if (reason !== undefined && reason !== null) {
            if (typeof reason !== 'string') {
                return {status: 'rejected', reason: 'reason must be a string'}
            }

            payload.reason = reason
        }
    } else if (wakeAt !== undefined || wakeEarly !== undefined || reason !== undefined) {
        return {status: 'rejected', reason: "wakeAt, wakeEarly, and reason apply to action 'sleep' only"}
    }

    try {
        return await writer(payload)
    } catch (error) {
        const text = String(error?.message ?? error ?? '')

        if (/no active push or pull wake route/i.test(text)) {
            return {status: 'rejected', code: 'no-wake-route', reason: 'this seat has no active wake route; choose Until I wake it instead'}
        }

        if (/wakeEarly needs a timed wakeAt/i.test(text)) {
            return {status: 'rejected', code: 'invalid-wake-early', reason: 'early wakes apply only to a timed sleep window'}
        }

        if (/Invalid wakeAt\b/i.test(text)) {
            return {status: 'rejected', code: 'invalid-wake-time', reason: 'wake time must be a valid future time or operator'}
        }

        if (/exceeds maximum length/i.test(text)) {
            return {status: 'rejected', code: 'invalid-reason', reason: 'reason exceeds maximum length'}
        }

        throw error
    }
}
