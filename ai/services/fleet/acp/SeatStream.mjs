import Base                              from 'neo.mjs/src/core/Base.mjs';
import {listTranscripts, readTranscript} from './transcriptStore.mjs';

const
    DEFAULT_COALESCE_MS        = 50,
    DEFAULT_HEARTBEAT_MS       = 20_000,
    DEFAULT_MAX_BUFFER_BYTES   = 256 * 1024,
    DEFAULT_MAX_COALESCE_BYTES = 64 * 1024,
    DEFAULT_STALL_EVICT_MS     = 5_000,
    HEARTBEAT_COMMENT          = ':hb\n\n',
    RETRY_DIRECTIVE            = 'retry: 2000\n\n';

/**
 * @summary Reports whether an HTTP response or its underlying socket is already closed or unwritable.
 * @param {Object|null} res
 * @returns {Boolean}
 * @private
 */
function isResponseDead(res) {
    return !res || Boolean(res.destroyed || res.writableEnded || res.socket?.destroyed)
}

/**
 * @summary Computes current queued bytes waiting on a Node HTTP response and its underlying socket.
 * @param {Object|null} res
 * @returns {Number}
 * @private
 */
function responseBufferedBytes(res) {
    if (!res) return 0;

    return (res.writableLength ?? 0) + (res.socket?.writableLength ?? 0)
}

/**
 * @summary One live Server-Sent Events stream for a single ACP seat, catching up from the durable
 * transcript before transitioning seamlessly to live coalesced delivery.
 *
 * Lifecycle is bound to the HTTP response and its underlying socket: closing, aborting, erroring, or
 * failing a write invokes {@link #destroy}, clearing timers, dropping buffers, and releasing the
 * seat/viewer slot in {@link Neo.ai.services.fleet.acp.SeatStreamHub}.
 *
 * - **Catch-up → live handoff:** commits arriving while disk catch-up runs buffer briefly and drain
 *   strictly with `entry.seq > lastSentSeq`, eliminating both gaps and duplicate entries across reconnects.
 * - **Coalescing:** live chunks of the same stream kind/role join into one delta and rapid committed
 *   entries batch within a fixed leading-edge window (`coalesceMs`, default 50 ms) so 200 updates/s
 *   collapse to ~20 SSE frames/s while staying well under 150 ms p95 latency.
 * - **Backpressure:** when a slow reader fills the socket/queue beyond `maxBufferBytes` (default 256 KB,
 *   strictly under 1 MB) or stays paused past `stallEvictMs` (default 5 s) without draining, buffered
 *   frames drop immediately, one `event: gap` (`{"gap": true, "from": n}`) is emitted, the stream
 *   detaches from the hub so neither the agent nor sibling readers slow down, and the response ends
 *   cleanly for transcript catch-up.
 * - **Replacement:** when the same viewer exceeds `maxStreamsPerSeat` on a seat, {@link #replace}
 *   detaches the oldest stream immediately and emits one final `event: replaced`
 *   (`{"replaced": true, "seatId": ..., "sessionId": ...}`) before ending the response so the
 *   superseded reader knows not to reconnect automatically.
 * - **Keep-alive:** a quiet stream writes `:hb\n\n` every `heartbeatMs` (default 20 s); dead or
 *   stalled sockets free their hub slot within `heartbeatMs + stallEvictMs` (default 25 s).
 * @class Neo.ai.services.fleet.acp.SeatStream
 * @extends Neo.core.Base
 */
class SeatStream extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.SeatStream'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.SeatStream',
        /**
         * Last transcript sequence number the client already holds; replay begins at `after + 1`.
         * @member {Number} after=0
         */
        after: 0,
        /**
         * Leading-edge coalescing window in milliseconds (default 50 ms).
         * @member {Number} coalesceMs=50
         */
        coalesceMs: DEFAULT_COALESCE_MS,
        /**
         * Exact allowlisted CORS origin echoed with `Vary: Origin`, or `null`.
         * @member {String|null} corsOrigin=null
         */
        corsOrigin: null,
        /**
         * Optional session identifier parsed from a session-qualified cursor (`<sessionId>:<seq>`).
         * Used to prevent applying a prior session's sequence number after a live seat rotates sessions.
         * @member {String|null} cursorSessionId=null
         */
        cursorSessionId: null,
        /**
         * Quiet-stream keep-alive interval in milliseconds (default 20 s).
         * @member {Number} heartbeatMs=20000
         */
        heartbeatMs: DEFAULT_HEARTBEAT_MS,
        /**
         * Maximum buffered bytes permitted for this slow reader before emitting a gap and detaching.
         * @member {Number} maxBufferBytes=262144
         */
        maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
        /**
         * Byte threshold that flushes an active coalescing batch before the window expires.
         * @member {Number} maxCoalesceBytes=65536
         */
        maxCoalesceBytes: DEFAULT_MAX_COALESCE_BYTES,
        /**
         * Clock injection seam for deterministic timing tests.
         * @member {Function} now=Date.now
         */
        now: Date.now,
        /**
         * Hub detachment callback invoked idempotently once when this stream detaches or destroys.
         * @member {Function|null} onDetach=null
         */
        onDetach: null,
        /**
         * Optional HTTP request paired with {@link #res} for early abort observation.
         * @member {Object|null} req=null
         */
        req: null,
        /**
         * Node `http.ServerResponse`-shaped writable converted into an SSE stream.
         * @member {Object|null} res=null
         */
        res: null,
        /**
         * Seat identifier this stream follows.
         * @member {String|null} seatId=null
         */
        seatId: null,
        /**
         * Optional explicit ACP session identifier; when `null`, follows the seat's active or newest session.
         * @member {String|null} sessionId=null
         */
        sessionId: null,
        /**
         * Stalled-drain watchdog and post-eviction grace window (ms) before force-destroying a wedged socket.
         * @member {Number} stallEvictMs=5000
         */
        stallEvictMs: DEFAULT_STALL_EVICT_MS,
        /**
         * Disk directory containing this seat's `.jsonl` transcripts for catch-up reads.
         * @member {String|null} transcriptDir=null
         */
        transcriptDir: null,
        /**
         * Admission-derived viewer stream key owning this subscription.
         * @member {String|null} viewerKey=null
         */
        viewerKey: null
    }

    /**
     * Resolved ACP session id currently being streamed.
     * @member {String|null} activeSessionId=null
     */
    activeSessionId = null
    /**
     * True while asynchronous disk catch-up is running; incoming live items queue in {@link #liveCatchupBuffer}.
     * @member {Boolean} catchingUp=false
     * @protected
     */
    catchingUp = false
    /**
     * Resolver for an active catch-up backpressure wait, woken on response drain, overflow, or destroy.
     * @member {Function|null} catchupDrainWake=null
     * @protected
     */
    catchupDrainWake = null
    /**
     * Approximate UTF-8 byte count accumulated in {@link #coalescedItems}.
     * @member {Number} coalescedBytes=0
     * @protected
     */
    coalescedBytes = 0
    /**
     * Ordered items collected during the current coalescing window.
     * @member {Array<Object>} coalescedItems=[]
     * @protected
     */
    coalescedItems = []
    /**
     * Active leading-edge coalescing flush timer.
     * @member {*|null} coalesceTimer=null
     * @protected
     */
    coalesceTimer = null
    /**
     * Whether {@link #onDetach} has already fired for this stream.
     * @member {Boolean} detached=false
     * @protected
     */
    detached = false
    /**
     * Active drain watchdog armed while {@link #paused} is true; evicts stalled peers that never drain.
     * @member {*|null} drainStallTimer=null
     * @protected
     */
    drainStallTimer = null
    /**
     * Active quiet-stream heartbeat timer.
     * @member {*|null} heartbeatTimer=null
     * @protected
     */
    heartbeatTimer = null
    /**
     * Highest committed transcript sequence number emitted (or skipped via `after`) for {@link #activeSessionId}.
     * @member {Number} lastSentSeq=0
     */
    lastSentSeq = 0
    /**
     * Per-session committed sequence watermarks so queued, replayed, and live frames stay
     * strictly session-scoped across rotations.
     * @member {Map<String, Number>} lastSentSeqBySession
     * @protected
     */
    lastSentSeqBySession = null
    /**
     * Timestamp (ms) of the last byte written to {@link #res}.
     * @member {Number} lastWriteAt=0
     * @protected
     */
    lastWriteAt = 0
    /**
     * Live items received while disk catch-up is still in flight.
     * @member {Array<Object>} liveCatchupBuffer=[]
     * @protected
     */
    liveCatchupBuffer = []
    /**
     * Approximate UTF-8 bytes held in {@link #liveCatchupBuffer}.
     * @member {Number} liveCatchupBytes=0
     * @protected
     */
    liveCatchupBytes = 0
    /**
     * True once backpressure overflow triggered a `gap` frame and detached this stream.
     * @member {Boolean} overflowed=false
     */
    overflowed = false
    /**
     * True while {@link #res} returned `false` on write and has not yet emitted `drain`.
     * @member {Boolean} paused=false
     * @protected
     */
    paused = false
    /**
     * Approximate UTF-8 bytes queued in {@link #pendingQueue} waiting for `drain`.
     * @member {Number} pendingBytes=0
     * @protected
     */
    pendingBytes = 0
    /**
     * Serialized SSE frames queued while {@link #paused} is true.
     * @member {Array<{bytes: Number, frameStr: String, fromSeq: Number|null}>} pendingQueue=[]
     * @protected
     */
    pendingQueue = []
    /**
     * True once a newer stream from the same viewer superseded this stream with a `replaced` frame.
     * @member {Boolean} replaced=false
     */
    replaced = false
    /**
     * Underlying socket captured at {@link #start} so abrupt socket close/error tears down cleanly.
     * @member {Object|null} socket=null
     * @protected
     */
    socket = null
    /**
     * Active post-eviction socket teardown timer for wedged peers that never finish closing.
     * @member {*|null} stallTimer=null
     * @protected
     */
    stallTimer = null

    /**
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);

        let me = this;

        me.lastSentSeq          = Number.isInteger(me.after) && me.after > 0 ? me.after : 0;
        me.lastSentSeqBySession = new Map();
        me.onDrain              = me.onDrain.bind(me);
        me.onResponseClose      = me.onResponseClose.bind(me)
    }

    /**
     * @summary Formats one SSE `id:` value as `<sessionId>:<seq>` when a session id is known,
     * falling back to bare `<seq>` only when no session id exists.
     * @param {String|null} sessionId
     * @param {Number}      seq
     * @returns {String}
     * @protected
     */
    formatEventId(sessionId, seq) {
        return sessionId ? `${sessionId}:${seq}` : String(seq)
    }

    /**
     * @summary Returns the highest sequence number already delivered (or skipped) for `sessionId`.
     * @param {String|null} sessionId
     * @returns {Number}
     * @protected
     */
    getLastSentSeq(sessionId) {
        if (!sessionId) return this.lastSentSeq;

        return this.lastSentSeqBySession.get(sessionId) ?? 0
    }

    /**
     * @summary Advances the per-session delivered sequence watermark monotonically.
     * @param {String|null} sessionId
     * @param {Number}      seq
     * @protected
     */
    setLastSentSeq(sessionId, seq) {
        if (!Number.isInteger(seq) || seq < 0) return;

        if (sessionId) {
            const current = this.lastSentSeqBySession.get(sessionId) ?? 0;

            if (seq > current) {
                this.lastSentSeqBySession.set(sessionId, seq)
            }
        }

        if (!sessionId || sessionId === this.activeSessionId) {
            this.lastSentSeq = sessionId ? (this.lastSentSeqBySession.get(sessionId) ?? 0) : Math.max(this.lastSentSeq, seq)
        }
    }

    /**
     * @summary Arms the bounded drain watchdog when writes pause so a stalled or half-open socket
     * that never emits `drain` detaches within {@link #stallEvictMs} even on quiet streams.
     * @protected
     */
    armDrainStallTimer() {
        let me = this;

        if (me.drainStallTimer !== null || me.stallEvictMs <= 0 || me.isTerminated()) return;

        me.drainStallTimer = setTimeout(() => {
            me.drainStallTimer = null;

            if (me.isTerminated() || !me.paused) return;

            const firstQueued = me.pendingQueue.find(item => Number.isInteger(item.fromSeq))?.fromSeq;

            me.triggerGap(firstQueued ?? (me.lastSentSeq + 1))
        }, me.stallEvictMs);

        me.drainStallTimer.unref?.()
    }

    /**
     * @summary Clears the active drain watchdog once the response drains or terminates.
     * @protected
     */
    clearDrainStallTimer() {
        let me = this;

        if (me.drainStallTimer !== null) {
            clearTimeout(me.drainStallTimer);
            me.drainStallTimer = null
        }
    }

    /**
     * @summary Clears all active timers on this stream.
     * @protected
     */
    clearTimers() {
        let me = this;

        if (me.coalesceTimer !== null) {
            clearTimeout(me.coalesceTimer);
            me.coalesceTimer = null
        }

        me.clearDrainStallTimer();

        if (me.heartbeatTimer !== null) {
            clearTimeout(me.heartbeatTimer);
            me.heartbeatTimer = null
        }

        if (me.stallTimer !== null) {
            clearTimeout(me.stallTimer);
            me.stallTimer = null
        }
    }

    /**
     * @summary Returns whether this stream has already entered a terminal state (`destroyed`,
     * `overflowed`, or `replaced`).
     * @returns {Boolean}
     * @protected
     */
    isTerminated() {
        return this.isDestroyed || this.overflowed || this.replaced
    }

    /**
     * @summary Detaches this stream from its owning hub exactly once so cap slots and listeners release immediately.
     */
    detachFromHub() {
        let me = this;

        if (me.detached) return;

        me.detached = true;

        const callback = me.onDetach;

        me.onDetach = null;

        try {
            callback?.(me)
        } catch {/* detachment cleanup is best-effort */}
    }

    /**
     * @summary Tears down timers, buffers, response listeners, and hub membership idempotently.
     * Invoked automatically when the underlying HTTP response closes or errors.
     * @param {...*} args
     */
    destroy(...args) {
        let me         = this,
            {req, res} = me;

        if (me.isDestroyed) return;

        me.clearTimers();
        me.detachFromHub();
        me.notifyCatchupDrain();

        me.coalescedItems    = [];
        me.coalescedBytes    = 0;
        me.liveCatchupBuffer = [];
        me.liveCatchupBytes  = 0;
        me.pendingQueue      = [];
        me.pendingBytes      = 0;
        me.catchingUp        = false;
        me.paused            = false;

        if (me.socket) {
            me.socket.removeListener?.('close', me.onResponseClose);
            me.socket.removeListener?.('error', me.onResponseClose);
            me.socket = null
        }

        if (res) {
            res.removeListener?.('close', me.onResponseClose);
            res.removeListener?.('error', me.onResponseClose);
            res.removeListener?.('drain', me.onDrain);
            res.socket?.removeListener?.('close', me.onResponseClose);
            res.socket?.removeListener?.('error', me.onResponseClose);

            if (!res.writableEnded && !res.destroyed) {
                try {
                    res.end()
                } catch {
                    try {
                        res.destroy?.()
                    } catch {/* closing an already-broken socket is best-effort */}
                }
            }
        }

        if (req) {
            req.removeListener?.('aborted', me.onResponseClose)
        }

        me.req = null;
        me.res = null;

        super.destroy(...args)
    }

    /**
     * @summary Arms the leading-edge coalescing timer if not already scheduled.
     * @protected
     */
    ensureCoalesceTimer() {
        let me = this;

        if (me.coalesceTimer !== null || me.isTerminated()) return;

        if (me.coalesceMs <= 0) {
            me.flushCoalesced();
            return
        }

        me.coalesceTimer = setTimeout(() => {
            me.coalesceTimer = null;
            me.flushCoalesced()
        }, me.coalesceMs);

        me.coalesceTimer.unref?.()
    }

    /**
     * @summary Starts the exact keep-alive heartbeat timer for quiet streams, destroying dead
     * responses immediately and bounding silent-peer probing strictly within {@link #heartbeatMs}.
     * @protected
     */
    ensureHeartbeat() {
        let me = this;

        if (me.heartbeatTimer !== null || me.heartbeatMs <= 0 || me.isTerminated()) return;

        const schedule = () => {
            if (me.isTerminated() || me.heartbeatMs <= 0) return;

            const
                elapsed = me.now() - me.lastWriteAt,
                delay   = me.catchingUp
                    ? Math.max(10, Math.min(me.heartbeatMs, 1_000))
                    : Math.max(10, me.heartbeatMs - elapsed);

            me.heartbeatTimer = setTimeout(() => {
                me.heartbeatTimer = null;

                if (me.isTerminated()) return;

                if (isResponseDead(me.res)) {
                    me.destroy();
                    return
                }

                if (!me.catchingUp && me.now() - me.lastWriteAt >= me.heartbeatMs) {
                    me.writeRaw(HEARTBEAT_COMMENT, null)
                }

                schedule()
            }, delay);

            me.heartbeatTimer.unref?.()
        };

        schedule()
    }

    /**
     * @summary Flushes all coalesced live items in arrival order as minimal SSE frames.
     */
    flushCoalesced() {
        let me = this;

        if (me.coalesceTimer !== null) {
            clearTimeout(me.coalesceTimer);
            me.coalesceTimer = null
        }

        if (me.isTerminated() || me.coalescedItems.length === 0) return;

        const items = me.coalescedItems;

        me.coalescedItems = [];
        me.coalescedBytes = 0;

        for (const item of items) {
            if (me.isTerminated()) return;

            if (item.type === 'entries') {
                me.sendEntriesFrame(item.entries, item.sessionId)
            } else if (item.type === 'chunk') {
                me.sendEvent('chunk', {
                    ...(item.author ? {author: item.author} : {}),
                    baseSeq   : item.baseSeq,
                    ...(item.blocks.length ? {blocks: item.blocks} : {}),
                    chunkCount: item.chunkCount,
                    ...(item.id != null ? {id: item.id} : {}),
                    kind  : item.kind,
                    offset: item.offset,
                    ...(item.replayed ? {replayed: true} : {}),
                    ...(item.reset    ? {reset: true}    : {}),
                    role     : item.role,
                    seatId   : me.seatId,
                    sessionId: item.sessionId,
                    ...(item.source ? {source: item.source} : {}),
                    text    : item.text,
                    totalLen: item.totalLen,
                    turn    : item.turn
                }, null, me.getLastSentSeq(item.sessionId) + 1)
            } else if (item.type === 'toolProgress') {
                me.sendEvent('tool', {
                    baseSeq  : item.baseSeq,
                    ...(item.replayed ? {replayed: true} : {}),
                    seatId   : me.seatId,
                    sessionId: item.sessionId,
                    tool     : item.tool,
                    turn     : item.turn
                }, null, me.getLastSentSeq(item.sessionId) + 1)
            } else if (item.type === 'planProgress') {
                me.sendEvent('plan', {
                    baseSeq: item.baseSeq,
                    ...(item.planType === 'markdown'
                        ? {
                            content : item.content ?? '',
                            ...(item.path != null ? {path: item.path} : {}),
                            planType: 'markdown'
                        }
                        : {entries: item.entries ?? []}),
                    ...(item.planId != null ? {planId: item.planId} : {}),
                    ...(item.replayed ? {replayed: true} : {}),
                    seatId   : me.seatId,
                    sessionId: item.sessionId,
                    turn     : item.turn
                }, null, me.getLastSentSeq(item.sessionId) + 1)
            }
        }
    }

    /**
     * @summary Returns whether an incoming event's `sessionId` matches this stream's bound session.
     * Unpinned streams accept rotations without clobbering prior sessions' sequence watermarks.
     * @param {String|null} sessionId
     * @returns {Boolean}
     * @protected
     */
    matchesSession(sessionId) {
        let me = this;

        if (!sessionId) return true;

        if (me.sessionId) {
            return sessionId === me.sessionId
        }

        if (me.catchingUp) {
            return true
        }

        if (!me.activeSessionId || sessionId !== me.activeSessionId) {
            me.activeSessionId = sessionId;
            me.lastSentSeq     = me.getLastSentSeq(sessionId)
        }

        return true
    }

    /**
     * @summary Resumes draining queued SSE frames when the underlying socket regains capacity.
     * @protected
     */
    onDrain() {
        let me = this;

        if (me.isTerminated()) return;

        if (isResponseDead(me.res)) {
            me.destroy();
            return
        }

        me.paused = false;
        me.clearDrainStallTimer();

        while (me.pendingQueue.length > 0) {
            const next = me.pendingQueue.shift();

            me.pendingBytes -= next.bytes;

            let ok;

            try {
                ok             = me.writeChunk(me.res, next.frameStr);
                me.lastWriteAt = me.now()
            } catch {
                me.destroy();
                return
            }

            if (me.isTerminated()) return;

            if (!ok) {
                me.paused = true;
                me.armDrainStallTimer();
                me.res.once?.('drain', me.onDrain);
                return
            }
        }

        me.notifyCatchupDrain()
    }

    /**
     * @summary Wakes an active catch-up backpressure wait after socket drain, overflow, or teardown.
     * @protected
     */
    notifyCatchupDrain() {
        const wake = this.catchupDrainWake;

        this.catchupDrainWake = null;
        wake?.()
    }

    /**
     * @summary Handles HTTP response close, error, or request abort by destroying this stream.
     * @protected
     */
    onResponseClose() {
        this.destroy()
    }

    /**
     * @summary Accepts one live in-flight text/block chunk from the seat's transcript.
     * @param {Object} data
     */
    pushChunk(data) {
        let me = this;

        if (me.isTerminated() || !data) return;
        if (!me.matchesSession(data.sessionId)) return;

        if (me.catchingUp) {
            me.queueDuringCatchup({data, type: 'chunk'}, Buffer.byteLength(data.text ?? '', 'utf8') + 128);
            return
        }

        const
            chunkSession = data.sessionId ?? me.activeSessionId,
            chunkBaseSeq = data.baseSeq ?? me.getLastSentSeq(chunkSession),
            chunkId      = data.id ?? null,
            chunkSource  = data.promptSource ?? null,
            dataBlocks   = Array.isArray(data.blocks) ? data.blocks : (data.block ? [data.block] : []),
            text         = typeof data.text === 'string' ? data.text : '',
            last         = me.coalescedItems.at(-1);

        if (
            last &&
            last.type      === 'chunk' &&
            last.author    === (data.author ?? null) &&
            last.id        === chunkId &&
            last.kind      === data.kind &&
            last.role      === (data.role ?? null) &&
            last.sessionId === chunkSession &&
            last.source    === chunkSource &&
            last.baseSeq   === chunkBaseSeq &&
            last.replayed  === Boolean(data.replayed) &&
            !last.reset &&
            !data.reset
        ) {
            last.text       += text;
            last.totalLen    = data.totalLen ?? (last.offset + last.text.length);
            last.chunkCount += 1;
            if (dataBlocks.length) last.blocks.push(...dataBlocks)
        } else {
            me.coalescedItems.push({
                author    : data.author ?? null,
                baseSeq   : chunkBaseSeq,
                blocks    : [...dataBlocks],
                chunkCount: 1,
                id        : chunkId,
                kind      : data.kind ?? 'message',
                offset    : data.offset ?? 0,
                replayed  : Boolean(data.replayed),
                reset     : Boolean(data.reset),
                role      : data.role ?? null,
                sessionId : chunkSession,
                source    : chunkSource,
                text,
                totalLen  : data.totalLen ?? text.length,
                turn      : data.turn ?? 0,
                type      : 'chunk'
            })
        }

        me.coalescedBytes += Buffer.byteLength(text, 'utf8') + (dataBlocks.length ? dataBlocks.length * 256 : 32);

        if (me.coalescedBytes >= me.maxCoalesceBytes) {
            me.flushCoalesced()
        } else {
            me.ensureCoalesceTimer()
        }
    }

    /**
     * @summary Accepts one newly persisted durable transcript entry with monotonic `seq`.
     * @param {Object} entry
     */
    pushEntry(entry) {
        let me = this;

        if (me.isTerminated() || !entry || !Number.isInteger(entry.seq)) return;
        if (!me.matchesSession(entry.sessionId)) return;

        if (me.catchingUp) {
            me.queueDuringCatchup({entry, type: 'entry'}, Buffer.byteLength(JSON.stringify(entry), 'utf8'));
            return
        }

        const entrySession = entry.sessionId ?? me.activeSessionId;

        if (entry.seq <= me.getLastSentSeq(entrySession)) return;

        const
            entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8'),
            last       = me.coalescedItems.at(-1);

        if (last && last.type === 'entries' && last.sessionId === entrySession) {
            if (entry.seq > last.toSeq) {
                last.entries.push(entry);
                last.toSeq = entry.seq
            }
        } else {
            me.coalescedItems.push({
                entries  : [entry],
                fromSeq  : entry.seq,
                sessionId: entrySession,
                toSeq    : entry.seq,
                type     : 'entries'
            })
        }

        me.coalescedBytes += entryBytes;

        if (me.coalescedBytes >= me.maxCoalesceBytes) {
            me.flushCoalesced()
        } else {
            me.ensureCoalesceTimer()
        }
    }

    /**
     * @summary Accepts one live in-flight plan update, collapsing repeats within the same session and window.
     * @param {Object} data
     */
    pushPlanProgress(data) {
        let me = this;

        if (me.isTerminated() || !data) return;
        if (!me.matchesSession(data.sessionId)) return;

        if (me.catchingUp) {
            me.queueDuringCatchup({data, type: 'planProgress'}, 256);
            return
        }

        const
            targetSession = data.sessionId ?? me.activeSessionId,
            planKey       = data.planId ?? '__default__',
            existingIndex = me.coalescedItems.findIndex(item =>
                item.type === 'planProgress' &&
                item.sessionId === targetSession &&
                (item.planId ?? '__default__') === planKey
            );

        if (existingIndex !== -1) {
            me.coalescedItems.splice(existingIndex, 1)
        }

        me.coalescedItems.push({
            baseSeq  : data.baseSeq ?? me.getLastSentSeq(targetSession),
            ...(data.planType === 'markdown'
                ? {
                    content : data.content ?? '',
                    ...(data.path != null ? {path: data.path} : {}),
                    planType: 'markdown'
                }
                : {entries: data.entries ?? [], planType: data.planType ?? 'items'}),
            ...(data.planId != null ? {planId: data.planId} : {}),
            replayed : Boolean(data.replayed),
            sessionId: targetSession,
            turn     : data.turn ?? 0,
            type     : 'planProgress'
        });

        me.coalescedBytes += 256;
        me.ensureCoalesceTimer()
    }

    /**
     * @summary Accepts one live in-flight tool-call progress frame, collapsing repeats by `(sessionId, toolCallId)`.
     * @param {Object} data
     */
    pushToolProgress(data) {
        let me = this;

        if (me.isTerminated() || !data?.tool) return;
        if (!me.matchesSession(data.sessionId)) return;

        if (me.catchingUp) {
            me.queueDuringCatchup({data, type: 'toolProgress'}, 256);
            return
        }

        const
            targetSession = data.sessionId ?? me.activeSessionId,
            toolCallId    = data.tool.toolCallId,
            existingIndex = me.coalescedItems.findIndex(item =>
                item.type === 'toolProgress' &&
                item.sessionId === targetSession &&
                item.tool?.toolCallId === toolCallId
            );

        if (existingIndex !== -1) {
            me.coalescedItems.splice(existingIndex, 1)
        }

        me.coalescedItems.push({
            baseSeq  : data.baseSeq ?? me.getLastSentSeq(targetSession),
            replayed : Boolean(data.replayed),
            sessionId: targetSession,
            tool     : data.tool,
            turn     : data.turn ?? 0,
            type     : 'toolProgress'
        });

        me.coalescedBytes += 256;
        me.ensureCoalesceTimer()
    }

    /**
     * @summary Buffers live events arriving during asynchronous disk catch-up under the backpressure cap.
     * @param {Object} item
     * @param {Number} bytes
     * @protected
     */
    queueDuringCatchup(item, bytes) {
        let me = this;

        if (me.liveCatchupBytes + bytes > me.maxBufferBytes) {
            const
                firstEntry = me.liveCatchupBuffer.find(queued => queued.type === 'entry')?.entry,
                fromSeq    = firstEntry?.seq ?? (item.type === 'entry' ? item.entry.seq : me.lastSentSeq + 1);

            me.triggerGap(Math.max(me.lastSentSeq + 1, fromSeq));
            return
        }

        me.liveCatchupBuffer.push(item);
        me.liveCatchupBytes += bytes
    }

    /**
     * @summary Drains all persisted entries on disk for `sessionId` strictly above its watermark,
     * yielding between storage pages and invoking `onBatch` for each delivered batch.
     * @param {String}   sessionId
     * @param {Function} [onBatch]
     * @returns {Promise<void>}
     * @protected
     */
    async catchupSessionFromDisk(sessionId, onBatch=null) {
        let me  = this,
            dir = me.transcriptDir;

        if (!dir || !sessionId) return;

        for (;;) {
            if (me.isTerminated()) return;

            const
                after = me.getLastSentSeq(sessionId),
                page  = readTranscript({after, agentId: me.seatId, dir, sessionId}),
                fresh = (page.entries ?? []).filter(entry => entry.seq > after);

            if (fresh.length === 0) break;

            onBatch?.(fresh);

            const frames = me.splitEntriesFrames(fresh, sessionId);

            for (const frame of frames) {
                if (me.isTerminated()) return;

                const ready = await me.waitForCatchupCapacity(frame.bytes, frame.fromSeq, frame.allowOversizeSingle);

                if (!ready || me.isTerminated()) return;

                const ok = me.writeRaw(frame.frameStr, frame.fromSeq, {allowOversizeSingle: frame.allowOversizeSingle});

                if (!ok) return;

                me.setLastSentSeq(sessionId, frame.toSeq)
            }

            if (me.isTerminated()) return;
            if (!page.hasMore) break;

            await new Promise(resolve => setImmediate(resolve))
        }
    }

    /**
     * @summary Replays missed entries from the durable JSONL transcript on disk (including any unread
     * tail of a prior session when an unpinned reader reconnects across a rotation), reconciles open
     * in-flight text, tools, and plan from `openSnapshot`, and drains live arrivals strictly above
     * each session's watermark without gaps or duplicates.
     * @param {Object|null} openSnapshot In-flight transcript snapshot captured at stream open.
     * @returns {Promise<void>}
     * @protected
     */
    async runCatchup(openSnapshot=null) {
        let me = this;

        try {
            const
                initialSession      = me.activeSessionId,
                committedPlanMaxSeq = new Map(),
                committedToolMaxSeq = new Map(),
                snapshotSession     = openSnapshot?.sessionId ?? null,
                snapshotBaseSeq     = openSnapshot?.baseSeq ?? 0,
                recordDiskBatch     = (sessionId, fresh) => {
                    for (const entry of fresh) {
                        if (entry.kind === 'tool_call' && entry.toolCallId) {
                            const key = `${sessionId}:${entry.toolCallId}`;

                            if (entry.seq > (committedToolMaxSeq.get(key) ?? 0)) {
                                committedToolMaxSeq.set(key, entry.seq)
                            }
                        }
                        if (entry.kind === 'plan') {
                            const planKey = `${sessionId}:${entry.planId ?? '__default__'}`;

                            if (entry.seq > (committedPlanMaxSeq.get(planKey) ?? 0)) {
                                committedPlanMaxSeq.set(planKey, entry.seq)
                            }
                            if (entry.seq > (committedPlanMaxSeq.get(`${sessionId}:__any__`) ?? 0)) {
                                committedPlanMaxSeq.set(`${sessionId}:__any__`, entry.seq)
                            }
                        }
                    }
                };

            // If an unpinned reader reconnected with a cursor from an earlier session A after the seat
            // rotated to B, finish A's unread tail first so rotation while disconnected loses zero rows.
            if (!me.sessionId && me.cursorSessionId && initialSession && me.cursorSessionId !== initialSession) {
                await me.catchupSessionFromDisk(me.cursorSessionId, fresh => recordDiskBatch(me.cursorSessionId, fresh));
                if (me.isTerminated()) return
            }

            if (initialSession) {
                await me.catchupSessionFromDisk(initialSession, fresh => recordDiskBatch(initialSession, fresh));
                if (me.isTerminated()) return
            }

            const queued = me.liveCatchupBuffer;

            me.liveCatchupBuffer = [];
            me.liveCatchupBytes  = 0;
            me.catchingUp        = false;

            // Reconcile open in-flight buffers (text streams, pending tools, pending plans) for the
            // session captured at join, letting durable commits or newer queued progress win.
            if (openSnapshot && snapshotSession && snapshotSession === initialSession) {
                const
                    supersededStream = me.getLastSentSeq(snapshotSession) > snapshotBaseSeq ||
                        queued.some(item =>
                            item.type === 'entry' &&
                            (item.entry.sessionId ?? snapshotSession) === snapshotSession &&
                            item.entry.seq > snapshotBaseSeq
                        ),
                    queuedPlanKeys   = new Set(),
                    queuedToolIds    = new Set(),
                    openStreams      = Array.isArray(openSnapshot.openStreams)
                        ? openSnapshot.openStreams
                        : (openSnapshot.openStream ? [openSnapshot.openStream] : []),
                    openPlans        = Array.isArray(openSnapshot.openPlans)
                        ? openSnapshot.openPlans
                        : (openSnapshot.openPlan ? [openSnapshot.openPlan] : []);

                for (const item of queued) {
                    if (item.type === 'toolProgress' && (item.data.sessionId ?? snapshotSession) === snapshotSession && item.data.tool?.toolCallId) {
                        queuedToolIds.add(item.data.tool.toolCallId)
                    } else if (item.type === 'entry' && (item.entry.sessionId ?? snapshotSession) === snapshotSession &&
                        item.entry.kind === 'tool_call' && item.entry.toolCallId) {
                        queuedToolIds.add(item.entry.toolCallId)
                    } else if (item.type === 'planProgress' && (item.data.sessionId ?? snapshotSession) === snapshotSession) {
                        queuedPlanKeys.add(item.data.planId ?? '__default__')
                    } else if (item.type === 'entry' && (item.entry.sessionId ?? snapshotSession) === snapshotSession &&
                        item.entry.kind === 'plan' && item.entry.seq > snapshotBaseSeq) {
                        queuedPlanKeys.add(item.entry.planId ?? '__default__')
                    }
                }

                if (!supersededStream) {
                    for (const stream of openStreams) {
                        if (me.isTerminated()) return;
                        if (!stream || (!stream.text && !stream.blocks?.length)) continue;

                        me.sendEvent('chunk', {
                            ...(stream.author ? {author: stream.author} : {}),
                            baseSeq   : snapshotBaseSeq,
                            ...(stream.blocks?.length ? {blocks: stream.blocks} : {}),
                            chunkCount: stream.chunkCount ?? 1,
                            ...(stream.id != null ? {id: stream.id} : {}),
                            kind  : stream.kind,
                            offset: 0,
                            ...(stream.replayed ? {replayed: true} : {}),
                            reset    : true,
                            role     : stream.role ?? null,
                            seatId   : me.seatId,
                            sessionId: snapshotSession,
                            ...(stream.source ? {source: stream.source} : {}),
                            text    : stream.text ?? '',
                            totalLen: (stream.text ?? '').length,
                            turn    : openSnapshot.turn ?? 0
                        }, null, me.getLastSentSeq(snapshotSession) + 1)
                    }
                }

                for (const tool of openSnapshot.openTools ?? []) {
                    if (me.isTerminated()) return;
                    if (tool?.toolCallId && (committedToolMaxSeq.has(`${snapshotSession}:${tool.toolCallId}`) || queuedToolIds.has(tool.toolCallId))) continue;

                    me.sendEvent('tool', {
                        baseSeq  : snapshotBaseSeq,
                        ...(tool?.replayed ? {replayed: true} : {}),
                        seatId   : me.seatId,
                        sessionId: snapshotSession,
                        tool,
                        turn     : openSnapshot.turn ?? 0
                    }, null, me.getLastSentSeq(snapshotSession) + 1)
                }

                for (const plan of openPlans) {
                    if (me.isTerminated()) return;
                    if (!plan) continue;

                    const
                        planKey        = plan.planId ?? '__default__',
                        committedAfter = (committedPlanMaxSeq.get(`${snapshotSession}:${planKey}`) ?? 0) > snapshotBaseSeq;

                    if (committedAfter || queuedPlanKeys.has(planKey)) continue;

                    me.sendEvent('plan', {
                        baseSeq: snapshotBaseSeq,
                        ...(plan.planType === 'markdown'
                            ? {
                                content : plan.content ?? '',
                                ...(plan.path != null ? {path: plan.path} : {}),
                                planType: 'markdown'
                            }
                            : {entries: plan.entries ?? []}),
                        ...(plan.planId != null ? {planId: plan.planId} : {}),
                        ...(plan.replayed ? {replayed: true} : {}),
                        seatId   : me.seatId,
                        sessionId: snapshotSession,
                        turn     : openSnapshot.turn ?? 0
                    }, null, me.getLastSentSeq(snapshotSession) + 1)
                }
            }

            for (const item of queued) {
                if (me.isTerminated()) return;

                if (item.type === 'entry') {
                    const entrySession = item.entry.sessionId ?? me.activeSessionId;

                    if (entrySession && entrySession !== initialSession && item.entry.seq > me.getLastSentSeq(entrySession) + 1) {
                        me.flushCoalesced();
                        await me.catchupSessionFromDisk(entrySession, fresh => recordDiskBatch(entrySession, fresh));
                        if (me.isTerminated()) return
                    }

                    me.pushEntry(item.entry)
                } else if (item.type === 'chunk') {
                    const
                        itemSession = item.data.sessionId ?? me.activeSessionId,
                        itemBaseSeq = item.data.baseSeq ?? 0;

                    if (me.getLastSentSeq(itemSession) > itemBaseSeq) continue;

                    me.pushChunk(item.data)
                } else if (item.type === 'toolProgress') {
                    const
                        itemSession = item.data.sessionId ?? me.activeSessionId,
                        itemBaseSeq = item.data.baseSeq ?? 0,
                        toolCallId  = item.data.tool?.toolCallId;

                    if (toolCallId && (committedToolMaxSeq.get(`${itemSession}:${toolCallId}`) ?? 0) > itemBaseSeq) continue;

                    me.pushToolProgress(item.data)
                } else if (item.type === 'planProgress') {
                    const
                        itemSession = item.data.sessionId ?? me.activeSessionId,
                        itemBaseSeq = item.data.baseSeq ?? 0,
                        planKey     = item.data.planId ?? '__default__';

                    if ((committedPlanMaxSeq.get(`${itemSession}:${planKey}`) ?? 0) > itemBaseSeq) continue;

                    me.pushPlanProgress(item.data)
                }
            }

            me.flushCoalesced()
        } catch {
            me.destroy()
        }
    }

    /**
     * @summary Emits deduplicated committed entries for `sessionId` on the live push path, splitting
     * batches by encoded SSE wire byte length and advancing the per-session watermark per emitted frame.
     * @param {Object[]}    entries
     * @param {String|null} sessionId
     * @protected
     */
    sendEntriesFrame(entries, sessionId) {
        let me            = this,
            targetSession = sessionId ?? me.activeSessionId,
            frames        = me.splitEntriesFrames(entries, targetSession);

        for (const frame of frames) {
            if (me.isTerminated()) return;

            const ok = me.writeRaw(frame.frameStr, frame.fromSeq, {allowOversizeSingle: frame.allowOversizeSingle});

            if (!ok) return;

            me.setLastSentSeq(targetSession, frame.toSeq)
        }
    }

    /**
     * @summary Splits deduplicated committed entries for `sessionId` into wire-bounded SSE `entries` frames
     * (`<= min(DEFAULT_MAX_COALESCE_BYTES, maxBufferBytes / 2)`) while keeping any single oversize entry intact.
     * @param {Object[]}    entries
     * @param {String|null} sessionId
     * @returns {Array<{allowOversizeSingle: Boolean, bytes: Number, frameStr: String, fromSeq: Number, toSeq: Number}>}
     * @protected
     */
    splitEntriesFrames(entries, sessionId) {
        let me            = this,
            targetSession = sessionId ?? me.activeSessionId,
            fresh         = entries.filter(entry => Number.isInteger(entry?.seq) && entry.seq > me.getLastSentSeq(targetSession));

        if (fresh.length === 0) return [];

        const
            maxFrameBytes = Math.max(1024, Math.min(DEFAULT_MAX_COALESCE_BYTES, Math.floor(me.maxBufferBytes / 2))),
            frames        = [],
            pushBatch     = batch => {
                if (batch.length === 0) return;

                const
                    fromSeq = batch[0].seq,
                    toSeq   = batch.at(-1).seq,
                    id      = me.formatEventId(targetSession, toSeq),
                    payload = {
                        entries  : batch,
                        fromSeq,
                        seatId   : me.seatId,
                        sessionId: targetSession,
                        toSeq
                    },
                    frameStr = `id: ${id}\nevent: entries\ndata: ${JSON.stringify(payload)}\n\n`;

                frames.push({
                    allowOversizeSingle: batch.length === 1,
                    bytes              : Buffer.byteLength(frameStr, 'utf8'),
                    frameStr,
                    fromSeq,
                    toSeq
                })
            };

        let batch      = [],
            batchBytes = 0;

        for (const entry of fresh) {
            const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 16;

            if (batch.length > 0 && batchBytes + entryBytes + 256 > maxFrameBytes) {
                pushBatch(batch);
                batch      = [];
                batchBytes = 0
            }

            batch.push(entry);
            batchBytes += entryBytes
        }

        pushBatch(batch);
        return frames
    }

    /**
     * @summary Formats one SSE event frame and writes it under the per-stream backpressure guard.
     * @param {String}      event
     * @param {Object}      payload
     * @param {Number|null} [eventId=null]
     * @param {Number|null} [fromSeq=null] Earliest sequence number represented by this frame (for `gap`).
     * @returns {Boolean} `true` when accepted into the response/queue; `false` on overflow or close.
     * @protected
     */
    sendEvent(event, payload, eventId=null, fromSeq=null) {
        const
            idLine   = eventId !== null && eventId !== undefined ? `id: ${eventId}\n` : '',
            frameStr = `${idLine}event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;

        return this.writeRaw(frameStr, fromSeq)
    }

    /**
     * @summary Performs the synchronous SSE handshake, arms lifecycle hooks, and kicks off catch-up.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.openSnapshot=null] In-flight live transcript snapshot if attached.
     * @returns {Boolean} `true` if the SSE handshake succeeded; `false` if the response faulted at birth.
     */
    start({openSnapshot=null}={}) {
        let me    = this,
            {res} = me;

        if (me.isTerminated() || isResponseDead(res)) {
            me.destroy();
            return false
        }

        let targetSession = me.sessionId || openSnapshot?.sessionId || null;

        if (!targetSession && me.transcriptDir) {
            const listed = listTranscripts({agentId: me.seatId, dir: me.transcriptDir});

            targetSession = listed.sessions?.[0]?.sessionId ?? null
        }

        me.activeSessionId = targetSession;

        const initialAfter = Number.isInteger(me.after) && me.after > 0 ? me.after : 0;

        if (me.cursorSessionId && targetSession && me.cursorSessionId !== targetSession) {
            // Cursor belongs to a prior session; keep its watermark on that session and start the new session at 0.
            me.setLastSentSeq(me.cursorSessionId, initialAfter);
            me.lastSentSeq = 0
        } else if (targetSession) {
            me.setLastSentSeq(targetSession, initialAfter)
        } else {
            me.lastSentSeq = initialAfter
        }

        try {
            const headers = {
                'cache-control'    : 'no-cache, no-transform',
                connection         : 'keep-alive',
                'content-type'     : 'text/event-stream',
                'x-accel-buffering': 'no'
            };

            if (me.corsOrigin) {
                headers['access-control-allow-origin'] = me.corsOrigin;
                headers.vary                           = 'Origin'
            }

            res.writeHead(200, headers)
        } catch {
            me.destroy();
            return false
        }

        me.socket = res.socket ?? null;
        res.once?.('close', me.onResponseClose);
        res.once?.('error', me.onResponseClose);
        me.socket?.once?.('close', me.onResponseClose);
        me.socket?.once?.('error', me.onResponseClose);
        me.req?.once?.('aborted', me.onResponseClose);

        const readyPayload = {
            after    : me.lastSentSeq,
            seatId   : me.seatId,
            sessionId: me.activeSessionId
        };

        if (!me.writeRaw(RETRY_DIRECTIVE, null) || !me.sendEvent('ready', readyPayload, null, null)) {
            me.destroy();
            return false
        }

        me.catchingUp = true;
        me.ensureHeartbeat();

        // Catch-up begins immediately on the next microtask so openStream() returns cleanly first.
        Promise.resolve().then(() => me.runCatchup(openSnapshot));

        return true
    }

    /**
     * @summary Ends this stream because the same viewer exceeded `maxStreamsPerSeat` on this seat:
     * clears timers and queues, detaches immediately from the hub, emits one terminal `event: replaced`
     * frame so the superseded reader knows not to reconnect automatically, ends the response cleanly,
     * and arms {@link #stallEvictMs} to force-destroy wedged sockets.
     */
    replace() {
        let me = this;

        if (me.isTerminated()) return;

        me.replaced = true;
        me.terminateWithFrame(
            `event: replaced\ndata: ${JSON.stringify({replaced: true, seatId: me.seatId, sessionId: me.activeSessionId})}\n\n`
        )
    }

    /**
     * @summary Shared terminal teardown for `gap` and `replaced` eviction: clears timers and buffers,
     * detaches immediately from the hub, writes one final SSE frame, ends the response, and arms
     * {@link #stallEvictMs} to force-destroy wedged sockets.
     * @param {String} frameStr
     * @protected
     */
    terminateWithFrame(frameStr) {
        let me = this;

        me.catchingUp        = false;
        me.paused            = false;
        me.coalescedItems    = [];
        me.coalescedBytes    = 0;
        me.liveCatchupBuffer = [];
        me.liveCatchupBytes  = 0;
        me.pendingQueue      = [];
        me.pendingBytes      = 0;

        me.clearTimers();
        me.detachFromHub();
        me.notifyCatchupDrain();

        const res = me.res;

        if (!isResponseDead(res)) {
            res.removeListener?.('drain', me.onDrain);

            try {
                me.writeChunk(res, frameStr);
                if (!me.isDestroyed) {
                    res.end()
                }
            } catch {
                me.destroy();
                return
            }

            if (!me.isDestroyed && me.stallEvictMs > 0) {
                me.stallTimer = setTimeout(() => {
                    me.stallTimer = null;

                    try {
                        me.res?.destroy?.()
                    } catch {/* best-effort teardown */}

                    me.destroy()
                }, me.stallEvictMs);

                me.stallTimer.unref?.()
            }
        } else {
            me.destroy()
        }
    }

    /**
     * @summary Enforces the backpressure ceiling: drops queued frames, emits one `{"gap": true, "from": n}`
     * SSE event, detaches from the hub so the agent and sibling streams are unaffected, ends the
     * response cleanly, and arms a bounded socket-eviction fallback for peers that never drain.
     * @param {Number} fromSeq First sequence number the slow reader missed.
     * @protected
     */
    triggerGap(fromSeq) {
        let me = this;

        if (me.isTerminated()) return;

        me.overflowed = true;

        const safeFrom = Number.isInteger(fromSeq) && fromSeq > 0 ? fromSeq : me.lastSentSeq + 1;

        me.terminateWithFrame(`event: gap\ndata: ${JSON.stringify({from: safeFrom, gap: true})}\n\n`)
    }

    /**
     * @summary Waits for socket drain capacity during asynchronous disk catch-up so healthy readers
     * pace cleanly across large transcripts without tripping false slow-reader gaps, while stalled
     * readers still trigger `gap` and evict once `stallEvictMs` expires.
     * @param {Number}  frameBytes
     * @param {Number}  fromSeq
     * @param {Boolean} allowOversizeSingle
     * @returns {Promise<Boolean>}
     * @protected
     */
    async waitForCatchupCapacity(frameBytes, fromSeq, allowOversizeSingle) {
        let me        = this,
            timeoutMs = me.stallEvictMs > 0 ? me.stallEvictMs : DEFAULT_STALL_EVICT_MS,
            deadline  = me.now() + timeoutMs;

        for (;;) {
            if (me.isTerminated()) {
                return false
            }

            if (isResponseDead(me.res)) {
                me.destroy();
                return false
            }

            const
                buffered = responseBufferedBytes(me.res) + me.pendingBytes,
                canWrite = !me.paused && (
                    buffered + frameBytes <= me.maxBufferBytes ||
                    (allowOversizeSingle && buffered === 0)
                );

            if (canWrite) return true;

            const remaining = deadline - me.now();

            if (remaining <= 0) {
                me.triggerGap(fromSeq);
                return false
            }

            await new Promise(resolve => {
                let settled = false;

                const
                    socket = me.res?.socket,
                    done   = () => {
                        if (settled) return;
                        settled = true;
                        clearTimeout(timer);
                        socket?.removeListener?.('drain', done);
                        if (me.catchupDrainWake === done) me.catchupDrainWake = null;
                        resolve()
                    },
                    timer  = setTimeout(done, Math.max(1, Math.min(20, remaining)));

                timer.unref?.();
                me.catchupDrainWake = done;
                socket?.once?.('drain', done)
            })
        }
    }

    /**
     * @summary Writes one SSE chunk to `res` with an asynchronous error callback so broken pipes
     * or reset sockets tear down and release their hub slot immediately.
     * @param {Object} res
     * @param {String} chunk
     * @returns {Boolean}
     * @protected
     */
    writeChunk(res, chunk) {
        return res.write(chunk, error => {
            if (error) {
                this.destroy()
            }
        })
    }

    /**
     * @summary Writes one raw SSE frame string with strict per-stream buffer bounding.
     * When `allowOversizeSingle` is true and the response is completely drained (`!paused && buffered === 0`),
     * permits a single indivisible entry frame to write directly so healthy readers always make forward progress.
     * @param {String}      frameStr
     * @param {Number|null} fromSeq
     * @param {Object}      [options={}]
     * @param {Boolean}     [options.allowOversizeSingle=false]
     * @returns {Boolean}
     * @protected
     */
    writeRaw(frameStr, fromSeq, {allowOversizeSingle=false}={}) {
        let me    = this,
            {res} = me;

        if (me.isTerminated()) {
            return false
        }

        if (isResponseDead(res)) {
            me.destroy();
            return false
        }

        const
            bytes    = Buffer.byteLength(frameStr, 'utf8'),
            buffered = responseBufferedBytes(res) + me.pendingBytes,
            exceeds  = buffered + bytes > me.maxBufferBytes;

        if (exceeds && !(allowOversizeSingle && !me.paused && buffered === 0)) {
            const firstQueued = me.pendingQueue.find(item => Number.isInteger(item.fromSeq))?.fromSeq;

            me.triggerGap(firstQueued ?? fromSeq ?? (me.lastSentSeq + 1));
            return false
        }

        if (me.paused) {
            me.pendingQueue.push({bytes, frameStr, fromSeq});
            me.pendingBytes += bytes;
            return true
        }

        let ok;

        try {
            ok             = me.writeChunk(res, frameStr);
            me.lastWriteAt = me.now()
        } catch {
            me.destroy();
            return false
        }

        if (me.isTerminated()) {
            return false
        }

        if (!ok) {
            me.paused = true;
            me.armDrainStallTimer();
            res.once?.('drain', me.onDrain)
        }

        return true
    }
}

export default Neo.setupClass(SeatStream);
