import {execFile}                                 from 'node:child_process';
import fs                                         from 'node:fs';
import path                                       from 'node:path';
import {promisify}                                from 'node:util';
import {THROWAWAY_SEGMENT}                        from './deriveAgentRepoPath.mjs';
import {measureVolumeFreeBytes, sharedSeatNameOf} from './hostDiskPressure.mjs';
import {presenceIdentityForAgent}                 from './fleetPresenceStateAdapter.mjs';

const execFileAsync = promisify(execFile);

/**
 * @module ai/services/fleet/hostThrowawayCleanup
 * @summary Host-side automatic reclamation of expiry-dated seat throwaway folders.
 *
 * Scans ONLY explicit `<seatRoot>/throwaway/<YYYY-MM-DD>` (private) and `<sharedRoot>/<shortName>/throwaway/<YYYY-MM-DD>`
 * (shared) directories belonging to registered managed seats:
 *   1. Removes expired ISO-date buckets (`YYYY-MM-DD < todayUtc`) on every interval tick.
 *   2. When host volume free space (`statfs`) falls below `minFreeBytes`, also evicts remaining oldest-date buckets
 *      early and re-measures live `statfs` after each removal, stopping as soon as free space reaches `minFreeBytes`.
 *   3. Fail-closed safety: never touches locked or open files (`lsof -nP -F pcfn +D` + bare `.lock` directory sentinel),
 *      skips buckets with any modification newer than `minQuietMs` (`1 hour` default, reason `recently-written`) so
 *      multi-step writers that close each file between steps stay safe, re-verifies bucket identity, `.lock`, recent-write
 *      freshness, and (under pressure) live `statfs` right before deletion, never follows symlinks (refuses symlinked
 *      ancestors/buckets; unlinks symlinks inside real buckets without touching their targets), refuses mount-point
 *      crossings (`dev` check), and never touches anything outside `throwaway/`.
 *      Producers whose intermediate files wait for hours without writes should keep a bare `.lock` inside the bucket
 *      (or `throwaway/.lock`) until finished.
 *   4. Emits a single structured summary line whenever any bucket was removed, planned (dry-run), or kept with a reason.
 */

const
    DATE_BUCKET_RE         = /^(\d{4})-(\d{2})-(\d{2})$/,
    LOCK_SENTINEL_NAME     = '.lock',
    DEFAULT_LSOF_TIMEOUT   = 5000,
    DEFAULT_MIN_QUIET_MS   = 60 * 60 * 1000,
    MAX_SUMMARY_ITEMS      = 8,
    MAX_LABEL_LENGTH       = 120,
    BYTES_PER_KIB          = 1024,
    BYTES_PER_MIB          = 1024 * 1024,
    BYTES_PER_GIB          = 1024 * 1024 * 1024;

/**
 * @summary Validates a filesystem device identifier returned by `lstat`.
 * @param {*} dev Candidate `stat.dev` value.
 * @returns {Boolean}
 * @private
 */
function isValidDeviceId(dev) {
    return (typeof dev === 'number' && Number.isFinite(dev) && Number.isInteger(dev)) ||
        typeof dev === 'bigint'
}

/**
 * @summary Normalizes a receipt label or token onto a single bounded printable line.
 * @param {*} value Raw string or token.
 * @param {Number} [maxLen=MAX_LABEL_LENGTH] Maximum length after sanitization.
 * @returns {String}
 * @private
 */
function sanitizeSingleLine(value, maxLen = MAX_LABEL_LENGTH) {
    const clean = String(value ?? '')
        .replace(/[\r\n\u2028\u2029]+/g, ' ')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, Math.max(1, maxLen - 3))}...`
}

/**
 * @summary Tallies kept/refused entries by refusal reason across the complete kept list in sorted key order.
 * @param {Array<Object>} [kept=[]] Kept bucket or root records.
 * @returns {Object<String, Number>} Deterministic map of `{[reason]: count}`.
 */
export function summarizeKeptReasons(kept = []) {
    const counts = {};

    for (const item of Array.isArray(kept) ? kept : []) {
        const reason = sanitizeSingleLine(item?.reason || 'unknown', 64) || 'unknown';
        counts[reason] = (counts[reason] ?? 0) + 1
    }

    const sorted = {};
    for (const key of Object.keys(counts).sort()) {
        sorted[key] = counts[key]
    }

    return sorted
}

/**
 * @summary Formats a non-negative byte count into a compact human-readable GiB/MiB/KiB/B token.
 * @param {Number|null} bytes Byte count.
 * @returns {String}
 * @private
 */
function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return 'unknown';
    if (bytes >= BYTES_PER_GIB) return `${(bytes / BYTES_PER_GIB).toFixed(1)}GiB`;
    if (bytes >= BYTES_PER_MIB) return `${(bytes / BYTES_PER_MIB).toFixed(1)}MiB`;
    if (bytes >= BYTES_PER_KIB) return `${(bytes / BYTES_PER_KIB).toFixed(1)}KiB`;
    return `${Math.trunc(bytes)}B`
}

/**
 * @summary Extracts a safe non-negative integer byte count.
 * @param {*} value Candidate numeric value.
 * @returns {Number}
 * @private
 */
function toSafeBytes(value) {
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : 0
}

/**
 * @summary Verifies that `targetPath` lies strictly inside `parentPath` (never equal to or escaping it).
 * @param {String} parentPath Canonical parent directory path.
 * @param {String} targetPath Canonical descendant path.
 * @returns {Boolean}
 * @private
 */
function isStrictlyContained(parentPath, targetPath) {
    const rel = path.relative(parentPath, targetPath);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * @summary Parses a strict calendar-valid ISO date bucket name (`YYYY-MM-DD`).
 * Rejects malformed or impossible calendar dates (e.g. `2027-02-30`, `2026-02-29`, `2027-1-5`).
 * @param {String} name Direct child directory name inside `throwaway/`.
 * @returns {{isoDate: String, expiresAtMs: Number}|null} Expiry descriptor (`expiresAtMs` is UTC midnight after `isoDate`).
 */
export function parseThrowawayExpiryDate(name) {
    if (typeof name !== 'string') return null;

    const match = DATE_BUCKET_RE.exec(name);
    if (!match) return null;

    const
        year  = Number(match[1]),
        month = Number(match[2]),
        day   = Number(match[3]);

    if (month < 1 || month > 12 || day < 1 || day > 31) return null;

    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
        return null
    }

    return {
        isoDate    : name,
        expiresAtMs: Date.UTC(year, month - 1, day + 1)
    }
}

/**
 * @summary Parses `lsof -nP -F pcfn` field output into structured holder records.
 * @param {String} stdout Raw stdout from `lsof`.
 * @returns {Array<{pid: String, command: String, fd: String, path: String}>}
 * @private
 */
function parseLsofHolders(stdout) {
    if (typeof stdout !== 'string' || !stdout.trim()) return [];

    const holders = [];
    let currentPid = '', currentCmd = '', currentFd = '';

    for (const line of stdout.split(/\r?\n/)) {
        if (!line) continue;
        const field = line[0], value = line.slice(1);
        if (field === 'p') {
            currentPid = value;
            currentCmd = '';
            currentFd  = ''
        } else if (field === 'c') {
            currentCmd = value
        } else if (field === 'f') {
            currentFd = value
        } else if (field === 'n') {
            holders.push({pid: currentPid, command: currentCmd, fd: currentFd, path: value})
        }
    }

    return holders
}

/**
 * @summary Fail-closed probe for open file descriptors, process `cwd`, `mmap`, or `flock`/`fcntl` locks under `dirPath`.
 *
 * Uses `lsof -nP -F pcfn +D <dirPath>`, which does not follow symlinks inside `dirPath`.
 * On macOS, `lsof +D` may exit with status `1` EVEN WHEN returning open-file matches in `stdout`; therefore:
 * - Any non-empty `stdout` reports `{ok: true, open: true, reason: 'open-file'}`.
 * - Only `(code === 0 || code === 1) && stdout.trim() === '' && stderr.trim() === ''` proves clean (`open: false`).
 * - Any other failure (`ENOENT`, timeout, `code > 1`, non-empty `stderr`, abort) fails closed (`open: true`).
 *
 * @param {String} dirPath Canonical realpath of the candidate throwaway date bucket.
 * @param {Object} [options]
 * @param {Function} [options.execFileFn=execFileAsync] Injectable subprocess runner.
 * @param {Number} [options.timeoutMs=5000] Subprocess timeout in milliseconds.
 * @param {AbortSignal|null} [options.signal=null] Optional shutdown/abort signal.
 * @returns {Promise<{ok: Boolean, open: Boolean, reason: String|null, holders: Array<Object>, aborted?: Boolean, detail?: String}>}
 */
export async function probeOpenFilesInDir(dirPath, {
    execFileFn = execFileAsync,
    timeoutMs  = DEFAULT_LSOF_TIMEOUT,
    signal     = null
} = {}) {
    if (signal?.aborted) {
        return {ok: false, open: true, aborted: true, reason: 'aborted', holders: []}
    }

    const execOpts = signal
        ? {timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, signal}
        : {timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024};

    let code = 0, stdout = '', stderr = '';

    try {
        const res = await execFileFn('lsof', ['-nP', '-F', 'pcfn', '+D', dirPath], execOpts);
        stdout = String(res?.stdout ?? '');
        stderr = String(res?.stderr ?? '')
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
            return {ok: false, open: true, aborted: true, reason: 'aborted', holders: []}
        }

        code   = error?.code;
        stdout = String(error?.stdout ?? '');
        stderr = String(error?.stderr ?? '');

        if (code !== 1 && code !== 0) {
            return {
                ok     : false,
                open   : true,
                reason : 'open-file-probe-failed',
                detail : stderr.trim() || String(code ?? error?.message ?? 'unknown'),
                holders: []
            }
        }
    }

    const holders = parseLsofHolders(stdout);

    if (holders.length > 0 || stdout.trim().length > 0) {
        return {ok: true, open: true, reason: 'open-file', holders}
    }

    if (stderr.trim().length > 0) {
        return {
            ok     : false,
            open   : true,
            reason : 'open-file-probe-failed',
            detail : stderr.trim(),
            holders: []
        }
    }

    return {ok: true, open: false, reason: null, holders: []}
}

/**
 * @summary Walks a candidate bucket without following symlinks to verify identity, same-device containment,
 * absence of bare `.lock` directory-lock sentinels, and hardlink-deduped allocated bytes.
 * @param {String} bucketPath Absolute path to the `<YYYY-MM-DD>` directory.
 * @param {Object} options
 * @param {Number} options.expectedDev Expected `lstat.dev` from discovery.
 * @param {Number} options.expectedIno Expected `lstat.ino` from discovery.
 * @param {Function} [options.readdirFn=fs.promises.readdir]
 * @param {Function} [options.lstatFn=fs.promises.lstat]
 * @param {AbortSignal|null} [options.signal=null]
 * @returns {Promise<{safe: Boolean, reason: String|null, bytes: Number, maxMtimeMs: Number}>}
 * @private
 */
async function inspectBucketSubtree(bucketPath, {
    expectedDev,
    expectedIno,
    readdirFn = fs.promises.readdir,
    lstatFn   = fs.promises.lstat,
    signal    = null
}) {
    if (signal?.aborted) return {safe: false, reason: 'aborted', bytes: 0, maxMtimeMs: 0};

    if (!isValidDeviceId(expectedDev)) {
        return {safe: false, reason: 'unknown-volume-device', bytes: 0, maxMtimeMs: 0}
    }

    let rootStat;
    try {
        rootStat = await lstatFn(bucketPath)
    } catch {
        return {safe: false, reason: 'missing-or-unreadable', bytes: 0, maxMtimeMs: 0}
    }

    if (rootStat.isSymbolicLink?.() || !rootStat.isDirectory?.()) {
        return {safe: false, reason: 'symlink-bucket', bytes: 0, maxMtimeMs: 0}
    }

    if (!isValidDeviceId(rootStat.dev)) {
        return {safe: false, reason: 'unknown-volume-device', bytes: 0, maxMtimeMs: 0}
    }

    if (rootStat.dev !== expectedDev) {
        return {safe: false, reason: 'mount-crossing', bytes: 0, maxMtimeMs: 0}
    }

    if (rootStat.ino !== expectedIno) {
        return {safe: false, reason: 'identity-changed', bytes: 0, maxMtimeMs: 0}
    }

    const seenInodes = new Set();
    let bytes = 0, maxMtimeMs = Number.isFinite(rootStat.mtimeMs) ? rootStat.mtimeMs : 0;

    async function walk(dirPath) {
        if (signal?.aborted) return 'aborted';

        let entries;
        try {
            entries = await readdirFn(dirPath, {withFileTypes: true})
        } catch {
            return 'unreadable-subtree'
        }

        for (const entry of entries) {
            if (signal?.aborted) return 'aborted';
            if (entry.name === LOCK_SENTINEL_NAME) return 'lock-file';

            const childPath = path.join(dirPath, entry.name);
            let stat;
            try {
                stat = await lstatFn(childPath)
            } catch {
                return 'unreadable-subtree'
            }

            const mtime = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0;
            if (mtime > maxMtimeMs) maxMtimeMs = mtime;

            // Never follow symlinks during inspection; the link entry itself is unlinked without touching its target.
            if (stat.isSymbolicLink?.()) continue;

            if (stat.isDirectory?.()) {
                if (!isValidDeviceId(stat.dev)) return 'unknown-volume-device';
                if (stat.dev !== expectedDev) return 'mount-crossing';
                const problem = await walk(childPath);
                if (problem) return problem
            } else {
                const inodeKey = Number.isFinite(stat.dev) && Number.isFinite(stat.ino) && stat.ino > 0
                    ? `${stat.dev}:${stat.ino}` : null;
                if (!inodeKey || !seenInodes.has(inodeKey)) {
                    if (inodeKey) seenInodes.add(inodeKey);
                    const allocated = Number.isFinite(stat.blocks) && stat.blocks > 0
                        ? stat.blocks * 512
                        : toSafeBytes(stat.size);
                    bytes += toSafeBytes(allocated)
                }
            }
        }

        return null
    }

    const problem = await walk(bucketPath);
    if (problem) {
        return {safe: false, reason: problem, bytes, maxMtimeMs}
    }

    return {safe: true, reason: null, bytes, maxMtimeMs}
}

/**
 * @summary Re-verifies that the seat base and `throwaway/` parent remain real directories on the measured volume
 * without a root-level `.lock` sentinel.
 * @param {Object} candidate Candidate descriptor carrying `seatBasePath`, `seatBaseIno`, `throwawayPath`, `throwawayIno`, and `dev`.
 * @param {Object} options
 * @param {Function} [options.readdirFn=fs.promises.readdir]
 * @param {Function} [options.lstatFn=fs.promises.lstat]
 * @param {AbortSignal|null} [options.signal=null]
 * @returns {Promise<{safe: Boolean, reason: String|null}>}
 * @private
 */
async function verifyThrowawayRootSafe(candidate, {
    readdirFn = fs.promises.readdir,
    lstatFn   = fs.promises.lstat,
    signal    = null
}) {
    if (signal?.aborted) return {safe: false, reason: 'aborted'};
    if (!isValidDeviceId(candidate.dev)) return {safe: false, reason: 'unknown-volume-device'};

    if (candidate.seatBasePath) {
        let baseStat;
        try {
            baseStat = await lstatFn(candidate.seatBasePath)
        } catch {
            return {safe: false, reason: 'unreadable-throwaway'}
        }
        if (baseStat.isSymbolicLink?.() || !baseStat.isDirectory?.()) return {safe: false, reason: 'symlink-ancestor'};
        if (!isValidDeviceId(baseStat.dev)) return {safe: false, reason: 'unknown-volume-device'};
        if (baseStat.dev !== candidate.dev) return {safe: false, reason: 'mount-crossing'};
        if (candidate.seatBaseIno !== undefined && baseStat.ino !== candidate.seatBaseIno) {
            return {safe: false, reason: 'identity-changed'}
        }
    }

    let twStat;
    try {
        twStat = await lstatFn(candidate.throwawayPath)
    } catch {
        return {safe: false, reason: 'unreadable-throwaway'}
    }
    if (twStat.isSymbolicLink?.() || !twStat.isDirectory?.()) return {safe: false, reason: 'symlink-ancestor'};
    if (!isValidDeviceId(twStat.dev)) return {safe: false, reason: 'unknown-volume-device'};
    if (twStat.dev !== candidate.dev) return {safe: false, reason: 'mount-crossing'};
    if (candidate.throwawayIno !== undefined && twStat.ino !== candidate.throwawayIno) {
        return {safe: false, reason: 'identity-changed'}
    }

    let entries;
    try {
        entries = await readdirFn(candidate.throwawayPath, {withFileTypes: true})
    } catch {
        return {safe: false, reason: 'unreadable-throwaway'}
    }

    if (entries.some(entry => entry.name === LOCK_SENTINEL_NAME)) {
        return {safe: false, reason: 'lock-file'}
    }

    return {safe: true, reason: null}
}

/**
 * @summary Removes a verified throwaway bucket bottom-up without ever following symlinks, honoring late `.lock`
 * sentinels, or crossing mount points. Regular files and symlink entries inside the bucket are unlinked directly
 * (symlink targets outside the bucket are never opened or touched); directories are device-checked and removed via `rmdir`.
 * @param {String} bucketPath Absolute path to the `<YYYY-MM-DD>` directory.
 * @param {Object} options
 * @param {Number} options.expectedDev Expected `lstat.dev` matching the measured volume.
 * @param {Number} options.expectedIno Expected `lstat.ino`.
 * @param {String|null} [options.throwawayPath=null] Optional parent `throwaway/` root to recheck for late `.lock`.
 * @param {Number|null} [options.expectedThrowawayIno=null] Optional expected `lstat.ino` of `throwawayPath`.
 * @param {Function} [options.readdirFn=fs.promises.readdir]
 * @param {Function} [options.lstatFn=fs.promises.lstat]
 * @param {Function} [options.unlinkFn=fs.promises.unlink]
 * @param {Function} [options.rmdirFn=fs.promises.rmdir]
 * @param {AbortSignal|null} [options.signal=null]
 * @returns {Promise<void>}
 */
export async function safeRemoveSubtree(bucketPath, {
    expectedDev,
    expectedIno,
    throwawayPath        = null,
    expectedThrowawayIno = null,
    readdirFn            = fs.promises.readdir,
    lstatFn              = fs.promises.lstat,
    unlinkFn             = fs.promises.unlink,
    rmdirFn              = fs.promises.rmdir,
    signal               = null
}) {
    if (signal?.aborted) throw new Error('aborted');
    if (!isValidDeviceId(expectedDev)) throw new Error('unknown-volume-device');

    if (throwawayPath) {
        const rootCheck = await verifyThrowawayRootSafe({
            throwawayPath,
            throwawayIno: expectedThrowawayIno ?? undefined,
            dev         : expectedDev
        }, {readdirFn, lstatFn, signal});
        if (!rootCheck.safe) throw new Error(rootCheck.reason || 'unreadable-throwaway')
    }

    const rootStat = await lstatFn(bucketPath);
    if (rootStat.isSymbolicLink?.() || !rootStat.isDirectory?.()) {
        throw new Error('symlink-bucket')
    }
    if (!isValidDeviceId(rootStat.dev)) {
        throw new Error('unknown-volume-device')
    }
    if (rootStat.dev !== expectedDev) {
        throw new Error('mount-crossing')
    }
    if (rootStat.ino !== expectedIno) {
        throw new Error('identity-changed')
    }

    async function removeDir(dirPath) {
        if (signal?.aborted) throw new Error('aborted');

        const entries = await readdirFn(dirPath, {withFileTypes: true});
        if (entries.some(entry => entry.name === LOCK_SENTINEL_NAME)) {
            throw new Error('lock-file')
        }

        for (const entry of entries) {
            if (signal?.aborted) throw new Error('aborted');

            const childPath = path.join(dirPath, entry.name);
            const stat = await lstatFn(childPath);

            if (stat.isSymbolicLink?.()) {
                // Unlink the symlink entry itself; never descend into or modify its target.
                await unlinkFn(childPath);
                continue
            }

            if (stat.isDirectory?.()) {
                if (!isValidDeviceId(stat.dev)) throw new Error('unknown-volume-device');
                if (stat.dev !== expectedDev) throw new Error('mount-crossing');
                await removeDir(childPath)
            } else {
                await unlinkFn(childPath)
            }
        }

        await rmdirFn(dirPath)
    }

    await removeDir(bucketPath)
}

/**
 * @summary Formats a compact bounded item list for the single-line sweep summary.
 * @param {Array<String>} items Formatted item tokens.
 * @returns {String}
 * @private
 */
function formatItemList(items) {
    if (items.length === 0) return 'none';
    if (items.length <= MAX_SUMMARY_ITEMS) return items.join(', ');
    return `${items.slice(0, MAX_SUMMARY_ITEMS).join(', ')}, +${items.length - MAX_SUMMARY_ITEMS} more`
}

/**
 * @summary Formats one concise bounded single-line summary describing what went, how much came back,
 * every refusal-reason count across all kept entries, and a bounded sample of kept labels.
 * @param {Object} report Sweep outcome record.
 * @returns {String}
 */
export function formatThrowawaySummaryLine(report) {
    const
        mode          = report.mode === 'live' ? 'live' : 'dry-run',
        removedTokens = (report.removed ?? []).map(item => `${sanitizeSingleLine(item.label)}(${sanitizeSingleLine(item.phase, 32)})`),
        keptList      = report.kept ?? [],
        keptTokens    = keptList.map(item => `${sanitizeSingleLine(item.label)}:${sanitizeSingleLine(item.reason, 64)}`),
        reasonCounts  = report.keptReasonCounts && Object.keys(report.keptReasonCounts).length > 0
            ? report.keptReasonCounts
            : summarizeKeptReasons(keptList),
        reasonPairs   = Object.entries(reasonCounts).map(([reason, count]) => `${sanitizeSingleLine(reason, 64)}=${count}`),
        keptSegment   = keptTokens.length > 0
            ? `kept=${keptTokens.length} {${reasonPairs.join(', ')}} [${formatItemList(keptTokens)}]`
            : 'kept=0 [none]';

    if (mode === 'dry-run') {
        const freeToken = Number.isFinite(report.freeBeforeBytes) ? formatBytes(report.freeBeforeBytes) : 'unknown';
        return `[fleet:host-throwaway] mode=dry-run free=${freeToken} would-remove=${removedTokens.length} [${formatItemList(removedTokens)}] est-reclaim=${formatBytes(report.estimatedRemovedBytes)} ${keptSegment}`
    }

    const
        beforeToken = formatBytes(report.freeBeforeBytes),
        afterToken  = formatBytes(report.freeAfterBytes),
        deltaBytes  = Number.isFinite(report.freeBeforeBytes) && Number.isFinite(report.freeAfterBytes)
            ? report.freeAfterBytes - report.freeBeforeBytes
            : null,
        deltaToken  = deltaBytes === null
            ? 'unknown'
            : `${deltaBytes >= 0 ? '+' : '-'}${formatBytes(Math.abs(deltaBytes))}`;

    return `[fleet:host-throwaway] mode=live free=${beforeToken}->${afterToken} (${deltaToken}, est-removed=${formatBytes(report.estimatedRemovedBytes)}) removed=${removedTokens.length} [${formatItemList(removedTokens)}] ${keptSegment}`
}

/**
 * @summary Discovers valid `<seatBase>/throwaway` roots across both private seat roots and the optional shared root,
 * enforcing measured-volume device membership at `volumePath`, `sharedRoot`, seat base, and `throwaway/` while
 * rejecting symlinks at every ancestor and deduplicating by canonical `realpath`.
 * @param {Object} options
 * @returns {Promise<{roots: Array<Object>, kept: Array<Object>, volumeDev: Number|BigInt|null}>}
 * @private
 */
async function discoverThrowawayRoots({
    volumePath,
    seats,
    sharedRoot,
    readdirFn,
    lstatFn,
    realpathFn,
    signal
}) {
    const
        roots          = [],
        kept           = [],
        seenRealRoots  = new Set(),
        normalized     = [],
        sharedDirByKey = new Map();

    for (const seat of Array.isArray(seats) ? seats : []) {
        if (!seat || typeof seat !== 'object') continue;
        const
            id       = typeof seat.id === 'string' ? seat.id.trim() : '',
            identity = (typeof seat.identity === 'string' && seat.identity.trim()
                ? seat.identity.trim()
                : presenceIdentityForAgent(seat).trim()).toLowerCase(),
            rootPath = typeof seat.rootPath === 'string' && seat.rootPath.trim()
                ? seat.rootPath.trim()
                : (id && volumePath ? path.join(volumePath, id) : '');

        if (!/^@[a-z0-9._-]{1,100}$/.test(identity) || !rootPath) continue;

        normalized.push({
            id,
            identity,
            rootPath,
            shortName: sanitizeSingleLine(sharedSeatNameOf({id, identity}) || id || identity.replace(/^@/, ''), 64)
        })
    }

    let volumeReal = null, volumeDev = null;
    if (typeof volumePath === 'string' && volumePath.trim()) {
        try {
            const vStat = await lstatFn(volumePath);
            if (vStat.isDirectory?.() && !vStat.isSymbolicLink?.()) {
                volumeReal = await realpathFn(volumePath);
                if (isValidDeviceId(vStat.dev)) {
                    volumeDev = vStat.dev
                }
            }
        } catch {
            volumeReal = null;
            volumeDev  = null
        }
    }

    // Resolve real directory entries directly under sharedRoot once (case-insensitive match on shortName).
    let sharedRootReal = null, sharedRootDev = null, sharedRootCrossDevice = false;
    if (!signal?.aborted && typeof sharedRoot === 'string' && sharedRoot.trim()) {
        try {
            const srStat = await lstatFn(sharedRoot);
            if (srStat.isDirectory?.() && !srStat.isSymbolicLink?.()) {
                sharedRootReal = await realpathFn(sharedRoot);
                if (isValidDeviceId(srStat.dev)) {
                    sharedRootDev         = srStat.dev;
                    sharedRootCrossDevice = isValidDeviceId(volumeDev) && srStat.dev !== volumeDev
                }
                const entries = await readdirFn(sharedRoot, {withFileTypes: true});
                for (const entry of entries) {
                    if (entry.name.startsWith('.')) continue;
                    const key = entry.name.toLowerCase();
                    if (!sharedDirByKey.has(key)) {
                        sharedDirByKey.set(key, path.join(sharedRoot, entry.name))
                    }
                }
            }
        } catch {
            // Missing or unreadable sharedRoot degrades silently (e.g. non-macOS hosts).
        }
    }

    async function inspectSeatThrowaway(seat, scope, seatBasePath, containerReal) {
        if (signal?.aborted) return;

        let baseStat;
        try {
            baseStat = await lstatFn(seatBasePath)
        } catch {
            return
        }

        if (baseStat.isSymbolicLink?.()) {
            kept.push({label: sanitizeSingleLine(`${seat.shortName}/${scope}`), path: seatBasePath, phase: 'discovery', reason: 'symlink-ancestor', bytes: 0});
            return
        }

        if (!baseStat.isDirectory?.()) return;

        let baseReal;
        try {
            baseReal = await realpathFn(seatBasePath)
        } catch {
            return
        }

        if (containerReal && !isStrictlyContained(containerReal, baseReal)) {
            kept.push({label: sanitizeSingleLine(`${seat.shortName}/${scope}`), path: seatBasePath, phase: 'discovery', reason: 'symlink-escape', bytes: 0});
            return
        }

        const throwawayPath = path.join(seatBasePath, THROWAWAY_SEGMENT);
        let twStat;
        try {
            twStat = await lstatFn(throwawayPath)
        } catch {
            return
        }

        const twLabel = sanitizeSingleLine(`${seat.shortName}/${scope}/${THROWAWAY_SEGMENT}`);

        if (twStat.isSymbolicLink?.()) {
            kept.push({label: twLabel, path: throwawayPath, phase: 'discovery', reason: 'symlink-ancestor', bytes: 0});
            return
        }

        if (!twStat.isDirectory?.()) return;

        let twReal;
        try {
            twReal = await realpathFn(throwawayPath)
        } catch {
            return
        }

        if (!isStrictlyContained(baseReal, twReal)) {
            kept.push({label: twLabel, path: throwawayPath, phase: 'discovery', reason: 'symlink-escape', bytes: 0});
            return
        }

        if (!isValidDeviceId(volumeDev) || !isValidDeviceId(baseStat.dev) || !isValidDeviceId(twStat.dev) ||
            (scope === 'shared' && !isValidDeviceId(sharedRootDev))) {
            kept.push({label: twLabel, path: throwawayPath, phase: 'discovery', reason: 'unknown-volume-device', bytes: 0});
            return
        }

        if ((scope === 'shared' && sharedRootCrossDevice) || baseStat.dev !== volumeDev || twStat.dev !== volumeDev) {
            kept.push({label: twLabel, path: throwawayPath, phase: 'discovery', reason: 'mount-crossing', bytes: 0});
            return
        }

        if (seenRealRoots.has(twReal)) return;
        seenRealRoots.add(twReal);

        roots.push({
            seat,
            scope,
            seatBasePath,
            seatBaseIno  : baseStat.ino,
            throwawayPath,
            throwawayReal: twReal,
            throwawayIno : twStat.ino,
            dev          : volumeDev
        })
    }

    for (const seat of normalized) {
        if (signal?.aborted) break;
        await inspectSeatThrowaway(seat, 'private', seat.rootPath, volumeReal);
        if (sharedRootReal && seat.shortName && sharedDirByKey.has(seat.shortName)) {
            await inspectSeatThrowaway(seat, 'shared', sharedDirByKey.get(seat.shortName), sharedRootReal)
        }
    }

    return {roots, kept, volumeDev}
}

/**
 * @summary Sweeps expired and (under host disk pressure) oldest early-eviction throwaway folders across managed seats.
 *
 * Pure/injectable seam: accepts resolved config values directly and reads no `AiConfig`.
 *
 * @param {Object} options
 * @param {String} options.volumePath Host volume root (`agentsRoot`).
 * @param {Array<{id: String, identity?: String, githubUsername?: String, rootPath?: String}>} [options.seats=[]] Managed seats.
 * @param {String} [options.sharedRoot=''] Optional shared root directory (e.g. `/Users/Shared`).
 * @param {Number} options.minFreeBytes Free-space threshold in bytes for early pressure eviction and stopping.
 * @param {Boolean} [options.dryRun=true] Report-only mode; deletes nothing when `true`.
 * @param {Number} [options.minQuietMs=3600000] Minimum quiet milliseconds since the newest mtime anywhere inside a bucket (`recently-written` guard).
 * @param {Number} [options.now=Date.now()] Current epoch milliseconds.
 * @param {AbortSignal|null} [options.signal=null] Optional shutdown/abort signal.
 * @param {Function} [options.measureVolume=measureVolumeFreeBytes] Injectable `statfs` reader.
 * @param {Function} [options.probeOpenFiles=probeOpenFilesInDir] Injectable fail-closed open-file probe.
 * @param {Function} [options.readdirFn=fs.promises.readdir]
 * @param {Function} [options.lstatFn=fs.promises.lstat]
 * @param {Function} [options.realpathFn=fs.promises.realpath]
 * @param {Function} [options.unlinkFn=fs.promises.unlink]
 * @param {Function} [options.rmdirFn=fs.promises.rmdir]
 * @param {Object} [options.log=console]
 * @returns {Promise<Object>} Structured sweep report including single-line `summaryLine`.
 */
export async function sweepHostThrowawayFolders({
    volumePath,
    seats          = [],
    sharedRoot     = '',
    minFreeBytes,
    dryRun         = true,
    minQuietMs     = DEFAULT_MIN_QUIET_MS,
    now            = Date.now(),
    signal         = null,
    measureVolume  = measureVolumeFreeBytes,
    probeOpenFiles = probeOpenFilesInDir,
    readdirFn      = fs.promises.readdir,
    lstatFn        = fs.promises.lstat,
    realpathFn     = fs.promises.realpath,
    unlinkFn       = fs.promises.unlink,
    rmdirFn        = fs.promises.rmdir,
    log            = console
}) {
    const
        isoNow   = new Date(now).toISOString(),
        todayUtc = isoNow.slice(0, 10),
        mode     = dryRun ? 'dry-run' : 'live',
        removed  = [],
        kept     = [];

    if (signal?.aborted) {
        return {
            mode,
            at                   : isoNow,
            aborted              : true,
            freeBeforeBytes      : null,
            freeAfterBytes       : null,
            reclaimedBytes       : 0,
            estimatedRemovedBytes: 0,
            removed,
            kept,
            keptReasonCounts     : {},
            summaryLine          : null
        }
    }

    const
        discovered = await discoverThrowawayRoots({
            volumePath,
            seats,
            sharedRoot,
            readdirFn,
            lstatFn,
            realpathFn,
            signal
        }),
        expiredCandidates  = [],
        pressureCandidates = [];

    kept.push(...discovered.kept);

    for (const root of discovered.roots) {
        if (signal?.aborted) break;

        let entries;
        try {
            entries = await readdirFn(root.throwawayPath, {withFileTypes: true})
        } catch {
            kept.push({
                label : `${root.seat.shortName}/${root.scope}/${THROWAWAY_SEGMENT}`,
                path  : root.throwawayPath,
                phase : 'discovery',
                reason: 'unreadable-throwaway',
                bytes : 0
            });
            continue
        }

        // A bare `.lock` directly inside `throwaway/` pauses reclamation for that entire throwaway root.
        if (entries.some(entry => entry.name === LOCK_SENTINEL_NAME)) {
            kept.push({
                label : `${root.seat.shortName}/${root.scope}/${THROWAWAY_SEGMENT}`,
                path  : root.throwawayPath,
                phase : 'discovery',
                reason: 'lock-file',
                bytes : 0
            });
            continue
        }

        for (const entry of entries) {
            if (signal?.aborted) break;

            const
                childPath = path.join(root.throwawayPath, entry.name),
                label     = sanitizeSingleLine(`${root.seat.shortName}/${root.scope}/${entry.name}`);

            let stat;
            try {
                stat = await lstatFn(childPath)
            } catch {
                continue
            }

            if (stat.isSymbolicLink?.()) {
                kept.push({label, path: childPath, phase: 'discovery', reason: 'symlink-bucket', bytes: 0});
                continue
            }

            if (entry.name.startsWith('.')) {
                // Ignore hidden OS metadata (e.g. `.DS_Store`); never delete it.
                continue
            }

            if (!stat.isDirectory?.()) {
                kept.push({label, path: childPath, phase: 'discovery', reason: 'unrecognized-name', bytes: toSafeBytes(stat.size)});
                continue
            }

            const parsed = parseThrowawayExpiryDate(entry.name);
            if (!parsed) {
                kept.push({label, path: childPath, phase: 'discovery', reason: 'unrecognized-name', bytes: 0});
                continue
            }

            if (!isValidDeviceId(stat.dev)) {
                kept.push({label, path: childPath, phase: 'discovery', reason: 'unknown-volume-device', bytes: 0});
                continue
            }

            if (stat.dev !== root.dev) {
                kept.push({label, path: childPath, phase: 'discovery', reason: 'mount-crossing', bytes: 0});
                continue
            }

            let bucketReal;
            try {
                bucketReal = await realpathFn(childPath)
            } catch {
                kept.push({label, path: childPath, phase: 'discovery', reason: 'unreadable-bucket', bytes: 0});
                continue
            }

            if (!isStrictlyContained(root.throwawayReal, bucketReal)) {
                kept.push({label, path: childPath, phase: 'discovery', reason: 'symlink-escape', bytes: 0});
                continue
            }

            const candidate = {
                label,
                seat         : root.seat.identity,
                scope        : root.scope,
                seatBasePath : root.seatBasePath,
                seatBaseIno  : root.seatBaseIno,
                throwawayPath: root.throwawayPath,
                throwawayIno : root.throwawayIno,
                bucketPath   : childPath,
                realPath     : bucketReal,
                isoDate      : parsed.isoDate,
                expiresAtMs  : parsed.expiresAtMs,
                dev          : stat.dev,
                ino          : stat.ino,
                mtimeMs      : Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0
            };

            if (parsed.isoDate < todayUtc) {
                expiredCandidates.push(candidate)
            } else {
                pressureCandidates.push(candidate)
            }
        }
    }

    const byOldestFirst = (a, b) =>
        a.isoDate.localeCompare(b.isoDate) ||
        a.mtimeMs - b.mtimeMs ||
        a.realPath.localeCompare(b.realPath);

    expiredCandidates.sort(byOldestFirst);
    pressureCandidates.sort(byOldestFirst);

    // Fast path: zero candidates and nothing skipped — skip statfs/lsof completely on healthy empty hosts.
    if (expiredCandidates.length === 0 && pressureCandidates.length === 0 && kept.length === 0) {
        return {
            mode,
            at                   : isoNow,
            aborted              : Boolean(signal?.aborted),
            freeBeforeBytes      : null,
            freeAfterBytes       : null,
            reclaimedBytes       : 0,
            estimatedRemovedBytes: 0,
            removed,
            kept,
            keptReasonCounts     : {},
            summaryLine          : null
        }
    }

    const initialVolume = signal?.aborted ? null : await measureVolume(volumePath, {log});
    let
        currentVolume         = initialVolume,
        estimatedRemovedBytes = 0;

    const
        safeMinQuietMs = Number.isFinite(minQuietMs) && minQuietMs > 0 ? minQuietMs : 0,
        isRecentlyWritten = maxMtimeMs => safeMinQuietMs > 0 && (now - maxMtimeMs) < safeMinQuietMs;

    async function processBucket(candidate, phase) {
        if (signal?.aborted) return {removed: false, stopPressure: false};

        // Re-verify parent throwaway root before probing so a pause created while processing an earlier
        // bucket immediately preserves the rest of that root's set without probing or unlinking.
        const rootBefore = await verifyThrowawayRootSafe(candidate, {readdirFn, lstatFn, signal});
        if (signal?.aborted) return {removed: false, stopPressure: true};
        if (!rootBefore.safe) {
            if (rootBefore.reason !== 'aborted') {
                kept.push({
                    label : candidate.label,
                    path  : candidate.bucketPath,
                    phase,
                    reason: rootBefore.reason,
                    bytes : 0
                })
            }
            return {removed: false, stopPressure: false}
        }

        const inspection = await inspectBucketSubtree(candidate.bucketPath, {
            expectedDev: candidate.dev,
            expectedIno: candidate.ino,
            readdirFn,
            lstatFn,
            signal
        });

        if (!inspection.safe) {
            if (inspection.reason !== 'aborted') {
                kept.push({
                    label : candidate.label,
                    path  : candidate.bucketPath,
                    phase,
                    reason: inspection.reason,
                    bytes : inspection.bytes
                })
            }
            return {removed: false, stopPressure: false}
        }

        if (isRecentlyWritten(inspection.maxMtimeMs)) {
            kept.push({
                label : candidate.label,
                path  : candidate.bucketPath,
                phase,
                reason: 'recently-written',
                bytes : inspection.bytes
            });
            return {removed: false, stopPressure: false}
        }

        const openProbe = await probeOpenFiles(candidate.realPath, {signal});
        if (signal?.aborted || !openProbe || openProbe.aborted) {
            return {removed: false, stopPressure: true}
        }

        if (!openProbe.ok || openProbe.open) {
            kept.push({
                label : candidate.label,
                path  : candidate.bucketPath,
                phase,
                reason: openProbe.reason || 'open-file',
                bytes : inspection.bytes
            });
            return {removed: false, stopPressure: false}
        }

        // In pressure phase, perform the final live volume check BEFORE the last-responsible-moment lock/quiet
        // recheck so neither live removal nor dry-run preview can race a late lock or write arriving during statfs.
        if (phase === 'pressure') {
            currentVolume = await measureVolume(volumePath, {log});
            const effectiveFree = dryRun
                ? (currentVolume ? currentVolume.freeBytes + estimatedRemovedBytes : null)
                : currentVolume?.freeBytes;
            if (signal?.aborted || !currentVolume || effectiveFree >= minFreeBytes) {
                return {removed: false, stopPressure: true}
            }
        }

        // Last-responsible-moment recheck after every async check (open-file probe and final pressure read):
        // verify parent throwaway pause/identity, bucket identity, bucket `.lock`, mount stability, and quiet window.
        const rootAfter = await verifyThrowawayRootSafe(candidate, {readdirFn, lstatFn, signal});
        if (signal?.aborted) return {removed: false, stopPressure: true};
        if (!rootAfter.safe) {
            if (rootAfter.reason !== 'aborted') {
                kept.push({
                    label : candidate.label,
                    path  : candidate.bucketPath,
                    phase,
                    reason: rootAfter.reason,
                    bytes : inspection.bytes
                })
            }
            return {removed: false, stopPressure: false}
        }

        const finalInspection = await inspectBucketSubtree(candidate.bucketPath, {
            expectedDev: candidate.dev,
            expectedIno: candidate.ino,
            readdirFn,
            lstatFn,
            signal
        });

        if (signal?.aborted) return {removed: false, stopPressure: true};

        if (!finalInspection.safe) {
            if (finalInspection.reason !== 'aborted') {
                kept.push({
                    label : candidate.label,
                    path  : candidate.bucketPath,
                    phase,
                    reason: finalInspection.reason,
                    bytes : finalInspection.bytes
                })
            }
            return {removed: false, stopPressure: false}
        }

        if (isRecentlyWritten(finalInspection.maxMtimeMs) || finalInspection.maxMtimeMs > inspection.maxMtimeMs) {
            kept.push({
                label : candidate.label,
                path  : candidate.bucketPath,
                phase,
                reason: 'recently-written',
                bytes : finalInspection.bytes
            });
            return {removed: false, stopPressure: false}
        }

        if (dryRun) {
            estimatedRemovedBytes += finalInspection.bytes;
            removed.push({
                label : candidate.label,
                path  : candidate.bucketPath,
                phase,
                bytes : finalInspection.bytes,
                dryRun: true
            });
            return {removed: true, stopPressure: false}
        }

        if (signal?.aborted) return {removed: false, stopPressure: true};

        try {
            await safeRemoveSubtree(candidate.bucketPath, {
                expectedDev         : candidate.dev,
                expectedIno         : candidate.ino,
                throwawayPath       : candidate.throwawayPath,
                expectedThrowawayIno: candidate.throwawayIno,
                readdirFn,
                lstatFn,
                unlinkFn,
                rmdirFn,
                signal
            });
            estimatedRemovedBytes += finalInspection.bytes;
            removed.push({
                label : candidate.label,
                path  : candidate.bucketPath,
                phase,
                bytes : finalInspection.bytes,
                dryRun: false
            });
            return {removed: true, stopPressure: false}
        } catch (error) {
            if (signal?.aborted || error?.message === 'aborted') return {removed: false, stopPressure: true};
            const
                knownReasons = new Set(['lock-file', 'mount-crossing', 'unknown-volume-device', 'identity-changed', 'symlink-bucket', 'symlink-ancestor', 'unreadable-throwaway']),
                reason       = knownReasons.has(error?.message)
                    ? error.message
                    : (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY'
                        ? 'locked-or-permission'
                        : 'remove-failed');
            kept.push({
                label : candidate.label,
                path  : candidate.bucketPath,
                phase,
                reason,
                bytes : finalInspection.bytes
            });
            return {removed: false, stopPressure: false}
        }
    }

    // Phase 1: Always reclaim expired buckets (YYYY-MM-DD < todayUtc).
    let removedInPhase1 = false;
    for (const candidate of expiredCandidates) {
        if (signal?.aborted) break;
        const outcome = await processBucket(candidate, 'expired');
        if (outcome.removed) removedInPhase1 = true
    }

    // Re-measure live statfs after Phase 1 before deciding whether early pressure eviction is needed.
    if (!signal?.aborted && !dryRun && removedInPhase1) {
        currentVolume = await measureVolume(volumePath, {log})
    }

    // Phase 2: Early eviction when free space is below minFreeBytes — oldest date first, stop once free >= minFreeBytes.
    if (!signal?.aborted && currentVolume && Number.isFinite(minFreeBytes) && pressureCandidates.length > 0) {
        for (const candidate of pressureCandidates) {
            if (signal?.aborted) break;

            const effectiveFree = dryRun
                ? currentVolume.freeBytes + estimatedRemovedBytes
                : currentVolume.freeBytes;

            if (effectiveFree >= minFreeBytes) break;

            const outcome = await processBucket(candidate, 'pressure');
            if (outcome.stopPressure) break;
            if (outcome.removed && !dryRun) {
                currentVolume = await measureVolume(volumePath, {log});
                // Fail closed if statfs becomes unreadable mid-pressure-sweep rather than deleting blind.
                if (!currentVolume) break
            }
        }
    }

    const
        freeBeforeBytes = initialVolume?.freeBytes ?? null,
        freeAfterBytes  = dryRun ? freeBeforeBytes : (currentVolume?.freeBytes ?? null),
        reclaimedBytes  = dryRun
            ? estimatedRemovedBytes
            : (freeBeforeBytes !== null && freeAfterBytes !== null
                ? Math.max(0, freeAfterBytes - freeBeforeBytes)
                : 0),
        hasActivity     = removed.length > 0 || kept.length > 0,
        keptReasonCounts = summarizeKeptReasons(kept),
        report          = {
            mode,
            at                   : isoNow,
            aborted              : Boolean(signal?.aborted),
            freeBeforeBytes,
            freeAfterBytes,
            reclaimedBytes,
            estimatedRemovedBytes,
            removed,
            kept,
            keptReasonCounts,
            summaryLine          : null
        };

    if (hasActivity) {
        report.summaryLine = formatThrowawaySummaryLine(report);
        const emit = typeof log?.info === 'function'
            ? log.info.bind(log)
            : typeof log?.log === 'function'
                ? log.log.bind(log)
                : null;
        emit?.(report.summaryLine)
    }

    return report
}

export default sweepHostThrowawayFolders;
