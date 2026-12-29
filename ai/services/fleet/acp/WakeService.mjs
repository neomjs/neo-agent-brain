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
 * effect without restarting the Fleet host service. Retains the last valid route table if a transient
 * edit makes the manifest unreadable so valid seats keep serving instead of rejecting wakes.
 * @param {Object}   options
 * @param {String}   options.manifestPath Absolute path to the 0600 wake receiver manifest.
 * @param {Object}   [options.fsModule=fs] Injectable filesystem seam.
 * @param {Object}   [options.logger=console]
 * @returns {Function} `async (subscriptionId) => {agentIdentity, seatId, signingKey}|{unavailable: true}|null`
 */
export function createManifestAcpRouteResolver({manifestPath, fsModule=fs, logger=console}={}) {
    let cachedRevision = null,
        cachedRoutes   = null;

    return async function resolveManifestRoute(subscriptionId) {
        if (!isNonEmptyString(manifestPath) || !isNonEmptyString(subscriptionId)) return null;

        try {
            const
                stat     = await fsModule.stat(manifestPath),
                revision = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;

            if (revision !== cachedRevision) {
                try {
                    const manifest = await loadWakeReceiverManifest(manifestPath, {fsModule, logger});

                    cachedRoutes   = manifest?.routes ?? {};
                    cachedRevision = revision
                } catch (error) {
                    logger.warn?.(`[AcpWakeService] retaining last valid wake manifest after reload error: ${error?.message ?? error}`);
                    if (cachedRoutes === null) {
                        return {unavailable: true}
                    }
                }
            }
        } catch {
            if (cachedRoutes === null) {
                return {unavailable: true}
            }
        }

        const route = cachedRoutes?.[subscriptionId];

        if (!route || route.harnessTargetMetadata?.adapter !== 'acp-session') return null;

        return {
            agentIdentity: route.agentIdentity,
            seatId       : route.adapterConfig?.acpSession?.seatId ?? route.harnessTargetMetadata?.seatId ?? null,
            signingKey   : route.signingKey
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
 * - **Signature-only admission:** every request is verified over exact raw body bytes with constant-time
 *   {@link verifyWakeSignature} before looking up any seat or disclosing any seat name, state, or
 *   subscription existence. Missing, unknown, or invalid signatures always answer `401 {error: 'invalid-signature'}`.
 * - **Memory-only queue:** the coalescing wake queue lives on each `Seat` instance and ends with the
 *   seat; no second disk queue exists on the host service.
 * - **Non-blocking accept-before-ACK:** the endpoint never holds an HTTP connection open waiting for an
 *   agent's first token. Starting a prompt answers `202 deferred (in-flight)` immediately, and `200 delivered`
 *   returns on the follow-up check only once the agent has accepted the prompt with genuine turn progress.
 *   Unregistered seats during host startup answer `202 deferred` rather than failing waiting digests;
 *   explicitly stopped or failed seats answer `409 refused`.
 * @class Neo.ai.services.fleet.acp.WakeService
 * @extends Neo.core.Base
 * @singleton
 */
class WakeService extends Base {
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
         * Optional async/sync route resolver `(subscriptionId) => {agentIdentity?, seatId?, signingKey}|{unavailable: true}|null`
         * consulted when `subscriptionId` is not explicitly registered via {@link #registerRoute}.
         * @member {Function|null} resolveRoute=null
         */
        resolveRoute: null
    }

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
     * Terminal stop/failure markers keyed by `seatId` after explicit unregister on stop or crash,
     * cleared on the next {@link #registerSeat}. Distinguishes explicitly stopped seats (`409 refused`)
     * from not-yet-registered seats during host startup (`202 deferred`).
     * @member {Map<String, {reason: String, state: String}>} stoppedSeats
     * @protected
     */
    stoppedSeats = new Map()
    /**
     * True once the host service has entered shutdown; refuses new deliveries with `503 deferred`.
     * @member {Boolean} stopping=false
     */
    stopping = false

    /**
     * @summary Enters shutdown mode so incoming wake requests receive `503 deferred` (`host-stopping`)
     * instead of falsely reporting delivery across a host-service restart.
     */
    beginShutdown() {
        this.stopping = true
    }

    /**
     * @summary Creates the `POST /wake/acp` HTTP handler mounted behind Host validation and ahead of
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

            if (route?.unavailable) {
                return writeJson(res, 503, {ok: false, reason: 'manifest-unavailable', status: 'deferred'})
            }

            // Fail-closed signature boundary: unknown route, missing signature, and wrong signature all
            // return the identical 401 envelope with zero seat name, state, or existence disclosure.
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
                body.eventId !== eventId ||
                schemaVersion !== '1.0' ||
                !isNonEmptyString(body.seatId) ||
                (isNonEmptyString(route.seatId) && body.seatId !== route.seatId) ||
                (isNonEmptyString(route.agentIdentity) && isNonEmptyString(body.agentIdentity) && body.agentIdentity !== route.agentIdentity)
            ) {
                return writeJson(res, 409, {ok: false, reason: 'signed-route-mismatch', status: 'refused'})
            }

            if (body.action === 'settle') {
                const
                    ids     = Array.isArray(body.deliveryIds) ? body.deliveryIds.filter(isNonEmptyString) : [],
                    seat    = me.getSeat(body.seatId),
                    cleared = seat && !seat.isDestroyed ? seat.cancelPendingWakes(ids) : 0;

                return writeJson(res, 200, {cleared, ok: true, status: 'settled'})
            }

            if (body.deliveryId !== deliveryId || !isNonEmptyString(body.digest)) {
                return writeJson(res, 409, {ok: false, reason: 'signed-route-mismatch', status: 'refused'})
            }

            try {
                const outcome = await me.deliverWake({
                    deliveryId,
                    digest        : body.digest,
                    envelope      : body.envelope ?? null,
                    seatId        : body.seatId,
                    sourceEventIds: Array.isArray(body.sourceEventIds) ? body.sourceEventIds : null,
                    subscriptionId
                });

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
            }
        }
    }

    /**
     * @summary Delivers or queues a verified wake digest onto a registered live ACP seat.
     * Unregistered seats during host startup return `deferred` (`seat-not-registered`) so the receiver
     * retains waiting digests across a restart; registered `stopped` or `failed` seats return `refused`.
     * @param {Object}        options
     * @param {String|null}   [options.deliveryId=null]
     * @param {String}        options.digest
     * @param {Object|null}   [options.envelope=null]
     * @param {String}        options.seatId
     * @param {String[]|null} [options.sourceEventIds=null]
     * @param {String|null}   [options.subscriptionId=null]
     * @returns {Promise<Object>}
     */
    async deliverWake({
        deliveryId     = null,
        digest,
        envelope       = null,
        seatId,
        sourceEventIds = null,
        subscriptionId = null
    }={}) {
        let me = this;

        if (me.stopping) {
            return {accepted: false, reason: 'host-stopping', status: 'deferred'}
        }

        const seat = isNonEmptyString(seatId) ? me.seats.get(seatId.trim()) : null;

        if (!seat) {
            const stopped = isNonEmptyString(seatId) ? me.stoppedSeats.get(seatId.trim()) : null;

            if (stopped) {
                return {accepted: false, reason: stopped.reason, state: stopped.state, status: 'refused'}
            }

            return {accepted: false, reason: 'seat-not-registered', state: 'starting', status: 'deferred'}
        }

        if (seat.isDestroyed) {
            return {accepted: false, reason: 'seat-stopped', state: 'stopped', status: 'refused'}
        }

        return seat.deliverWake({
            deliveryId,
            digest,
            envelope,
            sourceEventIds
        })
    }

    /**
     * @summary Cleans up in-memory registries on destroy.
     * @param {...*} args
     */
    destroy(...args) {
        this.beginShutdown();
        this.routes.clear();
        this.seats.clear();
        this.stoppedSeats.clear();
        super.destroy(...args)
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

        const key = seatId.trim();

        this.stoppedSeats.delete(key);
        this.seats.set(key, seat)
    }

    /**
     * @summary Resets in-memory state for isolated unit tests.
     */
    resetForTests() {
        this.beginShutdown();
        this.stopping     = false;
        this.resolveRoute = null;
        this.routes.clear();
        this.seats.clear();
        this.stoppedSeats.clear()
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
     * @summary Removes a registered seat, optionally only when it matches `seat`. When `state` is
     * `'stopped'` or `'failed'`, records the terminal refusal state so subsequent wakes are refused
     * until the seat registers again.
     * @param {String}                              seatId
     * @param {Neo.ai.services.fleet.acp.Seat|null} [seat=null]
     * @param {Object}                              [options={}]
     * @param {String|null}                         [options.reason=null]
     * @param {'failed'|'stopped'|null}             [options.state=null]
     * @returns {Boolean}
     */
    unregisterSeat(seatId, seat=null, {reason=null, state=null}={}) {
        if (!isNonEmptyString(seatId)) return false;

        const key = seatId.trim();

        if (seat && this.seats.get(key) !== seat) return false;

        const removed = this.seats.delete(key);

        if (removed && (state === 'stopped' || state === 'failed')) {
            this.stoppedSeats.set(key, Object.freeze({
                reason: isNonEmptyString(reason) ? reason.trim() : (state === 'failed' ? 'seat-failed' : 'seat-stopped'),
                state
            }))
        }

        return removed
    }
}

export default Neo.setupClass(WakeService);
