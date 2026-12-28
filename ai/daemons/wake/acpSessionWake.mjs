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
        hostClean = parsedUrl ? String(parsedUrl.hostname || '').toLowerCase().replace(/^\[|\]$/g, '') : '',
        seatId    = acpConfig.seatId ?? metadata?.seatId,
        sessionId = acpConfig.sessionId !== undefined ? acpConfig.sessionId : metadata?.sessionId;

    return [
        [!isNonEmptyString(seatId), 'acp-session requires a non-empty seatId'],
        [!parsedUrl || parsedUrl.protocol !== 'http:' || !loopbackHosts.has(hostClean), 'acp-session requires a loopback http hostUrl'],
        [sessionId !== undefined && sessionId !== null && !isNonEmptyString(sessionId), 'acp-session sessionId must be a non-empty string when provided']
    ];
}

const
    IN_FLIGHT_RETRY_SCHEDULE_MS  = Object.freeze([250, 500, 1000, 2000, 5000]),
    LOGIN_WAIT_RETRY_SCHEDULE_MS = Object.freeze([1000, 2000, 4000, 60000]),
    BUSY_WAIT_RETRY_SCHEDULE_MS  = Object.freeze([1000, 2000, 4000, 8000, 15000]);

/**
 * @summary Computes the bounded exponential retry delay in milliseconds for a deferred `acp-session`
 * wake record, keeping active in-flight confirmations responsive while letting overnight login waits
 * settle to the 60 s cadence.
 * @param {Number} deferCount
 * @param {Number} baseDelayMs
 * @param {String} [outcomeReason='']
 * @returns {Number}
 */
export function acpSessionRetryDelayMs(deferCount, baseDelayMs, outcomeReason = '') {
    const
        idx         = Math.max(0, (Number.isInteger(deferCount) ? deferCount : 1) - 1),
        reason      = String(outcomeReason || ''),
        hasFastBase = Number.isFinite(baseDelayMs) && baseDelayMs > 0 && baseDelayMs < 1000;

    if (reason.endsWith(':in-flight')) {
        const scheduled = IN_FLIGHT_RETRY_SCHEDULE_MS[Math.min(idx, IN_FLIGHT_RETRY_SCHEDULE_MS.length - 1)];

        return hasFastBase && idx === 0 ? Math.min(scheduled, baseDelayMs) : scheduled;
    }

    if (reason.endsWith(':seat-login')) {
        const scheduled = LOGIN_WAIT_RETRY_SCHEDULE_MS[Math.min(idx, LOGIN_WAIT_RETRY_SCHEDULE_MS.length - 1)];

        return hasFastBase && idx === 0 ? Math.min(scheduled, baseDelayMs) : scheduled;
    }

    const scheduled = BUSY_WAIT_RETRY_SCHEDULE_MS[Math.min(idx, BUSY_WAIT_RETRY_SCHEDULE_MS.length - 1)];

    return hasFastBase && idx === 0 ? Math.min(scheduled, baseDelayMs) : scheduled;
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
        sourceEventIds = Array.isArray(record?.sourceEventIds) && record.sourceEventIds.length > 0
            ? record.sourceEventIds
            : (Array.isArray(record?.envelope?.payload?.sourceEventIds) ? record.envelope.payload.sourceEventIds : []),
        payload        = {
            agentIdentity : record?.route?.agentIdentity ?? record?.envelope?.agentIdentity ?? null,
            deliveryId,
            digest,
            ...(record?.envelope?.payload ? {
                envelope: {
                    agentIdentity: record.envelope.agentIdentity ?? null,
                    emittedAt    : record.envelope.emittedAt ?? null,
                    payload      : record.envelope.payload
                }
            } : {}),
            eventId,
            seatId   : seatId.trim(),
            sessionId: isNonEmptyString(sessionId) ? sessionId.trim() : null,
            sourceEventIds,
            subscriptionId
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

/**
 * @summary Notifies the Fleet host service with a signed settle request so any already-settled
 * wake digests are immediately removed from the live seat's pending queue before its next idle turn.
 * Best-effort: returns `{ok: false}` without throwing if the host is unreachable.
 * @param {Object}   options
 * @param {String[]} options.deliveryIds Receiver record keys that transitioned from `pending` to `skipped`.
 * @param {Function} [options.fetchImpl=globalThis.fetch]
 * @param {Object}   options.route Active manifest route for the subscription.
 * @param {String}   options.subscriptionId
 * @returns {Promise<{cleared?: Number, ok: Boolean}>}
 */
export async function sendAcpSessionSettle({deliveryIds, fetchImpl = globalThis.fetch, route, subscriptionId}) {
    if (!Array.isArray(deliveryIds) || deliveryIds.length === 0 || !route?.signingKey) {
        return {ok: false};
    }

    const
        acpConfig = route?.adapterConfig?.acpSession && typeof route.adapterConfig.acpSession === 'object' ? route.adapterConfig.acpSession : {},
        meta      = route?.harnessTargetMetadata || {},
        hostUrl   = acpConfig.hostUrl ?? meta.hostUrl,
        seatId    = acpConfig.seatId ?? meta.seatId;

    if (!isNonEmptyString(hostUrl) || !isNonEmptyString(seatId)) {
        return {ok: false};
    }

    let url;

    try {
        url = new URL(hostUrl);
    } catch {
        return {ok: false};
    }

    if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) {
        return {ok: false};
    }

    const
        eventId = `settle:${deliveryIds[0]}`,
        payload = {
            action       : 'settle',
            agentIdentity: route.agentIdentity ?? null,
            deliveryIds,
            eventId,
            seatId       : seatId.trim(),
            subscriptionId
        },
        rawBody   = Buffer.from(JSON.stringify(payload), 'utf8'),
        signature = signWakePayload(rawBody, route.signingKey);

    try {
        const response = await fetchImpl(url.href, {
            method : 'POST',
            headers: {
                'content-type'              : 'application/json',
                'x-neo-wake-delivery-id'    : deliveryIds[0],
                'x-neo-wake-event-id'       : eventId,
                'x-neo-wake-schema-version' : '1.0',
                'x-neo-wake-signature'      : signature,
                'x-neo-wake-subscription-id': subscriptionId
            },
            body    : rawBody,
            redirect: 'error',
            signal  : AbortSignal.timeout(2000)
        });

        if (!response?.ok) return {ok: false};

        const body = await response.json().catch(() => null);

        return {cleared: body?.cleared ?? 0, ok: true};
    } catch {
        return {ok: false};
    }
}

/**
 * @summary Creates the per-subscription backoff, targeted retry timer, and zero-disk-write probe
 * controller for deferred `acp-session` wake records inside the host wake receiver.
 * @param {Object}   options
 * @param {Function} options.buildDeliveredPatch
 * @param {Function} options.clock
 * @param {Function} options.dispatch
 * @param {Function} options.finishRecord
 * @param {Object}   options.logger
 * @param {Function} options.nowIso
 * @param {Function} options.onDrainDue
 * @param {Function} options.parkPending
 * @param {Number}   options.rotationRetryMs
 * @param {String}   options.stateDir
 * @param {Object}   options.stepBoundsMs
 * @param {Function} options.toPublicRoute
 * @param {Function} options.track
 * @param {Object}   options.watched
 * @returns {Object}
 */
export function createAcpWakeScheduler({
    buildDeliveredPatch,
    clock,
    dispatch,
    finishRecord,
    logger,
    nowIso,
    onDrainDue,
    parkPending,
    rotationRetryMs,
    stateDir,
    stepBoundsMs,
    toPublicRoute,
    track,
    watched
}) {
    const
        backoffBySub = new Map(),
        queuedKeys   = new Set();

    let retryTimer = null,
        retryDueAt = 0;

    const scheduleNextRetry = () => {
        let earliest = Infinity;

        for (const entry of backoffBySub.values()) {
            if (entry.nextAttemptAt < earliest) earliest = entry.nextAttemptAt;
        }

        if (!Number.isFinite(earliest)) {
            clearTimeout(retryTimer);
            retryTimer = null;
            retryDueAt = 0;
            return;
        }

        if (retryTimer && retryDueAt <= earliest) return;
        clearTimeout(retryTimer);
        retryDueAt = earliest;
        retryTimer = setTimeout(() => {
            retryTimer = null;
            retryDueAt = 0;
            const
                now = clock(),
                due = new Set();

            for (const [subId, entry] of backoffBySub.entries()) {
                if (entry.nextAttemptAt <= now) due.add(subId);
            }

            if (due.size > 0) {
                onDrainDue(due);
            } else {
                scheduleNextRetry();
            }
        }, Math.max(10, earliest - clock()));
        retryTimer.unref?.();
    };

    const recordInitialDefer = (record, reason, inFlightSubs) => {
        queuedKeys.add(record.recordKey);
        const existing = backoffBySub.get(record.subscriptionId);

        if (reason === 'acp-session:in-flight') {
            inFlightSubs.add(record.subscriptionId);
            backoffBySub.set(record.subscriptionId, {
                attempt      : 1,
                nextAttemptAt: clock() + acpSessionRetryDelayMs(1, rotationRetryMs, reason),
                reason
            });
        } else if (!existing || (!inFlightSubs.has(record.subscriptionId) && existing.reason !== reason)) {
            backoffBySub.set(record.subscriptionId, {
                attempt      : 1,
                nextAttemptAt: clock() + acpSessionRetryDelayMs(1, rotationRetryMs, reason),
                reason
            });
        }

        scheduleNextRetry();
    };

    const probeQueuedRecord = async ({current, deferredSubs, inFlightSubs, record}) => {
        const
            backoff = backoffBySub.get(record.subscriptionId),
            nowMs   = clock();

        if ((backoff && nowMs < backoff.nextAttemptAt) || deferredSubs.has(record.subscriptionId)) {
            return;
        }

        const probeRecord = current ? {...record, route: toPublicRoute(current)} : record;
        let   probeResult;

        try {
            probeResult = await track('dispatch', dispatch(probeRecord, {
                log     : logger,
                stateDir,
                ...(current?.signingKey ? {signPayload: rawBody => signWakePayload(rawBody, current.signingKey)} : {})
            }), (probeRecord.route?.adapterConfig?.attemptTimeoutMs || 0) + stepBoundsMs.dispatch, record.subscriptionId);
        } catch (error) {
            probeResult = {outcome: 'failed', outcomeReason: error?.code || error?.name || 'adapter-error'};
        }

        const
            probeOutcome = typeof probeResult === 'string' ? probeResult : probeResult?.outcome,
            probeReason  = probeResult?.outcomeReason ? String(probeResult.outcomeReason) : undefined;

        if (probeOutcome === 'deferred') {
            const
                reason      = probeReason || 'acp-session:deferred',
                sameReason  = backoff?.reason === reason,
                nextAttempt = sameReason ? (backoff.attempt + 1) : 1,
                delayMs     = acpSessionRetryDelayMs(nextAttempt, rotationRetryMs, reason);

            if (reason === 'acp-session:in-flight') {
                inFlightSubs.add(record.subscriptionId);
                backoffBySub.set(record.subscriptionId, {attempt: nextAttempt, nextAttemptAt: clock() + delayMs, reason});
            } else {
                if (!inFlightSubs.has(record.subscriptionId)) {
                    backoffBySub.set(record.subscriptionId, {attempt: nextAttempt, nextAttemptAt: clock() + delayMs, reason});
                }
                deferredSubs.add(record.subscriptionId);
            }

            if (!sameReason && reason !== record.deferReason) {
                await parkPending(record.recordKey, 'pending', reason, {
                    deferCount: (record.deferCount || 0) + 1,
                    deferredAt: new Date().toISOString()
                });
            }

            scheduleNextRetry();
            return;
        }

        queuedKeys.delete(record.recordKey);
        backoffBySub.delete(record.subscriptionId);

        const
            valid        = ['delivered', 'skipped', 'failed', 'unknown'].includes(probeOutcome),
            normalized   = valid ? probeOutcome : 'failed',
            reason       = valid ? probeReason : `invalid-adapter-outcome:${String(probeOutcome)}`,
            transitioned = await watched.transition(record.recordKey, 'pending', 'dispatching', {
                dispatchStartedAt: new Date().toISOString()
            });

        if (transitioned) {
            const finishedAt = nowIso();
            await finishRecord(record.recordKey, 'dispatching', normalized, {
                ...(reason ? {outcomeReason: reason} : {}),
                ...(normalized === 'delivered' ? buildDeliveredPatch(transitioned, finishedAt, false, null) : {})
            }, finishedAt);
        }
    };

    const pruneCompleted = rawList => {
        if (backoffBySub.size === 0) return;

        const livePendingSubs = new Set(rawList.map(item => item.subscriptionId));

        for (const subId of [...backoffBySub.keys()]) {
            if (!livePendingSubs.has(subId)) backoffBySub.delete(subId);
        }

        scheduleNextRetry();
    };

    const createDrainRunner = (runDrainPass, withStateMutex) => {
        let runningDrain    = null,
            queuedDrain     = null,
            queuedDrainSubs = null;

        const drain = (options = {}) => {
            const subs = options?.onlySubscriptionIds instanceof Set ? options.onlySubscriptionIds : null;

            if (!runningDrain) {
                const current = withStateMutex(() => runDrainPass({onlySubscriptionIds: subs}))
                    .catch(error => {
                        logger.error?.(`[Wake Receiver] drain failed: ${error.message}`);
                    })
                    .finally(() => {
                        runningDrain = null;
                    });
                runningDrain = current;
                return current;
            }

            if (!queuedDrain) {
                queuedDrainSubs = subs ? new Set(subs) : null;
                queuedDrain     = runningDrain.then(() => {
                    const nextSubs = queuedDrainSubs;
                    queuedDrain     = null;
                    queuedDrainSubs = null;
                    return drain(nextSubs ? {onlySubscriptionIds: nextSubs} : {});
                });
            } else if (subs === null || queuedDrainSubs === null) {
                queuedDrainSubs = null;
            } else {
                for (const subId of subs) queuedDrainSubs.add(subId);
            }

            return queuedDrain;
        };

        return drain;
    };

    const onSettled = async (skippedKeys, route, subscriptionId) => {
        for (const key of skippedKeys) queuedKeys.delete(key);

        if (skippedKeys.length > 0 && route?.harnessTargetMetadata?.adapter === ACP_SESSION_ADAPTER) {
            await sendAcpSessionSettle({deliveryIds: skippedKeys, route, subscriptionId});
        }
    };

    return {
        createDrainRunner,
        deleteQueuedKey: key => queuedKeys.delete(key),
        dispose        : () => { clearTimeout(retryTimer); backoffBySub.clear(); queuedKeys.clear(); },
        isQueued       : key => queuedKeys.has(key),
        onSettled,
        probeQueuedRecord,
        pruneCompleted,
        recordInitialDefer
    };
}
