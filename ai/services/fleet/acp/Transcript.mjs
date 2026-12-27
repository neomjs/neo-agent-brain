import fs       from 'node:fs';
import path     from 'node:path';
import AiConfig from '../../../config.mjs';
import Base     from 'neo.mjs/src/core/Base.mjs';
import {
    cutLargeResult,
    describeStreamChunk,
    isDroppedUpdateKind,
    joinStreamChunk,
    mergeToolCallUpdate,
    redactValue,
    sessionFileStem,
    TERMINAL_TOOL_STATUSES
} from './transcriptParts.mjs';
import {
    enforceSeatSizeLimit,
    ensureTranscriptDir,
    listTranscripts,
    readTranscript,
    repairTrailingFragment
} from './transcriptStore.mjs';

const FILE_MODE = 0o600;

/**
 * @summary Durable, append-only JSONL transcript writer for one ACP seat.
 *
 * The seat creates and destroys this instance while staying unaware of persistence: `Transcript`
 * listens to the seat's observable lifecycle events (`update`, `permission`, `turnStart`, `turnEnd`)
 * and observes reactive `sessionId` and `state`. Streaming chunks are joined in memory and flushed
 * as one complete line per finished message, thought, tool call, plan, permission decision, usage
 * update, or turn end. Unfinished entries are flushed with `interrupted: true` when a turn is
 * cancelled, fails, or stops.
 *
 * Every value passes through the shared credential redactor before any byte reaches disk (including
 * large results spilled beside the `.jsonl` file). The folder is created owner-only (`0o700`) and
 * files `0o600`. When a seat's folder grows past `AiConfig.fleet.acp.transcriptSeatMaxBytes`, the
 * oldest closed `.jsonl` sessions are gzip-compressed without ever cutting a session in the middle.
 * @class Neo.ai.services.fleet.acp.Transcript
 * @extends Neo.core.Base
 */
class Transcript extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.Transcript'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.Transcript',
        /**
         * Identifier of the seat owning these transcripts.
         * @member {String|null} agentId=null
         */
        agentId: null,
        /**
         * Optional explicit directory holding this seat's `.jsonl` transcripts. When null, derived
         * at the use site from `AiConfig.fleet.agentsRoot` and {@link #agentId}.
         * @member {String|null} dir=null
         */
        dir: null,
        /**
         * Optional per-instance byte ceiling for inline results (overrides
         * `AiConfig.fleet.acp.transcriptResultMaxBytes` when set, primarily for focused tests).
         * @member {Number|null} resultMaxBytes=null
         */
        resultMaxBytes: null,
        /**
         * The ACP seat to record.
         * @member {Neo.ai.services.fleet.acp.Seat|null} seat=null
         */
        seat: null,
        /**
         * Optional per-instance byte ceiling for this seat's transcript folder (overrides
         * `AiConfig.fleet.acp.transcriptSeatMaxBytes` when set, primarily for focused tests).
         * @member {Number|null} seatMaxBytes=null
         */
        seatMaxBytes: null
    }

    /**
     * Active session's open append-only file descriptor, `null` until a session opens.
     * @member {Number|null} fd=null
     * @protected
     */
    fd = null
    /**
     * Active session's `.jsonl` file path.
     * @member {String|null} filePath=null
     * @protected
     */
    filePath = null
    /**
     * Whether the active session file already had recorded entries when opened, so `session/load`
     * replays skip without duplicating persisted history.
     * @member {Boolean} hasPriorEntries=false
     * @protected
     */
    hasPriorEntries = false
    /**
     * Buffered latest `plan` update awaiting flush.
     * @member {Object|null} openPlan=null
     * @protected
     */
    openPlan = null
    /**
     * Buffered streaming message or thought awaiting completion.
     * @member {Object|null} openStream=null
     * @protected
     */
    openStream = null
    /**
     * In-flight tool calls keyed by `toolCallId`, coalescing intermediate progress frames.
     * @member {Map<String, Object>} openTools
     * @protected
     */
    openTools = new Map()
    /**
     * Buffered latest `usage_update` payload awaiting flush.
     * @member {Object|null} openUsage=null
     * @protected
     */
    openUsage = null
    /**
     * Currently bound ACP `sessionId`.
     * @member {String|null} sessionId=null
     * @protected
     */
    sessionId = null
    /**
     * Monotonically increasing sequence counter for the active session.
     * @member {Number} seq=0
     */
    seq = 0
    /**
     * Current turn number for the active session.
     * @member {Number} turn=0
     */
    turn = 0
    /**
     * Unsubscribe hooks registered on {@link #seat} via `observeConfig`.
     * @member {Function[]} unobservers=[]
     * @protected
     */
    unobservers = []

    /**
     * @summary Closes the active session file descriptor after flushing any unfinished buffers.
     * @param {Boolean} [interrupted=false] Mark unfinished buffered entries as interrupted.
     * @protected
     */
    closeSession(interrupted=false) {
        let me = this;

        if (me.sessionId) {
            me.flushAll({interrupted})
        }

        if (me.fd !== null) {
            try {
                fs.closeSync(me.fd)
            } catch {
                // Already closed
            }

            me.fd = null
        }

        me.filePath        = null;
        me.hasPriorEntries = false;
        me.sessionId       = null;
        me.seq             = 0;
        me.turn            = 0
    }

    /**
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);

        let me     = this,
            {seat} = me;

        ensureTranscriptDir(me.getDir());

        if (seat) {
            seat.on({
                permission: me.onPermission,
                scope     : me,
                turnEnd   : me.onTurnEnd,
                turnStart : me.onTurnStart,
                update    : me.onUpdate
            });

            me.unobservers.push(
                seat.observeConfig(seat, 'sessionId', value => {me.onSessionChange(value)}),
                seat.observeConfig(seat, 'state',     value => {me.onSeatStateChange(value)})
            );

            seat.sessionId && me.openSession(seat.sessionId)
        }
    }

    /**
     * @summary Unsubscribes from the seat, marks any open partial entry interrupted, and closes the file.
     * @param {...*} args
     */
    destroy(...args) {
        let me     = this,
            {seat} = me;

        if (seat && !seat.isDestroyed) {
            seat.un({
                permission: me.onPermission,
                scope     : me,
                turnEnd   : me.onTurnEnd,
                turnStart : me.onTurnStart,
                update    : me.onUpdate
            })
        }

        me.unobservers.forEach(fn => {typeof fn === 'function' && fn()});
        me.unobservers = [];

        me.closeSession(true);
        super.destroy(...args)
    }

    /**
     * @summary Compresses the oldest closed `.jsonl` sessions whenever this seat exceeds its byte limit.
     * @returns {{compressed: String[], totalBytes: Number}}
     */
    enforceRetention() {
        let me = this;

        return enforceSeatSizeLimit({
            activeSessionId: me.sessionId,
            dir            : me.getDir(),
            maxBytes       : me.seatMaxBytes ?? AiConfig.fleet.acp.transcriptSeatMaxBytes
        })
    }

    /**
     * @summary Ensures the active session file is open for `sessionId`, rotating if the session changed.
     * @param {String} sessionId
     * @returns {Boolean} `true` when ready to append.
     * @protected
     */
    ensureSession(sessionId) {
        if (!sessionId) return Boolean(this.sessionId);

        if (this.sessionId !== sessionId) {
            this.openSession(sessionId)
        }

        return this.fd !== null
    }

    /**
     * @summary Flushes every open buffer (stream, plan, usage, and optionally open tool calls).
     * @param {Object}  [options={}]
     * @param {Boolean} [options.includeTools=true]
     * @param {Boolean} [options.interrupted=false]
     * @protected
     */
    flushAll({includeTools=true, interrupted=false}={}) {
        let me = this;

        me.flushStream({interrupted});
        me.flushPlan();
        me.flushUsage();

        if (includeTools && me.openTools.size) {
            const pending = [...me.openTools.values()];

            me.openTools.clear();

            for (const tool of pending) {
                me.writeToolCall(tool, {interrupted})
            }
        }
    }

    /**
     * @summary Flushes a buffered `plan` update as one JSONL line.
     * @protected
     */
    flushPlan() {
        let me = this;

        if (!me.openPlan) return;

        const plan = me.openPlan;

        me.openPlan = null;
        me.writeEntry({entries: plan.entries, kind: 'plan'})
    }

    /**
     * @summary Flushes the currently open streaming message or thought into one JSONL line.
     * @param {Object}  [options={}]
     * @param {Boolean} [options.interrupted=false]
     * @param {Object}  [options.stream=this.openStream]
     * @protected
     */
    flushStream({interrupted=false, stream=this.openStream}={}) {
        let me = this;

        if (!stream) return;

        if (stream === me.openStream) {
            me.openStream = null
        }

        if (!stream.text && !stream.blocks.length) return;

        const payload = {
            kind: stream.kind,
            text: stream.text
        };

        if (stream.role)          payload.role   = stream.role;
        if (stream.blocks.length) payload.blocks = stream.blocks;
        if (interrupted)          payload.interrupted = true;

        me.writeEntry(payload)
    }

    /**
     * @summary Flushes a buffered `usage_update` payload as one JSONL line.
     * @protected
     */
    flushUsage() {
        let me = this;

        if (!me.openUsage) return;

        const usage = me.openUsage;

        me.openUsage = null;
        me.writeEntry({kind: 'usage', usage})
    }

    /**
     * @summary Resolves this seat's transcript folder on disk.
     * @returns {String}
     */
    getDir() {
        let me = this;

        if (me.dir) return me.dir;

        if (!me.agentId) {
            throw new Error('Transcript requires either dir or agentId')
        }

        return path.resolve(AiConfig.fleet.agentsRoot, me.agentId, 'transcripts')
    }

    /**
     * @summary Lists all recorded sessions for this seat.
     * @returns {{agentId: String|null, sessions: Object[]}}
     */
    list() {
        return listTranscripts({agentId: this.agentId, dir: this.getDir()})
    }

    /**
     * @summary Records a permission question and its resolved decision.
     * @param {Object} data
     * @protected
     */
    onPermission({decision, options, sessionId, toolCall}) {
        let me = this;

        if (!me.ensureSession(sessionId)) return;

        me.flushStream();
        me.flushPlan();
        me.writeEntry({
            kind    : 'permission',
            optionId: decision?.optionId ?? null,
            options : (options ?? []).map(({kind, name, optionId}) => ({kind, name, optionId})),
            outcome : decision?.outcome ?? 'cancelled',
            toolCall: toolCall ?? null
        })
    }

    /**
     * @summary Flushes open buffers as interrupted when the seat crashes or stops mid-turn.
     * @param {String} state
     * @protected
     */
    onSeatStateChange(state) {
        if (state === 'failed' || state === 'stopped') {
            this.flushAll({interrupted: true})
        }
    }

    /**
     * @summary Switches the active transcript file when the seat opens a new session.
     * @param {String|null} sessionId
     * @protected
     */
    onSessionChange(sessionId) {
        sessionId && this.openSession(sessionId)
    }

    /**
     * @summary Closes any open buffers and appends one `turn_end` line, then enforces seat retention.
     * @param {Object} data
     * @protected
     */
    onTurnEnd({error=null, sessionId, stopReason='end_turn', usage=null}={}) {
        let me          = this,
            interrupted = Boolean(error) || stopReason === 'cancelled';

        if (!me.ensureSession(sessionId)) return;

        me.flushAll({interrupted});

        const payload = {
            kind      : 'turn_end',
            stopReason: stopReason ?? 'end_turn'
        };

        if (usage) payload.usage = usage;
        if (error) payload.error = error;

        me.writeEntry(payload);
        me.enforceRetention()
    }

    /**
     * @summary Begins a new turn and records the user prompt content sent to the agent.
     * @param {Object} data
     * @protected
     */
    onTurnStart({content, sessionId}={}) {
        let me = this;

        if (!me.ensureSession(sessionId)) return;

        me.flushAll({interrupted: false});
        me.turn++;

        const
            blocks = Array.isArray(content) ? content : [{text: String(content ?? ''), type: 'text'}],
            text   = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join(''),
            extras = blocks.filter(block => block?.type !== 'text');

        if (text || extras.length) {
            const payload = {kind: 'message', role: 'user', text};

            if (extras.length) payload.blocks = extras;

            me.writeEntry(payload)
        }
    }

    /**
     * @summary Handles one `session/update` notification from the seat. Replayed history frames are
     * skipped when this session already has persisted entries on disk so `session/load` never
     * duplicates a recorded conversation.
     * @param {Object} data
     * @protected
     */
    onUpdate({replay=false, sessionId, update}={}) {
        let me = this;

        if (!update || typeof update !== 'object') return;
        if (!me.ensureSession(sessionId)) return;
        if (replay && me.hasPriorEntries) return;

        const kind = update.sessionUpdate;

        if (isDroppedUpdateKind(kind)) return;

        if (describeStreamChunk(kind)) {
            me.flushPlan();
            me.flushUsage();

            const {flushed, open} = joinStreamChunk(me.openStream, update);

            if (flushed) me.flushStream({stream: flushed});
            me.openStream = open;
            return
        }

        if (kind === 'tool_call' || kind === 'tool_call_update') {
            me.flushStream();
            me.flushPlan();

            const
                id     = update.toolCallId ?? `call-${me.seq + 1}`,
                merged = mergeToolCallUpdate(me.openTools.get(id) ?? null, {...update, toolCallId: id});

            if (TERMINAL_TOOL_STATUSES.has(merged.status)) {
                me.openTools.delete(id);
                me.writeToolCall(merged, {interrupted: merged.status === 'cancelled'})
            } else {
                me.openTools.set(id, merged)
            }

            return
        }

        if (kind === 'plan') {
            me.flushStream();
            me.openPlan = {entries: update.entries ?? []};
            return
        }

        if (kind === 'usage_update') {
            const {sessionUpdate: _ignored, ...rest} = update;

            me.openUsage = rest;
            return
        }

        if (kind === 'session_info_update') {
            if (typeof update.title === 'string' && update.title.trim()) {
                me.flushStream();
                me.writeEntry({kind: 'session_info', title: update.title.trim()})
            }
            return
        }

        // Unknown future ACP update kind: flush open stream and record verbatim (redacted) so nothing is lost.
        me.flushStream();
        me.flushPlan();
        me.flushUsage();

        const {sessionUpdate: _kind, ...rest} = update;

        me.writeEntry({kind: kind ?? 'update', ...rest})
    }

    /**
     * @summary Opens (or reopens after a crash/restart) the append-only `.jsonl` file for
     * `sessionId`, repairing any incomplete trailing fragment first so `seq` stays strictly monotonic.
     * @param {String} sessionId
     */
    openSession(sessionId) {
        let me = this;

        if (!sessionId || me.sessionId === sessionId) return;

        const dir = me.getDir();

        me.closeSession(false);
        ensureTranscriptDir(dir);

        const
            stem                = sessionFileStem(sessionId),
            filePath            = path.join(dir, `${stem}.jsonl`),
            {lastSeq, lastTurn} = repairTrailingFragment(filePath),
            fd                  = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, FILE_MODE);

        fs.chmodSync(filePath, FILE_MODE);

        me.fd              = fd;
        me.filePath        = filePath;
        me.hasPriorEntries = lastSeq > 0;
        me.sessionId       = sessionId;
        me.seq             = lastSeq;
        me.turn            = lastTurn;

        me.enforceRetention()
    }

    /**
     * @summary Reads entries from a recorded session in this seat's transcript folder.
     * @param {Object} [params={}]
     * @returns {Object}
     */
    read(params={}) {
        return readTranscript({
            agentId  : this.agentId,
            dir      : this.getDir(),
            sessionId: this.sessionId,
            ...params
        })
    }

    /**
     * @summary Redacts an oversized field and spills its full payload beside the `.jsonl` file when
     * it exceeds the configured byte bound, returning an inline pointer with exact byte size.
     * @param {*}      value
     * @param {Number} seq
     * @param {String} field
     * @returns {*}
     * @protected
     */
    spillIfLarge(value, seq, field) {
        let me = this;

        if (value === null || value === undefined) return value;

        const
            maxBytes = me.resultMaxBytes ?? AiConfig.fleet.acp.transcriptResultMaxBytes,
            cut      = cutLargeResult(value, {maxBytes});

        if (!cut.truncated) return value;

        const
            stem     = sessionFileStem(me.sessionId),
            artifact = `${stem}.${seq}.${field}.${cut.extension}`,
            filePath = path.join(me.getDir(), artifact);

        fs.writeFileSync(filePath, cut.payload, {encoding: 'utf8', mode: FILE_MODE});
        fs.chmodSync(filePath, FILE_MODE);

        return {
            artifact,
            bytes    : cut.bytes,
            preview  : cut.preview,
            truncated: true
        }
    }

    /**
     * @summary Redacts, bounds, serializes, and appends one complete JSONL line atomically via `O_APPEND`.
     * @param {Object} payload
     * @returns {Object|null} The entry written to disk.
     * @protected
     */
    writeEntry(payload) {
        let me = this;

        if (me.fd === null) return null;

        const
            seq      = ++me.seq,
            redacted = redactValue(payload);

        for (const field of ['content', 'rawInput', 'rawOutput', 'result', 'text']) {
            if (Object.hasOwn(redacted, field) && redacted[field] !== null && redacted[field] !== undefined) {
                redacted[field] = me.spillIfLarge(redacted[field], seq, field)
            }
        }

        const
            entry = {
                agentId  : me.agentId ?? null,
                seq,
                sessionId: me.sessionId,
                ts       : new Date().toISOString(),
                turn     : me.turn,
                ...redacted
            },
            line  = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');

        fs.writeSync(me.fd, line);

        return entry
    }

    /**
     * @summary Writes one finalized tool-call record into the transcript.
     * @param {Object}  tool
     * @param {Object}  [options={}]
     * @param {Boolean} [options.interrupted=false]
     * @protected
     */
    writeToolCall(tool, {interrupted=false}={}) {
        const payload = {
            kind      : 'tool_call',
            status    : tool.status,
            title     : tool.title,
            toolCallId: tool.toolCallId
        };

        if (tool.toolKind  !== null) payload.toolKind  = tool.toolKind;
        if (tool.rawInput  !== null) payload.rawInput  = tool.rawInput;
        if (tool.rawOutput !== null) payload.rawOutput = tool.rawOutput;
        if (tool.content   !== null) payload.content   = tool.content;
        if (tool.locations !== null) payload.locations = tool.locations;
        if (interrupted)             payload.interrupted = true;

        this.writeEntry(payload)
    }
}

export default Neo.setupClass(Transcript);
