import {setup}        from '../../../../setup.mjs';
setup({appConfig: {name: 'HostDiskPressureTest'}, neoConfig: {unitTestMode: true}});

import {expect, test} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import 'neo.mjs/src/manager/Instance.mjs';
import {
    isSeatAsleepOrDark,
    listSeatExtraWorktrees,
    measureSeatRoot,
    measureSharedRoot,
    measureVolumeFreeBytes,
    parsePorcelainWorktrees,
    reconcileHostDiskPressure,
    sharedSeatNameOf
} from '../../../../../../ai/services/fleet/hostDiskPressure.mjs';
import {composeOpenWorkWake, validateOpenWorkObservation} from '../../../../../../ai/services/fleet/openWorkWakeMessage.mjs';

const
    GIB        = 1024 ** 3,
    MIN_FREE   = 50 * GIB,
    SEAT_FLOOR = 25 * GIB,
    T1         = Date.parse('2026-12-21T01:30:00.000Z'),
    T2         = Date.parse('2026-12-21T01:45:00.000Z'),
    T3         = Date.parse('2026-12-21T02:00:00.000Z'),
    T4         = Date.parse('2026-12-21T02:30:00.000Z'),
    SEATS      = [
        {id: 'neo-gpt-emmy', githubUsername: 'neo-gpt-emmy', rootPath: '/fixture/agents/neo-gpt-emmy'},
        {id: 'neo-gemini-maryam', githubUsername: 'neo-gemini-maryam', rootPath: '/fixture/agents/neo-gemini-maryam'},
        {id: 'neo-opus-grace', githubUsername: 'neo-opus-grace', rootPath: '/fixture/agents/neo-opus-grace'},
        {id: 'neo-fable-mnemosyne', githubUsername: 'neo-fable-mnemosyne', rootPath: '/fixture/agents/neo-fable-mnemosyne'}
    ],
    TOP_EMMY     = [
        {name: 'harness/codex-desktop', bytes: 415 * GIB, modifiedAt: '2026-12-20T22:00:00.000Z'},
        {name: 'neomjs/neo-stage', bytes: 12 * GIB, modifiedAt: '2026-12-20T18:00:00.000Z'}
    ],
    TOP_MARYAM   = [
        {name: 'neomjs/neo-stage', bytes: 10 * GIB, modifiedAt: '2026-12-20T23:00:00.000Z'}
    ],
    TOP_GRACE    = [
        {name: 'neomjs/neo-agent-brain', bytes: 10 * GIB, modifiedAt: '2026-12-19T05:00:00.000Z'}
    ],
    GRACE_WTS    = [
        {repo: 'neomjs/neo-agent-brain', path: '/fixture/agents/neo-opus-grace/neomjs/neo-agent-brain-1630', branch: 'grace/1630-respond-comment', prunable: false},
        {repo: 'neomjs/neo-stage', path: '/Users/Shared/grace/wt-old', branch: null, prunable: true}
    ],
    quietLog     = () => {
        const warnings = [];
        return {warnings, warn: msg => warnings.push(msg)}
    };

test.describe('hostDiskPressure — host volume probe, worktree census, and episode-scoped wakes (#2451)', () => {
    test('above threshold: stays healthy, emits zero wakes, and skips seat scans', async () => {
        const admitted     = [];
        let   scannedRoots = 0;

        const result = await reconcileHostDiskPressure({
            volumePath      : '/fixture/agents',
            seats           : SEATS,
            minFreeBytes    : MIN_FREE,
            seatFloorBytes  : SEAT_FLOOR,
            now             : T1,
            platform        : 'darwin',
            measureVolume   : async () => ({freeBytes: 120 * GIB, totalBytes: 1800 * GIB}),
            measureRoot     : async () => { scannedRoots++; return {bytes: 400 * GIB, topFolders: []} },
            measureWorktrees: async () => [],
            measureShared   : async () => ({bySeatName: new Map(), hotspots: []}),
            admitWake       : async obs => { admitted.push(obs); return {messageId: 'MESSAGE:1'} }
        });

        expect(result.action).toBe('healthy');
        expect(result.state.active).toBe(false);
        expect(scannedRoots).toBe(0);
        expect(admitted).toEqual([])
    });

    test('below threshold: wakes only seats whose private root meets floor (preserving below-floor exclusion), enriches with worktrees/shared, and surfaces shared hotspots', async () => {
        const admitted = [];
        const roots    = {
            '/fixture/agents/neo-gpt-emmy'       : {bytes: 427 * GIB, topFolders: TOP_EMMY},
            '/fixture/agents/neo-gemini-maryam'  : {bytes: 18 * GIB, topFolders: TOP_MARYAM},
            '/fixture/agents/neo-opus-grace'     : {bytes: 30 * GIB, topFolders: TOP_GRACE},
            '/fixture/agents/neo-fable-mnemosyne': {bytes: 20 * GIB, topFolders: [{name: 'neomjs/neo-stage', bytes: 10 * GIB, modifiedAt: '2026-12-18T12:00:00.000Z'}]}
        };
        // Maryam is below floor even with extra worktrees; Mnemosyne is below private-root floor even with 200G in /Users/Shared
        const worktrees = {
            '/fixture/agents/neo-opus-grace'   : GRACE_WTS,
            '/fixture/agents/neo-gemini-maryam': [{repo: 'neomjs/neo', path: '/fixture/agents/neo-gemini-maryam/neomjs/neo-wt-1', branch: 'maryam/wt', prunable: false}]
        };
        const presence = {
            asleep: {'@neo-opus-grace': '2026-12-21T05:30:00.000Z'},
            dark  : ['@neo-fable-mnemosyne']
        };
        const shared = {
            bySeatName: new Map([['mnemosyne', {name: 'mnemosyne', bytes: 200 * GIB, modifiedAt: '2026-12-18T12:00:00.000Z'}]]),
            hotspots  : [{name: 'neo-harness-backups', bytes: 49 * GIB, modifiedAt: '2026-10-09T01:24:00.000Z'}]
        };

        const open = await reconcileHostDiskPressure({
            volumePath      : '/fixture/agents',
            seats           : SEATS,
            sharedRoot      : '/Users/Shared',
            minFreeBytes    : MIN_FREE,
            seatFloorBytes  : SEAT_FLOOR,
            presence,
            now             : T1,
            platform        : 'darwin',
            measureVolume   : async () => ({freeBytes: 33 * GIB, totalBytes: 1800 * GIB}),
            measureRoot     : async p => roots[p] ?? null,
            measureWorktrees: async p => worktrees[p] ?? [],
            measureShared   : async () => shared,
            admitWake       : async obs => {
                // Every emitted observation must pass the plane's strict token-only validator
                const checked = validateOpenWorkObservation(obs);
                expect(checked.errors, JSON.stringify(obs)).toEqual([]);
                admitted.push(checked.observation);
                return {messageId: `MESSAGE:${admitted.length}`}
            }
        });

        expect(open.action).toBe('opened');
        expect(open.state.active).toBe(true);
        // Emmy (427G >= 25G) and Grace (30G >= 25G, asleep, enriched with 2 extra worktrees) qualify.
        // Maryam (18G < 25G despite extra worktree) and Mnemosyne (20G private < 25G despite 200G shared) get NO per-seat wake.
        expect(open.wokenSeats).toEqual(['@neo-gpt-emmy', '@neo-opus-grace']);
        expect(admitted.filter(o => o.kind === 'host-disk-pressure').map(o => o.to))
            .toEqual(['@neo-gpt-emmy', '@neo-opus-grace']);

        const graceWake = composeOpenWorkWake(admitted.find(o => o.to === '@neo-opus-grace'));
        expect(graceWake.subject).toContain('33.0 GiB free');
        expect(graceWake.subject).toContain('2 extra worktrees');
        expect(graceWake.body).toContain('neomjs/neo-agent-brain-1630');
        expect(graceWake.body).toContain('[prunable]');
        expect(graceWake.body).toContain('APFS note');
        expect(graceWake.body).toContain('deletes nothing automatically');

        // Summary defect-note emitted once: includes asleep Grace + unowned hotspot + below-floor Mnemosyne's 200G shared dir
        const summaries = admitted.filter(o => o.kind === 'host-disk-pressure-summary');
        expect(summaries).toHaveLength(1);
        expect(summaries[0].to).toBe('AGENT:*');
        expect(summaries[0].hostDiskSummary.state).toBe('opened');
        expect(summaries[0].hostDiskSummary.asleepSeats.map(s => s.seat)).toEqual(['@neo-opus-grace']);
        expect(summaries[0].hostDiskSummary.sharedHotspots.map(h => h.name)).toEqual(['mnemosyne', 'neo-harness-backups']);

        const summaryMsg = composeOpenWorkWake(summaries[0]);
        expect(summaryMsg.subject).toMatch(/^defect-note: fleet-host disk-pressure/);
        expect(summaryMsg.wakeSuppressed).toBe(true);

        // Second check while still below threshold: already-woken seats are neither re-scanned nor re-woken
        const countBefore = admitted.length;
        const rescanned   = [];
        const repeat      = await reconcileHostDiskPressure({
            volumePath      : '/fixture/agents',
            seats           : SEATS,
            sharedRoot      : '/Users/Shared',
            minFreeBytes    : MIN_FREE,
            seatFloorBytes  : SEAT_FLOOR,
            state           : open.state,
            presence,
            now             : T2,
            platform        : 'darwin',
            measureVolume   : async () => ({freeBytes: 31 * GIB, totalBytes: 1800 * GIB}),
            measureRoot     : async p => { rescanned.push(p); return roots[p] ?? null },
            measureWorktrees: async () => [],
            measureShared   : async () => shared,
            admitWake       : async obs => { admitted.push(obs); return {messageId: 'MESSAGE:dup'} }
        });

        expect(repeat.action).toBe('still-active');
        expect(admitted).toHaveLength(countBefore);
        expect(rescanned).not.toContain('/fixture/agents/neo-gpt-emmy');
        expect(rescanned).not.toContain('/fixture/agents/neo-opus-grace');

        // Recovery above threshold closes the episode and emits matching [recovered] summary
        const recovered = await reconcileHostDiskPressure({
            volumePath      : '/fixture/agents',
            seats           : SEATS,
            sharedRoot      : '/Users/Shared',
            minFreeBytes    : MIN_FREE,
            seatFloorBytes  : SEAT_FLOOR,
            state           : repeat.state,
            presence,
            now             : T3,
            platform        : 'darwin',
            measureVolume   : async () => ({freeBytes: 129 * GIB, totalBytes: 1800 * GIB}),
            measureRoot     : async () => null,
            measureWorktrees: async () => [],
            measureShared   : async () => ({bySeatName: new Map(), hotspots: []}),
            admitWake       : async obs => {
                const checked = validateOpenWorkObservation(obs);
                expect(checked.errors).toEqual([]);
                admitted.push(checked.observation);
                return {messageId: 'MESSAGE:rec'}
            }
        });

        expect(recovered.action).toBe('recovered');
        expect(recovered.state.active).toBe(false);
        const recSummary = composeOpenWorkWake(admitted.at(-1));
        expect(recSummary.subject).toBe(`defect-note: [recovered] ${summaryMsg.subject.slice('defect-note: '.length)}`);

        // A later drop opens a fresh episode with a new episode timestamp
        const reopened = await reconcileHostDiskPressure({
            volumePath      : '/fixture/agents',
            seats           : [SEATS[0]],
            minFreeBytes    : MIN_FREE,
            seatFloorBytes  : SEAT_FLOOR,
            state           : recovered.state,
            now             : T4,
            platform        : 'linux',
            measureVolume   : async () => ({freeBytes: 20 * GIB, totalBytes: 1800 * GIB}),
            measureRoot     : async () => roots['/fixture/agents/neo-gpt-emmy'],
            measureWorktrees: async () => [],
            measureShared   : async () => ({bySeatName: new Map(), hotspots: []}),
            admitWake       : async obs => { admitted.push(obs); return {messageId: 'MESSAGE:reopen'} }
        });

        expect(reopened.action).toBe('opened');
        expect(reopened.state.episode).not.toBe(open.state.episode);
        expect(admitted.at(-1).to).toBe('@neo-gpt-emmy');
        expect(admitted.at(-1).hostDisk.apfsClonesPossible).toBe(false)
    });

    test('unmeasurable volume or seat root emits no wakes, deletes nothing, and logs the reason', async () => {
        const log = quietLog(), admitted = [];

        const missingVol = await measureVolumeFreeBytes('/nonexistent/volume', {
            statfsFn: async () => { throw new Error('ENOENT') },
            log
        });
        expect(missingVol).toBeNull();
        expect(log.warnings.some(w => w.includes('unable to measure host volume'))).toBe(true);

        const unmeasurable = await reconcileHostDiskPressure({
            volumePath    : '/nonexistent/volume',
            seats         : SEATS,
            minFreeBytes  : MIN_FREE,
            seatFloorBytes: SEAT_FLOOR,
            now           : T1,
            measureVolume : async () => null,
            admitWake     : async obs => { admitted.push(obs); return {messageId: 'MESSAGE:nope'} },
            log
        });
        expect(unmeasurable.action).toBe('unmeasurable');
        expect(admitted).toEqual([]);

        const skippedRoots = await reconcileHostDiskPressure({
            volumePath      : '/fixture/agents',
            seats           : [SEATS[0]],
            minFreeBytes    : MIN_FREE,
            seatFloorBytes  : SEAT_FLOOR,
            now             : T1,
            measureVolume   : async () => ({freeBytes: 10 * GIB, totalBytes: 1800 * GIB}),
            measureRoot     : async () => null,
            measureWorktrees: async () => [],
            measureShared   : async () => ({bySeatName: new Map(), hotspots: []}),
            admitWake       : async obs => { admitted.push(obs); return {messageId: 'MESSAGE:nope'} },
            log
        });
        expect(skippedRoots.wokenSeats).toEqual([]);
        expect(admitted).toEqual([])
    });

    test('parses git worktree porcelain output and measures real temp filesystem directories without following symlinks or deleting anything', async () => {
        const porcelain = [
            'worktree /agents/vega/neomjs/neo',
            'HEAD 3dffd5e78f',
            'branch refs/heads/dev',
            '',
            'worktree /agents/vega/neomjs/neo-wt-23544',
            'HEAD cb4df93bdb',
            'branch refs/heads/vega/23544-errors-below-deposit',
            '',
            'worktree /Users/Shared/mnemosyne/open-house/wt-tip',
            'HEAD e1e608c1',
            'detached',
            'prunable gitdir file points to non-existent location'
        ].join('\n');

        expect(parsePorcelainWorktrees(porcelain, 'neomjs/neo')).toEqual([
            {repo: 'neomjs/neo', path: '/agents/vega/neomjs/neo-wt-23544', branch: 'vega/23544-errors-below-deposit', prunable: false},
            {repo: 'neomjs/neo', path: '/Users/Shared/mnemosyne/open-house/wt-tip', branch: null, prunable: true}
        ]);

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-disk-test-'));
        try {
            const
                seatDir    = path.join(tmp, 'neo-gemini-maryam'),
                stageDir   = path.join(seatDir, 'neomjs', 'neo-stage'),
                harnessDir = path.join(seatDir, 'harness', 'codex'),
                sharedDir  = path.join(tmp, 'shared'),
                outsideDir = path.join(tmp, 'outside');

            fs.mkdirSync(stageDir, {recursive: true});
            fs.mkdirSync(harnessDir, {recursive: true});
            fs.mkdirSync(path.join(sharedDir, 'maryam'), {recursive: true});
            fs.mkdirSync(path.join(sharedDir, 'legacy-backups'), {recursive: true});
            fs.mkdirSync(outsideDir, {recursive: true});
            fs.writeFileSync(path.join(stageDir, 'big.bin'), Buffer.alloc(16384, 1));
            fs.writeFileSync(path.join(harnessDir, 'small.bin'), Buffer.alloc(4096, 2));
            fs.writeFileSync(path.join(outsideDir, 'huge.bin'), Buffer.alloc(65536, 3));
            fs.writeFileSync(path.join(sharedDir, 'maryam', 'clip.bin'), Buffer.alloc(8192, 4));
            fs.writeFileSync(path.join(sharedDir, 'legacy-backups', 'old.bin'), Buffer.alloc(32768, 5));
            // Symlink pointing outside must NEVER be followed or counted
            fs.symlinkSync(outsideDir, path.join(seatDir, 'neomjs', 'linked-outside'));

            const measured = await measureSeatRoot(seatDir);
            expect(measured.bytes).toBeGreaterThanOrEqual(16384 + 4096);
            expect(measured.bytes).toBeLessThan(65536);
            expect(measured.topFolders.map(f => f.name)).toContain('neomjs/neo-stage');
            expect(measured.topFolders.map(f => f.name)).not.toContain('neomjs/linked-outside');

            const sharedRes = await measureSharedRoot(sharedDir, new Set(['maryam']), {floorBytes: 1024});
            expect(sharedRes.bySeatName.get('maryam')?.bytes).toBeGreaterThanOrEqual(8192);
            expect(sharedRes.hotspots.map(h => h.name)).toEqual(['legacy-backups']);

            // Hardlinked inode across root file, expanded container file, and subtree must be counted strictly once
            const hlDir = path.join(tmp, 'hardlink-seat');
            fs.mkdirSync(path.join(hlDir, 'neomjs', 'neo-stage'), {recursive: true});
            const srcFile = path.join(hlDir, 'root-copy.bin');
            fs.writeFileSync(srcFile, Buffer.alloc(75, 9));
            fs.linkSync(srcFile, path.join(hlDir, 'neomjs', 'container-copy.bin'));
            fs.linkSync(srcFile, path.join(hlDir, 'neomjs', 'neo-stage', 'nested-copy.bin'));
            const
                statSingle   = fs.lstatSync(srcFile),
                expectedOnce = statSingle.blocks > 0 ? statSingle.blocks * 512 : statSingle.size,
                hlMeasured   = await measureSeatRoot(hlDir);
            expect(hlMeasured.bytes).toBe(expectedOnce);
            // Verify false threshold crossing is prevented when floor sits between 1x and 2x the inode's bytes
            const hlAdmitted = [];
            await reconcileHostDiskPressure({
                volumePath      : hlDir,
                seats           : [{id: 'hardlink-seat', identity: '@seat-hl', rootPath: hlDir}],
                minFreeBytes    : MIN_FREE,
                seatFloorBytes  : expectedOnce + 1,
                now             : T1,
                measureVolume   : async () => ({freeBytes: 10 * GIB, totalBytes: 1800 * GIB}),
                measureWorktrees: async () => [],
                measureShared   : async () => ({bySeatName: new Map(), hotspots: []}),
                admitWake       : async obs => { hlAdmitted.push(obs); return {messageId: 'MESSAGE:hl'} }
            });
            expect(hlAdmitted).toEqual([]);

            // Confirm helper utilities
            expect(sharedSeatNameOf({id: 'neo-gemini-maryam'})).toBe('maryam');
            expect(isSeatAsleepOrDark('@neo-opus-grace', {asleep: {'@neo-opus-grace': '2026-12-21T05:30:00.000Z'}})).toBe(true);
            expect(isSeatAsleepOrDark('@neo-gemini-maryam', {online: ['@neo-gemini-maryam']})).toBe(false);

            // Confirm stubbed listSeatExtraWorktrees only invokes git on primary .git directories
            fs.mkdirSync(path.join(stageDir, '.git'), {recursive: true});
            const gitCalls = [];
            const wts      = await listSeatExtraWorktrees(seatDir, {
                execFileFn: async (cmd, args) => {
                    gitCalls.push([cmd, ...args]);
                    return {stdout: porcelain}
                }
            });
            expect(gitCalls).toEqual([['git', '-C', stageDir, 'worktree', 'list', '--porcelain']]);
            expect(wts).toHaveLength(2);
            expect(wts[0].prunable).toBe(true); // prunable sorted first
            // Verify nothing was deleted
            expect(fs.existsSync(path.join(stageDir, 'big.bin'))).toBe(true)
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true})
        }
    });

    test('sustained episode persists recipients across ticks and restarts, retries failed admissions, reconsiders newly eligible/unreadable roots, recovers, and reopens cleanly', async () => {
        const
            log      = quietLog(),
            attempts = [],
            admitted = [],
            seats    = [
                {id: 'seat-a', identity: '@seat-a', rootPath: '/r/a'},
                {id: 'seat-b', identity: '@seat-b', rootPath: '/r/b'},
                {id: 'seat-c', identity: '@seat-c', rootPath: '/r/c'},
                {id: 'seat-d', identity: '@seat-d', rootPath: '/r/d'}
            ];
        let bFails = true,
            sizes  = {'/r/a': 120, '/r/b': 140, '/r/c': 75, '/r/d': null};

        const runTick = (at, free, state) => reconcileHostDiskPressure({
            volumePath      : '/r',
            seats,
            minFreeBytes    : 50,
            seatFloorBytes  : 100,
            state,
            now             : at,
            platform        : 'linux',
            measureVolume   : async () => ({freeBytes: free, totalBytes: 1000}),
            measureRoot     : async p => sizes[p] === null ? null : {bytes: sizes[p], topFolders: [{name: 'work', bytes: sizes[p], modifiedAt: new Date(at).toISOString()}]},
            measureWorktrees: async () => [],
            measureShared   : async () => ({bySeatName: new Map(), hotspots: []}),
            admitWake       : async obs => {
                const checked = validateOpenWorkObservation(obs);
                expect(checked.errors).toEqual([]);
                attempts.push({to: obs.to, episode: obs.episode, at});
                if (obs.to === '@seat-b' && bFails) {
                    throw new Error('transient plane timeout')
                }
                admitted.push({to: obs.to, episode: obs.episode, at});
                return {messageId: `MESSAGE:${admitted.length}`}
            },
            log
        });

        // Tick 1 (T1): A (120) succeeds, B (140) throws once, C (75) below floor, D unreadable
        const t1 = await runTick(T1, 10, null);
        expect(t1.action).toBe('opened');
        expect(t1.persistedProgress).toBe(true);
        expect(t1.state.wokenSeats).toEqual(['@seat-a']);
        expect(attempts.map(x => x.to)).toEqual(['@seat-a', '@seat-b']);

        // Simulate restart by JSON-round-tripping persisted state; B now succeeds, C grows 75 -> 130, D becomes readable at 150
        const reloaded = JSON.parse(JSON.stringify(t1.state));
        bFails = false;
        sizes  = {'/r/a': 120, '/r/b': 140, '/r/c': 130, '/r/d': 150};

        // Tick 2 (T2): A is NOT repeated; B retried, C and D reconsidered under the SAME episode
        const t2 = await runTick(T2, 10, reloaded);
        expect(t2.action).toBe('updated');
        expect(t2.persistedProgress).toBe(true);
        expect(t2.state.episode).toBe(t1.state.episode);
        expect(t2.state.wokenSeats).toEqual(['@seat-a', '@seat-b', '@seat-c', '@seat-d']);
        expect(admitted.filter(x => x.at === T2).map(x => x.to)).toEqual(['@seat-b', '@seat-c', '@seat-d']);
        expect(admitted.every(x => x.episode === t1.state.episode)).toBe(true);

        // Tick 3 (T3): still under pressure — zero further attempts for A/B/C/D
        const attemptsBeforeT3 = attempts.length;
        const t3               = await runTick(T3, 10, JSON.parse(JSON.stringify(t2.state)));
        expect(t3.action).toBe('still-active');
        expect(attempts).toHaveLength(attemptsBeforeT3);

        // Recovery above threshold closes the episode
        const tRec = await runTick(T4, 80, JSON.parse(JSON.stringify(t3.state)));
        expect(tRec.action).toBe('recovered');
        expect(tRec.state.active).toBe(false);
        expect(tRec.state.wokenSeats).toEqual([]);

        // Second drop opens a fresh episode and wakes A (and peers) cleanly without reusing T1's episode
        const T5    = T4 + 15 * 60 * 1000;
        const tDrop = await runTick(T5, 10, JSON.parse(JSON.stringify(tRec.state)));
        expect(tDrop.action).toBe('opened');
        expect(tDrop.state.episode).not.toBe(t1.state.episode);
        expect(admitted.filter(x => x.at === T5).map(x => x.to)).toEqual(['@seat-a', '@seat-b', '@seat-c', '@seat-d']);
        // Confirm A was only woken once in episode 1 (T1) and once in episode 2 (T5)
        expect(admitted.filter(x => x.to === '@seat-a').map(x => x.episode)).toEqual([t1.state.episode, tDrop.state.episode])
    });

    test('bounds oversized worktree paths, folder names, and hotspot names at production without suppressing the alert or shortening cleanup paths', async () => {
        const
            longPath    = `/Users/tobiasuhlig/.neo-ai/agents/neo-opus-vega/neomjs/${'very-long-worktree-segment-'.repeat(7)}end`,
            longFolder  = `neomjs/${'deep-folder-name-'.repeat(11)}tail`,
            longHotspot = `legacy-shared-${'hotspot-segment-'.repeat(8)}end`,
            admitted    = [];

        expect(longPath.length).toBeGreaterThan(200);
        expect(longFolder.length).toBeGreaterThan(160);
        expect(longHotspot.length).toBeGreaterThan(120);

        const res = await reconcileHostDiskPressure({
            volumePath    : '/fixture/agents',
            seats         : [SEATS[0]],
            sharedRoot    : '/Users/Shared',
            minFreeBytes  : MIN_FREE,
            seatFloorBytes: SEAT_FLOOR,
            now           : T1,
            platform      : 'darwin',
            measureVolume : async () => ({freeBytes: 20 * GIB, totalBytes: 1800 * GIB}),
            measureRoot   : async () => ({
                bytes     : 100 * GIB,
                topFolders: [
                    {name: longFolder, bytes: 60 * GIB, modifiedAt: '2026-12-20T12:00:00.000Z'},
                    {name: 'neomjs/neo-stage', bytes: 40 * GIB, modifiedAt: '2026-12-20T12:00:00.000Z'}
                ]
            }),
            measureWorktrees: async () => [
                {repo: 'neomjs/neo', path: longPath, branch: 'vega/long', prunable: false},
                {repo: 'neomjs/neo', path: '/fixture/agents/neo-gpt-emmy/neomjs/neo-wt-ok', branch: 'emmy/ok', prunable: true}
            ],
            measureShared   : async () => ({
                bySeatName: new Map(),
                hotspots  : [
                    {name: longHotspot, bytes: 60 * GIB, modifiedAt: '2026-12-20T12:00:00.000Z'},
                    {name: 'ok-hotspot', bytes: 30 * GIB, modifiedAt: '2026-12-20T12:00:00.000Z'}
                ]
            }),
            admitWake       : async obs => {
                const checked = validateOpenWorkObservation(obs);
                expect(checked.errors, JSON.stringify(obs)).toEqual([]);
                admitted.push(checked.observation);
                return {messageId: `MESSAGE:${admitted.length}`}
            }
        });

        expect(res.action).toBe('opened');
        expect(res.wokenSeats).toEqual(['@neo-gpt-emmy']);

        const seatObs = admitted.find(o => o.kind === 'host-disk-pressure');
        expect(seatObs.hostDisk.topFolders.map(f => f.name)).toEqual(['neomjs/neo-stage']);
        expect(seatObs.hostDisk.omittedFolders).toBe(1);
        expect(seatObs.hostDisk.extraWorktrees.map(w => w.path)).toEqual(['/fixture/agents/neo-gpt-emmy/neomjs/neo-wt-ok']);
        expect(seatObs.hostDisk.omittedWorktrees).toBe(1);

        const seatWake = composeOpenWorkWake(seatObs);
        expect(seatWake.subject).toContain('2 extra worktrees');
        expect(seatWake.body).toContain('1 top folder omitted');
        expect(seatWake.body).toContain('1 additional worktree omitted');
        expect(seatWake.body).not.toContain('very-long-worktree-segment');
        expect(seatWake.body).not.toContain('deep-folder-name');

        const sumObs = admitted.find(o => o.kind === 'host-disk-pressure-summary');
        expect(sumObs.hostDiskSummary.sharedHotspots.map(h => h.name)).toEqual(['ok-hotspot']);
        expect(sumObs.hostDiskSummary.omittedHotspots).toBe(1);
        const sumWake = composeOpenWorkWake(sumObs);
        expect(sumWake.body).toContain('1 additional shared hotspot omitted');
        expect(sumWake.body).not.toContain('hotspot-segment')
    });

    test('wireFleetHostDiskPressure runs off the awaited open-work pulse, respects cooldown/persistence, and drains cleanly on stop()', async () => {
        const
            {wireFleetHostDiskPressure} = await import('../../../../../../ai/services/fleet/wireFleetHostDiskPressure.mjs'),
            {wireFleetOpenWorkSource}   = await import('../../../../../../ai/services/fleet/wireFleetOpenWorkSource.mjs'),
            tmp                         = fs.mkdtempSync(path.join(os.tmpdir(), 'host-disk-wire-'));

        try {
            let nowMs          = T1,
                persisted      = null,
                diskCalls      = 0,
                releaseBlocked = null,
                observedSignal = null,
                pulsesObserved = 0,
                githubQueries  = 0;

            const disk = wireFleetHostDiskPressure({
                registry      : {
                    getAgentsRoot: () => '/fixture/agents',
                    listAgents   : () => [{id: 'neo-gpt-emmy', githubUsername: 'neo-gpt-emmy'}]
                },
                store         : {load: () => persisted, save: next => { persisted = next }},
                admitWake     : async () => ({messageId: 'MESSAGE:wired'}),
                isEnabled     : () => true,
                now           : () => nowMs,
                sweepThrowaway: null,
                reconcile     : async args => {
                    diskCalls++;
                    observedSignal = args.signal;
                    expect(args.volumePath).toBe('/fixture/agents');
                    expect(args.seats[0].identity).toBe('@neo-gpt-emmy');
                    if (diskCalls === 1) {
                        await new Promise(resolve => {
                            releaseBlocked = resolve;
                            args.signal?.addEventListener('abort', resolve, {once: true})
                        })
                    }
                    if (args.signal?.aborted) {
                        return {action: 'aborted', persistedProgress: false, state: args.state ?? {active: false}}
                    }
                    return {
                        action           : diskCalls === 1 ? 'opened' : 'updated',
                        persistedProgress: true,
                        state            : {active: true, episode: new Date(T1).toISOString(), wokenSeats: ['@neo-gpt-emmy'], summaryPublished: false}
                    }
                }
            });

            // Triggered fire-and-forget from openWork onPulse (exact devFleetServer pattern):
            // a blocked disk scan MUST NOT block subsequent GitHub review observations.
            const ow = wireFleetOpenWorkSource({
                registry: {
                    getDataDir: () => tmp,
                    listAgents: () => [{
                        id            : 'neo-gpt-emmy',
                        githubUsername: 'neo-gpt-emmy',
                        metadata      : {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}
                    }],
                    resolveCredential: () => 'fixture-pat'
                },
                bridge : {},
                pulseMs: 60 * 60 * 1000,
                now    : () => new Date(nowMs),
                query  : async () => {
                    githubQueries++;
                    return {
                        viewer   : {id: 'issuer-1'},
                        rateLimit: {cost: 1, limit: 5000, remaining: 4999, resetAt: '2026-12-21T03:00:00Z'},
                        search   : {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}
                    }
                },
                onPulse : () => {
                    pulsesObserved++;
                    void disk.pulse()
                }
            });

            try {
                // First pulse starts the blocked disk scan and resolves immediately without waiting for it
                const p1   = ow.pulse();
                const obs1 = await p1;
                expect(obs1.observedAt).toBe(new Date(T1).toISOString());
                expect(pulsesObserved).toBe(1);
                expect(diskCalls).toBe(1);
                expect(typeof releaseBlocked).toBe('function');

                // Advance clock 301s while disk scan is STILL blocked: second open-work pulse MUST return a new promise and fresh observation
                nowMs = T1 + 301 * 1000;
                const p2 = ow.pulse();
                expect(p2).not.toBe(p1);
                const obs2 = await p2;
                expect(obs2.observedAt).toBe(new Date(nowMs).toISOString());
                expect(pulsesObserved).toBe(2);
                expect(githubQueries).toBeGreaterThanOrEqual(2);
                // Single-flight: overlapping pulse during active scan did not spawn a second disk scan
                expect(diskCalls).toBe(1);

                // Release first scan and verify persisted state
                releaseBlocked();
                await disk.pulse();
                expect(persisted?.active).toBe(true);

                // Inside 15-minute cooldown window: skipped
                nowMs = T1 + 60 * 1000;
                await disk.pulse();
                expect(diskCalls).toBe(1);

                // Past 15-minute cooldown window: runs again
                nowMs = T1 + 16 * 60 * 1000;
                await disk.pulse();
                expect(diskCalls).toBe(2);

                // Shutdown stop() aborts and drains any active scan and refuses further starts
                let releaseStop;
                const stoppingDisk = wireFleetHostDiskPressure({
                    registry      : {getAgentsRoot: () => '/fixture/agents', listAgents: () => [{id: 'neo-gpt-emmy', githubUsername: 'neo-gpt-emmy'}]},
                    store         : {load: () => null, save: () => {}},
                    admitWake     : async () => ({messageId: 'MESSAGE:stop'}),
                    now           : () => nowMs,
                    sweepThrowaway: null,
                    reconcile     : async ({signal}) => {
                        await new Promise(resolve => {
                            releaseStop = resolve;
                            signal?.addEventListener('abort', resolve, {once: true})
                        });
                        return {action: 'aborted', persistedProgress: false, state: {active: false}}
                    }
                });

                const activeScan = stoppingDisk.pulse();
                expect(typeof releaseStop).toBe('function');
                const drained = await stoppingDisk.stop();
                expect(drained?.action).toBe('aborted');
                expect(await activeScan).toEqual(drained);
                // After stop(), pulse() starts no new scan
                nowMs += 30 * 60 * 1000;
                expect(await stoppingDisk.pulse()).toBeNull();
                expect(observedSignal?.aborted).toBe(false)
            } finally {
                releaseBlocked?.();
                await ow.stop();
                await disk.stop()
            }
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true})
        }
    })
});
