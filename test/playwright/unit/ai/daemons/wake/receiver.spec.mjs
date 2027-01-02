import {test, expect} from '@playwright/test';
import crypto         from 'node:crypto';
import fs             from 'node:fs/promises';
import http           from 'node:http';
import net            from 'node:net';
import os             from 'node:os';
import path           from 'node:path';

import {
    createReceiverLogger,
    createWakeReceiver,
    loadWakeReceiverManifest,
    parseWakeReceiverArgs,
    startWakeReceiver,
    verifyWakeSignature
} from '../../../../../../ai/daemons/wake/receiver.mjs';
import {WakeReceiverState} from '../../../../../../ai/daemons/wake/receiverState.mjs';
import {
    primaryWakeSpoolPath,
    SIDECAR_UNRESPONSIVE_MS,
    SIDECAR_UNRESPONSIVE_REASON,
    stagePrimaryWake,
    urgentPrimaryWakeSpoolPath
} from '../../../../../../ai/daemons/wake/primaryWakeSpool.mjs';
import {projectWakeRecordStage} from '../../../../../../ai/services/memory-core/wakeDeliveryProjection.mjs';

test.describe('ai/daemons/wake/receiver', () => {
    const subscriptionId = 'WAKE_SUB:test';
    const signingKey     = 'a'.repeat(64);
    const agentIdentity  = '@neo-gpt';
    const manifest       = {
        schemaVersion: 1,
        routes       : {
            [subscriptionId]: {
                signingKey,
                agentIdentity,
                harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'test'},
                adapterConfig        : {attemptTimeoutMs: 100}
            }
        }
    };

    let accepts, baseUrl, dispatchCalls, dispatchResult, nativeCalls, nativeResult, optIn, probe, receiver, server, state, stateDir;

    test.beforeEach(async () => {
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-wake-receiver-'));
        state    = new WakeReceiverState({stateDir});
        await state.init();
        accepts        = 0;
        dispatchCalls  = [];
        nativeCalls    = [];
        nativeResult   = {status: 'unknown', reason: 'awaiting-receipt'};
        optIn          = null;
        probe          = async () => null;
        // Adapters may end with a bare outcome string or `{outcome, outcomeReason}`; tests select
        // the shape under test rather than each building a receiver of their own.
        dispatchResult = 'delivered';
        receiver = createWakeReceiver({
            manifest,
            state,
            dispatch: async record => {
                dispatchCalls.push(record);
                return dispatchResult;
            },
            dispatchPrimary: async (record, options) => { nativeCalls.push({record, options}); return nativeResult },
            contextProbe   : record => probe(record),
            manifestPath   : path.join(stateDir, 'routes.json'),
            logger         : {error() {}, warn() {}, log() {}},
            onAccepted     : () => accepts++
        });
        server = receiver.server;
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    test.afterEach(async () => {
        await new Promise(resolve => server.close(resolve));
        await fs.rm(stateDir, {recursive: true, force: true});
    });

    const buildEnvelope = (overrides = {}) => ({
        schemaVersion: '1.0',
        eventType    : 'wake/digest',
        eventId      : 'wake-digest:event-1',
        subscriptionId,
        agentIdentity,
        payload      : {
            totalEvents   : 1,
            sourceEventIds: ['MESSAGE:1'],
            breakdown     : {
                sent_to_me: {count: 1, latest: {messageId: 'MESSAGE:1', subject: 'hello'}}
            }
        },
        emittedAt: new Date().toISOString(),
        ...overrides
    });

    async function postWake({envelope = buildEnvelope(), signature, headers = {}} = {}) {
        const body = JSON.stringify(envelope);
        const hmac = signature ?? crypto.createHmac('sha256', signingKey).update(body).digest('hex');

        return fetch(`${baseUrl}/wake`, {
            method : 'POST',
            headers: {
                'content-type'              : 'application/json',
                'x-neo-wake-event-id'       : envelope.eventId,
                'x-neo-wake-subscription-id': subscriptionId,
                'x-neo-wake-schema-version' : '1.0',
                'x-neo-wake-signature'      : hmac,
                ...headers
            },
            body
        });
    }

    async function waitForState(expected) {
        for (let index = 0; index < 50; index++) {
            const records = await state.list(expected);
            if (records.length > 0) return records;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        return [];
    }

    test('verifies HMAC over the exact raw request bytes', () => {
        const body      = Buffer.from('{"eventId":"one"}');
        const signature = crypto.createHmac('sha256', signingKey).update(body).digest('hex');

        expect(verifyWakeSignature(body, signingKey, signature)).toBe(true);
        expect(verifyWakeSignature(Buffer.from('{"eventId":"two"}'), signingKey, signature)).toBe(false);
        expect(verifyWakeSignature(body, signingKey, 'not-hex')).toBe(false);
    });

    function nativeManifest() {
        const result       = structuredClone(manifest), route = result.routes[subscriptionId];
        const instanceHome = path.join(stateDir, 'agents', 'fleet-seat', 'harness', 'codex-desktop');
        optIn = {agentId: 'fleet-seat', family: 'codex-desktop', stateDir};
        route.admits = 'wake/digest';
        route.harnessTargetMetadata = {adapter: 'primary-session', addressType: 'userDataDir', instanceAddress: path.join(instanceHome,'electron-profile')};
        route.adapterConfig = {...route.adapterConfig, primarySession: {instanceHome, appBundle: '/Applications/Codex.app', agentId: 'fleet-seat', family: 'codex-desktop', hookNodePath:'/bin/node', hookModulePath:'/brain/hook.mjs'}};
        return result
    }

    test('native manifest is host-admitted and validates its derived profile and trigger', async () => {
        const file = path.join(stateDir, 'native.json'), good = nativeManifest();
        await fs.writeFile(file, JSON.stringify(good), {mode: 0o600});
        expect(await loadWakeReceiverManifest(file)).toEqual(good);
        const withLauncher = structuredClone(good);
        const targetRoute  = withLauncher.routes[subscriptionId];
        targetRoute.adapterConfig = {
            ...targetRoute.adapterConfig,
            primarySession: {
                ...targetRoute.adapterConfig.primarySession,
                hookLauncherPath: '/Users/u/Library/Application Support/Neo Harness/brain/hooks/codex-hook-launcher'
            }
        };
        await fs.writeFile(file, JSON.stringify(withLauncher), {mode: 0o600});
        expect(await loadWakeReceiverManifest(file)).toEqual(withLauncher);
        for (const change of [route => { route.admits = 'session/rotate' },
            route => { route.harnessTargetMetadata.instanceAddress = '/other' },
            route => { route.adapterConfig = {...route.adapterConfig, primarySession: {...route.adapterConfig.primarySession, instanceHome: '/seat/../other'}} },
            route => { route.adapterConfig = {...route.adapterConfig, primarySession: {...route.adapterConfig.primarySession, hookLauncherPath: '/brain/hooks/wrong-name'}} },
            route => { route.adapterConfig = {...route.adapterConfig, primarySession: {...route.adapterConfig.primarySession, hookLauncherPath: '/brain/../hooks/codex-hook-launcher'}} },
            route => { route.adapterConfig = {...route.adapterConfig, primarySession: {...route.adapterConfig.primarySession, untrusted: 'x'}} }]) {
            const invalid = structuredClone(good); change(invalid.routes[subscriptionId]);
            await fs.writeFile(file, JSON.stringify(invalid));
            await expect(loadWakeReceiverManifest(file)).rejects.toThrow();
        }
    });

    test('native unresolved delivery remains pending and is reconciled without GUI fallback', async () => {
        receiver.setManifest(nativeManifest());
        expect((await postWake()).status).toBe(202);
        await receiver.drain();
        let [record] = await state.list('pending');
        expect(record.nativeStatus).toBe('unknown');
        expect(record.deferReason).toBe('awaiting-receipt');
        const previousCalls = nativeCalls.length;
        expect(previousCalls).toBeGreaterThan(0);
        expect(dispatchCalls).toHaveLength(0);
        nativeResult = {status: 'delivered', recipient: {seat: agentIdentity, generation: 'generation', recordKey: record.recordKey,
            threadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', secret: 'never-store'}};
        await receiver.drain();
        [record] = await state.list('delivered');
        expect(record.expectedRecipient).toEqual({seat: agentIdentity, generation: 'generation', recordKey: record.recordKey,
            threadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'});
        expect(nativeCalls.length).toBe(previousCalls + 1);
    });

    test('a native delivered claim without a correlated recipient stays pending', async () => {
        receiver.setManifest(nativeManifest()); nativeResult = {status: 'delivered'};
        expect((await postWake()).status).toBe(202);
        await receiver.drain();
        expect(await state.list('delivered')).toHaveLength(0);
        expect((await state.list('pending'))[0].deferReason).toBe('primary-session-invalid-outcome');
    });

    test('pending legacy snapshot upgrades to native, native snapshot never falls back to GUI', async () => {
        const envelope = buildEnvelope();
        await state.accept({subscriptionId, eventId: envelope.eventId, sourceEventIds: envelope.payload.sourceEventIds,
            envelope, route: {agentIdentity, harnessTargetMetadata: {adapter: 'osascript'}, adapterConfig: {attemptTimeoutMs: 100}}});
        receiver.setManifest(nativeManifest());
        await receiver.drain();
        expect(nativeCalls).toHaveLength(1);
        expect(dispatchCalls).toHaveLength(0);
        receiver.setManifest(manifest);
        await receiver.drain();
        expect(nativeCalls).toHaveLength(1);
        expect(dispatchCalls).toHaveLength(0);
        expect((await state.list('pending'))[0].deferReason).toBe('primary-session-route-unavailable');
    });

    test('native pending work refuses a current manifest bound to another identity', async () => {
        receiver.setManifest(nativeManifest());
        expect((await postWake()).status).toBe(202);
        await receiver.drain();
        const previousCalls = nativeCalls.length;
        const wrong         = nativeManifest(); wrong.routes[subscriptionId].agentIdentity = '@other';
        receiver.setManifest(wrong);
        await receiver.drain();
        expect(nativeCalls.length).toBe(previousCalls);
        expect((await state.list('pending'))[0].deferReason).toBe('primary-session-route-unavailable');
    });

    test('cutover during an awaiting context probe cannot dispatch through its captured route', async () => {
        const envelope = buildEnvelope(), old = structuredClone(manifest), route = old.routes[subscriptionId];
        route.harnessTargetMetadata = {adapter: 'kimi-pull-bridge'};
        route.adapterConfig = {...route.adapterConfig, contextGate: {maxContextTokens: 100, warnContextTokens: 50}};
        receiver.setManifest(old);
        await state.accept({subscriptionId, eventId: envelope.eventId, sourceEventIds: envelope.payload.sourceEventIds,
            envelope, route: {agentIdentity, harnessTargetMetadata: route.harnessTargetMetadata, adapterConfig: route.adapterConfig}});
        let release, entered;
        const gate = new Promise(resolve => { release = resolve }), ready = new Promise(resolve => { entered = resolve });
        probe = async () => { entered(); await gate; return null };
        const draining = receiver.drain();
        await ready;
        receiver.setManifest(nativeManifest());
        release();
        await draining;
        expect(dispatchCalls).toHaveLength(0);
        expect((await state.list('pending'))[0].deferReason).toBe('route-changed-before-dispatch');
        await receiver.drain();
        expect(nativeCalls).toHaveLength(1);
    });

    test('retired osascript wakes never type under missing, legacy, or tampered routes and deliver once natively after recovery (#1735)', async () => {
        for (const [appName, expected] of [['Codex', 'pending'], ['Antigravity', 'pending'], ['Claude', 'skipped']]) {
            const subDir = await fs.mkdtemp(path.join(stateDir, `retired-${appName.toLowerCase()}-`)),
                  st     = new WakeReceiverState({stateDir: subDir});
            await st.init();
            const guiCalls = [], primCalls = [],
                  old      = structuredClone(manifest);
            old.routes[subscriptionId].harnessTargetMetadata = {
                adapter        : 'osascript', appName, addressType: 'userDataDir',
                instanceAddress: `/agents/seat-a/harness/${appName.toLowerCase()}`
            };
            const rec = createWakeReceiver({
                manifest       : old,
                state          : st,
                manifestPath   : path.join(subDir, 'routes.json'),
                dispatch       : async r => { guiCalls.push(r); return 'delivered' },
                dispatchPrimary: async r => { primCalls.push(r); return {status: 'delivered', recipient: {seat: agentIdentity, generation: '1:s', recordKey: r.recordKey, threadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'}} },
                logger         : {log() {}, warn() {}, error() {}}
            });
            try {
                const env = buildEnvelope({eventId: `wake-retired-${appName}`});
                await st.accept({
                    subscriptionId, eventId: env.eventId, sourceEventIds: env.payload.sourceEventIds, envelope: env,
                    route: {agentIdentity, harnessTargetMetadata: old.routes[subscriptionId].harnessTargetMetadata, adapterConfig: {attemptTimeoutMs: 100}}
                });
                await rec.drain();
                expect(guiCalls, `${appName} legacy route must not call GUI dispatch`).toHaveLength(0);
                if (expected === 'skipped') {
                    expect((await st.list('skipped'))[0].outcomeReason).toBe('osascript-wake-retired:Claude');
                } else {
                    expect((await st.list('pending'))[0].deferReason).toBe('primary-session-route-unavailable');
                    // Missing route also refuses GUI typing.
                    rec.setManifest({schemaVersion: 1, routes: {}});
                    await rec.drain();
                    expect(guiCalls).toHaveLength(0);
                    expect(primCalls).toHaveLength(0);
                    // Recovery onto primary-session delivers exactly once natively.
                    rec.setManifest(nativeManifest());
                    await rec.drain();
                    expect(guiCalls).toHaveLength(0);
                    expect(primCalls).toHaveLength(1);
                    expect(await st.list('delivered')).toHaveLength(1);
                }
            } finally {
                rec.server.closeAllConnections?.();
                await new Promise(resolve => rec.server.close(resolve));
            }
        }
    });

    test('a started receiver leaves its process start record with the commit it started from (#3077)', async () => {
        const manifestPath = path.join(stateDir, 'routes.json');
        await fs.writeFile(manifestPath, JSON.stringify(manifest), {mode: 0o600});

        const started = await startWakeReceiver({
            manifestPath,
            stateDir           : path.join(stateDir, 'record-state'),
            host               : '127.0.0.1',
            port               : await (async () => {
                const probe = net.createServer();
                await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
                const {port} = probe.address();
                await new Promise(resolve => probe.close(resolve));
                return port
            })(),
            logger             : {error() {}, warn() {}, log() {}},
            reconcileIntervalMs: 40
        });

        try {
            const recordPath = path.join(stateDir, 'record-state', 'process-start.json');

            // The record is written once at start; the reload pass leaves it as it was.
            const before = JSON.parse(await fs.readFile(recordPath, 'utf8'));
            expect(before).toMatchObject({component: 'wake-receiver', pid: process.pid});
            expect(before.revision).toMatch(/^[0-9a-f]{40}$/);
            expect((await fs.stat(recordPath)).mode & 0o777).toBe(0o600);
            await new Promise(resolve => setTimeout(resolve, 120));
            expect(JSON.parse(await fs.readFile(recordPath, 'utf8'))).toEqual(before)
        } finally {
            await started.stopWatchingManifest?.();
            await new Promise(resolve => started.server.close(resolve))
        }
    });

    test('loadWakeReceiverManifest and startWakeReceiver omit retired osascript wake and adapterless routes with warnings and serve good routes (#1735)', async () => {
        const file          = path.join(stateDir, 'mixed-retired-manifest.json');
        const goodId        = 'WAKE_SUB:good-route';
        const retiredId     = 'WAKE_SUB:retired-claude-wake';
        const adapterlessId = 'WAKE_SUB:adapterless-codex';
        const warnings      = [];
        const testLogger    = {log() {}, warn: (...args) => warnings.push(args.join(' ')), error() {}};

        const targetDeliveries = [];
        const targetServer     = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                targetDeliveries.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                res.writeHead(200, {'content-type': 'application/json'});
                res.end('{"ok":true}');
            });
        });
        await new Promise(resolve => targetServer.listen(0, '127.0.0.1', resolve));

        const probe = net.createServer();
        await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
        const receiverPort = probe.address().port;
        await new Promise(resolve => probe.close(resolve));

        let started;
        try {
            const targetUrl = `http://127.0.0.1:${targetServer.address().port}/hook`;
            const mixed     = {
                schemaVersion: 1,
                routes       : {
                    [retiredId]: {
                        agentIdentity        : '@neo-fable',
                        signingKey,
                        harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', addressType: 'userDataDir', instanceAddress: '/seat/cl'},
                        adapterConfig        : {attemptTimeoutMs: 5000}
                    },
                    [adapterlessId]: {
                        agentIdentity        : '@neo-gpt-euclid',
                        signingKey,
                        harnessTargetMetadata: {appName: 'Codex'},
                        adapterConfig        : {attemptTimeoutMs: 5000}
                    },
                    [goodId]: {
                        agentIdentity,
                        signingKey,
                        harnessTargetMetadata: {adapter: 'tmux', addressType: 'webhookUrl', instanceAddress: targetUrl},
                        adapterConfig        : {attemptTimeoutMs: 5000}
                    }
                }
            };
            await fs.writeFile(file, JSON.stringify(mixed), {mode: 0o600});

            const loaded = await loadWakeReceiverManifest(file, {logger: testLogger});
            expect(Object.keys(loaded.routes)).toEqual([goodId]);
            expect(warnings).toHaveLength(2);
            expect(warnings.some(line => line.includes(retiredId) && line.includes("osascript") && line.includes("Claude"))).toBe(true);
            expect(warnings.some(line => line.includes(adapterlessId) && line.includes('adapter is missing'))).toBe(true);

            warnings.length = 0;
            started = await startWakeReceiver({
                manifestPath       : file,
                stateDir           : path.join(stateDir, 'mixed-receiver-state'),
                host               : '127.0.0.1',
                port               : receiverPort,
                logger             : testLogger,
                reconcileIntervalMs: 60_000
            });
            expect(warnings).toHaveLength(2);

            const sendSigned = async (subId, identity) => {
                const eventId = `evt-${subId}`;
                const body    = JSON.stringify(buildEnvelope({subscriptionId: subId, agentIdentity: identity, eventId}));
                const sig     = crypto.createHmac('sha256', signingKey).update(body).digest('hex');
                return fetch(`http://127.0.0.1:${receiverPort}/wake`, {
                    method : 'POST',
                    headers: {
                        'content-type'              : 'application/json',
                        'x-neo-wake-schema-version' : '1.0',
                        'x-neo-wake-subscription-id': subId,
                        'x-neo-wake-event-id'       : eventId,
                        'x-neo-wake-signature'      : sig
                    },
                    body
                });
            };

            expect((await sendSigned(retiredId, '@neo-fable')).status).toBe(404);
            expect((await sendSigned(adapterlessId, '@neo-gpt-euclid')).status).toBe(404);
            expect((await sendSigned(goodId, agentIdentity)).status).toBe(202);
            await started.drain();
            expect(targetDeliveries).toHaveLength(1);
            expect(targetDeliveries[0].subscriptionId).toBe(goodId);

            // Claude rotation stays allowed; broken rotation or native routes still fail closed.
            const claudeRot = structuredClone(manifest);
            claudeRot.routes[subscriptionId].admits = 'session/rotate';
            claudeRot.routes[subscriptionId].harnessTargetMetadata = {adapter: 'osascript', appName: 'Claude', addressType: 'userDataDir', instanceAddress: '/seat/cl'};
            await fs.writeFile(file, JSON.stringify(claudeRot), {mode: 0o600});
            expect(await loadWakeReceiverManifest(file, {logger: testLogger})).toEqual(claudeRot);

            const badRot = structuredClone(claudeRot);
            badRot.routes[subscriptionId].harnessTargetMetadata.appName = 'Codex';
            await fs.writeFile(file, JSON.stringify(badRot), {mode: 0o600});
            await expect(loadWakeReceiverManifest(file, {logger: testLogger})).rejects.toThrow(/cannot use osascript for session\/rotate/);

            const badNative = structuredClone(manifest);
            badNative.routes[subscriptionId].harnessTargetMetadata = {adapter: 'primary-session'};
            await fs.writeFile(file, JSON.stringify(badNative), {mode: 0o600});
            await expect(loadWakeReceiverManifest(file, {logger: testLogger})).rejects.toThrow(/invalid primary-session admission/);
        } finally {
            await started?.stopWatchingManifest?.();
            if (started?.server) {
                started.server.closeAllConnections?.();
                await new Promise(resolve => started.server.close(resolve));
            }
            targetServer.closeAllConnections?.();
            await new Promise(resolve => targetServer.close(resolve));
        }
    });

    test('a completed accept is reported to the liveness hook, and a refused request is not (#841)', async () => {
        expect((await postWake({signature: '0'.repeat(64)})).status).toBe(401);
        expect(accepts, 'a refused request stamps nothing').toBe(0);

        expect((await postWake()).status).toBe(202);
        expect(accepts).toBe(1);
        await waitForState('delivered');
    });

    test('invalid signatures return non-success and create no state or dispatch', async () => {
        const response = await postWake({signature: '0'.repeat(64)});

        expect(response.status).toBe(401);
        expect(await state.list()).toEqual([]);
        expect(dispatchCalls).toEqual([]);
    });

    test('persists before 2xx, drains once, and dedupes a webhook retry', async () => {
        const first = await postWake();

        expect(first.status).toBe(202);
        expect(await first.json()).toMatchObject({status: 'accepted'});
        expect(await waitForState('delivered')).toHaveLength(1);

        const second = await postWake();
        expect(second.status).toBe(200);
        expect(await second.json()).toMatchObject({status: 'duplicate'});
        expect(dispatchCalls).toHaveLength(1);
        expect((await state.list())[0].route).not.toHaveProperty('signingKey');
    });

    test('a terminal adapter failure persists the reason it reported (#16259)', async () => {
        dispatchResult = {outcome: 'failed', outcomeReason: 'kTCCServicePostEvent denied (-1743)'};

        expect((await postWake()).status).toBe(202);

        const [record] = await waitForState('failed');

        // Read the DURABLE record, not the log. A receiver run under launchd writes stdout nowhere
        // an operator reads, so a failure whose cause exists only in a log line has no cause at all.
        expect(record.outcomeReason).toBe('kTCCServicePostEvent denied (-1743)');
    });

    test('a bare outcome string still terminalizes and carries no invented reason (#16259)', async () => {
        dispatchResult = 'failed';

        expect((await postWake()).status).toBe(202);

        const [record] = await waitForState('failed');

        // The reason channel is additive. A string-returning adapter must not acquire a fabricated
        // reason, and must not be misread as an invalid outcome by the object-handling branch.
        expect(record).not.toHaveProperty('outcomeReason');
    });

    test('an adapter returning a reason with an unknown outcome still fails closed (#16259)', async () => {
        dispatchResult = {outcome: 'nonsense', outcomeReason: 'ignored'};

        expect((await postWake()).status).toBe(202);

        const [record] = await waitForState('failed');

        // The invalid-outcome guard must win over the adapter-supplied reason, otherwise a typo'd
        // outcome would land as a terminal state nobody validated.
        expect(record.outcomeReason).toBe('invalid-adapter-outcome:nonsense');
    });

    test('signed header/body route mismatches fail before acceptance', async () => {
        const response = await postWake({
            envelope: buildEnvelope({agentIdentity: '@neo-opus-vega'})
        });

        expect(response.status).toBe(409);
        expect(await state.list()).toEqual([]);
    });

    test('signed schema header/body mismatches fail before acceptance', async () => {
        const response = await postWake({
            headers: {'x-neo-wake-schema-version': '2.0'}
        });

        expect(response.status).toBe(409);
        expect(await state.list()).toEqual([]);
    });

    test('startup-style drain replays durable pending work accepted before dispatch', async () => {
        const envelope = buildEnvelope();
        await state.accept({
            subscriptionId,
            eventId       : envelope.eventId,
            sourceEventIds: envelope.payload.sourceEventIds,
            envelope,
            route         : {
                agentIdentity,
                harnessTargetMetadata: {adapter: 'test'},
                adapterConfig        : {attemptTimeoutMs: 100}
            }
        });

        await receiver.drain();
        expect(await state.list('delivered')).toHaveLength(1);
        expect(dispatchCalls).toHaveLength(1);
    });

    test('loads only a 0600 manifest with explicit route attempt policy', async () => {
        const manifestPath = path.join(stateDir, 'routes.json');
        await fs.writeFile(manifestPath, JSON.stringify(manifest), {mode: 0o600});

        expect(await loadWakeReceiverManifest(manifestPath)).toEqual(manifest);
        await fs.chmod(manifestPath, 0o644);
        await expect(loadWakeReceiverManifest(manifestPath)).rejects.toThrow('must be mode 0600');
    });

    test('a retired OpenCode osascript route is skipped during manifest validation (#2856)', async () => {
        const manifestPath = path.join(stateDir, 'opencode-routes.json');
        const retired      = structuredClone(manifest);
        const warnings     = [];

        retired.routes[subscriptionId].harnessTargetMetadata = {
            adapter        : 'osascript',
            appName        : 'OpenCode',
            addressType    : 'userDataDir',
            instanceAddress: '/seat/ai.opencode.desktop'
        };

        await fs.writeFile(manifestPath, JSON.stringify(retired), {mode: 0o600});

        const loaded = await loadWakeReceiverManifest(manifestPath, {logger: {warn: line => warnings.push(line)}});
        expect(loaded.routes).toEqual({});
        expect(warnings.join('\n')).toMatch(/skipping retired route.*OpenCode/i);
    });

    test('skips unknown or retired production adapters beside healthy routes and still rejects malformed served routes', async () => {
        const manifestPath = path.join(stateDir, 'mixed-routes.json');
        const retiredSub   = 'WAKE_SUB:retired-opencode';
        const mixed        = structuredClone(manifest);
        const warnings     = [];

        mixed.routes[retiredSub] = {
            signingKey           : 'b'.repeat(64),
            agentIdentity        : '@neo-kimi-phoebe',
            harnessTargetMetadata: {adapter: 'opencode-server'},
            adapterConfig        : {attemptTimeoutMs: 100}
        };
        await fs.writeFile(manifestPath, JSON.stringify(mixed), {mode: 0o600});

        const loaded = await loadWakeReceiverManifest(manifestPath, {logger: {warn: line => warnings.push(line)}});
        expect(Object.keys(loaded.routes)).toEqual([subscriptionId]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(retiredSub);
        expect(warnings[0]).toContain('opencode-server');

        const invalid = structuredClone(manifest);
        invalid.routes[subscriptionId].harnessTargetMetadata = {adapter: 'tmux'};
        await fs.writeFile(manifestPath, JSON.stringify(invalid), {mode: 0o600});
        await expect(loadWakeReceiverManifest(manifestPath)).rejects.toThrow('explicit tmux session');

        invalid.routes[subscriptionId].harnessTargetMetadata = {
            adapter        : 'tmux',
            addressType    : 'webhookUrl',
            instanceAddress: 'http://192.0.2.1:9123/wake'
        };
        await fs.writeFile(manifestPath, JSON.stringify(invalid), {mode: 0o600});
        await expect(loadWakeReceiverManifest(manifestPath)).rejects.toThrow('webhookUrl must stay loopback-only');
    });

    test('parses the listener bind as an explicit CLI value', () => {
        expect(parseWakeReceiverArgs([
            '--manifest', '/tmp/routes.json',
            '--state-dir', '/tmp/state',
            '--host', '0.0.0.0',
            '--port', '3199'
        ])).toEqual({
            manifestPath: '/tmp/routes.json',
            stateDir    : '/tmp/state',
            host        : '0.0.0.0',
            port        : 3199
        });
    });

    // Under launchd the console is the receiver's only log; an untimed line cannot be tied to its record.
    test('the production logger stamps each line with its time, pid and level', () => {
        const lines  = [],
              target = {log: line => lines.push(line), warn: line => lines.push(line), error: line => lines.push(line)},
              logger = createReceiverLogger({target, now: () => Date.parse('2026-11-16T03:00:00.000Z'), pid: 42});

        logger.log('[Wake Receiver] listening');
        logger.warn('[Wake Receiver] wake DEFERRED %s', 'WAKE_SUB:x');
        logger.error('[Wake Receiver] fatal:', 'boom');

        expect(lines).toEqual([
            '[2026-11-16T03:00:00.000Z] [PID:42] [INFO] [Wake Receiver] listening',
            '[2026-11-16T03:00:00.000Z] [PID:42] [WARN] [Wake Receiver] wake DEFERRED WAKE_SUB:x',
            '[2026-11-16T03:00:00.000Z] [PID:42] [ERROR] [Wake Receiver] fatal: boom'
        ]);
    });
});

test.describe('ai/daemons/wake/receiver — manifest reload', () => {
    const signingKey = 'a'.repeat(64);
    const mine       = 'WAKE_SUB:mine';
    const peer       = 'WAKE_SUB:peer';
    const third      = 'WAKE_SUB:third';

    const route = agentIdentity => ({
        signingKey,
        agentIdentity,
        harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'test'},
        adapterConfig        : {attemptTimeoutMs: 100}
    });

    let staged = 0;

    // Publishes the way buildReceiverManifest does: a staged file in the same directory, renamed into
    // place. Written in place, a read during startup can see the file half-written; a rename never can.
    const write = async (routes, mode = 0o600) => {
        const stagingPath = `${manifestPath}.${process.pid}.${++staged}.staging`;

        await fs.writeFile(stagingPath, JSON.stringify({schemaVersion: 1, routes}), {mode});
        await fs.chmod(stagingPath, mode);
        await fs.rename(stagingPath, manifestPath);
    };

    // `startWakeReceiver` requires an explicit integer port in 1..65535 — deliberately, so a real
    // deployment cannot bind an arbitrary one. Borrow a free port rather than weakening that guard.
    const freePort = async () => {
        const probe = net.createServer();

        await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));

        const {port} = probe.address();

        await new Promise(resolve => probe.close(resolve));

        return port
    };

    let dir, manifestPath, receiver;

    test.beforeEach(async () => {
        dir          = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-wake-reload-'));
        manifestPath = path.join(dir, 'routes.json');

        await write({[mine]: route('@neo-opus-ada')});

        // A short sweep so the periodic trigger can be asserted as itself. The production default is
        // measured in tens of seconds; injecting it is what lets a spec prove the real timer fires
        // rather than calling the reload helper by hand and claiming the timer was covered.
        receiver = await startWakeReceiver({
            manifestPath,
            stateDir           : path.join(dir, 'state'),
            host               : '127.0.0.1',
            port               : await freePort(),
            logger             : {error() {}, warn() {}, log() {}},
            reconcileIntervalMs: 40
        });
    });

    test.afterEach(async () => {
        // the pass in flight stamps the liveness file; let it land before the directory goes
        await receiver.stopWatchingManifest?.();
        await new Promise(resolve => receiver.server.close(resolve));
        await fs.rm(dir, {recursive: true, force: true});
    });

    /**
     * Polls until the predicate holds. Watch latency is a property of the platform, not of the code
     * under test, so a spec that asserts once after a fixed sleep measures the sleep.
     * @param {Function} predicate
     * @param {Number} [timeoutMs=4000]
     * @returns {Promise<Boolean>}
     */
    const waitFor = async (predicate, timeoutMs = 4000) => {
        const deadline = Date.now() + timeoutMs;

        while (Date.now() < deadline) {
            if (await predicate()) return true;
            await new Promise(resolve => setTimeout(resolve, 25));
        }

        return false
    };

    // A forged signature separates the two states and needs no key: a route the process holds reaches
    // the signature gate (401); one it does not know is rejected earlier (404).
    const probe = async subscriptionId => (await fetch(
        `http://127.0.0.1:${receiver.server.address().port}/wake`,
        {
            method : 'POST',
            headers: {
                'content-type'              : 'application/json',
                'x-neo-wake-subscription-id': subscriptionId,
                'x-neo-wake-schema-version' : '1.0',
                'x-neo-wake-signature'      : 'deadbeef'
            },
            body: '{}'
        }
    )).status;

    test('a liveness read that never settles leaves the receiver listening: observation never gates startup (#841)', async () => {
        const
            hung    = {...fs, readFile: () => new Promise(() => {})},
            started = startWakeReceiver({
                manifestPath,
                stateDir           : path.join(dir, 'state-hung'),
                host               : '127.0.0.1',
                port               : await freePort(),
                logger             : {error() {}, warn() {}, log() {}},
                reconcileIntervalMs: 40,
                onStuck            : () => {},
                livenessOptions    : {fsModule: hung, readTimeoutMs: 20_000}
            }),
            gated   = new Promise((resolve, reject) => setTimeout(() => reject(new Error('startup waited on the liveness read')), 2000)),
            hungReceiver = await Promise.race([started, gated]);

        try {
            const status = (await fetch(`http://127.0.0.1:${hungReceiver.server.address().port}/wake`, {
                method : 'POST',
                headers: {'content-type': 'application/json', 'x-neo-wake-subscription-id': mine, 'x-neo-wake-schema-version': '1.0', 'x-neo-wake-signature': 'deadbeef'},
                body   : '{}'
            })).status;

            expect(status, 'it serves its routes').toBe(401);
        } finally {
            await Promise.race([hungReceiver.stopWatchingManifest(), new Promise(resolve => setTimeout(resolve, 100))]);
            await new Promise(resolve => hungReceiver.server.close(resolve));
        }
    });

    test('the receiver keeps its own liveness beside its records: each start, each sweep pass, and a stuck exit across a restart (#841)', async () => {
        const
            recordsDir = path.join(dir, 'state', 'records'),
            liveness   = async () => {
                try {
                    return JSON.parse(await fs.readFile(path.join(recordsDir, 'receiver.liveness'), 'utf8'))
                } catch {
                    return null
                }
            };

        // startup does not wait for the account, so its first write lands just after
        expect(await waitFor(async () => (await liveness())?.starts?.length === 1), 'the start is stamped').toBe(true);
        expect(await waitFor(async () => Boolean((await liveness())?.lastSweepAt)), 'a sweep pass stamps it').toBe(true);

        // stop the first process, then leave the exit record its watchdog would have written
        await receiver.stopWatchingManifest();
        await new Promise(resolve => receiver.server.close(resolve));

        const previous = await liveness();

        await fs.writeFile(path.join(recordsDir, 'receiver.liveness'), JSON.stringify({...previous, stuckExits: [{step: 'accept', at: new Date().toISOString()}]}));

        receiver = await startWakeReceiver({
            manifestPath,
            stateDir           : path.join(dir, 'state'),
            host               : '127.0.0.1',
            port               : await freePort(),
            logger             : {error() {}, warn() {}, log() {}},
            reconcileIntervalMs: 40
        });

        expect(await waitFor(async () => (await liveness())?.starts?.length === 2), 'the restart is stamped beside the first start').toBe(true);
        expect((await liveness()).stuckExits).toEqual([expect.objectContaining({step: 'accept'})]);
        // and it is no record: the receiver's own reader skips it
        expect(await new WakeReceiverState({stateDir: path.join(dir, 'state')}).list()).toEqual([]);
    });

    test('a stuck step in startWakeReceiver synchronously stamps receiver.liveness and kills the process with SIGKILL (#1255)', async () => {
        const
            stuckStateDir = path.join(dir, 'state-sigkill'),
            recordsDir    = path.join(stuckStateDir, 'records'),
            originalKill  = process.kill,
            kills         = [];

        let writeCalls     = 0,
            snapshotAtKill = null,
            stuckReceiver  = null;

        const hungSweepFs = {
            ...fs,
            writeFile: (...args) => {
                writeCalls++;
                return writeCalls === 1 ? fs.writeFile(...args) : new Promise(() => {})
            }
        };

        process.kill = (pid, signal) => {
            kills.push({pid, signal});
            snapshotAtKill = fs.readFile(path.join(recordsDir, 'receiver.liveness'), 'utf8').then(JSON.parse);
            return true
        };

        try {
            stuckReceiver = await startWakeReceiver({
                manifestPath,
                stateDir           : stuckStateDir,
                host               : '127.0.0.1',
                port               : await freePort(),
                logger             : {error() {}, warn() {}, log() {}},
                reconcileIntervalMs: 60_000,
                livenessOptions    : {fsModule: hungSweepFs},
                stepBoundsMs       : {accept: 50, reload: 50, drain: 50, dispatch: 50},
                watchdogIntervalMs : 10
            });

            void stuckReceiver.reload();

            expect(await waitFor(() => kills.length === 1), 'default onStuck invokes process.kill once').toBe(true);
            expect(kills).toEqual([{pid: process.pid, signal: 'SIGKILL'}]);

            const livenessAtKill = await snapshotAtKill;
            expect(livenessAtKill.stuckExits).toEqual([expect.objectContaining({step: 'reload'})]);
        } finally {
            process.kill = originalKill;
            stuckReceiver?.stopManifestWatcher();
            if (stuckReceiver?.server) {
                await new Promise(resolve => stuckReceiver.server.close(resolve));
            }
        }
    });

    test('a route published while the process is running serves without a restart', async () => {
        expect(await probe(mine)).toBe(401);
        expect(await probe(peer)).toBe(404);

        // What a peer's generator run does: compose additively onto the published file.
        await write({[mine]: route('@neo-opus-ada'), [peer]: route('@neo-gpt-emmy')});

        expect(await receiver.reload()).toBe(2);
        expect(await probe(peer)).toBe(401);
        expect(await probe(mine)).toBe(401);
    });

    test('a manifest the loader would reject leaves the serving routes untouched', async () => {
        await fs.writeFile(manifestPath, '{ this is not json', {mode: 0o600});

        // Refused rather than adopted, and reported rather than silent.
        expect(await receiver.reload()).toBe(null);

        // The live route must survive a bad reload. A stale receiver is recoverable; an emptied one is
        // a second incident stacked on the first.
        expect(await probe(mine)).toBe(401);
    });

    test('the reload path cannot serve routes the boot path would have refused', async () => {
        await write({[mine]: route('@neo-opus-ada'), [peer]: route('@neo-gpt-emmy')}, 0o644);

        expect(await receiver.reload()).toBe(null);

        // Positive control: the same content at 0600 IS adopted, so the refusal above is the mode and
        // not an unrelated rejection.
        expect(await probe(peer)).toBe(404);
        await fs.chmod(manifestPath, 0o600);
        expect(await receiver.reload()).toBe(2);
        expect(await probe(peer)).toBe(401);
    });

    test('startWakeReceiver and reload skip an unknown production adapter with one warning while serving healthy routes', async () => {
        const retiredRoute = {
            ...route('@neo-kimi-phoebe'),
            harnessTargetMetadata: {adapter: 'opencode-server'}
        };
        const bootWarnings = [],
              bootManifest = path.join(dir, 'boot-unknown.json'),
              bootStaging  = `${bootManifest}.staging`,
              writeBoot    = async routes => {
                  await fs.writeFile(bootStaging, JSON.stringify({schemaVersion: 1, routes}), {mode: 0o600});
                  await fs.chmod(bootStaging, 0o600);
                  await fs.rename(bootStaging, bootManifest);
              },
              probeOn        = async (port, subscriptionId) => (await fetch(`http://127.0.0.1:${port}/wake`, {
                  method : 'POST',
                  headers: {
                      'content-type'              : 'application/json',
                      'x-neo-wake-subscription-id': subscriptionId,
                      'x-neo-wake-schema-version' : '1.0',
                      'x-neo-wake-signature'      : 'deadbeef'
                  },
                  body: '{}'
              })).status;

        await writeBoot({[mine]: route('@neo-opus-ada'), [third]: retiredRoute});

        const started = await startWakeReceiver({
            manifestPath       : bootManifest,
            stateDir           : path.join(dir, 'state-unknown'),
            host               : '127.0.0.1',
            port               : await freePort(),
            logger             : {error() {}, warn: line => bootWarnings.push(line), log() {}},
            reconcileIntervalMs: 60_000
        });

        try {
            const port = started.server.address().port;

            // Start serves the healthy route and warns once for the skipped unknown adapter.
            expect(await probeOn(port, mine)).toBe(401);
            expect(await probeOn(port, third)).toBe(404);
            expect(bootWarnings).toHaveLength(1);
            expect(bootWarnings[0]).toContain(third);
            expect(bootWarnings[0]).toContain('opencode-server');

            // Reload adopts a newly added healthy peer beside the unknown adapter and warns once more.
            bootWarnings.length = 0;
            await writeBoot({[mine]: route('@neo-opus-ada'), [peer]: route('@neo-gpt-emmy'), [third]: retiredRoute});
            expect(await started.reload()).toBe(2);
            expect(await probeOn(port, mine)).toBe(401);
            expect(await probeOn(port, peer)).toBe(401);
            expect(await probeOn(port, third)).toBe(404);
            expect(bootWarnings).toHaveLength(1);
            expect(bootWarnings[0]).toContain(third);
            expect(bootWarnings[0]).toContain('opencode-server');
        } finally {
            await started.stopWatchingManifest?.();
            await new Promise(resolve => started.server.close(resolve));
        }
    });

    test('a published route goes live with NO signal, restart, or reload() call', async () => {
        // The headline: nothing external happens after the write. Previously the file said two routes
        // and the process served one, with no surface reporting the discrepancy — a published route was
        // silently undeliverable until someone remembered to signal.
        expect(await probe(peer)).toBe(404);

        await write({[mine]: route('@neo-opus-ada'), [peer]: route('@neo-opus-grace')});

        expect(await waitFor(async () => await probe(peer) === 401)).toBe(true);

        // And the route it already served is untouched — a reload adds, it does not swap one for another.
        expect(await probe(mine)).toBe(401);
    });

    test('a change that fires no watch event still converges — the REAL sweep timer is the self-heal', async () => {
        // `fs.watch` may legitimately miss events (network and virtualised filesystems routinely do).
        // Closing ONLY the watcher reproduces that exactly and leaves the periodic sweep running, so
        // what this asserts is the scheduled trigger firing on its own. Stopping both and then calling
        // the helper by hand would disable the mechanism under test and prove nothing about it.
        receiver.stopManifestWatcher();

        await write({[mine]: route('@neo-opus-ada'), [peer]: route('@neo-opus-grace')});

        // No watcher observes the write; only the interval can rescue it.
        expect(await waitFor(async () => await probe(peer) === 401)).toBe(true);
    });

    test('an unchanged manifest costs no reload, so a duplicate event is free', async () => {
        // Watch events arrive doubled on some platforms. Funnelling every trigger through a revision
        // comparison makes a duplicate cost a stat instead of a redundant parse-and-swap.
        expect(await receiver.reloadIfChanged()).toBe(null);
        expect(await receiver.reloadIfChanged()).toBe(null);
        expect(await probe(mine)).toBe(401);
    });

    test('a publish during startup is still adopted — the served revision is the one that was LOADED', async () => {
        // @neo-gpt-emmy's first falsifier. Recording the revision from a stat taken AFTER boot work
        // (state init, listen) attaches whatever is on disk by then to content loaded earlier: the
        // comparison then reads "unchanged" forever and the route is permanently dark. Reproduced by
        // publishing while startup is still in flight.
        const started = startWakeReceiver({
            manifestPath,
            stateDir           : path.join(dir, 'state-startup'),
            host               : '127.0.0.1',
            port               : await freePort(),
            logger             : {error() {}, warn() {}, log() {}},
            reconcileIntervalMs: 40
        });

        await write({[mine]: route('@neo-opus-ada'), [peer]: route('@neo-opus-grace')});

        const startupReceiver = await started;

        try {
            const hit = async id => (await fetch(
                `http://127.0.0.1:${startupReceiver.server.address().port}/wake`,
                {
                    method : 'POST',
                    headers: {
                        'content-type'              : 'application/json',
                        'x-neo-wake-subscription-id': id,
                        'x-neo-wake-schema-version' : '1.0',
                        'x-neo-wake-signature'      : 'deadbeef'
                    },
                    body: '{}'
                }
            )).status;

            expect(await waitFor(async () => await hit(peer) === 401)).toBe(true);
        } finally {
            await startupReceiver.stopWatchingManifest();
            await new Promise(resolve => startupReceiver.server.close(resolve));
        }
    });

    test('two overlapping reloads cannot let the older one win', async () => {
        // @neo-gpt-emmy's second falsifier. Unserialized reloads can complete out of order, so an
        // older parse lands its `setManifest` last and rolls the route table backwards while both
        // callers report success. Fired concurrently against two different manifests.
        await write({[mine]: route('@neo-opus-ada'), [peer]: route('@neo-opus-grace')});

        const first = receiver.reloadIfChanged();

        await write({[mine]: route('@neo-opus-ada'), [peer]: route('@neo-opus-grace'), [third]: route('@neo-gpt')});

        const [, second] = await Promise.all([first, receiver.reloadIfChanged()]);

        // Whatever the interleaving, the FINAL served table must be the newest file — never an earlier
        // one reinstated by a slower caller.
        expect(await probe(third)).toBe(401);
        expect(await probe(peer)).toBe(401);
        expect(second === null || second === 3).toBe(true);
    });

    test('a distinct publish sharing an mtime is still adopted — mtime alone is not an identity', async () => {
        // @neo-gpt-emmy's third falsifier. Two atomic publishes can land inside one clock tick; an
        // mtime-only revision aliases them and the second is never adopted. The publisher renames a
        // temp file, so the inode differs even when the timestamp does not — forcing the timestamps
        // equal here isolates exactly that.
        // Isolating the inode term takes three things, and dropping any one lets a weaker term pass the
        // spec: identical mtime, identical SIZE, and delivery by RENAME. An in-place overwrite keeps the
        // inode, and a manifest with a different route count changes the size — either way something
        // other than the inode does the discriminating and the term this patch relies on is untested.
        const pinned = 1_760_000_000;
        const alpha  = 'WAKE_SUB:aaa';
        const beta   = 'WAKE_SUB:bbb';

        /**
         * Publishes the way the generator does: write a sibling temp file, then rename over the target.
         * @param {Object} routes
         * @returns {Promise<Object>} The published file's stat.
         */
        const publishByRename = async routes => {
            const temp = path.join(dir, `routes.${Math.abs(Object.keys(routes)[0].length)}.tmp`);

            await fs.writeFile(temp, JSON.stringify({schemaVersion: 1, routes}), {mode: 0o600});
            await fs.chmod(temp, 0o600);
            await fs.utimes(temp, pinned, pinned);
            await fs.rename(temp, manifestPath);

            return fs.stat(manifestPath)
        };

        const first = await publishByRename({[alpha]: route('@neo-opus-ada')});

        // Establish that exact revision as the SERVED one, so the next publish collides with it.
        await receiver.reloadIfChanged();

        const second = await publishByRename({[beta]: route('@neo-opus-ada')});

        // The controls. Without these three the spec silently degrades into the size test it used to be.
        expect(second.mtimeMs).toBe(first.mtimeMs);
        expect(second.size).toBe(first.size);
        expect(second.ino).not.toBe(first.ino);

        // Served, whichever trigger adopts it: the watcher and the sweep race this call.
        await receiver.reloadIfChanged();
        expect(await waitFor(async () => await probe(beta) === 401)).toBe(true);
        expect(await probe(alpha)).toBe(404);
    });

    test('a corrupt write leaves the serving table intact, and recovery needs no signal', async () => {
        expect(await probe(mine)).toBe(401);

        await fs.writeFile(manifestPath, '{ not json', {mode: 0o600});

        // The fail-safe under the AUTOMATIC path: the existing spec proves reload() refuses, but the
        // watcher is a new caller of it. A malformed file reaching an emptied route table would turn a
        // stale receiver into a dead one — the exact inversion this daemon must never make.
        expect(await receiver.reloadIfChanged()).toBe(null);
        expect(await probe(mine)).toBe(401);

        // A refused reload must NOT record the file's mtime, or the sweep would treat a rejected write
        // as accepted and never retry — the corrupt file would become permanently authoritative.
        await write({[mine]: route('@neo-opus-ada'), [peer]: route('@neo-opus-grace')});

        expect(await waitFor(async () => await probe(peer) === 401)).toBe(true);
    });
});

test.describe('ai/daemons/wake/receiver — context gate (#16682)', () => {
    const subscriptionId = 'WAKE_SUB:gate-test';
    const signingKey     = 'b'.repeat(64);
    const agentIdentity  = '@neo-kimi-phoebe';
    const manifest       = {
        schemaVersion: 1,
        routes       : {
            [subscriptionId]: {
                signingKey,
                agentIdentity,
                harnessTargetMetadata: {adapter: 'test'},
                adapterConfig        : {
                    attemptTimeoutMs: 100,
                    contextGate     : {maxContextTokens: 250_000, warnContextTokens: 200_000, activeWithinMs: 30 * 60 * 1000}
                }
            }
        }
    };
    const ungatedManifest = {
        schemaVersion: 1,
        routes       : {
            [subscriptionId]: {
                signingKey,
                agentIdentity,
                harnessTargetMetadata: {adapter: 'test'},
                adapterConfig        : {attemptTimeoutMs: 100}
            }
        }
    };

    let baseUrl, dispatchCalls, probeCalls, probeResult, receiver, server, state, stateDir, warnLines;

    const buildEnvelope = (payload = {}) => ({
        schemaVersion: '1.0',
        eventType    : 'wake/digest',
        eventId      : 'wake-digest:gate-1',
        subscriptionId,
        agentIdentity,
        payload      : {
            totalEvents   : 1,
            sourceEventIds: ['MESSAGE:gate-1'],
            breakdown     : {sent_to_me: {count: 1, latest: {messageId: 'MESSAGE:gate-1', subject: 'gate'}}},
            ...payload
        },
        emittedAt: new Date().toISOString()
    });
    const idleOnlyPayload = {
        sourceEventIds: ['HEARTBEAT_PULSE:gate-1'],
        breakdown     : {heartbeat_pulse: {count: 1, latest: {pulseId: 'idle-out-nudge.e30'}, sources: {'idle-out-nudge': 1}}}
    };
    // A GitHub mention rides the heartbeat-pulse transport under its own prefix: content, not a reminder.
    const notificationPayload = {
        sourceEventIds: ['HEARTBEAT_PULSE:gate-2'],
        breakdown     : {heartbeat_pulse: {count: 1, latest: {pulseId: 'github-notification.e30'}, sources: {'github-notification': 1}}}
    };
    // A coalesced batch whose newest pulse is the idle one — the notification hides behind `latest`.
    const mixedPulsePayload = {
        sourceEventIds: ['HEARTBEAT_PULSE:gate-3', 'HEARTBEAT_PULSE:gate-4'],
        breakdown     : {heartbeat_pulse: {count: 2, latest: {pulseId: 'idle-out-nudge.e30'}, sources: {'github-notification': 1, 'idle-out-nudge': 1}}}
    };

    async function postWake(payload) {
        const envelope = buildEnvelope(payload);
        const body     = JSON.stringify(envelope);

        return fetch(`${baseUrl}/wake`, {
            method : 'POST',
            headers: {
                'content-type'              : 'application/json',
                'x-neo-wake-event-id'       : envelope.eventId,
                'x-neo-wake-subscription-id': subscriptionId,
                'x-neo-wake-schema-version' : '1.0',
                'x-neo-wake-signature'      : crypto.createHmac('sha256', signingKey).update(body).digest('hex')
            },
            body
        });
    }

    async function waitForRecord(predicate) {
        for (let index = 0; index < 100; index++) {
            const hit = (await state.list()).find(predicate);
            if (hit) return hit;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        return null;
    }

    async function waitForFlag(check) {
        for (let index = 0; index < 100; index++) {
            if (check()) return true;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        return false;
    }

    async function bootReceiver(activeManifest) {
        receiver = createWakeReceiver({
            manifest    : activeManifest,
            state,
            dispatch    : async record => { dispatchCalls.push(record); return 'delivered'; },
            contextProbe: async record => { probeCalls.push(record); return probeResult; },
            logger      : {error() {}, log() {}, warn(line) { warnLines.push(line); }}
        });
        server = receiver.server;
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    }

    test.beforeEach(async () => {
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-wake-gate-'));
        state    = new WakeReceiverState({stateDir});
        await state.init();
        dispatchCalls = [];
        probeCalls    = [];
        warnLines     = [];
        probeResult   = null;
    });

    test.afterEach(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await fs.rm(stateDir, {recursive: true, force: true});
    });

    test('an over-budget session defers: no dispatch, record returns to pending with the reason', async () => {
        probeResult = {contextTokens: 700_000, lastActivityAt: Date.now(), sessionId: 'ses_big'};
        await bootReceiver(manifest);

        await postWake();
        // A record is `pending` from accept until the gate runs — wait for the DEFERRAL, not the state.
        const deferred = await waitForRecord(record => record.deferCount >= 1);

        expect(dispatchCalls).toHaveLength(0);
        expect(probeCalls).toHaveLength(1);
        expect(deferred).toMatchObject({
            state              : 'pending',
            deferCount         : 1,
            deferReason        : 'context-gate:700000>250000',
            probedContextTokens: 700_000
        });
        // The warn lands in the same drain iteration but after the state write the poll observes.
        expect(await waitForFlag(() => warnLines.some(line => line.includes('DEFERRED')))).toBe(true);
    });

    test('a deferral flushes on the next drain once the session shrinks or rotates', async () => {
        probeResult = {contextTokens: 700_000, lastActivityAt: Date.now(), sessionId: 'ses_big'};
        await bootReceiver(manifest);

        await postWake();
        expect(await waitForRecord(record => record.deferCount >= 1)).toBeTruthy();

        probeResult = {contextTokens: 45_000, lastActivityAt: Date.now(), sessionId: 'ses_fresh'};
        await receiver.drain();

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(dispatchCalls).toHaveLength(1);
    });

    test('unknown context delivers fail-open with a loud warn — never silently withheld', async () => {
        probeResult = null;
        await bootReceiver(manifest);

        await postWake();

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(dispatchCalls).toHaveLength(1);
        expect(warnLines.join('\n')).toContain('fail-open');
    });

    test('the warn band delivers with an approaching-gate warning', async () => {
        probeResult = {contextTokens: 220_000, lastActivityAt: Date.now(), sessionId: 'ses_warm'};
        await bootReceiver(manifest);

        await postWake();

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(warnLines.join('\n')).toContain('warns');
    });

    test('a wake delivered through a probed gate carries the session-context payload (AC-2)', async () => {
        probeResult = {contextTokens: 45_000, lastActivityAt: Date.now(), sessionId: 'ses_cheap'};
        await bootReceiver(manifest);

        await postWake();

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(dispatchCalls).toHaveLength(1);
        expect(dispatchCalls[0].envelope.payload.sessionContext).toEqual({
            contextTokens   : 45_000,
            maxContextTokens: 250_000
        });
        // The durable record keeps the byte-identical signed envelope — the line is a dispatch-time copy
        const delivered = (await state.list()).find(record => record.state === 'delivered');

        expect(delivered.envelope.payload.sessionContext).toBeUndefined();
    });

    test('absent probe data, no session-context field rides the dispatch envelope (no noise)', async () => {
        probeResult = null;
        await bootReceiver(manifest);

        await postWake();

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(dispatchCalls).toHaveLength(1);
        expect(dispatchCalls[0].envelope.payload.sessionContext).toBeUndefined();
    });

    test('a legacy route without contextGate skips the gate and the probe entirely', async () => {
        await bootReceiver(ungatedManifest);

        await postWake();

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(probeCalls).toHaveLength(0);
        expect(warnLines).toHaveLength(0);
    });

    test('an idle-only wake into a session active inside the window lands skipped with its reason — no dispatch', async () => {
        probeResult = {contextTokens: 45_000, lastActivityAt: Date.now() - 2 * 60 * 1000, sessionId: 'ses_working'};
        await bootReceiver(manifest);

        await postWake(idleOnlyPayload);

        const skipped = await waitForRecord(record => record.state === 'skipped');

        expect(skipped).toMatchObject({
            state              : 'skipped',
            outcomeReason      : 'context-gate:active-session',
            lastGateOutcome    : 'active-session',
            probedContextTokens: 45_000
        });
        expect(dispatchCalls).toHaveLength(0);
        expect(probeCalls).toHaveLength(1);
    });

    test('an idle-only wake into a session quiet past the window delivers', async () => {
        probeResult = {contextTokens: 45_000, lastActivityAt: Date.now() - 31 * 60 * 1000, sessionId: 'ses_quiet'};
        await bootReceiver(manifest);

        await postWake(idleOnlyPayload);

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(dispatchCalls).toHaveLength(1);
    });

    test('a GitHub notification pulse into an active session delivers — the transport is shared, the content is not idle', async () => {
        probeResult = {contextTokens: 45_000, lastActivityAt: Date.now() - 2 * 60 * 1000, sessionId: 'ses_working'};
        await bootReceiver(manifest);

        await postWake(notificationPayload);

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(dispatchCalls).toHaveLength(1);
    });

    test('a coalesced batch with a notification behind a newer idle pulse delivers into an active session', async () => {
        probeResult = {contextTokens: 45_000, lastActivityAt: Date.now() - 2 * 60 * 1000, sessionId: 'ses_working'};
        await bootReceiver(manifest);

        await postWake(mixedPulsePayload);

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(dispatchCalls).toHaveLength(1);
    });

    test('a message wake into an active session is never skipped by the idle rule', async () => {
        probeResult = {contextTokens: 45_000, lastActivityAt: Date.now() - 2 * 60 * 1000, sessionId: 'ses_working'};
        await bootReceiver(manifest);

        await postWake();

        expect(await waitForRecord(record => record.state === 'delivered')).toBeTruthy();
        expect(dispatchCalls).toHaveLength(1);
    });

    test('the manifest loader validates contextGate shape when present', async () => {
        const route = overrides => ({
            signingKey,
            agentIdentity,
            harnessTargetMetadata: {adapter: 'claude-courier'},
            adapterConfig        : {attemptTimeoutMs: 100, ...overrides}
        });
        const load = contextGate => {
            const dir = stateDir;
            return fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
                schemaVersion: 1,
                routes       : {[subscriptionId]: route({contextGate})}
            }), {mode: 0o600}).then(() => loadWakeReceiverManifest(path.join(dir, 'manifest.json')));
        };

        await expect(load({maxContextTokens: 250_000, warnContextTokens: 200_000})).resolves.toBeDefined();
        await expect(load({maxContextTokens: 250_000, warnContextTokens: 200_000, activeWithinMs: 1_800_000})).resolves.toBeDefined();
        await expect(load({maxContextTokens: 250_000, warnContextTokens: 200_000, activeWithinMs: 0})).rejects.toThrow('activeWithinMs');
        await expect(load({maxContextTokens: 250_000, warnContextTokens: 200_000, activeWithinMs: 'soon'})).rejects.toThrow('activeWithinMs');
        await expect(load({maxContextTokens: 0, warnContextTokens: 0})).rejects.toThrow('contextGate');
        await expect(load({maxContextTokens: 100_000, warnContextTokens: 250_000})).rejects.toThrow('contextGate');
        await expect(load({maxContextTokens: 250_000})).rejects.toThrow('contextGate');
        await expect(load('not-an-object')).rejects.toThrow('contextGate');
    });
});

test.describe('ai/daemons/wake/receiver — a step that never settles', () => {
    const subscriptionId = 'WAKE_SUB:stuck';
    const signingKey     = 'b'.repeat(64);
    const agentIdentity  = '@neo-gpt';
    const manifestFor    = attemptTimeoutMs => ({
        schemaVersion: 1,
        routes       : {
            [subscriptionId]: {
                signingKey,
                agentIdentity,
                harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'test'},
                adapterConfig        : {attemptTimeoutMs}
            }
        }
    });
    const bounds = {accept: 2000, reload: 2000, drain: 2000, dispatch: 250};
    const never  = () => new Promise(() => {});

    let server, stateDir;

    test.afterEach(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(stateDir, {recursive: true, force: true});
    });

    async function start({
        accept,
        transitionDelayMs = 0,
        attemptTimeoutMs  = 100,
        dispatch          = async () => 'delivered',
        stepBoundsMs      = bounds
    } = {}) {
        const stuck = [];
        let   drain;

        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-wake-stuck-'));

        const state = new WakeReceiverState({stateDir});

        await state.init();
        if (accept) state.accept = accept;
        if (transitionDelayMs > 0) {
            const originalTransition = state.transition.bind(state);
            state.transition = async (...args) => {
                await new Promise(resolve => setTimeout(resolve, transitionDelayMs));
                return originalTransition(...args);
            };
        }

        ({server, drain} = createWakeReceiver({
            manifest          : manifestFor(attemptTimeoutMs),
            state,
            dispatch,
            logger            : {error() {}, warn() {}, log() {}},
            onStuck           : entry => stuck.push(entry),
            stepBoundsMs,
            watchdogIntervalMs: 10
        }));
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });

        return {drain, state, stuck, url: `http://127.0.0.1:${server.address().port}/wake`};
    }

    function post(url, signal) {
        const envelope = {
            schemaVersion: '1.0',
            eventType    : 'wake/digest',
            eventId      : 'wake-digest:stuck-1',
            subscriptionId,
            agentIdentity,
            payload      : {totalEvents: 1, sourceEventIds: ['MESSAGE:stuck-1']},
            emittedAt    : new Date().toISOString()
        };
        const body = JSON.stringify(envelope);

        return fetch(url, {
            method : 'POST',
            signal,
            headers: {
                'content-type'              : 'application/json',
                'x-neo-wake-event-id'       : envelope.eventId,
                'x-neo-wake-subscription-id': subscriptionId,
                'x-neo-wake-schema-version' : '1.0',
                'x-neo-wake-signature'      : crypto.createHmac('sha256', signingKey).update(body).digest('hex')
            },
            body
        });
    }

    test('an accept that never settles is named stuck within its bound', async () => {
        const {stuck, url} = await start({accept: never, stepBoundsMs: {...bounds, accept: 250}}),
              abort        = new AbortController(),
              request      = post(url, abort.signal).catch(() => null);

        await expect.poll(() => stuck.map(entry => entry.step)).toEqual(['accept']);
        abort.abort();
        await request;
    });

    test('a dispatch that never settles is named stuck, with its route, after its wake was accepted', async () => {
        const {stuck, url} = await start({dispatch: never, transitionDelayMs: 300});

        expect((await post(url)).status).toBe(202);
        await expect.poll(() => stuck.map(entry => entry.step)).toEqual(['dispatch']);
        expect(stuck[0].subscriptionId).toBe(subscriptionId);
    });

    test('a dispatch inside its route\'s own attempt budget is not stuck, however far that budget exceeds the headroom', async () => {
        const {stuck, url} = await start({
            attemptTimeoutMs: 1500,
            dispatch        : () => new Promise(resolve => setTimeout(() => resolve('delivered'), 1000))
        });

        expect((await post(url)).status).toBe(202);
        await new Promise(resolve => setTimeout(resolve, 1300));
        expect(stuck).toEqual([]);
    });

    test('a dispatch that outlives its route\'s attempt budget plus the headroom is named stuck, and not before', async () => {
        const {stuck, url} = await start({attemptTimeoutMs: 1500, dispatch: never});

        expect((await post(url)).status).toBe(202);
        await new Promise(resolve => setTimeout(resolve, 1200));
        expect(stuck, 'still inside the route budget').toEqual([]);
        await expect.poll(() => stuck.map(entry => entry.step)).toEqual(['dispatch']);
    });

    test('a drain that reads on for longer than its bound is slow; one read that never comes back is stuck', async () => {
        const {drain, state, stuck} = await start({stepBoundsMs: {...bounds, drain: 300}}),
              readFile              = fs.readFile,
              add                   = eventId => state.accept({subscriptionId, eventId, envelope: {eventId}, route: {agentIdentity}});
        let wait = () => new Promise(resolve => setTimeout(resolve, 60));

        for (let i = 0; i < 12; i++) {
            const {record} = await add(`finished-${i}`);

            await state.transition(record.recordKey, 'pending', 'skipped');
        }

        fs.readFile = async (file, ...rest) => {
            if (path.dirname(String(file)) === state.recordsDir) await wait();
            return readFile(file, ...rest)
        };

        try {
            const startedAt = Date.now();

            await drain();
            expect(Date.now() - startedAt, 'the pass outlived its bound').toBeGreaterThan(300);
            expect(stuck).toEqual([]);

            await add('waiting');
            wait = never;
            void drain();
            await expect.poll(() => stuck.map(entry => entry.step)).toEqual(['drain'])
        } finally {
            fs.readFile = readFile
        }
    });

    test('steps that settle inside their bounds never trip the watchdog', async () => {
        const {stuck, url} = await start();

        expect((await post(url)).status).toBe(202);
        await new Promise(resolve => setTimeout(resolve, Math.max(...Object.values(bounds)) + 500));
        expect(stuck).toEqual([]);
    });
});

test.describe('ai/daemons/wake/receiver — pending native spool & drain cost (#1840)', () => {
    const subscriptionId = 'WAKE_SUB:drain-cost';
    const signingKey     = 'c'.repeat(64);
    const agentIdentity  = '@neo-gemini-julia';

    let server, state, stateDir;

    test.beforeEach(async () => {
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-wake-1840-'));
        state    = new WakeReceiverState({stateDir});
        await state.init();
    });

    test.afterEach(async () => {
        if (server) {
            server.closeAllConnections?.();
            await new Promise(resolve => server.close(resolve));
            server = null;
        }
        await fs.rm(stateDir, {recursive: true, force: true});
    });

    function buildNativeManifest() {
        const instanceHome = path.join(stateDir, 'agents', 'neo-gemini-julia', 'harness', 'antigravity');
        return {
            optIn   : {agentId: 'neo-gemini-julia', family: 'antigravity', stateDir},
            manifest: {
                schemaVersion: 1,
                routes       : {
                    [subscriptionId]: {
                        signingKey,
                        agentIdentity,
                        admits               : 'wake/digest',
                        harnessTargetMetadata: {
                            adapter        : 'primary-session',
                            addressType    : 'userDataDir',
                            instanceAddress: instanceHome
                        },
                        adapterConfig: {
                            attemptTimeoutMs: 100,
                            contextGate     : {maxContextTokens: 250_000, warnContextTokens: 200_000},
                            primarySession  : {
                                instanceHome,
                                appBundle     : '/Applications/Antigravity.app',
                                agentId       : 'neo-gemini-julia',
                                family        : 'antigravity',
                                hookNodePath  : '/bin/node',
                                hookModulePath: '/brain/hook.mjs'
                            }
                        }
                    }
                }
            }
        };
    }

    test('skips 300 ordinary pending records behind an outstanding urgent native wake on the second pass, then dispatches all 300 after the urgent wake settles', async () => {
        const {manifest, optIn} = buildNativeManifest(),
              publicRoute       = {
                  agentIdentity,
                  harnessTargetMetadata: manifest.routes[subscriptionId].harnessTargetMetadata,
                  adapterConfig        : manifest.routes[subscriptionId].adapterConfig
              },
              logLines             = [],
              dispatchPrimaryCalls = [],
              transitionedKeys     = [],
              originalTransition   = state.transition.bind(state);

        state.transition = async (recordKey, ...rest) => {
            transitionedKeys.push(recordKey);
            return originalTransition(recordKey, ...rest);
        };

        const receiver = createWakeReceiver({
            manifest,
            state,
            manifestPath   : path.join(stateDir, 'routes.json'),
            contextProbe   : async () => null,
            dispatchPrimary: async (record, options) => {
                dispatchPrimaryCalls.push(record.recordKey);
                return stagePrimaryWake(record, options);
            },
            logger: {
                log  : line => logLines.push(line),
                warn : line => logLines.push(line),
                error: line => logLines.push(line)
            }
        });
        server = receiver.server;

        const baseMs       = Date.parse('2026-11-18T12:00:00.000Z'),
              urgentAccept = await state.accept({
                  subscriptionId,
                  eventId       : 'wake-digest:urgent-0',
                  sourceEventIds: ['MESSAGE:urgent-0'],
                  acceptedAt    : new Date(baseMs).toISOString(),
                  metadata      : {urgent: true, priority: 'high'},
                  route         : publicRoute,
                  envelope      : {
                      schemaVersion: '1.0',
                      eventType    : 'wake/digest',
                      eventId      : 'wake-digest:urgent-0',
                      subscriptionId,
                      agentIdentity,
                      payload      : {
                          totalEvents   : 1,
                          urgent        : true,
                          sourceEventIds: ['MESSAGE:urgent-0'],
                          breakdown     : {sent_to_me: {count: 1, highestPriority: 'high', latest: {messageId: 'MESSAGE:urgent-0', priority: 'high'}}}
                      }
                  }
              }),
              urgentKey      = urgentAccept.record.recordKey,
              ordinaryKeys   = new Set();

        for (let index = 1; index <= 300; index++) {
            const eventId  = `wake-digest:ordinary-${index}`,
                  msgId    = `MESSAGE:ordinary-${index}`,
                  accepted = await state.accept({
                      subscriptionId,
                      eventId,
                      sourceEventIds: [msgId],
                      acceptedAt    : new Date(baseMs + index * 10).toISOString(),
                      metadata      : {urgent: false, priority: 'normal'},
                      route         : publicRoute,
                      envelope      : {
                          schemaVersion: '1.0',
                          eventType    : 'wake/digest',
                          eventId,
                          subscriptionId,
                          agentIdentity,
                          payload      : {
                              totalEvents   : 1,
                              sourceEventIds: [msgId],
                              breakdown     : {sent_to_me: {count: 1, highestPriority: 'normal', latest: {messageId: msgId, priority: 'normal'}}}
                          }
                      }
                  });
            ordinaryKeys.add(accepted.record.recordKey);
        }

        // Pass 1: stages the urgent wake and stamps initial spool contention on the 300 ordinary records.
        await receiver.drain();

        const beforePass2 = new Map();
        for (const key of ordinaryKeys) {
            const stat   = await fs.stat(state.getRecordPath(key)),
                  record = await state.read(key);
            expect(record.deferReason).toBe('urgent native wake outstanding');
            beforePass2.set(key, {ino: stat.ino, mtimeMs: stat.mtimeMs, updatedAt: record.updatedAt});
        }

        transitionedKeys.length     = 0;
        dispatchPrimaryCalls.length = 0;
        logLines.length             = 0;

        // Pass 2: nothing changed — none of the 300 ordinary records is rewritten or logged.
        await receiver.drain();

        expect(transitionedKeys.filter(key => ordinaryKeys.has(key))).toEqual([]);
        expect(dispatchPrimaryCalls.filter(key => ordinaryKeys.has(key))).toEqual([]);
        expect(logLines).toEqual([]);

        for (const [key, baseline] of beforePass2.entries()) {
            const stat   = await fs.stat(state.getRecordPath(key)),
                  record = await state.read(key);
            expect({ino: stat.ino, mtimeMs: stat.mtimeMs, updatedAt: record.updatedAt}).toEqual(baseline);
        }

        // Settle the urgent wake via its spool result, then run the next pass: all 300 dispatch again.
        const urgentPointer = urgentPrimaryWakeSpoolPath(stateDir, agentIdentity);
        await fs.writeFile(urgentPointer + '.result', JSON.stringify({
            recordKey: urgentKey,
            subscriptionId,
            recipient: {
                seat      : agentIdentity,
                generation: '69018:2026-11-20T19:26:00.000Z',
                recordKey : urgentKey,
                threadId  : '11111111-1111-4111-8111-111111111111',
                nonce     : '22222222-2222-4222-8222-222222222222'
            }
        }), {mode: 0o600});

        dispatchPrimaryCalls.length = 0;
        await receiver.drain();

        expect((await state.read(urgentKey)).state).toBe('delivered');
        const redispatchedOrdinary = dispatchPrimaryCalls.filter(key => ordinaryKeys.has(key));
        expect(redispatchedOrdinary).toHaveLength(300);
        expect(new Set(redispatchedOrdinary).size).toBe(300);
    });

    test('draining one record with an unprobeable context gate three times logs the warning once', async () => {
        const {manifest, optIn} = buildNativeManifest(),
              publicRoute       = {
                  agentIdentity,
                  harnessTargetMetadata: manifest.routes[subscriptionId].harnessTargetMetadata,
                  adapterConfig        : manifest.routes[subscriptionId].adapterConfig
              },
              warnLines         = [];
        let probeCount = 0;

        const receiver = createWakeReceiver({
            manifest,
            state,
            manifestPath   : path.join(stateDir, 'routes.json'),
            contextProbe   : async () => { probeCount++; return null; },
            dispatchPrimary: async () => ({status: 'pending', reason: 'native-recipient:awaiting-readiness'}),
            logger         : {log() {}, error() {}, warn: line => warnLines.push(line)}
        });
        server = receiver.server;

        await state.accept({
            subscriptionId,
            eventId       : 'wake-digest:unprobeable-1',
            sourceEventIds: ['MESSAGE:unprobeable-1'],
            route         : publicRoute,
            envelope      : {
                schemaVersion: '1.0',
                eventType    : 'wake/digest',
                eventId      : 'wake-digest:unprobeable-1',
                subscriptionId,
                agentIdentity,
                payload      : {totalEvents: 1, sourceEventIds: ['MESSAGE:unprobeable-1']}
            }
        });

        await receiver.drain();
        await receiver.drain();
        await receiver.drain();

        expect(probeCount).toBe(3);
        expect(warnLines.filter(line => line.includes('context gate could not probe'))).toHaveLength(1);
    });

    test('coalesces a burst of concurrent drain triggers while a pass is running into one trailing pass', async () => {
        const {manifest, optIn} = buildNativeManifest(),
              originalList      = state.list.bind(state);
        let listCalls = 0,
              releaseFirstPass,
              enteredFirstPass;
        const firstPassGate  = new Promise(resolve => { releaseFirstPass = resolve; }),
              firstPassReady = new Promise(resolve => { enteredFirstPass = resolve; });

        state.list = async filter => {
            listCalls++;
            if (listCalls === 1) {
                enteredFirstPass();
                await firstPassGate;
            }
            return originalList(filter);
        };

        const receiver = createWakeReceiver({
            manifest,
            state,
            manifestPath: path.join(stateDir, 'routes.json'),
            logger      : {log() {}, warn() {}, error() {}}
        });
        server = receiver.server;

        const pass1 = receiver.drain();
        await firstPassReady;

        const burst = Array.from({length: 8}, () => receiver.drain());
        releaseFirstPass();
        await Promise.all([pass1, ...burst]);

        expect(listCalls).toBe(2);
    });

    test('preserves acceptance order when a blocking spool slot settles and a fresh same-priority wake arrives before the next drain (ordinary and urgent)', async () => {
        for (const urgent of [false, true]) {
            const subDir    = await fs.mkdtemp(path.join(stateDir, urgent ? 'urgent-' : 'ordinary-')),
                  laneState = new WakeReceiverState({stateDir: subDir});
            await laneState.init();

            const instanceHome = path.join(subDir, 'agents', 'neo-gemini-julia', 'harness', 'antigravity'),
                  optIn        = {agentId: 'neo-gemini-julia', family: 'antigravity', stateDir: subDir},
                  routeDef     = {
                      signingKey,
                      agentIdentity,
                      admits               : 'wake/digest',
                      harnessTargetMetadata: {
                          adapter        : 'primary-session',
                          addressType    : 'userDataDir',
                          instanceAddress: instanceHome
                      },
                      adapterConfig: {
                          attemptTimeoutMs: 100,
                          primarySession  : {
                              instanceHome,
                              appBundle     : '/Applications/Antigravity.app',
                              agentId       : 'neo-gemini-julia',
                              family        : 'antigravity',
                              hookNodePath  : '/bin/node',
                              hookModulePath: '/brain/hook.mjs'
                          }
                      }
                  },
                  publicRoute = {
                      agentIdentity,
                      harnessTargetMetadata: routeDef.harnessTargetMetadata,
                      adapterConfig        : routeDef.adapterConfig
                  },
                  manifest = {schemaVersion: 1, routes: {[subscriptionId]: routeDef}},
                  receiver = createWakeReceiver({
                      manifest,
                      state       : laneState,
                      manifestPath: path.join(subDir, 'routes.json'),
                      logger      : {log() {}, warn() {}, error() {}}
                  });

            try {
                const baseMs    = Date.parse('2026-11-20T12:00:00.000Z'),
                      acceptOne = async (label, offsetMs) => {
                          const eventId = `wake-digest:${label}`,
                                msgId   = `MESSAGE:${label}`,
                                res     = await laneState.accept({
                                    subscriptionId,
                                    eventId,
                                    sourceEventIds: [msgId],
                                    acceptedAt    : new Date(baseMs + offsetMs).toISOString(),
                                    metadata      : {urgent, priority: urgent ? 'high' : 'normal'},
                                    route         : publicRoute,
                                    envelope      : {
                                        schemaVersion: '1.0',
                                        eventType    : 'wake/digest',
                                        eventId,
                                        subscriptionId,
                                        agentIdentity,
                                        payload      : {
                                            totalEvents   : 1,
                                            urgent,
                                            sourceEventIds: [msgId],
                                            breakdown     : {
                                                sent_to_me: {
                                                    count          : 1,
                                                    highestPriority: urgent ? 'high' : 'normal',
                                                    latest         : {messageId: msgId, priority: urgent ? 'high' : 'normal'}
                                                }
                                            }
                                        }
                                    }
                                });
                          return res.record.recordKey;
                      };

                const keyA = await acceptOne('A', 0),
                      keyB = await acceptOne('B', 100);

                // Pass 1: A claims the spool slot; older waiter B defers behind A.
                await receiver.drain();

                const pointerPath = urgent
                    ? urgentPrimaryWakeSpoolPath(subDir, agentIdentity)
                    : primaryWakeSpoolPath(subDir, agentIdentity);

                expect(JSON.parse(await fs.readFile(pointerPath, 'utf8')).recordKey).toBe(keyA);
                expect((await laneState.read(keyB)).deferReason).toBe(
                    urgent ? 'earlier urgent native wake outstanding' : 'earlier native wake outstanding'
                );

                // Settle A and accept fresh same-priority C before the next drain pass runs.
                await fs.writeFile(pointerPath + '.result', JSON.stringify({
                    recordKey: keyA,
                    subscriptionId,
                    recipient: {
                        seat      : agentIdentity,
                        generation: '69018:2026-11-20T19:26:00.000Z',
                        recordKey : keyA,
                        threadId  : '11111111-1111-4111-8111-111111111111',
                        nonce     : '22222222-2222-4222-8222-222222222222'
                    }
                }), {mode: 0o600});
                const keyC = await acceptOne('C', 200);

                // Pass 2: A settles, older B must claim the freed slot ahead of newer C.
                await receiver.drain();

                expect((await laneState.read(keyA)).state).toBe('delivered');
                expect(JSON.parse(await fs.readFile(pointerPath, 'utf8')).recordKey).toBe(keyB);
                expect((await laneState.read(keyB)).deferReason).toBe('awaiting the native recipient');
                expect((await laneState.read(keyC)).deferReason).toBe(
                    urgent ? 'earlier urgent native wake outstanding' : 'earlier native wake outstanding'
                );
                expect((await laneState.read(keyC)).blockedByWake).toBe(keyB);
            } finally {
                receiver.server.closeAllConnections?.();
                await new Promise(resolve => receiver.server.close(resolve));
            }
        }
    });

    test('tracks the staged Codex candidate pointer read on the drain watchdog path', async () => {
        const codexSeat    = '@neo-gpt-euclid',
              codexSub     = 'WAKE_SUB:codex-watchdog',
              instanceHome = path.join(stateDir, 'agents', 'neo-gpt-euclid', 'harness', 'codex-desktop'),
              optIn        = {agentId: 'neo-gpt-euclid', family: 'codex-desktop', stateDir},
              routeDef     = {
                  signingKey,
                  agentIdentity        : codexSeat,
                  admits               : 'wake/digest',
                  harnessTargetMetadata: {
                      adapter        : 'primary-session',
                      addressType    : 'codexHome',
                      instanceAddress: instanceHome
                  },
                  adapterConfig: {
                      attemptTimeoutMs: 100,
                      contextGate     : {maxContextTokens: 250_000, warnContextTokens: 200_000},
                      primarySession  : {
                          instanceHome,
                          appBundle: '/Applications/Codex.app',
                          agentId  : 'neo-gpt-euclid',
                          family   : 'codex-desktop'
                      }
                  }
              },
              publicRoute = {
                  agentIdentity        : codexSeat,
                  harnessTargetMetadata: routeDef.harnessTargetMetadata,
                  adapterConfig        : routeDef.adapterConfig
              },
              manifest = {schemaVersion: 1, routes: {[codexSub]: routeDef}},
              stuck    = [];

        let holdPointerRead = false,
            releasePointerRead,
            enteredHeldRead;
        const heldPointerGate  = new Promise(resolve => { releasePointerRead = resolve; }),
              heldPointerReady = new Promise(resolve => { enteredHeldRead = resolve; });

        const receiver = createWakeReceiver({
            manifest,
            state,
            manifestPath    : path.join(stateDir, 'routes.json'),
            contextProbe    : async () => ({totalTokens: 50_000}),
            readSpoolPointer: async filePath => {
                if (holdPointerRead) {
                    enteredHeldRead();
                    await heldPointerGate;
                }
                return JSON.parse(await fs.readFile(filePath, 'utf8'));
            },
            stepBoundsMs      : {accept: 500, drain: 80, dispatchHeadroom: 500},
            watchdogIntervalMs: 15,
            onStuck           : entry => stuck.push(entry),
            logger            : {log() {}, warn() {}, error() {}}
        });
        server = receiver.server;

        const baseMs = Date.parse('2026-11-20T12:10:00.000Z');
        for (const [index, label] of ['A', 'B'].entries()) {
            const eventId = `wake-digest:codex-${label}`,
                  msgId   = `MESSAGE:codex-${label}`;
            await state.accept({
                subscriptionId: codexSub,
                eventId,
                sourceEventIds: [msgId],
                acceptedAt    : new Date(baseMs + index * 50).toISOString(),
                metadata      : {urgent: false, priority: 'normal'},
                route         : publicRoute,
                envelope      : {
                    schemaVersion : '1.0',
                    eventType     : 'wake/digest',
                    eventId,
                    subscriptionId: codexSub,
                    agentIdentity : codexSeat,
                    payload       : {totalEvents: 1, sourceEventIds: [msgId]}
                }
            });
        }

        // Pass 1: A stages as anchor and B becomes a staged batch candidate with deferReason 'earlier native wake outstanding'.
        await receiver.drain();

        // Pass 2 + queued Pass 3: hold only the candidate-pointer read past the 80 ms drain bound.
        holdPointerRead = true;
        const activePass = receiver.drain(),
              queuedPass = receiver.drain();

        await heldPointerReady;
        await expect.poll(() => stuck.map(entry => entry.step), {timeout: 1000}).toEqual(['drain']);

        holdPointerRead = false;
        releasePointerRead();
        await Promise.all([activePass, queuedPass]);
    });

    test('POST /wake/settle enforces exact-byte HMAC and route contracts, settles complete message/task digests, and protects pulses/permissions/active primary-session grants', async () => {
        const settleSub    = 'WAKE_SUB:settle-test',
              rotateSub    = 'WAKE_SUB:rotate-test',
              seat         = '@neo-gemini-maryam',
              instanceHome = path.join(stateDir, 'agents', 'neo-gemini-maryam', 'harness', 'antigravity'),
              optIn        = {agentId: 'neo-gemini-maryam', family: 'antigravity', stateDir},
              routeDef     = {
                  signingKey,
                  agentIdentity        : seat,
                  admits               : 'wake/digest',
                  harnessTargetMetadata: {
                      adapter        : 'primary-session',
                      addressType    : 'userDataDir',
                      instanceAddress: path.join(instanceHome, 'antigravity')
                  },
                  adapterConfig: {
                      attemptTimeoutMs: 100,
                      contextGate     : {warnContextTokens: 300_000, maxContextTokens: 450_000},
                      primarySession  : {
                          instanceHome,
                          appBundle  : '/Applications/Antigravity.app',
                          agentId    : 'neo-gemini-maryam',
                          family     : 'antigravity',
                          projectRoot: path.join(stateDir, 'workspace')
                      }
                  }
              },
              manifest = {
                  schemaVersion: 1,
                  routes       : {
                      [settleSub]: routeDef,
                      [rotateSub]: {
                          signingKey,
                          agentIdentity        : seat,
                          admits               : 'session/rotate',
                          harnessTargetMetadata: {adapter: 'osascript', appName: 'Antigravity', addressType: 'userDataDir', instanceAddress: instanceHome},
                          adapterConfig        : {attemptTimeoutMs: 100}
                      }
                  }
              },
              receiver = createWakeReceiver({
                  manifest,
                  state,
                  manifestPath: path.join(stateDir, 'routes.json'),
                  contextProbe: async () => ({totalTokens: 50_000}),
                  logger      : {log() {}, warn() {}, error() {}}
              });

        server = receiver.server;
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const baseUrl = `http://127.0.0.1:${server.address().port}`;

        const publicRoute = {
            agentIdentity        : routeDef.agentIdentity,
            harnessTargetMetadata: routeDef.harnessTargetMetadata,
            adapterConfig        : routeDef.adapterConfig
        };
        const acceptDigest = async (suffix, sourceEventIds, breakdown = {sent_to_me: {count: sourceEventIds.length}}) => {
            const eventId = `wake-digest:${suffix}`;
            return (await state.accept({
                subscriptionId: settleSub,
                eventId,
                sourceEventIds,
                acceptedAt    : new Date(Date.parse('2026-11-22T03:00:00.000Z') + suffix * 100).toISOString(),
                metadata      : {urgent: false, priority: 'normal'},
                route         : publicRoute,
                envelope      : {
                    schemaVersion : '1.0',
                    eventType     : 'wake/digest',
                    eventId,
                    subscriptionId: settleSub,
                    agentIdentity : seat,
                    payload       : {totalEvents: sourceEventIds.length, sourceEventIds, breakdown}
                }
            })).record;
        };

        const recPartial    = await acceptDigest(1, ['MESSAGE:a', 'MESSAGE:b']);
        const recTask       = await acceptDigest(2, ['TASK:t-1']);
        const recPulseId    = await acceptDigest(3, ['HEARTBEAT_PULSE:@neo-gemini-maryam:1'], {heartbeat_pulse: {count: 1}});
        const recBarePulse  = await acceptDigest(4, ['MESSAGE:a'], {sent_to_me: {count: 1}, heartbeat_pulse: {count: 1}});
        const recPerm       = await acceptDigest(5, ['PERMISSION:1'], {permission_granted: {count: 1}});
        const recInflight   = await acceptDigest(6, ['MESSAGE:inflight-anchor']);
        const recMember     = await acceptDigest(7, ['MESSAGE:inflight-member']);
        const recUrgent     = await acceptDigest(8, ['MESSAGE:urgent-inflight']);
        const recStagedIdle = await acceptDigest(9, ['MESSAGE:staged-uncommitted']);

        // Stage recStagedIdle as normalPointer while inflight holds recInflight + recMember and urgentInflight holds recUrgent.
        const normalPointer = primaryWakeSpoolPath(stateDir, seat);
        await fs.mkdir(path.dirname(normalPointer), {recursive: true, mode: 0o700});
        await fs.writeFile(normalPointer, JSON.stringify({recordKey: recStagedIdle.recordKey}), {mode: 0o600});
        await fs.writeFile(
            path.join(stateDir, 'primary-sessions', 'neo-gemini-maryam.json'),
            JSON.stringify({
                version : 1,
                binding : {seat, generation: '100:boot', family: 'antigravity', threadId: '11111111-1111-4111-8111-111111111111'},
                inflight: {
                    status   : 'unknown',
                    recordKey: recInflight.recordKey,
                    nonce    : '22222222-2222-4222-8222-222222222222',
                    members  : [
                        {recordKey: recInflight.recordKey, sourceEventIds: ['MESSAGE:inflight-anchor']},
                        {recordKey: recMember.recordKey, sourceEventIds: ['MESSAGE:inflight-member']}
                    ]
                },
                urgentInflight: {
                    status   : 'unknown',
                    recordKey: recUrgent.recordKey,
                    nonce    : '33333333-3333-4333-8333-333333333333'
                }
            }),
            {mode: 0o600}
        );

        const postSettle = async ({sub = settleSub, identity = seat, eventType = 'wake/settle', settledSourceEventIds = [], sig} = {}) => {
            const envelope = {
                schemaVersion : '1.0',
                eventType,
                eventId       : `wake-settle:${crypto.randomUUID()}`,
                subscriptionId: sub,
                agentIdentity : identity,
                payload       : {settledSourceEventIds}
            };
            const body = JSON.stringify(envelope);
            const hmac = sig ?? crypto.createHmac('sha256', signingKey).update(body).digest('hex');

            return fetch(`${baseUrl}/wake/settle`, {
                method : 'POST',
                headers: {
                    'content-type'              : 'application/json',
                    'x-neo-wake-event-id'       : envelope.eventId,
                    'x-neo-wake-subscription-id': sub,
                    'x-neo-wake-schema-version' : '1.0',
                    'x-neo-wake-signature'      : hmac
                },
                body
            });
        };

        // Auth & route guards
        expect((await postSettle({sig: '0'.repeat(64), settledSourceEventIds: ['MESSAGE:a']})).status).toBe(401);
        expect((await postSettle({sub: 'WAKE_SUB:missing', settledSourceEventIds: ['MESSAGE:a']})).status).toBe(404);
        expect((await postSettle({sub: rotateSub, settledSourceEventIds: ['MESSAGE:a']})).status).toBe(409);
        expect((await postSettle({eventType: 'wake/digest', settledSourceEventIds: ['MESSAGE:a']})).status).toBe(409);

        // Partial settlement + inflight/pulse/permission protection
        const firstRes = await postSettle({
            settledSourceEventIds: [
                'MESSAGE:a',
                'TASK:t-1',
                'HEARTBEAT_PULSE:@neo-gemini-maryam:1',
                'PERMISSION:1',
                'MESSAGE:inflight-anchor',
                'MESSAGE:inflight-member',
                'MESSAGE:urgent-inflight',
                'MESSAGE:staged-uncommitted'
            ]
        });
        expect(firstRes.status).toBe(200);
        expect(await firstRes.json()).toEqual({status: 'settled', skippedCount: 2});
        await receiver.drain();

        expect((await state.read(recTask.recordKey)).state).toBe('skipped');
        expect((await state.read(recTask.recordKey)).outcomeReason).toBe('source-events-already-handled');
        expect((await state.read(recStagedIdle.recordKey)).state).toBe('skipped');
        expect((await state.read(recPartial.recordKey)).state).toBe('pending');
        expect((await state.read(recPulseId.recordKey)).state).toBe('pending');
        expect((await state.read(recBarePulse.recordKey)).state).toBe('pending');
        expect((await state.read(recPerm.recordKey)).state).toBe('pending');
        expect((await state.read(recInflight.recordKey)).state).toBe('pending');
        expect((await state.read(recMember.recordKey)).state).toBe('pending');
        expect((await state.read(recUrgent.recordKey)).state).toBe('pending');
        // Settling recStagedIdle released normalPointer so drain reclaimed it for active recInflight
        expect(JSON.parse(await fs.readFile(normalPointer, 'utf8')).recordKey).toBe(recInflight.recordKey);

        // Completing the second message of recPartial transitions it to skipped
        const secondRes = await postSettle({settledSourceEventIds: ['MESSAGE:a', 'MESSAGE:b']});
        expect(await secondRes.json()).toEqual({status: 'settled', skippedCount: 1});
        await receiver.drain();
        expect((await state.read(recPartial.recordKey)).state).toBe('skipped');

        // Once active inflight slots clear, previously-protected records settle and release both normal & urgent pointers to recPulseId
        await fs.writeFile(
            path.join(stateDir, 'primary-sessions', 'neo-gemini-maryam.json'),
            JSON.stringify({
                version       : 2,
                binding       : {seat, generation: '100:boot', family: 'antigravity', threadId: '11111111-1111-4111-8111-111111111111'},
                inflight      : null,
                urgentInflight: null
            }),
            {mode: 0o600}
        );
        const thirdRes = await postSettle({
            settledSourceEventIds: ['MESSAGE:inflight-anchor', 'MESSAGE:inflight-member', 'MESSAGE:urgent-inflight']
        });
        expect(await thirdRes.json()).toEqual({status: 'settled', skippedCount: 3});
        await receiver.drain();
        expect((await state.read(recInflight.recordKey)).state).toBe('skipped');
        expect((await state.read(recMember.recordKey)).state).toBe('skipped');
        expect((await state.read(recUrgent.recordKey)).state).toBe('skipped');
        // Both settled normalPointer (recInflight) and settled urgentPointer (recUrgent) read inactive, staging recPulseId
        expect(JSON.parse(await fs.readFile(normalPointer, 'utf8')).recordKey).toBe(recPulseId.recordKey);
    });

    test('receiver surfaces native-recipient:sidecar-unresponsive past 60s, logs once, resets hostStagedAt after urgent preemption, and clears on response (#2467)', async () => {
        const seat         = '@neo-gemini-julia',
              sub          = 'WAKE_SUB:agy-unresponsive',
              instanceHome = path.join(stateDir, 'agents', 'neo-gemini-julia', 'harness', 'antigravity'),
              routeDef     = {
                  signingKey,
                  agentIdentity        : seat,
                  admits               : 'wake/digest',
                  harnessTargetMetadata: {adapter: 'primary-session', addressType: 'userDataDir', instanceAddress: instanceHome},
                  adapterConfig        : {
                      attemptTimeoutMs: 100,
                      primarySession  : {instanceHome, appBundle: '/Applications/Antigravity.app', agentId: 'neo-gemini-julia', family: 'antigravity'}
                  }
              },
              publicRoute = {
                  agentIdentity        : seat,
                  harnessTargetMetadata: routeDef.harnessTargetMetadata,
                  adapterConfig        : routeDef.adapterConfig
              },
              warnings    = [];

        let   nowMs  = Date.parse('2026-12-21T02:00:00.000Z');
        const subDir = path.join(stateDir, 'unresponsive-check'),
              laneState = new WakeReceiverState({stateDir: subDir});
        await laneState.init();

        const receiver = createWakeReceiver({
            manifest    : {schemaVersion: 1, routes: {[sub]: routeDef}},
            state       : laneState,
            manifestPath: path.join(subDir, 'routes.json'),
            clock       : () => nowMs,
            logger      : {log() {}, warn: msg => warnings.push(msg), error() {}}
        });

        try {
            const acceptOne = async (id, urgent = false) => (await laneState.accept({
                subscriptionId: sub,
                eventId       : id,
                sourceEventIds: [`MESSAGE:${id}`],
                acceptedAt    : new Date(nowMs).toISOString(),
                route         : publicRoute,
                metadata      : {urgent},
                envelope      : {
                    schemaVersion : '1.0',
                    eventType     : 'wake/digest',
                    eventId       : id,
                    agentIdentity : seat,
                    subscriptionId: sub,
                    payload       : {totalEvents: 1, sourceEventIds: [`MESSAGE:${id}`], urgent}
                }
            })).record.recordKey;

            const ordKey     = await acceptOne('ord-unresp', false),
                  normalPtr  = primaryWakeSpoolPath(subDir, seat),
                  urgentPtr  = urgentPrimaryWakeSpoolPath(subDir, seat),
                  initialIso = new Date(nowMs).toISOString();

            // Pass 1 (t0): staged normally, awaiting recipient.
            await receiver.drain();
            expect((await laneState.read(ordKey)).deferReason).toBe('awaiting the native recipient');
            expect((await laneState.read(ordKey)).hostStagedAt).toBe(initialIso);
            expect(warnings).toHaveLength(0);

            // Pass 2 (t0 + 59s): still below threshold.
            nowMs += SIDECAR_UNRESPONSIVE_MS - 1_000;
            await receiver.drain();
            expect((await laneState.read(ordKey)).deferReason).toBe('awaiting the native recipient');
            expect(warnings).toHaveLength(0);

            // Pass 3 (t0 + 60s): transitions to sidecar-unresponsive, projects cleanly, logs once.
            nowMs += 1_000;
            await receiver.drain();
            const unrespRec = await laneState.read(ordKey);
            expect(unrespRec.deferReason).toBe(SIDECAR_UNRESPONSIVE_REASON);
            expect(projectWakeRecordStage(unrespRec, {now: nowMs})).toMatchObject({
                stage  : 'waiting-for-chat-boundary',
                settled: false,
                reason : SIDECAR_UNRESPONSIVE_REASON
            });
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain(sub);

            // Pass 4 (t0 + 70s): stays sidecar-unresponsive without repeating the transition warning.
            nowMs += 10_000;
            await receiver.drain();
            expect((await laneState.read(ordKey)).deferReason).toBe(SIDECAR_UNRESPONSIVE_REASON);
            expect(warnings).toHaveLength(1);

            // Pass 5 (t0 + 75s): urgent wake preempts unsent ordinary wake -> ordinary moves to waiting-for-spool.
            nowMs += 5_000;
            const urgKey = await acceptOne('urg-preempt', true);
            await receiver.drain();
            expect((await laneState.read(ordKey)).waitStage).toBe('waiting-for-spool');
            expect((await laneState.read(ordKey)).deferReason).toBe('urgent native wake outstanding');

            // Pass 6 (t0 + 160s): urgent wake delivers; ordinary re-claims normalPtr with fresh hostStagedAt (zero false positive).
            nowMs += 85_000;
            await fs.writeFile(urgentPtr + '.result', JSON.stringify({
                recordKey     : urgKey,
                subscriptionId: sub,
                recipient     : {
                    seat,
                    generation: '87827:birth',
                    recordKey : urgKey,
                    threadId  : '11111111-1111-4111-8111-111111111111',
                    nonce     : '22222222-2222-4222-8222-222222222222'
                }
            }), {mode: 0o600});
            const restagedIso = new Date(nowMs).toISOString();
            await receiver.drain();
            expect((await laneState.read(urgKey)).state).toBe('delivered');
            expect((await laneState.read(ordKey)).deferReason).toBe('awaiting the native recipient');
            expect((await laneState.read(ordKey)).hostStagedAt).toBe(restagedIso);

            // Pass 7 (t0 + 170s, 10s after restaging): still awaiting (not false-positive unresponsive).
            nowMs += 10_000;
            await receiver.drain();
            expect((await laneState.read(ordKey)).deferReason).toBe('awaiting the native recipient');

            // Pass 8 (t0 + 225s, 65s after restaging): unresponsive again, then immediately clears once .status arrives.
            nowMs += 55_000;
            await receiver.drain();
            expect((await laneState.read(ordKey)).deferReason).toBe(SIDECAR_UNRESPONSIVE_REASON);
            expect(warnings).toHaveLength(2);

            await fs.writeFile(normalPtr + '.status', JSON.stringify({
                recordKey     : ordKey,
                subscriptionId: sub,
                reason        : 'native-recipient:active-turn-adapter-unavailable'
            }), {mode: 0o600});
            await receiver.drain();
            expect((await laneState.read(ordKey)).deferReason).toBe('native-recipient:active-turn-adapter-unavailable');
        } finally {
            receiver.server.closeAllConnections?.();
            await new Promise(resolve => receiver.server.close(resolve));
        }
    });

    test('fresh pointer write resets hostStagedAt even when displaced ordinary wake never persisted waiting-for-spool (#2467)', async () => {
        const seat         = '@neo-gemini-julia',
              sub          = 'WAKE_SUB:agy-reclaim-no-spool-label',
              instanceHome = path.join(stateDir, 'agents', 'neo-gemini-julia', 'harness', 'antigravity'),
              routeDef     = {
                  signingKey,
                  agentIdentity        : seat,
                  admits               : 'wake/digest',
                  harnessTargetMetadata: {adapter: 'primary-session', addressType: 'userDataDir', instanceAddress: instanceHome},
                  adapterConfig        : {
                      attemptTimeoutMs: 100,
                      contextGate     : {maxContextTokens: 100, warnContextTokens: 90},
                      primarySession  : {instanceHome, appBundle: '/Applications/Antigravity.app', agentId: 'neo-gemini-julia', family: 'antigravity'}
                  }
              },
              publicRoute  = {
                  agentIdentity        : seat,
                  harnessTargetMetadata: routeDef.harnessTargetMetadata,
                  adapterConfig        : routeDef.adapterConfig
              },
              warnings     = [];

        let   nowMs             = Date.parse('2026-12-21T02:00:00.000Z'),
              deferOrdinaryGate = false;
        const subDir    = path.join(stateDir, 'reclaim-fresh-pointer'),
              laneState = new WakeReceiverState({stateDir: subDir});
        await laneState.init();

        const receiver = createWakeReceiver({
            manifest    : {schemaVersion: 1, routes: {[sub]: routeDef}},
            state       : laneState,
            manifestPath: path.join(subDir, 'routes.json'),
            contextProbe: async rec => deferOrdinaryGate && rec.eventId === 'ord-0s' ? {contextTokens: 200} : {contextTokens: 10},
            clock       : () => nowMs,
            logger      : {log() {}, warn: msg => warnings.push(msg), error() {}}
        });

        try {
            const acceptOne = async (id, urgent = false) => (await laneState.accept({
                subscriptionId: sub,
                eventId       : id,
                sourceEventIds: [`MESSAGE:${id}`],
                acceptedAt    : new Date(nowMs).toISOString(),
                route         : publicRoute,
                metadata      : {urgent},
                envelope      : {
                    schemaVersion : '1.0',
                    eventType     : 'wake/digest',
                    eventId       : id,
                    agentIdentity : seat,
                    subscriptionId: sub,
                    payload       : {totalEvents: 1, sourceEventIds: [`MESSAGE:${id}`], urgent}
                }
            })).record.recordKey;

            const ordKey    = await acceptOne('ord-0s', false),
                  urgentPtr = urgentPrimaryWakeSpoolPath(subDir, seat);

            // 0s: stage ordinary wake.
            await receiver.drain();
            expect((await laneState.read(ordKey)).waitStage).toBe('waiting-for-chat-boundary');
            expect((await laneState.read(ordKey)).hostStagedAt).toBe(new Date(nowMs).toISOString());

            // 10s: stage urgent wake (preempts normal pointer) while ordinary record transiently defers at context gate.
            nowMs += 10_000;
            const urgKey = await acceptOne('urg-10s', true);
            deferOrdinaryGate = true;
            await receiver.drain();
            deferOrdinaryGate = false;
            expect((await laneState.read(ordKey)).deferReason).toBe('context-gate:200>100');
            expect((await laneState.read(ordKey)).waitStage).not.toBe('waiting-for-spool');
            warnings.length = 0;

            // 85s: feed urgent result and reclaim normal pointer via fresh write.
            nowMs += 75_000;
            const reclaimIso = new Date(nowMs).toISOString();
            await fs.writeFile(urgentPtr + '.result', JSON.stringify({
                recordKey     : urgKey,
                subscriptionId: sub,
                recipient     : {
                    seat,
                    generation: '87827:birth',
                    recordKey : urgKey,
                    threadId  : '11111111-1111-4111-8111-111111111111',
                    nonce     : '22222222-2222-4222-8222-222222222222'
                }
            }), {mode: 0o600});
            await receiver.drain();
            expect((await laneState.read(urgKey)).state).toBe('delivered');
            expect((await laneState.read(ordKey)).deferReason).toBe('awaiting the native recipient');
            expect((await laneState.read(ordKey)).hostStagedAt).toBe(reclaimIso);
            expect(warnings).toHaveLength(0);

            // 85.001s and 144.999s: must NOT falsely warn or project sidecar-unresponsive.
            nowMs += 1;
            await receiver.drain();
            expect((await laneState.read(ordKey)).deferReason).toBe('awaiting the native recipient');
            expect(projectWakeRecordStage(await laneState.read(ordKey), {now: nowMs}).reason).toBe('awaiting the native recipient');
            expect(warnings).toHaveLength(0);

            nowMs += SIDECAR_UNRESPONSIVE_MS - 2;
            await receiver.drain();
            expect((await laneState.read(ordKey)).deferReason).toBe('awaiting the native recipient');
            expect(warnings).toHaveLength(0);

            // 145.000s (exactly 60s after 85s reclaim): first warning and unresponsive projection.
            nowMs += 1;
            await receiver.drain();
            const unresp = await laneState.read(ordKey);
            expect(unresp.deferReason).toBe(SIDECAR_UNRESPONSIVE_REASON);
            expect(projectWakeRecordStage(unresp, {now: nowMs}).reason).toBe(SIDECAR_UNRESPONSIVE_REASON);
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain(reclaimIso);
        } finally {
            receiver.server.closeAllConnections?.();
            await new Promise(resolve => receiver.server.close(resolve));
        }
    });
});
