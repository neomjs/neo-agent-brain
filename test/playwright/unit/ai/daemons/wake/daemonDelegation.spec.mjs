import {test, expect}       from '@playwright/test';
import fs                   from 'node:fs/promises';
import path                 from 'node:path';
import {fileURLToPath}      from 'node:url';
import {readProcessCommand} from '../../../../../../ai/daemons/wake/instanceResolver.mjs';
import {dispatchLocalWake, formatLocalWakeDigest} from '../../../../../../ai/daemons/wake/localWakeAdapters.mjs';

const REPO_ROOT       = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const DAEMON_PATH     = path.join(REPO_ROOT, 'ai/daemons/wake/daemon.mjs');
const REMOVED_SYMBOLS = [
    'spawnAsync', 'readProcessStartTime', 'deliverViaCodexAppServer', 'deliverViaOpencodeServer',
    'postOpenCodeDigest', 'deliverViaKimiServer', 'deliverViaKimiPullBridge',
    'deliverViaOsascriptWithRetry', 'deliverViaWebhookUrl', 'isConnectionRefused'
];

test.describe('ai/daemons/wake/daemon delegation boundary', () => {
    test('daemon.mjs delegates transport delivery and retains no child_process, fetch, or osascript argv code', async () => {
        const source = await fs.readFile(DAEMON_PATH, 'utf8');

        expect(source).toMatch(/import\s*\{[^}]*\bdispatchLocalWake\b[^}]*\}\s*from\s*['"]\.\/localWakeAdapters\.mjs['"]/);
        expect(source).not.toMatch(/['"](?:node:)?child_process['"]/);
        expect(source).not.toMatch(/\b(?:spawn|execFile|execSync|spawnSync)\s*\(/);
        expect(source).not.toMatch(/\bfetch\s*\(/);
        expect(source).not.toContain('tell application');
        expect(source).not.toMatch(/['"]-e['"]\s*,/);

        for (const symbol of REMOVED_SYMBOLS) {
            expect(source, `daemon.mjs must not retain ${symbol}`).not.toContain(symbol);
        }
    });

    test('dispatchLocalWake preserves pre-built digest and wakeSubmitNonce across codex-app-server and loopback webhooks', async () => {
        const digest  = '[WAKE][priority:high] 1 events for @neo-test:\n\n<!-- NEO_WAKE_SUBMIT_NONCE:11111111-2222-4333-8444-555555555555 -->';
        const spawned = [];
        const fetched = [];

        const codexOutcome = await dispatchLocalWake({
            recordKey: 'a'.repeat(64), subscriptionId: 'WAKE_SUB:codex', digest,
            route    : {
                agentIdentity        : '@neo-test',
                harnessTargetMetadata: {adapter: 'codex-app-server', appName: 'Codex'},
                adapterConfig        : {attemptTimeoutMs: 500, codexBinary: 'codex'}
            }
        }, {spawnAsync: async (cmd, args) => { spawned.push({cmd, args}); }});

        expect(codexOutcome).toBe('delivered');
        expect(spawned).toEqual([{cmd: 'codex', args: ['debug', 'app-server', 'send-message-v2', digest]}]);

        const ipv4Outcome = await dispatchLocalWake({
            recordKey: 'b'.repeat(64), subscriptionId: 'WAKE_SUB:webhook-v4', digest,
            route    : {
                agentIdentity        : '@neo-test',
                harnessTargetMetadata: {adapter: 'webhook', addressType: 'webhookUrl', instanceAddress: 'http://127.0.0.1:4321/wake'},
                adapterConfig        : {attemptTimeoutMs: 500}
            }
        }, {
            fetch: async (url, init) => {
                fetched.push({url: String(url), body: JSON.parse(init.body)});
                return {ok: true, status: 200};
            }
        });

        expect(ipv4Outcome).toBe('delivered');

        const ipv6Outcome = await dispatchLocalWake({
            recordKey: 'c'.repeat(64), subscriptionId: 'WAKE_SUB:webhook-v6', digest,
            route    : {
                agentIdentity        : '@neo-test',
                harnessTargetMetadata: {adapter: 'webhook', addressType: 'webhookUrl', instanceAddress: 'http://[::1]:4321/wake'},
                adapterConfig        : {attemptTimeoutMs: 500}
            }
        }, {
            fetch: async (url, init) => {
                fetched.push({url: String(url), body: JSON.parse(init.body)});
                return {ok: true, status: 200};
            }
        });

        expect(ipv6Outcome).toBe('delivered');
        expect(fetched).toEqual([
            {url: 'http://127.0.0.1:4321/wake', body: {subscriptionId: 'WAKE_SUB:webhook-v4', digest}},
            {url: 'http://[::1]:4321/wake', body: {subscriptionId: 'WAKE_SUB:webhook-v6', digest}}
        ]);

        let nonLoopbackFetchCalls = 0;
        const nonLoopbackOutcome  = await dispatchLocalWake({
            recordKey: 'd'.repeat(64), subscriptionId: 'WAKE_SUB:webhook-remote', digest,
            route    : {
                agentIdentity        : '@neo-test',
                harnessTargetMetadata: {adapter: 'webhook', addressType: 'webhookUrl', instanceAddress: 'https://example.com/wake'},
                adapterConfig        : {attemptTimeoutMs: 500}
            }
        }, {
            fetch: async () => {
                nonLoopbackFetchCalls++;
                return {ok: true, status: 200};
            }
        });

        expect(nonLoopbackOutcome).toEqual({
            outcome      : 'failed',
            outcomeReason: 'local webhook adapter requires loopback'
        });
        expect(nonLoopbackFetchCalls).toBe(0);
    });

    test('beforeDispatch revalidates inside the serialized deliveryPromise queue before transport effects run', async () => {
        let releaseFirst;
        let firstStarted;
        const firstGate        = new Promise(resolve => { releaseFirst = resolve; });
        const firstStartedGate = new Promise(resolve => { firstStarted = resolve; });
        const spawned          = [];
        const events           = [];
        let   presenceFresh    = true;

        const firstPromise = dispatchLocalWake({
            recordKey: 'e'.repeat(64), subscriptionId: 'WAKE_SUB:first', digest: 'wake-1',
            route    : {
                agentIdentity        : '@neo-first',
                harnessTargetMetadata: {adapter: 'tmux', addressType: 'tmuxSession', instanceAddress: 'seat-one'},
                adapterConfig        : {attemptTimeoutMs: 2000}
            }
        }, {
            spawnAsync: async (cmd, args) => {
                events.push('first:spawn-start');
                firstStarted();
                await firstGate;
                spawned.push({cmd, args});
                events.push('first:spawn-end');
            }
        });

        await firstStartedGate;

        const secondPromise = dispatchLocalWake({
            recordKey: 'f'.repeat(64), subscriptionId: 'WAKE_SUB:second', digest: 'wake-2',
            route    : {
                agentIdentity        : '@neo-second',
                harnessTargetMetadata: {adapter: 'tmux', addressType: 'tmuxSession', instanceAddress: 'seat-two'},
                adapterConfig        : {attemptTimeoutMs: 2000}
            }
        }, {
            beforeDispatch: () => {
                events.push(`second:beforeDispatch:${presenceFresh}`);
                return presenceFresh ? {allow: true} : {allow: false, reason: 'target-presence-stale'};
            },
            spawnAsync: async (cmd, args) => {
                events.push('second:spawn');
                spawned.push({cmd, args});
            }
        });

        // Wait a microtask tick to confirm beforeDispatch did not run eagerly before the first attempt finishes.
        await Promise.resolve();
        expect(events).toEqual(['first:spawn-start']);

        // Flip presence stale while the first attempt still holds the serialized deliveryPromise slot.
        presenceFresh = false;
        releaseFirst();

        const [firstOutcome, secondOutcome] = await Promise.all([firstPromise, secondPromise]);

        expect(firstOutcome).toBe('delivered');
        expect(secondOutcome).toEqual({outcome: 'skipped', outcomeReason: 'target-presence-stale'});
        expect(spawned).toHaveLength(1);
        expect(spawned[0].args).toEqual(['send-keys', '-t', 'seat-one', 'wake-1', 'C-m']);
        expect(events).toEqual(['first:spawn-start', 'first:spawn-end', 'second:beforeDispatch:false']);
    });

    test('dispatchLocalWake falls back to formatLocalWakeDigest when record.digest is omitted', async () => {
        const envelope = {
            agentIdentity: '@neo-test',
            payload      : {totalEvents: 1, breakdown: {sent_to_me: {count: 1, latest: {from: '@neo-peer', priority: 'normal', subject: 'ping'}}}}
        };
        const spawned = [];
        const outcome = await dispatchLocalWake({
            recordKey: 'c'.repeat(64), subscriptionId: 'WAKE_SUB:fallback', envelope,
            route    : {
                agentIdentity        : '@neo-test',
                harnessTargetMetadata: {adapter: 'codex-app-server', appName: 'Codex'},
                adapterConfig        : {attemptTimeoutMs: 500, codexBinary: 'codex'}
            }
        }, {spawnAsync: async (cmd, args) => { spawned.push({cmd, args}); }});

        expect(outcome).toBe('delivered');
        expect(spawned[0].args.at(-1)).toBe(formatLocalWakeDigest(envelope));
    });

    test('readProcessCommand handles valid, invalid, and failing ps lookups', async () => {
        let called = 0;

        await expect(readProcessCommand(4242, {
            exec: async (cmd, args) => {
                called++;
                expect(cmd).toBe('ps');
                expect(args).toEqual(['-p', '4242', '-o', 'command=']);
                return {stdout: '  node ai/daemons/wake/daemon.mjs  \n'};
            }
        })).resolves.toBe('node ai/daemons/wake/daemon.mjs');
        expect(called).toBe(1);

        for (const badPid of [0, -5, '4242', 1.5]) {
            await expect(readProcessCommand(badPid, {exec: async () => { called++; return {stdout: 'ignored'}; }})).resolves.toBeNull();
        }
        expect(called).toBe(1);

        await expect(readProcessCommand(4242, {exec: async () => { throw new Error('ps failed'); }})).resolves.toBeNull();
    });
});
