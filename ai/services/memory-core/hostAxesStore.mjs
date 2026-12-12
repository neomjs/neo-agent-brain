import {resolveHarnessType} from '../../../src/fleet/contract/harnessTypes.mjs';

/**
 * @module ai/services/memory-core/hostAxesStore
 * @summary The plane's in-memory operational copy of Fleet-published `COMPOSED_HOST_AXES` observations
 * (starting with `seats`: configured managed-seat harness metadata `{identity, seatId, harnessType}`).
 *
 * Lives in process memory so a Memory Core restart clears it cleanly and `who_is_online` reports honest
 * `degraded/none` (`seats: null`) until the host Fleet runtime publishes again. Every publication replaces
 * its publisher's copy whole; a malformed publication throws and writes nothing so the prior snapshot stays
 * intact and ages by Memory Core's receipt clock (`receivedAt`). Plain data, no I/O: the intake verifies
 * the publisher before any write reaches here.
 *
 * Single-publisher reader assumption: {@link readHostSeatsAxes} evaluates the single newest publisher's
 * whole snapshot (matching the one host-side Fleet producer model). Unlike `openWorkCopyStore`'s per-seat
 * merge, a second concurrent publisher would shadow an older publisher's seats until multi-publisher merging
 * is explicitly added.
 */

const
    /** @summary Maximum managed seat entries accepted in a single publication. */
    MAX_SEATS    = 200,
    /** @summary Maximum serialized byte size of one `seats` payload. */
    MAX_BYTES    = 128 * 1024,
    /** @summary Maximum length of one `seatId`. */
    MAX_SEAT_ID  = 120,
    IDENTITY_RE  = /^@[\w.-]{1,100}$/,
    SEAT_ID_RE   = /^[^\x00-\x1f\x7f]{1,120}$/,
    /** @summary Last host-axes publication keyed by verified publisher identity. */
    publications = new Map();

/**
 * @summary Normalizes and validates one managed-seat entry against canonical `HARNESS_TYPES`.
 * @param {Object} entry `{identity, seatId, harnessType}`
 * @param {Number} index
 * @param {Function} refuse
 * @returns {{identity: String, seatId: String, harnessType: String}}
 * @private
 */
function parseSeatEntry(entry, index, refuse) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        refuse(`seats[${index}] must be an object`)
    }

    const
        rawIdentity = typeof entry.identity === 'string' ? entry.identity.trim() : '',
        rawSeatId   = typeof entry.seatId === 'string' ? entry.seatId.trim() : '',
        harnessType = typeof entry.harnessType === 'string' ? entry.harnessType.trim() : '';

    if (!IDENTITY_RE.test(rawIdentity)) {
        refuse(`seats[${index}].identity must be a canonical @identity`)
    }

    if (!rawSeatId || rawSeatId.length > MAX_SEAT_ID || !SEAT_ID_RE.test(rawSeatId)) {
        refuse(`seats[${index}].seatId must be a non-empty bounded identifier`)
    }

    if (!resolveHarnessType(harnessType)) {
        refuse(`seats[${index}].harnessType must be a registered HARNESS_TYPES key`)
    }

    return {
        identity: rawIdentity.toLowerCase(),
        seatId  : rawSeatId,
        harnessType
    }
}

/**
 * @summary Replaces one publisher's `COMPOSED_HOST_AXES` copy whole. A malformed payload writes nothing,
 * leaving any prior snapshot untouched to age by its own `receivedAt`.
 * @param {String} publisher Verified publisher identity node id; keys the stored publication.
 * @param {Object} args
 * @param {String} args.publishedAt Producer ISO timestamp retained for diagnostics.
 * @param {Array<{identity: String, seatId: String, harnessType: String}>} args.seats Managed-seat definitions.
 * @param {Object} [options]
 * @param {Number} [options.now=Date.now()] Memory Core receipt clock in epoch ms.
 * @returns {{receivedAt: String, publishedAt: String, seatCount: Number, identityCount: Number}}
 */
export function writeHostAxes(publisher, {publishedAt, seats} = {}, {now = Date.now()} = {}) {
    const refuse = message => {
        throw new Error(`Refused host-axes publication: ${message}.`)
    };

    typeof publisher === 'string' && publisher.trim()             || refuse('publisher identity is required');
    typeof publishedAt === 'string' && Number.isFinite(Date.parse(publishedAt)) || refuse('publishedAt must be an ISO time');
    Array.isArray(seats) && seats.length <= MAX_SEATS             || refuse(`seats must be an array of at most ${MAX_SEATS} entries`);
    JSON.stringify(seats).length <= MAX_BYTES                     || refuse(`seats must hold at most ${MAX_BYTES} bytes`);

    const
        byIdentity = new Map(),
        seenPairs  = new Set();

    for (let i = 0; i < seats.length; i++) {
        const parsed  = parseSeatEntry(seats[i], i, refuse);
        const pairKey = `${parsed.identity}\0${parsed.seatId}`;

        if (seenPairs.has(pairKey)) {
            refuse(`duplicate seatId '${parsed.seatId}' for ${parsed.identity}`)
        }

        seenPairs.add(pairKey);

        let list = byIdentity.get(parsed.identity);
        if (!list) {
            list = [];
            byIdentity.set(parsed.identity, list)
        }
        list.push({seatId: parsed.seatId, harnessType: parsed.harnessType})
    }

    for (const list of byIdentity.values()) {
        list.sort((a, b) => a.seatId.localeCompare(b.seatId))
    }

    const
        receivedAtMs = typeof now === 'number' ? now : Date.parse(now),
        receivedAt   = new Date(receivedAtMs).toISOString();

    publications.set(publisher, {
        byIdentity,
        publishedAt: new Date(Date.parse(publishedAt)).toISOString(),
        receivedAt,
        receivedAtMs
    });

    return {
        receivedAt,
        publishedAt  : new Date(Date.parse(publishedAt)).toISOString(),
        seatCount    : seats.length,
        identityCount: byIdentity.size
    }
}

/**
 * @summary Reads the freshest published `seats` host axis evaluated strictly against Memory Core's
 * receipt clock (`receivedAt`) and the caller-supplied config TTL (`ttlMs`). Selects the single newest
 * publisher's whole snapshot (single host-Fleet publisher model; does not merge across publishers).
 * @param {Object} options
 * @param {Number} options.ttlMs Resolved `AiConfig.whoIsOnline.hostAxesTtlMs` TTL in ms.
 * @param {Number} [options.now=Date.now()] Current Memory Core clock in epoch ms.
 * @returns {{state: 'fresh'|'stale'|'absent', receivedAt: String|null, publishedAt: String|null, byIdentity: Map<String, Array<{seatId: String, harnessType: String}>>|null, ageMs?: Number, ttlMs?: Number, reason: String}}
 */
export function readHostSeatsAxes({now = Date.now(), ttlMs} = {}) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError('readHostSeatsAxes requires a positive finite ttlMs resolved from AiConfig')
    }

    if (publications.size === 0) {
        return {
            state      : 'absent',
            receivedAt : null,
            publishedAt: null,
            byIdentity : null,
            reason     : 'no fleet seats observation has been published to the plane — null is the platform truth until one lands'
        }
    }

    let newest = null;

    for (const publication of publications.values()) {
        if (!newest || publication.receivedAtMs > newest.receivedAtMs) {
            newest = publication
        }
    }

    const
        nowMs = typeof now === 'number' ? now : Date.parse(now),
        ageMs = nowMs - newest.receivedAtMs;

    if (ageMs < 0 || ageMs > ttlMs) {
        const
            ageLabel = ageMs < 0 ? 'clock-skewed' : `${Math.round(ageMs / 1000)}s old`,
            ttlLabel = `${Math.round(ttlMs / 1000)}s`;

        return {
            state      : 'stale',
            receivedAt : newest.receivedAt,
            publishedAt: newest.publishedAt,
            ageMs,
            ttlMs,
            byIdentity : null,
            reason     : `last fleet seats publication is stale (${ageLabel} vs ${ttlLabel} TTL) — null is the platform truth until a fresh pulse lands`
        }
    }

    const cloned = new Map();

    for (const [identity, list] of newest.byIdentity.entries()) {
        cloned.set(identity, list.map(entry => ({seatId: entry.seatId, harnessType: entry.harnessType})))
    }

    return {
        state      : 'fresh',
        receivedAt : newest.receivedAt,
        publishedAt: newest.publishedAt,
        ageMs,
        ttlMs,
        byIdentity : cloned,
        reason     : 'configured managed-seat harness metadata published by the host Fleet registry'
    }
}

/**
 * @summary Formats a {@link readHostSeatsAxes} snapshot into the `axes.seats` capability envelope carried by `who_is_online`.
 * @param {Object} seatsAxes Result of {@link readHostSeatsAxes}.
 * @param {String} capturedAt Projection observation bound ISO string.
 * @returns {{capability: Object}}
 */
export function buildHostSeatsAxisEnvelope(seatsAxes, capturedAt) {
    if (seatsAxes.state === 'fresh') {
        return {
            capability: {
                source     : 'fleet:host-axes',
                plane      : 'host',
                signal     : 'fleet-registry-seats',
                state      : 'wired',
                confidence : 'observed',
                capturedAt : seatsAxes.receivedAt,
                publishedAt: seatsAxes.publishedAt,
                reason     : seatsAxes.reason
            }
        }
    }

    if (seatsAxes.state === 'stale') {
        return {
            capability: {
                source     : 'fleet:host-axes',
                plane      : 'host',
                signal     : 'fleet-registry-seats',
                state      : 'stale',
                confidence : 'none',
                capturedAt : seatsAxes.receivedAt,
                publishedAt: seatsAxes.publishedAt,
                reason     : seatsAxes.reason
            }
        }
    }

    return {
        capability: {
            source    : null,
            plane     : 'host',
            signal    : 'fleet-registry-seats',
            state     : 'degraded',
            confidence: 'none',
            capturedAt,
            reason    : seatsAxes.reason
        }
    }
}

/**
 * @summary Projects one identity's configured managed seats from a {@link readHostSeatsAxes} result:
 * returns sorted `[{seatId, harnessType}]` (`[]` when a fresh snapshot positively reports zero seats),
 * or `null` whenever no fresh publication is held.
 * @param {Object} seatsAxes Result of {@link readHostSeatsAxes}.
 * @param {String} identity Canonical `@identity`.
 * @returns {Array<{seatId: String, harnessType: String}>|null}
 */
export function hostSeatsForIdentity(seatsAxes, identity) {
    return seatsAxes.state === 'fresh' ? (seatsAxes.byIdentity.get(identity.toLowerCase()) ?? []) : null
}

/**
 * @summary The host-originated composed axes `who_is_online` cannot observe from its own plane.
 * Served as per-row `unknown` under `degraded/none` capability envelopes until the fleet publishes
 * its host-edge observations into the plane — absence of truth is never rendered as fine, and an
 * unobservable axis never ranks a seat top.
 * @type {String[]}
 */
export const COMPOSED_HOST_AXES = Object.freeze(['throttle', 'lifecycle', 'liveness']);

/**
 * @summary Builds the un-flattened `axes` capability envelope map carried by `who_is_online`
 * (`presence`, `load`, `wake`, `seats`, and the remaining unobserved host axes).
 *
 * The Fleet's capability envelope (`{source, state, confidence, capturedAt, reason}`) plus two fields: `plane`, where
 * the axis's truth lives, because this tool serves axes it does not own, and `signal`, the owning axis's signal name.
 * One envelope per axis, so a degraded source never paints a healthy one, and an axis nothing has published names no
 * `source`: it has no producer.
 * @param {String} capturedAt Projection observation bound (ISO).
 * @param {Object} reviewTrail `{available, reason?}` from the review-lifecycle trail read.
 * @param {Object} [wake={available: false, reason: 'not read'}] `{available, reason?}` from wake reachability.
 * @param {Object} [seatsAxes] Result of {@link readHostSeatsAxes}.
 * @returns {Object} `{presence, load, wake, seats, throttle, lifecycle, liveness}` capability envelopes.
 */
export function buildComposedAxesEnvelope(
    capturedAt,
    reviewTrail,
    wake      = {available: false, reason: 'not read'},
    seatsAxes = {
        state      : 'absent',
        receivedAt : null,
        publishedAt: null,
        reason     : 'no fleet seats observation has been published to the plane — null is the platform truth until one lands'
    }
) {
    const unobserved = axis => ({
        capability: {
            source    : null,
            plane     : 'host',
            state     : 'degraded',
            confidence: 'none',
            capturedAt,
            reason    : `no fleet ${axis} observation has been published to the plane — ` +
                        `unknown is the platform truth until one lands`
        }
    });

    const loadCapability = reviewTrail.available
        ? {
            source    : 'memory-core:whoIsOnline',
            plane     : 'container',
            signal    : 'a2a-review-lifecycle',
            state     : 'wired',
            confidence: 'observed',
            capturedAt,
            reason    : 're-review obligations counted from the plane-resident A2A ' +
                        'review-lifecycle ping trail — a review that never pinged is ' +
                        'invisible here, and loops age out past the declared trail horizon'
        }
        : {
            source    : 'memory-core:whoIsOnline',
            plane     : 'container',
            signal    : 'a2a-review-lifecycle',
            state     : 'degraded',
            confidence: 'none',
            capturedAt,
            reason    : reviewTrail.reason
        };

    return {
        presence: {
            capability: {
                source    : 'memory-core:whoIsOnline',
                plane     : 'container',
                signal    : 'add_memory-recency',
                state     : 'wired',
                confidence: 'observed',
                capturedAt,
                reason    : 'container-side recency proxy observed at turn boundaries — an ' +
                            'activity observation, not an availability verdict'
            }
        },
        load: {capability: loadCapability},
        wake: {
            capability: {
                source    : 'memory-core:whoIsOnline',
                plane     : 'host',
                signal    : 'wake-receiver-records',
                state     : wake.available ? 'wired'    : 'degraded',
                confidence: wake.available ? 'observed' : 'none',
                capturedAt,
                reason    : wake.available
                    ? 'the wake receiver\'s own dispatch records, joined to each seat\'s active ' +
                      'subscriptions: one route that lands makes a seat reachable'
                    : wake.reason
            }
        },
        seats: buildHostSeatsAxisEnvelope(seatsAxes, capturedAt),
        ...Object.fromEntries(COMPOSED_HOST_AXES.map(axis => [axis, unobserved(axis)]))
    }
}

/**
 * @summary Fresh per-row unobserved host-axes object (`unknown` for each axis in {@link COMPOSED_HOST_AXES}).
 * @returns {Object} e.g. `{throttle: 'unknown', lifecycle: 'unknown', liveness: 'unknown'}`.
 */
export function unobservedComposedAxes() {
    return Object.fromEntries(COMPOSED_HOST_AXES.map(axis => [axis, 'unknown']))
}

/**
 * @summary Clears all stored host-axes publications, matching a Memory Core process restart.
 */
export function resetHostAxesStore() {
    publications.clear()
}
