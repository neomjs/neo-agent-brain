import {expect, test} from '@playwright/test';
import fs             from 'node:fs';
import path           from 'node:path';
import {
    createBridgeTopicDispatch,
    createPresenceStateOptions,
    didOpenWorkPulseMutate,
    FLEET_BOOT_PHASES,
    formatFleetBootPhaseLine,
    formatPlaneModeRefusedLine,
    topicsForFleetMethod
} from '../../../../../../ai/services/fleet/devFleetServer.mjs';
import {createFleetWakeFanout}      from '../../../../../../ai/services/fleet/fleetWakeFanout.mjs';
import {normalizeLoopbackPlaneBase} from '../../../../../../ai/services/fleet/loopbackPlaneIngress.mjs';

const source = fs.readFileSync(new URL('../../../../../../ai/services/fleet/devFleetServer.mjs', import.meta.url), 'utf8');

/** @summary Execute the actual post-admission boot statements with isolated transport/observer seams. */
function bootSlice({enabled = true, plane = true, planeBase = 'http://127.0.0.1:3102', start, manifestPath = null, seats = {}, stateDir = manifestPath ? '/fixture/receiver/state' : null}) {
    const begin = source.indexOf('        // Claim the transport before starting an observer'),
        end     = source.indexOf('        // AWAITED plane teardown', begin);
    if (begin < 0 || end < 0) throw new Error('Fleet boot statement anchors changed');
    let wakeOptions, replyOptions, hostDiskOptions, acquireOptions, onPulse, deploymentOptions, updatePulses = 0;
    const startReads = [];
    const events = [], pulses = [], topics = [], round = state => { pulses.push(['wake', state]) },
        seams    = {
            AcpWakeService        : {beginShutdown() {}, createHttpHandler: () => null, resolveRoute: null, stopping: false},
            startFleetBridgeServer: async options => { events.push('listen'); return start?.(options) ?? {close() {}} },
            settleFleetBridge     : async () => ({state: 'ready', port: 1, action: 'verified', publicKeySha256: '0123456789abcdef'}),
            superviseFleetBridge  : () => ({stop() {}}),
            FLEET_BRIDGE_STATES   : {READY: 'ready'},
            neuralLinkConfig      : {port: 1},
            FleetManager          : {wakeStateOptions:{wakeReceiverManifestPath:manifestPath, wakeReceiverStateDir:stateDir},
                verifyCodexWakeRoute:(route, resident) => route === 'route' && resident === 'resident'},
            startFleetPrimaryWakePump  : ({manifestPath, stateDir, verifyCodexRoute}) => {
                expect(verifyCodexRoute('route','resident')).toBe(true);
                expect(verifyCodexRoute('route','another')).toBe(false);
                events.push(['native-pump',manifestPath,stateDir]);
                return {stop() {}}
            },
            AiConfig   : {fleet: {openWorkWakes: enabled, bearerHandshake: false, wakeReceiverStateDir: '/fixture/receiver/state', harnessGenerations: {checkIntervalHours: 6}}},
            planeClient: plane ? {
                addMessage() { events.push('send') },
                callTool: async (name, args) => { pulses.push([name, args]); return {messageId: 'MESSAGE:fixture-reply'} }
            } : null,
            lifecycle                  : {getSeat: id => seats[id] ?? null, harnessAcquisitionContext: family => ({family, optedIn: false})},
            wireFleetHarnessAcquisition: options => {
                acquireOptions = options;
                events.push(['acquire', options.context('codex-desktop'), options.intervalMs]);
                return {status: () => [{family: 'claude-desktop', state: 'checked', outcome: 'rejected'}], stop() {}}
            },
            planeCredential              : null,
            planeBase, normalizeLoopbackPlaneBase,
            runtime                : {verified: {identity: ['installed']}},
            deploymentStateSource  : {produceDeploymentState: () => ({state: 'ok'})},
            readProcessStartRevision: args => { startReads.push(args); return 'c'.repeat(40) },
            resolveHostEdgeStateDir: () => '/fixture/host-edge',
            DeploymentUpdateService: 'update',
            Neo                    : {create(type, options) {
                expect(type).toBe('update');
                deploymentOptions = options;
                return {pulse() { if (options.isEnabled()) updatePulses++ }}
            }},
            FleetRegistryService         : {getDataDir: () => '/fixture/fleet'}, RequestContextService: {run() {}},
            path,
            fileStore                    : (file, options) => ({file, options}),
            seatReaders                  : () => async () => [],
            createExternalIssueReplyRound: options => {
                replyOptions = options;
                events.push('watch-replies');
                return async () => {
                    if (options.isEnabled()) pulses.push(['watch-replies'])
                }
            },
            wireFleetHostDiskPressure: options => {
                hostDiskOptions = options;
                events.push('host-disk');
                return {
                    pulse: async () => {
                        if (options.isEnabled()) pulses.push(['host-disk'])
                    },
                    stop() { events.push('host-disk-stop') }
                }
            },
            wireFleetOpenWorkWakes               : options => { wakeOptions = options; events.push('wake'); return round },
            wireFleetOpenWorkCopy                : () => { events.push('copy'); return state => { pulses.push(['copy', state]) } },
            wireFleetHostAxes                    : () => { events.push('host-axes'); return {publishNow: () => { pulses.push(['host-axes']) }, stop() {}} },
            wireFleetOpenWorkSource              : options => { onPulse = options.onPulse; events.push('observe'); return {} },
            readGithubToken                      : () => null, readPresence: async () => ({}),
            assertFleetViewerMcAuthorizationClass: () => null,
            eventFanout                          : {publishTopic() {}, dispose() {}},
            seatStreamHub                        : {openStream() {}, destroy() {}},
            bridgeDispatch                       : async () => ({}),
            readPlaneAdmission                   : () => null,
            recordOpenWorkPulse                  : () => {},
            emitFleetTopic                       : topic => topics.push(topic),
            console                              : {log() {}, warn() {}}, port: 1, bearerToken: 'fixture', viewer: {}, origins: []
        },
        run = new Function(...Object.keys(seams), `return (async () => { let server, wakeRound, openWork, harnessAcquisition, hostAxesRound, hostDiskPressureRound, deploymentUpdate, nativeWakePump; ${source.slice(begin, end)} })()`);
    return {events, pulses, topics, manager: seams.FleetManager, config: seams.AiConfig, wakeOptions: () => wakeOptions,
        replyOptions: () => replyOptions, hostDiskOptions: () => hostDiskOptions, acquireOptions: () => acquireOptions,
        update      : () => deploymentOptions, updatePulses: () => updatePulses, startReads: () => startReads,
        pulse       : state => onPulse(state), run: () => run(...Object.values(seams))}
}

/** @summary Read the actual cleanup function so a refactor cannot leave one exit undrained. */
function cleanup(seams) {
    const begin = source.indexOf('    async function closeObservedWorkAndPlane() {'),
        end     = source.indexOf('\n    }', begin);
    if (begin < 0 || end < 0) throw new Error('Fleet cleanup function anchor changed');
    return new Function(...Object.keys(seams), `${source.slice(begin, end + 6)}; return closeObservedWorkAndPlane;`)(...Object.values(seams))
}

/** @summary Execute the actual `cleanShutdown` function so drain and handoff share one deadline. */
function shutdownSlice(seams) {
    const begin = source.indexOf('        let shutdown;'),
        end     = source.indexOf("\n        process.on('SIGTERM'", begin);
    if (begin < 0 || end < 0) throw new Error('Fleet cleanShutdown function anchor changed');
    return new Function(...Object.keys(seams), `let retainedPrefetch = null; ${source.slice(begin, end)}; return cleanShutdown;`)(...Object.values(seams))
}

test.describe('Fleet open-work boot custody (#761)', () => {
    test('an occupied transport rejects before any observer or wake path starts', async () => {
        let release;
        const pending = new Promise((resolve, reject) => { release = () => reject(Object.assign(new Error('occupied'), {code: 'EADDRINUSE'})) }),
            h         = bootSlice({start: () => pending, manifestPath:'/fixture/receiver/routes.json'}), running = h.run();
        expect(h.events).toEqual(['listen']);
        release();
        await expect(running).rejects.toMatchObject({code: 'EADDRINUSE'});
        expect(h.events).toEqual(['listen'])
    });

    test('a seat runs here only while the lifecycle holds the agent process this server spawned', async () => {
        let transport;
        const h = bootSlice({seats: {ada: {child: {pid: 1}}, bob: {child: null}}, start: options => {transport = options; return {close() {}}}});
        await h.run();
        expect(['ada', 'bob', 'eve'].map(seatId => transport.runsHere(seatId))).toEqual([true, false, false])
    });

    test('only an enabled plane-mode owner connects the one observer to a wake round; any plane session publishes the copy', async () => {
        for (const [enabled, plane, wakes] of [[false, true, false], [true, false, false], [true, true, true]]) {
            const manifestPath = plane ? '/fixture/receiver/routes.json' : null;
            const h            = bootSlice({enabled, plane, manifestPath}), state = {observedAt: 'pulse'};
            await h.run();
            // the harness acquisition is wired after the observer in every mode, reading the lifecycle's context
            const acquire = ['acquire', {family: 'codex-desktop', optedIn: false}, 6 * 3_600_000];
            expect(h.events).toEqual(['listen', ...manifestPath ? [['native-pump',manifestPath,'/fixture/receiver/state']] : [], ...wakes ? ['wake'] : [], ...plane ? ['copy', 'host-axes'] : [], ...wakes ? ['watch-replies', 'host-disk'] : [], 'observe', acquire]);
            expect(h.manager.harnessAcquisitionStatusReader?.()).toEqual([{family: 'claude-desktop', state: 'checked', outcome: 'rejected'}]);
            h.acquireOptions().onUpdate();
            expect(h.topics).toEqual(['health', 'roster']);
            // one pulse reaches the wake round when it is wired and the copy + host-axes publisher whenever a plane session exists
            await h.pulse(state);
            expect(h.updatePulses()).toBe(wakes ? 1 : 0);
            expect(Boolean(h.update())).toBe(wakes);
            expect(h.pulses.filter(([kind]) => kind !== 'watch-replies' && kind !== 'host-disk')).toEqual([...plane ? [['host-axes']] : [], ...wakes ? [['wake', state]] : [], ...plane ? [['copy', state], ['host-axes']] : []]);
            expect(h.pulses.filter(([kind]) => kind === 'watch-replies')).toHaveLength(wakes ? 1 : 0);
            expect(h.pulses.filter(([kind]) => kind === 'host-disk')).toHaveLength(wakes ? 1 : 0);
            if (wakes) {
                // the round reads routes from the shared verbose presence read, never a terse-only field
                expect(typeof h.wakeOptions().readPresence).toBe('function');
                expect(h.wakeOptions()).not.toHaveProperty('readUndeliverable');
                expect(h.wakeOptions().isEnabled()).toBe(true);

                const reply = h.replyOptions(), observation = {kind: 'external-issue-reply', number: 10};
                expect(reply.watchStore.file).toBe(path.join('/fixture/fleet', 'external-issue-watches.json'));
                expect(reply.cursorStore).toEqual({file: path.join('/fixture/fleet', 'external-issue-reply-cursors.json'), options: {fsync: true}});
                expect(await reply.admitWake(observation)).toEqual({messageId: 'MESSAGE:fixture-reply'});
                expect(h.pulses.at(-1)).toEqual(['admit_open_work_wake', observation]);

                h.config.fleet.openWorkWakes = false;
                expect(h.wakeOptions().isEnabled()).toBe(false);
                await h.pulse(state);
                expect(h.updatePulses()).toBe(1);
                expect(h.pulses.filter(([kind]) => kind === 'watch-replies')).toHaveLength(1);
                expect(h.pulses.filter(([kind]) => kind === 'host-disk')).toHaveLength(1);
                expect(h.hostDiskOptions().store).toEqual({file: path.join('/fixture/fleet', 'host-disk-pressure-episode.json'), options: {fsync: true}})
            } else {
                expect(h.replyOptions()).toBeUndefined();
                expect(h.hostDiskOptions()).toBeUndefined()
            }
        }
    });

    test('only the local plane gets the verified runtime, durable ledger and update delivery reader', async () => {
        const remote = bootSlice({planeBase: 'https://remote.example.org'}), local = bootSlice({});
        await remote.run();
        await local.run();
        expect(remote.update()).toBeUndefined();
        const update = local.update();
        expect(update.store).toEqual({file: path.join('/fixture/fleet', 'deployment-update-episode.json'), options: {fsync: true}});
        expect(update.readGeneration()).toEqual({identity: ['installed']});
        expect(update.readDeployment()).toEqual({state: 'ok'});
        // Each host component reads its start record from its own state directory, never a shared guess.
        expect(update.readProcessStart('wake-receiver')).toBe('c'.repeat(40));
        expect(update.readProcessStart('host-edge')).toBe('c'.repeat(40));
        expect(local.startReads()).toEqual([
            {stateDir: '/fixture/receiver/state', component: 'wake-receiver'},
            {stateDir: process.env.NEO_AI_ORCHESTRATOR_DIR || '/fixture/host-edge', component: 'host-edge'}
        ]);
        await update.readDelivery(['MESSAGE:1']);
        expect(local.pulses.at(-1)).toEqual(['read_open_work_wake_delivery', {messageIds: ['MESSAGE:1']}])
    });

    test('cleanup waits for an active callback before closing the plane, even when another stop rejects', async () => {
        const events = [];
        let release;
        const active = new Promise(resolve => { release = resolve }),
            manager  = {harnessAcquisitionStatusReader: () => []},
            stop     = cleanup({
                fleetWakeStreamConsumer: {stop() { events.push('stream') }},
                openWork               : {stop: () => { events.push('observer'); return active }},
                hostAxesRound          : {stop() { events.push('host-axes') }},
                hostDiskPressureRound  : {stop() { events.push('host-disk') }},
                deploymentUpdate       : {stop() { events.push('update'); return active }, destroy() { events.push('destroy') }},
                wakeRound              : {stop: async () => { events.push('wake'); throw new Error('stop failure') }},
                harnessAcquisition     : {stop() { events.push('acquisition') }},
                FleetManager           : manager,
                nativeWakePump         : {stop() { events.push('native-pump') }},
                planeClient            : {close: async () => { events.push('plane') }}
            }),
            running = stop();
        await Promise.resolve();
        expect(events).toEqual(['stream', 'observer', 'host-axes', 'host-disk', 'update', 'wake', 'acquisition', 'native-pump']);
        expect(manager.harnessAcquisitionStatusReader).toBeNull();
        release();
        await expect(running).rejects.toThrow('stop failure');
        expect(events.slice(-2)).toEqual(['destroy', 'plane']);
        expect(source.slice(source.indexOf('    } catch (error) {', source.indexOf('// Each seat')))).toContain('await closeObservedWorkAndPlane()')
    });

    test('boot logs elapsed milliseconds for runtime bind, viewer claim, plane init, transport, runtime verify, and recovery (#1142, #1198)', () => {
        expect(FLEET_BOOT_PHASES).toEqual(['runtime bind', 'viewer claim', 'plane init', 'transport', 'runtime verify', 'recovery']);
        expect(formatFleetBootPhaseLine('runtime bind', 5720.4, 'gen=abcd1234')).toBe(
            '[fleet] boot phase runtime bind: 5720 ms (gen=abcd1234)'
        );
        expect(formatFleetBootPhaseLine('runtime verify', 2010.2, 'generation aaaaaaaaaaaa')).toBe(
            '[fleet] boot phase runtime verify: 2010 ms (generation aaaaaaaaaaaa)'
        );
        expect(formatFleetBootPhaseLine('recovery', 0.2)).toBe('[fleet] boot phase recovery: 0 ms');

        for (const phase of FLEET_BOOT_PHASES) {
            expect(source).toContain(`formatFleetBootPhaseLine('${phase}',`);
        }
    });

    test('plane-mode boot refusal formats advice from typed cause and credential source without misattributing 403 or configured bearers', () => {
        const planeBase = 'http://127.0.0.1:3102';

        const storedPatRefused = formatPlaneModeRefusedLine({
            planeBase,
            admission       : {ok: false, cause: 'credential-refused', reason: 'credential refused'},
            credentialSource: 'stored-pat'
        });
        expect(storedPatRefused).toBe(
            `[fleet] plane mode refused (${planeBase}): credential refused — the plane refused the stored PAT; Connect a current one.`
        );
        expect(storedPatRefused).not.toContain('plane unreachable');
        expect(storedPatRefused).not.toContain('fix fleet.planeBase');

        const configuredBearerRefused = formatPlaneModeRefusedLine({
            planeBase,
            admission       : {ok: false, cause: 'credential-refused', reason: 'credential refused'},
            credentialSource: 'configured-bearer'
        });
        expect(configuredBearerRefused).toBe(
            `[fleet] plane mode refused (${planeBase}): credential refused — the plane refused the configured bearer; supply a valid fleet.planeBearer / fleet.planeBearerFile.`
        );
        expect(configuredBearerRefused).not.toContain('stored PAT');
        expect(configuredBearerRefused).not.toContain('Connect a current one');

        const pipedBearerRefused = formatPlaneModeRefusedLine({
            planeBase,
            admission       : {ok: false, cause: 'credential-refused', reason: 'credential refused'},
            credentialSource: 'piped-bearer'
        });
        expect(pipedBearerRefused).toBe(
            `[fleet] plane mode refused (${planeBase}): credential refused — the plane refused the piped bearer; supply a valid credential.`
        );
        expect(pipedBearerRefused).not.toContain('stored PAT');

        const policyForbidden = formatPlaneModeRefusedLine({
            planeBase,
            admission       : {ok: false, cause: 'access-refused', reason: 'access refused (HTTP 403)'},
            credentialSource: 'stored-pat'
        });
        expect(policyForbidden).toBe(
            `[fleet] plane mode refused (${planeBase}): access refused (HTTP 403) — the plane refused access (HTTP 403); check plane ingress/access policy or credential permissions.`
        );
        expect(policyForbidden).not.toContain('stored PAT');
        expect(policyForbidden).not.toContain('plane unreachable');

        const unreachable = formatPlaneModeRefusedLine({
            planeBase,
            admission: {ok: false, cause: 'unreachable', reason: 'plane unreachable (TypeError)'}
        });
        expect(unreachable).toBe(
            `[fleet] plane mode refused (${planeBase}): plane unreachable (TypeError) — plane not answering; waiting for it.`
        );
        expect(unreachable).not.toContain('fix fleet.planeBase');

        const configMismatch = formatPlaneModeRefusedLine({
            planeBase,
            admission: {ok: false, reason: 'plane identity mismatch'}
        });
        expect(configMismatch).toBe(
            `[fleet] plane mode refused (${planeBase}): plane identity mismatch — fix fleet.planeBase / fleet.planeBearer, or empty the base for in-process mode.`
        );

        expect(source).toContain('formatPlaneModeRefusedLine({planeBase, admission, credentialSource})');
    });

    test('under a 300 ms shutdownBudgetMs with a drain + handoff that would take longer, cleanShutdown passes remaining deadlineMs and logs Fleet continuity refused: deadline at survivor-validation (#1081)', async () => {
        const logs    = [],
            errors    = [],
            events    = [],
            drains    = [],
            deadlines = [],
            shutdown  = shutdownSlice({
                AcpWakeService    : {beginShutdown() {}},
                AiConfig          : {fleet: {shutdownBudgetMs: 300}},
                bridgeSupervisor  : {stop() { events.push('bridge-stop') }},
                harnessAcquisition: {stop() { events.push('acquisition-stop') }},
                FleetManager      : {harnessAcquisitionStatusReader: () => []},
                runtime           : {generation: 'gen-1081'},
                lifecycle         : {
                    listRunning       : () => [{id: 'seat-1'}],
                    getLaunchAdmission: () => ({
                        proofTimeoutMs: 5000,
                        closeUnclean  : async () => { events.push('close-unclean') }
                    }),
                    handoffRuntimeCustody: ({deadlineMs, onStage}) => new Promise((resolve, reject) => {
                        deadlines.push(deadlineMs);
                        onStage?.('survivor-validation');
                        setTimeout(() => {
                            onStage?.('refused at survivor-validation: deadline');
                            reject(new Error('Fleet continuity refused: deadline at survivor-validation.'));
                        }, deadlineMs);
                    })
                },
                server                  : {
                    drainFleetRequests: ms => {
                        drains.push(ms);
                        return new Promise(resolve => setTimeout(resolve, 100));
                    }
                },
                FleetManager             : {getTenantService: async () => ({})},
                closeObservedWorkAndPlane: async () => { events.push('close-plane') },
                console                  : {
                    log  : message => logs.push(message),
                    error: message => errors.push(message)
                },
                process                 : {exit: code => events.push(['exit', code])}
            });

        await shutdown('SIGTERM');

        expect(drains).toHaveLength(1);
        expect(drains[0]).toBeGreaterThan(0);
        expect(drains[0]).toBeLessThanOrEqual(300);
        expect(deadlines).toHaveLength(1);
        expect(deadlines[0]).toBeGreaterThan(0);
        expect(deadlines[0]).toBeLessThanOrEqual(210);
        expect(logs.some(line => line.includes('continuity handoff starting: 1 running seat(s); shutdown budget 300 ms; drain and proofs bounded by 5000 ms each'))).toBe(true);
        expect(logs.some(line => line.includes('continuity handoff: survivor-validation ('))).toBe(true);
        expect(logs.some(line => line.includes('continuity handoff: refused at survivor-validation: deadline ('))).toBe(true);
        expect(errors).toHaveLength(1);
        const match = errors[0].match(/continuity handoff was not completed after (\d+) ms: Fleet continuity refused: deadline at survivor-validation\. \(budget 300 ms\)/);
        expect(match).not.toBeNull();
        expect(Number(match[1])).toBeGreaterThanOrEqual(250);
        expect(Number(match[1])).toBeLessThan(480);
        // no harness run starts once shutdown begins; the one in flight is not awaited
        expect(events).toEqual(['bridge-stop', 'acquisition-stop', 'close-unclean', 'close-plane', ['exit', 0]]);

        const fastLogs   = [],
            fastErrors   = [],
            fastEvents   = [],
            fastShutdown = shutdownSlice({
                AcpWakeService    : {beginShutdown() {}},
                AiConfig          : {fleet: {shutdownBudgetMs: 300}},
                bridgeSupervisor  : {stop() {}},
                harnessAcquisition: null,
                FleetManager      : {harnessAcquisitionStatusReader: () => []},
                runtime           : {generation: 'gen-1081-fast'},
                lifecycle         : {
                    listRunning       : () => [{id: 'seat-1'}],
                    getLaunchAdmission: () => ({
                        proofTimeoutMs: 5000,
                        closeUnclean  : async () => { fastEvents.push('close-unclean') }
                    }),
                    handoffRuntimeCustody: async ({onStage}) => {
                        onStage?.('durable-handoff');
                    }
                },
                server                   : {drainFleetRequests: async () => {}},
                FleetManager             : {getTenantService: async () => ({})},
                closeObservedWorkAndPlane: async () => { fastEvents.push('close-plane') },
                console                  : {
                    log  : message => fastLogs.push(message),
                    error: message => fastErrors.push(message)
                },
                process                 : {exit: code => fastEvents.push(['exit', code])}
            });

        await fastShutdown('SIGTERM');
        expect(fastErrors).toEqual([]);
        expect(fastLogs.some(line => /continuity handoff sealed after \d+ ms \(budget 300 ms\); a successor rebinds the released origin/.test(line))).toBe(true);
        expect(fastEvents).toEqual(['close-unclean', 'close-plane', ['exit', 0]]);
    });

    test('transport listens before runtime payload inventory or recovery runs, and Starts stay fenced until recovery settles (#1198 AC-4)', async () => {
        const preBegin  = source.indexOf('    if (runtime.generation) {'),
              preEnd    = source.indexOf('    // Wire the cross-process boot-identity reader', preBegin),
              postBegin = source.indexOf('        const transportStartedAt = Date.now();'),
              postEnd   = source.indexOf('        // Seat-conflation honesty at boot:', postBegin);
        expect(preBegin).toBeGreaterThan(0);
        expect(postBegin).toBeGreaterThan(preEnd);
        expect(postEnd).toBeGreaterThan(postBegin);

        let releaseVerify, releaseRecover;
        const events    = [],
              logs      = [],
              admission = {
                  continuityPhase : 'ready',
                  proofTimeoutMs  : 5000,
                  closeUnclean    : async () => {},
                  continuityRecord: {handoffProved: true},
                  failRuntimeVerification() {
                      this.continuityPhase = 'unavailable';
                      events.push('fail-runtime-verify');
                  }
              },
              runtime   = {
                  generation: {id: 'a'.repeat(64)},
                  verify    : () => new Promise(resolve => {
                      events.push(['verify-start', admission.continuityPhase]);
                      releaseVerify = () => {
                          runtime.verified = runtime.generation;
                          events.push('verify-done');
                          resolve(runtime.generation);
                      };
                  })
              },
              lifecycle = {
                  openRuntimeCustody   : options => {
                      admission.continuityPhase = options?.awaitRecovery ? 'pending-recovery' : 'ready';
                      events.push(['open-custody', options]);
                  },
                  getRegistry          : () => ({admissionDirectory: () => '/tmp/custody'}),
                  getLaunchAdmission   : () => admission,
                  recoverRuntimeCustody: () => new Promise(resolve => {
                      events.push(['recover-start', Boolean(runtime.verified), admission.continuityPhase]);
                      releaseRecover = () => {
                          admission.continuityPhase = 'ready';
                          events.push('recover-done');
                          resolve([{agentId: 'seat', state: 'active', detail: null}]);
                      };
                  })
              },
              seams = {
                  AcpWakeService                : {beginShutdown() {}, createHttpHandler: () => null, resolveRoute: null, stopping: false},
                  createManifestAcpRouteResolver: () => () => null,
                  runtime,
                  lifecycle,
                  runtimeGenerationPin          : gen => gen,
                  createRetainedRuntimePrefetch : ({previous}) => {
                      events.push(['prefetch-retained', previous]);
                      return {release: async () => { events.push('release-prefetch') }}
                  },
                  startFleetBridgeServer: async () => {
                      events.push(['listen', Boolean(runtime.verified), admission.continuityPhase]);
                      return {address: () => ({port: 8083}), drainFleetRequests: async () => {}};
                  },
                  settleFleetBridge                    : async () => ({state: 'ready', port: 1, action: 'verified', publicKeySha256: '0123456789abcdef'}),
                  superviseFleetBridge                 : () => ({stop() {}}),
                  FLEET_BRIDGE_STATES                  : {READY: 'ready'},
                  neuralLinkConfig                     : {port: 1},
                  FleetManager                         : {wakeStateOptions:{wakeReceiverManifestPath:null},harnessAcquisitionStatusReader:null,getTenantService: async () => ({})},
                  AiConfig                             : {fleet: {openWorkWakes: false, bearerHandshake: false, bearer: 'supplied', harnessGenerations: {checkIntervalHours: 6}}},
                  wireFleetHarnessAcquisition          : () => ({stop() {}}),
                  planeClient                          : null,
                  planeCredential                      : null,
                  credentialChannel                    : null,
                  FleetRegistryService                 : {},
                  RequestContextService                : {run() {}},
                  wireFleetOpenWorkWakes               : () => null,
                  wireFleetOpenWorkSource              : () => ({}),
                  readGithubToken                      : () => null,
                  readPresence                         : async () => ({}),
                  assertFleetViewerMcAuthorizationClass: () => null,
                  eventFanout                          : {publishTopic() {}, dispose() {}},
                  seatStreamHub                        : {openStream() {}, destroy() {}},
                  bridgeDispatch                       : async () => ({}),
                  readPlaneAdmission                   : () => null,
                  recordOpenWorkPulse                  : () => {},
                  emitFleetTopic                       : topic => topics.push(topic),
                  formatFleetBootPhaseLine,
                  process                              : {on() {}},
                  console                              : {log: line => logs.push(line), warn() {}, error() {}},
                  port                                 : 8083,
                  bearerToken                          : 'fixture',
                  viewer                               : {agentIdentityNodeId: 'AGENT:tobiu'},
                  origins                              : []
              },
              run = new Function(...Object.keys(seams), `return (async () => { let retainedPrefetch = null, server, wakeRound, openWork, harnessAcquisition, nativeWakePump; ${source.slice(preBegin, preEnd)}\n${source.slice(postBegin, postEnd)} })()`);

        const
            topics  = [],
            running = run(...Object.values(seams));
        await Promise.resolve();
        await Promise.resolve();

        expect(events).toEqual([
            ['open-custody', {directory: '/tmp/custody', awaitRecovery: true}],
            ['prefetch-retained', null],
            ['listen', false, 'pending-recovery'],
            ['verify-start', 'pending-recovery']
        ]);
        expect(topics).toEqual([]);
        expect(logs.some(line => line.includes('[fleet] boot phase transport:'))).toBe(true);
        expect(logs.some(line => line.includes('[fleet] boot phase runtime verify:'))).toBe(false);
        expect(logs.some(line => line.includes('[fleet] boot phase recovery:'))).toBe(false);

        releaseVerify();
        await Promise.resolve();
        await Promise.resolve();

        expect(events).toEqual([
            ['open-custody', {directory: '/tmp/custody', awaitRecovery: true}],
            ['prefetch-retained', null],
            ['listen', false, 'pending-recovery'],
            ['verify-start', 'pending-recovery'],
            'verify-done',
            ['recover-start', true, 'pending-recovery']
        ]);
        expect(topics).toEqual([]);
        expect(logs.some(line => line.includes('[fleet] boot phase runtime verify:'))).toBe(true);
        expect(logs.some(line => line.includes('[fleet] boot phase recovery:'))).toBe(false);

        releaseRecover();
        await running;

        expect(admission.continuityPhase).toBe('ready');
        expect(topics).toEqual(['roster']);
        expect(logs.some(line => line.includes('[fleet] boot phase recovery:'))).toBe(true);

        events.length = 0;
        logs.length   = 0;
        topics.length = 0;
        runtime.verified = null;
        runtime.verify   = async () => {
            throw Object.assign(new Error('digest mismatch'), {code: 'runtime-integrity-failed'});
        };
        await run(...Object.values(seams));
        expect(admission.continuityPhase).toBe('unavailable');
        expect(events).toContain('release-prefetch');
        expect(events).toContain('fail-runtime-verify');
        expect(topics).toEqual(['roster']);
        expect(logs.some(line => line.includes('[fleet] boot phase runtime verify:') && line.includes('failed: runtime-integrity-failed'))).toBe(true);
        expect(logs.some(line => line.includes('[fleet] boot phase recovery: 0 ms (skipped: runtime verification failed)'))).toBe(true);
        expect(source).toContain('wakeRoutes.readRotationRoutes');
    });

    test('devFleetServer push emitters classify pulse transitions, mutating bridge verbs, and bridgeSupervisor changes without chattering on idle reads (#1865)', async () => {
        // 1. didOpenWorkPulseMutate: cold snapshot, identical idle pulse, new transition, coverage shift.
        const p1 = didOpenWorkPulseMutate({
            observedAt : '2026-11-19T21:30:00.000Z',
            coverage   : 'complete',
            reason     : null,
            snapshot   : {rows: []},
            transitions: []
        }, null);
        expect(p1.changed).toBe(true);

        const p2 = didOpenWorkPulseMutate({
            observedAt : '2026-11-19T21:31:00.000Z',
            coverage   : 'complete',
            reason     : null,
            snapshot   : {rows: []},
            transitions: [{pulse: '2026-11-19T21:20:00.000Z', kind: 'ci'}]
        }, p1.next);
        expect(p2.changed).toBe(false);

        const p3 = didOpenWorkPulseMutate({
            observedAt : '2026-11-19T21:32:00.000Z',
            coverage   : 'complete',
            reason     : null,
            snapshot   : {rows: []},
            transitions: [{pulse: '2026-11-19T21:32:00.000Z', kind: 'verdict'}]
        }, p2.next);
        expect(p3.changed).toBe(true);

        const p4 = didOpenWorkPulseMutate({
            observedAt : '2026-11-19T21:33:00.000Z',
            coverage   : 'partial',
            reason     : 'seat missed',
            snapshot   : {rows: []},
            transitions: []
        }, p3.next);
        expect(p4.changed).toBe(true);

        // 2. topicsForFleetMethod + createBridgeTopicDispatch: read-observe stays silent; roster & mailbox writes emit + invalidate.
        expect(topicsForFleetMethod('fleetOpenWork')).toEqual([]);
        expect(topicsForFleetMethod('fleetRoster')).toEqual([]);
        expect(topicsForFleetMethod('getSeatWindowState')).toEqual([]);
        expect(topicsForFleetMethod('startAgent')).toEqual(['roster']);
        expect(topicsForFleetMethod('setSeatSleep')).toEqual(['roster']);
        expect(topicsForFleetMethod('setSeatWindowTarget')).toEqual(['roster']);
        expect(topicsForFleetMethod('adoptSeatWindowTarget')).toEqual(['roster']);
        expect(topicsForFleetMethod('applySeatWindowTarget')).toEqual(['roster']);
        expect(topicsForFleetMethod('transitionOwnTask')).toEqual(['questions', 'activity']);

        const emitted       = [];
        let   invalidations = 0;
        const wrapped       = createBridgeTopicDispatch({
            dispatch           : async req => ({ok: req.method !== 'broken', result: {}}),
            emitTopic          : topic => emitted.push(topic),
            invalidateQuestions: () => { invalidations++; }
        });

        await wrapped({method: 'fleetOpenWork'});
        await wrapped({method: 'startAgent'});
        await wrapped({method: 'transitionOwnTask'});
        await wrapped({method: 'broken'});

        expect(emitted).toEqual(['roster', 'questions', 'activity']);
        expect(invalidations).toBe(1);

        // 3. devFleetServer forwards the armed planeFleet probe through startFleetBridgeServer.readPlaneAdmission.
        expect(source).toMatch(/readPlaneAdmission\s*=\s*\(\)\s*=>\s*FleetControlBridge\.planeFleet\?\.probe\(\)\s*\?\?\s*null;/);
        expect(source).toMatch(/startFleetBridgeServer\(\{[\s\S]*?\breadPlaneAdmission,/);

        // 4. createPresenceStateOptions wires late presence recovery to a 'roster' fleet-topic frame on SSE streams.
        expect(source).toContain('FleetManager.presenceStateOptions = createPresenceStateOptions({readPresence, emitTopic: emitFleetTopic});');

        const
            fanout = createFleetWakeFanout({logger: {info() {}, warn() {}, error() {}}, heartbeatMs: 0}),
            chunks = [],
            res    = {
                writableLength: 0,
                writeHead() {},
                write(chunk) { chunks.push(chunk) },
                on() {},
                end() {},
                destroy() {}
            };

        fanout.registerStream('@viewer', res);

        const presenceOptions = createPresenceStateOptions({
            readPresence: async () => ({agents: []}),
            emitTopic   : (topic, observedAt) => fanout.publishTopic('@viewer', {topic, observedAt})
        });

        presenceOptions.onLatePresence({generatedAt: '2026-12-06T23:55:00.000Z', agents: []}, 1_796_598_900_000);
        presenceOptions.onLatePresence({agents: []}, Date.parse('2026-12-06T23:56:00.000Z'));

        const frames = chunks
            .filter(chunk => chunk.startsWith('event: fleet-topic\n'))
            .map(chunk => JSON.parse(chunk.split('\ndata: ')[1].trim()));

        expect(frames).toEqual([
            {topic: 'roster', revision: 1, observedAt: '2026-12-06T23:55:00.000Z', changed: true},
            {topic: 'roster', revision: 2, observedAt: '2026-12-06T23:56:00.000Z', changed: true}
        ]);
        fanout.dispose();
    });

    test('didOpenWorkPulseMutate detects non-transition projection mutations and stays silent on observedAt-only steady pulses (#2178)', () => {
        const makeRow = (overrides = {}) => ({
            key            : 'neomjs/neo-agent-brain#2174',
            repo           : 'neomjs/neo-agent-brain',
            number         : 2174,
            head           : '528b685f339959bbe9e81f56db36dae0f5d64a2e',
            ci             : 'green',
            verdict        : 'APPROVED',
            mergeable      : 'UNKNOWN',
            mergeState     : 'CLEAN',
            draft          : false,
            partial        : false,
            title          : 'feat(fleet): hook approval',
            requested      : [],
            reviews        : [{reviewer: '@neo-gpt-euclid', state: 'APPROVED', onHead: true}],
            opinions       : [{reviewer: '@neo-gpt-euclid', state: 'APPROVED', onHead: true, at: '2026-12-07T04:41:06Z'}],
            blockedTargets : [],
            targetsComplete: true,
            observedAt     : '2026-12-07T04:45:18.573Z',
            ...overrides
        });
        const makeState = ({observedAt, rows, seatReads = {}, transitions = []}) => ({
            observedAt,
            coverage: 'complete',
            reason  : null,
            detail  : null,
            snapshot: {rows},
            seatReads,
            transitions
        });

        const s1 = didOpenWorkPulseMutate(makeState({
            observedAt: '2026-12-07T04:45:18.573Z',
            rows      : {
                'neomjs/neo-agent-brain#2174'      : makeRow(),
                'neomjs/neo-agent-institution#1164': makeRow({key: 'neomjs/neo-agent-institution#1164', repo: 'neomjs/neo-agent-institution', number: 1164, mergeable: 'MERGEABLE'})
            },
            seatReads : {'@neo-gemini-maryam': {observedAt: '2026-12-07T04:45:18.573Z', credentialRefusal: null, tokenExpiresAt: null}}
        }), null);
        expect(s1.changed).toBe(true);

        // 1. Steady-state pulse: only observedAt stamps and key insertion order change -> must NOT emit.
        const sIdle = didOpenWorkPulseMutate(makeState({
            observedAt: '2026-12-07T04:46:00.000Z',
            rows      : {
                'neomjs/neo-agent-institution#1164': makeRow({key: 'neomjs/neo-agent-institution#1164', repo: 'neomjs/neo-agent-institution', number: 1164, mergeable: 'MERGEABLE', observedAt: '2026-12-07T04:46:00.000Z'}),
                'neomjs/neo-agent-brain#2174'      : makeRow({observedAt: '2026-12-07T04:46:00.000Z'})
            },
            seatReads : {'@neo-gemini-maryam': {observedAt: '2026-12-07T04:46:00.000Z', credentialRefusal: null, tokenExpiresAt: null}}
        }), s1.next);
        expect(sIdle.changed).toBe(false);

        // 2. Mergeability recovery (UNKNOWN -> MERGEABLE) with zero transitions -> MUST emit.
        const sMergeable = didOpenWorkPulseMutate(makeState({
            observedAt: '2026-12-07T04:46:18.574Z',
            rows      : {
                'neomjs/neo-agent-brain#2174'      : makeRow({mergeable: 'MERGEABLE', observedAt: '2026-12-07T04:46:18.574Z'}),
                'neomjs/neo-agent-institution#1164': makeRow({key: 'neomjs/neo-agent-institution#1164', repo: 'neomjs/neo-agent-institution', number: 1164, mergeable: 'MERGEABLE', observedAt: '2026-12-07T04:46:18.574Z'})
            },
            seatReads : {'@neo-gemini-maryam': {observedAt: '2026-12-07T04:46:18.574Z', credentialRefusal: null, tokenExpiresAt: null}}
        }), sIdle.next);
        expect(sMergeable.changed).toBe(true);

        // 3. Other non-transition projection mutations: blockedTargets, targetsComplete, draft, mergeState, row vanish, seatReads refusal & token expiry.
        const sBlocked = didOpenWorkPulseMutate(makeState({
            observedAt: '2026-12-07T04:47:18.000Z',
            rows      : {
                'neomjs/neo-agent-brain#2174'      : makeRow({mergeable: 'MERGEABLE', blockedTargets: ['neomjs/neo-agent-brain#2170'], observedAt: '2026-12-07T04:47:18.000Z'}),
                'neomjs/neo-agent-institution#1164': makeRow({key: 'neomjs/neo-agent-institution#1164', repo: 'neomjs/neo-agent-institution', number: 1164, mergeable: 'MERGEABLE', observedAt: '2026-12-07T04:47:18.000Z'})
            },
            seatReads : {'@neo-gemini-maryam': {observedAt: '2026-12-07T04:47:18.000Z', credentialRefusal: null, tokenExpiresAt: null}}
        }), sMergeable.next);
        expect(sBlocked.changed).toBe(true);

        const sTargets = didOpenWorkPulseMutate(makeState({
            observedAt: '2026-12-07T04:47:48.000Z',
            rows      : {
                'neomjs/neo-agent-brain#2174'      : makeRow({mergeable: 'MERGEABLE', blockedTargets: ['neomjs/neo-agent-brain#2170'], targetsComplete: false, observedAt: '2026-12-07T04:47:48.000Z'}),
                'neomjs/neo-agent-institution#1164': makeRow({key: 'neomjs/neo-agent-institution#1164', repo: 'neomjs/neo-agent-institution', number: 1164, mergeable: 'MERGEABLE', observedAt: '2026-12-07T04:47:48.000Z'})
            },
            seatReads : {'@neo-gemini-maryam': {observedAt: '2026-12-07T04:47:48.000Z', credentialRefusal: null, tokenExpiresAt: null}}
        }), sBlocked.next);
        expect(sTargets.changed).toBe(true);

        const sDraftAndMergeState = didOpenWorkPulseMutate(makeState({
            observedAt: '2026-12-07T04:48:18.000Z',
            rows      : {
                'neomjs/neo-agent-brain#2174'      : makeRow({mergeable: 'MERGEABLE', blockedTargets: ['neomjs/neo-agent-brain#2170'], targetsComplete: false, draft: true, mergeState: 'BLOCKED', observedAt: '2026-12-07T04:48:18.000Z'}),
                'neomjs/neo-agent-institution#1164': makeRow({key: 'neomjs/neo-agent-institution#1164', repo: 'neomjs/neo-agent-institution', number: 1164, mergeable: 'MERGEABLE', observedAt: '2026-12-07T04:48:18.000Z'})
            },
            seatReads : {'@neo-gemini-maryam': {observedAt: '2026-12-07T04:48:18.000Z', credentialRefusal: null, tokenExpiresAt: null}}
        }), sTargets.next);
        expect(sDraftAndMergeState.changed).toBe(true);

        const sVanished = didOpenWorkPulseMutate(makeState({
            observedAt: '2026-12-07T04:49:18.000Z',
            rows      : {
                'neomjs/neo-agent-brain#2174': makeRow({mergeable: 'MERGEABLE', blockedTargets: ['neomjs/neo-agent-brain#2170'], targetsComplete: false, draft: true, mergeState: 'BLOCKED', observedAt: '2026-12-07T04:49:18.000Z'})
            },
            seatReads : {'@neo-gemini-maryam': {observedAt: '2026-12-07T04:49:18.000Z', credentialRefusal: null, tokenExpiresAt: null}}
        }), sDraftAndMergeState.next);
        expect(sVanished.changed).toBe(true);

        const sSeatRefusal = didOpenWorkPulseMutate(makeState({
            observedAt: '2026-12-07T04:50:18.000Z',
            rows      : {
                'neomjs/neo-agent-brain#2174': makeRow({mergeable: 'MERGEABLE', blockedTargets: ['neomjs/neo-agent-brain#2170'], targetsComplete: false, draft: true, mergeState: 'BLOCKED', observedAt: '2026-12-07T04:50:18.000Z'})
            },
            seatReads : {'@neo-gemini-maryam': {observedAt: '2026-12-07T04:50:18.000Z', credentialRefusal: {surface: 'forge', cause: 'expired', verdict: 'refused', status: 401, reason: 'Bad credentials'}, tokenExpiresAt: null}}
        }), sVanished.next);
        expect(sSeatRefusal.changed).toBe(true);

        const sTokenExpiry = didOpenWorkPulseMutate(makeState({
            observedAt: '2026-12-07T04:51:18.000Z',
            rows      : {
                'neomjs/neo-agent-brain#2174': makeRow({mergeable: 'MERGEABLE', blockedTargets: ['neomjs/neo-agent-brain#2170'], targetsComplete: false, draft: true, mergeState: 'BLOCKED', observedAt: '2026-12-07T04:51:18.000Z'})
            },
            seatReads : {'@neo-gemini-maryam': {observedAt: '2026-12-07T04:51:18.000Z', credentialRefusal: {surface: 'forge', cause: 'expired', verdict: 'refused', status: 401, reason: 'Bad credentials'}, tokenExpiresAt: '2026-12-31T00:00:00Z'}}
        }), sSeatRefusal.next);
        expect(sTokenExpiry.changed).toBe(true);
    });
});
