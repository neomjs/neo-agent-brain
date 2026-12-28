/**
 * @module ai/daemons/wake/acpSessionWake
 * @summary Graphless `acp-session` wake transport, route validation, and HMAC payload signing for
 * delivering Shape-B digests from the host wake receiver to live ACP seats on the Fleet host service.
 */
import crypto from 'node:crypto';

export const ACP_SESSION_ADAPTER = 'acp-session';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * @summary Returns whether a value is a non-empty string.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

/**
 * @summary Returns true when a URL hostname resolves to a local loopback literal.
 * @param {String} hostname
 * @returns {Boolean}
 * @private
 */
function isLoopbackHost(hostname) {
    return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase().replace(/^\[|\]$/g, ''));
}

/**
 * @summary Computes the hexadecimal HMAC-SHA256 Shape-B signature over exact raw body bytes.
 * @param {Buffer|String} rawBody
 * @param {String}        signingKey
 * @returns {String}
 */
export function signWakePayload(rawBody, signingKey) {
    if ((!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') || typeof signingKey !== 'string' || signingKey.length === 0) {
        throw new Error('signWakePayload requires a body and non-empty signingKey');
    }

    return crypto.createHmac('sha256', signingKey).update(rawBody).digest('hex');
}

/**
 * @summary Compares an exact-body HMAC against the hexadecimal Shape-B signature header.
 * @param {Buffer} rawBody
 * @param {String} signingKey
 * @param {String} signature
 * @returns {Boolean}
 */
export function verifyWakeSignature(rawBody, signingKey, signature) {
    if (!Buffer.isBuffer(rawBody) || typeof signingKey !== 'string' || !/^[a-f0-9]{64}$/i.test(signature || '')) {
        return false;
    }

    const expected = crypto.createHmac('sha256', signingKey).update(rawBody).digest();
    const received = Buffer.from(signature, 'hex');

    return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

/**
 * @summary Produces manifest-loader validation assertions for an `acp-session` route.
 * @param {Object}      route
 * @param {Object}      metadata
 * @param {Set<String>} [loopbackHosts=LOOPBACK_HOSTS]
 * @returns {Array<[Boolean, String]>}
 */
export function acpSessionRouteAssertions(route, metadata, loopbackHosts = LOOPBACK_HOSTS) {
    const
        acpConfig = route?.adapterConfig?.acpSession || {},
        hostUrl   = acpConfig.hostUrl ?? metadata?.hostUrl,
        parsedUrl = isNonEmptyString(hostUrl) ? URL.parse(hostUrl) : null,
        seatId    = acpConfig.seatId ?? metadata?.seatId,
        sessionId = acpConfig.sessionId !== undefined ? acpConfig.sessionId : metadata?.sessionId;

    return [
        [!isNonEmptyString(seatId), 'acp-session requires a non-empty seatId'],
        [!parsedUrl || parsedUrl.protocol !== 'http:' || !loopbackHosts.has(parsedUrl.hostname), 'acp-session requires a loopback http hostUrl'],
        [sessionId !== undefined && sessionId !== null && !isNonEmptyString(sessionId), 'acp-session sessionId must be a non-empty string when provided']
    ];
}

/**
 * @summary Computes the bounded retry delay in milliseconds for a deferred `acp-session` wake record.
 * @param {Number} deferCount
 * @param {Number} baseDelayMs
 * @returns {Number}
 */
export function acpSessionRetryDelayMs(deferCount, baseDelayMs) {
    return Math.min(baseDelayMs * Math.min(deferCount, 5), 5000);
}

/**
 * @summary Hands a formatted wake digest, seat, and session over loopback to the Fleet host service
 * with the receiver's exact-body HMAC-SHA256 signature.
 *
 * Maps host outcomes directly into the receiver's durable vocabulary: `200 delivered` resolves as
 * `'delivered'` (only after the agent accepted the prompt); `202`/`503` deferred outcomes and
 * transient transport or timeout faults return `{outcome: 'deferred', outcomeReason}` so the
 * receiver retains the waiting digest in `pending` across long turns, login waits, timeouts, and
 * host-service restarts; `401` and `409` refusals return `{outcome: 'failed', outcomeReason}` with
 * the host's explicit reason recorded on the receiver state.
 * @param {Object}      options
 * @param {Object}      options.adapterConfig
 * @param {String}      options.digest
 * @param {Object}      options.effects
 * @param {Object}      options.meta
 * @param {Object}      options.record
 * @param {AbortSignal} options.signal
 * @param {Function}    options.skipped
 * @returns {Promise<'delivered'|{outcome: 'deferred'|'failed'|'skipped', outcomeReason: String}>}
 */
export async function deliverAcpSession({adapterConfig, digest, effects, meta, record, signal, skipped}) {
    const
        acpConfig = adapterConfig?.acpSession && typeof adapterConfig.acpSession === 'object' ? adapterConfig.acpSession : {},
        hostUrl   = acpConfig.hostUrl ?? meta.hostUrl,
        seatId    = acpConfig.seatId ?? meta.seatId,
        sessionId = acpConfig.sessionId !== undefined ? acpConfig.sessionId : (meta.sessionId ?? null);

    if (!isNonEmptyString(hostUrl)) {
        return skipped('acp-session-host-url-missing');
    }

    let url;

    try {
        url = new URL(hostUrl);
    } catch {
        return {outcome: 'failed', outcomeReason: 'acp-session:invalid-host-url'};
    }

    if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) {
        return {outcome: 'failed', outcomeReason: 'acp-session:non-loopback-host-url'};
    }

    if (!isNonEmptyString(seatId)) {
        return skipped('acp-session-seat-id-missing');
    }

    const
        subscriptionId = record?.subscriptionId || record?.envelope?.subscriptionId || '',
        deliveryId     = record?.recordKey || record?.envelope?.eventId || '',
        eventId        = record?.envelope?.eventId || deliveryId,
        payload        = {
            agentIdentity    : record?.route?.agentIdentity ?? record?.envelope?.agentIdentity ?? null,
            deliveryId,
            digest,
            eventId,
            seatId           : seatId.trim(),
            sessionId        : isNonEmptyString(sessionId) ? sessionId.trim() : null,
            subscriptionId,
            waitForAcceptance: acpConfig.waitForAcceptance === true,
            ...(Number.isFinite(acpConfig.waitMs) && acpConfig.waitMs >= 0 ? {waitMs: acpConfig.waitMs} : {})
        },
        rawBody = Buffer.from(JSON.stringify(payload), 'utf8');

    let signature = '';

    if (typeof effects.signPayload === 'function') {
        signature = String(effects.signPayload(rawBody) || '');
    } else if (typeof effects.signingKey === 'string' && effects.signingKey.length > 0) {
        signature = signWakePayload(rawBody, effects.signingKey);
    }

    if (!signature) {
        return {outcome: 'failed', outcomeReason: 'acp-session:missing-signing-key'};
    }

    let response;

    try {
        response = await effects.fetch(url.href, {
            method : 'POST',
            headers: {
                'content-type'              : 'application/json',
                'x-neo-wake-delivery-id'    : deliveryId,
                'x-neo-wake-event-id'       : eventId,
                'x-neo-wake-schema-version' : '1.0',
                'x-neo-wake-signature'      : signature,
                'x-neo-wake-subscription-id': subscriptionId
            },
            body    : rawBody,
            redirect: 'error',
            signal
        });
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
            return {outcome: 'deferred', outcomeReason: 'acp-session:attempt-timeout'};
        }

        return {outcome: 'deferred', outcomeReason: 'acp-session:host-unavailable'};
    }

    let body = null;

    try {
        body = await response.json();
    } catch {
        body = null;
    }

    if (response.status === 200 && body?.status === 'delivered') {
        return 'delivered';
    }

    if (response.status === 202 || response.status === 503 || body?.status === 'deferred') {
        return {outcome: 'deferred', outcomeReason: `acp-session:${body?.reason || `http-${response.status}`}`};
    }

    if (response.status === 401) {
        return {outcome: 'failed', outcomeReason: `acp-session:${body?.error || 'invalid-signature'}`};
    }

    if (response.status === 409) {
        return {outcome: 'failed', outcomeReason: `acp-session:${body?.reason || 'refused'}`};
    }

    return {outcome: 'failed', outcomeReason: `acp-session:${body?.reason || body?.error || `http-${response.status}`}`};
}
