import {test, expect}         from '@playwright/test';
import {execFileSync}         from 'node:child_process';
import {randomBytes}          from 'node:crypto';
import fs                     from 'node:fs';
import {constants as fsConst} from 'node:fs';
import os                     from 'node:os';
import path                   from 'node:path';
import 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import ConfigBase           from '../../../../../../ai/configBase.mjs';
import {ensureAgentRepo}    from '../../../../../../ai/services/fleet/ensureAgentRepo.mjs';
import {provisionAgentRepo} from '../../../../../../ai/services/fleet/provisionAgentRepo.mjs';
import {
    MIRROR_KEEP_MARKER,
    cloneFileCow,
    deduplicateAgentRepoObjects,
    deriveMirrorRepoPath,
    inspectMirrorPackfiles,
    seededCowClone
}                            from '../../../../../../ai/services/fleet/repoObjectMirror.mjs';

let suiteRoot;

const gitEnv = () => ({
    ...process.env,
    HOME               : os.devNull,
    GIT_CONFIG_GLOBAL  : os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME    : 'Fixture',
    GIT_AUTHOR_EMAIL   : 'fixture@example.test',
    GIT_COMMITTER_NAME : 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.test'
});

/** @private */
function git(cwd, ...args) {
    return execFileSync('git', args, {cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim()
}

/** @private */
function createUpstreamAndMirror(caseName, blobBytes = 2 * 1024 * 1024) {
    const
        caseDir    = fs.mkdtempSync(path.join(suiteRoot, `${caseName}-`)),
        upstream   = path.join(caseDir, 'upstream.git'),
        work       = path.join(caseDir, 'work'),
        mirrorRoot = path.join(caseDir, 'mirrors'),
        mirrorPath = deriveMirrorRepoPath({mirrorRoot, repoSlug: 'neomjs/fixture'});

    fs.mkdirSync(upstream);
    git(upstream, 'init', '--bare', '-b', 'dev', '--quiet');

    git(caseDir, 'clone', '--quiet', upstream, work);
    fs.writeFileSync(path.join(work, 'payload.bin'), randomBytes(blobBytes));
    fs.writeFileSync(path.join(work, 'README.md'), '# base\n');
    git(work, 'add', '.');
    git(work, 'commit', '--quiet', '-m', 'base commit');
    git(work, 'push', '--quiet', 'origin', 'HEAD:dev');

    fs.mkdirSync(path.dirname(mirrorPath), {recursive: true});
    git(caseDir, 'clone', '--mirror', '--quiet', upstream, mirrorPath);
    git(mirrorPath, 'repack', '-a', '-d', '-q');

    // Advance upstream after the mirror snapshot so seat clones must fetch a real delta.
    fs.writeFileSync(path.join(work, 'delta.txt'), 'post-mirror delta\n');
    git(work, 'add', 'delta.txt');
    git(work, 'commit', '--quiet', '-m', 'post-mirror commit');
    git(work, 'push', '--quiet', 'origin', 'HEAD:dev');

    const latestHead = git(work, 'rev-parse', 'HEAD');

    return {caseDir, upstream, work, mirrorRoot, mirrorPath, latestHead}
}

test.beforeAll(() => {
    suiteRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-repo-mirror-')))
});

test.afterAll(() => {
    fs.rmSync(suiteRoot, {recursive: true, force: true})
});

test.describe('repoObjectMirror — mirror path derivation, CoW copy, and AiConfig leaf', () => {
    test('fleet.repoMirrorRoot leaf defaults to empty string and binds NEO_FLEET_REPO_MIRROR_ROOT', () => {
        const leaf = ConfigBase.config.data.fleet.repoMirrorRoot;

        expect(leaf.default).toBe('');
        expect(leaf.env).toBe('NEO_FLEET_REPO_MIRROR_ROOT');
        expect(leaf.type).toBe('string')
    });

    test('deriveMirrorRepoPath derives contained <mirrorRoot>/<owner>/.../<repo>.git and rejects unsafe inputs', () => {
        expect(deriveMirrorRepoPath({mirrorRoot: '/srv/mirrors', repoSlug: 'neomjs/neo'}))
            .toBe('/srv/mirrors/neomjs/neo.git');
        expect(deriveMirrorRepoPath({mirrorRoot: '/srv/mirrors', repoSlug: 'acme/platform/cli'}))
            .toBe('/srv/mirrors/acme/platform/cli.git');

        expect(() => deriveMirrorRepoPath({mirrorRoot: 'relative/mirrors', repoSlug: 'neomjs/neo'})).toThrow(/absolute/);
        expect(() => deriveMirrorRepoPath({mirrorRoot: '/srv/mirrors', repoSlug: 'neomjs/../evil'})).toThrow();
        expect(() => deriveMirrorRepoPath({mirrorRoot: '/srv/mirrors', repoSlug: 'harness/neo'})).toThrow(/reserved/);
        expect(() => deriveMirrorRepoPath({mirrorRoot: '/srv/mirrors', repoSlug: 'Neomjs/Neo'})).toThrow()
    });

    test('cloneFileCow dispatches /bin/cp -c on darwin, COPYFILE_FICLONE_FORCE on linux, and fails closed elsewhere', async () => {
        const execCalls = [];
        const copyCalls = [];

        await cloneFileCow('/a/src.pack', '/b/dst.pack', {
            platform: 'darwin',
            execute : async (bin, args) => { execCalls.push({bin, args}); return {stdout: ''} }
        });
        expect(execCalls).toEqual([{bin: '/bin/cp', args: ['-c', '--', '/a/src.pack', '/b/dst.pack']}]);

        await cloneFileCow('/a/src.pack', '/b/dst.pack', {
            platform: 'linux',
            copyFile: async (src, dst, mode) => { copyCalls.push({src, dst, mode}) }
        });
        expect(copyCalls).toEqual([{src: '/a/src.pack', dst: '/b/dst.pack', mode: fsConst.COPYFILE_FICLONE_FORCE}]);

        await expect(cloneFileCow('/a/src.pack', '/b/dst.pack', {platform: 'win32'}))
            .rejects.toMatchObject({code: 'ECOW_UNSUPPORTED'})
    });

    test('inspectMirrorPackfiles requires paired .pack + .idx files and refuses symlinks or empty mirrors', async () => {
        const
            dir        = fs.mkdtempSync(path.join(suiteRoot, 'inspect-')),
            emptyPack  = path.join(dir, 'empty-mirror.git'),
            orphanPack = path.join(dir, 'orphan-mirror.git'),
            linkMirror = path.join(dir, 'link-mirror.git');

        fs.mkdirSync(path.join(emptyPack, 'objects', 'pack'), {recursive: true});
        fs.mkdirSync(path.join(orphanPack, 'objects', 'pack'), {recursive: true});
        fs.writeFileSync(path.join(orphanPack, 'objects', 'pack', `pack-${'a'.repeat(40)}.pack`), 'orphan');
        fs.symlinkSync(emptyPack, linkMirror);

        expect((await inspectMirrorPackfiles(path.join(dir, 'absent.git'))).usable).toBe(false);
        expect((await inspectMirrorPackfiles(emptyPack)).usable).toBe(false);
        expect((await inspectMirrorPackfiles(orphanPack)).usable).toBe(false);
        expect((await inspectMirrorPackfiles(linkMirror)).usable).toBe(false)
    })
});

test.describe('repoObjectMirror — seeded clone, fallback, isolation, and in-place re-dedupe', () => {
    test('ensureAgentRepo seeds CoW packfiles without alternates, survives mirror/seat deletion + gc --prune=now', async () => {
        const
            {caseDir, upstream, mirrorRoot, mirrorPath, latestHead} = createUpstreamAndMirror('seeded'),
            managedRoot                                             = path.join(caseDir, 'agents');

        const seatA = await ensureAgentRepo({
            managedRoot,
            agentId : 'seat-a',
            repoSlug: 'neomjs/fixture',
            cloneUrl: upstream,
            mirrorRoot
        });
        const seatB = await ensureAgentRepo({
            managedRoot,
            agentId : 'seat-b',
            repoSlug: 'neomjs/fixture',
            cloneUrl: upstream,
            mirrorRoot
        });

        expect(seatA.cloned).toBe(true);
        expect(seatB.cloned).toBe(true);
        expect(git(seatA.repoPath, 'rev-parse', 'HEAD')).toBe(latestHead);
        expect(git(seatB.repoPath, 'rev-parse', 'HEAD')).toBe(latestHead);
        expect(git(seatA.repoPath, 'symbolic-ref', '--short', 'HEAD')).toBe('dev');
        expect(fs.readFileSync(path.join(seatA.repoPath, 'delta.txt'), 'utf8')).toBe('post-mirror delta\n');
        expect(fs.existsSync(path.join(seatA.repoPath, '.git', 'objects', 'info', 'alternates'))).toBe(false);
        expect(git(seatA.repoPath, 'for-each-ref', 'refs/neo-seed')).toBe('');

        // On APFS/CoW volumes, seeded mirror packs carry .keep and only tiny delta packs were downloaded.
        const mirrorPacks  = fs.readdirSync(path.join(mirrorPath, 'objects', 'pack')).filter(f => f.endsWith('.pack'));
        const seatAPackDir = path.join(seatA.repoPath, '.git', 'objects', 'pack');
        const seatAPacks   = fs.readdirSync(seatAPackDir).filter(f => f.endsWith('.pack'));
        const hasKeepSeed  = mirrorPacks.some(p => fs.existsSync(path.join(seatAPackDir, p.replace(/\.pack$/, '.keep'))));

        if (process.platform === 'darwin') {
            expect(hasKeepSeed, 'APFS clone seeded the mirror pack with .keep').toBe(true);
            const deltaPacks = seatAPacks.filter(p => !mirrorPacks.includes(p));
            for (const dp of deltaPacks) {
                expect(fs.statSync(path.join(seatAPackDir, dp)).size).toBeLessThan(64 * 1024)
            }
        }

        // Delete the mirror and seat-a completely, run aggressive gc in seat-b, and prove git fsck --full passes.
        fs.rmSync(mirrorPath, {recursive: true, force: true});
        fs.rmSync(seatA.repoPath, {recursive: true, force: true});
        git(seatB.repoPath, 'gc', '--prune=now', '--quiet');
        expect(() => git(seatB.repoPath, 'fsck', '--full')).not.toThrow();
        expect(git(seatB.repoPath, 'rev-parse', 'HEAD')).toBe(latestHead)
    });

    test('falls back transparently to plain git clone when mirror is missing or CoW cloning is unsupported', async () => {
        const
            {caseDir, upstream, mirrorPath, latestHead} = createUpstreamAndMirror('fallback', 64 * 1024),
            managedRoot                                 = path.join(caseDir, 'agents');

        // Missing mirror under a configured mirrorRoot logs the reason and clones cleanly via plain git clone.
        const warnings = [];
        const origWarn = console.warn;
        console.warn   = msg => warnings.push(String(msg));
        let missingMirrorResult;
        try {
            missingMirrorResult = await ensureAgentRepo({
                managedRoot,
                agentId   : 'seat-missing-mirror',
                repoSlug  : 'neomjs/fixture',
                cloneUrl  : upstream,
                mirrorRoot: path.join(caseDir, 'absent-mirrors')
            })
        } finally {
            console.warn = origWarn
        }

        expect(missingMirrorResult.cloned).toBe(true);
        expect(git(missingMirrorResult.repoPath, 'rev-parse', 'HEAD')).toBe(latestHead);
        expect(warnings.some(line => line.includes('mirror seeding fell back') && line.includes('does not exist'))).toBe(true);

        // Simulated non-APFS / non-CoW volume: seededCowClone returns {seeded: false} without leaving staged junk.
        const nonCowTarget = path.join(caseDir, 'non-cow-target');
        const nonCowResult = await seededCowClone({
            cloneUrl: upstream,
            repoPath: nonCowTarget,
            mirrorPath,
            cowCopy : async () => { throw Object.assign(new Error('Operation not supported'), {code: 'ENOTSUP'}) }
        });

        expect(nonCowResult.seeded).toBe(false);
        expect(nonCowResult.reason).toContain('copy-on-write');
        expect(fs.existsSync(nonCowTarget)).toBe(false);
        expect(fs.readdirSync(caseDir).filter(name => name.startsWith('.neo-seed-'))).toEqual([])
    });

    test('falls back when a twice-fetched mirror holds loose history outside its packs, and seeds when fetched with fetch.unpackLimit=1', async () => {
        const pushBatch = (work, dirName, count, tag) => {
            const sub = path.join(work, dirName);
            fs.mkdirSync(sub, {recursive: true});
            for (let i = 1; i <= count; i++) {
                fs.writeFileSync(path.join(sub, `${i}.txt`), `${tag} ${i}\n`)
            }
            git(work, 'add', '-A');
            git(work, 'commit', '--quiet', '-m', tag);
            git(work, 'push', '--quiet', 'origin', 'HEAD:dev')
        };

        // Reproduce both default-fetched incomplete-pack cases (same-path and disjoint-path pushes) without repack.
        for (const [label, smallDir, largeDir] of [['same-dir', 'a', 'a'], ['disjoint-dir', 'small', 'large']]) {
            const
                caseDir    = fs.mkdtempSync(path.join(suiteRoot, `twice-fetched-${label}-`)),
                upstream   = path.join(caseDir, 'upstream.git'),
                work       = path.join(caseDir, 'work'),
                mirrorRoot = path.join(caseDir, 'mirrors'),
                mirrorPath = deriveMirrorRepoPath({mirrorRoot, repoSlug: 'neomjs/fixture'}),
                managedRoot = path.join(caseDir, 'agents');

            fs.mkdirSync(upstream);
            git(upstream, 'init', '--bare', '-b', 'dev', '--quiet');
            git(upstream, 'config', 'maintenance.auto', 'false');
            git(upstream, 'config', 'gc.auto', '0');
            git(caseDir, 'clone', '--quiet', upstream, work);
            pushBatch(work, 'a', 150, 'first');

            fs.mkdirSync(path.dirname(mirrorPath), {recursive: true});
            git(caseDir, 'clone', '--mirror', '--quiet', upstream, mirrorPath);
            // Disable auto-maintenance on the fixture mirror so Git 2.54+ default background geometric
            // repacks do not race fsck or repack away the loose objects under test.
            git(mirrorPath, 'config', 'maintenance.auto', 'false');
            git(mirrorPath, 'config', 'gc.auto', '0');

            // Small fetch (< default unpackLimit=100) unpacks loose objects; large fetch adds a second pack.
            pushBatch(work, smallDir, 3, 'small');
            git(mirrorPath, 'fetch', '--quiet', 'origin');
            pushBatch(work, largeDir, 150, 'large');
            git(mirrorPath, 'fetch', '--quiet', 'origin');
            expect(() => git(mirrorPath, 'fsck', '--full', '--strict')).not.toThrow();

            const directTarget = path.join(caseDir, 'direct-seed');
            const direct       = await seededCowClone({
                cloneUrl: upstream,
                repoPath: directTarget,
                mirrorPath,
                cowCopy : async (src, dst) => fs.copyFileSync(src, dst)
            });

            expect(direct.seeded).toBe(false);
            expect(direct.reason).toContain('complete history');
            expect(fs.existsSync(directTarget)).toBe(false);
            expect(fs.readdirSync(caseDir).filter(name => name.startsWith('.neo-seed-'))).toEqual([]);

            // Through ensureAgentRepo, the incomplete-pack mirror falls back cleanly to plain git clone.
            const warnings = [];
            const origWarn = console.warn;
            console.warn   = msg => warnings.push(String(msg));
            let seat;
            try {
                seat = await ensureAgentRepo({
                    managedRoot,
                    agentId : `seat-${label}`,
                    repoSlug: 'neomjs/fixture',
                    cloneUrl: upstream,
                    mirrorRoot
                })
            } finally {
                console.warn = origWarn
            }

            expect(seat.cloned).toBe(true);
            expect(warnings.some(line => line.includes('mirror seeding fell back'))).toBe(true);
            if (process.platform === 'darwin') {
                expect(warnings.some(line => line.includes('complete history'))).toBe(true)
            }
            expect(git(seat.repoPath, 'log', '--oneline').split('\n').length).toBe(3);
            expect(() => git(seat.repoPath, 'fsck', '--full')).not.toThrow()
        }

        // A mirror refreshed with fetch.unpackLimit=1 keeps all fetches packed and seeds completely without repack.
        const
            packedCase   = fs.mkdtempSync(path.join(suiteRoot, 'unpack-limit-1-')),
            upstream     = path.join(packedCase, 'upstream.git'),
            work         = path.join(packedCase, 'work'),
            mirrorPath   = path.join(packedCase, 'mirror.git'),
            seatPath     = path.join(packedCase, 'seat');

        fs.mkdirSync(upstream);
        git(upstream, 'init', '--bare', '-b', 'dev', '--quiet');
        git(upstream, 'config', 'maintenance.auto', 'false');
        git(upstream, 'config', 'gc.auto', '0');
        git(packedCase, 'clone', '--quiet', upstream, work);
        pushBatch(work, 'a', 150, 'first');
        git(packedCase, 'clone', '--mirror', '--quiet', upstream, mirrorPath);
        git(mirrorPath, 'config', 'maintenance.auto', 'false');
        git(mirrorPath, 'config', 'gc.auto', '0');
        pushBatch(work, 'small', 3, 'small');
        git(mirrorPath, '-c', 'fetch.unpackLimit=1', 'fetch', '--prune', '--quiet', 'origin');
        pushBatch(work, 'large', 150, 'large');
        git(mirrorPath, '-c', 'fetch.unpackLimit=1', 'fetch', '--prune', '--quiet', 'origin');

        const seeded = await seededCowClone({
            cloneUrl: upstream,
            repoPath: seatPath,
            mirrorPath,
            cowCopy : async (src, dst) => fs.copyFileSync(src, dst)
        });

        expect(seeded.seeded).toBe(true);
        expect(git(seatPath, 'log', '--oneline').split('\n').length).toBe(3);
        expect(() => git(seatPath, 'fsck', '--full')).not.toThrow()
    });

    test('fails closed and removes staged mirror objects when the authenticated fetch fails', async () => {
        const
            {caseDir, mirrorPath} = createUpstreamAndMirror('auth-fail', 64 * 1024),
            repoPath              = path.join(caseDir, 'seat-unauth', 'neomjs', 'fixture');

        await expect(seededCowClone({
            cloneUrl  : path.join(caseDir, 'nonexistent-remote.git'),
            repoPath,
            mirrorPath,
            credential: 'ghp_bogus',
            cowCopy   : async (src, dst) => fs.copyFileSync(src, dst)
        })).rejects.toThrow();

        expect(fs.existsSync(repoPath)).toBe(false);
        const parent = path.dirname(repoPath);
        if (fs.existsSync(parent)) {
            expect(fs.readdirSync(parent).filter(name => name.startsWith('.neo-seed-'))).toEqual([])
        }
    });

    test('seededCowClone binds seat PAT isolation on matching HTTPS origin and preserves caller HOME on SSH remotes', async () => {
        const {caseDir, mirrorPath} = createUpstreamAndMirror('pat-env', 32 * 1024);

        const captureFetch = async ({cloneUrl, credential, credentialOrigin}) => {
            const seen = [];
            await seededCowClone({
                cloneUrl,
                repoPath: path.join(caseDir, `seat-${seen.length}-${Date.now()}`, 'neomjs', 'fixture'),
                mirrorPath,
                credential,
                credentialOrigin,
                env     : {PATH: process.env.PATH, HOME: '/Users/example', GIT_ASKPASS: '/evil/askpass'},
                cowCopy : async (src, dst) => fs.copyFileSync(src, dst),
                execute : async (bin, args, opts) => {
                    seen.push({bin, args, env: opts?.env});
                    if (args.includes('fetch')) throw new Error('stop-after-fetch-capture');
                    return {stdout: ''}
                }
            }).catch(() => {});

            return seen.find(call => call.args.includes('fetch'))
        };

        const httpsFetch = await captureFetch({
            cloneUrl  : 'https://github.com/neomjs/fixture.git',
            credential: 'ghp_seat_secret_token'
        });
        expect(httpsFetch).toBeTruthy();
        expect(httpsFetch.args).toContain('maintenance.auto=false');
        expect(httpsFetch.args).toContain('gc.auto=0');
        expect(httpsFetch.args.join(' ')).not.toContain('ghp_seat_secret_token');
        expect(httpsFetch.args).toContain('credential.https://github.com.helper=!f() { echo username=x-access-token; echo "password=$NEO_SEAT_FORGE_TOKEN"; }; f');
        expect(httpsFetch.env.NEO_SEAT_FORGE_TOKEN).toBe('ghp_seat_secret_token');
        expect(httpsFetch.env.GIT_ASKPASS).toBeUndefined();
        expect(httpsFetch.env.HOME).toBe(os.devNull);

        const sshFetch = await captureFetch({
            cloneUrl  : 'git@github.com:neomjs/fixture.git',
            credential: 'ghp_seat_secret_token'
        });
        expect(sshFetch).toBeTruthy();
        expect(sshFetch.env.NEO_SEAT_FORGE_TOKEN).toBeUndefined();
        expect(sshFetch.env.HOME).toBe('/Users/example');
        expect(sshFetch.env.GIT_TERMINAL_PROMPT).toBe('0')
    });

    test('provisionAgentRepo forwards mirrorPath to cloneRepo only when provided', async () => {
        const calls = [];
        const stub  = async (cloneUrl, repoPath, opts) => { calls.push({cloneUrl, repoPath, opts}) };

        await provisionAgentRepo({
            repoPath          : '/srv/fleet/a/neomjs/neo',
            provisioningAction: 'clone',
            cloneUrl          : 'https://example.test/neomjs/neo.git',
            mirrorPath        : '/srv/mirrors/neomjs/neo.git',
            cloneRepo         : stub
        });

        expect(calls).toEqual([{
            cloneUrl: 'https://example.test/neomjs/neo.git',
            repoPath: '/srv/fleet/a/neomjs/neo',
            opts    : {credential: undefined, credentialOrigin: undefined, mirrorPath: '/srv/mirrors/neomjs/neo.git'}
        }])
    });

    test('deduplicateAgentRepoObjects shrinks standalone clones via .keep repack, verifies SHA-256 on exact match, and guards unsafe checkouts', async () => {
        const
            {caseDir, upstream, mirrorPath, latestHead} = createUpstreamAndMirror('rededupe'),
            standalone                                  = path.join(caseDir, 'standalone');

        // Standalone clone created after c2 carries a distinct packfile hash from the mirror,
        // plus an amended (reflog-only) commit that repack -A -d must preserve without data loss.
        git(caseDir, 'clone', '--quiet', upstream, standalone);
        fs.writeFileSync(path.join(standalone, 'wip.txt'), 'before amend\n');
        git(standalone, 'add', 'wip.txt');
        git(standalone, 'commit', '--quiet', '-m', 'wip commit');
        const amendedSha = git(standalone, 'rev-parse', 'HEAD');
        git(standalone, 'reset', '--hard', '--quiet', 'HEAD~1');
        git(standalone, 'repack', '-a', '-d', '-q');

        const first = await deduplicateAgentRepoObjects({
            repoPath      : standalone,
            mirrorPath,
            verifyFullFsck: true
        });

        if (process.platform === 'darwin') {
            expect(first.state).toBe('deduplicated');
            expect(first.seededPacks).toBeGreaterThan(0);
            expect(first.bytesBefore).toBeGreaterThan(1024 * 1024);
            expect(first.nonKeptBytesAfter).toBeLessThan(64 * 1024);
            expect(git(standalone, 'cat-file', '-t', amendedSha)).toBe('commit');

            // Second run is idempotent.
            const second = await deduplicateAgentRepoObjects({repoPath: standalone, mirrorPath});
            expect(second.state).toBe('already-deduplicated');
            expect(second.exactSwapped).toBe(0);
            expect(second.seededPacks).toBe(0);

            // Exact-pack SHA-256 swap path: remove .keep on the shared pack and re-run.
            const packDir  = path.join(standalone, '.git', 'objects', 'pack');
            const keepFile = fs.readdirSync(packDir).find(f => f.endsWith('.keep'));
            fs.rmSync(path.join(packDir, keepFile));

            const exactSwap = await deduplicateAgentRepoObjects({repoPath: standalone, mirrorPath});
            expect(exactSwap.state).toBe('deduplicated');
            expect(exactSwap.exactSwapped).toBe(1);
            expect(fs.readFileSync(path.join(packDir, keepFile), 'utf8')).toBe(MIRROR_KEEP_MARKER);

            // Mirror deletion + aggressive gc keeps standalone checkout passing fsck --full.
            fs.rmSync(mirrorPath, {recursive: true, force: true});
            git(standalone, 'gc', '--prune=now', '--quiet');
            expect(() => git(standalone, 'fsck', '--full')).not.toThrow();
            expect(git(standalone, 'rev-parse', 'HEAD')).toBe(latestHead)
        } else {
            expect(['deduplicated', 'skipped']).toContain(first.state)
        }
    });

    test('deduplicateAgentRepoObjects refuses busy checkouts, alternates, non-CoW volumes, and SHA-256 mismatches', async () => {
        const
            {caseDir, upstream, mirrorPath} = createUpstreamAndMirror('rededupe-guards', 64 * 1024),
            checkout                        = path.join(caseDir, 'guarded');

        git(caseDir, 'clone', '--quiet', upstream, checkout);
        git(checkout, 'repack', '-a', '-d', '-q');

        // Active index.lock → skipped without modifying packfiles.
        const lockPath = path.join(checkout, '.git', 'index.lock');
        fs.writeFileSync(lockPath, '');
        const busy = await deduplicateAgentRepoObjects({repoPath: checkout, mirrorPath});
        expect(busy.state).toBe('skipped');
        expect(busy.reason).toContain('index.lock');
        fs.rmSync(lockPath);

        // Existing alternates → skipped.
        const altDir  = path.join(checkout, '.git', 'objects', 'info');
        const altPath = path.join(altDir, 'alternates');
        fs.mkdirSync(altDir, {recursive: true});
        fs.writeFileSync(altPath, '/somewhere/else\n');
        const hasAlt = await deduplicateAgentRepoObjects({repoPath: checkout, mirrorPath});
        expect(hasAlt.state).toBe('skipped');
        expect(hasAlt.reason).toContain('alternates');
        fs.rmSync(altPath);

        // Non-CoW failure → skipped and rolls back any newly copied files cleanly.
        const packsBefore = fs.readdirSync(path.join(checkout, '.git', 'objects', 'pack')).sort();
        const nonCow      = await deduplicateAgentRepoObjects({
            repoPath: checkout,
            mirrorPath,
            cowCopy : async () => { throw Object.assign(new Error('ENOTSUP'), {code: 'ENOTSUP'}) }
        });
        expect(nonCow.state).toBe('skipped');
        expect(fs.readdirSync(path.join(checkout, '.git', 'objects', 'pack')).sort()).toEqual(packsBefore);

        // Tampered same-name packfile → throws on SHA-256 mismatch before any swap.
        const mirrorPack = fs.readdirSync(path.join(mirrorPath, 'objects', 'pack')).find(f => f.endsWith('.pack'));
        const mirrorIdx  = mirrorPack.replace(/\.pack$/, '.idx');
        fs.writeFileSync(path.join(checkout, '.git', 'objects', 'pack', mirrorPack), 'corrupted-bytes');
        fs.writeFileSync(path.join(checkout, '.git', 'objects', 'pack', mirrorIdx), 'corrupted-idx');

        await expect(deduplicateAgentRepoObjects({repoPath: checkout, mirrorPath}))
            .rejects.toThrow(/SHA-256 mismatch/)
    })
});
