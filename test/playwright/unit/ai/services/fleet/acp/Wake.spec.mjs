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
        for (let i = 1; i <= 10; i++) {
            expect(wakePrompts[0].value).toContain(`digest-item-${i}`)
        }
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
        expect(seat.wakeState.label).toContain('Login required');
        expect(host.service.getSeatWakeStatus(seatId)).toMatchObject({
            pendingCount   : 1,
            seatId,
            state          : 'login',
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

        const queuedDuringStop = seat.deliverWake({
            deliveryId       : 'queued-before-stop',
            digest           : formatLocalWakeDigest(buildEnvelope(30)),
            sessionId        : seat.sessionId,
            waitForAcceptance: true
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

        // The wake queued before stop settles AFTER state === 'stopped'
        expect(await queuedDuringStop).toMatchObject({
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
        const openWhileDown = [
            ...await receiver.state.list('pending'),
            ...await receiver.state.list('dispatching')
        ];

        expect(openWhileDown).toHaveLength(2);
        expect(await receiver.state.list('delivered')).toEqual([]);
        expect(await receiver.state.list('failed')).toEqual([]);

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
    })
});
