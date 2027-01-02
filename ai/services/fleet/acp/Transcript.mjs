import fs                       from 'node:fs';
import path                     from 'node:path';
import AiConfig                 from '../../../config.mjs';
import Base                     from 'neo.mjs/src/core/Base.mjs';
import {formatPermissionPrompt} from './permissionFormatting.mjs';
import {
    cutLargeResult,
    describeStreamChunk,
    isDroppedUpdateKind,
    joinStreamChunk,
    MAX_TRANSCRIPT_READ_BYTES,
    mergeToolCallUpdate,
    redactValue,
    sessionFileStem,
    splitPromptContent,
    TERMINAL_TOOL_STATUSES
} from './transcriptParts.mjs';
import {
    enforceSeatSizeLimit,
    ensureTranscriptDir,
    listTranscripts,
    readTranscript,
    repairTrailingFragment,
    restoreArchivedSession
} from './transcriptStore.mjs';

const
    FILE_MODE        = 0o600,
    PRESERVED_KEYS   = new Set(['actor', 'agentId', 'author', 'cancelledBy', 'category', 'changeKind', 'count', 'interrupted', 'kind', 'optionId', 'reason', 'replayed', 'role', 'seq', 'sessionId', 'source', 'status', 'stopReason', 'toolCallId', 'ts', 'turn']),
    SPILLABLE_FIELDS = ['content', 'entries', 'rawInput', 'rawOutput', 'result', 'text'];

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
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true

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
     * Agent-assigned `messageId` for the current turn's accepted user prompt, when reported.
     * @member {String|null} activePromptMessageId=null
     * @protected
     */
    activePromptMessageId = null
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
     * Snapshot of a turn user prompt flushed early by a structural barrier (`tool_call`, `plan`,
     * `permission`) so identical late echoes do not duplicate it while genuine post-barrier
     * content corrections are still preserved in the same turn.
     * @member {Object|null} flushedPrompt=null
     * @protected
     */
    flushedPrompt = null
    /**
     * Whether the active session file already had recorded entries when opened, so `session/load`
     * replays skip without duplicating persisted history.
     * @member {Boolean} hasPriorEntries=false
     * @protected
     */
    hasPriorEntries = false
    /**
     * Whether open buffers currently hold `session/load` replayed frames rather than live turn events.
     * @member {Boolean} inReplay=false
     * @protected
     */
    inReplay = false
    /**
     * Buffered latest `plan` updates keyed by `planId` (or `__default__` for legacy plans) awaiting flush.
     * @member {Map<String, Object>} openPlans
     * @protected
     */
    openPlans = new Map()
    /**
     * Insertion-ordered open streaming messages and thoughts awaiting flush. Id-keyed entries
     * remain open across interleaved updates to other message IDs so replacement and chunk
     * appends survive active-message switches.
     * @member {Object[]} openStreams=[]
     * @protected
     */
    openStreams = []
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
     * Whether a live turn started via {@link #onTurnStart} has not yet emitted a `turn_end` record.
     * @member {Boolean} turnOpen=false
     * @protected
     */
    turnOpen = false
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
            me.flushAll({interrupted});

            if (interrupted && me.turnOpen) {
                me.turnOpen = false;
                me.writeEntry({interrupted: true, kind: 'turn_end', stopReason: 'interrupted'})
            }
        }

        if (me.fd !== null) {
            try {
                fs.closeSync(me.fd)
            } catch {
                // Already closed
            }

            me.fd = null
        }

        me.activePromptMessageId = null;
        me.filePath              = null;
        me.flushedPrompt         = null;
        me.hasPriorEntries       = false;
        me.inReplay              = false;
        me.openPlans.clear();
        me.openStreams           = [];
        me.sessionId             = null;
        me.seq                    = 0;
        me.turn                   = 0;
        me.turnOpen               = false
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
                optionChange     : me.onOptionChange,
                permission       : me.onPermission,
                promptAccepted   : me.onPromptAccepted,
                promptUndelivered: me.onPromptUndelivered,
                scope            : me,
                turnEnd          : me.onTurnEnd,
                turnStart        : me.onTurnStart,
                update           : me.onUpdate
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
                optionChange     : me.onOptionChange,
                permission       : me.onPermission,
                promptAccepted   : me.onPromptAccepted,
                promptUndelivered: me.onPromptUndelivered,
                scope            : me,
                turnEnd          : me.onTurnEnd,
                turnStart        : me.onTurnStart,
                update           : me.onUpdate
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
     * @summary Finds an open buffered stream matching an id-keyed `(kind, role, id)` tuple or, for
     * un-id'd streaming protocols, the active trailing un-id'd stream of the same `(kind, role)`.
     * @param {Object}      criteria
     * @param {String|null} [criteria.id=null]
     * @param {String}      criteria.kind
     * @param {String|null} [criteria.role=null]
     * @returns {Object|null}
     * @protected
     */
    findOpenStream({id=null, kind, role=null}) {
        const normalizedRole = role ?? null;

        if (id !== null) {
            return this.openStreams.find(
                stream => stream.id === id && stream.kind === kind && stream.role === normalizedRole
            ) ?? null
        }

        const tail = this.openStreams.at(-1);

        return tail && tail.id === null && tail.kind === kind && tail.role === normalizedRole ? tail : null
    }

    /**
     * @summary Returns the open user prompt stream for the current turn, if not yet flushed.
     * @returns {Object|null}
     * @protected
     */
    findTurnPromptStream() {
        return this.openStreams.find(stream => stream.turnPrompt) ?? null
    }

    /**
     * @summary Flushes every open buffer (streams, plan, usage, and optionally open tool calls).
     * @param {Object}  [options={}]
     * @param {Boolean} [options.includeTools=true]
     * @param {Boolean} [options.interrupted=false]
     * @protected
     */
    flushAll({includeTools=true, interrupted=false}={}) {
        let me = this;

        me.flushStreams({interrupted});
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
     * @summary Flushes all buffered `plan` updates as JSONL lines.
     * @protected
     */
    flushPlan() {
        let me = this;

        if (!me.openPlans.size) return;

        const plans = [...me.openPlans.values()];

        me.openPlans.clear();

        for (const plan of plans) {
            const payload = plan.planType === 'markdown'
                ? {
                    content: plan.content ?? '',
                    kind   : 'plan',
                    ...(plan.path != null ? {path: plan.path} : {}),
                    ...(plan.planId != null ? {planId: plan.planId} : {}),
                    planType: 'markdown'
                }
                : {
                    entries: plan.entries ?? [],
                    kind   : 'plan'
                };

            if (plan.replayed) payload.replayed = true;

            me.writeEntry(payload)
        }
    }

    /**
     * @summary Flushes one specified stream or every open stream in insertion order.
     * @param {Object}  [options={}]
     * @param {Boolean} [options.interrupted=false]
     * @param {Object}  [options.stream=null]
     * @protected
     */
    flushStream({interrupted=false, stream=null}={}) {
        let me = this;

        if (!stream) {
            me.flushStreams({interrupted});
            return
        }

        const index = me.openStreams.indexOf(stream);

        if (index !== -1) {
            me.openStreams.splice(index, 1)
        }

        me.writeStream(stream, {interrupted})
    }

    /**
     * @summary Flushes all open streaming messages and thoughts in their insertion order.
     * @param {Object}  [options={}]
     * @param {Boolean} [options.interrupted=false]
     * @protected
     */
    flushStreams({interrupted=false}={}) {
        let me = this;

        if (!me.openStreams.length) return;

        const streams = me.openStreams;

        me.openStreams = [];

        for (const stream of streams) {
            me.writeStream(stream, {interrupted})
        }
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

        const payload = {kind: 'usage', usage: usage.payload};

        if (usage.replayed) payload.replayed = true;

        me.writeEntry(payload)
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
     * @summary Emits one live redacted `chunk` event for an open streaming message or thought.
     * @param {Object}   stream
     * @param {Object}   [options={}]
     * @param {Object[]} [options.blocks=[]]
     * @param {Number}   [options.offset=0]
     * @param {Boolean}  [options.reset=false]
     * @param {String}   [options.text='']
     * @protected
     */
    emitChunk(stream, {blocks=[], offset=0, reset=false, text=''}={}) {
        let me             = this,
            chunkText      = text ? me.redactLive(text) : '',
            redactedBlocks = blocks.length ? me.redactLive(blocks) : [];

        if (!chunkText && !redactedBlocks.length && !reset) return;

        me.fire('chunk', {
            agentId: me.agentId ?? null,
            ...(stream.author ? {author: stream.author} : {}),
            baseSeq: me.seq,
            block  : redactedBlocks[0] ?? null,
            ...(redactedBlocks.length ? {blocks: redactedBlocks} : {}),
            ...(stream.id != null ? {id: stream.id} : {}),
            kind    : stream.kind,
            offset,
            ...(stream.source ? {promptSource: stream.source} : {}),
            replayed: Boolean(stream.replayed),
            ...(reset ? {reset: true} : {}),
            role      : stream.role ?? null,
            sessionId : me.sessionId,
            text      : chunkText,
            totalLen  : stream.text.length,
            transcript: me,
            turn      : me.turn
        })
    }

    /**
     * @summary Emits one live redacted `planProgress` event for an open plan update.
     * @param {Object} plan
     * @protected
     */
    emitPlanProgress(plan) {
        let me       = this,
            planType = plan.planType ?? 'items';

        me.fire('planProgress', {
            agentId: me.agentId ?? null,
            baseSeq: me.seq,
            ...(planType === 'markdown'
                ? {
                    content: me.redactLive(plan.content ?? ''),
                    ...(plan.path != null ? {path: me.redactLive(plan.path)} : {})
                }
                : {entries: me.redactLive(plan.entries ?? [])}),
            ...(plan.planId != null ? {planId: plan.planId} : {}),
            planType,
            replayed  : Boolean(plan.replayed),
            sessionId : me.sessionId,
            transcript: me,
            turn      : me.turn
        })
    }

    /**
     * @summary Returns a redacted shallow snapshot of all currently open in-flight streaming buffers
     * (`openStreams`, `openTools`, `openPlans`, plus legacy singular `openStream`/`openPlan`) so a
     * newly attached live SSE stream can sync every active ID and plan immediately.
     * @returns {{baseSeq: Number, openPlan: Object|null, openPlans: Object[], openStream: Object|null, openStreams: Object[], openTools: Object[], sessionId: String|null, turn: Number}}
     */
    getOpenSnapshot() {
        let me          = this,
            openPlans   = [...me.openPlans.values()].map(plan => me.redactLive(plan)),
            openStreams = me.openStreams.map(stream => me.redactLive(stream));

        return {
            baseSeq   : me.seq,
            openPlan  : openPlans.at(-1) ?? null,
            openPlans,
            openStream: openStreams.at(-1) ?? null,
            openStreams,
            openTools : [...me.openTools.values()].map(tool => me.redactLive(tool)),
            sessionId : me.sessionId,
            turn      : me.turn
        }
    }

    /**
     * @summary Redacts one live payload through the shared credential redactor and any active seat redactor.
     * @param {*} value
     * @returns {*}
     * @protected
     */
    redactLive(value) {
        const base = redactValue(value);

        return this.seat?.redact ? this.seat.redact(base) : base
    }

    /**
     * @summary Lists all recorded sessions for this seat.
     * @returns {{agentId: String|null, sessions: Object[]}}
     */
    list() {
        return listTranscripts({agentId: this.agentId, dir: this.getDir()})
    }

    /**
     * @summary Records one config-option change (or restore notice) noting who made it (`actor`).
     * @param {Object} data
     * @protected
     */
    onOptionChange({actor, category, changeKind, name, optionId, previousValue, reason, sessionId, value}={}) {
        let me = this;

        if (!me.ensureSession(sessionId)) return;

        me.flushStream();
        me.flushPlan();

        me.writeEntry({
            actor        : actor ?? 'agent',
            ...(category != null ? {category} : {}),
            ...(changeKind ? {changeKind} : {}),
            kind         : 'config_option',
            ...(name != null ? {name} : {}),
            optionId,
            previousValue: previousValue ?? null,
            reason       : reason ?? null,
            value        : value ?? null
        })
    }

    /**
     * @summary Records a permission question and its resolved decision with full provenance: who
     * answered, when, what exactly was asked (via the shared pure formatter), and which option.
     * @param {Object} data
     * @protected
     */
    onPermission({asked, decidedAt, decidedBy, decision, option, options, reason, requestId, sessionId, toolCall}) {
        let me = this;

        if (!me.ensureSession(sessionId)) return;

        me.flushStream();
        me.flushPlan();

        const formatted = asked ?? formatPermissionPrompt(toolCall);

        me.writeEntry({
            asked    : formatted,
            decidedAt: decidedAt ?? new Date().toISOString(),
            decidedBy: decidedBy ?? null,
            kind     : 'permission',
            option   : option ? {kind: option.kind ?? null, name: option.name ?? option.optionId, optionId: option.optionId} : null,
            optionId : decision?.optionId ?? null,
            options  : (options ?? []).map(({kind, name, optionId}) => ({kind: kind ?? null, name, optionId})),
            outcome  : decision?.outcome ?? 'cancelled',
            reason   : reason ?? null,
            requestId: requestId ?? null,
            toolCall : toolCall ?? null
        })
    }

    /**
     * @summary Flushes open buffers as interrupted when the seat crashes or stops mid-turn, or
     * flushes completed replay buffers when the seat settles into `idle`.
     * @param {String} state
     * @protected
     */
    onSeatStateChange(state) {
        let me = this;

        if (state === 'failed' || state === 'stopped') {
            me.flushAll({interrupted: true});

            if (me.turnOpen) {
                me.turnOpen = false;
                me.writeEntry({interrupted: true, kind: 'turn_end', stopReason: 'interrupted'})
            }
        } else if (state === 'idle' && me.inReplay) {
            me.flushAll({interrupted: false});
            me.inReplay = false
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
     * @summary Records one never-delivered queued prompt (`kind: 'undelivered'`) carrying its text,
     * author, origin source, and reason (`stopped`, `crashed`, or `login`) so the cockpit can
     * restore the prompt into its draft both over the live SSE stream and across reconnects.
     * @param {Object} data
     * @protected
     */
    onPromptUndelivered({author=null, content, promptSource=null, reason=null, sessionId, source=null}={}) {
        let me = this;

        if (!me.ensureSession(sessionId)) return;

        const
            {extras, text} = splitPromptContent(content),
            resolvedSource = promptSource ?? (source && source !== me.seat?.id ? source : null);

        if (!text && !extras.length) return;

        const payload = {
            ...(author ? {author} : {}),
            ...(extras.length ? {blocks: extras} : {}),
            kind: 'undelivered',
            ...(reason ? {reason} : {}),
            role: 'user',
            ...(resolvedSource ? {source: resolvedSource} : {}),
            text
        };

        me.writeEntry(payload);
        me.enforceRetention()
    }

    /**
     * @summary Closes any open buffers and appends one `turn_end` line, then enforces seat retention.
     * @param {Object} data
     * @protected
     */
    onTurnEnd({background=false, cancelledBy=null, error=null, sessionId, stopReason='end_turn', usage=null}={}) {
        let me          = this,
            interrupted = Boolean(error) || stopReason === 'cancelled';

        if (!me.ensureSession(sessionId)) return;

        me.flushAll({includeTools: !background || interrupted, interrupted});
        me.inReplay = false;
        me.turnOpen = false;

        const payload = {
            kind      : 'turn_end',
            stopReason: stopReason ?? 'end_turn'
        };

        if (cancelledBy) payload.cancelledBy = cancelledBy;
        if (usage)       payload.usage       = usage;
        if (error)       payload.error       = error;
        if (interrupted) payload.interrupted = true;

        me.writeEntry(payload);
        me.enforceRetention()
    }

    /**
     * @summary Associates the agent-assigned `messageId` from a prompt acceptance response with the
     * active turn's buffered user message so incoming `user_message` updates reconcile in either order.
     * @param {Object} data
     * @param {String} data.messageId
     * @param {String} [data.sessionId]
     * @protected
     */
    onPromptAccepted({messageId, sessionId}={}) {
        let me = this;

        if (!messageId || (sessionId && me.sessionId && sessionId !== me.sessionId)) return;

        me.activePromptMessageId = messageId;

        const promptStream = me.findTurnPromptStream();

        if (promptStream && promptStream.id === null) {
            promptStream.id = messageId
        } else if (!promptStream && me.flushedPrompt && me.flushedPrompt.id === null) {
            me.flushedPrompt.id = messageId
        }
    }

    /**
     * @summary Begins a new turn and buffers the user prompt content sent to the agent so an agent
     * that also emits a canonical `user_message` update reconciles into one user entry by `messageId`.
     * @param {Object} data
     * @protected
     */
    onTurnStart({author=null, content, promptSource=null, sessionId, source=null}={}) {
        let me = this;

        if (!me.ensureSession(sessionId)) return;

        me.flushAll({interrupted: false});
        me.activePromptMessageId = null;
        me.flushedPrompt         = null;
        me.inReplay              = false;
        me.turn++;
        me.turnOpen              = true;

        const
            {extras, text} = splitPromptContent(content),
            resolvedSource = promptSource ?? (source && source !== me.seat?.id ? source : null);

        if (text || extras.length) {
            me.openStreams.push({
                ...(author ? {author} : {}),
                blocks       : extras,
                chunkCount   : 1,
                fromTurnStart: true,
                id           : null,
                kind         : 'message',
                replayed     : false,
                role         : 'user',
                ...(resolvedSource ? {source: resolvedSource} : {}),
                text,
                turnPrompt   : true
            })
        }
    }

    /**
     * @summary Handles one `session/update` notification from the seat. Replayed history frames are
     * skipped when this session already has persisted entries on disk so `session/load` never
     * duplicates a recorded conversation; into an empty session, alternating user/agent replay
     * frames restore monotonically numbered turns.
     * @param {Object} data
     * @protected
     */
    onUpdate({event=null, replay=false, sessionId, update}={}) {
        let me = this;

        if (!event && (!update || typeof update !== 'object')) return;
        if (!me.ensureSession(sessionId)) return;
        if (replay && me.hasPriorEntries) return;

        if (event) {
            if (event.type === 'dropped' || event.type === 'turn_start' || event.type === 'turn_end' || event.type === 'foreground_state' || event.type === 'config_options' || event.type === 'current_mode') return;

            if (event.type === 'replay_complete') {
                if (me.inReplay) {
                    me.flushAll({interrupted: false});
                    me.inReplay = false
                }
                return
            }

            if (replay) {
                me.inReplay = true
            } else if (me.inReplay) {
                me.flushAll({interrupted: false});
                me.inReplay = false
            }

            if (event.type === 'unknown') {
                if (me.turn === 0) me.turn = 1;
                me.flushStream();
                me.flushPlan();
                me.flushUsage();

                const payload = {
                    ...(event.payload ?? {}),
                    kind: 'unknown',
                    ...(event.updateKind ? {updateKind: event.updateKind} : {})
                };

                if (replay) payload.replayed = true;

                me.writeEntry(payload);
                return
            }

            if (event.itemKind === 'message' || event.itemKind === 'thought') {
                const
                    eventId      = event.id ?? null,
                    eventRole    = event.role ?? null,
                    isUser       = event.itemKind === 'message' && eventRole === 'user',
                    promptStream = isUser && !replay ? me.findTurnPromptStream() : null,
                    adopting     = Boolean(
                        promptStream?.fromTurnStart &&
                        (promptStream.id === null || eventId === null || promptStream.id === eventId)
                    );

                if (adopting) {
                    promptStream.fromTurnStart = false;

                    if (eventId !== null) {
                        promptStream.id          = eventId;
                        me.activePromptMessageId = eventId
                    }

                    if (event.contentChanged !== false) {
                        promptStream.text   = event.item?.text ?? event.deltaText ?? '';
                        promptStream.blocks = [...(event.item?.blocks ?? event.blocks ?? [])];
                        me.emitChunk(promptStream, {
                            blocks: promptStream.blocks,
                            offset: 0,
                            reset : true,
                            text  : promptStream.text
                        })
                    }

                    return
                }

                const existing = me.findOpenStream({id: eventId, kind: event.itemKind, role: eventRole});

                if (existing) {
                    if (eventId !== null) existing.id = eventId;
                    if (replay) existing.replayed = true;

                    if (event.replace) {
                        existing.text   = event.item?.text ?? '';
                        existing.blocks = [...(event.item?.blocks ?? [])];
                        me.emitChunk(existing, {
                            blocks: existing.blocks,
                            offset: 0,
                            reset : true,
                            text  : existing.text
                        })
                    } else if (event.contentChanged !== false) {
                        const deltaText = event.deltaText ?? '';

                        existing.text += deltaText;
                        if (event.blocks?.length) existing.blocks.push(...event.blocks);
                        me.emitChunk(existing, {
                            blocks: event.blocks ?? [],
                            offset: existing.text.length - deltaText.length,
                            reset : false,
                            text  : deltaText
                        })
                    }

                    return
                }

                if (isUser && !replay && eventId !== null && me.flushedPrompt && eventId === me.flushedPrompt.id) {
                    const
                        nextText   = event.item?.text ?? event.deltaText ?? '',
                        nextBlocks = event.item?.blocks ?? event.blocks ?? [],
                        unchanged  = event.contentChanged === false || (
                            nextText === me.flushedPrompt.text &&
                            JSON.stringify(nextBlocks) === JSON.stringify(me.flushedPrompt.blocks)
                        );

                    if (unchanged) return;

                    const {author, source} = me.flushedPrompt;

                    me.flushedPrompt = {
                        ...(author ? {author} : {}),
                        blocks: [...nextBlocks],
                        id    : eventId,
                        ...(source ? {source} : {}),
                        text  : nextText
                    };
                    const stream = {
                        ...(author ? {author} : {}),
                        blocks       : [...nextBlocks],
                        chunkCount   : 1,
                        fromTurnStart: false,
                        id           : eventId,
                        kind         : event.itemKind,
                        replayed     : false,
                        role         : eventRole,
                        ...(source ? {source} : {}),
                        text      : nextText,
                        turnPrompt: true
                    };

                    me.openStreams.push(stream);
                    me.emitChunk(stream, {
                        blocks: stream.blocks,
                        offset: 0,
                        reset : true,
                        text  : stream.text
                    });
                    return
                }

                if (isUser) {
                    me.flushAll({interrupted: false});
                    me.activePromptMessageId = eventId;
                    me.flushedPrompt         = null;
                    me.turn++
                } else {
                    if (me.turn === 0) me.turn = 1;

                    if (me.openPlans.size > 0) {
                        me.flushStreams();
                        me.flushPlan();
                        me.flushUsage()
                    } else {
                        if (eventId === null && me.openStreams.length) {
                            me.flushStreams()
                        }

                        if (!me.openStreams.length) {
                            me.flushUsage()
                        }
                    }
                }

                const stream = {
                    blocks       : [...(event.replace ? (event.item?.blocks ?? []) : (event.blocks ?? []))],
                    chunkCount   : 1,
                    fromTurnStart: false,
                    id           : eventId,
                    kind         : event.itemKind,
                    replayed     : Boolean(replay),
                    role         : eventRole,
                    text         : event.replace ? (event.item?.text ?? '') : (event.deltaText ?? ''),
                    turnPrompt   : isUser && !replay
                };

                me.openStreams.push(stream);
                me.emitChunk(stream, {
                    blocks: stream.blocks,
                    offset: 0,
                    reset : false,
                    text  : stream.text
                });
                return
            }

            if (me.turn === 0) me.turn = 1;

            if (event.itemKind === 'tool_call') {
                const
                    id     = event.id ?? event.wireUpdate?.toolCallId ?? `call-${me.seq + 1}`,
                    merged = event.replace
                        ? {
                            content   : event.item?.content   ?? null,
                            locations : event.item?.locations ?? null,
                            rawInput  : event.item?.rawInput  ?? null,
                            rawOutput : event.item?.rawOutput ?? null,
                            status    : event.item?.status    ?? 'pending',
                            title     : event.item?.title     ?? null,
                            toolCallId: id,
                            toolKind  : event.item?.kind      ?? null
                        }
                        : mergeToolCallUpdate(me.openTools.get(id) ?? null, {...event.wireUpdate, toolCallId: id});

                if (replay) merged.replayed = true;

                if (TERMINAL_TOOL_STATUSES.has(merged.status)) {
                    me.flushStreams();
                    me.flushPlan();
                    me.openTools.delete(id);
                    me.writeToolCall(merged, {interrupted: merged.status === 'cancelled', replayed: Boolean(merged.replayed)})
                } else {
                    if (me.openStreams.length && me.openStreams.every(stream => stream.id === null && !stream.turnPrompt)) {
                        me.flushStreams()
                    }

                    me.openTools.set(id, merged);
                    me.fire('toolProgress', {
                        agentId   : me.agentId ?? null,
                        baseSeq   : me.seq,
                        replayed  : Boolean(replay),
                        sessionId : me.sessionId,
                        tool      : me.redactLive(merged),
                        transcript: me,
                        turn      : me.turn
                    })
                }

                return
            }

            if (event.itemKind === 'plan') {
                const planKey = event.id ?? '__default__';

                if (event.removed) {
                    if (me.openPlans.has(planKey)) {
                        me.openPlans.delete(planKey)
                    } else {
                        me.flushStreams();

                        const payload = {kind: 'plan_removed', planId: event.id ?? null};

                        if (replay) payload.replayed = true;

                        me.writeEntry(payload)
                    }
                } else {
                    if (me.openStreams.length && me.openStreams.every(stream => stream.id === null && !stream.turnPrompt)) {
                        me.flushStreams()
                    }

                    const plan = {
                        ...(event.item ?? {entries: [], planType: 'items'}),
                        replayed: Boolean(replay)
                    };

                    me.openPlans.set(planKey, plan);
                    me.emitPlanProgress(plan)
                }
                return
            }

            if (event.itemKind === 'usage') {
                me.openUsage = {payload: event.item?.usage ?? {}, replayed: Boolean(replay)};
                return
            }

            if (event.itemKind === 'session_info') {
                const title = event.item?.title;

                if (typeof title === 'string' && title.trim()) {
                    me.flushStream();

                    const payload = {kind: 'session_info', title: title.trim()};

                    if (replay) payload.replayed = true;

                    me.writeEntry(payload)
                }
                return
            }
        }

        const kind = update.sessionUpdate;

        if (isDroppedUpdateKind(kind) || kind === 'config_option_update' || kind === 'current_mode_update') return;

        if (replay) {
            me.inReplay = true
        } else if (me.inReplay) {
            me.flushAll({interrupted: false});
            me.inReplay = false
        }

        const descriptor = describeStreamChunk(kind);

        if (descriptor) {
            const
                tail           = me.openStreams.at(-1) ?? null,
                continuingUser = descriptor.kind === 'message' && descriptor.role === 'user' &&
                    tail?.kind === 'message' && tail?.role === 'user' && tail?.id === null;

            if (descriptor.kind === 'message' && descriptor.role === 'user' && !continuingUser) {
                me.flushAll({interrupted: false});
                me.activePromptMessageId = null;
                me.flushedPrompt         = null;
                me.turn++
            } else {
                if (me.turn === 0) me.turn = 1;

                if (!me.openStreams.length) {
                    me.flushPlan();
                    me.flushUsage()
                }
            }

            const
                current         = tail && tail.id === null ? me.openStreams.pop() : null,
                {flushed, open} = joinStreamChunk(current, update);

            if (flushed) me.writeStream(flushed);
            if (replay)  open.replayed = true;
            open.id = null;
            me.openStreams.push(open);

            const
                content = update.content,
                rawText = typeof content === 'string'
                    ? content
                    : (content && typeof content === 'object' && content.type === 'text' && typeof content.text === 'string'
                        ? content.text
                        : ''),
                rawBlock  = content && typeof content === 'object' && !(content.type === 'text' && typeof content.text === 'string')
                    ? content
                    : null,
                chunkText = rawText ? me.redactLive(rawText) : '',
                block     = rawBlock ? me.redactLive(rawBlock) : null;

            if (chunkText || block) {
                me.fire('chunk', {
                    agentId   : me.agentId ?? null,
                    baseSeq   : me.seq,
                    block,
                    kind      : open.kind,
                    offset    : open.text.length - rawText.length,
                    replayed  : Boolean(replay),
                    role      : open.role,
                    sessionId : me.sessionId,
                    text      : chunkText,
                    totalLen  : open.text.length,
                    transcript: me,
                    turn      : me.turn
                })
            }
            return
        }

        if (me.turn === 0) me.turn = 1;

        if (kind === 'tool_call' || kind === 'tool_call_update') {
            me.flushStream();
            me.flushPlan();

            const
                id     = update.toolCallId ?? `call-${me.seq + 1}`,
                merged = mergeToolCallUpdate(me.openTools.get(id) ?? null, {...update, toolCallId: id});

            if (replay) merged.replayed = true;

            if (TERMINAL_TOOL_STATUSES.has(merged.status)) {
                me.openTools.delete(id);
                me.writeToolCall(merged, {interrupted: merged.status === 'cancelled', replayed: Boolean(merged.replayed)})
            } else {
                me.openTools.set(id, merged);
                me.fire('toolProgress', {
                    agentId   : me.agentId ?? null,
                    baseSeq   : me.seq,
                    replayed  : Boolean(replay),
                    sessionId : me.sessionId,
                    tool      : me.redactLive(merged),
                    transcript: me,
                    turn      : me.turn
                })
            }

            return
        }

        if (kind === 'plan') {
            me.flushStream();
            const plan = {entries: update.entries ?? [], planType: 'items', replayed: Boolean(replay)};

            me.openPlans.set('__default__', plan);
            me.fire('planProgress', {
                agentId   : me.agentId ?? null,
                baseSeq   : me.seq,
                entries   : me.redactLive(plan.entries),
                planType  : 'items',
                replayed  : Boolean(replay),
                sessionId : me.sessionId,
                transcript: me,
                turn      : me.turn
            });
            return
        }

        if (kind === 'usage_update') {
            const {sessionUpdate: _ignored, ...rest} = update;

            me.openUsage = {payload: rest, replayed: Boolean(replay)};
            return
        }

        if (kind === 'session_info_update') {
            if (typeof update.title === 'string' && update.title.trim()) {
                me.flushStream();

                const payload = {kind: 'session_info', title: update.title.trim()};

                if (replay) payload.replayed = true;

                me.writeEntry(payload)
            }
            return
        }

        // Unknown future ACP update kind: flush open stream and record verbatim (redacted) so nothing is lost.
        me.flushStream();
        me.flushPlan();
        me.flushUsage();

        const
            {sessionUpdate: _kind, ...rest} = update,
            payload                         = {kind: kind ?? 'update', ...rest};

        if (replay) payload.replayed = true;

        me.writeEntry(payload)
    }

    /**
     * @summary Opens (or reopens after compression/crash/restart) the append-only `.jsonl` file for
     * `sessionId`: restores any archived `.jsonl.gz` back to plain storage first, repairs any
     * incomplete trailing fragment so `seq` stays strictly monotonic, and appends an explicit
     * interrupted `turn_end` marker if the previous live writer exited mid-turn.
     * @param {String} sessionId
     */
    openSession(sessionId) {
        let me = this;

        if (!sessionId || me.sessionId === sessionId) return;

        const dir = me.getDir();

        me.closeSession(false);
        ensureTranscriptDir(dir);

        const
            stem     = sessionFileStem(sessionId),
            filePath = path.join(dir, `${stem}.jsonl`);

        restoreArchivedSession(filePath);

        const
            {lastKind, lastReplayed, lastSeq, lastTurn} = repairTrailingFragment(filePath),
            fd                                          = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, FILE_MODE);

        fs.chmodSync(filePath, FILE_MODE);

        me.fd              = fd;
        me.filePath        = filePath;
        me.hasPriorEntries = lastSeq > 0;
        me.inReplay        = false;
        me.sessionId       = sessionId;
        me.seq             = lastSeq;
        me.turn            = lastTurn;
        me.turnOpen        = false;

        if (lastSeq > 0 && lastTurn > 0 && lastKind !== 'turn_end' && lastKind !== 'undelivered' && !lastReplayed) {
            me.writeEntry({
                interrupted: true,
                kind       : 'turn_end',
                stopReason : 'interrupted'
            })
        }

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
     * it exceeds the configured byte bound (or when `force` is true), returning an inline pointer
     * with exact byte size.
     * @param {*}       value
     * @param {Number}  seq
     * @param {String}  field
     * @param {Object}  [options={}]
     * @param {Boolean} [options.force=false]
     * @returns {*}
     * @protected
     */
    spillIfLarge(value, seq, field, {force=false}={}) {
        let me = this;

        if (value === null || value === undefined) return value;

        const
            maxBytes = me.resultMaxBytes ?? AiConfig.fleet.acp.transcriptResultMaxBytes,
            cut      = cutLargeResult(value, {force, maxBytes});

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
     * @summary Spills oversized `blocks` items (such as base64 images or large embedded resources)
     * beside the `.jsonl` file while keeping block type metadata and exact byte counts inline.
     * @param {Array}  blocks
     * @param {Number} seq
     * @param {Number} maxBytes
     * @returns {Array|Object}
     * @protected
     */
    spillLargeBlocks(blocks, seq, maxBytes) {
        let me = this;

        if (Buffer.byteLength(JSON.stringify(blocks), 'utf8') <= maxBytes) return blocks;

        const bounded = blocks.map((block, index) => {
            if (block === null || block === undefined) return block;

            if (Buffer.byteLength(JSON.stringify(block), 'utf8') <= Math.floor(maxBytes / 2)) {
                return block
            }

            const pointer = me.spillIfLarge(block, seq, `block-${index}`, {force: true});

            return {
                ...(block && typeof block === 'object' && typeof block.type     === 'string' ? {type    : block.type}     : {}),
                ...(block && typeof block === 'object' && typeof block.mimeType === 'string' ? {mimeType: block.mimeType} : {}),
                ...pointer
            }
        });

        if (Buffer.byteLength(JSON.stringify(bounded), 'utf8') <= maxBytes) return bounded;

        const pointer = me.spillIfLarge(blocks, seq, 'blocks', {force: true});

        return {
            count: blocks.length,
            ...pointer
        }
    }

    /**
     * @summary Redacts, bounds every inline field and total encoded JSONL line size, serializes,
     * and appends one complete JSONL line atomically via `O_APPEND`.
     * @param {Object} payload
     * @returns {Object|null} The entry written to disk.
     * @protected
     */
    writeEntry(payload) {
        let me = this;

        if (me.fd === null) return null;

        const
            seq           = ++me.seq,
            maxBytes      = me.resultMaxBytes ?? AiConfig.fleet.acp.transcriptResultMaxBytes,
            maxEntryBytes = Math.min(MAX_TRANSCRIPT_READ_BYTES - 1024, Math.max(maxBytes + 4096, 2048)),
            baseRedacted  = redactValue(payload),
            redacted      = me.seat?.redact ? me.seat.redact(baseRedacted) : baseRedacted;

        for (const field of SPILLABLE_FIELDS) {
            if (Object.hasOwn(redacted, field) && redacted[field] !== null && redacted[field] !== undefined) {
                const count = field === 'entries' && Array.isArray(redacted.entries) ? redacted.entries.length : null;

                redacted[field] = me.spillIfLarge(redacted[field], seq, field);

                if (count !== null && redacted[field]?.truncated) {
                    redacted.count = count
                }
            }
        }

        if (Array.isArray(redacted.blocks)) {
            redacted.blocks = me.spillLargeBlocks(redacted.blocks, seq, maxBytes)
        }

        const buildEntry = body => ({
            agentId  : me.agentId ?? null,
            seq,
            sessionId: me.sessionId,
            ts       : new Date().toISOString(),
            turn     : me.turn,
            ...body
        });

        let entry = buildEntry(redacted),
            line  = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');

        if (line.length > maxEntryBytes) {
            const extraKeys = Object.keys(redacted)
                .filter(key => !PRESERVED_KEYS.has(key) && redacted[key] !== null && redacted[key] !== undefined && !redacted[key]?.truncated)
                .map(key => ({bytes: Buffer.byteLength(JSON.stringify(redacted[key]), 'utf8'), key}))
                .sort((a, b) => b.bytes - a.bytes);

            for (const {bytes, key} of extraKeys) {
                if (line.length <= maxEntryBytes) break;
                if (bytes <= 256) break;

                redacted[key] = me.spillIfLarge(redacted[key], seq, key, {force: true});
                entry         = buildEntry(redacted);
                line          = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8')
            }
        }

        if (line.length > maxEntryBytes) {
            const compact = {
                kind   : redacted.kind ?? 'entry',
                payload: me.spillIfLarge(redacted, seq, 'payload', {force: true})
            };

            if (redacted.role)        compact.role        = redacted.role;
            if (redacted.author)      compact.author      = redacted.author;
            if (redacted.source)      compact.source      = redacted.source;
            if (redacted.reason)      compact.reason      = redacted.reason;
            if (redacted.cancelledBy) compact.cancelledBy = redacted.cancelledBy;
            if (redacted.interrupted) compact.interrupted = true;
            if (redacted.replayed)    compact.replayed    = true;

            entry = buildEntry(compact);
            line  = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8')
        }

        fs.writeSync(me.fd, line);

        me.fire('entry', {
            agentId   : me.agentId ?? null,
            entry,
            sessionId : me.sessionId,
            transcript: me
        });

        return entry
    }

    /**
     * @summary Serializes one completed streaming message or thought into a JSONL line and records
     * a snapshot when flushing the current turn's user prompt.
     * @param {Object}  stream
     * @param {Object}  [options={}]
     * @param {Boolean} [options.interrupted=false]
     * @protected
     */
    writeStream(stream, {interrupted=false}={}) {
        let me = this;

        if (!stream) return;

        if (stream.turnPrompt) {
            me.flushedPrompt = {
                ...(stream.author ? {author: stream.author} : {}),
                blocks: [...stream.blocks],
                id    : stream.id ?? null,
                ...(stream.source ? {source: stream.source} : {}),
                text  : stream.text
            }
        }

        if (!stream.text && !stream.blocks.length) return;

        const payload = {
            kind: stream.kind,
            text: stream.text
        };

        if (stream.role)                       payload.role        = stream.role;
        if (stream.author)                     payload.author      = stream.author;
        if (stream.source)                     payload.source      = stream.source;
        if (stream.blocks.length)              payload.blocks      = stream.blocks;
        if (interrupted && !stream.turnPrompt) payload.interrupted = true;
        if (stream.replayed)                   payload.replayed    = true;

        me.writeEntry(payload)
    }

    /**
     * @summary Writes one finalized tool-call record into the transcript.
     * @param {Object}  tool
     * @param {Object}  [options={}]
     * @param {Boolean} [options.interrupted=false]
     * @param {Boolean} [options.replayed=false]
     * @protected
     */
    writeToolCall(tool, {interrupted=false, replayed=false}={}) {
        const payload = {
            kind      : 'tool_call',
            status    : tool.status,
            title     : tool.title,
            toolCallId: tool.toolCallId
        };

        if (tool.toolKind  !== null) payload.toolKind    = tool.toolKind;
        if (tool.rawInput  !== null) payload.rawInput    = tool.rawInput;
        if (tool.rawOutput !== null) payload.rawOutput   = tool.rawOutput;
        if (tool.content   !== null) payload.content     = tool.content;
        if (tool.locations !== null) payload.locations   = tool.locations;
        if (interrupted)             payload.interrupted = true;
        if (replayed)                payload.replayed    = true;

        this.writeEntry(payload)
    }
}

export default Neo.setupClass(Transcript);
