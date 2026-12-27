/**
 * @module ai/services/fleet/acp/transcriptStore
 * @summary Crash-safe JSONL filesystem operations for ACP seat transcripts: owner-only directory
 * setup (`0o700`), trailing-fragment recovery, O(tail) reverse & O(log N) binary-search readers,
 * head+tail session listing, and atomic oldest-closed-session gzip retention.
 */

import fs   from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
    MAX_TRANSCRIPT_READ_BYTES,
    MAX_TRANSCRIPT_READ_ENTRIES,
    parseTranscriptLine,
    sessionFileStem
} from './transcriptParts.mjs';

const
    AGENT_ID_RE      = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/,
    DIR_MODE         = 0o700,
    FILE_MODE        = 0o600,
    HEAD_SCAN_BYTES  = 32 * 1024,
    PROBE_HALF_BYTES = 4 * 1024,
    TAIL_CHUNK_BYTES = 64 * 1024;

/**
 * @summary Resolves one validated seat's transcript folder beneath `agentsRoot`, returning `null`
 * when `agentId` is blank or attempts path traversal.
 * @param {String} agentsRoot
 * @param {*}      agentId
 * @returns {String|null}
 * @private
 */
function resolveSeatDir(agentsRoot, agentId) {
    if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) return null;

    return path.resolve(agentsRoot, agentId, 'transcripts')
}

/**
 * @summary Bridge helper: lists recorded ACP transcript sessions for one validated `agentId` under
 * `agentsRoot`.
 * @param {String} agentsRoot
 * @param {Object} [params={}]
 * @returns {{agentId: String|null, reason?: String, sessions: Object[]}}
 */
export function listSeatTranscriptsFromHost(agentsRoot, params={}) {
    const dir = resolveSeatDir(agentsRoot, params?.agentId);

    if (!dir) {
        return {agentId: params?.agentId ?? null, reason: 'agentId must be a valid seat identifier', sessions: []}
    }

    return listTranscripts({agentId: params.agentId, dir})
}

/**
 * @summary Bridge helper: reads bounded entries (`<= 200` entries, `<= 256 KB`) from one recorded
 * ACP session under `agentsRoot`, returning an empty list with a reason on invalid seat or unknown
 * session.
 * @param {String} agentsRoot
 * @param {Object} [params={}]
 * @returns {Object}
 */
export function readSeatTranscriptFromHost(agentsRoot, params={}) {
    const dir = resolveSeatDir(agentsRoot, params?.agentId);

    if (!dir) {
        return {
            agentId         : params?.agentId ?? null,
            bytes           : 0,
            entries         : [],
            firstSeq        : null,
            hasMore         : false,
            lastSeq         : null,
            reason          : 'agentId must be a valid seat identifier',
            sessionId       : params?.sessionId ?? null,
            truncatedByBytes: false
        }
    }

    return readTranscript({
        after        : params?.after ?? null,
        agentId      : params.agentId,
        before       : params?.before ?? null,
        dir,
        lastTurnFirst: Boolean(params?.lastTurnFirst),
        limit        : params?.limit,
        sessionId    : params?.sessionId,
        turn         : params?.turn ?? null
    })
}

/**
 * @summary Ensures a seat's transcript folder exists with owner-only (`0o700`) permissions.
 * @param {String} dir
 */
export function ensureTranscriptDir(dir) {
    fs.mkdirSync(dir, {mode: DIR_MODE, recursive: true});
    fs.chmodSync(dir, DIR_MODE)
}

/**
 * @summary Restores an archived `.jsonl.gz` session back to plain `.jsonl` atomically before a
 * writer reopens that session, preserving every prior turn and sequence number across rotations.
 * If both plain and `.gz` copies exist from an interrupted prior rename/unlink, retains the non-empty
 * plain copy and removes the redundant archive.
 * @param {String} filePath Path to the plain `.jsonl` file.
 * @returns {Boolean} `true` when an archived copy was restored or reconciled.
 */
export function restoreArchivedSession(filePath) {
    const gzPath = `${filePath}.gz`;

    if (!fs.existsSync(gzPath)) return false;

    const hasPlainContent = fs.existsSync(filePath) && fs.statSync(filePath).size > 0;

    if (!hasPlainContent) {
        const
            tmpPath = `${filePath}.${process.pid}.restore.tmp`,
            plain   = zlib.gunzipSync(fs.readFileSync(gzPath));

        fs.writeFileSync(tmpPath, plain, {mode: FILE_MODE});
        fs.chmodSync(tmpPath, FILE_MODE);
        fs.renameSync(tmpPath, filePath)
    }

    fs.unlinkSync(gzPath);

    return true
}

/**
 * @summary Repairs a crash-truncated trailing fragment at the end of an existing `.jsonl` file by
 * truncating back to the last complete valid JSONL line boundary so subsequent appends never fuse
 * onto half-written bytes.
 * @param {String} filePath
 * @returns {{lastKind: String|null, lastReplayed: Boolean, lastSeq: Number, lastTurn: Number}} Monotonic counters and state restored from the last valid line.
 */
export function repairTrailingFragment(filePath) {
    const empty = {lastKind: null, lastReplayed: false, lastSeq: 0, lastTurn: 0};

    if (!fs.existsSync(filePath)) return empty;

    const
        fd   = fs.openSync(filePath, 'r+'),
        size = fs.fstatSync(fd).size;

    try {
        if (size === 0) return empty;

        let pos      = size,
            carry    = Buffer.alloc(0),
            validEnd = size;

        while (pos > 0) {
            const
                readStart = Math.max(0, pos - TAIL_CHUNK_BYTES),
                readLen   = pos - readStart,
                buf       = Buffer.allocUnsafe(readLen);

            fs.readSync(fd, buf, 0, readLen, readStart);

            const
                combined = carry.length ? Buffer.concat([buf, carry]) : buf,
                basePos  = readStart;

            let end = combined.length;

            if (pos === size && combined[end - 1] !== 0x0a) {
                const prevNl = combined.lastIndexOf(0x0a);

                if (prevNl === -1) {
                    if (readStart === 0) {
                        fs.ftruncateSync(fd, 0);
                        return empty
                    }

                    carry    = combined;
                    validEnd = readStart;
                    pos      = readStart;
                    continue
                }

                validEnd = basePos + prevNl + 1;
                end      = prevNl + 1
            }

            while (end > 0) {
                const
                    lineEnd   = end - 1,
                    prevNl    = lineEnd > 0 ? combined.lastIndexOf(0x0a, lineEnd - 1) : -1,
                    lineStart = prevNl + 1;

                if (prevNl === -1 && readStart > 0) {
                    carry = combined.subarray(0, end);
                    break
                }

                const entry = parseTranscriptLine(combined.subarray(lineStart, lineEnd).toString('utf8'));

                if (entry) {
                    const keepBytes = basePos + end;

                    if (keepBytes < size) fs.ftruncateSync(fd, keepBytes);

                    return {
                        lastKind    : entry.kind ?? null,
                        lastReplayed: Boolean(entry.replayed),
                        lastSeq     : entry.seq,
                        lastTurn    : Number.isInteger(entry.turn) ? entry.turn : 0
                    }
                }

                validEnd = basePos + lineStart;
                end      = lineStart
            }

            if (readStart === 0) {
                if (validEnd < size) fs.ftruncateSync(fd, 0);
                return empty
            }

            pos = readStart
        }

        return empty
    } finally {
        fs.closeSync(fd)
    }
}

/**
 * @summary Reads the last valid complete entries from an open `.jsonl` fd by walking backwards in
 * fixed-size chunks from `endOffset` without scanning earlier bytes of the file.
 * @param {Number}   fd
 * @param {Number}   endOffset Exclusive byte offset to walk backward from (usually file size).
 * @param {Object}   options
 * @param {Function} [options.accept] Optional predicate `(entry) => 'take'|'skip'|'stop'`.
 * @param {Number}   options.limit
 * @param {Number}   options.maxBytes
 * @returns {{bytes: Number, entries: Object[], hasMore: Boolean, truncatedByBytes: Boolean}}
 * @private
 */
function readTailEntries(fd, endOffset, {accept=null, limit, maxBytes}) {
    const entries = [];
    let   bytes   = 0,
          carry            = Buffer.alloc(0),
          hasMore          = false,
          pos              = endOffset,
          truncatedByBytes = false;

    while (pos > 0) {
        const
            readStart = Math.max(0, pos - TAIL_CHUNK_BYTES),
            readLen   = pos - readStart,
            buf       = Buffer.allocUnsafe(readLen),
            actual    = fs.readSync(fd, buf, 0, readLen, readStart),
            slice     = actual < readLen ? buf.subarray(0, actual) : buf,
            combined  = carry.length ? Buffer.concat([slice, carry]) : slice;

        let end = combined.length;

        if (pos === endOffset && end > 0 && combined[end - 1] !== 0x0a) {
            const prevNl = combined.lastIndexOf(0x0a);

            if (prevNl === -1) {
                carry = combined;
                pos   = readStart;
                continue
            }

            end = prevNl + 1
        }

        carry = Buffer.alloc(0);

        while (end > 0) {
            const
                lineEnd = end - 1,
                prevNl  = lineEnd > 0 ? combined.lastIndexOf(0x0a, lineEnd - 1) : -1;

            if (prevNl === -1 && readStart > 0) {
                carry = combined.subarray(0, end);
                break
            }

            const
                lineStart = prevNl + 1,
                rawLine   = combined.subarray(lineStart, lineEnd).toString('utf8'),
                entry     = parseTranscriptLine(rawLine);

            end = lineStart;

            if (!entry) continue;

            const verdict = accept ? accept(entry) : 'take';

            if (verdict === 'stop') return {bytes, entries: entries.reverse(), hasMore, truncatedByBytes};
            if (verdict === 'skip') continue;

            const entryBytes = Buffer.byteLength(rawLine, 'utf8') + 1;

            if (entries.length >= limit) {
                hasMore = true;
                return {bytes, entries: entries.reverse(), hasMore, truncatedByBytes}
            }

            if (entries.length > 0 && bytes + entryBytes > maxBytes) {
                hasMore          = true;
                truncatedByBytes = true;
                return {bytes, entries: entries.reverse(), hasMore, truncatedByBytes}
            }

            entries.push(entry);
            bytes += entryBytes
        }

        pos = readStart
    }

    return {bytes, entries: entries.reverse(), hasMore, truncatedByBytes}
}

/**
 * @summary Reads the complete newline-delimited record `[lineStart, lineEnd)` containing byte `mid`
 * within record-aligned bounds `[low, high]`. Uses a single small centered read for typical lines
 * and widens in chunks for arbitrarily long records so binary search stays O(log N) on large files
 * while guaranteeing strict interval shrinkage on long lines.
 * @param {Number} fd
 * @param {Number} low   Record-aligned inclusive lower bound.
 * @param {Number} high  Record-aligned exclusive upper bound.
 * @param {Number} mid   Byte offset in `[low, high)`.
 * @returns {{entry: Object|null, lineEnd: Number, lineStart: Number, terminated: Boolean}}
 * @private
 */
function readEntryContaining(fd, low, high, mid) {
    const
        probeStart = Math.max(low, mid - PROBE_HALF_BYTES),
        probeEnd   = Math.min(high, mid + PROBE_HALF_BYTES),
        probeBuf   = Buffer.allocUnsafe(probeEnd - probeStart),
        probeRead  = fs.readSync(fd, probeBuf, 0, probeBuf.length, probeStart),
        relMid     = mid - probeStart;

    let lineStart = low;

    if (mid > low) {
        const localPrev = relMid > 0 ? probeBuf.lastIndexOf(0x0a, Math.min(relMid - 1, probeRead - 1)) : -1;

        if (localPrev !== -1) {
            lineStart = probeStart + localPrev + 1
        } else if (probeStart > low) {
            let scanEnd = probeStart;

            while (scanEnd > low) {
                const
                    scanStart = Math.max(low, scanEnd - TAIL_CHUNK_BYTES),
                    chunkBuf  = Buffer.allocUnsafe(scanEnd - scanStart),
                    got       = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, scanStart),
                    nl        = chunkBuf.lastIndexOf(0x0a, got - 1);

                if (nl !== -1) {
                    lineStart = scanStart + nl + 1;
                    break
                }

                scanEnd = scanStart
            }
        }
    }

    let lineEnd    = high,
        terminated = false;

    const localNext = relMid < probeRead ? probeBuf.indexOf(0x0a, relMid) : -1;

    if (localNext !== -1) {
        lineEnd    = probeStart + localNext + 1;
        terminated = true
    } else if (probeEnd < high) {
        let scanStart = probeEnd;

        while (scanStart < high) {
            const
                scanEnd  = Math.min(high, scanStart + TAIL_CHUNK_BYTES),
                chunkBuf = Buffer.allocUnsafe(scanEnd - scanStart),
                got      = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, scanStart),
                nl       = chunkBuf.indexOf(0x0a, 0);

            if (nl !== -1 && nl < got) {
                lineEnd    = scanStart + nl + 1;
                terminated = true;
                break
            }

            scanStart = scanEnd
        }
    }

    const textEnd = terminated ? lineEnd - 1 : lineEnd;
    let   rawLine;

    if (lineStart >= probeStart && textEnd <= probeStart + probeRead) {
        rawLine = probeBuf.subarray(lineStart - probeStart, textEnd - probeStart).toString('utf8')
    } else {
        const
            len     = Math.max(0, textEnd - lineStart),
            lineBuf = Buffer.allocUnsafe(len),
            got     = len > 0 ? fs.readSync(fd, lineBuf, 0, len, lineStart) : 0;

        rawLine = lineBuf.subarray(0, got).toString('utf8')
    }

    return {
        entry: parseTranscriptLine(rawLine),
        lineEnd,
        lineStart,
        terminated
    }
}

/**
 * @summary Binary-searches a sorted append-only `.jsonl` file for the exact record-aligned byte
 * offset of the first entry whose `keyFn(entry) >= target`. Every iteration strictly shrinks
 * `[low, high)` by at least half regardless of line length, terminating in O(log(fileSize)) steps.
 * @param {Number}   fd
 * @param {Number}   size
 * @param {Number}   target
 * @param {Function} keyFn
 * @returns {Number}
 * @private
 */
function lowerBoundByteOffset(fd, size, target, keyFn) {
    const maxSteps = Math.ceil(Math.log2(size + 1)) + 8;

    let low   = 0,
        high  = size,
        steps = 0;

    while (low < high) {
        if (++steps > maxSteps) {
            throw new Error(`lowerBoundByteOffset exceeded O(log N) step bound (${maxSteps}) for size ${size}`)
        }

        const
            mid = Math.floor((low + high) / 2),
            rec = readEntryContaining(fd, low, high, mid);

        if (!rec.entry) {
            if (!rec.terminated && rec.lineEnd === high) {
                high = rec.lineStart
            } else {
                low = rec.lineEnd
            }
        } else if (keyFn(rec.entry) < target) {
            low = rec.lineEnd
        } else {
            high = rec.lineStart
        }
    }

    return low
}

/**
 * @summary Reads entries forward from `startOffset` in an open `.jsonl` file, enforcing both the
 * entry-count limit and the serialized UTF-8 byte ceiling.
 * @param {Number}   fd
 * @param {Number}   size
 * @param {Number}   startOffset
 * @param {Object}   options
 * @param {Function} [options.accept]
 * @param {Number}   options.limit
 * @param {Number}   options.maxBytes
 * @returns {{bytes: Number, entries: Object[], hasMore: Boolean, truncatedByBytes: Boolean}}
 * @private
 */
function readForwardEntries(fd, size, startOffset, {accept=null, limit, maxBytes}) {
    const entries = [];
    let   bytes   = 0,
          hasMore          = false,
          pos              = Math.max(0, startOffset),
          rest             = Buffer.alloc(0),
          skipHead         = pos > 0,
          truncatedByBytes = false;

    while (pos < size) {
        const
            readLen  = Math.min(TAIL_CHUNK_BYTES, size - pos),
            buf      = Buffer.allocUnsafe(readLen),
            actual   = fs.readSync(fd, buf, 0, readLen, pos),
            chunk    = actual < readLen ? buf.subarray(0, actual) : buf,
            combined = rest.length ? Buffer.concat([rest, chunk]) : chunk;

        let cursor = 0;

        if (skipHead) {
            const prev = Buffer.allocUnsafe(1);

            fs.readSync(fd, prev, 0, 1, startOffset - 1);

            if (prev[0] !== 0x0a) {
                const firstNl = combined.indexOf(0x0a);

                if (firstNl === -1) {
                    pos += actual;
                    continue
                }

                cursor = firstNl + 1
            }

            skipHead = false
        }

        while (cursor < combined.length) {
            const nl = combined.indexOf(0x0a, cursor);

            if (nl === -1) break;

            const
                rawLine = combined.subarray(cursor, nl).toString('utf8'),
                entry   = parseTranscriptLine(rawLine);

            cursor = nl + 1;

            if (!entry) continue;

            const verdict = accept ? accept(entry) : 'take';

            if (verdict === 'stop') return {bytes, entries, hasMore, truncatedByBytes};
            if (verdict === 'skip') continue;

            const entryBytes = Buffer.byteLength(rawLine, 'utf8') + 1;

            if (entries.length >= limit) {
                hasMore = true;
                return {bytes, entries, hasMore, truncatedByBytes}
            }

            if (entries.length > 0 && bytes + entryBytes > maxBytes) {
                hasMore          = true;
                truncatedByBytes = true;
                return {bytes, entries, hasMore, truncatedByBytes}
            }

            entries.push(entry);
            bytes += entryBytes
        }

        rest = combined.subarray(cursor);
        pos += actual
    }

    return {bytes, entries, hasMore, truncatedByBytes}
}

/**
 * @summary Reorders a chronological array of entries so the newest turn comes first while preserving
 * ascending `seq` order within each turn.
 * @param {Object[]} entries
 * @returns {Object[]}
 * @private
 */
function orderLastTurnFirst(entries) {
    const
        byTurn    = new Map(),
        turnOrder = [];

    for (const entry of entries) {
        const key = Number.isInteger(entry.turn) ? entry.turn : 0;

        if (!byTurn.has(key)) {
            byTurn.set(key, []);
            turnOrder.push(key)
        }

        byTurn.get(key).push(entry)
    }

    turnOrder.sort((a, b) => b - a);

    return turnOrder.flatMap(turn => byTurn.get(turn))
}

/**
 * @summary Applies the same paging/filter rules to an in-memory array of entries decoded from a
 * gzip-compressed closed session (`.jsonl.gz`).
 * @param {Object[]} allEntries
 * @param {Object}   options
 * @returns {{bytes: Number, entries: Object[], hasMore: Boolean, truncatedByBytes: Boolean}}
 * @private
 */
function sliceEntriesInMemory(allEntries, {after, before, lastTurnFirst, limit, maxBytes, turn}) {
    const filtered = allEntries.filter(entry => {
        if (turn !== null && entry.turn !== turn)   return false;
        if (after !== null && entry.seq <= after)   return false;
        if (before !== null && entry.seq >= before) return false;
        return true
    });

    const
        fromTail = after === null && turn === null,
        ordered  = fromTail ? [...filtered].reverse() : filtered,
        selected = [];

    let bytes            = 0,
        hasMore          = false,
        truncatedByBytes = false;

    for (const entry of ordered) {
        const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;

        if (selected.length >= limit) {
            hasMore = true;
            break
        }

        if (selected.length > 0 && bytes + entryBytes > maxBytes) {
            hasMore          = true;
            truncatedByBytes = true;
            break
        }

        selected.push(entry);
        bytes += entryBytes
    }

    if (fromTail) selected.reverse();

    return {
        bytes,
        entries: lastTurnFirst ? orderLastTurnFirst(selected) : selected,
        hasMore,
        truncatedByBytes
    }
}

/**
 * @summary Locates a session's `.jsonl` or `.jsonl.gz` file inside `dir`.
 * @param {String} dir
 * @param {String} sessionId
 * @returns {{compressed: Boolean, filePath: String}|null}
 */
export function resolveSessionFile(dir, sessionId) {
    if (!dir || !sessionId || !fs.existsSync(dir)) return null;

    const
        stem      = sessionFileStem(sessionId),
        plainPath = path.join(dir, `${stem}.jsonl`),
        gzPath    = path.join(dir, `${stem}.jsonl.gz`);

    if (fs.existsSync(plainPath)) return {compressed: false, filePath: plainPath};
    if (fs.existsSync(gzPath))    return {compressed: true,  filePath: gzPath};

    return null
}

/**
 * @summary Reads entries from one recorded ACP transcript session. Supports reading by entry number
 * (`after` forward, `before` backward), by `turn`, or `lastTurnFirst`, always capped at
 * {@link MAX_TRANSCRIPT_READ_ENTRIES} (200) and {@link MAX_TRANSCRIPT_READ_BYTES} (256 KB).
 * Unknown sessions return an empty result with an explicit `reason`.
 * @param {Object}       params
 * @param {Number|null}  [params.after=null]
 * @param {String|null}  [params.agentId=null]
 * @param {Number|null}  [params.before=null]
 * @param {String}       params.dir
 * @param {Boolean}      [params.lastTurnFirst=false]
 * @param {Number}       [params.limit=200]
 * @param {Number}       [params.maxBytes=262144]
 * @param {String}       params.sessionId
 * @param {Number|null}  [params.turn=null]
 * @returns {Object}
 */
export function readTranscript({
    after         = null,
    agentId       = null,
    before        = null,
    dir,
    lastTurnFirst = false,
    limit         = MAX_TRANSCRIPT_READ_ENTRIES,
    maxBytes      = MAX_TRANSCRIPT_READ_BYTES,
    sessionId,
    turn          = null
}={}) {
    const empty = reason => ({
        agentId         : agentId ?? null,
        bytes           : 0,
        entries         : [],
        firstSeq        : null,
        hasMore         : false,
        lastSeq         : null,
        reason,
        sessionId       : sessionId ?? null,
        truncatedByBytes: false
    });

    if (typeof sessionId !== 'string' || !sessionId.trim()) {
        return empty('sessionId must be a non-empty string')
    }

    const located = resolveSessionFile(dir, sessionId);

    if (!located) {
        return empty(`unknown session '${sessionId}'`)
    }

    const
        boundedLimit = Number.isInteger(limit) && limit > 0
            ? Math.min(limit, MAX_TRANSCRIPT_READ_ENTRIES)
            : MAX_TRANSCRIPT_READ_ENTRIES,
        boundedBytes = Number.isInteger(maxBytes) && maxBytes > 0
            ? Math.min(maxBytes, MAX_TRANSCRIPT_READ_BYTES)
            : MAX_TRANSCRIPT_READ_BYTES,
        afterSeq     = Number.isInteger(after)  ? after  : null,
        beforeSeq    = Number.isInteger(before) ? before : null,
        targetTurn   = Number.isInteger(turn)   ? turn   : null;

    if (located.compressed) {
        const
            raw        = zlib.gunzipSync(fs.readFileSync(located.filePath)).toString('utf8'),
            allEntries = raw.split('\n').map(parseTranscriptLine).filter(Boolean),
            page       = sliceEntriesInMemory(allEntries, {
                after        : afterSeq,
                before       : beforeSeq,
                lastTurnFirst: Boolean(lastTurnFirst),
                limit        : boundedLimit,
                maxBytes     : boundedBytes,
                turn         : targetTurn
            });

        return {
            agentId         : agentId ?? page.entries[0]?.agentId ?? null,
            bytes           : page.bytes,
            entries         : page.entries,
            firstSeq        : page.entries[0]?.seq ?? null,
            hasMore         : page.hasMore,
            lastSeq         : page.entries.at(-1)?.seq ?? null,
            reason          : null,
            sessionId,
            truncatedByBytes: page.truncatedByBytes
        }
    }

    const fd = fs.openSync(located.filePath, 'r');

    try {
        const size = fs.fstatSync(fd).size;

        if (size === 0) return empty(null);

        let page;

        if (targetTurn !== null) {
            const startOffset = lowerBoundByteOffset(fd, size, targetTurn, entry => entry.turn ?? 0);

            page = readForwardEntries(fd, size, startOffset, {
                accept: entry => {
                    const entryTurn = entry.turn ?? 0;

                    if (entryTurn < targetTurn) return 'skip';
                    if (entryTurn > targetTurn) return 'stop';
                    if (afterSeq  !== null && entry.seq <= afterSeq)  return 'skip';
                    if (beforeSeq !== null && entry.seq >= beforeSeq) return 'stop';

                    return 'take'
                },
                limit   : boundedLimit,
                maxBytes: boundedBytes
            })
        } else if (afterSeq !== null) {
            const startOffset = lowerBoundByteOffset(fd, size, afterSeq + 1, entry => entry.seq);

            page = readForwardEntries(fd, size, startOffset, {
                accept: entry => {
                    if (entry.seq <= afterSeq) return 'skip';
                    if (beforeSeq !== null && entry.seq >= beforeSeq) return 'stop';

                    return 'take'
                },
                limit   : boundedLimit,
                maxBytes: boundedBytes
            })
        } else {
            let endOffset = size;

            if (beforeSeq !== null) {
                endOffset = lowerBoundByteOffset(fd, size, beforeSeq, entry => entry.seq)
            }

            page = readTailEntries(fd, endOffset, {
                accept  : beforeSeq === null ? null : entry => entry.seq >= beforeSeq ? 'skip' : 'take',
                limit   : boundedLimit,
                maxBytes: boundedBytes
            })
        }

        const entries = lastTurnFirst ? orderLastTurnFirst(page.entries) : page.entries;

        return {
            agentId         : agentId ?? entries[0]?.agentId ?? null,
            bytes           : page.bytes,
            entries,
            firstSeq        : page.entries[0]?.seq ?? null,
            hasMore         : page.hasMore,
            lastSeq         : page.entries.at(-1)?.seq ?? null,
            reason          : null,
            sessionId,
            truncatedByBytes: page.truncatedByBytes
        }
    } finally {
        fs.closeSync(fd)
    }
}

/**
 * @summary Produces a concise single-line summary string from a transcript entry for `listTranscripts`.
 * @param {Object|null} entry
 * @returns {String}
 * @private
 */
function summarizeEntry(entry) {
    if (!entry) return '';

    const clip = text => String(text).replace(/\s+/g, ' ').trim().slice(0, 200);

    if (entry.kind === 'message' || entry.kind === 'thought') return clip(entry.text ?? '');
    if (entry.kind === 'tool_call')  return clip(`${entry.title ?? entry.toolCallId ?? 'tool'} (${entry.status ?? 'unknown'})`);
    if (entry.kind === 'permission') return clip(`permission: ${entry.toolCall?.title ?? 'request'} -> ${entry.optionId ?? entry.outcome ?? ''}`);
    if (entry.kind === 'plan') {
        const count = Array.isArray(entry.entries) ? entry.entries.length : (entry.count ?? 0);
        return clip(`plan (${count} steps)`)
    }
    if (entry.kind === 'turn_end')   return clip(`turn ${entry.turn ?? 0} ended (${entry.stopReason ?? 'end_turn'})`);
    if (entry.kind === 'usage')      return clip('usage update');

    return clip(entry.kind ?? '')
}

/**
 * @summary Picks a human-readable session title from early transcript entries.
 * @param {Object[]} headEntries
 * @param {String}   fallback
 * @returns {String}
 * @private
 */
function deriveSessionTitle(headEntries, fallback) {
    const
        titled   = headEntries.find(entry => entry.kind === 'session_info' && entry.title),
        firstMsg = headEntries.find(entry => entry.kind === 'message' && entry.role === 'user' && entry.text?.trim())
            ?? headEntries.find(entry => entry.kind === 'message' && entry.text?.trim());

    if (titled)   return String(titled.title).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (firstMsg) return String(firstMsg.text).replace(/\s+/g, ' ').trim().slice(0, 120);

    return fallback
}

/**
 * @summary Summarizes one `.jsonl` or `.jsonl.gz` transcript file without loading huge uncompressed
 * files into memory (reads only the opening block and the trailing entry).
 * @param {String}  filePath
 * @param {String}  stem
 * @param {Boolean} compressed
 * @returns {Object|null}
 * @private
 */
function inspectSessionFile(filePath, stem, compressed) {
    const stat = fs.statSync(filePath);

    if (stat.size === 0) return null;

    let headEntries = [],
        lastEntry   = null,
        lastVisible = null;

    if (compressed) {
        const
            raw     = zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf8'),
            entries = raw.split('\n').map(parseTranscriptLine).filter(Boolean);

        if (!entries.length) return null;

        headEntries = entries.slice(0, 16);
        lastEntry   = entries.at(-1);
        lastVisible = [...entries].reverse().find(entry => entry.kind !== 'turn_end') ?? lastEntry
    } else {
        const fd = fs.openSync(filePath, 'r');

        try {
            const
                headBuf = Buffer.allocUnsafe(Math.min(HEAD_SCAN_BYTES, stat.size)),
                readLen = fs.readSync(fd, headBuf, 0, headBuf.length, 0),
                lines   = headBuf.subarray(0, readLen).toString('utf8').split('\n');

            if (stat.size > readLen) lines.pop();

            headEntries = lines.map(parseTranscriptLine).filter(Boolean).slice(0, 16);

            if (!headEntries.length && stat.size > 0) {
                const first = readEntryContaining(fd, 0, stat.size, 0);

                if (first.entry) headEntries = [first.entry]
            }

            const tail = readTailEntries(fd, stat.size, {limit: 8, maxBytes: TAIL_CHUNK_BYTES});

            lastEntry   = tail.entries.at(-1) ?? headEntries.at(-1) ?? null;
            lastVisible = [...tail.entries].reverse().find(entry => entry.kind !== 'turn_end') ?? lastEntry
        } finally {
            fs.closeSync(fd)
        }
    }

    if (!headEntries.length || !lastEntry) return null;

    const
        first     = headEntries[0],
        sessionId = first.sessionId ?? stem;

    return {
        begin   : first.ts ?? null,
        bytes   : stat.size,
        compressed,
        end     : lastEntry.ts ?? first.ts ?? null,
        lastLine: summarizeEntry(lastVisible ?? lastEntry),
        lastSeq : lastEntry.seq,
        sessionId,
        title   : deriveSessionTitle(headEntries, sessionId),
        turns   : Number.isInteger(lastEntry.turn) ? lastEntry.turn : 0
    }
}

/**
 * @summary Lists all recorded ACP sessions for one seat, newest first, with `title`, `begin`,
 * `end`, `turns`, and `lastLine`.
 * @param {Object}      params
 * @param {String|null} [params.agentId=null]
 * @param {String}      params.dir
 * @returns {{agentId: String|null, sessions: Object[]}}
 */
export function listTranscripts({agentId=null, dir}={}) {
    if (!dir || !fs.existsSync(dir)) {
        return {agentId: agentId ?? null, sessions: []}
    }

    const
        names    = fs.readdirSync(dir),
        seen     = new Map(),
        sessions = [];

    for (const name of names) {
        if (name.endsWith('.jsonl')) {
            seen.set(name.slice(0, -6), {compressed: false, filePath: path.join(dir, name)})
        } else if (name.endsWith('.jsonl.gz')) {
            const stem = name.slice(0, -9);

            seen.has(stem) || seen.set(stem, {compressed: true, filePath: path.join(dir, name)})
        }
    }

    for (const [stem, {compressed, filePath}] of seen.entries()) {
        try {
            const summary = inspectSessionFile(filePath, stem, compressed);

            summary && sessions.push(summary)
        } catch {
            // Skip a file being rotated concurrently
        }
    }

    sessions.sort((a, b) => String(b.end ?? '').localeCompare(String(a.end ?? '')));

    return {agentId: agentId ?? null, sessions}
}

/**
 * @summary Enforces a seat's byte ceiling by atomically gzip-compressing the oldest closed `.jsonl`
 * sessions without ever touching the active session or slicing any session in the middle.
 * @param {Object}      params
 * @param {String|null} [params.activeSessionId=null]
 * @param {String}      params.dir
 * @param {Number}      params.maxBytes
 * @returns {{compressed: String[], totalBytes: Number}}
 */
export function enforceSeatSizeLimit({activeSessionId=null, dir, maxBytes}) {
    if (!dir || !fs.existsSync(dir) || !Number.isFinite(maxBytes) || maxBytes <= 0) {
        return {compressed: [], totalBytes: 0}
    }

    const
        activeName = activeSessionId ? `${sessionFileStem(activeSessionId)}.jsonl` : null,
        candidates = [];

    let totalBytes = 0;

    for (const name of fs.readdirSync(dir)) {
        if (name.endsWith('.tmp')) continue;

        const filePath = path.join(dir, name);
        let   stat;

        try {
            stat = fs.statSync(filePath)
        } catch {
            continue
        }

        if (!stat.isFile()) continue;

        totalBytes += stat.size;

        if (name.endsWith('.jsonl') && name !== activeName) {
            candidates.push({filePath, mtimeMs: stat.mtimeMs, name, size: stat.size})
        }
    }

    if (totalBytes <= maxBytes || !candidates.length) {
        return {compressed: [], totalBytes}
    }

    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

    const compressed = [];

    for (const file of candidates) {
        if (totalBytes <= maxBytes) break;

        const
            gzPath  = `${file.filePath}.gz`,
            tmpPath = `${gzPath}.${process.pid}.tmp`,
            gzData  = zlib.gzipSync(fs.readFileSync(file.filePath));

        fs.writeFileSync(tmpPath, gzData, {mode: FILE_MODE});
        fs.chmodSync(tmpPath, FILE_MODE);
        fs.renameSync(tmpPath, gzPath);
        fs.unlinkSync(file.filePath);

        totalBytes = totalBytes - file.size + gzData.length;
        compressed.push(file.name)
    }

    return {compressed, totalBytes}
}
