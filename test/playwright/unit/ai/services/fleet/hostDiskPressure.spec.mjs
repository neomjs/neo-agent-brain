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

    test('below threshold: wakes seats above floor or holding extra worktrees once per episode, skips lean seats, wakes asleep seats via existing carrier, and emits episode summary', async () => {
        const admitted = [];
        const roots    = {
            '/fixture/agents/neo-gpt-emmy'       : {bytes: 427 * GIB, topFolders: TOP_EMMY},
            '/fixture/agents/neo-gemini-maryam'  : {bytes: 18 * GIB, topFolders: TOP_MARYAM},
            '/fixture/agents/neo-opus-grace'     : {bytes: 19 * GIB, topFolders: TOP_GRACE},
            '/fixture/agents/neo-fable-mnemosyne': {bytes: 20 * GIB, topFolders: [{name: 'neomjs/neo-stage', bytes: 10 * GIB, modifiedAt: '2026-12-18T12:00:00.000Z'}]}
        };
        const worktrees = {
            '/fixture/agents/neo-opus-grace': GRACE_WTS
        };
        const presence = {
            asleep: {'@neo-opus-grace': '2026-12-21T05:30:00.000Z'},
            dark  : ['@neo-fable-mnemosyne']
        };
        const shared = {
            bySeatName: new Map([['mnemosyne', 200 * GIB]]),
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
        // Emmy (427G > 25G), Grace (19G < 25G BUT holds 2 extra worktrees AND asleep), Mnemosyne (20G + 200G shared > 25G AND dark).
        // Maryam (18G, 0 shared, 0 extra worktrees) gets NO wake.
        expect(open.wokenSeats).toEqual(['@neo-gpt-emmy', '@neo-opus-grace', '@neo-fable-mnemosyne']);
        expect(admitted.filter(o => o.kind === 'host-disk-pressure').map(o => o.to))
            .toEqual(['@neo-gpt-emmy', '@neo-opus-grace', '@neo-fable-mnemosyne']);

        const graceWake = composeOpenWorkWake(admitted.find(o => o.to === '@neo-opus-grace'));
        expect(graceWake.subject).toContain('33.0 GiB free');
        expect(graceWake.subject).toContain('2 extra worktrees');
        expect(graceWake.body).toContain('neomjs/neo-agent-brain-1630');
        expect(graceWake.body).toContain('[prunable]');
        expect(graceWake.body).toContain('APFS note');
        expect(graceWake.body).toContain('deletes nothing automatically');

        // Summary defect-note emitted once for asleep/dark seats + unowned shared hotspot
        const summaries = admitted.filter(o => o.kind === 'host-disk-pressure-summary');
        expect(summaries).toHaveLength(1);
        expect(summaries[0].to).toBe('AGENT:*');
        expect(summaries[0].hostDiskSummary.state).toBe('opened');
        expect(summaries[0].hostDiskSummary.asleepSeats.map(s => s.seat)).toEqual(['@neo-opus-grace', '@neo-fable-mnemosyne']);
        expect(summaries[0].hostDiskSummary.sharedHotspots[0].name).toBe('neo-harness-backups');

        const summaryMsg = composeOpenWorkWake(summaries[0]);
        expect(summaryMsg.subject).toMatch(/^defect-note: fleet-host disk-pressure/);
        expect(summaryMsg.wakeSuppressed).toBe(true);

        // Second check while still below threshold: NO wake per interval
        const countBefore = admitted.length;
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
            measureRoot     : async () => { throw new Error('must not rescan while episode already active') },
            measureWorktrees: async () => [],
            measureShared   : async () => shared,
            admitWake       : async obs => { admitted.push(obs); return {messageId: 'MESSAGE:dup'} }
        });

        expect(repeat.action).toBe('still-active');
        expect(admitted).toHaveLength(countBefore);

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
            expect(sharedRes.bySeatName.get('maryam')).toBeGreaterThanOrEqual(8192);
            expect(sharedRes.hotspots.map(h => h.name)).toEqual(['legacy-backups']);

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

    test('wireFleetHostDiskPressure respects intervalMs cooldown, enable gate, and atomic episode persistence', async () => {
        const {wireFleetHostDiskPressure} = await import('../../../../../../ai/services/fleet/wireFleetHostDiskPressure.mjs');
        let   nowMs                       = T1, persisted = null, calls = 0;
        const round                       = wireFleetHostDiskPressure({
            registry: {
                getAgentsRoot: () => '/fixture/agents',
                listAgents   : () => [{id: 'neo-gpt-emmy', githubUsername: 'neo-gpt-emmy'}]
            },
            store    : {load: () => persisted, save: next => { persisted = next }},
            admitWake: async () => ({messageId: 'MESSAGE:wired'}),
            isEnabled: () => true,
            now      : () => nowMs,
            reconcile: async args => {
                calls++;
                expect(args.volumePath).toBe('/fixture/agents');
                expect(args.seats[0].identity).toBe('@neo-gpt-emmy');
                return {action: 'opened', state: {active: true, episode: new Date(args.now).toISOString(), wokenSeats: ['@neo-gpt-emmy'], summaryPublished: false}}
            }
        });

        await round();
        expect(calls).toBe(1);
        expect(persisted?.active).toBe(true);

        // Inside 15-minute cooldown window: skipped
        nowMs = T1 + 60 * 1000;
        await round();
        expect(calls).toBe(1);

        // Past cooldown window: runs again
        nowMs = T1 + 16 * 60 * 1000;
        await round();
        expect(calls).toBe(2)
    })
});
