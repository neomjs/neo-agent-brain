import {test, expect}  from '@playwright/test';
import boundRosterRead from '../../../../../../ai/services/fleet/boundRosterRead.mjs';

test.describe('boundRosterRead - late-settlement callback (#2155)', () => {
    test('rejects at timeoutMs with FLEET_AXIS_TIMEOUT, writes retention first, and invokes onLateAnswer once on late resolve', async () => {
        let nowMs = 1_700_000_000_000;
        let   resolveRead;
        const events  = [];
        const payload = {generatedAt: '2026-12-06T23:55:00.000Z', agents: [{identity: '@alice'}]};

        const bounded = boundRosterRead(
            () => new Promise(resolve => { resolveRead = resolve }),
            'presence',
            30,
            {
                maxRetainedAgeMs: 120_000,
                now             : () => nowMs,
                readRetained    : () => null,
                writeRetained   : (value, settledAtMs) => events.push(['write', value, settledAtMs]),
                onLateAnswer    : (value, settledAtMs) => events.push(['late', value, settledAtMs])
            }
        );

        await expect(bounded()).rejects.toMatchObject({
            code   : 'FLEET_AXIS_TIMEOUT',
            message: 'presence read still pending after 30 ms'
        });

        expect(events).toEqual([]);

        nowMs += 80;
        resolveRead(payload);
        await new Promise(resolve => setImmediate(resolve));

        expect(events).toEqual([
            ['write', payload, 1_700_000_000_080],
            ['late',  payload, 1_700_000_000_080]
        ])
    });

    test('does not invoke onLateAnswer when read resolves inside timeoutMs', async () => {
        const events  = [];
        const payload = {generatedAt: '2026-12-06T23:55:00.000Z', agents: []};

        const bounded = boundRosterRead(
            async () => payload,
            'presence',
            100,
            {
                now          : () => 1_700_000_000_000,
                writeRetained: (value, settledAtMs) => events.push(['write', value, settledAtMs]),
                onLateAnswer : (value, settledAtMs) => events.push(['late', value, settledAtMs])
            }
        );

        await expect(bounded()).resolves.toEqual(payload);
        await new Promise(resolve => setImmediate(resolve));

        expect(events).toEqual([['write', payload, 1_700_000_000_000]])
    });

    test('does not invoke writeRetained or onLateAnswer when a timed-out read rejects late', async () => {
        let   rejectRead;
        const events = [];

        const bounded = boundRosterRead(
            () => new Promise((_, reject) => { rejectRead = reject }),
            'presence',
            30,
            {
                now          : () => 1_700_000_000_000,
                readRetained : () => null,
                writeRetained: () => events.push('write'),
                onLateAnswer : () => events.push('late')
            }
        );

        await expect(bounded()).rejects.toMatchObject({code: 'FLEET_AXIS_TIMEOUT'});

        rejectRead(new Error('plane offline'));
        await new Promise(resolve => setImmediate(resolve));

        expect(events).toEqual([])
    });

    test('does not invoke onLateAnswer when timeout served an unexpired retained snapshot (zero sustained-slow storm)', async () => {
        let nowMs = 1_700_000_000_000;
        let   resolveRead;
        const events = [];
        const prior  = {generatedAt: '2026-12-06T23:54:00.000Z', agents: [{identity: '@alice'}]};
        const fresh  = {generatedAt: '2026-12-06T23:55:00.000Z', agents: [{identity: '@alice'}]};

        const bounded = boundRosterRead(
            () => new Promise(resolve => { resolveRead = resolve }),
            'presence',
            30,
            {
                maxRetainedAgeMs: 120_000,
                now             : () => nowMs,
                readRetained    : () => ({payload: prior, settledAtMs: nowMs - 10_000}),
                writeRetained   : (value, settledAtMs) => events.push(['write', value, settledAtMs]),
                onLateAnswer    : (value, settledAtMs) => events.push(['late', value, settledAtMs])
            }
        );

        await expect(bounded()).resolves.toEqual(prior);

        nowMs += 80;
        resolveRead(fresh);
        await new Promise(resolve => setImmediate(resolve));

        expect(events).toEqual([['write', fresh, 1_700_000_000_080]])
    })
});
