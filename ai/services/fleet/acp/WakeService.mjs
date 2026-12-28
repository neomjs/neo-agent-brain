import fs                                              from 'node:fs/promises';
import Base                                            from 'neo.mjs/src/core/Base.mjs';
import {loadWakeReceiverManifest, verifyWakeSignature} from '../../../daemons/wake/receiver.mjs';

const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

/**
 * @summary Checks whether `value` is a non-empty string.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0
}

/**
 * @summary Reads one single-valued HTTP request header.
 * @param {Object} req
 * @param {String} name
 * @returns {String}
 * @private
 */
function getHeader(req, name) {
    const value = req.headers?.[name];

    return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

/**
 * @summary Reads the exact raw request body bytes up to `maxBodyBytes` for HMAC verification.
 * @param {Object} req
 * @param {Number} maxBodyBytes
 * @returns {Promise<Buffer>}
 * @private
 */
function readRawBody(req, maxBodyBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let   total  = 0;

        req.on('data', chunk => {
            total += chunk.length;

            if (total > maxBodyBytes) {
                const error = new Error('body too large');

                error.code = 'body-too-large';
                reject(error);
                req.destroy();
                return
            }

            chunks.push(chunk)
        });

        req.on('end',   () => resolve(Buffer.concat(chunks)));
        req.on('error', reject)
    })
}

/**
 * @summary Writes a compact JSON response when the response stream is still writable.
 * @param {Object} res
 * @param {Number} statusCode
 * @param {Object} payload
 * @private
 */
function writeJson(res, statusCode, payload) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;

    const body = JSON.stringify(payload);

    res.writeHead(statusCode, {
        'content-length': Buffer.byteLength(body),
        'content-type'  : 'application/json'
    });
    res.end(body)
}

/**
 * @summary Builds a manifest-backed route resolver for the Fleet host process (`devFleetServer.mjs`),
 * reading the receiver manifest lazily and caching by `(mtimeMs, size, ino)` so manifest reloads take
 * effect without restarting the Fleet host service.
 * @param {Object}   options
 * @param {String}   options.manifestPath Absolute path to the 0600 wake receiver manifest.
 * @param {Object}   [options.fsModule=fs] Injectable filesystem seam.
 * @param {Object}   [options.logger=console]
 * @returns {Function} `async (subscriptionId) => {agentIdentity, seatId, signingKey}|null`
 */
export function createManifestAcpRouteResolver({manifestPath, fsModule=fs, logger=console}={}) {
    let cachedRevision = null,
        cachedRoutes   = {};

    return async function resolveManifestRoute(subscriptionId) {
        if (!isNonEmptyString(manifestPath) || !isNonEmptyString(subscriptionId)) return null;

        try {
            const
                stat     = await fsModule.stat(manifestPath),
                revision = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;

            if (revision !== cachedRevision) {
                const manifest = await loadWakeReceiverManifest(manifestPath, {fsModule, logger});

                cachedRoutes   = manifest?.routes ?? {};
                cachedRevision = revision
            }

            const route = cachedRoutes[subscriptionId];

            if (!route || route.harnessTargetMetadata?.adapter !== 'acp-session') return null;

            return {
                agentIdentity: route.agentIdentity,
                seatId       : route.adapterConfig?.acpSession?.seatId ?? route.harnessTargetMetadata?.seatId ?? null,
                signingKey   : route.signingKey
            }
        } catch {
            return null
        }
    }
}

/**
 * @summary Host-side signed wake router for live ACP seats.
 *
 * Bridges the graphless wake receiver (`ai/daemons/wake/localWakeAdapters.mjs`, adapter `acp-session`)
 * to live in-process {@link Neo.ai.services.fleet.acp.Seat} instances held by the Fleet host service.
 *
 * Security and durability invariants:
 * - **Admission is the HMAC signature exclusively (AC-4):** every request is verified over exact raw
 *   body bytes with constant-time {@link verifyWakeSignature} before looking up any seat or disclosing
 *   any seat name, state, or subscription existence. Missing, unknown, or invalid signatures always
 *   answer `401 {error: 'invalid-signature'}`.
 * - **Memory-only queue:** the coalescing wake queue lives on each `Seat` instance and
 *   ends with the seat; no second disk queue exists on the host service.
 * - **Accept-before-ACK:** the endpoint answers `200 delivered` only once the agent
 *   has accepted `session/prompt`. When a seat is busy, at login, starting, or the host service is
 *   restarting, the endpoint answers `202` / `503` `deferred` so the wake receiver retains every
 *   unaccepted digest durably in `WakeReceiverState` across host restarts.
 *
 * Events:
 * - `wakeOutcome`: `{deliveryId, duplicate, outcome, reason, seatId, sessionId, subscriptionId}`
 * @class Neo.ai.services.fleet.acp.WakeService
 * @extends Neo.core.Base
 * @singleton
 */
class WakeService extends Base {
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.WakeService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.WakeService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * Maximum request body size in bytes accepted by {@link #createHttpHandler}.
         * @member {Number} maxBodyBytes=262144
         */
        maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
        /**
         * Optional async/sync route resolver `(subscriptionId) => {agentIdentity?, seatId?, signingKey}|null`
         * consulted when `subscriptionId` is not explicitly registered via {@link #registerRoute}.
         * @member {Function|null} resolveRoute=null
         */
        resolveRoute: null
    }

    /**
     * Open HTTP responses currently awaiting seat prompt acceptance, flushed as `503 deferred` on shutdown.
     * @member {Set<Function>} activeAbortors
     * @protected
     */
    activeAbortors = new Set()
    /**
     * Explicitly registered signed routes keyed by `subscriptionId`.
     * @member {Map<String, Object>} routes
     * @protected
     */
    routes = new Map()
    /**
     * Live ACP seat instances keyed by `seatId`.
     * @member {Map<String, Neo.ai.services.fleet.acp.Seat>} seats
     * @protected
     */
    seats = new Map()
    /**
     * True once the host service has entered shutdown; refuses new deliveries with `503 deferred`.
     * @member {Boolean} stopping=false
     */
    stopping = false

    /**
     * @summary Enters shutdown mode so any held or incoming wake requests receive `503 deferred`
     * (`host-stopping`) instead of falsely reporting delivery across a host-service restart.
     */
    beginShutdown() {
        let me = this;

        me.stopping = true;

        for (const abort of [...me.activeAbortors]) {
            try {
                abort()
            } catch {
                // Response already ended
            }
        }

        me.activeAbortors.clear()
    }

    /**
     * @summary Creates the `POST /wake/acp` HTTP handler mounted on the Fleet host service ahead of
     * browser-cockpit bearer auth. Admission is strictly the per-subscription HMAC-SHA256 signature.
     * @param {Object} [options={}]
     * @param {Object} [options.logger=console]
     * @returns {Function} Node HTTP `(req, res) => Promise<void>` handler.
     */
    createHttpHandler({logger=console}={}) {
        let me = this;

        return async function acpWakeHttpHandler(req, res) {
            if (req.method !== 'POST') {
                return writeJson(res, 404, {error: 'not-found'})
            }

            if (me.stopping) {
                return writeJson(res, 503, {ok: false, reason: 'host-stopping', status: 'deferred'})
            }

            const
                subscriptionId = getHeader(req, 'x-neo-wake-subscription-id').trim(),
                deliveryId     = getHeader(req, 'x-neo-wake-delivery-id').trim(),
                eventId        = getHeader(req, 'x-neo-wake-event-id').trim(),
                schemaVersion  = getHeader(req, 'x-neo-wake-schema-version').trim(),
                signature      = getHeader(req, 'x-neo-wake-signature').trim();

            let rawBody;

            try {
                rawBody = await readRawBody(req, me.maxBodyBytes)
            } catch (error) {
                return writeJson(res, error?.code === 'body-too-large' ? 413 : 400, {error: 'invalid-body'})
            }

            const route = subscriptionId ? await me.resolveWakeRoute(subscriptionId) : null;

            // AC-4 fail-closed boundary: unknown route, missing signature, and wrong signature all return
            // the identical 401 envelope with zero seat name, state, or existence disclosure.
            if (!route || !isNonEmptyString(route.signingKey) || !verifyWakeSignature(rawBody, route.signingKey, signature)) {
                return writeJson(res, 401, {error: 'invalid-signature'})
            }

            let body;

            try {
                body = JSON.parse(rawBody.toString('utf8'))
            } catch {
                return writeJson(res, 400, {error: 'invalid-json'})
            }

            if (!body || typeof body !== 'object' || Array.isArray(body) ||
                body.subscriptionId !== subscriptionId ||
                body.deliveryId !== deliveryId ||
                body.eventId !== eventId ||
                schemaVersion !== '1.0' ||
                !isNonEmptyString(body.seatId) ||
                !isNonEmptyString(body.digest) ||
                (isNonEmptyString(route.seatId) && body.seatId !== route.seatId) ||
                (isNonEmptyString(route.agentIdentity) && isNonEmptyString(body.agentIdentity) && body.agentIdentity !== route.agentIdentity)
            ) {
                return writeJson(res, 409, {ok: false, reason: 'signed-route-mismatch', status: 'refused'})
            }

            const abortController = new AbortController();
            const onShutdown      = () => {
                abortController.abort(new Error('host-stopping'));
                writeJson(res, 503, {ok: false, reason: 'host-stopping', status: 'deferred'})
            };
            const onClose = () => abortController.abort(new Error('client-closed'));

            me.activeAbortors.add(onShutdown);
            req.once?.('close', onClose);

            try {
                const outcome = await me.deliverWake({
                    deliveryId,
                    digest           : body.digest,
                    seatId           : body.seatId,
                    sessionId        : body.sessionId ?? null,
                    signal           : abortController.signal,
                    subscriptionId,
                    waitForAcceptance: body.waitForAcceptance === true,
                    waitMs           : Number.isFinite(body.waitMs) && body.waitMs >= 0 ? body.waitMs : null
                });

                if (abortController.signal.aborted) return;

                const statusCode = outcome.status === 'delivered'
                    ? 200
                    : outcome.status === 'deferred'
                        ? (outcome.reason === 'host-stopping' ? 503 : 202)
                        : 409;

                writeJson(res, statusCode, {
                    ok: outcome.status === 'delivered',
                    ...outcome
                })
            } catch (error) {
                logger.error?.(`[AcpWakeService] wake dispatch failed for ${subscriptionId}: ${error?.message ?? error}`);
                writeJson(res, 500, {ok: false, reason: 'wake-service-error', status: 'refused'})
            } finally {
                me.activeAbortors.delete(onShutdown);
                req.off?.('close', onClose)
            }
        }
    }

    /**
     * @summary Delivers or queues a verified wake digest onto a registered live ACP seat.
     * @param {Object}           options
     * @param {String|null}      [options.deliveryId=null]
     * @param {String}           options.digest
     * @param {String}           options.seatId
     * @param {String|null}      [options.sessionId=null]
     * @param {AbortSignal|null} [options.signal=null]
     * @param {String|null}      [options.subscriptionId=null]
     * @param {Boolean}          [options.waitForAcceptance=false]
     * @param {Number|null}      [options.waitMs=null] Optional bounded wait when `waitForAcceptance` is true.
     * @returns {Promise<Object>}
     */
    async deliverWake({
        deliveryId        = null,
        digest,
        seatId,
        sessionId         = null,
        signal            = null,
        subscriptionId    = null,
        waitForAcceptance = false,
        waitMs            = null
    }={}) {
        let me = this;

        if (me.stopping) {
            return {accepted: false, reason: 'host-stopping', status: 'deferred'}
        }

        const seat = isNonEmptyString(seatId) ? me.seats.get(seatId.trim()) : null;

        if (!seat || seat.isDestroyed) {
            const refused = {accepted: false, reason: 'seat-not-found', state: 'stopped', status: 'refused'};

            me.emitOutcome({deliveryId, outcome: refused, seatId, sessionId, subscriptionId});
            return refused
        }

        const wakePromise = seat.deliverWake({
            deliveryId,
            digest,
            sessionId,
            waitForAcceptance
        });

        let outcome;

        if (waitForAcceptance && (signal || (Number.isFinite(waitMs) && waitMs > 0))) {
            let timer   = null,
                onAbort = null;

            const guard = new Promise(resolve => {
                if (signal) {
                    onAbort = () => resolve({
                        accepted    : false,
                        pendingWakes: seat.pendingWakes,
                        reason      : me.stopping ? 'host-stopping' : 'caller-aborted',
                        state       : seat.state,
                        status      : 'deferred'
                    });

                    if (signal.aborted) {
                        onAbort();
                        return
                    }

                    signal.addEventListener('abort', onAbort, {once: true})
                }

                if (Number.isFinite(waitMs) && waitMs > 0) {
                    timer = setTimeout(() => resolve({
                        accepted    : false,
                        pendingWakes: seat.pendingWakes,
                        reason      : `seat-${seat.state}`,
                        state       : seat.state,
                        status      : 'deferred'
                    }), waitMs);
                    timer.unref?.()
                }
            });

            try {
                outcome = await Promise.race([wakePromise, guard])
            } finally {
                timer && clearTimeout(timer);
                onAbort && signal?.removeEventListener('abort', onAbort)
            }
        } else {
            outcome = await wakePromise
        }

        me.emitOutcome({deliveryId, outcome, seatId: seatId.trim(), sessionId: outcome.sessionId ?? sessionId, subscriptionId});
        return outcome
    }

    /**
     * @summary Cleans up active shutdown abortors and in-memory registries on destroy.
     * @param {...*} args
     */
    destroy(...args) {
        this.beginShutdown();
        this.routes.clear();
        this.seats.clear();
        super.destroy(...args)
    }

    /**
     * @summary Fires the observable `wakeOutcome` event for telemetry and UI subscribers.
     * @param {Object} data
     * @protected
     */
    emitOutcome({deliveryId, outcome, seatId, sessionId, subscriptionId}) {
        this.isDestroyed || this.fire('wakeOutcome', {
            deliveryId    : deliveryId ?? null,
            duplicate     : Boolean(outcome.duplicate),
            outcome       : outcome.status,
            reason        : outcome.reason ?? null,
            seatId        : seatId ?? null,
            sessionId     : sessionId ?? null,
            subscriptionId: subscriptionId ?? null
        })
    }

    /**
     * @summary Returns the live registered seat for `seatId`, or `null`.
     * @param {String} seatId
     * @returns {Neo.ai.services.fleet.acp.Seat|null}
     */
    getSeat(seatId) {
        return isNonEmptyString(seatId) ? (this.seats.get(seatId.trim()) ?? null) : null
    }

    /**
     * @summary Returns the card-ready wake summary for one registered ACP seat (including login wait count).
     * @param {String} seatId
     * @returns {Object|null}
     */
    getSeatWakeStatus(seatId) {
        const seat = this.getSeat(seatId);

        if (!seat || seat.isDestroyed) return null;

        return Object.freeze({
            ...(seat.wakeState ?? {deliveredCount: 0, label: null, pendingCount: 0, waitingForLogin: false}),
            seatId   : seatId.trim(),
            sessionId: seat.sessionId,
            state    : seat.state
        })
    }

    /**
     * @summary Registers a signed `acp-session` route in memory for verification.
     * @param {Object} options
     * @param {String} [options.agentIdentity]
     * @param {String} [options.seatId]
     * @param {String} options.signingKey
     * @param {String} options.subscriptionId
     * @returns {void}
     */
    registerRoute({agentIdentity=null, seatId=null, signingKey, subscriptionId}={}) {
        if (!isNonEmptyString(subscriptionId) || !isNonEmptyString(signingKey)) {
            throw new TypeError('WakeService#registerRoute requires non-empty subscriptionId and signingKey')
        }

        this.routes.set(subscriptionId.trim(), Object.freeze({
            agentIdentity: isNonEmptyString(agentIdentity) ? agentIdentity.trim() : null,
            seatId       : isNonEmptyString(seatId) ? seatId.trim() : null,
            signingKey
        }))
    }

    /**
     * @summary Registers a live ACP seat instance under `seatId` so signed wakes can reach it.
     * @param {String}                         seatId
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @returns {void}
     */
    registerSeat(seatId, seat) {
        if (!isNonEmptyString(seatId) || !seat) {
            throw new TypeError('WakeService#registerSeat requires a non-empty seatId and Seat instance')
        }

        this.seats.set(seatId.trim(), seat)
    }

    /**
     * @summary Resets in-memory state for isolated unit tests.
     */
    resetForTests() {
        this.beginShutdown();
        this.stopping     = false;
        this.resolveRoute = null;
        this.routes.clear();
        this.seats.clear()
    }

    /**
     * @summary Resolves the registered or manifest-backed route for `subscriptionId`, or `null`.
     * @param {String} subscriptionId
     * @returns {Promise<Object|null>}
     * @protected
     */
    async resolveWakeRoute(subscriptionId) {
        if (!isNonEmptyString(subscriptionId)) return null;

        const key = subscriptionId.trim();

        if (this.routes.has(key)) return this.routes.get(key);

        return typeof this.resolveRoute === 'function' ? await this.resolveRoute(key) : null
    }

    /**
     * @summary Removes a previously registered route.
     * @param {String} subscriptionId
     * @returns {Boolean}
     */
    unregisterRoute(subscriptionId) {
        return isNonEmptyString(subscriptionId) ? this.routes.delete(subscriptionId.trim()) : false
    }

    /**
     * @summary Removes a registered seat, optionally only when it matches `seat`.
     * @param {String}                              seatId
     * @param {Neo.ai.services.fleet.acp.Seat|null} [seat=null]
     * @returns {Boolean}
     */
    unregisterSeat(seatId, seat=null) {
        if (!isNonEmptyString(seatId)) return false;

        const key = seatId.trim();

        if (seat && this.seats.get(key) !== seat) return false;

        return this.seats.delete(key)
    }
}

export default Neo.setupClass(WakeService);
