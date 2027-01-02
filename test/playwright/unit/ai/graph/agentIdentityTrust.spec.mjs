import {setup} from '../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'AgentIdentityTrustTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                  from '@playwright/test';
import Database                        from 'better-sqlite3';
import fs                              from 'node:fs';
import path                            from 'node:path';
import Neo                             from 'neo.mjs/src/Neo.mjs';
import * as core                       from 'neo.mjs/src/core/_export.mjs';
import {TRUST_TIERS, TRUST_TIER_ORDER} from '../../../../../ai/graph/trustTiers.mjs';
import {
    TRUST_TIER_RANKS,
    buildConservativeTrustByLogin,
    normalizeTrustLogin,
    readGraphIdentityTrustByLogin,
    resolveGraphNodeTrustTier,
    trustByIdentity,
    trustByLogin,
    trustTierOf
} from '../../../../../ai/graph/agentIdentityTrust.mjs';
import GraphService                           from '../../../../../ai/services/memory-core/GraphService.mjs';
import MemoryService                          from '../../../../../ai/services/memory-core/MemoryService.mjs';
import StorageRouter                          from '../../../../../ai/services/memory-core/managers/StorageRouter.mjs';
import SessionService                         from '../../../../../ai/services/memory-core/SessionService.mjs';
import WakeSubscriptionService                from '../../../../../ai/services/memory-core/WakeSubscriptionService.mjs';
import RequestContextService                  from '../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import {classifyAuthorTrust}                  from '../../../../../ai/services/shared/contentTrust/authorTrustClassifier.mjs';
import {projectConversationTrust}             from '../../../../../ai/services/github-workflow/shared/conversationTrust.mjs';
import {classifyDiscussionRoutingDisposition} from '../../../../../ai/services/github-workflow/shared/discussionRoutingDisposition.mjs';
import {createIdentityTrustClient}            from '../../../../../ai/services/shared/identityTrustClient.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');

function createGraphDb() {
    const db = new Database(':memory:');

    db.exec(`
        CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
        CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'));
        CREATE TABLE Edges (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            type TEXT NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX idx_edges_type ON Edges(type);
        CREATE INDEX idx_edges_target ON Edges(target);
    `);

    return db;
}

function seedIdentity(db, id, properties) {
    db.prepare('INSERT OR REPLACE INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)').run(
        id,
        JSON.stringify({
            id,
            label     : 'AgentIdentity',
            properties
        })
    );
}

function createVerboseClient({whoIsOnline, fail = false}) {
    const target = {planeId: 'foreign-plane', dataRoot: '/foreign/root'};

    return createIdentityTrustClient({
        baseUrl         : 'https://plane.example/mc/mcp',
        credential      : 'fixture-token',
        expectedIdentity: '@acme-alpha',
        expectedTarget  : target,
        createSession   : () => ({
            client: {
                async connect() {},
                async close() {},
                async callTool({name}) {
                    if (name === 'list_permissions') {
                        return {structuredContent: {identity: '@acme-alpha'}};
                    }
                    if (name === 'healthcheck') {
                        return {structuredContent: {plane: {id: target.planeId, dataRoot: target.dataRoot}}};
                    }
                    if (name === 'who_is_online') {
                        if (fail) {
                            throw new Error('MC unreachable');
                        }
                        return {structuredContent: await whoIsOnline()};
                    }
                    throw new Error(`Unexpected tool ${name}`);
                }
            },
            transport: {
                async terminateSession() {}
            }
        })
    });
}

test.describe('ai/graph/agentIdentityTrust — graph-backed trust-tier resolution', () => {
    let originalDb, originalGraphInitError;

    test.beforeEach(() => {
        originalDb             = GraphService.db;
        originalGraphInitError = GraphService.graphInitError;
    });

    test.afterEach(() => {
        GraphService.db             = originalDb;
        GraphService.graphInitError = originalGraphInitError;
    });

    test('AC-1: the 3 target modules never import IDENTITIES, identityRoots.mjs, or resolveAgentIdentityAlias', () => {
        const targets = [
            'ai/services/memory-core/MemoryService.mjs',
            'ai/services/memory-core/SessionService.mjs',
            'ai/services/shared/contentTrust/authorTrustClassifier.mjs'
        ];

        for (const relPath of targets) {
            const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');

            expect(source, `${relPath} must not import identityRoots`).not.toMatch(/from\s+['"][^'"]*identityRoots(?:\.mjs)?['"]/);
            expect(source, `${relPath} must not reference IDENTITIES`).not.toMatch(/\bIDENTITIES\b/);
        }

        const memorySource = fs.readFileSync(path.join(REPO_ROOT, 'ai/services/memory-core/MemoryService.mjs'), 'utf8');
        expect(memorySource).not.toMatch(/resolveAgentIdentityAlias/);
    });

    test('unit helpers normalize logins, rank tiers, exclude formerLogins from login trust, and fail closed', () => {
        expect(TRUST_TIER_RANKS.get(TRUST_TIERS.SYSTEM)).toBe(0);
        expect(TRUST_TIER_RANKS.get(TRUST_TIERS.UNCLASSIFIED)).toBe(TRUST_TIER_ORDER.length - 1);
        expect(normalizeTrustLogin('  @Acme-Alpha ')).toBe('acme-alpha');
        expect(normalizeTrustLogin(null)).toBe('');

        expect(trustTierOf({properties: {trustTier: TRUST_TIERS.PEER_TRUSTED}})).toBe(TRUST_TIERS.PEER_TRUSTED);
        expect(trustTierOf({properties: {trustTier: 'invented-tier'}})).toBe(TRUST_TIERS.UNCLASSIFIED);
        expect(trustTierOf(null)).toBe(TRUST_TIERS.UNCLASSIFIED);

        const nodes = [
            {
                id        : '@acme-alpha',
                properties: {
                    githubLogin : '@Acme-Alpha',
                    formerLogins: ['@acme-legacy'],
                    trustTier   : TRUST_TIERS.PEER_TRUSTED
                }
            },
            {
                id        : '@acme-unclassified',
                properties: {
                    githubLogin: 'acme-unclassified',
                    trustTier  : TRUST_TIERS.UNCLASSIFIED
                }
            }
        ];

        expect(trustByIdentity(nodes)).toEqual(new Map([
            ['@acme-alpha', TRUST_TIERS.PEER_TRUSTED],
            ['@acme-unclassified', TRUST_TIERS.UNCLASSIFIED]
        ]));

        // formerLogins and unclassified nodes never enter login trust
        expect(trustByLogin(nodes)).toEqual(new Map([
            ['acme-alpha', TRUST_TIERS.PEER_TRUSTED]
        ]));
    });

    test('AC-2: a foreign-roster SQLite graph resolves foreign identities and leaves Neo logins unanswered across all 3 readers + MC wire', async () => {
        const db = createGraphDb();

        try {
            seedIdentity(db, '@acme-alpha', {
                accountType : 'agent',
                githubLogin : '@acme-alpha',
                formerLogins: ['@acme-old'],
                trustTier   : TRUST_TIERS.PEER_TRUSTED
            });
            seedIdentity(db, '@acme-owner', {
                accountType: 'human',
                githubLogin: 'acme-owner',
                trustTier  : TRUST_TIERS.OWNER
            });
            seedIdentity(db, '@acme-sys', {
                accountType: 'system',
                githubLogin: null,
                trustTier  : TRUST_TIERS.SYSTEM
            });

            GraphService.db = {storage: {db}, nodes: new Map()};

            // 1. MemoryService
            expect(MemoryService.constructor.resolveMemoryTrustTier({agentIdentity: '@acme-alpha'})).toBe(TRUST_TIERS.PEER_TRUSTED);
            expect(MemoryService.constructor.resolveMemoryTrustTier({agentIdentity: '@acme-owner'})).toBe(TRUST_TIERS.OWNER);
            expect(MemoryService.constructor.resolveMemoryTrustTier({agentIdentity: '@acme-sys'})).toBe(TRUST_TIERS.SYSTEM);
            expect(MemoryService.constructor.resolveMemoryTrustTier({agentIdentity: '@neo-gemini-julia'})).toBe(TRUST_TIERS.UNCLASSIFIED);
            expect(MemoryService.constructor.resolveMemoryTrustTier({agentIdentity: '@neo-opus-ada'})).toBe(TRUST_TIERS.UNCLASSIFIED);
            expect(MemoryService.constructor.resolveMemoryTrustTier({agentIdentity: '@tobiu'})).toBe(TRUST_TIERS.UNCLASSIFIED);

            // 2. SessionService
            const provenance = SessionService.constructor.resolveSummarySourceProvenance([
                {agentIdentity: '@acme-owner'},
                {agentIdentity: '@acme-alpha'}
            ]);
            expect(provenance.sourceTrustTier).toBe(TRUST_TIERS.PEER_TRUSTED);
            expect(provenance.unclassifiedSourceCount).toBe(0);

            const neoProvenance = SessionService.constructor.resolveSummarySourceProvenance([
                {agentIdentity: '@neo-gemini-julia'},
                {agentIdentity: '@tobiu'}
            ]);
            expect(neoProvenance.sourceTrustTier).toBe(TRUST_TIERS.UNCLASSIFIED);
            expect(neoProvenance.unclassifiedSourceCount).toBe(2);

            // 3. WakeSubscriptionService.whoIsOnline({verbose: true}) -> IdentityTrustClient -> authorTrustClassifier & maintainer logins
            const verbosePayload = await WakeSubscriptionService.whoIsOnline({verbose: true});
            const alphaRow       = verbosePayload.agents.find(a => a.identity === '@acme-alpha');
            const ownerRow       = verbosePayload.agents.find(a => a.identity === '@acme-owner');

            expect(alphaRow).toMatchObject({
                accountType : 'agent',
                githubLogin : '@acme-alpha',
                formerLogins: ['@acme-old'],
                trustTier   : TRUST_TIERS.PEER_TRUSTED
            });
            expect(ownerRow).toMatchObject({
                accountType : 'human',
                githubLogin : 'acme-owner',
                formerLogins: [],
                trustTier   : TRUST_TIERS.OWNER
            });
            // Non-member accountType 'system' is excluded by WakeSubscriptionService._listAgentIdentityNodes
            expect(verbosePayload.agents.find(a => a.identity === '@acme-sys')).toBeUndefined();
            // Terse mode remains unchanged (no agents array)
            const tersePayload = await WakeSubscriptionService.whoIsOnline({verbose: false});
            expect(tersePayload.agents).toBeUndefined();

            let   whoIsOnlineCalls = 0;
            const client           = createVerboseClient({
                whoIsOnline: () => {
                    whoIsOnlineCalls++;
                    return WakeSubscriptionService.whoIsOnline({verbose: true});
                }
            });

            try {
                const mcTrustByLogin     = await client.readIdentityTrustByLogin();
                const mcMaintainerLogins = await client.readMaintainerLogins();

                // Both projections share one verboseAgentsCache RPC within TTL.
                expect(whoIsOnlineCalls).toBe(1);
                expect([...mcMaintainerLogins].sort()).toEqual(['acme-alpha', 'acme-old']);
                expect(mcMaintainerLogins.has('acme-owner')).toBe(false);
                expect(mcMaintainerLogins.has('neo-gemini-julia')).toBe(false);

                expect(mcTrustByLogin).toEqual(new Map([
                    ['acme-alpha', TRUST_TIERS.PEER_TRUSTED],
                    ['acme-owner', TRUST_TIERS.OWNER]
                ]));

                expect(classifyAuthorTrust('@acme-alpha', {trustByLogin: mcTrustByLogin})).toBe(TRUST_TIERS.PEER_TRUSTED);
                expect(classifyAuthorTrust('acme-owner', {trustByLogin: mcTrustByLogin})).toBe(TRUST_TIERS.OWNER);
                // formerLogin never confers tier at authorTrustClassifier
                expect(classifyAuthorTrust('acme-old', {trustByLogin: mcTrustByLogin})).toBe(TRUST_TIERS.EXTERNAL);
                // Neo logins are strangers on this foreign plane unless collaborator/authorAssociation applies
                expect(classifyAuthorTrust('neo-gemini-julia', {trustByLogin: mcTrustByLogin})).toBe(TRUST_TIERS.EXTERNAL);
                expect(classifyAuthorTrust('neo-opus-ada', {trustByLogin: mcTrustByLogin})).toBe(TRUST_TIERS.EXTERNAL);
                expect(classifyAuthorTrust('tobiu', {trustByLogin: mcTrustByLogin})).toBe(TRUST_TIERS.EXTERNAL);
                expect(classifyAuthorTrust('tobiu', {trustByLogin: mcTrustByLogin, authorAssociation: 'MEMBER'})).toBe(TRUST_TIERS.REPO_TRUSTED);

                // Conversation & discussion routing consumers honor the foreign trust map
                const conv = projectConversationTrust({
                    body    : 'Foreign link https://acme.example/doc',
                    author  : {login: 'acme-alpha'},
                    comments: {nodes: [{
                        id    : 'c1',
                        author: {login: 'neo-opus-ada'},
                        body  : 'Outside link https://neo.example/doc'
                    }]}
                }, {trustByLogin: mcTrustByLogin});

                expect(conv.authorTrust).toBe(TRUST_TIERS.PEER_TRUSTED);
                expect(conv.body).toContain('https://acme.example/doc');
                expect(conv.comments.nodes[0].authorTrust).toBe(TRUST_TIERS.EXTERNAL);
                expect(conv.comments.nodes[0].body).toContain('[QUARANTINED_URL: neo.example]');

                expect(classifyDiscussionRoutingDisposition({
                    author      : 'acme-alpha',
                    trustByLogin: mcTrustByLogin,
                    body        : '[CONVERGING] live scope'
                }).disposition).toBe('active');
                expect(classifyDiscussionRoutingDisposition({
                    author      : 'neo-opus-ada',
                    trustByLogin: mcTrustByLogin,
                    body        : '[CONVERGING] live scope'
                }).reasonCode).toBe('untrusted-or-unclassified-root-author');
            } finally {
                await client.close();
                client.destroy();
            }
        } finally {
            db.close();
        }
    });

    test('AC-3: a newly added AgentIdentity node takes effect immediately across all 3 readers without reload', async () => {
        const db = createGraphDb();

        try {
            GraphService.db = {storage: {db}, nodes: new Map()};

            // Before seeding @acme-late: all 3 readers treat it as unanswered
            expect(MemoryService.constructor.resolveMemoryTrustTier({agentIdentity: '@acme-late'})).toBe(TRUST_TIERS.UNCLASSIFIED);
            expect(SessionService.constructor.resolveSummarySourceProvenance([{agentIdentity: '@acme-late'}]).sourceTrustTier)
                .toBe(TRUST_TIERS.UNCLASSIFIED);

            const client = createVerboseClient({
                whoIsOnline: () => WakeSubscriptionService.whoIsOnline({verbose: true})
            });

            try {
                const initialMap = await client.readIdentityTrustByLogin({maxAgeMs: 5000});
                expect(initialMap.size).toBe(0);
                expect(classifyAuthorTrust('acme-late', {trustByLogin: initialMap})).toBe(TRUST_TIERS.EXTERNAL);

                // Now add @acme-late to the live SQLite graph without reloading any module
                seedIdentity(db, '@acme-late', {
                    accountType: 'agent',
                    githubLogin: 'acme-late',
                    trustTier  : TRUST_TIERS.INTERNAL_AUTHORED
                });

                // 1-2: SQLite readers see @acme-late immediately
                expect(MemoryService.constructor.resolveMemoryTrustTier({agentIdentity: '@acme-late'})).toBe(TRUST_TIERS.INTERNAL_AUTHORED);
                expect(SessionService.constructor.resolveSummarySourceProvenance([{agentIdentity: '@acme-late'}]).sourceTrustTier)
                    .toBe(TRUST_TIERS.INTERNAL_AUTHORED);

                // 3: Cached read stays bounded by maxAgeMs; bypassing cache (maxAgeMs: 0) picks up the new node immediately
                const cachedMap = await client.readIdentityTrustByLogin({maxAgeMs: 5000});
                expect(cachedMap.has('acme-late')).toBe(false);

                const freshMap = await client.readIdentityTrustByLogin({maxAgeMs: 0});
                expect(freshMap.get('acme-late')).toBe(TRUST_TIERS.INTERNAL_AUTHORED);
                expect(classifyAuthorTrust('acme-late', {trustByLogin: freshMap})).toBe(TRUST_TIERS.INTERNAL_AUTHORED);
            } finally {
                await client.close();
                client.destroy();
            }
        } finally {
            db.close();
        }
    });

    test('AC-4: absent/unreadable graph or MC fails closed, demotes safely, and recovers when MC returns', async () => {
        // Absent db -> unclassified / null
        expect(readGraphIdentityTrustByLogin(null)).toBeNull();
        expect(resolveGraphNodeTrustTier(null, '@acme-alpha')).toBe(TRUST_TIERS.UNCLASSIFIED);
        GraphService.db = null;
        expect(MemoryService.constructor.resolveMemoryTrustTier({agentIdentity: '@acme-alpha'})).toBe(TRUST_TIERS.UNCLASSIFIED);
        expect(SessionService.constructor.resolveSummarySourceProvenance([{agentIdentity: '@acme-alpha'}]).sourceTrustTier)
            .toBe(TRUST_TIERS.UNCLASSIFIED);

        // Degraded MC -> returns null (not cached), authorTrustClassifier falls through to collaborators/authorAssociation only
        let   fail = true;
        const db   = createGraphDb();
        seedIdentity(db, '@acme-alpha', {
            accountType: 'agent',
            githubLogin: 'acme-alpha',
            trustTier  : TRUST_TIERS.OWNER
        });
        GraphService.db = {storage: {db}, nodes: new Map()};

        const client = createVerboseClient({
            whoIsOnline: () => WakeSubscriptionService.whoIsOnline({verbose: true}),
            fail       : false
        });
        const originalCallTool = client.planeClient.callTool.bind(client.planeClient);
        client.planeClient.callTool = async (name, args) => {
            if (name === 'who_is_online' && fail) {
                throw new Error('MC unavailable');
            }
            return originalCallTool(name, args);
        };

        try {
            const degradedTrust = await client.readIdentityTrustByLogin({maxAgeMs: 15000});
            expect(degradedTrust).toBeNull();

            // Demotes to repo-trusted (with MEMBER/collaborators) or external (without); never promotes to owner
            expect(classifyAuthorTrust('acme-alpha', {trustByLogin: degradedTrust})).toBe(TRUST_TIERS.EXTERNAL);
            expect(classifyAuthorTrust('acme-alpha', {trustByLogin: degradedTrust, authorAssociation: 'MEMBER'})).toBe(TRUST_TIERS.REPO_TRUSTED);
            expect(classifyAuthorTrust('acme-alpha', {trustByLogin: degradedTrust, collaborators: ['acme-alpha']})).toBe(TRUST_TIERS.REPO_TRUSTED);

            // Errors are NOT cached: as soon as MC recovers, the next call succeeds immediately
            fail = false;
            const recoveredTrust = await client.readIdentityTrustByLogin({maxAgeMs: 15000});
            expect(recoveredTrust.get('acme-alpha')).toBe(TRUST_TIERS.OWNER);
            expect(classifyAuthorTrust('acme-alpha', {trustByLogin: recoveredTrust})).toBe(TRUST_TIERS.OWNER);

            // Ambiguous formerLogins (two nodes claiming the same former handle) fail closed
            seedIdentity(db, '@acme-one', {
                accountType : 'agent',
                githubLogin : 'acme-one',
                formerLogins: ['@acme-shared-old'],
                trustTier   : TRUST_TIERS.PEER_TRUSTED
            });
            seedIdentity(db, '@acme-two', {
                accountType : 'agent',
                githubLogin : 'acme-two',
                formerLogins: ['@acme-shared-old'],
                trustTier   : TRUST_TIERS.OWNER
            });
            expect(resolveGraphNodeTrustTier(db, '@acme-shared-old', {allowFormerLogins: true})).toBe(TRUST_TIERS.UNCLASSIFIED);
        } finally {
            await client.close();
            client.destroy();
            db.close();
        }
    });

    test('RA-1: conflicting current logins resolve conservatively regardless of row order across local and remote readers; dormant ambiguous former-login never falls through to reclaimed exact row', async () => {
        const externalRow = {
            id        : '@conflict-ext',
            label     : 'AgentIdentity',
            properties: {accountType: 'agent', githubLogin: '@Shared-Login', trustTier: TRUST_TIERS.EXTERNAL}
        };
        const peerRow = {
            id        : '@conflict-peer',
            label     : 'AgentIdentity',
            properties: {accountType: 'agent', githubLogin: 'shared-login', trustTier: TRUST_TIERS.PEER_TRUSTED}
        };
        const unclassifiedRow = {
            id        : '@conflict-uncl',
            label     : 'AgentIdentity',
            properties: {accountType: 'agent', githubLogin: '@Partial-Login', trustTier: TRUST_TIERS.UNCLASSIFIED}
        };
        const peerPartialRow = {
            id        : '@conflict-partial-peer',
            label     : 'AgentIdentity',
            properties: {accountType: 'agent', githubLogin: 'partial-login', trustTier: TRUST_TIERS.PEER_TRUSTED}
        };
        const positiveRow = {
            id        : '@clean-peer',
            label     : 'AgentIdentity',
            properties: {accountType: 'agent', githubLogin: '@clean-peer', trustTier: TRUST_TIERS.PEER_TRUSTED}
        };
        const negativeRow = {
            id        : '@clean-ext',
            label     : 'AgentIdentity',
            properties: {accountType: 'agent', githubLogin: '@clean-ext', trustTier: TRUST_TIERS.EXTERNAL}
        };

        const forwardNodes = [externalRow, peerRow, unclassifiedRow, peerPartialRow, positiveRow, negativeRow];
        const reverseNodes = [peerRow, externalRow, peerPartialRow, unclassifiedRow, positiveRow, negativeRow];

        for (const ordered of [forwardNodes, reverseNodes]) {
            const localMap = trustByLogin(ordered);

            expect(localMap.get('shared-login')).toBe(TRUST_TIERS.EXTERNAL);
            expect(classifyAuthorTrust('Shared-Login', {trustByLogin: localMap})).toBe(TRUST_TIERS.EXTERNAL);
            expect(localMap.has('partial-login')).toBe(false);
            expect(localMap.get('clean-peer')).toBe(TRUST_TIERS.PEER_TRUSTED);
            expect(localMap.get('clean-ext')).toBe(TRUST_TIERS.EXTERNAL);

            // Remote projection agrees in both row orders
            const projectedAgents = ordered.map(node => ({
                identity   : node.id,
                githubLogin: node.properties.githubLogin,
                trustTier  : node.properties.trustTier
            }));
            const client = createVerboseClient({
                whoIsOnline: () => ({agents: projectedAgents})
            });

            try {
                const remoteMap = await client.readIdentityTrustByLogin({maxAgeMs: 0});

                expect(remoteMap.get('shared-login')).toBe(TRUST_TIERS.EXTERNAL);
                expect(classifyAuthorTrust('shared-login', {trustByLogin: remoteMap})).toBe(TRUST_TIERS.EXTERNAL);
                expect(remoteMap.has('partial-login')).toBe(false);
                expect(remoteMap.get('clean-peer')).toBe(TRUST_TIERS.PEER_TRUSTED);
                expect(remoteMap.get('clean-ext')).toBe(TRUST_TIERS.EXTERNAL);
                expect(buildConservativeTrustByLogin(projectedAgents)).toEqual(localMap);
            } finally {
                await client.close();
                client.destroy();
            }
        }

        // Dormant former-login ambiguity with a reclaimed exact row must stay unclassified;
        // active exact-only mode still resolves the reclaimed exact row.
        const db = createGraphDb();

        try {
            seedIdentity(db, '@reclaimed', {
                accountType: 'human',
                githubLogin: 'reclaimed',
                trustTier  : TRUST_TIERS.OWNER
            });
            seedIdentity(db, '@claim-a', {
                accountType : 'agent',
                githubLogin : 'claim-a',
                formerLogins: ['@reclaimed'],
                trustTier   : TRUST_TIERS.PEER_TRUSTED
            });
            seedIdentity(db, '@claim-b', {
                accountType : 'agent',
                githubLogin : 'claim-b',
                formerLogins: ['@reclaimed'],
                trustTier   : TRUST_TIERS.PEER_TRUSTED
            });

            expect(resolveGraphNodeTrustTier(db, '@reclaimed', {
                allowFormerLogins : true,
                preferFormerLogins: true
            })).toBe(TRUST_TIERS.UNCLASSIFIED);

            expect(resolveGraphNodeTrustTier(db, '@reclaimed', {
                allowFormerLogins : false,
                preferFormerLogins: false
            })).toBe(TRUST_TIERS.OWNER);
        } finally {
            db.close();
        }
    });

    test('RA-2: MemoryService.queryMemories bounds identity roster reads to one snapshot per query and observes newly inserted identities on the next query', async () => {
        const db          = createGraphDb();
        const origMem     = StorageRouter.getMemoryCollection;
        const origMiniSum = MemoryService._getMiniSummariesByIds;

        try {
            for (let i = 0; i < 20; i++) {
                seedIdentity(db, `@peer-${i}`, {
                    accountType: 'agent',
                    githubLogin: `peer-${i}`,
                    trustTier  : TRUST_TIERS.PEER_TRUSTED
                });
            }

            let   agentIdentityReads = 0;
            const originalPrepare    = db.prepare.bind(db);
            db.prepare = function(sql, ...rest) {
                if (typeof sql === 'string' && sql.includes(`json_extract(data, '$.label') = 'AgentIdentity'`)) {
                    agentIdentityReads++;
                }
                return originalPrepare(sql, ...rest);
            };

            GraphService.db = {storage: {db}, nodes: new Map()};

            const rows = [
                {id: 'm0', agentIdentity: '@peer-0'},
                {id: 'm1', agentIdentity: '@peer-1'},
                {id: 'm2', agentIdentity: '@peer-2'},
                {id: 'm3', agentIdentity: '@late-joiner'}
            ];

            StorageRouter.getMemoryCollection = async () => ({
                query: async () => ({
                    ids      : [rows.map(r => r.id)],
                    distances: [[0.1, 0.2, 0.3, 0.4]],
                    metadatas: [rows.map((r, idx) => ({
                        sessionId    : `s-${idx}`,
                        timestamp    : 1700000000000 + idx,
                        prompt       : `p-${idx}`,
                        thought      : `t-${idx}`,
                        response     : `r-${idx}`,
                        type         : 'agent-interaction',
                        agentIdentity: r.agentIdentity,
                        userId       : 'peer-0'
                    }))]
                })
            });
            MemoryService._getMiniSummariesByIds = () => new Map();

            const firstRes = await RequestContextService.run({agentIdentityNodeId: '@peer-0', userId: 'peer-0'}, () =>
                MemoryService.queryMemories({
                    query       : 'bounded roster read probe',
                    nResults    : 4,
                    minTrustTier: TRUST_TIERS.PEER_TRUSTED,
                    detail      : 'full'
                })
            );

            expect(firstRes.results.map(r => r.id)).toEqual(['m0', 'm1', 'm2']);
            expect(firstRes.results.every(r => r.trustTier === TRUST_TIERS.PEER_TRUSTED)).toBe(true);
            expect(agentIdentityReads).toBe(1);

            // Live graph update is visible on the next query, still using exactly 1 roster read
            seedIdentity(db, '@late-joiner', {
                accountType: 'agent',
                githubLogin: 'late-joiner',
                trustTier  : TRUST_TIERS.PEER_TRUSTED
            });
            agentIdentityReads = 0;

            const secondRes = await RequestContextService.run({agentIdentityNodeId: '@peer-0', userId: 'peer-0'}, () =>
                MemoryService.queryMemories({
                    query       : 'bounded roster read probe',
                    nResults    : 4,
                    minTrustTier: TRUST_TIERS.PEER_TRUSTED,
                    detail      : 'full'
                })
            );

            expect(secondRes.results.map(r => r.id)).toEqual(['m0', 'm1', 'm2', 'm3']);
            expect(secondRes.results[3].trustTier).toBe(TRUST_TIERS.PEER_TRUSTED);
            expect(agentIdentityReads).toBe(1);
        } finally {
            StorageRouter.getMemoryCollection    = origMem;
            MemoryService._getMiniSummariesByIds = origMiniSum;
            db.close();
        }
    });

    test('IdentityTrustClient#readMaintainerLogins shares verboseAgentsCache, distinguishes empty rosters, and fails closed uncached on pre-restart rows', async () => {
        // 1. Reverse call order (readMaintainerLogins first, then readIdentityTrustByLogin) shares 1 RPC within TTL
        let rpcCount = 0;
        let payload  = {
            agents: [
                {identity: '@acme-alpha', accountType: 'agent', githubLogin: '@Acme-Alpha', formerLogins: ['@Acme-Old'], trustTier: TRUST_TIERS.PEER_TRUSTED},
                {identity: '@acme-owner', accountType: 'human', githubLogin: 'acme-owner', formerLogins: [], trustTier: TRUST_TIERS.OWNER}
            ]
        };

        const client = createVerboseClient({
            whoIsOnline: () => {
                rpcCount++;
                return payload;
            }
        });

        try {
            const logins = await client.readMaintainerLogins({maxAgeMs: 15000});
            const trust  = await client.readIdentityTrustByLogin({maxAgeMs: 15000});

            expect(rpcCount).toBe(1);
            expect([...logins].sort()).toEqual(['acme-alpha', 'acme-old']);
            expect(trust).toEqual(new Map([
                ['acme-alpha', TRUST_TIERS.PEER_TRUSTED],
                ['acme-owner', TRUST_TIERS.OWNER]
            ]));

            // Mutating the returned Set must not mutate internal cached state
            logins.add('injected-login');
            const cachedAgain = await client.readMaintainerLogins({maxAgeMs: 15000});
            expect(rpcCount).toBe(1);
            expect(cachedAgain.has('injected-login')).toBe(false);

            // 2. Genuinely empty roster (`agents: []`) returns an empty Set (not null)
            payload = {agents: []};
            const emptySet = await client.readMaintainerLogins({maxAgeMs: 0});
            expect(emptySet).toBeInstanceOf(Set);
            expect(emptySet.size).toBe(0);

            // 3. Pre-restart MC rows missing or blank `accountType` return null WITHOUT caching
            payload = {
                agents: [
                    {identity: '@acme-alpha', githubLogin: '@acme-alpha', trustTier: TRUST_TIERS.PEER_TRUSTED}
                ]
            };
            expect(await client.readMaintainerLogins({maxAgeMs: 0})).toBeNull();

            payload = {
                agents: [
                    {identity: '@acme-alpha', accountType: '   ', githubLogin: '@acme-alpha', trustTier: TRUST_TIERS.PEER_TRUSTED}
                ]
            };
            expect(await client.readMaintainerLogins({maxAgeMs: 15000})).toBeNull();

            // 4. Immediately after MC restarts with `accountType`, the very next read succeeds (was not cached!)
            payload = {
                agents: [
                    {identity: '@acme-alpha', accountType: 'agent', githubLogin: '@acme-alpha', formerLogins: ['@acme-old'], trustTier: TRUST_TIERS.PEER_TRUSTED},
                    {identity: '@acme-late',  accountType: 'agent', githubLogin: 'acme-late', formerLogins: [], trustTier: TRUST_TIERS.INTERNAL_AUTHORED}
                ]
            };
            const recovered = await client.readMaintainerLogins({maxAgeMs: 15000});
            expect([...recovered].sort()).toEqual(['acme-alpha', 'acme-late', 'acme-old']);

            // 5. Malformed response returns null without corrupting recovery
            payload = {agents: 'not-an-array'};
            expect(await client.readMaintainerLogins({maxAgeMs: 0})).toBeNull();

            // 6. Degraded presence capability envelope returns null uncached even when agents is an array
            payload = {
                axes  : {presence: {capability: {state: 'degraded', confidence: 'none'}}},
                agents: []
            };
            expect(await client.readMaintainerLogins({maxAgeMs: 15000})).toBeNull();
            expect(await client.readIdentityTrustByLogin({maxAgeMs: 15000})).toBeNull();

            // Restored wired response is observed on the very next ordinary read without TTL wait
            payload = {
                axes  : {presence: {capability: {state: 'wired', confidence: 'observed'}}},
                agents: [
                    {identity: '@acme-alpha', accountType: 'agent', githubLogin: '@acme-alpha', formerLogins: [], trustTier: TRUST_TIERS.PEER_TRUSTED}
                ]
            };
            expect([...(await client.readMaintainerLogins())]).toEqual(['acme-alpha']);
        } finally {
            await client.close();
            client.destroy();
        }
    });

    test('real verbose producer + IdentityTrustClient preserve unmounted-graph unavailability uncached, keep mounted empty tables distinct, and recover on the next ordinary read', async () => {
        const emptyDb     = createGraphDb();
        const populatedDb = createGraphDb();

        seedIdentity(populatedDb, '@acme-alpha', {
            accountType : 'agent',
            githubLogin : '@acme-alpha',
            formerLogins: ['@acme-old'],
            trustTier   : TRUST_TIERS.PEER_TRUSTED
        });
        seedIdentity(populatedDb, '@acme-owner', {
            accountType: 'human',
            githubLogin: 'acme-owner',
            trustTier  : TRUST_TIERS.OWNER
        });

        // Mirrors BaseServer.formatToolError for live MCP tool errors over planeMailboxClient.
        const mcpStyleClient = createIdentityTrustClient({
            baseUrl         : 'https://plane.example/mc/mcp',
            credential      : 'fixture-token',
            expectedIdentity: '@acme-alpha',
            expectedTarget  : {planeId: 'foreign-plane', dataRoot: '/foreign/root'},
            createSession   : () => ({
                client: {
                    async connect() {},
                    async close() {},
                    async callTool({name}) {
                        if (name === 'list_permissions') {
                            return {structuredContent: {identity: '@acme-alpha'}};
                        }
                        if (name === 'healthcheck') {
                            return {structuredContent: {plane: {id: 'foreign-plane', dataRoot: '/foreign/root'}}};
                        }
                        if (name === 'who_is_online') {
                            try {
                                return {structuredContent: await WakeSubscriptionService.whoIsOnline({verbose: true})};
                            } catch (error) {
                                return {
                                    isError: true,
                                    content: [{type: 'text', text: `Error executing who_is_online: ${error.message}`}]
                                };
                            }
                        }
                        throw new Error(`Unexpected tool ${name}`);
                    }
                },
                transport: {async terminateSession() {}}
            })
        });

        const throwingClient = createVerboseClient({
            whoIsOnline: () => WakeSubscriptionService.whoIsOnline({verbose: true})
        });

        try {
            // 1. Mounted empty SQLite graph table -> valid empty Set(0) / Map(0) (NOT unavailable).
            GraphService.db             = {storage: {db: emptyDb}, nodes: new Map()};
            GraphService.graphInitError = null;

            const emptyLogins = await mcpStyleClient.readMaintainerLogins();
            const emptyTrust  = await mcpStyleClient.readIdentityTrustByLogin();
            expect(emptyLogins).toBeInstanceOf(Set);
            expect(emptyLogins.size).toBe(0);
            expect(emptyTrust).toBeInstanceOf(Map);
            expect(emptyTrust.size).toBe(0);

            // 2. Unmounted graph (GraphService failed init) -> unavailable (null), NOT cached as empty Set.
            GraphService.db             = null;
            GraphService.graphInitError = {message: 'SQLite graph init failed', name: 'Error'};

            // Bypass the earlier mounted-empty cache once, then prove ordinary reads never cache the outage.
            expect(await mcpStyleClient.readMaintainerLogins({maxAgeMs: 0})).toBeNull();
            expect(await mcpStyleClient.readMaintainerLogins()).toBeNull();
            expect(await mcpStyleClient.readIdentityTrustByLogin()).toBeNull();
            expect(await throwingClient.readMaintainerLogins()).toBeNull();

            // 3. Restore populated graph -> next ORDINARY read (default TTL, no maxAgeMs: 0) observes it immediately.
            GraphService.db             = {storage: {db: populatedDb}, nodes: new Map()};
            GraphService.graphInitError = null;

            const restoredMcpLogins   = await mcpStyleClient.readMaintainerLogins();
            const restoredMcpTrust    = await mcpStyleClient.readIdentityTrustByLogin();
            const restoredThrowLogins = await throwingClient.readMaintainerLogins();

            expect([...restoredMcpLogins].sort()).toEqual(['acme-alpha', 'acme-old']);
            expect(restoredMcpTrust).toEqual(new Map([
                ['acme-alpha', TRUST_TIERS.PEER_TRUSTED],
                ['acme-owner', TRUST_TIERS.OWNER]
            ]));
            expect([...restoredThrowLogins].sort()).toEqual(['acme-alpha', 'acme-old']);
        } finally {
            await mcpStyleClient.close();
            mcpStyleClient.destroy();
            await throwingClient.close();
            throwingClient.destroy();
            emptyDb.close();
            populatedDb.close();
        }
    });
});
