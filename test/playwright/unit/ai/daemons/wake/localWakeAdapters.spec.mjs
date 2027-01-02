import {test, expect} from '@playwright/test';

import {
    buildOsascriptArgs,
    dispatchLocalWake,
    formatLocalWakeDigest,
    probeSessionContext
} from '../../../../../../ai/daemons/wake/localWakeAdapters.mjs';
import {formatPrimaryWakeBatch} from '../../../../../../ai/daemons/wake/primaryWakeBatch.mjs';
import {
    ROTATION_ATTEMPT_TIMED_OUT,
    ROTATION_SUPERSEDED,
    ROTATION_TIMEOUT_CONFIRMED_DELIVERED
} from '../../../../../../ai/daemons/wake/sessionRotation.mjs';
import {
    WAKE_DEFER_DIRECTIVE,
    WAKE_LANE_DIRECTIVE
} from '../../../../../../ai/daemons/wake/wakeLaneDirective.mjs';

test.describe.serial('ai/daemons/wake/localWakeAdapters', () => {
    const record = (adapter, overrides = {}) => ({
        recordKey     : 'a'.repeat(64),
        subscriptionId: 'WAKE_SUB:test',
        envelope      : {
            agentIdentity: '@neo-gpt',
            payload      : {
                totalEvents   : 2,
                sourceEventIds: ['MESSAGE:1', 'HEARTBEAT:1'],
                breakdown     : {
                    sent_to_me     : {count: 1, latest: {from: '@neo-opus-vega', priority: 'high', subject: 'review'}},
                    heartbeat_pulse: {count: 1, latest: {pulseId: 'HEARTBEAT:1'}}
                }
            }
        },
        route: {
            agentIdentity,
            harnessTargetMetadata: {adapter},
            adapterConfig        : {attemptTimeoutMs: 100}
        },
        ...overrides
    });
    const agentIdentity = '@neo-gpt';

    test('formats one human wake digest from the structured Shape-B envelope', () => {
        expect(formatLocalWakeDigest(record('test').envelope)).toContain(
            '[WAKE][priority:high] 2 events for @neo-gpt:'
        );
        expect(formatLocalWakeDigest(record('test').envelope)).toContain(
            '1 message events (latest: "review" from @neo-opus-vega)'
        );
    });

    test('the digest renders no session-context line regardless of probe state (AC-1)', () => {
        // The envelope field survives for any future instrument — only its render died.
        const probed = record('test');

        probed.envelope.payload.sessionContext = {contextTokens: 45_000, maxContextTokens: 250_000};

        expect(formatLocalWakeDigest(probed.envelope)).not.toContain('session-context');
        // Absent probe data → no field → nothing to render either
        expect(formatLocalWakeDigest(record('test').envelope)).not.toContain('session-context');
        // A malformed field is treated as absent, never rendered half-formed
        const malformed = record('test');

        malformed.envelope.payload.sessionContext = {contextTokens: 'big'};

        expect(formatLocalWakeDigest(malformed.envelope)).not.toContain('session-context');
    });

    test('preserves strongest message priority and the pure-heartbeat lifecycle directive', () => {
        const mixed = record('test').envelope;
        mixed.payload.breakdown.sent_to_me = {
            count          : 2,
            highestPriority: 'high',
            latest         : {
                from    : '@neo-opus-vega',
                priority: 'normal',
                subject : 'follow-up'
            }
        };

        const mixedDigest = formatLocalWakeDigest(mixed);
        expect(mixedDigest).toContain('[WAKE][priority:high]');
        expect(mixedDigest).toContain('latest priority: normal');

        const summary = {
            source    : 'idle-out-nudge',
            reason    : 'idle',
            nextAction: 'review the queue'
        };
        const pureHeartbeat = structuredClone(mixed);
        pureHeartbeat.payload.totalEvents = 1;
        pureHeartbeat.payload.breakdown = {
            heartbeat_pulse: {
                count : 1,
                latest: {
                    pulseId: `idle-out-nudge.${Buffer
                        .from(JSON.stringify(summary))
                        .toString('base64url')}`
                }
            }
        };

        const heartbeatDigest = formatLocalWakeDigest(pureHeartbeat);
        expect(heartbeatDigest).toContain('idle-out nudge — idle; next: review the queue');
        expect(heartbeatDigest).toContain('Directive — lifecycle-first:');

        // without its own next action the nudge falls back to the plan's next step
        pureHeartbeat.payload.breakdown.heartbeat_pulse.latest.pulseId =
            `idle-out-nudge.${Buffer.from(JSON.stringify({source: 'idle-out-nudge', reason: 'idle'})).toString('base64url')}`;
        expect(formatLocalWakeDigest(pureHeartbeat)).toContain('idle-out nudge — idle; next: take the plan\'s next step');

        // the seat's own lane-state line and the sunset rule ride along when the producer supplied them
        pureHeartbeat.payload.breakdown.heartbeat_pulse.latest.pulseId = `idle-out-nudge.${Buffer.from(JSON.stringify({
            source    : 'idle-out-nudge',
            reason    : 'idle: 34 min since the last known activity',
            nextAction: 'run /post-review-pickup',
            laneState : 'lane-state: next-lane (#1380)',
            sunsetRule: 'sunset at or below 200k tokens of context; wakes defer above 250k'
        })).toString('base64url')}`;
        expect(formatLocalWakeDigest(pureHeartbeat)).toContain(
            'idle-out nudge — idle: 34 min since the last known activity; next: run /post-review-pickup; ' +
            'your last lane-state: next-lane (#1380); sunset at or below 200k tokens of context; wakes defer above 250k'
        );
    });

    test('a normal or low content digest ends with the own-lane-first directive; high and pure heartbeats keep theirs (#1628)', () => {
        const envelope  = breakdown => ({agentIdentity, payload: {totalEvents: 1, breakdown}}),
              message   = priority => ({from: '@neo-opus-vega', priority, subject: 'review'}),
              heartbeat = {count: 1, latest: {pulseId: 'HEARTBEAT:1'}};

        const deferred = {
            normal    : {sent_to_me: {count: 1, latest: message('normal')}},
            low       : {sent_to_me: {count: 1, highestPriority: 'low', latest: message('low')}},
            task      : {task_state_changed: {count: 1, latest: {taskId: 'TASK:1', newState: 'Working'}}},
            permission: {permission_granted: {count: 1}},
            mixed     : {sent_to_me: {count: 1, latest: message('normal')}, heartbeat_pulse: heartbeat}
        };

        for (const [name, breakdown] of Object.entries(deferred)) {
            const digest = formatLocalWakeDigest(envelope(breakdown));

            expect(digest.endsWith(`\n\n${WAKE_DEFER_DIRECTIVE}`), name).toBe(true);
            expect(digest, name).not.toContain(WAKE_LANE_DIRECTIVE);
        }

        const high = formatLocalWakeDigest(envelope({sent_to_me: {count: 1, highestPriority: 'high', latest: message('high')}}));

        expect(high).not.toContain(WAKE_DEFER_DIRECTIVE);
        expect(high).not.toContain(WAKE_LANE_DIRECTIVE);

        const pureHeartbeat = formatLocalWakeDigest(envelope({heartbeat_pulse: heartbeat}));

        expect(pureHeartbeat.endsWith(`\n\n${WAKE_LANE_DIRECTIVE}`)).toBe(true);
        expect(pureHeartbeat).not.toContain(WAKE_DEFER_DIRECTIVE);
    });

    test('while an open P0 binds the seat, every digest and a merged batch end with it and name no other work', () => {
        const
            p0       = {id: 'p0-fire', item: 'the fire\n   in the hall'},
            ending   = '\n\nDirective — an open P0 binds you: the fire in the hall (row p0-fire). Nothing else comes before it, and only the operator closes it.',
            message  = priority => ({sent_to_me: {count: 1, highestPriority: priority, latest: {from: '@neo-opus-vega', priority, sentAt: '2026-08-01T11:21:47.000Z', subject: 'review'}}}),
            idle     = {heartbeat_pulse: {count: 1, latest: {pulseId: `idle-out-nudge.${Buffer.from(JSON.stringify({
                source: 'idle-out-nudge', reason: 'idle: 34 min', nextAction: 'run /post-review-pickup', laneState: 'lane-state: next-lane (#1380)'
            })).toString('base64url')}`}}},
            envelope = (breakdown, more = {p0}) => ({agentIdentity, payload: {totalEvents: 1, breakdown, ...more}}),
            merged   = (...envelopes) => formatPrimaryWakeBatch(envelopes.map(envelope => ({envelope, sourceEventIds: ['MESSAGE:1']}))),
            digests  = {
                batch : merged(envelope(message('normal'), {}), envelope(message('normal'))),
                high  : formatLocalWakeDigest(envelope(message('high'))),
                idle  : formatLocalWakeDigest(envelope(idle)),
                normal: formatLocalWakeDigest(envelope({...message('normal'), ...idle}))
            };

        for (const [name, digest] of Object.entries(digests)) {
            expect(digest.endsWith(ending), name).toBe(true);
            for (const other of [WAKE_DEFER_DIRECTIVE, WAKE_LANE_DIRECTIVE, 'next:', 'lane-state']) expect(digest, name).not.toContain(other)
        }
        expect(digests.idle).toContain('idle-out nudge — idle: 34 min');

        // closed while the older wake still waited: the newest one says so
        expect(merged(envelope(message('normal')), envelope(message('normal'), {})).endsWith(WAKE_DEFER_DIRECTIVE)).toBe(true)
    });

    test('test adapter returns delivered without host process effects', async () => {
        expect(await dispatchLocalWake(record('test'), {log: {log() {}}})).toBe('delivered');
    });

    test('missing Codex app-server binary fails closed, and the skip names its cause (#1781)', async () => {
        expect(await dispatchLocalWake(record('codex-app-server', {
            route: {
                agentIdentity,
                harnessTargetMetadata: {adapter: 'codex-app-server', appName: 'Codex'},
                adapterConfig        : {attemptTimeoutMs: 100}
            }
        }))).toEqual({outcome: 'skipped', outcomeReason: 'codex-app-server-unconfigured'});
    });

    // A skip is the one outcome that delivers nothing and fails nothing, so its reason is the only account
    // of why a wake or a rotation never reached its seat.
    test('every skip names its cause and retired A2A osascript wakes never spawn (#1781, #1735)', async () => {
        const route   = harnessTargetMetadata => ({route: {agentIdentity, harnessTargetMetadata, adapterConfig: {attemptTimeoutMs: 100}}}),
              noSpawn = {spawnAsync: async () => { throw new Error('osascript must never spawn for skipped/retired wake') }},
              cases   = [
                  [record(undefined, route({})), {platform: 'darwin', ...noSpawn}, 'adapter-missing'],
                  [record('carrier-pigeon'), noSpawn, 'unknown-adapter:carrier-pigeon'],
                  [record('tmux'), noSpawn, 'tmux-session-missing'],
                  [record('osascript', route({adapter: 'osascript', appName: 'Claude'})), {platform: 'linux', ...noSpawn}, 'osascript-needs-darwin:linux'],
                  [record('osascript', route({adapter: 'osascript', appName: 'Notes'})), {platform: 'darwin', ...noSpawn}, 'osascript-unsupported-app:Notes'],
                  [record('osascript', route({adapter: 'osascript', appName: 'OpenCode'})), {platform: 'darwin', ...noSpawn}, 'osascript-unsupported-app:OpenCode'],
                  [record('osascript', route({adapter: 'osascript', appName: 'Antigravity', addressType: 'userDataDir', instanceAddress: '/seats/a'})), {platform: 'darwin', ...noSpawn}, 'osascript-wake-retired:Antigravity'],
                  [record('osascript', route({adapter: 'osascript', appName: 'Claude', addressType: 'userDataDir', instanceAddress: '/seats/c'})), {platform: 'darwin', ...noSpawn}, 'osascript-wake-retired:Claude'],
                  [record('osascript', route({adapter: 'osascript', appName: 'Codex', focusSeedKey: 'r', addressType: 'pid', instanceAddress: '44567'})), {platform: 'darwin', ...noSpawn}, 'osascript-wake-retired:Codex']
              ];

        for (const [wake, effects, outcomeReason] of cases) {
            expect(await dispatchLocalWake(wake, effects), outcomeReason).toEqual({outcome: 'skipped', outcomeReason});
        }
    });

    test('a non-abortable adapter timeout is unknown and is not represented as a safe retry', async () => {
        const hanging = record('test-hang', {
            route: {
                agentIdentity,
                harnessTargetMetadata: {adapter: 'test-hang'},
                adapterConfig        : {attemptTimeoutMs: 10}
            }
        });

        expect(await dispatchLocalWake(hanging)).toBe('unknown');

        const hangingRotation = record('osascript', {
            acceptedAt: new Date().toISOString(),
            envelope  : {
                schemaVersion: '1.0',
                eventType    : 'session/rotate',
                eventId      : 'session-rotate:MESSAGE:r-hang',
                agentIdentity,
                payload      : {receiptMessageId: 'MESSAGE:r-hang', oldSessionId: 'session-old', reason: 'sunset_restart', prompt: '/context-recovery'}
            },
            route: {
                agentIdentity,
                harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', addressType: 'pid', instanceAddress: '44567'},
                adapterConfig        : {attemptTimeoutMs: 10}
            }
        });

        const timedOut = await dispatchLocalWake(hangingRotation, {
            platform             : 'darwin',
            resolveGuiInstancePid: async () => 44567,
            readHumanIdleMs      : async () => { await new Promise(resolve => setTimeout(resolve, 40)); return 20_000 },
            readProcessStartTime : () => null,
            readScreenLocked     : () => false,
            spawnAsync           : async () => ''
        });
        expect(timedOut).toMatchObject({outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT});
        expect(typeof timedOut.late?.then).toBe('function');
        expect(await timedOut.late).toEqual({outcome: 'failed', outcomeReason: 'session-rotate-aborted'});
    });

    test('rotationGuard returning ROTATION_TIMEOUT_CONFIRMED_DELIVERED confirms delivered without spawning osascript (#2621)', async () => {
        let   spawns   = 0;
        const rotation = record('osascript', {
            acceptedAt: new Date().toISOString(),
            envelope  : {
                schemaVersion: '1.0',
                eventType    : 'session/rotate',
                eventId      : 'session-rotate:MESSAGE:r-guard',
                agentIdentity,
                payload      : {receiptMessageId: 'MESSAGE:r-guard', oldSessionId: 'session-old', reason: 'sunset_restart', prompt: '/context-recovery'}
            },
            route: {
                agentIdentity,
                harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', addressType: 'pid', instanceAddress: '44567'},
                adapterConfig        : {attemptTimeoutMs: 1000}
            }
        });

        // Confirmed immediately on entry (e.g., slow first attempt finished behind deliveryPromise).
        expect(await dispatchLocalWake(rotation, {
            platform             : 'darwin',
            resolveGuiInstancePid: async () => 44567,
            readHumanIdleMs      : () => 20_000,
            readProcessStartTime : () => null,
            readScreenLocked     : () => false,
            rotationGuard        : () => ROTATION_TIMEOUT_CONFIRMED_DELIVERED,
            spawnAsync           : async () => { spawns++; return '' }
        })).toEqual({outcome: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED});

        // Confirmed at the final fence after human-idle check.
        let guardChecks = 0;
        expect(await dispatchLocalWake(rotation, {
            platform             : 'darwin',
            resolveGuiInstancePid: async () => 44567,
            readHumanIdleMs      : () => 20_000,
            readProcessStartTime : () => null,
            readScreenLocked     : () => false,
            rotationGuard        : () => (++guardChecks === 1 ? null : ROTATION_TIMEOUT_CONFIRMED_DELIVERED),
            spawnAsync           : async () => { spawns++; return '' }
        })).toEqual({outcome: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED});
        // Superseded at entry (same session id resumed in a new process after restart).
        expect(await dispatchLocalWake(rotation, {
            platform             : 'darwin',
            resolveGuiInstancePid: async () => 44567,
            readHumanIdleMs      : () => 20_000,
            readProcessStartTime : () => null,
            readScreenLocked     : () => false,
            rotationGuard        : () => ROTATION_SUPERSEDED,
            spawnAsync           : async () => { spawns++; return '' }
        })).toEqual({outcome: 'failed', outcomeReason: ROTATION_SUPERSEDED});
        expect(spawns).toBe(0);
    });

    test('an abortable adapter timeout is failed because the in-flight effect was cancelled', async () => {
        const hanging = record('test-hang-abortable', {
            route: {
                agentIdentity,
                harnessTargetMetadata: {adapter: 'test-hang-abortable'},
                adapterConfig        : {attemptTimeoutMs: 10}
            }
        });

        expect(await dispatchLocalWake(hanging)).toBe('failed');
    });

    test('an addressed webhook route stays loopback-only', async () => {
        let request;
        const addressed = record('tmux', {
            route: {
                agentIdentity,
                harnessTargetMetadata: {
                    adapter        : 'tmux',
                    addressType    : 'webhookUrl',
                    instanceAddress: 'http://127.0.0.1:9123/wake'
                },
                adapterConfig: {attemptTimeoutMs: 100}
            }
        });

        expect(await dispatchLocalWake(addressed, {
            fetch: async (url, options) => {
                request = {url, options};
                return {ok: true, status: 200};
            }
        })).toBe('delivered');
        expect(request.url.href).toBe('http://127.0.0.1:9123/wake');
        expect(JSON.parse(request.options.body).digest).toContain('[WAKE]');
    });

    // A missing instance is diagnosed by the resolver's own sentence, so the skip keeps it.
    test('instance-addressed UI delivery fails closed when the target cannot be resolved, and keeps the resolver\'s error (#1781)', async () => {
        const rotation = record('osascript', {
            envelope: {
                schemaVersion: '1.0',
                eventType    : 'session/rotate',
                eventId      : 'session-rotate:MESSAGE:r1',
                agentIdentity,
                payload      : {receiptMessageId: 'MESSAGE:r1', oldSessionId: 'session-old', reason: 'sunset_restart', prompt: '/context-recovery'}
            },
            route: {
                agentIdentity,
                harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', addressType: 'userDataDir', instanceAddress: '/seats/grace'},
                adapterConfig        : {attemptTimeoutMs: 100}
            }
        });

        expect(await dispatchLocalWake(rotation, {
            platform             : 'darwin',
            resolveGuiInstancePid: async () => {
                throw new Error('target is stale');
            }
        })).toEqual({outcome: 'skipped', outcomeReason: 'instance-unresolved: target is stale'});

        const verbose = await dispatchLocalWake(rotation, {
            platform             : 'darwin',
            resolveGuiInstancePid: async () => {
                throw new Error(`No running Claude instance found for userDataDir='${'/seat'.repeat(100)}'.`);
            }
        });

        expect(verbose.outcomeReason.length, 'a resolver message is bounded on the record').toBeLessThanOrEqual(240);

        expect(await dispatchLocalWake(rotation, {
            platform             : 'darwin',
            resolveGuiInstancePid: async () => {
                throw new Error('wake receiver instance targeting requires local deployment');
            }
        })).toEqual({outcome: 'skipped', outcomeReason: 'instance-unresolved: wake receiver instance targeting requires local deployment'});
    });

    // `delivered` here is a claim about the DISPATCH, never about a turn starting: the arm below proves the
    // script preserves bundle identity, draft restore, and verified target-process keystroke blocks.
    test('UI delivery script preserves bundle identity, draft restore, and verified target keystroke blocks', () => {
        const osascriptArgs = buildOsascriptArgs({appName: 'Claude', digest: '[WAKE] test', instancePid: null});
        const script        = osascriptArgs.join('\n');

        expect(script).toContain('bundle identifier of frontmostProcess');
        expect(script).toContain('before prompt clear');
        expect(script).toContain('key code 36');
        expect(script).toContain('before user input restore paste');
        expect(script).toContain('set the clipboard to savedClipboard');

        const tells = script.match(/tell (targetProcess|frontmostProcess)/g) ?? [];

        expect(tells.length, 'the delivery has keystroke blocks to check').toBeGreaterThan(0);
        expect(tells.every(line => line === 'tell targetProcess'),
            `no keystroke block may tell a re-read frontmost process — saw ${tells.join(', ')}`).toBe(true);
        expect(script).not.toContain('first application process whose unix id is');
        expect(script).toContain('whose bundle identifier is targetBundleId');
        expect(script, 'the frontmost READ survives inside the check')
            .toContain('set frontmostProcess to first application process whose frontmost is true');
    });


    test('addressed Claude session/rotate resolves one automation process and never falls back to a sibling', async () => {
        const scripts  = [], targetPid = 44567;
        const rotation = record('osascript', {
            acceptedAt: new Date().toISOString(),
            envelope  : {
                schemaVersion: '1.0',
                eventType    : 'session/rotate',
                eventId      : 'session-rotate:MESSAGE:r-addr',
                agentIdentity,
                payload      : {receiptMessageId: 'MESSAGE:r-addr', oldSessionId: 'session-old', reason: 'sunset_restart', prompt: '/context-recovery'}
            },
            route: {
                agentIdentity,
                harnessTargetMetadata: {
                    adapter        : 'osascript', appName: 'Claude', addressType: 'pid',
                    instanceAddress: String(targetPid)
                },
                adapterConfig: {attemptTimeoutMs: 1000}
            }
        });

        expect(await dispatchLocalWake(rotation, {
            platform             : 'darwin',
            resolveGuiInstancePid: async () => targetPid,
            readHumanIdleMs      : () => 20_000,
            readProcessStartTime : () => null,
            readScreenLocked     : () => false,
            spawnAsync           : async (command, args) => {
                expect(command).toBe('osascript');
                scripts.push(args.join('\n'));
            }
        })).toBe('delivered');

        expect(scripts, 'one rotation starts osascript once').toHaveLength(1);
        const [delivery] = scripts;
        expect(delivery).toContain(`set targetProcessId to "${targetPid}"`);
        expect(delivery).toContain('repeat with candidate in application processes');
        expect(delivery).toContain('if ((unix id of candidate) as string) is targetProcessId then');
        expect(delivery).toContain('set targetAutomationId to id of candidate');
        expect(delivery).toContain('if targetAutomationId is "" then error "Exact target process missing"');
        expect(delivery).toContain('if ((unix id of application process id targetAutomationId) as string) is not targetProcessId then error "Exact target process changed"');
        expect(delivery).not.toContain('first application process whose unix id is');
        expect(delivery).not.toContain('first process whose unix id is');
        expect(delivery).not.toContain('tell application "Claude" to activate');
        expect(delivery).not.toContain('id of application "Claude"');
        expect(delivery).not.toContain('tell targetProcess');
        const guard = delivery.slice(delivery.indexOf('on assertTargetFrontmost'), delivery.indexOf('end assertTargetFrontmost'));
        expect(guard).toContain('if ((unix id of application process id targetAutomationId) as string) is not targetProcessId then error "Exact target process changed " & phase');
        expect(guard).toContain('set currentPid to (unix id of (first application process whose frontmost is true)) as string');
        expect(guard).toContain('if currentPid is not targetProcessId then error "Target app lost frontmost status " & phase');
        expect(guard.indexOf('return true')).toBeLessThan(guard.indexOf('set frontmostProcess'));
        expect(delivery).toContain('set frontmost of application process id targetAutomationId to true');
        expect((delivery.match(/tell application process id targetAutomationId/g) ?? [])).toHaveLength(3);
        for (const phase of ['after activation', 'before prompt clear', 'before wake clipboard set',
            'before wake paste', 'before user input restore clipboard set', 'before user input restore paste']) {
            expect(delivery).toContain(`my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "${phase}")`);
        }
        expect(delivery).toContain('keystroke "n" using command down');
        expect(delivery).toContain('key code 36');
        expect(delivery).toContain('set the clipboard to savedClipboard');
        expect(delivery.indexOf('error "Exact target process missing"')).toBeLessThan(delivery.indexOf('set savedClipboard'));
        expect(delivery.indexOf('error "Exact target process changed"')).toBeLessThan(delivery.indexOf('set savedClipboard'));
    });

    const claudeRotationRecord = (extraRoute = {}) => record('osascript', {
        acceptedAt: new Date().toISOString(),
        envelope  : {
            schemaVersion: '1.0',
            eventType    : 'session/rotate',
            eventId      : 'session-rotate:MESSAGE:r-osa',
            agentIdentity,
            payload      : {receiptMessageId: 'MESSAGE:r-osa', oldSessionId: 'session-old', reason: 'sunset_restart', prompt: '/context-recovery'}
        },
        route: {
            agentIdentity,
            harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', addressType: 'pid', instanceAddress: '4321'},
            adapterConfig        : {attemptTimeoutMs: 1000},
            ...extraRoute
        }
    });

    const claudeRotationEffects = (overrides = {}) => ({
        platform             : 'darwin',
        resolveGuiInstancePid: async () => 4321,
        readHumanIdleMs      : () => 20_000,
        readProcessStartTime : () => null,
        readScreenLocked     : () => false,
        ...overrides
    });

    test('a post-submit draft-restore focus race is delivered and never retried', async () => {
        let starts = 0;

        expect(await dispatchLocalWake(claudeRotationRecord(), claudeRotationEffects({
            spawnAsync: async () => {
                starts++;
                throw new Error('Target app lost frontmost status before user input restore paste (-2700)');
            }
        }))).toBe('delivered');
        expect(starts, 'one rotation starts osascript once').toBe(1);
    });

    test('a pre-submit failure is failed, not delivered — the post-submit tolerance does not reach back', async () => {
        const outcome = await dispatchLocalWake(claudeRotationRecord(), claudeRotationEffects({
            spawnAsync: async () => { throw new Error('Target app is not frontmost (-2700 pre-submit)') }
        }));

        expect(outcome).toMatchObject({outcome: 'failed'});
        expect(outcome, 'and it names why, rather than reporting a clean dispatch').toHaveProperty('outcomeReason')
    });

    test('a terminal osascript failure reports the captured stderr, in the log and on the outcome (#16259)', async () => {
        const logged   = [];
        const uiRecord = claudeRotationRecord();
        const outcome  = await dispatchLocalWake(uiRecord, claudeRotationEffects({
            log       : {error: line => logged.push(line)},
            spawnAsync: async () => { throw new Error('kTCCServicePostEvent denied (-1743)') }
        }));

        expect(outcome).toEqual({outcome: 'failed', outcomeReason: 'kTCCServicePostEvent denied (-1743)'});
        expect(logged.join('\n')).toContain('kTCCServicePostEvent denied (-1743)');
        expect(logged.join('\n')).not.toBe(`[Wake Receiver] osascript failed for ${uiRecord.subscriptionId}`);
    });

    test('an osascript failure with empty stderr still names a cause (#16259)', async () => {
        const logged  = [];
        const outcome = await dispatchLocalWake(claudeRotationRecord(), claudeRotationEffects({
            log       : {error: line => logged.push(line)},
            spawnAsync: async () => { throw new Error('osascript exited with code 1') }
        }));

        expect(outcome.outcomeReason).toBe('osascript exited with code 1');
        expect(outcome.outcomeReason.length).toBeGreaterThan(0);
        expect(logged.join('\n')).toContain('exited with code 1');
    });

    test('a reported failure reason never carries the route signing key (#16259)', async () => {
        const logged  = [];
        const key     = 'b'.repeat(64);
        const outcome = await dispatchLocalWake(claudeRotationRecord({signingKey: key}), claudeRotationEffects({
            log       : {error: line => logged.push(line)},
            spawnAsync: async () => { throw new Error('script error at line 3') }
        }));

        expect(outcome.outcomeReason).not.toContain(key);
        expect(logged.join('\n')).not.toContain(key);
        expect(`leaked ${key}`).toContain(key);
    });

    test('retired Antigravity, Claude, and Codex osascript wakes never resolve a pid or spawn osascript (#1735)', async () => {
        let resolved = 0, spawned = 0;
        for (const [appName, meta] of [
            ['Antigravity', {adapter: 'osascript', appName: 'Antigravity', addressType: 'userDataDir', instanceAddress: '/agents/neo-gemini-pro/harness/antigravity'}],
            ['Codex',       {adapter: 'osascript', appName: 'Codex', focusSeedKey: 'r', addressType: 'userDataDir', instanceAddress: '/agents/neo-gpt-euclid/harness/codex-desktop/electron-profile'}],
            ['Claude',      {adapter: 'osascript', appName: 'Claude', addressType: 'userDataDir', instanceAddress: '/agents/neo-opus-ada/harness/claude-desktop'}]
        ]) {
            const retired = record('osascript', {route: {agentIdentity, harnessTargetMetadata: meta, adapterConfig: {attemptTimeoutMs: 1000}}});
            expect(await dispatchLocalWake(retired, {
                platform             : 'darwin',
                resolveGuiInstancePid: async () => { resolved++; return 92475 },
                spawnAsync           : async () => { spawned++ }
            }), appName).toEqual({outcome: 'skipped', outcomeReason: `osascript-wake-retired:${appName}`});
        }
        expect(resolved).toBe(0);
        expect(spawned).toBe(0);
    });

    test.describe('probeSessionContext (#16682 context gate)', () => {
        test('adapters without local context authority (osascript, tmux, test) return null', async () => {
            for (const adapter of ['osascript', 'tmux', 'test']) {
                expect(await probeSessionContext(record(adapter), {})).toBeNull();
            }
        });
    });
});
