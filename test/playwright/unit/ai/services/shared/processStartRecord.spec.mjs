import {test, expect} from '@playwright/test';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';

import {
    PROCESS_START_RECORD_FILE,
    readProcessStartRevision,
    recordProcessStart,
    resolveProcessStartRevision
} from '../../../../../../ai/services/shared/processStartRecord.mjs';

const
    COMMIT_OLD = 'a'.repeat(40),
    COMMIT_NEW = 'b'.repeat(40);

/**
 * A host process's start record is the only answer to "which commit is this process running": the
 * checkout's HEAD can move while the old process keeps running, so a reader never reads HEAD, and a
 * record without a commit or whose process is gone is unknown (starts no clock, clears none).
 */
test.describe('processStartRecord', () => {
    let dir;

    test.beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-process-start-')) });
    test.afterEach (async () => { await fs.rm(dir, {recursive: true, force: true}) });

    test('records the started commit with mode 0600, and a later start without a commit keeps no old revision', async () => {
        const written = await recordProcessStart({
            stateDir : dir,
            component: 'wake-receiver',
            revision : COMMIT_OLD,
            now      : () => Date.parse('2026-12-30T10:00:00.000Z'),
            pid      : 12345
        });

        expect(written).toEqual({
            component: 'wake-receiver',
            revision : COMMIT_OLD,
            startedAt: '2026-12-30T10:00:00.000Z',
            pid      : 12345
        });

        const recordPath = path.join(dir, PROCESS_START_RECORD_FILE),
              stat       = await fs.stat(recordPath);

        expect(stat.mode & 0o777).toBe(0o600);
        expect(JSON.parse(await fs.readFile(recordPath, 'utf8'))).toEqual(written);

        // A process that cannot tell its commit writes no commit, and the old commit does not stay.
        await recordProcessStart({stateDir: dir, component: 'wake-receiver', revision: null, pid: 23456});
        expect(JSON.parse(await fs.readFile(recordPath, 'utf8'))).not.toHaveProperty('revision');
    });

    test('reads the recorded commit only for a live process of the expected component; every unknown answers null', async () => {
        const live = () => true, dead = () => false;

        expect(readProcessStartRevision({stateDir: dir, component: 'wake-receiver', isAlive: live}), 'no record').toBeNull();

        await recordProcessStart({stateDir: dir, component: 'wake-receiver', revision: COMMIT_OLD, pid: 12345});
        expect(readProcessStartRevision({stateDir: dir, component: 'wake-receiver', isAlive: live})).toBe(COMMIT_OLD);
        expect(readProcessStartRevision({stateDir: dir, component: 'wake-receiver', isAlive: dead}), 'process gone').toBeNull();
        expect(readProcessStartRevision({stateDir: dir, component: 'host-edge', isAlive: live}), 'other component').toBeNull();

        await recordProcessStart({stateDir: dir, component: 'wake-receiver', revision: null, pid: 12345});
        expect(readProcessStartRevision({stateDir: dir, component: 'wake-receiver', isAlive: live}), 'no commit').toBeNull();

        await fs.writeFile(path.join(dir, PROCESS_START_RECORD_FILE), '{not json');
        expect(readProcessStartRevision({stateDir: dir, component: 'wake-receiver', isAlive: live}), 'torn file').toBeNull();
    });

    test('resolves the started commit from packaged provenance or the checkout HEAD, never a guess', () => {
        expect(resolveProcessStartRevision({readRevision: () => COMMIT_OLD.toUpperCase()})).toBe(COMMIT_OLD);
        expect(resolveProcessStartRevision({
            readRevision: () => 'local-build',
            runGit      : () => COMMIT_NEW + '\n'
        })).toBe(COMMIT_NEW);
        expect(resolveProcessStartRevision({
            readRevision: () => null,
            runGit      : () => { throw new Error('not a checkout') }
        })).toBeNull();
        expect(resolveProcessStartRevision({
            readRevision: () => { throw new Error('unreadable') },
            runGit      : () => 'not-a-sha'
        })).toBeNull()
    });
});
