import {execFile}                                    from 'node:child_process';
import {createHash, randomUUID}                      from 'node:crypto';
import {createReadStream, constants as fsConst}      from 'node:fs';
import fs                                            from 'node:fs/promises';
import os                                            from 'node:os';
import path                                          from 'node:path';
import {promisify}                                   from 'node:util';
import {assertContained, assertRepoSlug, assertRoot} from './deriveAgentRepoPath.mjs';
import {gitRemoteCommand}                            from './provisionAgentRepo.mjs';

const execFileAsync = promisify(execFile);

/**
 * Marker content written to `.keep` files beside copy-on-write seeded mirror packfiles so
 * subsequent `git gc` / `git repack` runs preserve shared APFS/Btrfs extents instead of
 * rewriting them into unshared standalone packs.
 * @type {String}
 */
export const MIRROR_KEEP_MARKER = 'fleet-mirror-seed\n';

/**
 * Regex matching a Git packfile name (`pack-<40 or 64 hex chars>.pack`).
 * @type {RegExp}
 * @private
 */
const PACK_FILE = /^(pack-[0-9a-f]{40,64})\.pack$/;

/**
 * Active Git operation markers that indicate another process holds or is rewriting a checkout.
 * @type {String[]}
 * @private
 */
const BUSY_GIT_MARKERS = ['index.lock', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply'];

/**
 * Environment variables inherited by host-isolated Git commands.
 * @type {String[]}
 * @private
 */
const ISOLATED_GIT_ENV_KEYS = ['HOME', 'LANG', 'LOGNAME', 'PATH', 'TMPDIR', 'USER'];

/**
 * Git `-c` flags applied to every internal mirror/staging command so hooks, fsmonitor, and
 * detached background auto-maintenance (including Git 2.54+ default `geometric` repacks) cannot
 * race staged directory promotion, cleanup, or packfile verification.
 * @type {String[]}
 * @private
 */
const ISOLATED_GIT_FLAGS = [
    '-c', `core.hooksPath=${os.devNull}`,
    '-c', 'core.fsmonitor=false',
    '-c', 'maintenance.auto=false',
    '-c', 'gc.auto=0'
];

/**
 * @summary Derive the Fleet-owned bare mirror path for a repository slug:
 * `<mirrorRoot>/<owner>/…/<repo>.git`.
 *
 * Reuses {@link assertRoot}, {@link assertRepoSlug}, and {@link assertContained} so mirror paths
 * enforce the exact same traversal, segment, and reserved-owner invariants as seat checkouts.
 * @param {Object} options
 * @param {String} options.mirrorRoot Absolute path to the Fleet-owned bare mirror root.
 * @param {String} options.repoSlug   `<owner>/<repo>` or deeper nested group slug.
 * @returns {String} Absolute, contained `<mirrorRoot>/<owner>/…/<repo>.git` path.
 * @throws {Error} On invalid `mirrorRoot`, invalid `repoSlug`, or root escape.
 */
export function deriveMirrorRepoPath({mirrorRoot, repoSlug} = {}) {
    const
        root     = assertRoot(mirrorRoot, 'mirrorRoot', 'deriveMirrorRepoPath'),
        segments = assertRepoSlug(repoSlug, 'deriveMirrorRepoPath'),
        target   = path.resolve(root, ...segments.slice(0, -1), `${segments.at(-1)}.git`);

    return assertContained(root, target, 'deriveMirrorRepoPath')
}

/**
 * @summary Copy a file using strict filesystem copy-on-write reflinks without silently falling
 * back to a full byte copy.
 *
 * On macOS (`darwin`), Node.js `fs.copyFile(..., COPYFILE_FICLONE_FORCE)` throws `ENOSYS` because
 * libuv maps the flag only to Linux `FICLONE`; macOS invokes `/bin/cp -c` (`clonefile(2)`) for
 * zero-copy APFS extent sharing. On Linux, `COPYFILE_FICLONE_FORCE` invokes the kernel `FICLONE`
 * ioctl directly. Any unsupported platform or non-CoW volume throws so callers can explicitly
 * fall back to a plain `git clone`.
 * @param {String}   sourcePath
 * @param {String}   destPath
 * @param {Object}  [options]
 * @param {String}  [options.platform=process.platform]
 * @param {Function}[options.execute=execFileAsync]
 * @param {Function}[options.copyFile=fs.copyFile]
 * @returns {Promise<void>}
 * @throws {Error} When copy-on-write cloning is unsupported or fails on the target volume.
 */
export async function cloneFileCow(sourcePath, destPath, {platform = process.platform, execute = execFileAsync, copyFile = fs.copyFile} = {}) {
    if (platform === 'darwin') {
        await execute('/bin/cp', ['-c', '--', sourcePath, destPath]);
        return
    }

    if (platform === 'linux') {
        await copyFile(sourcePath, destPath, fsConst.COPYFILE_FICLONE_FORCE);
        return
    }

    throw Object.assign(new Error(`cloneFileCow: copy-on-write cloning is not supported on platform '${platform}'.`), {
        code: 'ECOW_UNSUPPORTED'
    })
}

/**
 * @summary Inspect a Fleet-owned bare mirror directory and return its valid paired `.pack` + `.idx` files.
 *
 * Refuses missing, non-directory, or symlinked mirrors and ignores unpaired packfiles so callers
 * never seed a checkout from a partial or redirected mirror.
 * @param {String} mirrorPath Absolute path to the bare mirror directory.
 * @returns {Promise<{usable: Boolean, mirrorPath?: String, packDir?: String, packs?: Object[], reason?: String}>}
 */
export async function inspectMirrorPackfiles(mirrorPath) {
    if (typeof mirrorPath !== 'string' || !path.isAbsolute(mirrorPath)) {
        return {usable: false, reason: 'mirror path is not absolute'}
    }

    let stat, realPath;

    try {
        stat = await fs.lstat(mirrorPath);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            return {usable: false, reason: 'mirror path is not a regular directory'}
        }
        realPath = await fs.realpath(mirrorPath);
        if (realPath !== path.resolve(mirrorPath)) {
            return {usable: false, reason: 'mirror path crosses a symlink'}
        }
    } catch {
        return {usable: false, reason: 'mirror directory does not exist or is unreadable'}
    }

    const packDir = path.join(realPath, 'objects', 'pack');
    let entries;

    try {
        const packDirStat = await fs.lstat(packDir);
        if (packDirStat.isSymbolicLink() || !packDirStat.isDirectory()) {
            return {usable: false, reason: 'mirror objects/pack is not a regular directory'}
        }
        entries = await fs.readdir(packDir)
    } catch {
        return {usable: false, reason: 'mirror objects/pack directory is missing or unreadable'}
    }

    const
        entrySet = new Set(entries),
        packs    = [];

    for (const entry of entries.sort()) {
        const match = PACK_FILE.exec(entry);
        if (!match) continue;

        const
            baseName = match[1],
            idxName  = `${baseName}.idx`;

        if (!entrySet.has(idxName)) continue;

        const
            packPath = path.join(packDir, entry),
            idxPath  = path.join(packDir, idxName);

        try {
            const [packStat, idxStat] = await Promise.all([fs.lstat(packPath), fs.lstat(idxPath)]);
            if (!packStat.isFile() || packStat.isSymbolicLink() || !idxStat.isFile() || idxStat.isSymbolicLink()) continue;

            packs.push({baseName, packName: entry, idxName, packPath, idxPath, size: packStat.size})
        } catch {
            // Skip unreadable entry and continue inspecting remaining pack pairs.
        }
    }

    if (packs.length === 0) {
        return {usable: false, reason: 'mirror contains no valid packfile pairs'}
    }

    return {usable: true, mirrorPath: realPath, packDir, packs}
}

/**
 * @summary Clone a repository by seeding `.git/objects/pack` via copy-on-write from a Fleet-owned
 * bare mirror, then fetching post-mirror deltas with the seat's own credential.
 *
 * Writes no `objects/info/alternates` file, so deleting the mirror or pruning any seat never
 * affects other checkouts. Verifies pack completeness over seeded negotiation refs (`git rev-list
 * --objects --quiet --stdin`) before fetching deltas so mirrors holding loose unpacked history
 * fall back cleanly instead of producing broken histories. Stages inside a sibling directory and
 * removes it on any failure, so an unauthorized PAT cannot retain mirror objects on disk. Returns
 * `{seeded: false, reason}` (never throwing) when mirror seeding is unavailable, incomplete, or
 * CoW cloning is unsupported so the caller can fall back transparently to a standard `git clone`.
 * Propagates credentialed fetch errors so authentication/network failures stay fail-closed.
 * @param {Object}    options
 * @param {String}    options.cloneUrl
 * @param {String}    options.repoPath
 * @param {String}    options.mirrorPath
 * @param {String}   [options.credential]
 * @param {String}   [options.credentialOrigin]
 * @param {Object}   [options.env=process.env]
 * @param {Function} [options.execute=execFileAsync]
 * @param {Function} [options.cowCopy=cloneFileCow]
 * @returns {Promise<{seeded: Boolean, mirrorPath?: String, seededPackCount?: Number, reason?: String}>}
 */
export async function seededCowClone({
    cloneUrl,
    repoPath,
    mirrorPath,
    credential,
    credentialOrigin,
    env     = process.env,
    execute = execFileAsync,
    cowCopy = cloneFileCow
} = {}) {
    const inspected = await inspectMirrorPackfiles(mirrorPath);

    if (!inspected.usable) {
        return {seeded: false, reason: inspected.reason}
    }

    const
        parentDir = path.dirname(repoPath),
        baseName  = path.basename(repoPath);

    await fs.mkdir(parentDir, {recursive: true});

    const
        stagedDir = path.join(parentDir, `.neo-seed-${baseName}-${randomUUID()}`),
        localEnv  = isolatedGitEnv(env),
        runLocal  = (cwd, args, input) => runGit(execute, [...ISOLATED_GIT_FLAGS, ...args], {cwd, env: localEnv, input}),
        runRemote = async (cwd, gitArgs) => {
            const cmd = gitRemoteCommand(gitArgs, cloneUrl, credential, env, credentialOrigin);
            return runGit(execute, [...ISOLATED_GIT_FLAGS, ...cmd.args], {
                cwd,
                env: cmd.env ?? {...env, GIT_TERMINAL_PROMPT: '0'}
            })
        };

    let promoted = false;

    try {
        await fs.mkdir(stagedDir, {mode: 0o700});
        await runLocal(stagedDir, ['init', '--quiet']);
        await runLocal(stagedDir, ['remote', 'add', 'origin', '--', cloneUrl]);

        const stagedPackDir = path.join(stagedDir, '.git', 'objects', 'pack');
        await fs.mkdir(stagedPackDir, {recursive: true});

        try {
            for (const pack of inspected.packs) {
                await cowCopy(pack.packPath, path.join(stagedPackDir, pack.packName));
                await cowCopy(pack.idxPath, path.join(stagedPackDir, pack.idxName));
                await fs.writeFile(path.join(stagedPackDir, `${pack.baseName}.keep`), MIRROR_KEEP_MARKER)
            }
        } catch {
            return {seeded: false, reason: 'copy-on-write clone unavailable on this volume'}
        }

        const
            seedRefs  = await seedMirrorNegotiationRefs({mirrorPath: inspected.mirrorPath, stagedDir, runLocal}),
            fetchArgs = ['fetch', '--quiet', 'origin'];

        if (seedRefs.length > 0) {
            try {
                await runLocal(stagedDir, ['rev-list', '--objects', '--quiet', '--stdin'], `${seedRefs.join('\n')}\n`)
            } catch {
                return {seeded: false, reason: 'mirror packfiles do not contain complete history for seeded refs'}
            }
        }

        try {
            await runRemote(stagedDir, fetchArgs)
        } finally {
            if (seedRefs.length > 0) {
                await runLocal(stagedDir, ['update-ref', '--stdin'], seedRefs.map(ref => `delete ${ref}\n`).join('')).catch(() => {})
            }
        }

        const
            symrefOut     = await runRemote(stagedDir, ['ls-remote', '--symref', '--', cloneUrl, 'HEAD']).catch(() => ''),
            defaultBranch = parseSymrefDefaultBranch(symrefOut) || await firstRemoteBranch(stagedDir, runLocal);

        if (defaultBranch) {
            const trackingRef = `refs/remotes/origin/${defaultBranch}`;

            await runLocal(stagedDir, ['symbolic-ref', 'refs/remotes/origin/HEAD', trackingRef]);
            await runLocal(stagedDir, ['checkout', '-B', defaultBranch, trackingRef, '--quiet']);
            await runLocal(stagedDir, ['config', `branch.${defaultBranch}.remote`, 'origin']);
            await runLocal(stagedDir, ['config', `branch.${defaultBranch}.merge`, `refs/heads/${defaultBranch}`])
        }

        await removeIfEmptyDir(repoPath);
        await fs.rename(stagedDir, repoPath);
        promoted = true;

        return {seeded: true, mirrorPath: inspected.mirrorPath, seededPackCount: inspected.packs.length}
    } finally {
        if (!promoted) {
            await fs.rm(stagedDir, {recursive: true, force: true}).catch(() => {})
        }
    }
}

/**
 * @summary Safely deduplicate an existing standalone seat checkout's `.git/objects/pack` against
 * a Fleet-owned bare mirror without introducing `objects/info/alternates`.
 *
 * Refuses symlinked or busy checkouts, linked worktrees, and checkouts using `alternates`.
 * For identically named packfiles, verifies full SHA-256 parity before atomically swapping to a
 * copy-on-write clone. For checkouts cloned on a different day with distinct packfile hashes,
 * verifies the mirror packfile, CoW-clones it with a `.keep` marker, runs `git repack -A -d -q`
 * (keeping the shared mirror pack untouched, preserving unreachable/reflog objects as loose objects,
 * and shrinking the seat's unshared pack to post-mirror deltas), and verifies repository integrity
 * with `git fsck`.
 * @param {Object}    options
 * @param {String}    options.repoPath
 * @param {String}    options.mirrorPath
 * @param {Boolean}  [options.verifyFullFsck=false]
 * @param {Object}   [options.env=process.env]
 * @param {Function} [options.execute=execFileAsync]
 * @param {Function} [options.cowCopy=cloneFileCow]
 * @returns {Promise<{state: 'deduplicated'|'already-deduplicated'|'skipped', mirrorPath?: String, exactSwapped: Number, seededPacks: Number, bytesBefore: Number, bytesAfter: Number, nonKeptBytesAfter: Number, reason?: String}>}
 */
export async function deduplicateAgentRepoObjects({
    repoPath,
    mirrorPath,
    verifyFullFsck = false,
    env            = process.env,
    execute        = execFileAsync,
    cowCopy        = cloneFileCow
} = {}) {
    const skipped = (reason, extra = {}) => ({
        state            : 'skipped',
        exactSwapped     : 0,
        seededPacks      : 0,
        bytesBefore      : 0,
        bytesAfter       : 0,
        nonKeptBytesAfter: 0,
        reason,
        ...extra
    });

    if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath)) {
        return skipped('repoPath must be an absolute path')
    }

    const inspected = await inspectMirrorPackfiles(mirrorPath);
    if (!inspected.usable) {
        return skipped(inspected.reason)
    }

    let realRepoPath, gitDir;

    try {
        const repoStat = await fs.lstat(repoPath);
        if (repoStat.isSymbolicLink() || !repoStat.isDirectory()) {
            return skipped('repoPath is not a regular directory')
        }

        realRepoPath = await fs.realpath(repoPath);
        if (realRepoPath !== path.resolve(repoPath)) {
            return skipped('repoPath crosses a symlink')
        }

        gitDir = path.join(realRepoPath, '.git');
        const gitStat = await fs.lstat(gitDir);
        if (gitStat.isSymbolicLink() || !gitStat.isDirectory()) {
            return skipped('checkout .git is not a standalone directory (linked worktrees are skipped)')
        }
    } catch {
        return skipped('checkout .git directory is missing or unreadable')
    }

    if (await pathExists(path.join(gitDir, 'objects', 'info', 'alternates'))) {
        return skipped('checkout already uses git alternates')
    }

    for (const marker of BUSY_GIT_MARKERS) {
        if (await pathExists(path.join(gitDir, marker))) {
            return skipped(`checkout has active git operation marker '${marker}'`)
        }
    }

    const
        seatPackDir = path.join(gitDir, 'objects', 'pack'),
        localEnv    = isolatedGitEnv(env),
        runLocal    = (cwd, args) => runGit(execute, [...ISOLATED_GIT_FLAGS, ...args], {cwd, env: localEnv});

    if (!(await pathExists(seatPackDir))) {
        return skipped('checkout objects/pack directory does not exist')
    }

    const bytesBefore = await sumPackBytes(seatPackDir);

    // Verify every mirror packfile index before touching the seat checkout.
    for (const pack of inspected.packs) {
        try {
            await runLocal(inspected.mirrorPath, ['verify-pack', '--', pack.idxPath])
        } catch {
            return skipped(`mirror pack verification failed for '${pack.packName}'`, {bytesBefore, bytesAfter: bytesBefore, nonKeptBytesAfter: bytesBefore})
        }
    }

    let
        exactSwapped = 0,
        seededPacks  = 0;

    const addedFiles = [];

    try {
        for (const pack of inspected.packs) {
            const
                seatPackPath = path.join(seatPackDir, pack.packName),
                seatIdxPath  = path.join(seatPackDir, pack.idxName),
                seatKeepPath = path.join(seatPackDir, `${pack.baseName}.keep`),
                hasSeatPack  = await pathExists(seatPackPath),
                hasSeatIdx   = await pathExists(seatIdxPath);

            if (hasSeatPack && hasSeatIdx) {
                const [mirrorPackHash, seatPackHash, mirrorIdxHash, seatIdxHash] = await Promise.all([
                    sha256File(pack.packPath),
                    sha256File(seatPackPath),
                    sha256File(pack.idxPath),
                    sha256File(seatIdxPath)
                ]);

                if (mirrorPackHash !== seatPackHash || mirrorIdxHash !== seatIdxHash) {
                    throw new Error(`deduplicateAgentRepoObjects: packfile SHA-256 mismatch for '${pack.packName}'; refusing swap.`)
                }

                const existingKeep = await fs.readFile(seatKeepPath, 'utf8').catch(() => null);
                if (existingKeep === MIRROR_KEEP_MARKER) {
                    continue
                }

                await atomicCowSwap(pack.packPath, seatPackPath, cowCopy);
                await atomicCowSwap(pack.idxPath, seatIdxPath, cowCopy);
                await fs.writeFile(seatKeepPath, MIRROR_KEEP_MARKER);
                exactSwapped++
            } else {
                const
                    tmpPack = path.join(seatPackDir, `.${pack.packName}.cow-${randomUUID()}`),
                    tmpIdx  = path.join(seatPackDir, `.${pack.idxName}.cow-${randomUUID()}`);

                try {
                    await cowCopy(pack.packPath, tmpPack);
                    await cowCopy(pack.idxPath, tmpIdx);
                    await fs.rename(tmpPack, seatPackPath);
                    addedFiles.push(seatPackPath);
                    await fs.rename(tmpIdx, seatIdxPath);
                    addedFiles.push(seatIdxPath);
                    await fs.writeFile(seatKeepPath, MIRROR_KEEP_MARKER);
                    addedFiles.push(seatKeepPath);
                    seededPacks++
                } catch (error) {
                    await fs.rm(tmpPack, {force: true}).catch(() => {});
                    await fs.rm(tmpIdx, {force: true}).catch(() => {});
                    throw error
                }
            }
        }
    } catch (error) {
        for (const file of addedFiles.reverse()) {
            await fs.rm(file, {force: true}).catch(() => {})
        }

        if (error.message?.includes('SHA-256 mismatch')) {
            throw error
        }

        return skipped('copy-on-write clone unavailable on this volume', {
            mirrorPath       : inspected.mirrorPath,
            bytesBefore,
            bytesAfter       : bytesBefore,
            nonKeptBytesAfter: bytesBefore
        })
    }

    if (seededPacks > 0) {
        await runLocal(realRepoPath, ['repack', '-A', '-d', '-q']);
        await runLocal(realRepoPath, ['fsck', verifyFullFsck ? '--full' : '--connectivity-only'])
    }

    const
        bytesAfter        = await sumPackBytes(seatPackDir),
        nonKeptBytesAfter = await sumPackBytes(seatPackDir, {excludeKept: true});

    return {
        state     : exactSwapped > 0 || seededPacks > 0 ? 'deduplicated' : 'already-deduplicated',
        mirrorPath: inspected.mirrorPath,
        exactSwapped,
        seededPacks,
        bytesBefore,
        bytesAfter,
        nonKeptBytesAfter
    }
}

/** @private */
function isolatedGitEnv(env) {
    return {
        ...Object.fromEntries(ISOLATED_GIT_ENV_KEYS.filter(key => env[key] != null).map(key => [key, env[key]])),
        HOME               : os.devNull,
        GIT_CONFIG_GLOBAL  : os.devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0'
    }
}

/** @private */
async function runGit(execute, args, {cwd, env, input} = {}) {
    if (input === undefined || execute !== execFileAsync) {
        const result = await execute('git', args, {cwd, env, ...(input !== undefined ? {input} : {}), maxBuffer: 16 * 1024 * 1024});
        return typeof result?.stdout === 'string' ? result.stdout : ''
    }

    return new Promise((resolve, reject) => {
        const child = execFile('git', args, {cwd, env, maxBuffer: 16 * 1024 * 1024}, (error, stdout) => {
            if (error) reject(error);
            else resolve(stdout)
        });
        child.stdin.end(input)
    })
}

/** @private */
async function seedMirrorNegotiationRefs({mirrorPath, stagedDir, runLocal}) {
    const raw  = await runLocal(mirrorPath, ['for-each-ref', '--format=%(objectname)']).catch(() => '');
    const oids = [...new Set(raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];

    if (oids.length === 0) return [];

    // Filter to OIDs actually present in the CoW-cloned packfiles so un-packed loose mirror refs never fail update-ref.
    const checked = await runLocal(stagedDir, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], `${oids.join('\n')}\n`).catch(() => '');
    const present = checked.split(/\r?\n/)
        .map(line => line.trim().split(' '))
        .filter(([oid, type]) => oid && type && type !== 'missing')
        .map(([oid]) => oid);

    if (present.length === 0) return [];

    const seedRefs = present.map((oid, index) => `refs/neo-seed/r${index}`);
    const commands = present.map((oid, index) => `update ${seedRefs[index]} ${oid}\n`).join('');

    await runLocal(stagedDir, ['update-ref', '--stdin'], commands);
    return seedRefs
}

/** @private */
function parseSymrefDefaultBranch(stdout) {
    const match = /^ref:\s+refs\/heads\/([^\t\r\n]+)\tHEAD$/m.exec(stdout || '');
    return match ? match[1].trim() : null
}

/** @private */
async function firstRemoteBranch(stagedDir, runLocal) {
    const raw   = await runLocal(stagedDir, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin']).catch(() => '');
    const first = raw.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith('origin/') && line !== 'origin/HEAD');
    return first ? first.slice('origin/'.length) : null
}

/** @private */
async function removeIfEmptyDir(targetPath) {
    try {
        const stat = await fs.lstat(targetPath);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
            await fs.rmdir(targetPath)
        }
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
    }
}

/** @private */
async function pathExists(targetPath) {
    try {
        await fs.lstat(targetPath);
        return true
    } catch {
        return false
    }
}

/** @private */
function sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const hash   = createHash('sha256');
        const stream = createReadStream(filePath);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('hex')))
    })
}

/** @private */
async function atomicCowSwap(sourcePath, destPath, cowCopy) {
    const tmp = `${destPath}.cow-swap-${randomUUID()}`;

    try {
        await cowCopy(sourcePath, tmp);
        await fs.rename(tmp, destPath)
    } catch (error) {
        await fs.rm(tmp, {force: true}).catch(() => {});
        throw error
    }
}

/** @private */
async function sumPackBytes(packDir, {excludeKept = false} = {}) {
    let entries;
    try {
        entries = await fs.readdir(packDir)
    } catch {
        return 0
    }

    const entrySet = new Set(entries);
    let   total    = 0;

    for (const entry of entries) {
        const match = PACK_FILE.exec(entry);
        if (!match) continue;
        if (excludeKept && entrySet.has(`${match[1]}.keep`)) continue;

        try {
            const stat = await fs.stat(path.join(packDir, entry));
            total += stat.size
        } catch {
            // Ignore concurrently removed packfile.
        }
    }

    return total
}
