import {test, expect} from '@playwright/test';
import fsExtra        from 'fs-extra';
import fs             from 'node:fs';
import fsPromises     from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';

import {lifecycleGuardPath}                 from '../../../../../../ai/daemons/shared/lifecycleGuard.mjs';
import {withFileMutex, withSyncTryFileLock} from '../../../../../../ai/services/shared/fileMutex.mjs';

/**
 * @summary Contract suite for `withFileMutex` and `withSyncTryFileLock`.
 */
test.describe('ai/services/shared/fileMutex', () => {
    let dir, targetPath;

    const noSleep = async () => {};

    test.beforeEach(async () => {
        dir        = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'neo-file-mutex-'));
        targetPath = path.join(dir, 'resource.jsonl')
    });

    test.afterEach(async () => {
        await fsPromises.rm(dir, {recursive: true, force: true})
    });

    const lockPath = () => `${targetPath}.lock`;

    test('timeout modes: throw, run-unlocked, and skip', async () => {
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, startedAt: 1000}), 'utf8');

        let   clock    = 1000;
        const baseOpts = {
            pid             : 1234,
            now             : () => clock,
            sleep           : async ms => { clock += ms },
            isAlive         : () => true,
            acquireTimeoutMs: 30,
            retryIntervalMs : 15
        };

        await expect(withFileMutex(targetPath, async () => 'never', {
            ...baseOpts,
            onTimeout          : 'throw',
            timeoutErrorMessage: 'custom timeout failure'
        })).rejects.toThrow('custom timeout failure');

        clock = 1000;
        const unlocked = await withFileMutex(targetPath, async () => 'ran-unlocked', {
            ...baseOpts,
            onTimeout: 'run-unlocked'
        });

        expect(unlocked).toEqual({result: 'ran-unlocked', locked: false});

        clock = 1000;
        let   invoked = false;
        const skipped = await withFileMutex(targetPath, async () => {
            invoked = true;
            return 'should-not-run'
        }, {
            ...baseOpts,
            onTimeout: 'skip'
        });

        expect(invoked).toBe(false);
        expect(skipped).toEqual({result: undefined, locked: false})
    });

    test('dead-PID reclaim vs live-PID refusal, TTL reclaim vs fresh hold, and corrupt policies', async () => {
        // Dead PID is reclaimed
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, startedAt: 1000}), 'utf8');
        const deadReclaim = await withFileMutex(targetPath, async () => 'ok-dead', {
            pid: 1234, now: () => 1000, isAlive: () => false, sleep: noSleep
        });

        expect(deadReclaim).toEqual({result: 'ok-dead', locked: true});

        // Live PID with ttlMs: null is refused even when startedAt is old
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, startedAt: 0}), 'utf8');
        let clock = 10_000;
        await expect(withFileMutex(targetPath, async () => 'no', {
            pid             : 1234,
            now             : () => clock,
            sleep           : async ms => { clock += ms },
            isAlive         : () => true,
            ttlMs           : null,
            acquireTimeoutMs: 20,
            retryIntervalMs : 10,
            onTimeout       : 'throw'
        })).rejects.toThrow(/could not acquire/);

        // Fresh PID under ttlMs is held
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, startedAt: 9500}), 'utf8');
        clock = 10_000;
        const freshHold = await withFileMutex(targetPath, async () => 'skipped', {
            pid             : 1234,
            now             : () => clock,
            sleep           : async ms => { clock += ms },
            isAlive         : () => true,
            ttlMs           : 1000,
            acquireTimeoutMs: 20,
            retryIntervalMs : 10,
            onTimeout       : 'skip'
        });

        expect(freshHold).toEqual({result: undefined, locked: false});

        // Expired TTL is reclaimed even while PID is alive
        const ttlReclaim = await withFileMutex(targetPath, async () => 'ok-ttl', {
            pid    : 1234,
            now    : () => 12_000,
            isAlive: () => true,
            ttlMs  : 1000,
            sleep  : noSleep
        });

        expect(ttlReclaim).toEqual({result: 'ok-ttl', locked: true});

        // Corrupt lock: fail-closed leaves bytes intact; reclaim replaces it
        await fsPromises.writeFile(lockPath(), '{corrupt', 'utf8');
        clock = 1000;
        await expect(withFileMutex(targetPath, async () => 'no', {
            now             : () => clock,
            sleep           : async ms => { clock += ms },
            acquireTimeoutMs: 15,
            retryIntervalMs : 10,
            onCorrupt       : 'fail-closed',
            onTimeout       : 'throw'
        })).rejects.toThrow();
        expect(await fsPromises.readFile(lockPath(), 'utf8')).toBe('{corrupt');

        const corruptReclaimed = await withFileMutex(targetPath, async () => 'ok-corrupt', {
            now      : () => 1000,
            sleep    : noSleep,
            onCorrupt: 'reclaim'
        });

        expect(corruptReclaimed).toEqual({result: 'ok-corrupt', locked: true})
    });

    test('same-PID TTL reclaim release fence prevents Writer A from unlinking Writer B lock', async () => {
        let clock = 1000;
        let releaseWriterA;
        let markWriterAEntered;
        const writerAEntered = new Promise(resolve => { markWriterAEntered = resolve });

        const writerAPromise = withFileMutex(targetPath, async () => {
            const donePromise = new Promise(done => { releaseWriterA = done });
            markWriterAEntered();
            await donePromise;
            return 'a-done'
        }, {
            pid    : 5555,
            token  : 'token-a',
            now    : () => clock,
            ttlMs  : 500,
            isAlive: () => true,
            sleep  : noSleep
        });

        await writerAEntered;

        // Advance past ttlMs so Writer B with the SAME pid reclaims Writer A's lock
        clock = 2000;
        let writerBHeldDuringFn = false;

        const writerBResult = await withFileMutex(targetPath, async () => {
            // Writer A finishes and runs its finally release while Writer B holds the lock
            releaseWriterA();
            await writerAPromise;

            const raw = await fsPromises.readFile(lockPath(), 'utf8');
            writerBHeldDuringFn = JSON.parse(raw).token === 'token-b';
            return 'b-done'
        }, {
            pid    : 5555,
            token  : 'token-b',
            now    : () => clock,
            ttlMs  : 500,
            isAlive: () => true,
            sleep  : noSleep
        });

        expect(writerBResult).toEqual({result: 'b-done', locked: true});
        expect(writerBHeldDuringFn).toBe(true);
        expect(fs.existsSync(lockPath())).toBe(false)
    });

    test('acquireTimeoutMs === 0 acts as a non-blocking single-try lock', async () => {
        const freeResult = await withFileMutex(targetPath, async () => 'acquired', {
            acquireTimeoutMs: 0,
            onTimeout       : 'skip'
        });

        expect(freeResult).toEqual({result: 'acquired', locked: true});

        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, startedAt: 1000}), 'utf8');
        let sleepCalls = 0;

        const heldResult = await withFileMutex(targetPath, async () => 'never', {
            acquireTimeoutMs: 0,
            isAlive         : () => true,
            onTimeout       : 'skip',
            sleep           : async () => { sleepCalls += 1 }
        });

        expect(heldResult).toEqual({result: undefined, locked: false});
        expect(sleepCalls).toBe(0)
    });

    test('non-finite startedAt under ttlMs honors onCorrupt policy', async () => {
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, startedAt: 'bad'}), 'utf8');

        let   clock      = 1000;
        const failClosed = await withFileMutex(targetPath, async () => 'never', {
            now             : () => clock,
            sleep           : async ms => { clock += ms },
            isAlive         : () => true,
            ttlMs           : 10,
            onCorrupt       : 'fail-closed',
            onTimeout       : 'skip',
            acquireTimeoutMs: 15,
            retryIntervalMs : 10
        });

        expect(failClosed).toEqual({result: undefined, locked: false});

        const reclaimed = await withFileMutex(targetPath, async () => 'reclaimed', {
            now      : () => 1000,
            sleep    : noSleep,
            isAlive  : () => true,
            ttlMs    : 10,
            onCorrupt: 'reclaim'
        });

        expect(reclaimed).toEqual({result: 'reclaimed', locked: true})
    });

    test('onReleaseError throws on non-ENOENT release failure and ignores ENOENT', async () => {
        const enoentFs = {
            ...fsPromises,
            readFile: async () => {
                const e = new Error('gone');
                e.code = 'ENOENT';
                throw e
            }
        };

        await expect(withFileMutex(targetPath, async () => 'ok', {
            fs            : enoentFs,
            onReleaseError: 'throw'
        })).resolves.toEqual({result: 'ok', locked: true});

        const epermFs = {
            ...fsPromises,
            unlink: async () => {
                const e = new Error('denied');
                e.code = 'EPERM';
                throw e
            }
        };

        await expect(withFileMutex(path.join(dir, 'eperm-throw.jsonl'), async () => 'ok', {
            fs            : epermFs,
            onReleaseError: 'throw'
        })).rejects.toThrow('denied');

        await expect(withFileMutex(path.join(dir, 'eperm-ignore.jsonl'), async () => 'ok', {
            fs            : epermFs,
            onReleaseError: 'ignore'
        })).resolves.toEqual({result: 'ok', locked: true})
    });

    test('onClaimError runs unlocked or rethrows non-EEXIST errors and reclaimDeadPid=false holds dead PIDs', async () => {
        const eaccesFs = {
            ...fsPromises,
            writeFile: async () => {
                const e = new Error('no perm');
                e.code = 'EACCES';
                throw e
            }
        };

        await expect(withFileMutex(targetPath, async () => 'no', {
            fs          : eaccesFs,
            onClaimError: 'throw'
        })).rejects.toThrow('no perm');

        const warnings = [];
        const unlocked = await withFileMutex(targetPath, async () => 'ran-unlocked', {
            fs          : eaccesFs,
            onClaimError: 'run-unlocked',
            log         : (level, msg) => warnings.push({level, msg})
        });

        expect(unlocked).toEqual({result: 'ran-unlocked', locked: false});
        expect(warnings).toHaveLength(1);

        // reclaimDeadPid: false refuses to reclaim a dead PID
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, startedAt: 1000}), 'utf8');
        const noDeadReclaim = await withFileMutex(targetPath, async () => 'never', {
            acquireTimeoutMs: 0,
            isAlive         : () => false,
            reclaimDeadPid  : false,
            onTimeout       : 'skip'
        });

        expect(noDeadReclaim).toEqual({result: undefined, locked: false})
    });

    test('withSyncTryFileLock bypasses when apply=false, refuses busy on EEXIST, and cleans up on return and throw', () => {
        const dataDir  = path.join(dir, 'sync-root');
        const syncLock = path.join(dataDir, 'service.lock');

        // apply: false runs fn without creating directory or lockfile
        expect(withSyncTryFileLock({
            dataDir,
            lockPath  : syncLock,
            apply     : false,
            busyReason: 'busy',
            fn        : () => 'dry-run'
        })).toBe('dry-run');
        expect(fs.existsSync(dataDir)).toBe(false);

        // Normal execution creates lock during fn and cleans up after return
        const okResult = withSyncTryFileLock({
            dataDir,
            lockPath  : syncLock,
            busyReason: 'busy',
            fn        : () => {
                expect(fs.existsSync(syncLock)).toBe(true);
                return {ok: true}
            }
        });

        expect(okResult).toEqual({ok: true});
        expect(fs.existsSync(syncLock)).toBe(false);

        // Cleanup also runs on throw
        expect(() => withSyncTryFileLock({
            dataDir,
            lockPath  : syncLock,
            busyReason: 'busy',
            fn        : () => { throw new Error('boom') }
        })).toThrow('boom');
        expect(fs.existsSync(syncLock)).toBe(false);

        // Pre-existing lock returns busy refusal
        fs.writeFileSync(syncLock, 'held');
        expect(withSyncTryFileLock({
            dataDir,
            lockPath  : syncLock,
            busyReason: 'another holder is active',
            fn        : () => 'never'
        })).toEqual({ok: false, refused: 'busy', reason: 'another holder is active'})
    });

    test('release lifecycle guard serializes concurrent reclaim and aborts if evicted inside check-to-delete window', async () => {
        // Part 1: live release guard blocks Writer B until Writer A finishes its check-to-unlink transition.
        let clock = 1000;
        let markInReleaseWindow;
        let allowReleaseFinish;
        const inReleaseWindow = new Promise(resolve => { markInReleaseWindow = resolve });
        const releaseFinish   = new Promise(resolve => { allowReleaseFinish = resolve });

        let   releaseReadHooked    = false;
        const pauseOnReleaseReadFs = {
            ...fsExtra,
            async readFile(p, enc) {
                const raw = await fsExtra.readFile(p, enc);

                if (p === lockPath() && !releaseReadHooked) {
                    releaseReadHooked = true;
                    markInReleaseWindow();
                    await releaseFinish
                }

                return raw
            }
        };

        const writerAPromise = withFileMutex(targetPath, async () => 'a-done', {
            pid    : 5555,
            token  : 'token-a',
            now    : () => clock,
            ttlMs  : 50,
            isAlive: () => true,
            fs     : pauseOnReleaseReadFs,
            sleep  : noSleep
        });

        await inReleaseWindow;

        // Advance past ttlMs while Writer A sits inside the release guard between read and unlink.
        clock = 2000;
        let writerBEntered = false;
        let writerBToken   = null;

        const writerBPromise = withFileMutex(targetPath, async () => {
            writerBEntered = true;
            writerBToken   = JSON.parse(await fsPromises.readFile(lockPath(), 'utf8')).token;
            return 'b-done'
        }, {
            pid    : 5555,
            token  : 'token-b',
            now    : () => clock,
            ttlMs  : 50,
            isAlive: () => true,
            sleep  : noSleep
        });

        await new Promise(resolve => setTimeout(resolve, 45));
        expect(writerBEntered).toBe(false);
        expect(JSON.parse(await fsPromises.readFile(lockPath(), 'utf8')).token).toBe('token-a');

        allowReleaseFinish();
        expect(await writerAPromise).toEqual({result: 'a-done', locked: true});
        expect(await writerBPromise).toEqual({result: 'b-done', locked: true});
        expect(writerBEntered).toBe(true);
        expect(writerBToken).toBe('token-b');
        expect(fs.existsSync(lockPath())).toBe(false);

        // Part 2: if Writer A's release guard IS evicted mid-window, verifyLifecycleGuardOwnership
        // returns false and prevents Writer A from unlinking Writer B's replacement lock.
        clock = 1000;
        let markEvictionWindow;
        let resumeEvictedA;
        const evictionWindow = new Promise(resolve => { markEvictionWindow = resolve });
        const resumeA        = new Promise(resolve => { resumeEvictedA = resolve });

        let   evictionHooked      = false;
        const pauseBeforeVerifyFs = {
            ...fsExtra,
            async readFile(p, enc) {
                const raw = await fsExtra.readFile(p, enc);

                if (p === lockPath() && !evictionHooked) {
                    evictionHooked = true;
                    markEvictionWindow();
                    await resumeA
                }

                return raw
            }
        };

        const evictedAPromise = withFileMutex(targetPath, async () => 'a-stalled', {
            pid              : 5555,
            token            : 'token-a-evict',
            now              : () => clock,
            ttlMs            : 50,
            guardStaleAfterMs: 30,
            isAlive          : () => true,
            fs               : pauseBeforeVerifyFs,
            sleep            : noSleep
        });

        await evictionWindow;

        // Age the guard owner token past guardStaleAfterMs so Writer B steals the guard + replaces lockPath.
        const guardDir   = lifecycleGuardPath(lockPath());
        const ownerFiles = await fsPromises.readdir(guardDir);
        const past       = new Date(Date.now() - 5000);

        for (const name of ownerFiles) {
            await fsPromises.utimes(path.join(guardDir, name), past, past)
        }

        clock = 2000;
        let successorTokenAfterResume = null;

        const successorResult = await withFileMutex(targetPath, async () => {
            resumeEvictedA();
            await evictedAPromise;
            successorTokenAfterResume = JSON.parse(await fsPromises.readFile(lockPath(), 'utf8')).token;
            return 'b-survived'
        }, {
            pid              : 5555,
            token            : 'token-b-evict',
            now              : () => clock,
            ttlMs            : 50,
            guardStaleAfterMs: 30,
            isAlive          : () => true,
            sleep            : noSleep
        });

        expect(successorResult).toEqual({result: 'b-survived', locked: true});
        expect(successorTokenAfterResume).toBe('token-b-evict');
        expect(fs.existsSync(lockPath())).toBe(false)
    });

    test('stale-reclaim lifecycle guard fences replacement before and after ownership check', async () => {
        // Part 1: replacement BEFORE guard re-read (peer acquires between initial read and guarded check).
        const staleRaw     = JSON.stringify({pid: 9001, token: 'dead', startedAt: 1000});
        const successorRaw = JSON.stringify({pid: 7777, token: 'live-successor', startedAt: 1000});

        await fsPromises.writeFile(lockPath(), staleRaw, 'utf8');

        let   preGuardReads  = 0;
        let   clock          = 2000;
        const preGuardRaceFs = {
            ...fsExtra,
            async readFile(p, enc) {
                const raw = await fsExtra.readFile(p, enc);

                if (p === lockPath() && ++preGuardReads === 1) {
                    await fsExtra.writeFile(lockPath(), successorRaw, 'utf8')
                }

                return raw
            }
        };

        const preGuardOutcome = await withFileMutex(targetPath, async () => 'never', {
            pid             : 1111,
            now             : () => clock,
            sleep           : async ms => { clock += ms },
            isAlive         : pid => pid === 7777,
            fs              : preGuardRaceFs,
            acquireTimeoutMs: 30,
            retryIntervalMs : 15,
            onTimeout       : 'skip'
        });

        expect(preGuardOutcome).toEqual({result: undefined, locked: false});
        expect(await fsPromises.readFile(lockPath(), 'utf8')).toBe(successorRaw);

        // Part 2: live reclaim guard serializes a concurrent reclaimer inside check-to-delete window.
        await fsPromises.writeFile(lockPath(), staleRaw, 'utf8');

        let reclaimReads = 0;
        let markInReclaimWindow;
        let allowReclaimFinish;
        let markAHoldingLock;
        let allowARelease;
        const inReclaimWindow = new Promise(resolve => { markInReclaimWindow = resolve });
        const reclaimFinish   = new Promise(resolve => { allowReclaimFinish = resolve });
        const aHoldingLock    = new Promise(resolve => { markAHoldingLock = resolve });
        const aRelease        = new Promise(resolve => { allowARelease = resolve });

        const serializeReclaimFs = {
            ...fsExtra,
            async readFile(p, enc) {
                const raw = await fsExtra.readFile(p, enc);

                // Second read is inside the reclaim lifecycle guard.
                if (p === lockPath() && ++reclaimReads === 2) {
                    markInReclaimWindow();
                    await reclaimFinish
                }

                return raw
            }
        };

        const reclaimerAPromise = withFileMutex(targetPath, async () => {
            markAHoldingLock();
            await aRelease;
            return 'a-reclaimed'
        }, {
            pid    : 1111,
            token  : 'reclaim-a',
            now    : () => 2000,
            isAlive: () => false,
            fs     : serializeReclaimFs,
            sleep  : noSleep
        });

        await inReclaimWindow;

        let reclaimerBEntered = false;
        let reclaimerBToken   = null;

        const reclaimerBPromise = withFileMutex(targetPath, async () => {
            reclaimerBEntered = true;
            reclaimerBToken   = JSON.parse(await fsPromises.readFile(lockPath(), 'utf8')).token;
            return 'b-after-a'
        }, {
            pid    : 2222,
            token  : 'reclaim-b',
            now    : () => 2000,
            isAlive: pid => pid === 1111,
            sleep  : noSleep
        });

        await new Promise(resolve => setTimeout(resolve, 45));
        expect(reclaimerBEntered).toBe(false);
        expect(JSON.parse(await fsPromises.readFile(lockPath(), 'utf8')).pid).toBe(9001);

        allowReclaimFinish();
        await aHoldingLock;
        expect(JSON.parse(await fsPromises.readFile(lockPath(), 'utf8')).token).toBe('reclaim-a');

        allowARelease();
        expect(await reclaimerAPromise).toEqual({result: 'a-reclaimed', locked: true});
        expect(await reclaimerBPromise).toEqual({result: 'b-after-a', locked: true});
        expect(reclaimerBToken).toBe('reclaim-b');

        // Part 3: if Writer A's reclaim guard is evicted inside the check-to-delete window and
        // Writer B acquires the lock, Writer A sees verifyLifecycleGuardOwnership=false and backs off.
        await fsPromises.writeFile(lockPath(), staleRaw, 'utf8');

        let evictReclaimReads = 0;
        let markEvictReclaimWindow;
        let resumeEvictedReclaimA;
        const evictReclaimWindow = new Promise(resolve => { markEvictReclaimWindow = resolve });
        const resumeReclaimA     = new Promise(resolve => { resumeEvictedReclaimA = resolve });

        const evictReclaimFs = {
            ...fsExtra,
            async readFile(p, enc) {
                const raw = await fsExtra.readFile(p, enc);

                if (p === lockPath() && ++evictReclaimReads === 2) {
                    markEvictReclaimWindow();
                    await resumeReclaimA
                }

                return raw
            }
        };

        const evictedReclaimPromise = withFileMutex(targetPath, async () => 'never-a', {
            pid              : 1111,
            token            : 'reclaim-evict-a',
            now              : () => 2000,
            guardStaleAfterMs: 30,
            isAlive          : pid => pid === 2222,
            fs               : evictReclaimFs,
            acquireTimeoutMs : 0,
            onTimeout        : 'skip',
            sleep            : noSleep
        });

        await evictReclaimWindow;

        const reclaimGuardDir = lifecycleGuardPath(lockPath());
        const guardOwners     = await fsPromises.readdir(reclaimGuardDir);
        const past            = new Date(Date.now() - 5000);

        for (const name of guardOwners) {
            await fsPromises.utimes(path.join(reclaimGuardDir, name), past, past)
        }

        let   bTokenSurvivedAResume = null;
        const bResult               = await withFileMutex(targetPath, async () => {
            resumeEvictedReclaimA();
            expect(await evictedReclaimPromise).toEqual({result: undefined, locked: false});
            bTokenSurvivedAResume = JSON.parse(await fsPromises.readFile(lockPath(), 'utf8')).token;
            return 'b-kept-lock'
        }, {
            pid              : 2222,
            token            : 'reclaim-evict-b',
            now              : () => 2000,
            guardStaleAfterMs: 30,
            isAlive          : pid => pid === 2222,
            sleep            : noSleep
        });

        expect(bResult).toEqual({result: 'b-kept-lock', locked: true});
        expect(bTokenSurvivedAResume).toBe('reclaim-evict-b');
        expect(fs.existsSync(lockPath())).toBe(false)
    });

    test('EACCES reading an existing lock waits out the retry loop under WAL policy and is never read under non-reclaiming policy', async () => {
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, startedAt: 1000}), 'utf8');

        // WAL-like policy (reclaimable + onClaimError/onTimeout: run-unlocked):
        // must wait across the bounded retry loop instead of short-circuiting on attempt 1.
        let   walReadCalls  = 0;
        let   walSleepCalls = 0;
        let   clock         = 1000;
        const walWarnings   = [];

        const unreadableExistingFs = {
            ...fsPromises,
            readFile: async () => {
                walReadCalls += 1;
                const e = new Error('permission denied reading lock');
                e.code = 'EACCES';
                throw e
            }
        };

        const walOutcome = await withFileMutex(targetPath, async () => 'ran-after-wait', {
            pid  : 1234,
            now  : () => clock,
            sleep: async ms => {
                walSleepCalls += 1;
                clock += ms
            },
            fs              : unreadableExistingFs,
            ttlMs           : 2000,
            reclaimDeadPid  : true,
            onCorrupt       : 'reclaim',
            onClaimError    : 'run-unlocked',
            onTimeout       : 'run-unlocked',
            acquireTimeoutMs: 45,
            retryIntervalMs : 15,
            log             : (level, msg) => walWarnings.push({level, msg})
        });

        expect(walOutcome).toEqual({result: 'ran-after-wait', locked: false});
        expect(walSleepCalls).toBe(3);
        expect(walReadCalls).toBe(3);
        expect(walWarnings).toEqual([]);

        // Deployment-prescription policy (non-reclaiming):
        // must never read the lockfile or enter lifecycleGuard on EEXIST, waiting out and skipping cleanly.
        let deployReadCalls  = 0;
        let deploySleepCalls = 0;
        clock = 1000;

        const deployFs = {
            ...fsPromises,
            readFile: async () => {
                deployReadCalls += 1;
                const e = new Error('should not inspect non-reclaimable lock');
                e.code = 'EACCES';
                throw e
            }
        };

        const deployOutcome = await withFileMutex(targetPath, async () => 'never-runs', {
            pid  : 1234,
            now  : () => clock,
            sleep: async ms => {
                deploySleepCalls += 1;
                clock += ms
            },
            fs              : deployFs,
            reclaimDeadPid  : false,
            ttlMs           : null,
            onCorrupt       : 'fail-closed',
            onTimeout       : 'skip',
            acquireTimeoutMs: 30,
            retryIntervalMs : 15
        });

        expect(deployOutcome).toEqual({result: undefined, locked: false});
        expect(deployReadCalls).toBe(0);
        expect(deploySleepCalls).toBe(2)
    });

    test('withSyncTryFileLock propagates cleanup failures on success and preserves fn error on throw', () => {
        const dataDir  = path.join(dir, 'sync-cleanup');
        const syncLock = path.join(dataDir, 'service.lock');

        // Case 1: closeSync throws EIO after fn() succeeds -> still attempts rmSync and propagates EIO.
        let   rmCallsAfterCloseErr = 0;
        const closeFailFs          = {
            ...fs,
            closeSync: () => {
                const e = new Error('close EIO');
                e.code = 'EIO';
                throw e
            },
            rmSync: (...args) => {
                rmCallsAfterCloseErr += 1;
                return fs.rmSync(...args)
            }
        };

        expect(() => withSyncTryFileLock({
            dataDir,
            lockPath  : syncLock,
            busyReason: 'busy',
            fs        : closeFailFs,
            fn        : () => 'must-not-succeed'
        })).toThrow('close EIO');
        expect(rmCallsAfterCloseErr).toBe(1);
        expect(fs.existsSync(syncLock)).toBe(false);

        // Case 2: rmSync throws EIO after fn() succeeds -> propagates EIO.
        const rmFailFs = {
            ...fs,
            rmSync: () => {
                const e = new Error('rm EIO');
                e.code = 'EIO';
                throw e
            }
        };

        expect(() => withSyncTryFileLock({
            dataDir,
            lockPath  : syncLock,
            busyReason: 'busy',
            fs        : rmFailFs,
            fn        : () => 'must-not-succeed'
        })).toThrow('rm EIO');
        fs.rmSync(syncLock, {force: true});

        // Case 3: fn() throws while closeSync and rmSync also fail -> both cleanups attempted, fn error preserved.
        let   closeCallsOnFnErr = 0;
        let   rmCallsOnFnErr    = 0;
        const bothCleanupFailFs = {
            ...fs,
            closeSync: fd => {
                closeCallsOnFnErr += 1;
                fs.closeSync(fd);
                const e = new Error('close cleanup failure');
                e.code = 'EIO';
                throw e
            },
            rmSync: (...args) => {
                rmCallsOnFnErr += 1;
                fs.rmSync(...args);
                const e = new Error('rm cleanup failure');
                e.code = 'EIO';
                throw e
            }
        };

        expect(() => withSyncTryFileLock({
            dataDir,
            lockPath  : syncLock,
            busyReason: 'busy',
            fs        : bothCleanupFailFs,
            fn        : () => { throw new Error('primary fn boom') }
        })).toThrow('primary fn boom');
        expect(closeCallsOnFnErr).toBe(1);
        expect(rmCallsOnFnErr).toBe(1);
        expect(fs.existsSync(syncLock)).toBe(false)
    });

    test('timeoutErrorCode, holderMetadata + isHolderStale guarded reclaim, and AbortSignal cancellation (#2427)', async () => {
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, ownerPid: 5000, startedAt: 1000}), 'utf8');

        let   clock    = 1000;
        const baseOpts = {
            pid             : 1234,
            now             : () => clock,
            sleep           : async ms => { clock += ms },
            isAlive         : () => true,
            acquireTimeoutMs: 20,
            retryIntervalMs : 10
        };

        // 1. Default FILE_MUTEX_TIMEOUT and custom timeoutErrorCode are stamped on timeout error.
        let defaultErr = null;
        try {
            await withFileMutex(targetPath, async () => 'no', {...baseOpts, onTimeout: 'throw'})
        } catch (err) { defaultErr = err }
        expect(defaultErr?.code).toBe('FILE_MUTEX_TIMEOUT');

        clock = 1000;
        let customErr = null;
        try {
            await withFileMutex(targetPath, async () => 'no', {
                ...baseOpts,
                onTimeout       : 'throw',
                timeoutErrorCode: 'CUSTOM_LOCK_TIMEOUT'
            })
        } catch (err) { customErr = err }
        expect(customErr?.code).toBe('CUSTOM_LOCK_TIMEOUT');

        // 2. isHolderStale reclaims live-PID lock with dead ownerPid via unlinkGuarded and stamps holderMetadata.
        const alivePids              = new Set([9001, 1234, 6000]);
        let   observedLockDescriptor = null;
        const reclaimed              = await withFileMutex(targetPath, async () => {
            observedLockDescriptor = JSON.parse(await fsPromises.readFile(lockPath(), 'utf8'));
            return 'reclaimed-owner'
        }, {
            pid           : 1234,
            now           : () => 1500,
            sleep         : noSleep,
            isAlive       : pid => alivePids.has(pid),
            holderMetadata: {ownerPid: 6000, pid: 99999},
            isHolderStale : (holder, {isAlive}) => Number.isInteger(holder.ownerPid) && !isAlive(holder.ownerPid)
        });

        expect(reclaimed).toEqual({result: 'reclaimed-owner', locked: true});
        expect(observedLockDescriptor).toMatchObject({pid: 1234, ownerPid: 6000, startedAt: 1500});
        expect(fs.existsSync(lockPath())).toBe(false);

        // 2b. Explicit isHolderStale === false preserves live exclusion even across a wall-clock jump past ttlMs.
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, ownerPid: 6000, token: 'live-authoritative', startedAt: 1000}), 'utf8');
        let jumpClock = 500_000;
        let heldErr   = null;
        try {
            await withFileMutex(targetPath, async () => 'never', {
                pid             : 1234,
                now             : () => jumpClock,
                sleep           : async ms => { jumpClock += ms },
                isAlive         : pid => alivePids.has(pid),
                ttlMs           : 10_000,
                acquireTimeoutMs: 20,
                retryIntervalMs : 10,
                isHolderStale   : (holder, {isAlive}) => Number.isInteger(holder.ownerPid) ? !isAlive(holder.ownerPid) : false
            })
        } catch (err) { heldErr = err }
        expect(heldErr?.code).toBe('FILE_MUTEX_TIMEOUT');
        expect(JSON.parse(await fsPromises.readFile(lockPath(), 'utf8')).token).toBe('live-authoritative');
        await fsPromises.unlink(lockPath());

        // 3. AbortSignal breaks lock wait immediately with ABORT_ERR.
        await fsPromises.writeFile(lockPath(), JSON.stringify({pid: 9001, startedAt: 1000}), 'utf8');
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 20);

        let abortErr = null;
        try {
            await withFileMutex(targetPath, async () => 'never', {
                pid             : 1234,
                isAlive         : () => true,
                acquireTimeoutMs: 5_000,
                retryIntervalMs : 1_000,
                signal          : controller.signal
            })
        } catch (err) { abortErr = err }
        expect(abortErr?.code).toBe('ABORT_ERR')
    })
});
