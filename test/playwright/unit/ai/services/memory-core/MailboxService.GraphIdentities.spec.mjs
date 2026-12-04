import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'MailboxGraphIdentitiesTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import path           from 'path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import                     'neo.mjs/src/manager/Instance.mjs';
import RequestContextService from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import mailboxAiConfig       from '../../../../../../ai/mcp/server/memory-core/config.template.mjs';
import {
    SUBJECT_BINDING_ACTIVATION_TABLE,
    activateSubjectBinding
} from '../../../../../../ai/services/memory-core/helpers/subjectBinding.mjs';

test.describe.configure({mode: 'serial'});

/**
 * @summary Proves MailboxService resolves formerLogins and restores WAL endpoints exclusively from
 * the active plane's graph nodes and WAL endpointFacts, with zero runtime dependency on identityRoots.
 */
test.describe('MailboxService graph-driven identities and WAL endpoint restore', () => {
    let GraphService, MailboxService, PermissionService, LifecycleService, messageWalDir, originalAutoSave;

    const clearGraphCacheWithoutStorageMutation = () => {
        const wasAutoSave = GraphService.db.autoSave;
        GraphService.db.autoSave = false;
        GraphService.db.nodes.clear();
        GraphService.db.edges.clear();
        GraphService.db.vicinityLoadedNodes.clear();
        GraphService.db.autoSave = wasAutoSave;
    };

    const readStoredNode = id => {
        const row = GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id);
        return row?.data ? JSON.parse(row.data) : null;
    };

    const seedPlaneIdentities = async () => {
        GraphService.upsertNode({
            id        : '@orion',
            type      : 'AgentIdentity',
            name      : 'Orion',
            properties: {
                accountType : 'agent',
                displayName : 'Orion',
                githubLogin : '@orion',
                trustTier   : 'peer-trusted',
                formerLogins: ['@old-orion']
            }
        });
        GraphService.upsertNode({
            id        : '@lyra',
            type      : 'AgentIdentity',
            name      : 'Lyra',
            properties: {
                accountType: 'agent',
                displayName: 'Lyra',
                githubLogin: '@lyra',
                trustTier  : 'peer-trusted'
            }
        });
        GraphService.upsertNode({id: 'AGENT:*', type: 'BroadcastSentinel', name: 'Broadcast', properties: {}});

        await RequestContextService.run({agentIdentityNodeId: '@orion'}, async () => {
            await PermissionService.grantPermission({to: '@lyra', scope: 'CAN_REPLY_TO'});
        });
        await RequestContextService.run({agentIdentityNodeId: '@lyra'}, async () => {
            await PermissionService.grantPermission({to: '@orion', scope: 'CAN_REPLY_TO'});
        });
    };

    test.beforeAll(async () => {
        GraphService      = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        MailboxService    = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
        PermissionService = (await import('../../../../../../ai/services/memory-core/PermissionService.mjs')).default;
        LifecycleService  = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        messageWalDir     = mailboxAiConfig.messageWal.dir;

        if (!LifecycleService._initPromise) {
            await LifecycleService.initAsync();
        } else {
            await LifecycleService.ready();
        }

        originalAutoSave         = GraphService.db.autoSave;
        GraphService.db.autoSave = true;
    });

    test.afterAll(async () => {
        const {cleanupChromaManager} = await import('./util.mjs');
        await cleanupChromaManager();
        if (GraphService?.db) {
            GraphService.db.autoSave = originalAutoSave;
        }
        fs.removeSync(messageWalDir);
    });

    test.beforeEach(async () => {
        MailboxService.familySourceReader = null;
        if (GraphService.db) {
            GraphService.db.nodes.clear();
            GraphService.db.edges.clear();
            GraphService.db.vicinityLoadedNodes.clear();

            if (GraphService.db.storage?.db) {
                await GraphService.db.storage.clear();
                GraphService.db.storage.db.exec('DELETE FROM GraphLog');
                GraphService.db.storage.db.exec(`DROP TABLE IF EXISTS ${SUBJECT_BINDING_ACTIVATION_TABLE}`);
            }
        }
        fs.removeSync(messageWalDir);
    });

    test.afterEach(() => {
        MailboxService.familySourceReader = null;
        if (GraphService?.db?.storage?.db) {
            GraphService.db.storage.db.exec(`DROP TABLE IF EXISTS ${SUBJECT_BINDING_ACTIVATION_TABLE}`);
        }
    });

    test('AC-1: MailboxService and its identity helper do not import identityRoots or agentFamilyResolution', async () => {
        const rootDir = path.resolve(import.meta.dirname, '../../../../../..');
        const files   = [
            path.join(rootDir, 'ai/services/memory-core/MailboxService.mjs'),
            path.join(rootDir, 'ai/services/memory-core/helpers/mailboxIdentityEndpoints.mjs')
        ];

        for (const file of files) {
            const source = await fs.readFile(file, 'utf8');
            expect(source, `${file} must not import identityRoots.mjs`).not.toMatch(/import\s+[\s\S]*?identityRoots\.mjs/);
            expect(source, `${file} must not import agentFamilyResolution.mjs`).not.toMatch(/import\s+[\s\S]*?agentFamilyResolution\.mjs/);
        }
    });

    test('AC-2: formerLogins resolve strictly from plane graph nodes and respect subject-selection activation', async () => {
        await seedPlaneIdentities();

        // 1. Non-Neo former login resolves on addMessage
        const sendRes = await RequestContextService.run({agentIdentityNodeId: '@lyra'}, () =>
            MailboxService.addMessage({
                to     : '@old-orion',
                subject: 'Former handle send',
                body   : 'Should resolve via graph node'
            })
        );

        expect(sendRes.status).toBe('sent');
        expect(sendRes.resolvedRecipientAlias).toEqual({
            id          : '@orion',
            githubLogin : 'orion',
            displayName : 'Orion',
            formerLogin : '@old-orion',
            formerLogins: ['@old-orion'],
            notice      : '@old-orion resolved to @orion (Orion)'
        });

        // 2. Lands in @orion inbox and resolves on listMessages({to: '@old-orion'})
        const orionInbox = await RequestContextService.run({agentIdentityNodeId: '@orion'}, () =>
            MailboxService.listMessages({box: 'inbox', to: '@old-orion', status: 'all'})
        );
        expect(orionInbox.messages.map(m => m.messageId)).toEqual([sendRes.messageId]);
        expect(orionInbox.messages[0].to).toBe('@orion');
        expect(orionInbox.resolvedIdentityAliases).toEqual({
            to: {
                id          : '@orion',
                githubLogin : 'orion',
                displayName : 'Orion',
                formerLogin : '@old-orion',
                formerLogins: ['@old-orion'],
                notice      : '@old-orion resolved to @orion (Orion)'
            }
        });

        // 3. Resolves on listMessages({fromIdentity: '@old-orion'})
        const replyRes = await RequestContextService.run({agentIdentityNodeId: '@orion'}, () =>
            MailboxService.addMessage({
                to     : '@lyra',
                subject: 'Reply from Orion',
                body   : 'Queryable by old handle'
            })
        );
        const lyraByFormer = await RequestContextService.run({agentIdentityNodeId: '@lyra'}, () =>
            MailboxService.listMessages({box: 'inbox', fromIdentity: '@old-orion', status: 'all'})
        );
        expect(lyraByFormer.messages.map(m => m.messageId)).toEqual([replyRes.messageId]);
        expect(lyraByFormer.resolvedIdentityAliases).toEqual({
            fromIdentity: {
                id          : '@orion',
                githubLogin : 'orion',
                displayName : 'Orion',
                formerLogin : '@old-orion',
                formerLogins: ['@old-orion'],
                notice      : '@old-orion resolved to @orion (Orion)'
            }
        });

        // 4. Static roster former login absent from plane graph does NOT resolve
        await expect(RequestContextService.run({agentIdentityNodeId: '@lyra'}, () =>
            MailboxService.addMessage({to: '@neo-fable', subject: 'Absent roster', body: 'Should fail'})
        )).rejects.toThrow(/Unrecognized 'to' format: '@neo-fable'/);

        const absentFromList = await RequestContextService.run({agentIdentityNodeId: '@lyra'}, () =>
            MailboxService.listMessages({box: 'inbox', fromIdentity: '@neo-fable', status: 'all'})
        );
        expect(absentFromList.messages).toHaveLength(0);
        expect(absentFromList.resolvedIdentityAliases).toBeUndefined();

        // 5. Respects subject-selection activation: @old-orion stops redirecting once active
        const sqlite = GraphService.db.storage.db;
        sqlite.transaction(() => activateSubjectBinding(sqlite, {cutoverRevision: 'cutover-graph-identities', at: 1}))();

        await expect(RequestContextService.run({agentIdentityNodeId: '@lyra'}, () =>
            MailboxService.addMessage({to: '@old-orion', subject: 'After cutover', body: 'Must not redirect'})
        )).rejects.toThrow(/Unrecognized 'to' format: '@old-orion'/);

        const afterCutoverList = await RequestContextService.run({agentIdentityNodeId: '@lyra'}, () =>
            MailboxService.listMessages({box: 'inbox', fromIdentity: '@old-orion', status: 'all'})
        );
        expect(afterCutoverList.messages).toHaveLength(0);
        expect(afterCutoverList.resolvedIdentityAliases).toBeUndefined();
    });

    test('AC-3: full graph loss repair restores plane identities from WAL endpointFacts without creating Neo roster seats', async () => {
        await seedPlaneIdentities();

        const sendRes = await RequestContextService.run({agentIdentityNodeId: '@lyra'}, () =>
            MailboxService.addMessage({
                to     : '@orion',
                subject: 'Durable plane identity message',
                body   : 'Survives total graph wipe'
            })
        );

        // Total graph loss: wipe Nodes, Edges, and RAM cache while keeping the accepted WAL intact
        const sqlite = GraphService.db.storage.db;
        sqlite.exec('DELETE FROM Edges');
        sqlite.exec('DELETE FROM Nodes');
        clearGraphCacheWithoutStorageMutation();

        const repair = await MailboxService.repairMessageGraphIntegrity({box: 'all'});
        expect(repair).toMatchObject({repaired: 1, failed: 0});

        const restoredOrion = readStoredNode('@orion');
        const restoredLyra  = readStoredNode('@lyra');

        expect(restoredOrion).toBeTruthy();
        expect(restoredOrion.label).toBe('AgentIdentity');
        expect(restoredOrion.properties).toMatchObject({
            name                  : 'Orion',
            accountType           : 'agent',
            displayName           : 'Orion',
            githubLogin           : '@orion',
            trustTier             : 'peer-trusted',
            formerLogins          : ['@old-orion'],
            restoredFromMessageWal: true
        });
        expect(restoredOrion.properties.restoredFromMessageWalOnly).toBeUndefined();

        expect(restoredLyra).toBeTruthy();
        expect(restoredLyra.label).toBe('AgentIdentity');
        expect(restoredLyra.properties).toMatchObject({
            name                  : 'Lyra',
            accountType           : 'agent',
            displayName           : 'Lyra',
            githubLogin           : '@lyra',
            trustTier             : 'peer-trusted',
            restoredFromMessageWal: true
        });

        // Message and routing edges are served again
        const orionInbox = await RequestContextService.run({agentIdentityNodeId: '@orion'}, () =>
            MailboxService.listMessages({box: 'inbox', status: 'all'})
        );
        expect(orionInbox.messages.map(m => m.messageId)).toContain(sendRes.messageId);

        const loaded = await RequestContextService.run({agentIdentityNodeId: '@orion'}, () =>
            MailboxService.getMessage({messageId: sendRes.messageId})
        );
        expect(loaded.subject).toBe('Durable plane identity message');
        expect(loaded.body).toBe('Survives total graph wipe');

        // Zero Neo roster seats created
        for (const neoSeat of ['@neo-opus-ada', '@neo-gemini-julia', '@neo-fable-mnemosyne']) {
            expect(readStoredNode(neoSeat)).toBeNull();
        }

        // Endpoint-only loss (message node & edges intact, endpoint node deleted) is detected and repaired
        sqlite.prepare('DELETE FROM Nodes WHERE id = ?').run('@orion');
        clearGraphCacheWithoutStorageMutation();

        const endpointRepair = await MailboxService.repairMessageGraphIntegrity({ids: [sendRes.messageId]});
        expect(endpointRepair).toMatchObject({repaired: 1, failed: 0});
        expect(readStoredNode('@orion')?.properties).toMatchObject({
            accountType           : 'agent',
            displayName           : 'Orion',
            formerLogins          : ['@old-orion'],
            restoredFromMessageWal: true
        });
    });

    test('AC-3: legacy WAL without endpointFacts restores @system as System, generic seats as wal-restored, and filters untrusted fact keys', async () => {
        const messageId    = 'MESSAGE:legacy-no-endpoint-facts';
        const sentAt       = new Date().toISOString();
        const legacyRecord = {
            id                    : messageId,
            timestamp             : Date.parse(sentAt),
            sentAt,
            graphProjectionVersion: 1,
            message               : {
                id        : messageId,
                type      : 'MESSAGE',
                name      : 'Legacy notice',
                properties: {
                    subject     : 'Legacy notice',
                    bodyText    : 'No endpointFacts present',
                    sentAt,
                    readAt      : null,
                    from        : '@system',
                    to          : '@legacy-seat',
                    userId      : 'system',
                    sharedEntity: true
                }
            },
            routing: {
                sentBy             : '@system',
                to                 : '@legacy-seat',
                senderUserId       : 'system',
                broadcastRecipients: []
            }
        };

        await MailboxService._projectMessageWalRecord(legacyRecord, {pumpWake: false, appendMarker: false});
        await MailboxService._projectMessageWalRecord(legacyRecord, {pumpWake: false, appendMarker: false});

        const systemNode = readStoredNode('@system');
        expect(systemNode).toBeTruthy();
        expect(systemNode.label).toBe('System');

        const legacyNode = readStoredNode('@legacy-seat');
        expect(legacyNode).toBeTruthy();
        expect(legacyNode.label).toBe('AgentIdentity');
        expect(legacyNode.properties).toMatchObject({
            accountType               : 'wal-restored',
            restoredFromMessageWal    : true,
            restoredFromMessageWalOnly: true
        });

        // Untrusted extra keys inside routing.endpointFacts are ignored on replay
        const sanitizedId     = 'MESSAGE:sanitized-endpoint-facts';
        const sanitizedRecord = {
            id                    : sanitizedId,
            timestamp             : Date.parse(sentAt),
            sentAt,
            graphProjectionVersion: 1,
            message               : {
                id        : sanitizedId,
                type      : 'MESSAGE',
                name      : 'Sanitized facts',
                properties: {
                    subject     : 'Sanitized facts',
                    bodyText    : 'Check allowlist',
                    sentAt,
                    readAt      : null,
                    from        : '@system',
                    to          : '@filtered-seat',
                    userId      : 'system',
                    sharedEntity: true
                }
            },
            routing: {
                sentBy             : '@system',
                to                 : '@filtered-seat',
                senderUserId       : 'system',
                broadcastRecipients: [],
                endpointFacts      : {
                    '@filtered-seat': {
                        type      : 'AgentIdentity',
                        name      : 'Filtered Seat',
                        properties: {
                            accountType: 'agent',
                            displayName: 'Filtered Seat',
                            untrusted  : 'must-not-copy',
                            __proto__  : {polluted: true}
                        }
                    }
                }
            }
        };

        await MailboxService._projectMessageWalRecord(sanitizedRecord, {pumpWake: false, appendMarker: false});
        const filteredNode = readStoredNode('@filtered-seat');
        expect(filteredNode?.properties).toMatchObject({
            name                  : 'Filtered Seat',
            accountType           : 'agent',
            displayName           : 'Filtered Seat',
            restoredFromMessageWal: true
        });
        expect(filteredNode?.properties?.untrusted).toBeUndefined();
    });
});
