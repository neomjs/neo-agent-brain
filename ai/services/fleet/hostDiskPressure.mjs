import {execFile}                          from 'node:child_process';
import fs                                  from 'node:fs';
import path                                from 'node:path';
import {promisify}                         from 'node:util';
import {presenceIdentityForAgent, sleepOf} from './fleetPresenceStateAdapter.mjs';

const execFileAsync = promisify(execFile);

/**
 * @module ai/services/fleet/hostDiskPressure
 * @summary Host volume disk-pressure measurement, per-seat root and git-worktree census, and episode-scoped wake reconciliation.
 *
 * Measures the host data volume via `fs.promises.statfs` (`bavail * bsize`, immune to APFS clone double-counting).
 * Only when free space drops below `minFreeBytes` does it inspect each managed seat's private root (`<agentsRoot>/<id>`),
 * optional shared root (`<sharedRoot>/<shortName>`), and extra/prunable git worktrees (`git worktree list --porcelain`).
 * Never deletes anything automatically. Follows `DiskPressureDefectService`'s episode pattern: opens once per drop, wakes each qualifying seat
 * at most once per episode (including asleep seats through the existing wake carrier), emits one `defect-note:` episode
 * summary when asleep/dark seats or unowned shared hotspots need attention, and closes cleanly on recovery above threshold.
 */

const
    DEFAULT_MAX_FOLDERS    = 5,
    DEFAULT_MAX_WORKTREES  = 20,
    DEFAULT_MAX_HOTSPOTS   = 10,
    DEFAULT_GIT_TIMEOUT_MS = 5000,
    // Depth-1 container directories whose immediate children carry actionable folder names (e.g. `neomjs/neo-stage`, `harness/codex-desktop`).
    EXPAND_TOP_CONTAINERS    = new Set(['neomjs', 'harness']);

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
 * @summary Derives a short seat token (e.g. `maryam` from `neo-gemini-maryam`) for matching `<sharedRoot>/<name>` directories.
 * @param {Object} seat Managed seat record `{id, identity}`.
 * @returns {String|null}
 */
export function sharedSeatNameOf(seat) {
    const raw = typeof seat?.id === 'string' && seat.id.trim()
        ? seat.id.trim()
        : typeof seat?.identity === 'string'
            ? seat.identity.trim().replace(/^@/, '')
            : '';

    if (!raw) return null;

    const parts = raw.split('-').filter(Boolean);
    return (parts.length >= 2 ? parts.at(-1) : raw).toLowerCase()
}

/**
 * @summary Measures real free and total bytes on the host volume containing `volumePath` via `statfs`.
 * Returns `null` (and logs once) when the path cannot be measured.
 * @param {String} volumePath Directory residing on the target host volume.
 * @param {Object} [options]
 * @param {Function} [options.statfsFn=fs.promises.statfs] Injectable `statfs` reader.
 * @param {Object} [options.log=console]
 * @returns {Promise<{freeBytes: Number, totalBytes: Number}|null>}
 */
export async function measureVolumeFreeBytes(volumePath, {statfsFn = fs.promises.statfs, log = console} = {}) {
    if (typeof volumePath !== 'string' || !volumePath.trim()) {
        log.warn('[fleet:host-disk] volume path is empty; skipping disk-pressure check');
        return null
    }

    try {
        const stats = await statfsFn(volumePath);
        if (!stats || typeof stats !== 'object') {
            log.warn(`[fleet:host-disk] statfs returned no capacity record for ${volumePath}`);
            return null
        }

        const
            bsize      = Number(stats.bsize),
            bavail     = Number(stats.bavail),
            blocks     = Number(stats.blocks),
            freeBytes  = bsize * bavail,
            totalBytes = bsize * blocks;

        if (!Number.isFinite(bsize) || bsize <= 0 || !Number.isFinite(freeBytes) || freeBytes < 0 || !Number.isFinite(totalBytes) || totalBytes <= 0) {
            log.warn(`[fleet:host-disk] statfs returned invalid capacity numbers for ${volumePath}`);
            return null
        }

        return {freeBytes: Math.trunc(freeBytes), totalBytes: Math.trunc(totalBytes)}
    } catch (error) {
        log.warn(`[fleet:host-disk] unable to measure host volume ${volumePath}: ${error?.message ?? error}`);
        return null
    }
}

/**
 * @summary Recursively sums allocated bytes (`blocks * 512`, fallback `size`) and latest mtime under `dirPath` without following symlinks.
 * Tracks seen `(dev, ino)` pairs so hardlinks are counted once. Fail-soft on unreadable or concurrently-deleted entries.
 * @param {String} dirPath Absolute directory path.
 * @param {Object} deps
 * @param {Function} deps.readdirFn
 * @param {Function} deps.lstatFn
 * @param {Set<String>} deps.seenInodes
 * @returns {Promise<{bytes: Number, maxMtimeMs: Number}>}
 * @private
 */
async function sumSubtree(dirPath, {readdirFn, lstatFn, seenInodes}) {
    let bytes = 0, maxMtimeMs = 0;

    let entries;
    try {
        entries = await readdirFn(dirPath, {withFileTypes: true})
    } catch {
        return {bytes: 0, maxMtimeMs: 0}
    }

    for (const entry of entries) {
        const childPath = path.join(dirPath, entry.name);
        let stat;
        try {
            stat = await lstatFn(childPath)
        } catch {
            continue
        }

        const mtimeMs = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0;
        if (mtimeMs > maxMtimeMs) maxMtimeMs = mtimeMs;

        if (stat.isSymbolicLink?.()) continue;

        if (stat.isDirectory?.()) {
            const sub = await sumSubtree(childPath, {readdirFn, lstatFn, seenInodes});
            bytes += sub.bytes;
            if (sub.maxMtimeMs > maxMtimeMs) maxMtimeMs = sub.maxMtimeMs
        } else {
            const inodeKey = Number.isFinite(stat.dev) && Number.isFinite(stat.ino) && stat.ino > 0
                ? `${stat.dev}:${stat.ino}` : null;
            if (inodeKey && seenInodes.has(inodeKey)) continue;
            if (inodeKey) seenInodes.add(inodeKey);

            const allocated = Number.isFinite(stat.blocks) && stat.blocks > 0
                ? stat.blocks * 512
                : toSafeBytes(stat.size);
            bytes += toSafeBytes(allocated)
        }
    }

    return {bytes, maxMtimeMs}
}

/**
 * @summary Measures a seat's private root and identifies its largest folders with last-modified timestamps.
 * Expands `neomjs/` and `harness/` one level so actionable folders (e.g. `neomjs/neo-stage`, `harness/codex-desktop`)
 * surface instead of a single top-level bucket. Returns `null` when the root does not exist or cannot be read.
 * @param {String} rootPath Absolute path to the seat's private root.
 * @param {Object} [options]
 * @param {Function} [options.readdirFn=fs.promises.readdir]
 * @param {Function} [options.lstatFn=fs.promises.lstat]
 * @param {Number} [options.maxFolders=5]
 * @param {Object} [options.log=console]
 * @returns {Promise<{bytes: Number, topFolders: Array<{name: String, bytes: Number, modifiedAt: String}>}|null>}
 */
export async function measureSeatRoot(rootPath, {
    readdirFn  = fs.promises.readdir,
    lstatFn    = fs.promises.lstat,
    maxFolders = DEFAULT_MAX_FOLDERS,
    log        = console
} = {}) {
    let rootStat;
    try {
        rootStat = await lstatFn(rootPath);
        if (!rootStat?.isDirectory?.()) return null
    } catch (error) {
        log.warn(`[fleet:host-disk] unable to read seat root ${rootPath}: ${error?.message ?? error}`);
        return null
    }

    let topEntries;
    try {
        topEntries = await readdirFn(rootPath, {withFileTypes: true})
    } catch (error) {
        log.warn(`[fleet:host-disk] unable to list seat root ${rootPath}: ${error?.message ?? error}`);
        return null
    }

    const
        seenInodes = new Set(),
        folders    = [];
    let totalBytes = 0;

    for (const entry of topEntries) {
        const entryPath = path.join(rootPath, entry.name);
        let stat;
        try {
            stat = await lstatFn(entryPath)
        } catch {
            continue
        }

        if (stat.isSymbolicLink?.()) continue;

        if (!stat.isDirectory?.()) {
            const allocated = Number.isFinite(stat.blocks) && stat.blocks > 0 ? stat.blocks * 512 : toSafeBytes(stat.size);
            totalBytes += toSafeBytes(allocated);
            continue
        }

        if (EXPAND_TOP_CONTAINERS.has(entry.name)) {
            let children;
            try {
                children = await readdirFn(entryPath, {withFileTypes: true})
            } catch {
                children = []
            }

            for (const child of children) {
                const childPath = path.join(entryPath, child.name);
                let childStat;
                try {
                    childStat = await lstatFn(childPath)
                } catch {
                    continue
                }

                if (childStat.isSymbolicLink?.()) continue;

                if (childStat.isDirectory?.()) {
                    const sub = await sumSubtree(childPath, {readdirFn, lstatFn, seenInodes});
                    totalBytes += sub.bytes;
                    const mtime = Math.max(sub.maxMtimeMs, Number.isFinite(childStat.mtimeMs) ? childStat.mtimeMs : 0);
                    folders.push({
                        name      : `${entry.name}/${child.name}`,
                        bytes     : sub.bytes,
                        modifiedAt: new Date(mtime > 0 ? mtime : Date.now()).toISOString()
                    })
                } else {
                    const allocated = Number.isFinite(childStat.blocks) && childStat.blocks > 0 ? childStat.blocks * 512 : toSafeBytes(childStat.size);
                    totalBytes += toSafeBytes(allocated)
                }
            }
        } else {
            const sub = await sumSubtree(entryPath, {readdirFn, lstatFn, seenInodes});
            totalBytes += sub.bytes;
            const mtime = Math.max(sub.maxMtimeMs, Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0);
            folders.push({
                name      : entry.name,
                bytes     : sub.bytes,
                modifiedAt: new Date(mtime > 0 ? mtime : Date.now()).toISOString()
            })
        }
    }

    folders.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));

    return {
        bytes     : totalBytes,
        topFolders: folders.slice(0, maxFolders)
    }
}

/**
 * @summary Parses `git worktree list --porcelain` output and returns every non-primary worktree entry.
 * @param {String} stdout Raw stdout from `git worktree list --porcelain`.
 * @param {String} repoLabel Repository slug label (`<org>/<repo>`).
 * @returns {Array<{repo: String, path: String, branch: String|null, prunable: Boolean}>}
 */
export function parsePorcelainWorktrees(stdout, repoLabel) {
    if (typeof stdout !== 'string' || !stdout.trim()) return [];

    const
        blocks = stdout.trim().split(/\r?\n\r?\n/),
        extra  = [];

    // Block 0 is the primary checkout itself; every subsequent block is an additional worktree.
    for (let i = 1; i < blocks.length; i++) {
        let wtPath = '', branch = null, prunable = false;

        for (const line of blocks[i].split(/\r?\n/)) {
            if (line.startsWith('worktree ')) {
                wtPath = line.slice('worktree '.length).trim()
            } else if (line.startsWith('branch ')) {
                branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '')
            } else if (line === 'prunable' || line.startsWith('prunable ')) {
                prunable = true
            }
        }

        if (wtPath) {
            extra.push({repo: repoLabel, path: wtPath, branch, prunable})
        }
    }

    return extra
}

/**
 * @summary Scans primary git repositories under `<seatRoot>/<org>/<repo>` and lists extra/prunable worktrees.
 * Only inspects repos whose `.git` is a directory (skipping linked worktree files so each git set is listed once).
 * @param {String} seatRoot Seat private root directory.
 * @param {Object} [options]
 * @param {Function} [options.readdirFn=fs.promises.readdir]
 * @param {Function} [options.lstatFn=fs.promises.lstat]
 * @param {Function} [options.execFileFn=execFileAsync]
 * @param {Number} [options.maxWorktrees=20]
 * @param {Number} [options.timeoutMs=5000]
 * @returns {Promise<Array<{repo: String, path: String, branch: String|null, prunable: Boolean}>>}
 */
export async function listSeatExtraWorktrees(seatRoot, {
    readdirFn    = fs.promises.readdir,
    lstatFn      = fs.promises.lstat,
    execFileFn   = execFileAsync,
    maxWorktrees = DEFAULT_MAX_WORKTREES,
    timeoutMs    = DEFAULT_GIT_TIMEOUT_MS
} = {}) {
    const results = [];
    let orgDirs;

    try {
        orgDirs = await readdirFn(seatRoot, {withFileTypes: true})
    } catch {
        return []
    }

    for (const org of orgDirs) {
        if (org.name === 'harness' || org.name === 'memory' || org.name.startsWith('.')) continue;

        const orgPath = path.join(seatRoot, org.name);
        let orgStat;
        try {
            orgStat = await lstatFn(orgPath);
            if (!orgStat?.isDirectory?.() || orgStat.isSymbolicLink?.()) continue
        } catch {
            continue
        }

        let repoDirs;
        try {
            repoDirs = await readdirFn(orgPath, {withFileTypes: true})
        } catch {
            continue
        }

        for (const repo of repoDirs) {
            const
                repoPath = path.join(orgPath, repo.name),
                gitPath  = path.join(repoPath, '.git');
            let gitStat;
            try {
                gitStat = await lstatFn(gitPath);
                if (!gitStat?.isDirectory?.()) continue
            } catch {
                continue
            }

            try {
                const {stdout} = await execFileFn('git', ['-C', repoPath, 'worktree', 'list', '--porcelain'], {timeout: timeoutMs});
                results.push(...parsePorcelainWorktrees(stdout, `${org.name}/${repo.name}`))
            } catch {
                // Skip unreadable or non-git directories fail-soft
            }
        }
    }

    results.sort((a, b) => Number(b.prunable) - Number(a.prunable) || a.repo.localeCompare(b.repo) || a.path.localeCompare(b.path));
    return results.slice(0, maxWorktrees)
}

/**
 * @summary Measures `<sharedRoot>/<entry>` directories, attributing matching short seat names to their seat and
 * returning unowned directories at or above `floorBytes` as shared hotspots.
 * @param {String} sharedRoot Configured shared directory root (empty string disables).
 * @param {Set<String>} managedShortNames Lowercased short names owned by managed seats.
 * @param {Object} [options]
 * @param {Number} [options.floorBytes=0]
 * @param {Function} [options.readdirFn=fs.promises.readdir]
 * @param {Function} [options.lstatFn=fs.promises.lstat]
 * @param {Number} [options.maxHotspots=10]
 * @returns {Promise<{bySeatName: Map<String, Number>, hotspots: Array<{name: String, bytes: Number, modifiedAt: String}>}>}
 */
export async function measureSharedRoot(sharedRoot, managedShortNames, {
    floorBytes  = 0,
    readdirFn   = fs.promises.readdir,
    lstatFn     = fs.promises.lstat,
    maxHotspots = DEFAULT_MAX_HOTSPOTS
} = {}) {
    const
        bySeatName = new Map(),
        hotspots   = [];

    if (typeof sharedRoot !== 'string' || !sharedRoot.trim()) {
        return {bySeatName, hotspots}
    }

    let entries;
    try {
        entries = await readdirFn(sharedRoot, {withFileTypes: true})
    } catch {
        return {bySeatName, hotspots}
    }

    for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;

        const entryPath = path.join(sharedRoot, entry.name);
        let stat;
        try {
            stat = await lstatFn(entryPath);
            if (!stat?.isDirectory?.() || stat.isSymbolicLink?.()) continue
        } catch {
            continue
        }

        const
            sub   = await sumSubtree(entryPath, {readdirFn, lstatFn, seenInodes: new Set()}),
            lower = entry.name.toLowerCase();

        if (managedShortNames.has(lower)) {
            bySeatName.set(lower, sub.bytes)
        } else if (sub.bytes >= floorBytes) {
            const mtime = Math.max(sub.maxMtimeMs, Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0);
            hotspots.push({
                name      : entry.name,
                bytes     : sub.bytes,
                modifiedAt: new Date(mtime > 0 ? mtime : Date.now()).toISOString()
            })
        }
    }

    hotspots.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
    return {bySeatName, hotspots: hotspots.slice(0, maxHotspots)}
}

/**
 * @summary Determines whether a seat is currently asleep or dark/inactive according to verbose `who_is_online` presence.
 * @param {String} identity Normalized `@identity`.
 * @param {Object|null} presence Verbose `who_is_online` payload, or `null` when unavailable.
 * @returns {Boolean}
 */
export function isSeatAsleepOrDark(identity, presence) {
    if (!presence || typeof presence !== 'object') return false;

    const
        asleepMap = presence.asleep && typeof presence.asleep === 'object' && !Array.isArray(presence.asleep)
            ? presence.asleep : null,
        row       = Array.isArray(presence.agents)
            ? presence.agents.find(item => item?.identity === identity) ?? null : null;

    if (sleepOf(row, asleepMap, identity)) return true;
    if (row && ['dark', 'neverConnected', 'benched'].includes(row.state)) return true;
    if (Array.isArray(presence.dark) && presence.dark.includes(identity)) return true;
    if (Array.isArray(presence.benched) && presence.benched.includes(identity)) return true;
    return false
}

/**
 * @summary Normalizes persisted episode state, defaulting malformed or missing files to inactive.
 * @param {*} raw Persisted JSON value.
 * @returns {Object}
 */
export function normalizeEpisodeState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.active !== 'boolean') {
        return {active: false}
    }

    if (raw.active && (typeof raw.episode !== 'string' || !raw.episode.trim())) {
        return {active: false}
    }

    return {
        ...raw,
        wokenSeats      : Array.isArray(raw.wokenSeats) ? [...new Set(raw.wokenSeats.filter(s => typeof s === 'string'))] : [],
        summaryPublished: raw.summaryPublished === true
    }
}

/**
 * @summary Reconciles one host disk-pressure check against the persisted episode state.
 * Never deletes any file or directory. Opens at most one episode per drop below `minFreeBytes`,
 * wakes every qualifying seat once per episode (through `admitWake`, including asleep seats),
 * emits one episode-scoped `defect-note:` summary when asleep/dark seats or unowned shared hotspots
 * need attention, and closes cleanly once free space recovers at or above `minFreeBytes`.
 * @param {Object} options
 * @param {String} options.volumePath Host volume path (typically `agentsRoot`).
 * @param {Array<{id: String, identity?: String, githubUsername?: String, rootPath?: String}>} options.seats Managed seats.
 * @param {String} [options.sharedRoot=''] Optional shared root directory (e.g. `/Users/Shared`).
 * @param {Number} options.minFreeBytes Threshold in bytes below which pressure opens and at/above which it recovers.
 * @param {Number} options.seatFloorBytes Per-seat byte floor above which a seat is woken.
 * @param {Object|null} [options.state=null] Persisted episode state.
 * @param {Object|null} [options.presence=null] Optional `who_is_online` payload for asleep/dark seat escalation.
 * @param {Number} [options.now=Date.now()] Current epoch milliseconds.
 * @param {String} [options.platform=process.platform] Host platform string (`'darwin'` flags APFS clone caveat).
 * @param {Function} [options.measureVolume=measureVolumeFreeBytes]
 * @param {Function} [options.measureRoot=measureSeatRoot]
 * @param {Function} [options.measureWorktrees=listSeatExtraWorktrees]
 * @param {Function} [options.measureShared=measureSharedRoot]
 * @param {Function} options.admitWake `(observation) => Promise<Object>` plane intake callback.
 * @param {Object} [options.log=console]
 * @returns {Promise<{action: String, state: Object, freeBytes?: Number, wokenSeats?: String[], asleepSeats?: Object[], sharedHotspots?: Object[]}>}
 */
export async function reconcileHostDiskPressure({
    volumePath,
    seats            = [],
    sharedRoot       = '',
    minFreeBytes,
    seatFloorBytes,
    state            = null,
    presence         = null,
    now              = Date.now(),
    platform         = process.platform,
    measureVolume    = measureVolumeFreeBytes,
    measureRoot      = measureSeatRoot,
    measureWorktrees = listSeatExtraWorktrees,
    measureShared    = measureSharedRoot,
    admitWake,
    log              = console
}) {
    const
        current            = normalizeEpisodeState(state),
        apfsClonesPossible = platform === 'darwin',
        volume             = await measureVolume(volumePath, {log});

    if (!volume) {
        return {action: 'unmeasurable', state: current}
    }

    const isoNow = new Date(now).toISOString();

    if (current.active) {
        if (volume.freeBytes >= minFreeBytes) {
            if (current.summaryPublished) {
                try {
                    await admitWake({
                        repo           : null,
                        number         : null,
                        head           : null,
                        kind           : 'host-disk-pressure-summary',
                        episode        : current.episode,
                        to             : 'AGENT:*',
                        hostDiskSummary: {
                            state         : 'recovered',
                            freeBytes     : volume.freeBytes,
                            thresholdBytes: minFreeBytes,
                            apfsClonesPossible,
                            wokenSeats    : current.wokenSeats,
                            asleepSeats   : [],
                            sharedHotspots: []
                        }
                    })
                } catch (error) {
                    log.warn(`[fleet:host-disk] recovery summary failed: ${error?.message ?? error}`)
                }
            }

            return {
                action   : 'recovered',
                freeBytes: volume.freeBytes,
                state    : {
                    active          : false,
                    recoveredAt     : isoNow,
                    lastEpisode     : current.episode,
                    wokenSeats      : [],
                    summaryPublished: false
                }
            }
        }

        return {action: 'still-active', freeBytes: volume.freeBytes, state: current}
    }

    if (volume.freeBytes >= minFreeBytes) {
        return {action: 'healthy', freeBytes: volume.freeBytes, state: current}
    }

    const
        episode         = isoNow,
        normalizedSeats = [],
        shortNameSet    = new Set();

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

        const shortName = sharedSeatNameOf({id, identity});
        if (shortName) shortNameSet.add(shortName);

        normalizedSeats.push({id, identity, rootPath, shortName})
    }

    const
        shared         = await measureShared(sharedRoot, shortNameSet, {floorBytes: seatFloorBytes}),
        wokenSeats     = [],
        asleepSeats    = [],
        sharedHotspots = shared.hotspots;

    for (const seat of normalizedSeats) {
        const measured = await measureRoot(seat.rootPath, {log});
        if (!measured) continue;

        const
            extraWorktrees = await measureWorktrees(seat.rootPath),
            sharedBytes    = seat.shortName && shared.bySeatName.has(seat.shortName)
                ? shared.bySeatName.get(seat.shortName) : null,
            combinedBytes  = measured.bytes + (sharedBytes ?? 0);

        if (combinedBytes < seatFloorBytes && extraWorktrees.length === 0) {
            continue
        }

        const observation = {
            repo    : null,
            number  : null,
            head    : null,
            kind    : 'host-disk-pressure',
            episode,
            to      : seat.identity,
            hostDisk: {
                freeBytes     : volume.freeBytes,
                thresholdBytes: minFreeBytes,
                seatBytes     : measured.bytes,
                sharedBytes,
                apfsClonesPossible,
                topFolders    : measured.topFolders,
                extraWorktrees
            }
        };

        try {
            await admitWake(observation);
            wokenSeats.push(seat.identity)
        } catch (error) {
            log.warn(`[fleet:host-disk] failed to admit disk-pressure wake for ${seat.identity}: ${error?.message ?? error}`)
        }

        if (isSeatAsleepOrDark(seat.identity, presence)) {
            asleepSeats.push({
                seat              : seat.identity,
                seatBytes         : measured.bytes,
                sharedBytes,
                extraWorktreeCount: extraWorktrees.length
            })
        }
    }

    let summaryPublished = false;

    if (asleepSeats.length > 0 || sharedHotspots.length > 0) {
        try {
            await admitWake({
                repo           : null,
                number         : null,
                head           : null,
                kind           : 'host-disk-pressure-summary',
                episode,
                to             : 'AGENT:*',
                hostDiskSummary: {
                    state         : 'opened',
                    freeBytes     : volume.freeBytes,
                    thresholdBytes: minFreeBytes,
                    apfsClonesPossible,
                    wokenSeats,
                    asleepSeats,
                    sharedHotspots
                }
            });
            summaryPublished = true
        } catch (error) {
            log.warn(`[fleet:host-disk] failed to admit host disk-pressure summary: ${error?.message ?? error}`)
        }
    }

    return {
        action   : 'opened',
        freeBytes: volume.freeBytes,
        wokenSeats,
        asleepSeats,
        sharedHotspots,
        state    : {
            active        : true,
            episode,
            openedAt      : episode,
            freeBytes     : volume.freeBytes,
            thresholdBytes: minFreeBytes,
            wokenSeats,
            summaryPublished
        }
    }
}

export default reconcileHostDiskPressure;
