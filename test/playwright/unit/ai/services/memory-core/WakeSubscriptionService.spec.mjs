import {setup} from '../../../../setup.mjs';

const appName = 'WakeSubscriptionServiceTest';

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

import {test, expect} from '@playwright/test';
import crypto         from 'crypto';
import fs             from 'fs-extra';
import os             from 'os';
import path           from 'path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';

// Stub Neo.get to keep data-record boot behavior from masking wake-subscription coverage.
// The setup regression is outside this spec's delivery contract.
if (!Neo.get) Neo.get = () => null;

import RequestContextService, {normalizeUserId} from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import {buildWakeReceiverManifest}              from '../../../../../../ai/daemons/wake/buildReceiverManifest.mjs';
import {readWakeDelivery}                       from '../../../../../../ai/services/memory-core/wakeDeliveryReader.mjs';

import {createHostWhoIsOnlineReader}       from '../../../../../../ai/services/fleet/hostWhoIsOnlineReader.mjs';
import {readFleetPresenceSnapshot}         from '../../../../../../ai/services/fleet/fleetPresenceStateAdapter.mjs';
import {createFleetWakeRoutesSource}       from '../../../../../../ai/services/fleet/fleetWakeRoutesSource.mjs';
import {createPlaneWakeObservationsReader} from '../../../../../../ai/services/fleet/planeWakeIdentitiesReader.mjs';

function buildAdmittedFamilySource(entries = []) {
    return {
        state : 'available',
        roster: {
            version: 1,
            seats  : entries.map((entry, index) => ({
                identityId     : entry.id,
                provider       : 'github',
                providerBaseUrl: 'https://api.github.com',
                providerUserId : String(entry.providerUserId ?? (8000 + index)),
                login          : entry.id.replace(/^@/, ''),
                initialFamily  : entry.family,
                initialSince   : 10
            }))
        }
    };
}

// The per-machine receiver address a real boot envelope supplies. No committed file can hold it,
// which is why bootstrap derives the transport but must be GIVEN the address.
const BOOT_URL = 'http://host.docker.internal:3199/wake';

test.describe('Neo.ai.services.memory-core.WakeSubscriptionService', () => {
    test.describe.configure({mode: 'serial'});
    let WakeSubscriptionService, GraphService, LifecycleService, CoalescingEngineService,
        WebhookDeliveryService, callTool, originalAutoSave, originalWebhookDeliver, AiConfig;

    test.beforeAll(async () => {
        // Isolation is by construction: `storagePaths.graph` resolves `graphTest` (`:memory:`) and
        // `collections.*` resolve to per-process randomized `test-*` names under `UNIT_TEST_MODE`.
        GraphService            = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        WakeSubscriptionService = (await import('../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs')).default;
        // The window assertions read the resolved leaves rather than restating literals, so a
        // deployment override moves the fixture with the config instead of falsifying it.
        // The canonical committed template, never the repo-local ignored overlay: a test that
        // asserts against the overlay would pass or fail on one machine's uncommitted edits.
        AiConfig                = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        CoalescingEngineService = (await import('../../../../../../ai/services/memory-core/CoalescingEngineService.mjs')).default;
        WebhookDeliveryService  = (await import('../../../../../../ai/services/memory-core/WebhookDeliveryService.mjs')).default;
        LifecycleService        = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        ({callTool}             = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs'));

        const GraphMaintenanceService = (await import('../../../../../../ai/services/graph/GraphMaintenanceService.mjs')).default;
        globalThis.GraphMaintenanceService = GraphMaintenanceService;

        const { TestLifecycleHelper } = await import('./util.mjs');
        await TestLifecycleHelper.cleanupGraphService(GraphService, LifecycleService, null, fs, 'clear');

        if (!LifecycleService._initPromise) { await LifecycleService.initAsync(); } else { await LifecycleService.ready(); }

        originalAutoSave         = GraphService.db.autoSave;
        GraphService.db.autoSave = true;
        originalWebhookDeliver   = WebhookDeliveryService.deliver;
    });

    test.afterAll(async () => {
        const { cleanupChromaManager, TestLifecycleHelper } = await import('./util.mjs');
        await cleanupChromaManager();
        GraphService.db.autoSave = originalAutoSave;
        WebhookDeliveryService.deliver = originalWebhookDeliver;
        await TestLifecycleHelper.cleanupGraphService(GraphService, LifecycleService, null, fs, 'clear');
    });

    test.beforeEach(async () => {
        if (GraphService.db) {
            GraphService.db.nodes.clear();
            GraphService.db.edges.clear();
            GraphService.db.vicinityLoadedNodes.clear();

            if (GraphService.db.storage?.db) {
                await GraphService.db.storage.clear();
                GraphService.db.storage.db.exec('DELETE FROM GraphLog');
            }
        }

        // Symmetric afterEach via beforeEach idempotence: also clear the in-memory cache
        // (per `feedback_symmetric_spec_cleanup.md` — Playwright fullyParallel can interleave
        // sibling specs in the same worker, so cross-singleton state must be reset).
        WakeSubscriptionService.subscriptionCache.clear();
        WakeSubscriptionService.liveCursor = 0;
        WakeSubscriptionService.familySourceReader = null;
        CoalescingEngineService.configure(AiConfig.orchestrator.wakeDispatch);
        WebhookDeliveryService.configure(AiConfig.orchestrator.wakeDispatch);

        GraphService.upsertNode({id: '@alice', type: 'AGENT', name: 'Alice', properties: {}});
        GraphService.upsertNode({id: '@bob',   type: 'AGENT', name: 'Bob',   properties: {}});
        GraphService.upsertNode({
            id        : 'AGENT:*',
            type      : 'BroadcastSentinel',
            name      : 'Broadcast',
            properties: {accountType: 'sentinel'}
        });
    });

    test.afterEach(async () => {
        WakeSubscriptionService.subscriptionCache.clear();
        WakeSubscriptionService.liveCursor = 0;
        WakeSubscriptionService.familySourceReader = null;
    });

    function insertDurableSubscription({
        subscriptionId = `WAKE_SUB:${crypto.randomUUID()}`,
        owner = '@alice',
        trigger = 'SENT_TO_ME',
        filters = {},
        // Defaults to the DERIVED shape, because that is what bootstrap now produces and what a
        // post-migration plane stores. Specs that need the legacy transport pass it explicitly.
        harnessTarget = 'a2a-webhook',
        harnessTargetMetadata = {appName: 'Codex', url: BOOT_URL},
        status = 'active',
        createdAt = '2026-05-04T20:00:00.000Z',
        updatedAt = createdAt
    } = {}) {
        const sqlite = GraphService.db.storage.db;
        const node   = {
            id        : subscriptionId,
            label     : 'WAKE_SUBSCRIPTION',
            properties: {
                agentIdentity: owner,
                trigger,
                filters,
                harnessTarget,
                harnessTargetMetadata,
                createdAt,
                updatedAt,
                userId       : owner,
                sharedEntity : false,
                status
            }
        };
        const edgeId = `EDGE:${crypto.randomUUID()}`;
        const edge   = {
            id        : edgeId,
            source    : owner,
            target    : subscriptionId,
            type      : 'SUBSCRIBES_TO',
            properties: {
                weight: 1,
                userId: owner
            }
        };

        sqlite.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)').run(subscriptionId, owner, JSON.stringify(node));
        sqlite.prepare('INSERT INTO Edges (id, user_id, source, target, type, data) VALUES (?, ?, ?, ?, ?, ?)')
            .run(edgeId, owner, owner, subscriptionId, 'SUBSCRIBES_TO', JSON.stringify(edge));

        return {subscriptionId, edgeId};
    }

    function appendTaskEvent({
        eventId = `task-event-${crypto.randomUUID()}`,
        taskId = 'MSG:TASK-TYPED',
        previousState = 'Submitted',
        newState = 'Working',
        originator = '@bob',
        assignee = '@alice',
        assignmentAuthority = 'memory-core.v1',
        lastModifiedAt = '2026-07-12T20:01:02.003Z'
    } = {}) {
        return GraphService.db.storage.appendGraphLogEvent({
            entityId : taskId,
            eventId,
            eventType: 'task_state_changed',
            payload  : {
                schemaVersion: 'task-state-change.v1',
                taskId,
                previousState,
                newState,
                originator,
                assignee,
                assignmentAuthority,
                lastModifiedAt
            }
        })
    }

    // -----------------------------------------------------------------------------
    // bootstrap
    // -----------------------------------------------------------------------------

    test.describe('bootstrap', () => {
        test('creates new subscription from identity template, DERIVING the transport over a stale one', async () => {
            // The template deliberately still declares `bridge-daemon`, because that is the live
            // shape: cleaning the seed in `identityRoots.mjs` does not rewrite `subscriptionTemplate`
            // on nodes already persisted in a graph. Deriving — rather than trusting a cleaned
            // template — is what makes bootstrap arm a seat on a plane that already has the stale
            // value stored. Reading the template would reproduce the original defect on every
            // existing deployment while passing on a fresh one.
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        filters              : {priority: 'high'},
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                // `overrideMetadata` is the boot envelope's channel. The receiver URL is per-machine
                // and reaches bootstrap only this way — no committed file can hold it.
                const res = await WakeSubscriptionService.manage({
                    action          : 'bootstrap',
                    overrideMetadata: {url: BOOT_URL, adapter: 'osascript'}
                });
                expect(res.status).toBe('created');
                expect(res.subscriptionId).toMatch(/^WAKE_SUB:[0-9a-f-]{36}$/);

                // The whole point: NOT the template's 'bridge-daemon'. That target is withdrawn by
                // `buildReceiverManifest`, so a row minted from it can never become a route.
                expect(res.harnessTarget).toBe('a2a-webhook');

                const node = GraphService.db.nodes.get(res.subscriptionId);
                expect(node.properties.trigger).toBe('SENT_TO_ME');
                expect(node.properties.filters.priority).toBe('high');
                expect(node.properties.harnessTarget).toBe('a2a-webhook');
                // GUI hints from the template survive — they are policy, not transport.
                expect(node.properties.harnessTargetMetadata.appName).toBe('Antigravity');
                // And the key the template could never carry is minted on this branch.
                expect(node.properties.harnessTargetMetadata.signingKey).toMatch(/^[0-9a-f]{64}$/);
            });
        });

        test('a seat carrying a legacy transport gets a SECOND row, and the legacy one is never retired', async () => {
            // The migration end-state, pinned because the mechanism is counter-intuitive and my PR
            // body first described it wrongly. `_reconcileDuplicateSubscriptions` groups by canonical
            // route key, and `_buildSubscriptionRouteKey` includes `harnessTarget` verbatim — so a
            // stored `bridge-daemon` row and a derived `a2a-webhook` row are two singleton groups and
            // neither is ever N-1'd. There is no self-heal. What neutralizes the legacy row is the
            // manifest builder, which withdraws that target with a named reason; nothing retires it.
            //
            // Asserted rather than narrated so nobody can "fix" this back into a self-heal claim: the
            // reconciler's route-key grouping is what protects legitimate multi-route seats, and
            // blanket-retiring non-deliverable targets would destroy Shape C setups.
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        filters              : {},
                        harnessTargetMetadata: {appName: 'Antigravity'}
                    }
                }
            });

            const legacy = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:legacy-uuid',
                owner                : '@alice',
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {appName: 'Antigravity'}
            });

            const readStatus = id => JSON.parse(
                GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data
            ).properties.status;

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({
                    action          : 'bootstrap',
                    overrideMetadata: {url: BOOT_URL, adapter: 'osascript'}
                });

                // A second row is minted: the derived route tuple cannot match the stored one.
                expect(res.status).toBe('created');
                expect(res.subscriptionId).not.toBe(legacy.subscriptionId);
                expect(res.harnessTarget).toBe('a2a-webhook');

                // And the legacy row is STILL ACTIVE — not retired, on this boot or any later one.
                // It stays visible as `active` on lifecycle surfaces while being unpublishable.
                expect(readStatus(legacy.subscriptionId)).toBe('active');

                // A second bootstrap changes nothing: reconcile still sees two singleton groups.
                const again = await WakeSubscriptionService.manage({
                    action          : 'bootstrap',
                    overrideMetadata: {url: BOOT_URL, adapter: 'osascript'}
                });

                expect(again.subscriptionId).toBe(res.subscriptionId);
                expect(readStatus(legacy.subscriptionId)).toBe('active');
            });
        });

        test('without a receiver URL it REFUSES by name instead of minting a dark row', async () => {
            // The behaviour change that matters most on a live plane, and it is a refusal rather
            // than an arming. Before, bootstrap read `bridge-daemon` off the template, minted a row
            // the manifest builder withdraws by design, and returned `status: 'created'` — a silent
            // false success that left the seat reading `active` while unreachable.
            //
            // Now the derived target reaches `subscribe()`'s Shape-B validation, which names the one
            // input nothing supplies yet: the per-machine receiver URL. A named refusal the boot
            // path logs beats a success that arms nobody — and it is why this ticket's remaining
            // half is "where does the URL come from", not "why is the seat dark".
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        filters              : {priority: 'high'},
                        harnessTargetMetadata: {appName: 'Claude', tabShortcut: '3', focusSeedKey: 'space'}
                    }
                }
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await expect(WakeSubscriptionService.manage({action: 'bootstrap'}))
                    .rejects.toThrow(/requires harnessTargetMetadata\.url/);

                // And it left nothing behind — a refusal that half-created a row would be worse
                // than the silent success it replaces.
                const owned = Object.values(GraphService.db.nodes.items || {})
                    .filter(n => n.label === 'WAKE_SUBSCRIPTION' && n.properties?.agentIdentity === '@alice');
                expect(owned).toEqual([]);
            });
        });

        test('the bootstrapped row is one the manifest builder accepts — the two agree by construction', async () => {
            // Cross-side agreement, asserted rather than assumed: bootstrap's output must be a row
            // `buildWakeReceiverManifest` will publish. Before this, bootstrap minted `bridge-daemon`
            // rows the builder withdraws by design — success on one side, refusal on the other, and
            // nothing compared them.
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        filters              : {priority: 'high'},
                        harnessTargetMetadata: {appName: 'Claude', tabShortcut: '3', focusSeedKey: 'space'}
                    }
                }
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({
                          action          : 'bootstrap',
                          overrideMetadata: {url: BOOT_URL, adapter: 'tmux', tmuxSession: 'spec'}
                      }),
                      node = GraphService.db.nodes.get(res.subscriptionId);

                const record = {
                    id                   : res.subscriptionId,
                    agentIdentity        : '@alice',
                    status               : 'active',
                    harnessTarget        : node.properties.harnessTarget,
                    harnessTargetMetadata: node.properties.harnessTargetMetadata
                };

                const {manifest, skipped} = buildWakeReceiverManifest({
                    subscriptions : [record],
                    callerIdentity: '@alice'
                });

                expect(Object.keys(manifest.routes)).toContain(res.subscriptionId);
                expect(skipped).toEqual([]);
            });
        });

        test('bootstraps a volatile HarnessPresence overlay from boot address metadata (#12422)', async () => {
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({
                    action          : 'bootstrap',
                    bootId          : 'boot-addressed',
                    pid             : 12345,
                    now             : '2026-06-04T00:00:00.000Z',
                    overrideMetadata: {
                        instanceAddress: '/Users/example/.antigravity-instances/Neo',
                        addressType    : 'userDataDir',
                        // A real boot envelope for a deliverable route carries the receiver URL
                        // alongside the instance tuple; the derived Shape-B target requires it.
                        url            : BOOT_URL
                    },
                    presence: {
                        state       : 'idle',
                        wakePolicy  : 'immediate',
                        capabilities: ['turn/start']
                    }
                });

                const presenceNode = GraphService.db.nodes.get('HARNESS_PRESENCE:@alice:boot-addressed');
                expect(presenceNode.label).toBe('HARNESS_PRESENCE');
                expect(presenceNode.properties.agentIdentity).toBe('@alice');
                expect(presenceNode.properties.subscriptionId).toBe(res.subscriptionId);
                expect(presenceNode.properties.state).toBe('idle');
                expect(presenceNode.properties.wakePolicy).toBe('immediate');
                expect(presenceNode.properties.source).toBe('mcp-client');
                expect(presenceNode.properties.instanceAddress).toBe('/Users/example/.antigravity-instances/Neo');
                expect(presenceNode.properties.addressType).toBe('userDataDir');
                expect(presenceNode.properties.pid).toBe(12345);
                expect(presenceNode.properties.bootId).toBe('boot-addressed');
                expect(presenceNode.properties.lastSeenAt).toBe('2026-06-04T00:00:00.000Z');
                expect(presenceNode.properties.freshUntil).toBe('2026-06-04T00:05:00.000Z');
                expect(presenceNode.properties.expiresAt).toBe('2026-06-04T00:10:00.000Z');
                expect(presenceNode.properties.capabilities).toEqual(['turn/start']);
            });
        });

        test('returns existing subscription if it matches template (idempotent)', async () => {
            // Give Alice a template
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const first = await WakeSubscriptionService.manage({action: 'bootstrap', overrideMetadata: {url: BOOT_URL}});
                expect(first.status).toBe('created');

                const second = await WakeSubscriptionService.manage({action: 'bootstrap', overrideMetadata: {url: BOOT_URL}});
                expect(second.status).toBe('existing');
                expect(second.subscriptionId).toBe(first.subscriptionId);
            });
        });

        test('bootId mismatch plus dead pid retires stale HarnessPresence before upsert (#12422)', async () => {
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            GraphService.upsertNode({
                id        : 'HARNESS_PRESENCE:@alice:old-boot',
                type      : 'HARNESS_PRESENCE',
                name      : 'HarnessPresence @alice',
                properties: {
                    agentIdentity : '@alice',
                    subscriptionId: 'WAKE_SUB:old',
                    state         : 'idle',
                    wakePolicy    : 'immediate',
                    source        : 'mcp-client',
                    bootId        : 'old-boot',
                    pid           : 999999,
                    lastSeenAt    : '2026-06-04T00:00:00.000Z',
                    expiresAt     : '2026-06-04T00:10:00.000Z',
                    status        : 'active'
                }
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.manage({
                    action          : 'bootstrap',
                    overrideMetadata: {url: BOOT_URL},
                    bootId          : 'new-boot',
                    now             : '2026-06-04T00:01:00.000Z',
                    pid             : process.pid
                });
            });

            const oldPresence = GraphService.db.nodes.get('HARNESS_PRESENCE:@alice:old-boot');
            const newPresence = GraphService.db.nodes.get('HARNESS_PRESENCE:@alice:new-boot');

            expect(oldPresence.properties.status).toBe('retired');
            expect(oldPresence.properties.retireReason).toBe('boot-mismatch-pid-dead');
            expect(newPresence.properties.status).toBe('active');
        });

        test('TTL backstop retires HarnessPresence even without a pid (#12422)', async () => {
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            GraphService.upsertNode({
                id        : 'HARNESS_PRESENCE:@alice:expired-boot',
                type      : 'HARNESS_PRESENCE',
                name      : 'HarnessPresence @alice',
                properties: {
                    agentIdentity : '@alice',
                    subscriptionId: 'WAKE_SUB:expired',
                    state         : 'idle',
                    wakePolicy    : 'immediate',
                    source        : 'mcp-client',
                    bootId        : 'expired-boot',
                    lastSeenAt    : '2026-06-04T00:00:00.000Z',
                    expiresAt     : '2026-06-04T00:10:00.000Z',
                    status        : 'active'
                }
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.manage({
                    action          : 'bootstrap',
                    overrideMetadata: {url: BOOT_URL},
                    bootId          : 'ttl-boot',
                    now             : '2026-06-04T00:11:00.000Z',
                    pid             : process.pid
                });
            });

            const expiredPresence = GraphService.db.nodes.get('HARNESS_PRESENCE:@alice:expired-boot');
            expect(expiredPresence.properties.status).toBe('retired');
            expect(expiredPresence.properties.retireReason).toBe('ttl-expired');
        });

        test('recovers template from durable AgentIdentity row when cache is stale', async () => {
            GraphService.upsertNode({
                id        : '@neo-gpt-euclid',
                type      : 'AgentIdentity',
                name      : 'Codex',
                properties: {
                    displayName         : 'Codex',
                    modelFamily         : 'gpt',
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        filters              : {priority: 'high'},
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: {
                            adapter     : 'osascript',
                            appName     : 'Codex',
                            tabShortcut : null,
                            focusSeedKey: 'r'
                        }
                    }
                }
            });

            const cachedIdentity = GraphService.db.nodes.get('@neo-gpt-euclid');
            cachedIdentity.properties = {
                displayName: 'Codex stripped cache stub'
            };

            await RequestContextService.run({agentIdentityNodeId: '@neo-gpt-euclid'}, async () => {
                const res = await WakeSubscriptionService.manage({action: 'bootstrap', overrideMetadata: {url: BOOT_URL}});
                expect(res.status).toBe('created');
                // Recovered from the durable row, but the transport is still derived — the durable
                // template's stale 'bridge-daemon' is read for policy and ignored for transport.
                expect(res.harnessTarget).toBe('a2a-webhook');

                const subscriptionNode = GraphService.db.nodes.get(res.subscriptionId);
                expect(subscriptionNode.properties.trigger).toBe('SENT_TO_ME');
                expect(subscriptionNode.properties.filters.priority).toBe('high');
                expect(subscriptionNode.properties.harnessTargetMetadata.adapter).toBe('osascript');
                expect(subscriptionNode.properties.harnessTargetMetadata.appName).toBe('Codex');
                expect(subscriptionNode.properties.harnessTargetMetadata.focusSeedKey).toBe('r');

                const hydratedIdentity = GraphService.db.nodes.get('@neo-gpt-euclid');
                expect(hydratedIdentity.properties.subscriptionTemplate.filters.priority).toBe('high');
                expect(hydratedIdentity.properties.subscriptionTemplate.harnessTargetMetadata.adapter).toBe('osascript');
                expect(hydratedIdentity.properties.subscriptionTemplate.harnessTargetMetadata.appName).toBe('Codex');
                expect(hydratedIdentity.properties.subscriptionTemplate.harnessTargetMetadata.focusSeedKey).toBe('r');
            });
        });

        test('throws error if identity has no template', async () => {
            // Bob has no template
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
                await expect(WakeSubscriptionService.manage({ action: 'bootstrap' }))
                    .rejects.toThrow("Cannot bootstrap subscription: no subscriptionTemplate found on AgentIdentity '@bob'.");
            });
        });

        // ------------------------------------------------------------------------
        // Cross-session duplicate-accumulation reconciler
        // ------------------------------------------------------------------------

        test('reconciles duplicate active subscriptions at bootstrap, keeping newest (#11182)', async () => {
            // Give Alice a template
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            // Seed 2 active subscriptions for @alice with identical route-tuple but
            // different creation times; only the newest route should remain active.
            // Seeded in the post-derivation shape so this test measures what it is named for —
            // duplicate reconciliation — rather than incidentally measuring route matching. A
            // seat whose stored rows still carry the old transport is a different case: those rows
            // land in a different route group and are never reconciled, pinned by the legacy-transport
            // bootstrap test above.
            const seededRoute = {harnessTarget: 'a2a-webhook', harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL}};

            const older = insertDurableSubscription({
                subscriptionId: 'WAKE_SUB:older-uuid',
                owner         : '@alice',
                ...seededRoute,
                createdAt: '2026-05-08T17:57:00.000Z',
                updatedAt: '2026-05-08T17:57:00.000Z'
            });
            const newer = insertDurableSubscription({
                subscriptionId: 'WAKE_SUB:newer-uuid',
                owner         : '@alice',
                ...seededRoute,
                createdAt: '2026-05-10T17:09:00.000Z',
                updatedAt: '2026-05-10T17:09:00.000Z'
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({action: 'bootstrap', overrideMetadata: {url: BOOT_URL}});

                // Bootstrap should return the NEWER subscription as existing (reconciler-kept).
                expect(res.subscriptionId).toBe(newer.subscriptionId);
                expect(res.status).toBe('existing');
            });

            // Verify durable state: older retired, newer still active.
            const sqlite   = GraphService.db.storage.db;
            const olderRow = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(older.subscriptionId);
            const newerRow = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(newer.subscriptionId);

            const olderNode = JSON.parse(olderRow.data);
            const newerNode = JSON.parse(newerRow.data);

            expect(olderNode.properties.status).toBe('retired');
            expect(olderNode.properties.retiredAt).toBeDefined();
            expect(newerNode.properties.status).toBe('active');
        });

        test('reconciler is idempotent on canonical single-active state (#11182)', async () => {
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            const only = insertDurableSubscription({
                owner                : '@alice',
                // Must equal the MERGED metadata bootstrap computes (template hints + boot-envelope
                // address), or the route-idempotency check misses and mints a second row.
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL},
                createdAt            : '2026-05-10T17:09:00.000Z'
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({action: 'bootstrap', overrideMetadata: {url: BOOT_URL}});

                expect(res.subscriptionId).toBe(only.subscriptionId);
                expect(res.status).toBe('existing');
            });

            // The single subscription should remain ACTIVE (not erroneously retired).
            const sqlite = GraphService.db.storage.db;
            const row    = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(only.subscriptionId);
            expect(JSON.parse(row.data).properties.status).toBe('active');
        });

        test('reconciler retires N-1 when 3+ duplicates exist, keeping newest (#11182)', async () => {
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            const oldest = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:oldest',
                owner                : '@alice',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL},
                createdAt            : '2026-05-06T12:00:00.000Z'
            });
            const middle = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:middle',
                owner                : '@alice',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL},
                createdAt            : '2026-05-08T12:00:00.000Z'
            });
            const newest = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:newest',
                owner                : '@alice',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL},
                createdAt            : '2026-05-10T12:00:00.000Z'
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({action: 'bootstrap', overrideMetadata: {url: BOOT_URL}});

                expect(res.subscriptionId).toBe(newest.subscriptionId);
            });

            const sqlite = GraphService.db.storage.db;
            const states = [oldest, middle, newest].map(s => {
                const row = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(s.subscriptionId);
                return JSON.parse(row.data).properties.status;
            });

            expect(states).toEqual(['retired', 'retired', 'active']);
        });

        test('reconciler preserves distinct route-tuples for same owner (#11183 Cycle 1 GPT-RA1)', async () => {
            // Reconciler must group by canonical route-key (trigger + filters +
            // harnessTarget + appName), not flatten by owner. Two legitimate routes
            // for the same agent must BOTH survive.
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            // Route A: SENT_TO_ME + the DERIVED transport + Antigravity — the tuple bootstrap now
            // computes. The discriminator under test is the trigger, not the transport.
            const routeA = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:route-a',
                owner                : '@alice',
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL},
                createdAt            : '2026-05-10T17:09:00.000Z'
            });

            // Route B: TASK_STATE_CHANGED + bridge-daemon + Antigravity (distinct trigger)
            const routeB = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:route-b',
                owner                : '@alice',
                trigger              : 'TASK_STATE_CHANGED',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL},
                createdAt            : '2026-05-10T17:09:30.000Z'
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({action: 'bootstrap', overrideMetadata: {url: BOOT_URL}});
                // Bootstrap re-uses Route A (matches template); does NOT collapse Route B.
                expect(res.subscriptionId).toBe(routeA.subscriptionId);
                expect(res.status).toBe('existing');
            });

            // Both routes survive: distinct route-tuples must NOT be reconciled as duplicates.
            const sqlite = GraphService.db.storage.db;
            const aRow   = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(routeA.subscriptionId);
            const bRow   = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(routeB.subscriptionId);

            expect(JSON.parse(aRow.data).properties.status).toBe('active');
            expect(JSON.parse(bRow.data).properties.status).toBe('active');
        });

        test('reconciler ignores already-retired or inactive subscriptions (#11182)', async () => {
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: { appName: 'Antigravity' }
                    }
                }
            });

            // 1 already-retired + 1 active. Reconciler should treat as canonical (1 active).
            const retired = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:already-retired',
                owner                : '@alice',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL},
                status               : 'retired',
                createdAt            : '2026-05-08T17:57:00.000Z'
            });
            const active = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:still-active',
                owner                : '@alice',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL},
                createdAt            : '2026-05-10T17:09:00.000Z'
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({action: 'bootstrap', overrideMetadata: {url: BOOT_URL}});

                expect(res.subscriptionId).toBe(active.subscriptionId);
                expect(res.status).toBe('existing');
            });

            // Already-retired stays retired; active stays active.
            const sqlite     = GraphService.db.storage.db;
            const retiredRow = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(retired.subscriptionId);
            const activeRow  = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(active.subscriptionId);

            expect(JSON.parse(retiredRow.data).properties.status).toBe('retired');
            expect(JSON.parse(activeRow.data).properties.status).toBe('active');
        });

        test('bootstrap reuses and reactivates an existing degraded route in place while preserving signingKey (#1257)', async () => {
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: {appName: 'Antigravity'}
                    }
                }
            });

            const existingSigningKey = 'c'.repeat(64);
            const degraded           = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:degraded-existing',
                owner                : '@alice',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL, signingKey: existingSigningKey},
                status               : 'degraded',
                createdAt            : '2026-05-10T17:09:00.000Z'
            });

            WebhookDeliveryService.degradedSubscriptions.add(degraded.subscriptionId);
            WebhookDeliveryService.consecutiveFailures.set(degraded.subscriptionId, 3);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({
                    action          : 'bootstrap',
                    overrideMetadata: {url: BOOT_URL, focusSeedKey: 'space'}
                });

                expect(res.subscriptionId).toBe(degraded.subscriptionId);
                expect(res.status).toBe('existing');
            });

            const sqlite = GraphService.db.storage.db;
            const row    = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(degraded.subscriptionId);
            const node   = JSON.parse(row.data);

            expect(node.properties.status).toBe('active');
            expect(node.properties.harnessTargetMetadata.signingKey).toBe(existingSigningKey);
            expect(node.properties.harnessTargetMetadata.focusSeedKey).toBe('space');
            expect(WebhookDeliveryService.degradedSubscriptions.has(degraded.subscriptionId)).toBe(false);
            expect(WebhookDeliveryService.consecutiveFailures.has(degraded.subscriptionId)).toBe(false);
        });

        test('reconciler retires degraded duplicates alongside active routes within the same canonical route key (#1257)', async () => {
            GraphService.upsertNode({
                id        : '@alice',
                type      : 'AGENT',
                name      : 'Alice',
                properties: {
                    subscriptionTemplate: {
                        trigger              : 'SENT_TO_ME',
                        harnessTarget        : 'bridge-daemon',
                        harnessTargetMetadata: {appName: 'Antigravity'}
                    }
                }
            });

            const olderDegraded = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:older-degraded',
                owner                : '@alice',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL, signingKey: '1'.repeat(64)},
                status               : 'degraded',
                createdAt            : '2026-05-08T10:00:00.000Z',
                updatedAt            : '2026-05-08T10:00:00.000Z'
            });
            const newerDegraded = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:newer-degraded',
                owner                : '@alice',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL, signingKey: '2'.repeat(64)},
                status               : 'degraded',
                createdAt            : '2026-05-09T10:00:00.000Z',
                updatedAt            : '2026-05-09T10:00:00.000Z'
            });
            const activeKeep = insertDurableSubscription({
                subscriptionId       : 'WAKE_SUB:active-keep',
                owner                : '@alice',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL, signingKey: '3'.repeat(64)},
                status               : 'active',
                createdAt            : '2026-05-07T10:00:00.000Z',
                updatedAt            : '2026-05-07T10:00:00.000Z'
            });

            WebhookDeliveryService.degradedSubscriptions.add(olderDegraded.subscriptionId);
            WebhookDeliveryService.degradedSubscriptions.add(newerDegraded.subscriptionId);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.manage({action: 'bootstrap', overrideMetadata: {url: BOOT_URL}});

                // Active subscription is preferred over degraded duplicates on the same route key.
                expect(res.subscriptionId).toBe(activeKeep.subscriptionId);
                expect(res.status).toBe('existing');
            });

            const sqlite = GraphService.db.storage.db;
            const states = [olderDegraded, newerDegraded, activeKeep].map(s => {
                const row = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(s.subscriptionId);
                return JSON.parse(row.data).properties.status;
            });

            expect(states).toEqual(['retired', 'retired', 'active']);
            expect(WebhookDeliveryService.degradedSubscriptions.has(olderDegraded.subscriptionId)).toBe(false);
            expect(WebhookDeliveryService.degradedSubscriptions.has(newerDegraded.subscriptionId)).toBe(false);
        });
    });

    // -----------------------------------------------------------------------------
    // subscribe
    // -----------------------------------------------------------------------------

    test('subscribe reuses and reactivates a degraded route in place without rotating its signingKey (#1257)', async () => {
        const existingSigningKey = 'd'.repeat(64);
        const degraded           = insertDurableSubscription({
            subscriptionId       : 'WAKE_SUB:subscribe-degraded',
            owner                : '@alice',
            trigger              : 'SENT_TO_ME',
            harnessTarget        : 'a2a-webhook',
            harnessTargetMetadata: {url: BOOT_URL, appName: 'Antigravity', signingKey: existingSigningKey},
            status               : 'degraded'
        });

        WebhookDeliveryService.degradedSubscriptions.add(degraded.subscriptionId);
        WebhookDeliveryService.consecutiveFailures.set(degraded.subscriptionId, 3);
        WakeSubscriptionService.subscriptionCache.clear();

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {url: BOOT_URL, appName: 'Antigravity', signingKey: 'f'.repeat(64)}
            });

            expect(res.subscriptionId).toBe(degraded.subscriptionId);
            expect(res.status).toBe('existing');
        });

        const sqlite = GraphService.db.storage.db;
        const node   = JSON.parse(sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(degraded.subscriptionId).data);

        expect(node.properties.status).toBe('active');
        expect(node.properties.harnessTargetMetadata.signingKey).toBe(existingSigningKey);
        expect(WebhookDeliveryService.degradedSubscriptions.has(degraded.subscriptionId)).toBe(false);
        expect(WebhookDeliveryService.consecutiveFailures.has(degraded.subscriptionId)).toBe(false);
    });

    test('subscribe creates a WAKE_SUBSCRIPTION node + SUBSCRIBES_TO edge for the caller', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            });

            expect(res.subscriptionId).toMatch(/^WAKE_SUB:[0-9a-f-]{36}$/);
            expect(res.harnessTarget).toBe('mcp-notifications');
            expect(res.signingKey).toBeUndefined(); // Only Shape B gets one

            const node = GraphService.db.nodes.get(res.subscriptionId);
            expect(node).toBeDefined();
            expect(node.label).toBe('WAKE_SUBSCRIPTION');
            expect(node.properties.agentIdentity).toBe('@alice');
            expect(node.properties.trigger).toBe('SENT_TO_ME');
            expect(node.properties.harnessTarget).toBe('mcp-notifications');
            expect(node.properties.status).toBe('active');

            const edges = GraphService.db.edges.items.filter(e => e.type === 'SUBSCRIBES_TO');
            expect(edges.length).toBe(1);
            expect(edges[0].source).toBe('@alice');
            expect(edges[0].target).toBe(res.subscriptionId);

            expect(WakeSubscriptionService.subscriptionCache.has(res.subscriptionId)).toBe(true);
        });
    });

    test('subscribe with a2a-webhook generates an HMAC signing key', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'TASK_STATE_CHANGED',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {url: 'https://example.com/wake'}
            });

            expect(res.signingKey).toMatch(/^[0-9a-f]{64}$/); // 32 bytes hex

            const node = GraphService.db.nodes.get(res.subscriptionId);
            expect(node.properties.harnessTargetMetadata.signingKey).toBe(res.signingKey);
            expect(node.properties.harnessTargetMetadata.url).toBe('https://example.com/wake');
        });
    });

    test('subscribe with a2a-webhook but no url throws', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'a2a-webhook'
            })).rejects.toThrow('Shape B (a2a-webhook) requires harnessTargetMetadata.url');
        });
    });

    test('subscribe with bridge-daemon but no appName throws', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'bridge-daemon'
            })).rejects.toThrow('Shape C (bridge-daemon) requires harnessTargetMetadata.appName');
        });
    });

    test('subscribe rejects non-canonical appName', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {appName: 'antigravity'}
            })).rejects.toThrow("Invalid appName 'antigravity'. Must be one of: Antigravity, Claude, Codex, OpenCode");
        });
    });

    test('subscribe accepts OpenCode as a canonical appName (#16279)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const result = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {appName: 'OpenCode'}
            });

            expect(result.subscriptionId ?? result.id ?? result.subscription?.id).toBeTruthy();
        });
    });

    test('kimi-pull-bridge selection retires stale kimi-server web coordinates atomically (#15665)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            // Subscribe: pull-bridge metadata carrying stale web coordinates arrives retired.
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {
                    adapter  : 'kimi-pull-bridge',
                    cwd      : '/seat/checkout',
                    lockPath : '/stale/instances/dead.json',
                    tokenPath: '/stale/server.token'
                }
            });

            const stored = WakeSubscriptionService.subscriptionCache.get(res.subscriptionId);
            expect(stored.harnessTargetMetadata.adapter).toBe('kimi-pull-bridge');
            expect(stored.harnessTargetMetadata).not.toHaveProperty('lockPath');
            expect(stored.harnessTargetMetadata).not.toHaveProperty('tokenPath');

            // Update: a legacy kimi-server route switching to the pull-bridge retires coordinates.
            const legacy = await WakeSubscriptionService.subscribe({
                trigger              : 'TASK_STATE_CHANGED',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {
                    adapter  : 'kimi-server',
                    lockPath : '/stale/instances/dead.json',
                    tokenPath: '/stale/server.token'
                }
            });

            const updated = await WakeSubscriptionService.update({
                subscriptionId       : legacy.subscriptionId,
                harnessTargetMetadata: {adapter: 'kimi-pull-bridge'}
            });

            expect(updated.currentState.harnessTargetMetadata.adapter).toBe('kimi-pull-bridge');
            expect(updated.currentState.harnessTargetMetadata).not.toHaveProperty('lockPath');
            expect(updated.currentState.harnessTargetMetadata).not.toHaveProperty('tokenPath');
        });
    });

    test('subscribe with the opencode-server adapter succeeds WITHOUT appName (#15394 — the route is publicly registerable)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {
                    adapter     : 'opencode-server',
                    envelopePath: '/tmp/test-opencode-wake-envelope.json'
                }
            });

            expect(res.subscriptionId).toMatch(/^WAKE_SUB:[0-9a-f-]{36}$/);

            const node = GraphService.db.nodes.get(res.subscriptionId);
            expect(node.properties.harnessTarget).toBe('bridge-daemon');
            expect(node.properties.harnessTargetMetadata.adapter).toBe('opencode-server');
            expect(node.properties.harnessTargetMetadata.envelopePath).toBe('/tmp/test-opencode-wake-envelope.json');
            expect(node.properties.harnessTargetMetadata.appName).toBeUndefined();
        });
    });

    test('subscribe with the opencode-server adapter defaults envelopePath (daemon-side default applies)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {adapter: 'opencode-server'}
            });

            const node = GraphService.db.nodes.get(res.subscriptionId);
            expect(node.properties.harnessTargetMetadata.adapter).toBe('opencode-server');
            expect(node.properties.harnessTargetMetadata.envelopePath).toBeUndefined();
        });
    });

    test('subscribe rejects an unknown adapter', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {adapter: 'opencode-serve'}
            })).rejects.toThrow("Invalid adapter 'opencode-serve'. Must be one of: osascript, tmux, claude-courier, codex-app-server, opencode-server");
        });
    });

    test('primary-session accepts only SENT_TO_ME and SESSION_ROTATE webhooks without host paths', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const input = {trigger: 'SENT_TO_ME', harnessTarget: 'a2a-webhook',
                harnessTargetMetadata: {adapter: 'primary-session', url: BOOT_URL}};
            expect((await WakeSubscriptionService.subscribe(input)).subscriptionId).toMatch(/^WAKE_SUB:/);
            expect((await WakeSubscriptionService.subscribe({...input, trigger: 'SESSION_ROTATE'})).subscriptionId).toMatch(/^WAKE_SUB:/);
            await expect(WakeSubscriptionService.subscribe({...input, trigger: 'TASK_STATE_CHANGED'})).rejects.toThrow('only SENT_TO_ME or SESSION_ROTATE');
            await expect(WakeSubscriptionService.subscribe({...input, harnessTarget: 'bridge-daemon'})).rejects.toThrow('a2a-webhook');
            await expect(WakeSubscriptionService.subscribe({...input, harnessTargetMetadata: {...input.harnessTargetMetadata, instanceHome: '/foreign'}})).rejects.toThrow('no host coordinates');
        });
    });

    test('primary-session refresh removes legacy path metadata while preserving its signing key', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const url = 'http://host.docker.internal:3199/migrate-native',
                  old = await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'a2a-webhook',
                      harnessTargetMetadata: {adapter: 'osascript', appName: 'Codex', url,
                          addressType: 'userDataDir', instanceAddress: '/legacy'}}),
                  next = await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'a2a-webhook',
                      harnessTargetMetadata: {adapter: 'primary-session', url}});
            expect(next.subscriptionId).toBe(old.subscriptionId);
            const row = GraphService.db.nodes.get(next.subscriptionId).properties;
            expect(row.harnessTargetMetadata).toEqual({adapter: 'primary-session', url, signingKey: old.signingKey});
        });
    });

    test('subscribe with bridge-daemon + a non-opencode adapter still requires appName', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {adapter: 'tmux'}
            })).rejects.toThrow('Shape C (bridge-daemon) requires harnessTargetMetadata.appName');
        });
    });

    test('subscribe rejects partial generic instance addressing (#12422)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {
                    appName        : 'Antigravity',
                    instanceAddress: '4242'
                }
            })).rejects.toThrow('Shape C instance addressing requires harnessTargetMetadata.addressType');
        });
    });

    test('subscribe rejects unknown generic addressType (#12422)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {
                    appName        : 'Antigravity',
                    instanceAddress: 'frontmost',
                    addressType    : 'frontmost'
                }
            })).rejects.toThrow("Invalid addressType 'frontmost'. Must be one of: userDataDir, pid, tmuxSession, webhookUrl");
        });
    });

    test('subscribe rejects an addressType that resolves to no instance address (#13481)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {
                    appName    : 'Claude',
                    addressType: 'userDataDir',
                    userDataDir: ''
                }
            })).rejects.toThrow("addressType 'userDataDir' requires a non-empty instance address");
        });
    });

    test('subscribe accepts a legacy userDataDir field as a complete instance address (#13481)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@grace-13481-legacy'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {
                    appName    : 'Claude',
                    userDataDir: '/Users/x/.claude-grace'
                }
            });
            expect(res.subscriptionId).toMatch(/^WAKE_SUB:/);
        });
    });

    test('subscribe accepts a canonical instanceAddress + addressType pair (#13481)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@grace-13481-canonical'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {
                    appName        : 'Claude',
                    addressType    : 'userDataDir',
                    instanceAddress: '/Users/x/.claude-grace'
                }
            });
            expect(res.subscriptionId).toMatch(/^WAKE_SUB:/);
        });
    });

    test('subscribe accepts canonical appName Antigravity', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {appName: 'Antigravity', url: BOOT_URL}
            });
            expect(res.subscriptionId).toMatch(/^WAKE_SUB:/);
        });
    });

    test('subscribe accepts canonical appName Claude', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {appName: 'Claude'}
            });
            expect(res.subscriptionId).toMatch(/^WAKE_SUB:/);
        });
    });

    test('subscribe accepts canonical appName Codex', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {appName: 'Codex'}
            });
            expect(res.subscriptionId).toMatch(/^WAKE_SUB:/);
        });
    });

    test('subscribe reuses cache-cold durable active route instead of duplicating bridge wake delivery (#10717)', async () => {
        const {subscriptionId} = insertDurableSubscription({
            owner                : '@alice',
            trigger              : 'SENT_TO_ME',
            harnessTarget        : 'bridge-daemon',
            harnessTargetMetadata: {appName: 'Codex', focusSeedKey: 'r'}
        });

        expect(GraphService.db.nodes.get(subscriptionId) || null).toBeNull();
        WakeSubscriptionService.subscriptionCache.clear();

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {appName: 'Codex', focusSeedKey: 'space'}
            });

            expect(res.subscriptionId).toBe(subscriptionId);
            expect(res.status).toBe('existing');
            expect(WakeSubscriptionService.subscriptionCache.has(subscriptionId)).toBe(true);
        });

        const refreshedNode = JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(subscriptionId).data);
        expect(refreshedNode.properties.harnessTargetMetadata.focusSeedKey).toBe('space');

        const duplicateCount = GraphService.db.storage.db.prepare(`
            SELECT COUNT(*) as count FROM Nodes
            WHERE json_extract(data, '$.label') = 'WAKE_SUBSCRIPTION'
              AND json_extract(data, '$.properties.agentIdentity') = '@alice'
              AND json_extract(data, '$.properties.trigger') = 'SENT_TO_ME'
              AND json_extract(data, '$.properties.harnessTarget') = 'bridge-daemon'
              AND json_extract(data, '$.properties.harnessTargetMetadata.appName') = 'Codex'
              AND COALESCE(json_extract(data, '$.properties.status'), 'active') = 'active'
        `).get().count;

        expect(duplicateCount).toBe(1);
    });

    test('MCP tool preserves explicit bridge-daemon metadata fields', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await callTool('manage_wake_subscription', {
                action               : 'subscribe',
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'bridge-daemon',
                harnessTargetMetadata: {
                    adapter       : 'osascript',
                    appName       : 'Claude',
                    coalesceWindow: 0,
                    focusSeedKey  : 'space',
                    tabShortcut   : '3'
                }
            });

            const node = GraphService.db.nodes.get(res.subscriptionId);
            expect(node.properties.harnessTargetMetadata.adapter).toBe('osascript');
            expect(node.properties.harnessTargetMetadata.appName).toBe('Claude');
            expect(node.properties.harnessTargetMetadata.coalesceWindow).toBe(0);
            expect(node.properties.harnessTargetMetadata.focusSeedKey).toBe('space');
            expect(node.properties.harnessTargetMetadata.tabShortcut).toBe('3');
        });
    });

    // The Codex `focusSeedKey: 'space'` round-trip is intentionally absent: runtime wake
    // dispatch fails closed without an explicit operator-validated focus seed. The
    // schema-layer shape remains covered by the Claude round-trip above, without implying
    // Space is the validated Codex configuration.

    test('subscribe rejects invalid trigger', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger      : 'INVALID',
                harnessTarget: 'mcp-notifications'
            })).rejects.toThrow("Invalid trigger 'INVALID'");
        });
    });

    test('subscribe rejects invalid harnessTarget', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'invalid-target'
            })).rejects.toThrow("Invalid harnessTarget 'invalid-target'");
        });
    });

    test('subscribe throws without an agent identity context', async () => {
        await expect(WakeSubscriptionService.subscribe({
            trigger      : 'SENT_TO_ME',
            harnessTarget: 'mcp-notifications'
        })).rejects.toThrow('no agent identity context bound');
    });

    // -----------------------------------------------------------------------------
    // unsubscribe
    // -----------------------------------------------------------------------------

    test('unsubscribe removes the WAKE_SUBSCRIPTION node + SUBSCRIBES_TO edge', async () => {
        let subscriptionId;
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            });
            subscriptionId = res.subscriptionId;

            const removeRes = await WakeSubscriptionService.unsubscribe({subscriptionId});
            expect(removeRes.status).toBe('removed');

            expect(GraphService.db.nodes.get(subscriptionId) || null).toBeNull();
            expect(GraphService.db.edges.items.filter(e => e.target === subscriptionId).length).toBe(0);
            expect(WakeSubscriptionService.subscriptionCache.has(subscriptionId)).toBe(false);
        });
    });

    test('unsubscribe denies cross-owner access', async () => {
        let subscriptionId;
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            ({subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            }));
        });

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await expect(WakeSubscriptionService.unsubscribe({subscriptionId}))
                .rejects.toThrow('Permission denied');
        });

        // Subscription still exists
        expect(GraphService.db.nodes.get(subscriptionId)).toBeDefined();
    });

    test('unsubscribe removes cache-cold durable subscription rows visible to wake daemon (#10717)', async () => {
        const {subscriptionId, edgeId} = insertDurableSubscription({
            owner                : '@alice',
            trigger              : 'SENT_TO_ME',
            harnessTarget        : 'bridge-daemon',
            harnessTargetMetadata: {appName: 'Codex'}
        });

        expect(GraphService.db.nodes.get(subscriptionId) || null).toBeNull();
        expect(WakeSubscriptionService.subscriptionCache.has(subscriptionId)).toBe(false);

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.unsubscribe({subscriptionId});
            expect(res).toEqual({subscriptionId, status: 'removed'});
        });

        const sqlite = GraphService.db.storage.db;
        expect(sqlite.prepare('SELECT id FROM Nodes WHERE id = ?').get(subscriptionId)).toBeUndefined();
        expect(sqlite.prepare('SELECT id FROM Edges WHERE id = ?').get(edgeId)).toBeUndefined();
        expect(WakeSubscriptionService.subscriptionCache.has(subscriptionId)).toBe(false);
    });

    // -----------------------------------------------------------------------------
    // durability (GC)
    // -----------------------------------------------------------------------------

    test('WAKE_SUBSCRIPTION nodes survive GraphMaintenanceService GC (Apoptosis regression #10515)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            });

            const subscriptionId = res.subscriptionId;

            // Assert subscription is alive
            expect(GraphService.db.nodes.get(subscriptionId)).toBeDefined();

            // Run full garbage collection sequence (simulate DreamService tick)
            const GraphMaintenanceService = globalThis.GraphMaintenanceService;
            await GraphMaintenanceService.runGarbageCollection();

            // Assert subscription SURVIVED the cull
            expect(GraphService.db.nodes.get(subscriptionId)).toBeDefined();

            // Assert the edge survived
            const edges = GraphService.db.edges.items.filter(e => e.target === subscriptionId);
            expect(edges.length).toBe(1);
            expect(edges[0].source).toBe('@alice');
        });
    });

    // -----------------------------------------------------------------------------
    // update
    // -----------------------------------------------------------------------------

    test('update mutates filters + harnessTargetMetadata, preserves agentIdentity', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const {subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'mcp-notifications',
                harnessTargetMetadata: {coalesceWindow: 30}
            });

            const updateRes = await WakeSubscriptionService.update({
                subscriptionId,
                filters              : {priority: 'high', taggedConcepts: ['critical']},
                harnessTargetMetadata: {coalesceWindow: 60, focusSeedKey: 'r'}
            });

            expect(updateRes.currentState.filters.priority).toBe('high');
            expect(updateRes.currentState.filters.taggedConcepts).toEqual(['critical']);
            expect(updateRes.currentState.harnessTargetMetadata.coalesceWindow).toBe(60);
            expect(updateRes.currentState.harnessTargetMetadata.focusSeedKey).toBe('r');
            expect(updateRes.currentState.agentIdentity).toBe('@alice');

            const node = GraphService.db.nodes.get(subscriptionId);
            expect(node.properties.filters.priority).toBe('high');
            expect(node.properties.harnessTargetMetadata.coalesceWindow).toBe(60);
            expect(node.properties.harnessTargetMetadata.focusSeedKey).toBe('r');
        });
    });

    test('update denies cross-owner access', async () => {
        let subscriptionId;
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            ({subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            }));
        });

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await expect(WakeSubscriptionService.update({
                subscriptionId,
                filters: {priority: 'high'}
            })).rejects.toThrow('Permission denied');
        });
    });

    // -----------------------------------------------------------------------------
    // list
    // -----------------------------------------------------------------------------

    test('list returns only the caller-owned subscriptions', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME',         harnessTarget: 'mcp-notifications'});
            await WakeSubscriptionService.subscribe({trigger: 'TASK_STATE_CHANGED', harnessTarget: 'disabled'});
        });
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'mcp-notifications'});
        });

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.list();
            expect(res.subscriptions.length).toBe(2);
            for (const sub of res.subscriptions) {
                expect(sub.agentIdentity).toBe('@alice');
            }
        });

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            const res = await WakeSubscriptionService.list();
            expect(res.subscriptions.length).toBe(1);
            expect(res.subscriptions[0].agentIdentity).toBe('@bob');
        });
    });

    test('list with subscriptionId returns single subscription if owned, empty otherwise', async () => {
        let aliceSubId;
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            ({subscriptionId: aliceSubId} = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            }));
        });

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.list({subscriptionId: aliceSubId});
            expect(res.subscriptions.length).toBe(1);
            expect(res.subscriptions[0].id).toBe(aliceSubId);
        });

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            const res = await WakeSubscriptionService.list({subscriptionId: aliceSubId});
            expect(res.subscriptions.length).toBe(0);
        });
    });

    test('list surfaces cache-cold durable caller-owned subscriptions that wake daemon would dispatch (#10717)', async () => {
        const {subscriptionId} = insertDurableSubscription({
            owner                : '@alice',
            trigger              : 'SENT_TO_ME',
            harnessTarget        : 'bridge-daemon',
            harnessTargetMetadata: {appName: 'Codex'}
        });

        expect(GraphService.db.nodes.get(subscriptionId) || null).toBeNull();
        WakeSubscriptionService.subscriptionCache.clear();

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.list();
            expect(res.subscriptions.map(sub => sub.id)).toContain(subscriptionId);
            expect(WakeSubscriptionService.subscriptionCache.has(subscriptionId)).toBe(true);
        });
    });

    // -----------------------------------------------------------------------------
    // manage dispatcher
    // -----------------------------------------------------------------------------

    test('manage dispatches to the correct action handler', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.manage({
                action       : 'subscribe',
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'disabled'
            });
            expect(res.subscriptionId).toMatch(/^WAKE_SUB:/);

            const listRes = await WakeSubscriptionService.manage({action: 'list'});
            expect(listRes.subscriptions.length).toBe(1);

            const removeRes = await WakeSubscriptionService.manage({action: 'unsubscribe', subscriptionId: res.subscriptionId});
            expect(removeRes.status).toBe('removed');
        });
    });

    test('manage rejects invalid action', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.manage({action: 'nonexistent'}))
                .rejects.toThrow("Invalid action 'nonexistent'");
        });
    });

    // -----------------------------------------------------------------------------
    // resync (basic structural — full GraphLog-replay correctness deferred to Shape A/B/C subs)
    // -----------------------------------------------------------------------------

    test('resync returns empty events when GraphLog has no matching deltas after sinceLogId', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const {subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            });

            // Use a very high sinceLogId so no entries match
            const res = await WakeSubscriptionService.resync({
                subscriptionId,
                sinceLogId: 999999
            });

            expect(res.subscriptionId).toBe(subscriptionId);
            expect(res.events).toEqual([]);
            expect(res.eventsReplayed).toBe(0);
        });
    });

    test('resync replays ordered Task snapshots with stable source ids and fresh emission ids (#15114)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const {subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'TASK_STATE_CHANGED',
                harnessTarget: 'mcp-notifications'
            });
            const sqlite = GraphService.db.storage.db;
            const before = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

            appendTaskEvent({
                eventId       : 'task-event-working',
                previousState : 'Submitted',
                newState      : 'Working',
                lastModifiedAt: '2026-07-12T20:01:02.003Z'
            });
            appendTaskEvent({
                eventId       : 'task-event-input',
                previousState : 'Working',
                newState      : 'InputRequired',
                lastModifiedAt: '2026-07-12T20:01:05.006Z'
            });

            const first  = await WakeSubscriptionService.resync({subscriptionId, sinceLogId: before});
            const second = await WakeSubscriptionService.resync({subscriptionId, sinceLogId: before});

            expect(first.eventsReplayed).toBe(2);
            expect(first.events.map(event => event.sourceEventId))
                .toEqual(['task-event-working', 'task-event-input']);
            expect(first.events.every(event => typeof event.eventId === 'string')).toBe(true);
            expect(first.events.map(event => event.payload.previousState))
                .toEqual(['Submitted', 'Working']);
            expect(first.events.map(event => event.payload.newState))
                .toEqual(['Working', 'InputRequired']);
            expect(second.events.map(event => event.sourceEventId))
                .toEqual(first.events.map(event => event.sourceEventId));
            expect(second.events.map(event => event.eventId))
                .not.toEqual(first.events.map(event => event.eventId));
        });
    });

    // -----------------------------------------------------------------------------
    // poll-digest — derive-at-read: the pull half of wake delivery for clients without host listeners
    // -----------------------------------------------------------------------------

    test('poll-digest derives the digest from GraphLog state above the client watermark (#16741)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const {subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'TASK_STATE_CHANGED',
                harnessTarget: 'mcp-notifications'
            });
            const sqlite = GraphService.db.storage.db;
            const before = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

            appendTaskEvent({
                eventId       : 'poll-task-working',
                previousState : 'Submitted',
                newState      : 'Working',
                lastModifiedAt: '2026-08-09T14:00:02.003Z'
            });
            appendTaskEvent({
                eventId       : 'poll-task-input',
                previousState : 'Working',
                newState      : 'InputRequired',
                lastModifiedAt: '2026-08-09T14:00:05.006Z'
            });

            const res = await WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: before});

            expect(res.subscriptionId).toBe(subscriptionId);
            expect(res.pending).toBe(2);
            expect(res.eventsReplayed).toBe(2);
            expect(typeof res.digest).toBe('string');
            expect(res.digest.length).toBeGreaterThan(0);
            expect(res.digestPriority).toBe('normal');
            expect(res.watermark).toBeGreaterThan(before);
        });
    });

    test('poll-digest empty answer is a closed state carrying its reason — never a verdict', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const {subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            });

            const res = await WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: 999999});

            expect(res.pending).toBe(0);
            expect(res.digest).toBeUndefined();
            expect(typeof res.reason).toBe('string');
            expect(res.watermark).toBe(999999);
        });
    });

    test('poll-digest holds a seat\'s wakes while its sunset receipt waits for a rotation, and the fresh session\'s prompt releases them (#1383)', async () => {
        const seat   = '@neo-rotation-hold',
              sqlite = GraphService.db.storage.db,
              insert = (id, label, properties) => sqlite.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)')
                  .run(id, seat, JSON.stringify({id, label, type: label, properties}));

        GraphService.upsertNode({id: seat, type: 'AGENT', name: seat, properties: {}});

        try {
            await RequestContextService.run({agentIdentityNodeId: seat}, async () => {
                const {subscriptionId} = await WakeSubscriptionService.subscribe({trigger: 'TASK_STATE_CHANGED', harnessTarget: 'mcp-notifications'}),
                      before           = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0,
                      poll             = () => WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: before});

                appendTaskEvent({eventId: 'rotation-hold-task', assignee: seat, lastModifiedAt: new Date().toISOString()});
                insert('MESSAGE:rotation-hold-receipt', 'MESSAGE', {
                    from          : seat, to: seat, subject: '[sunset]', sentAt: new Date(Date.now() - 60 * 1000).toISOString(),
                    taggedConcepts: ['sunset-protocol-handover']
                });

                // Without a route that can rotate the seat, nothing waits for a fresh session.
                expect((await poll()).pending).toBe(1);

                await callTool('manage_wake_subscription', {
                    action               : 'subscribe', trigger: 'SESSION_ROTATE', filters: {}, harnessTarget: 'a2a-webhook',
                    harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', url: BOOT_URL}
                });

                const held = await poll();

                expect(held).toMatchObject({pending: 0, watermark: before});
                expect(held.reason).toContain('session rotation');

                // The fresh session's first prompt: the watermark it inherited still reaches the event.
                insert(`AGENT_TURN_PRESENCE:${seat}:fresh-turn`, 'AGENT_TURN_PRESENCE', {
                    agentIdentity: seat, turnId: 'fresh-turn', startedAt: new Date().toISOString(), status: 'active'
                });

                expect((await poll()).pending).toBe(1)
            })
        } finally {
            sqlite.prepare("DELETE FROM Nodes WHERE id IN ('MESSAGE:rotation-hold-receipt', ?)").run(`AGENT_TURN_PRESENCE:${seat}:fresh-turn`)
        }
    });

    test('poll-digest renders the caller\'s own open work from the plane\'s copy, and open work alone never makes a poll pending (#762)', async () => {
        const {resetOpenWorkCopy, writeOpenWorkCopy} = await import('../../../../../../ai/services/memory-core/openWorkCopyStore.mjs');

        resetOpenWorkCopy();

        try {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const {subscriptionId} = await WakeSubscriptionService.subscribe({trigger: 'TASK_STATE_CHANGED', harnessTarget: 'mcp-notifications'});
                const before           = GraphService.db.storage.db.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

                appendTaskEvent({eventId: 'poll-open-work', previousState: 'Submitted', newState: 'Working', lastModifiedAt: '2026-11-13T06:00:00.000Z'});

                // before any copy reached the plane, the digest says so instead of showing no work
                expect((await WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: before})).digest)
                    .toContain('Your open work: unavailable (no open-work copy has reached this plane yet).');

                writeOpenWorkCopy('@operator', {
                    observedAt: new Date().toISOString(), coverage: 'complete', tracked: ['@alice'],
                    seats     : {'@alice': {authored: [{repo: 'acme/app', number: 7, title: 'a fix', ci: 'green', verdict: 'APPROVED', holder: {role: 'operator', kind: null}}]}}
                }, {isAgent: () => true});

                const res = await WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: before});

                expect(res.digest).toMatch(/Your open work \(as of [^)]+\):\n- your PR acme\/app#7 "a fix": CI green, APPROVED; next: operator/);

                const quiet = await WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: res.watermark});

                expect(quiet.pending, 'open work is state, not an event').toBe(0);
                expect(quiet.digest).toBeUndefined()
            })
        } finally {
            resetOpenWorkCopy()
        }
    });

    test('poll-digest stamps observational lastPollAt — a timestamp only, never the client watermark (#17102)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const {subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            });

            await WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: 424242});

            const node = [...GraphService.db.nodes.items].find(candidate => candidate.id === subscriptionId);

            expect(typeof node.properties.lastPollAt).toBe('string');
            expect(Number.isNaN(Date.parse(node.properties.lastPollAt))).toBe(false);

            // The plane stays cursor-stateless: the poll's watermark must never persist under
            // any spelling — a stored cursor would silently convert the observational stamp
            // into server-held delivery state.
            for (const forbidden of ['lastPollWatermark', 'watermark', 'sinceLogId', 'cursor']) {
                expect(node.properties[forbidden]).toBeUndefined()
            }

            // The owner's list projection carries the stamp — the exposure IS the placement.
            const {subscriptions} = await WakeSubscriptionService.list({subscriptionId});

            expect(subscriptions[0].lastPollAt).toBe(node.properties.lastPollAt)
        });
    });

    test('a foreign-owner poll is refused BEFORE the stamp: rejection leaves no observational trace (#17102)', async () => {
        let subscriptionId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            ({subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            }))
        });

        await RequestContextService.run({agentIdentityNodeId: '@mallory'}, async () => {
            await expect(WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: 0}))
                .rejects.toThrow(/Permission denied/)
        });

        const node = [...GraphService.db.nodes.items].find(candidate => candidate.id === subscriptionId);

        expect(node.properties.lastPollAt).toBeUndefined()
    });

    test('poll-digest watermarks are client-held: advancing past events empties the next poll, replay still sees them', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const {subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'TASK_STATE_CHANGED',
                harnessTarget: 'mcp-notifications'
            });
            const sqlite = GraphService.db.storage.db;
            const before = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

            appendTaskEvent({
                eventId       : 'poll-watermark-task',
                previousState : 'Submitted',
                newState      : 'Working',
                lastModifiedAt: '2026-08-09T14:05:02.003Z'
            });

            const first = await WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: before});
            expect(first.pending).toBe(1);

            // The client-held watermark advancing past the event empties the next poll —
            // nothing is queued server-side; the stateless self-healing contract.
            const second = await WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: first.watermark});
            expect(second.pending).toBe(0);
            expect(second.reason).toBeTruthy();

            // A replay at the original watermark still sees the event — never server-persisted.
            const replay = await WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: before});
            expect(replay.pending).toBe(1);
        });
    });

    test('a watermark older than the kept log is answered with the unread mail, not with a silent gap (#2342)', async () => {
        const {subscriptionId} = insertDurableSubscription({trigger: 'SENT_TO_ME', harnessTarget: 'mcp-notifications'});
        const sqlite           = GraphService.db.storage.db;
        const head             = () => sqlite.prepare('SELECT MAX(log_id) FROM GraphLog').pluck().get();
        const ask              = (action, sinceLogId) => RequestContextService.run({agentIdentityNodeId: '@alice'},
            () => WakeSubscriptionService[action]({subscriptionId, sinceLogId}));
        const before = head();

        GraphService.upsertNode({id: 'MESSAGE:below-the-tail', type: 'MESSAGE', properties: {subject: 'sent while the seat was away', author: '@bob'}});
        GraphService.linkNodes('MESSAGE:below-the-tail', '@alice', 'SENT_TO', 1, {});

        // What a compaction leaves: only rows newer than the message's.
        const lastDeleted = head();
        GraphService.upsertNode({id: '@bob', type: 'AGENT', name: 'Bob', properties: {}});
        sqlite.prepare('DELETE FROM GraphLog WHERE log_id <= ?').run(lastDeleted);

        const polled = await ask('pollDigest', before);

        expect(polled.pending).toBe(1);
        expect(polled.digest).toContain('sent while the seat was away');
        expect(polled.watermark).toBe(head());

        const replayed = await ask('resync', before);

        expect(replayed.eventsReplayed).toBe(1);
        expect(replayed.lastLogId).toBe(head());

        // The log still follows on from the last deleted row, so a client that stopped exactly there walks and misses nothing.
        expect((await ask('pollDigest', lastDeleted)).pending).toBe(0);
    });

      // ---- walk-bound falsifiers: the walk must be bounded, and must not drop the recent end ----
      // Each arm is written to FAIL when its bound is removed. No other test here seeds a GraphLog
      // larger than one page, which is exactly why the unbounded reads survived a green suite.

      test('(a) a watermark-less poll walks NO log and still surfaces an unread message near the head', async () => {
          const {subscriptionId} = insertDurableSubscription({
              trigger      : 'SENT_TO_ME',
              harnessTarget: 'mcp-notifications'
          });
          const storage = GraphService.db.storage;
          const reads   = [];
          const real    = storage.getDeltaLog.bind(storage);

          // The walk is the thing under test, so the spy classifies by whether an options object was
          // passed — `Database.sync()`'s catch-up read passes none and fires on every node write,
          // including this poll's own `lastPollAt` stamp. A watermark-less call is specifically a call
          // with `sinceId === 0`.
          storage.getDeltaLog = (sinceId, opts) => {
              reads.push({paged: opts !== undefined, sinceId});
              return real(sinceId, opts)
          };

          // Deep history, so a walk from 0 would be many pages of already-read rows and could never
          // reach the end of the log within any sane cap.
          for (let i = 0; i < 60; i++) {
              appendTaskEvent({
                  eventId       : `nowalk-history-${i}`,
                  previousState : 'Submitted',
                  newState      : 'Working',
                  lastModifiedAt: new Date(Date.UTC(2026, 7, 9, 14, 5, 2, i * 7)).toISOString()
              });
          }

          // The message that matters: UNREAD, addressed to the owner, and written LAST — so its log
          // position is at the head, far past anything a bounded walk from 0 would reach.
          const messageId = 'MESSAGE:nowalk-head';
          GraphService.upsertNode({id: '@alice', type: 'AGENT', name: 'Alice', properties: {}});
          GraphService.upsertNode({
              id        : messageId,
              type      : 'MESSAGE',
              name      : 'head message',
              properties: {subject: 'sent a minute ago', author: '@bob', sentAt: new Date().toISOString()}
          });
          GraphService.linkNodes(messageId, '@alice', 'SENT_TO', 1, {});

          const originalBatch = WakeSubscriptionService.pumpBatchSize;
          const originalPages = WakeSubscriptionService.pollDigestMaxPages;
          WakeSubscriptionService.pumpBatchSize      = 4;
          WakeSubscriptionService.pollDigestMaxPages = 2;

          let result;
          try {
              result = await RequestContextService.run({agentIdentityNodeId: '@alice'},
                  () => WakeSubscriptionService.pollDigest({subscriptionId}));
          } finally {
              storage.getDeltaLog                       = real;
              WakeSubscriptionService.pumpBatchSize     = originalBatch;
              WakeSubscriptionService.pollDigestMaxPages = originalPages;
          }

          // Half one: it walked nothing. A call from sinceId 0 is the defect this arm exists to
          // forbid — that is the read which materialised 41,007,073 rows.
          expect(reads.filter(read => read.sinceId === 0)).toHaveLength(0);

          // Half two: and it still answered, from current state. The unread message at the head is
          // reported on the FIRST call, which is the property a bounded walk cannot deliver.
          expect(result.pending).toBeGreaterThan(0);
          // The digest is RENDERED TEXT, not a structure carrying message ids — so assert on the
          // subject that rendered, which is what the seat actually receives.
          expect(result.digest).toContain('sent a minute ago');
      });

      test('a pull route holds a fresh message for the coalescing window, then delivers it and starts the refractory (#1983)', async () => {
          const {subscriptionId} = insertDurableSubscription({trigger: 'SENT_TO_ME', harnessTarget: 'none'});
          const poll             = sinceLogId => RequestContextService.run({agentIdentityNodeId: '@alice'},
              () => WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId}));
          const send = (id, sentAt, priority) => {
              GraphService.upsertNode({id, type: 'MESSAGE', name: id, properties: {subject: id, author: '@bob', sentAt, ...priority && {priority}}});
              GraphService.linkNodes(id, '@alice', 'SENT_TO', 1, {});
          };

          GraphService.upsertNode({id: '@alice', type: 'AGENT', name: 'Alice', properties: {}});
          send('MESSAGE:pull-baseline', new Date().toISOString());

          // A watermark-less poll establishes the baseline: never held, never stamped
          const baseline = await poll();

          expect(baseline.pending).toBe(1);
          expect(baseline.watermark).toBeGreaterThan(0);
          expect(GraphService.db.nodes.get(subscriptionId).properties.lastDigestAt).toBeUndefined();

          send('MESSAGE:pull-fresh', new Date().toISOString());

          const held = await poll(baseline.watermark);

          expect(held.pending).toBe(0);
          expect(held.reason).toContain('held by the coalescing window');
          expect(held.watermark).toBe(baseline.watermark);

          // A message sent before the hard cap makes the batch due: both ride one digest, and it is stamped
          send('MESSAGE:pull-old', new Date(Date.now() - 11 * 60 * 1000).toISOString());

          const delivered = await poll(baseline.watermark);

          expect(delivered.pending).toBe(2);
          expect(Date.parse(GraphService.db.nodes.get(subscriptionId).properties.lastDigestAt)).toBeGreaterThan(Date.now() - 60_000);
          // An ordinary digest leaves the urgent refractory unstarted
          expect(GraphService.db.nodes.get(subscriptionId).properties.lastUrgentDigestAt).toBeUndefined();

          // Inside the ordinary refractory, a fresh high-priority message still rides its own digest, which
          // starts the urgent refractory
          send('MESSAGE:pull-urgent', new Date(Date.now() - 1_000).toISOString(), 'high');

          const urgent = await poll(delivered.watermark);

          expect(urgent.pending).toBe(1);
          expect(Date.parse(GraphService.db.nodes.get(subscriptionId).properties.lastUrgentDigestAt)).toBeGreaterThan(Date.now() - 60_000);

          // After that delivery, a message past the window still waits out the refractory, unless it
          // is past the hard cap, which beats the refractory by design
          const route   = WakeSubscriptionService._loadSubscription(subscriptionId),
                sentAgo = ms => [{eventType: 'wake/sent_to_me', payload: {sentAt: new Date(Date.now() - ms).toISOString()}}];

          expect(WakeSubscriptionService.isPullRouteDue(route, sentAgo(200_000))).toBe(false);
          expect(WakeSubscriptionService.isPullRouteDue(route, sentAgo(5 * 60 * 1000))).toBe(false);
          expect(WakeSubscriptionService.isPullRouteDue(route, sentAgo(10 * 60 * 1000))).toBe(true);

          // On a route with no delivery yet, a fresh high-priority message is due after the urgent
          // micro-window, a normal one waits for the window, and one without a readable sentAt never waits
          const sent = (priority, sentAt) => [{eventType: 'wake/sent_to_me', payload: {priority, sentAt}}];

          expect(WakeSubscriptionService.isPullRouteDue({}, sent('high',   new Date(Date.now() - 1_000).toISOString()))).toBe(true);
          expect(WakeSubscriptionService.isPullRouteDue({}, sent('normal', new Date(Date.now() - 1_000).toISOString()))).toBe(false);
          expect(WakeSubscriptionService.isPullRouteDue({}, sent('normal', undefined))).toBe(true)
      });

      test('a pull route keeps its urgent refractory apart from its ordinary one, and a future sentAt fails open (#1983)', () => {
          const at   = ms => new Date(Date.now() + ms).toISOString(),
                sent = (priority, sentAt) => [{eventType: 'wake/sent_to_me', payload: {priority, sentAt}}];

          // An ordinary digest two seconds ago does not hold a fresh high-priority message past the micro-window
          expect(WakeSubscriptionService.isPullRouteDue({lastDigestAt: at(-2_000)}, sent('high', at(-1_000)))).toBe(true);

          // A digest that carried an urgent event two seconds ago holds it for the urgent refractory
          expect(WakeSubscriptionService.isPullRouteDue({lastDigestAt: at(-2_000), lastUrgentDigestAt: at(-2_000)}, sent('high', at(-1_000)))).toBe(false);

          // A sentAt ahead of the plane's clock, as after a clock rollback, is no basis for a bounded hold
          expect(WakeSubscriptionService.isPullRouteDue({}, sent('normal', at(60 * 60 * 1000)))).toBe(true)
      });

      test('poll-digest drops superseded open-work wakes before pending/isPullRouteDue and fails open on stale or rotation work (#2162)', async () => {
          const {resetOpenWorkCopy, writeOpenWorkCopy} = await import('../../../../../../ai/services/memory-core/openWorkCopyStore.mjs');

          resetOpenWorkCopy();

          try {
              const {subscriptionId} = insertDurableSubscription({trigger: 'SENT_TO_ME', harnessTarget: 'none'});
              const poll             = sinceLogId => RequestContextService.run({agentIdentityNodeId: '@alice'},
                  () => WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId}));
              const sendOpenWork = (id, {repo = 'neomjs/neo-agent-brain', number = 2160, kind = 'repair-ci', sentAt}) => {
                  GraphService.upsertNode({
                      id, type: 'MESSAGE', name: id,
                      properties: {
                          from   : '@system',
                          to     : '@alice',
                          subject: `[open-work:${kind}] ${repo}#${number}`,
                          sentAt,
                          task   : {
                              id          : `open-work:${JSON.stringify([repo, number, 'a'.repeat(40), '@alice', kind, '2026-12-07T00:14:00Z'])}`,
                              state       : 'Submitted',
                              producerRole: 'fleet-open-work',
                              kind
                          }
                      }
                  });
                  GraphService.linkNodes(id, '@alice', 'SENT_TO', 1, {});
              };

              GraphService.upsertNode({id: '@alice', type: 'AGENT', name: 'Alice', properties: {}});

              const baseline = await poll();

              // 1. All-superseded pull batch advances watermark with pending: 0 and stamps no lastDigestAt
              sendOpenWork('MESSAGE:ow-superseded-1', {sentAt: new Date(Date.now() - 12 * 60 * 1000).toISOString()});
              const observedRecent = new Date(Date.now() - 10 * 1000).toISOString();
              writeOpenWorkCopy('@operator', {
                  observedAt: observedRecent,
                  coverage  : 'complete',
                  unobserved: 0,
                  tracked   : ['@alice'],
                  seats     : {'@alice': {
                      authoredComplete: true,
                      authored        : [{repo: 'neomjs/neo-agent-brain', number: 2160, title: 'widen', ci: 'pending', verdict: null, observedAt: observedRecent, holder: {role: 'none', kind: null}}]
                  }}
              }, {isAgent: () => true});

              const dropped = await poll(baseline.watermark);

              expect(dropped.pending).toBe(0);
              expect(dropped.digest).toBeUndefined();
              expect(dropped.watermark).toBeGreaterThan(baseline.watermark);
              expect(GraphService.db.nodes.get(subscriptionId).properties.lastDigestAt).toBeUndefined();

              // 2. Mixed batch: old superseded open-work wake does NOT prematurely flush a fresh peer DM
              sendOpenWork('MESSAGE:ow-superseded-2', {sentAt: new Date(Date.now() - 12 * 60 * 1000).toISOString()});
              GraphService.upsertNode({
                  id        : 'MESSAGE:ow-fresh-peer', type: 'MESSAGE', name: 'peer',
                  properties: {from: '@bob', to: '@alice', subject: 'fresh peer note', sentAt: new Date(Date.now() - 5 * 1000).toISOString()}
              });
              GraphService.linkNodes('MESSAGE:ow-fresh-peer', '@alice', 'SENT_TO', 1, {});

              const held = await poll(dropped.watermark);

              expect(held.pending).toBe(0);
              expect(held.reason).toContain('held by the coalescing window');
              expect(held.watermark).toBe(dropped.watermark);

              // 3. Partial coverage fails open and delivers the queued open-work wake
              const observedPartial = new Date(Date.now() - 5 * 1000).toISOString();
              writeOpenWorkCopy('@operator', {
                  observedAt: observedPartial,
                  coverage  : 'partial',
                  unobserved: 0,
                  tracked   : ['@alice'],
                  seats     : {'@alice': {
                      authoredComplete: false,
                      authored        : [{repo: 'neomjs/neo-agent-brain', number: 2160, title: 'widen', ci: 'pending', verdict: null, observedAt: observedPartial, holder: {role: 'none', kind: null}}]
                  }}
              }, {isAgent: () => true});

              const partialRes = await poll(dropped.watermark);

              expect(partialRes.pending).toBe(2);
              expect(partialRes.digest).toContain('2 message events');

              // 4. Absent outside-rotation repair-ci and post-merge are NEVER dropped even under complete coverage
              sendOpenWork('MESSAGE:ow-outside-rot', {repo: 'neomjs/neo', number: 99999, kind: 'repair-ci', sentAt: new Date(Date.now() - 12 * 60 * 1000).toISOString()});
              writeOpenWorkCopy('@operator', {
                  observedAt: new Date().toISOString(),
                  coverage  : 'complete',
                  unobserved: 0,
                  tracked   : ['@alice'],
                  seats     : {'@alice': {authoredComplete: true, authored: [], reviewing: []}}
              }, {isAgent: () => true});

              const keptRotation = await poll(partialRes.watermark);

              expect(keptRotation.pending).toBe(1);
              expect(keptRotation.digest).toContain('[open-work:repair-ci] neomjs/neo#99999');

              sendOpenWork('MESSAGE:ow-post-merge', {repo: 'neomjs/neo-agent-brain', number: 2160, kind: 'post-merge', sentAt: new Date(Date.now() - 12 * 60 * 1000).toISOString()});

              const keptPostMerge = await poll(keptRotation.watermark);

              expect(keptPostMerge.pending).toBe(1);
              expect(keptPostMerge.digest).toContain('[open-work:post-merge] neomjs/neo-agent-brain#2160')
          } finally {
              resetOpenWorkCopy()
          }
      });

      test('a watermark-less poll surfaces an unread receipt-backed broadcast, and not a read one', async () => {
          const {subscriptionId} = insertDurableSubscription({
              trigger      : 'SENT_TO_ME',
              harnessTarget: 'mcp-notifications'
          });

          GraphService.upsertNode({id: '@alice', type: 'AGENT', name: 'Alice', properties: {}});

          // A fan-out broadcast keeps its read state on the recipient's DELIVERED_TO edge, not on the MESSAGE.
          for (const [id, subject, readAt] of [
              ['MESSAGE:nowalk-receipt-open', 'broadcast awaiting a read',   null],
              ['MESSAGE:nowalk-receipt-read', 'broadcast the seat has read', '2026-09-28T17:01:00.000Z']
          ]) {
              GraphService.upsertNode({id, type: 'MESSAGE', properties: {from: '@bob', to: 'AGENT:*', subject, readAt: null}});
              GraphService.linkNodes(id, 'AGENT:*', 'SENT_TO', 1.0);
              GraphService.linkNodes(id, '@alice', 'DELIVERED_TO', 1.0, {
                  deliveredAt : '2026-09-28T17:00:00.000Z',
                  readAt,
                  deliveryKind: 'broadcast'
              });
          }

          const result = await RequestContextService.run({agentIdentityNodeId: '@alice'},
              () => WakeSubscriptionService.pollDigest({subscriptionId}));

          expect(result.pending).toBe(1);
          expect(result.digest).toContain('broadcast awaiting a read');
          expect(result.digest).not.toContain('broadcast the seat has read');
      });

      test('a poll finds unread mail that only storage knows, as after a restart, with and without a watermark (#2355)', async () => {
          const {subscriptionId} = insertDurableSubscription({
              trigger      : 'SENT_TO_ME',
              harnessTarget: 'mcp-notifications'
          });

          GraphService.upsertNode({id: '@alice', type: 'AGENT', name: 'Alice', properties: {}});

          const
              {db}      = GraphService,
              watermark = db.storage.getLatestLogId(),
              sentAt    = new Date().toISOString(),
              ask       = (method, sinceLogId) => RequestContextService.run({agentIdentityNodeId: '@alice'},
                  () => WakeSubscriptionService[method]({subscriptionId, sinceLogId}));

          for (const [id, subject, readAt] of [
              ['MESSAGE:cold-direct',      'direct, unread',    null],
              ['MESSAGE:cold-direct-read', 'direct, read',      sentAt],
              ['MESSAGE:cold-broadcast',   'broadcast, unread', null]
          ]) {
              GraphService.upsertNode({id, type: 'MESSAGE', properties: {from: '@bob', subject, sentAt, readAt}})
          }
          GraphService.linkNodes('MESSAGE:cold-direct',      '@alice',  'SENT_TO', 1.0);
          GraphService.linkNodes('MESSAGE:cold-direct-read', '@alice',  'SENT_TO', 1.0);
          GraphService.linkNodes('MESSAGE:cold-broadcast',   'AGENT:*', 'SENT_TO', 1.0);
          GraphService.linkNodes('MESSAGE:cold-broadcast',   '@alice',  'DELIVERED_TO', 1.0, {deliveredAt: sentAt, readAt: null, deliveryKind: 'broadcast'});

          // A process that just started has none of it in its cache
          const wasAutoSave = db.autoSave;
          db.autoSave = false;
          db.edges.remove(db.edges.items.map(edge => edge.id));
          db.nodes.remove(db.nodes.items.map(node => node.id));
          db.vicinityLoadedNodes.clear();
          db.autoSave = wasAutoSave;

          expect((await ask('pollDigest', 0)).pending, 'current state').toBe(2);
          expect((await ask('pollDigest', watermark)).pending, 'the log from the watermark on').toBe(2);
          expect((await ask('resync', watermark)).events.map(event => event.payload.messageId).sort())
              .toEqual(['MESSAGE:cold-broadcast', 'MESSAGE:cold-direct'])
      });

      test('a watermark-less poll keeps a wake-suppressed broadcast out', async () => {
          const {subscriptionId} = insertDurableSubscription({
              trigger      : 'SENT_TO_ME',
              harnessTarget: 'mcp-notifications'
          });

          GraphService.upsertNode({id: '@alice', type: 'AGENT', name: 'Alice', properties: {}});
          GraphService.upsertNode({
              id        : 'MESSAGE:nowalk-receipt-quiet',
              type      : 'MESSAGE',
              properties: {from: '@bob', to: 'AGENT:*', subject: 'broadcast sent quietly', readAt: null, wakeSuppressed: true}
          });
          GraphService.linkNodes('MESSAGE:nowalk-receipt-quiet', 'AGENT:*', 'SENT_TO', 1.0);
          GraphService.linkNodes('MESSAGE:nowalk-receipt-quiet', '@alice', 'DELIVERED_TO', 1.0, {
              deliveredAt : '2026-09-28T17:00:00.000Z',
              readAt      : null,
              deliveryKind: 'broadcast'
          });

          // The unread direct message proves the poll answers, so the broadcast's absence is a verdict.
          GraphService.upsertNode({
              id        : 'MESSAGE:nowalk-direct',
              type      : 'MESSAGE',
              properties: {subject: 'direct message still unread', author: '@bob', sentAt: new Date().toISOString()}
          });
          GraphService.linkNodes('MESSAGE:nowalk-direct', '@alice', 'SENT_TO', 1, {});

          const result = await RequestContextService.run({agentIdentityNodeId: '@alice'},
              () => WakeSubscriptionService.pollDigest({subscriptionId}));

          expect(result.pending).toBe(1);
          expect(result.digest).toContain('direct message still unread');
          expect(result.digest).not.toContain('broadcast sent quietly');
      });

      test('(b) a delta larger than the page budget returns a CONTINUING watermark, not the head', async () => {
          const {subscriptionId} = insertDurableSubscription({
              trigger      : 'TASK_STATE_CHANGED',
              harnessTarget: 'mcp-notifications'
          });
          const sqlite = GraphService.db.storage.db;

          // A DELTA arm: capture a real watermark first, because `sinceLogId: 0` now
          // means "I have no watermark" and answers from current state, not a walk.
          const before = GraphService.db.storage.getLatestLogId();

          for (let i = 0; i < 24; i++) {
              appendTaskEvent({
                  eventId       : `continuing-wm-${i}`,
                  previousState : 'Submitted',
                  newState      : 'Working',
                  lastModifiedAt: new Date(Date.UTC(2026, 7, 9, 15, 5, 2, i * 7)).toISOString()
              });
          }

          const head = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

          const originalBatch = WakeSubscriptionService.pumpBatchSize;
          const originalPages = WakeSubscriptionService.pollDigestMaxPages;
          WakeSubscriptionService.pumpBatchSize      = 4;
          WakeSubscriptionService.pollDigestMaxPages = 2;

          let result;
          try {
              result = await RequestContextService.run({agentIdentityNodeId: '@alice'},
                  () => WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: before}));
          } finally {
              WakeSubscriptionService.pumpBatchSize      = originalBatch;
              WakeSubscriptionService.pollDigestMaxPages = originalPages;
          }

          // A watermark the client can resume from — short of the head, so the next call continues.
          expect(result.watermark).toBeGreaterThan(0);
          expect(result.watermark).toBeLessThan(head);

          // Resuming from a short watermark must DRAIN the rest rather than skip it. This is what
          // makes returning a continuing watermark honest rather than data loss: every event is
          // reported exactly once across the calls, and the final watermark reaches the head.
          const resumeBatch = WakeSubscriptionService.pumpBatchSize;
          const resumePages = WakeSubscriptionService.pollDigestMaxPages;
          WakeSubscriptionService.pumpBatchSize      = 4;
          WakeSubscriptionService.pollDigestMaxPages = 2;

          // `cursor === head` is deliberately NOT the exit condition: every poll appends its own
          // `lastPollAt` observational stamp, so `head` advances by at least one row per call and a
          // tight loop would chase its own tail forever. (Benign for a real client, whose cursor is
          // already past the stamp it created — but it means "watermark reaches head" is not a
          // stable invariant to assert.) The property that matters is DRAIN: it terminates dry, and
          // every event was reported exactly once.
          let cursor = result.watermark, total = result.pending, calls = 0;
          try {
              while (total < 24 && calls < 25) {
                  const next = await RequestContextService.run({agentIdentityNodeId: '@alice'},
                      () => WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: cursor}));
                  total += next.pending;
                  cursor = next.watermark;
                  calls++;
              }
          } finally {
              WakeSubscriptionService.pumpBatchSize      = resumeBatch;
              WakeSubscriptionService.pollDigestMaxPages = resumePages;
          }

          expect(calls).toBeLessThan(25);
          expect(total).toBe(24);
      });

      test('(c) a heartbeat pulse past the first page of a range is not dropped', async () => {
          const {subscriptionId} = insertDurableSubscription({
              trigger      : 'TASK_STATE_CHANGED',
              harnessTarget: 'mcp-notifications'
          });
          const sqlite      = GraphService.db.storage.db;
          const insertPulse = (logId, id) => sqlite
              .prepare('INSERT INTO GraphLog (log_id, entity_id, entity_type) VALUES (?, ?, ?)')
              .run(logId, id, WakeSubscriptionService.heartbeatPulseEntityType);

          // A DELTA arm, so the watermark is captured FIRST — before any pulse is inserted. Placing
          // it after the older pulses would leave them outside the delta range, the whole-range read
          // would then hold only the one recent pulse, and ASC-truncation could not drop anything:
          // the arm would go green against the very defect it exists to catch. That is the second
          // time this fixture's ordering has silently disarmed it.
          const before = GraphService.db.storage.getLatestLogId();

          // TWO older pulses next, so the range holds more pulses than the read's own `LIMIT`. A
          // single pulse in range cannot be dropped by an ASC-truncation at all.
          const earlyBase = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId;
          insertPulse(earlyBase + 1, 'PULSE:bound-early-1');
          insertPulse(earlyBase + 2, 'PULSE:bound-early-2');

          for (let i = 0; i < 12; i++) {
              appendTaskEvent({
                  eventId       : `pulse-range-${i}`,
                  previousState : 'Submitted',
                  newState      : 'Working',
                  lastModifiedAt: new Date(Date.UTC(2026, 7, 9, 16, 5, 2, i * 7)).toISOString()
              });
          }

          // The recent pulse, well past the first page's range. Reading pulses ONCE over the whole
          // range with `ORDER BY log_id ASC LIMIT ?` returns the OLDEST page instead, so on a long
          // replay the only recent pulses -- the ones a wake is about -- were the ones dropped.
          const afterFirstPage = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId + 30;
          const pulseId        = `PULSE:bound-${afterFirstPage}`;
          insertPulse(afterFirstPage, pulseId);

          const seen = [];
          const real = WakeSubscriptionService._evaluateHeartbeatPulseAgainstSubscription
              .bind(WakeSubscriptionService);
          WakeSubscriptionService._evaluateHeartbeatPulseAgainstSubscription = (pulse, sub) => {
              seen.push(pulse.entity_id);
              return real(pulse, sub)
          };

          const originalBatch = WakeSubscriptionService.pumpBatchSize;
          WakeSubscriptionService.pumpBatchSize = 2;

          try {
              await RequestContextService.run({agentIdentityNodeId: '@alice'},
                  () => WakeSubscriptionService.pollDigest({subscriptionId, sinceLogId: before}));
          } finally {
              WakeSubscriptionService._evaluateHeartbeatPulseAgainstSubscription = real;
              WakeSubscriptionService.pumpBatchSize                             = originalBatch;
          }

          expect(seen).toContain(pulseId);
      });

    test('poll-digest rejects a subscription owned by a different identity', async () => {
        let subscriptionId;
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            ({subscriptionId} = await WakeSubscriptionService.subscribe({
                trigger      : 'SENT_TO_ME',
                harnessTarget: 'mcp-notifications'
            }));
        });
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await expect(WakeSubscriptionService.pollDigest({subscriptionId}))
                .rejects.toThrow('Permission denied');
        });
    });

    test("manage routes the 'poll-digest' action to pollDigest", async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(WakeSubscriptionService.manage({action: 'poll-digest'}))
                .rejects.toThrow("Missing 'subscriptionId' parameter.");
        });
    });

    test('emitHeartbeatPulse writes only a heartbeat GraphLog row and replays through resync', async () => {
        const sqlite           = GraphService.db.storage.db;
        const {subscriptionId} = insertDurableSubscription({
            trigger              : 'HEARTBEAT_PULSE',
            harnessTarget        : 'bridge-daemon',
            harnessTargetMetadata: {appName: 'Codex'}
        });
        const before = sqlite.prepare('SELECT MAX(log_id) as maxId FROM GraphLog').get().maxId || 0;

        const emitted = await WakeSubscriptionService.emitHeartbeatPulse({targetIdentity: '@alice'});

        expect(emitted.status).toBe('emitted');
        expect(emitted.targetIdentity).toBe('@alice');
        expect(emitted.entityId).toMatch(/^HEARTBEAT_PULSE:@alice:/);
        expect(emitted.logId).toBeGreaterThan(before);

        const messageRows = sqlite.prepare(`
            SELECT COUNT(*) as count
            FROM Nodes
            WHERE json_extract(data, '$.label') = 'MESSAGE'
        `).get().count;
        const sentToRows = sqlite.prepare("SELECT COUNT(*) as count FROM Edges WHERE type = 'SENT_TO'").get().count;
        expect(messageRows).toBe(0);
        expect(sentToRows).toBe(0);

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.resync({subscriptionId, sinceLogId: before});

            expect(res.subscriptionId).toBe(subscriptionId);
            expect(res.eventsReplayed).toBe(1);
            expect(res.lastLogId).toBe(emitted.logId);
            expect(res.events[0]).toMatchObject({
                eventType    : 'wake/heartbeat_pulse',
                logId        : emitted.logId,
                agentIdentity: '@alice',
                subscriptionId,
                payload      : {
                    targetIdentity: '@alice'
                }
            });
        });
    });

    test('emitHeartbeatPulse is an idempotent no-op without an active Shape B/C subscription', async () => {
        const sqlite = GraphService.db.storage.db;
        const before = sqlite.prepare('SELECT MAX(log_id) as maxId FROM GraphLog').get().maxId || 0;

        const emitted   = await WakeSubscriptionService.emitHeartbeatPulse({targetIdentity: '@alice'});
        const pulseRows = sqlite.prepare(`
            SELECT COUNT(*) as count
            FROM GraphLog
            WHERE log_id > ?
              AND entity_type = 'heartbeat_pulse'
        `).get(before).count;

        expect(emitted).toEqual({
            status        : 'skipped',
            reason        : 'no-active-interrupt-subscription',
            targetIdentity: '@alice'
        });
        expect(pulseRows).toBe(0);
    });

    test('emitHeartbeatPulse fires when only a SENT_TO_ME bridge-daemon subscription exists (Epic #11993 gate fix)', async () => {
        // Production agents establish bridge-daemon routing through SENT_TO_ME subscriptions.
        const sqlite           = GraphService.db.storage.db;
        const {subscriptionId} = insertDurableSubscription({
            trigger              : 'SENT_TO_ME',
            harnessTarget        : 'bridge-daemon',
            harnessTargetMetadata: {appName: 'Codex'}
        });
        const before = sqlite.prepare('SELECT MAX(log_id) as maxId FROM GraphLog').get().maxId || 0;

        const emitted = await WakeSubscriptionService.emitHeartbeatPulse({targetIdentity: '@alice'});

        expect(emitted.status).toBe('emitted');
        expect(emitted.targetIdentity).toBe('@alice');
        expect(emitted.entityId).toMatch(/^HEARTBEAT_PULSE:@alice:/);
        expect(emitted.logId).toBeGreaterThan(before);

        // resync now delivers the pulse through that existing bridge-daemon route.
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const res = await WakeSubscriptionService.resync({subscriptionId, sinceLogId: before});
            expect(res.eventsReplayed).toBe(1);
            expect(res.events[0]).toMatchObject({
                eventType    : 'wake/heartbeat_pulse',
                agentIdentity: '@alice',
                subscriptionId,
                payload      : {targetIdentity: '@alice'}
            });
        });
    });

    test('emitHeartbeatPulse still no-ops when only an mcp-notifications subscription exists', async () => {
        // Shape A remains outside the turn-priced host-interrupt transport contract.
        const sqlite = GraphService.db.storage.db;
        insertDurableSubscription({
            trigger              : 'SENT_TO_ME',
            harnessTarget        : 'mcp-notifications',
            harnessTargetMetadata: {appName: 'noop'}
        });
        const before = sqlite.prepare('SELECT MAX(log_id) as maxId FROM GraphLog').get().maxId || 0;

        const emitted = await WakeSubscriptionService.emitHeartbeatPulse({targetIdentity: '@alice'});

        expect(emitted.status).toBe('skipped');
        expect(emitted.reason).toBe('no-active-interrupt-subscription');
        const pulseRows = sqlite.prepare(`
            SELECT COUNT(*) as count FROM GraphLog
            WHERE log_id > ? AND entity_type = 'heartbeat_pulse'
        `).get(before).count;
        expect(pulseRows).toBe(0);
    });

    test('emitHeartbeatPulse fires when only an a2a-webhook subscription exists', async () => {
        insertDurableSubscription({
            trigger              : 'SENT_TO_ME',
            harnessTarget        : 'a2a-webhook',
            harnessTargetMetadata: {url: 'http://127.0.0.1:18080/wake', signingKey: 'test-key'}
        });

        const emitted = await WakeSubscriptionService.emitHeartbeatPulse({targetIdentity: '@alice'});

        expect(emitted.status).toBe('emitted');
        expect(emitted.entityId).toMatch(/^HEARTBEAT_PULSE:@alice:/);
    });
    // -----------------------------------------------------------------------------
    // pump()
    // -----------------------------------------------------------------------------

    test.describe('pump', () => {
        let emittedEvents = [];
        let webhookEvents = [];
        let mockMcpServer = {
            notification: async (event) => {
                emittedEvents.push(event);
            }
        };

        test.beforeEach(async () => {
            emittedEvents = [];
            webhookEvents = [];
            CoalescingEngineService.clearMcpServers();
            CoalescingEngineService.clearAll();
            WebhookDeliveryService.deliver = async (subscription, eventData) => {
                webhookEvents.push({subscription, eventData});
                return 'delivered';
            };
        });

        test('graceful no-op when CoalescingEngineService has no mcpServer registered', async () => {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'mcp-notifications'});
            });

            // Make a mutation
            GraphService.upsertNode({id: 'MSG:1', type: 'MESSAGE', properties: {from: '@bob'}});
            GraphService.linkNodes('MSG:1', '@alice', 'SENT_TO', 1.0);

            // pump shouldn't fail and shouldn't emit
            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();
            expect(emittedEvents.length).toBe(0);
        });

        test('emits raw event for matching mcp-notifications subscription (bypass coalescing) after pump', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                // mcp-notifications bypasses coalescing window and pushes immediately
                await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications'
                });
            });

            // Make a mutation
            GraphService.upsertNode({id: 'MSG:2', type: 'MESSAGE', properties: {from: '@bob', subject: 'hello'}});
            GraphService.linkNodes('MSG:2', '@alice', 'SENT_TO', 1.0);

            const originalEnqueue = CoalescingEngineService.enqueue;

            await WakeSubscriptionService.pump();

            // Wait for coalescing engine to dispatch
            await CoalescingEngineService.flushAll();

            CoalescingEngineService.enqueue = originalEnqueue;

            expect(emittedEvents.length).toBe(1);
            expect(emittedEvents[0].method).toBe('notifications/message');
            expect(emittedEvents[0].params.eventType).toBe('wake/sent_to_me');
            expect(emittedEvents[0].params.payload.messageId).toBe('MSG:2');
            expect(emittedEvents[0].params.payload.from).toBe('@bob');
            expect(emittedEvents[0].params.payload.subject).toBe('hello');
        });

        test('preserves the typed Task snapshot/id and ignores later generic MESSAGE rewrites (#15114)', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({
                    trigger      : 'TASK_STATE_CHANGED',
                    harnessTarget: 'mcp-notifications'
                });
            });

            appendTaskEvent({
                eventId       : 'task-event-pump',
                taskId        : 'MSG:TASK-AUTHORITATIVE-CLOCK',
                previousState : 'Working',
                newState      : 'InputRequired',
                lastModifiedAt: '2026-07-12T20:01:02.003Z'
            });

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents).toHaveLength(1);
            expect(emittedEvents[0].params).toMatchObject({
                eventType    : 'wake/task_state_changed',
                eventId      : expect.any(String),
                sourceEventId: 'task-event-pump',
                agentIdentity: '@alice',
                payload      : {
                    taskId        : 'MSG:TASK-AUTHORITATIVE-CLOCK',
                    previousState : 'Working',
                    newState      : 'InputRequired',
                    originator    : '@bob',
                    assignee      : '@alice',
                    lastModifiedAt: '2026-07-12T20:01:02.003Z'
                }
            });

            GraphService.upsertNode({
                id        : 'MSG:TASK-AUTHORITATIVE-CLOCK',
                type      : 'MESSAGE',
                properties: {
                    from                   : '@bob',
                    lastModifiedAt         : '2026-07-12T20:01:02.003Z',
                    readAt                 : new Date().toISOString(),
                    taskAssignmentAuthority: 'memory-core.v1',
                    task                   : {state: 'InputRequired', assignee: '@alice'}
                }
            });
            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents).toHaveLength(1);
        });

        test('does not emit SENT_TO_ME wake for wakeSuppressed mailbox-only messages', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications'
                });
            });

            GraphService.upsertNode({
                id        : 'MSG:SUPPRESSED',
                type      : 'MESSAGE',
                properties: {
                    from          : '@alice',
                    to            : '@alice',
                    subject       : 'Sunset handover',
                    readAt        : null,
                    taggedConcepts: ['sunset-protocol-handover'],
                    wakeSuppressed: true
                }
            });
            GraphService.linkNodes('MSG:SUPPRESSED', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents.length).toBe(0);
            expect(GraphService.db.nodes.get('MSG:SUPPRESSED').properties.readAt).toBeNull();
        });

        test('does not emit SENT_TO_ME wake for already-read direct messages', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications'
                });
            });

            GraphService.upsertNode({
                id        : 'MSG:READ-DIRECT',
                type      : 'MESSAGE',
                properties: {
                    from   : '@bob',
                    to     : '@alice',
                    subject: 'already handled',
                    readAt : '2026-06-04T12:00:00.000Z'
                }
            });
            GraphService.linkNodes('MSG:READ-DIRECT', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents).toEqual([]);
        });

        test('emits wake/permission_granted carrying payload.grantedAt for a CAN_* grant edge', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({
                    trigger      : 'PERMISSION_GRANTED',
                    harnessTarget: 'mcp-notifications'
                });
            });

            // A CAN_REPLY_TO grant edge from @bob to the subscription owner @alice. The wake eval reads
            // only the edge (type / source / target), so a raw link mirrors the real grant for this test.
            GraphService.upsertNode({id: '@bob', type: 'AGENT_IDENTITY', properties: {}});
            GraphService.linkNodes('@bob', '@alice', 'CAN_REPLY_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents.length).toBe(1);
            expect(emittedEvents[0].params.eventType).toBe('wake/permission_granted');
            expect(emittedEvents[0].params.payload.scope).toBe('CAN_REPLY_TO');
            expect(emittedEvents[0].params.payload.grantedBy).toBe('@bob');
            // payload.grantedAt is a documented wire-contract field — a delivery-time ISO stamp, distinct
            // from the envelope's emittedAt. Regression guard for the shared-evaluator consolidation.
            expect(typeof emittedEvents[0].params.payload.grantedAt).toBe('string');
        });

        test('emits only unread recipient receipts for broadcast SENT_TO_ME wake', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications'
                });
            });

            GraphService.upsertNode({
                id        : 'MSG:BROADCAST-READ',
                type      : 'MESSAGE',
                properties: {from: '@bob', to: 'AGENT:*', subject: 'read receipt', readAt: null}
            });
            GraphService.linkNodes('MSG:BROADCAST-READ', 'AGENT:*', 'SENT_TO', 1.0);
            GraphService.linkNodes('MSG:BROADCAST-READ', '@alice', 'DELIVERED_TO', 1.0, {
                deliveredAt : '2026-06-04T12:00:00.000Z',
                readAt      : '2026-06-04T12:01:00.000Z',
                deliveryKind: 'broadcast'
            });

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents).toEqual([]);

            GraphService.upsertNode({
                id        : 'MSG:BROADCAST-UNREAD',
                type      : 'MESSAGE',
                properties: {from: '@bob', to: 'AGENT:*', subject: 'unread receipt', readAt: null}
            });
            GraphService.linkNodes('MSG:BROADCAST-UNREAD', 'AGENT:*', 'SENT_TO', 1.0);
            GraphService.linkNodes('MSG:BROADCAST-UNREAD', '@alice', 'DELIVERED_TO', 1.0, {
                deliveredAt : '2026-06-04T12:02:00.000Z',
                readAt      : null,
                deliveryKind: 'broadcast'
            });

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents.length).toBe(1);
            expect(emittedEvents[0].params.eventType).toBe('wake/sent_to_me');
            expect(emittedEvents[0].params.payload).toMatchObject({
                messageId  : 'MSG:BROADCAST-UNREAD',
                isBroadcast: true,
                subject    : 'unread receipt'
            });
        });

        test('does not duplicate receipt-backed broadcasts through the AGENT:* edge', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications'
                });
            });

            GraphService.upsertNode({
                id        : 'MSG:BROADCAST-DEDUP',
                type      : 'MESSAGE',
                properties: {from: '@bob', to: 'AGENT:*', subject: 'dedupe', readAt: null}
            });
            GraphService.linkNodes('MSG:BROADCAST-DEDUP', 'AGENT:*', 'SENT_TO', 1.0);
            GraphService.linkNodes('MSG:BROADCAST-DEDUP', '@alice', 'DELIVERED_TO', 1.0, {
                deliveredAt : '2026-06-04T12:03:00.000Z',
                readAt      : null,
                deliveryKind: 'broadcast'
            });

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents.length).toBe(1);
            expect(emittedEvents[0].params.payload.messageId).toBe('MSG:BROADCAST-DEDUP');
        });

        test('legacy AGENT:* broadcasts still respect message-level readAt', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications'
                });
            });

            GraphService.upsertNode({
                id        : 'MSG:LEGACY-READ',
                type      : 'MESSAGE',
                properties: {
                    from   : '@bob',
                    to     : 'AGENT:*',
                    subject: 'legacy read',
                    readAt : '2026-06-04T12:04:00.000Z'
                }
            });
            GraphService.linkNodes('MSG:LEGACY-READ', 'AGENT:*', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents).toEqual([]);
        });

        test('does not emit for non-matching subscription', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications',
                    filters      : { priority: 'high' }
                });
            });

            // Make a mutation that does NOT match the filter
            GraphService.upsertNode({id: 'MSG:3', type: 'MESSAGE', properties: {from: '@bob', priority: 'low'}});
            GraphService.linkNodes('MSG:3', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();
            expect(emittedEvents.length).toBe(0);
        });

        test('advances liveCursor per delta.lastLogId', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);
            const initialCursor = WakeSubscriptionService.liveCursor;

            GraphService.upsertNode({id: 'MSG:4', type: 'MESSAGE', properties: {}});
            await WakeSubscriptionService.pump();

            expect(WakeSubscriptionService.liveCursor).toBeGreaterThan(initialCursor);
        });

        test('warms cache with active mcp-notifications subscriptions on first call', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            let subId;
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'mcp-notifications'});
                subId = res.subscriptionId;
            });

            // Manually clear cache to simulate a fresh boot
            WakeSubscriptionService.subscriptionCache.clear();
            expect(WakeSubscriptionService.subscriptionCache.has(subId)).toBe(false);

            GraphService.upsertNode({id: 'MSG:5', type: 'MESSAGE', properties: {from: '@bob'}});
            GraphService.linkNodes('MSG:5', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            // Should have lazily warmed the cache and successfully emitted
            expect(WakeSubscriptionService.subscriptionCache.has(subId)).toBe(true);
            expect(emittedEvents.length).toBe(1);
        });

        test('dispatches the first event to a cache-cold durable mcp-notifications route after restart (#16258)', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            const {subscriptionId} = insertDurableSubscription({
                harnessTarget        : 'mcp-notifications',
                harnessTargetMetadata: {}
            });

            expect(GraphService.db.nodes.get(subscriptionId) || null).toBeNull();
            WakeSubscriptionService.subscriptionCache.clear();

            GraphService.upsertNode({
                id        : 'MSG:COLD-MCP-ROUTE',
                type      : 'MESSAGE',
                properties: {from: '@bob', subject: 'first post-restart event'}
            });
            GraphService.linkNodes('MSG:COLD-MCP-ROUTE', '@alice', 'SENT_TO', 1.0);
            const expectedCursor = GraphService.db.storage.db
                .prepare('SELECT MAX(log_id) as maxId FROM GraphLog')
                .get().maxId;

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(WakeSubscriptionService.subscriptionCache.has(subscriptionId)).toBe(true);
            expect(WakeSubscriptionService.liveCursor).toBe(expectedCursor);
            expect(emittedEvents).toHaveLength(1);
            expect(emittedEvents[0].params.payload.messageId).toBe('MSG:COLD-MCP-ROUTE');
        });

        test('dispatches the first event to a cache-cold durable a2a-webhook route after restart (#16258)', async () => {
            const {subscriptionId} = insertDurableSubscription({
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {
                    url       : 'http://127.0.0.1:3199/wake',
                    signingKey: 'test-signing-key'
                }
            });

            expect(GraphService.db.nodes.get(subscriptionId) || null).toBeNull();
            WakeSubscriptionService.subscriptionCache.clear();

            GraphService.upsertNode({
                id  : 'MSG:COLD-WEBHOOK-ROUTE',
                type: 'MESSAGE',
                // Production MESSAGE rows always carry the canonical `sentAt` (MailboxService
                // stamps it); the digest path age-gates on it, so the fixture must too.
                properties: {from: '@bob', subject: 'first post-restart webhook', sentAt: new Date().toISOString()}
            });
            GraphService.linkNodes('MSG:COLD-WEBHOOK-ROUTE', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(WakeSubscriptionService.subscriptionCache.has(subscriptionId)).toBe(true);
            expect(webhookEvents).toHaveLength(1);
            expect(webhookEvents[0].eventData.payload.sourceEventIds).toContain('MSG:COLD-WEBHOOK-ROUTE');
        });

        test('pumps a cache-cold durable route whose `status` was never written (#16331)', async () => {
            // The hot push path used to compare `sub.status === 'active'` directly. Hydration
            // preserves an absent `status` as absent rather than synthesizing one, so a legacy row
            // was published into the manifest by the builder and then never dispatched here — a
            // route that reads armed on every surface and delivers nothing. This is the delivery-
            // critical half of the convergence; the manifest/health pair alone cannot witness it.
            CoalescingEngineService.addMcpServer(mockMcpServer);

            const {subscriptionId} = insertDurableSubscription({
                harnessTarget        : 'mcp-notifications',
                harnessTargetMetadata: {}
            });

            // Strip the property from the PERSISTED row. Passing `status: undefined` to the helper
            // does not work — its `status = 'active'` default parameter fires on undefined, so the
            // row comes back fully active and the spec would silently test the ordinary case.
            GraphService.db.storage.db
                .prepare(`UPDATE Nodes SET data = json_remove(data, '$.properties.status') WHERE id = ?`)
                .run(subscriptionId);

            // POSITIVE CONTROL on the fixture: the persisted row must really lack the property, not
            // carry an empty or null one. This assertion is what caught the default-parameter trap
            // above; without it the test below passes against a row that was never the specimen.
            const persisted = JSON.parse(
                GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(subscriptionId).data
            );
            expect(Object.hasOwn(persisted.properties, 'status')).toBe(false);

            WakeSubscriptionService.subscriptionCache.clear();

            GraphService.upsertNode({
                id        : 'MSG:COLD-NO-STATUS',
                type      : 'MESSAGE',
                properties: {from: '@bob', subject: 'event for a row with no status'}
            });
            GraphService.linkNodes('MSG:COLD-NO-STATUS', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(WakeSubscriptionService.subscriptionCache.has(subscriptionId)).toBe(true);
            expect(emittedEvents).toHaveLength(1);
            expect(emittedEvents[0].params.payload.messageId).toBe('MSG:COLD-NO-STATUS');
        });

        test('a durable route explicitly marked `retired` is still NOT pumped (#16331)', async () => {
            // The negative half. Absence is the ONLY defaulted case; an explicitly written terminal
            // status must stay inert. Without this, the spec above would also pass against a policy
            // that simply admitted everything.
            CoalescingEngineService.addMcpServer(mockMcpServer);

            insertDurableSubscription({
                harnessTarget        : 'mcp-notifications',
                harnessTargetMetadata: {},
                status               : 'retired'
            });

            WakeSubscriptionService.subscriptionCache.clear();

            GraphService.upsertNode({
                id        : 'MSG:COLD-RETIRED',
                type      : 'MESSAGE',
                properties: {from: '@bob', subject: 'event for a retired row'}
            });
            GraphService.linkNodes('MSG:COLD-RETIRED', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents).toHaveLength(0);
        });

        test('refreshes non-deliverable durable routes and removes deleted cached routes (#16258)', async () => {
            const retired = insertDurableSubscription({
                subscriptionId: 'WAKE_SUB:durable-retired',
                harnessTarget : 'a2a-webhook',
                status        : 'retired'
            });
            const disabled = insertDurableSubscription({
                subscriptionId: 'WAKE_SUB:durable-disabled',
                harnessTarget : 'disabled'
            });
            const degraded = insertDurableSubscription({
                subscriptionId: 'WAKE_SUB:durable-degraded',
                harnessTarget : 'a2a-webhook',
                status        : 'degraded'
            });
            const deletedId = 'WAKE_SUB:deleted-route';

            for (const id of [retired.subscriptionId, disabled.subscriptionId, degraded.subscriptionId, deletedId]) {
                WakeSubscriptionService.subscriptionCache.set(id, {
                    id,
                    agentIdentity: '@alice',
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'a2a-webhook',
                    status       : 'active'
                });
            }

            GraphService.upsertNode({id: 'MSG:NON-DELIVERABLE-ROUTES', type: 'MESSAGE', properties: {from: '@bob'}});
            GraphService.linkNodes('MSG:NON-DELIVERABLE-ROUTES', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(WakeSubscriptionService.subscriptionCache.get(retired.subscriptionId).status).toBe('retired');
            expect(WakeSubscriptionService.subscriptionCache.get(disabled.subscriptionId).harnessTarget).toBe('disabled');
            expect(WakeSubscriptionService.subscriptionCache.get(degraded.subscriptionId).status).toBe('degraded');
            expect(WakeSubscriptionService.subscriptionCache.has(deletedId)).toBe(false);
            expect(webhookEvents).toEqual([]);
        });

        test('retains graph-resident warmup when raw SQLite is unavailable (#16258)', async () => {
            let subscriptionId;
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                ({subscriptionId} = await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications'
                }));
            });

            WakeSubscriptionService.subscriptionCache.clear();

            const storage = GraphService.db.storage;
            const sqlite  = storage.db;
            storage.db    = null;
            try {
                WakeSubscriptionService._warmPushSubscriptions();
            } finally {
                storage.db = sqlite;
            }

            expect(WakeSubscriptionService.subscriptionCache.has(subscriptionId)).toBe(true);
        });

        test('dispatches a2a-webhook while skipping bridge-daemon and disabled targets', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({
                    trigger              : 'SENT_TO_ME',
                    harnessTarget        : 'bridge-daemon',
                    harnessTargetMetadata: {appName: 'Claude'}
                });
                await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'a2a-webhook', harnessTargetMetadata: {url: 'test'}});
                await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'disabled'});
            });

            GraphService.upsertNode({id: 'MSG:6', type: 'MESSAGE', properties: {from: '@bob', sentAt: new Date().toISOString()}});
            GraphService.linkNodes('MSG:6', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(emittedEvents.length).toBe(0);
            expect(webhookEvents).toHaveLength(1);
            expect(webhookEvents[0].eventData.eventType).toBe('wake/digest');
            expect(webhookEvents[0].eventData.payload.sourceEventIds).toContain('MSG:6');
        });

        // The push twin of poll-digest's rotation hold: the hold the entrypoint injects, read from the
        // graph, keeps the digest queued; the transport is the spec's recording stub.
        for (const [release, act] of [
            ['a prompt after the receipt', ({insert}) => insert('AGENT_TURN_PRESENCE:@alice:typed', 'AGENT_TURN_PRESENCE', {
                agentIdentity: '@alice', turnId: 'typed', startedAt: new Date().toISOString(), status: 'active'
            })],
            ['a settled rotation', ({setReceipt}) => setReceipt({sessionRotation: {state: 'completed'}})],
            // the lane closes a receipt the receiver's record ended, well inside the window
            ['a rotation the receiver ended', ({setReceipt}) => setReceipt({sessionRotation: {state: 'incomplete', reason: 'receiver-failed', receiverState: 'failed'}})],
            ['the end of its window', ({setReceipt}) => setReceipt({
                sentAt: new Date(Date.now() - AiConfig.orchestrator.sessionRotation.windowMs - 60 * 1000).toISOString()
            })]
        ]) {
            test(`the push digest waits while a sunset receipt waits for its rotation, and ${release} releases it with the wakes queued before the receipt (#1383)`, async () => {
                const sqlite    = GraphService.db.storage.db,
                      receiptId = 'MESSAGE:push-hold-receipt',
                      receipt   = {from: '@alice', to: '@alice', subject: '[sunset]', sentAt: new Date(Date.now() - 60 * 1000).toISOString(), taggedConcepts: ['sunset-protocol-handover']},
                      insert    = (id, label, properties) => sqlite.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)')
                          .run(id, '@alice', JSON.stringify({id, label, type: label, properties})),
                      setReceipt = changes => sqlite.prepare('UPDATE Nodes SET data = ? WHERE id = ?')
                          .run(JSON.stringify({id: receiptId, label: 'MESSAGE', type: 'MESSAGE', properties: {...receipt, ...changes}}), receiptId),
                      message    = id => {
                          GraphService.upsertNode({id, type: 'MESSAGE', properties: {from: '@bob', sentAt: new Date().toISOString()}});
                          GraphService.linkNodes(id, '@alice', 'SENT_TO', 1.0)
                      };

                CoalescingEngineService.configure(AiConfig.orchestrator.wakeDispatch, {
                    resolveDeliveryHold: identity => WakeSubscriptionService.holdsWakesForRotation(identity)
                });

                try {
                    await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                        await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'a2a-webhook', harnessTargetMetadata: {url: 'test'}});
                        await callTool('manage_wake_subscription', {
                            action               : 'subscribe', trigger: 'SESSION_ROTATE', filters: {}, harnessTarget: 'a2a-webhook',
                            harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', url: BOOT_URL}
                        })
                    });

                    message('MSG:QUEUED-BEFORE-RECEIPT');
                    await WakeSubscriptionService.pump();
                    insert(receiptId, 'MESSAGE', receipt);
                    message('MSG:SENT-AFTER-RECEIPT');
                    await WakeSubscriptionService.pump();
                    await CoalescingEngineService.flushAll();

                    expect(webhookEvents).toEqual([]);

                    act({insert, setReceipt});
                    await CoalescingEngineService.flushAll();

                    expect(webhookEvents).toHaveLength(1);
                    expect(webhookEvents[0].eventData.eventType).toBe('wake/digest');
                    expect(webhookEvents[0].eventData.payload.sourceEventIds).toEqual(
                        expect.arrayContaining(['MSG:QUEUED-BEFORE-RECEIPT', 'MSG:SENT-AFTER-RECEIPT'])
                    )
                } finally {
                    sqlite.prepare("DELETE FROM Nodes WHERE id IN (?, 'AGENT_TURN_PRESENCE:@alice:typed')").run(receiptId)
                }
            });
        }

        test('refreshes a cached webhook route after it degrades', async () => {
            let subscriptionId;

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const result = await WakeSubscriptionService.subscribe({
                    trigger              : 'SENT_TO_ME',
                    harnessTarget        : 'a2a-webhook',
                    harnessTargetMetadata: {url: 'test'}
                });
                subscriptionId = result.subscriptionId;
            });

            const subscription = GraphService.db.nodes.get(subscriptionId);
            GraphService.upsertNode({
                id        : subscriptionId,
                type      : 'WAKE_SUBSCRIPTION',
                properties: {
                    ...subscription.properties,
                    status: 'degraded'
                }
            });
            GraphService.upsertNode({id: 'MSG:DEGRADED-WEBHOOK', type: 'MESSAGE', properties: {from: '@bob'}});
            GraphService.linkNodes('MSG:DEGRADED-WEBHOOK', '@alice', 'SENT_TO', 1.0);

            await WakeSubscriptionService.pump();
            await CoalescingEngineService.flushAll();

            expect(WakeSubscriptionService.subscriptionCache.get(subscriptionId).status).toBe('degraded');
            expect(webhookEvents).toEqual([]);
        });

        test('concurrent pump() invocations do not double-emit', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'mcp-notifications'});
            });

            GraphService.upsertNode({id: 'MSG:7', type: 'MESSAGE', properties: {from: '@bob'}});
            GraphService.linkNodes('MSG:7', '@alice', 'SENT_TO', 1.0);

            // Execute concurrent pumps
            await Promise.all([
                WakeSubscriptionService.pump(),
                WakeSubscriptionService.pump()
            ]);

            await CoalescingEngineService.flushAll();

            // If the race condition was present, both might emit the same event
            expect(emittedEvents.length).toBe(1);
        });

        test('yields between bounded GraphLog pages before the full backlog is drained (#16677)', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({trigger: 'TASK_STATE_CHANGED', harnessTarget: 'mcp-notifications'});
            });

            const sqlite = GraphService.db.storage.db;
            WakeSubscriptionService.liveCursor = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

            const sourceEventIds = [];
            for (let index = 0; index < 5; index++) {
                const sourceEventId = `task-page-event-${index}`;
                sourceEventIds.push(sourceEventId);
                appendTaskEvent({eventId: sourceEventId, taskId: `MSG:PAGE-${index}`});
            }

            const initialCursor   = WakeSubscriptionService.liveCursor;
            const finalCursor     = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId;
            const originalSize    = WakeSubscriptionService.pumpBatchSize;
            let   cursorAtControl = null;

            WakeSubscriptionService.pumpBatchSize = 2;

            try {
                const controlTurn = new Promise(resolve => setImmediate(() => {
                    cursorAtControl = WakeSubscriptionService.liveCursor;
                    resolve();
                }));
                const pump = WakeSubscriptionService.pump();

                await controlTurn;
                expect(cursorAtControl).toBeGreaterThan(initialCursor);
                expect(cursorAtControl).toBeLessThan(finalCursor);

                await pump;
                await CoalescingEngineService.flushAll();

                expect(WakeSubscriptionService.liveCursor).toBe(finalCursor);
                expect(emittedEvents.map(event => event.params.sourceEventId)).toEqual(sourceEventIds);
            } finally {
                WakeSubscriptionService.pumpBatchSize = originalSize;
            }
        });

        test('folds a pump trigger and new event arriving during a paged drain into the same single-flight (#16677)', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({trigger: 'TASK_STATE_CHANGED', harnessTarget: 'mcp-notifications'});
            });

            const sqlite = GraphService.db.storage.db;
            WakeSubscriptionService.liveCursor = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

            for (let index = 0; index < 4; index++) {
                appendTaskEvent({eventId: `task-concurrent-event-${index}`, taskId: `MSG:CONCURRENT-${index}`});
            }

            const originalSize = WakeSubscriptionService.pumpBatchSize;
            WakeSubscriptionService.pumpBatchSize = 2;

            try {
                const appendDuringYield = new Promise(resolve => setImmediate(() => {
                    appendTaskEvent({eventId: 'task-concurrent-event-tail', taskId: 'MSG:CONCURRENT-TAIL'});
                    void WakeSubscriptionService.pump();
                    resolve();
                }));

                await Promise.all([WakeSubscriptionService.pump(), appendDuringYield]);
                await CoalescingEngineService.flushAll();

                const finalCursor = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId;
                expect(WakeSubscriptionService.liveCursor).toBe(finalCursor);
                expect(emittedEvents.map(event => event.params.sourceEventId)).toEqual([
                    'task-concurrent-event-0',
                    'task-concurrent-event-1',
                    'task-concurrent-event-2',
                    'task-concurrent-event-3',
                    'task-concurrent-event-tail'
                ]);
            } finally {
                WakeSubscriptionService.pumpBatchSize = originalSize;
            }
        });

        test('yields before draining a coalesced sub-page tail (#16677)', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({trigger: 'TASK_STATE_CHANGED', harnessTarget: 'mcp-notifications'});
            });

            const storage = GraphService.db.storage;
            const sqlite  = storage.db;
            WakeSubscriptionService.liveCursor = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

            const firstLogId = appendTaskEvent({
                eventId: 'task-coalesced-page-event',
                taskId : 'MSG:COALESCED-PAGE'
            }).logId;
            const originalGetLatestLogId = storage.getLatestLogId;
            let   latestReadCount        = 0;
            let   tailLogId              = null;
            let   cursorAtControl        = null;

            storage.getLatestLogId = function() {
                latestReadCount += 1;
                // The first read freezes the snapshot; the second is its tail check. Injecting here
                // models an external writer advancing the shared journal between those statements.
                if (latestReadCount === 2) {
                    tailLogId = appendTaskEvent({
                        eventId: 'task-coalesced-tail-event',
                        taskId : 'MSG:COALESCED-TAIL'
                    }).logId;
                }

                return originalGetLatestLogId.call(this);
            };

            try {
                const controlTurn = new Promise(resolve => setImmediate(() => {
                    cursorAtControl = WakeSubscriptionService.liveCursor;
                    resolve();
                }));
                const pump = WakeSubscriptionService.pump();

                await Promise.all([controlTurn, pump]);
                expect(cursorAtControl).toBe(firstLogId);
                expect(cursorAtControl).toBeLessThan(tailLogId);

                await CoalescingEngineService.flushAll();

                expect(WakeSubscriptionService.liveCursor).toBe(tailLogId);
                expect(emittedEvents.map(event => event.params.sourceEventId)).toEqual([
                    'task-coalesced-page-event',
                    'task-coalesced-tail-event'
                ]);
            } finally {
                storage.getLatestLogId = originalGetLatestLogId;
            }
        });

        test('evaluates a repeatedly rewritten entity once per frozen paged snapshot (#16677)', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'mcp-notifications'});
            });

            GraphService.upsertNode({id: 'MSG:PAGED-REWRITE', type: 'MESSAGE', properties: {from: '@bob'}});
            GraphService.linkNodes('MSG:PAGED-REWRITE', '@alice', 'SENT_TO', 1.0);

            const sqlite = GraphService.db.storage.db;
            WakeSubscriptionService.liveCursor = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

            GraphService.linkNodes('MSG:PAGED-REWRITE', '@alice', 'SENT_TO', 1.0, {revision: 1});
            GraphService.linkNodes('MSG:PAGED-REWRITE', '@alice', 'SENT_TO', 1.0, {revision: 2});
            GraphService.linkNodes('MSG:PAGED-REWRITE', '@alice', 'SENT_TO', 1.0, {revision: 3});

            const originalSize = WakeSubscriptionService.pumpBatchSize;
            const finalLogId   = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId;
            WakeSubscriptionService.pumpBatchSize = 1;

            try {
                await WakeSubscriptionService.pump();
                await CoalescingEngineService.flushAll();

                expect(emittedEvents).toHaveLength(1);
                expect(emittedEvents[0].params.payload.messageId).toBe('MSG:PAGED-REWRITE');
                expect(WakeSubscriptionService.liveCursor).toBe(finalLogId);
            } finally {
                WakeSubscriptionService.pumpBatchSize = originalSize;
            }
        });

        test('does not advance the cursor past a page whose evaluation fails (#16677)', async () => {
            CoalescingEngineService.addMcpServer(mockMcpServer);

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.subscribe({trigger: 'TASK_STATE_CHANGED', harnessTarget: 'mcp-notifications'});
            });

            const sqlite = GraphService.db.storage.db;
            WakeSubscriptionService.liveCursor = sqlite.prepare('SELECT MAX(log_id) AS maxId FROM GraphLog').get().maxId || 0;

            const logIds = [];
            for (let index = 0; index < 4; index++) {
                logIds.push(appendTaskEvent({eventId: `task-failure-event-${index}`, taskId: `MSG:FAILURE-${index}`}).logId);
            }

            const originalSize     = WakeSubscriptionService.pumpBatchSize;
            const originalEvaluate = WakeSubscriptionService._evaluateTypedEventAgainstSubscription;
            WakeSubscriptionService.pumpBatchSize = 2;
            WakeSubscriptionService._evaluateTypedEventAgainstSubscription = (trace, subscription) => {
                if (trace.event_id === 'task-failure-event-3') throw new Error('injected page failure');
                return originalEvaluate.call(WakeSubscriptionService, trace, subscription);
            };

            try {
                await WakeSubscriptionService.pump();
                await CoalescingEngineService.flushAll();

                expect(WakeSubscriptionService.liveCursor).toBe(logIds[1]);
                expect(emittedEvents.map(event => event.params.sourceEventId)).toEqual([
                    'task-failure-event-0',
                    'task-failure-event-1'
                ]);

                WakeSubscriptionService._evaluateTypedEventAgainstSubscription = originalEvaluate;
                await WakeSubscriptionService.pump();
                await CoalescingEngineService.flushAll();

                expect(WakeSubscriptionService.liveCursor).toBe(logIds[3]);
                expect(emittedEvents.map(event => event.params.sourceEventId)).toEqual([
                    'task-failure-event-0',
                    'task-failure-event-1',
                    'task-failure-event-2',
                    'task-failure-event-3'
                ]);
            } finally {
                WakeSubscriptionService.pumpBatchSize = originalSize;
                WakeSubscriptionService._evaluateTypedEventAgainstSubscription = originalEvaluate;
            }
        });
    });

    test.describe('who_is_online (#13498 Substrate B)', () => {
        const T0   = '2026-06-19T12:00:00.000Z',
              T0ms = new Date(T0).getTime(),
              iso  = ms => new Date(ms).toISOString();

        function seedAgent(id, {accountType = 'agent', participationStatus = 'active', family = 'claude', githubLogin = id, ...extra} = {}) {
            GraphService.upsertNode({
                id,
                type      : 'AgentIdentity',
                name      : id,
                properties: {accountType, participationStatus, family, displayName: id, githubLogin, ...extra}
            });
        }

        function seedActivity(owner, {timestamp = T0} = {}) {
            // Mirrors a swarm (stdio) add_memory graph projection: an AGENT_MEMORY node carrying
            // agentIdentity + timestamp and NO userId (→ user_id NULL → RLS-visible to every caller,
            // as stdio-mode memories are). The who_is_online recency read keys on this node.
            GraphService.upsertNode({
                id        : `AGENT_MEMORY:${owner}:${timestamp}`,
                type      : 'AGENT_MEMORY',
                name      : `Memory: ${timestamp}`,
                properties: {agentIdentity: owner, timestamp, sessionId: 'sess-test'}
            });
        }

        function seedBeacon(owner, {turnId = 'turn-1', startedAt = T0, freshUntil, expiresAt} = {}) {
            // Mirrors TurnPresenceService.recordTurnPresence's active turn-presence node — the local
            // beacon who_is_online consults for the mid-turn rescue (fresh = freshUntil > now) —
            // owner key included: an ownerless fixture is visible to every reader, so it hid a peer-blind read.
            GraphService.upsertNode({
                id        : `AGENT_TURN_PRESENCE:${owner}:${turnId}`,
                type      : 'AGENT_TURN_PRESENCE',
                name      : `TurnPresence ${owner}`,
                properties: {
                    agentIdentity : owner,
                    turnId,
                    startedAt,
                    lastProgressAt: startedAt,
                    status        : 'active',
                    freshUntil    : freshUntil || iso(T0ms + 5 * 60 * 1000),
                    expiresAt     : expiresAt  || iso(T0ms + 60 * 60 * 1000),
                    userId        : normalizeUserId(owner),
                    sharedEntity  : false
                }
            });
        }

        test('participationStatus hard gate: benched reports offline even with fresh activity (verbose)', async () => {
            seedAgent('@neo-benched', {participationStatus: 'operator_benched'});
            seedActivity('@neo-benched', {timestamp: T0});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-benched');

            expect(entry).toBeTruthy();
            expect(entry.online).toBe(false);
            expect(entry.participationStatus).toBe('operator_benched');
            expect(entry.reason).toContain('benched');
        });

        test('a row carries the node\'s own participation words, the operator\'s reason and date (#874)', async () => {
            seedAgent('@neo-benched-words', {participationStatus: 'operator_benched', statusReason: 'the flatrate ended', since: '2026-10-01T00:00:00.000Z'});
            seedAgent('@neo-active-words', {participationStatus: 'active'});

            const
                {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)}),
                signals  = identity => agents.find(a => a.identity === identity).signals;

            expect(signals('@neo-benched-words')).toMatchObject({participationStatus: 'operator_benched', statusReason: 'the flatrate ended', participationSince: '2026-10-01T00:00:00.000Z'});
            expect(signals('@neo-active-words')).toMatchObject({participationStatus: 'active', statusReason: null, participationSince: null});
        });

        test('a host Fleet reads the node\'s bench through the in-process projection (#874)', async () => {
            seedAgent('@neo-host-benched', {participationStatus: 'operator_benched', statusReason: 'the flatrate ended', since: '2026-10-01T00:00:00.000Z'});

            const
                readPresence = createHostWhoIsOnlineReader(async () => ({wakeSubscriptions: WakeSubscriptionService, graph: GraphService})),
                {states}     = await readFleetPresenceSnapshot({agents: [{id: 'host-seat', githubUsername: 'neo-host-benched'}], readPresence});

            expect(states[0]).toMatchObject({
                participation    : {status: 'operator_benched', reason: 'the flatrate ended', since: '2026-10-01T00:00:00.000Z'},
                participationRead: {state: 'read'}
            });
        });

        test('stale provider validation stamps only the matching identity and clears on the next projection', async () => {
            const {getAuthValidationStaleness} = await import('../../../../../../ai/mcp/server/shared/services/AuthService.mjs'),
                  registry                     = getAuthValidationStaleness(),
                  since                        = Date.parse('2026-06-19T11:55:00.000Z');

            seedAgent('@neo-stale-auth', {githubLogin: '@neo-stale-auth'});
            seedAgent('@neo-fresh-auth', {githubLogin: '@neo-fresh-auth'});
            seedActivity('@neo-stale-auth');
            seedActivity('@neo-fresh-auth');

            registry.clear();

            try {
                // Provider login is bare and case-variant; the roster stores the operational @ form.
                registry.set('github-pat', {since, user: 'NEO-STALE-AUTH'});

                let {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)}),
                    stale    = agents.find(agent => agent.identity === '@neo-stale-auth'),
                    fresh    = agents.find(agent => agent.identity === '@neo-fresh-auth');

                expect(stale).toMatchObject({validationState: 'stale-validated', since});
                expect(fresh.validationState).toBeUndefined();
                expect(fresh.since).toBeUndefined();

                registry.clear();
                ({agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)}));
                stale = agents.find(agent => agent.identity === '@neo-stale-auth');

                expect(stale.validationState).toBeUndefined();
                expect(stale.since).toBeUndefined()
            } finally {
                registry.clear()
            }
        });

        test('#14750 rostered residents project + filter via admitted family source: a spoofed flat family neither reports nor routes', async () => {
            WakeSubscriptionService.familySourceReader = () => buildAdmittedFamilySource([
                {id: '@neo-gemini-julia', family: 'gemini', providerUserId: '8101'}
            ]);

            try {
                seedAgent('@neo-gemini-julia', {family: 'spoofed-fam'});

                const trueFamily = await WakeSubscriptionService.whoIsOnline({family: 'gemini', verbose: true, now: new Date(T0)});
                const entry      = trueFamily.agents.find(a => a.identity === '@neo-gemini-julia');

                expect(entry).toBeTruthy();
                expect(entry.family).toBe('gemini');

                const spoofFamily = await WakeSubscriptionService.whoIsOnline({family: 'spoofed-fam', verbose: true, now: new Date(T0)});
                expect(spoofFamily.agents.find(a => a.identity === '@neo-gemini-julia')).toBeUndefined();
            } finally {
                WakeSubscriptionService.familySourceReader = null;
            }
        });

        test('#14750 / #1513 unbound flat family never qualifies or projects, and family-filtered whoIsOnline fails closed when source is unavailable', async () => {
            seedAgent('@runtime-provisioned-w', {family: 'provisioned-fam'});

            try {
                // Available source that does NOT bind @runtime-provisioned-w: flat family never matches or projects
                WakeSubscriptionService.familySourceReader = () => buildAdmittedFamilySource([
                    {id: '@alice', family: 'gpt', providerUserId: '8102'}
                ]);

                const filtered = await WakeSubscriptionService.whoIsOnline({family: 'provisioned-fam', verbose: true, now: new Date(T0)});
                expect(filtered.agents.find(a => a.identity === '@runtime-provisioned-w')).toBeUndefined();

                const unfiltered = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
                const row        = unfiltered.agents.find(a => a.identity === '@runtime-provisioned-w');
                expect(row).toBeTruthy();
                expect(row.family).toBeNull();

                // Unavailable family source must fail closed by code rather than falling back to flat node properties
                WakeSubscriptionService.familySourceReader = () => ({state: 'unavailable', code: 'publication-restore-fenced'});

                await expect(
                    WakeSubscriptionService.whoIsOnline({family: 'provisioned-fam', verbose: true, now: new Date(T0)})
                ).rejects.toMatchObject({code: 'publication-restore-fenced'});
            } finally {
                WakeSubscriptionService.familySourceReader = null;
            }
        });

        test('a row without a displayName takes the stored name, as an auto-provisioned identity has none (#1772)', async () => {
            GraphService.upsertNode({id: '@neo-provisioned-named', type: 'AgentIdentity', name: 'Nova', properties: {accountType: 'agent', participationStatus: 'active'}});
            GraphService.upsertNode({id: '@neo-provisioned-bare',  type: 'AgentIdentity', properties: {accountType: 'agent', participationStatus: 'active'}});
            seedAgent('@neo-rostered-named', {displayName: 'Rosa'});

            const
                {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)}),
                nameOf   = identity => agents.find(agent => agent.identity === identity).name;

            expect(nameOf('@neo-provisioned-named')).toBe('Nova');
            expect(nameOf('@neo-provisioned-bare')).toBe('@neo-provisioned-bare');
            expect(nameOf('@neo-rostered-named'), 'a displayName still wins').toBe('Rosa')
        });

        test('fresh add_memory activity → online (recency-primary, verbose)', async () => {
            seedAgent('@neo-active');
            seedActivity('@neo-active', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-active');

            expect(entry.online).toBe(true);
            expect(entry.reason).toContain('recent add_memory activity');
            expect(entry.signals.activityRecency.fresh).toBe(true);
        });

        test('stale add_memory activity → offline (past the freshness window, verbose)', async () => {
            seedAgent('@neo-stale');
            // last write 20 min ago — beyond the 15-min freshness window
            seedActivity('@neo-stale', {timestamp: iso(T0ms - 20 * 60 * 1000)});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-stale');

            expect(entry.online).toBe(false);
            expect(entry.reason).toContain('stale add_memory activity');
            expect(entry.signals.activityRecency.fresh).toBe(false);
            expect(entry.signals.turnPresence).toBeNull(); // no beacon → the rescue is a no-op, base verdict stands
        });

        test('stale add_memory but FRESH turn-presence beacon → online (local mid-turn rescue, verbose)', async () => {
            seedAgent('@neo-midturn');
            seedActivity('@neo-midturn', {timestamp: iso(T0ms - 20 * 60 * 1000)}); // memory stale
            seedBeacon('@neo-midturn', {freshUntil: iso(T0ms + 5 * 60 * 1000)});    // beacon fresh

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-midturn');

            expect(entry.online).toBe(true);
            expect(entry.reason).toContain('mid-turn rescue');
            expect(entry.signals.turnPresence.fresh).toBe(true);
        });

        test('a peer sees another seat\'s beacon: the mid-turn rescue holds across identities (#1400)', async () => {
            const TurnPresenceService = (await import('../../../../../../ai/services/memory-core/TurnPresenceService.mjs')).default,
                  asSeat              = (id, fn) => RequestContextService.run({userId: normalizeUserId(id), agentIdentityNodeId: id}, fn);

            seedAgent('@neo-peer-a');
            seedAgent('@neo-peer-b');
            seedActivity('@neo-peer-a', {timestamp: iso(T0ms - 20 * 60 * 1000)}); // A's add_memory is stale
            // the real writer under A's own context, so the beacon carries the owner key production stamps
            await asSeat('@neo-peer-a', () => TurnPresenceService.recordTurnPresence({action: 'start', source: 'spec', note: 'Bash', now: iso(T0ms - 60 * 1000)}));

            for (const reader of ['@neo-peer-b', '@neo-peer-a']) { // B is the defect; A is the positive control
                const {agents} = await asSeat(reader, () => WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)})),
                      entry    = agents.find(a => a.identity === '@neo-peer-a');

                expect(entry.online).toBe(true);
                expect(entry.reason).toContain('mid-turn rescue');
                expect(entry.signals.turnPresence.fresh).toBe(true);
                // the wire projection is unchanged: six fields, the beacon's `note` stays server-side
                expect(Object.keys(entry.signals.turnPresence).sort()).toEqual(['expiresAt', 'fresh', 'freshUntil', 'lastProgressAt', 'startedAt', 'turnId']);
            }
        });

        test('verbose rows carry each seat\'s capacity reading, and a pool reads its newest windows across the seats that share it', async () => {
            const TurnPresenceService = (await import('../../../../../../ai/services/memory-core/TurnPresenceService.mjs')).default,
                  asSeat              = (id, fn) => RequestContextService.run({userId: normalizeUserId(id), agentIdentityNodeId: id}, fn),
                  poolKey             = 'c'.repeat(32),
                  resetsAt            = iso(T0ms + 24 * 60 * 60 * 1000),
                  report              = (id, observedAt, windows) => asSeat(id, () => TurnPresenceService.recordTurnPresence({
                      action  : 'progress',
                      capacity: {observedAt, source: 'spec', poolKey, windows},
                      now     : observedAt
                  }));

            seedAgent('@neo-pool-a');
            seedAgent('@neo-pool-b');
            seedAgent('@neo-no-reading');
            // A reported the week's reset an hour ago; B's newer hook sample carries percentages only.
            await report('@neo-pool-a', iso(T0ms - 60 * 60 * 1000), [{kind: 'weekly', percentUsed: 80, resetsAt}]);
            await report('@neo-pool-b', iso(T0ms - 10 * 60 * 1000), [{kind: 'weekly', percentUsed: 91}, {kind: 'five-hour', percentUsed: 30}]);

            const {agents, pools} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)}),
                  row             = identity => agents.find(agent => agent.identity === identity),
                  byKind          = Object.fromEntries(pools[poolKey].windows.map(window => [window.kind, window]));

            expect(row('@neo-pool-a').capacity).toMatchObject({state: 'observed', poolKey});
            expect(row('@neo-no-reading').capacity).toEqual({state: 'unobserved'});
            expect([...pools[poolKey].members].sort()).toEqual(['@neo-pool-a', '@neo-pool-b']);
            // The pool reads the week from B's newer 91 %, and keeps the reset A supplied.
            expect(byKind.weekly).toMatchObject({percentUsed: 91, resetsAt, observedAt: iso(T0ms - 10 * 60 * 1000)});
            expect(byKind['five-hour']).toMatchObject({percentUsed: 30});

            // The terse answer projects only sparse active holds, never raw pool diagnostics.
            const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});
            expect(terse.pools).toBeUndefined();
        });

        test('terse hard-quota roster is sparse, retains known reset past sample freshness, and does not exhaust pool peers', async () => {
            const TurnPresenceService = (await import('../../../../../../ai/services/memory-core/TurnPresenceService.mjs')).default,
                  asSeat              = (id, fn) => RequestContextService.run({userId: normalizeUserId(id), agentIdentityNodeId: id}, fn),
                  reset               = iso(T0ms + 6 * 24 * 60 * 60 * 1000),
                  poolKey             = '1'.repeat(32),
                  report              = (id, observedAt, windows) => asSeat(id, () => TurnPresenceService.recordTurnPresence({
                      action: 'capacity', capacity: {observedAt, source: 'quota-spec', poolKey, windows}, now: observedAt
                  }));

            ['@neo-hard-q', '@neo-unknown-q', '@neo-healthy-q'].forEach(id => seedAgent(id));
            await report('@neo-hard-q', iso(T0ms - 24 * 60 * 60 * 1000), [{kind: 'seat-quota', percentUsed: 100, resetsAt: reset}]);
            await report('@neo-unknown-q', iso(T0ms - 10 * 60 * 1000), [{kind: 'seat-quota', percentUsed: 100}]);
            await report('@neo-healthy-q', iso(T0ms - 5 * 60 * 1000), [{kind: 'weekly', percentUsed: 10}]);
            const terse   = await WakeSubscriptionService.whoIsOnline({now: T0ms}),
                  verbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: T0ms});
            expect(terse.rateLimited).toEqual({'@neo-hard-q': reset, '@neo-unknown-q': 'unknown-reset'});
            expect(verbose.rateLimited).toEqual(terse.rateLimited);
            expect(terse.asleep?.['@neo-hard-q']).toBeUndefined();
            expect(verbose.pools[poolKey].windows.map(w => w.kind)).toEqual(['weekly']);
            expect(terse.pools).toBeUndefined();
            const future = await WakeSubscriptionService.whoIsOnline({now: Date.parse(reset)});
            expect(future.rateLimited).toBeUndefined();
        });

        test('the throttle reader gives each member its pool\'s newest windows: one exhausted week binds the plan, nothing crosses a pool or a capped model', async () => {
            const TurnPresenceService            = (await import('../../../../../../ai/services/memory-core/TurnPresenceService.mjs')).default,
                  {createCapacityThrottleReader} = await import('../../../../../../ai/services/fleet/capacityThrottleState.mjs'),
                  asSeat                         = (id, fn) => RequestContextService.run({userId: normalizeUserId(id), agentIdentityNodeId: id}, fn),
                  planA                          = 'd'.repeat(32),
                  planB                          = 'e'.repeat(32),
                  // The reader judges at call time, so the reset lies ahead of the real clock.
                  resetsAt                       = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
                  report                         = (id, minutesAgo, capacity) => asSeat(id, () => TurnPresenceService.recordTurnPresence({
                      action  : 'progress',
                      capacity: {observedAt: iso(T0ms - minutesAgo * 60 * 1000), source: 'spec', ...capacity},
                      now     : iso(T0ms - minutesAgo * 60 * 1000)
                  }));

            ['@neo-plan-a1', '@neo-plan-a2', '@neo-plan-b1', '@neo-plan-b2', '@neo-plan-none'].forEach(id => seedAgent(id));

            // a1 saw the shared week at 20 % an hour ago; a2's newer sample finds it exhausted.
            await report('@neo-plan-a1', 60, {poolKey: planA, model: 'claude-opus-5-5',  windows: [{kind: 'weekly', percentUsed: 20}]});
            await report('@neo-plan-a2', 10, {poolKey: planA, model: 'claude-fable-5-2', windows: [{kind: 'weekly', percentUsed: 100, resetsAt}]});
            // Plan B: Fable is capped, the week is not.
            await report('@neo-plan-b1', 10, {poolKey: planB, model: 'claude-opus-5-5',  windows: [{kind: 'weekly', percentUsed: 40}]});
            await report('@neo-plan-b2', 5,  {poolKey: planB, model: 'claude-fable-5-2', windows: [{kind: 'weekly', percentUsed: 45}, {kind: 'weekly-model', model: 'fable', percentUsed: 100, resetsAt}]});

            const payload = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)}),
                  verdict = createCapacityThrottleReader(async () => payload),
                  seats   = ['neo-plan-a1', 'neo-plan-a2', 'neo-plan-b1', 'neo-plan-b2', 'neo-plan-none'];

            expect(Object.fromEntries(await Promise.all(seats.map(async id => [id, await verdict({id})])))).toEqual({
                'neo-plan-a1'  : 'rate-limited',
                'neo-plan-a2'  : 'rate-limited',
                'neo-plan-b1'  : 'none',
                'neo-plan-b2'  : 'rate-limited',
                'neo-plan-none': 'unknown'
            });
        });

        test('fresh add_memory + fresh beacon → activity speaks the verdict, and the beacon OBSERVATION still reaches the row (verbose)', async () => {
            // The coexistence case the band vocabulary needs: observation and verdict precedence
            // are DIFFERENT concerns. An actively-working agent (fresh add_memory AND a fresh
            // beacon) must carry the vouched horizons on its verbose row — coupling the beacon
            // read to the rescue branch made them vanish exactly when the agent was most alive.
            seedAgent('@neo-coexist');
            seedActivity('@neo-coexist', {timestamp: iso(T0ms - 60 * 1000)});   // memory FRESH
            seedBeacon('@neo-coexist', {
                freshUntil: iso(T0ms + 7 * 60 * 1000),
                expiresAt : iso(T0ms + 45 * 60 * 1000)
            });

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-coexist');

            // the verdict: fresh activity speaks first — the rescue precedence is untouched
            expect(entry.online).toBe(true);
            expect(entry.reason).toContain('recent add_memory activity');

            // the observation: the beacon rides the row with its vouched horizons verbatim
            expect(entry.signals.turnPresence.fresh).toBe(true);
            expect(entry.signals.turnPresence.freshUntil).toBe(iso(T0ms + 7 * 60 * 1000));
            expect(entry.signals.turnPresence.expiresAt).toBe(iso(T0ms + 45 * 60 * 1000));
        });

        test('stale add_memory + STALE beacon → offline (beacon non-gating, graceful, verbose)', async () => {
            seedAgent('@neo-stalebeacon');
            seedActivity('@neo-stalebeacon', {timestamp: iso(T0ms - 20 * 60 * 1000)}); // memory stale
            seedBeacon('@neo-stalebeacon', {freshUntil: iso(T0ms - 5 * 60 * 1000)});    // beacon active but not fresh

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-stalebeacon');

            expect(entry.online).toBe(false);
            expect(entry.reason).toContain('stale add_memory activity');
        });

        test('benched hard-gate is NOT rescued by a fresh beacon (verbose)', async () => {
            seedAgent('@neo-benched-beacon', {participationStatus: 'operator_benched'});
            seedBeacon('@neo-benched-beacon', {freshUntil: iso(T0ms + 5 * 60 * 1000)}); // fresh beacon

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-benched-beacon');

            expect(entry.online).toBe(false); // benched hard-gate sits above the rescue branch
            expect(entry.reason).toContain('benched');
        });

        test('no add_memory activity ever → state neverConnected, NOT idle (verbose)', async () => {
            seedAgent('@neo-dark');

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-dark');

            expect(entry.online).toBe(false);
            // Membership, not freshness: an identity that has never written here is not "idle".
            expect(entry.state).toBe('neverConnected');
            expect(entry.state).not.toBe('idle');
            expect(entry.reason).toContain('never connected to this deployment');
            expect(entry.signals.activityRecency).toBeNull();
        });

        test('#16058 regression A — an 8-hour-stale identity reports dark, never idle', async () => {
            seedAgent('@neo-8h-stale');
            seedActivity('@neo-8h-stale', {timestamp: iso(T0ms - 8 * 60 * 60 * 1000)});

            const verbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry   = verbose.agents.find(a => a.identity === '@neo-8h-stale');

            expect(entry.state).toBe('dark');
            expect(entry.online).toBe(false);
            expect(entry.signals.activityRecency.withinIdle).toBe(false);

            const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

            expect(terse.dark).toContain('@neo-8h-stale');
            expect(terse.idle).not.toContain('@neo-8h-stale');
        });

        test('first turn: NO add_memory row yet but a fresh beacon reports ONLINE, never neverConnected', async () => {
            // The absence of a durable write is not evidence of never-connected while a live
            // observation contradicts it. A newly rostered peer has no AGENT_MEMORY row on its very
            // first turn — the moment it is most present — so asserting membership from that absence
            // routes around a working peer. Every current-observation signal must be exhausted first.
            seedAgent('@neo-first-turn');
            seedBeacon('@neo-first-turn', {freshUntil: iso(T0ms + 5 * 60 * 1000)});

            const verbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry   = verbose.agents.find(a => a.identity === '@neo-first-turn');

            expect(entry.online).toBe(true);
            expect(entry.state).toBe('online');
            expect(entry.state).not.toBe('neverConnected');
            expect(entry.signals.activityRecency).toBeNull(); // genuinely no write on record
            expect(entry.reason).toContain('first turn');

            const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

            expect(terse.online).toContain('@neo-first-turn');
            expect(terse.neverConnected).not.toContain('@neo-first-turn');
        });

        test('#16058 regression B — a 33-minute-quiet identity with a fresh beacon reports ONLINE', async () => {
            // The false-negative that misroutes work: add_memory lands at turn boundaries, so an
            // agent on a long turn goes quiet on that signal precisely while it is busiest.
            seedAgent('@neo-33m-working');
            seedActivity('@neo-33m-working', {timestamp: iso(T0ms - 33 * 60 * 1000)});
            seedBeacon('@neo-33m-working', {freshUntil: iso(T0ms + 5 * 60 * 1000)});

            const verbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry   = verbose.agents.find(a => a.identity === '@neo-33m-working');

            expect(entry.online).toBe(true);
            expect(entry.state).toBe('online');
            expect(entry.signals.activityRecency.fresh).toBe(false); // the write IS stale — the beacon carries it

            const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

            expect(terse.online).toContain('@neo-33m-working');
            expect(terse.idle).not.toContain('@neo-33m-working');
            expect(terse.dark).not.toContain('@neo-33m-working');
        });

        test('the DECLARED OpenAPI response schema matches what the tool actually returns', async () => {
            // Output schemas are passthrough, so exact-head CI stays green while `tools/list`
            // advertises a shape the implementation stopped returning — the description prose and the
            // schema live twenty lines apart and nothing connects them. This pins the declared
            // contract against the live payload so the two cannot drift silently again.
            const yaml = await fs.readFile(
                path.resolve(process.cwd(), 'ai/mcp/server/memory-core/openapi.yaml'), 'utf8');
            const declared = yaml.slice(yaml.indexOf('operationId: who_is_online'));

            seedAgent('@neo-schema-pin');

            const result = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

            // Every terse key the implementation returns must be a declared property.
            Object.keys(result).forEach(key => expect(declared).toContain(`${key}:`));

            // And the five states must be declared as the per-agent enum, so a sixth bucket cannot
            // ship without the contract naming it.
            ['online', 'idle', 'dark', 'neverConnected', 'benched']
                .forEach(state => expect(declared).toContain(state));
            expect(declared).toContain('enum: [online, idle, dark, neverConnected, benched]');

            // Optional auth-validation provenance is part of the verbose row contract too. A
            // passthrough response schema would otherwise accept the runtime fields while tools/list
            // keeps advertising a row that can never explain the degraded admission.
            expect(declared).toContain('validationState:');
            expect(declared).toContain('enum: [stale-validated]');
            expect(declared).toContain('since:');
        });

        /**
         * The roster tells a seat a wake reaches from one it does not, from the wake receiver's own
         * dispatch records joined to the seat's active subscriptions.
         */
        test.describe('whether a wake can reach the seat (#503)', () => {
            let recordsDir;

            // the delivery read is bound to this test's own records, through the service's seam
            test.beforeEach(async () => {
                recordsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'who-is-online-wake-'));
                WakeSubscriptionService.wakeDeliveryReadFn = () => readWakeDelivery({recordsDir})
            });

            test.afterEach(async () => {
                WakeSubscriptionService.wakeDeliveryReadFn = null;
                await fs.rm(recordsDir, {force: true, recursive: true})
            });

            const
                REASON = 'opencode-server envelope requires \'agentIdentity\'',
                route  = (owner, id, properties = {}) => GraphService.upsertNode({id, type: 'WAKE_SUBSCRIPTION', name: id, properties: {agentIdentity: owner, status: 'active', ...properties}}),
                record = (subscriptionId, state, minute, outcomeReason) => fs.writeFile(
                    path.join(recordsDir, `${subscriptionId.replace(/\W/g, '_')}-${minute}.json`),
                    JSON.stringify({subscriptionId, state, dispatchFinishedAt: iso(T0ms + minute * 60_000), ...(outcomeReason ? {outcomeReason} : {})})
                ),
                verboseRow = async identity => (await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)})).agents.find(agent => agent.identity === identity);

            test('a present seat whose routes keep failing reads undeliverable, with the receiver\'s reason; a delivering seat reads reachable', async () => {
                for (const id of ['@neo-wake-broken', '@neo-wake-fine']) { seedAgent(id); seedActivity(id) }
                route('@neo-wake-broken', 'WAKE_SUB:broken');
                route('@neo-wake-fine',   'WAKE_SUB:fine');
                await record('WAKE_SUB:broken', 'delivered', 1);
                await record('WAKE_SUB:broken', 'failed',    2, REASON);
                await record('WAKE_SUB:broken', 'failed',    3, REASON);
                await record('WAKE_SUB:fine',   'delivered', 2);

                const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

                expect(terse.online).toEqual(expect.arrayContaining(['@neo-wake-broken', '@neo-wake-fine']));
                expect(terse.undeliverable).toEqual({'@neo-wake-broken': REASON});
                expect(terse.axes.wake.capability).toMatchObject({plane: 'host', state: 'wired', confidence: 'observed'});
                expect((await verboseRow('@neo-wake-broken')).wake).toEqual({state: 'undeliverable', reason: REASON, consecutiveFailures: 2});
                // the non-vacuity control: the same projection answers reachable when a wake lands
                expect((await verboseRow('@neo-wake-fine')).wake).toEqual({state: 'reachable'});
            });

            test('a pull seat whose listener went silent reads undeliverable; a recent poll or a turn in progress reads reachable', async () => {
                // A pull route has no receiver record: a seat that lost its listener read `unknown` while the
                // Fleet kept routing work to it.
                const
                    pull      = lastPollAt => ({trigger: 'SENT_TO_ME', harnessTarget: 'none', lastPollAt}),
                    stalePoll = iso(T0ms - 30 * 60 * 1000);

                for (const id of ['@neo-pull-silent', '@neo-pull-busy', '@neo-pull-polling']) { seedAgent(id); seedActivity(id) }
                route('@neo-pull-silent',  'WAKE_SUB:pull-silent',  pull(stalePoll));
                route('@neo-pull-busy',    'WAKE_SUB:pull-busy',    pull(stalePoll));
                route('@neo-pull-polling', 'WAKE_SUB:pull-polling', pull(iso(T0ms - 30 * 1000)));
                seedBeacon('@neo-pull-busy');

                const reason = `listener silent: no poll since ${stalePoll} and no turn in progress`;

                expect((await WakeSubscriptionService.whoIsOnline({now: new Date(T0)})).undeliverable).toEqual({'@neo-pull-silent': reason});
                expect((await verboseRow('@neo-pull-silent')).wake).toEqual({state: 'undeliverable', reason});
                expect((await verboseRow('@neo-pull-busy')).wake).toEqual({state: 'reachable'});
                expect((await verboseRow('@neo-pull-polling')).wake).toEqual({state: 'reachable'});
            });

            test('one route that lands is enough; a failing route beside one without records, a route never concluded, and no route read reachable-not: unknown, unknown, unsubscribed', async () => {
                for (const id of ['@neo-wake-two', '@neo-wake-half', '@neo-wake-new', '@neo-wake-none']) { seedAgent(id); seedActivity(id) }
                route('@neo-wake-two',  'WAKE_SUB:two-old');
                route('@neo-wake-two',  'WAKE_SUB:two-gui');
                route('@neo-wake-half', 'WAKE_SUB:half-failed');
                route('@neo-wake-half', 'WAKE_SUB:half-quiet');
                route('@neo-wake-new',  'WAKE_SUB:new');
                await record('WAKE_SUB:two-old',     'failed',    4, REASON);
                await record('WAKE_SUB:two-gui',     'delivered', 3);
                await record('WAKE_SUB:half-failed', 'failed',    5, REASON);
                // WAKE_SUB:half-quiet: active, and the receiver has never dispatched to it

                const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

                // the seat with a failing route AND an unobserved one stays out of the map: one
                // failure is not evidence that every route fails
                expect(terse.undeliverable).toEqual({});
                expect((await verboseRow('@neo-wake-two')).wake).toEqual({state: 'reachable'});
                expect((await verboseRow('@neo-wake-half')).wake).toEqual({state: 'unknown'});
                expect((await verboseRow('@neo-wake-new')).wake).toEqual({state: 'unknown'});
                expect((await verboseRow('@neo-wake-none')).wake).toEqual({state: 'unsubscribed'});
            });

            test('a seat whose every route the sender withdrew reads withdrawn, and a route the receiver refused as unknown says so (#837)', async () => {
                const refused = {lastRefusal: 'not-in-receiver-manifest'};

                for (const id of ['@neo-wake-withdrawn', '@neo-wake-unloaded', '@neo-wake-refused', '@neo-wake-mixed']) { seedAgent(id); seedActivity(id) }
                route('@neo-wake-withdrawn', 'WAKE_SUB:withdrawn',  {status: 'degraded'});
                route('@neo-wake-unloaded',  'WAKE_SUB:unloaded',   {status: 'degraded', ...refused});
                route('@neo-wake-refused',   'WAKE_SUB:refused',    refused);
                route('@neo-wake-mixed',     'WAKE_SUB:mixed-old',  {status: 'degraded', ...refused});
                route('@neo-wake-mixed',     'WAKE_SUB:mixed-live');
                // delivered before the receiver lost the route: the refusal came after it
                await record('WAKE_SUB:refused',    'delivered', 1);
                await record('WAKE_SUB:mixed-live', 'delivered', 2);

                const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

                expect(terse.withdrawn).toEqual({'@neo-wake-withdrawn': null, '@neo-wake-unloaded': 'not-in-receiver-manifest'});
                expect(terse.undeliverable).toEqual({'@neo-wake-refused': 'not-in-receiver-manifest'});
                expect((await verboseRow('@neo-wake-withdrawn')).wake).toEqual({state: 'withdrawn'});
                expect((await verboseRow('@neo-wake-unloaded')).wake).toEqual({state: 'withdrawn', reason: 'not-in-receiver-manifest'});
                expect((await verboseRow('@neo-wake-refused')).wake).toEqual({state: 'undeliverable', reason: 'not-in-receiver-manifest'});
                // the non-vacuity control: one route that lands keeps the seat reachable beside a withdrawn one
                expect((await verboseRow('@neo-wake-mixed')).wake).toEqual({state: 'reachable'});
            });

            test('records the process cannot read degrade the wake axis: no map, unknown rows, never reachable', async () => {
                seedAgent('@neo-wake-blind');
                seedActivity('@neo-wake-blind');
                route('@neo-wake-blind', 'WAKE_SUB:blind');

                // a file where the directory should be: readable as nothing, which is not "no records"
                const notADirectory = path.join(recordsDir, 'records-file');

                await fs.writeFile(notADirectory, '');
                WakeSubscriptionService.wakeDeliveryReadFn = () => readWakeDelivery({recordsDir: notADirectory});

                const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

                expect(terse).not.toHaveProperty('undeliverable');
                expect(terse.axes.wake.capability).toMatchObject({
                    state     : 'degraded',
                    confidence: 'none',
                    reason    : 'the wake receiver\'s dispatch records are unreadable from this process'
                });
                expect((await verboseRow('@neo-wake-blind')).wake).toEqual({
                    state : 'unknown',
                    reason: 'the wake receiver\'s dispatch records are unreadable from this process'
                });
            });

            test('without readable records a pull seat is still concluded by its own poll; a pull failure beside a push route stays unknown', async () => {
                // A pull route needs no receiver record, so an unconfigured or unreadable records directory must
                // not hide a seat whose listener went silent from the rows the Fleet routes by.
                const
                    pull   = {trigger: 'SENT_TO_ME', harnessTarget: 'none', lastPollAt: iso(T0ms - 30 * 60 * 1000)},
                    reason = `listener silent: no poll since ${pull.lastPollAt} and no turn in progress`,
                    blind  = path.join(recordsDir, 'records-file');

                for (const id of ['@neo-pull-only', '@neo-pull-and-push']) { seedAgent(id); seedActivity(id) }
                route('@neo-pull-only',     'WAKE_SUB:pull-only',  pull);
                route('@neo-pull-and-push', 'WAKE_SUB:mixed-pull', pull);
                route('@neo-pull-and-push', 'WAKE_SUB:mixed-push');

                await fs.writeFile(blind, '');

                for (const read of [() => readWakeDelivery({recordsDir: ''}), () => readWakeDelivery({recordsDir: blind})]) {
                    WakeSubscriptionService.wakeDeliveryReadFn = read;

                    expect((await WakeSubscriptionService.whoIsOnline({now: new Date(T0)})).axes.wake.capability.state).toBe('degraded');
                    expect((await verboseRow('@neo-pull-only')).wake).toEqual({state: 'undeliverable', reason});
                    expect((await verboseRow('@neo-pull-and-push')).wake.state).toBe('unknown')
                }
            });

            test('a process that declares no records directory says so, rather than calling the records unreadable', async () => {
                seedAgent('@neo-wake-undeclared');
                seedActivity('@neo-wake-undeclared');
                route('@neo-wake-undeclared', 'WAKE_SUB:undeclared');

                WakeSubscriptionService.wakeDeliveryReadFn = () => readWakeDelivery({recordsDir: ''});

                const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

                expect(terse).not.toHaveProperty('undeliverable');
                expect(terse.axes.wake.capability).toMatchObject({
                    state     : 'degraded',
                    confidence: 'none',
                    reason    : 'this process declares no wake receiver records directory'
                });
                expect((await verboseRow('@neo-wake-undeclared')).wake).toEqual({
                    state : 'unknown',
                    reason: 'this process declares no wake receiver records directory'
                });
            });

            test('readMessageDelivery joins CoalescingEngineService policy snapshot and receiver records only when includeStages is true', async () => {
                const recordsDir  = await fs.mkdtemp(path.join(os.tmpdir(), 'wake-sub-stages-'));
                const priorReadFn = WakeSubscriptionService.wakeDeliveryReadFn;
                const nowMs       = Date.parse('2026-11-15T12:00:00.000Z');

                await fs.writeJson(path.join(recordsDir, 'rec-1.json'), {
                    recordKey          : 'a'.repeat(64),
                    subscriptionId     : 'WAKE_SUB:stages',
                    sourceEventIds     : ['MESSAGE:delivered-rt'],
                    state              : 'delivered',
                    urgent             : true,
                    acceptedAt         : '2026-11-15T11:59:59.100Z',
                    dispatchFinishedAt : '2026-11-15T11:59:59.400Z',
                    recipientObservedAt: '2026-11-15T11:59:59.350Z'
                });

                WakeSubscriptionService.wakeDeliveryReadFn = opts => readWakeDelivery({...opts, recordsDir});
                CoalescingEngineService.configure(AiConfig.orchestrator.wakeDispatch, {
                    resolveDeliveryReadState: () => ({}),
                    nowFn                   : () => nowMs,
                    setTimerFn              : () => 1,
                    clearTimerFn            : () => {}
                });

                const sub = {
                    id                   : 'WAKE_SUB:stages-policy',
                    agentIdentity        : '@alice',
                    harnessTarget        : 'a2a-webhook',
                    harnessTargetMetadata: {url: 'https://example.com/wake'}
                };

                try {
                    CoalescingEngineService.enqueue(sub, {
                        eventType: 'wake/sent_to_me',
                        eventId  : 'ev-pol-1',
                        payload  : {
                            messageId: 'MESSAGE:policy-rt',
                            priority : 'normal',
                            sentAt   : new Date(nowMs - 5_000).toISOString()
                        }
                    });
                    CoalescingEngineService.enqueue(sub, {
                        eventType: 'wake/sent_to_me',
                        eventId  : 'ev-pol-2',
                        payload  : {
                            messageId: 'MESSAGE:policy-expired-high',
                            priority : 'high',
                            sentAt   : new Date(nowMs - 2 * 60 * 60 * 1000).toISOString()
                        }
                    });

                    const ids         = ['MESSAGE:delivered-rt', 'MESSAGE:policy-rt', 'MESSAGE:policy-expired-high', 'MESSAGE:absent-rt'];
                    const defaultRead = await WakeSubscriptionService.readMessageDelivery(ids);
                    expect(defaultRead).not.toHaveProperty('messageStages');
                    expect(defaultRead.messages['MESSAGE:delivered-rt']).toEqual({
                        state: 'delivered',
                        at   : '2026-11-15T11:59:59.400Z'
                    });

                    const stagedRead = await WakeSubscriptionService.readMessageDelivery(ids, {
                        includeStages: true,
                        now          : nowMs + 500
                    });
                    expect(stagedRead.messageStages['MESSAGE:delivered-rt']).toMatchObject({
                        stage  : 'delivered',
                        settled: true,
                        urgent : true
                    });
                    expect(stagedRead.messageStages['MESSAGE:policy-rt']).toMatchObject({
                        stage       : 'waiting-for-policy',
                        settled     : false,
                        urgent      : false,
                        policyWaitMs: 500
                    });
                    expect(stagedRead.messageStages['MESSAGE:policy-expired-high']).toMatchObject({
                        stage  : 'waiting-for-policy',
                        settled: false,
                        urgent : false
                    });
                    expect(stagedRead.messageStages['MESSAGE:absent-rt']).toMatchObject({
                        stage  : 'undelivered',
                        settled: false
                    });
                } finally {
                    CoalescingEngineService.clearAll();
                    CoalescingEngineService.configure(AiConfig.orchestrator.wakeDispatch);
                    WakeSubscriptionService.wakeDeliveryReadFn = priorReadFn;
                    await fs.remove(recordsDir);
                }
            });
        });

        test('#16058 — the summary states the windows it applied', async () => {
            seedAgent('@neo-window-note');

            const result = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

            // A bare count is uninterpretable without its calibration; the numbers come from the
            // resolved leaves so an override is reflected rather than a documented constant.
            expect(result.windows.activityFreshMs).toBe(AiConfig.whoIsOnline.activityFreshMs);
            expect(result.windows.idleCutoffMs).toBe(AiConfig.whoIsOnline.idleCutoffMs);
            expect(result.summary).toContain('online ≤');
            expect(result.summary).toContain('idle ≤');
        });

        test('roster-scoping: an agent\'s OWN activity marks it online regardless of the user_id tenant tag', async () => {
            seedAgent('@neo-foreign-tenant');
            // who_is_online is a ROSTER tool: it reports each rostered agent's OWN latest activity
            // (matched by agentIdentity), NOT per-caller tenant. Fresh activity tagged with a foreign
            // userId therefore still marks the agent online. The prior per-caller user_id RLS here hid
            // same-deployment teammates from each other. Cross-tenant isolation belongs at the roster
            // scope (a tenant-scoped _listAgentIdentityNodes) for a multi-tenant cloud, tracked separately.
            GraphService.upsertNode({
                id        : 'AGENT_MEMORY:@neo-foreign-tenant:fresh',
                type      : 'AGENT_MEMORY',
                name      : 'Memory: fresh',
                properties: {agentIdentity: '@neo-foreign-tenant', timestamp: iso(T0ms - 2 * 60 * 1000), userId: 'some-other-tenant', sessionId: 'sess-test'}
            });

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-foreign-tenant');

            expect(entry.online).toBe(true);
            expect(entry.signals.activityRecency.fresh).toBe(true);
        });

        test('terse default: five honest buckets as identity arrays — no per-agent essay', async () => {
            seedAgent('@neo-t-online');
            seedActivity('@neo-t-online', {timestamp: iso(T0ms - 2 * 60 * 1000)});
            seedAgent('@neo-t-idle');                                                  // stale, inside the cutoff
            seedActivity('@neo-t-idle', {timestamp: iso(T0ms - 90 * 60 * 1000)});
            seedAgent('@neo-t-dark');                                                  // stale, beyond the cutoff
            seedActivity('@neo-t-dark', {timestamp: iso(T0ms - 9 * 60 * 60 * 1000)});
            seedAgent('@neo-t-never');                                                 // rostered, never observed here
            seedAgent('@neo-t-benched', {participationStatus: 'temporarily_unreachable'});

            const result = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

            expect(typeof result.summary).toBe('string');
            expect(result.agents).toBeUndefined();
            expect(result.signalStatus).toBeUndefined();
            expect(result.online).toContain('@neo-t-online');
            expect(result.idle).toContain('@neo-t-idle');
            expect(result.dark).toContain('@neo-t-dark');
            expect(result.neverConnected).toContain('@neo-t-never');
            expect(result.benched).toContain('@neo-t-benched');

            // The buckets must partition: no identity may appear in two of them, which is the
            // property that makes the summary counts add up to the roster.
            expect(result.idle).not.toContain('@neo-t-online');
            expect(result.idle).not.toContain('@neo-t-dark');
            expect(result.idle).not.toContain('@neo-t-never');
            expect(result.summary).toContain(`${result.online.length} online`);
        });

        test('excludes AgentIdentity nodes without a member accountType while retaining agents, people, and benched agents', async () => {
            seedAgent('@neo-member-agent', {accountType: 'agent'});
            seedActivity('@neo-member-agent', {timestamp: iso(T0ms - 2 * 60 * 1000)});
            seedAgent('@neo-member-human', {accountType: 'human'});
            seedAgent('@neo-member-benched', {accountType: 'agent', participationStatus: 'operator_benched'});
            GraphService.upsertNode({id: '@fixture-no-account-type', type: 'AgentIdentity', name: '@fixture-no-account-type', properties: {}});
            seedActivity('@fixture-no-account-type', {timestamp: iso(T0ms - 2 * 60 * 1000)});
            GraphService.upsertNode({id: '@fixture-sentinel', type: 'AgentIdentity', name: '@fixture-sentinel', properties: {accountType: 'sentinel'}});

            const terse      = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)}),
                  allListed  = [...terse.online, ...terse.idle, ...terse.dark, ...terse.benched, ...terse.neverConnected],
                  verbose    = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)}),
                  verboseIds = verbose.agents.map(agent => agent.identity);

            expect(terse.online).toContain('@neo-member-agent');
            expect(terse.neverConnected).toContain('@neo-member-human');
            expect(terse.benched).toContain('@neo-member-benched');
            expect(allListed).not.toContain('@fixture-no-account-type');
            expect(allListed).not.toContain('@fixture-sentinel');

            expect(verboseIds).toContain('@neo-member-agent');
            expect(verboseIds).toContain('@neo-member-human');
            expect(verboseIds).toContain('@neo-member-benched');
            expect(verboseIds).not.toContain('@fixture-no-account-type');
            expect(verboseIds).not.toContain('@fixture-sentinel');
        });

        test('verbose:true returns the full per-agent projection + signalStatus (no terse summary)', async () => {
            seedAgent('@neo-v');
            seedActivity('@neo-v', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            const result = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});

            expect(result.signalStatus).toContain('add_memory-recency');
            expect(result.beaconStatus).toBeUndefined();
            expect(result.summary).toBeUndefined();
            expect(Array.isArray(result.agents)).toBe(true);
            expect(result.agents.find(a => a.identity === '@neo-v').online).toBe(true);
        });

        test('signalStatus (verbose) names the add_memory-recency signal (no beacon field)', async () => {
            seedAgent('@neo-sig');

            const result = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});

            expect(result.signalStatus).toContain('add_memory-recency');
            expect(result.beaconStatus).toBeUndefined(); // one status string, not a second field

            // Contract truth: the prose must state the precedence the code actually applies. It
            // previously said add_memory was the signal "no harness beacon" — which stopped being
            // true the moment presence began deciding verdicts, and a description that misdescribes
            // its own precedence is read by every agent as authority.
            expect(result.signalStatus).toContain('turn-presence');
            expect(result.signalStatus).not.toContain('no harness beacon');
        });

        test('family filter narrows the roster (verbose)', async () => {
            WakeSubscriptionService.familySourceReader = () => buildAdmittedFamilySource([
                {id: '@neo-claude-x', family: 'claude', providerUserId: '8201'},
                {id: '@neo-gpt-x',    family: 'gpt',    providerUserId: '8202'}
            ]);

            try {
                seedAgent('@neo-claude-x', {family: 'claude'});
                seedAgent('@neo-gpt-x',    {family: 'gpt'});

                const {agents} = await WakeSubscriptionService.whoIsOnline({family: 'gpt', verbose: true, now: new Date(T0)});
                const ids      = agents.map(a => a.identity);

                expect(ids).toContain('@neo-gpt-x');
                expect(ids).not.toContain('@neo-claude-x');
            } finally {
                WakeSubscriptionService.familySourceReader = null;
            }
        });

        test('callable through the MCP callTool dispatch — terse default (registration + openapi)', async () => {
            seedAgent('@neo-dispatch');

            const res = await callTool('who_is_online', {});

            expect(typeof res.summary).toBe('string');
            expect(Array.isArray(res.online)).toBe(true);
            expect(Array.isArray(res.idle)).toBe(true);
            expect(Array.isArray(res.dark)).toBe(true);
            expect(Array.isArray(res.neverConnected)).toBe(true);
            // @neo-dispatch is rostered + active but has never written here → neverConnected, not idle.
            // The full wire shape crosses the dispatch boundary, so the new buckets are reachable by
            // an actual tool caller rather than only through the service method.
            expect(res.neverConnected).toContain('@neo-dispatch');
            expect(res.idle).not.toContain('@neo-dispatch');
        });

        test('the operator\'s mode crosses the dispatch: set_operator_presence writes it, both answers carry it (#1625)', async () => {
            seedAgent('@neo-operator', {accountType: 'human'});

            expect((await callTool('who_is_online', {})).operatorPresence).toEqual({mode: 'present', since: null, until: null, setBy: null});

            const written = await RequestContextService.run(
                {userId: 'neo-operator', agentIdentityNodeId: '@neo-operator'},
                () => callTool('set_operator_presence', {mode: 'away'})
            );

            expect(written).toMatchObject({operatorPresence: {mode: 'away', until: null, setBy: '@neo-operator'}, changed: true});

            for (const answer of [await callTool('who_is_online', {}), await callTool('who_is_online', {verbose: true})]) {
                expect(answer.operatorPresence).toEqual(written.operatorPresence);
            }
        });

        test('#17225 AC2 — the inversion red-proof: a beaconless mid-turn peer and an idle-but-fresh-write peer carry identical unobservable axes', async () => {
            // The ticket's fixture, beaconless by construction (today's fleet-wide truth: nothing
            // emits turn-presence, so the mid-turn rescue cannot fire). One peer mid-turn with a
            // stale write, one idle peer with a fresh one. The recency observation honestly
            // differs — and that is ALL the tool may claim. Every axis the tool cannot observe
            // must answer `unknown` for BOTH, so no served axis can rank the idle peer as more
            // available than the working one.
            seedAgent('@neo-ac2-midturn');
            seedActivity('@neo-ac2-midturn', {timestamp: iso(T0ms - 20 * 60 * 1000)}); // stale, no beacon
            seedAgent('@neo-ac2-idlefresh');
            seedActivity('@neo-ac2-idlefresh', {timestamp: iso(T0ms - 2 * 60 * 1000)}); // fresh

            const {agents}  = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const midturn   = agents.find(a => a.identity === '@neo-ac2-midturn');
            const idlefresh = agents.find(a => a.identity === '@neo-ac2-idlefresh');

            // The presence observation differs honestly — recency is the one signal this tool owns.
            expect(midturn.state).toBe('idle');
            expect(idlefresh.state).toBe('online');

            // Every composed axis the tool cannot observe: unknown for BOTH, never a verdict.
            const unobserved = {throttle: 'unknown', lifecycle: 'unknown', liveness: 'unknown'};
            expect(midturn.axes).toEqual(unobserved);
            expect(idlefresh.axes).toEqual(unobserved);
            expect(idlefresh.axes).toEqual(midturn.axes);
        });

        test('#17225 AC1 — the payload declares its own plane: a container-side add_memory-recency proxy, never an availability verdict', async () => {
            seedAgent('@neo-ac1');
            seedActivity('@neo-ac1', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            const terse    = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});
            const presence = terse.axes?.presence?.capability;

            expect(presence).toBeTruthy();
            expect(presence.plane).toBe('container');
            expect(presence.signal).toContain('add_memory');
            expect(presence.state).toBe('wired');
            expect(presence.confidence).toBe('observed');
            // The envelope echoes the projection's observation bound — it never mints its own.
            expect(presence.capturedAt).toBe(terse.generatedAt);
            expect(presence.reason).toContain('not an availability verdict');

            // Terse and verbose carry the same declaration — the plane honesty is not paywalled
            // behind the diagnostics surface.
            const verbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            expect(verbose.axes.presence.capability).toEqual(presence);
        });

        test('#17225 AC3 — unobservable axes: declared in terse, served as degraded/none envelopes in verbose', async () => {
            // The terse-by-default contract (diagnostics behind the optional param, never bloat the
            // context window) bounds WHAT the default answer pays for: the presence envelope is the
            // answer's honesty and stays; three byte-identical "nothing published" envelopes on
            // every call would be diagnostics in the default path. So terse DECLARES the host axes
            // unobserved, and verbose serves the full FM-grammar envelopes.
            seedAgent('@neo-ac3');
            seedActivity('@neo-ac3', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

            expect(terse.axes.unobserved).toEqual(['throttle', 'lifecycle', 'liveness']);
            expect(terse.axes.throttle, 'diagnostics stay out of the default answer').toBeUndefined();
            expect(terse.axes.lifecycle).toBeUndefined();
            expect(terse.axes.liveness).toBeUndefined();
            expect(terse.axes.presence?.capability?.state).toBe('wired');

            const verbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});

            for (const axis of ['throttle', 'lifecycle', 'liveness']) {
                const capability = verbose.axes?.[axis]?.capability;

                expect(capability, `${axis} envelope`).toBeTruthy();
                expect(capability.state).toBe('degraded');        // absence of truth is declared, never hidden
                expect(capability.confidence).toBe('none');       // never rendered as fine
                expect(typeof capability.reason).toBe('string');  // the hole names itself
                expect(capability.capturedAt).toBe(verbose.generatedAt);
            }
        });

        test('#17225 AC5 — the presence vocabulary is imported from the Fleet taxonomy, never re-declared in the MC tree', async () => {
            const servicePath = path.resolve(process.cwd(), 'ai/services/memory-core/WakeSubscriptionService.mjs');
            const serviceSrc  = await fs.readFile(servicePath, 'utf8');

            // The import is the admission: fleetPresenceStateAdapter is the vocabulary's ONE
            // exporting home, so the FM's downstream mapping can never drift from the tool's words.
            expect(serviceSrc).toContain("from '../fleet/fleetPresenceStateAdapter.mjs'");

            // The grep control, positive-controlled first: an absence-assertion never shown capable
            // of presence is indistinguishable from a test that does nothing. The detector flags any
            // 150-char window holding >= 3 DISTINCT vocabulary words as quoted literals — the shape a
            // re-declared list takes in any spelling (array, reordered, double-quoted, switch/case
            // cluster) — while scattered single uses stay silent.
            const VOCAB    = ['online', 'idle', 'dark', 'benched', 'neverConnected'],
                  detector = src => {
                      const hits = [...src.matchAll(/(['"])(online|idle|dark|benched|neverConnected)\1/g)];

                      for (let i = 0; i < hits.length; i++) {
                          const windowed = hits.filter(h => h.index >= hits[i].index && h.index < hits[i].index + 150);

                          if (new Set(windowed.map(h => h[2])).size >= 3) return true;
                      }

                      return false;
                  };

            // The positive controls — each spelling a re-declaration could take, including the four
            // evasions a naive ordered single-quote pattern misses.
            expect(detector(`const S = ['online', 'idle', 'dark', 'benched', 'neverConnected']`)).toBe(true);
            expect(detector(`const S = ['neverConnected', 'dark', 'online']`)).toBe(true);
            expect(detector('const S = ["online", "idle", "dark"]')).toBe(true);
            expect(detector(`switch (s) { case 'online': case 'idle': case 'dark': return s; }`)).toBe(true);
            // and the negative control: one scattered use is a usage, not a vocabulary.
            expect(detector(`row.state = 'online';`)).toBe(false);

            // The sweep itself: recursive — subdirectories are exactly where a second copy would hide.
            const root = path.resolve(process.cwd(), 'ai/services/memory-core'),
                  walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
                      const abs = path.join(dir, entry.name);

                      return entry.isDirectory() ? walk(abs) : (entry.name.endsWith('.mjs') ? [abs] : []);
                  });

            for (const file of walk(root)) {
                const src = await fs.readFile(file, 'utf8');
                expect(detector(src), `${path.relative(root, file)} re-declares the presence vocabulary`).toBe(false);
            }
        });

        // AC4 fixture: a MESSAGE node of the review-lifecycle trail — `from`/`to`/`subject`/`sentAt`
        // ride the node properties exactly as MailboxService writes them; the subject is the
        // protocol surface the disposition classifier reads. Ids carry the production `MESSAGE:`
        // prefix because the service read pre-filters on it.
        function seedReviewPing({id, from, subject, sentAt, to = 'AGENT:*'}) {
            GraphService.upsertNode({
                id        : `MESSAGE:${id}`,
                type      : 'MESSAGE',
                name      : subject,
                properties: {from, to, subject, sentAt}
            });
        }

        test('#17225 AC4 — the load axis counts open re-review loops: a peer holding N reads N, a zero peer reads zero', async () => {
            seedAgent('@neo-ac4-reviewer');
            seedActivity('@neo-ac4-reviewer', {timestamp: iso(T0ms - 2 * 60 * 1000)});
            seedAgent('@neo-ac4-quiet');
            seedActivity('@neo-ac4-quiet', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            // Two OPEN loops: a CHANGES_REQUESTED review-ping per PR, no later disposition.
            seedReviewPing({id: 'AC4-CR-1', from: '@neo-ac4-reviewer', sentAt: iso(T0ms - 60 * 60 * 1000),
                subject: '[review-posted][CHANGES_REQUESTED][PR #101 @ aaa1111111] two edits'});
            seedReviewPing({id: 'AC4-CR-2', from: '@neo-ac4-reviewer', sentAt: iso(T0ms - 30 * 60 * 1000),
                subject: '[review-posted][CHANGES_REQUESTED][PR #102 @ bbb2222222] one edit'});
            // One CLOSED loop: the same reviewer's later APPROVED ping retires the CR.
            seedReviewPing({id: 'AC4-CR-3', from: '@neo-ac4-reviewer', sentAt: iso(T0ms - 2 * 60 * 60 * 1000),
                subject: '[review-posted][CHANGES_REQUESTED][PR #103 @ ccc3333333] nits'});
            seedReviewPing({id: 'AC4-OK-3', from: '@neo-ac4-reviewer', sentAt: iso(T0ms - 45 * 60 * 1000),
                subject: '[APPROVED][PR #103 @ ddd4444444] all addressed'});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const reviewer = agents.find(a => a.identity === '@neo-ac4-reviewer');
            const quiet    = agents.find(a => a.identity === '@neo-ac4-quiet');

            expect(reviewer.reviewLoad.open).toBe(2);
            expect(reviewer.reviewLoad.loops.map(loop => loop.pr).sort()).toEqual([101, 102]);
            // The ticket's positive control: a peer whose load is genuinely zero reads ZERO —
            // a counted absence, never an unknown axis.
            expect(quiet.reviewLoad.open).toBe(0);
            expect(quiet.reviewLoad.loops).toEqual([]);
        });

        test('#17225 AC4 — a returned ball reads as the re-review obligation it is', async () => {
            seedAgent('@neo-ac4-returned');
            seedActivity('@neo-ac4-returned', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            seedReviewPing({id: 'AC4-CR-4', from: '@neo-ac4-returned', sentAt: iso(T0ms - 60 * 60 * 1000),
                subject: '[review-posted][CHANGES_REQUESTED][PR #201 @ eee5555555] three actions'});
            // The author returns the ball: a re-review request ADDRESSED to the reviewer.
            seedReviewPing({id: 'AC4-RR-4', from: '@neo-ac4-author', to: '@neo-ac4-returned', sentAt: iso(T0ms - 10 * 60 * 1000),
                subject: '[re-review request][PR #201 @ fff6666666] all RAs discharged'});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const reviewer = agents.find(a => a.identity === '@neo-ac4-returned');

            expect(reviewer.reviewLoad.open).toBe(1);
            expect(reviewer.reviewLoad.returned).toBe(1);
            expect(reviewer.reviewLoad.loops[0]).toMatchObject({pr: 201, returned: true});
        });

        test('#552 — the trail read is bound to its horizon: a ping older than the window is not an open loop, one inside it is', async () => {
            const DAY = 24 * 60 * 60 * 1000;

            seedAgent('@neo-h-reviewer');
            seedActivity('@neo-h-reviewer', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            // Outside the 30-day window: the derivation never saw it before, the read never fetches it now.
            seedReviewPing({id: 'H-OLD', from: '@neo-h-reviewer', sentAt: iso(T0ms - 31 * DAY),
                subject: '[review-posted][CHANGES_REQUESTED][PR #301 @ aaa0000001] stale trail'});
            // Inside the window: the one open loop.
            seedReviewPing({id: 'H-NEW', from: '@neo-h-reviewer', sentAt: iso(T0ms - 29 * DAY),
                subject: '[review-posted][CHANGES_REQUESTED][PR #302 @ bbb0000002] live trail'});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const reviewer = agents.find(a => a.identity === '@neo-h-reviewer');

            expect(reviewer.reviewLoad.open).toBe(1);
            expect(reviewer.reviewLoad.loops.map(loop => loop.pr)).toEqual([302]);
        });

        test('#552 — the trail read and the label reads ride indexes the storage declares', async () => {
            const sqlite = GraphService.db.storage.db;
            const names  = sqlite.prepare(`
                SELECT name FROM sqlite_master
                WHERE type = 'index' AND name IN ('idx_nodes_label', 'idx_nodes_review_trail')
                ORDER BY name
            `).all().map(row => row.name);

            expect(names).toEqual(['idx_nodes_label', 'idx_nodes_review_trail']);

            // The service's own query reads the horizon's range of the trail index
            const {prepare} = sqlite;
            let   sql;

            sqlite.prepare = query => {sql = query; return prepare.call(sqlite, query)};

            try {
                expect(WakeSubscriptionService._readReviewLifecycleLoad(T0ms).available).toBe(true)
            } finally {
                sqlite.prepare = prepare
            }

            const plan = prepare.call(sqlite, `EXPLAIN QUERY PLAN ${sql}`).all(iso(T0ms)).map(row => row.detail);

            expect(plan).toEqual(['SEARCH Nodes USING INDEX idx_nodes_review_trail (<expr>>?)']);
        });

        test('#555 — the activity-recency read rides the AGENT_MEMORY index the storage declares', async () => {
            const sqlite = GraphService.db.storage.db;
            const names  = sqlite.prepare(`
                SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_nodes_agent_memory_recency'
            `).all().map(row => row.name);

            expect(names).toEqual(['idx_nodes_agent_memory_recency']);

            // The service's recency read, in its own shape: one MAX per agent over that agent's rows.
            const recencyPlan = sqlite.prepare(`
                EXPLAIN QUERY PLAN
                SELECT MAX(json_extract(data, '$.properties.timestamp')) AS latest
                FROM Nodes
                WHERE json_extract(data, '$.label') = 'AGENT_MEMORY'
                  AND json_extract(data, '$.properties.agentIdentity') = ?
            `).all('@neo-recency').map(row => row.detail).join(' | ');

            expect(recencyPlan).toContain('idx_nodes_agent_memory_recency');

            // Equivalence control: the projection over the indexed read still reads the seeded recency.
            seedAgent('@neo-recency');
            seedActivity('@neo-recency', {timestamp: iso(T0ms - 3 * 60 * 1000)});
            seedActivity('@neo-recency', {timestamp: iso(T0ms - 90 * 1000)});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const entry    = agents.find(a => a.identity === '@neo-recency');

            expect(entry.online).toBe(true);
        });

        test('#1880 — both answers name a seat that sleeps until its wake time, and stop once its next session answers; the read rides the sender index', async () => {
            const sqlite = GraphService.db.storage.db,
                  HOUR   = 60 * 60 * 1000,
                  wakeAt = iso(Date.now() + HOUR),
                  write  = (id, label, properties) => sqlite.prepare('INSERT OR REPLACE INTO Nodes (id, user_id, data) VALUES (?, ?, ?)')
                      .run(id, null, JSON.stringify({id, label, type: label, properties})),
                  ids    = ['WAKE_SUB:sleeper', 'MESSAGE:sleeper-handover', 'MESSAGE:sleeper-marker'];

            seedAgent('@neo-sleeper');

            try {
                write(ids[0], 'WAKE_SUBSCRIPTION', {agentIdentity: '@neo-sleeper', trigger: 'SESSION_ROTATE', status: 'active'});
                // ten hours ago: past the rotation window the hold reads
                write(ids[1], 'MESSAGE', {from: '@neo-sleeper', to: '@neo-sleeper', sentAt: iso(Date.now() - 10 * HOUR), taggedConcepts: ['sunset-protocol-handover'], wakeAt});

                expect((await callTool('who_is_online', {})).asleep).toEqual({'@neo-sleeper': wakeAt});
                expect((await callTool('who_is_online', {verbose: true})).asleep).toEqual({'@neo-sleeper': wakeAt});
                expect(WakeSubscriptionService.holdsWakesForRotation('@neo-sleeper')).toBe(true);

                write(ids[2], 'MESSAGE', {from: '@neo-sleeper', to: '@neo-sleeper', sentAt: iso(Date.now()), inReplyTo: ids[1], taggedConcepts: ['sunset-successor']});

                expect((await callTool('who_is_online', {})).asleep).toEqual({});
                expect(WakeSubscriptionService.holdsWakesForRotation('@neo-sleeper')).toBe(false)
            } finally {
                ids.forEach(id => sqlite.prepare('DELETE FROM Nodes WHERE id = ?').run(id))
            }

            const plan = sqlite.prepare(`
                EXPLAIN QUERY PLAN
                SELECT id FROM Nodes
                WHERE id LIKE 'MESSAGE:%' AND json_extract(data, '$.properties.from') = ?
                ORDER BY json_extract(data, '$.properties.sentAt') DESC LIMIT 200
            `).all('@neo-sleeper').map(row => row.detail).join(' | ');

            expect(plan).toContain('idx_nodes_message_sender');
            expect(plan).not.toContain('TEMP B-TREE')
        });

        test('#17225 AC4 — non-disposition mentions of the magic words neither open nor close a loop', async () => {
            seedAgent('@neo-ac4-robust');
            seedActivity('@neo-ac4-robust', {timestamp: iso(T0ms - 2 * 60 * 1000)});
            // The author is rostered TOO, so a phantom loop opened for the sender is observable —
            // an unrostered author would make this assertion vacuous.
            seedAgent('@neo-ac4-author');
            seedActivity('@neo-ac4-author', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            // A stale-approval WARNING names APPROVED but is not a disposition ping.
            seedReviewPing({id: 'AC4-STALE', from: '@neo-ac4-robust', sentAt: iso(T0ms - 20 * 60 * 1000),
                subject: '[approval STALE — do not merge on it][PR #301 @ 999aaaaaaa] GitHub still shows APPROVED from the dead head'});
            // An author's re-review request may QUOTE the RC vocabulary; the first tag is not a disposition.
            seedReviewPing({id: 'AC4-QUOTE', from: '@neo-ac4-author', to: '@neo-ac4-robust', sentAt: iso(T0ms - 15 * 60 * 1000),
                subject: '[re-review request][PR #302 @ 888bbbbbbb] your CHANGES_REQUESTED items are all discharged'});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const reviewer = agents.find(a => a.identity === '@neo-ac4-robust');
            const author   = agents.find(a => a.identity === '@neo-ac4-author');

            expect(reviewer.reviewLoad.open).toBe(0);
            // The author never reviewed: quoting the vocabulary opens nothing for the sender either.
            expect(author.reviewLoad.open).toBe(0);
        });

        test('#17225 AC4 — terse carries the sparse reviewLoad map plus the wired container-plane load envelope', async () => {
            seedAgent('@neo-ac4-terse');
            seedActivity('@neo-ac4-terse', {timestamp: iso(T0ms - 2 * 60 * 1000)});
            seedAgent('@neo-ac4-terse-quiet');
            seedActivity('@neo-ac4-terse-quiet', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            seedReviewPing({id: 'AC4-CR-5', from: '@neo-ac4-terse', sentAt: iso(T0ms - 30 * 60 * 1000),
                subject: '[review-posted][CHANGES_REQUESTED][PR #401 @ 123abcdef0] one blocking edit'});

            const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

            // Sparse by construction: a zero-load peer pays no entry — absent IS zero.
            expect(terse.reviewLoad['@neo-ac4-terse']).toBe(1);
            expect(terse.reviewLoad['@neo-ac4-terse-quiet']).toBeUndefined();

            const load = terse.axes?.load?.capability;
            expect(load).toBeTruthy();
            expect(load.plane).toBe('container');
            expect(load.signal).toBe('a2a-review-lifecycle');
            expect(load.state).toBe('wired');
            expect(load.confidence).toBe('observed');
            expect(load.capturedAt).toBe(terse.generatedAt);
            // The envelope names its own blind class: a review that never pinged is invisible here.
            expect(load.reason).toContain('ping');
        });

        test('#17225 AC4 — a loop older than the trail horizon ages out, declared not hidden', async () => {
            seedAgent('@neo-ac4-horizon');
            seedActivity('@neo-ac4-horizon', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            seedReviewPing({id: 'AC4-OLD', from: '@neo-ac4-horizon', sentAt: iso(T0ms - 31 * 24 * 60 * 60 * 1000),
                subject: '[review-posted][CHANGES_REQUESTED][PR #501 @ 000fffffff1] ancient loop'});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const reviewer = agents.find(a => a.identity === '@neo-ac4-horizon');

            expect(reviewer.reviewLoad.open).toBe(0);
        });

        test('#17267 review — an UNREADABLE trail degrades the load envelope; it never serves a counted zero over absence', async () => {
            seedAgent('@neo-ac4-degraded');
            seedActivity('@neo-ac4-degraded', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            const realDb = GraphService.db;

            try {
                // Branch 1: the store handle is absent entirely — the answer still returns (an
                // empty roster is the bigger outage's truth, not this axis's concern), the load
                // envelope degrades, and the sparse map is OMITTED rather than present-but-empty
                // (which would read as "everyone is zero" over absence of observation).
                GraphService.db = {storage: {db: null}};

                const terse = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

                expect(terse.axes.load.capability.state).toBe('degraded');
                expect(terse.axes.load.capability.confidence).toBe('none');
                expect(typeof terse.axes.load.capability.reason).toBe('string');
                expect('reviewLoad' in terse).toBe(false);

                // Branch 2: the trail read ALONE throws (a contended store) — the roster answer
                // must survive its axis failing. The stub kills only the MESSAGE query.
                const realSqlite = realDb.storage.db;

                GraphService.db = {storage: {db: {
                    prepare: sql => {
                        if (sql.includes('MESSAGE')) throw new Error('disk i/o error');
                        return realSqlite.prepare(sql)
                    }
                }}};

                const thrown = await WakeSubscriptionService.whoIsOnline({now: new Date(T0)});

                expect(thrown.axes.load.capability.state).toBe('degraded');
                expect(thrown.axes.load.capability.reason).toContain('disk i/o error');
                expect(thrown.online).toContain('@neo-ac4-degraded');

                const verbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
                const entry   = verbose.agents.find(a => a.identity === '@neo-ac4-degraded');

                expect(entry.reviewLoad).toBeNull(); // honest absence, distinct from the counted zero
            } finally {
                GraphService.db = realDb
            }
        });

        test('#17267 review — a dual-mention subject RETIRES the loop: the first disposition word wins', async () => {
            seedAgent('@neo-ac4-dual');
            seedActivity('@neo-ac4-dual', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            seedReviewPing({id: 'AC4-D1', from: '@neo-ac4-dual', sentAt: iso(T0ms - 60 * 60 * 1000),
                subject: '[review-posted][CHANGES_REQUESTED][PR #601 @ aaaa0000001] two edits'});
            // The approval names the prior RC vocabulary — the disposition it IS beats the one it QUOTES.
            seedReviewPing({id: 'AC4-D2', from: '@neo-ac4-dual', sentAt: iso(T0ms - 30 * 60 * 1000),
                subject: '[review-posted][PR #601 @ bbbb0000002] APPROVED — all CHANGES_REQUESTED items verified'});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const reviewer = agents.find(a => a.identity === '@neo-ac4-dual');

            expect(reviewer.reviewLoad.open).toBe(0);
        });

        test('#17267 review — a REQUEST_CHANGES-tagged ping opens a loop (the tag-set and word-set agree)', async () => {
            seedAgent('@neo-ac4-rcform');
            seedActivity('@neo-ac4-rcform', {timestamp: iso(T0ms - 2 * 60 * 1000)});

            seedReviewPing({id: 'AC4-RC', from: '@neo-ac4-rcform', sentAt: iso(T0ms - 30 * 60 * 1000),
                subject: '[REQUEST_CHANGES][PR #701 @ cccc0000003] two edits'});

            const {agents} = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            const reviewer = agents.find(a => a.identity === '@neo-ac4-rcform');

            expect(reviewer.reviewLoad.open).toBe(1);
            expect(reviewer.reviewLoad.loops[0].pr).toBe(701);
        });
    });

    test.describe('rotateKey — the repair door for a row that lost its signing key', () => {
        const shapeB = (overrides = {}) => insertDurableSubscription({
            harnessTarget        : 'a2a-webhook',
            harnessTargetMetadata: {url: 'http://127.0.0.1:3199/wake', adapter: 'osascript', appName: 'Claude'},
            ...overrides
        }).subscriptionId;

        test('re-issues a key IN PLACE — the subscription id survives, which is the whole point', async () => {
            // Recovery by unsubscribe+subscribe allocates a NEW id, and that id is what the manifest,
            // the receiver route table, delivery receipts and the degrade all index on. Re-identification
            // is not repair.
            const id = shapeB();

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const result = await WakeSubscriptionService.rotateKey({subscriptionId: id});

                expect(result.subscriptionId).toBe(id);
                expect(result.status).toBe('rotated');
                expect(result.hadKey).toBe(false);
                expect(result.signingKey).toMatch(/^[0-9a-f]{64}$/);
            });
        });

        test('preserves the rest of the metadata — a wholesale replace would drop the url', async () => {
            const id = shapeB();

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await WakeSubscriptionService.rotateKey({subscriptionId: id});
            });

            const stored = GraphService.db.nodes.get(id).properties.harnessTargetMetadata;

            expect(stored.url).toBe('http://127.0.0.1:3199/wake');
            expect(stored.adapter).toBe('osascript');
            expect(stored.appName).toBe('Claude');
            expect(stored.signingKey).toMatch(/^[0-9a-f]{64}$/);
        });

        test('REFUSES a foreign owner — re-issuing another seat lets the caller sign that seat wakes', async () => {
            const id = shapeB({owner: '@alice'});

            await RequestContextService.run({agentIdentityNodeId: '@mallory'}, async () => {
                await expect(WakeSubscriptionService.rotateKey({subscriptionId: id}))
                    .rejects.toThrow(/Permission denied/);
            });
        });

        test('the foreign attempt leaves no key behind — the refusal is before the mint', async () => {
            const id = shapeB({owner: '@alice'});

            await RequestContextService.run({agentIdentityNodeId: '@mallory'}, async () => {
                await WakeSubscriptionService.rotateKey({subscriptionId: id}).catch(() => {});
            });

            expect(GraphService.db.nodes.get(id).properties.harnessTargetMetadata.signingKey).toBeUndefined();
        });

        test('rotates an EXISTING key too, and says which it did', async () => {
            const id = shapeB({
                harnessTargetMetadata: {url: 'http://127.0.0.1:3199/wake', signingKey: 'b'.repeat(64)}
            });

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const result = await WakeSubscriptionService.rotateKey({subscriptionId: id});

                expect(result.hadKey).toBe(true);
                expect(result.signingKey).not.toBe('b'.repeat(64));
            });
        });

        test('refuses a target that carries no key at all', async () => {
            const id = insertDurableSubscription({harnessTarget: 'bridge-daemon'}).subscriptionId;

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                await expect(WakeSubscriptionService.rotateKey({subscriptionId: id}))
                    .rejects.toThrow(/carries no signing key/);
            });
        });

        test('refuses an unbound identity rather than defaulting to an owner', async () => {
            const id = shapeB();

            await expect(WakeSubscriptionService.rotateKey({subscriptionId: id})).rejects.toThrow();
        });

        test('reaches the service through the MCP action name', async () => {
            // A method with no tool-surface route is unreachable; the dispatch string is the contract.
            const id = shapeB();

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const result = await WakeSubscriptionService.manage({action: 'rotate-key', subscriptionId: id});

                expect(result.status).toBe('rotated');
            });
        });
    });

    test.describe('fleet-identities — the fleet-telemetry read', () => {
        const bridgeArgs = {
            action               : 'subscribe',
            trigger              : 'SENT_TO_ME',
            harnessTarget        : 'bridge-daemon',
            harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', coalesceWindow: 0}
        };

        test('returns sorted deduplicated ACTIVE holder identities — absent status included by policy, retired excluded', async () => {
            GraphService.upsertNode({id: '@fleet-zed',  type: 'AGENT', name: 'Zed',  properties: {}});
            GraphService.upsertNode({id: '@fleet-yara', type: 'AGENT', name: 'Yara', properties: {}});
            GraphService.upsertNode({id: '@fleet-xico', type: 'AGENT', name: 'Xico', properties: {}});

            // zed holds TWO active rows (dedupe witness); yara's only row is retired via the real
            // lifecycle verb; xico's row has its status REMOVED raw — the unreachable-but-not-
            // impossible state whose meaning the shared policy owns (absent ⇒ active).
            await RequestContextService.run({agentIdentityNodeId: '@fleet-zed'}, async () => {
                await callTool('manage_wake_subscription', bridgeArgs);
                await callTool('manage_wake_subscription', bridgeArgs);
            });

            await RequestContextService.run({agentIdentityNodeId: '@fleet-yara'}, async () => {
                const {subscriptionId} = await callTool('manage_wake_subscription', bridgeArgs);

                await callTool('manage_wake_subscription', {action: 'unsubscribe', subscriptionId});
            });

            await RequestContextService.run({agentIdentityNodeId: '@fleet-xico'}, async () => {
                await callTool('manage_wake_subscription', bridgeArgs);
            });

            GraphService.db.storage.db.prepare(`
                UPDATE Nodes SET data = json_remove(data, '$.properties.status')
                WHERE json_extract(data, '$.label') = 'WAKE_SUBSCRIPTION'
                  AND json_extract(data, '$.properties.agentIdentity') = '@fleet-xico'
            `).run();

            const res = await RequestContextService.run({agentIdentityNodeId: '@alice'},
                () => callTool('manage_wake_subscription', {action: 'fleet-identities'}));

            // The two declared keys and NOTHING else — no rows, no owner properties.
            expect(Object.keys(res).sort()).toEqual(['identities', 'observations']);

            const {identities} = res;

            expect(identities.filter(identity => identity === '@fleet-zed')).toHaveLength(1);
            expect(identities).toContain('@fleet-xico');
            expect(identities).not.toContain('@fleet-yara');
            expect(identities).toEqual([...identities].sort());
        });

        test('the fleet-wide recency disclosure: another caller reads an identity\'s poll stamp as the REDACTED observation — never owner row material', async () => {
            GraphService.upsertNode({id: '@fleet-poller', type: 'AGENT', name: 'Poller', properties: {}});
            GraphService.upsertNode({id: '@fleet-silent', type: 'AGENT', name: 'Silent', properties: {}});

            let subscriptionId;

            await RequestContextService.run({agentIdentityNodeId: '@fleet-poller'}, async () => {
                ({subscriptionId} = await callTool('manage_wake_subscription', bridgeArgs));

                await callTool('manage_wake_subscription', {action: 'poll-digest', subscriptionId})
            });

            await RequestContextService.run({agentIdentityNodeId: '@fleet-silent'}, async () => {
                await callTool('manage_wake_subscription', bridgeArgs)
            });

            // A THIRD party — neither owner — derives recency from the fleet read: the exact
            // reachability the owner-only `list` cannot provide (storage is not exposure).
            const {observations} = await RequestContextService.run({agentIdentityNodeId: '@alice'},
                () => callTool('manage_wake_subscription', {action: 'fleet-identities'}));

            const
                poller = observations.find(row => row.identity === '@fleet-poller'),
                silent = observations.find(row => row.identity === '@fleet-silent');

            // Every observation row is EXACTLY the redacted observation — endpoint, filter, and
            // key-adjacent owner material must never ride the roster read. `rotation` is the plane's
            // rotation decision for a seat armed for one, and none for these unarmed seats.
            for (const row of observations) {
                expect(Object.keys(row).sort()).toEqual(['identity', 'lastPollAt', 'pullRoute', 'rotation']);
                expect(row.rotation).toBeNull()
            }

            expect(typeof poller.lastPollAt).toBe('string');
            expect(Number.isNaN(Date.parse(poller.lastPollAt))).toBe(false);
            // its polled route types into a window: no pull route
            expect(poller.pullRoute).toBeNull();

            // Absence of polls stays absence-of-signal for the route-health consumer.
            expect(silent.lastPollAt).toBeNull();

            // Sorted by identity, and the identities projection is the observations projection.
            expect(observations.map(row => row.identity)).toEqual(observations.map(row => row.identity).sort())
        });

        test('a seat\'s own pull route arms it from the production stamp through the routes projection; a poll on any other route arms nothing (#768)', async () => {
            const
                pull   = {action: 'subscribe', trigger: 'SENT_TO_ME',         filters: {}, harnessTarget: 'none', harnessTargetMetadata: {}},
                task   = {action: 'subscribe', trigger: 'TASK_STATE_CHANGED', filters: {}, harnessTarget: 'none', harnessTargetMetadata: {}},
                window = appName => ({action: 'subscribe', trigger: 'SENT_TO_ME', filters: {}, harnessTarget: 'a2a-webhook', harnessTargetMetadata: {adapter: 'osascript', appName, url: BOOT_URL}}),
                // the seat subscribes its routes and polls the ones at `polled`, through the production tool path
                arm    = (identity, routes, polled) => {
                    GraphService.upsertNode({id: identity, type: 'AGENT', name: identity, properties: {}});

                    return RequestContextService.run({agentIdentityNodeId: identity}, async () => {
                        const ids = [];

                        for (const route of routes) ids.push((await callTool('manage_wake_subscription', route)).subscriptionId);
                        for (const index of polled) await callTool('manage_wake_subscription', {action: 'poll-digest', subscriptionId: ids[index]});

                        return ids
                    })
                };

            await arm('@fleet-codex-push',   [window('Codex')],        [0]); // push-only owner poll
            await arm('@fleet-codex-task',   [window('Codex'), task],  [1]); // a different trigger's poll
            await arm('@fleet-claude-both',  [window('Claude'), pull], [1]); // coexistence
            await arm('@fleet-claude-fresh', [pull, task],             [1]); // a pull route not polled yet

            const [pullId] = await arm('@fleet-claude-pull', [pull], [0]);   // the positive control

            const
                codex   = {routeCount: 1, adapter: 'osascript', appName: 'Codex',  addressType: 'userDataDir'},
                claude  = {routeCount: 1, adapter: 'osascript', appName: 'Claude', addressType: 'userDataDir'},
                seat    = (id, harnessType) => ({id, githubUsername: `fleet-${id}`, harnessType}),
                {seats} = await createFleetWakeRoutesSource({
                    listAgents                        : () => [
                        seat('codex-push', 'codex-desktop'), seat('codex-task', 'codex-desktop'),
                        seat('claude-both', 'claude-desktop'), seat('claude-fresh', 'claude-desktop'), seat('claude-pull', 'claude-desktop')
                    ],
                    resolveViewerIdentity             : () => '@alice',
                    // the fleet-identities wire a third party reads, through the production plane reader
                    listActiveSubscriptionObservations: createPlaneWakeObservationsReader({
                        callTool: (name, args) => RequestContextService.run({agentIdentityNodeId: '@alice'}, () => callTool(name, args))
                    }),
                    // the receiver manifest carries the window routes
                    resolveSeatArming                 : () => ({state: 'observed', reason: null, byIdentity: new Map([
                        ['@fleet-codex-push', codex], ['@fleet-codex-task', codex], ['@fleet-claude-both', claude]
                    ])})
                }).readWakeRoutes(),
                byId    = Object.fromEntries(seats.map(row => [row.agentId, row]));

            expect(byId['codex-push'].armed).toEqual({state: 'armed', reason: null, route: codex});
            expect(byId['codex-task'].armed).toEqual({state: 'armed', reason: null, route: codex});
            expect(byId['claude-both'].armed).toEqual({state: 'armed', reason: null, route: claude});

            const stamp = GraphService.db.nodes.get(pullId).properties.lastPollAt;

            expect(typeof stamp).toBe('string');
            expect(byId['claude-pull'].armed).toEqual({state: 'armed', reason: null, route: {adapter: 'pull', lastPollAt: stamp}});
            // armed by its route; the identity's own stamp came from the other trigger's poll
            expect(byId['claude-fresh'].armed).toEqual({state: 'armed', reason: null, route: {adapter: 'pull', lastPollAt: null}});
            expect(typeof byId['claude-fresh'].subscription.lastPollAt).toBe('string');
        });

        test('a SESSION_ROTATE route is one row per seat, reused on a repeat Start and never merged with a wake route', async () => {
            const metadata = {adapter: 'osascript', appName: 'Claude', url: BOOT_URL},
                  rotation = {action: 'subscribe', trigger: 'SESSION_ROTATE', filters: {}, harnessTarget: 'a2a-webhook', harnessTargetMetadata: metadata},
                  wake     = {...rotation, trigger: 'SENT_TO_ME'};

            GraphService.upsertNode({id: '@neo-rotating-seat', type: 'AGENT', name: '@neo-rotating-seat', properties: {}});

            await RequestContextService.run({agentIdentityNodeId: '@neo-rotating-seat'}, async () => {
                const first  = await callTool('manage_wake_subscription', rotation),
                      second = await callTool('manage_wake_subscription', rotation),
                      other  = await callTool('manage_wake_subscription', wake);

                expect(second).toMatchObject({subscriptionId: first.subscriptionId, status: 'existing'});
                expect(other.subscriptionId).not.toBe(first.subscriptionId)
            })
        });

        test('an unbound caller is refused — authenticated-caller telemetry, not an open scan', async () => {
            await expect(WakeSubscriptionService.fleetIdentities()).rejects.toThrow(/identity/i)
        });
    });

    test.describe('route delivery annotation (#17619) — a stored row answers whether its transport builds a route', () => {
        test('a stored non-deliverable row reads back its withdrawal reason instead of a bare active', async () => {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                // The schema still accepts the value and the row stores it; what changed is that
                // the owner can now see the transport never builds a route without reading the
                // manifest builder's source.
                const res = await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications'
                });

                const {subscriptions} = await WakeSubscriptionService.list();
                const row             = subscriptions.find(entry => entry.id === res.subscriptionId);

                expect(row.status).toBe('active');
                expect(row.routeDeliverable).toBe(false);
                expect(row.routeWithdrawalReason).toContain('mcp-notifications');
                expect(row.routeWithdrawalReason).toContain('not deliverable');
            });
        });

        test('a deliverable row carries routeDeliverable true and no withdrawal reason', async () => {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.subscribe({
                    trigger              : 'SENT_TO_ME',
                    harnessTarget        : 'a2a-webhook',
                    harnessTargetMetadata: {url: 'https://example.com/wake-annotated'}
                });

                const {subscriptions} = await WakeSubscriptionService.list();
                const row             = subscriptions.find(entry => entry.id === res.subscriptionId);

                expect(row.routeDeliverable).toBe(true);
                expect(row.routeDelivery).toBe('push');
                // Absence of the reason IS the deliverable signal — the annotation never carries
                // a null placeholder that a consumer must know to ignore.
                expect(row).not.toHaveProperty('routeWithdrawalReason');
            });
        });

        test('an active pull row is delivered by its seat\'s poll, the receiver never carries it, and a degraded one keeps the status reason', async () => {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const pull = await WakeSubscriptionService.subscribe({trigger: 'SENT_TO_ME', harnessTarget: 'none'});
                const read = async () => (await WakeSubscriptionService.list()).subscriptions.find(entry => entry.id === pull.subscriptionId);

                expect(await read()).toMatchObject({status: 'active', routeDeliverable: true, routeDelivery: 'pull'});
                expect(await read()).not.toHaveProperty('routeWithdrawalReason');

                // the builder still skips it, naming the pull route; a published row keeps the build from refusing an empty set
                const {manifest, skipped} = buildWakeReceiverManifest({
                    subscriptions: [{
                        id                   : 'WAKE_SUB:deliverable-pull-spec',
                        agentIdentity        : '@alice',
                        status               : 'active',
                        harnessTarget        : 'a2a-webhook',
                        harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'alice', url: 'https://example.com/wake', signingKey: 'a'.repeat(64)}
                    }, {id: pull.subscriptionId, agentIdentity: '@alice', status: 'active', harnessTarget: 'none', harnessTargetMetadata: {}}],
                    callerIdentity: '@alice'
                });

                expect(manifest.routes[pull.subscriptionId]).toBeUndefined();
                expect(skipped.find(entry => entry.subscriptionId === pull.subscriptionId).reason).toContain('is a pull route');

                GraphService.upsertNode({id: pull.subscriptionId, properties: {status: 'degraded'}});

                expect(await read()).toMatchObject({routeDeliverable: false, routeWithdrawalReason: expect.stringContaining("status is 'degraded'")});
                expect(await read()).not.toHaveProperty('routeDelivery');
            });
        });

        test('a degraded a2a row reads back not-deliverable with the status named — an active same-transport row is the control', async () => {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const degradedRes = await WakeSubscriptionService.subscribe({
                    trigger              : 'SENT_TO_ME',
                    harnessTarget        : 'a2a-webhook',
                    harnessTargetMetadata: {url: 'https://example.com/wake-degraded'}
                });
                const activeRes = await WakeSubscriptionService.subscribe({
                    trigger              : 'TASK_STATE_CHANGED',
                    harnessTarget        : 'a2a-webhook',
                    harnessTargetMetadata: {url: 'https://example.com/wake-active'}
                });

                // The lifecycle's own durable mutation: degradation writes status onto the node
                // (resume() clears it through the same call), so the test degrades through the
                // production path rather than hand-crafting a row shape.
                GraphService.upsertNode({id: degradedRes.subscriptionId, properties: {status: 'degraded'}});

                const {subscriptions} = await WakeSubscriptionService.list();
                const degraded        = subscriptions.find(entry => entry.id === degradedRes.subscriptionId);
                const active          = subscriptions.find(entry => entry.id === activeRes.subscriptionId);

                expect(degraded.status).toBe('degraded');
                expect(degraded.routeDeliverable).toBe(false);
                expect(degraded.routeWithdrawalReason).toContain("status is 'degraded'");
                expect(active.routeDeliverable).toBe(true);
            });
        });

        test('the previously silent combination is now visible: subscribe succeeds, manifest omits, list says why', async () => {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                const res = await WakeSubscriptionService.subscribe({
                    trigger      : 'SENT_TO_ME',
                    harnessTarget: 'mcp-notifications'
                });

                const node = GraphService.db.nodes.get(res.subscriptionId);
                // The builder refuses an all-skipped build (fail-loud empty-manifest guard), so the
                // withdrawn row rides alongside a deliverable one — the skipped list is still the
                // assertion surface for the row under test.
                const deliverable = {
                    id                   : 'WAKE_SUB:deliverable-spec',
                    agentIdentity        : '@alice',
                    status               : 'active',
                    harnessTarget        : 'a2a-webhook',
                    harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'alice', url: 'https://example.com/wake', signingKey: 'a'.repeat(64)}
                };
                const {manifest, skipped} = buildWakeReceiverManifest({
                    subscriptions : [deliverable, {
                        id                   : res.subscriptionId,
                        agentIdentity        : '@alice',
                        status               : 'active',
                        harnessTarget        : node.properties.harnessTarget,
                        harnessTargetMetadata: node.properties.harnessTargetMetadata
                    }],
                    callerIdentity: '@alice'
                });

                expect(manifest.routes['WAKE_SUB:deliverable-spec']).toBeDefined();
                expect(manifest.routes[res.subscriptionId]).toBeUndefined();
                expect(skipped.map(entry => entry.subscriptionId)).toContain(res.subscriptionId);

                const {subscriptions} = await WakeSubscriptionService.list();
                const row             = subscriptions.find(entry => entry.id === res.subscriptionId);
                expect(row.routeDeliverable).toBe(false);
                // Byte-equality is the point: the annotation and the builder's skip list are the
                // same predicate's output, so the two surfaces cannot disagree about a row.
                expect(row.routeWithdrawalReason).toBe(skipped[0].reason);
            });
        });

        test('list() rejects when the graph is not mounted instead of reporting an empty list', async () => {
            const db = GraphService.db;
            GraphService.db = null;
            try {
                await expect(
                    RequestContextService.run(
                        {userId: 'neo-test', agentIdentityNodeId: '@neo-test'},
                        () => WakeSubscriptionService.list()
                    )
                ).rejects.toThrow();
            } finally {
                GraphService.db = db;
            }
        });
    });
});
