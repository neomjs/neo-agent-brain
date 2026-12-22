import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import zlib           from 'node:zlib';
import {
    convergeSeatSessionPreset,
    prepareSeatSessionFolderStart,
    readSeatSelectedFolder,
    readSeatSessionFolder
} from '../../../../../../ai/services/fleet/seatSessionFolder.mjs';

/**
 * @summary Converging a Claude Desktop seat's session preset to its provisioned checkout before spawn,
 * and reading where the running seat's session opened from the seat's own profile.
 */
test.describe('convergeSeatSessionPreset — preset convergence before claude-desktop spawn (#1223)', () => {
    const accountId = 'd6da8ba9-b0ba-403e-bb82-53fc76bc6a08';

    let root, instanceHome, checkout, staleFolder, presetPath;

    test.beforeEach(() => {
        root         = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-session-preset-'));
        instanceHome = path.join(root, 'profile');
        checkout     = path.join(root, 'agents', 'neo-fable-mnemosyne', 'neomjs', 'neo');
        staleFolder  = path.join(root, 'agents', 'neo-fable', 'neomjs', 'neo');
        presetPath   = path.join(instanceHome, 'ccd-session-presets.json');
    });

    test.afterEach(() => {
        fs.rmSync(root, {recursive: true, force: true})
    });

    test('AC-1: rewrites a stale preset folder to the provisioned checkout and leaves an already-matching file byte-identical', () => {
        fs.mkdirSync(instanceHome, {recursive: true});

        const initial = `${JSON.stringify({
            byAccount: {
                [accountId]: {
                    presets: [{
                        id        : '78c5d999-a73b-4239-994f-70d2332da522',
                        name      : 'neo',
                        createdAt : 1789984863649,
                        lastUsedAt: 1789984863649,
                        target    : {
                            kind: 'local',
                            cwd : staleFolder
                        }
                    }],
                    builtIns       : {},
                    seededFromDraft: true
                }
            }
        }, null, '\t')}\n`;

        fs.writeFileSync(presetPath, initial, {mode: 0o600});

        const updated = convergeSeatSessionPreset({instanceHome, cwd: checkout});

        expect(updated).toEqual({path: presetPath, status: 'updated', cwd: checkout});

        const afterUpdateBytes = fs.readFileSync(presetPath, 'utf8');
        const parsed           = JSON.parse(afterUpdateBytes);

        expect(parsed.byAccount[accountId].presets).toEqual([{
            id        : '78c5d999-a73b-4239-994f-70d2332da522',
            name      : 'neo',
            createdAt : 1789984863649,
            lastUsedAt: 1789984863649,
            target    : {
                kind: 'local',
                cwd : checkout
            }
        }]);

        const statBeforeSecondCall = fs.statSync(presetPath);
        const unchanged            = convergeSeatSessionPreset({instanceHome, cwd: checkout});
        const statAfterSecondCall  = fs.statSync(presetPath);

        expect(unchanged).toEqual({path: presetPath, status: 'unchanged', cwd: checkout});
        expect(fs.readFileSync(presetPath, 'utf8')).toBe(afterUpdateBytes);
        expect(statAfterSecondCall.ino).toBe(statBeforeSecondCall.ino);
        expect(statAfterSecondCall.mtimeMs).toBe(statBeforeSecondCall.mtimeMs)
    });

    test('converges only local presets and leaves a non-local preset (e.g. ssh) untouched', () => {
        fs.mkdirSync(instanceHome, {recursive: true});

        const
            sshPreset = {
                id        : '11111111-2222-4333-8444-555555555555',
                name      : 'devbox',
                createdAt : 1789984860000,
                lastUsedAt: 1789984860000,
                target    : {
                    kind: 'ssh',
                    host: 'devbox',
                    cwd : '/home/me/neo'
                }
            },
            staleLocalPreset = {
                id        : '78c5d999-a73b-4239-994f-70d2332da522',
                name      : 'neo',
                createdAt : 1789984863649,
                lastUsedAt: 1789984863649,
                target    : {
                    kind: 'local',
                    cwd : staleFolder
                }
            };

        fs.writeFileSync(presetPath, `${JSON.stringify({
            byAccount: {
                [accountId]: {
                    presets        : [sshPreset, staleLocalPreset],
                    builtIns       : {},
                    seededFromDraft: true
                }
            }
        }, null, '\t')}\n`, {mode: 0o600});

        const updated = convergeSeatSessionPreset({instanceHome, cwd: checkout});

        expect(updated).toEqual({path: presetPath, status: 'updated', cwd: checkout});

        const afterUpdateBytes = fs.readFileSync(presetPath, 'utf8');
        const parsed           = JSON.parse(afterUpdateBytes);

        expect(parsed.byAccount[accountId].presets).toEqual([
            sshPreset,
            {
                ...staleLocalPreset,
                target: {
                    kind: 'local',
                    cwd : checkout
                }
            }
        ]);

        const repeat = convergeSeatSessionPreset({instanceHome, cwd: checkout});
        expect(repeat).toEqual({path: presetPath, status: 'unchanged', cwd: checkout});
        expect(fs.readFileSync(presetPath, 'utf8')).toBe(afterUpdateBytes)
    });

    test('AC-2: seeds one preset pointing at the checkout when a signed-in profile has no preset file, and writes nothing when the profile has no account', () => {
        fs.mkdirSync(instanceHome, {recursive: true});

        const noAccount = convergeSeatSessionPreset({instanceHome, cwd: checkout});

        expect(noAccount).toEqual({path: presetPath, status: 'no-account', cwd: checkout});
        expect(fs.existsSync(presetPath)).toBe(false);

        fs.writeFileSync(path.join(instanceHome, 'config.json'), JSON.stringify({lastKnownAccountUuid: accountId}));

        const created = convergeSeatSessionPreset({instanceHome, cwd: checkout});

        expect(created).toEqual({path: presetPath, status: 'created', cwd: checkout});

        const parsed  = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
        const bucket  = parsed.byAccount?.[accountId];
        const presets = bucket?.presets;

        expect(Array.isArray(presets)).toBe(true);
        expect(presets).toHaveLength(1);
        expect(presets[0]).toMatchObject({
            name  : 'neo',
            target: {
                kind: 'local',
                cwd : checkout
            }
        });
        expect(bucket.seededFromDraft).toBe(true)
    });

    test('AC-3: refuses a missing or relative checkout before touching the profile', () => {
        for (const badCwd of [undefined, null, '', 'relative/checkout', './neo']) {
            expect(() => convergeSeatSessionPreset({instanceHome, cwd: badCwd}))
                .toThrow(/must be an absolute provisioned checkout for claude-desktop/)
        }
        expect(fs.existsSync(presetPath)).toBe(false)
    });

    test('seeds a missing bucket for the currently signed-in account beside existing account buckets (#1230)', () => {
        const
            otherAccountId = 'ee6dc78e-a4f1-4626-a096-2a58c382e434';

        fs.mkdirSync(instanceHome, {recursive: true});
        fs.writeFileSync(presetPath, `${JSON.stringify({
            byAccount: {
                [accountId]: {
                    presets: [{
                        id        : '78c5d999-a73b-4239-994f-70d2332da522',
                        name      : 'neo',
                        createdAt : 1789984863649,
                        lastUsedAt: 1789984863649,
                        target    : {
                            kind: 'local',
                            cwd : checkout
                        }
                    }],
                    builtIns       : {},
                    seededFromDraft: true
                }
            }
        }, null, '\t')}\n`, {mode: 0o600});

        // Without a discoverable signed-in account, existing converged buckets stay byte-identical.
        const beforeNoAccount = fs.readFileSync(presetPath, 'utf8');
        expect(convergeSeatSessionPreset({instanceHome, cwd: checkout})).toEqual({
            path  : presetPath,
            status: 'unchanged',
            cwd   : checkout
        });
        expect(fs.readFileSync(presetPath, 'utf8')).toBe(beforeNoAccount);

        // Once the profile signs into a second account, its missing bucket is seeded beside the first.
        fs.writeFileSync(path.join(instanceHome, 'config.json'), JSON.stringify({lastKnownAccountUuid: otherAccountId}));

        const seeded = convergeSeatSessionPreset({instanceHome, cwd: checkout});
        expect(seeded).toEqual({path: presetPath, status: 'updated', cwd: checkout});

        const parsed = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
        expect(Object.keys(parsed.byAccount).sort()).toEqual([accountId, otherAccountId].sort());
        expect(parsed.byAccount[accountId].presets[0].target.cwd).toBe(checkout);
        expect(parsed.byAccount[otherAccountId].presets).toHaveLength(1);
        expect(parsed.byAccount[otherAccountId].presets[0].target).toEqual({kind: 'local', cwd: checkout});

        const afterBytes = fs.readFileSync(presetPath, 'utf8');
        expect(convergeSeatSessionPreset({instanceHome, cwd: checkout})).toEqual({
            path  : presetPath,
            status: 'unchanged',
            cwd   : checkout
        });
        expect(fs.readFileSync(presetPath, 'utf8')).toBe(afterBytes)
    });
});

/**
 * @summary Where a Claude Desktop seat's session opened, on real temp profiles: only the seat's own
 * session records answer, the record most recently active since the launch decides, and a record set
 * that cannot be read is `unknown`, never `ok`.
 */
test.describe('seatSessionFolder — the folder a desktop seat\'s session opened in', () => {
    const
        since  = '2026-10-03T19:00:00.000Z',
        before = Date.parse('2026-10-03T18:00:00.000Z'),
        after  = minutes => Date.parse(since) + minutes * 60_000;

    let root, instanceHome, expected, store;

    // one Code-tab session record, its file touched at `touched` (ms)
    const record = (name, fields, touched = after(30)) => {
        const file = path.join(store, `local_${name}.json`);

        fs.writeFileSync(file, typeof fields === 'string' ? fields : JSON.stringify(fields));
        fs.utimesSync(file, new Date(touched), new Date(touched));

        return file
    };

    const read = () => readSeatSessionFolder({instanceHome, expected, since});

    test.beforeEach(() => {
        root         = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-session-folder-'));
        instanceHome = path.join(root, 'profile');
        expected     = path.join(root, 'agents', 'neo-fable', 'neomjs', 'neo');
        store        = path.join(instanceHome, 'claude-code-sessions', 'account', 'org');
    });

    test.afterEach(() => {
        fs.rmSync(root, {recursive: true, force: true})
    });

    test('a profile with no session since the launch is pending', () => {
        expect(read(), 'no session store yet').toEqual({state: 'pending', expected});

        fs.mkdirSync(store, {recursive: true});
        record('old', {originCwd: expected, createdAt: before, lastActivityAt: before}, before);

        expect(read(), 'only a session untouched since the launch').toEqual({state: 'pending', expected})
    });

    test('the session opened in the checkout is ok, also when a worktree moved its cwd', () => {
        fs.mkdirSync(store, {recursive: true});
        record('a', {originCwd: expected, cwd: path.join(expected, '.claude', 'worktrees', 'x'), createdAt: after(5)});

        expect(read()).toEqual({state: 'ok', expected})
    });

    test('a session opened anywhere else is wrong and names the folder', () => {
        fs.mkdirSync(store, {recursive: true});
        record('a', {originCwd: '/Users/Shared/fable/neomjs/neo', cwd: '/Users/Shared/fable/neomjs/neo', createdAt: after(5)});

        expect(read()).toEqual({state: 'wrong', expected, observed: '/Users/Shared/fable/neomjs/neo'})
    });

    test('the session most recently active since the launch decides, a reopened one included, an archived one never', () => {
        fs.mkdirSync(store, {recursive: true});
        // reopened at relaunch: created before the launch, focused after it
        record('reopened', {originCwd: '/old/checkout', createdAt: before, lastFocusedAt: after(10)});
        record('current',  {originCwd: expected, createdAt: after(15), lastActivityAt: after(20)});
        record('archived', {originCwd: '/elsewhere', createdAt: after(25), isArchived: true});

        expect(read(), 'the most recent active session is in the checkout').toEqual({state: 'ok', expected});

        record('reopened', {originCwd: '/old/checkout', createdAt: before, lastFocusedAt: after(40)});

        expect(read(), 'the operator went back to the old one').toEqual({state: 'wrong', expected, observed: '/old/checkout'})
    });

    test('records this reader cannot read are unknown with the reason, never ok', () => {
        fs.mkdirSync(store, {recursive: true});
        record('broken', '{not json');
        record('shapeless', {title: 'no folder, no times'});

        expect(read()).toEqual({state: 'unknown', expected, reason: '2 of the seat\'s session records could not be read'});

        record('good', {originCwd: expected, createdAt: after(5)});

        expect(read(), 'a readable record answers beside the unreadable ones').toEqual({state: 'ok', expected})
    });

    // the store churns under the reader: a record listed a moment ago is gone, or its metadata refuses
    for (const code of ['ENOENT', 'EACCES']) {
        test(`a record whose metadata read fails with ${code} after the listing is unreadable, never a throw`, () => {
            fs.mkdirSync(store, {recursive: true});

            const
                churned    = record('churned', {originCwd: expected, createdAt: after(5)}),
                fileSystem = {...fs, statSync: (file, ...rest) => {
                    if (file === churned) throw Object.assign(new Error(`${code}: ${file}`), {code});

                    return fs.statSync(file, ...rest)
                }},
                readWith   = () => readSeatSessionFolder({instanceHome, expected, since, fileSystem});

            expect(readWith()).toEqual({state: 'unknown', expected, reason: '1 of the seat\'s session records could not be read'});

            record('good', {originCwd: expected, createdAt: after(6)});

            expect(readWith(), 'the readable record still answers').toEqual({state: 'ok', expected})
        })
    }

    test('a linked folder in the store is not followed', () => {
        const outside = path.join(root, 'outside', 'org');

        fs.mkdirSync(outside, {recursive: true});
        fs.writeFileSync(path.join(outside, 'local_x.json'), JSON.stringify({originCwd: expected, createdAt: after(5)}));
        fs.mkdirSync(path.join(instanceHome, 'claude-code-sessions'), {recursive: true});
        fs.symlinkSync(path.join(root, 'outside'), path.join(instanceHome, 'claude-code-sessions', 'account'));

        expect(read()).toEqual({state: 'pending', expected})
    });
});

/**
 * @summary Minimal LevelDB SSTable (`.ldb`, uncompressed or Snappy-compressed) and WAL (`.log`)
 * builders for unit-testing `readSeatSelectedFolder` on real binary store layouts.
 */
function encodeVarint(value) {
    const bytes = [];
    let   n     = BigInt(value);

    do {
        let byte = Number(n & 0x7fn);

        n >>= 7n;
        if (n > 0n) byte |= 0x80;
        bytes.push(byte)
    } while (n > 0n);

    return Buffer.from(bytes)
}

function encodeSnappy(raw) {
    // Emit a valid Snappy stream: uncompressed length varint + literal + optional copy-1 backreference
    // when a repeated 8-byte substring appears, exercising both literal and copy paths in the decoder.
    const parts = [encodeVarint(raw.length)];

    if (raw.length === 0) return Buffer.concat(parts);

    const writeLiteral = chunk => {
        const n = chunk.length - 1;

        if (n < 60) {
            parts.push(Buffer.from([n << 2]), chunk)
        } else if (n < 256) {
            parts.push(Buffer.from([60 << 2, n]), chunk)
        } else {
            const hdr = Buffer.alloc(3);

            hdr[0] = 61 << 2;
            hdr.writeUInt16LE(n, 1);
            parts.push(hdr, chunk)
        }
    };

    // Look for a repeated 12-byte phrase to exercise Snappy copy-1 decoding on real JSON payloads.
    const probe = Buffer.from('"selectedFolder":');
    const first = raw.indexOf(probe);
    const next  = first >= 0 ? raw.indexOf(probe, first + probe.length) : -1;

    if (first >= 0 && next > first && next - first < 2048) {
        writeLiteral(raw.subarray(0, next));
        const offset  = next - first;
        const copyLen = 11; // copy-1 supports 4..11 bytes
        const tag     = 1 | ((copyLen - 4) << 2) | ((offset & 0x700) >> 3);
        parts.push(Buffer.from([tag, offset & 0xff]));
        if (next + copyLen < raw.length) {
            writeLiteral(raw.subarray(next + copyLen))
        }
    } else {
        writeLiteral(raw)
    }

    return Buffer.concat(parts)
}

function encodeLocalStorageKey(origin, keyName, {utf16 = false} = {}) {
    return Buffer.concat([
        Buffer.from(`_${origin}\x00`, 'latin1'),
        Buffer.from([utf16 ? 0x00 : 0x01]),
        Buffer.from(keyName, utf16 ? 'utf16le' : 'latin1')
    ])
}

function encodeLocalStorageValue(text, {utf16 = false} = {}) {
    return Buffer.concat([
        Buffer.from([utf16 ? 0x00 : 0x01]),
        Buffer.from(text, utf16 ? 'utf16le' : 'latin1')
    ])
}

function encodeTableBlock(entries, {snappy = false} = {}) {
    const body = [];

    for (const {key, val} of entries) {
        body.push(encodeVarint(0), encodeVarint(key.length), encodeVarint(val.length), key, val)
    }

    const restarts = Buffer.alloc(8);
    restarts.writeUInt32LE(0, 0);
    restarts.writeUInt32LE(1, 4);

    const
        raw     = Buffer.concat([...body, restarts]),
        payload = snappy ? encodeSnappy(raw) : raw,
        trailer = Buffer.alloc(5);

    trailer[0] = snappy ? 1 : 0;
    return {payload, trailer, full: Buffer.concat([payload, trailer])}
}

function buildLevelDbTable(records, {snappy = false} = {}) {
    const entries = records.map(({key, seq, valueType = 1, val = Buffer.alloc(0)}) => {
        const trailer = Buffer.alloc(8);

        trailer.writeBigUInt64LE((BigInt(seq) << 8n) | BigInt(valueType), 0);
        return {key: Buffer.concat([key, trailer]), val}
    });

    const
        dataBlock  = encodeTableBlock(entries, {snappy}),
        metaBlock  = encodeTableBlock([], {snappy: false}),
        dataHandle = Buffer.concat([encodeVarint(0), encodeVarint(dataBlock.payload.length)]),
        indexBlock = encodeTableBlock([{key: entries.at(-1)?.key ?? Buffer.from('z'), val: dataHandle}], {snappy}),
        metaOffset = dataBlock.full.length,
        idxOffset  = metaOffset + metaBlock.full.length,
        footer     = Buffer.alloc(48),
        handles    = Buffer.concat([
            encodeVarint(metaOffset), encodeVarint(metaBlock.payload.length),
            encodeVarint(idxOffset),  encodeVarint(indexBlock.payload.length)
        ]);

    handles.copy(footer, 0);
    footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);

    return Buffer.concat([dataBlock.full, metaBlock.full, indexBlock.full, footer])
}

function encodeWriteBatch(baseSeq, ops) {
    const header = Buffer.alloc(12);

    header.writeBigUInt64LE(BigInt(baseSeq), 0);
    header.writeUInt32LE(ops.length, 8);

    const parts = [header];

    for (const {key, valueType = 1, val = Buffer.alloc(0)} of ops) {
        parts.push(Buffer.from([valueType]), encodeVarint(key.length), key);
        if (valueType === 1) {
            parts.push(encodeVarint(val.length), val)
        }
    }

    return Buffer.concat(parts)
}

function encodeWalFragment(type, payload) {
    const header = Buffer.alloc(7);

    header.writeUInt32LE(0, 0);
    header.writeUInt16LE(payload.length, 4);
    header[6] = type;
    return Buffer.concat([header, payload])
}

function buildLevelDbLog(batches, {trailingGarbage = null, splitFirstBatch = false} = {}) {
    const chunks = [];

    batches.forEach((batch, index) => {
        if (splitFirstBatch && index === 0 && batch.length > 10) {
            const cut = Math.floor(batch.length / 2);

            chunks.push(encodeWalFragment(2, batch.subarray(0, cut)));
            chunks.push(encodeWalFragment(4, batch.subarray(cut)))
        } else {
            chunks.push(encodeWalFragment(1, batch))
        }
    });

    if (trailingGarbage) chunks.push(trailingGarbage);

    return Buffer.concat(chunks)
}

test.describe('readSeatSelectedFolder — reading ccd-session-store.state.selectedFolder from Chromium LevelDB (#1230)', () => {
    let root, instanceHome, expected, leveldbDir;

    const storePayload = (selectedFolder, extra = {}) => JSON.stringify({
        state  : {selectedFolder, ...extra},
        version: 6
    });

    test.beforeEach(() => {
        root         = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-selected-folder-'));
        instanceHome = path.join(root, 'profile');
        expected     = path.join(root, 'agents', 'neo-opus-vega', 'neomjs', 'neo');
        leveldbDir   = path.join(instanceHome, 'Local Storage', 'leveldb')
    });

    test.afterEach(() => {
        fs.rmSync(root, {recursive: true, force: true})
    });

    test('covers ok, unset, wrong, and unknown across Snappy .ldb tables and .log WAL files, including UTF-16LE encoding', () => {
        // Missing store directory -> unknown, never ok
        expect(readSeatSelectedFolder({instanceHome, expected})).toEqual({
            state : 'unknown',
            reason: 'the seat has no Local Storage store yet'
        });

        fs.mkdirSync(leveldbDir, {recursive: true});
        expect(readSeatSelectedFolder({instanceHome, expected})).toEqual({
            state : 'unknown',
            reason: 'the Local Storage store has no table or log files'
        });

        const
            storeKey  = encodeLocalStorageKey('https://claude.ai', 'ccd-session-store'),
            secretKey = encodeLocalStorageKey('https://claude.ai', 'auth-session-token');

        // Snappy-compressed .ldb with selectedFolder === expected (+ repeated phrase for copy-1 backreference)
        fs.writeFileSync(path.join(leveldbDir, '000005.ldb'), buildLevelDbTable([
            {key: secretKey, seq: 5, val: encodeLocalStorageValue('SECRET_NEVER_LEAK')},
            {key: storeKey,  seq: 10, val: encodeLocalStorageValue(storePayload(expected, {note: '"selectedFolder":copy-probe'}))}
        ], {snappy: true}));

        expect(readSeatSelectedFolder({instanceHome, expected})).toEqual({state: 'ok'});

        // Higher-sequence .ldb sets a Latin-1 (ISO-8859-1) accented path -> wrong with decoded observed path
        const latin1Folder = '/Users/müller/old-checkout/neomjs/neo';

        fs.writeFileSync(path.join(leveldbDir, '000007.ldb'), buildLevelDbTable([
            {key: storeKey, seq: 15, val: encodeLocalStorageValue(storePayload(latin1Folder))}
        ], {snappy: true}));

        expect(readSeatSelectedFolder({instanceHome, expected})).toEqual({
            state   : 'wrong',
            observed: latin1Folder
        });

        // Higher-sequence .ldb sets selectedFolder: null -> unset (org-switch reset)
        fs.writeFileSync(path.join(leveldbDir, '000008.ldb'), buildLevelDbTable([
            {key: storeKey, seq: 20, val: encodeLocalStorageValue(storePayload(null))}
        ], {snappy: true}));

        expect(readSeatSelectedFolder({instanceHome, expected})).toEqual({state: 'unset'});

        // Higher-sequence .log WAL entry sets another folder (UTF-16LE key & value) -> wrong with observed path
        const
            otherFolder = '/Users/example/old-checkout/neomjs/neo',
            utf16Key    = encodeLocalStorageKey('https://claude.ai', 'ccd-session-store', {utf16: true}),
            utf16Val    = encodeLocalStorageValue(storePayload(otherFolder), {utf16: true});

        fs.writeFileSync(path.join(leveldbDir, '000009.log'), buildLevelDbLog([
            encodeWriteBatch(30, [
                {key: secretKey, val: encodeLocalStorageValue('ANOTHER_SECRET_NEVER_LEAK')},
                {key: utf16Key,  val: utf16Val}
            ])
        ], {splitFirstBatch: true}));

        const wrong = readSeatSelectedFolder({instanceHome, expected});
        expect(wrong).toEqual({state: 'wrong', observed: otherFolder});
        expect(JSON.stringify(wrong)).not.toContain('SECRET_NEVER_LEAK');

        // Corrupt table file -> unknown with reason, never ok
        fs.writeFileSync(path.join(leveldbDir, '000010.ldb'), Buffer.from('not-a-leveldb-table'));
        const corrupt = readSeatSelectedFolder({instanceHome, expected});
        expect(corrupt.state).toBe('unknown');
        expect(corrupt.reason).toMatch(/could not be decoded/)
    });

    test('resolves multiple versions by highest sequence number and skips an incomplete trailing .log record', () => {
        fs.mkdirSync(leveldbDir, {recursive: true});

        const storeKey = encodeLocalStorageKey('https://claude.ai', 'ccd-session-store');

        // Single .ldb containing two sequence versions (older null, newer stale path)
        fs.writeFileSync(path.join(leveldbDir, '000005.ldb'), buildLevelDbTable([
            {key: storeKey, seq: 81, val: encodeLocalStorageValue(storePayload('/old/checkout'))},
            {key: storeKey, seq: 26, val: encodeLocalStorageValue(storePayload(null))}
        ], {snappy: false}));

        expect(readSeatSelectedFolder({instanceHome, expected})).toEqual({
            state   : 'wrong',
            observed: '/old/checkout'
        });

        // .log with a complete WriteBatch (seq 120 -> expected) followed by a truncated trailing record
        const
            completeBatch   = encodeWriteBatch(120, [{key: storeKey, val: encodeLocalStorageValue(storePayload(expected))}]),
            truncatedHeader = Buffer.alloc(7),
            incompleteTail  = Buffer.concat([truncatedHeader, Buffer.from('partial-bytes')]);

        truncatedHeader.writeUInt16LE(500, 4); // declares 500 bytes, only 13 present at EOF
        truncatedHeader[6] = 1;

        fs.writeFileSync(path.join(leveldbDir, '000006.log'), buildLevelDbLog([completeBatch], {
            trailingGarbage: incompleteTail
        }));

        expect(readSeatSelectedFolder({instanceHome, expected}), 'incomplete trailing fragment is skipped')
            .toEqual({state: 'ok'});

        // Also skip a truncated WriteBatch at the end of the log (valid fragment framing, cut mid-batch)
        const
            fullBatch2 = encodeWriteBatch(130, [{key: storeKey, val: encodeLocalStorageValue(storePayload(null))}]),
            cutBatch   = encodeWriteBatch(140, [{key: storeKey, val: encodeLocalStorageValue(storePayload('/cut/path'))}]).subarray(0, 20);

        fs.writeFileSync(path.join(leveldbDir, '000006.log'), buildLevelDbLog([completeBatch, fullBatch2, cutBatch]));

        expect(readSeatSelectedFolder({instanceHome, expected}), 'truncated last WriteBatch is skipped')
            .toEqual({state: 'unset'})
    });

    test('caches results until a store file changes (name, size, mtime) and leaves the store byte-identical', () => {
        fs.mkdirSync(leveldbDir, {recursive: true});

        const
            storeKey  = encodeLocalStorageKey('https://claude.ai', 'ccd-session-store'),
            tablePath = path.join(leveldbDir, '000005.ldb'),
            logPath   = path.join(leveldbDir, '000006.log'),
            tableData = buildLevelDbTable([{key: storeKey, seq: 10, val: encodeLocalStorageValue(storePayload(expected))}], {snappy: true}),
            logData   = buildLevelDbLog([encodeWriteBatch(20, [{key: storeKey, val: encodeLocalStorageValue(storePayload(null))}])]);

        fs.writeFileSync(tablePath, tableData);
        fs.writeFileSync(logPath, logData);

        const
            beforeTableStat = fs.statSync(tablePath),
            beforeLogStat   = fs.statSync(logPath);

        let   readCalls = 0;
        const spyFs     = {
            ...fs,
            readFileSync: (...args) => {
                readCalls++;
                return fs.readFileSync(...args)
            }
        };

        // First poll decodes both store files.
        expect(readSeatSelectedFolder({instanceHome, expected, fileSystem: spyFs})).toEqual({state: 'unset'});
        expect(readCalls).toBe(2);

        // Second poll without any file change hits the cache and performs zero decodes.
        expect(readSeatSelectedFolder({instanceHome, expected, fileSystem: spyFs})).toEqual({state: 'unset'});
        expect(readCalls).toBe(2);

        // Store files remain byte-identical (contents, inode, mtime).
        expect(fs.readFileSync(tablePath).equals(tableData)).toBe(true);
        expect(fs.readFileSync(logPath).equals(logData)).toBe(true);
        expect(fs.statSync(tablePath).ino).toBe(beforeTableStat.ino);
        expect(fs.statSync(tablePath).mtimeMs).toBe(beforeTableStat.mtimeMs);
        expect(fs.statSync(logPath).ino).toBe(beforeLogStat.ino);
        expect(fs.statSync(logPath).mtimeMs).toBe(beforeLogStat.mtimeMs);

        // Updating the .log file (new size/mtime) invalidates the cache and re-decodes.
        const updatedLog = buildLevelDbLog([
            encodeWriteBatch(20, [{key: storeKey, val: encodeLocalStorageValue(storePayload(null))}]),
            encodeWriteBatch(30, [{key: storeKey, val: encodeLocalStorageValue(storePayload(expected))}])
        ]);
        fs.writeFileSync(logPath, updatedLog);
        const bumpedTime = new Date(Date.now() + 2000);
        fs.utimesSync(logPath, bumpedTime, bumpedTime);

        expect(readSeatSelectedFolder({instanceHome, expected, fileSystem: spyFs})).toEqual({state: 'ok'});
        expect(readCalls).toBe(4)
    });

    test('prepareSeatSessionFolderStart logs the preset mirror line and selectedFolder line without leaking other keys', () => {
        fs.mkdirSync(leveldbDir, {recursive: true});

        const
            storeKey  = encodeLocalStorageKey('https://claude.ai', 'ccd-session-store'),
            secretKey = encodeLocalStorageKey('https://claude.ai', 'oauth-secret');

        fs.writeFileSync(path.join(leveldbDir, '000005.ldb'), buildLevelDbTable([
            {key: secretKey, seq: 1, val: encodeLocalStorageValue('TOP_SECRET_TOKEN')},
            {key: storeKey,  seq: 2, val: encodeLocalStorageValue(storePayload(null))}
        ], {snappy: true}));

        const lines = prepareSeatSessionFolderStart({id: 'neo-opus-vega', instanceHome, cwd: expected});

        expect(lines).toEqual([
            `[FleetLifecycleService] seat 'neo-opus-vega' preset file no-account for '${expected}' (mirror only; new sessions use selectedFolder).`,
            `[FleetLifecycleService] seat 'neo-opus-vega' selectedFolder unset (null; pick '${expected}' in Claude's new-session box).`
        ]);
        expect(lines.join('\n')).not.toContain('TOP_SECRET_TOKEN')
    });

    test('reads a store Chrome wrote: prefix-compressed keys, a second data block, a log record over three blocks', () => {
        // Chrome 159, https://claude.ai, gzip + base64: the table names '/old/checkout', the newer log record sets null
        const chromeStore = {
            '000005.ldb': 'H4sIAAAAAAACE1ulkcMgx+PrGuJolVFSUlBspa+fnJNYmpKql5jJyM7AyhjAcWT/jXm3d34QF/ihwaLA6ejs7Boc7KXPwMDGqiepr8PAzxjmGhTs6e/HyMgpLWLIoNmpHu+UyeDAwJiom5NYlJ6qW5aYU5rKyMSpx8KY+I+RYYQgXkYZBiBgBOHmLJ29bUwfChm0LeMxgpmBMTk5RTe/JCO1SLe4JL8olZGZAQwYq5WKSxJLUpWsgIzUnNTkktQUt/yclNQiJSsl/bz8Ev2SjMxi/ezUSqVaHaWy1KLizPw8JSuzWglRy+LUYhBPlzOQgYU1oCqQwQCoUT85IzU5O7+0RMkskEFClctS14iRtc+NgScvv0g/ajoDwsGpHnNDYByGA58WbmCQZcbm8iTG/xDA8JSJgZMlAcZ9xbQGrFUZiJlAjF/tbf2zWThWsNgzEAThvxu6VUrdbwMAOL6ITJwCAAA=',
            '000006.log': 'H4sIAAAAAAACE+3QoU4cURiGYQa2CQgIqaAGdRIc7DrEoMiGuiqwDZnMHMIkwy7ZcxZDttwJFa2pqW9vAYnkBirX4oA0wXADEJ4n+ZNfvOr7mdq1+6vF5YX/lh6v2Do+zfk8lYNB3VXTJvardqGo62YnxZTa8Wgn5fEk/vrRKy5DylWOoXx8YhfrHJvP466Jk1COpl23HZpJdZJDGRoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAeM3OLr/9vb9aMgQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA71r74ev13seeIQAAAADesjDbDhdxktrxKJS7s2Lzy8HR/v5weHB4WJ7mfJ7KwaDuqmkT+1W7sjz/ffv97s/8U7Hx1L0sVp+L9X83vQfIwdY9QhIBAA=='
        };
        const write = name => fs.writeFileSync(path.join(leveldbDir, name), zlib.gunzipSync(Buffer.from(chromeStore[name], 'base64')));

        fs.mkdirSync(leveldbDir, {recursive: true});
        write('000005.ldb');
        expect(readSeatSelectedFolder({instanceHome, expected})).toEqual({state: 'wrong', observed: '/old/checkout'});

        write('000006.log');
        expect(readSeatSelectedFolder({instanceHome, expected})).toEqual({state: 'unset'})
    })
});
