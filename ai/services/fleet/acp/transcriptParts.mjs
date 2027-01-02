/**
 * @module ai/services/fleet/acp/transcriptParts
 * @summary Pure transformations for ACP seat transcripts: joining streaming chunks, coalescing
 * tool-call updates, cutting large results with byte counts, recursive credential redaction,
 * traversal-proof session stems, and JSONL line parsing. Zero filesystem or I/O side effects.
 */

import crypto              from 'node:crypto';
import {redactCredentials} from '../redactCredentials.mjs';

/**
 * Maximum number of transcript entries returned by one Fleet wire read.
 * @type {Number}
 */
export const MAX_TRANSCRIPT_READ_ENTRIES = 200;

/**
 * Maximum UTF-8 byte budget for the serialized entries returned by one Fleet wire read (256 KB).
 * @type {Number}
 */
export const MAX_TRANSCRIPT_READ_BYTES = 256 * 1024;

/**
 * ACP `session/update` kinds intentionally dropped from durable transcripts because they carry
 * ephemeral capability or UI chrome chatter rather than conversation state.
 * @type {ReadonlyArray<String>}
 */
export const DROPPED_UPDATE_KINDS = Object.freeze([
    'available_commands_update'
]);

/**
 * Terminal tool-call statuses that close an in-flight tool call into one finished JSONL line.
 * @type {ReadonlySet<String>}
 */
export const TERMINAL_TOOL_STATUSES = Object.freeze(new Set(['cancelled', 'completed', 'failed']));

const
    PREVIEW_MAX_BYTES        = 1024,
    SAFE_STEM_RE             = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/,
    SECRET_KEY_RE            = /^(?:(?:proxy-)?authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|passwd|pwd|privateKey|signingKey)$/i,
    STREAM_CHUNK_DESCRIPTORS = Object.freeze({
        agent_message_chunk: Object.freeze({kind: 'message', role: 'agent'}),
        agent_thought_chunk: Object.freeze({kind: 'thought', role: null}),
        user_message_chunk : Object.freeze({kind: 'message', role: 'user'})
    }),
    preservedEntryKeys       = new Set(['actor', 'agentId', 'author', 'cancelledBy', 'category', 'changeKind', 'count', 'interrupted', 'kind', 'optionId', 'reason', 'replayed', 'role', 'seq', 'sessionId', 'source', 'status', 'stopReason', 'toolCallId', 'ts', 'turn']),
    spillableEntryFields     = ['content', 'entries', 'rawInput', 'rawOutput', 'result', 'text'];

/**
 * @summary Reports whether a session update kind is pure protocol chatter dropped from transcripts.
 * @param {String} sessionUpdate
 * @returns {Boolean}
 */
export function isDroppedUpdateKind(sessionUpdate) {
    return DROPPED_UPDATE_KINDS.includes(sessionUpdate)
}

/**
 * @summary Returns `{kind, role}` for a streaming chunk update, or `null` for non-chunk updates.
 * @param {String} sessionUpdate
 * @returns {{kind: String, role: String|null}|null}
 */
export function describeStreamChunk(sessionUpdate) {
    return Object.hasOwn(STREAM_CHUNK_DESCRIPTORS, sessionUpdate)
        ? STREAM_CHUNK_DESCRIPTORS[sessionUpdate]
        : null
}

/**
 * @summary Pure chunk joiner: appends one `*_chunk` update onto an open stream buffer (or creates a
 * fresh buffer when `current` is null or belongs to a different kind/role). Preserves every text
 * fragment and every non-text content block so nothing person-visible is lost while collapsing
 * thousands of chunk frames into one finished entry.
 * @param {Object|null} current Existing open stream buffer, or `null`.
 * @param {Object}      update  ACP `session/update` payload carrying `sessionUpdate` and `content`.
 * @returns {{flushed: Object|null, open: Object}} Any previous buffer that closed before starting a
 *     new stream, plus the updated open buffer.
 */
export function joinStreamChunk(current, update) {
    const descriptor = describeStreamChunk(update?.sessionUpdate);

    if (!descriptor) {
        return {flushed: current ?? null, open: null}
    }

    const
        sameStream = Boolean(current && current.kind === descriptor.kind && current.role === descriptor.role),
        flushed    = sameStream ? null : (current ?? null),
        base       = sameStream ? current : {
            blocks    : [],
            chunkCount: 0,
            kind      : descriptor.kind,
            role      : descriptor.role,
            text      : ''
        },
        content    = update.content,
        nextBlocks = [...base.blocks];

    let nextText = base.text;

    if (typeof content === 'string') {
        nextText += content
    } else if (content && typeof content === 'object') {
        if (content.type === 'text' && typeof content.text === 'string') {
            nextText += content.text
        } else {
            nextBlocks.push(content)
        }
    }

    return {
        flushed,
        open: {
            blocks    : nextBlocks,
            chunkCount: base.chunkCount + 1,
            kind      : base.kind,
            role      : base.role,
            text      : nextText
        }
    }
}

/**
 * @summary Pure tool-call coalescer: merges an incoming `tool_call` or `tool_call_update` frame into
 * the accumulated state for that `toolCallId`, collapsing intermediate progress frames into a single
 * record that emits once the tool call reaches a terminal status or is interrupted.
 * @param {Object|null} current Existing buffered state for this `toolCallId`, or `null`.
 * @param {Object}      update  ACP `tool_call` or `tool_call_update` payload.
 * @returns {Object} New immutable tool-call state.
 */
export function mergeToolCallUpdate(current, update) {
    const base = current ?? {
        content    : null,
        locations  : null,
        rawInput   : null,
        rawOutput  : null,
        status     : 'pending',
        title      : null,
        toolCallId : update.toolCallId ?? null,
        toolKind   : null,
        updateCount: 0
    };

    let nextContent = base.content;

    if (update.content !== undefined) {
        if (Array.isArray(update.content)) {
            nextContent = Array.isArray(base.content) && update.sessionUpdate === 'tool_call_update' && update.append
                ? [...base.content, ...update.content]
                : update.content
        } else if (typeof update.content === 'string') {
            nextContent = typeof base.content === 'string' && update.sessionUpdate === 'tool_call_update' && update.append
                ? base.content + update.content
                : update.content
        } else {
            nextContent = update.content
        }
    }

    return {
        content    : nextContent,
        locations  : update.locations  !== undefined ? update.locations  : base.locations,
        rawInput   : update.rawInput   !== undefined ? update.rawInput   : base.rawInput,
        rawOutput  : update.rawOutput  !== undefined ? update.rawOutput  : base.rawOutput,
        status     : update.status     !== undefined ? update.status     : base.status,
        title      : update.title      !== undefined ? update.title      : base.title,
        toolCallId : update.toolCallId !== undefined ? update.toolCallId : base.toolCallId,
        toolKind   : update.kind       !== undefined ? update.kind       : base.toolKind,
        updateCount: base.updateCount + 1
    }
}

/**
 * @summary Recursively replaces every known credential shape across strings, arrays, and plain
 * objects using the repository's shared {@link redactCredentials} authority.
 * @param {*} value
 * @returns {*} Redacted deep copy.
 */
export function redactValue(value) {
    if (typeof value === 'string') return redactCredentials(value);
    if (Array.isArray(value))      return value.map(item => redactValue(item));

    if (value && typeof value === 'object') {
        const out = {};

        for (const [key, item] of Object.entries(value)) {
            if (SECRET_KEY_RE.test(key) && typeof item === 'string' && item.length > 0) {
                out[key] = '[redacted]'
            } else {
                out[key] = redactValue(item)
            }
        }

        return out
    }

    return value
}

/**
 * @summary Cuts a UTF-8 string cleanly at `maxBytes` without splitting multi-byte characters or
 * UTF-16 surrogate pairs.
 * @param {String} text
 * @param {Number} maxBytes
 * @returns {String}
 * @private
 */
function sliceUtf8(text, maxBytes) {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

    let low  = 0,
        high = text.length;

    while (low < high) {
        const mid = (low + high + 1) >> 1;

        if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
            low = mid
        } else {
            high = mid - 1
        }
    }

    if (low > 0) {
        const code = text.charCodeAt(low - 1);

        if (code >= 0xD800 && code <= 0xDBFF) low--
    }

    return text.slice(0, low)
}

/**
 * @summary Pure large-result cutter: measures a value's serialized UTF-8 byte length and, when it
 * exceeds `maxBytes` (or `force` is set), returns a compact preview alongside the full payload to
 * spill beside the transcript file with its exact byte size.
 * @param {*}       value
 * @param {Object}  [options={}]
 * @param {Boolean} [options.force=false]
 * @param {Number}  [options.maxBytes=16384]
 * @param {Number}  [options.previewBytes=1024]
 * @returns {{bytes: Number, extension: String, payload: String|null, preview: *, truncated: Boolean}}
 */
export function cutLargeResult(value, {force=false, maxBytes=16 * 1024, previewBytes=PREVIEW_MAX_BYTES}={}) {
    if (value === null || value === undefined) {
        return {bytes: 0, extension: 'txt', payload: null, preview: value, truncated: false}
    }

    const
        isString   = typeof value === 'string',
        serialized = isString ? value : JSON.stringify(value),
        bytes      = Buffer.byteLength(serialized, 'utf8');

    if (!force && bytes <= maxBytes) {
        return {bytes, extension: isString ? 'txt' : 'json', payload: null, preview: value, truncated: false}
    }

    const bound = Math.max(64, Math.min(previewBytes, maxBytes));

    return {
        bytes,
        extension: isString ? 'txt' : 'json',
        payload  : serialized,
        preview  : sliceUtf8(serialized, bound),
        truncated: true
    }
}

/**
 * @summary Spills oversized `blocks` items (such as base64 images or large embedded resources)
 * through `spill` while preserving block type metadata and exact byte counts inline.
 * @param {Array}    blocks
 * @param {Number}   maxBytes
 * @param {Function} spill
 * @returns {Array|Object}
 * @private
 */
function boundLargeBlocks(blocks, maxBytes, spill) {
    if (Buffer.byteLength(JSON.stringify(blocks), 'utf8') <= maxBytes) return blocks;

    const bounded = blocks.map((block, index) => {
        if (block === null || block === undefined) return block;

        if (Buffer.byteLength(JSON.stringify(block), 'utf8') <= Math.floor(maxBytes / 2)) {
            return block
        }

        const pointer = spill(block, `block-${index}`, {force: true});

        return {
            ...(block && typeof block === 'object' && typeof block.type     === 'string' ? {type    : block.type}     : {}),
            ...(block && typeof block === 'object' && typeof block.mimeType === 'string' ? {mimeType: block.mimeType} : {}),
            ...pointer
        }
    });

    if (Buffer.byteLength(JSON.stringify(bounded), 'utf8') <= maxBytes) return bounded;

    return {
        count: blocks.length,
        ...spill(blocks, 'blocks', {force: true})
    }
}

/**
 * @summary Bounds every inline field and total serialized JSONL line size of one redacted
 * transcript entry through `spill`. `message` and `thought` text stay whole up to `messageMaxBytes`
 * and keep their UTF-8-safe prefix up to that bound with full size and `truncated: true` above it,
 * while tool results, non-text blocks, and all other fields remain bounded by `resultMaxBytes`.
 * @param {Object}   redacted
 * @param {Object}   options
 * @param {Function} options.buildEntry
 * @param {Number}   options.messageMaxBytes
 * @param {Number}   options.resultMaxBytes
 * @param {Function} options.spill
 * @returns {{entry: Object, line: Buffer}}
 */
export function boundTranscriptEntry(redacted, {buildEntry, messageMaxBytes, resultMaxBytes, spill}) {
    const
        isTextEntry   = redacted.kind === 'message' || redacted.kind === 'thought',
        rawText       = isTextEntry && typeof redacted.text === 'string' ? redacted.text : null,
        textEntryCap  = Math.min(
            MAX_TRANSCRIPT_READ_BYTES - 32 * 1024,
            messageMaxBytes + Math.max(4096, Math.min(64 * 1024, Math.floor(messageMaxBytes / 2)))
        ),
        maxEntryBytes = Math.min(
            MAX_TRANSCRIPT_READ_BYTES - 1024,
            Math.max(resultMaxBytes + 4096, isTextEntry ? textEntryCap : 0, 2048)
        );

    for (const field of spillableEntryFields) {
        if (Object.hasOwn(redacted, field) && redacted[field] !== null && redacted[field] !== undefined) {
            const count = field === 'entries' && Array.isArray(redacted.entries) ? redacted.entries.length : null;

            redacted[field] = isTextEntry && field === 'text'
                ? spill(redacted[field], field, {maxBytes: messageMaxBytes, previewBytes: messageMaxBytes})
                : spill(redacted[field], field);

            if (count !== null && redacted[field]?.truncated) {
                redacted.count = count
            }
        }
    }

    if (Array.isArray(redacted.blocks)) {
        redacted.blocks = boundLargeBlocks(redacted.blocks, resultMaxBytes, spill)
    }

    let entry = buildEntry(redacted),
        line  = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');

    if (line.length > maxEntryBytes) {
        const extraKeys = Object.keys(redacted)
            .filter(key => !preservedEntryKeys.has(key) && !(isTextEntry && key === 'text') && redacted[key] !== null && redacted[key] !== undefined && !redacted[key]?.truncated)
            .map(key => ({bytes: Buffer.byteLength(JSON.stringify(redacted[key]), 'utf8'), key}))
            .sort((a, b) => b.bytes - a.bytes);

        for (const {bytes, key} of extraKeys) {
            if (line.length <= maxEntryBytes) break;
            if (bytes <= 256) break;

            redacted[key] = spill(redacted[key], key, {force: true});
            entry         = buildEntry(redacted);
            line          = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8')
        }
    }

    if (line.length > maxEntryBytes && rawText !== null) {
        let previewBudget = Math.min(messageMaxBytes, Buffer.byteLength(rawText, 'utf8'));

        while (line.length > maxEntryBytes && previewBudget > 64) {
            const
                targetBytes = Math.max(64, maxEntryBytes - 1024),
                currentLen  = typeof redacted.text === 'string'
                    ? Buffer.byteLength(redacted.text, 'utf8')
                    : Buffer.byteLength(redacted.text?.preview ?? '', 'utf8'),
                scaled      = Math.floor(currentLen * (targetBytes / line.length));

            previewBudget = Math.max(64, Math.min(previewBudget - 1, scaled));
            redacted.text = spill(rawText, 'text', {
                force       : true,
                maxBytes    : messageMaxBytes,
                previewBytes: previewBudget
            });
            entry = buildEntry(redacted);
            line  = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8')
        }
    }

    if (line.length > maxEntryBytes) {
        const compact = {
            kind   : redacted.kind ?? 'entry',
            payload: spill(redacted, 'payload', {force: true})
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

    return {entry, line}
}

/**
 * @summary Derives a traversal-proof, deterministic filename stem for a foreign ACP `sessionId`.
 * Safe ASCII identifiers pass through directly; anything containing path separators, dots, spaces,
 * or excessive length gets a sanitized prefix plus a 16-hex SHA-256 suffix.
 * @param {String} sessionId
 * @returns {String}
 */
export function sessionFileStem(sessionId) {
    const raw = String(sessionId ?? '').trim();

    if (raw && raw !== '.' && raw !== '..' && SAFE_STEM_RE.test(raw)) {
        return raw
    }

    const
        prefix = raw.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'session',
        digest = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);

    return `${prefix}-${digest}`
}

/**
 * @summary Parses one JSONL line if and only if it yields a valid plain entry object with an
 * integer `seq`. Corrupt or truncated crash-tail lines return `null` instead of throwing.
 * @param {String} line
 * @returns {Object|null}
 */
export function parseTranscriptLine(line) {
    if (!line || line[0] !== '{') return null;

    try {
        const entry = JSON.parse(line);

        return entry && typeof entry === 'object' && !Array.isArray(entry) && Number.isInteger(entry.seq)
            ? entry
            : null
    } catch {
        return null
    }
}

/**
 * @summary Builds one `turn_end` payload when a live ACP seat exits (`stopped` or `failed`)
 * mid-turn. Stopped seats emit an interrupted `turn_end` without an `error`; failed seats carry
 * the exit reason under `stopReason: 'error'`.
 * @param {'failed'|'stopped'} state
 * @param {String|null}        [exitReason=null]
 * @returns {Object}
 */
export function buildSeatExitTurnEnd(state, exitReason=null) {
    if (state === 'failed') {
        const error = typeof exitReason === 'string' && exitReason.trim()
            ? exitReason.trim()
            : 'the agent process ended unexpectedly';

        return {error, interrupted: true, kind: 'turn_end', stopReason: 'error'}
    }

    return {interrupted: true, kind: 'turn_end', stopReason: 'interrupted'}
}

/**
 * @summary Builds one normalized `turn_end` entry payload and interruption flag from a settled
 * turn outcome.
 * @param {Object}      [options={}]
 * @param {String|null} [options.cancelledBy=null]
 * @param {String|null} [options.error=null]
 * @param {String|null} [options.stopReason='end_turn']
 * @param {Object|null} [options.usage=null]
 * @returns {{interrupted: Boolean, payload: Object}}
 */
export function buildTurnEndEntry({cancelledBy=null, error=null, stopReason='end_turn', usage=null}={}) {
    const
        resolvedStop = stopReason ?? 'end_turn',
        interrupted  = Boolean(error) || resolvedStop === 'cancelled' || resolvedStop === 'interrupted',
        payload      = {
            kind      : 'turn_end',
            stopReason: resolvedStop
        };

    if (cancelledBy) payload.cancelledBy = cancelledBy;
    if (usage)       payload.usage       = usage;
    if (error)       payload.error       = error;
    if (interrupted) payload.interrupted = true;

    return {interrupted, payload}
}

/**
 * @summary Splits prompt content (string or ACP content-block array) into concatenated plain text
 * and any trailing non-text blocks.
 * @param {String|Object[]} content
 * @returns {{extras: Object[], text: String}}
 */
export function splitPromptContent(content) {
    const blocks = Array.isArray(content) ? content : [{text: String(content ?? ''), type: 'text'}];

    return {
        extras: blocks.filter(block => block?.type !== 'text'),
        text  : blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
    }
}
