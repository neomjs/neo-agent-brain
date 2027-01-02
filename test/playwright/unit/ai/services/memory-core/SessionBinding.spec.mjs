import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        allowVdomUpdatesInTests: false,
        unitTestMode           : true,
        useDomApiRenderer      : false
    },
    appConfig: {
        name             : 'MemoryCoreSessionBinding1885Test',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import crypto           from 'node:crypto';
import fs               from 'node:fs';
import os               from 'node:os';
import path             from 'node:path';
import Database         from 'better-sqlite3';
import {test, expect}   from '@playwright/test';
import Neo              from 'neo.mjs/src/Neo.mjs';
import * as core        from 'neo.mjs/src/core/_export.mjs';
import {
    HARNESS_NAMESPACES,
    SESSION_CONFLICT_CODE,
    computeSessionKeyDigest,
    ensureSessionBinding,
    finalizeLogicalSession,
    getFreshTurnPresenceSessionIds,
    resolveSessionForMemoryWrite,
    retireSessionFromSettledSunsetReceipt
} from '../../../../../../ai/services/memory-core/helpers/sessionBindingStore.mjs';
import {sunsetProperties}   from '../../../../../../ai/daemons/wake/sunsetReceipt.mjs';
import {runSessionRotation} from '../../../../../../ai/daemons/orchestrator/scheduling/sessionRotation.mjs';

/**
 * @summary Acceptance test suite for logical Memory Core session binding across harness sessions.
 *
 * Covers AC-1 through AC-10 end-to-end across SQLite schema migration, pure binding store,
 * MemoryService, SessionService, TurnPresenceService, MailboxService/sunsetProperties,
 * HealthService, Server#onSessionClosed, and sessionRotation retirement settlement.
 */
test.describe('Logical Memory Core session binding (#1885 AC-1..AC-10)', () => {
    test.describe.configure({mode: 'serial'});

    let SDK, SQLite, GraphService, MemoryService, SessionService, TurnPresenceService,
        HealthService, MailboxService, RequestContextService, StorageRouter, Server, aiConfigTemplate,
        createToolFacade;

    const cleanupSessionIds = new Set();
    const cleanupNodeIds    = new Set();

    test.beforeAll(async () => {
        SDK                   = await import('../../../../../../ai/services.mjs');
        SQLite                = (await import('../../../../../../ai/graph/storage/SQLite.mjs')).default;
        GraphService          = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        MemoryService         = (await import('../../../../../../ai/services/memory-core/MemoryService.mjs')).default;
        SessionService        = (await import('../../../../../../ai/services/memory-core/SessionService.mjs')).default;
        TurnPresenceService   = (await import('../../../../../../ai/services/memory-core/TurnPresenceService.mjs')).default;
        HealthService         = (await import('../../../../../../ai/services/memory-core/HealthService.mjs')).default;
        MailboxService        = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
        RequestContextService = (await import('../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs')).default;
        StorageRouter         = (await import('../../../../../../ai/services/memory-core/managers/StorageRouter.mjs')).default;
        Server                = (await import('../../../../../../ai/mcp/server/memory-core/Server.mjs')).default;
        aiConfigTemplate      = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        ({createTransportVisibleToolFacade: createToolFacade} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs'));

        await GraphService.ready();
        await SessionService.ready();
    });

    test.afterEach(() => {
        const db = GraphService.db?.storage?.db;
        if (!db?.open) return;

        for (const sid of cleanupSessionIds) {
            db.prepare('DELETE FROM SessionBindings WHERE session_id = ?').run(sid);
            db.prepare('DELETE FROM SummarizationJobs WHERE session_id = ?').run(sid);
        }
        cleanupSessionIds.clear();

        for (const nid of cleanupNodeIds) {
            db.prepare('DELETE FROM Nodes WHERE id = ?').run(nid);
            GraphService.db?.nodes?.delete?.(nid);
        }
        cleanupNodeIds.clear();
    });

    test('AC-5 & AC-7 (S2/S3): additive SessionBindings table + legacy finalized_at migration without GRAPH_SCHEMA_VERSION bump, hashing raw A-prime keys', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-mc-1885-schema-'));
        const dbPath = path.join(tmpDir, 'legacy-graph.sqlite');

        try {
            // Seed a legacy v1 DB lacking SessionBindings and SummarizationJobs.finalized_at.
            const legacy = new Database(dbPath);
            legacy.exec(`
                CREATE TABLE SchemaVersion (id TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
                INSERT INTO SchemaVersion (id, version) VALUES ('graph', 1);
                CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
                CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
                CREATE TABLE SummarizationJobs (
                    session_id TEXT PRIMARY KEY,
                    status TEXT NOT NULL CHECK(status IN ('pending', 'in_progress', 'completed', 'failed')),
                    lease_token TEXT,
                    expires_at INTEGER,
                    retry_count INTEGER DEFAULT 0
                );
                INSERT INTO SummarizationJobs (session_id, status, retry_count)
                VALUES ('legacy-session-1', 'completed', 1);
            `);
            legacy.close();

            // Opening through SQLite storage must migrate additively without wiping or bumping version.
            const storage = Neo.create(SQLite, {dbPath});
            await storage.ready();

            try {
                const versionRow = storage.db.prepare("SELECT version FROM SchemaVersion WHERE id = 'graph'").get();
                expect(versionRow.version).toBe(1);

                const cols = storage.db.prepare('PRAGMA table_info(SummarizationJobs)').all().map(c => c.name);
                expect(cols).toContain('finalized_at');

                // Existing row survives migration with finalized_at = NULL (interim).
                const legacyRow = storage.db.prepare("SELECT status, finalized_at FROM SummarizationJobs WHERE session_id = 'legacy-session-1'").get();
                expect(legacyRow).toEqual({status: 'completed', finalized_at: null});

                // Additive SessionBindings table exists beside SummarizationJobs and stores only SHA-256 digests.
                const rawNativeThreadId = 'codex-raw-thread-secret-uuid-987654';
                const first  = ensureSessionBinding(storage.db, {
                    ownerScope      : 'neo-gpt-sophie',
                    harnessNamespace: HARNESS_NAMESPACES.CODEX_THREAD,
                    rawKey          : rawNativeThreadId
                });
                const second = ensureSessionBinding(storage.db, {
                    ownerScope      : 'neo-gpt-sophie',
                    harnessNamespace: HARNESS_NAMESPACES.CODEX_THREAD,
                    rawKey          : rawNativeThreadId
                });

                expect(first.created).toBe(true);
                expect(second.created).toBe(false);
                expect(second.sessionId).toBe(first.sessionId);
                expect(first.sessionId).not.toBe(rawNativeThreadId);

                const expectedDigest = computeSessionKeyDigest('neo-gpt-sophie', HARNESS_NAMESPACES.CODEX_THREAD, rawNativeThreadId);
                const storedRow      = storage.db.prepare('SELECT * FROM SessionBindings WHERE session_id = ?').get(first.sessionId);
                expect(storedRow.owner_scope).toBe('neo-gpt-sophie');
                expect(storedRow.harness_namespace).toBe(HARNESS_NAMESPACES.CODEX_THREAD);
                expect(storedRow.key_digest).toBe(expectedDigest);
                expect(JSON.stringify(storedRow)).not.toContain(rawNativeThreadId);
            } finally {
                storage.db.close();
                storage.destroy();
            }
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });

    test('AC-1 & AC-2 (D): resolves writerKey and Codex _meta.threadId; ignores speculative _meta keys; unstamped calls get isolated unresolved ids with next-step hint', async () => {
        const db    = GraphService.db.storage.db;
        const owner = `seat-ac1-${crypto.randomUUID().slice(0, 8)}`;
        const idNode = `@${owner}`;
        GraphService.upsertNode({id: idNode, type: 'AgentIdentity', name: owner});
        cleanupNodeIds.add(idNode);

        // 1. Stamped writerKey stays on one opaque logical session across a transport respawn (502).
        const wk = `v1:${crypto.createHash('sha256').update(`wk-${owner}`).digest('hex').slice(0, 32)}`;
        const r1 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'transport-before-502'}, () =>
            MemoryService.addMemory({prompt: 'turn 1 prompt', decisionContext: 'turn 1 decision', response: 'turn 1 response', writerKey: wk})
        );
        const r2 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'transport-after-502'}, () =>
            MemoryService.addMemory({prompt: 'turn 2 prompt', decisionContext: 'turn 2 decision', response: 'turn 2 response', writerKey: wk})
        );

        expect(r1.error).toBeUndefined();
        expect(r2.error).toBeUndefined();
        expect(r1.groupingStatus).toBe('bound');
        expect(r2.groupingStatus).toBe('bound');
        expect(r1.groupingHint).toBeUndefined();
        expect(r2.sessionId).toBe(r1.sessionId);
        expect(r1.sessionId).not.toBe('transport-before-502');
        expect(r1.sessionId).not.toBe('transport-after-502');
        cleanupSessionIds.add(r1.sessionId);

        // 2. Codex fixture wire payload: per-call `_meta.threadId` (codex-rs/core/src/mcp_tool_call.rs:522-527); raw key never persisted.
        const rawThreadA = `thread-fork-a-${crypto.randomUUID()}`;
        const rawThreadB = `thread-fork-b-${crypto.randomUUID()}`;

        const apA1 = await RequestContextService.run({
            userId: owner, agentIdentityNodeId: idNode, sessionId: 'bridge-1',
            callMeta: {threadId: rawThreadA}
        }, () => MemoryService.addMemory({prompt: 'codex a1', decisionContext: 'codex d1', response: 'codex r1'}));

        const apA2 = await RequestContextService.run({
            userId: owner, agentIdentityNodeId: idNode, sessionId: 'bridge-2',
            callMeta: {threadId: rawThreadA}
        }, () => MemoryService.addMemory({prompt: 'codex a2', decisionContext: 'codex d2', response: 'codex r2'}));

        const apB1 = await RequestContextService.run({
            userId: owner, agentIdentityNodeId: idNode, sessionId: 'bridge-1',
            callMeta: {threadId: rawThreadB}
        }, () => MemoryService.addMemory({prompt: 'codex b1', decisionContext: 'codex db1', response: 'codex rb1'}));

        expect(apA2.sessionId).toBe(apA1.sessionId);
        expect(apB1.sessionId).not.toBe(apA1.sessionId);
        expect(apA1.sessionId).not.toBe(rawThreadA);
        cleanupSessionIds.add(apA1.sessionId);
        cleanupSessionIds.add(apB1.sessionId);

        const rawRows = JSON.stringify(db.prepare('SELECT * FROM SessionBindings WHERE owner_scope = ?').all(owner));
        expect(rawRows).not.toContain(rawThreadA);
        expect(rawRows).not.toContain(rawThreadB);

        // Non-wire _meta keys (such as codex/threadId, openai/threadId, conversationId) do not bind.
        const ignoredMeta = await RequestContextService.run({
            userId: owner, agentIdentityNodeId: idNode, sessionId: 'bridge-1',
            callMeta: {'codex/threadId': rawThreadA, 'openai/threadId': rawThreadA, conversationId: rawThreadA}
        }, () => MemoryService.addMemory({prompt: 'ignored meta p', decisionContext: 'ignored meta d', response: 'ignored meta r'}));
        expect(ignoredMeta.groupingStatus).toBe('unresolved');
        expect(ignoredMeta.sessionId).not.toBe(apA1.sessionId);
        expect(ignoredMeta.groupingHint).toContain(ignoredMeta.sessionId);

        // 3. Unstamped calls on a shared transport receive distinct isolated unresolved ids with a continuation hint, never joining the transport.
        const sharedTransport = `shared-tr-${crypto.randomUUID()}`;
        const u1 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: sharedTransport}, () =>
            MemoryService.addMemory({prompt: 'unstamped 1', decisionContext: 'unstamped d1', response: 'unstamped r1'})
        );
        const u2 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: sharedTransport}, () =>
            MemoryService.addMemory({prompt: 'unstamped 2', decisionContext: 'unstamped d2', response: 'unstamped r2'})
        );
        expect(u1.groupingStatus).toBe('unresolved');
        expect(u2.groupingStatus).toBe('unresolved');
        expect(u1.groupingHint).toContain(u1.sessionId);
        expect(u1.groupingHint).toMatch(/next save/i);
        expect(u2.groupingHint).toContain(u2.sessionId);
        expect(u1.sessionId).not.toBe(sharedTransport);
        expect(u2.sessionId).not.toBe(sharedTransport);
        expect(u2.sessionId).not.toBe(u1.sessionId);

        // Echoed unresolved id allows Turn 2 to continue through Option C.
        const u1Followup = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'respawned-transport'}, () =>
            MemoryService.addMemory({prompt: 'followup prompt', decisionContext: 'followup decision', response: 'followup response', sessionId: u1.sessionId})
        );
        expect(u1Followup.groupingStatus).toBe('explicit');
        expect(u1Followup.groupingHint).toBeUndefined();
        expect(u1Followup.sessionId).toBe(u1.sessionId);
    });

    test('AC-3 (C) & RA-1: conflicting, other-conversation, or foreign explicit sessionIds never refuse saves; handovers omit wrong originSessionId', async () => {
        const db     = GraphService.db.storage.db;
        const ownerA = `owner-a-${crypto.randomUUID().slice(0, 8)}`;
        const ownerB = `owner-b-${crypto.randomUUID().slice(0, 8)}`;
        const wkA    = `v1:${crypto.createHash('sha256').update(`ac3-a-${ownerA}`).digest('hex').slice(0, 32)}`;
        const wkA2   = `v1:${crypto.createHash('sha256').update(`ac3-a2-${ownerA}`).digest('hex').slice(0, 32)}`;
        const wkB    = `v1:${crypto.createHash('sha256').update(`ac3-b-${ownerB}`).digest('hex').slice(0, 32)}`;

        // Owner A binds conversation A1.
        const a1 = await RequestContextService.run({userId: ownerA, agentIdentityNodeId: `@${ownerA}`}, () =>
            MemoryService.addMemory({prompt: 'owner a prompt', decisionContext: 'owner a decision', response: 'owner a response', writerKey: wkA})
        );
        expect(a1.error).toBeUndefined();
        cleanupSessionIds.add(a1.sessionId);

        // Cross-owner explicit join (unstamped) against a bound SessionBindings row NEVER refuses:
        // keeps memory under an isolated session for ownerB and reports SESSION_BINDING_CONFLICT + groupingHint.
        const crossOwner = await RequestContextService.run({userId: ownerB, agentIdentityNodeId: `@${ownerB}`}, () =>
            MemoryService.addMemory({prompt: 'hijack attempt', decisionContext: 'hijack decision', response: 'hijack response', sessionId: a1.sessionId})
        );
        expect(crossOwner.error).toBeUndefined();
        expect(crossOwner.id).toBeTruthy();
        cleanupNodeIds.add(crossOwner.id);
        expect(crossOwner.groupingStatus).toBe('unresolved');
        expect(crossOwner.sessionId).not.toBe(a1.sessionId);
        expect(crossOwner.groupingHint).toContain(crossOwner.sessionId);
        expect(crossOwner.sessionBindingConflict).toMatchObject({
            code              : SESSION_CONFLICT_CODE,
            requestedSessionId: a1.sessionId,
            savedSessionId    : crossOwner.sessionId
        });

        // Cross-owner explicit join WITH Bob's own verified writerKey keeps the memory under Bob's own bound session.
        const crossOwnerWithKey = await RequestContextService.run({userId: ownerB, agentIdentityNodeId: `@${ownerB}`}, () =>
            MemoryService.addMemory({prompt: 'hijack keyed attempt', decisionContext: 'hijack keyed decision', response: 'hijack keyed response', writerKey: wkB, sessionId: a1.sessionId})
        );
        expect(crossOwnerWithKey.error).toBeUndefined();
        expect(crossOwnerWithKey.id).toBeTruthy();
        cleanupNodeIds.add(crossOwnerWithKey.id);
        cleanupSessionIds.add(crossOwnerWithKey.sessionId);
        expect(crossOwnerWithKey.groupingStatus).toBe('bound');
        expect(crossOwnerWithKey.sessionId).not.toBe(a1.sessionId);
        expect(crossOwnerWithKey.sessionBindingConflict).toMatchObject({
            code              : SESSION_CONFLICT_CODE,
            requestedSessionId: a1.sessionId,
            savedSessionId    : crossOwnerWithKey.sessionId
        });

        // Explicit sessionId conflicting with verified binding keeps memory in a1.sessionId and names both ids + SESSION_BINDING_CONFLICT.
        const conflictingId = `wrong-session-${crypto.randomUUID()}`;
        const conflict      = await RequestContextService.run({userId: ownerA, agentIdentityNodeId: `@${ownerA}`}, () =>
            MemoryService.addMemory({prompt: 'conflict prompt', decisionContext: 'conflict decision', response: 'conflict response', writerKey: wkA, sessionId: conflictingId})
        );
        expect(conflict.error).toBeUndefined();
        expect(conflict.id).toBeTruthy();
        cleanupNodeIds.add(conflict.id);
        expect(conflict.sessionId).toBe(a1.sessionId);
        expect(conflict.groupingStatus).toBe('bound');
        expect(conflict.sessionBindingConflict).toMatchObject({
            code              : SESSION_CONFLICT_CODE,
            requestedSessionId: conflictingId,
            savedSessionId    : a1.sessionId
        });

        // Second conversation (wkA2) of the same owner attempting to reuse conversation A1's bound id saves under wkA2's own bound session.
        const crossChatConflict = await RequestContextService.run({userId: ownerA, agentIdentityNodeId: `@${ownerA}`}, () =>
            MemoryService.addMemory({prompt: 'cross chat prompt', decisionContext: 'cross chat decision', response: 'cross chat response', writerKey: wkA2, sessionId: a1.sessionId})
        );
        expect(crossChatConflict.error).toBeUndefined();
        expect(crossChatConflict.id).toBeTruthy();
        cleanupNodeIds.add(crossChatConflict.id);
        cleanupSessionIds.add(crossChatConflict.sessionId);
        expect(crossChatConflict.groupingStatus).toBe('bound');
        expect(crossChatConflict.sessionId).not.toBe(a1.sessionId);
        expect(crossChatConflict.sessionBindingConflict).toMatchObject({
            code              : SESSION_CONFLICT_CODE,
            requestedSessionId: a1.sessionId,
            savedSessionId    : crossChatConflict.sessionId
        });

        // Matching explicit sessionId + verified binding succeeds cleanly without conflict.
        const matching = await RequestContextService.run({userId: ownerA, agentIdentityNodeId: `@${ownerA}`}, () =>
            MemoryService.addMemory({prompt: 'matching prompt', decisionContext: 'matching decision', response: 'matching response', writerKey: wkA, sessionId: a1.sessionId})
        );
        expect(matching.error).toBeUndefined();
        expect(matching.sessionId).toBe(a1.sessionId);
        expect(matching.groupingStatus).toBe('bound');
        expect(matching.sessionBindingConflict).toBeUndefined();

        // Unbound explicit sessionId reuse across two distinct tenants (CrossTenantIsolation / TeamPrivateRetrieval):
        // both writes succeed as groupingStatus: 'explicit' with each memory tagged strictly under its own authenticated owner.
        const sharedUnboundId = `unbound-shared-${crypto.randomUUID()}`;
        const aliceOnlyId     = `unbound-alice-only-${crypto.randomUUID()}`;
        cleanupSessionIds.add(sharedUnboundId);
        cleanupSessionIds.add(aliceOnlyId);

        const aliceShared = await RequestContextService.run({userId: ownerA, agentIdentityNodeId: `@${ownerA}`}, () =>
            MemoryService.addMemory({prompt: 'alice shared prompt', decisionContext: 'alice shared decision', response: 'alice shared response', sessionId: sharedUnboundId})
        );
        const bobShared = await RequestContextService.run({userId: ownerB, agentIdentityNodeId: `@${ownerB}`}, () =>
            MemoryService.addMemory({prompt: 'bob shared prompt', decisionContext: 'bob shared decision', response: 'bob shared response', sessionId: sharedUnboundId})
        );
        const aliceOnly = await RequestContextService.run({userId: ownerA, agentIdentityNodeId: `@${ownerA}`}, () =>
            MemoryService.addMemory({prompt: 'alice only prompt', decisionContext: 'alice only decision', response: 'alice only response', sessionId: aliceOnlyId})
        );

        expect(aliceShared.error).toBeUndefined();
        expect(aliceShared.groupingStatus).toBe('explicit');
        expect(aliceShared.sessionId).toBe(sharedUnboundId);

        expect(bobShared.error).toBeUndefined();
        expect(bobShared.groupingStatus).toBe('explicit');
        expect(bobShared.sessionId).toBe(sharedUnboundId);

        expect(aliceOnly.error).toBeUndefined();
        expect(aliceOnly.groupingStatus).toBe('explicit');
        expect(aliceOnly.sessionId).toBe(aliceOnlyId);

        cleanupNodeIds.add(aliceShared.id);
        cleanupNodeIds.add(bobShared.id);
        cleanupNodeIds.add(aliceOnly.id);

        // Wait for async best-effort graph projection so AGENT_MEMORY owner assertions and unbound-owner checks read live SQLite rows.
        await expect.poll(() => {
            const rows = db.prepare(`
                SELECT id, json_extract(data, '$.properties.userId') AS userId
                FROM Nodes
                WHERE id IN (?, ?, ?)
            `).all(aliceShared.id, bobShared.id, aliceOnly.id);
            return rows.length;
        }, {timeout: 5000}).toBe(3);

        const projectedById = new Map(
            db.prepare(`
                SELECT id, json_extract(data, '$.properties.userId') AS userId
                FROM Nodes
                WHERE id IN (?, ?, ?)
            `).all(aliceShared.id, bobShared.id, aliceOnly.id).map(r => [r.id, r.userId])
        );
        expect(projectedById.get(aliceShared.id)).toBe(ownerA);
        expect(projectedById.get(bobShared.id)).toBe(ownerB);
        expect(projectedById.get(aliceOnly.id)).toBe(ownerA);

        // Neither unbound explicit sessionId created a SessionBindings row.
        expect(db.prepare('SELECT COUNT(*) AS count FROM SessionBindings WHERE session_id IN (?, ?)').get(sharedUnboundId, aliceOnlyId).count).toBe(0);

        // Sunset handover with foreign unbound AGENT_MEMORY owner omits originSessionId instead of throwing the handover away.
        expect(sunsetProperties(db, {
            from           : `@${ownerB}`,
            to             : `@${ownerB}`,
            taggedConcepts : ['sunset-protocol-handover'],
            serverSessionId: null,
            originSessionId: aliceOnlyId,
            now            : Date.now()
        })).toEqual({});

        expect(sunsetProperties(db, {
            from           : `@${ownerB}`,
            to             : `@${ownerB}`,
            taggedConcepts : ['sunset-protocol-handover'],
            serverSessionId: null,
            originSessionId: sharedUnboundId,
            now            : Date.now()
        })).toEqual({});

        // Owner A alone owns aliceOnlyId unbound rows, so Owner A keeps originSessionId on its handover.
        expect(sunsetProperties(db, {
            from           : `@${ownerA}`,
            to             : `@${ownerA}`,
            taggedConcepts : ['sunset-protocol-handover'],
            serverSessionId: null,
            originSessionId: aliceOnlyId,
            now            : Date.now()
        })).toEqual({originSessionId: aliceOnlyId});
    });

    test('AC-6 (S1) & RA-3: sunset handover keeps logical id after 502, Option C omits foreign originSessionId, add_message echoes logical sessionId, and HealthService exposes logicalId beside transportId', async () => {
        const db     = GraphService.db.storage.db;
        const seat   = `seat-s1-${crypto.randomUUID().slice(0, 8)}`;
        const other  = `seat-s1-other-${crypto.randomUUID().slice(0, 8)}`;
        const seatId = `@${seat}`;
        const wk     = `v1:${crypto.createHash('sha256').update(`s1-${seat}`).digest('hex').slice(0, 32)}`;

        GraphService.upsertNode({id: seatId, type: 'AgentIdentity', name: seat, properties: {accountType: 'agent'}});
        cleanupNodeIds.add(seatId);

        // Save under transport T1 with writerKey -> mints logical session S1.
        const saved = await RequestContextService.run({userId: seat, agentIdentityNodeId: seatId, sessionId: 'transport-t1'}, () =>
            MemoryService.addMemory({prompt: 's1 prompt', decisionContext: 's1 decision', response: 's1 response', writerKey: wk})
        );
        cleanupSessionIds.add(saved.sessionId);

        // After 502 respawn onto transport T2, resolveServerSessionIdForMessage resolves logical S1 (not T2).
        const serverSessionAfter502 = await RequestContextService.run({userId: seat, agentIdentityNodeId: seatId, sessionId: 'transport-t2'}, () =>
            SessionService.resolveServerSessionIdForMessage({writerKey: wk})
        );
        expect(serverSessionAfter502).toBe(saved.sessionId);
        expect(serverSessionAfter502).not.toBe('transport-t2');

        // add_message answers with the logical sessionId when bound, and omits it when unbound.
        const stampedMsg = await RequestContextService.run({userId: seat, agentIdentityNodeId: seatId, sessionId: 'transport-t2'}, () =>
            MailboxService.addMessage({to: seatId, subject: 'stamped ping', body: 'body', wakeSuppressed: true, writerKey: wk}, {serverSessionId: serverSessionAfter502})
        );
        cleanupNodeIds.add(stampedMsg.messageId);
        expect(stampedMsg.sessionId).toBe(saved.sessionId);

        const unstampedMsg = await RequestContextService.run({userId: seat, agentIdentityNodeId: seatId, sessionId: 'transport-t2'}, () =>
            MailboxService.addMessage({to: seatId, subject: 'unstamped ping', body: 'body', wakeSuppressed: true}, {serverSessionId: null})
        );
        cleanupNodeIds.add(unstampedMsg.messageId);
        expect(unstampedMsg.sessionId).toBeUndefined();

        const handoverPropsStamped = sunsetProperties(db, {
            from           : seatId,
            to             : seatId,
            taggedConcepts : ['sunset-protocol-handover'],
            serverSessionId: serverSessionAfter502,
            originSessionId: 'stale-caller-id',
            now            : Date.now()
        });
        expect(handoverPropsStamped).toEqual({originSessionId: saved.sessionId});

        // Under Option C (no call-attached key -> serverSessionId: null), owner-validated originSessionId is preserved.
        const unstampedServerSession = await RequestContextService.run({userId: seat, agentIdentityNodeId: seatId, sessionId: 'transport-t2'}, () =>
            SessionService.resolveServerSessionIdForMessage({})
        );
        expect(unstampedServerSession).toBeNull();

        const handoverPropsOptionC = sunsetProperties(db, {
            from           : seatId,
            to             : seatId,
            taggedConcepts : ['sunset-protocol-handover'],
            serverSessionId: unstampedServerSession,
            originSessionId: saved.sessionId,
            now            : Date.now()
        });
        expect(handoverPropsOptionC).toEqual({originSessionId: saved.sessionId});

        // Under Option C, a foreign owner's sessionId is omitted rather than throwing the handover away.
        const foreignBinding = ensureSessionBinding(db, {
            ownerScope      : other,
            harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY,
            rawKey          : `v1:${'f'.repeat(32)}`
        });
        cleanupSessionIds.add(foreignBinding.sessionId);

        expect(sunsetProperties(db, {
            from           : seatId,
            to             : seatId,
            taggedConcepts : ['sunset-protocol-handover'],
            serverSessionId: null,
            originSessionId: foreignBinding.sessionId,
            now            : Date.now()
        })).toEqual({});

        // HealthService#finalizeHealthResponse shows logicalId beside transportId when bound, and logicalId: null without binding.
        const boundHealth = await RequestContextService.run({userId: seat, agentIdentityNodeId: seatId, sessionId: 'transport-t2'}, () =>
            HealthService.finalizeHealthResponse({status: 'healthy'}, {writerKey: wk})
        );
        expect(boundHealth.session).toEqual({
            currentId  : saved.sessionId,
            logicalId  : saved.sessionId,
            transportId: 'transport-t2'
        });

        const unboundHealth = await RequestContextService.run({userId: seat, agentIdentityNodeId: seatId, sessionId: 'transport-t2'}, () =>
            HealthService.finalizeHealthResponse({status: 'healthy'}, {})
        );
        expect(unboundHealth.session).toEqual({
            currentId  : 'transport-t2',
            logicalId  : null,
            transportId: 'transport-t2'
        });
    });

    test('AC-8 (Test 1): concurrent interleaved first saves on one bridge + two owners with the same Codex threadId stay strictly scoped', async () => {
        const owner1 = `owner-1-${crypto.randomUUID().slice(0, 8)}`;
        const owner2 = `owner-2-${crypto.randomUUID().slice(0, 8)}`;
        const bridge = `shared-bridge-${crypto.randomUUID()}`;
        const keyA   = `native-key-a-${crypto.randomUUID()}`;
        const keyB   = `native-key-b-${crypto.randomUUID()}`;

        // Interleave concurrent first saves for owner1 chat A, owner1 chat B, and owner2 carrying owner1's EXACT native key A.
        const [a1, b1, a2, o2a1, b2, o2a2] = await Promise.all([
            RequestContextService.run({userId: owner1, agentIdentityNodeId: `@${owner1}`, sessionId: bridge, callMeta: {threadId: keyA}}, () =>
                MemoryService.addMemory({prompt: 'o1 a1', decisionContext: 'd o1 a1', response: 'r o1 a1'})
            ),
            RequestContextService.run({userId: owner1, agentIdentityNodeId: `@${owner1}`, sessionId: bridge, callMeta: {threadId: keyB}}, () =>
                MemoryService.addMemory({prompt: 'o1 b1', decisionContext: 'd o1 b1', response: 'r o1 b1'})
            ),
            RequestContextService.run({userId: owner1, agentIdentityNodeId: `@${owner1}`, sessionId: bridge, callMeta: {threadId: keyA}}, () =>
                MemoryService.addMemory({prompt: 'o1 a2', decisionContext: 'd o1 a2', response: 'r o1 a2'})
            ),
            RequestContextService.run({userId: owner2, agentIdentityNodeId: `@${owner2}`, sessionId: bridge, callMeta: {threadId: keyA}}, () =>
                MemoryService.addMemory({prompt: 'o2 a1', decisionContext: 'd o2 a1', response: 'r o2 a1'})
            ),
            RequestContextService.run({userId: owner1, agentIdentityNodeId: `@${owner1}`, sessionId: bridge, callMeta: {threadId: keyB}}, () =>
                MemoryService.addMemory({prompt: 'o1 b2', decisionContext: 'd o1 b2', response: 'r o1 b2'})
            ),
            RequestContextService.run({userId: owner2, agentIdentityNodeId: `@${owner2}`, sessionId: bridge, callMeta: {threadId: keyA}}, () =>
                MemoryService.addMemory({prompt: 'o2 a2', decisionContext: 'd o2 a2', response: 'r o2 a2'})
            )
        ]);

        for (const r of [a1, a2, b1, b2, o2a1, o2a2]) {
            expect(r.error).toBeUndefined();
            expect(r.groupingStatus).toBe('bound');
            cleanupSessionIds.add(r.sessionId);
        }

        // One Memory Core id per scoped conversation.
        expect(a2.sessionId).toBe(a1.sessionId);
        expect(b2.sessionId).toBe(b1.sessionId);
        expect(o2a2.sessionId).toBe(o2a1.sessionId);

        // Distinct across chats A/B on the same bridge AND distinct across owners sharing the exact same native key.
        expect(new Set([a1.sessionId, b1.sessionId, o2a1.sessionId]).size).toBe(3);

        // Owner & visibility preserved on persisted rows in SQLite graph projection.
        const db = GraphService.db.storage.db;
        const bindingRows = db.prepare('SELECT owner_scope, session_id FROM SessionBindings WHERE session_id IN (?, ?, ?)').all(
            a1.sessionId, b1.sessionId, o2a1.sessionId
        );
        const ownerBySession = new Map(bindingRows.map(r => [r.session_id, r.owner_scope]));
        expect(ownerBySession.get(a1.sessionId)).toBe(owner1);
        expect(ownerBySession.get(b1.sessionId)).toBe(owner1);
        expect(ownerBySession.get(o2a1.sessionId)).toBe(owner2);
    });

    test('AC-4, AC-5 & AC-9 (Test 2): Stop + presence expiry + interim summary + disconnect keeps A resumable over transport 2; double verified retirement finalizes A latest writes once and leaves B open', async () => {
        const db     = GraphService.db.storage.db;
        const owner  = `seat-ac9-${crypto.randomUUID().slice(0, 8)}`;
        const idNode = `@${owner}`;
        const wkA    = `v1:${crypto.createHash('sha256').update(`ac9-a-${owner}`).digest('hex').slice(0, 32)}`;
        const wkB    = `v1:${crypto.createHash('sha256').update(`ac9-b-${owner}`).digest('hex').slice(0, 32)}`;
        const turnA1 = `turn-a1-${crypto.randomUUID()}`;
        const turnB1 = `turn-b1-${crypto.randomUUID()}`;
        const t0     = Date.parse('2026-11-22T10:00:00.000Z');

        GraphService.upsertNode({id: idNode, type: 'AgentIdentity', name: owner});
        cleanupNodeIds.add(idNode);
        cleanupNodeIds.add(`AGENT_TURN_PRESENCE:${idNode}:${turnA1}`);
        cleanupNodeIds.add(`AGENT_TURN_PRESENCE:${idNode}:${turnB1}`);

        // In-memory Chroma collection spy so summarizeSessions exercises real receipt staging + ack cleanly.
        const memStore = new Map();
        const sumStore = new Map();
        const origMemColl   = SessionService.memoryCollection;
        const origSumColl   = SessionService.sessionsCollection;
        const origGetMem    = StorageRouter.getMemoryCollection;
        const origModel     = SessionService.model;
        const origExternal  = SessionService.getExternallyActiveSessionIds;
        let   summaryCalls  = 0;

        const mockMemColl = {
            async get({where, offset = 0, limit = 2000} = {}) {
                const all = [...memStore.values()].filter(row => {
                    if (!where) return true;
                    if (where.sessionId) return row.metadata.sessionId === where.sessionId;
                    if (where.$and) {
                        return where.$and.every(cond => cond.sessionId ? row.metadata.sessionId === cond.sessionId : true);
                    }
                    return true;
                });
                const page = all.slice(offset, offset + limit);
                return {ids: page.map(r => r.id), documents: page.map(r => r.document), metadatas: page.map(r => r.metadata)};
            }
        };
        const mockSumColl = {
            async get({ids, offset = 0, limit = 2000} = {}) {
                const all = ids ? ids.map(id => sumStore.get(id)).filter(Boolean) : [...sumStore.values()];
                const page = all.slice(offset, offset + limit);
                return {ids: page.map(r => r.id), documents: page.map(r => r.document), metadatas: page.map(r => r.metadata), embeddings: page.map(() => [0.1])};
            },
            async upsert({ids, documents, metadatas}) {
                ids.forEach((id, idx) => sumStore.set(id, {id, document: documents[idx], metadata: metadatas[idx]}));
            }
        };

        SessionService.memoryCollection              = mockMemColl;
        SessionService.sessionsCollection            = mockSumColl;
        StorageRouter.getMemoryCollection            = async () => mockMemColl;
        SessionService.getExternallyActiveSessionIds = () => new Set();
        SessionService.model = {
            async generateContent() {
                summaryCalls++;
                return {
                    response: {
                        text: () => JSON.stringify({
                            summary     : `Summary pass ${summaryCalls}`,
                            title       : `Session summary ${summaryCalls}`,
                            category    : 'feature',
                            quality     : 90,
                            productivity: 90,
                            impact      : 80,
                            complexity  : 50,
                            technologies: ['neo.mjs']
                        })
                    }
                };
            }
        };

        const originalBoot = Server.prototype.boot;
        Server.prototype.boot = async () => {};
        const serverInstance = Neo.create(Server);
        await serverInstance.ready();
        Server.prototype.boot = originalBoot;

        try {
            // 1. Start active turns for A and B, and save A (turn 1) + B (turn 1).
            await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode}, () => {
                TurnPresenceService.recordTurnPresence({action: 'start', turnId: turnA1, source: 'claude-prompt', writerKey: wkA, now: t0});
                TurnPresenceService.recordTurnPresence({action: 'start', turnId: turnB1, source: 'claude-prompt', writerKey: wkB, now: t0});
            });

            const saveA1 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'tr-1'}, () =>
                MemoryService.addMemory({prompt: 'A turn 1', decisionContext: 'A decision 1', response: 'A response 1', writerKey: wkA, writerTurn: turnA1})
            );
            const saveB1 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'tr-1'}, () =>
                MemoryService.addMemory({prompt: 'B turn 1', decisionContext: 'B decision 1', response: 'B response 1', writerKey: wkB, writerTurn: turnB1})
            );

            cleanupSessionIds.add(saveA1.sessionId);
            cleanupSessionIds.add(saveB1.sessionId);
            expect(saveA1.sessionId).not.toBe(saveB1.sessionId);

            memStore.set(saveA1.id, {id: saveA1.id, document: 'A turn 1', metadata: {sessionId: saveA1.sessionId, timestamp: t0, userId: owner, agentIdentity: idNode}});
            memStore.set(saveB1.id, {id: saveB1.id, document: 'B turn 1', metadata: {sessionId: saveB1.sessionId, timestamp: t0, userId: owner, agentIdentity: idNode}});

            // While A still holds fresh turn presence (re-opened on next tool), summary work MUST wait for A.
            const turnA1Live = `turn-a1-live-${crypto.randomUUID()}`;
            cleanupNodeIds.add(`AGENT_TURN_PRESENCE:${idNode}:${turnA1Live}`);
            await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode}, () =>
                TurnPresenceService.recordTurnPresence({action: 'start', turnId: turnA1Live, source: 'claude-progress', writerKey: wkA, now: t0 + 1000})
            );
            expect(getFreshTurnPresenceSessionIds(db, {now: t0 + 2000}).has(saveA1.sessionId)).toBe(true);
            const whileLiveCandidates = await SessionService.findSessionsToSummarize({now: t0 + 2000});
            expect(whileLiveCandidates).not.toContain(saveA1.sessionId);

            // 2. Finish A's turn (Stop); an unsettled sunset receipt must NEVER finalize A.
            await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode}, () =>
                TurnPresenceService.recordTurnPresence({action: 'terminal', turnId: turnA1Live, terminalState: 'completed', source: 'claude-stop', writerKey: wkA, now: t0 + 3000})
            );
            const unsettledReceiptId = `MESSAGE:handover-open-${crypto.randomUUID()}`;
            cleanupNodeIds.add(unsettledReceiptId);
            GraphService.upsertNode({
                id        : unsettledReceiptId,
                type      : 'MESSAGE',
                properties: {
                    from           : idNode,
                    to             : idNode,
                    taggedConcepts : ['sunset-protocol-handover'],
                    writerKey      : wkA,
                    originSessionId: saveA1.sessionId,
                    sessionRotation: {state: 'requested', oldSessionId: saveA1.sessionId, requestedAt: new Date(t0 + 4000).toISOString()}
                }
            });
            const refusedOpen = retireSessionFromSettledSunsetReceipt(db, {identity: idNode, receiptId: unsettledReceiptId, now: t0 + 5000});
            expect(refusedOpen.finalized).toBe(false);
            expect(refusedOpen.reason).toBe('receipt-not-settled');

            // 3. Let presence expire + run interim summary on quiet (past churn cooldown).
            const quietNow = t0 + 30 * 60 * 1000;
            const quietCandidates = await SessionService.findSessionsToSummarize({now: quietNow});
            expect(quietCandidates).toContain(saveA1.sessionId);

            const interimRes = await SessionService.summarizeSessions({sessionId: saveA1.sessionId});
            expect(interimRes.processed).toBe(1);
            expect(summaryCalls).toBe(1);

            const rowAfterInterim = db.prepare('SELECT status, finalized_at FROM SummarizationJobs WHERE session_id = ?').get(saveA1.sessionId);
            expect(rowAfterInterim).toEqual({status: 'completed', finalized_at: null});

            // 4. Disconnect transport tr-1 (must clean up transport only, never finalize A).
            serverInstance.onSessionClosed('tr-1', {id: 'fake-mcp-server'});
            const rowAfterDisconnect = db.prepare('SELECT status, finalized_at FROM SummarizationJobs WHERE session_id = ?').get(saveA1.sessionId);
            expect(rowAfterDisconnect).toEqual({status: 'completed', finalized_at: null});

            // 5. A saves on its next turn over transport tr-2 while B stays open.
            const saveA2 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'tr-2'}, () =>
                MemoryService.addMemory({prompt: 'A turn 2 after interim', decisionContext: 'A decision 2', response: 'A response 2', writerKey: wkA})
            );
            expect(saveA2.sessionId).toBe(saveA1.sessionId);
            memStore.set(saveA2.id, {id: saveA2.id, document: 'A turn 2 after interim', metadata: {sessionId: saveA2.sessionId, timestamp: quietNow + 5000, userId: owner, agentIdentity: idNode}});

            // Both of A's writes carry one resumable id (NOT SESSION_FINALIZED!).
            const resumeA = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode}, () =>
                SessionService.validateSessionForResume({sessionId: saveA1.sessionId})
            );
            expect(resumeA.success).toBe(true);
            expect(resumeA.status).toBe('resumable');
            expect(resumeA.memoryCount).toBe(2);

            // 6. Deliver a verified settled sunset retirement for A TWICE -> finalizes A's latest 2 writes ONCE, leaves B open.
            const receiptId = `MESSAGE:handover-${crypto.randomUUID()}`;
            cleanupNodeIds.add(receiptId);
            GraphService.upsertNode({
                id        : receiptId,
                type      : 'MESSAGE',
                properties: {
                    from           : idNode,
                    to             : idNode,
                    taggedConcepts : ['sunset-protocol-handover'],
                    writerKey      : wkA,
                    originSessionId: saveA1.sessionId,
                    sessionRotation: {state: 'completed', oldSessionId: saveA1.sessionId, completedAt: new Date(quietNow + 10_000).toISOString()}
                }
            });

            const retire1 = retireSessionFromSettledSunsetReceipt(db, {identity: idNode, receiptId, now: quietNow + 10_000});
            expect(retire1.finalized).toBe(true);
            expect(retire1.alreadyFinalized).toBe(false);
            expect(retire1.sessionId).toBe(saveA1.sessionId);
            expect(retire1.queuedForFinalSummary).toBe(true);

            // Drain pending final summary -> captures A's latest 2 writes!
            const finalDrain1 = await SessionService.summarizePendingSessions({now: quietNow + 11_000});
            expect(finalDrain1.processed).toBe(1);
            expect(summaryCalls).toBe(2);
            expect(sumStore.get(`summary_${saveA1.sessionId}`).metadata.memoryCount).toBe(2);

            // Deliver the exact same verified retirement a SECOND time -> strict idempotent no-op!
            const retire2 = retireSessionFromSettledSunsetReceipt(db, {identity: idNode, receiptId, now: quietNow + 20_000});
            expect(retire2.finalized).toBe(true);
            expect(retire2.alreadyFinalized).toBe(true);
            expect(retire2.finalizedAt).toBe(retire1.finalizedAt);
            expect(retire2.queuedForFinalSummary).toBe(false);

            // Second pending drain runs zero additional summaries for A.
            const finalDrain2 = await SessionService.summarizePendingSessions({now: quietNow + 21_000});
            expect(finalDrain2.processed).toBe(0);
            expect(summaryCalls).toBe(2);

            // A now refuses resume with SESSION_FINALIZED; B remains open and resumable!
            const resumeAAfterRetire = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode}, () =>
                SessionService.validateSessionForResume({sessionId: saveA1.sessionId})
            );
            expect(resumeAAfterRetire.code).toBe('SESSION_FINALIZED');
            expect(resumeAAfterRetire.finalizedAt).toBe(new Date(retire1.finalizedAt).toISOString());

            const resumeB = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode}, () =>
                SessionService.validateSessionForResume({sessionId: saveB1.sessionId})
            );
            expect(resumeB.success).toBe(true);
            expect(resumeB.status).toBe('resumable');
            expect(resumeB.memoryCount).toBe(1);
        } finally {
            SessionService.memoryCollection              = origMemColl;
            SessionService.sessionsCollection            = origSumColl;
            StorageRouter.getMemoryCollection            = origGetMem;
            SessionService.model                         = origModel;
            SessionService.getExternallyActiveSessionIds = origExternal;
            serverInstance.destroy();
        }
    });

    test('AC-10 (Test 3, fixture): stale A + sole fresh B on the same owner and bridge — unstamped save in either history never joins A or B', async () => {
        const owner  = `seat-ac10-${crypto.randomUUID().slice(0, 8)}`;
        const idNode = `@${owner}`;
        const bridge = `shared-bridge-ac10-${crypto.randomUUID()}`;
        const wkA    = `v1:${crypto.createHash('sha256').update(`ac10-a-${owner}`).digest('hex').slice(0, 32)}`;
        const wkB    = `v1:${crypto.createHash('sha256').update(`ac10-b-${owner}`).digest('hex').slice(0, 32)}`;
        const turnA  = `turn-a-long-${crypto.randomUUID()}`;
        const turnB  = `turn-b-fresh-${crypto.randomUUID()}`;
        const nowMs  = Date.now();

        GraphService.upsertNode({id: idNode, type: 'AgentIdentity', name: owner});
        cleanupNodeIds.add(idNode);
        cleanupNodeIds.add(`AGENT_TURN_PRESENCE:${idNode}:${turnA}`);
        cleanupNodeIds.add(`AGENT_TURN_PRESENCE:${idNode}:${turnB}`);

        // Establish logical sessions S_A and S_B on the same owner and shared bridge.
        const boundA = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: bridge}, () =>
            MemoryService.addMemory({prompt: 'A seed', decisionContext: 'A seed d', response: 'A seed r', writerKey: wkA})
        );
        const boundB = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: bridge}, () =>
            MemoryService.addMemory({prompt: 'B seed', decisionContext: 'B seed d', response: 'B seed r', writerKey: wkB})
        );
        cleanupSessionIds.add(boundA.sessionId);
        cleanupSessionIds.add(boundB.sessionId);
        expect(boundA.sessionId).not.toBe(boundB.sessionId);

        // Chat A's long tool call lets its presence go stale (freshUntil in the past, still within ttl),
        // while Chat B holds the SOLE fresh turn-presence interval on the same owner and bridge.
        const staleAgoMs = aiConfigTemplate.turnPresence.freshMs + 60_000;
        await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode}, () => {
            TurnPresenceService.recordTurnPresence({action: 'start', turnId: turnA, source: 'long-call', writerKey: wkA, now: nowMs - staleAgoMs});
            TurnPresenceService.recordTurnPresence({action: 'start', turnId: turnB, source: 'active-turn', writerKey: wkB, now: nowMs});
        });

        // Verify the server-observable precondition: B is indeed the sole fresh interval.
        const freshIds = getFreshTurnPresenceSessionIds(GraphService.db.storage.db, {now: nowMs + 1000});
        expect(freshIds.has(boundB.sessionId)).toBe(true);
        expect(freshIds.has(boundA.sessionId)).toBe(false);

        // History 1: unstamped save arrives from A while B is the sole fresh interval.
        const unstampedFromA = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: bridge}, () =>
            MemoryService.addMemory({prompt: 'unstamped from A after long tool call', decisionContext: 'A d', response: 'A r'})
        );

        // History 2: under the identical server-observable state, an unstamped save arrives from B.
        const unstampedFromB = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: bridge}, () =>
            MemoryService.addMemory({prompt: 'unstamped from B while sole fresh', decisionContext: 'B d', response: 'B r'})
        );

        for (const unstamped of [unstampedFromA, unstampedFromB]) {
            expect(unstamped.error).toBeUndefined();
            expect(unstamped.groupingStatus).toBe('unresolved');
            expect(unstamped.sessionId).not.toBe(boundA.sessionId);
            expect(unstamped.sessionId).not.toBe(boundB.sessionId);
            expect(unstamped.sessionId).not.toBe(bridge);
        }

        // Neither history acquires the other's write.
        expect(unstampedFromA.sessionId).not.toBe(unstampedFromB.sessionId);
    });

    test('AC-5 (S3) integration: runSessionRotation settlement stamps SummarizationJobs.finalized_at once via SessionBindings and leaves sibling open', async () => {
        const db = new Database(':memory:');
        try {
            db.exec(`
                CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
                CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
                CREATE TABLE SummarizationJobs (
                    session_id TEXT PRIMARY KEY,
                    status TEXT NOT NULL CHECK(status IN ('pending', 'in_progress', 'completed', 'failed')),
                    lease_token TEXT,
                    expires_at INTEGER,
                    retry_count INTEGER DEFAULT 0,
                    result_envelope BLOB,
                    result_encoding TEXT,
                    result_staged_at INTEGER,
                    result_acknowledged_at INTEGER,
                    result_last_replayed_at INTEGER,
                    finalized_at INTEGER
                );
                CREATE TABLE SessionBindings (
                    owner_scope TEXT NOT NULL,
                    harness_namespace TEXT NOT NULL,
                    key_digest TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (owner_scope, harness_namespace, key_digest)
                );
            `);

            const seat    = '@neo-rot-1885';
            const now     = Date.parse('2026-11-22T12:00:00.000Z');
            const wkOld   = `v1:${'a'.repeat(32)}`;
            const wkOther = `v1:${'b'.repeat(32)}`;

            const oldBinding = ensureSessionBinding(db, {ownerScope: 'neo-rot-1885', harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY, rawKey: wkOld, now});
            const sibBinding = ensureSessionBinding(db, {ownerScope: 'neo-rot-1885', harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY, rawKey: wkOther, now});

            db.prepare("INSERT INTO SummarizationJobs (session_id, status, retry_count) VALUES (?, 'completed', 0)").run(oldBinding.sessionId);
            db.prepare("INSERT INTO SummarizationJobs (session_id, status, retry_count) VALUES (?, 'completed', 0)").run(sibBinding.sessionId);

            const putNode = (id, label, properties) =>
                db.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)').run(id, null, JSON.stringify({id, label, type: label, properties}));

            putNode('WAKE_SUB:rot', 'WAKE_SUBSCRIPTION', {
                agentIdentity: seat, trigger: 'SESSION_ROTATE', status: 'active', harnessTarget: 'a2a-webhook',
                harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', url: 'http://127.0.0.1:9/wake', signingKey: 'k'.repeat(64)}
            });
            putNode('MESSAGE:handover-1', 'MESSAGE', {
                from: seat, to: seat, subject: '[sunset] focus items: 1, 1 placed',
                sentAt: new Date(now - 5 * 60_000).toISOString(),
                taggedConcepts: ['sunset-protocol-handover'],
                writerKey: wkOld,
                originSessionId: oldBinding.sessionId,
                sessionRotation: {state: 'requested', eventId: 'session-rotate:MESSAGE:handover-1', oldSessionId: oldBinding.sessionId, requestedAt: new Date(now - 4 * 60_000).toISOString()}
            });
            putNode('MESSAGE:successor-1', 'MESSAGE', {
                from: seat, to: seat, subject: 'successor ready',
                sentAt: new Date(now - 60_000).toISOString(),
                inReplyTo: 'MESSAGE:handover-1',
                taggedConcepts: ['sunset-successor'],
                originSessionId: 'successor-session-new'
            });

            const outcome = await runSessionRotation({
                db, now, windowMs: 3 * 60 * 60_000, minIntervalMs: 30 * 60_000,
                deliveredWithoutSuccessorMs: 10 * 60_000, deliver: async () => 'delivered', writeLog: () => {}
            });
            expect(outcome.completed).toBe(1);

            const oldRow = db.prepare('SELECT status, finalized_at FROM SummarizationJobs WHERE session_id = ?').get(oldBinding.sessionId);
            const sibRow = db.prepare('SELECT status, finalized_at FROM SummarizationJobs WHERE session_id = ?').get(sibBinding.sessionId);
            expect(oldRow.finalized_at).toBe(now);
            expect(oldRow.status).toBe('pending');
            expect(sibRow).toEqual({status: 'completed', finalized_at: null});

            // Re-delivering the same settled receipt is an idempotent no-op.
            const dup = retireSessionFromSettledSunsetReceipt(db, {identity: seat, receiptId: 'MESSAGE:handover-1', now: now + 60_000});
            expect(dup.alreadyFinalized).toBe(true);
            expect(dup.finalizedAt).toBe(now);

            // Pure helper sanity: finalizeLogicalSession stays idempotent too.
            const dup2 = finalizeLogicalSession(db, oldBinding.sessionId, {now: now + 120_000});
            expect(dup2.alreadyFinalized).toBe(true);
            expect(dup2.finalizedAt).toBe(now);

            // Pure helper sanity: resolveSessionForMemoryWrite handles unresolved cleanly without DB side effects.
            const unresolved = resolveSessionForMemoryWrite(db, {context: {userId: 'neo-rot-1885', sessionId: 'shared-bridge'}});
            expect(unresolved.groupingStatus).toBe('unresolved');
            expect(unresolved.sessionId).not.toBe('shared-bridge');
        } finally {
            db.close();
        }
    });

    test('RA-4 three-client fixture (wire seam): Claude writerKey, Codex _meta.threadId, and unstamped Option-C client resolve cleanly across transports', async () => {
        // Reproduces wire payloads for the three client fixtures (live installed-seat verification is Post-Merge Validation / AC-11).
        const owner  = `seat-fixture-${crypto.randomUUID().slice(0, 8)}`;
        const idNode = `@${owner}`;
        const rawKey = `codex-meta-thread-${crypto.randomUUID()}`;
        const wk     = `v1:${crypto.createHash('sha256').update(`fixture-claude-${owner}`).digest('hex').slice(0, 32)}`;

        GraphService.upsertNode({id: idNode, type: 'AgentIdentity', name: owner, properties: {accountType: 'agent'}});
        cleanupNodeIds.add(idNode);

        const originalBoot = Server.prototype.boot;
        Server.prototype.boot = async () => {};
        const serverInstance = Neo.create(Server);
        await serverInstance.ready();
        Server.prototype.boot = originalBoot;

        try {
            // Fixture 1 (Codex client): sends params._meta.threadId (codex-rs/core/src/mcp_tool_call.rs:522-527).
            const save1 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'http-t1'}, () =>
                serverInstance.wrapDispatch(
                    () => MemoryService.addMemory({prompt: 'meta p1', decisionContext: 'meta d1', response: 'meta r1'}),
                    {request: {params: {_meta: {threadId: rawKey}}}}
                )
            );
            const save2 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'http-t2'}, () =>
                serverInstance.wrapDispatch(
                    () => MemoryService.addMemory({prompt: 'meta p2', decisionContext: 'meta d2', response: 'meta r2'}),
                    {request: {params: {_meta: {threadId: rawKey}}}}
                )
            );
            const health = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'http-t2'}, () =>
                serverInstance.wrapDispatch(
                    () => HealthService.finalizeHealthResponse({status: 'healthy'}, {}),
                    {request: {params: {_meta: {threadId: rawKey}}}}
                )
            );

            cleanupSessionIds.add(save1.sessionId);
            expect(save1.groupingStatus).toBe('bound');
            expect(save2.sessionId).toBe(save1.sessionId);
            expect(save1.sessionId).not.toBe(rawKey);
            expect(health.session).toEqual({
                currentId  : save1.sessionId,
                logicalId  : save1.sessionId,
                transportId: 'http-t2'
            });

            // Fixture 2 (Claude hook client): stamps writerKey on add_message and add_memory only.
            const facade = createToolFacade({resolveTransport: () => 'streamable-http'});
            const claudeMsg = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'http-t1'}, () =>
                facade.callTool('add_message', {to: idNode, subject: 'claude hook ping', body: 'hi', wakeSuppressed: true, writerKey: wk})
            );
            cleanupNodeIds.add(claudeMsg.messageId);
            expect(claudeMsg.sessionId).toBeTruthy();
            cleanupSessionIds.add(claudeMsg.sessionId);

            const claudeSave = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'http-t2'}, () =>
                MemoryService.addMemory({prompt: 'claude p', decisionContext: 'claude d', response: 'claude r', writerKey: wk})
            );
            expect(claudeSave.sessionId).toBe(claudeMsg.sessionId);
            expect(claudeSave.sessionId).not.toBe(save1.sessionId);

            // Fixture 3 (Unstamped Option-C client): isolated unresolved save + groupingHint -> Turn 2 passes returned sessionId.
            const optC1 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'http-t1'}, () =>
                MemoryService.addMemory({prompt: 'optc 1', decisionContext: 'optc d1', response: 'optc r1'})
            );
            expect(optC1.groupingStatus).toBe('unresolved');
            expect(optC1.groupingHint).toContain(optC1.sessionId);

            const optC2 = await RequestContextService.run({userId: owner, agentIdentityNodeId: idNode, sessionId: 'http-t2'}, () =>
                MemoryService.addMemory({prompt: 'optc 2', decisionContext: 'optc d2', response: 'optc r2', sessionId: optC1.sessionId})
            );
            expect(optC2.groupingStatus).toBe('explicit');
            expect(optC2.sessionId).toBe(optC1.sessionId);
        } finally {
            serverInstance.destroy();
        }
    });

    test('RA-1 & RA-3 real turn order: add_message binds and echoes logicalId first; conflicting add_memory and handover still persist under caller own session', async () => {
        const db      = GraphService.db.storage.db;
        const ownerA  = `seat-r2-a-${crypto.randomUUID().slice(0, 8)}`;
        const ownerB  = `seat-r2-b-${crypto.randomUUID().slice(0, 8)}`;
        const idA     = `@${ownerA}`;
        const idB     = `@${ownerB}`;
        const wkA1    = `v1:${crypto.createHash('sha256').update(`r2-a1-${ownerA}`).digest('hex').slice(0, 32)}`;
        const wkA2    = `v1:${crypto.createHash('sha256').update(`r2-a2-${ownerA}`).digest('hex').slice(0, 32)}`;
        const wkB1    = `v1:${crypto.createHash('sha256').update(`r2-b1-${ownerB}`).digest('hex').slice(0, 32)}`;

        GraphService.upsertNode({id: idA, type: 'AgentIdentity', name: ownerA, properties: {accountType: 'agent'}});
        GraphService.upsertNode({id: idB, type: 'AgentIdentity', name: ownerB, properties: {accountType: 'agent'}});
        cleanupNodeIds.add(idA);
        cleanupNodeIds.add(idB);

        const facade = createToolFacade({resolveTransport: () => 'streamable-http'});

        // 1. Real turn order: add_message arrives FIRST (stamped with Claude writerKey), binding logicalId and echoing it back.
        const firstMsg = await RequestContextService.run({userId: ownerA, agentIdentityNodeId: idA, sessionId: 'http-tr-1'}, () =>
            facade.callTool('add_message', {
                to            : idA,
                subject       : 'turn-start self note',
                body          : 'starting work in this session',
                wakeSuppressed: true,
                writerKey     : wkA1
            })
        );
        cleanupNodeIds.add(firstMsg.messageId);
        expect(firstMsg.status).toBe('sent');
        expect(firstMsg.sessionId).toBeTruthy();
        expect(firstMsg.sessionId).not.toBe('http-tr-1');
        const logicalIdA1 = firstMsg.sessionId;
        cleanupSessionIds.add(logicalIdA1);

        // 2. End of turn: add_memory arrives with the same writerKey AND the seat's own chosen sessionId != logicalIdA1.
        // No save is refused for its grouping: memory persists in logicalIdA1 and response names both ids + SESSION_BINDING_CONFLICT.
        const seatChosenId = `seat-chosen-${crypto.randomUUID()}`;
        const turnSave     = await RequestContextService.run({userId: ownerA, agentIdentityNodeId: idA, sessionId: 'http-tr-1'}, () =>
            MemoryService.addMemory({
                prompt         : 'real turn prompt',
                decisionContext: 'real turn decision',
                response       : 'real turn response',
                writerKey      : wkA1,
                sessionId      : seatChosenId
            })
        );
        expect(turnSave.error).toBeUndefined();
        expect(turnSave.id).toBeTruthy();
        cleanupNodeIds.add(turnSave.id);
        expect(turnSave.sessionId).toBe(logicalIdA1);
        expect(turnSave.groupingStatus).toBe('bound');
        expect(turnSave.sessionBindingConflict).toMatchObject({
            code              : SESSION_CONFLICT_CODE,
            requestedSessionId: seatChosenId,
            savedSessionId    : logicalIdA1
        });
        expect(turnSave.sessionBindingConflict.message).toContain(seatChosenId);
        expect(turnSave.sessionBindingConflict.message).toContain(logicalIdA1);

        // Verify the memory actually persisted in SQLite graph under logicalIdA1.
        await expect.poll(() => {
            const row = db.prepare('SELECT data FROM Nodes WHERE id = ?').get(turnSave.id);
            return row ? JSON.parse(row.data)?.properties?.sessionId : null;
        }, {timeout: 5000}).toBe(logicalIdA1);

        // 3. Another conversation of the same owner (wkA2) passes logicalIdA1 -> persisted under wkA2's OWN bound session.
        const otherChatSave = await RequestContextService.run({userId: ownerA, agentIdentityNodeId: idA, sessionId: 'http-tr-2'}, () =>
            MemoryService.addMemory({
                prompt         : 'other chat prompt',
                decisionContext: 'other chat decision',
                response       : 'other chat response',
                writerKey      : wkA2,
                sessionId      : logicalIdA1
            })
        );
        expect(otherChatSave.error).toBeUndefined();
        expect(otherChatSave.id).toBeTruthy();
        cleanupNodeIds.add(otherChatSave.id);
        cleanupSessionIds.add(otherChatSave.sessionId);
        expect(otherChatSave.sessionId).not.toBe(logicalIdA1);
        expect(otherChatSave.groupingStatus).toBe('bound');
        expect(otherChatSave.sessionBindingConflict).toMatchObject({
            code              : SESSION_CONFLICT_CODE,
            requestedSessionId: logicalIdA1,
            savedSessionId    : otherChatSave.sessionId
        });

        await expect.poll(() => {
            const row = db.prepare('SELECT data FROM Nodes WHERE id = ?').get(otherChatSave.id);
            return row ? JSON.parse(row.data)?.properties?.sessionId : null;
        }, {timeout: 5000}).toBe(otherChatSave.sessionId);

        // 4. Another owner (ownerB, with wkB1) passes ownerA's logicalIdA1 -> persisted under ownerB's OWN bound session.
        const foreignBoundSave = await RequestContextService.run({userId: ownerB, agentIdentityNodeId: idB, sessionId: 'http-tr-3'}, () =>
            MemoryService.addMemory({
                prompt         : 'foreign bound prompt',
                decisionContext: 'foreign bound decision',
                response       : 'foreign bound response',
                writerKey      : wkB1,
                sessionId      : logicalIdA1
            })
        );
        expect(foreignBoundSave.error).toBeUndefined();
        expect(foreignBoundSave.id).toBeTruthy();
        cleanupNodeIds.add(foreignBoundSave.id);
        cleanupSessionIds.add(foreignBoundSave.sessionId);
        expect(foreignBoundSave.sessionId).not.toBe(logicalIdA1);
        expect(foreignBoundSave.groupingStatus).toBe('bound');
        expect(foreignBoundSave.sessionBindingConflict).toMatchObject({
            code              : SESSION_CONFLICT_CODE,
            requestedSessionId: logicalIdA1,
            savedSessionId    : foreignBoundSave.sessionId
        });

        await expect.poll(() => {
            const row = db.prepare('SELECT data FROM Nodes WHERE id = ?').get(foreignBoundSave.id);
            const props = row ? JSON.parse(row.data)?.properties : null;
            return props ? {sessionId: props.sessionId, userId: props.userId} : null;
        }, {timeout: 5000}).toEqual({sessionId: foreignBoundSave.sessionId, userId: ownerB});

        // 5. Another owner (ownerB, unstamped) passes ownerA's logicalIdA1 -> still NOT refused; kept under isolated session with next-step hint + SESSION_BINDING_CONFLICT.
        const foreignUnboundSave = await RequestContextService.run({userId: ownerB, agentIdentityNodeId: idB, sessionId: 'http-tr-3'}, () =>
            MemoryService.addMemory({
                prompt         : 'foreign unbound prompt',
                decisionContext: 'foreign unbound decision',
                response       : 'foreign unbound response',
                sessionId      : logicalIdA1
            })
        );
        expect(foreignUnboundSave.error).toBeUndefined();
        expect(foreignUnboundSave.id).toBeTruthy();
        cleanupNodeIds.add(foreignUnboundSave.id);
        expect(foreignUnboundSave.sessionId).not.toBe(logicalIdA1);
        expect(foreignUnboundSave.groupingStatus).toBe('unresolved');
        expect(foreignUnboundSave.groupingHint).toContain(foreignUnboundSave.sessionId);
        expect(foreignUnboundSave.sessionBindingConflict).toMatchObject({
            code              : SESSION_CONFLICT_CODE,
            requestedSessionId: logicalIdA1,
            savedSessionId    : foreignUnboundSave.sessionId
        });

        // 6. Sunset handover with a wrong/foreign originSessionId is NOT thrown away: sent cleanly without originSessionId!
        const handoverResult = await RequestContextService.run({userId: ownerB, agentIdentityNodeId: idB, sessionId: 'http-tr-3'}, () =>
            MailboxService.addMessage({
                to             : idB,
                subject        : '[sunset] focus items: 1, 1 placed',
                body           : 'handover body that must not be dropped',
                taggedConcepts : ['sunset-protocol-handover'],
                originSessionId: logicalIdA1,
                wakeSuppressed : true
            }, {serverSessionId: null})
        );
        expect(handoverResult.status).toBe('sent');
        expect(handoverResult.messageId).toBeTruthy();
        cleanupNodeIds.add(handoverResult.messageId);

        const handoverRow = db.prepare('SELECT data FROM Nodes WHERE id = ?').get(handoverResult.messageId);
        expect(handoverRow).toBeTruthy();
        const handoverProps = JSON.parse(handoverRow.data)?.properties || {};
        expect(handoverProps.originSessionId).toBeUndefined();
        expect(handoverProps.bodyText).toBe('handover body that must not be dropped');
        const originatesEdges = db.prepare("SELECT * FROM Edges WHERE source = ? AND type = 'ORIGINATES_IN'").all(handoverResult.messageId);
        expect(originatesEdges).toEqual([]);
    });
});
