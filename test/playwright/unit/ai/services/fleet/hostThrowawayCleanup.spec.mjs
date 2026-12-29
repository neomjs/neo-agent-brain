import {setup}        from '../../../../setup.mjs';
setup({appConfig: {name: 'HostThrowawayCleanupTest'}, neoConfig: {unitTestMode: true}});

import {expect, test} from '@playwright/test';
import {spawn}        from 'node:child_process';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import 'neo.mjs/src/manager/Instance.mjs';
import AiConfig       from '../../../../../../ai/config.template.mjs';
import {
    formatThrowawaySummaryLine,
    parseThrowawayExpiryDate,
    probeOpenFilesInDir,
    safeRemoveSubtree,
    summarizeKeptReasons,
    sweepHostThrowawayFolders
} from '../../../../../../ai/services/fleet/hostThrowawayCleanup.mjs';
import {reconcileHostDiskPressure} from '../../../../../../ai/services/fleet/hostDiskPressure.mjs';
import {wireFleetHostDiskPressure} from '../../../../../../ai/services/fleet/wireFleetHostDiskPressure.mjs';

const
    GIB        = 1024 ** 3,
    MIN_FREE   = 50 * GIB,
    ONE_HOUR   = 60 * 60 * 1000,
    NOW_MS     = Date.parse('2026-12-29T02:00:00.000Z'),
    AGED_MS    = NOW_MS - 2 * ONE_HOUR;

/**
 * @summary Creates a disposable directory tree under `os.tmpdir()` and returns its canonical `realpath`.
 * @param {String} prefix
 * @returns {String}
 */
function makeTempRoot(prefix) {
    return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

/**
 * @summary Sets deterministic atime/mtime recursively on a directory tree (bottom-up so parent dirs keep the target mtime).
 * @param {String} targetPath
 * @param {Number} mtimeMs
 */
function ageTree(targetPath, mtimeMs = AGED_MS) {
    const stat = fs.lstatSync(targetPath),
          sec  = mtimeMs / 1000;
    if (stat.isSymbolicLink()) {
        fs.lutimesSync(targetPath, sec, sec);
        return
    }
    if (stat.isDirectory()) {
        for (const entry of fs.readdirSync(targetPath)) {
            ageTree(path.join(targetPath, entry), mtimeMs)
        }
    }
    fs.utimesSync(targetPath, sec, sec)
}

/**
 * @summary Creates a file (and parent dirs) with deterministic bytes, optionally aged past `minQuietMs`.
 * @param {String} filePath
 * @param {Number} [sizeBytes=4096]
 * @param {Number|null} [mtimeMs=AGED_MS]
 */
function writeSizedFile(filePath, sizeBytes = 4096, mtimeMs = AGED_MS) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, 0x61));
    if (mtimeMs !== null) {
        const sec = mtimeMs / 1000;
        fs.utimesSync(filePath, sec, sec);
        fs.utimesSync(dir, sec, sec)
    }
}

/**
 * @summary Spawns a real child Node process until killed; resolves when it prints its first stdout line.
 * @param {String} script JS snippet that logs `READY` once active.
 * @param {Object} [options]
 * @returns {Promise<{child: Object, kill: Function}>}
 */
async function spawnHolder(script, options = {}) {
    const child = spawn(process.execPath, ['-e', script], {
        stdio: ['ignore', 'pipe', 'pipe'],
        ...options
    });

    await new Promise((resolve, reject) => {
        let stderr = '';
        child.stderr.on('data', chunk => { stderr += chunk.toString() });
        child.once('error', reject);
        child.once('exit', code => reject(new Error(`holder exited early (${code}): ${stderr}`)));
        child.stdout.once('data', () => resolve())
    });

    return {
        child,
        async kill() {
            if (child.exitCode !== null) return;
            await new Promise(resolve => {
                child.once('exit', resolve);
                child.kill('SIGKILL')
            })
        }
    }
}

/**
 * @summary Captures structured `info` / `warn` lines for assertions without noisy test logs.
 */
function captureLog() {
    const info = [], warnings = [];
    return {
        info,
        warnings,
        log : msg => info.push(msg),
        warn: msg => warnings.push(msg)
    }
}

test.describe('hostThrowawayCleanup — host automatic throwaway-folder reclamation (#2930)', () => {
    test('parseThrowawayExpiryDate accepts only calendar-valid YYYY-MM-DD folder names', () => {
        expect(parseThrowawayExpiryDate('2026-12-28')).toEqual({
            isoDate    : '2026-12-28',
            expiresAtMs: Date.UTC(2026, 11, 29)
        });
        expect(parseThrowawayExpiryDate('2028-02-29')?.isoDate).toBe('2028-02-29');

        for (const bad of ['', '2026-2-5', '2026-02-29', '2027-02-30', '2027-13-01', '2027-00-10', '2027-01-05-notes', 'keep', '../2026-01-01', null]) {
            expect(parseThrowawayExpiryDate(bad), String(bad)).toBeNull()
        }
    });

    test('AiConfig.fleet.hostDiskPressure.throwaway defaults to enabled=true, dryRun=true, and minQuietMs=1h (ADR 0019)', () => {
        expect(AiConfig.fleet.hostDiskPressure.throwaway.enabled).toBe(true);
        expect(AiConfig.fleet.hostDiskPressure.throwaway.dryRun).toBe(true);
        expect(AiConfig.fleet.hostDiskPressure.throwaway.minQuietMs).toBe(ONE_HOUR)
    });

    test('scans both private and shared roots, deletes expired quiet buckets on healthy disk, and leaves today/future/neighbours untouched', async () => {
        const
            root       = makeTempRoot('throwaway-expired-'),
            agentsRoot = path.join(root, 'agents'),
            sharedRoot = path.join(root, 'shared'),
            vegaPriv   = path.join(agentsRoot, 'neo-opus-vega'),
            vegaShared = path.join(sharedRoot, 'vega'),
            unregDir   = path.join(sharedRoot, 'unregistered-user'),
            log        = captureLog();

        try {
            writeSizedFile(path.join(vegaPriv, 'throwaway', '2026-12-28', 'render.glb'), 8192);
            writeSizedFile(path.join(vegaPriv, 'throwaway', '2026-12-29', 'today.glb'), 4096);
            writeSizedFile(path.join(vegaPriv, 'throwaway', '2027-01-05', 'future.glb'), 4096);
            writeSizedFile(path.join(vegaPriv, 'throwaway', 'keep-notes', 'readme.txt'), 1024);
            writeSizedFile(path.join(vegaPriv, 'neomjs', 'neo-stage', 'keep.txt'), 1024);

            writeSizedFile(path.join(vegaShared, 'throwaway', '2026-12-20', 'clip.mp4'), 8192);
            writeSizedFile(path.join(vegaShared, 'finals', 'master.mp4'), 2048);
            writeSizedFile(path.join(unregDir, 'throwaway', '2020-01-01', 'do-not-touch.bin'), 2048);

            ageTree(path.join(vegaPriv, 'throwaway'));
            ageTree(path.join(vegaShared, 'throwaway'));

            const result = await sweepHostThrowawayFolders({
                volumePath   : agentsRoot,
                seats        : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: vegaPriv}],
                sharedRoot,
                minFreeBytes : MIN_FREE,
                dryRun       : false,
                now          : NOW_MS,
                measureVolume: async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                log
            });

            expect(result.mode).toBe('live');
            expect(result.removed.map(r => r.label)).toEqual([
                'vega/shared/2026-12-20',
                'vega/private/2026-12-28'
            ]);
            expect(result.removed.every(r => r.phase === 'expired')).toBe(true);
            expect(result.kept.map(k => `${k.label}:${k.reason}`)).toEqual(['vega/private/keep-notes:unrecognized-name']);

            expect(fs.existsSync(path.join(vegaPriv, 'throwaway', '2026-12-28'))).toBe(false);
            expect(fs.existsSync(path.join(vegaShared, 'throwaway', '2026-12-20'))).toBe(false);
            expect(fs.existsSync(path.join(vegaPriv, 'throwaway'))).toBe(true);
            expect(fs.existsSync(path.join(vegaShared, 'throwaway'))).toBe(true);
            expect(fs.existsSync(path.join(vegaPriv, 'throwaway', '2026-12-29', 'today.glb'))).toBe(true);
            expect(fs.existsSync(path.join(vegaPriv, 'throwaway', '2027-01-05', 'future.glb'))).toBe(true);
            expect(fs.existsSync(path.join(vegaPriv, 'throwaway', 'keep-notes', 'readme.txt'))).toBe(true);
            expect(fs.existsSync(path.join(vegaPriv, 'neomjs', 'neo-stage', 'keep.txt'))).toBe(true);
            expect(fs.existsSync(path.join(vegaShared, 'finals', 'master.mp4'))).toBe(true);
            expect(fs.existsSync(path.join(unregDir, 'throwaway', '2020-01-01', 'do-not-touch.bin'))).toBe(true);

            expect(log.info).toHaveLength(1);
            expect(result.summaryLine).toContain('[fleet:host-throwaway] mode=live');
            expect(result.summaryLine).toContain('vega/shared/2026-12-20(expired)');
            expect(result.summaryLine).toContain('vega/private/keep-notes:unrecognized-name')
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('below minFreeBytes: clears oldest quiet buckets early and stops immediately once live statfs reaches threshold', async () => {
        const
            root       = makeTempRoot('throwaway-pressure-'),
            agentsRoot = path.join(root, 'agents'),
            vegaPriv   = path.join(agentsRoot, 'neo-opus-vega'),
            maryamPriv = path.join(agentsRoot, 'neo-gemini-maryam'),
            b1         = path.join(vegaPriv,   'throwaway', '2026-12-30'),
            b2         = path.join(maryamPriv, 'throwaway', '2027-01-02'),
            b3         = path.join(vegaPriv,   'throwaway', '2027-01-05'),
            log        = captureLog();

        try {
            writeSizedFile(path.join(b1, 'oldest.glb'), 8192);
            writeSizedFile(path.join(b2, 'second.glb'), 8192);
            writeSizedFile(path.join(b3, 'newest.glb'), 8192);
            ageTree(b1);
            ageTree(b2);
            ageTree(b3);

            // Live statfs rises by 6 GiB for each deleted bucket: 40 -> 46 -> 52 GiB (>= 50 GiB threshold!)
            const measureFromDisk = async () => {
                const gone = [b1, b2, b3].filter(p => !fs.existsSync(p)).length;
                return {freeBytes: (40 + gone * 6) * GIB, totalBytes: 1800 * GIB}
            };

            const result = await sweepHostThrowawayFolders({
                volumePath   : agentsRoot,
                seats        : [
                    {id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: vegaPriv},
                    {id: 'neo-gemini-maryam', githubUsername: 'neo-gemini-maryam', rootPath: maryamPriv}
                ],
                minFreeBytes : MIN_FREE,
                dryRun       : false,
                now          : NOW_MS,
                measureVolume: measureFromDisk,
                log
            });

            expect(result.removed.map(r => `${r.label}:${r.phase}`)).toEqual([
                'vega/private/2026-12-30:pressure',
                'maryam/private/2027-01-02:pressure'
            ]);
            expect(result.freeBeforeBytes).toBe(40 * GIB);
            expect(result.freeAfterBytes).toBe(52 * GIB);
            expect(result.reclaimedBytes).toBe(12 * GIB);

            expect(fs.existsSync(b1)).toBe(false);
            expect(fs.existsSync(b2)).toBe(false);
            expect(fs.existsSync(path.join(b3, 'newest.glb'))).toBe(true);
            expect(result.summaryLine).toContain('free=40.0GiB->52.0GiB (+12.0GiB,')
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('recently-written quiet window protects a real child process writing & closing files repeatedly under pressure, then clears once quiet >1h', async () => {
        const
            root       = makeTempRoot('throwaway-active-writer-'),
            agentsRoot = path.join(root, 'agents'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            // Future date relative to real clock so Phase 2 pressure eviction targets it
            futureIso  = new Date(Date.now() + 7 * 24 * ONE_HOUR).toISOString().slice(0, 10),
            bucket     = path.join(seatRoot, 'throwaway', futureIso),
            log        = captureLog();

        let writer = null;

        try {
            fs.mkdirSync(bucket, {recursive: true});

            // Child process writes a small file every 150 ms and closes it immediately (no open FD between frames!)
            writer = await spawnHolder(`
                const fs = require('node:fs');
                const path = require('node:path');
                let n = 0;
                const writeOne = () => fs.writeFileSync(path.join(${JSON.stringify(bucket)}, 'frame-' + (n++) + '.png'), 'px');
                writeOne();
                console.log('READY');
                setInterval(writeOne, 150);
            `);

            // Pressure sweep while job is actively writing between closed files: must stay intact as recently-written
            const during = await sweepHostThrowawayFolders({
                volumePath   : agentsRoot,
                seats        : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                minFreeBytes : MIN_FREE,
                dryRun       : false,
                now          : Date.now(),
                measureVolume: async () => ({freeBytes: 40 * GIB, totalBytes: 1800 * GIB}),
                log
            });

            expect(during.removed).toEqual([]);
            expect(during.kept.map(k => `${k.label}:${k.reason}`)).toEqual([`vega/private/${futureIso}:recently-written`]);
            expect(during.summaryLine).toContain(`vega/private/${futureIso}:recently-written`);
            expect(fs.existsSync(bucket)).toBe(true);

            // Process finishes; advance clock by >1h (still well before futureIso) -> bucket is now eligible and cleared
            await writer.kill();
            writer = null;

            const afterQuietMs = Date.now() + ONE_HOUR + 60_000;
            const after = await sweepHostThrowawayFolders({
                volumePath   : agentsRoot,
                seats        : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                minFreeBytes : MIN_FREE,
                dryRun       : false,
                now          : afterQuietMs,
                measureVolume: async () => ({
                    freeBytes : fs.existsSync(bucket) ? 40 * GIB : 55 * GIB,
                    totalBytes: 1800 * GIB
                }),
                log
            });

            expect(after.removed.map(r => `${r.label}:${r.phase}`)).toEqual([`vega/private/${futureIso}:pressure`]);
            expect(fs.existsSync(bucket)).toBe(false)
        } finally {
            await writer?.kill();
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('real open file descriptor, real process cwd, and bare .lock keep their entire bucket intact and named', async () => {
        const
            root       = makeTempRoot('throwaway-open-'),
            agentsRoot = path.join(root, 'agents'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            openBucket = path.join(seatRoot, 'throwaway', '2026-12-20'),
            cwdBucket  = path.join(seatRoot, 'throwaway', '2026-12-21'),
            lockBucket = path.join(seatRoot, 'throwaway', '2026-12-22'),
            safeBucket = path.join(seatRoot, 'throwaway', '2026-12-23'),
            openFile   = path.join(openBucket, 'nested', 'active.glb'),
            cwdSubdir  = path.join(cwdBucket, 'work'),
            log        = captureLog();

        let fdHolder = null, cwdHolder = null;

        try {
            writeSizedFile(openFile, 4096);
            writeSizedFile(path.join(openBucket, 'sibling-in-open-bucket.txt'), 1024);
            writeSizedFile(path.join(cwdSubdir, 'artifact.bin'), 4096);
            writeSizedFile(path.join(lockBucket, '.lock'), 0);
            writeSizedFile(path.join(lockBucket, 'data.bin'), 4096);
            writeSizedFile(path.join(safeBucket, 'done.bin'), 4096);
            ageTree(path.join(seatRoot, 'throwaway'));

            fdHolder = await spawnHolder(
                `const fs = require('node:fs'); const fd = fs.openSync(${JSON.stringify(openFile)}, 'r+'); console.log('READY'); setTimeout(() => {}, 30000);`
            );
            cwdHolder = await spawnHolder(
                `console.log('READY'); setTimeout(() => {}, 30000);`,
                {cwd: cwdSubdir}
            );

            const result = await sweepHostThrowawayFolders({
                volumePath   : agentsRoot,
                seats        : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                minFreeBytes : MIN_FREE,
                dryRun       : false,
                now          : NOW_MS,
                measureVolume: async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                log
            });

            expect(result.removed.map(r => r.label)).toEqual(['vega/private/2026-12-23']);
            expect(result.kept.map(k => `${k.label}:${k.reason}`)).toEqual([
                'vega/private/2026-12-20:open-file',
                'vega/private/2026-12-21:open-file',
                'vega/private/2026-12-22:lock-file'
            ]);

            expect(fs.existsSync(openFile)).toBe(true);
            expect(fs.existsSync(path.join(openBucket, 'sibling-in-open-bucket.txt'))).toBe(true);
            expect(fs.existsSync(path.join(cwdSubdir, 'artifact.bin'))).toBe(true);
            expect(fs.existsSync(path.join(lockBucket, 'data.bin'))).toBe(true);
            expect(fs.existsSync(safeBucket)).toBe(false);

            // A bare `.lock` directly inside `throwaway/` pauses reclamation for that entire throwaway root
            const lockedRootSeat = path.join(agentsRoot, 'neo-gpt-euclid');
            writeSizedFile(path.join(lockedRootSeat, 'throwaway', '.lock'), 0);
            writeSizedFile(path.join(lockedRootSeat, 'throwaway', '2026-12-10', 'hold.bin'), 2048);
            ageTree(path.join(lockedRootSeat, 'throwaway'));

            const paused = await sweepHostThrowawayFolders({
                volumePath   : agentsRoot,
                seats        : [{id: 'neo-gpt-euclid', githubUsername: 'neo-gpt-euclid', rootPath: lockedRootSeat}],
                minFreeBytes : MIN_FREE,
                dryRun       : false,
                now          : NOW_MS,
                measureVolume: async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                log
            });
            expect(paused.removed).toEqual([]);
            expect(paused.kept.map(k => `${k.label}:${k.reason}`)).toEqual(['euclid/private/throwaway:lock-file']);
            expect(fs.existsSync(path.join(lockedRootSeat, 'throwaway', '2026-12-10', 'hold.bin'))).toBe(true)
        } finally {
            await fdHolder?.kill();
            await cwdHolder?.kill();
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('last-responsible-moment recheck closes the gap between open-file probing and removal (new write, new .lock, or recovered volume)', async () => {
        const
            root       = makeTempRoot('throwaway-race-'),
            agentsRoot = path.join(root, 'agents'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            bWrite     = path.join(seatRoot, 'throwaway', '2026-12-20'),
            bLock      = path.join(seatRoot, 'throwaway', '2026-12-21'),
            bRecover   = path.join(seatRoot, 'throwaway', '2027-01-03'),
            log        = captureLog();

        let volumeFree = 40 * GIB;

        try {
            writeSizedFile(path.join(bWrite,   'old.bin'), 4096);
            writeSizedFile(path.join(bLock,    'old.bin'), 4096);
            writeSizedFile(path.join(bRecover, 'old.bin'), 4096);
            ageTree(path.join(seatRoot, 'throwaway'));

            const result = await sweepHostThrowawayFolders({
                volumePath    : agentsRoot,
                seats         : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                minFreeBytes  : MIN_FREE,
                dryRun        : false,
                now           : NOW_MS,
                measureVolume : async () => ({freeBytes: volumeFree, totalBytes: 1800 * GIB}),
                probeOpenFiles: async dirPath => {
                    if (dirPath === bWrite) {
                        // A process writes a fresh file while lsof is finishing
                        writeSizedFile(path.join(bWrite, 'fresh.bin'), 1024, NOW_MS - 1000)
                    } else if (dirPath === bLock) {
                        // A producer drops `.lock` while lsof is finishing
                        writeSizedFile(path.join(bLock, '.lock'), 0, AGED_MS)
                    } else if (dirPath === bRecover) {
                        // Another process frees host disk space while lsof is finishing
                        volumeFree = 65 * GIB
                    }
                    return {ok: true, open: false, reason: null, holders: []}
                },
                log
            });

            expect(result.removed).toEqual([]);
            expect(result.kept.map(k => `${k.label}:${k.reason}`)).toEqual([
                'vega/private/2026-12-20:recently-written',
                'vega/private/2026-12-21:lock-file'
            ]);
            expect(fs.existsSync(path.join(bWrite,   'fresh.bin'))).toBe(true);
            expect(fs.existsSync(path.join(bLock,    'old.bin'))).toBe(true);
            expect(fs.existsSync(path.join(bRecover, 'old.bin'))).toBe(true)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('if volume read becomes unknown after a removal, the prior low reading does not authorize the next early eviction', async () => {
        const
            root       = makeTempRoot('throwaway-unknown-vol-'),
            agentsRoot = path.join(root, 'agents'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            b1         = path.join(seatRoot, 'throwaway', '2026-12-30'),
            b2         = path.join(seatRoot, 'throwaway', '2027-01-02'),
            log        = captureLog();

        try {
            writeSizedFile(path.join(b1, 'first.glb'), 4096);
            writeSizedFile(path.join(b2, 'second.glb'), 4096);
            ageTree(path.join(seatRoot, 'throwaway'));

            // Returns 40 GiB while b1 exists, then returns null (unmeasurable) once b1 is deleted
            const result = await sweepHostThrowawayFolders({
                volumePath   : agentsRoot,
                seats        : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                minFreeBytes : MIN_FREE,
                dryRun       : false,
                now          : NOW_MS,
                measureVolume: async () => fs.existsSync(b1) ? {freeBytes: 40 * GIB, totalBytes: 1800 * GIB} : null,
                log
            });

            expect(result.removed.map(r => r.label)).toEqual(['vega/private/2026-12-30']);
            expect(fs.existsSync(b1)).toBe(false);
            expect(fs.existsSync(path.join(b2, 'second.glb'))).toBe(true);
            expect(result.freeAfterBytes).toBeNull()
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('symlinks are never followed: external targets stay untouched and symlinked buckets/ancestors are refused', async () => {
        const
            root           = makeTempRoot('throwaway-symlink-'),
            agentsRoot     = path.join(root, 'agents'),
            externalDir    = path.join(root, 'external-precious'),
            externalFile   = path.join(externalDir, 'keep-me.glb'),
            externalSubDir = path.join(externalDir, 'precious-folder'),
            externalSubF   = path.join(externalSubDir, 'nested.glb'),
            seatA          = path.join(agentsRoot, 'neo-opus-vega'),
            seatB          = path.join(agentsRoot, 'neo-opus-grace'),
            log            = captureLog();

        try {
            writeSizedFile(externalFile, 4096);
            writeSizedFile(externalSubF, 4096);

            const realBucket = path.join(seatA, 'throwaway', '2026-12-20');
            writeSizedFile(path.join(realBucket, 'disposable.bin'), 2048);
            fs.symlinkSync(externalFile, path.join(realBucket, 'link-to-file.glb'));
            fs.symlinkSync(externalSubDir, path.join(realBucket, 'link-to-dir'));
            fs.symlinkSync(externalSubDir, path.join(seatA, 'throwaway', '2026-12-19'));
            ageTree(realBucket);

            fs.mkdirSync(seatB, {recursive: true});
            fs.symlinkSync(externalDir, path.join(seatB, 'throwaway'));

            const result = await sweepHostThrowawayFolders({
                volumePath   : agentsRoot,
                seats        : [
                    {id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatA},
                    {id: 'neo-opus-grace', githubUsername: 'neo-opus-grace', rootPath: seatB}
                ],
                minFreeBytes : MIN_FREE,
                dryRun       : false,
                now          : NOW_MS,
                measureVolume: async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                log
            });

            expect(result.removed.map(r => r.label)).toEqual(['vega/private/2026-12-20']);
            expect(result.kept.map(k => `${k.label}:${k.reason}`)).toEqual([
                'grace/private/throwaway:symlink-ancestor',
                'vega/private/2026-12-19:symlink-bucket'
            ]);

            expect(fs.existsSync(realBucket)).toBe(false);
            expect(fs.existsSync(externalFile)).toBe(true);
            expect(fs.existsSync(externalSubF)).toBe(true);
            expect(fs.lstatSync(path.join(seatA, 'throwaway', '2026-12-19')).isSymbolicLink()).toBe(true);
            expect(fs.lstatSync(path.join(seatB, 'throwaway')).isSymbolicLink()).toBe(true)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('fail-closed lsof handling: exit 1 with stdout marks open; ENOENT/stderr/exit>1 refuses deletion', async () => {
        const openExit1 = await probeOpenFilesInDir('/fixture/bucket', {
            execFileFn: async () => {
                const err = new Error('exit 1');
                err.code   = 1;
                err.stdout = 'p1234\ncnode\nf11\nn/fixture/bucket/file.glb\n';
                err.stderr = '';
                throw err
            }
        });
        expect(openExit1.ok).toBe(true);
        expect(openExit1.open).toBe(true);
        expect(openExit1.reason).toBe('open-file');
        expect(openExit1.holders).toHaveLength(1);

        const cleanExit1 = await probeOpenFilesInDir('/fixture/bucket', {
            execFileFn: async () => {
                const err = new Error('exit 1');
                err.code   = 1;
                err.stdout = '';
                err.stderr = '';
                throw err
            }
        });
        expect(cleanExit1).toEqual({ok: true, open: false, reason: null, holders: []});

        const missingBin = await probeOpenFilesInDir('/fixture/bucket', {
            execFileFn: async () => {
                const err = new Error('spawn lsof ENOENT');
                err.code = 'ENOENT';
                throw err
            }
        });
        expect(missingBin.ok).toBe(false);
        expect(missingBin.open).toBe(true);
        expect(missingBin.reason).toBe('open-file-probe-failed');

        const stderrFail = await probeOpenFilesInDir('/fixture/bucket', {
            execFileFn: async () => {
                const err = new Error('lsof warning');
                err.code   = 1;
                err.stdout = '';
                err.stderr = 'lsof: WARNING: cannot stat';
                throw err
            }
        });
        expect(stderrFail.ok).toBe(false);
        expect(stderrFail.open).toBe(true);
        expect(stderrFail.reason).toBe('open-file-probe-failed');

        const
            root       = makeTempRoot('throwaway-failclosed-'),
            agentsRoot = path.join(root, 'agents'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            expired    = path.join(seatRoot, 'throwaway', '2026-12-20'),
            log        = captureLog();

        try {
            writeSizedFile(path.join(expired, 'x.bin'), 4096);
            ageTree(expired);
            const result = await sweepHostThrowawayFolders({
                volumePath    : agentsRoot,
                seats         : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                minFreeBytes  : MIN_FREE,
                dryRun        : false,
                now           : NOW_MS,
                measureVolume : async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                probeOpenFiles: async () => ({ok: false, open: true, reason: 'open-file-probe-failed', holders: []}),
                log
            });
            expect(result.removed).toEqual([]);
            expect(result.kept.map(k => `${k.label}:${k.reason}`)).toEqual(['vega/private/2026-12-20:open-file-probe-failed']);
            expect(fs.existsSync(path.join(expired, 'x.bin'))).toBe(true)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('dryRun=true reports planned removals and a kept reason for every refusal class while deleting nothing', async () => {
        const
            root       = makeTempRoot('throwaway-dryrun-'),
            agentsRoot = path.join(root, 'agents'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            expired    = path.join(seatRoot, 'throwaway', '2026-12-20'),
            recent     = path.join(seatRoot, 'throwaway', '2026-12-21'),
            locked     = path.join(seatRoot, 'throwaway', '2026-12-22'),
            openDir    = path.join(seatRoot, 'throwaway', '2026-12-23'),
            pressure   = path.join(seatRoot, 'throwaway', '2027-01-03'),
            external   = path.join(root, 'ext'),
            log        = captureLog();

        try {
            writeSizedFile(path.join(external, 'keep.txt'), 1024);
            writeSizedFile(path.join(expired,  'a.bin'), 16384);
            writeSizedFile(path.join(locked,   '.lock'), 0);
            writeSizedFile(path.join(locked,   'l.bin'), 4096);
            writeSizedFile(path.join(openDir,  'o.bin'), 4096);
            writeSizedFile(path.join(pressure, 'b.bin'), 16384);
            writeSizedFile(path.join(seatRoot, 'throwaway', 'notes', 'n.txt'), 1024);
            ageTree(path.join(seatRoot, 'throwaway'));

            // Recent write (5 min before NOW_MS) and symlinked bucket
            writeSizedFile(path.join(recent, 'fresh.bin'), 4096, NOW_MS - 5 * 60 * 1000);
            fs.symlinkSync(external, path.join(seatRoot, 'throwaway', '2026-12-19'));

            const result = await sweepHostThrowawayFolders({
                volumePath    : agentsRoot,
                seats         : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                minFreeBytes  : MIN_FREE,
                dryRun        : true,
                now           : NOW_MS,
                measureVolume : async () => ({freeBytes: 42 * GIB, totalBytes: 1800 * GIB}),
                probeOpenFiles: async p => p === openDir
                    ? {ok: true, open: true, reason: 'open-file', holders: [{pid: '99'}]}
                    : {ok: true, open: false, reason: null, holders: []},
                log
            });

            expect(result.mode).toBe('dry-run');
            expect(result.removed.map(r => `${r.label}:${r.phase}:${r.dryRun}`)).toEqual([
                'vega/private/2026-12-20:expired:true',
                'vega/private/2027-01-03:pressure:true'
            ]);
            expect(result.kept.map(k => `${k.label}:${k.reason}`)).toEqual([
                'vega/private/2026-12-19:symlink-bucket',
                'vega/private/notes:unrecognized-name',
                'vega/private/2026-12-21:recently-written',
                'vega/private/2026-12-22:lock-file',
                'vega/private/2026-12-23:open-file'
            ]);
            expect(result.summaryLine).toContain('[fleet:host-throwaway] mode=dry-run');
            expect(result.summaryLine).toContain('would-remove=2');
            for (const token of ['2026-12-19:symlink-bucket', 'notes:unrecognized-name', '2026-12-21:recently-written', '2026-12-22:lock-file', '2026-12-23:open-file']) {
                expect(result.summaryLine).toContain(token)
            }
            expect(log.info).toHaveLength(1);

            expect(fs.existsSync(path.join(expired,  'a.bin'))).toBe(true);
            expect(fs.existsSync(path.join(pressure, 'b.bin'))).toBe(true)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('safeRemoveSubtree refuses mount-point crossings via device id check', async () => {
        await expect(safeRemoveSubtree('/fixture/bucket', {
            expectedDev: 100,
            expectedIno: 200,
            lstatFn    : async p => p === '/fixture/bucket'
                ? {dev: 100, ino: 200, isDirectory: () => true, isSymbolicLink: () => false}
                : {dev: 999, ino: 201, isDirectory: () => true, isSymbolicLink: () => false},
            readdirFn  : async () => [{name: 'mounted-child'}],
            unlinkFn   : async () => { throw new Error('must not unlink across mount') },
            rmdirFn    : async () => { throw new Error('must not rmdir across mount') }
        })).rejects.toThrow('mount-crossing')
    });

    test('wireFleetHostDiskPressure runs throwaway sweep before reconcile, suppresses wakes when headroom recovers, cancels stop() during pending open-file probe cleanly, and survives sweep errors', async () => {
        const
            root       = makeTempRoot('throwaway-wired-'),
            agentsRoot = path.join(root, 'agents'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            expired    = path.join(seatRoot, 'throwaway', '2026-12-20'),
            admitted   = [],
            order      = [],
            log        = captureLog();

        let persisted = null,
            freeBytes = 42 * GIB;

        try {
            writeSizedFile(path.join(expired, 'big.glb'), 8192);
            ageTree(expired);

            const controller = wireFleetHostDiskPressure({
                registry: {
                    getAgentsRoot: () => agentsRoot,
                    listAgents   : () => [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega'}]
                },
                store    : {load: () => persisted, save: next => { persisted = next }},
                admitWake: async obs => { admitted.push(obs); return {messageId: 'MESSAGE:wake'} },
                now      : () => NOW_MS,
                log,
                sweepThrowaway: async args => {
                    order.push('sweep');
                    expect(args.dryRun).toBe(AiConfig.fleet.hostDiskPressure.throwaway.dryRun);
                    expect(args.minQuietMs).toBe(AiConfig.fleet.hostDiskPressure.throwaway.minQuietMs);
                    const res = await sweepHostThrowawayFolders({
                        ...args,
                        dryRun       : false,
                        measureVolume: async () => ({freeBytes, totalBytes: 1800 * GIB})
                    });
                    if (res.removed.length > 0) {
                        freeBytes = 64 * GIB;
                        res.freeAfterBytes = freeBytes;
                        res.reclaimedBytes = 22 * GIB;
                        res.summaryLine    = formatThrowawaySummaryLine(res)
                    }
                    return res
                },
                reconcile: async args => {
                    order.push('reconcile');
                    return reconcileHostDiskPressure({
                        ...args,
                        measureVolume: async () => ({freeBytes, totalBytes: 1800 * GIB}),
                        measureRoot  : async () => ({bytes: 60 * GIB, topFolders: []})
                    })
                }
            });

            const res = await controller.pulse();
            expect(order).toEqual(['sweep', 'reconcile']);
            expect(res.action).toBe('healthy');
            expect(admitted).toEqual([]);
            expect(fs.existsSync(expired)).toBe(false);
            expect(persisted?.lastThrowawaySweep?.removedCount).toBe(1);
            expect(persisted?.lastThrowawaySweep?.summaryLine).toContain('mode=live');

            // Cancel stop() while probeOpenFiles is still pending: on release, candidate and remaining buckets stay intact
            const
                cancelRoot  = path.join(agentsRoot, 'neo-gpt-euclid'),
                pendingOne  = path.join(cancelRoot, 'throwaway', '2026-12-18'),
                pendingTwo  = path.join(cancelRoot, 'throwaway', '2026-12-19');
            writeSizedFile(path.join(pendingOne, 'a.bin'), 4096);
            writeSizedFile(path.join(pendingTwo, 'b.bin'), 4096);
            ageTree(path.join(cancelRoot, 'throwaway'));

            let probeEntered, releaseProbe, reconcileCalled = false;
            const probeEnteredReady = new Promise(resolve => { probeEntered = resolve });
            const stopping = wireFleetHostDiskPressure({
                registry      : {getAgentsRoot: () => agentsRoot, listAgents: () => [{id: 'neo-gpt-euclid', githubUsername: 'neo-gpt-euclid'}]},
                store         : {load: () => null, save: () => {}},
                admitWake     : async () => ({messageId: 'MESSAGE:none'}),
                now           : () => NOW_MS,
                log,
                sweepThrowaway: args => sweepHostThrowawayFolders({
                    ...args,
                    dryRun        : false,
                    measureVolume : async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                    probeOpenFiles: async () => {
                        probeEntered();
                        await new Promise(resolve => { releaseProbe = resolve });
                        // Even if the pending probe resolves clean after stop() fired, signal.aborted must block deletion
                        return {ok: true, open: false, reason: null, holders: []}
                    }
                }),
                reconcile     : async () => { reconcileCalled = true; return {action: 'healthy', state: {active: false}} }
            });

            const active = stopping.pulse();
            await probeEnteredReady;
            const stopPromise = stopping.stop();
            releaseProbe();
            const drained = await stopPromise;
            expect(drained.action).toBe('aborted');
            expect(await active).toEqual(drained);
            expect(reconcileCalled).toBe(false);
            expect(fs.existsSync(path.join(pendingOne, 'a.bin'))).toBe(true);
            expect(fs.existsSync(path.join(pendingTwo, 'b.bin'))).toBe(true);

            // Sweep error logs warning and never blocks reconcileHostDiskPressure
            const errLog = captureLog();
            let reconcileRanAfterError = false;
            const resilient = wireFleetHostDiskPressure({
                registry      : {getAgentsRoot: () => agentsRoot, listAgents: () => [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega'}]},
                store         : {load: () => null, save: () => {}},
                admitWake     : async () => ({messageId: 'MESSAGE:err'}),
                now           : () => NOW_MS,
                log           : errLog,
                sweepThrowaway: async () => { throw new Error('boom') },
                reconcile     : async () => { reconcileRanAfterError = true; return {action: 'healthy', state: {active: false}} }
            });
            const errRes = await resilient.pulse();
            expect(reconcileRanAfterError).toBe(true);
            expect(errRes.action).toBe('healthy');
            expect(errLog.warnings.some(w => w.includes('boom'))).toBe(true)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('late throwaway root .lock during probe and late bucket .lock/write during final pressure read preserve entire affected set with zero removal calls and matching dry-run preview', async () => {
        const
            root       = makeTempRoot('throwaway-late-locks-'),
            agentsRoot = path.join(root, 'agents'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            twRoot     = path.join(seatRoot, 'throwaway'),
            expOne     = path.join(twRoot, '2026-12-20'),
            expTwo     = path.join(twRoot, '2026-12-21'),
            presOne    = path.join(twRoot, '2027-01-03'),
            presTwo    = path.join(twRoot, '2027-01-04'),
            log        = captureLog();

        try {
            // Case 1: Late root `.lock` created during first probe preserves both expired AND pressure buckets
            // in live mode (0 unlink/rmdir calls) and produces the exact same dry-run preview.
            for (const dir of [expOne, expTwo, presOne, presTwo]) {
                writeSizedFile(path.join(dir, 'data.bin'), 4096)
            }
            ageTree(twRoot);

            for (const dryRun of [true, false]) {
                const rootLock = path.join(twRoot, '.lock');
                if (fs.existsSync(rootLock)) fs.unlinkSync(rootLock);

                let removalCalls = 0, probeCount = 0;
                const result = await sweepHostThrowawayFolders({
                    volumePath    : agentsRoot,
                    seats         : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                    minFreeBytes  : MIN_FREE,
                    dryRun,
                    now           : NOW_MS,
                    measureVolume : async () => ({freeBytes: 40 * GIB, totalBytes: 1800 * GIB}),
                    probeOpenFiles: async () => {
                        probeCount += 1;
                        if (probeCount === 1) {
                            writeSizedFile(rootLock, 0, AGED_MS)
                        }
                        return {ok: true, open: false, reason: null, holders: []}
                    },
                    unlinkFn      : async () => { removalCalls += 1 },
                    rmdirFn       : async () => { removalCalls += 1 },
                    log
                });

                expect(removalCalls).toBe(0);
                expect(result.removed).toEqual([]);
                expect(result.kept.map(k => `${k.label}:${k.reason}`)).toEqual([
                    'vega/private/2026-12-20:lock-file',
                    'vega/private/2026-12-21:lock-file',
                    'vega/private/2027-01-03:lock-file',
                    'vega/private/2027-01-04:lock-file'
                ]);
                expect(probeCount).toBe(1)
            }

            // Case 2: Late bucket `.lock` and late fresh write created during the FINAL pressure measureVolume
            // preserve each affected bucket with zero removal calls in live mode and match in dry-run preview.
            fs.unlinkSync(path.join(twRoot, '.lock'));
            fs.rmSync(expOne, {recursive: true, force: true});
            fs.rmSync(expTwo, {recursive: true, force: true});

            for (const dryRun of [true, false]) {
                const
                    bLockFile  = path.join(presOne, '.lock'),
                    bFreshFile = path.join(presTwo, 'fresh.bin');
                if (fs.existsSync(bLockFile)) fs.unlinkSync(bLockFile);
                if (fs.existsSync(bFreshFile)) fs.unlinkSync(bFreshFile);
                ageTree(twRoot);

                let removalCalls = 0, measureCalls = 0;
                const result = await sweepHostThrowawayFolders({
                    volumePath    : agentsRoot,
                    seats         : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                    minFreeBytes  : MIN_FREE,
                    dryRun,
                    now           : NOW_MS,
                    measureVolume : async () => {
                        measureCalls += 1;
                        if (measureCalls === 2) {
                            writeSizedFile(bLockFile, 0, AGED_MS)
                        } else if (measureCalls === 3) {
                            writeSizedFile(bFreshFile, 1024, NOW_MS - 1000)
                        }
                        return {freeBytes: 40 * GIB, totalBytes: 1800 * GIB}
                    },
                    probeOpenFiles: async () => ({ok: true, open: false, reason: null, holders: []}),
                    unlinkFn      : async () => { removalCalls += 1 },
                    rmdirFn       : async () => { removalCalls += 1 },
                    log
                });

                expect(removalCalls).toBe(0);
                expect(result.removed).toEqual([]);
                expect(result.kept.map(k => `${k.label}:${k.reason}`)).toEqual([
                    'vega/private/2027-01-03:lock-file',
                    'vega/private/2027-01-04:recently-written'
                ])
            }
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('volume device check enforces measured volume across seat, shared, and throwaway roots (same-device vs changed-device vs unknown-device controls)', async () => {
        const
            root       = makeTempRoot('throwaway-device-'),
            agentsRoot = path.join(root, 'agents'),
            sharedRoot = path.join(root, 'shared'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            sharedSeat = path.join(sharedRoot, 'vega'),
            privTw     = path.join(seatRoot, 'throwaway'),
            sharedTw   = path.join(sharedSeat, 'throwaway'),
            privBucket = path.join(privTw, '2026-12-20'),
            shBucket   = path.join(sharedTw, '2026-12-21'),
            log        = captureLog();

        const makeWrappedLstat = overrideDev => async targetPath => {
            const real = await fs.promises.lstat(targetPath);
            const dev  = overrideDev(targetPath, real.dev);
            return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {dev})
        };

        try {
            writeSizedFile(path.join(privBucket, 'a.bin'), 4096);
            writeSizedFile(path.join(shBucket,   'b.bin'), 4096);
            ageTree(privTw);
            ageTree(sharedTw);

            // Control 1: Same device across volume, seat, sharedRoot, throwaway, and buckets -> both accepted
            let calls = 0;
            const sameDev = await sweepHostThrowawayFolders({
                volumePath    : agentsRoot,
                seats         : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                sharedRoot,
                minFreeBytes  : MIN_FREE,
                dryRun        : false,
                now           : NOW_MS,
                measureVolume : async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                probeOpenFiles: async () => ({ok: true, open: false, reason: null, holders: []}),
                lstatFn       : makeWrappedLstat((_p, dev) => dev),
                unlinkFn      : async () => { calls += 1 },
                rmdirFn       : async () => { calls += 1 },
                log
            });
            expect(sameDev.removed.map(r => r.label)).toEqual(['vega/private/2026-12-20', 'vega/shared/2026-12-21']);
            expect(calls).toBe(4);

            // Control 2: Throwaway root (and descendants) report a different device while measured volume is unchanged -> refused
            calls = 0;
            const twCross = await sweepHostThrowawayFolders({
                volumePath    : agentsRoot,
                seats         : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                sharedRoot,
                minFreeBytes  : MIN_FREE,
                dryRun        : false,
                now           : NOW_MS,
                measureVolume : async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                probeOpenFiles: async () => ({ok: true, open: false, reason: null, holders: []}),
                lstatFn       : makeWrappedLstat((p, dev) =>
                    (p === privTw || p.startsWith(privTw + path.sep) || p === sharedRoot || p.startsWith(sharedRoot + path.sep))
                        ? dev + 999
                        : dev
                ),
                unlinkFn      : async () => { calls += 1 },
                rmdirFn       : async () => { calls += 1 },
                log
            });
            expect(calls).toBe(0);
            expect(twCross.removed).toEqual([]);
            expect(twCross.kept.map(k => `${k.label}:${k.reason}`)).toEqual([
                'vega/private/throwaway:mount-crossing',
                'vega/shared/throwaway:mount-crossing'
            ]);

            // Control 3: Seat directory above throwaway reports a different device -> refused
            calls = 0;
            const seatCross = await sweepHostThrowawayFolders({
                volumePath    : agentsRoot,
                seats         : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                minFreeBytes  : MIN_FREE,
                dryRun        : false,
                now           : NOW_MS,
                measureVolume : async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                probeOpenFiles: async () => ({ok: true, open: false, reason: null, holders: []}),
                lstatFn       : makeWrappedLstat((p, dev) =>
                    (p === seatRoot || p.startsWith(seatRoot + path.sep)) ? dev + 777 : dev
                ),
                unlinkFn      : async () => { calls += 1 },
                rmdirFn       : async () => { calls += 1 },
                log
            });
            expect(calls).toBe(0);
            expect(seatCross.removed).toEqual([]);
            expect(seatCross.kept.map(k => `${k.label}:${k.reason}`)).toEqual(['vega/private/throwaway:mount-crossing']);

            // Control 4: Unknown/missing device on measured volume -> refuses all throwaway roots fail-closed
            calls = 0;
            const unknownDev = await sweepHostThrowawayFolders({
                volumePath    : agentsRoot,
                seats         : [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega', rootPath: seatRoot}],
                sharedRoot,
                minFreeBytes  : MIN_FREE,
                dryRun        : false,
                now           : NOW_MS,
                measureVolume : async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB}),
                probeOpenFiles: async () => ({ok: true, open: false, reason: null, holders: []}),
                lstatFn       : makeWrappedLstat((p, dev) => p === agentsRoot ? undefined : dev),
                unlinkFn      : async () => { calls += 1 },
                rmdirFn       : async () => { calls += 1 },
                log
            });
            expect(calls).toBe(0);
            expect(unknownDev.removed).toEqual([]);
            expect(unknownDev.kept.map(k => `${k.label}:${k.reason}`)).toEqual([
                'vega/private/throwaway:unknown-volume-device',
                'vega/shared/throwaway:unknown-volume-device'
            ])
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    });

    test('one-line persisted receipt stays bounded past eight entries, retains late refusal-reason counts, and sanitizes multiline labels', async () => {
        const
            root       = makeTempRoot('throwaway-receipt-'),
            agentsRoot = path.join(root, 'agents'),
            seatRoot   = path.join(agentsRoot, 'neo-opus-vega'),
            twRoot     = path.join(seatRoot, 'throwaway'),
            lockedDir  = path.join(twRoot, '2026-12-20'),
            log        = captureLog();

        let persisted = null;

        try {
            // Create 10 unrecognized names (including one with an embedded newline) plus 1 locked expired bucket (11th entry)
            for (let i = 1; i <= 9; i++) {
                writeSizedFile(path.join(twRoot, `misc-${String(i).padStart(2, '0')}`, 'x.txt'), 128)
            }
            writeSizedFile(path.join(twRoot, 'bad\nline-name', 'x.txt'), 128);
            writeSizedFile(path.join(lockedDir, '.lock'), 0);
            writeSizedFile(path.join(lockedDir, 'data.bin'), 4096);
            ageTree(twRoot);

            const controller = wireFleetHostDiskPressure({
                registry: {
                    getAgentsRoot: () => agentsRoot,
                    listAgents   : () => [{id: 'neo-opus-vega', githubUsername: 'neo-opus-vega'}]
                },
                store    : {load: () => persisted, save: next => { persisted = next }},
                admitWake: async () => ({messageId: 'MESSAGE:none'}),
                now      : () => NOW_MS,
                log,
                sweepThrowaway: args => sweepHostThrowawayFolders({
                    ...args,
                    dryRun       : true,
                    measureVolume: async () => ({freeBytes: 90 * GIB, totalBytes: 1800 * GIB})
                }),
                reconcile: async () => ({action: 'healthy', state: {active: false}})
            });

            const res     = await controller.pulse(),
                  receipt = persisted?.lastThrowawaySweep;

            expect(res.throwaway.kept).toHaveLength(11);
            expect(res.throwaway.keptReasonCounts).toEqual({'lock-file': 1, 'unrecognized-name': 10});
            expect(summarizeKeptReasons(res.throwaway.kept)).toEqual({'lock-file': 1, 'unrecognized-name': 10});

            expect(receipt).toBeTruthy();
            expect(receipt.keptCount).toBe(11);
            expect(receipt.keptReasonCounts).toEqual({'lock-file': 1, 'unrecognized-name': 10});
            expect(receipt.summaryLine).not.toMatch(/[\r\n\u2028\u2029]/);
            expect(receipt.summaryLine).toContain('kept=11 {lock-file=1, unrecognized-name=10}');
            expect(receipt.summaryLine).toContain('+3 more');
            expect(res.throwaway.kept.every(k => !/[\r\n\u2028\u2029]/.test(k.label))).toBe(true)
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    })
});
