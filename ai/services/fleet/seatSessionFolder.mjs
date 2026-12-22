import crypto                from 'crypto';
import fs                    from 'fs';
import path                  from 'path';
import {writeFileAtomicSync} from '../shared/atomicFileWrite.mjs';

/**
 * @module ai/services/fleet/seatSessionFolder
 * @summary Reads where a Claude Desktop seat's next session will open from the app's Local Storage
 * (`ccd-session-store.state.selectedFolder`), converges the seat's `ccd-session-presets.json` mirror
 * before spawn, and reads where the running seat's session opened from the seat's own profile.
 *
 * Claude Desktop passes only `--user-data-dir=<instanceHome>` on the command line. New and rotated
 * sessions open in `ccd-session-store.state.selectedFolder`, persisted in Chromium LevelDB under
 * `<instanceHome>/Local Storage/leveldb`. Signing in with another account resets `selectedFolder` to
 * `null` so later starts open in a scratch folder, and moving a running session updates the session
 * record without writing `selectedFolder` — only picking the folder in the new-session box heals it.
 *
 * `<instanceHome>/ccd-session-presets.json` is the preset mirror/seed file that the app reads on
 * fresh profiles and overwrites from its renderer store at launch; it does not decide
 * `selectedFolder`. Before spawn (while the app is stopped), {@link convergeSeatSessionPreset}
 * rewrites stale local presets (`target.kind` absent or `'local'`) to the provisioned checkout,
 * leaves non-local presets untouched, seeds a bucket for the signed-in account when missing (even
 * beside another account's existing bucket), returns `'no-account'` without writing when the profile
 * has no signed-in account yet, and leaves the file byte-identical when already converged.
 *
 * {@link readSeatSelectedFolder} reads that single `ccd-session-store` key read-only in plain Node
 * (`.ldb`/`.sst` tables and `.log` write-ahead logs, skipping an incomplete trailing log record),
 * caches by store file fingerprint (`name`, `size`, `mtimeMs`) so repeated roster polls do not
 * re-decode an unchanged store, leaves the profile byte-identical, and returns only one folder
 * verdict (`ok`, `unset`, `wrong`, or `unknown`) without logging or emitting any other store key.
 *
 * Once running, the seat's Desktop profile records each Code-tab session under
 * `claude-code-sessions/<account>/<org>/local_<id>.json` with the folder it opened in. The profile is
 * the seat's alone, which is why {@link readSeatSessionFolder} reads it rather than the host's shared
 * `~/.claude/projects` transcripts: every session on the machine writes those, so they cannot say
 * whose a session is. Both readers treat undocumented vendor formats fail-closed: anything they
 * cannot read answers `unknown` with the reason and never `ok`.
 */

const
    LEVELDB_TABLE_MAGIC         = 0xdb4775248b80fb57n,
    LEVELDB_WAL_BLOCK_SIZE      = 32768,
    MAX_SNAPPY_BLOCK_BYTES      = 32 * 1024 * 1024,
    SELECTED_FOLDER_KEY_LATIN1  = Buffer.from('ccd-session-store', 'latin1'),
    SELECTED_FOLDER_KEY_UTF16LE = Buffer.from('ccd-session-store', 'utf16le'),
    UUID_PATTERN                = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    selectedFolderCacheByFs     = new WeakMap();

/** @private */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @summary Discover the signed-in account UUID recorded in a Claude Desktop profile, if any.
 * @param {String} instanceHome
 * @param {Object} fileSystem
 * @returns {String|null}
 * @private
 */
function discoverAccountKey(instanceHome, fileSystem) {
    const readJson = file => {
        try {
            return JSON.parse(fileSystem.readFileSync(path.join(instanceHome, file), 'utf8'))
        } catch {
            return null
        }
    };

    const configAccount = readJson('config.json')?.lastKnownAccountUuid;
    if (typeof configAccount === 'string' && UUID_PATTERN.test(configAccount)) return configAccount;

    const cliOpsAccount = readJson('cowork-enabled-cli-ops.json')?.ownerAccountId;
    if (typeof cliOpsAccount === 'string' && UUID_PATTERN.test(cliOpsAccount)) return cliOpsAccount;

    const registry = readJson('ant-device-registry.json');
    if (isPlainObject(registry)) {
        const key = Object.keys(registry).find(candidate => UUID_PATTERN.test(candidate));
        if (key) return key
    }

    for (const dirName of ['claude-code-sessions', 'local-agent-mode-sessions']) {
        try {
            const entry = fileSystem.readdirSync(path.join(instanceHome, dirName), {withFileTypes: true})
                .find(item => item.isDirectory() && UUID_PATTERN.test(item.name));
            if (entry) return entry.name
        } catch {}
    }

    return null
}

/**
 * @summary Create one local session preset pointing at `cwd`.
 * @param {String} cwd
 * @returns {Object}
 * @private
 */
function createSessionPreset(cwd) {
    const now = Date.now();

    return {
        id        : crypto.randomUUID(),
        name      : path.basename(cwd) || cwd,
        createdAt : now,
        lastUsedAt: now,
        target    : {
            kind: 'local',
            cwd
        }
    }
}

/**
 * @summary Create one account bucket with a single preset pointing at `cwd`.
 * @param {String} cwd
 * @returns {Object}
 * @private
 */
function createAccountBucket(cwd) {
    return {
        presets        : [createSessionPreset(cwd)],
        builtIns       : {},
        seededFromDraft: true
    }
}

/** @private */
function writePresetFile(filePath, content, {mode = 0o600, preserveMode = false} = {}, fileSystem = fs) {
    if (fileSystem === fs) {
        writeFileAtomicSync(filePath, content, {mode, preserveMode});
        return
    }

    fileSystem.writeFileSync(filePath, content, {mode})
}

/**
 * @summary Converge `<instanceHome>/ccd-session-presets.json` to the provisioned checkout `cwd` before
 * spawning Claude Desktop. Rewrites any stale local preset (`target.kind` absent or `'local'`) to `cwd`,
 * leaves non-local presets untouched, seeds one preset when a signed-in profile has no preset file (or
 * an empty account bucket), returns `'no-account'` without writing when the profile has no signed-in
 * account yet, and leaves the file byte-identical when its local presets already name `cwd`.
 * @param {Object} options
 * @param {String} options.instanceHome The seat's Claude Desktop profile directory.
 * @param {String} options.cwd          The absolute provisioned checkout path.
 * @param {Object} [options.fileSystem=fs]
 * @returns {{path: String, status: 'created'|'updated'|'unchanged'|'no-account', cwd: String}}
 */
export function convergeSeatSessionPreset({instanceHome, cwd, fileSystem = fs} = {}) {
    if (typeof instanceHome !== 'string' || !path.isAbsolute(instanceHome)) {
        throw new Error(`convergeSeatSessionPreset: 'instanceHome' must be an absolute path for claude-desktop, received '${instanceHome}'.`)
    }
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
        throw new Error("convergeSeatSessionPreset: 'cwd' must be an absolute provisioned checkout for claude-desktop.")
    }

    const presetPath = path.join(instanceHome, 'ccd-session-presets.json');
    let   stat       = null;

    try {
        stat = fileSystem.lstatSync(presetPath)
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error
    }

    if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
        throw new Error(`convergeSeatSessionPreset: '${presetPath}' must be a regular file.`)
    }

    if (!stat) {
        const accountKey = discoverAccountKey(instanceHome, fileSystem);

        if (!accountKey) {
            return {path: presetPath, status: 'no-account', cwd}
        }

        const content = `${JSON.stringify({byAccount: {[accountKey]: createAccountBucket(cwd)}}, null, '\t')}\n`;

        fileSystem.mkdirSync(instanceHome, {recursive: true});
        writePresetFile(presetPath, content, {mode: 0o600}, fileSystem);
        return {path: presetPath, status: 'created', cwd}
    }

    const raw = fileSystem.readFileSync(presetPath, 'utf8');
    let   parsed;

    try {
        parsed = JSON.parse(raw)
    } catch {
        throw new Error(`convergeSeatSessionPreset: '${presetPath}' is not valid JSON.`)
    }

    if (!isPlainObject(parsed) || (parsed.byAccount !== undefined && !isPlainObject(parsed.byAccount))) {
        throw new Error(`convergeSeatSessionPreset: '${presetPath}' has an invalid byAccount root.`)
    }

    const
        byAccount     = isPlainObject(parsed.byAccount) ? {...parsed.byAccount} : {},
        discoveredKey = discoverAccountKey(instanceHome, fileSystem),
        accountKeys   = Object.keys(byAccount);
    let changed = !isPlainObject(parsed.byAccount);

    if (accountKeys.length === 0 && !discoveredKey) {
        return {path: presetPath, status: 'no-account', cwd}
    }

    if (discoveredKey && !Object.hasOwn(byAccount, discoveredKey)) {
        byAccount[discoveredKey] = createAccountBucket(cwd);
        changed = true
    }

    for (const [accountKey, bucket] of Object.entries(byAccount)) {
        if (!isPlainObject(bucket) || !Array.isArray(bucket.presets) || bucket.presets.length === 0) {
            byAccount[accountKey] = {
                ...(isPlainObject(bucket) ? bucket : {}),
                presets        : [createSessionPreset(cwd)],
                builtIns       : isPlainObject(bucket?.builtIns) ? bucket.builtIns : {},
                seededFromDraft: typeof bucket?.seededFromDraft === 'boolean' ? bucket.seededFromDraft : true
            };
            changed = true;
            continue
        }

        let   bucketChanged = false;
        const presets       = bucket.presets.map(preset => {
            if (!isPlainObject(preset)) {
                bucketChanged = true;
                return createSessionPreset(cwd)
            }

            const target = isPlainObject(preset.target) ? preset.target : null;

            if (target && target.kind !== undefined && target.kind !== 'local') {
                return preset
            }

            const targetCwd = target?.cwd;

            if (target && targetCwd === cwd) {
                return preset
            }

            bucketChanged = true;
            const nextTarget = target ? {...target, cwd} : {kind: 'local', cwd};

            return {...preset, target: nextTarget}
        });

        if (bucketChanged) {
            byAccount[accountKey] = {...bucket, presets};
            changed = true
        }
    }

    if (!changed) {
        return {path: presetPath, status: 'unchanged', cwd}
    }

    const
        indent  = /^[{[]\r?\n([ \t]+)/.exec(raw)?.[1],
        newline = raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : '',
        content = JSON.stringify({...parsed, byAccount}, null, indent) + newline;

    writePresetFile(presetPath, content, {preserveMode: true, mode: stat.mode & 0o777}, fileSystem);
    return {path: presetPath, status: 'updated', cwd}
}

/**
 * @summary The record files of a profile's session store: two levels of real folders, then
 * `local_*.json` files. Links are skipped.
 * @param {String} root
 * @param {Object} fileSystem
 * @returns {String[]}
 * @throws {Error} `ENOENT` when the store does not exist.
 */
function recordFiles(root, fileSystem) {
    const folders = dir => fileSystem.readdirSync(dir, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => path.join(dir, entry.name));

    return folders(root).flatMap(folders).flatMap(dir => fileSystem.readdirSync(dir, {withFileTypes: true})
        .filter(entry => entry.isFile() && /^local_.+\.json$/.test(entry.name))
        .map(entry => path.join(dir, entry.name)))
}

/**
 * @summary The folder a Claude Desktop seat's current session opened in, against the managed checkout
 * it was launched for. The session is the record most recently active since the launch: Desktop
 * reopens a profile's earlier sessions on relaunch, so creation time alone would miss them. Archived
 * sessions are skipped. The folder is `originCwd`, else `cwd`, because a worktree session moves `cwd`
 * while `originCwd` keeps where it opened.
 * @param {Object} options
 * @param {String} options.instanceHome The seat's Desktop profile.
 * @param {String} options.expected     The managed checkout the seat was launched in.
 * @param {String} options.since        The launch's `startedAt`, ISO.
 * @param {Object} [options.fileSystem=fs]
 * @returns {{state: 'pending'|'ok'|'wrong'|'unknown', expected: String, observed?: String, reason?: String}}
 */
export function readSeatSessionFolder({instanceHome, expected, since, fileSystem = fs}) {
    const
        launchedAt = Date.parse(since),
        unknown    = reason => ({state: 'unknown', expected, reason});

    let files;

    try {
        files = recordFiles(path.join(instanceHome, 'claude-code-sessions'), fileSystem)
    } catch (error) {
        return error.code === 'ENOENT'
            ? {state: 'pending', expected}
            : unknown(`the seat's session records could not be listed (${error.code ?? error.message})`)
    }

    let current    = null,
        unreadable = 0;

    for (const file of files) {
        let record;

        // a record that vanished after the listing, or refuses its metadata or its bytes, is
        // unreadable: a throw here would reject every seat's status, not just this one's
        try {
            // a record untouched since the launch was not active since it
            if (fileSystem.statSync(file).mtimeMs < launchedAt) continue;

            record = JSON.parse(fileSystem.readFileSync(file, 'utf8'))
        } catch {
            unreadable++;
            continue
        }

        const
            folder = record?.originCwd ?? record?.cwd,
            active = Math.max(...[record?.lastActivityAt, record?.lastFocusedAt, record?.createdAt].filter(Number.isFinite));

        if (typeof folder !== 'string' || !Number.isFinite(active)) {
            unreadable++;
            continue
        }

        if (record.isArchived === true || active < launchedAt) continue;

        if (!current || active > current.active) current = {folder, active}
    }

    if (!current) {
        return unreadable
            ? unknown(`${unreadable} of the seat's session records could not be read`)
            : {state: 'pending', expected}
    }

    return path.resolve(current.folder) === path.resolve(expected)
        ? {state: 'ok', expected}
        : {state: 'wrong', expected, observed: current.folder}
}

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
                len = 0;
                for (let i = 0; i < extra; i++) {
                    len += src[pos++] * (256 ** i)
                }
                len += 1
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
 * @summary Check whether a Chromium Local Storage user key names `ccd-session-store`.
 * Chromium encodes origin-scoped Local Storage keys as `_<origin>\x00\x01<latin1>` or
 * `_<origin>\x00\x00<utf16le>`. Every other key is skipped without decoding.
 * @param {Buffer} userKey
 * @returns {Boolean}
 * @private
 */
function isSelectedFolderStoreKey(userKey) {
    if (userKey.length < 4 || userKey[0] !== 0x5f) return false;

    const sep = userKey.indexOf(0x00, 1);

    if (sep <= 1 || sep + 2 > userKey.length) return false;

    const
        encoding = userKey[sep + 1],
        keyBytes = userKey.subarray(sep + 2);

    if (encoding === 0x01) return keyBytes.equals(SELECTED_FOLDER_KEY_LATIN1);
    if (encoding === 0x00) return keyBytes.equals(SELECTED_FOLDER_KEY_UTF16LE);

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
 * @summary Scan one `.ldb`/`.sst` LevelDB table file for `ccd-session-store` versions.
 * @param {Buffer} fileBuf
 * @param {Function} onRecord
 * @private
 */
function scanTableFile(fileBuf, onRecord) {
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

            if (!isSelectedFolderStoreKey(userKey)) return;

            const
                trailer   = internalKey.readBigUInt64LE(internalKey.length - 8),
                seq       = trailer >> 8n,
                valueType = Number(trailer & 0xffn);

            onRecord({seq, valueType, val})
        })
    })
}

/**
 * @summary Parse one complete LevelDB WAL WriteBatch and emit matching `ccd-session-store` ops.
 * Returns `false` when the batch is truncated (caller skips an incomplete trailing WAL record).
 * @param {Buffer} batch
 * @param {Function} onRecord
 * @returns {Boolean}
 * @private
 */
function parseWriteBatch(batch, onRecord) {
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

        if (isSelectedFolderStoreKey(key)) {
            matches.push({seq: baseSeq + BigInt(i), valueType: tag, val})
        }
    }

    for (const match of matches) {
        onRecord(match)
    }

    return true
}

/**
 * @summary Scan one `.log` LevelDB write-ahead log for `ccd-session-store` versions.
 * An incomplete trailing physical fragment or unfinished last logical record is skipped rather than
 * failing the whole store, because Desktop appends to the active `.log` while running.
 * @param {Buffer} fileBuf
 * @param {Function} onRecord
 * @private
 */
function scanLogFile(fileBuf, onRecord) {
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
            ok     = parseWriteBatch(logical[i], onRecord);

        if (!ok && !isLast) {
            throw new Error('corrupt LevelDB WriteBatch in log')
        }
    }
}

/**
 * @summary Convert a cached extracted `selectedFolder` reading into the public verdict for `expected`.
 * @param {{kind: 'folder', value: String|null}|{kind: 'unknown', reason: String}} extracted
 * @param {String} expected
 * @returns {{state: 'ok'|'unset'|'wrong'|'unknown', observed?: String, reason?: String}}
 * @private
 */
function verdictForSelectedFolder(extracted, expected) {
    if (extracted.kind === 'unknown') {
        return {state: 'unknown', reason: extracted.reason}
    }

    if (extracted.value === null) {
        return {state: 'unset'}
    }

    return path.resolve(extracted.value) === path.resolve(expected)
        ? {state: 'ok'}
        : {state: 'wrong', observed: extracted.value}
}

/**
 * @summary Read `ccd-session-store.state.selectedFolder` from a Claude Desktop profile's Chromium
 * LevelDB (`<instanceHome>/Local Storage/leveldb`) without writing or adding any native dependency.
 * Reads only that single key and returns one path verdict (`ok`, `unset` for `null`, `wrong` with
 * `observed`, or `unknown` with `reason`). Results are cached per store file fingerprint
 * (`name`, `size`, `mtimeMs`) so repeated roster polls do not re-decode an unchanged store.
 * @param {Object} options
 * @param {String} options.instanceHome The seat's Claude Desktop profile directory.
 * @param {String} options.expected     The managed checkout the seat is provisioned for.
 * @param {Object} [options.fileSystem=fs]
 * @returns {{state: 'ok'|'unset'|'wrong'|'unknown', observed?: String, reason?: String}}
 */
export function readSeatSelectedFolder({instanceHome, expected, fileSystem = fs}) {
    const
        leveldbDir = path.join(instanceHome, 'Local Storage', 'leveldb'),
        unknown    = reason => ({state: 'unknown', reason});

    let entries;

    try {
        entries = fileSystem.readdirSync(leveldbDir, {withFileTypes: true})
    } catch (error) {
        return error.code === 'ENOENT'
            ? unknown('the seat has no Local Storage store yet')
            : unknown(`the seat's Local Storage store could not be listed (${error.code ?? error.message})`)
    }

    const storeNames = entries
        .filter(entry => entry.isFile() && /\.(?:ldb|sst|log)$/.test(entry.name))
        .map(entry => entry.name)
        .sort();

    if (storeNames.length === 0) {
        return unknown('the Local Storage store has no table or log files')
    }

    const storeFiles = [];

    for (const name of storeNames) {
        const fullPath = path.join(leveldbDir, name);

        try {
            const stat = fileSystem.statSync(fullPath);

            storeFiles.push({fullPath, mtimeMs: stat.mtimeMs, name, size: stat.size})
        } catch (error) {
            return unknown(`the Local Storage store could not be read (${error.code ?? error.message})`)
        }
    }

    const
        fingerprint = storeFiles.map(file => `${file.name}\0${file.size}\0${file.mtimeMs}`).join('\n'),
        cacheKey    = path.resolve(leveldbDir);
    let fsCache = selectedFolderCacheByFs.get(fileSystem);

    if (!fsCache) {
        fsCache = new Map();
        selectedFolderCacheByFs.set(fileSystem, fsCache)
    }

    const cached = fsCache.get(cacheKey);

    if (cached && cached.fingerprint === fingerprint) {
        return verdictForSelectedFolder(cached.extracted, expected)
    }

    let best      = null,
        extracted = null;

    const recordCandidate = candidate => {
        if (!best || candidate.seq >= best.seq) {
            best = candidate
        }
    };

    try {
        for (const file of storeFiles) {
            const buf = fileSystem.readFileSync(file.fullPath);

            if (file.name.endsWith('.log')) {
                scanLogFile(buf, recordCandidate)
            } else {
                scanTableFile(buf, recordCandidate)
            }
        }
    } catch (error) {
        extracted = {kind: 'unknown', reason: `the Local Storage store could not be decoded (${error.message})`}
    }

    if (!extracted) {
        if (!best) {
            extracted = {kind: 'unknown', reason: 'selectedFolder is not recorded in the store'}
        } else if (best.valueType === 0) {
            extracted = {kind: 'folder', value: null}
        } else {
            const decoded = decodeStoreValue(best.val);

            if (decoded === null) {
                extracted = {kind: 'unknown', reason: 'ccd-session-store has an unrecognized value encoding'}
            } else {
                let parsed;

                try {
                    parsed = JSON.parse(decoded)
                } catch {
                    extracted = {kind: 'unknown', reason: 'ccd-session-store is not valid JSON'}
                }

                if (!extracted) {
                    if (!isPlainObject(parsed?.state) || !Object.hasOwn(parsed.state, 'selectedFolder')) {
                        extracted = {kind: 'unknown', reason: 'ccd-session-store has no selectedFolder field'}
                    } else if (parsed.state.selectedFolder === null) {
                        extracted = {kind: 'folder', value: null}
                    } else if (typeof parsed.state.selectedFolder === 'string' && parsed.state.selectedFolder.length > 0) {
                        extracted = {kind: 'folder', value: parsed.state.selectedFolder}
                    } else {
                        extracted = {kind: 'unknown', reason: 'ccd-session-store selectedFolder has an unexpected type'}
                    }
                }
            }
        }
    }

    fsCache.set(cacheKey, {extracted, fingerprint});

    return verdictForSelectedFolder(extracted, expected)
}

/**
 * @summary Converge the seat's preset mirror and inspect `selectedFolder` before spawning Claude
 * Desktop, returning the two honest Start log lines (one for the preset file, one for
 * `selectedFolder`). Nothing else from Local Storage is logged.
 * @param {Object} options
 * @param {String} options.id
 * @param {String} options.instanceHome
 * @param {String} options.cwd
 * @param {Object} [options.fileSystem=fs]
 * @returns {String[]}
 */
export function prepareSeatSessionFolderStart({id, instanceHome, cwd, fileSystem = fs}) {
    const
        preset   = convergeSeatSessionPreset({instanceHome, cwd, fileSystem}),
        selected = readSeatSelectedFolder({instanceHome, expected: cwd, fileSystem}),
        nextLine = selected.state === 'ok'
            ? `[FleetLifecycleService] seat '${id}' selectedFolder ok ('${cwd}').`
            : selected.state === 'unset'
                ? `[FleetLifecycleService] seat '${id}' selectedFolder unset (null; pick '${cwd}' in Claude's new-session box).`
                : selected.state === 'wrong'
                    ? `[FleetLifecycleService] seat '${id}' selectedFolder points to '${selected.observed}' instead of '${cwd}' (pick '${cwd}' in Claude's new-session box).`
                    : `[FleetLifecycleService] seat '${id}' selectedFolder unknown (${selected.reason}).`;

    return [
        `[FleetLifecycleService] seat '${id}' preset file ${preset.status} for '${preset.cwd}' (mirror only; new sessions use selectedFolder).`,
        nextLine
    ]
}

export default readSeatSessionFolder;
