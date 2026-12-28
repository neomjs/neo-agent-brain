import path       from 'node:path';
import AiConfig   from '../../../config.mjs';
import Base       from 'neo.mjs/src/core/Base.mjs';
import SeatStream from './SeatStream.mjs';

/**
 * Valid seat identifier pattern shared across transcript storage and seat SSE routing.
 * @type {RegExp}
 */
export const SAFE_SEAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

/**
 * Non-enumerating HTTP refusal copy returned whenever a viewer lacks stream permission for a seat,
 * identical whether the seat exists, belongs to another operator, or is unknown.
 * @type {String}
 */
export const SEAT_STREAM_REFUSED_ERROR = 'fleet: seat stream not permitted';

/**
 * @summary Parses an optional `after` cursor from query parameters or SSE `Last-Event-ID`.
 * Explicit malformed values return `{ok: false}`; absent values default to `{after: 0, ok: true}`.
 * @param {Object} [options={}]
 * @param {*}      [options.lastEventId=null]
 * @param {*}      [options.queryAfter=null]
 * @returns {{after?: Number, error?: String, ok: Boolean}}
 */
export function parseSeatStreamAfter({lastEventId=null, queryAfter=null}={}) {
    const raw = queryAfter !== undefined && queryAfter !== null && queryAfter !== ''
        ? queryAfter
        : (lastEventId !== undefined && lastEventId !== null && lastEventId !== '' ? lastEventId : null);

    if (raw === null) {
        return {after: 0, ok: true}
    }

    if (typeof raw === 'number') {
        return Number.isInteger(raw) && raw >= 0
            ? {after: raw, ok: true}
            : {error: 'fleet: after must be a non-negative integer', ok: false}
    }

    const str = String(raw).trim();

    if (!/^\d+$/.test(str)) {
        return {error: 'fleet: after must be a non-negative integer', ok: false}
    }

    const parsed = Number(str);

    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return {error: 'fleet: after must be a non-negative integer', ok: false}
    }

    return {after: parsed, ok: true}
}

/**
 * @summary Coordinates live ACP seat SSE streams across viewers and seats: attaches to live
 * {@link Neo.ai.services.fleet.acp.Transcript} instances, enforces per-viewer (max 3) and per-seat
 * (max 1) concurrency caps, resolves each seat's durable transcript folder for `?after=<n>` catch-up,
 * and cleans up every open {@link Neo.ai.services.fleet.acp.SeatStream} on shutdown.
 *
 * Intentionally holds zero historical transcript entries in memory: durable history lives on disk in
 * `Transcript`, keeping service memory growth bounded across 1,000+ turns.
 * @class Neo.ai.services.fleet.acp.SeatStreamHub
 * @extends Neo.core.Base
 */
class SeatStreamHub extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.SeatStreamHub'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.SeatStreamHub',
        /**
         * Optional agents-root override for isolated tests. Production leaves it `null` and reads
         * `AiConfig.fleet.agentsRoot` directly at the use site.
         * @member {String|null} agentsRoot=null
         */
        agentsRoot: null,
        /**
         * Leading-edge coalescing window (ms) passed to each opened {@link SeatStream}.
         * @member {Number} coalesceMs=50
         */
        coalesceMs: 50,
        /**
         * Quiet-stream keep-alive cadence (ms) passed to each opened {@link SeatStream}.
         * @member {Number} heartbeatMs=20000
         */
        heartbeatMs: 20_000,
        /**
         * Per-stream slow-reader backpressure ceiling in bytes (default 256 KB, strictly < 1 MB).
         * @member {Number} maxBufferBytes=262144
         */
        maxBufferBytes: 256 * 1024,
        /**
         * Maximum concurrent live streams permitted for one seat.
         * @member {Number} maxStreamsPerSeat=1
         */
        maxStreamsPerSeat: 1,
        /**
         * Maximum concurrent live streams permitted for one viewer across all seats.
         * @member {Number} maxStreamsPerViewer=3
         */
        maxStreamsPerViewer: 3,
        /**
         * Injectable clock passed through to opened streams.
         * @member {Function} now=Date.now
         */
        now: Date.now,
        /**
         * Post-gap wedged-socket eviction grace window (ms).
         * @member {Number} stallEvictMs=5000
         */
        stallEvictMs: 5_000
    }

    /**
     * Attached live seats keyed by `seatId`: `{cleanup, seat, transcript, transcriptDir}`.
     * @member {Map<String, Object>} attachedSeats
     * @protected
     */
    attachedSeats = new Map()
    /**
     * Active open streams keyed by `seatId` (`Set<SeatStream>`).
     * @member {Map<String, Set<Neo.ai.services.fleet.acp.SeatStream>>} streamsBySeat
     * @protected
     */
    streamsBySeat = new Map()
    /**
     * Active open streams keyed by `viewerKey` (`Set<SeatStream>`).
     * @member {Map<String, Set<Neo.ai.services.fleet.acp.SeatStream>>} streamsByViewer
     * @protected
     */
    streamsByViewer = new Map()

    /**
     * @summary Attaches a live ACP seat/transcript to this hub so entries and live streaming chunks
     * fan out to any open stream for `seatId`. Replaces any prior attachment for the same `seatId`.
     * @param {String} seatId
     * @param {Object} [options={}]
     * @param {Neo.ai.services.fleet.acp.Seat|null}       [options.seat=null]
     * @param {Neo.ai.services.fleet.acp.Transcript|null} [options.transcript=null]
     * @param {String|null}                               [options.transcriptDir=null]
     * @returns {Function} Idempotent detach closure.
     */
    attachSeat(seatId, {seat=null, transcript=null, transcriptDir=null}={}) {
        let me = this;

        if (!SAFE_SEAT_ID_RE.test(String(seatId ?? ''))) {
            throw new TypeError(`SeatStreamHub.attachSeat requires a valid seatId, received '${seatId}'`)
        }

        me.detachSeat(seatId);

        const resolvedTranscript = transcript ?? seat?.transcript ?? null;

        const
            onChunk        = data => me.dispatchToSeat(seatId, stream => stream.pushChunk(data)),
            onEntry        = data => me.dispatchToSeat(seatId, stream => stream.pushEntry(data.entry)),
            onPlanProgress = data => me.dispatchToSeat(seatId, stream => stream.pushPlanProgress(data)),
            onToolProgress = data => me.dispatchToSeat(seatId, stream => stream.pushToolProgress(data));

        if (resolvedTranscript && typeof resolvedTranscript.on === 'function') {
            resolvedTranscript.on({
                chunk       : onChunk,
                entry       : onEntry,
                planProgress: onPlanProgress,
                toolProgress: onToolProgress
            })
        }

        const record = {
            cleanup() {
                if (resolvedTranscript && !resolvedTranscript.isDestroyed && typeof resolvedTranscript.un === 'function') {
                    resolvedTranscript.un({
                        chunk       : onChunk,
                        entry       : onEntry,
                        planProgress: onPlanProgress,
                        toolProgress: onToolProgress
                    })
                }
            },
            seat,
            transcript   : resolvedTranscript,
            transcriptDir: transcriptDir ?? null
        };

        me.attachedSeats.set(seatId, record);

        return () => {
            if (me.attachedSeats.get(seatId) === record) {
                me.detachSeat(seatId)
            }
        }
    }

    /**
     * @summary Unsubscribes this hub from the attached live transcript of `seatId`.
     * @param {String} seatId
     */
    detachSeat(seatId) {
        let me     = this,
            record = me.attachedSeats.get(seatId);

        if (!record) return;

        me.attachedSeats.delete(seatId);

        try {
            record.cleanup()
        } catch {/* detaching from a destroyed transcript is best-effort */}
    }

    /**
     * @summary Destroys every open stream and detaches all seats on server shutdown.
     * @param {...*} args
     */
    destroy(...args) {
        let me = this;

        if (me.isDestroyed) return;

        for (const seatId of [...me.attachedSeats.keys()]) {
            me.detachSeat(seatId)
        }

        const open = [];

        for (const streams of me.streamsBySeat.values()) {
            for (const stream of streams) {
                open.push(stream)
            }
        }

        me.streamsBySeat.clear();
        me.streamsByViewer.clear();

        for (const stream of open) {
            stream.destroy()
        }

        super.destroy(...args)
    }

    /**
     * @summary Delivers one live event callback to every currently attached stream for `seatId`.
     * @param {String}   seatId
     * @param {Function} fn
     * @protected
     */
    dispatchToSeat(seatId, fn) {
        const streams = this.streamsBySeat.get(seatId);

        if (!streams || streams.size === 0) return;

        // Snapshot copy so backpressure eviction/detachment mid-loop never skips a sibling stream.
        for (const stream of [...streams]) {
            fn(stream)
        }
    }

    /**
     * @summary Returns current active stream and attachment counts for diagnostics and tests.
     * @returns {{activeStreams: Number, attachedSeats: Number, viewers: Number}}
     */
    getStats() {
        let activeStreams = 0;

        for (const streams of this.streamsBySeat.values()) {
            activeStreams += streams.size
        }

        return {
            activeStreams,
            attachedSeats: this.attachedSeats.size,
            viewers      : this.streamsByViewer.size
        }
    }

    /**
     * @summary Opens one authenticated SSE stream for `(viewerKey, seatId)` after checking viewer
     * and seat concurrency caps. Caller MUST enforce seat authorization before calling this method
     * so concurrency caps never act as a seat-existence oracle.
     * @param {Object}      options
     * @param {Number}      [options.after=0]
     * @param {String|null} [options.corsOrigin=null]
     * @param {Object|null} [options.req=null]
     * @param {Object}      options.res
     * @param {String}      options.seatId
     * @param {String|null} [options.sessionId=null]
     * @param {String}      options.viewerKey
     * @returns {{accepted: true, stream: Neo.ai.services.fleet.acp.SeatStream}|{accepted: false, code: String, reason: String, status: Number}}
     */
    openStream({after=0, corsOrigin=null, req=null, res, seatId, sessionId=null, viewerKey}={}) {
        let me = this;

        if (me.isDestroyed) {
            return {accepted: false, code: 'disposed', reason: 'seat stream hub disposed', status: 503}
        }

        if (typeof viewerKey !== 'string' || !viewerKey.trim()) {
            return {accepted: false, code: 'unidentified', reason: 'seat stream not permitted', status: 403}
        }

        if (!SAFE_SEAT_ID_RE.test(String(seatId ?? ''))) {
            return {accepted: false, code: 'invalid-seat', reason: 'seat stream not permitted', status: 403}
        }

        const
            viewerStreams = me.streamsByViewer.get(viewerKey),
            seatStreams   = me.streamsBySeat.get(seatId);

        if ((viewerStreams?.size ?? 0) >= me.maxStreamsPerViewer) {
            return {
                accepted: false,
                code    : 'viewer-cap',
                reason  : `stream cap reached (at most ${me.maxStreamsPerViewer} streams per viewer)`,
                status  : 429
            }
        }

        if ((seatStreams?.size ?? 0) >= me.maxStreamsPerSeat) {
            return {
                accepted: false,
                code    : 'seat-cap',
                reason  : `stream cap reached (at most ${me.maxStreamsPerSeat} stream per seat)`,
                status  : 429
            }
        }

        const
            attached      = me.attachedSeats.get(seatId) ?? null,
            transcript    = attached?.transcript && !attached.transcript.isDestroyed ? attached.transcript : null,
            transcriptDir = me.resolveTranscriptDir(seatId),
            openSnapshot  = transcript?.getOpenSnapshot?.() ?? null;

        const stream = Neo.create(SeatStream, {
            after,
            coalesceMs    : me.coalesceMs,
            corsOrigin,
            heartbeatMs   : me.heartbeatMs,
            maxBufferBytes: me.maxBufferBytes,
            now           : me.now,
            onDetach      : target => me.unregisterStream(target),
            req,
            res,
            seatId,
            sessionId     : typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null,
            stallEvictMs  : me.stallEvictMs,
            transcriptDir,
            viewerKey
        });

        if (!stream.start({openSnapshot})) {
            return {accepted: false, code: 'handshake-failed', reason: 'stream rejected at handshake', status: 500}
        }

        let vSet = viewerStreams;

        if (!vSet) {
            vSet = new Set();
            me.streamsByViewer.set(viewerKey, vSet)
        }

        let sSet = seatStreams;

        if (!sSet) {
            sSet = new Set();
            me.streamsBySeat.set(seatId, sSet)
        }

        vSet.add(stream);
        sSet.add(stream);

        return {accepted: true, stream}
    }

    /**
     * @summary Resolves the on-disk transcript directory for `seatId` without mutating the filesystem.
     * @param {String} seatId
     * @returns {String|null}
     */
    resolveTranscriptDir(seatId) {
        let me = this;

        if (!SAFE_SEAT_ID_RE.test(String(seatId ?? ''))) return null;

        const attached = me.attachedSeats.get(seatId);

        if (attached?.transcriptDir) return attached.transcriptDir;

        if (attached?.transcript && !attached.transcript.isDestroyed) {
            try {
                return attached.transcript.getDir()
            } catch {/* fall back to agentsRoot */}
        }

        const root = me.agentsRoot || AiConfig.fleet.agentsRoot;

        return root ? path.resolve(root, seatId, 'transcripts') : null
    }

    /**
     * @summary Removes one detached or destroyed stream from both viewer and seat registries.
     * @param {Neo.ai.services.fleet.acp.SeatStream} stream
     * @protected
     */
    unregisterStream(stream) {
        let me = this;

        if (!stream) return;

        const vSet = me.streamsByViewer.get(stream.viewerKey);

        if (vSet) {
            vSet.delete(stream);
            if (vSet.size === 0) me.streamsByViewer.delete(stream.viewerKey)
        }

        const sSet = me.streamsBySeat.get(stream.seatId);

        if (sSet) {
            sSet.delete(stream);
            if (sSet.size === 0) me.streamsBySeat.delete(stream.seatId)
        }
    }
}

export default Neo.setupClass(SeatStreamHub);
