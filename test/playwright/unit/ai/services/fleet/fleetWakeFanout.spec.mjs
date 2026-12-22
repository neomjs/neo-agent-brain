import {setup} from '../../../../setup.mjs';

const appName = 'FleetWakeFanoutTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {test, expect}  from '@playwright/test';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';

import ToolService             from '../../../../../../ai/mcp/ToolService.mjs';
import {createFleetWakeFanout} from '../../../../../../ai/services/fleet/fleetWakeFanout.mjs';

const
    __dirname         = path.dirname(fileURLToPath(import.meta.url)),
    memoryCoreOpenApi = path.resolve(__dirname, '../../../../../../ai/mcp/server/memory-core/openapi.yaml');

/**
 * A minimal SSE response double: collects head + frames, and lets the test fire the close /
 * error events exactly like a dropped or faulted EventSource does. `failWrites` makes every
 * write throw; `writableLength` simulates kernel-buffer backpressure.
 */
function createStream({failWrites = false, writableLength = 0} = {}) {
    const listeners = {};

    return {
        head     : null,
        chunks   : [],
        ended    : false,
        destroyed: false,
        failWrites,
        writableLength,
        writeHead(status, headers) {
            this.head = {status, headers}
        },
        write(chunk) {
            if (this.failWrites) {
                throw new Error('socket gone')
            }

            this.chunks.push(chunk)
        },
        end() {
            this.ended = true
        },
        destroy() {
            this.destroyed = true
        },
        on(event, handler) {
            listeners[event] = handler
        },
        close() {
            listeners.close?.()
        },
        error() {
            listeners.error?.()
        },
        events(name) {
            return this.chunks.filter(chunk => chunk.startsWith(`event: ${name}\n`))
        }
    }
}

function createArmedFanout({identity = '@viewer', now} = {}) {
    const fanout = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0, now});

    const calls = [];

    const callTool = async (name, args) => {
        calls.push({name, args});

        if (args.action === 'subscribe')  return {subscriptionId: 'WAKE_SUB:relay'};
        if (args.action === 'rotate-key') return {subscriptionId: 'WAKE_SUB:relay', signingKey: 'a'.repeat(64)};

        throw new Error(`unexpected action ${args.action}`)
    };

    return {
        fanout,
        calls,
        arm: () => fanout.armRelaySubscription({
            identity,
            wakeSelfBase: 'http://fleet-server:8083',
            callTool
        })
    }
}

test.describe('fleetWakeFanout - identity-keyed SSE fan-out + relay-subscription arming', () => {
    test('an undeclared self-address renders unarmed with its reason — never a guessed default', async () => {
        const fanout  = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0});
        const outcome = await fanout.armRelaySubscription({identity: null, wakeSelfBase: '', callTool: null});

        expect(outcome.armed).toBe(false);
        expect(outcome.reason).toContain('wakeSelfBase undeclared');
        expect(fanout.describeState().armed).toBe(false)
    });

    test('a missing plane client renders unarmed with its own distinct reason', async () => {
        const fanout  = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0});
        const outcome = await fanout.armRelaySubscription({
            identity    : '@viewer',
            wakeSelfBase: 'http://fleet-server:8083',
            callTool    : null
        });

        expect(outcome.armed).toBe(false);
        expect(outcome.reason).toContain('no authenticated plane client')
    });

    test('arming subscribes the canonical /wake target, then rotates unconditionally, and the rotated key becomes the in-memory route', async () => {
        const {fanout, calls, arm} = createArmedFanout();
        const outcome              = await arm();

        expect(outcome).toEqual({armed: true, reason: 'armed', subscriptionId: 'WAKE_SUB:relay'});

        expect(calls.map(call => call.args.action)).toEqual(['subscribe', 'rotate-key']);
        expect(calls[0].args.harnessTarget).toBe('a2a-webhook');
        expect(calls[0].args.harnessTargetMetadata).toEqual({url: 'http://fleet-server:8083/wake'});

        expect(fanout.resolveRoute('WAKE_SUB:relay')).toEqual({
            signingKey   : 'a'.repeat(64),
            agentIdentity: '@viewer'
        });
        expect(fanout.resolveRoute('WAKE_SUB:stranger')).toBeNull()
    });

    test('a rotate-key answer without a key refuses arming — an idempotently reused key from a dead process life is never trusted', async () => {
        const fanout = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0});

        const outcome = await fanout.armRelaySubscription({
            identity    : '@viewer',
            wakeSelfBase: 'http://fleet-server:8083',
            callTool    : async (name, args) => (
                args.action === 'subscribe' ? {subscriptionId: 'WAKE_SUB:relay'} : {}
            )
        });

        expect(outcome.armed).toBe(false);
        expect(outcome.reason).toContain('rotate-key returned no signing key');
        expect(fanout.resolveRoute('WAKE_SUB:relay')).toBeNull()
    });

    test('a throwing plane call refuses arming without throwing out of the fail-soft contract', async () => {
        const fanout = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0});

        const outcome = await fanout.armRelaySubscription({
            identity    : '@viewer',
            wakeSelfBase: 'http://fleet-server:8083',
            callTool    : async () => {
                throw new Error('plane unreachable')
            }
        });

        expect(outcome.armed).toBe(false);
        expect(outcome.reason).toContain('arming failed')
    });

    test('a digest routes to exactly its identity\'s streams — a second identity can never receive it', async () => {
        const {fanout, arm} = createArmedFanout();
        await arm();

        const
            mine   = createStream(),
            theirs = createStream();

        fanout.registerStream('@viewer', mine);
        fanout.registerStream('@someone-else', theirs);

        fanout.handleDigest({
            subscriptionId: 'WAKE_SUB:relay',
            agentIdentity : '@viewer',
            envelope      : {digest: 'wake up'}
        });

        expect(mine.events('wake')).toHaveLength(1);
        expect(mine.events('wake')[0]).toContain('"digest":"wake up"');
        expect(theirs.events('wake')).toHaveLength(0)
    });

    test('the SSE state event is per-viewer honest: armed for the relay viewer, not-armed-for-you elsewhere', async () => {
        const {fanout, arm} = createArmedFanout();
        await arm();

        const
            mine   = createStream(),
            theirs = createStream();

        fanout.registerStream('@viewer', mine);
        fanout.registerStream('@someone-else', theirs);

        expect(mine.events('state')[0]).toContain('"armedForViewer":true');
        expect(theirs.events('state')[0]).toContain('"armedForViewer":false');

        // The handshake vouches the armed viewer's OWN subscription id — the cold catch-up
        // authority for a consumer with pending wakes and no live wake yet. A viewer the lane
        // is not armed for gets no id: nothing to poll, nothing to guess.
        expect(mine.events('state')[0]).toContain('"subscriptionId":"WAKE_SUB:relay"');
        expect(theirs.events('state')[0]).not.toContain('subscriptionId');

        expect(mine.head.headers['content-type']).toBe('text/event-stream')
    });

    test('a closed stream is forgotten: later digests reach nothing and leak nothing', async () => {
        const {fanout, arm} = createArmedFanout();
        await arm();

        const stream = createStream();

        fanout.registerStream('@viewer', stream);
        stream.close();

        const before = stream.chunks.length;

        fanout.handleDigest({
            subscriptionId: 'WAKE_SUB:relay',
            agentIdentity : '@viewer',
            envelope      : {digest: 'late'}
        });

        expect(stream.chunks.length).toBe(before);
        expect(fanout.describeState().connectedIdentities).toBe(0)
    });

    test('the per-viewer stream cap refuses the excess connection untouched, and a close frees the slot', async () => {
        const fanout = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0, maxStreamsPerIdentity: 2, maxStreamsTotal: 10});

        const
            first  = createStream(),
            second = createStream(),
            third  = createStream(),
            fourth = createStream();

        expect(fanout.registerStream('@viewer', first).accepted).toBe(true);
        expect(fanout.registerStream('@viewer', second).accepted).toBe(true);

        const refused = fanout.registerStream('@viewer', third);

        expect(refused).toEqual({accepted: false, reason: 'stream cap reached (per viewer)'});
        // The refused response was never converted to SSE — the route still owns it.
        expect(third.head).toBeNull();
        expect(third.chunks).toHaveLength(0);

        first.close();
        expect(fanout.registerStream('@viewer', fourth).accepted).toBe(true)
    });

    test('the total stream cap bounds the process across identities', async () => {
        const fanout = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0, maxStreamsPerIdentity: 8, maxStreamsTotal: 2});

        expect(fanout.registerStream('@a', createStream()).accepted).toBe(true);
        expect(fanout.registerStream('@b', createStream()).accepted).toBe(true);
        expect(fanout.registerStream('@c', createStream())).toEqual({
            accepted: false,
            reason  : 'stream cap reached (total)'
        })
    });

    test('a faulty first stream is evicted without costing the healthy second its delivery', async () => {
        const {fanout, arm} = createArmedFanout();
        await arm();

        const
            faulty  = createStream(),
            healthy = createStream();

        fanout.registerStream('@viewer', faulty);
        fanout.registerStream('@viewer', healthy);

        faulty.failWrites = true;

        fanout.handleDigest({
            subscriptionId: 'WAKE_SUB:relay',
            agentIdentity : '@viewer',
            envelope      : {digest: 'wake up'}
        });

        expect(healthy.events('wake')).toHaveLength(1);
        expect(faulty.destroyed).toBe(true);
        // The evicted slot is freed: connectedIdentities still names the viewer via the healthy stream.
        expect(fanout.describeState().connectedIdentities).toBe(1)
    });

    test('a stream past the backpressure bound is evicted instead of buffered forever', async () => {
        const {fanout, arm} = createArmedFanout();
        await arm();

        const bloated = createStream({writableLength: 512 * 1024});

        // Registration writes ride the same bound, so the overfull stream is evicted at the
        // first write — nothing is ever queued behind a consumer that stopped reading.
        fanout.registerStream('@viewer', bloated);

        expect(bloated.destroyed).toBe(true);
        expect(fanout.describeState().connectedIdentities).toBe(0)
    });

    test('close and error cleanups are idempotent: no double-decrement can corrupt the caps', async () => {
        const fanout = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0, maxStreamsPerIdentity: 8, maxStreamsTotal: 2});

        const stream = createStream();

        fanout.registerStream('@a', stream);
        stream.close();
        stream.error();
        stream.close();

        expect(fanout.registerStream('@b', createStream()).accepted).toBe(true);
        expect(fanout.registerStream('@c', createStream()).accepted).toBe(true);
        expect(fanout.registerStream('@d', createStream()).accepted).toBe(false)
    });

    test('dispose ends every held stream so a server can terminate with open SSE clients', async () => {
        const {fanout, arm} = createArmedFanout();
        await arm();

        const
            one = createStream(),
            two = createStream();

        fanout.registerStream('@viewer', one);
        fanout.registerStream('@someone-else', two);

        fanout.dispose();

        expect(one.ended).toBe(true);
        expect(two.ended).toBe(true);
        expect(fanout.describeState().connectedIdentities).toBe(0)
    });

    test('lastPushAt is observational: recorded on delivery even when no stream is connected', async () => {
        let tick = 1000;

        const {fanout, arm} = createArmedFanout({now: () => tick});
        await arm();

        expect(fanout.describeState().lastPushAt).toBeNull();

        fanout.handleDigest({
            subscriptionId: 'WAKE_SUB:relay',
            agentIdentity : '@viewer',
            envelope      : {digest: 'unwitnessed'}
        });

        expect(fanout.describeState().lastPushAt).toBe(1000)
    });

    test('publishTopic emits viewer-isolated fleet-topic frames with monotonic per-topic revisions, optional CORS headers on registerStream, and zero secret pass-through (#1865)', () => {
        let tick = 1_763_580_000_000;

        const fanout = createFleetWakeFanout({
            logger     : {error: () => {}},
            heartbeatMs: 0,
            now        : () => tick
        });

        const
            viewerStream = createStream(),
            otherStream  = createStream();

        expect(fanout.registerStream('@viewer', viewerStream, {corsOrigin: 'http://localhost:8080'})).toEqual({accepted: true});
        expect(fanout.registerStream('@other', otherStream)).toEqual({accepted: true});

        expect(viewerStream.head.headers).toMatchObject({
            'content-type'               : 'text/event-stream',
            'access-control-allow-origin': 'http://localhost:8080',
            vary                         : 'Origin'
        });
        expect(otherStream.head.headers['access-control-allow-origin']).toBeUndefined();

        const first = fanout.publishTopic('@viewer', {
            topic      : 'open-work',
            observedAt : '2026-11-19T21:30:00.000Z',
            bearerToken: 'secret-bearer-must-never-leak',
            credential : 'ghp_secret'
        });

        tick += 5_000;
        const second = fanout.publishTopic('@viewer', {topic: 'open-work'});
        const roster = fanout.publishTopic('@viewer', {topic: 'roster'});

        expect(first).toEqual({
            topic     : 'open-work',
            revision  : 1,
            observedAt: '2026-11-19T21:30:00.000Z',
            changed   : true,
            delivered : 1
        });
        expect(second).toMatchObject({topic: 'open-work', revision: 2, changed: true, delivered: 1});
        expect(roster).toMatchObject({topic: 'roster', revision: 1, changed: true, delivered: 1});

        const topics = viewerStream.events('fleet-topic').map(chunk => JSON.parse(chunk.split('\ndata: ')[1].trim()));
        expect(topics).toEqual([
            {topic: 'open-work', revision: 1, observedAt: '2026-11-19T21:30:00.000Z', changed: true},
            {topic: 'open-work', revision: 2, observedAt: new Date(tick).toISOString(), changed: true},
            {topic: 'roster',    revision: 1, observedAt: new Date(tick).toISOString(), changed: true}
        ]);
        expect(JSON.stringify(topics)).not.toContain('secret-bearer-must-never-leak');
        expect(JSON.stringify(topics)).not.toContain('ghp_secret');
        expect(otherStream.events('fleet-topic')).toEqual([]);
        expect(fanout.describeState().lastPushAt).toBe(tick)
    });

    test('armRelaySubscription subscribe payload passes real memory-core OpenAPI Zod validation and WakeSubscriptionService metadata guard (#2503)', async () => {
        const {default: WakeSubscriptionService} = await import('../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs');
        const validatedCalls                     = [];

        const toolService = Neo.create(ToolService, {
            openApiFilePath: memoryCoreOpenApi,
            serviceMapping : {
                manage_wake_subscription: async args => {
                    validatedCalls.push(args);

                    if (args.action === 'subscribe') {
                        WakeSubscriptionService.validateHarnessTargetMetadata(args.harnessTarget, args.harnessTargetMetadata || {});
                        return {subscriptionId: 'WAKE_SUB:relay', harnessTarget: args.harnessTarget}
                    }

                    if (args.action === 'rotate-key') {
                        return {subscriptionId: args.subscriptionId, signingKey: 'a'.repeat(64), status: 'rotated'}
                    }

                    throw new Error(`unexpected action ${args.action}`)
                }
            }
        });

        try {
            const fanout  = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0});
            const outcome = await fanout.armRelaySubscription({
                identity    : '@neo-preview',
                wakeSelfBase: 'http://fleet-server:8083',
                callTool    : (name, args) => toolService.callTool(name, args)
            });

            expect(outcome).toEqual({armed: true, reason: 'armed', subscriptionId: 'WAKE_SUB:relay'});
            expect(validatedCalls.map(args => args.action)).toEqual(['subscribe', 'rotate-key']);
            expect(validatedCalls[0].harnessTargetMetadata).toEqual({url: 'http://fleet-server:8083/wake'});

            await expect(toolService.callTool('manage_wake_subscription', {
                action               : 'subscribe',
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {adapter: 'a2a-webhook', url: 'http://fleet-server:8083/wake'}
            })).rejects.toThrow();

            expect(() => WakeSubscriptionService.validateHarnessTargetMetadata('a2a-webhook', {
                adapter: 'a2a-webhook',
                url    : 'http://fleet-server:8083/wake'
            })).toThrow(/Invalid adapter 'a2a-webhook'/);
        } finally {
            toolService.destroy()
        }
    })
});
