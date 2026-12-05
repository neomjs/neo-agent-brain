import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import os             from 'node:os';
import path           from 'path';
import {
    enterLifecycleGuard,
    enterLifecycleGuardSync,
    exitLifecycleGuard,
    exitLifecycleGuardSync,
    LIFECYCLE_GUARD_SUFFIX,
    lifecycleGuardPath,
    verifyLifecycleGuardOwnership,
    verifyLifecycleGuardOwnershipSync
} from '../../../../../../ai/daemons/shared/lifecycleGuard.mjs';

const contentionFs = {
    ...fs,
    rename: async (...args) => {
        try {
            return await fs.rename(...args);
        } catch (error) {
            if (error.code === 'EPERM' && fs.pathExistsSync(args[1])) error.code = 'EEXIST';
            throw error;
        }
    },
    renameSync: (...args) => {
        try {
            return fs.renameSync(...args);
        } catch (error) {
            if (error.code === 'EPERM' && fs.pathExistsSync(args[1])) error.code = 'EEXIST';
            throw error;
        }
    }
};

test.describe('ai/daemons/shared/lifecycleGuard', () => {
    let dir, leasePath, guardPath;

    test.beforeEach(async () => {
        dir       = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-lifecycle-guard-'));
        leasePath = path.join(dir, 'lease.json');
        guardPath = lifecycleGuardPath(leasePath);
    });

    test.afterEach(async () => {
        await fs.remove(dir);
    });

    test('enterLifecycleGuard and exitLifecycleGuard serialize concurrent entrants', async () => {
        expect(guardPath).toBe(`${leasePath}${LIFECYCLE_GUARD_SUFFIX}`);

        const firstEntry = await enterLifecycleGuard({leasePath, fsModule: contentionFs});
        expect(firstEntry).toBeTruthy();
        expect(await fs.pathExists(firstEntry.ownerFilePath)).toBe(true);

        let secondEntered = false;
        const secondPromise = enterLifecycleGuard({leasePath, fsModule: contentionFs}).then(entry => {
            secondEntered = true;
            return entry;
        });

        await new Promise(resolve => setTimeout(resolve, 40));
        expect(secondEntered).toBe(false);

        await exitLifecycleGuard({ownerFilePath: firstEntry.ownerFilePath, fsModule: contentionFs});

        const secondEntry = await secondPromise;
        expect(secondEntered).toBe(true);
        expect(secondEntry).toBeTruthy();
        expect(secondEntry.ownerFilePath).not.toBe(firstEntry.ownerFilePath);

        await exitLifecycleGuard({ownerFilePath: secondEntry.ownerFilePath, fsModule: contentionFs});
        expect(await fs.pathExists(guardPath)).toBe(false);
    });

    test('an abandoned lifecycle guard is reclaimed after guardStaleAfterMs', async () => {
        const crashedOwnerFile = path.join(guardPath, 'owner-crashed');
        await fs.ensureDir(guardPath);
        await fs.writeFile(crashedOwnerFile, '', 'utf8');
        const past = new Date(Date.now() - 60_000);
        await fs.utimes(crashedOwnerFile, past, past);

        const entry = await enterLifecycleGuard({leasePath, fsModule: contentionFs, guardStaleAfterMs: 1_000});

        expect(entry).toBeTruthy();
        expect(await fs.pathExists(crashedOwnerFile)).toBe(false);
        expect(await fs.pathExists(entry.ownerFilePath)).toBe(true);

        await exitLifecycleGuard({ownerFilePath: entry.ownerFilePath, fsModule: contentionFs});
        expect(await fs.pathExists(guardPath)).toBe(false);
    });

    test('an interrupted-entry empty guard directory is recovered by atomic replacement', async () => {
        await fs.ensureDir(guardPath);

        const entry = await enterLifecycleGuard({leasePath, fsModule: contentionFs});

        expect(entry).toBeTruthy();
        expect(await fs.pathExists(entry.ownerFilePath)).toBe(true);

        await exitLifecycleGuard({ownerFilePath: entry.ownerFilePath, fsModule: contentionFs});
        expect(await fs.pathExists(guardPath)).toBe(false);
    });

    test('a live contended lifecycle guard returns null without mutating the live owner file', async () => {
        const liveOwnerFile = path.join(guardPath, 'owner-live-peer');
        await fs.ensureDir(guardPath);
        await fs.writeFile(liveOwnerFile, '', 'utf8');

        const entry = await enterLifecycleGuard({leasePath, fsModule: contentionFs});

        expect(entry).toBeNull();
        expect(await fs.pathExists(liveOwnerFile)).toBe(true);
    });

    test('two contenders recovering one abandoned guard admit exactly one entrant', async () => {
        const crashedOwnerFile = path.join(guardPath, 'owner-crashed');
        await fs.ensureDir(guardPath);
        await fs.writeFile(crashedOwnerFile, '', 'utf8');
        const past = new Date(Date.now() - 300_000);
        await fs.utimes(crashedOwnerFile, past, past);

        let bAtOwnerUnlink,
            releaseB;
        const bArrived = new Promise(resolve => { bAtOwnerUnlink = resolve; });
        const bGate    = new Promise(resolve => { releaseB = resolve; });
        const fsForB   = {
            ...contentionFs,
            async unlink(target, ...rest) {
                if (target === crashedOwnerFile) {
                    bAtOwnerUnlink();
                    await bGate;
                }
                return fs.unlink(target, ...rest);
            }
        };

        const contenderB = enterLifecycleGuard({leasePath, fsModule: fsForB, guardStaleAfterMs: 60_000});
        await bArrived;

        const entryA = await enterLifecycleGuard({leasePath, fsModule: contentionFs, guardStaleAfterMs: 60_000});
        expect(entryA).toBeTruthy();

        releaseB();
        const entryB = await contenderB;
        expect(entryB).toBeNull();

        expect(await verifyLifecycleGuardOwnership({ownerFilePath: entryA.ownerFilePath, fsModule: contentionFs})).toBe(true);
        await exitLifecycleGuard({ownerFilePath: entryA.ownerFilePath, fsModule: contentionFs});
        expect(await fs.pathExists(guardPath)).toBe(false);
    });

    test('verifyLifecycleGuardOwnership and verifyLifecycleGuardOwnershipSync report false when evicted', async () => {
        const asyncEntry = await enterLifecycleGuard({leasePath, fsModule: contentionFs});
        expect(await verifyLifecycleGuardOwnership({ownerFilePath: asyncEntry.ownerFilePath, fsModule: contentionFs})).toBe(true);
        await fs.unlink(asyncEntry.ownerFilePath);
        expect(await verifyLifecycleGuardOwnership({ownerFilePath: asyncEntry.ownerFilePath, fsModule: contentionFs})).toBe(false);
        await exitLifecycleGuard({ownerFilePath: asyncEntry.ownerFilePath, fsModule: contentionFs});

        const syncEntry = enterLifecycleGuardSync({leasePath, fsModule: contentionFs});
        expect(verifyLifecycleGuardOwnershipSync({ownerFilePath: syncEntry.ownerFilePath, fsModule: contentionFs})).toBe(true);
        fs.unlinkSync(syncEntry.ownerFilePath);
        expect(verifyLifecycleGuardOwnershipSync({ownerFilePath: syncEntry.ownerFilePath, fsModule: contentionFs})).toBe(false);
        exitLifecycleGuardSync({ownerFilePath: syncEntry.ownerFilePath, fsModule: contentionFs});
    });

    test('enterLifecycleGuardSync steal aborts when the observed abandoned guard was replaced', () => {
        const crashedOwnerFile = path.join(guardPath, 'owner-crashed');
        fs.ensureDirSync(guardPath);
        fs.writeFileSync(crashedOwnerFile, '', 'utf8');
        const past = new Date(Date.now() - 60_000);
        fs.utimesSync(crashedOwnerFile, past, past);

        let   swapped      = false;
        const foreignOwner = path.join(guardPath, 'owner-foreign');
        const racingFs     = {
            ...contentionFs,
            unlinkSync(target, ...rest) {
                if (!swapped && target === crashedOwnerFile) {
                    swapped = true;
                    fs.removeSync(guardPath);
                    fs.ensureDirSync(guardPath);
                    fs.writeFileSync(foreignOwner, '', 'utf8');
                }
                return fs.unlinkSync(target, ...rest);
            }
        };

        const entry = enterLifecycleGuardSync({leasePath, fsModule: racingFs, guardStaleAfterMs: 60_000});

        expect(entry).toBeNull();
        expect(fs.pathExistsSync(foreignOwner)).toBe(true);
    });
});
