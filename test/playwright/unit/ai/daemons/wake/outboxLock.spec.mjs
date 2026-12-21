import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import os             from 'os';
import path           from 'path';

import {
    OUTBOX_LOCK_TIMEOUT_CODE,
    antigravityOwnerLockOptions,
    parseAntigravityOwnerPid,
    withOutboxLock
} from '../../../../../../ai/daemons/wake/outboxLock.mjs';

/**
 * @summary Pins the strict outbox lock: a live holder is never reclaimed (no TTL), acquisition
 * timeout throws instead of writing unlocked, and only a dead-pid holder is reclaimed.
 */
test.describe('ai/daemons/wake/outboxLock (#15665)', () => {
    const roots = [];

    function createRoot() {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-outbox-lock-'));
        roots.push(root);
        return root
    }

    test.afterAll(() => {
        roots.forEach(root => fs.rmSync(root, {force: true, recursive: true}))
    });

    test('a live holder is never reclaimed, even past the borrowed WAL helper TTL', async () => {
        const root     = createRoot(),
              filePath = path.join(root, 'outbox.jsonl'),
              lockPath = `${filePath}.lock`;

        // A live pid (this spec process) holds the lock "stale" beyond any TTL-style threshold.
        fs.writeFileSync(lockPath, JSON.stringify({pid: process.pid, startedAt: Date.now() - 60000}));

        // A second acquirer with a short timeout must THROW — never reclaim a live holder and
        // never write unlocked — with safe symbolic code OUTBOX_LOCK_TIMEOUT while leaving the file untouched.
        let timeoutErr = null;
        try {
            await withOutboxLock(filePath, () => fs.promises.writeFile(filePath, 'unlocked-write'), {acquireTimeoutMs: 250, retryIntervalMs: 25})
        } catch (err) { timeoutErr = err }

        expect(timeoutErr?.message).toContain('refusing to write unlocked');
        expect(timeoutErr?.code).toBe(OUTBOX_LOCK_TIMEOUT_CODE);

        expect(fs.existsSync(filePath)).toBe(false);
        expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid).toBe(process.pid);
    });

    test('a dead-pid holder is reclaimed via the byte-match fence', async () => {
        const root     = createRoot(),
              filePath = path.join(root, 'outbox.jsonl');

        const {spawnSync} = await import('node:child_process'),
              deadPid     = spawnSync(process.execPath, ['-e', '']).pid;

        fs.writeFileSync(`${filePath}.lock`, JSON.stringify({pid: deadPid, startedAt: Date.now()}));

        const result = await withOutboxLock(filePath, () => fs.promises.writeFile(filePath, 'line\n').then(() => 'wrote'));

        expect(result).toBe('wrote');
        expect(fs.readFileSync(filePath, 'utf8')).toBe('line\n');
        expect(fs.existsSync(`${filePath}.lock`)).toBe(false);
    });

    test('fn result passes through and the lock releases only while the descriptor names our pid', async () => {
        const root     = createRoot(),
              filePath = path.join(root, 'outbox.jsonl');

        const result = await withOutboxLock(filePath, async () => {
            expect(fs.existsSync(`${filePath}.lock`)).toBe(true);
            return 42
        });

        expect(result).toBe(42);
        expect(fs.existsSync(`${filePath}.lock`)).toBe(false);
    });

    test('a corrupt lock descriptor fails closed via timeout and is never auto-deleted', async () => {
        const root     = createRoot(),
              filePath = path.join(root, 'outbox.jsonl'),
              lockPath = `${filePath}.lock`;

        fs.writeFileSync(lockPath, '{"pid":"NaN", garbage');

        await expect(withOutboxLock(filePath, () => fs.promises.writeFile(filePath, 'x'), {acquireTimeoutMs: 250, retryIntervalMs: 25}))
            .rejects.toThrow('refusing to write unlocked');

        // Corrupt content could be a torn write by a live holder — it is preserved for
        // manual/holder recovery, never auto-deleted.
        expect(fs.readFileSync(lockPath, 'utf8')).toBe('{"pid":"NaN", garbage');
    });

    test('concurrent critical sections serialize — a second writer waits and then lands', async () => {
        const root     = createRoot(),
              filePath = path.join(root, 'outbox.jsonl');

        let secondStarted = false;

        const first = withOutboxLock(filePath, async () => {
            await new Promise(resolve => setTimeout(resolve, 300));
            await fs.promises.writeFile(filePath, 'first\n')
        });

        const second = (async () => {
            await new Promise(resolve => setTimeout(resolve, 50));
            secondStarted = true;
            await withOutboxLock(filePath, () => fs.promises.appendFile(filePath, 'second\n'))
        })();

        await Promise.all([first, second]);

        expect(fs.readFileSync(filePath, 'utf8')).toBe('first\nsecond\n');
        expect(secondStarted).toBe(true)
    });

    test('antigravityOwnerLockOptions parses generation ownerPid, scopes reclaim to dead ownerPid, and leaves host/Codex unstamped (#2479)', async () => {
        expect(parseAntigravityOwnerPid(2000, '1000:Mon Dec 21 16:43:08 2026')).toBe(2000);
        expect(parseAntigravityOwnerPid(null, '13920:Mon Dec 21 16:43:08 2026')).toBe(13920);
        expect(parseAntigravityOwnerPid(null, '0:bad')).toBeNull();
        expect(parseAntigravityOwnerPid(null, 'gen-1')).toBeNull();

        const root     = createRoot(),
              filePath = path.join(root, 'seat.starts.json'),
              lockPath = `${filePath}.lock`,
              alive    = new Set([9001, 2000, process.pid]);

        // Dead ownerPid 1000 held by live orphan PID 9001 is reclaimed and stamped with new ownerPid 2000.
        fs.writeFileSync(lockPath, JSON.stringify({pid: 9001, ownerPid: 1000, token: 'orphan', startedAt: Date.now()}));
        let observed = null;
        await withOutboxLock(filePath, async () => {
            observed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        }, antigravityOwnerLockOptions({
            generation: '2000:Mon Dec 21 16:43:08 2026',
            extra     : {isAlive: pid => alive.has(pid), acquireTimeoutMs: 120, retryIntervalMs: 10}
        }));
        expect(observed).toMatchObject({pid: process.pid, ownerPid: 2000});

        // Host daemon reclaim-only (stampOwner: false) reclaims dead ownerPid without stamping ownerPid.
        fs.writeFileSync(lockPath, JSON.stringify({pid: 9001, ownerPid: 1000, token: 'orphan-2', startedAt: Date.now()}));
        let hostObserved = null;
        await withOutboxLock(filePath, async () => {
            hostObserved = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        }, antigravityOwnerLockOptions({
            stampOwner: false,
            extra     : {isAlive: pid => alive.has(pid), acquireTimeoutMs: 120, retryIntervalMs: 10}
        }));
        expect(hostObserved.pid).toBe(process.pid);
        expect(hostObserved.ownerPid).toBeUndefined();

        // Live ownerPid 2000 stays excluded; plain lock lacking ownerPid also stays excluded.
        fs.writeFileSync(lockPath, JSON.stringify({pid: 9001, ownerPid: 2000, token: 'live-owner', startedAt: Date.now()}));
        await expect(withOutboxLock(filePath, () => {}, antigravityOwnerLockOptions({
            generation: '2000:Mon Dec 21 16:43:08 2026',
            extra     : {isAlive: pid => alive.has(pid), acquireTimeoutMs: 80, retryIntervalMs: 10}
        }))).rejects.toMatchObject({code: OUTBOX_LOCK_TIMEOUT_CODE});

        fs.writeFileSync(lockPath, JSON.stringify({pid: 9001, token: 'plain', startedAt: Date.now()}));
        await expect(withOutboxLock(filePath, () => {}, antigravityOwnerLockOptions({
            stampOwner: false,
            extra     : {isAlive: pid => alive.has(pid), acquireTimeoutMs: 80, retryIntervalMs: 10}
        }))).rejects.toMatchObject({code: OUTBOX_LOCK_TIMEOUT_CODE});

        // Codex Desktop receives no holderMetadata / isHolderStale and refuses live-PID reclaim.
        const codexOpts = antigravityOwnerLockOptions({family: 'codex-desktop', generation: '2000:epoch'});
        expect(codexOpts).toBeUndefined();
    })
});
