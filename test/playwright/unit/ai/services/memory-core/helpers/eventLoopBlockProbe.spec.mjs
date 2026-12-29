import {test, expect}              from '@playwright/test';
import {mock}                      from 'node:test';
import {performance}               from 'node:perf_hooks';
import {createEventLoopBlockProbe} from '../../../../../../../ai/services/memory-core/helpers/eventLoopBlockProbe.mjs';

// Nothing on a blocked loop can report the block while it lasts; the probe measures it from the late
// tick after it, so the culprit has usually returned by then and must still be named.

const
    busyWait = ms => {
        const end = performance.now() + ms;

        while (performance.now() < end) { /* the block */ }
    },
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test.describe('ai/services/memory-core/helpers/eventLoopBlockProbe', () => {
    test('a synchronous block past the threshold is reported once, with its GC time and every call in flight across it', async () => {
        const blocks = [],
              probe  = createEventLoopBlockProbe({onBlock: block => blocks.push(block), thresholdMs: 150, intervalMs: 20});

        try {
            probe.callStarted('ended-before');
            probe.callEnded('ended-before');
            await sleep(200);

            probe.callStarted('in-flight');
            probe.callStarted('culprit');
            probe.noteGc(performance.now() + 10, 40);
            busyWait(400);
            // the blocking call returns before the late tick runs
            probe.callEnded('culprit');

            await expect.poll(() => blocks.length, {timeout: 2_000}).toBe(1);
            // the ticks after it run on time
            await sleep(100);

            expect(blocks).toHaveLength(1);
            expect(blocks[0].durationMs).toBeGreaterThanOrEqual(350);
            expect(blocks[0].gcMs).toBeGreaterThanOrEqual(40);
            expect(blocks[0].callIds.sort()).toEqual(['culprit', 'in-flight']);
            expect(Math.abs(Date.now() - blocks[0].endedAt)).toBeLessThan(2_000);
        } finally {
            probe.stop()
        }
    });

    test('a quiet tick reports nothing and consecutive long windows retain only their own evidence', async () => {
        let now = 0, probe, tick;

        const blocks = [],
              clock  = mock.method(performance, 'now', () => now),
              timer  = mock.method(globalThis, 'setInterval', fn => {tick = fn; return {}});

        try {
            probe = createEventLoopBlockProbe({onBlock: block => blocks.push(block)});
            probe.callStarted('early');
            now = 500;
            tick();
            now = 5_000;
            probe.callEnded('early');
            await probe.trackJob('short', () => {});
            probe.noteGc(4_890, 110);
            now = 65_001;
            tick();
            expect(blocks).toEqual([]);

            probe.noteGc(now - 10, 30);
            now += 80_000;
            tick();
            expect(blocks).toMatchObject([{durationMs: 64_001, gcMs: 120, callIds: ['early', 'job:short:1']}]);
            now += 500;
            tick();
            expect(blocks[1]).toMatchObject({durationMs: 79_500, gcMs: 20, callIds: []});
        } finally {
            timer.mock.restore();
            clock.mock.restore();
            probe?.stop()
        }
    });

    test('a tracked job is named, and neither a returned nor a throwing job leaks into an untracked timer', async () => {
        const blocks = [],
              probe  = createEventLoopBlockProbe({onBlock: block => blocks.push(block), thresholdMs: 150, intervalMs: 20});

        try {
            await sleep(100);

            const result = await probe.trackJob('drain', async () => {
                await sleep(10);
                busyWait(400);
                return 'drained'
            });

            expect(result).toBe('drained');
            await expect.poll(() => blocks.length, {timeout: 2_000}).toBe(1);
            expect(blocks[0].callIds).toEqual(['job:drain:1']);

            await expect(probe.trackJob('canary', () => {throw new Error('canary failed')})).rejects.toThrow('canary failed');

            // Both the completed job and the one that threw must be absent from this later window.
            await new Promise(resolve => setTimeout(() => {busyWait(400); resolve()}, 50));
            await expect.poll(() => blocks.length, {timeout: 2_000}).toBe(2);
            expect(blocks[1].callIds).toEqual([])
        } finally {
            probe.stop()
        }
    });
});
