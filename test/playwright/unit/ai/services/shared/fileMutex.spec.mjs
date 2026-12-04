import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import fsPromises     from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';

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

        let clock = 1000;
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
        let invoked = false;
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

        let clock = 1000;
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
    })
});
