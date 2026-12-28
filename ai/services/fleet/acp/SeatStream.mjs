import Base                               from 'neo.mjs/src/core/Base.mjs';
import {listTranscripts, readTranscript}   from './transcriptStore.mjs';

const
    DEFAULT_COALESCE_MS        = 50,
    DEFAULT_HEARTBEAT_MS       = 20_000,
    DEFAULT_MAX_BUFFER_BYTES   = 256 * 1024,
    DEFAULT_MAX_COALESCE_BYTES = 64 * 1024,
    DEFAULT_STALL_EVICT_MS     = 5_000,
    HEARTBEAT_COMMENT          = ':hb\n\n',
    RETRY_DIRECTIVE            = 'retry: 2000\n\n';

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
 * Lifecycle is bound to the HTTP response: closing or erroring the response invokes {@link #destroy},
 * clearing timers, dropping buffers, and releasing the seat/viewer slot in {@link Neo.ai.services.fleet.acp.SeatStreamHub}.
 *
 * - **Catch-up → live handoff:** commits arriving while disk catch-up runs buffer briefly and drain
 *   strictly with `entry.seq > lastSentSeq`, eliminating both gaps and duplicate entries across reconnects.
 * - **Coalescing:** live chunks of the same stream kind/role join into one delta and rapid committed
 *   entries batch within a fixed leading-edge window (`coalesceMs`, default 50 ms) so 200 updates/s
 *   collapse to ~20 SSE frames/s while staying well under 150 ms p95 latency.
 * - **Backpressure:** when a slow reader fills the socket/queue beyond `maxBufferBytes` (default 128 KB,
 *   strictly under 1 MB), buffered frames drop immediately, one `event: gap` (`{"gap": true, "from": n}`)
 *   is emitted, the stream detaches from the hub so neither the agent nor sibling readers slow down,
 *   and the response ends cleanly for transcript catch-up.
 * - **Keep-alive:** a quiet stream writes `:hb\n\n` every `heartbeatMs` (default 20 s).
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
         * Grace window (ms) after emitting `gap` + `res.end()` before force-destroying a wedged socket.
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
     * Active quiet-stream heartbeat timer.
     * @member {*|null} heartbeatTimer=null
     * @protected
     */
    heartbeatTimer = null
    /**
     * Highest committed transcript sequence number emitted (or skipped via `after`).
     * @member {Number} lastSentSeq=0
     */
    lastSentSeq = 0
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
     * Active post-gap socket eviction timer for peers that never drain.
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

        me.lastSentSeq     = Number.isInteger(me.after) && me.after > 0 ? me.after : 0;
        me.onDrain         = me.onDrain.bind(me);
        me.onResponseClose = me.onResponseClose.bind(me)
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

        if (me.heartbeatTimer !== null) {
            clearInterval(me.heartbeatTimer);
            me.heartbeatTimer = null
        }

        if (me.stallTimer !== null) {
            clearTimeout(me.stallTimer);
            me.stallTimer = null
        }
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
        let me    = this,
            {req, res} = me;

        if (me.isDestroyed) return;

        me.clearTimers();
        me.detachFromHub();

        me.coalescedItems    = [];
        me.coalescedBytes    = 0;
        me.liveCatchupBuffer = [];
        me.liveCatchupBytes  = 0;
        me.pendingQueue      = [];
        me.pendingBytes      = 0;
        me.catchingUp        = false;
        me.paused            = false;

        if (res) {
            res.removeListener?.('close', me.onResponseClose);
            res.removeListener?.('error', me.onResponseClose);
            res.removeListener?.('drain', me.onDrain);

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

        if (me.coalesceTimer !== null || me.isDestroyed || me.overflowed) return;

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
     * @summary Starts the periodic keep-alive heartbeat timer for quiet streams.
     * @protected
     */
    ensureHeartbeat() {
        let me = this;

        if (me.heartbeatTimer !== null || me.heartbeatMs <= 0 || me.isDestroyed || me.overflowed) return;

        const cadence = Math.max(10, Math.min(me.heartbeatMs, Math.floor(me.heartbeatMs / 2) || me.heartbeatMs));

        me.heartbeatTimer = setInterval(() => {
            if (me.isDestroyed || me.overflowed || me.catchingUp) return;

            if (me.now() - me.lastWriteAt >= me.heartbeatMs) {
                me.writeRaw(HEARTBEAT_COMMENT, null)
            }
        }, cadence);

        me.heartbeatTimer.unref?.()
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

        if (me.isDestroyed || me.overflowed || me.coalescedItems.length === 0) return;

        const items = me.coalescedItems;

        me.coalescedItems = [];
        me.coalescedBytes = 0;

        for (const item of items) {
            if (me.isDestroyed || me.overflowed) return;

            if (item.type === 'entries') {
                me.sendEntriesFrame(item.entries, item.sessionId)
            } else if (item.type === 'chunk') {
                me.sendEvent('chunk', {
                    baseSeq   : item.baseSeq,
                    ...(item.blocks.length ? {blocks: item.blocks} : {}),
                    chunkCount: item.chunkCount,
                    kind      : item.kind,
                    offset    : item.offset,
                    ...(item.replayed ? {replayed: true} : {}),
                    ...(item.reset    ? {reset: true}    : {}),
                    role      : item.role,
                    seatId    : me.seatId,
                    sessionId : item.sessionId,
                    text      : item.text,
                    totalLen  : item.totalLen,
                    turn      : item.turn
                }, null, me.lastSentSeq + 1)
            } else if (item.type === 'toolProgress') {
                me.sendEvent('tool', {
                    baseSeq  : item.baseSeq,
                    ...(item.replayed ? {replayed: true} : {}),
                    seatId   : me.seatId,
                    sessionId: item.sessionId,
                    tool     : item.tool,
                    turn     : item.turn
                }, null, me.lastSentSeq + 1)
            } else if (item.type === 'planProgress') {
                me.sendEvent('plan', {
                    baseSeq  : item.baseSeq,
                    entries  : item.entries,
                    ...(item.replayed ? {replayed: true} : {}),
                    seatId   : me.seatId,
                    sessionId: item.sessionId,
                    turn     : item.turn
                }, null, me.lastSentSeq + 1)
            }
        }
    }

    /**
     * @summary Returns whether an incoming event's `sessionId` matches this stream's bound session.
     * If the stream started before any session existed, binds to the first session observed.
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

        if (!me.activeSessionId) {
            me.activeSessionId = sessionId;
            return true
        }

        if (sessionId !== me.activeSessionId) {
            // Unpinned stream follows a live seat rotating to a fresh session.
            me.activeSessionId = sessionId;
            me.lastSentSeq     = 0;
            return true
        }

        return true
    }

    /**
     * @summary Resumes draining queued SSE frames when the underlying socket regains capacity.
     * @protected
     */
    onDrain() {
        let me = this;

        if (me.isDestroyed || me.overflowed || !me.res) return;

        me.paused = false;

        while (me.pendingQueue.length > 0) {
            const next = me.pendingQueue.shift();

            me.pendingBytes -= next.bytes;

            let ok;

            try {
                ok             = me.res.write(next.frameStr);
                me.lastWriteAt = me.now()
            } catch {
                me.destroy();
                return
            }

            if (!ok) {
                me.paused = true;
                me.res.once?.('drain', me.onDrain);
                return
            }
        }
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

        if (me.isDestroyed || me.overflowed || !data) return;
        if (!me.matchesSession(data.sessionId)) return;

        if (me.catchingUp) {
            me.queueDuringCatchup({data, type: 'chunk'}, Buffer.byteLength(data.text ?? '', 'utf8') + 128);
            return
        }

        const
            text = typeof data.text === 'string' ? data.text : '',
            last = me.coalescedItems.at(-1);

        if (
            last &&
            last.type      === 'chunk' &&
            last.kind      === data.kind &&
            last.role      === (data.role ?? null) &&
            last.sessionId === (data.sessionId ?? me.activeSessionId) &&
            last.baseSeq   === (data.baseSeq ?? me.lastSentSeq) &&
            last.replayed  === Boolean(data.replayed) &&
            !last.reset &&
            !data.reset
        ) {
            last.text       += text;
            last.totalLen    = data.totalLen ?? (last.offset + last.text.length);
            last.chunkCount += 1;
            if (data.block) last.blocks.push(data.block)
        } else {
            me.coalescedItems.push({
                baseSeq   : data.baseSeq ?? me.lastSentSeq,
                blocks    : data.block ? [data.block] : [],
                chunkCount: 1,
                kind      : data.kind ?? 'message',
                offset    : data.offset ?? 0,
                replayed  : Boolean(data.replayed),
                reset     : Boolean(data.reset),
                role      : data.role ?? null,
                sessionId : data.sessionId ?? me.activeSessionId,
                text,
                totalLen  : data.totalLen ?? text.length,
                turn      : data.turn ?? 0,
                type      : 'chunk'
            })
        }

        me.coalescedBytes += Buffer.byteLength(text, 'utf8') + (data.block ? 256 : 32);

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

        if (me.isDestroyed || me.overflowed || !entry || !Number.isInteger(entry.seq)) return;
        if (!me.matchesSession(entry.sessionId)) return;

        if (me.catchingUp) {
            me.queueDuringCatchup({entry, type: 'entry'}, Buffer.byteLength(JSON.stringify(entry), 'utf8'));
            return
        }

        if (entry.seq <= me.lastSentSeq) return;

        const
            entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8'),
            last       = me.coalescedItems.at(-1);

        if (last && last.type === 'entries' && last.sessionId === (entry.sessionId ?? me.activeSessionId)) {
            if (entry.seq > last.toSeq) {
                last.entries.push(entry);
                last.toSeq = entry.seq
            }
        } else {
            me.coalescedItems.push({
                entries  : [entry],
                fromSeq  : entry.seq,
                sessionId: entry.sessionId ?? me.activeSessionId,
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
     * @summary Accepts one live in-flight plan update, collapsing repeats within the coalescing window.
     * @param {Object} data
     */
    pushPlanProgress(data) {
        let me = this;

        if (me.isDestroyed || me.overflowed || !data) return;
        if (!me.matchesSession(data.sessionId)) return;

        if (me.catchingUp) {
            me.queueDuringCatchup({data, type: 'planProgress'}, 256);
            return
        }

        const existingIndex = me.coalescedItems.findIndex(item => item.type === 'planProgress');

        if (existingIndex !== -1) {
            me.coalescedItems.splice(existingIndex, 1)
        }

        me.coalescedItems.push({
            baseSeq  : data.baseSeq ?? me.lastSentSeq,
            entries  : data.entries ?? [],
            replayed : Boolean(data.replayed),
            sessionId: data.sessionId ?? me.activeSessionId,
            turn     : data.turn ?? 0,
            type     : 'planProgress'
        });

        me.coalescedBytes += 256;
        me.ensureCoalesceTimer()
    }

    /**
     * @summary Accepts one live in-flight tool-call progress frame, collapsing repeats by `toolCallId`.
     * @param {Object} data
     */
    pushToolProgress(data) {
        let me = this;

        if (me.isDestroyed || me.overflowed || !data?.tool) return;
        if (!me.matchesSession(data.sessionId)) return;

        if (me.catchingUp) {
            me.queueDuringCatchup({data, type: 'toolProgress'}, 256);
            return
        }

        const
            toolCallId    = data.tool.toolCallId,
            existingIndex = me.coalescedItems.findIndex(item => item.type === 'toolProgress' && item.tool?.toolCallId === toolCallId);

        if (existingIndex !== -1) {
            me.coalescedItems.splice(existingIndex, 1)
        }

        me.coalescedItems.push({
            baseSeq  : data.baseSeq ?? me.lastSentSeq,
            replayed : Boolean(data.replayed),
            sessionId: data.sessionId ?? me.activeSessionId,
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
     * @summary Replays missed entries from the durable JSONL transcript on disk, then drains live
     * arrivals strictly above `lastSentSeq` without gaps or duplicates.
     * @param {Object|null} openSnapshot In-flight transcript snapshot captured at stream open.
     * @returns {Promise<void>}
     * @protected
     */
    async runCatchup(openSnapshot=null) {
        let me = this;

        try {
            const
                dir       = me.transcriptDir,
                sessionId = me.activeSessionId;

            if (dir && sessionId) {
                for (;;) {
                    if (me.isDestroyed || me.overflowed) return;

                    const page = readTranscript({
                        after  : me.lastSentSeq,
                        agentId: me.seatId,
                        dir,
                        sessionId
                    });

                    const fresh = (page.entries ?? []).filter(entry => entry.seq > me.lastSentSeq);

                    if (fresh.length === 0) break;

                    me.sendEntriesFrame(fresh, sessionId);

                    if (me.isDestroyed || me.overflowed) return;
                    if (!page.hasMore) break;

                    await new Promise(resolve => setImmediate(resolve))
                }
            }

            if (me.isDestroyed || me.overflowed) return;

            const queued = me.liveCatchupBuffer;

            me.liveCatchupBuffer = [];
            me.liveCatchupBytes  = 0;
            me.catchingUp        = false;

            // If an in-flight streaming message was already accumulating before this stream opened
            // and no committed entry superseded it yet, send a reset chunk so the cockpit catches up live.
            const supersededInQueue = openSnapshot
                ? queued.some(item => item.type === 'entry' && item.entry.seq > openSnapshot.baseSeq)
                : false;

            if (
                openSnapshot?.openStream &&
                (openSnapshot.openStream.text || openSnapshot.openStream.blocks?.length) &&
                openSnapshot.sessionId === me.activeSessionId &&
                me.lastSentSeq <= openSnapshot.baseSeq &&
                !supersededInQueue
            ) {
                me.sendEvent('chunk', {
                    baseSeq   : openSnapshot.baseSeq,
                    ...(openSnapshot.openStream.blocks?.length ? {blocks: openSnapshot.openStream.blocks} : {}),
                    chunkCount: openSnapshot.openStream.chunkCount ?? 1,
                    kind      : openSnapshot.openStream.kind,
                    offset    : 0,
                    ...(openSnapshot.openStream.replayed ? {replayed: true} : {}),
                    reset     : true,
                    role      : openSnapshot.openStream.role ?? null,
                    seatId    : me.seatId,
                    sessionId : openSnapshot.sessionId,
                    text      : openSnapshot.openStream.text ?? '',
                    totalLen  : (openSnapshot.openStream.text ?? '').length,
                    turn      : openSnapshot.turn ?? 0
                }, null, me.lastSentSeq + 1)
            }

            for (const item of queued) {
                if (me.isDestroyed || me.overflowed) return;

                if (item.type === 'entry') {
                    me.pushEntry(item.entry)
                } else if (item.type === 'chunk') {
                    me.pushChunk(item.data)
                } else if (item.type === 'toolProgress') {
                    me.pushToolProgress(item.data)
                } else if (item.type === 'planProgress') {
                    me.pushPlanProgress(item.data)
                }
            }

            me.flushCoalesced()
        } catch {
            me.destroy()
        }
    }

    /**
     * @summary Emits one deduplicated batch of committed entries, advancing {@link #lastSentSeq}.
     * @param {Object[]}    entries
     * @param {String|null} sessionId
     * @protected
     */
    sendEntriesFrame(entries, sessionId) {
        let me    = this,
            fresh = entries.filter(entry => Number.isInteger(entry?.seq) && entry.seq > me.lastSentSeq);

        if (fresh.length === 0) return;

        const
            fromSeq = fresh[0].seq,
            toSeq   = fresh.at(-1).seq;

        if (me.sendEvent('entries', {
            entries  : fresh,
            fromSeq,
            seatId   : me.seatId,
            sessionId: sessionId ?? me.activeSessionId,
            toSeq
        }, toSeq, fromSeq)) {
            me.lastSentSeq = toSeq
        }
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

        if (!res || me.isDestroyed) return false;

        let targetSession = me.sessionId || openSnapshot?.sessionId || null;

        if (!targetSession && me.transcriptDir) {
            const listed = listTranscripts({agentId: me.seatId, dir: me.transcriptDir});

            targetSession = listed.sessions?.[0]?.sessionId ?? null
        }

        me.activeSessionId = targetSession;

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

        res.once?.('close', me.onResponseClose);
        res.once?.('error', me.onResponseClose);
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
     * @summary Enforces the backpressure ceiling: drops queued frames, emits one `{"gap": true, "from": n}`
     * SSE event, detaches from the hub so the agent and sibling streams are unaffected, ends the
     * response cleanly, and arms a bounded socket-eviction fallback for peers that never drain.
     * @param {Number} fromSeq First sequence number the slow reader missed.
     * @protected
     */
    triggerGap(fromSeq) {
        let me = this;

        if (me.overflowed || me.isDestroyed) return;

        me.overflowed        = true;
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

        const
            res      = me.res,
            safeFrom = Number.isInteger(fromSeq) && fromSeq > 0 ? fromSeq : me.lastSentSeq + 1,
            gapFrame = `event: gap\ndata: ${JSON.stringify({from: safeFrom, gap: true})}\n\n`;

        if (res && !res.destroyed && !res.writableEnded) {
            res.removeListener?.('drain', me.onDrain);

            try {
                res.write(gapFrame);
                res.end()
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
     * @summary Writes one raw SSE frame string with strict per-stream buffer bounding.
     * @param {String}      frameStr
     * @param {Number|null} fromSeq
     * @returns {Boolean}
     * @protected
     */
    writeRaw(frameStr, fromSeq) {
        let me    = this,
            {res} = me;

        if (me.isDestroyed || me.overflowed || !res || res.destroyed || res.writableEnded) {
            return false
        }

        const
            bytes    = Buffer.byteLength(frameStr, 'utf8'),
            buffered = responseBufferedBytes(res) + me.pendingBytes;

        if (buffered + bytes > me.maxBufferBytes) {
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
            ok             = res.write(frameStr);
            me.lastWriteAt = me.now()
        } catch {
            me.destroy();
            return false
        }

        if (!ok) {
            me.paused = true;
            res.once?.('drain', me.onDrain)
        }

        return true
    }
}

export default Neo.setupClass(SeatStream);
