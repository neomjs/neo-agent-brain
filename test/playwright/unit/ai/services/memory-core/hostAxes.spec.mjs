import {setup} from '../../../../setup.mjs';
setup({appConfig: {name: 'HostAxesTest'}, neoConfig: {unitTestMode: true}});

import {test, expect}  from '@playwright/test';
import fs              from 'node:fs';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import Neo             from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import 'neo.mjs/src/manager/Instance.mjs';
import RequestContextService from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import AiConfig              from '../../../../../../ai/mcp/server/memory-core/config.template.mjs';
import {
    readHostSeatsAxes,
    resetHostAxesStore,
    writeHostAxes
} from '../../../../../../ai/services/memory-core/hostAxesStore.mjs';
import {
    hostAxesPublicationOf,
    wireFleetHostAxes
} from '../../../../../../ai/services/fleet/wireFleetHostAxes.mjs';
import {HARNESS_TYPES} from '../../../../../../src/fleet/contract/harnessTypes.mjs';

const
    root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
    NOW  = Date.parse('2026-12-06T06:00:00.000Z'),
    TTL  = AiConfig.whoIsOnline.hostAxesTtlMs;

test.describe('hostAxesStore', () => {
    test.beforeEach(() => resetHostAxesStore());
    test.afterAll(() => resetHostAxesStore());

    test('declares 180 s default TTL in AiConfig template and refuses missing ttlMs without hidden fallback (AC-4)', () => {
        expect(TTL).toBe(180_000);
        expect(() => readHostSeatsAxes({now: NOW})).toThrow(/positive finite ttlMs/);
        expect(() => readHostSeatsAxes({now: NOW, ttlMs: 0})).toThrow(/positive finite ttlMs/)
    });

    test('stores multi-seat sorted entries, replaces publisher copy whole, and evaluates staleness against receipt clock (AC-3, AC-4)', () => {
        // Producer publishedAt is older than TTL, yet receipt clock (NOW) governs freshness.
        const receipt = writeHostAxes('@host-operator', {
            publishedAt: new Date(NOW - 600_000).toISOString(),
            seats      : [
                {identity: '@Neo-Multi', seatId: 'seat-b', harnessType: 'claude-desktop'},
                {identity: '@neo-multi', seatId: 'seat-a', harnessType: 'claude-code'},
                {identity: '@neo-solo',  seatId: 'solo-1', harnessType: 'antigravity'}
            ]
        }, {now: NOW});

        expect(receipt).toEqual({
            receivedAt   : new Date(NOW).toISOString(),
            publishedAt  : new Date(NOW - 600_000).toISOString(),
            seatCount    : 3,
            identityCount: 2
        });

        const fresh = readHostSeatsAxes({now: NOW + 179_000, ttlMs: TTL});
        expect(fresh.state).toBe('fresh');
        expect(fresh.byIdentity.get('@neo-multi')).toEqual([
            {seatId: 'seat-a', harnessType: 'claude-code'},
            {seatId: 'seat-b', harnessType: 'claude-desktop'}
        ]);
        expect(fresh.byIdentity.get('@neo-solo')).toEqual([{seatId: 'solo-1', harnessType: 'antigravity'}]);

        // Caller mutation isolation.
        fresh.byIdentity.get('@neo-solo').push({seatId: 'mutated', harnessType: 'codex'});
        expect(readHostSeatsAxes({now: NOW + 1000, ttlMs: TTL}).byIdentity.get('@neo-solo')).toHaveLength(1);

        // Expires past receipt-clock TTL.
        const stale = readHostSeatsAxes({now: NOW + 181_000, ttlMs: TTL});
        expect(stale.state).toBe('stale');
        expect(stale.byIdentity).toBeNull();
        expect(stale.receivedAt).toBe(new Date(NOW).toISOString());

        // Replacement replaces publisher's copy whole (omitted identity disappears).
        writeHostAxes('@host-operator', {
            publishedAt: new Date(NOW + 10_000).toISOString(),
            seats      : [{identity: '@neo-solo', seatId: 'solo-1', harnessType: 'codex'}]
        }, {now: NOW + 10_000});

        const replaced = readHostSeatsAxes({now: NOW + 11_000, ttlMs: TTL});
        expect(replaced.byIdentity.has('@neo-multi')).toBe(false);
        expect(replaced.byIdentity.get('@neo-solo')).toEqual([{seatId: 'solo-1', harnessType: 'codex'}]);

        // Process restart clears store to honest absent state.
        resetHostAxesStore();
        const absent = readHostSeatsAxes({now: NOW + 12_000, ttlMs: TTL});
        expect(absent.state).toBe('absent');
        expect(absent.byIdentity).toBeNull()
    });

    test('malformed publications write nothing and preserve the prior snapshot aging on its own clock (AC-2)', () => {
        writeHostAxes('@host-operator', {
            publishedAt: new Date(NOW).toISOString(),
            seats      : [{identity: '@neo-keep', seatId: 'keep-1', harnessType: 'codex'}]
        }, {now: NOW});

        const badPayloads = [
            [{publishedAt: 'not-a-date', seats: []}, /publishedAt/],
            [{publishedAt: new Date(NOW).toISOString(), seats: 'not-array'}, /seats must be an array/],
            [{publishedAt: new Date(NOW).toISOString(), seats: [{identity: 'no-at', seatId: 's1', harnessType: 'codex'}]}, /canonical @identity/],
            [{publishedAt: new Date(NOW).toISOString(), seats: [{identity: '@neo-x', seatId: '', harnessType: 'codex'}]}, /seatId/],
            [{publishedAt: new Date(NOW).toISOString(), seats: [{identity: '@neo-x', seatId: 's1', harnessType: 'unknown-vendor'}]}, /HARNESS_TYPES/],
            [{
                publishedAt: new Date(NOW).toISOString(),
                seats      : [
                    {identity: '@neo-x', seatId: 'dup', harnessType: 'codex'},
                    {identity: '@neo-x', seatId: 'dup', harnessType: 'claude-code'}
                ]
            }, /duplicate seatId/]
        ];

        for (const [payload, pattern] of badPayloads) {
            expect(() => writeHostAxes('@host-operator', payload, {now: NOW + 5000}), String(pattern)).toThrow(pattern)
        }

        const preserved = readHostSeatsAxes({now: NOW + 6000, ttlMs: TTL});
        expect(preserved.state).toBe('fresh');
        expect(preserved.receivedAt).toBe(new Date(NOW).toISOString());
        expect(preserved.byIdentity.get('@neo-keep')).toEqual([{seatId: 'keep-1', harnessType: 'codex'}])
    })
});

test.describe.configure({mode: 'serial'});
test.describe('publishHostAxes & who_is_online integration (AC-2, AC-3, AC-4)', () => {
    let GraphService, WakeSubscriptionService, publishHostAxes, originalAutoSave, originalFamilyReader;

    const
        operator   = '@axes-operator',
        identities = [
            [operator,         {accountType: 'human', trustTier: 'owner'}],
            ['@axes-human',    {accountType: 'human', operator: false}],
            ['@axes-bridge',   {accountType: 'service'}],
            ['@axes-multi',    {accountType: 'agent', githubLogin: 'axes-multi',  participationStatus: 'active'}],
            ['@axes-benched',  {accountType: 'agent', githubLogin: 'axes-benched', participationStatus: 'operator_benched'}],
            ['@axes-dark',     {accountType: 'agent', githubLogin: 'axes-dark',   participationStatus: 'active'}],
            ['@axes-unmanaged',{accountType: 'agent', githubLogin: 'axes-unmanaged', participationStatus: 'active'}]
        ],
        as = (identity, fn) => RequestContextService.run({agentIdentityNodeId: identity}, fn);

    test.beforeAll(async () => {
        GraphService            = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        WakeSubscriptionService = (await import('../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs')).default;
        ({publishHostAxes}      = await import('../../../../../../ai/services/memory-core/openWorkWakeIntake.mjs'));
        const LifecycleService = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        await LifecycleService.ready();

        originalAutoSave     = GraphService.db.autoSave;
        originalFamilyReader = WakeSubscriptionService.familySourceReader;
        GraphService.db.autoSave = true;

        // Simulate unadmitted class-9 family source to prove harnessType never leaks into who_is_online.family.
        WakeSubscriptionService.familySourceReader = () => ({state: 'available', snapshot: {records: []}, subjectBindings: []});

        for (const [id, properties] of identities) {
            GraphService.upsertNode({id, type: 'AgentIdentity', name: id, properties: {sharedEntity: true, ...properties}})
        }
        resetHostAxesStore()
    });

    test.afterAll(() => {
        WakeSubscriptionService.familySourceReader = originalFamilyReader;
        GraphService.removeNodes(identities.map(([id]) => id));
        GraphService.db.autoSave = originalAutoSave;
        resetHostAxesStore()
    });

    test('authorizes verified human operator only; refuses managed seats, non-operator humans, Bridge-token/service callers, and unbound callers (AC-2)', async () => {
        const payload = {
            publishedAt: new Date().toISOString(),
            seats      : [{identity: '@axes-multi', seatId: 'multi-cli', harnessType: 'claude-code'}]
        };

        await expect(publishHostAxes(payload)).rejects.toThrow();
        // A Neural Link Bridge bearer does not bind a human-operator identity on Memory Core; even a
        // non-human service identity is refused at the operator gate.
        await expect(RequestContextService.run({auth: {token: 'nl-bridge-token'}}, () => publishHostAxes(payload)))
            .rejects.toThrow();
        for (const caller of ['@axes-multi', '@axes-human', '@axes-bridge']) {
            await expect(as(caller, () => publishHostAxes(payload)), caller)
                .rejects.toThrow(/host-axes operational publications are admitted from the Fleet's human operator only/)
        }

        // Unpopulated store reports degraded/none in both verbose and terse modes, and seats: null (never []).
        const before = await WakeSubscriptionService.whoIsOnline({verbose: true});
        expect(before.axes.seats.capability).toMatchObject({state: 'degraded', confidence: 'none', source: null, plane: 'host'});
        expect(before.agents.find(a => a.identity === '@axes-multi')?.seats).toBeNull();
        expect(before.agents.find(a => a.identity === '@axes-unmanaged')?.seats).toBeNull();

        const beforeTerse = await WakeSubscriptionService.whoIsOnline({verbose: false});
        expect(beforeTerse.axes.seats.capability).toMatchObject({state: 'degraded', confidence: 'none', source: null, plane: 'host'});
        expect(beforeTerse.axes.unobserved).toEqual(['throttle', 'lifecycle', 'liveness']);
        expect(beforeTerse.agents).toBeUndefined();
        expect(beforeTerse.seats).toBeUndefined()
    });

    test('projects multi-seat, offline/benched seats, terse omission, TTL staleness, restart honesty, and class-9 family isolation (AC-3, AC-4)', async () => {
        const published = await as(operator, () => publishHostAxes({
            publishedAt: new Date().toISOString(),
            seats      : [
                {identity: '@axes-multi',   seatId: 'z-desktop', harnessType: 'claude-desktop'},
                {identity: '@axes-multi',   seatId: 'a-cli',     harnessType: 'codex'},
                {identity: '@axes-benched', seatId: 'bench-1',   harnessType: 'kimi-code'},
                {identity: '@axes-dark',    seatId: 'dark-1',    harnessType: 'antigravity'}
            ]
        }));

        const receivedMs = Date.parse(published.receivedAt);

        // Fresh verbose projection.
        const verbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(receivedMs + 1000)});
        const byId    = id => verbose.agents.find(a => a.identity === id);

        expect(verbose.axes.seats.capability).toMatchObject({
            source    : 'fleet:host-axes',
            plane     : 'host',
            signal    : 'fleet-registry-seats',
            state     : 'wired',
            confidence: 'observed',
            capturedAt: published.receivedAt
        });
        expect(byId('@axes-multi').seats).toEqual([
            {seatId: 'a-cli',     harnessType: 'codex'},
            {seatId: 'z-desktop', harnessType: 'claude-desktop'}
        ]);
        expect(byId('@axes-benched').seats).toEqual([{seatId: 'bench-1', harnessType: 'kimi-code'}]);
        expect(byId('@axes-dark').seats).toEqual([{seatId: 'dark-1', harnessType: 'antigravity'}]);
        expect(byId('@axes-unmanaged').seats, 'fresh snapshot positively reporting zero seats emits []').toEqual([]);

        // Strict class-9 family isolation: harnessType never fills family.
        for (const id of ['@axes-multi', '@axes-benched', '@axes-dark']) {
            expect(byId(id).family, `${id} family stays null without class-9 admission`).toBeNull()
        }

        // Terse projection carries axes.seats capability envelope and omits per-seat arrays.
        const terse = await WakeSubscriptionService.whoIsOnline({verbose: false, now: new Date(receivedMs + 1000)});
        expect(terse.axes.seats.capability).toMatchObject({state: 'wired', confidence: 'observed'});
        expect(terse.axes.unobserved).toEqual(['throttle', 'lifecycle', 'liveness']);
        expect(terse.agents).toBeUndefined();
        expect(terse.seats).toBeUndefined();

        // Past TTL (receivedAt + 181s) -> stale + seats: null in verbose, stale capability with omitted seats in terse.
        const staleVerbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(receivedMs + TTL + 1000)});
        expect(staleVerbose.axes.seats.capability).toMatchObject({state: 'stale', confidence: 'none'});
        expect(staleVerbose.agents.find(a => a.identity === '@axes-multi').seats).toBeNull();
        expect(staleVerbose.agents.find(a => a.identity === '@axes-unmanaged').seats).toBeNull();

        const staleTerse = await WakeSubscriptionService.whoIsOnline({verbose: false, now: new Date(receivedMs + TTL + 1000)});
        expect(staleTerse.axes.seats.capability).toMatchObject({state: 'stale', confidence: 'none'});
        expect(staleTerse.axes.unobserved).toEqual(['throttle', 'lifecycle', 'liveness']);
        expect(staleTerse.agents).toBeUndefined();
        expect(staleTerse.seats).toBeUndefined();

        // Memory Core restart clears in-memory copy -> degraded/none + seats: null (verbose) and degraded/none (terse).
        resetHostAxesStore();
        const postRestart = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(receivedMs + 2000)});
        expect(postRestart.axes.seats.capability).toMatchObject({state: 'degraded', confidence: 'none', source: null});
        expect(postRestart.agents.find(a => a.identity === '@axes-multi').seats).toBeNull();

        const postRestartTerse = await WakeSubscriptionService.whoIsOnline({verbose: false, now: new Date(receivedMs + 2000)});
        expect(postRestartTerse.axes.seats.capability).toMatchObject({state: 'degraded', confidence: 'none', source: null});
        expect(postRestartTerse.agents).toBeUndefined();
        expect(postRestartTerse.seats).toBeUndefined()
    });

    test('dispatches publish_host_axes through Memory Core toolService OpenAPI validation without touching class-9 identity publication (AC-2)', async () => {
        const {callTool, listTools}      = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs');
        const IdentityPublicationService = (await import('../../../../../../ai/services/memory-core/IdentityPublicationService.mjs')).default;
        const beforeClass9               = IdentityPublicationService.getIdentityPublicationSnapshot();

        // OpenAPI harnessType enum stays locked to canonical HARNESS_TYPES without drift.
        const toolDef     = listTools({tier: 'all'}).tools.find(t => t.name === 'publish_host_axes');
        const schemaEnum  = toolDef?.inputSchema?.properties?.seats?.items?.properties?.harnessType?.enum;
        expect(schemaEnum).toEqual(HARNESS_TYPES.map(entry => entry.type));

        // Schema-invalid harnessType is refused at the OpenAPI boundary before hitting the store.
        await expect(as(operator, () => callTool('publish_host_axes', {
            publishedAt: new Date().toISOString(),
            seats      : [{identity: '@axes-multi', seatId: 'bad-1', harnessType: 'not-a-harness'}]
        }))).rejects.toThrow();

        // Managed-seat caller is refused through toolService too.
        await expect(as('@axes-multi', () => callTool('publish_host_axes', {
            publishedAt: new Date().toISOString(),
            seats      : [{identity: '@axes-multi', seatId: 'ok-1', harnessType: 'codex'}]
        }))).rejects.toThrow(/human operator only/);

        // Verified operator succeeds through toolService and leaves class-9 identity publication untouched.
        const receipt = await as(operator, () => callTool('publish_host_axes', {
            publishedAt: new Date().toISOString(),
            seats      : [{identity: '@axes-multi', seatId: 'ok-1', harnessType: 'codex'}]
        }));
        expect(receipt.seatCount).toBe(1);
        expect(IdentityPublicationService.getIdentityPublicationSnapshot()).toEqual(beforeClass9);

        const who = await callTool('who_is_online', {verbose: true});
        expect(who.agents.find(a => a.identity === '@axes-multi')?.seats).toEqual([{seatId: 'ok-1', harnessType: 'codex'}]);
        expect(who.agents.find(a => a.identity === '@axes-multi')?.family).toBeNull()
    })
});

test.describe('wireFleetHostAxes publisher', () => {
    test('projects sorted managed definitions, reacts to definitionChange, deduplicates errors, and stops cleanly', async () => {
        const
            listeners = new Set(),
            published = [],
            warnings  = [];
        let defs = [
            {id: 'seat-b', githubUsername: 'Neo-Multi', harnessType: 'claude-desktop'},
            {id: 'seat-a', githubUsername: 'neo-multi', harnessType: 'codex'},
            {id: 'seat-bad', githubUsername: 'neo-bad', harnessType: 'unregistered-type'}
        ];
        const registry = {
            listAgents: () => defs,
            on        : (ev, fn) => ev === 'definitionChange' && listeners.add(fn),
            un        : (ev, fn) => ev === 'definitionChange' && listeners.delete(fn)
        };

        expect(hostAxesPublicationOf(defs, {now: () => NOW})).toEqual({
            publishedAt: new Date(NOW).toISOString(),
            seats      : [
                {identity: '@neo-multi', seatId: 'seat-a', harnessType: 'codex'},
                {identity: '@neo-multi', seatId: 'seat-b', harnessType: 'claude-desktop'}
            ]
        });

        let   shouldFail = false;
        const round      = wireFleetHostAxes({
            registry,
            now    : () => NOW,
            log    : {warn: msg => warnings.push(msg)},
            publish: async payload => {
                if (shouldFail) throw new Error('plane unreachable');
                published.push(payload)
            }
        });

        await round.publishNow();
        expect(published).toHaveLength(1);

        // definitionChange triggers publication automatically.
        defs = [...defs, {id: 'seat-c', githubUsername: 'neo-dark', harnessType: 'antigravity'}];
        for (const fn of listeners) fn();
        await Promise.resolve();
        await Promise.resolve();
        expect(published).toHaveLength(2);
        expect(published[1].seats.some(s => s.seatId === 'seat-c' && s.harnessType === 'antigravity')).toBe(true);

        // Failures log once per distinct message and do not throw.
        shouldFail = true;
        await round.publishNow();
        await round.publishNow();
        expect(warnings).toHaveLength(1);

        // stop() unregisters definitionChange and suppresses further publishes.
        shouldFail = false;
        round.stop();
        expect(listeners.size).toBe(0);
        await round.publishNow();
        expect(published).toHaveLength(2)
    });

    test('hostAxesStore imports neither identityRoots nor OS process sniffing', () => {
        const src = fs.readFileSync(path.join(root, 'ai/services/memory-core/hostAxesStore.mjs'), 'utf8');
        expect(src).not.toMatch(/identityRoots|child_process|execFileSync|spawn/);
    })
});
