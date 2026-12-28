import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpWakeTest'}
});

import {test, expect}                                from '@playwright/test';
import crypto                                        from 'node:crypto';
import fs                                            from 'node:fs';
import fsPromises                                    from 'node:fs/promises';
import os                                            from 'node:os';
import path                                          from 'node:path';
import {fileURLToPath}                               from 'node:url';
import Neo                                           from 'neo.mjs/src/Neo.mjs';
import * as core                                     from 'neo.mjs/src/core/_export.mjs';
import Seat                                          from '../../../../../../../ai/services/fleet/acp/Seat.mjs';
import WakeService, {createManifestAcpRouteResolver} from '../../../../../../../ai/services/fleet/acp/WakeService.mjs';
import {startFleetBridgeServer}                      from '../../../../../../../ai/services/fleet/fleetBridgeServer.mjs';
import {
    buildWakeReceiverManifest,
    writeValidatedManifest
}                                                           from '../../../../../../../ai/daemons/wake/buildReceiverManifest.mjs';
import {
    dispatchLocalWake,
    formatLocalWakeDigest
}                                                           from '../../../../../../../ai/daemons/wake/localWakeAdapters.mjs';
import {
    createWakeReceiver,
    loadWakeReceiverManifest,
    signWakePayload
}                                                           from '../../../../../../../ai/daemons/wake/receiver.mjs';
import {WakeReceiverState}               from '../../../../../../../ai/daemons/wake/receiverState.mjs';
import {readWakeDelivery}                from '../../../../../../../ai/services/memory-core/wakeDeliveryReader.mjs';
import {projectIdentityWakeReachability} from '../../../../../../../ai/services/memory-core/wakeDeliveryProjection.mjs';

const AGENT = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url));

/**
 * @summary End-to-end and unit verification of ACP seat wake delivery: all four seat
 * states, 10-digest coalescing during a running turn, wake during stop, stale-session refusal,
 * timeout-retry deduplication, fail-closed HMAC admission, manifest validation, and host restart
 * survival via the wake receiver's durable store.
 */
test.describe.serial('Neo.ai.services.fleet.acp.WakeService & acp-session adapter (#2849)', () => {
    const
        agentIdentity  = '@neo-acp-wake',
        bearerToken    = crypto.randomBytes(32).toString('base64url'),
        seatId         = 'acp-seat-secret-42',
        signingKey     = 'c'.repeat(64),
        subscriptionId = 'WAKE_SUB:acp-seat-wake-1';

    let cwd, receivers, servers, seats, services, stateDir;

    const
        until         = (predicate, timeout = 5000) => expect.poll(predicate, {timeout}).toBeTruthy(),
        buildEnvelope = (index = 1, overrides = {}) => ({
            schemaVersion: '1.0',
            eventType    : 'wake/digest',
            eventId      : `wake-digest:acp-${index}`,
            subscriptionId,
            agentIdentity,
            payload      : {
                totalEvents   : 1,
                sourceEventIds: [`MESSAGE:acp-${index}`],
                breakdown     : {
                    sent_to_me: {
                        count : 1,
                        latest: {
                            from     : '@neo-opus-ada',
                            messageId: `MESSAGE:acp-${index}`,
                            priority : 'normal',
                            subject  : `digest-item-${index}`
                        }
                    }
                }
            },
            emittedAt: new Date().toISOString(),
            ...overrides
        }),
        createSeat = (flags = [], config = {}) => {
            const seat = Neo.create(Seat, {
                args   : [AGENT, ...flags],
                command: process.execPath,
                cwd,
                ...config
            });

            seats.push(seat);
            return seat
        },
        createHostService = async ({port = 0, seat = null, service = null} = {}) => {
            const svc = service ?? Neo.create(WakeService.constructor, {singleton: false});

            services.push(svc);
            svc.registerRoute({agentIdentity, seatId, signingKey, subscriptionId});
            seat && svc.registerSeat(seatId, seat);

            const server = await startFleetBridgeServer({
                acpWakeHandler: svc.createHttpHandler({logger: {error() {}, log() {}, warn() {}}}),
                bearerToken,
                host          : '127.0.0.1',
                port,
                runInContext  : (context, fn) => fn(),
                viewerContext : {agentIdentityNodeId: '@operator', userId: 'operator'}
            });

            servers.push(server);

            const boundPort = server.address().port;

            return {
                hostUrl: `http://127.0.0.1:${boundPort}/wake/acp`,
                port   : boundPort,
                server,
                service: svc
            }
        },
        createReceiverStack = async ({attemptTimeoutMs = 2000, hostUrl, rotationRetryMs = 30, sessionId = 'session-1'} = {}) => {
            const
                state    = new WakeReceiverState({stateDir}),
                manifest = {
                    schemaVersion: 1,
                    routes       : {
                        [subscriptionId]: {
                            agentIdentity,
                            signingKey,
                            harnessTargetMetadata: {
                                adapter  : 'acp-session',
                                hostUrl,
                                seatId,
                                sessionId
                            },
                            adapterConfig: {attemptTimeoutMs}
                        }
                    }
                };

            await state.init();

            const receiver = createWakeReceiver({
                dispatch: dispatchLocalWake,
                logger  : {error() {}, log() {}, warn() {}},
                manifest,
                rotationRetryMs,
                state
            });

            await new Promise((resolve, reject) => {
                receiver.server.once('error', reject);
                receiver.server.listen(0, '127.0.0.1', resolve)
            });

            servers.push(receiver.server);
            receivers.push(receiver);

            const baseUrl = `http://127.0.0.1:${receiver.server.address().port}`;

            return {
                baseUrl,
                postWake: async (envelope = buildEnvelope()) => {
                    const
                        body = JSON.stringify(envelope),
                        hmac = signWakePayload(body, signingKey);

                    return fetch(`${baseUrl}/wake`, {
                        method : 'POST',
                        headers: {
                            'content-type'              : 'application/json',
                            'x-neo-wake-event-id'       : envelope.eventId,
                            'x-neo-wake-schema-version' : '1.0',
                            'x-neo-wake-signature'      : hmac,
                            'x-neo-wake-subscription-id': subscriptionId
                        },
                        body
                    })
                },
                receiver,
                state
            }
        },
        readSessionHistory = (sessionId = 'session-1') => JSON.parse(
            fs.readFileSync(path.join(cwd, `${sessionId}.session.json`), 'utf8')
        );

    test.beforeEach(async () => {
        cwd       = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-wake-cwd-')));
        stateDir  = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-wake-state-')));
        receivers = [];
        seats     = [];
        servers   = [];
        services  = [];
        WakeService.resetForTests()
    });

    test.afterEach(async () => {
        for (const svc of services) {
            svc.isDestroyed || svc.destroy()
        }

        for (const server of servers) {
            if (typeof server.drainFleetRequests === 'function') {
                await server.drainFleetRequests(1000).catch(() => {})
            } else if (server.listening) {
                await new Promise(resolve => server.close(resolve))
            }
        }

        // Wait for any in-flight receiver drain pass to finish writing before deleting stateDir
        for (const receiver of receivers) {
            await receiver.drain().catch(() => {})
        }

        for (const seat of seats) {
            seat.isDestroyed || seat.destroy()
        }

        WakeService.resetForTests();
        await fsPromises.rm(cwd, {force: true, maxRetries: 3, recursive: true});
        await fsPromises.rm(stateDir, {force: true, maxRetries: 3, recursive: true})
    });

    test('AC-1 + Fix #4: idle seat receives exact formatLocalWakeDigest text immediately and records delivered', async () => {
        const seat = createSeat();

        expect(await seat.start()).toBe('idle');

        const host     = await createHostService({seat});
        const receiver = await createReceiverStack({hostUrl: host.hostUrl, sessionId: seat.sessionId});
        const envelope = buildEnvelope(1);
        const expected = formatLocalWakeDigest(envelope);

        const response = await receiver.postWake(envelope);

        expect(response.status).toBe(202);

        await until(async () => (await receiver.state.list('delivered')).length === 1);
        await until(() => seat.state === 'idle');

        const history = readSessionHistory(seat.sessionId);

        expect(history.said).toHaveLength(1);
        expect(history.said[0].value).toBe(expected);

        const delivery = await readWakeDelivery({recordsDir: receiver.state.recordsDir});

        expect(projectIdentityWakeReachability([{id: subscriptionId}], delivery.subscriptions)).toEqual({state: 'reachable'})
    });

    test('AC-1: ten digests arriving during one long turn coalesce into one prompt without cancelling the turn', async () => {
        const seat = createSeat();

        expect(await seat.start()).toBe('idle');

        const host     = await createHostService({seat});
        const receiver = await createReceiverStack({hostUrl: host.hostUrl, rotationRetryMs: 40, sessionId: seat.sessionId});

        // Start a real long turn that finishes naturally once released (never cancelled)
        const releaseFile = path.join(cwd, 'release-turn');
        const longTurn    = seat.prompt('hold release-turn');

        await until(() => seat.state === 'busy');

        const envelopes = Array.from({length: 10}, (_, idx) => buildEnvelope(idx + 1));

        for (const envelope of envelopes) {
            const res = await receiver.postWake(envelope);
            expect(res.status).toBe(202)
        }

        // All 10 digests queue while the turn runs; none is marked delivered before agent acceptance
        await until(() => seat.pendingWakes === 10);
        expect(seat.wakeState.pendingCount).toBe(10);
        expect(await receiver.state.list('delivered')).toEqual([]);

        // Running turn completes naturally without being cancelled
        fs.writeFileSync(releaseFile, 'go');
        expect(await longTurn).toEqual({stopReason: 'end_turn'});

        await until(async () => (await receiver.state.list('delivered')).length === 10);
        await until(() => seat.state === 'idle');

        const history     = readSessionHistory(seat.sessionId);
        const wakePrompts = history.said.filter(entry => entry.value.startsWith('[WAKE]'));

        expect(wakePrompts).toHaveLength(1);
        expect(wakePrompts[0].value.match(/\[WAKE\]/g)).toHaveLength(1);
        expect(wakePrompts[0].value).toContain('10 events');
        expect(wakePrompts[0].value).toContain('10 message events');
        expect(wakePrompts[0].value).toContain('digest-item-10')
    });

    test('AC-1: asks state queues digests while waiting on permission without cancelling the turn', async () => {
        const seat = createSeat();

        let answerPermission;

        seat.permissionFn = () => new Promise(resolve => {answerPermission = resolve});

        expect(await seat.start()).toBe('idle');

        const host     = await createHostService({seat});
        const receiver = await createReceiverStack({hostUrl: host.hostUrl, rotationRetryMs: 30, sessionId: seat.sessionId});

        const askTurn = seat.prompt('ask');

        await until(() => seat.state === 'asks');

        const res = await receiver.postWake(buildEnvelope(11));

        expect(res.status).toBe(202);
        await until(() => seat.pendingWakes === 1);
        expect(await receiver.state.list('delivered')).toEqual([]);

        answerPermission('yes');
        expect(await askTurn).toEqual({stopReason: 'end_turn'});

        await until(async () => (await receiver.state.list('delivered')).length === 1);
        await until(() => seat.state === 'idle');
        expect(readSessionHistory(seat.sessionId).said.at(-1).value).toContain('digest-item-11')
    });

    test('AC-1: login state waits, reports waiting digests on seat wakeState/card, and delivers after login', async () => {
        const seat = createSeat(['--login']);

        expect(await seat.start()).toBe('login');

        const host     = await createHostService({seat});
        const receiver = await createReceiverStack({hostUrl: host.hostUrl, rotationRetryMs: 40, sessionId: null});

        const res = await receiver.postWake(buildEnvelope(21));

        expect(res.status).toBe(202);
        await until(() => seat.pendingWakes === 1);

        expect(seat.wakeState).toMatchObject({
            pendingCount   : 1,
            waitingForLogin: true
        });
        expect(host.service.getSeat(seatId)?.wakeState).toMatchObject({
            pendingCount   : 1,
            waitingForLogin: true
        });
        expect(await receiver.state.list('delivered')).toEqual([]);

        // Complete login and open the session
        fs.writeFileSync(path.join(cwd, 'login'), '');
        expect(await seat.openSession()).toBe('idle');

        await until(async () => (await receiver.state.list('delivered')).length === 1);
        await until(() => seat.state === 'idle');

        expect(seat.pendingWakes).toBe(0);
        expect(seat.wakeState.waitingForLogin).toBe(false);
        expect(readSessionHistory(seat.sessionId).said[0].value).toContain('digest-item-21')
    });

    test('AC-1: stopped, failed, and stopping seats refuse wakes with explicit reasons', async () => {
        const seat = createSeat();

        expect(await seat.start()).toBe('idle');

        const host     = await createHostService({seat});
        const receiver = await createReceiverStack({hostUrl: host.hostUrl, sessionId: seat.sessionId});

        // 1. Wake during an active stop (last keeps stdin open briefly during stop)
        const lastTurn = seat.prompt('last');

        await until(() => seat.state === 'busy');

        const queuedDuringStop = await seat.deliverWake({
            deliveryId: 'queued-before-stop',
            digest    : formatLocalWakeDigest(buildEnvelope(30)),
            sessionId : seat.sessionId
        });

        expect(queuedDuringStop).toMatchObject({
            accepted: false,
            reason  : 'seat-busy',
            state   : 'busy',
            status  : 'deferred'
        });

        const stopping = seat.stop();

        // A new wake arriving while seat.ending is active is immediately refused as seat-ending
        expect(await seat.deliverWake({
            deliveryId: 'arriving-during-stop',
            digest    : formatLocalWakeDigest(buildEnvelope(31)),
            sessionId : seat.sessionId
        })).toMatchObject({accepted: false, reason: 'seat-ending', status: 'refused'});

        await lastTurn;
        await stopping;

        // Once stopped, the queued queue is cleared and a retry is refused as seat-stopped
        expect(seat.pendingWakes).toBe(0);
        expect(await seat.deliverWake({
            deliveryId: 'queued-before-stop',
            digest    : formatLocalWakeDigest(buildEnvelope(30)),
            sessionId : seat.sessionId
        })).toMatchObject({
            accepted: false,
            reason  : 'seat-stopped',
            state   : 'stopped',
            status  : 'refused'
        });

        // 2. Wake to an already-stopped seat fails cleanly in the receiver record with seat-stopped
        await receiver.postWake(buildEnvelope(32));
        await until(async () => (await receiver.state.list('failed')).length === 1);

        const [stoppedRecord] = await receiver.state.list('failed');

        expect(stoppedRecord.outcomeReason).toBe('acp-session:seat-stopped');
        expect(seat.state).toBe('stopped');
        expect(seat.child).toBeNull();

        // 3. Wake to a failed seat is refused as seat-failed and never auto-restarts
        expect(await seat.start()).toBe('idle');
        process.kill(seat.child.pid, 'SIGKILL');
        await until(() => seat.state === 'failed');

        await receiver.postWake(buildEnvelope(33));
        await until(async () => (await receiver.state.list('failed')).length === 2);

        const failedRecords = await receiver.state.list('failed');

        expect(failedRecords.map(item => item.outcomeReason)).toContain('acp-session:seat-failed');
        expect(seat.state).toBe('failed');
        expect(seat.child).toBeNull()
    });

    test('AC-2: a wake for an old session is refused as stale-session, named in the receiver record, and starts no new session', async () => {
        const first = createSeat();

        expect(await first.start()).toBe('idle');
        const oldSessionId = first.sessionId;
        await first.stop();

        // Seat continues under a new session (session-2)
        const second = createSeat(['--no-load'], {sessionId: oldSessionId});

        expect(await second.start()).toBe('idle');
        expect(second.sessionId).not.toBe(oldSessionId);

        const host     = await createHostService({seat: second});
        const receiver = await createReceiverStack({hostUrl: host.hostUrl, sessionId: oldSessionId});

        await receiver.postWake(buildEnvelope(41));
        await until(async () => (await receiver.state.list('failed')).length === 1);

        const [failed] = await receiver.state.list('failed');

        expect(failed.outcomeReason).toBe('acp-session:stale-session');
        expect(second.sessionId).toBe('session-2');
        expect(fs.existsSync(path.join(cwd, 'session-3.session.json'))).toBe(false);
        expect(readSessionHistory('session-2').said).toEqual([])
    });

    test('AC-3: a digest is delivered once even when the receiver times out and retries', async () => {
        // Real agent delays wake acceptance past the receiver's attemptTimeoutMs
        const seat = createSeat(['--wake-delay', '180']);

        expect(await seat.start()).toBe('idle');

        const host     = await createHostService({seat});
        const receiver = await createReceiverStack({
            attemptTimeoutMs: 60,
            hostUrl         : host.hostUrl,
            rotationRetryMs : 40,
            sessionId       : seat.sessionId
        });

        await receiver.postWake(buildEnvelope(51));

        // First attempt times out and defers, then retry converges on the single accepted delivery
        await until(async () => (await receiver.state.list('delivered')).length === 1);
        await until(() => seat.state === 'idle');

        const [delivered] = await receiver.state.list('delivered');

        expect(delivered.deferCount).toBeGreaterThanOrEqual(1);
        expect(readSessionHistory(seat.sessionId).said).toHaveLength(1);
        expect(readSessionHistory(seat.sessionId).said[0].value).toContain('digest-item-51')
    });

    test('AC-4: calls without a valid signature get 401 invalid-signature and leak nothing, not even the seat name', async () => {
        const seat = createSeat();

        expect(await seat.start()).toBe('idle');

        const host    = await createHostService({seat});
        const payload = JSON.stringify({
            agentIdentity,
            deliveryId: 'd'.repeat(64),
            digest    : formatLocalWakeDigest(buildEnvelope(61)),
            eventId   : 'wake-digest:acp-61',
            seatId,
            sessionId : seat.sessionId,
            subscriptionId
        });
        const validSig = signWakePayload(payload, signingKey);

        const attempts = [
            // Missing signature
            {
                body   : payload,
                headers: {
                    'content-type'              : 'application/json',
                    'x-neo-wake-delivery-id'    : 'd'.repeat(64),
                    'x-neo-wake-event-id'       : 'wake-digest:acp-61',
                    'x-neo-wake-schema-version' : '1.0',
                    'x-neo-wake-subscription-id': subscriptionId
                }
            },
            // Wrong signature
            {
                body   : payload,
                headers: {
                    'content-type'              : 'application/json',
                    'x-neo-wake-delivery-id'    : 'd'.repeat(64),
                    'x-neo-wake-event-id'       : 'wake-digest:acp-61',
                    'x-neo-wake-schema-version' : '1.0',
                    'x-neo-wake-signature'      : '0'.repeat(64),
                    'x-neo-wake-subscription-id': subscriptionId
                }
            },
            // Tampered body with original signature
            {
                body   : payload.replace('digest-item-61', 'digest-item-99'),
                headers: {
                    'content-type'              : 'application/json',
                    'x-neo-wake-delivery-id'    : 'd'.repeat(64),
                    'x-neo-wake-event-id'       : 'wake-digest:acp-61',
                    'x-neo-wake-schema-version' : '1.0',
                    'x-neo-wake-signature'      : validSig,
                    'x-neo-wake-subscription-id': subscriptionId
                }
            },
            // Unknown subscription id
            {
                body   : payload,
                headers: {
                    'content-type'              : 'application/json',
                    'x-neo-wake-delivery-id'    : 'd'.repeat(64),
                    'x-neo-wake-event-id'       : 'wake-digest:acp-61',
                    'x-neo-wake-schema-version' : '1.0',
                    'x-neo-wake-signature'      : validSig,
                    'x-neo-wake-subscription-id': 'WAKE_SUB:unknown'
                }
            }
        ];

        for (const attempt of attempts) {
            const response = await fetch(host.hostUrl, {
                body   : attempt.body,
                headers: attempt.headers,
                method : 'POST'
            });
            const rawText = await response.text();

            expect(response.status).toBe(401);
            expect(rawText).toBe('{"error":"invalid-signature"}');
            expect(rawText).not.toContain(seatId);
            expect(rawText).not.toContain(agentIdentity);
            expect(rawText).not.toContain(seat.sessionId);
            expect(rawText).not.toContain('unknown-subscription')
        }

        expect(readSessionHistory(seat.sessionId).said).toEqual([])
    });

    test('AC-6: waiting digests survive a full restart of the host service via durable receiver state', async () => {
        const seat1 = createSeat();

        expect(await seat1.start()).toBe('idle');
        const sessionId = seat1.sessionId;

        const host1    = await createHostService({seat: seat1});
        const receiver = await createReceiverStack({
            hostUrl        : host1.hostUrl,
            rotationRetryMs: 40,
            sessionId
        });

        // Occupy seat1 with a turn that runs until cancelled
        const blockedTurn = seat1.prompt('wait');

        await until(() => seat1.state === 'busy');

        await receiver.postWake(buildEnvelope(71));
        await receiver.postWake(buildEnvelope(72));

        await until(() => seat1.pendingWakes === 2);
        expect(await receiver.state.list('delivered')).toEqual([]);

        // Shut down the first host service completely (simulating host service restart — memory wiped)
        host1.service.beginShutdown();
        await host1.server.drainFleetRequests(1000);
        seat1.cancel();
        await blockedTurn.catch(() => {});
        await seat1.stop();

        // While host is down, both waiting digests remain durable and open in receiver state (never lost or failed)
        const whileDown = await receiver.state.list();

        expect(whileDown).toHaveLength(2);
        expect(whileDown.every(item => item.state === 'pending' || item.state === 'dispatching')).toBe(true);

        // Start a brand-new second host service and second Seat continuing the same session on the same port
        const seat2 = createSeat([], {sessionId});

        expect(await seat2.start()).toBe('idle');
        expect(seat2.sessionId).toBe(sessionId);

        await createHostService({port: host1.port, seat: seat2});

        await until(async () => (await receiver.state.list('delivered')).length === 2);
        await until(() => seat2.state === 'idle');

        const textReceived = readSessionHistory(sessionId).said.map(entry => entry.value).join('\n');

        expect(textReceived).toContain('digest-item-71');
        expect(textReceived).toContain('digest-item-72')
    });

    test('manifest builder, loader, route resolver, and interrupted recovery validate acp-session routes', async () => {
        const manifestPath = path.join(stateDir, 'routes.json');
        const built        = buildWakeReceiverManifest({
            callerIdentity: agentIdentity,
            subscriptions : [{
                id                   : subscriptionId,
                status               : 'active',
                agentIdentity,
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {
                    adapter  : 'acp-session',
                    hostUrl  : 'http://127.0.0.1:8083/wake/acp',
                    seatId,
                    sessionId: 'session-1',
                    signingKey,
                    url      : 'http://127.0.0.1:18790/wake'
                }
            }]
        });

        await writeValidatedManifest({manifest: built.manifest, targetPath: manifestPath});

        const loaded   = await loadWakeReceiverManifest(manifestPath, {logger: {warn() {}}});
        const resolver = createManifestAcpRouteResolver({manifestPath, logger: {warn() {}}});

        expect(loaded.routes[subscriptionId].harnessTargetMetadata).toEqual({
            adapter  : 'acp-session',
            hostUrl  : 'http://127.0.0.1:8083/wake/acp',
            seatId,
            sessionId: 'session-1'
        });
        expect(await resolver(subscriptionId)).toEqual({
            agentIdentity,
            seatId,
            signingKey
        });

        // Non-loopback hostUrl is rejected fail-closed by the manifest loader
        const badPath     = path.join(stateDir, 'bad-routes.json');
        const badManifest = structuredClone(built.manifest);

        badManifest.routes[subscriptionId].harnessTargetMetadata.hostUrl = 'http://example.com:8083/wake/acp';
        await fsPromises.writeFile(badPath, JSON.stringify(badManifest), {mode: 0o600});
        await expect(loadWakeReceiverManifest(badPath, {logger: {warn() {}}})).rejects.toThrow(/loopback http hostUrl/);

        // Interrupted receiver dispatch for acp-session recovers to pending (idempotent) instead of unknown
        const recoveryDir   = path.join(stateDir, 'recovery');
        const recoveryState = new WakeReceiverState({stateDir: recoveryDir});

        await recoveryState.init();

        const accepted = await recoveryState.accept({
            envelope: buildEnvelope(81),
            eventId : 'wake-digest:acp-81',
            route   : {
                agentIdentity,
                adapterConfig        : {attemptTimeoutMs: 1000},
                harnessTargetMetadata: {adapter: 'acp-session', hostUrl: 'http://127.0.0.1:8083/wake/acp', seatId, sessionId: 'session-1'}
            },
            sourceEventIds: ['MESSAGE:acp-81'],
            subscriptionId
        });

        await recoveryState.transition(accepted.record.recordKey, 'pending', 'dispatching');
        expect(await recoveryState.recoverInterrupted()).toBe(1);

        const recovered = await recoveryState.read(accepted.record.recordKey);

        expect(recovered.state).toBe('pending');
        expect(recovered.outcomeReason).toBe('receiver-restarted-acp-reconciliation')
    });

    test('bridge survives // paths, enforces Host before /wake/acp, accepts null sessionId and [::1] manifest URLs', async () => {
        const seat = createSeat();

        expect(await seat.start()).toBe('idle');

        const host = await createHostService({seat});

        // Malformed // path without bearer returns 401 and keeps server alive
        const slashRes = await fetch(`http://127.0.0.1:${host.port}//`, {method: 'POST'});

        expect(slashRes.status).toBe(401);

        // Route with sessionId: null delivers cleanly to an idle seat
        const receiver = await createReceiverStack({hostUrl: host.hostUrl, rotationRetryMs: 30, sessionId: null});

        expect((await receiver.postWake(buildEnvelope(90))).status).toBe(202);
        await until(async () => (await receiver.state.list('delivered')).length === 1);
        expect(readSessionHistory(seat.sessionId).said[0].value).toContain('digest-item-90');

        // IPv6 loopback hostUrl [::1] loads cleanly in manifest loader
        const v6Path = path.join(stateDir, 'v6-routes.json');

        await fsPromises.writeFile(v6Path, JSON.stringify({
            schemaVersion: 1,
            routes       : {
                [subscriptionId]: {
                    agentIdentity,
                    signingKey,
                    adapterConfig        : {attemptTimeoutMs: 1000},
                    harnessTargetMetadata: {adapter: 'acp-session', hostUrl: 'http://[::1]:8083/wake/acp', seatId, sessionId: 'session-1'}
                }
            }
        }), {mode: 0o600});

        const v6Loaded = await loadWakeReceiverManifest(v6Path, {logger: {warn() {}}});

        expect(v6Loaded.routes[subscriptionId].harnessTargetMetadata.hostUrl).toBe('http://[::1]:8083/wake/acp')
    });

    test('unregistered seat on host restart defers until registered, and manifest resolver retains last good routes on transient reload fault', async () => {
        const seat1 = createSeat();

        expect(await seat1.start()).toBe('idle');
        const sessionId = seat1.sessionId;
        const host1     = await createHostService({seat: seat1});
        const receiver  = await createReceiverStack({hostUrl: host1.hostUrl, rotationRetryMs: 40, sessionId});

        seat1.prompt('wait').catch(() => {});
        await until(() => seat1.state === 'busy');
        await receiver.postWake(buildEnvelope(91));
        await until(() => seat1.pendingWakes === 1);

        host1.service.beginShutdown();
        await host1.server.drainFleetRequests(1000);
        seat1.destroy();

        // New host starts listening BEFORE the seat registers — wakes defer (202), never fail (409)
        const host2 = await createHostService({port: host1.port});

        await new Promise(resolve => setTimeout(resolve, 150));
        expect(await receiver.state.list('failed')).toEqual([]);

        const seat2 = createSeat([], {sessionId});

        expect(await seat2.start()).toBe('idle');
        host2.service.registerSeat(seatId, seat2);

        await until(async () => (await receiver.state.list('delivered')).length === 1);
        expect(readSessionHistory(sessionId).said.at(-1).value).toContain('digest-item-91');

        // Manifest resolver retains last valid routes if a later reload encounters a malformed sibling route
        const manifestPath = path.join(stateDir, 'reload-routes.json');
        const resolver     = createManifestAcpRouteResolver({logger: {warn() {}}, manifestPath});

        expect(await resolver(subscriptionId)).toEqual({unavailable: true});

        await fsPromises.writeFile(manifestPath, JSON.stringify({
            schemaVersion: 1,
            routes       : {
                [subscriptionId]: {
                    agentIdentity,
                    signingKey,
                    adapterConfig        : {attemptTimeoutMs: 1000},
                    harnessTargetMetadata: {adapter: 'acp-session', hostUrl: host2.hostUrl, seatId, sessionId}
                },
                'WAKE_SUB:other': {
                    agentIdentity        : '@other',
                    signingKey,
                    adapterConfig        : {attemptTimeoutMs: 1000},
                    harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'other'}
                }
            }
        }), {mode: 0o600});

        expect((await resolver(subscriptionId))?.signingKey).toBe(signingKey);

        // Break sibling route (missing tmuxSession) so loadWakeReceiverManifest throws
        await fsPromises.writeFile(manifestPath, JSON.stringify({
            schemaVersion: 1,
            routes       : {
                [subscriptionId]: {
                    agentIdentity,
                    signingKey,
                    adapterConfig        : {attemptTimeoutMs: 1000},
                    harnessTargetMetadata: {adapter: 'acp-session', hostUrl: host2.hostUrl, seatId, sessionId}
                },
                'WAKE_SUB:other': {
                    agentIdentity        : '@other',
                    signingKey,
                    adapterConfig        : {attemptTimeoutMs: 1000},
                    harnessTargetMetadata: {adapter: 'tmux'}
                }
            }
        }), {mode: 0o600});

        expect((await resolver(subscriptionId))?.signingKey).toBe(signingKey)
    });

    test('available_commands_update never accepts a wake, and authRequired on session/prompt transitions seat to login and re-queues', async () => {
        const authAgentPath = path.join(cwd, 'auth-expired-agent.mjs');

        fs.writeFileSync(authAgentPath, `
            import readline from 'node:readline';
            const send = m => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...m}) + '\\n');
            readline.createInterface({input: process.stdin}).on('line', line => {
                const {id, method} = JSON.parse(line);
                if (method === 'initialize') {
                    send({id, result: {agentCapabilities: {loadSession: true}, authMethods: [{id: 'x', name: 'x'}], protocolVersion: 1}});
                } else if (method === 'session/new') {
                    send({id, result: {sessionId: 'session-1'}});
                    setTimeout(() => send({method: 'session/update', params: {sessionId: 'session-1', update: {availableCommands: [], sessionUpdate: 'available_commands_update'}}}), 20);
                } else if (method === 'session/prompt') {
                    setTimeout(() => send({id, error: {code: -32000, message: 'Authentication required'}}), 80);
                }
            });
        `);

        const seat  = createSeat([], {args: [authAgentPath]});
        const host  = await createHostService({seat});
        const turns = [];

        seat.on('turnEnd', ({error}) => turns.push(error ?? 'ok'));

        const receiver = await createReceiverStack({hostUrl: host.hostUrl, rotationRetryMs: 40, sessionId: 'session-1'});
        const starting = seat.start();

        await until(() => seat.state === 'starting');
        await receiver.postWake(buildEnvelope(92));
        await starting;

        await until(() => seat.state === 'login');
        expect(seat.pendingWakes).toBe(1);
        expect(turns).toHaveLength(1);
        expect(await receiver.state.list('delivered')).toEqual([]);

        await until(async () => (await receiver.state.list('pending'))[0]?.deferReason === 'acp-session:seat-login')
    });

    test('non-blocking host drain, /wake/settle clears seat queue, and >48 events split into bounded batches', async () => {
        const seat = createSeat();

        expect(await seat.start()).toBe('idle');

        const host     = await createHostService({seat});
        const receiver = await createReceiverStack({hostUrl: host.hostUrl, rotationRetryMs: 40, sessionId: seat.sessionId});

        // Settling during a long turn clears seat.pendingWakes so 0 wake prompts fire after turn end
        const releaseFile = path.join(cwd, 'release-settle');
        const longTurn    = seat.prompt('hold release-settle');

        await until(() => seat.state === 'busy');
        await receiver.postWake(buildEnvelope(93));
        await until(() => seat.pendingWakes === 1);

        const settleEnvelope = {
            ...buildEnvelope(93),
            eventId  : 'wake-settle:acp-93',
            eventType: 'wake/settle',
            payload  : {settledSourceEventIds: ['MESSAGE:acp-93']}
        };
        const settleBody = JSON.stringify(settleEnvelope);
        const settleRes  = await fetch(`${receiver.baseUrl}/wake/settle`, {
            body   : settleBody,
            headers: {
                'content-type'              : 'application/json',
                'x-neo-wake-event-id'       : settleEnvelope.eventId,
                'x-neo-wake-schema-version' : '1.0',
                'x-neo-wake-signature'      : signWakePayload(settleBody, signingKey),
                'x-neo-wake-subscription-id': subscriptionId
            },
            method: 'POST'
        });

        expect(settleRes.status).toBe(200);
        expect(seat.pendingWakes).toBe(0);

        fs.writeFileSync(releaseFile, 'go');
        await longTurn;
        await new Promise(resolve => setTimeout(resolve, 150));

        expect(readSessionHistory(seat.sessionId).said.filter(e => e.value.startsWith('[WAKE]'))).toHaveLength(0);

        // 55 digests queued during a turn split cleanly into two bounded batches (48 + 7)
        const releaseOverflow = path.join(cwd, 'release-overflow');
        const overflowTurn    = seat.prompt('hold release-overflow');

        await until(() => seat.state === 'busy');

        for (let i = 100; i < 155; i++) {
            const env = buildEnvelope(i);
            await seat.deliverWake({
                deliveryId    : `overflow-${i}`,
                digest        : formatLocalWakeDigest(env),
                envelope      : env,
                sessionId     : seat.sessionId,
                sourceEventIds: env.payload.sourceEventIds
            })
        }

        expect(seat.pendingWakes).toBe(55);
        fs.writeFileSync(releaseOverflow, 'go');
        await overflowTurn;

        await until(() => seat.state === 'idle' && seat.pendingWakes === 0 && seat.deliveredWakes.size >= 55);

        const wakePrompts = readSessionHistory(seat.sessionId).said.filter(e => e.value.startsWith('[WAKE]'));

        expect(wakePrompts).toHaveLength(2);
        expect(wakePrompts[0].value).toContain('48 events');
        expect(wakePrompts[1].value).toContain('7 events')
    })
});
