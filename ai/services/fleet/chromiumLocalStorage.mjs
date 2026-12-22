import fs from 'fs';

/**
 * @module ai/services/fleet/chromiumLocalStorage
 * @summary Read-only plain-Node reader for one origin-scoped key in a Chromium LevelDB Local
 * Storage directory (`.ldb`/`.sst` SSTables, uncompressed or Snappy-compressed, and `.log`
 * write-ahead logs).
 *
 * Chromium stores origin-scoped Local Storage entries in LevelDB under keys shaped as
 * `_<origin>\x00\x01<latin1>` or `_<origin>\x00\x00<utf16le>`, and values prefixed by `0x01`
 * (Latin-1/ISO-8859-1) or `0x00` (UTF-16LE). {@link readChromiumLocalStorageValue} scans only the
 * requested key name across the supplied store files, skips every other key without decoding it,
 * resolves competing versions by highest LevelDB sequence number, tolerates an incomplete trailing
 * `.log` fragment or WriteBatch appended by a running Chromium process, and never mutates the store.
 */

const
    LEVELDB_TABLE_MAGIC    = 0xdb4775248b80fb57n,
    LEVELDB_WAL_BLOCK_SIZE = 32768,
    MAX_SNAPPY_BLOCK_BYTES = 32 * 1024 * 1024;

/**
 * @summary Decode an unsigned LevelDB base-128 varint up to 64 bits from `buf` starting at `pos`.
 * @param {Buffer} buf
 * @param {Number} pos
 * @returns {[Number, Number]} `[value, nextPos]`
 * @private
 */
function readVarint(buf, pos) {
    let result = 0n,
        shift  = 0n;

    while (pos < buf.length && shift <= 63n) {
        const byte = buf[pos++];

        result |= BigInt(byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) {
            if (result > BigInt(Number.MAX_SAFE_INTEGER)) {
                throw new Error('varint exceeds safe integer range')
            }
            return [Number(result), pos]
        }
        shift += 7n
    }

    throw new Error('truncated varint')
}

/**
 * @summary Decompress a Snappy-encoded LevelDB block in plain Node (`Buffer` only).
 * @param {Buffer} src
 * @returns {Buffer}
 * @private
 */
function uncompressSnappy(src) {
    const [uncompressedLength, start] = readVarint(src, 0);

    if (uncompressedLength < 0 || uncompressedLength > MAX_SNAPPY_BLOCK_BYTES) {
        throw new Error('invalid Snappy block length')
    }

    const out = Buffer.allocUnsafe(uncompressedLength);
    let   pos = start,
          op  = 0;

    while (pos < src.length) {
        const
            tag  = src[pos++],
            type = tag & 0x03;

        if (type === 0) {
            let len = (tag >>> 2) + 1;

            if (len > 60) {
                const extra = len - 60;

                if (pos + extra > src.length) throw new Error('truncated Snappy literal length');
                len  = src.readUIntLE(pos, extra) + 1;
                pos += extra
            }

            if (pos + len > src.length || op + len > out.length) {
                throw new Error('Snappy literal out of bounds')
            }
            src.copy(out, op, pos, pos + len);
            pos += len;
            op  += len
        } else {
            let len, offset;

            if (type === 1) {
                if (pos + 1 > src.length) throw new Error('truncated Snappy copy-1');
                len    = ((tag >>> 2) & 0x07) + 4;
                offset = ((tag & 0xe0) << 3) | src[pos++]
            } else if (type === 2) {
                if (pos + 2 > src.length) throw new Error('truncated Snappy copy-2');
                len    = (tag >>> 2) + 1;
                offset = src.readUInt16LE(pos);
                pos   += 2
            } else {
                if (pos + 4 > src.length) throw new Error('truncated Snappy copy-4');
                len    = (tag >>> 2) + 1;
                offset = src.readUInt32LE(pos);
                pos   += 4
            }

            if (offset <= 0 || offset > op || op + len > out.length) {
                throw new Error('Snappy copy out of bounds')
            }
            for (let i = 0; i < len; i++) {
                out[op] = out[op - offset];
                op++
            }
        }
    }

    if (op !== uncompressedLength) {
        throw new Error('Snappy output length mismatch')
    }

    return out
}

/**
 * @summary Check whether a Chromium Local Storage user key names the requested key.
 * Chromium encodes origin-scoped Local Storage keys as `_<origin>\x00\x01<latin1>` or
 * `_<origin>\x00\x00<utf16le>`. Every other key is skipped without decoding.
 * @param {Buffer} userKey
 * @param {Buffer} keyLatin1
 * @param {Buffer} keyUtf16le
 * @returns {Boolean}
 * @private
 */
function isMatchingLocalStorageKey(userKey, keyLatin1, keyUtf16le) {
    if (userKey.length < 4 || userKey[0] !== 0x5f) return false;

    const sep = userKey.indexOf(0x00, 1);

    if (sep <= 1 || sep + 2 > userKey.length) return false;

    const
        encoding = userKey[sep + 1],
        keyBytes = userKey.subarray(sep + 2);

    if (encoding === 0x01) return keyBytes.equals(keyLatin1);
    if (encoding === 0x00) return keyBytes.equals(keyUtf16le);

    return false
}

/**
 * @summary Decode a Chromium Local Storage value payload (`0x01` Latin-1/ISO-8859-1 or `0x00` UTF-16LE).
 * @param {Buffer} valBuf
 * @returns {String|null}
 * @private
 */
function decodeStoreValue(valBuf) {
    if (!valBuf || valBuf.length < 1) return null;
    if (valBuf[0] === 0x01) return valBuf.subarray(1).toString('latin1');
    if (valBuf[0] === 0x00) return valBuf.subarray(1).toString('utf16le');
    return null
}

/**
 * @summary Read and decompress one LevelDB SSTable block at `(offset, size)`.
 * @param {Buffer} fileBuf
 * @param {Number} offset
 * @param {Number} size
 * @returns {Buffer}
 * @private
 */
function readTableBlock(fileBuf, offset, size) {
    if (offset < 0 || size < 0 || offset + size + 5 > fileBuf.length) {
        throw new Error('LevelDB block handle out of bounds')
    }

    const
        raw             = fileBuf.subarray(offset, offset + size),
        compressionType = fileBuf[offset + size];

    if (compressionType === 0) return raw;
    if (compressionType === 1) return uncompressSnappy(raw);

    throw new Error(`unsupported LevelDB block compression (${compressionType})`)
}

/**
 * @summary Iterate prefix-compressed entries of one decoded LevelDB SSTable block.
 * @param {Buffer} block
 * @param {Function} onEntry
 * @private
 */
function parseTableBlockEntries(block, onEntry) {
    if (block.length < 4) throw new Error('truncated LevelDB block');

    const
        numRestarts = block.readUInt32LE(block.length - 4),
        limit       = block.length - 4 - numRestarts * 4;

    if (limit < 0) throw new Error('invalid LevelDB block restart count');

    let pos     = 0,
        prevKey = Buffer.alloc(0);

    while (pos < limit) {
        let shared, nonShared, valLen;

        [shared, pos]    = readVarint(block, pos);
        [nonShared, pos] = readVarint(block, pos);
        [valLen, pos]    = readVarint(block, pos);

        if (shared > prevKey.length || pos + nonShared + valLen > limit) {
            throw new Error('corrupt LevelDB block entry')
        }

        const
            key = shared === 0
                ? block.subarray(pos, pos + nonShared)
                : Buffer.concat([prevKey.subarray(0, shared), block.subarray(pos, pos + nonShared)]),
            val = block.subarray(pos + nonShared, pos + nonShared + valLen);

        pos    += nonShared + valLen;
        prevKey = key;
        onEntry(key, val)
    }
}

/**
 * @summary Scan one `.ldb`/`.sst` LevelDB table file for versions matching `matchKey`.
 * @param {Buffer} fileBuf
 * @param {Function} matchKey
 * @param {Function} onRecord
 * @private
 */
function scanTableFile(fileBuf, matchKey, onRecord) {
    if (fileBuf.length < 48) throw new Error('truncated LevelDB table');

    const footer = fileBuf.subarray(fileBuf.length - 48);

    if (footer.readBigUInt64LE(40) !== LEVELDB_TABLE_MAGIC) {
        throw new Error('unrecognized LevelDB table magic')
    }

    let pos = 0,
        metaOffset, metaSize, indexOffset, indexSize;

    [metaOffset, pos]  = readVarint(footer, pos);
    [metaSize, pos]    = readVarint(footer, pos);
    [indexOffset, pos] = readVarint(footer, pos);
    [indexSize, pos]   = readVarint(footer, pos);
    void metaOffset;
    void metaSize;

    const indexBlock = readTableBlock(fileBuf, indexOffset, indexSize);

    parseTableBlockEntries(indexBlock, (_indexKey, handleBuf) => {
        let hPos = 0,
            dataOffset, dataSize;

        [dataOffset, hPos] = readVarint(handleBuf, hPos);
        [dataSize, hPos]   = readVarint(handleBuf, hPos);

        const dataBlock = readTableBlock(fileBuf, dataOffset, dataSize);

        parseTableBlockEntries(dataBlock, (internalKey, val) => {
            if (internalKey.length < 8) throw new Error('corrupt LevelDB internal key');

            const userKey = internalKey.subarray(0, internalKey.length - 8);

            if (!matchKey(userKey)) return;

            const
                trailer   = internalKey.readBigUInt64LE(internalKey.length - 8),
                seq       = trailer >> 8n,
                valueType = Number(trailer & 0xffn);

            onRecord({seq, valueType, val})
        })
    })
}

/**
 * @summary Parse one complete LevelDB WAL WriteBatch and emit ops matching `matchKey`.
 * Returns `false` when the batch is truncated (caller skips an incomplete trailing WAL record).
 * @param {Buffer} batch
 * @param {Function} matchKey
 * @param {Function} onRecord
 * @returns {Boolean}
 * @private
 */
function parseWriteBatch(batch, matchKey, onRecord) {
    if (batch.length < 12) return false;

    const
        baseSeq = batch.readBigUInt64LE(0),
        count   = batch.readUInt32LE(8),
        matches = [];
    let pos = 12;

    for (let i = 0; i < count; i++) {
        if (pos >= batch.length) return false;

        const tag = batch[pos++];

        if (tag !== 0 && tag !== 1) {
            throw new Error(`unrecognized LevelDB WriteBatch tag (${tag})`)
        }

        let keyLen;

        try {
            [keyLen, pos] = readVarint(batch, pos)
        } catch {
            return false
        }

        if (pos + keyLen > batch.length) return false;

        const key = batch.subarray(pos, pos + keyLen);

        pos += keyLen;

        let val = null;

        if (tag === 1) {
            let valLen;

            try {
                [valLen, pos] = readVarint(batch, pos)
            } catch {
                return false
            }

            if (pos + valLen > batch.length) return false;
            val  = batch.subarray(pos, pos + valLen);
            pos += valLen
        }

        if (matchKey(key)) {
            matches.push({seq: baseSeq + BigInt(i), valueType: tag, val})
        }
    }

    for (const match of matches) {
        onRecord(match)
    }

    return true
}

/**
 * @summary Scan one `.log` LevelDB write-ahead log for versions matching `matchKey`.
 * An incomplete trailing physical fragment or unfinished last logical record is skipped rather than
 * failing the whole store, because Chromium appends to the active `.log` while running.
 * @param {Buffer} fileBuf
 * @param {Function} matchKey
 * @param {Function} onRecord
 * @private
 */
function scanLogFile(fileBuf, matchKey, onRecord) {
    const logical = [];
    let   partial = null;

    for (let blockStart = 0; blockStart < fileBuf.length; blockStart += LEVELDB_WAL_BLOCK_SIZE) {
        const
            blockEnd    = Math.min(blockStart + LEVELDB_WAL_BLOCK_SIZE, fileBuf.length),
            isLastBlock = blockEnd === fileBuf.length;
        let pos = blockStart;

        while (pos + 7 <= blockEnd) {
            const
                len  = fileBuf.readUInt16LE(pos + 4),
                type = fileBuf[pos + 6];

            if (type === 0 && len === 0) break;

            if (type < 1 || type > 4) {
                if (isLastBlock && pos + 7 + len > blockEnd) break;
                throw new Error(`unrecognized LevelDB log record type (${type})`)
            }

            if (pos + 7 + len > blockEnd) {
                if (isLastBlock) {
                    partial = null;
                    break
                }
                throw new Error('corrupt LevelDB log record length')
            }

            const chunk = fileBuf.subarray(pos + 7, pos + 7 + len);

            pos += 7 + len;

            if (type === 1) {
                partial = null;
                logical.push(chunk)
            } else if (type === 2) {
                partial = [chunk]
            } else if (type === 3) {
                if (partial) partial.push(chunk)
            } else if (type === 4) {
                if (partial) {
                    partial.push(chunk);
                    logical.push(Buffer.concat(partial));
                    partial = null
                }
            }
        }
    }

    for (let i = 0; i < logical.length; i++) {
        const
            isLast = i === logical.length - 1,
            ok     = parseWriteBatch(logical[i], matchKey, onRecord);

        if (!ok && !isLast) {
            throw new Error('corrupt LevelDB WriteBatch in log')
        }
    }
}

/**
 * @summary Read the newest value of one origin-scoped Local Storage key across pre-listed LevelDB
 * store files (`.ldb`, `.sst`, `.log`), skipping every other key without decoding it.
 * @param {Object} options
 * @param {Array<{fullPath: String, name: String}>} options.storeFiles Store files to scan.
 * @param {String} options.keyName Local Storage key name to match (e.g. `'ccd-session-store'`).
 * @param {Object} [options.fileSystem=fs]
 * @returns {{state: 'value', value: String}|{state: 'deleted'|'missing'|'invalid-encoding'}|{state: 'error', reason: String}}
 */
export function readChromiumLocalStorageValue({storeFiles, keyName, fileSystem = fs}) {
    const
        keyLatin1  = Buffer.from(keyName, 'latin1'),
        keyUtf16le = Buffer.from(keyName, 'utf16le'),
        matchKey   = userKey => isMatchingLocalStorageKey(userKey, keyLatin1, keyUtf16le);

    let best = null;

    const recordCandidate = candidate => {
        if (!best || candidate.seq >= best.seq) {
            best = candidate
        }
    };

    try {
        for (const file of storeFiles) {
            const buf = fileSystem.readFileSync(file.fullPath);

            if (file.name.endsWith('.log')) {
                scanLogFile(buf, matchKey, recordCandidate)
            } else {
                scanTableFile(buf, matchKey, recordCandidate)
            }
        }
    } catch (error) {
        return {state: 'error', reason: error.message}
    }

    if (!best) return {state: 'missing'};
    if (best.valueType === 0) return {state: 'deleted'};

    const decoded = decodeStoreValue(best.val);

    return decoded === null
        ? {state: 'invalid-encoding'}
        : {state: 'value', value: decoded}
}

export default readChromiumLocalStorageValue;
