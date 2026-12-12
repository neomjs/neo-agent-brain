import {setup} from '../../../../setup.mjs';

const appName = 'MailboxServiceTest';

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

import {test, expect}           from '@playwright/test';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import Database                 from 'better-sqlite3';
import * as yaml                from 'js-yaml';
import fs                       from 'fs-extra';
import fsPromises               from 'fs/promises';
import os                       from 'os';
import path                     from 'path';
import Neo                      from 'neo.mjs/src/Neo.mjs';
import * as core                from 'neo.mjs/src/core/_export.mjs';
import                            'neo.mjs/src/manager/Instance.mjs';
import RequestContextService                       from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import BaseServer                                  from '../../../../../../ai/mcp/server/BaseServer.mjs';
import {buildOutputZodSchema, toOpenApiJsonSchema} from '../../../../../../ai/mcp/validation/openApiValidator.mjs';
// Static import is safe: a pure classifier with no imports of its own, so it pulls in no Neo graph.
import {collisionPreventionTag} from '../../../../../../ai/services/shared/a2aCollisionTags.mjs';
// Pure as well: identity normalization only.
import {admissionWhere}         from '../../../../../../ai/services/memory-core/helpers/messageAdmission.mjs';
// Pure as well: SQL over the connection it is handed.
import {
    SUBJECT_BINDING_ACTIVATION_TABLE,
    activateSubjectBinding
} from '../../../../../../ai/services/memory-core/helpers/subjectBinding.mjs';
// Pure as well: storage constants only.
import {SQLITE_IN_CLAUSE_BATCH_SIZE} from '../../../../../../ai/graph/storage/constants.mjs';
import {compileFoundingFamilySeed}   from '../../../../../../ai/graph/identityFoundingSeed.mjs';
import {familyMembershipKey}         from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';

function buildAdmittedFamilySource(entries = []) {
    const target      = {planeId: 'mailbox-service-fixture', dataRoot: '/fixture/mailbox-service'};
    const withSubject = entries.map((entry, index) => ({
        ...entry,
        subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: String(entry.providerUserId ?? (5000 + index))}
    }));
    const founding = compileFoundingFamilySeed({
        identities: withSubject.map(entry => ({id: entry.id, type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: entry.family}})),
        subjects  : withSubject.map(entry => ({identityKey: entry.id, subject: entry.subject}))
    });
    const revision = 1 + withSubject.length;
    const subjects = withSubject.map((entry, index) => {
        const binding   = {subject: {...entry.subject, providerUsername: entry.id.replace(/^@/, '')}, seatId: `seat-${entry.subject.providerUserId}`, incarnation: `inc-${entry.subject.providerUserId}`};
        const bindingId = familyMembershipKey({planeId: target.planeId, ...binding});
        return {
            subject           : entry.subject,
            membershipRevision: 1,
            admissionRevision : 1,
            bindings          : [{bindingId, binding, currentSeatId: binding.seatId}],
            source            : {
                baselineSince: 10,
                revision,
                memberships  : [{bindingId, since: 10, until: null}],
                declarations : [{admissionId: `admission-${entry.subject.providerUserId}`, bindingId, operatorPrincipal: 'operator', since: 10, revision: 2 + index, family: entry.family, model: null}],
                corrections  : []
            }
        };
    });
    return {
        state          : 'available',
        subjectBindings: withSubject.map(entry => ({identityId: entry.id, subject: entry.subject, formerBaseUrls: []})),
        snapshot       : {
            version           : 1,
            target,
            revision,
            baselineSince     : 10,
            founding,
            foundingRevision  : 1,
            foundingProvenance: {sourceRevision: 'reviewed-fixture', installedAt: 1, issuer: 'fixture-fleet', lineageHead: 'identity-family-lineage-head-' + 'a'.repeat(64)},
            counts            : {subjects: subjects.length, admittedSubjects: subjects.length, memberships: subjects.length, declarations: subjects.length, corrections: 0},
            subjects
        }
    };
}

test.describe.configure({ mode: 'serial' });

test.describe('Neo.ai.services.memory-core.MailboxService', () => {
    let MailboxService, GraphService, PermissionService, LifecycleService, SwarmHeartbeatService, buildMailboxDelta, callMemoryCoreTool, originalAutoSave, mailboxAiConfig, originalMailboxPolicy, readWalMessages, readPendingMessageWalRecords;
    let readBackgroundDeliveryState, readPendingMessageWalEmbedRecords, StorageRouter;
    let messageWalDir, getWakeDeliverySeries, readMessageWalSegmentLoadObservations;

    test.beforeAll(async () => {

        mailboxAiConfig = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;

        // Load dynamically due to SQLite DB mount timing
        GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        MailboxService = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
        getWakeDeliverySeries = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).getWakeDeliverySeries;
        readBackgroundDeliveryState = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).readBackgroundDeliveryState;
        readMessageWalSegmentLoadObservations = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).readMessageWalSegmentLoadObservations;
        PermissionService = (await import('../../../../../../ai/services/memory-core/PermissionService.mjs')).default;
        LifecycleService = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        SwarmHeartbeatService = (await import('../../../../../../ai/daemons/orchestrator/services/SwarmHeartbeatService.mjs')).default;
        buildMailboxDelta = (await import('../../../../../../ai/services/memory-core/MemoryService.mjs')).buildMailboxDelta;
        callMemoryCoreTool = (await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs')).callTool;
        const messageWalStore = await import('../../../../../../ai/services/memory-core/helpers/messageWalStore.mjs');
        readWalMessages                   = messageWalStore.readWalMessages;
        readPendingMessageWalRecords      = messageWalStore.readPendingMessageWalRecords;
        readPendingMessageWalEmbedRecords = messageWalStore.readPendingMessageWalEmbedRecords;
        messageWalDir                     = mailboxAiConfig.messageWal.dir;
        StorageRouter                     = (await import('../../../../../../ai/services/memory-core/managers/StorageRouter.mjs')).default;

        // Pin this suite to strict-isolation mode. These tests predate the
        // config-gated default and assert `'blocked'`-mode behavior (Unauthorized
        // throws on ungranted DMs, reachable-counterparty trust-lift semantics).
        // Explicit pin preserves their invariants regardless of the library default
        // shipped in the canonical template. Symmetric restore in afterAll per symmetric-cleanup
        // discipline — Playwright `fullyParallel` interleaves across files even when
        // describe mode is `serial`, so cross-file mutation of the singleton Config
        // needs both-ends guards.
        mailboxAiConfig.data.mailbox ??= {};
        originalMailboxPolicy = mailboxAiConfig.data.mailbox.defaultReplyPolicy;
        mailboxAiConfig.data.mailbox.defaultReplyPolicy = 'blocked';

        if (!LifecycleService._initPromise) {
            await LifecycleService.initAsync();
        } else {
            await LifecycleService.ready();
        }
        originalAutoSave = GraphService.db.autoSave;
        GraphService.db.autoSave = true;
    });

    test.afterAll(async () => {
        const { cleanupChromaManager } = await import('./util.mjs');
        await cleanupChromaManager();
        GraphService.db.autoSave = originalAutoSave;
        // Symmetric restore of the mailbox policy to whatever the library default
        // was before this suite ran.
        if (mailboxAiConfig?.data?.mailbox) {
            mailboxAiConfig.data.mailbox.defaultReplyPolicy = originalMailboxPolicy;
        }
        fs.removeSync(messageWalDir);
    });

    test.beforeEach(async () => {
        // Ensure a clean slate per test
        MailboxService.familySourceReader = null;
        MailboxService.clearRelatedPullRequestStateCache();
        if (GraphService.db) {
            GraphService.db.nodes.clear();
            GraphService.db.edges.clear();
            GraphService.db.vicinityLoadedNodes.clear();

            if (GraphService.db.storage?.db) {
                await GraphService.db.storage.clear();
                GraphService.db.storage.db.exec('DELETE FROM GraphLog');
            }
        }
        fs.removeSync(messageWalDir);

        // Seed agents
        GraphService.upsertNode({ id: '@alice', type: 'AgentIdentity', name: 'Alice', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: '@bob', type: 'AgentIdentity', name: 'Bob', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: 'AGENT:*', type: 'BroadcastSentinel', name: 'Broadcast', properties: {} });
    });

    test.afterEach(() => {
        MailboxService.familySourceReader = null;
    });

    function persistMessageNode(messageId) {
        GraphService.db.storage.db.prepare(`
            UPDATE Nodes SET data = ? WHERE id = ?
        `).run(JSON.stringify(GraphService.db.nodes.get(messageId)), messageId);
    }

    function retargetMessageEdge(messageId, type, target) {
        const edge = GraphService.db.edges.items.find(candidate =>
            candidate.source === messageId && candidate.type === type
        );

        expect(edge).toBeDefined();

        GraphService.upsertNode({id: target, type: 'AgentIdentity', name: `Legacy ${target}`, properties: {}});
        GraphService.db.edges.remove([edge]);
        GraphService.linkNodes(messageId, target, type, edge.weight ?? 1, edge.properties || {});
    }

    function clearGraphCacheWithoutStorageMutation() {
        // Suspend autoSave around the store clears or they are NOT storage-neutral: store
        // remove-mutations echo through onNodesMutate/onEdgesMutate into storage.removeNodes/
        // removeEdges — the raw version of this helper silently DELETED every cached row from
        // SQLite, invalidating any test premise that storage survives a cache reset.
        // Production cache-management paths (syncCache, LRU eviction) suspend the same way.
        const wasAutoSave = GraphService.db.autoSave;
        GraphService.db.autoSave = false;
        GraphService.db.nodes.clear();
        GraphService.db.edges.clear();
        GraphService.db.autoSave = wasAutoSave;
        GraphService.db.vicinityLoadedNodes.clear();
        GraphService.db.lastAccessMap.clear();
    }

    /**
     * @summary Resolves one broadcast delivery receipt from the live graph fixture.
     * @param {String} messageId Message node id.
     * @param {String} recipient Recipient AgentIdentity id.
     * @returns {Object|undefined}
     */
    function getBroadcastDeliveryEdgeForTest(messageId, recipient) {
        return GraphService.db.edges.items.find(edge =>
            edge.source === messageId &&
            edge.target === recipient &&
            edge.type === 'DELIVERED_TO'
        );
    }

    /**
     * @summary Seeds one MESSAGE and its bounded carrier topology through the live graph owner.
     * @param {Object} options
     * @param {String} options.messageId
     * @param {String} [options.recipient='@bob']
     * @param {Boolean} [options.broadcast=false]
     * @param {*} [options.readAt=null]
     * @returns {void}
     */
    function seedReadStateCarrier({messageId, recipient='@bob', broadcast=false, readAt=null}) {
        GraphService.upsertNode({
            id        : messageId,
            type      : 'MESSAGE',
            name      : 'read-state diagnostic fixture',
            properties: {
                subject: 'diagnostic fixture',
                readAt
            }
        });

        // A routing edge to `AGENT:*` carries its classified cohort: the mailbox SQL reads an
        // unstamped one as unknown provenance and serves it to nobody. A carrier with delivery
        // edges is a modern broadcast of one; one without is the genuine-legacy fixture.
        const cohortStamp = broadcast
            ? {broadcastCohort: 'known', intendedRecipientCount: 1}
            : recipient === 'AGENT:*' ? {broadcastCohort: 'legacy-unknown'} : {};

        GraphService.linkNodes(messageId, broadcast ? 'AGENT:*' : recipient, 'SENT_TO', 1, cohortStamp);

        if (broadcast) {
            GraphService.linkNodes(messageId, recipient, 'DELIVERED_TO', 1, {readAt});
        }
    }

    /**
     * Damages one edge type of a message's GRAPH PROJECTION — cache and storage both — while leaving
     * the message WAL record intact. That is the state the repair path exists for: the WAL holds the
     * truth, the projection has lost a piece, and `repairMessageGraphIntegrity` rebuilds the piece
     * from the WAL.
     *
     * Evicting from cache alone proves nothing: `getAdjacentNodes` lazily reloads the vicinity from
     * storage, so the mark heals before it resolves and a cache-only test passes against the very
     * defect it claims to pin. autoSave stays ON here deliberately — the remove must echo through
     * onEdgesMutate into storage.removeEdges, which is precisely what the cache-only helper suspends.
     */
    function damageEdgeProjection(messageId, type) {
        const edges = GraphService.db.edges.items.filter(candidate =>
            candidate.source === messageId && candidate.type === type
        );

        GraphService.db.edges.remove(edges);
        GraphService.db.vicinityLoadedNodes.clear();
        GraphService.db.lastAccessMap.clear();

        return edges.length
    }

    /**
     * @summary Counts accepted-message payload reads while excluding compact `.graph.jsonl`
     * marker reads. The returned restore closure keeps the worker-global built-in module clean.
     * @returns {{getCount: Function, restore: Function}}
     */
    function instrumentMessageWalPayloadReads() {
        const originalReadFile = fsPromises.readFile;
        let   count            = 0;

        fsPromises.readFile = async (filePath, ...args) => {
            if (/message-wal-\d{4}-\d{2}-\d{2}\.jsonl$/.test(String(filePath))) count++;
            return originalReadFile(filePath, ...args)
        };

        return {
            getCount: () => count,
            restore : () => {
                fsPromises.readFile = originalReadFile;
            }
        }
    }

    /**
     * @summary Waits until an observed counter reaches `target`, or fails naming what it awaited.
     *
     * Replaces a fixed turn budget — `for (let turn = 0; turn < 50 && payloadReads < 2; turn++)` —
     * that could not distinguish *"the second read never happened"* from *"it has not happened yet"*.
     * On expiry that loop fell through into the value assertion, so a real defect and a busy machine
     * both reported `Received: 1`. At one worker the budget held; at four workers it did not.
     *
     * The deadline is a FAILURE bound, not a wait. The happy path ends the moment the condition holds,
     * so a slower machine costs nothing and only a genuine absence reaches the throw — which is the
     * whole difference from the budget it replaces.
     *
     * Polled at 25 ms rather than raced against a single `setTimeout(…, 10000)` for a specific reason:
     * a fixed second-scale timer in a unit spec is what `check-fixed-sleeps.mjs` exists to catch, and
     * neither of that guard's justifications would be truthful here. `wall-clock-under-test:` is false
     * (no elapsed time is asserted) and `out-waits:` is false (it out-waits no production constant) —
     * this timer never elapses when the code is right. Annotating it to buy silence would put a lie in
     * the one place the guard reads, so the wait stays under the threshold and needs no annotation.
     *
     * @param {Function} getCount Reads the observed counter.
     * @param {Number} target Count that ends the wait.
     * @param {String} awaited What is being waited for, quoted verbatim into the failure message.
     * @param {Number} [timeoutMs=10000] Failure bound.
     * @returns {Promise<void>}
     */
    async function waitForObservedCount(getCount, target, awaited, timeoutMs = 10000) {
        const deadline = Date.now() + timeoutMs;

        while (getCount() < target) {
            if (Date.now() >= deadline) {
                throw new Error(
                    `Timed out after ${timeoutMs}ms awaiting ${awaited} — reached ${getCount()} of ${target}. ` +
                    'This wait ends on its condition, so the count is genuinely absent rather than late.'
                )
            }

            await new Promise(resolve => setTimeout(resolve, 25));
        }
    }

    test('addMessage enforces identity and routes correctly', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const promise = RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            return await MailboxService.addMessage({ to: '@bob', subject: 'Hello', body: 'Test body' });
        });
        let res = await promise;

        expect(res.status).toBe('sent');
        expect(res.messageId).toMatch(/^MESSAGE:/);

        const node = GraphService.db.nodes.get(res.messageId);
        expect(node.properties.subject).toBe('Hello');

        // Verify edges
        let sentBy, sentTo;
        for (const edge of GraphService.db.edges.items) {
            if (edge.source === res.messageId) {
                if (edge.type === 'SENT_BY') sentBy = edge.target;
                if (edge.type === 'SENT_TO') sentTo = edge.target;
            }
        }
        expect(sentBy).toBe('@alice');
        expect(sentTo).toBe('@bob');

        const records = await readWalMessages({dir: messageWalDir});
        expect(records).toHaveLength(1);
        expect(records[0].id).toBe(res.messageId);
        expect(records[0].message.properties.subject).toBe('Hello');
        expect(records[0].routing).toMatchObject({sentBy: '@alice', to: '@bob', senderUserId: 'alice'});
        expect(records[0].planeId).toBe(mailboxAiConfig.plane.id);

        const pending = await readPendingMessageWalRecords({dir: messageWalDir});
        expect(pending).toHaveLength(0);
    });

    /**
     * @summary Seeds a stored observer witness without invoking message delivery or a wake.
     * @param {String} id Message id.
     * @param {Object} [properties] Stored metadata overrides.
     * @returns {void}
     */
    function seedObserverMessage(id, properties = {}) {
        GraphService.upsertNode({id, type: 'MESSAGE', name: 'observer witness', properties: {
            subject : 'observer witness', bodyText: 'which option?', sentAt: '2026-10-09T07:00:00.000Z',
            priority: 'high', readAt: null, seenAt: null,
            task    : {state: 'InputRequired', assignee: '@bob', inputs: {privatePayload: 'do not project'}},
            ...properties
        }});
        GraphService.linkNodes(id, '@alice', 'SENT_BY');
        GraphService.linkNodes(id, '@bob', 'SENT_TO');
    }

    test('#921: actual MCP observer list/detail leave receipts and Tasks unchanged; ordinary list records seen', async () => {
        const id = 'MESSAGE:observer-mcp-boundary';
        seedObserverMessage(id);
        const sqlite = GraphService.db.storage.db,
            before   = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data;

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            const page = await callMemoryCoreTool('list_messages', {
                observer  : {scope: 'own'}, box: 'inbox', status: 'all', includeArchived: true,
                taskStates: ['InputRequired', 'Submitted', 'Working'], taskOrder: 'priority-age', limit: 1
            });
            expect(page).toMatchObject({totalCount: 1, truncated: false, nextOffset: null, limit: 1, offset: 0,
                observation: {viewer: '@bob', scope: 'own'}});
            expect(page.messages[0]).toMatchObject({messageId: id, task: {state: 'InputRequired'}});
            expect(page.messages[0]).not.toHaveProperty('body');
            expect(page.messages[0].task).not.toHaveProperty('inputs');
            const detail = await callMemoryCoreTool('get_message', {messageId: id, observer: {scope: 'own'}});
            expect(detail.body).toBe('which option?');
            expect(detail.task).toEqual({state: 'InputRequired'});
            expect(detail.observation.admissionKey).toBe(page.observation.admissionKey);
            expect(sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data).toBe(before);

            const {wireFleetActivityReadSource} = await import('../../../../../../ai/services/fleet/wireFleetActivityReadSource.mjs'),
                activity                        = wireFleetActivityReadSource({
                    bridge    : {}, listMessages: args => MailboxService.listMessages(args),
                    readPrLane: async () => ({capability: {state: 'wired'}, events: []})
                }),
                observedActivity = await activity.readActivitySnapshot({observer: {scope: 'own'}, limit: 1, slots: ['a2a']});
            expect(observedActivity.a2a.observation).toEqual(page.observation);
            expect(observedActivity.events[0].payload.messageId).toBe(id);
            expect(sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data).toBe(before);

            await callMemoryCoreTool('list_messages', {box: 'inbox', limit: 1});
            const after = JSON.parse(sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data).properties;
            expect(after.seenAt).toEqual(expect.any(String));
            expect(after.readAt).toBeNull();
            expect(after.task).toEqual(JSON.parse(before).properties.task);
        });
    });

    test('#921: deployment policy admits or clamps operator and agent expansion; private grants fence reads', async () => {
        const id = 'MESSAGE:observer-admission';
        seedObserverMessage(id, {archivedAt: '2026-10-09T06:00:00.000Z'});
        for (const [viewer, accountType] of [['@outside-operator', 'human'], ['@observer-agent', 'agent']]) {
            GraphService.upsertNode({id: viewer, type: 'AgentIdentity', name: viewer, properties: {accountType}});
            await RequestContextService.run({agentIdentityNodeId: viewer}, async () => {
                const ordinary = await callMemoryCoreTool('list_messages', {});
                expect(ordinary.totalCount).toBe(0);
                const team           = await callMemoryCoreTool('list_messages', {observer: {scope: 'all', memorySharing: 'team'}}),
                    configuredPolicy = mailboxAiConfig.memorySharing.defaultPolicy;
                expect(team.totalCount).toBe(configuredPolicy === 'team' ? 1 : 0);
                expect(team.observation).toMatchObject({viewer, policy: configuredPolicy, clamped: configuredPolicy !== 'team'});
                if (configuredPolicy === 'team') {
                    const detail = await callMemoryCoreTool('get_message', {messageId: id, observer: {scope: 'all', memorySharing: 'team'}});
                    expect(detail.body).toBe('which option?');
                } else {
                    await expect(callMemoryCoreTool('get_message', {messageId: id, observer: {scope: 'all', memorySharing: 'team'}})).rejects.toThrow(/not admitted/);
                }
                const privatePage = await callMemoryCoreTool('list_messages', {observer: {scope: 'all', memorySharing: 'private'}});
                expect(privatePage.totalCount).toBe(0);
                expect(privatePage.observation.admissionKey).not.toBe(team.observation.admissionKey);
                await expect(callMemoryCoreTool('get_message', {messageId: id, observer: {scope: 'all', memorySharing: 'private'}})).rejects.toThrow(/not admitted/);
            });
        }
        const asObserver = fn => RequestContextService.run({agentIdentityNodeId: '@observer-agent'}, fn);
        const before     = await asObserver(() => callMemoryCoreTool('list_messages', {observer: {scope: 'all', memorySharing: 'private'}}));
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => PermissionService.grantPermission({to: '@observer-agent', scope: 'CAN_READ_INBOX_OF'}));
        const granted = await asObserver(() => callMemoryCoreTool('list_messages', {observer: {scope: 'all', memorySharing: 'private'}}));
        expect(granted.totalCount).toBe(1);
        expect(granted.observation.admissionKey).not.toBe(before.observation.admissionKey);
        expect((await asObserver(() => callMemoryCoreTool('list_messages', {observer: {scope: 'own'}}))).totalCount).toBe(0);
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => PermissionService.revokePermission({to: '@observer-agent', scope: 'CAN_READ_INBOX_OF'}));
        const revoked = await asObserver(() => callMemoryCoreTool('list_messages', {observer: {scope: 'all', memorySharing: 'private'}}));
        expect(revoked.totalCount).toBe(0);
        expect(revoked.observation.admissionKey).toBe(before.observation.admissionKey);
    });

    test('#921: a remote grant revocation defeats cached rights and shares the content snapshot', async () => {
        const id = 'MESSAGE:observer-remote-revoke', viewer = '@observer-agent';
        seedObserverMessage(id);
        GraphService.upsertNode({id: viewer, type: 'AgentIdentity', name: viewer, properties: {accountType: 'agent'}});
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => PermissionService.grantPermission({to: viewer, scope: 'CAN_READ_INBOX_OF'}));
        const memory = GraphService.db.storage.db,
            file     = path.join(os.tmpdir(), `observer-revoke-${process.pid}-${Date.now()}.sqlite`);
        fs.writeFileSync(file, memory.serialize());
        const reader = new Database(file);
        reader.pragma('journal_mode = WAL');
        const writer = new Database(file), prepare = reader.prepare,
            asViewer = fn => RequestContextService.run({agentIdentityNodeId: viewer}, fn),
            read     = () => asViewer(() => callMemoryCoreTool('list_messages', {observer: {scope: 'all', memorySharing: 'private'}})),
            grant    = writer.prepare("SELECT * FROM Edges WHERE source = ? AND type = 'CAN_READ_INBOX_OF'").get(viewer),
            revoke   = () => writer.prepare('DELETE FROM Edges WHERE id = ?').run(grant.id);
        GraphService.db.storage.db = reader;
        try {
            const admitted = await read();
            expect(admitted.totalCount).toBe(1);
            revoke();
            // Positive stale-cache control: the pre-fix permission-list path still sees the grant.
            expect(PermissionService.hasPermission(viewer, '@bob', 'CAN_READ_INBOX_OF')).toBe(true);
            const denied = await read();
            expect(denied.totalCount).toBe(0);
            expect(denied.observation.admissionKey).not.toBe(admitted.observation.admissionKey);
            await expect(asViewer(() => callMemoryCoreTool('get_message', {messageId: id, observer: {scope: 'all', memorySharing: 'private'}})))
                .rejects.toThrow(/not admitted/);

            writer.prepare('INSERT INTO Edges (id, user_id, source, target, type, data) VALUES (@id, @user_id, @source, @target, @type, @data)').run(grant);
            let revokedDuringRead = false;
            reader.prepare = function (sql) {
                if (!revokedDuringRead && /eligible AS/.test(sql)) {
                    revokedDuringRead = true;
                    revoke();
                }
                return prepare.call(this, sql);
            };
            const snapshot = await read();
            expect(revokedDuringRead).toBe(true);
            expect(snapshot.totalCount).toBe(1);
            expect(snapshot.messages.map(row => row.messageId)).toEqual([id]);
            expect(snapshot.observation.admissionKey).toBe(admitted.observation.admissionKey);
            reader.prepare = prepare;
            expect((await read()).totalCount).toBe(0);
        } finally {
            reader.prepare = prepare;
            GraphService.db.storage.db = memory;
            reader.close(); writer.close();
            for (const suffix of ['', '-wal', '-shm']) fs.removeSync(file + suffix);
        }
    });

    test('#921: composed Fleet host and plane SDK observer reads do not stamp the admitted mailbox', async () => {
        const {default: bridge}              = await import('../../../../../../ai/services/fleet/FleetControlBridge.mjs'),
            {wireOperatorComposeWriter}      = await import('../../../../../../ai/services/fleet/wireOperatorComposeWriter.mjs'),
            {createPlaneMailboxClient}       = await import('../../../../../../ai/services/fleet/planeMailboxClient.mjs'),
            {listTools: listMemoryCoreTools} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs'),
            id                               = 'MESSAGE:observer-fleet-composition';
        let   oldPlane       = false, contentCalls = 0;
        const archivedOpenId = 'MESSAGE:observer-fleet-archived-open',
            workingOpenId = 'MESSAGE:observer-fleet-working-open',
            terminalId = 'MESSAGE:observer-fleet-terminal',
            foreignOpenId = 'MESSAGE:observer-fleet-foreign-open',
            seedQuestion = (messageId, {to = '@bob', state, priority, sentAt, archivedAt = null}) => {
                GraphService.upsertNode({id: messageId, type: 'MESSAGE', name: 'question fixture', properties: {
                    subject: 'question fixture', bodyText: 'private Task input must not cross', from: '@alice', to,
                    sentAt, priority, archivedAt, seenAt: null, readAt: null,
                    task: {state, assignee: to, inputs: {secret: 'private Task input must not cross'}}
                }});
                GraphService.linkNodes(messageId, '@alice', 'SENT_BY');
                GraphService.linkNodes(messageId, to, 'SENT_TO')
            };
        seedObserverMessage(id, {priority: 'normal', sentAt: '2026-10-09T07:00:00.000Z'});
        seedQuestion(archivedOpenId, {
            state     : 'Submitted', priority: 'high', sentAt: '2026-10-09T06:00:00.000Z',
            archivedAt: '2026-10-09T07:30:00.000Z'
        });
        seedQuestion(workingOpenId, {state: 'Working', priority: 'low', sentAt: '2026-10-09T05:00:00.000Z'});
        seedQuestion(terminalId, {state: 'Completed', priority: 'high', sentAt: '2026-10-09T04:00:00.000Z'});
        GraphService.upsertNode({id: '@carol', type: 'AgentIdentity', name: 'Carol', properties: {accountType: 'agent'}});
        seedQuestion(foreignOpenId, {to: '@carol', state: 'InputRequired', priority: 'high', sentAt: '2026-10-09T03:00:00.000Z'});
        const sqlite = GraphService.db.storage.db,
            snapshot = () => JSON.stringify({
                nodes   : sqlite.prepare('SELECT * FROM Nodes ORDER BY id').all(),
                edges   : sqlite.prepare('SELECT * FROM Edges ORDER BY id').all(),
                graphLog: sqlite.prepare('SELECT * FROM GraphLog ORDER BY log_id').all()
            }),
            before = snapshot(),
            rpcReply = (request, result) => new Response(JSON.stringify({jsonrpc: '2.0', id: request.id, result}), {
                status: 200, headers: {'content-type': 'application/json', 'mcp-session-id': 'observer-fixture'}
            }),
            plane = createPlaneMailboxClient({
                baseUrl  : 'http://127.0.0.1:3102/mc/mcp',
                fetchImpl: async (url, init = {}) => {
                    if (init.method === 'GET') return new Response(null, {status: 405});
                    if (init.method === 'DELETE') return new Response(null, {status: 200});
                    const request = JSON.parse(init.body);
                    if (request.method === 'initialize') return rpcReply(request, {
                        protocolVersion: request.params.protocolVersion, capabilities: {tools: {}},
                        serverInfo     : {name: 'observer-fixture', version: '1'}
                    });
                    if (request.method === 'notifications/initialized') return new Response(null, {status: 202});
                    if (request.method === 'tools/list') {
                        const result = structuredClone(await listMemoryCoreTools(request.params));
                        if (oldPlane) for (const tool of result.tools) delete tool.inputSchema.properties?.observer;
                        return rpcReply(request, result);
                    }
                    const {name} = request.params;
                    if (['list_messages', 'get_message'].includes(name)) contentCalls++;
                    const args = {...request.params.arguments};
                    // The old facade silently strips the unknown field; a late response check would
                    // already be too late to prevent an ordinary list from recording seenAt.
                    if (oldPlane) delete args.observer;
                    const result = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                        callMemoryCoreTool(name, args));
                    return rpcReply(request, BaseServer.prototype.formatToolResult.call({}, result));
                }
            });
        const seams = {};
        try {
            expect(await plane.init({expectedIdentity: '@bob'})).toMatchObject({ok: true});
            for (const mode of ['host', 'plane']) {
                const seam = {};
                wireOperatorComposeWriter({
                    bridge         : seam, addMessage: () => {throw new Error('observation must never send')},
                    getMessage     : mode === 'host' ? args => MailboxService.getMessage(args) : args => plane.getMessage(args),
                    observeMessages: mode === 'host'
                        ? args => MailboxService.listMessages({...args, observer: args.observer ?? {scope: 'own'}})
                        : args => plane.listMessages({...args, observer: args.observer ?? {scope: 'own'}})
                });
                seams[mode] = seam;
                await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
                    const page = await bridge.fleetMailboxMirror.call(seam, {
                        observer: {scope: 'own'}, taskStates: ['InputRequired'], taskOrder: 'priority-age',
                        limit   : 1, includeArchived: true
                    });
                    expect(page.totalCount, mode).toBe(1);
                    const detail = await bridge.fleetOwnMessage.call(seam, {messageId: id, observer: {scope: 'own'}});
                    expect(detail.body, mode).toBe('which option?');
                    expect(detail.observation.admissionKey).toBe(page.observation.admissionKey);

                    const questions    = await bridge.fleetOwnQuestions.call(seam, {limit: 1, offset: 0}),
                        nextQuestions  = await bridge.fleetOwnQuestions.call(seam, {limit: 1, offset: 1}),
                        finalQuestions = await bridge.fleetOwnQuestions.call(seam, {limit: 1, offset: 2}),
                        home           = await bridge.fleetOpenWork.call(seam);

                    expect(questions, `${mode}: first open-question page`).toMatchObject({
                        state: 'ok', reason: null, count: 3, page: {limit: 1, offset: 0, count: 1, hasMore: true}
                    });
                    expect(questions.rows).toHaveLength(1);
                    expect(questions.rows[0]).toMatchObject({messageId: archivedOpenId, taskState: 'Submitted', archivedAt: '2026-10-09T07:30:00.000Z'});
                    expect(questions.rows[0]).not.toHaveProperty('body');
                    expect(questions.rows[0]).not.toHaveProperty('inputs');
                    expect(nextQuestions).toMatchObject({
                        state: 'ok', count: 3, rows: [{messageId: id}], page: {limit: 1, offset: 1, count: 1, hasMore: true}
                    });
                    expect(finalQuestions).toMatchObject({
                        state: 'ok', count: 3, rows: [{messageId: workingOpenId}], page: {limit: 1, offset: 2, count: 1, hasMore: false}
                    });
                    expect(home.questions).toMatchObject({state: 'ok', reason: null, count: 3});
                    expect(snapshot(), mode).toBe(before);
                });
            }
            await plane.close();
            oldPlane = true;
            expect(await plane.init({expectedIdentity: '@bob'})).toMatchObject({ok: true});
            const priorCalls           = contentCalls;
            const unavailableQuestions = await bridge.fleetOwnQuestions.call(seams.plane, {limit: 1, offset: 0}),
                unavailableHome = await bridge.fleetOpenWork.call(seams.plane);

            expect(unavailableQuestions).toMatchObject({
                state: 'unavailable', count: null, rows: [], page: {limit: 1, offset: 0, count: 0, hasMore: false}
            });
            expect(unavailableHome.questions).toMatchObject({
                state: 'unavailable', count: null, reason: expect.any(String)
            });
            await expect(plane.listMessages({observer: {scope: 'own'}})).rejects.toMatchObject({code: 'MAILBOX_OBSERVER_UNAVAILABLE'});
            await expect(plane.getMessage({messageId: id, observer: {scope: 'own'}})).rejects.toMatchObject({code: 'MAILBOX_OBSERVER_UNAVAILABLE'});
            expect(contentCalls).toBe(priorCalls);
            expect(snapshot()).toBe(before);
            await plane.listMessages({limit: 1});
            expect(JSON.parse(sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data).properties.seenAt)
                .toEqual(expect.any(String));
        } finally {
            await plane.close();
        }
    });

    // A plane-attached Fleet lists through the MCP tool, the one path whose ordinary list stamps `seenAt`
    for (const [binding, listMessages] of [
        ['the host service',             args => MailboxService.listMessages(args)],
        ['the MCP tool a plane serves', args => callMemoryCoreTool('list_messages', args)]
    ]) test(`#1046: the Fleet's lane observation through ${binding} finds a broadcast a human viewer never receives, and stamps nothing (AC-1, AC-4)`, async () => {
        const [{wireFleetActivityReadSource}, {createFleetCockpitStatus}] = await Promise.all([
                  import('../../../../../../ai/services/fleet/wireFleetActivityReadSource.mjs'),
                  import('../../../../../../ai/services/fleet/fleetCockpitStatus.mjs')
              ]),
              team = mailboxAiConfig.memorySharing.defaultPolicy === 'team';

        GraphService.upsertNode({id: '@operator', type: 'AgentIdentity', name: 'Operator', properties: {accountType: 'human'}});
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'}));
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: 'AGENT:*', subject: '[lane-claim] Brain #1046', body: 'taking the roster lanes'}));

        const sqlite   = GraphService.db.storage.db,
              snapshot = () => JSON.stringify({
                  nodes   : sqlite.prepare('SELECT * FROM Nodes ORDER BY id').all(),
                  edges   : sqlite.prepare('SELECT * FROM Edges ORDER BY id').all(),
                  graphLog: sqlite.prepare('SELECT * FROM GraphLog ORDER BY log_id').all()
              }),
              source   = wireFleetActivityReadSource({
                  bridge               : {},
                  listMessages,
                  readPrLane           : async () => ({capability: {state: 'wired'}, events: []}),
                  resolveViewerIdentity: () => '@operator'
              }),
              before   = snapshot();

        await RequestContextService.run({agentIdentityNodeId: '@operator'}, async () => {
            expect((await MailboxService.listMessages({box: 'all', status: 'all', observer: {scope: 'own'}})).totalCount, 'the operator receives no broadcast').toBe(0);
            // the caller's own read is an observer read too, so nothing this turn may stamp
            await source.readActivitySnapshot({observer: {scope: 'own'}, limit: 10})
        });

        expect(snapshot(), 'the lane observation stamps no read, seen or receipt state').toBe(before);

        const row = createFleetCockpitStatus({agents: [{id: 'alice-seat', githubUsername: 'alice'}], laneStatus: source.readHeldLaneSnapshot()}).rows[0];

        expect(row.laneLine).toBe(team ? '[lane-claim] Brain #1046' : null);
        expect(row.sources.lane.state).toBe(team ? 'wired' : 'degraded');

        // the control: the tool's ordinary list by a recipient does stamp, so the snapshot can see it
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => callMemoryCoreTool('list_messages', {box: 'inbox', status: 'all'}));
        expect(snapshot()).not.toBe(before);
    });

    test('#921: detail shares scope admission; retraction never exposes retained old text or full Task inputs', async () => {
        const id = 'MESSAGE:observer-retracted';
        seedObserverMessage(id, {retracted: true, bodyText: 'old text must stay hidden'});
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            const list   = await callMemoryCoreTool('list_messages', {observer: {scope: 'own'}});
            const detail = await callMemoryCoreTool('get_message', {messageId: id, observer: {scope: 'own'}});
            expect(list.totalCount).toBe(1);
            expect(detail).toMatchObject({subject: '[retracted by sender]', body: '[retracted by sender]', retracted: true});
            expect(detail.task).toEqual({state: 'InputRequired'});
            await expect(MailboxService.listMessages({observer: {scope: 'own'}, to: '@alice'})).rejects.toThrow(/stamped viewer/);
            await expect(MailboxService.listMessages({observer: {scope: 'all', viewer: '@alice'}})).rejects.toThrow(/unsupported field/);
        });
        await expect(callMemoryCoreTool('list_messages', {observer: {scope: 'all'}})).rejects.toThrow();
    });

    test('#1688 AC-1..AC-4: MCP list_messages wires since on both paths, directOnly + 9-field compact on observer reads, and keeps omitted-param calls byte-identical', async () => {
        for (let i = 0; i < 25; i++) {
            const isDirect = i % 3 === 0,
                id         = `MESSAGE:obs-1688-${String(i).padStart(2, '0')}`,
                to         = isDirect ? '@bob' : 'AGENT:*',
                sentAt     = `2026-11-13T20:${String(i).padStart(2, '0')}:00.000Z`,
                subject    = `[lane-claim] Long observer row subject ${i} across multi-repo handoff `.padEnd(340, 'm');

            GraphService.upsertNode({
                id,
                type      : 'MESSAGE',
                name      : subject,
                properties: {
                    subject,
                    bodyText      : 'body text never shown in list',
                    from          : '@alice',
                    to,
                    sentAt,
                    priority      : i % 4 === 0 ? 'high' : 'normal',
                    readAt        : null,
                    seenAt        : null,
                    archivedAt    : '2026-11-13T21:00:00.000Z',
                    wakeSuppressed: !isDirect,
                    relatedTickets: [
                        `neomjs/neo-agent-brain#${1700 + i}`,
                        `neomjs/neo-agent-institution#${950 + i}`,
                        `neomjs/neo#${22100 + i}`
                    ],
                    task          : {state: 'Submitted', assignee: '@bob'}
                }
            });
            GraphService.linkNodes(id, '@alice', 'SENT_BY');
            GraphService.linkNodes(id, to, 'SENT_TO', 0, isDirect ? {} : {broadcastCohort: 'known', intendedRecipientCount: 1});
            if (!isDirect) {
                GraphService.linkNodes(id, '@bob', 'DELIVERED_TO', 0, {readAt: null, archivedAt: '2026-11-13T21:00:00.000Z'});
            }
            GraphService.linkNodes(id, `MESSAGE:550e8400-e29b-41d4-a716-4466554401${String(i).padStart(2, '0')}`, 'PART_OF_THREAD');
        }

        // Also seed an outbound DM from @bob to @alice to verify involves-me directOnly keeps only viewer-addressed mail
        GraphService.upsertNode({
            id        : 'MESSAGE:obs-1688-outbound',
            type      : 'MESSAGE',
            name      : 'outbound dm',
            properties: {
                subject : 'outbound dm to alice',
                bodyText: 'hello alice',
                from    : '@bob',
                to      : '@alice',
                sentAt  : '2026-11-13T20:30:00.000Z',
                priority: 'normal',
                readAt  : null,
                seenAt  : null
            }
        });
        GraphService.linkNodes('MESSAGE:obs-1688-outbound', '@bob', 'SENT_BY');
        GraphService.linkNodes('MESSAGE:obs-1688-outbound', '@alice', 'SENT_TO');

        const sqlite = GraphService.db.storage.db,
            snapshot = () => JSON.stringify({
                nodes: sqlite.prepare('SELECT * FROM Nodes ORDER BY id').all(),
                edges: sqlite.prepare('SELECT * FROM Edges ORDER BY id').all()
            }),
            beforeRead = snapshot(),
            sinceBound = '2026-11-13T20:15:00.000Z';

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            // AC-4: omitted new parameters match explicit baseline defaults byte-for-byte
            const observerDefault = await callMemoryCoreTool('list_messages', {observer: {scope: 'involves-me'}, limit: 30}),
                observerFull      = await callMemoryCoreTool('list_messages', {
                    observer  : {scope: 'involves-me'},
                    limit     : 30,
                    projection: 'full',
                    directOnly: false
                });
            expect(JSON.stringify(observerDefault)).toBe(JSON.stringify(observerFull));

            // AC-3: observer compact returns exact 9 fields and < 50% bytes on 25 rows
            const full25    = await callMemoryCoreTool('list_messages', {observer: {scope: 'own'}, limit: 25}),
                compact25   = await callMemoryCoreTool('list_messages', {observer: {scope: 'own'}, limit: 25, projection: 'compact'}),
                plainSample = await MailboxService.listMessages({includeArchived: true, limit: 1, projection: 'compact'});

            expect(compact25.messages).toHaveLength(25);
            expect(Object.keys(compact25.messages[0])).toEqual(Object.keys(plainSample.messages[0]));
            expect(Object.keys(compact25.messages[0])).toEqual([
                'messageId', 'from', 'to', 'sentAt', 'readAt', 'wakeSuppressed', 'priority', 'taskState', 'subject'
            ]);
            expect(compact25.messages.every(row => row.subject.length === 160 && row.subject.endsWith('…'))).toBe(true);
            expect(Buffer.byteLength(JSON.stringify(compact25), 'utf8'))
                .toBeLessThan(Buffer.byteLength(JSON.stringify(full25), 'utf8') / 2);

            // AC-2: directOnly on observer returns no broadcast and only viewer-addressed direct messages; to stays refused
            const directObserver = await callMemoryCoreTool('list_messages', {
                observer  : {scope: 'involves-me'},
                directOnly: true,
                limit     : 30
            });
            const expectedDirectIds = observerDefault.messages
                .filter(row => row.to === '@bob')
                .map(row => row.messageId);
            expect(directObserver.messages.map(row => row.messageId)).toEqual(expectedDirectIds);
            expect(directObserver.totalCount).toBe(expectedDirectIds.length);
            expect(directObserver.messages.every(row => row.to === '@bob')).toBe(true);
            await expect(callMemoryCoreTool('list_messages', {observer: {scope: 'involves-me'}, directOnly: true, to: '@bob'}))
                .rejects.toThrow(/stamped viewer/);
            await expect(callMemoryCoreTool('list_messages', {directOnly: true}))
                .rejects.toThrow(/directOnly requires observer/);

            // AC-1: since on both plain and observer paths matches full walk and updates totalCount
            const plainAll       = await MailboxService.listMessages({box: 'all', includeArchived: true, limit: 50}),
                plainSince       = await callMemoryCoreTool('list_messages', {box: 'all', includeArchived: true, limit: 50, since: sinceBound, projection: 'compact'}),
                plainCounts      = await callMemoryCoreTool('list_messages', {box: 'inbox', includeArchived: true, since: sinceBound, projection: 'counts'}),
                obsSince         = await callMemoryCoreTool('list_messages', {observer: {scope: 'involves-me'}, limit: 50, since: sinceBound}),
                expectedPlainIds = plainAll.messages
                    .filter(row => Date.parse(row.sentAt) >= Date.parse(sinceBound))
                    .map(row => row.messageId),
                expectedObsIds = observerDefault.messages
                    .filter(row => Date.parse(row.sentAt) >= Date.parse(sinceBound))
                    .map(row => row.messageId);

            expect(plainSince.messages.map(row => row.messageId)).toEqual(expectedPlainIds);
            expect(plainSince.totalCount).toBe(expectedPlainIds.length);
            expect(obsSince.messages.map(row => row.messageId)).toEqual(expectedObsIds);
            expect(obsSince.totalCount).toBe(expectedObsIds.length);
            expect(plainCounts.totalCount).toBe(
                (await MailboxService.listMessages({box: 'inbox', includeArchived: true, limit: 50})).messages
                    .filter(row => Date.parse(row.sentAt) >= Date.parse(sinceBound)).length
            );

            await expect(callMemoryCoreTool('list_messages', {since: 'not-an-instant'})).rejects.toThrow(/since/);
            await expect(callMemoryCoreTool('list_messages', {observer: {scope: 'own'}, since: 'not-an-instant'})).rejects.toThrow(/since/);
            await expect(callMemoryCoreTool('list_messages', {observer: {scope: 'own'}, projection: 'counts'})).rejects.toThrow(/projection/);

            // Verify observer calls above left zero receipt mutations prior to plain callMemoryCoreTool('list_messages')
            expect(JSON.parse(sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get('MESSAGE:obs-1688-00').data).properties.seenAt)
                .toBeNull();
        });
        expect(beforeRead.length).toBeGreaterThan(0);
    });

    test('#16677: add_message returns its durable WAL receipt before graph projection', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const
            originalProject = MailboxService._projectMessageWalRecord,
            entered         = Promise.withResolvers(),
            release         = Promise.withResolvers();

        let projectionEntered = false;

        MailboxService._projectMessageWalRecord = async function(...args) {
            projectionEntered = true;
            entered.resolve();
            await release.promise;
            return originalProject.apply(this, args)
        };

        try {
            const outcome = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                return Promise.race([
                    callMemoryCoreTool('add_message', {
                        to     : '@bob',
                        subject: 'durable receipt boundary',
                        body   : 'graph projection is deliberately paused'
                    }).then(receipt => ({receipt})),
                    // wall-clock-under-test: the durable receipt must beat this 1s deadline arm —
                    // the race bound is the latency assertion
                    new Promise(resolve => setTimeout(() => resolve({deadline: true}), 1000))
                ])
            });

            expect(outcome.deadline).toBeUndefined();
            expect(outcome.receipt).toMatchObject({
                status          : 'sent',
                projectionStatus: 'pending',
                visibility      : {semanticQueryable: false, state: 'embed-deferred'}
            });
            expect(projectionEntered).toBe(false);

            const records = await readWalMessages({dir: messageWalDir});
            expect(records.map(record => record.id)).toContain(outcome.receipt.messageId);
            expect(GraphService.db.nodes.has(outcome.receipt.messageId)).toBe(false);

            await entered.promise;
            release.resolve();

            await expect.poll(() => GraphService.db.nodes.has(outcome.receipt.messageId)).toBe(true);
            await expect.poll(async () => (
                await readPendingMessageWalRecords({dir: messageWalDir})
            ).length).toBe(0);
        } finally {
            release.resolve();
            MailboxService._projectMessageWalRecord = originalProject;
        }
    });

    test('#1439: a retraction marks the WAL record retracted for the embed drain before it deletes the vector', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const receipt = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () => callMemoryCoreTool('add_message', {
            to     : '@bob',
            subject: 'retract me',
            body   : 'this text must leave the semantic index'
        }));

        // Projected, so the graph markers index the record's segment for the retraction to find.
        await expect.poll(async () => (await readPendingMessageWalRecords({dir: messageWalDir})).length).toBe(0);
        expect((await readPendingMessageWalEmbedRecords({dir: messageWalDir})).map(record => record.id)).toContain(receipt.messageId);

        const originalGetMessageCollection = StorageRouter.getMessageCollection,
              deletes                      = [];

        StorageRouter.getMessageCollection = async () => ({
            delete: async args => {
                deletes.push({args, pendingAtDelete: (await readPendingMessageWalEmbedRecords({dir: messageWalDir})).map(record => record.id)});
            }
        });

        try {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, () => MailboxService.deleteMessage({messageId: receipt.messageId}));
        } finally {
            StorageRouter.getMessageCollection = originalGetMessageCollection;
        }

        expect(deletes).toHaveLength(1);
        expect(deletes[0].args).toEqual({ids: [receipt.messageId]});
        // The marker preceded the delete: from that moment the drain can no longer embed the old text.
        expect(deletes[0].pendingAtDelete).not.toContain(receipt.messageId);
    });

    test('#1440: a retraction marks only a record still pending embed; an embedded one loses just its vector', async () => {
        const {appendMessageWalEmbedMarker, getMessageWalEmbedMarkersFileName} = await import('../../../../../../ai/services/memory-core/helpers/messageWalStore.mjs');

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'}));

        const receipt = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () => callMemoryCoreTool('add_message', {
            to     : '@bob',
            subject: 'already embedded',
            body   : 'the drain wrote this one'
        }));

        await expect.poll(async () => (await readPendingMessageWalRecords({dir: messageWalDir})).length).toBe(0);

        const [pending] = await readPendingMessageWalEmbedRecords({dir: messageWalDir, ids: [receipt.messageId]});

        // The drain has embedded it.
        await appendMessageWalEmbedMarker({id: receipt.messageId, segmentKey: pending.segmentKey}, {dir: messageWalDir});

        const originalGetMessageCollection = StorageRouter.getMessageCollection,
              deletes                      = [];

        StorageRouter.getMessageCollection = async () => ({delete: async args => deletes.push(args)});

        try {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, () => MailboxService.deleteMessage({messageId: receipt.messageId}));
        } finally {
            StorageRouter.getMessageCollection = originalGetMessageCollection;
        }

        const markers = (await fsPromises.readFile(path.join(messageWalDir, getMessageWalEmbedMarkersFileName(pending.segmentKey)), 'utf8'))
            .trim().split('\n').map(line => JSON.parse(line)).filter(marker => marker.id === receipt.messageId);

        expect(markers).toHaveLength(1);
        expect(markers[0].retracted).toBeUndefined();
        expect(deletes).toEqual([{ids: [receipt.messageId]}]);
    });

    test('#1445: query_messages filters by admission and re-checks every hit against its graph', async () => {
        GraphService.upsertNode({id: '@carol', type: 'AgentIdentity', name: 'Carol', properties: {accountType: 'agent'}});
        GraphService.upsertNode({id: '@dave',  type: 'AgentIdentity', name: 'Dave',  properties: {accountType: 'agent'}});

        await RequestContextService.run({agentIdentityNodeId: '@bob'},  () => PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'}));
        await RequestContextService.run({agentIdentityNodeId: '@dave'}, () => PermissionService.grantPermission({to: '@carol', scope: 'CAN_REPLY_TO'}));

        const send      = (from, to, subject) => RequestContextService.run({agentIdentityNodeId: from}, () => callMemoryCoreTool('add_message', {to, subject, body: `${subject} body`})),
              mine      = await send('@alice', '@bob',  'per-ray sun'),
              retracted = await send('@alice', '@bob',  'retract me'),
              foreign   = await send('@carol', '@dave', 'per-ray sun for dave');

        await expect.poll(async () => (await readPendingMessageWalRecords({dir: messageWalDir})).length).toBe(0);

        const originalGetMessageCollection = StorageRouter.getMessageCollection,
              queries                      = [];

        // The stub returns rows a correct filter would refuse, so only the graph re-check stands between them and @bob.
        StorageRouter.getMessageCollection = async () => ({
            delete: async () => {},
            query : async args => (queries.push(args), {
                ids      : [[mine.messageId, foreign.messageId, 'MESSAGE:absent', retracted.messageId]],
                distances: [[0.1, 0.2, 0.3, 0.4]]
            })
        });

        let result;

        try {
            await RequestContextService.run({agentIdentityNodeId: '@alice'}, () => MailboxService.deleteMessage({messageId: retracted.messageId}));
            result = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => callMemoryCoreTool('query_messages', {query: 'per-ray sun', nResults: 4}));
        } finally {
            StorageRouter.getMessageCollection = originalGetMessageCollection;
        }

        expect(queries).toHaveLength(1);
        expect(queries[0]).toMatchObject({queryTexts: ['per-ray sun'], nResults: 4, where: admissionWhere('@bob')});
        expect(result.messages.map(message => message.messageId)).toEqual([mine.messageId, retracted.messageId]);
        expect(result.messages[0]).toMatchObject({subject: 'per-ray sun', body: 'per-ray sun body', from: '@alice', to: '@bob', distance: 0.1});
        // A retracted message answers with its graph placeholder, never the text a stale vector held.
        expect(result.messages[1]).toMatchObject({subject: '[retracted by sender]', body: '[retracted by sender]', distance: 0.4});
    });

    test('the deferred projection after add_message has answered runs as the job message-graph-projection (#1955)', async () => {
        const MemoryCoreRecorderService = (await import('../../../../../../ai/services/memory-core/MemoryCoreRecorderService.mjs')).default,
              originalTrackJob          = MemoryCoreRecorderService.trackJob,
              originalProject           = MailboxService._projectMessageWalRecord,
              jobs                      = [];

        MemoryCoreRecorderService.trackJob = async (name, fn) => {
            jobs.push({name, result: await fn()})
        };
        MailboxService._projectMessageWalRecord = async walRecord => `projected ${walRecord.id}`;

        try {
            MailboxService._scheduleMessageGraphProjection({id: 'MESSAGE:job'});

            await expect.poll(() => jobs).toEqual([{name: 'message-graph-projection', result: 'projected MESSAGE:job'}])
        } finally {
            MemoryCoreRecorderService.trackJob      = originalTrackJob;
            MailboxService._projectMessageWalRecord = originalProject
        }
    });

    for (const deferred of [false, true]) {
        test(`defect-note capture feedback accompanies the durable receipt (deferred=${deferred})`, async () => {
            const originalSchedule = MailboxService._scheduleMessageGraphProjection,
                  subjects         = [
                      '  DeFeCt-NoTe: Grid is wrong after resize',
                      'defect-note: Grid clips its last glyph',
                      'FYI: defect-note: Grid broke layout',
                      'defect-note ×2: observations are in the body',
                      'ordinary progress update'
                  ];

            if (deferred) MailboxService._scheduleMessageGraphProjection = () => {};

            try {
                const receipts = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                    const result = [];

                    for (const subject of subjects) {
                        const message = {to: 'AGENT:*', subject, body: 'The message body is retained verbatim.'};
                        result.push(await (deferred
                            ? callMemoryCoreTool('add_message', message)
                            : MailboxService.addMessage(message)));
                    }

                    return result
                });

                expect(receipts[0].defectNote).toMatchObject({admitted: true, parseable: true});
                expect(receipts[0].defectNote.fingerprint).toMatch(/^[0-9a-f]{16}$/);
                expect(receipts[1].defectNote).toMatchObject({admitted: true, parseable: false});
                expect(receipts[1].defectNote.reason).toBeTruthy();
                expect(receipts[2].defectNote).toMatchObject({admitted: false});
                expect(receipts[3].defectNote).toMatchObject({admitted: false});
                expect(receipts[4]).not.toHaveProperty('defectNote');
                expect(receipts.every(receipt => receipt.status === 'sent')).toBe(true);

                if (deferred) {
                    const document = yaml.load(fs.readFileSync(new URL('../../../../../../ai/mcp/server/memory-core/openapi.yaml', import.meta.url), 'utf8')),
                          schema   = toOpenApiJsonSchema(buildOutputZodSchema(document, document.paths['/mailbox/messages'].post)),
                          validate = new AjvJsonSchemaValidator().getValidator(schema);

                    for (const receipt of receipts) {
                        const content = BaseServer.prototype.formatToolResult.call({}, receipt).structuredContent;
                        expect(content).toEqual(receipt);
                        expect(validate(content).valid).toBe(true);
                    }
                    expect(validate({...receipts[0], defectNote: {admitted: 'yes'}}).valid).toBe(false);
                }

                const records = await readWalMessages({dir: messageWalDir});
                expect(records.map(record => record.message.properties.subject)).toEqual(subjects);
                expect(records.every(record => record.message.properties.bodyText === 'The message body is retained verbatim.')).toBe(true);
                if (deferred) expect(receipts.every(receipt => receipt.projectionStatus === 'pending')).toBe(true);
            } finally {
                MailboxService._scheduleMessageGraphProjection = originalSchedule;
            }
        });
    }

    test('#16086: inspectReadState reads the owner SQLite without normal mailbox reads, repair, or mutation', async () => {
        const messageId = 'MESSAGE:inspect-read-state-direct';
        seedReadStateCarrier({messageId});

        const
            sqlite       = GraphService.db.storage.db,
            graphLogRows = sqlite.prepare('SELECT COUNT(*) AS count FROM GraphLog').get().count,
            beforeNode   = sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(messageId).data,
            beforeEdges  = sqlite.prepare('SELECT data FROM Edges WHERE source = ? ORDER BY id').all(messageId),
            forbidden    = [
                'getMessage',
                'listMessages',
                'repairMessageGraphIntegrity',
                'drainPendingMessageGraphProjections',
                'markRead',
                'archiveMessage'
            ],
            originals    = Object.fromEntries(forbidden.map(name => [name, MailboxService[name]]));

        try {
            for (const name of forbidden) {
                MailboxService[name] = () => {
                    throw new Error(`forbidden diagnostic dependency: ${name}`);
                };
            }

            const result = await RequestContextService.run(
                {agentIdentityNodeId: '@bob', userId: 'bob', source: 'env-var'},
                () => MailboxService.inspectReadState({messageId, recipient: '@bob'})
            );

            expect(result).toMatchObject({
                ok       : true,
                state    : 'unread',
                messageId,
                recipient: '@bob',
                route    : 'direct',
                carrier  : {kind: 'MESSAGE', rowId: messageId, readAt: null}
            });
        } finally {
            Object.assign(MailboxService, originals);
        }

        expect(sqlite.prepare('SELECT COUNT(*) AS count FROM GraphLog').get().count).toBe(graphLogRows);
        expect(sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(messageId).data).toBe(beforeNode);
        expect(sqlite.prepare('SELECT data FROM Edges WHERE source = ? ORDER BY id').all(messageId)).toEqual(beforeEdges);
    });

    test('#16086: inspectReadState enforces own/delegated inbox authority for broadcast carriers', async () => {
        const messageId = 'MESSAGE:inspect-read-state-broadcast';
        seedReadStateCarrier({
            messageId,
            broadcast: true,
            readAt   : '2026-07-28T08:01:00.000Z'
        });

        await expect(RequestContextService.run(
            {agentIdentityNodeId: '@alice', userId: 'alice', source: 'oidc'},
            () => MailboxService.inspectReadState({messageId, recipient: '@bob'})
        )).rejects.toThrow(/CAN_READ_INBOX_OF/);

        await RequestContextService.run(
            {agentIdentityNodeId: '@bob', userId: 'bob', source: 'oidc'},
            () => PermissionService.grantPermission({to: '@alice', scope: 'CAN_READ_INBOX_OF'})
        );

        const result = await RequestContextService.run(
            {agentIdentityNodeId: '@alice', userId: 'alice', source: 'oidc'},
            () => MailboxService.inspectReadState({messageId, recipient: '@bob'})
        );

        expect(result).toMatchObject({
            ok       : true,
            state    : 'read',
            messageId,
            recipient: '@bob',
            route    : 'broadcast',
            carrier  : {
                kind     : 'DELIVERED_TO',
                recipient: '@bob',
                readAt   : '2026-07-28T08:01:00.000Z'
            }
        });
    });

    test('#16086: inspect_deployment returns identical classifier output for stdio and HTTP identity contexts', async () => {
        const messageId = 'MESSAGE:inspect-deployment-read-state';
        seedReadStateCarrier({messageId});

        const {callTool} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs');
        const outputs    = [];

        for (const source of ['env-var', 'oidc']) {
            outputs.push(await RequestContextService.run(
                {agentIdentityNodeId: '@bob', userId: 'bob', source},
                () => callTool('inspect_deployment', {
                    mailboxReadState: {messageId, recipient: '@bob'}
                })
            ));
        }

        expect(outputs[0].mailboxReadState).toMatchObject({
            ok       : true,
            state    : 'unread',
            messageId,
            recipient: '@bob',
            route    : 'direct'
        });
        expect(outputs[1].mailboxReadState).toEqual(outputs[0].mailboxReadState);
        await expect(MailboxService.inspectReadState({messageId, recipient: '@bob'}))
            .rejects.toThrow(/no agent identity context bound/);
    });

    /**
     * @summary The background wake resolver, driven against REAL graph rows — both storage shapes.
     *
     * **Why these arms exist.** The coalescer's own spec hand-injects `{readAt}`, which exercises the
     * consumer branch and is structurally incapable of falsifying the PRODUCER. Under that fixture a
     * resolver reading only broadcast `DELIVERED_TO` edges looked correct, while every READ DIRECT DM
     * came back `{}`, scored "unknown", and kept counting. @neo-gpt-euclid found it by tracing the reader
     * into the storage model instead of trusting its summary.
     *
     * The mailbox has two shapes and one rule: a per-recipient `DELIVERED_TO` edge carries broadcast
     * read-state, the MESSAGE node carries direct read-state. `seedReadStateCarrier` builds exactly
     * that, so these arms fail against a reader that knows only one half.
     *
     * The tri-state matters as much as the two shapes. `{}` meant BOTH "graph unavailable" and "row
     * absent", and collapsing them is what let a digest name a `latest` the recipient cannot open.
     */
    test('#16918: the background resolver reads DIRECT read-state off the MESSAGE node, not just the edge', () => {
        const messageId = 'MESSAGE:bg-direct-read';

        // Direct DM: readAt lives on the node and there is NO DELIVERED_TO edge at all.
        seedReadStateCarrier({messageId, recipient: '@bob', broadcast: false, readAt: '2026-08-10T10:00:00.000Z'});

        const state = readBackgroundDeliveryState(messageId, '@bob');

        expect(state.readAt, 'a read direct DM must report its committed readAt').toBe('2026-08-10T10:00:00.000Z');
        expect(state.present, 'and it must report the row as present').toBe(true);
        expect(state.missing).toBeUndefined()
    });

    test('#16918: NON-VACUITY — an UNREAD direct DM is present-without-readAt, not read', () => {
        // Without this the arm above passes against a resolver that reports every direct row as read.
        const messageId = 'MESSAGE:bg-direct-unread';

        seedReadStateCarrier({messageId, recipient: '@bob', broadcast: false, readAt: null});

        const state = readBackgroundDeliveryState(messageId, '@bob');

        expect(state.readAt, 'an unread row must not fabricate a readAt').toBeUndefined();
        expect(state.present, 'but it exists and is openable').toBe(true);
        expect(state.missing).toBeUndefined()
    });

    test('#16918: broadcast read-state still resolves off the per-recipient DELIVERED_TO edge', () => {
        // The half that already worked, pinned so the direct-shape repair cannot regress it.
        const messageId = 'MESSAGE:bg-broadcast-read';

        seedReadStateCarrier({messageId, recipient: '@bob', broadcast: true, readAt: '2026-08-10T11:00:00.000Z'});

        expect(readBackgroundDeliveryState(messageId, '@bob').readAt).toBe('2026-08-10T11:00:00.000Z')
    });

    test('#16918: an ABSENT message row reports `missing`, which is not the same answer as unread', () => {
        // AC-6. Nothing is seeded — the row genuinely does not exist. Reporting `{}` here is what let
        // the digest advertise a `latest` pointing at a message the recipient could never open.
        const state = readBackgroundDeliveryState('MESSAGE:bg-never-existed', '@bob');

        expect(state.missing, 'an absent row must be positively reported as missing').toBe(true);
        expect(state.present).toBeUndefined();
        expect(state.readAt).toBeUndefined()
    });

    test('addMessage stamps the normalized canonical user_id, keeping @-form only as the sender label (#13578)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            return await MailboxService.addMessage({ to: '@bob', subject: 'Canon', body: 'body' });
        });

        const node = GraphService.db.nodes.get(res.messageId);
        // The user_id isolation column is the normalized form (no @); `from` stays the @-form sender label.
        expect(node.properties.userId).toBe('alice');
        expect(node.properties.from).toBe('@alice');

        // The pre-set mailbox edges carry the normalized user_id too (they bypass upsertNode's default stamp).
        const sentByEdge = GraphService.db.edges.items.find(e => e.source === res.messageId && e.type === 'SENT_BY');
        expect(sentByEdge.properties.userId).toBe('alice');
    });

    test('addMessage accepts durably when a required SENT_TO projection edge is culled (#13891)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const originalLinkNodes = GraphService.linkNodes;

        try {
            GraphService.linkNodes = function(source, target, relationship, weight, properties) {
                if (relationship === 'SENT_TO') {
                    return;
                }

                return originalLinkNodes.call(GraphService, source, target, relationship, weight, properties);
            };

            const res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                return await MailboxService.addMessage({
                    to     : '@bob',
                    subject: 'culled route',
                    body   : 'body'
                });
            });

            expect(res.status).toBe('sent');
            expect(res.projectionStatus).toBe('pending');
            expect(res.messageId).toMatch(/^MESSAGE:/);

            const records = await readWalMessages({dir: messageWalDir});
            expect(records).toHaveLength(1);
            expect(records[0].id).toBe(res.messageId);
            expect(records[0].message.properties.subject).toBe('culled route');
            expect(records[0].routing.to).toBe('@bob');

            const pending = await readPendingMessageWalRecords({dir: messageWalDir});
            expect(pending.map(record => record.id)).toEqual([res.messageId]);
        } finally {
            GraphService.linkNodes = originalLinkNodes;
        }
    });

    test('drainPendingMessageGraphProjections replays pending direct MESSAGE rows idempotently (#13892)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const originalLinkNodes = GraphService.linkNodes;
        let   res;

        try {
            GraphService.linkNodes = function(source, target, relationship, weight, properties) {
                if (relationship === 'SENT_TO') {
                    return;
                }

                return originalLinkNodes.call(GraphService, source, target, relationship, weight, properties);
            };

            res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                return await MailboxService.addMessage({
                    to     : '@bob',
                    subject: 'replay me',
                    body   : 'body'
                });
            });
        } finally {
            GraphService.linkNodes = originalLinkNodes;
        }

        expect(res.projectionStatus).toBe('pending');
        expect((await readPendingMessageWalRecords({dir: messageWalDir, ids: [res.messageId]})).map(record => record.id)).toEqual([res.messageId]);

        const firstDrain = await MailboxService.drainPendingMessageGraphProjections({ids: [res.messageId]});
        expect(firstDrain).toEqual({pending: 1, projected: 1, failed: 0});

        const secondDrain = await MailboxService.drainPendingMessageGraphProjections({ids: [res.messageId]});
        expect(secondDrain).toEqual({pending: 0, projected: 0, failed: 0});

        const sentTo = GraphService.db.edges.items.find(edge =>
            edge.source === res.messageId &&
            edge.type === 'SENT_TO' &&
            edge.target === '@bob'
        );

        expect(sentTo).toBeDefined();
        expect(await readPendingMessageWalRecords({dir: messageWalDir, ids: [res.messageId]})).toHaveLength(0);
    });

    test('#15038 legacy direct WAL replay persists only canonical identities and is idempotent', async () => {
        const
            messageId = 'MESSAGE:legacy-direct-identity-replay',
            sentAt    = new Date().toISOString(),
            record    = {
                id                    : messageId,
                timestamp             : Date.parse(sentAt),
                sentAt,
                graphProjectionVersion: 1,
                message               : {
                    id        : messageId,
                    type      : 'MESSAGE',
                    name      : 'legacy direct identities',
                    properties: {
                        subject     : 'legacy direct identities',
                        bodyText    : 'canonicalize on replay',
                        sentAt,
                        readAt      : null,
                        from        : '@@alice',
                        to          : 'AGENT:@bob',
                        userId      : 'alice',
                        sharedEntity: true
                    }
                },
                routing: {
                    sentBy             : 'AGENT:@alice',
                    to                 : 'bob',
                    senderUserId       : 'alice',
                    broadcastRecipients: []
                }
            };

        await MailboxService._projectMessageWalRecord(record, {pumpWake: false, appendMarker: false});
        await MailboxService._projectMessageWalRecord(record, {pumpWake: false, appendMarker: false});

        const
            storedMessage = JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(messageId).data),
            routingEdges  = GraphService.db.storage.db.prepare(
                "SELECT target, type FROM Edges WHERE source = ? AND type IN ('SENT_BY', 'SENT_TO') ORDER BY type"
            ).all(messageId);

        expect(storedMessage.properties).toMatchObject({from: '@alice', to: '@bob'});
        expect(routingEdges).toEqual([
            {target: '@alice', type: 'SENT_BY'},
            {target: '@bob', type: 'SENT_TO'}
        ]);

        for (const legacyId of ['@@alice', 'AGENT:@alice', 'bob', 'AGENT:@bob']) {
            const row = GraphService.db.storage.db.prepare('SELECT count(*) AS count FROM Nodes WHERE id = ?').get(legacyId);
            expect(row.count).toBe(0);
        }
    });

    test('#15038 legacy direct WAL replay refuses an existing wrong-type sender before writing', async () => {
        GraphService.upsertNode({id: '@alice', type: 'CLASS', name: 'Collision', properties: {}});

        const messageId = 'MESSAGE:wrong-type-direct-replay',
            record      = {
                id                    : messageId,
                timestamp             : Date.now(),
                graphProjectionVersion: 1,
                message               : {
                    id        : messageId,
                    type      : 'MESSAGE',
                    properties: {subject: 'refuse collision', bodyText: 'body', from: 'alice', to: 'bob'}
                },
                routing: {sentBy: 'alice', to: 'bob', broadcastRecipients: []}
            };

        await expect(MailboxService._projectMessageWalRecord(record, {pumpWake: false, appendMarker: false}))
            .rejects.toThrow(/endpoint @alice must be AgentIdentity; found CLASS/);

        expect(GraphService.db.storage.db.prepare('SELECT count(*) AS count FROM Nodes WHERE id = ?').get(messageId).count).toBe(0);
        expect(GraphService.db.storage.db.prepare('SELECT count(*) AS count FROM Edges WHERE source = ?').get(messageId).count).toBe(0);
    });

    test('the drain host\'s repair rebuilds a direct message after graph row loss, and listMessages/getMessage then serve it (#14426, #563)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            return await MailboxService.addMessage({
                to     : '@bob',
                subject: 'repair row loss',
                body   : 'durable body'
            });
        });

        expect(await readPendingMessageWalRecords({dir: messageWalDir, ids: [res.messageId]})).toHaveLength(0);

        GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(res.messageId);
        clearGraphCacheWithoutStorageMutation();

        // The post-marker repair left the read path — the drain host runs it at its cadence
        // (`createMessageGraphIntegrityRepairCadence`, this is its call), and a read that came
        // first serves the page without the lost row rather than rebuilding it.
        const lostInbox = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.listMessages({status: 'all'});
        });
        expect(lostInbox.messages.map(message => message.messageId), 'a read repairs nothing').not.toContain(res.messageId);

        expect(await MailboxService.repairMessageGraphIntegrity({box: 'all'})).toMatchObject({repaired: 1, failed: 0});

        const bobInbox = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.listMessages({status: 'all'});
        });

        expect(bobInbox.messages.map(message => message.messageId)).toContain(res.messageId);

        const repairedMessage = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.getMessage({messageId: res.messageId});
        });

        expect(repairedMessage.subject).toBe('repair row loss');
        expect(repairedMessage.body).toBe('durable body');
        expect(repairedMessage.readAt).toBeNull();

        const repairCheck = await MailboxService.repairMessageGraphIntegrity({ids: [res.messageId]});
        expect(repairCheck).toMatchObject({scanned: 1, intact: 1, repaired: 0, failed: 0});
    });

    test('the drain host\'s repair rebuilds a broadcast whose WHOLE DELIVERED_TO cohort was lost — no prior mark, off the read path (#15369, #563)', async () => {
        // @bob authorizes @alice; @alice broadcasts to AGENT:* (bob + charlie are the immutable
        // send-time audience). Multi-recipient intent proves a whole-cohort repair, not a one-edge
        // special case.
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });
        GraphService.upsertNode({
            id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}
        });

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: 'AGENT:*', subject: 'cohort loss', body: 'durable broadcast'});
        });

        // WAL truth is committed BEFORE we damage the projection — the repair source is real.
        expect(await readPendingMessageWalRecords({dir: messageWalDir, ids: [res.messageId]})).toHaveLength(0);
        expect((await readWalMessages({dir: messageWalDir}))[0].routing.broadcastRecipients).toEqual(['@bob', '@charlie']);

        // TOTAL cohort loss: strip every DELIVERED_TO edge (cache AND storage) while the MESSAGE node,
        // SENT_BY, and SENT_TO → AGENT:* all survive. The count trio (MESSAGE/SENT_BY/SENT_TO) therefore
        // still matches projectedCount, so the pre-fix gate is BLIND — this is the exact silent damage
        // class the read-gate could not see, and the only signal is the zero-DELIVERED_TO broadcast term.
        const removed = damageEdgeProjection(res.messageId, 'DELIVERED_TO');
        expect(removed, 'the broadcast must have had the full two-recipient cohort to lose').toBe(2);
        expect(
            GraphService.db.storage.db.prepare("SELECT COUNT(*) AS c FROM Edges WHERE source = ? AND type = 'DELIVERED_TO'").get(res.messageId).c,
            'storage cohort is truly gone — not a cache-only eviction that self-heals on reload'
        ).toBe(0);

        // NO prior mark. The message stays visible via the surviving SENT_TO → AGENT:* sentinel, so
        // the loss is silent — but the per-recipient DELIVERED_TO cohort (delivery + read-state) is
        // gone. The blind gate once early-returned at scanned:0 and left the cohort broken; the
        // broadcast-cohort term flips the gate and the WAL-backed repair rebuilds it. The repair runs
        // from the drain host at its cadence, not from the read: this is the cadence's call, over an
        // unreadable stray segment it must tolerate.
        const bogusSegment = path.join(messageWalDir, 'message-wal-2001-01-01.jsonl');
        fs.ensureDirSync(bogusSegment);

        try {
            expect(await MailboxService.repairMessageGraphIntegrity({box: 'all'})).toMatchObject({repaired: 1, failed: 0});

            const bobInbox = await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
                return await MailboxService.listMessages({status: 'all'});
            });
            expect(bobInbox.messages.map(message => message.messageId)).toContain(res.messageId);
        } finally {
            fs.removeSync(bogusSegment);
        }

        expect(GraphService.db.storage.db.prepare(`
            SELECT target
              FROM Edges
             WHERE source = ?
               AND type = 'DELIVERED_TO'
             ORDER BY target
        `).all(res.messageId).map(row => row.target)).toEqual(['@bob', '@charlie']);

        // THE discriminating assertion (red-proof confirmed by disabling the new term): a follow-up
        // integrity scan finds the cohort already rebuilt by the cadence's pass. Without the fix that
        // pass never repairs, so this scan reports `repaired: 1` — the exact never-self-heals defect
        // this closes.
        const repairCheck = await MailboxService.repairMessageGraphIntegrity({ids: [res.messageId]});
        expect(repairCheck).toMatchObject({scanned: 1, intact: 1, repaired: 0, failed: 0});
    });

    test('a modern broadcast whose delivery cohort is missing admits no outsider before the drain host\'s repair, and its intended recipients after it', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'}));
        GraphService.upsertNode({id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}});

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: 'AGENT:*', subject: 'cohort membership', body: 'bob and charlie only'})
        );

        // @dave registers AFTER the send: never in the cohort, the outsider every reading must refuse.
        GraphService.upsertNode({id: '@dave', type: 'AgentIdentity', name: 'Dave', properties: {accountType: 'agent'}});

        const
            routingStamp = () => JSON.parse(GraphService.db.storage.db.prepare("SELECT data FROM Edges WHERE source = ? AND type = 'SENT_TO' AND target = 'AGENT:*'").get(res.messageId).data).properties,
            inboxIds     = identity => RequestContextService.run({agentIdentityNodeId: identity}, async () =>
                (await MailboxService.listMessages({box: 'inbox', status: 'all'})).messages.map(message => message.messageId)),
            inboxCount   = identity => RequestContextService.run({agentIdentityNodeId: identity}, async () =>
                (await MailboxService.countMessages({box: 'inbox', status: 'all'})).count);

        expect(routingStamp(), 'the routing edge carries the send-time cohort').toMatchObject({broadcastCohort: 'known', intendedRecipientCount: 2});
        expect(await inboxIds('@bob')).toContain(res.messageId);
        expect(await inboxIds('@dave'), 'an intact cohort never reaches an outsider').not.toContain(res.messageId);

        expect(damageEdgeProjection(res.messageId, 'DELIVERED_TO'), 'the whole two-recipient cohort is lost').toBe(2);

        // The interval before the repair: the damaged broadcast is visible to NOBODY — not to the
        // outsider (a known positive cohort is no legacy broadcast, whatever its edges say) and not
        // yet to its recipients (their edges are what the repair restores).
        expect(await inboxIds('@dave'), 'list: no outsider before the repair').not.toContain(res.messageId);
        expect(await inboxCount('@dave'), 'count: no outsider before the repair').toBe(0);
        expect(await inboxIds('@bob'), 'a recipient waits for the repair').not.toContain(res.messageId);

        expect(await MailboxService.repairMessageGraphIntegrity({box: 'all'})).toMatchObject({repaired: 1, failed: 0, cohortStamped: 0});

        expect(await inboxIds('@bob'), 'the intended recipient recovers the message').toContain(res.messageId);
        expect(await inboxIds('@charlie')).toContain(res.messageId);
        expect(await inboxIds('@dave'), 'the outsider never sees it').not.toContain(res.messageId);
        expect(await inboxCount('@dave')).toBe(0);
    });

    test('a broadcast with no send-time cohort ever recorded keeps its legacy reading — visible to every registered agent — and so does a known zero-audience one', async () => {
        const
            legacyId = 'MESSAGE:legacy-no-cohort-recorded',
            zeroId   = 'MESSAGE:known-zero-audience',
            sentAt   = new Date().toISOString(),
            record   = (id, routing) => ({
                id,
                timestamp             : Date.parse(sentAt),
                sentAt,
                graphProjectionVersion: 1,
                message               : {
                    id,
                    type      : 'MESSAGE',
                    name      : id,
                    properties: {subject: id, bodyText: 'broadcast', sentAt, readAt: null, from: '@alice', to: 'AGENT:*', userId: 'alice', sharedEntity: true}
                },
                routing
            }),
            routingStamp = id => JSON.parse(GraphService.db.storage.db.prepare("SELECT data FROM Edges WHERE source = ? AND type = 'SENT_TO' AND target = 'AGENT:*'").get(id).data).properties;

        // A historical record has no `broadcastRecipients` at all; a modern zero-audience one has `[]`.
        await MailboxService._projectMessageWalRecord(record(legacyId, {sentBy: '@alice', to: 'AGENT:*', senderUserId: 'alice'}), {pumpWake: false, appendMarker: false});
        await MailboxService._projectMessageWalRecord(record(zeroId, {sentBy: '@alice', to: 'AGENT:*', senderUserId: 'alice', broadcastRecipients: []}), {pumpWake: false, appendMarker: false});

        expect(routingStamp(legacyId)).toMatchObject({broadcastCohort: 'legacy-unknown'});
        expect(routingStamp(legacyId).intendedRecipientCount).toBeUndefined();
        expect(routingStamp(zeroId)).toMatchObject({broadcastCohort: 'known', intendedRecipientCount: 0});

        const bob = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => MailboxService.listMessages({box: 'inbox', status: 'all'}));

        expect(bob.messages.map(message => message.messageId)).toEqual(expect.arrayContaining([legacyId, zeroId]));
        expect(bob.totalCount).toBe(2);
    });

    test('a routing edge projected before the cohort stamp is unknown provenance: served to nobody, stamped by the read path\'s gate before the first page a process serves, and by the repair pass as the steady-state fallback', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'}));
        GraphService.upsertNode({id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}});

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: 'AGENT:*', subject: 'pre-stamp routing edge', body: 'projected before the edge carried its cohort'})
        );

        GraphService.upsertNode({id: '@dave', type: 'AgentIdentity', name: 'Dave', properties: {accountType: 'agent'}});

        const
            sqlite       = GraphService.db.storage.db,
            routingStamp = () => JSON.parse(sqlite.prepare("SELECT data FROM Edges WHERE source = ? AND type = 'SENT_TO' AND target = 'AGENT:*'").get(res.messageId).data).properties,
            inboxIds     = identity => RequestContextService.run({agentIdentityNodeId: identity}, async () =>
                (await MailboxService.listMessages({box: 'inbox', status: 'all'})).messages.map(message => message.messageId)),
            inboxCount   = identity => RequestContextService.run({agentIdentityNodeId: identity}, async () =>
                (await MailboxService.countMessages({box: 'inbox', status: 'all'})).count),
            // A projection from before the stamp existed: strip it from storage and the cache.
            stripStamp   = () => {
                sqlite.prepare("UPDATE Edges SET data = json_remove(data, '$.properties.broadcastCohort', '$.properties.intendedRecipientCount') WHERE source = ? AND type = 'SENT_TO' AND target = 'AGENT:*'").run(res.messageId);
                for (const edge of GraphService.db.edges.items.filter(candidate => candidate.source === res.messageId && candidate.type === 'SENT_TO')) {
                    delete edge.properties.broadcastCohort;
                    delete edge.properties.intendedRecipientCount;
                }
                expect(routingStamp().broadcastCohort).toBeUndefined();
            };

        stripStamp();
        expect(damageEdgeProjection(res.messageId, 'DELIVERED_TO')).toBe(2);

        // Unknown provenance is fail-closed: an unstamped edge is no legacy broadcast, so it admits
        // nobody — the outsider least of all — in the list and in the count.
        expect(await inboxIds('@dave'), 'unknown is not legacy').not.toContain(res.messageId);
        expect(await inboxCount('@dave')).toBe(0);

        // A fresh process meets this projection through the read path's gate: before its first page
        // is served, the edge is stamped from the cohort the marker index recorded — so the outsider
        // is refused before the first repair, and the recipient waits for it.
        MailboxService._resetBroadcastCohortStampGate();
        expect(await inboxIds('@dave'), 'the gate stamped it before serving').not.toContain(res.messageId);
        expect(routingStamp()).toMatchObject({broadcastCohort: 'known', intendedRecipientCount: 2});
        expect(await inboxCount('@dave')).toBe(0);
        expect(await inboxIds('@bob'), 'the recipient waits for the repair').not.toContain(res.messageId);

        expect(await MailboxService.repairMessageGraphIntegrity({box: 'all'})).toMatchObject({repaired: 1, failed: 0, cohortStamped: 0});
        expect(await inboxIds('@bob')).toContain(res.messageId);
        expect(await inboxIds('@dave')).not.toContain(res.messageId);

        // The steady-state fallback: an edge that loses its stamp with the gate long settled admits
        // nobody meanwhile, and the next pass stamps it and restores the cohort in one go.
        stripStamp();
        expect(damageEdgeProjection(res.messageId, 'DELIVERED_TO')).toBe(2);
        expect(await inboxIds('@dave'), 'no outsider between passes either').not.toContain(res.messageId);
        expect(await MailboxService.repairMessageGraphIntegrity({box: 'all'})).toMatchObject({cohortStamped: 1, cohortStampFailed: 0, repaired: 1, failed: 0});
        expect(routingStamp()).toMatchObject({broadcastCohort: 'known', intendedRecipientCount: 2});
        expect(await inboxIds('@bob')).toContain(res.messageId);
        expect(await inboxIds('@dave')).not.toContain(res.messageId);
    });

    test('#1935: a message\'s own AGENT:* routing edge is read through its source, never by walking every broadcast', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'}));

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: 'AGENT:*', subject: 'own-edge plan', body: 'read by source'}));

        const
            sqlite   = GraphService.db.storage.db,
            prepare  = sqlite.prepare,
            executed = [],
            planOf   = (sql, ...params) => prepare.call(sqlite, `EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail).join('\n');

        // a routing edge projected before its cohort stamp, so the read path's gate stamps it and reads it back
        prepare.call(sqlite, "UPDATE Edges SET data = json_remove(data, '$.properties.broadcastCohort', '$.properties.intendedRecipientCount') WHERE source = ? AND type = 'SENT_TO' AND target = 'AGENT:*'").run(res.messageId);
        for (const edge of GraphService.db.edges.items.filter(candidate => candidate.source === res.messageId && candidate.type === 'SENT_TO')) {
            delete edge.properties.broadcastCohort;
            delete edge.properties.intendedRecipientCount;
        }

        sqlite.prepare = sql => {
            executed.push(sql);
            return prepare.call(sqlite, sql)
        };

        try {
            getWakeDeliverySeries({});
            MailboxService._resetBroadcastCohortStampGate();
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => MailboxService.listMessages({box: 'inbox', status: 'all'}));
        } finally {
            delete sqlite.prepare
        }

        const seriesSql = executed.filter(sql => sql.includes("s.target = 'AGENT:*'")),
              stampSql  = executed.find(sql => sql.includes('AS cohort FROM Edges'));

        expect(seriesSql).toHaveLength(2);
        for (const sql of seriesSql) expect(planOf(sql)).toContain('SEARCH s USING INDEX idx_edges_source (source=?)');
        expect(planOf(stampSql, res.messageId)).toContain('USING INDEX idx_edges_source (source=?)');
    });

    test('#1958: a repair pass finds each projected id\'s MESSAGE node by its key, never by walking idx_nodes_label', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'}));

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: '@bob', subject: 'label plan', body: 'found by its key'}));

        const
            sqlite   = GraphService.db.storage.db,
            prepare  = sqlite.prepare,
            executed = [];

        prepare.call(sqlite, 'DELETE FROM Nodes WHERE id = ?').run(res.messageId);
        clearGraphCacheWithoutStorageMutation();

        sqlite.prepare = sql => {
            executed.push(sql);
            return prepare.call(sqlite, sql)
        };

        let summary;

        try {
            summary = await MailboxService.repairMessageGraphIntegrity({box: 'all'});
        } finally {
            delete sqlite.prepare
        }

        // Without planner stats an id list of five or more loses to the label index, so the plan is read
        // at the chunk size a live pass sends, not at this store's few ids
        const
            labelSql = executed.find(sql => /FROM Nodes\s+WHERE id IN \(/.test(sql) && sql.includes("'$.label') = 'MESSAGE'")),
            chunk    = Array(SQLITE_IN_CLAUSE_BATCH_SIZE).fill(res.messageId),
            plan     = prepare.call(sqlite, `EXPLAIN QUERY PLAN ${labelSql.replace(/IN \([?, ]+\)/, `IN (${chunk.map(() => '?').join(', ')})`)}`)
                .all(...chunk).map(row => row.detail).join('\n');

        expect(summary, 'the lost node is still found and rebuilt').toMatchObject({repaired: 1, failed: 0});
        expect(plan).toContain('(id=?)');
        expect(plan).not.toContain('idx_nodes_label');
    });

    test('a broadcast whose cohort cannot be classified — no marker, no readable WAL record — stays unknown after the gate: served to nobody, never read as legacy', async () => {
        const unknownId = 'MESSAGE:broadcast-of-unknown-provenance';

        GraphService.upsertNode({id: unknownId, type: 'MESSAGE', name: 'unknown provenance', properties: {subject: 'unknown provenance', readAt: null, sentAt: new Date().toISOString()}});
        GraphService.linkNodes(unknownId, '@alice', 'SENT_BY', 1, {});
        GraphService.linkNodes(unknownId, 'AGENT:*', 'SENT_TO', 1, {});

        MailboxService._resetBroadcastCohortStampGate();

        const bob = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () => MailboxService.listMessages({box: 'inbox', status: 'all'}));

        expect(bob.messages.map(message => message.messageId), 'unknown provenance is served to nobody').not.toContain(unknownId);
        expect(bob.totalCount).toBe(0);
        expect(JSON.parse(GraphService.db.storage.db.prepare("SELECT data FROM Edges WHERE source = ? AND type = 'SENT_TO'").get(unknownId).data).properties.broadcastCohort, 'the gate left it unclassified').toBeUndefined();
    });

    test('a repair pass costs each candidate its own edges, not every cached edge or a hub reload, and turns the loop between candidates', async () => {
        // Intact candidates do no I/O, so nothing but an explicit turn lets the loop run between them.
        GraphService.upsertNode({id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}});

        const messageIds = [];

        for (let i = 0; i < 3; i++) {
            const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                return await MailboxService.addMessage({to: 'AGENT:*', subject: `drain candidate ${i}`, body: 'intact broadcast'});
            });

            messageIds.push(res.messageId);
        }

        const db       = GraphService.db,
              hubs     = ['@alice', '@bob', '@charlie', 'AGENT:*'],
              hubLoads = new Map(hubs.map(id => [id, 0])),
              turns    = [];

        let itemsReads = 0,
            measuring  = false,
            lastTurn   = null;

        // `items` is an accessor on the store's prototype chain; shadow it on this instance only.
        let owner = db.edges;
        while (owner && !Object.getOwnPropertyDescriptor(owner, 'items')) owner = Object.getPrototypeOf(owner);
        const itemsDescriptor = Object.getOwnPropertyDescriptor(owner, 'items'),
              ownItems        = owner === db.edges;

        Object.defineProperty(db.edges, 'items', {
            configurable: true,
            get() {
                if (measuring) itemsReads++;
                return itemsDescriptor.get.call(this)
            },
            set(value) {
                itemsDescriptor.set.call(this, value)
            }
        });

        const getAdjacentNodes = db.getAdjacentNodes;

        db.getAdjacentNodes = function(nodeId, direction, ...rest) {
            if (measuring && hubLoads.has(nodeId)) hubLoads.set(nodeId, hubLoads.get(nodeId) + 1);

            // Each candidate's check opens with its message's outbound load: schedule a turn marker
            // there, and read at the next candidate whether the loop ran it in between.
            if (measuring && direction === 'outbound' && messageIds.includes(nodeId)) {
                if (lastTurn) turns.push(lastTurn.ran);
                lastTurn = {ran: false};
                const marker = lastTurn;
                setImmediate(() => {marker.ran = true});
            }

            return getAdjacentNodes.call(this, nodeId, direction, ...rest)
        };

        let summary;

        try {
            measuring = true;
            summary   = await MailboxService.repairMessageGraphIntegrity({ids: messageIds});
        } finally {
            measuring = false;
            delete db.getAdjacentNodes;
            ownItems ? Object.defineProperty(db.edges, 'items', itemsDescriptor) : delete db.edges.items;
        }

        expect(summary).toMatchObject({scanned: 3, intact: 3, repaired: 0, failed: 0});
        expect(itemsReads, 'no step of the pass copies every cached edge').toBe(0);
        hubs.forEach(id => expect(hubLoads.get(id), `${id} is cached; its adjacency is not rebuilt per candidate`).toBe(0));
        expect(turns, 'the loop turns between every pair of candidates').toEqual([true, true]);
    });

    test('a legitimate zero-audience broadcast stays converged across repeated lists (#16767)', async () => {
        GraphService.removeNodes(['@bob']);

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({
                to     : 'AGENT:*',
                subject: 'zero audience',
                body   : 'legitimate single-resident broadcast'
            });
        });
        const [record] = await readWalMessages({dir: messageWalDir});

        expect(record.id).toBe(res.messageId);
        expect(record.routing.broadcastRecipients).toEqual([]);
        expect(GraphService.db.storage.db.prepare(`
            SELECT COUNT(*) AS count
              FROM Edges
             WHERE source = ?
               AND type = 'DELIVERED_TO'
        `).get(res.messageId).count).toBe(0);

        const bogusSegment = path.join(messageWalDir, 'message-wal-2001-01-01.jsonl');
        const reads        = instrumentMessageWalPayloadReads();
        fs.ensureDirSync(bogusSegment);

        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                const outbox = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                    return await MailboxService.listMessages({box: 'outbox', status: 'all'});
                });
                expect(outbox.messages.map(message => message.messageId)).toContain(res.messageId);
            }

            // Known zero lives in the compact projection marker. Neither the first nor second
            // list reopens an accepted payload, and the corrupt unrelated segment stays untouched.
            expect(reads.getCount()).toBe(0);
        } finally {
            reads.restore();
            fs.removeSync(bogusSegment);
        }
    });

    test('a historical broadcast without cohort evidence receives one durable compatibility disposition (#16767)', async () => {
        GraphService.removeNodes(['@bob']);

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({
                to     : 'AGENT:*',
                subject: 'legacy audience',
                body   : 'accepted before cohort markers'
            });
        });
        const [record]    = await readWalMessages({dir: messageWalDir});
        const segmentKey  = record.segmentKey;
        const payloadPath = path.join(messageWalDir, `message-wal-${segmentKey}.jsonl`);
        const markerPath  = path.join(messageWalDir, `message-wal-${segmentKey}.graph.jsonl`);

        delete record.routing.broadcastRecipients;
        fs.writeFileSync(payloadPath, `${JSON.stringify(record)}\n`, 'utf8');

        const originalMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8').trim());
        delete originalMarker.broadcastCohort;
        fs.writeFileSync(markerPath, `${JSON.stringify(originalMarker)}\n`, 'utf8');

        const bogusSegment = path.join(messageWalDir, 'message-wal-2001-01-01.jsonl');
        const reads        = instrumentMessageWalPayloadReads();
        fs.ensureDirSync(bogusSegment);

        try {
            // The read path opens no WAL payload at all; the disposition is the drain host's repair
            // pass (`createMessageGraphIntegrityRepairCadence`'s call), run here by hand.
            const first = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                return await MailboxService.listMessages({box: 'outbox', status: 'all'});
            });
            expect(first.messages.map(message => message.messageId)).toContain(res.messageId);
            expect(reads.getCount(), 'a list reads no payload').toBe(0);

            await MailboxService.repairMessageGraphIntegrity({box: 'all'});
            expect(reads.getCount(), 'the first pass reads the accepted payload once').toBe(1);

            const markerEntries = fs.readFileSync(markerPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
            expect(markerEntries.at(-1).broadcastCohort).toEqual({disposition: 'legacy-unknown'});

            await MailboxService.repairMessageGraphIntegrity({box: 'all'});
            const second = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                return await MailboxService.listMessages({box: 'outbox', status: 'all'});
            });
            expect(second.messages.map(message => message.messageId)).toContain(res.messageId);
            expect(reads.getCount(), 'the second pass must consume the compatibility marker, not reread WAL').toBe(1);
        } finally {
            reads.restore();
            fs.removeSync(bogusSegment);
        }
    });

    test('a global discrepancy outside the caller view does not consume the bounded repair window (#16767)', async () => {
        GraphService.upsertNode({
            id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}
        });
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: '@bob', subject: 'bob only', body: 'unrelated to charlie'});
        });
        expect(damageEdgeProjection(res.messageId, 'SENT_BY')).toBe(1);

        // Simulate a marker from before routing metadata was persisted. The first unrelated list may perform the one-time indexed
        // route migration read; the enriched marker must make every later unrelated list payload-free.
        const markerPath = fs.readdirSync(messageWalDir)
            .map(name => path.join(messageWalDir, name))
            .find(filePath => filePath.endsWith('.graph.jsonl'));
        const markerEntry = JSON.parse(fs.readFileSync(markerPath, 'utf8').trim());
        delete markerEntry.mailboxRouting;
        fs.writeFileSync(markerPath, `${JSON.stringify(markerEntry)}\n`, 'utf8');

        const bogusSegment = path.join(messageWalDir, 'message-wal-2001-01-01.jsonl');
        const reads        = instrumentMessageWalPayloadReads();
        fs.ensureDirSync(bogusSegment);

        try {
            const repair = await MailboxService.repairMessageGraphIntegrity({
                target: '@charlie', box: 'inbox', limit: 1
            });

            expect(repair).toMatchObject({
                candidateCount: 1, matchedCandidateCount: 0, scanned: 0, repaired: 0, failed: 0
            });
            expect(reads.getCount()).toBe(1);

            const charlieInbox = await RequestContextService.run({agentIdentityNodeId: '@charlie'}, async () => {
                return await MailboxService.listMessages({status: 'all'});
            });
            expect(charlieInbox.messages).toEqual([]);
            expect(reads.getCount(), 'route migration must retire the unrelated candidate WAL tax').toBe(1);
        } finally {
            reads.restore();
            fs.removeSync(bogusSegment);
        }
    });

    test('a route-marker append failure remains an observable residual, never a list failure or repeated WAL tax (#16767)', async () => {
        GraphService.upsertNode({
            id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}
        });
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: '@bob', subject: 'marker append failure', body: 'bounded'});
        });
        expect(damageEdgeProjection(res.messageId, 'SENT_BY')).toBe(1);

        const markerPath = fs.readdirSync(messageWalDir)
            .map(name => path.join(messageWalDir, name))
            .find(filePath => filePath.endsWith('.graph.jsonl'));
        const markerEntry = JSON.parse(fs.readFileSync(markerPath, 'utf8').trim());
        delete markerEntry.mailboxRouting;
        fs.writeFileSync(markerPath, `${JSON.stringify(markerEntry)}\n`, 'utf8');

        const originalAppendFile = fsPromises.appendFile,
            reads                = instrumentMessageWalPayloadReads();

        fsPromises.appendFile = async (filePath, ...args) => {
            if (String(filePath).endsWith('.graph.jsonl')) throw new Error('injected marker EIO');
            return originalAppendFile(filePath, ...args)
        };

        try {
            const first = await MailboxService.repairMessageGraphIntegrity({
                target: '@charlie', box: 'inbox', limit: 1
            });
            expect(first).toMatchObject({
                candidateCount       : 1,
                matchedCandidateCount: 0,
                scanned              : 0,
                failed               : 0,
                compatibility        : {persistenceFailed: 1}
            });
            expect(reads.getCount()).toBe(1);

            const second = await MailboxService.repairMessageGraphIntegrity({
                target: '@charlie', box: 'inbox', limit: 1
            });
            expect(second).toMatchObject({
                candidateCount       : 1,
                matchedCandidateCount: 0,
                scanned              : 0,
                failed               : 0,
                compatibility        : {cached: 1, persistenceFailed: 0}
            });
            expect(reads.getCount(), 'the immutable in-process route cache bounds a failed append').toBe(1);
        } finally {
            fsPromises.appendFile = originalAppendFile;
            reads.restore();
        }
    });

    test('an unreadable candidate segment backs off until its payload signature changes (#16767)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: '@bob', subject: 'unreadable candidate', body: 'retry on change'});
        });
        expect(damageEdgeProjection(res.messageId, 'SENT_BY')).toBe(1);

        const [record]  = await readWalMessages({dir: messageWalDir}),
            payloadPath = path.join(messageWalDir, `message-wal-${record.segmentKey}.jsonl`),
            payloadText = fs.readFileSync(payloadPath, 'utf8'),
            reads       = instrumentMessageWalPayloadReads();

        fs.removeSync(payloadPath);
        fs.ensureDirSync(payloadPath);

        try {
            const first = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(first).toMatchObject({
                candidateCount          : 1, matchedCandidateCount: 1, scanned: 0,
                unreadableCandidateCount: 1, deferredUnreadableCandidateCount: 0
            });
            expect(reads.getCount()).toBe(1);

            const second = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(second).toMatchObject({
                candidateCount          : 1, matchedCandidateCount: 1, scanned: 0,
                unreadableCandidateCount: 1, deferredUnreadableCandidateCount: 1
            });
            expect(reads.getCount(), 'unchanged unreadable payload must stay behind backoff').toBe(1);

            fs.removeSync(payloadPath);
            fs.writeFileSync(payloadPath, payloadText, 'utf8');

            const third = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(third).toMatchObject({
                candidateCount: 1, matchedCandidateCount: 1, scanned: 1,
                repaired      : 1, failed: 0, unreadableCandidateCount: 0
            });
            expect(reads.getCount(), 'file-kind/signature change must retry immediately').toBe(2);
        } finally {
            reads.restore();
            if (fs.existsSync(payloadPath) && fs.statSync(payloadPath).isDirectory()) {
                fs.removeSync(payloadPath);
                fs.writeFileSync(payloadPath, payloadText, 'utf8');
            }
        }
    });

    test('an unreadable candidate is retried after its durable marker leaves and re-enters the index (#16767)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: '@bob', subject: 'marker generation', body: 'prune stale cooldown'});
        });
        expect(damageEdgeProjection(res.messageId, 'SENT_BY')).toBe(1);

        const [record]  = await readWalMessages({dir: messageWalDir}),
            payloadPath = path.join(messageWalDir, `message-wal-${record.segmentKey}.jsonl`),
            markerPath  = path.join(messageWalDir, `message-wal-${record.segmentKey}.graph.jsonl`),
            payloadText = fs.readFileSync(payloadPath, 'utf8'),
            markerText  = fs.readFileSync(markerPath, 'utf8'),
            reads       = instrumentMessageWalPayloadReads();

        // Keep the payload generation stable and unreadable for this id while removing only the
        // durable projection marker. The empty marker population must retire its old cooldown.
        fs.writeFileSync(payloadPath, '', 'utf8');

        try {
            const first = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(first).toMatchObject({scanned: 0, unreadableCandidateCount: 1});
            expect(reads.getCount()).toBe(1);

            fs.removeSync(markerPath);
            const absent = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(absent).toMatchObject({candidateCount: 0, scanned: 0});

            fs.writeFileSync(markerPath, markerText, 'utf8');
            const restored = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(restored).toMatchObject({
                candidateCount          : 1, scanned: 0,
                unreadableCandidateCount: 1, deferredUnreadableCandidateCount: 0
            });
            expect(reads.getCount(), 'a marker generation change must retire stale candidate state').toBe(2);
        } finally {
            reads.restore();
            fs.writeFileSync(payloadPath, payloadText, 'utf8');
            fs.writeFileSync(markerPath, markerText, 'utf8');
        }
    });

    test('ordinary active-segment growth does not wake an older unreadable candidate (#16767)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: '@bob', subject: 'missing row', body: 'append-safe backoff'});
        });
        expect(damageEdgeProjection(res.messageId, 'SENT_BY')).toBe(1);

        const [record]      = await readWalMessages({dir: messageWalDir}),
            payloadPath     = path.join(messageWalDir, `message-wal-${record.segmentKey}.jsonl`),
            replacementPath = `${payloadPath}.replacement`,
            payloadText     = fs.readFileSync(payloadPath, 'utf8'),
            reads           = instrumentMessageWalPayloadReads();

        // Truncate in place so the marker survives but its indexed accepted row is absent.
        fs.writeFileSync(payloadPath, '', 'utf8');

        try {
            const first = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(first).toMatchObject({scanned: 0, unreadableCandidateCount: 1});
            expect(reads.getCount()).toBe(1);

            // A different accepted-looking row grows the same inode. It cannot repair the older
            // id, so the cooldown must survive this ordinary active-day append.
            const unrelated = {
                ...record,
                id     : 'MESSAGE:unrelated-append',
                message: {...record.message, id: 'MESSAGE:unrelated-append'}
            };
            fs.appendFileSync(payloadPath, `${JSON.stringify(unrelated)}\n`, 'utf8');

            const second = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(second).toMatchObject({
                scanned: 0, unreadableCandidateCount: 1, deferredUnreadableCandidateCount: 1
            });
            expect(reads.getCount(), 'monotonic segment growth must not defeat the backoff').toBe(1);

            fs.writeFileSync(replacementPath, payloadText, 'utf8');
            fs.renameSync(replacementPath, payloadPath);

            const third = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(third).toMatchObject({scanned: 1, repaired: 1, failed: 0});
            expect(reads.getCount(), 'inode replacement must retry immediately').toBe(2);
        } finally {
            reads.restore();
            fs.removeSync(replacementPath);
            fs.removeSync(payloadPath);
            fs.writeFileSync(payloadPath, payloadText, 'utf8');
        }
    });

    test('an equal-size in-place payload correction wakes an unreadable candidate immediately (#16767)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: '@bob', subject: 'same-size correction', body: 'mtime is evidence'});
        });
        expect(damageEdgeProjection(res.messageId, 'SENT_BY')).toBe(1);

        const [record]    = await readWalMessages({dir: messageWalDir}),
            payloadPath   = path.join(messageWalDir, `message-wal-${record.segmentKey}.jsonl`),
            payloadText   = fs.readFileSync(payloadPath, 'utf8'),
            replacementId = 'MESSAGE:00000000-0000-4000-8000-000000000000',
            missingText   = payloadText.split(res.messageId).join(replacementId),
            originalStat  = fs.statSync(payloadPath),
            reads         = instrumentMessageWalPayloadReads();

        expect(replacementId.length).toBe(res.messageId.length);
        expect(Buffer.byteLength(missingText)).toBe(Buffer.byteLength(payloadText));
        fs.writeFileSync(payloadPath, missingText, 'utf8');

        try {
            const first = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(first).toMatchObject({scanned: 0, unreadableCandidateCount: 1});
            expect(reads.getCount()).toBe(1);

            fs.writeFileSync(payloadPath, payloadText, 'utf8');
            const changedTime = new Date(Date.now() + 2000);
            fs.utimesSync(payloadPath, changedTime, changedTime);

            const correctedStat = fs.statSync(payloadPath);
            expect(correctedStat.ino).toBe(originalStat.ino);
            expect(correctedStat.size).toBe(originalStat.size);

            const second = await MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            expect(second).toMatchObject({scanned: 1, repaired: 1, failed: 0});
            expect(reads.getCount(), 'changed evidence at equal size must bypass the cooldown').toBe(2);
        } finally {
            reads.restore();
            fs.writeFileSync(payloadPath, payloadText, 'utf8');
        }
    });

    test('concurrent same-id repairs await one projection mutation (#16767)', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const res = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: '@bob', subject: 'single flight', body: 'one writer'});
        });
        expect(damageEdgeProjection(res.messageId, 'SENT_BY')).toBe(1);

        const originalProject = MailboxService._projectMessageWalRecord,
            originalReadFile  = fsPromises.readFile;
        let   projectCalls = 0,
            payloadReads   = 0,
            releasePayloadRead,
            announceReadEntered;
        const payloadReadGate = new Promise(resolve => {
            releasePayloadRead = resolve;
        });
        const readEntered = new Promise(resolve => {
            announceReadEntered = resolve;
        });

        fsPromises.readFile = async (filePath, ...args) => {
            if (/message-wal-\d{4}-\d{2}-\d{2}\.jsonl$/.test(String(filePath))) {
                payloadReads++;
                announceReadEntered();
                await payloadReadGate;
            }
            return originalReadFile(filePath, ...args)
        };

        MailboxService._projectMessageWalRecord = async function(record, options) {
            projectCalls++;
            return originalProject.call(this, record, options)
        };

        try {
            const first  = MailboxService.repairMessageGraphIntegrity({target: '@bob', box: 'inbox', limit: 1});
            const second = MailboxService.repairMessageGraphIntegrity({target: '@bob', box: 'inbox', limit: 1});

            await readEntered;
            // No wait, and no assertion. Both callers pass the SAME `target` rather than ids, so
            // both route through `getMailboxGraphProjectionRepairCandidates()` — whose coalescing
            // promise is process-wide rather than keyed (`MailboxService.mjs:1573`), and which the
            // id path skips entirely (`:2705`, `idFilter ? null : await …`). These two are therefore
            // already joined UPSTREAM of the segment load, and caller two cannot reach its decision
            // independently of caller one. A turn budget here had nothing to synchronise.
            //
            // The assertion that used to sit here was a strictly weaker form of the exact-count
            // check below — "one read so far" versus "one read in total" — and measured at zero
            // turns with the single-flight disabled, that check still fails. Detection never lived
            // here either.
            releasePayloadRead();

            const results = await Promise.all([first, second]);
            expect(projectCalls).toBe(1);
            expect(payloadReads, 'record loading and mutation must share the single-flight pipeline').toBe(1);
            expect(results.map(item => item.repaired).sort()).toEqual([0, 1]);
            expect(results.map(item => item.coalescedCandidateCount).sort()).toEqual([0, 1]);
            expect(results.every(item => item.failed === 0)).toBe(true);
        } finally {
            releasePayloadRead();
            fsPromises.readFile = originalReadFile;
            MailboxService._projectMessageWalRecord = originalProject;
        }
    });

    test('concurrent global and explicit repairs share one physical segment load (#16767)', async () => {
        GraphService.upsertNode({
            id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}
        });
        for (const recipient of ['@bob', '@charlie']) {
            await RequestContextService.run({agentIdentityNodeId: recipient}, async () => {
                await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
            });
        }

        const [bobMessage, charlieMessage] = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await Promise.all([
                MailboxService.addMessage({to: '@bob', subject: 'segment one', body: 'global path'}),
                MailboxService.addMessage({to: '@charlie', subject: 'segment two', body: 'explicit path'})
            ])
        });
        expect(damageEdgeProjection(bobMessage.messageId, 'SENT_BY')).toBe(1);
        expect(damageEdgeProjection(charlieMessage.messageId, 'SENT_BY')).toBe(1);

        const originalProject = MailboxService._projectMessageWalRecord,
            originalReadFile  = fsPromises.readFile;
        let   projectCalls = 0,
            payloadReads   = 0,
            releasePayloadRead,
            announceReadEntered;
        const payloadReadGate = new Promise(resolve => {
            releasePayloadRead = resolve;
        });
        const readEntered = new Promise(resolve => {
            announceReadEntered = resolve;
        });

        fsPromises.readFile = async (filePath, ...args) => {
            if (/message-wal-\d{4}-\d{2}-\d{2}\.jsonl$/.test(String(filePath))) {
                payloadReads++;
                announceReadEntered();
                await payloadReadGate;
            }
            return originalReadFile(filePath, ...args)
        };

        MailboxService._projectMessageWalRecord = async function(record, options) {
            projectCalls++;
            return originalProject.call(this, record, options)
        };

        try {
            // Baseline BEFORE either caller starts. The tallies are monotonic for the process, so
            // absolute readings would carry every segment load this suite already performed.
            const loadBaseline = readMessageWalSegmentLoadObservations();
            const globalRepair = MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            const explicitRepair = MailboxService.repairMessageGraphIntegrity({
                ids: [charlieMessage.messageId], limit: 1
            });

            await readEntered;
            // A RENDEZVOUS, not a budget. Unlike the same-target pair above, these two callers
            // DIVERGE before the join: the global path awaits the coalescing candidate scan while
            // the explicit-ids path skips it, so caller two's arrival is not coupled to caller one's.
            // Waiting a fixed number of turns for it is a budget standing in for a condition; this
            // waits for the condition. A timeout here means the second caller genuinely never
            // reached the decision, never that it was slow.
            await waitForObservedCount(
                () => readMessageWalSegmentLoadObservations().decisions - loadBaseline.decisions,
                2,
                'both repair callers to reach the segment-load join decision'
            );
            // Assert the JOIN, not the read count. Measured, and the reason this is not
            // `expect(payloadReads).toBe(1)` here: the decision lands strictly before any read it
            // opens has registered, so a read-count check at this point reads 1 whether the second
            // caller joined or opened its own, and passes vacuously with single-flight broken. The
            // read count is a proxy for joining and it resolves late; the join tally is the fact
            // itself, final in the same synchronous block as the decision.
            expect(readMessageWalSegmentLoadObservations().joins - loadBaseline.joins,
                'the second caller must JOIN the in-flight load rather than open its own').toBe(1);
            releasePayloadRead();

            const results = await Promise.all([globalRepair, explicitRepair]);
            expect(payloadReads, 'different ids in one segment must join before either read completes').toBe(1);
            // One decision per caller is the assumption the rendezvous rests on. If either path ever
            // spans a second segment, the wait above could be satisfied by one caller alone and
            // silently decay back into a race — this pins it so that says so instead.
            expect(readMessageWalSegmentLoadObservations().decisions - loadBaseline.decisions,
                'the rendezvous assumes exactly one join decision per caller').toBe(2);
            expect(projectCalls).toBe(2);
            expect(results.map(item => item.repaired)).toEqual([1, 1]);
            expect(results.every(item => item.failed === 0)).toBe(true);
        } finally {
            releasePayloadRead();
            fsPromises.readFile = originalReadFile;
            MailboxService._projectMessageWalRecord = originalProject;
        }
    });

    test('a marker-cohort change starts a new segment-load generation (#16767)', async () => {
        GraphService.upsertNode({
            id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}
        });
        for (const recipient of ['@bob', '@charlie']) {
            await RequestContextService.run({agentIdentityNodeId: recipient}, async () => {
                await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
            });
        }

        const bobMessage = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: '@bob', subject: 'old marker cohort', body: 'first load'});
        });
        const charlieMessage = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({to: '@charlie', subject: 'new marker cohort', body: 'second load'});
        });
        expect(damageEdgeProjection(bobMessage.messageId, 'SENT_BY')).toBe(1);
        expect(damageEdgeProjection(charlieMessage.messageId, 'SENT_BY')).toBe(1);

        const markerPath = fs.readdirSync(messageWalDir)
                .map(name => path.join(messageWalDir, name))
                .find(filePath => filePath.endsWith('.graph.jsonl')),
            markerText   = fs.readFileSync(markerPath, 'utf8'),
            markerLines  = markerText.trim().split('\n'),
            oldCohort    = markerLines.filter(line => JSON.parse(line).id !== charlieMessage.messageId);

        expect(oldCohort.length).toBe(markerLines.length - 1);
        fs.writeFileSync(markerPath, `${oldCohort.join('\n')}\n`, 'utf8');

        const originalReadFile = fsPromises.readFile;
        let   payloadReads     = 0,
            releasePayloadRead,
            announceReadEntered;
        const payloadReadGate = new Promise(resolve => {
            releasePayloadRead = resolve;
        });
        const readEntered = new Promise(resolve => {
            announceReadEntered = resolve;
        });

        fsPromises.readFile = async (filePath, ...args) => {
            if (/message-wal-\d{4}-\d{2}-\d{2}\.jsonl$/.test(String(filePath))) {
                payloadReads++;
                announceReadEntered();
                await payloadReadGate;
            }
            return originalReadFile(filePath, ...args)
        };

        try {
            const oldGeneration = MailboxService.repairMessageGraphIntegrity({
                target: '@bob', box: 'inbox', limit: 1
            });
            await readEntered;

            // The payload is unchanged. Only its durable marker cohort grows while generation one
            // is parked in readFile; generation two must not join the old cohort-filtered result.
            fs.writeFileSync(markerPath, markerText, 'utf8');
            const newGeneration = MailboxService.repairMessageGraphIntegrity({
                ids: [charlieMessage.messageId], limit: 1
            });

            await waitForObservedCount(
                () => payloadReads, 2,
                'the new marker cohort to open its own physical segment read'
            );
            expect(payloadReads, 'a marker-only cohort change needs an independent segment result').toBe(2);
            releasePayloadRead();

            const results = await Promise.all([oldGeneration, newGeneration]);
            expect(results.map(item => item.repaired)).toEqual([1, 1]);
            expect(results.every(item => item.failed === 0)).toBe(true);
        } finally {
            releasePayloadRead();
            fsPromises.readFile = originalReadFile;
            fs.writeFileSync(markerPath, markerText, 'utf8');
        }
    });

    test('bounded repair advances past a persistent failed candidate instead of starving the next id (#16767)', async () => {
        GraphService.upsertNode({
            id: '@cursor-bob', type: 'AgentIdentity', name: 'Cursor Bob', properties: {accountType: 'agent'}
        });
        await RequestContextService.run({agentIdentityNodeId: '@cursor-bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const ids = [];
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            ids.push((await MailboxService.addMessage({to: '@cursor-bob', subject: 'first', body: 'fails'})).messageId);
            ids.push((await MailboxService.addMessage({to: '@cursor-bob', subject: 'second', body: 'must advance'})).messageId);
        });
        ids.forEach(id => expect(damageEdgeProjection(id, 'SENT_BY')).toBe(1));

        const originalProject = MailboxService._projectMessageWalRecord,
            reads             = instrumentMessageWalPayloadReads();
        MailboxService._projectMessageWalRecord = async function(record, options) {
            if (record.id === ids[0]) throw new Error('deterministic first-candidate failure');
            return await originalProject.call(this, record, options)
        };

        try {
            const first = await MailboxService.repairMessageGraphIntegrity({
                target: '@cursor-bob', box: 'inbox', limit: 1
            });
            expect(first).toMatchObject({
                candidateCount: 2, matchedCandidateCount: 2, scanned: 1, repaired: 0, failed: 1,
                cursorStart   : 0, cursorNext: 1
            });

            const second = await MailboxService.repairMessageGraphIntegrity({
                target: '@cursor-bob', box: 'inbox', limit: 1
            });
            expect(second).toMatchObject({
                candidateCount              : 2, matchedCandidateCount: 2, scanned: 1, repaired: 1, failed: 0,
                deferredFailedCandidateCount: 1, cursorStart: 0, cursorNext: 0
            });

            const third = await MailboxService.repairMessageGraphIntegrity({
                target: '@cursor-bob', box: 'inbox', limit: 1
            });
            expect(third).toMatchObject({
                candidateCount              : 1, matchedCandidateCount: 1, scanned: 0, repaired: 0, failed: 0,
                deferredFailedCandidateCount: 1
            });

            const explicitRetry = await MailboxService.repairMessageGraphIntegrity({ids: [ids[0]], limit: 1});
            expect(explicitRetry).toMatchObject({scanned: 1, repaired: 0, failed: 1});
            expect(reads.getCount(), 'cooldown + explicit retry must reuse the immutable accepted record').toBe(2);

            expect(GraphService.db.storage.db.prepare(`
                SELECT COUNT(*) AS count
                  FROM Edges
                 WHERE source = ?
                   AND type = 'SENT_BY'
            `).get(ids[0]).count).toBe(0);
            expect(GraphService.db.storage.db.prepare(`
                SELECT COUNT(*) AS count
                  FROM Edges
                 WHERE source = ?
                   AND type = 'SENT_BY'
            `).get(ids[1]).count).toBe(1);
        } finally {
            reads.restore();
            MailboxService._projectMessageWalRecord = originalProject;
        }
    });

    test('a healthy DB of a DM + an INTACT broadcast reports no gap — the fix does NOT false-positive on DMs (#15369)', async () => {
        // The trap the fix must avoid (flagged by @neo-opus-ada): `deliveredToCount < projectedCount`
        // false-positives on any DM, forcing a full WAL scan every list. The precise term (a broadcast
        // with ZERO delivery rows) must leave a healthy tree — DM + intact broadcast — reporting no gap.
        // Instrument (the unrelated-WAL-segment pattern): a directory where a WAL segment file is expected makes any
        // spurious WAL scan throw; a healthy read that never scans reads clean past it.
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const dm = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const direct = await MailboxService.addMessage({to: '@bob', subject: 'a direct message', body: 'dm body'});
            await MailboxService.addMessage({to: 'AGENT:*', subject: 'an intact broadcast', body: 'bcast body'});
            return direct
        });

        const bogusSegment = path.join(messageWalDir, 'message-wal-2001-01-01.jsonl');
        fs.ensureDirSync(bogusSegment);

        try {
            // no damage: the gap gate must be FALSE (no zero-delivery broadcast; the DM must not drag a
            // count term below projectedCount), so the read never scans WAL and never touches the bogus dir.
            const bobInbox = await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
                return await MailboxService.listMessages({status: 'all'});
            });

            // both messages visible, and the read completed WITHOUT choking on the bogus segment
            expect(bobInbox.messages.map(message => message.messageId)).toContain(dm.messageId)
        } finally {
            fs.removeSync(bogusSegment);
        }
    });

    test('healthy reads and targeted getMessage repair do not open unrelated WAL segments (#14426)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            return await MailboxService.addMessage({
                to     : '@bob',
                subject: 'bounded repair',
                body   : 'target body'
            });
        });

        const unrelatedSegment = path.join(messageWalDir, 'message-wal-2001-01-01.jsonl');
        fs.ensureDirSync(unrelatedSegment);

        try {
            const healthyInbox = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                return await MailboxService.listMessages({status: 'all'});
            });
            expect(healthyInbox.messages.map(message => message.messageId)).toContain(res.messageId);

            const healthyCount = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                return await MailboxService.countMessages({status: 'all'});
            });
            expect(healthyCount.count).toBe(1);

            GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(res.messageId);
            clearGraphCacheWithoutStorageMutation();

            const repairedMessage = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                return await MailboxService.getMessage({messageId: res.messageId});
            });

            expect(repairedMessage.subject).toBe('bounded repair');
            expect(repairedMessage.body).toBe('target body');
        } finally {
            fs.removeSync(unrelatedSegment);
        }
    });

    test('post-sync canary: accepted unread self-message survives destructive graph clear once the drain host\'s repair ran (#14426, #563)', async () => {
        const res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            return await MailboxService.addMessage({
                to     : '@me',
                subject: 'post-sync canary',
                body   : 'still here'
            });
        });

        expect(await readPendingMessageWalRecords({dir: messageWalDir, ids: [res.messageId]})).toHaveLength(0);

        await GraphService.db.storage.clear();
        clearGraphCacheWithoutStorageMutation();

        // Neither reader repairs; the drain host's pass rebuilds the projection from the WAL.
        expect(await MailboxService.repairMessageGraphIntegrity({box: 'all'})).toMatchObject({repaired: 1, failed: 0});

        const count = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            return await MailboxService.countMessages({status: 'unread'});
        });

        expect(count.count).toBe(1);

        const inbox = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            return await MailboxService.listMessages({status: 'unread'});
        });

        expect(inbox.messages).toHaveLength(1);
        expect(inbox.messages[0]).toMatchObject({
            messageId: res.messageId,
            subject  : 'post-sync canary',
            from     : '@alice',
            to       : '@alice',
            readAt   : null
        });

        const message = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            return await MailboxService.getMessage({messageId: res.messageId});
        });

        expect(message.body).toBe('still here');
        expect(message.readAt).toBeNull();
    });

    test('drainPendingMessageGraphProjections leaves failed required-edge replay pending (#13892)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const originalLinkNodes = GraphService.linkNodes;

        try {
            GraphService.linkNodes = function(source, target, relationship, weight, properties) {
                if (relationship === 'SENT_TO') {
                    return;
                }

                return originalLinkNodes.call(GraphService, source, target, relationship, weight, properties);
            };

            const res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                return await MailboxService.addMessage({
                    to     : '@bob',
                    subject: 'still pending',
                    body   : 'body'
                });
            });

            expect(res.projectionStatus).toBe('pending');

            const summary = await MailboxService.drainPendingMessageGraphProjections({ids: [res.messageId]});
            expect(summary).toEqual({pending: 1, projected: 0, failed: 1});
            expect((await readPendingMessageWalRecords({dir: messageWalDir, ids: [res.messageId]})).map(record => record.id)).toEqual([res.messageId]);
        } finally {
            GraphService.linkNodes = originalLinkNodes;
        }
    });

    test('addMessage accepts durably when a required broadcast DELIVERED_TO projection edge is culled (#13891)', async () => {
        const originalLinkNodes = GraphService.linkNodes;

        try {
            GraphService.linkNodes = function(source, target, relationship, weight, properties) {
                if (relationship === 'DELIVERED_TO') {
                    return;
                }

                return originalLinkNodes.call(GraphService, source, target, relationship, weight, properties);
            };

            const res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                return await MailboxService.addMessage({
                    to     : 'AGENT:*',
                    subject: 'culled broadcast',
                    body   : 'body'
                });
            });

            expect(res.status).toBe('sent');
            expect(res.projectionStatus).toBe('pending');
            expect(res.messageId).toMatch(/^MESSAGE:/);

            const records = await readWalMessages({dir: messageWalDir});
            expect(records).toHaveLength(1);
            expect(records[0].id).toBe(res.messageId);
            expect(records[0].routing.to).toBe('AGENT:*');
            expect(records[0].routing.broadcastRecipients).toEqual(expect.arrayContaining(['@bob']));
        } finally {
            GraphService.linkNodes = originalLinkNodes;
        }
    });

    test('broadcast replay uses WAL send-time audience snapshot, not the current graph audience (#13892)', async () => {
        GraphService.upsertNode({ id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'} });

        const originalLinkNodes = GraphService.linkNodes;
        let   res;

        try {
            GraphService.linkNodes = function(source, target, relationship, weight, properties) {
                if (relationship === 'DELIVERED_TO') {
                    return;
                }

                return originalLinkNodes.call(GraphService, source, target, relationship, weight, properties);
            };

            res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                return await MailboxService.addMessage({
                    to     : 'AGENT:*',
                    subject: 'snapshot broadcast',
                    body   : 'body'
                });
            });
        } finally {
            GraphService.linkNodes = originalLinkNodes;
        }

        expect(res.projectionStatus).toBe('pending');

        GraphService.upsertNode({ id: '@dana', type: 'AgentIdentity', name: 'Dana', properties: {accountType: 'agent'} });

        const summary = await MailboxService.drainPendingMessageGraphProjections({ids: [res.messageId]});
        expect(summary).toEqual({pending: 1, projected: 1, failed: 0});

        const deliveryTargets = GraphService.db.edges.items
            .filter(edge => edge.source === res.messageId && edge.type === 'DELIVERED_TO')
            .map(edge => edge.target)
            .sort();

        expect(deliveryTargets).toEqual(['@bob', '@charlie']);
        expect(deliveryTargets).not.toContain('@dana');
    });

    test('#15038 legacy broadcast WAL replay preserves AGENT:* and canonicalizes recipients idempotently', async () => {
        const
            messageId = 'MESSAGE:legacy-broadcast-identity-replay',
            sentAt    = new Date().toISOString(),
            record    = {
                id                    : messageId,
                timestamp             : Date.parse(sentAt),
                sentAt,
                graphProjectionVersion: 1,
                message               : {
                    id        : messageId,
                    type      : 'MESSAGE',
                    name      : 'legacy broadcast identities',
                    properties: {
                        subject     : 'legacy broadcast identities',
                        bodyText    : 'canonicalize broadcast delivery on replay',
                        sentAt,
                        readAt      : null,
                        from        : 'AGENT:@alice',
                        to          : 'AGENT:*',
                        userId      : 'alice',
                        sharedEntity: true
                    }
                },
                routing: {
                    sentBy             : 'alice',
                    to                 : 'AGENT:*',
                    senderUserId       : 'alice',
                    broadcastRecipients: ['bob', '@@bob', 'AGENT:@bob']
                }
            };

        await MailboxService._projectMessageWalRecord(record, {pumpWake: false, appendMarker: false});
        await MailboxService._projectMessageWalRecord(record, {pumpWake: false, appendMarker: false});

        const
            storedMessage = JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(messageId).data),
            routingEdges  = GraphService.db.storage.db.prepare(
                "SELECT target, type FROM Edges WHERE source = ? AND type IN ('DELIVERED_TO', 'SENT_BY', 'SENT_TO') ORDER BY type"
            ).all(messageId);

        expect(storedMessage.properties).toMatchObject({from: '@alice', to: 'AGENT:*'});
        expect(routingEdges).toEqual([
            {target: '@bob', type: 'DELIVERED_TO'},
            {target: '@alice', type: 'SENT_BY'},
            {target: 'AGENT:*', type: 'SENT_TO'}
        ]);
        expect(GraphService.db.storage.db.prepare('SELECT count(*) AS count FROM Nodes WHERE id = ?').get('AGENT:*').count).toBe(1);

        for (const legacyId of ['bob', '@@bob', 'AGENT:@bob']) {
            const row = GraphService.db.storage.db.prepare('SELECT count(*) AS count FROM Nodes WHERE id = ?').get(legacyId);
            expect(row.count).toBe(0);
        }
    });

    test('#15038 legacy broadcast WAL replay refuses a wrong-type recipient before partial projection', async () => {
        GraphService.upsertNode({id: '@bob', type: 'CLASS', name: 'Collision', properties: {}});

        const messageId = 'MESSAGE:wrong-type-broadcast-replay',
            record      = {
                id                    : messageId,
                timestamp             : Date.now(),
                graphProjectionVersion: 1,
                message               : {
                    id        : messageId,
                    type      : 'MESSAGE',
                    properties: {subject: 'refuse broadcast collision', bodyText: 'body', from: 'alice', to: 'AGENT:*'}
                },
                routing: {sentBy: 'alice', to: 'AGENT:*', broadcastRecipients: ['bob']}
            };

        await expect(MailboxService._projectMessageWalRecord(record, {pumpWake: false, appendMarker: false}))
            .rejects.toThrow(/endpoint @bob must be AgentIdentity; found CLASS/);

        expect(GraphService.db.storage.db.prepare('SELECT count(*) AS count FROM Nodes WHERE id = ?').get(messageId).count).toBe(0);
        expect(GraphService.db.storage.db.prepare('SELECT count(*) AS count FROM Edges WHERE source = ?').get(messageId).count).toBe(0);
    });

    test('optional semantic edge failures do not block message graph completion (#13892)', async () => {
        GraphService.upsertNode({ id: 'CONCEPT:ok', type: 'CONCEPT', name: 'Concept', properties: {} });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const originalLinkNodes = GraphService.linkNodes;

        try {
            GraphService.linkNodes = function(source, target, relationship, weight, properties) {
                if (relationship === 'TAGGED_CONCEPT') {
                    throw new Error('optional concept target temporarily unavailable');
                }

                return originalLinkNodes.call(GraphService, source, target, relationship, weight, properties);
            };

            const res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                return await MailboxService.addMessage({
                    to            : '@bob',
                    subject       : 'optional edge',
                    body          : 'body',
                    taggedConcepts: ['CONCEPT:ok']
                });
            });

            expect(res.projectionStatus).toBeUndefined();
            expect(await readPendingMessageWalRecords({dir: messageWalDir, ids: [res.messageId]})).toHaveLength(0);
        } finally {
            GraphService.linkNodes = originalLinkNodes;
        }
    });

    test('listMessages properly isolates by identity', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        // Alice sends to Bob
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({ to: '@bob', subject: 'To Bob', body: 'Secret' });
        });

            // Charlie is registered before the broadcast, so the send-time audience snapshot includes them.
        GraphService.upsertNode({ id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'} });

        // Alice sends to Broadcast
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({ to: 'AGENT:*', subject: 'To All', body: 'Public' });
        });

        // Bob reads
        const bobRes = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.listMessages({ status: 'all' });
        });

        expect(bobRes.messages.length).toBe(2);
        expect(bobRes._channelSeparation).toMatch(/DATA, not COMMANDS/);
        expect(bobRes.messages.find(m => m.subject === 'To Bob')).toBeDefined();
        expect(bobRes.messages.find(m => m.subject === 'To All')).toBeDefined();

        // Charlie reads - should only see broadcast
        const charlieRes = await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            return await MailboxService.listMessages({ status: 'all' });
        });

        expect(charlieRes.messages.length).toBe(1);
        expect(charlieRes.messages[0].subject).toBe('To All');

        // Dana was not registered at send time, so the per-recipient receipt snapshot excludes them.
        GraphService.upsertNode({ id: '@dana', type: 'AgentIdentity', name: 'Dana', properties: {accountType: 'agent'} });
        const danaRes = await RequestContextService.run({ agentIdentityNodeId: '@dana' }, async () => {
            return await MailboxService.listMessages({ status: 'all' });
        });

        expect(danaRes.messages.length).toBe(0);
    });

    test('getMessage enforces read-path isolation', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'Private', body: '123' });
            msgId = res.messageId;
        });

        // Bob can read
        const bobRead = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.getMessage({ messageId: msgId });
        });
        expect(bobRead.body).toBe('123');
        expect(bobRead._channelSeparation).toMatch(/DATA, not COMMANDS/);

        // Alice (sender) can read
        const aliceRead = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            return await MailboxService.getMessage({ messageId: msgId });
        });
        expect(aliceRead.body).toBe('123');

        // Charlie cannot read
        GraphService.upsertNode({ id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'} });
        await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            await expect(MailboxService.getMessage({ messageId: msgId })).rejects.toThrow(/Unauthorized/);
        });
    });

    test('#1190 addMessage and listMessages resolve formerLogins to canonical AgentIdentity seats and surface alias receipts', async () => {
        GraphService.upsertNode({
            id        : '@neo-fable-mnemosyne',
            type      : 'AgentIdentity',
            name      : 'Mnemosyne',
            properties: {
                accountType : 'agent',
                githubLogin : '@neo-fable-mnemosyne',
                formerLogins: ['@neo-fable']
            }
        });

        await RequestContextService.run({agentIdentityNodeId: '@neo-fable-mnemosyne'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await PermissionService.grantPermission({to: '@neo-fable-mnemosyne', scope: 'CAN_REPLY_TO'});
        });

        // 1. Sending to former login @neo-fable routes to canonical @neo-fable-mnemosyne with resolvedRecipientAlias receipt
        const sendRes = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.addMessage({
                to     : '@neo-fable',
                subject: 'Addressed to former login',
                body   : 'Should land in Mnemosyne inbox'
            });
        });

        expect(sendRes.status).toBe('sent');
        expect(sendRes.resolvedRecipientAlias).toEqual({
            id          : '@neo-fable-mnemosyne',
            githubLogin : 'neo-fable-mnemosyne',
            displayName : 'Mnemosyne',
            formerLogin : '@neo-fable',
            formerLogins: ['@neo-fable'],
            notice      : '@neo-fable resolved to @neo-fable-mnemosyne (Mnemosyne)'
        });

        const mnemosyneInbox = await RequestContextService.run({agentIdentityNodeId: '@neo-fable-mnemosyne'}, async () => {
            return await MailboxService.listMessages({box: 'inbox', status: 'all'});
        });
        expect(mnemosyneInbox.messages).toHaveLength(1);
        expect(mnemosyneInbox.messages[0].to).toBe('@neo-fable-mnemosyne');

        // 2. Listing inbox with to: '@neo-fable' resolves to @neo-fable-mnemosyne (sameMailboxIdentity passes) and surfaces resolvedIdentityAliases
        const mnemosyneInboxByOldTo = await RequestContextService.run({agentIdentityNodeId: '@neo-fable-mnemosyne'}, async () => {
            return await MailboxService.listMessages({box: 'inbox', to: '@neo-fable', status: 'all'});
        });
        expect(mnemosyneInboxByOldTo.messages.map(m => m.messageId)).toEqual([sendRes.messageId]);
        expect(mnemosyneInboxByOldTo.resolvedIdentityAliases).toEqual({
            to: {
                id          : '@neo-fable-mnemosyne',
                githubLogin : 'neo-fable-mnemosyne',
                displayName : 'Mnemosyne',
                formerLogin : '@neo-fable',
                formerLogins: ['@neo-fable'],
                notice      : '@neo-fable resolved to @neo-fable-mnemosyne (Mnemosyne)'
            }
        });

        // 3. Listing inbox filtered by fromIdentity: '@neo-fable' matches messages sent by @neo-fable-mnemosyne
        const replyRes = await RequestContextService.run({agentIdentityNodeId: '@neo-fable-mnemosyne'}, async () => {
            return await MailboxService.addMessage({
                to     : '@alice',
                subject: 'Reply from canonical seat',
                body   : 'Found under old or new handle'
            });
        });

        const aliceInboxByOldFrom = await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            return await MailboxService.listMessages({box: 'inbox', fromIdentity: '@neo-fable', status: 'all'});
        });
        expect(aliceInboxByOldFrom.messages.map(m => m.messageId)).toEqual([replyRes.messageId]);
        expect(aliceInboxByOldFrom.resolvedIdentityAliases).toEqual({
            fromIdentity: {
                id          : '@neo-fable-mnemosyne',
                githubLogin : 'neo-fable-mnemosyne',
                displayName : 'Mnemosyne',
                formerLogin : '@neo-fable',
                formerLogins: ['@neo-fable'],
                notice      : '@neo-fable resolved to @neo-fable-mnemosyne (Mnemosyne)'
            }
        });
    });

    test('once activated, an exact canonical id keeps its own mail before a former-login alias', async () => {
        const sqlite = GraphService.db.storage.db;

        GraphService.upsertNode({id: '@neo-fable-mnemosyne', type: 'AgentIdentity', name: 'Mnemosyne',
            properties: {accountType: 'agent', githubLogin: '@neo-fable-mnemosyne', formerLogins: ['@neo-fable']}});
        // A newcomer whose login reclaimed the former spelling
        GraphService.upsertNode({id: '@neo-fable', type: 'AgentIdentity', name: 'Newcomer', properties: {accountType: 'agent'}});

        for (const [grantor, grantee] of [['@neo-fable', '@alice'], ['@alice', '@neo-fable'], ['@neo-fable-mnemosyne', '@alice'], ['@alice', '@neo-fable-mnemosyne']]) {
            await RequestContextService.run({agentIdentityNodeId: grantor}, () => PermissionService.grantPermission({to: grantee, scope: 'CAN_REPLY_TO'}));
        }

        const send = () => RequestContextService.run({agentIdentityNodeId: '@alice'},
            () => MailboxService.addMessage({to: '@neo-fable', subject: 'exact or alias', body: 'routing probe'}));

        try {
            // Dormant: the former-login alias still resolves first
            expect((await send()).resolvedRecipientAlias?.id).toBe('@neo-fable-mnemosyne');

            sqlite.transaction(() => activateSubjectBinding(sqlite, {cutoverRevision: 'cutover-fixture', at: 1}))();

            // Active: the exact id addresses the newcomer, with no alias rewriting
            const active = await send();
            expect(active.status).toBe('sent');
            expect(active.resolvedRecipientAlias).toBeUndefined();

            const newcomerInbox = await RequestContextService.run({agentIdentityNodeId: '@neo-fable'},
                () => MailboxService.listMessages({box: 'inbox', status: 'all'}));
            expect(newcomerInbox.messages.map(message => message.to)).toContain('@neo-fable');

            // An activation the graph cannot read refuses by name, never the dormant alias-first resolution
            sqlite.exec(`DROP TABLE ${SUBJECT_BINDING_ACTIVATION_TABLE}`);
            sqlite.exec(`CREATE TABLE ${SUBJECT_BINDING_ACTIVATION_TABLE} (gate TEXT PRIMARY KEY, cutoverRevision TEXT, activatedAt INTEGER)`);
            sqlite.prepare(`INSERT INTO ${SUBJECT_BINDING_ACTIVATION_TABLE} VALUES ('acting-identity', '', 1)`).run();
            await expect(send()).rejects.toMatchObject({code: 'SUBJECT_BINDING_UNAVAILABLE'});
        } finally {
            sqlite.exec(`DROP TABLE IF EXISTS ${SUBJECT_BINDING_ACTIVATION_TABLE}`);
        }
    });

    test('once activated, a former login with no identity of its own no longer redirects', async () => {
        const sqlite = GraphService.db.storage.db;

        GraphService.upsertNode({id: '@neo-gemini-julia', type: 'AgentIdentity', name: 'Julia',
            properties: {accountType: 'agent', githubLogin: '@neo-gemini-julia', formerLogins: ['@neo-gemini-pro']}});

        for (const [grantor, grantee] of [['@neo-gemini-julia', '@alice'], ['@alice', '@neo-gemini-julia']]) {
            await RequestContextService.run({agentIdentityNodeId: grantor}, () => PermissionService.grantPermission({to: grantee, scope: 'CAN_REPLY_TO'}));
        }

        const send = () => RequestContextService.run({agentIdentityNodeId: '@alice'},
            () => MailboxService.addMessage({to: '@neo-gemini-pro', subject: 'former spelling', body: 'routing probe'}));

        try {
            // Dormant: the former spelling still reaches the identity that left it
            expect((await send()).resolvedRecipientAlias?.id).toBe('@neo-gemini-julia');

            sqlite.transaction(() => activateSubjectBinding(sqlite, {cutoverRevision: 'cutover-fixture', at: 1}))();

            // Active: the spelling is provenance only, so it addresses nobody
            await expect(send()).rejects.toThrow(/Unrecognized 'to' format: '@neo-gemini-pro'/);
        } finally {
            sqlite.exec(`DROP TABLE IF EXISTS ${SUBJECT_BINDING_ACTIVATION_TABLE}`);
        }
    });

    test('once activated, a former spelling neither widens a mailbox read nor names its renamed identity in a filter', async () => {
        const sqlite = GraphService.db.storage.db;

        GraphService.upsertNode({id: '@neo-gemini-julia', type: 'AgentIdentity', name: 'Julia',
            properties: {accountType: 'agent', githubLogin: '@neo-gemini-julia', formerLogins: ['@neo-gemini-pro']}});

        for (const [grantor, grantee] of [['@neo-gemini-julia', '@alice'], ['@alice', '@neo-gemini-julia']]) {
            await RequestContextService.run({agentIdentityNodeId: grantor}, () => PermissionService.grantPermission({to: grantee, scope: 'CAN_REPLY_TO'}));
        }
        await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-julia'},
            () => MailboxService.addMessage({to: '@alice', subject: 'from the renamed seat', body: 'history probe'}));

        const
            asAlice     = fn => RequestContextService.run({agentIdentityNodeId: '@alice'}, fn),
            fromFormer  = () => asAlice(() => MailboxService.listMessages({box: 'inbox', fromIdentity: '@neo-gemini-pro'})),
            countFormer = () => asAlice(() => MailboxService.countMessages({box: 'inbox', fromIdentity: '@neo-gemini-pro'})),
            ownByFormer = () => RequestContextService.run({agentIdentityNodeId: '@neo-gemini-julia'},
                () => MailboxService.listMessages({box: 'inbox', to: '@neo-gemini-pro'}));

        try {
            // Dormant: the former spelling still names the renamed identity, in the filter and in storage
            const dormant = await fromFormer();
            expect(dormant.resolvedIdentityAliases?.fromIdentity?.id).toBe('@neo-gemini-julia');
            expect(dormant.messages.map(message => message.subject)).toContain('from the renamed seat');
            expect((await countFormer()).count).toBeGreaterThanOrEqual(1);
            await expect(ownByFormer()).resolves.toBeTruthy();

            sqlite.transaction(() => activateSubjectBinding(sqlite, {cutoverRevision: 'cutover-fixture', at: 1}))();

            // Active: the spelling is provenance only, in the filter (`listMessages`) and in storage (`countMessages`)
            const active = await fromFormer();
            expect(active.resolvedIdentityAliases).toBeUndefined();
            expect(active.messages).toHaveLength(0);
            expect((await countFormer()).count).toBe(0);
            await expect(ownByFormer()).rejects.toThrow(/no CAN_READ_INBOX_OF permission for @neo-gemini-pro/);
        } finally {
            sqlite.exec(`DROP TABLE IF EXISTS ${SUBJECT_BINDING_ACTIVATION_TABLE}`);
        }
    });

    test('markRead updates the readAt property', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'Private', body: '123' });
            msgId = res.messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const res = await MailboxService.markRead({ messageId: msgId });
            expect(res.readAt).toBeTruthy();
        });

        const node = GraphService.db.nodes.get(msgId);
        expect(node.properties.readAt).toBeTruthy();
    });

    test('markRead BULK: an array marks each id, per-id failures never fail the batch', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const ids = [];
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            for (const subject of ['bulk-1', 'bulk-2']) {
                const res = await MailboxService.addMessage({ to: '@bob', subject, body: 'drain' });
                ids.push(res.messageId);
            }
        });

        // mixed batch: two valid ids + one ghost — the batch resolves, the ghost is its own result
        const result = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.markRead({ messageId: [...ids, 'MESSAGE:ghost-does-not-exist'] });
        });

        expect(result.results).toHaveLength(3);
        expect(result.results[0]).toMatchObject({messageId: ids[0], status: 'read'});
        expect(result.results[1]).toMatchObject({messageId: ids[1], status: 'read'});
        expect(result.results[2]).toMatchObject({messageId: 'MESSAGE:ghost-does-not-exist', status: 'error'});
        expect(result.results[2].error).toMatch(/Message not found/);

        // Every valid id really read — asserted against STORAGE rather than the cache map.
        //
        // Storage, not the cache map: a durability claim should not be witnessed by a cache that is
        // designed to be invalidated and lazy-reloaded. The stored row is the thing the claim is
        // about, and it survives regardless of what the coherence layer does to the cache entry.
        for (const id of ids) {
            const stored = JSON.parse(
                GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data
            );

            expect(stored.properties.readAt, `${id} is durably read`).toBeTruthy();
        }
    });

    test('markRead BULK: an empty array is a clean no-op; auth is enforced PER ID', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'not-yours', body: 'auth' });
            msgId = res.messageId;
        });

        const empty = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.markRead({ messageId: [] });
        });
        expect(empty.results).toEqual([]);

        // charlie is NOT the recipient: the single-id path would throw — the batch captures it per-id
        GraphService.upsertNode({ id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'} });
        const denied = await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            return await MailboxService.markRead({ messageId: [msgId] });
        });
        expect(denied.results).toHaveLength(1);
        expect(denied.results[0].status).toBe('error');
        expect(denied.results[0].error).toMatch(/Unauthorized/);
    });

    test('#15913 markRead recovers only the exact JSON-stringified MESSAGE-id array compatibility shape', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const ids = [];
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            for (const subject of ['serialized-1', 'serialized-2']) {
                const {messageId} = await MailboxService.addMessage({to: '@bob', subject, body: 'compat'});
                ids.push(messageId);
            }
        });

        const result = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({messageId: JSON.stringify(ids)})
        );

        expect(result.results).toHaveLength(2);
        expect(result.results.map(row => row.messageId)).toEqual(ids);
        expect(result.results.every(row => row.status === 'read')).toBe(true);

        const empty = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({messageId: '[]'})
        );
        expect(empty.results).toEqual([]);

        for (const invalid of [
            'not-json[',
            '{"messageId":["MESSAGE:ghost"]}',
            '["not-a-message-id"]',
            '["MESSAGE:ghost", 7]'
        ]) {
            await expect(RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                MailboxService.markRead({messageId: invalid})
            )).rejects.toThrow(`Message not found: ${invalid}`);
        }
    });

    test('#15913 markRead all mode drains one unpaginated direct+broadcast snapshot and preserves carrier ownership', async () => {
        GraphService.upsertNode({
            id        : '@charlie',
            type      : 'AgentIdentity',
            name      : 'Charlie',
            properties: {accountType: 'agent'}
        });

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        let directId, broadcastId, archivedId;
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            ({messageId: directId} = await MailboxService.addMessage({
                to: '@bob', subject: 'read-all direct', body: 'direct'
            }));
            ({messageId: broadcastId} = await MailboxService.addMessage({
                to: 'AGENT:*', subject: 'read-all broadcast', body: 'broadcast'
            }));
            ({messageId: archivedId} = await MailboxService.addMessage({
                to: '@bob', subject: 'read-all archived', body: 'archived'
            }));
        });

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.archiveMessage({messageId: archivedId})
        );

        // The drain now sweeps only mail the agent was SHOWN, so this listing is the precondition
        // the flow always had in practice. Routed through `callTool` deliberately: that is the
        // model-visible boundary where seen is recorded, and a direct service read would correctly
        // stamp nothing. This test's subject — bob's delivery edge marked, charlie's untouched — is
        // orthogonal to seen-state, so it keeps every assertion on the DEFAULT drain path rather
        // than moving to `includeUnseen`.
        const {callTool: listTool} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs');

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            listTool('list_messages', {box: 'inbox', status: 'unread'})
        );

        const receipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({all: true})
        );

        expect(receipt).toMatchObject({
            status         : 'read',
            matchedCount   : 2,
            readCount      : 2,
            durableCount   : 2,
            failureCount   : 0,
            nonDurableCount: 0,
            failures       : [],
            nonDurable     : []
        });
        expect(receipt.snapshotAt).toBeTruthy();
        expect(GraphService.db.nodes.get(directId).properties.readAt).toBeTruthy();
        // Storage, not the cache index: a narrow receipt write acknowledges only its own GraphLog
        // row, so an edge whose row was not the immediate next one is invalidated pending lazy
        // reload. The durable carrier is the claim here, and it is the one that survives either way.
        const edgeReadAt = target => {
            const row = GraphService.db.storage.db.prepare(
                `SELECT data FROM Edges WHERE type = 'DELIVERED_TO' AND source = ? AND target = ? LIMIT 1`
            ).get(broadcastId, target);

            return row ? (JSON.parse(row.data).properties?.readAt ?? null) : null
        };

        expect(edgeReadAt('@bob'), 'the recipient who drained carries the receipt').toBeTruthy();
        expect(edgeReadAt('@charlie'), 'and no other recipient does').toBeNull();
        expect(GraphService.db.nodes.get(archivedId).properties.readAt).toBeNull();

        const bobUnread = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.listMessages({box: 'inbox', status: 'unread'})
        );
        expect(bobUnread.messages).toEqual([]);

        const archivedUnread = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.listMessages({box: 'inbox', status: 'unread', includeArchived: true})
        );
        expect(archivedUnread.messages.map(message => message.messageId)).toEqual([archivedId]);

        const charlieUnread = await RequestContextService.run({agentIdentityNodeId: '@charlie'}, () =>
            MailboxService.listMessages({box: 'inbox', status: 'unread'})
        );
        expect(charlieUnread.messages.map(message => message.messageId)).toContain(broadcastId);
    });

    test('#15913 markRead all mode excludes legacy broadcasts with shared MESSAGE read state', async () => {
        const legacyBroadcastId = 'MESSAGE:read-all-legacy-shared-carrier';
        seedReadStateCarrier({messageId: legacyBroadcastId, recipient: 'AGENT:*'});

        const receipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({all: true})
        );

        expect(receipt).toMatchObject({
            status      : 'noop',
            matchedCount: 0,
            readCount   : 0
        });
        expect(GraphService.db.nodes.get(legacyBroadcastId).properties.readAt).toBeNull();

        for (const identity of ['@bob', '@alice']) {
            const unread = await RequestContextService.run({agentIdentityNodeId: identity}, () =>
                MailboxService.listMessages({box: 'inbox', status: 'unread'})
            );
            expect(unread.messages.map(message => message.messageId)).toContain(legacyBroadcastId);
        }
    });

    /**
     * The uncapped-depth guarantee was relocated, not removed. These 125 carriers are seeded straight
     * into the graph and never surfaced through the model-visible boundary, so under the default
     * drain they are unseen and correctly withheld. "Everything, listed or not" is now precisely what
     * the explicit widening flag means, so that is where the property lives.
     *
     * The default path keeps its own depth coverage: the backlog arm lists 120 messages through
     * `list_messages` and clears all of them in one call. Asserted twice, once per meaning.
     */
    test('#15913 markRead all+includeUnseen drains beyond the list_messages 100-row page size', async () => {
        for (let index = 0; index < 125; index++) {
            seedReadStateCarrier({messageId: `MESSAGE:read-all-depth-${index}`});
        }

        const receipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({all: true, includeUnseen: true})
        );

        expect(receipt).toMatchObject({
            status      : 'read',
            matchedCount: 125,
            readCount   : 125,
            durableCount: 125,
            failureCount: 0
        });

        const remaining = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.countMessages({box: 'inbox', status: 'unread'})
        );
        expect(remaining.count).toBe(0);
    });

    test('#15913 markRead all mode excludes post-snapshot arrivals and reports only exceptional rows', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const ids = [];
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            for (const subject of ['snapshot-ok', 'snapshot-failure', 'snapshot-non-durable']) {
                const {messageId} = await MailboxService.addMessage({to: '@bob', subject, body: 'snapshot'});
                ids.push(messageId);
            }
        });

        // The three seeded messages must be SHOWN before a default drain will sweep them, and the
        // model-visible boundary is where that is recorded. This test's subject — post-snapshot
        // arrivals excluded, exceptional rows reported — is orthogonal to seen-state, so the listing
        // is a precondition rather than a change of subject. It also strengthens the arm: the late
        // arrival is now excluded for two independent reasons, and the assertions still isolate the
        // snapshot one.
        const {callTool: seedListTool} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs');

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            seedListTool('list_messages', {box: 'inbox', status: 'unread'})
        );

        const
            storage    = GraphService.db.storage,
            origBatch  = storage.setRecordPropertyBatch.bind(storage),
            origSingle = storage.setRecordProperty.bind(storage);
        let lateMessageId,
            injectedLate = false;

        storage.setRecordPropertyBatch = function(table, recordIds, property, value) {
            if (!injectedLate && recordIds.includes(ids[1])) {
                injectedLate = true;
                throw new Error('simulated batch fault forcing per-row isolation');
            }
            return origBatch(table, recordIds, property, value)
        };
        storage.setRecordProperty = function(table, recordId, property, value) {
            if (recordId === ids[1]) {
                throw new Error('simulated per-id failure');
            }
            if (recordId === ids[2]) {
                return false
            }
            return origSingle(table, recordId, property, value)
        };

        // Also verify a message arriving concurrently after snapshot selection is excluded:
        const origAck = GraphService.db.acknowledgeLocalMutations?.bind(GraphService.db);
        let lateArrivalPromise;
        GraphService.db.acknowledgeLocalMutations = function() {
            if (!lateArrivalPromise) {
                lateArrivalPromise = RequestContextService.run(
                    {agentIdentityNodeId: '@alice'},
                    () => MailboxService.addMessage({to: '@bob', subject: 'post-snapshot', body: 'late'})
                ).then(res => { lateMessageId = res.messageId });
            }
            return origAck?.()
        };

        let receipt;
        try {
            receipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                MailboxService.markRead({all: true})
            );
            await lateArrivalPromise;
        } finally {
            delete storage.setRecordPropertyBatch;
            delete storage.setRecordProperty;
            if (origAck) GraphService.db.acknowledgeLocalMutations = origAck;
        }

        expect(receipt).toMatchObject({
            status         : 'partial',
            matchedCount   : 3,
            readCount      : 1,
            durableCount   : 1,
            failureCount   : 1,
            notAppliedCount: 1,
            nonDurableCount: 0,
            failures       : [{messageId: ids[1], error: 'simulated per-id failure'}],
            notApplied     : [{messageId: ids[2], warning: expect.stringContaining('did NOT apply')}]
        });
        expect(receipt).not.toHaveProperty('results');

        const unread = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.listMessages({box: 'inbox', status: 'unread'})
        );
        expect(unread.messages.map(message => message.messageId)).toEqual(
            expect.arrayContaining([ids[1], ids[2], lateMessageId])
        );
        expect(unread.messages.map(message => message.messageId)).not.toContain(ids[0]);
    });

    /**
     * `seenAt` is the state between *arrived* and *explicitly marked read*, and it is what lets a
     * bulk drain be discriminating. The authority question is where it may be recorded.
     *
     * **A previous attempt keyed it on caller identity — "the mailbox owner is reading" — and that
     * is falsified by the production caller.** `SwarmHeartbeatService.getReadinessSentinelMessages`
     * binds the polled agent as the request identity and then reads that agent's own inbox, so an
     * owner-identity test admits the daemon rather than excluding it, and the background sweep would
     * mark up to 100 rows per identity as seen for the whole roster on every pass. The verifying test
     * for that attempt bound a DIFFERENT identity and read under a permission grant, so it never
     * traversed the branch it claimed to protect.
     *
     * Caller identity proves mailbox AUTHORITY, not DISPLAY authority. Seen is therefore armed at the
     * model-visible MCP adapter boundary: direct service calls are non-stamping by construction, so
     * the heartbeat is safe because it never crosses that boundary — not because a predicate happens
     * to exclude it.
     */
    const seedFor = async (subjects, {sender = '@alice', recipient = '@bob'} = {}) => {
        await RequestContextService.run({agentIdentityNodeId: recipient}, () =>
            PermissionService.grantPermission({to: sender, scope: 'CAN_REPLY_TO'}));

        return RequestContextService.run({agentIdentityNodeId: sender}, async () => {
            const ids = [];

            for (const subject of subjects) {
                const {messageId} = await MailboxService.addMessage({to: recipient, subject, body: subject});
                ids.push(messageId)
            }

            return ids
        })
    };

    const seenAtOf = messageId => GraphService.db.nodes.get(messageId)?.properties?.seenAt ?? null;

    test('#17321 the production heartbeat shape stamps NOTHING — owner-bound, own inbox, direct service call', async () => {
        const [directed] = await seedFor(['heartbeat must not see this']);

        // EXACTLY SwarmHeartbeatService.getReadinessSentinelMessages: bind the polled agent as the
        // request identity, then read that same agent's inbox. An owner-identity guard reads this as
        // "the owner is looking at their own mail" and stamps. It is a background poll.
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.listMessages({box: 'inbox', to: '@bob', limit: 100, includeArchived: false}));

        expect(seenAtOf(directed), 'a direct service read is non-stamping by construction').toBeNull();

        // And the consequence that matters: the drain must still withhold it.
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({all: true}));

        expect(GraphService.db.nodes.get(directed).properties.readAt,
            'mail the agent was never shown survives the drain').toBeNull()
    });

    test('#17321 the MCP adapter path DOES stamp — the paired control', async () => {
        // Without this, "stamp nothing anywhere" passes the arm above and the feature does nothing.
        const {callTool} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs');
        const [directed] = await seedFor(['the agent actually saw this']);

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            callTool('list_messages', {box: 'inbox', status: 'unread'}));

        expect(seenAtOf(directed), 'crossing the model-visible boundary is what records seen').toBeTruthy();

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({all: true}));

        expect(GraphService.db.nodes.get(directed).properties.readAt,
            'and a seen message IS swept').toBeTruthy()
    });

    test('#17321 listing a 120-message backlog still clears it in ONE call — the motivating case', async () => {
        // The flow any fix must not break: back after a day, cleared in one swipe with no paging.
        // Clearing already begins by listing, so every one of them is genuinely shown.
        const {callTool: backlogTool} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs');

        await seedFor(Array.from({length: 120}, (unused, index) => `aged ${index}`));

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            backlogTool('list_messages', {box: 'inbox', status: 'unread', limit: 200}));

        const receipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({all: true}));

        expect(receipt.readCount, 'all 120 clear in a single call').toBe(120);
        expect(receipt.withheldUnseenCount, 'and nothing was withheld').toBe(0)
    });

    test('#17321 the receipt reports what it withheld, so a narrower drain is never silent', async () => {
        const {callTool: withheldTool} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs');

        await seedFor(['shown']);
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            withheldTool('list_messages', {box: 'inbox', status: 'unread'}));
        await seedFor(['never shown one', 'never shown two']);

        const receipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({all: true}));

        expect(receipt.readCount, 'the shown message cleared').toBe(1);
        expect(receipt.withheldUnseenCount, 'the two unshown are counted, not hidden').toBe(2)
    });

    /** Storage-side truth, so a cache-only assertion cannot stand in for durability. */
    const storedSeenAtOf = messageId => {
        const row = GraphService.db.storage.db
            .prepare('SELECT data FROM Nodes WHERE id = ?').get(messageId);

        return row ? (JSON.parse(row.data).properties?.seenAt ?? null) : null
    };

    test('#17321 a FAILED seen write leaves cache and storage coherent, and the next listing RETRIES', async () => {
        // The defect this arm exists for is one the boundary correction introduced, not a
        // pre-existing one: the write-once guard reads the CACHED `seenAt`, so a cache-FIRST write
        // that then fails to persist marks the row seen for the life of the process while storage
        // still says null — and every later listing skips it, because the guard sees the value its
        // own failed attempt left behind. Writing cache only AFTER a confirmed durable write is what
        // keeps the retry possible: there is no state to undo, because none was published.
        const
            {callTool}  = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs'),
            [directed]  = await seedFor(['the persist fails the first time']),
            storage     = GraphService.db.storage,
            originalSet = storage.setRecordPropertyIfAbsent.bind(storage);

        let failNext = true;

        // The seam is the NARROW writer, not `addNodes` — the seen path no longer replaces the record.
        storage.setRecordPropertyIfAbsent = (...args) => {
            if (failNext) {
                failNext = false;
                throw new Error('simulated storage failure');
            }

            return originalSet(...args)
        };

        try {
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callTool('list_messages', {box: 'inbox', status: 'unread'}));

            // Coherent, not merely unset: cache must not claim a durability storage does not have.
            expect(seenAtOf(directed), 'cache is not published when the write fails').toBeNull();
            expect(storedSeenAtOf(directed), 'and storage never got it either').toBeNull();

            // The retry — the half a cache-first implementation fails.
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callTool('list_messages', {box: 'inbox', status: 'unread'}));

            expect(seenAtOf(directed), 'the next listing retries the write').toBeTruthy();
            expect(storedSeenAtOf(directed), 'and this time it is durable').toBeTruthy()
        } finally {
            storage.setRecordPropertyIfAbsent = originalSet
        }
    });

    test('#17321 an interposed storage field SURVIVES the seen write — node carrier', async () => {
        // The whole-record hazard. The interposition MUST happen inside the write seam, not before
        // the listing: an earlier version of this arm interposed up front and passed even against a
        // document-replacing write, because the listing refreshes cache from storage and the field
        // was simply back in the record before the write ran. Vacuous, and it looked correct.
        //
        // Interposing at the seam pins the one ordering that matters — committed AFTER this process
        // last read the row, BEFORE it writes — which is exactly the cross-process race.
        const
            {callTool}  = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs'),
            [directed]  = await seedFor(['an interposed field must survive']),
            storage     = GraphService.db.storage,
            sqlite      = storage.db,
            originalSet = storage.setRecordPropertyIfAbsent.bind(storage);

        let interposed = false;

        storage.setRecordPropertyIfAbsent = (...args) => {
            if (!interposed) {
                interposed = true;
                sqlite.prepare(
                    `UPDATE Nodes SET data = json_set(data, '$.properties.concurrentProbe', 'interposed') WHERE id = ?`
                ).run(directed)
            }

            return originalSet(...args)
        };

        try {
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callTool('list_messages', {box: 'inbox', status: 'unread'}));
        } finally {
            storage.setRecordPropertyIfAbsent = originalSet
        }

        const stored = JSON.parse(
            sqlite.prepare('SELECT data FROM Nodes WHERE id = ?').get(directed).data
        ).properties;

        expect(interposed, 'precondition: the seam must actually have been reached').toBe(true);
        expect(stored.seenAt, 'the seen write landed').toBeTruthy();
        expect(stored.concurrentProbe, 'and it did not erase the interposed field').toBe('interposed')
    });

    test('#17321 the DELIVERED_TO carrier has the same failure/retry diagonal as the node', async () => {
        // Broadcasts carry seen state on the per-recipient edge, so the edge needs its own proof —
        // a node-only arm would leave the broadcast path free to regress independently.
        const
            {callTool}  = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs'),
            storage     = GraphService.db.storage,
            originalSet = storage.setRecordPropertyIfAbsent.bind(storage);

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({
                to: 'AGENT:*', subject: 'broadcast seen state', body: 'edge carrier'
            }));

        const edgeSeenAt = () => {
            const row = storage.db.prepare(
                `SELECT data FROM Edges WHERE type = 'DELIVERED_TO' AND target = ? LIMIT 1`
            ).get('@bob');

            return row ? (JSON.parse(row.data).properties?.seenAt ?? null) : null
        };

        let failNext = true;

        storage.setRecordPropertyIfAbsent = (...args) => {
            if (failNext) {
                failNext = false;
                throw new Error('simulated edge storage failure');
            }

            return originalSet(...args)
        };

        try {
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callTool('list_messages', {box: 'inbox', status: 'unread'}));

            expect(edgeSeenAt(), 'the failed edge write left storage clean').toBeNull();

            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callTool('list_messages', {box: 'inbox', status: 'unread'}));

            expect(edgeSeenAt(), 'and the next listing retries it on the edge too').toBeTruthy()
        } finally {
            storage.setRecordPropertyIfAbsent = originalSet
        }
    });

    /**
     * Interposes a storage-only field at the write seam, then runs `mutate` and reports whether the
     * interposed field survived. The interposition must land AFTER this process last read the row and
     * BEFORE it writes — interposing up front proves nothing, because the read that precedes the
     * write refreshes cache from storage and carries the field back in.
     */
    const survivesInterposition = async ({table, id, mutate}) => {
        const
            storage = GraphService.db.storage,
            sqlite  = storage.db,
            // Interpose on BOTH write paths, so the arm tests the PROPERTY (does the field survive)
            // rather than the implementation (is the narrow writer used). Hooking only the narrow
            // path makes a whole-record regression fail the precondition instead of the probe —
            // still red, but red for the wrong reason and far less diagnosable.
            originals = {
                setRecordProperty: storage.setRecordProperty.bind(storage),
                addNodes         : storage.addNodes.bind(storage),
                addEdges         : storage.addEdges.bind(storage)
            };

        let interposed = false;

        const interpose = () => {
            if (interposed) return;
            interposed = true;
            sqlite.prepare(
                `UPDATE ${table} SET data = json_set(data, '$.properties.concurrentProbe', 'interposed') WHERE id = ?`
            ).run(id)
        };

        for (const name of Object.keys(originals)) {
            storage[name] = (...args) => { interpose(); return originals[name](...args) }
        }

        try {
            await mutate()
        } finally {
            for (const [name, fn] of Object.entries(originals)) storage[name] = fn
        }

        const row = sqlite.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id);

        return {
            interposed,
            probe: row ? (JSON.parse(row.data).properties?.concurrentProbe ?? null) : null
        }
    };

    test('#17486 readAt survives an interposed storage field — NODE carrier', async () => {
        // The whole-record clobber, on the carrier that never had the edge overlay. Before the
        // migration this wrote the entire node from a cached copy, so a field committed inside the
        // write window was erased.
        const [directed] = await seedFor(['read receipt must not clobber']);

        const {interposed, probe} = await survivesInterposition({
            table : 'Nodes',
            id    : directed,
            mutate: () => RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                MailboxService.markRead({messageId: directed}))
        });

        expect(interposed, 'precondition: the write seam was reached').toBe(true);
        expect(probe, 'the interposed field survived the readAt write').toBe('interposed');
        expect(GraphService.db.nodes.get(directed).properties.readAt, 'and readAt landed').toBeTruthy()
    });

    test('#17486 archivedAt survives an interposed storage field — NODE carrier', async () => {
        // Same carrier, different receipt. A fix applied to readAt alone would leave this red, which
        // is the asymmetry the whole ticket exists to end.
        const [directed] = await seedFor(['archive must not clobber either']);

        const {interposed, probe} = await survivesInterposition({
            table : 'Nodes',
            id    : directed,
            mutate: () => RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                MailboxService.archiveMessage({messageId: directed}))
        });

        expect(interposed, 'precondition: the write seam was reached').toBe(true);
        expect(probe, 'the interposed field survived the archivedAt write').toBe('interposed')
    });

    test('#17486 readAt survives an interposed storage field — DELIVERED_TO carrier', async () => {
        // The AC's point: both carriers must demonstrably share ONE mechanism. Without an edge arm,
        // "they share a writer" is an assertion about the source rather than about behaviour.
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: 'AGENT:*', subject: 'edge receipt', body: 'narrow write'}));

        const edgeId = GraphService.db.storage.db.prepare(
            `SELECT id FROM Edges WHERE type = 'DELIVERED_TO' AND target = ? LIMIT 1`
        ).get('@bob')?.id;

        expect(edgeId, 'precondition: the broadcast produced a delivery edge for @bob').toBeTruthy();

        const {interposed, probe} = await survivesInterposition({
            table : 'Edges',
            id    : edgeId,
            mutate: () => RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                MailboxService.markRead({all: true, includeUnseen: true}))
        });

        expect(interposed, 'precondition: the write seam was reached').toBe(true);
        expect(probe, 'the interposed field survived the edge readAt write').toBe('interposed')
    });

    test('#17486 readAt is NOT write-once — a second write still lands', async () => {
        // Guards the variant choice. `seenAt` takes the absence predicate because it means FIRST
        // shown; routing readAt through the same helper would silently drop every write after the
        // first, and every arm above would still pass.
        const
            [directed] = await seedFor(['read twice']),
            storage    = GraphService.db.storage,
            readAtOf   = () => JSON.parse(
                storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(directed).data
            ).properties?.readAt ?? null;

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({messageId: directed}));

        const first = readAtOf();

        expect(first).toBeTruthy();

        // A direct second write through the same narrow path must overwrite, not be refused. The
        // writers report whether a row was updated — a Boolean, the one fact a narrow write can
        // state: the GraphLog id they once returned came from `lastInsertRowid`, which SQLite
        // restores at trigger exit, so it named no log row and read 0 on a fresh connection (the
        // fresh-connection arm in the storage spec is the discriminating one).
        expect(storage.setRecordProperty('Nodes', directed, 'readAt', '2099-01-01T00:00:00.000Z'),
            'the unconditional writer reports that a row was updated').toBe(true);
        expect(readAtOf(), 'and the value actually changed').toBe('2099-01-01T00:00:00.000Z');

        // The paired control: the write-once variant refuses, which is why the two are separate.
        expect(storage.setRecordPropertyIfAbsent('Nodes', directed, 'readAt', '2100-01-01T00:00:00.000Z'),
            'the write-once variant refuses an already-set field').toBe(false)
    });

    /**
     * Deletes the record's storage row AT the write seam — after this process last read the row, and
     * immediately before the narrow UPDATE runs — then returns the receipt `mutate` produced.
     *
     * The timing carries the whole arm. Deleting up front never reaches the writer at all: the
     * authorization read ahead of it fails and the operation takes a not-found path, so the probe
     * would pass while `writeReceiptField` stayed untested. Deleting inside the writer reproduces
     * the exact state the outcome vocabulary exists for — an authorized, cached record whose row is
     * gone from storage — and it is the only way to reach `RECEIPT_WRITE.missingRow`.
     */
    const removeRowAtWriteSeam = async ({table, id, mutate}) => {
        const
            storage  = GraphService.db.storage,
            sqlite   = storage.db,
            original = storage.setRecordProperty.bind(storage);

        let removed = false;

        storage.setRecordProperty = (...args) => {
            if (!removed) {
                removed = true;
                sqlite.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id)
            }

            return original(...args)
        };

        try {
            // Sequenced, not inlined into the object literal: property values evaluate in source
            // order, so `{removed, receipt: await mutate()}` would capture `removed` as false.
            const receipt = await mutate();

            return {receipt, removed, survivingRows: sqlite.prepare(
                `SELECT COUNT(*) AS total FROM ${table} WHERE id = ?`
            ).get(id).total}
        } finally {
            storage.setRecordProperty = original
        }
    };

    test('#17486 a vanished NODE row yields an honest failure receipt, not a false read', async () => {
        // The node control. Before the outcome split, a narrow UPDATE that matched no row was
        // indistinguishable from a durable one at the boolean, so this returned status:'read' with
        // the no-storage warning — telling an operator their receipt lives in memory when the
        // helper had deliberately not touched cache and the value existed nowhere at all.
        const [directed] = await seedFor(['the row vanishes under the write']);

        const {receipt, removed, survivingRows} = await removeRowAtWriteSeam({
            table : 'Nodes',
            id    : directed,
            mutate: () => RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                MailboxService.markRead({messageId: directed}))
        });

        expect(removed,       'precondition: the write seam was reached and the row deleted there').toBe(true);
        expect(survivingRows, 'precondition: the UPDATE therefore had no row to match').toBe(0);

        expect(receipt.status,    'the receipt does not claim the message was read').toBe('not_applied');
        expect(receipt.durable,   'and does not claim durability').toBe(false);
        expect(receipt.retryable, 'and tells the caller the state is worth retrying').toBe(true);
        expect(receipt.warning, 'the wording must not be the no-storage one, which asserts an in-memory apply that did not happen')
            .not.toContain('applied in memory');

        // Cache is the other half of the honesty. `writeReceiptField` returns before mutating it, so
        // a subsequent read must not surface a readAt that reached neither storage nor RAM.
        expect(GraphService.db.nodes.get(directed)?.properties?.readAt ?? null,
            'and the in-memory copy was left unchanged rather than made to disagree with storage').toBeNull()
    });

    test('#17486 a vanished EDGE row fails the same way — one mechanism, both carriers', async () => {
        // The edge control. The node arm alone would leave "both carriers share one writer" as a
        // claim about the source; a broadcast receipt travels the DELIVERED_TO edge, and a fix that
        // only reached the node path would keep lying here.
        const {messageId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: 'AGENT:*', subject: 'edge row vanishes', body: 'narrow write'}));

        const edge = GraphService.db.edges.items.find(candidate =>
            candidate.type === 'DELIVERED_TO' && candidate.source === messageId && candidate.target === '@bob');

        expect(edge, 'precondition: the broadcast produced a delivery edge for @bob').toBeTruthy();

        const {receipt, removed, survivingRows} = await removeRowAtWriteSeam({
            table : 'Edges',
            id    : edge.id,
            mutate: () => RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                MailboxService.markRead({messageId}))
        });

        expect(removed,       'precondition: the write seam was reached and the edge row deleted there').toBe(true);
        expect(survivingRows, 'precondition: the UPDATE therefore had no row to match').toBe(0);

        expect(receipt.status,    'the broadcast receipt does not claim the message was read').toBe('not_applied');
        expect(receipt.durable,   'and does not claim durability').toBe(false);
        expect(receipt.retryable, 'and tells the caller the state is worth retrying').toBe(true);
        expect(receipt.warning, 'with the same honest wording the node carrier uses')
            .not.toContain('applied in memory');

        expect(GraphService.db.edges.get(edge.id)?.properties?.readAt ?? null,
            'and the cached edge was left unchanged').toBeNull()
    });

    test('#17321 first-seen is write-once — a second listing does not restamp', async () => {
        // Without this, the cache-last ordering above could be "correct" by simply rewriting `seenAt`
        // on every listing, which would make the timestamp mean "last listed" instead of "first shown".
        const
            {callTool} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs'),
            [directed] = await seedFor(['stamped exactly once']);

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            callTool('list_messages', {box: 'inbox', status: 'unread'}));

        const firstSeenAt = seenAtOf(directed);

        expect(firstSeenAt).toBeTruthy();

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            callTool('list_messages', {box: 'inbox', status: 'unread'}));

        expect(seenAtOf(directed), 'seenAt means FIRST shown, not last listed').toBe(firstSeenAt);
        expect(storedSeenAtOf(directed), 'and storage agrees').toBe(firstSeenAt)
    });

    test('#15913 markRead all mode returns an explicit compact no-op and rejects ambiguous input', async () => {
        const {callTool} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs');
        const receipt    = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            callTool('mark_read', {all: true})
        );

        expect(receipt).toMatchObject({
            status         : 'noop',
            matchedCount   : 0,
            readCount      : 0,
            durableCount   : 0,
            failureCount   : 0,
            nonDurableCount: 0,
            failures       : [],
            nonDurable     : []
        });

        await expect(MailboxService.markRead({
            all      : true,
            messageId: 'MESSAGE:ambiguous'
        })).rejects.toThrow(/either messageId or all: true/);
        await expect(MailboxService.markRead({})).rejects.toThrow(/requires messageId or all: true/);
    });

    test('#15253 a mark resolves through the same repair the read path uses — a cold cache is not a missing message', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const {messageId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: '@bob', subject: 'peer-process write', body: 'served but unmarkable'})
        );

        // The SENT_TO edge is what authorizes the mark, and it is the piece the read path repairs
        // from the WAL before serving.
        expect(damageEdgeProjection(messageId, 'SENT_TO')).toBeGreaterThan(0);


        // The mark is probed WITHOUT a preceding read. A read first would repair the projection and
        // hand the mark a healed graph — the test would then pass against the defect it claims to
        // pin, which is exactly what the first draft of this spec did.
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            const result = await MailboxService.markRead({messageId});
            expect(result).toMatchObject({messageId, status: 'read'});
            expect(result.readAt).toBeTruthy();
        });
    });

    test('#15027 markRead canonicalizes both bound identity and drifted direct SENT_TO targets', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        for (const target of ['bob', '@@bob', 'AGENT:@bob']) {
            const {messageId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                MailboxService.addMessage({to: '@bob', subject: `legacy ${target}`, body: 'canonicalize both sides'})
            );

            retargetMessageEdge(messageId, 'SENT_TO', target);

            const result = await RequestContextService.run({agentIdentityNodeId: '@@bob'}, () =>
                MailboxService.markRead({messageId})
            );

            expect(result).toMatchObject({messageId, status: 'read'});
            expect(result.readAt).toBeTruthy();
        }
    });

    test('#15322 a broadcast recipient whose OWN delivery edge is damaged is repaired, not denied because peers survive', async () => {
        // Two recipients registered BEFORE the broadcast, so the send-time audience snapshot includes
        // both and each gets a per-recipient DELIVERED_TO edge.
        GraphService.upsertNode({id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}});
        GraphService.upsertNode({id: '@dana',    type: 'AgentIdentity', name: 'Dana',    properties: {accountType: 'agent'}});

        const {messageId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: 'AGENT:*', subject: 'broadcast to the herd', body: 'delivery edges per recipient'})
        );

        // Damage ONLY @charlie's DELIVERED_TO edge — storage AND cache, so `getAdjacentNodes` cannot
        // lazily heal it before the mark resolves. autoSave stays on (the damage must echo to storage);
        // this is the read-path repair lane's storage-damage instrument, narrowed to a single recipient.
        const charlieEdges = GraphService.db.edges.items.filter(edge =>
            edge.source === messageId && edge.type === 'DELIVERED_TO' && /charlie/i.test(String(edge.target))
        );
        // Control 1: the damage target exists. A scenario that damages nothing proves nothing.
        expect(charlieEdges.length, 'charlie must have a delivery edge to damage').toBe(1);
        GraphService.db.edges.remove(charlieEdges);
        GraphService.db.vicinityLoadedNodes.clear();
        GraphService.db.lastAccessMap.clear();

        // Control 2: a PEER's edge survives. That surviving edge is exactly what makes
        // `hasBroadcastDeliveryEdges` true and drives the false denial — without it, the branch that
        // throws would never be reached and the test would pass for the wrong reason.
        const survivingPeer = GraphService.db.edges.items.filter(edge =>
            edge.source === messageId && edge.type === 'DELIVERED_TO' && /dana/i.test(String(edge.target))
        );
        expect(survivingPeer.length, "dana's edge must survive — the false-denial precondition").toBe(1);

        // The defect: @charlie is a legitimate audience member, but her edge is missing from the
        // projection while @dana's survives, and the cheap projection check has no DELIVERED_TO term,
        // so no repair fires. markRead then throws `Unauthorized`. A mark must never deny authorization
        // from a projection it has not reconciled against durable WAL truth.
        const result = await RequestContextService.run({agentIdentityNodeId: '@charlie'}, () =>
            MailboxService.markRead({messageId})
        );

        expect(result).toMatchObject({messageId, status: 'read'});
        expect(result.readAt).toBeTruthy();

        // The mark must land on the RESTORED per-recipient edge, not the shared MESSAGE node — writing
        // the latter is the cross-recipient read-state collapse this lane also exists to prevent.
        const restored = GraphService.db.edges.getByIndex('source', messageId).find(edge =>
            edge.source === messageId &&
            edge.type === 'DELIVERED_TO' &&
            /charlie/i.test(String(edge.target))
        );
        expect(restored, 'charlie edge rebuilt from the WAL').toBeTruthy();

        const stored = GraphService.db.storage.db.prepare(
            "SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Edges WHERE source = ? AND target = ? AND type = 'DELIVERED_TO'"
        ).get(messageId, '@charlie');
        const storedMessage = GraphService.db.storage.db.prepare(
            "SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Nodes WHERE id = ?"
        ).get(messageId);

        expect(stored?.readAt, 'the restored receipt carries the durable mark').toBe(result.readAt);
        expect(storedMessage?.readAt, 'the shared MESSAGE stays unread for other recipients').toBeNull();
    });

    test('#15322 a broadcast non-recipient registered AFTER send still fails closed — repair rebuilds only the snapshot', async () => {
        const {messageId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: 'AGENT:*', subject: 'send-time audience only', body: 'no retroactive membership'})
        );

        // Registered AFTER the broadcast, so never in the WAL audience snapshot: repair must NOT invent
        // a delivery edge, and the denial must stand — the fix reconciles against truth, it does not
        // authorize everyone who asks.
        GraphService.upsertNode({id: '@late', type: 'AgentIdentity', name: 'Late', properties: {accountType: 'agent'}});

        await expect(RequestContextService.run({agentIdentityNodeId: '@late'}, () =>
            MailboxService.markRead({messageId})
        )).rejects.toThrow(/Unauthorized: you are not the recipient/);
    });

    test('#15027 persisted family aliases stay fail-closed instead of changing meaning with the roster', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const {messageId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: '@bob', subject: 'corrupt family alias', body: 'must not authorize'})
        );

        retargetMessageEdge(messageId, 'SENT_TO', 'AGENT:claude/opus');

        await expect(RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({messageId})
        )).rejects.toThrow(/Unauthorized: you are not the recipient/);
    });

    test('#15027 list/count canonicalize direct request and sender-filter identities', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const {messageId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: '@bob', subject: 'normalized filters', body: 'one message'})
        );

        retargetMessageEdge(messageId, 'SENT_TO', 'bob');
        retargetMessageEdge(messageId, 'SENT_BY', '@@alice');
        fs.removeSync(messageWalDir);

        await RequestContextService.run({agentIdentityNodeId: '@@bob'}, async () => {
            const listed  = await MailboxService.listMessages({to: 'bob', fromIdentity: '@@alice'});
            const counted = await MailboxService.countMessages({to: 'bob', fromIdentity: '@@alice'});

            expect(listed.messages.map(message => message.messageId)).toEqual([messageId]);
            expect(counted.count).toBe(1);
        });
    });

    test('#15027 sibling authorization paths canonicalize stored direct identity spellings', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const archived = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: '@bob', subject: 'archive alias', body: 'archive me'})
        );
        retargetMessageEdge(archived.messageId, 'SENT_TO', '@@bob');
        await expect(RequestContextService.run({agentIdentityNodeId: 'bob'}, () =>
            MailboxService.getMessage({messageId: archived.messageId})
        )).resolves.toMatchObject({messageId: archived.messageId});
        await expect(RequestContextService.run({agentIdentityNodeId: 'bob'}, () =>
            MailboxService.archiveMessage({messageId: archived.messageId})
        )).resolves.toMatchObject({status: 'archived'});

        const retracted = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: '@bob', subject: 'sender alias', body: 'retract me'})
        );
        retargetMessageEdge(retracted.messageId, 'SENT_BY', 'alice');
        await expect(RequestContextService.run({agentIdentityNodeId: '@@alice'}, () =>
            MailboxService.deleteMessage({messageId: retracted.messageId})
        )).resolves.toMatchObject({status: 'retracted'});

        const task = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({
                to     : '@bob',
                subject: 'task alias',
                body   : 'transition me',
                task   : {state: 'Submitted'}
            })
        );
        retargetMessageEdge(task.messageId, 'SENT_TO', 'AGENT:@bob');
        await expect(RequestContextService.run({agentIdentityNodeId: 'bob'}, () =>
            MailboxService.transitionTask({taskId: task.messageId, newState: 'Working'})
        )).resolves.toMatchObject({success: true, task: {state: 'Working'}});
    });

    test('surgical repair preserves a DM readAt while restoring a lost routing edge (#14426)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'survives repair', body: 'read me' });
            msgId = res.messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.markRead({ messageId: msgId });
        });

        // mark_read must be DURABLE, not a cache-only mutation — the storage row is what any
        // cache reload (restart, peer process, repair) re-hydrates from.
        const storedReadAt = GraphService.db.storage.db
            .prepare(`SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Nodes WHERE id = ?`)
            .get(msgId);
        expect(storedReadAt.readAt).toBeTruthy();

        // Partial damage: the SENT_TO edge dies, the MESSAGE node (carrying readAt) stays intact.
        // The pre-fix repair re-projected the WHOLE record from the WAL — whose properties carry
        // the send-time readAt: null forever — resurrecting the message as unread.
        GraphService.db.storage.db.prepare('DELETE FROM Edges WHERE source = ? AND target = ? AND type = ?')
            .run(msgId, '@bob', 'SENT_TO');
        clearGraphCacheWithoutStorageMutation();

        const summary = await MailboxService.repairMessageGraphIntegrity({ids: [msgId]});
        expect(summary).toMatchObject({scanned: 1, repaired: 1, failed: 0});

        const restoredEdge = GraphService.db.storage.db
            .prepare('SELECT count(*) as count FROM Edges WHERE source = ? AND target = ? AND type = ?')
            .get(msgId, '@bob', 'SENT_TO');
        expect(restoredEdge.count).toBe(1);

        // The durable invariant: the repaired projection still carries the committed read-state
        // in STORAGE — the row every process re-hydrates from.
        const postRepair = GraphService.db.storage.db
            .prepare(`SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Nodes WHERE id = ?`)
            .get(msgId);
        expect(postRepair.readAt).toBeTruthy();

        const readBack = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.getMessage({messageId: msgId});
        });
        expect(readBack.readAt).toBeTruthy();
    });

    test('a FULL re-projection over an existing read DM preserves the committed readAt — the write choke-point is caller-proof (#14992)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'full replay must not unread me', body: 'committed' });
            msgId = res.messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.markRead({ messageId: msgId });
        });

        const {readWalMessagesByIds} = await import('../../../../../../ai/services/memory-core/helpers/messageWalStore.mjs');
        const [record]               = await readWalMessagesByIds({dir: messageWalDir, ids: [msgId]});
        expect(record?.id).toBe(msgId);

        // The empirical 2026-07-10 incident path: a projected record replayed through the FULL
        // path (marker loss, index divergence — whichever caller). The WAL properties carry the
        // send-time readAt: null forever; the node piece's storage-truth merge must win.
        await MailboxService._projectMessageWalRecord(record, {pumpWake: false});

        const postReplay = GraphService.db.storage.db
            .prepare(`SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Nodes WHERE id = ?`)
            .get(msgId);
        expect(postReplay.readAt).toBeTruthy();

        const readBack = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.getMessage({messageId: msgId});
        });
        expect(readBack.readAt).toBeTruthy();
    });

    test('full replay preserves the COMPLETE graph-owned surface: broadcast delivery readAt AND the retraction tombstone (#14992)', async () => {
        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: 'AGENT:*', subject: 'replay me broadly', body: 'original content' });
            msgId = res.messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.markRead({ messageId: msgId });
        });

        const {readWalMessagesByIds} = await import('../../../../../../ai/services/memory-core/helpers/messageWalStore.mjs');
        const [record]               = await readWalMessagesByIds({dir: messageWalDir, ids: [msgId]});
        expect(record?.id).toBe(msgId);

        const edgeReadAt = () => GraphService.db.storage.db
            .prepare(`SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Edges WHERE source = ? AND target = ? AND type = 'DELIVERED_TO'`)
            .get(msgId, '@bob');

        expect(edgeReadAt().readAt).toBeTruthy();

        // The first full replay: per-recipient read-state lives on the DELIVERED_TO edge, not the node —
        // the reviewer falsifier: pre-fix, this re-link stamped the WAL's readAt: null over it.
        await MailboxService._projectMessageWalRecord(record, {pumpWake: false});
        expect(edgeReadAt().readAt).toBeTruthy();

        // The sender's retraction is an IRREVERSIBLE decision: replay must never resurrect the
        // WAL's original subject/body over the tombstone.
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.deleteMessage({ messageId: msgId });
        });

        // The second full replay, over the tombstone + the read edge together.
        await MailboxService._projectMessageWalRecord(record, {pumpWake: false});

        const node = GraphService.db.storage.db
            .prepare(`SELECT json_extract(data, '$.properties.retracted') AS retracted, json_extract(data, '$.properties.subject') AS subject, json_extract(data, '$.properties.bodyText') AS bodyText FROM Nodes WHERE id = ?`)
            .get(msgId);

        expect(node.retracted).toBeTruthy();
        expect(node.subject).toBe('[retracted by sender]');
        expect(node.bodyText).toBe('[retracted by sender]');
        expect(node.subject).not.toBe('replay me broadly');
        expect(edgeReadAt().readAt).toBeTruthy()
    });

    test('the drain heals a lost marker on an intact projection WITHOUT rewriting graph state (#14992)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'marker-lost but projected', body: 'intact' });
            msgId = res.messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.markRead({ messageId: msgId });
        });

        // Simulate the crash window between projection commit and marker append: the graph is
        // fully intact (node + edges + committed readAt), only the marker line vanishes.
        const markerFiles = fs.readdirSync(messageWalDir).filter(name => name.endsWith('.graph.jsonl'));
        for (const name of markerFiles) {
            const filePath = path.join(messageWalDir, name);
            const kept     = fs.readFileSync(filePath, 'utf8').split('\n').filter(line => line.trim() && !line.includes(msgId));
            fs.writeFileSync(filePath, kept.length ? kept.join('\n') + '\n' : '');
        }
        expect((await readPendingMessageWalRecords({dir: messageWalDir, ids: [msgId]})).map(record => record.id)).toEqual([msgId]);

        // Pre-fix, this drain FULL-re-projected the intact record — resurrecting readAt: null
        // (the rollback amplifier). Issues-first, it only heals the marker.
        const summary = await MailboxService.drainPendingMessageGraphProjections({ids: [msgId]});
        expect(summary).toEqual({pending: 1, projected: 1, failed: 0});

        const postDrain = GraphService.db.storage.db
            .prepare(`SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Nodes WHERE id = ?`)
            .get(msgId);
        expect(postDrain.readAt).toBeTruthy();

        // marker healed: the record retired from the pending index
        expect(await readPendingMessageWalRecords({dir: messageWalDir, ids: [msgId]})).toHaveLength(0);
    });

    test('surgical repair does not append a second marker; only bounded metadata enrichment may do so (#14992, #16767)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'one marker only', body: 'no inflation' });
            msgId = res.messageId;
        });

        const countMarkerLines = () => fs.readdirSync(messageWalDir)
            .filter(name => name.endsWith('.graph.jsonl'))
            .reduce((count, name) => count + fs.readFileSync(path.join(messageWalDir, name), 'utf8')
                .split('\n').filter(line => line.includes(msgId)).length, 0);

        expect(countMarkerLines()).toBe(1);

        // Post-marker graph damage repairs the edge without another receipt (observed historical
        // inflation: 499 markers over 70 accepted records). One-time route/cohort compatibility
        // enrichment is the bounded exception: it appends metadata only when the original marker
        // predates those facts, never for ordinary surgical graph repair.
        GraphService.db.storage.db.prepare('DELETE FROM Edges WHERE source = ? AND target = ? AND type = ?')
            .run(msgId, '@bob', 'SENT_TO');
        clearGraphCacheWithoutStorageMutation();

        const summary = await MailboxService.repairMessageGraphIntegrity({ids: [msgId]});
        expect(summary).toMatchObject({scanned: 1, repaired: 1, failed: 0});

        expect(countMarkerLines()).toBe(1);
    });

    test('unread counts are stable across consecutive cold-cache listMessages calls — reads never revert reads (#14797)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'stable', body: 'count me once' });
            msgId = res.messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.markRead({ messageId: msgId });
        });

        clearGraphCacheWithoutStorageMutation();

        const firstPass = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.listMessages({status: 'all'});
        });
        const secondPass = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.listMessages({status: 'all'});
        });

        const unreadOf = result => result.messages.filter(message => !message.readAt).length;
        const target   = result => result.messages.find(message => message.messageId === msgId);

        // The invariant: a read operation never reverts a committed mark_read — so two
        // consecutive cold-cache reads agree with each other AND with the committed state.
        expect(target(firstPass)?.readAt).toBeTruthy();
        expect(target(secondPass)?.readAt).toBeTruthy();
        expect(unreadOf(secondPass)).toBe(unreadOf(firstPass));
    });

    test('a pure cold-cache vicinity re-hydration is storage-neutral (#14426)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'probe', body: 'probe body' });
            msgId = res.messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.markRead({ messageId: msgId });
        });

        const before = GraphService.db.storage.db
            .prepare(`SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Nodes WHERE id = ?`)
            .get(msgId);
        expect(before.readAt).toBeTruthy();

        clearGraphCacheWithoutStorageMutation();

        // Read-only operation: hydrate the vicinity from storage. Storage must be bit-identical after.
        GraphService.db.getAdjacentNodes(msgId, 'outbound');

        const after = GraphService.db.storage.db
            .prepare(`SELECT json_extract(data, '$.properties.readAt') AS readAt FROM Nodes WHERE id = ?`)
            .get(msgId);
        expect(after.readAt).toBeTruthy();
    });

    test('surgical repair preserves a broadcast delivery readAt while restoring a lost sender edge (#14426)', async () => {
        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: 'AGENT:*', subject: 'broadcast survives', body: 'all hands' });
            msgId = res.messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.markRead({ messageId: msgId });
        });

        // Partial damage away from the delivery edges: the read-state lives on @bob's
        // DELIVERED_TO edge and must survive the repair of the unrelated SENT_BY loss.
        GraphService.db.storage.db.prepare('DELETE FROM Edges WHERE source = ? AND target = ? AND type = ?')
            .run(msgId, '@alice', 'SENT_BY');
        clearGraphCacheWithoutStorageMutation();

        const summary = await MailboxService.repairMessageGraphIntegrity({ids: [msgId]});
        expect(summary).toMatchObject({scanned: 1, repaired: 1, failed: 0});

        const readBack = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.getMessage({messageId: msgId});
        });
        expect(readBack.readAt).toBeTruthy();

        const restoredEdge = GraphService.db.storage.db
            .prepare('SELECT count(*) as count FROM Edges WHERE source = ? AND target = ? AND type = ?')
            .get(msgId, '@alice', 'SENT_BY');
        expect(restoredEdge.count).toBe(1);
    });

    test('listMessages outbox mode retrieves sent messages', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({ to: '@bob', subject: 'Outbox Msg 1', body: '1' });
            await MailboxService.addMessage({ to: '@bob', subject: 'Outbox Msg 2', body: '2' });

            const outboxRes = await MailboxService.listMessages({ box: 'outbox' });
            expect(outboxRes.messages.length).toBe(2);
            expect(outboxRes.messages[0].from).toBe('@alice');
            expect(outboxRes.messages[0].to).toBe('@bob');

            const inboxRes = await MailboxService.listMessages({ box: 'inbox' });
            expect(inboxRes.messages.length).toBe(0);
        });
    });

    test('#16960 listMessages projects only indexed routing candidates, never the full edge store', async () => {
        GraphService.upsertNode({id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}});
        GraphService.upsertNode({id: 'THREAD:indexed', type: 'THREAD', name: 'Indexed Thread', properties: {}});
        GraphService.upsertNode({id: 'ISSUE:indexed', type: 'ISSUE', name: 'Indexed Issue', properties: {}});
        GraphService.upsertNode({id: 'CONCEPT:indexed', type: 'CONCEPT', name: 'Indexed Concept', properties: {}});
        GraphService.upsertNode({id: 'UNRELATED:source', type: 'UNRELATED', name: 'Unrelated Source', properties: {}});

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        let directId, broadcastId;
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            directId = (await MailboxService.addMessage({
                to            : '@bob',
                subject       : 'indexed direct',
                body          : 'direct body',
                partOfThread  : 'THREAD:indexed',
                relatedTickets: ['ISSUE:indexed'],
                taggedConcepts: ['CONCEPT:indexed']
            })).messageId;
            broadcastId = (await MailboxService.addMessage({
                to     : 'AGENT:*',
                subject: 'indexed broadcast',
                body   : 'broadcast body'
            })).messageId;
        });

        // An unrelated target-@bob edge proves the target index is still type-filtered. It must
        // neither become a mailbox candidate nor force a cache-wide scan.
        GraphService.linkNodes('UNRELATED:source', '@bob', 'UNRELATED', 1, {});

        const db = GraphService.db;
        db.getAdjacentNodes('@bob', 'inbound');
        db.getAdjacentNodes('AGENT:*', 'inbound');
        db.getAdjacentNodes(directId, 'outbound');
        db.getAdjacentNodes(broadcastId, 'outbound');
        db.acknowledgeLocalMutations();

        const
            originalItems  = db.edges._items,
            originalRepair = MailboxService.repairMessageGraphIntegrity;

        // The secondary index maps own independent Sets. Poisoning only full-array iteration is a
        // mutation witness: the former outer and per-message `db.edges.items` walks throw, while
        // `getByIndex('target'|'source', ...)` remains fully functional.
        db.edges._items = new Proxy(originalItems, {
            get(target, property, receiver) {
                if (property === Symbol.iterator) {
                    throw new Error('full edge-store iteration is forbidden in listMessages');
                }
                return Reflect.get(target, property, receiver)
            }
        });
        MailboxService.repairMessageGraphIntegrity = async () => ({scanned: 0, repaired: 0, failed: 0});

        try {
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
                const all = await MailboxService.listMessages({box: 'all'});
                expect(all.messages.map(message => message.subject).sort()).toEqual([
                    'indexed broadcast',
                    'indexed direct'
                ]);

                const direct = all.messages.find(message => message.messageId === directId);
                expect(direct).toMatchObject({
                    from          : '@alice',
                    to            : '@bob',
                    partOfThread  : 'THREAD:indexed',
                    relatedTickets: ['ISSUE:indexed']
                });

                const tagged = await MailboxService.listMessages({taggedConcepts: ['CONCEPT:indexed']});
                expect(tagged.messages.map(message => message.messageId)).toEqual([directId]);
            });
        } finally {
            MailboxService.repairMessageGraphIntegrity = originalRepair;
            db.edges._items = originalItems;
        }
    });

    test('#16960 indexed broadcast projection preserves first-match legacy receipt precedence', async () => {
        GraphService.upsertNode({id: 'bob', type: 'AgentIdentity', name: 'Legacy Bob', properties: {accountType: 'agent'}});

        let messageId;
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            messageId = (await MailboxService.addMessage({
                to     : 'AGENT:*',
                subject: 'duplicate legacy delivery',
                body   : 'receipt precedence'
            })).messageId;
        });

        const canonicalReceipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.markRead({messageId})
        );

        expect(canonicalReceipt.readAt).toBeTruthy();

        // Historical stores can contain an equivalent bare-id receipt beside the canonical one.
        // The former `getBroadcastDeliveryEdge(...).find(...)` contract selected the first match;
        // indexed projection must not silently let the later null receipt erase that read state.
        GraphService.linkNodes(messageId, 'bob', 'DELIVERED_TO', 1, {readAt: null});

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            const result  = await MailboxService.listMessages({status: 'read'});
            const message = result.messages.find(candidate => candidate.messageId === messageId);

            expect(message?.readAt).toBe(canonicalReceipt.readAt);
        });
    });

    test('listMessages pagination (limit/offset) boundary', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            for (let i = 0; i < 5; i++) {
                const res = await MailboxService.addMessage({ to: '@bob', subject: `Msg ${i}`, body: '...' });
                GraphService.db.nodes.get(res.messageId).properties.sentAt = new Date(1000000000000 + i * 1000).toISOString();
            }
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const page1 = await MailboxService.listMessages({ limit: 2, offset: 0 });
            expect(page1.messages.length).toBe(2);
            expect(page1.messages[0].subject).toBe('Msg 4'); // Sorted descending

            const page2 = await MailboxService.listMessages({ limit: 2, offset: 2 });
            expect(page2.messages.length).toBe(2);
            expect(page2.messages[0].subject).toBe('Msg 2');

            const page3 = await MailboxService.listMessages({ limit: 2, offset: 4 });
            expect(page3.messages.length).toBe(1);
            expect(page3.messages[0].subject).toBe('Msg 0');
        });
    });

    test('listMessages filters by threadId and fromIdentity', async () => {
        GraphService.upsertNode({ id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: 'thread-X', type: 'THREAD', name: 'Thread X', properties: {} });
        GraphService.upsertNode({ id: 'thread-Y', type: 'THREAD', name: 'Thread Y', properties: {} });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
            await PermissionService.grantPermission({ to: '@charlie', scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({ to: '@bob', subject: 'A1', body: '...', partOfThread: 'thread-X' });
            await MailboxService.addMessage({ to: '@bob', subject: 'A2', body: '...', partOfThread: 'thread-Y' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            await MailboxService.addMessage({ to: '@bob', subject: 'C1', body: '...', partOfThread: 'thread-X' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            // `fromIdentity` rather than `from` — the latter is blocked by AuthMiddleware
            // as a claim-of-authorship key. See MailboxService JSDoc.
            const filterFrom = await MailboxService.listMessages({ fromIdentity: '@alice' });
            expect(filterFrom.messages.length).toBe(2);

            const filterThread = await MailboxService.listMessages({ threadId: 'thread-X' });
            expect(filterThread.messages.length).toBe(2);

            const filterBoth = await MailboxService.listMessages({ fromIdentity: '@alice', threadId: 'thread-X' });
            expect(filterBoth.messages.length).toBe(1);
            expect(filterBoth.messages[0].subject).toBe('A1');
        });
    });

    test('listMessages PROJECTS partOfThread on the summary — thread membership is readable, not only filterable', async () => {
        GraphService.upsertNode({ id: 'thread-X', type: 'THREAD', name: 'Thread X', properties: {} });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({ to: '@bob', subject: 'threaded', body: '...', partOfThread: 'thread-X' });
            await MailboxService.addMessage({ to: '@bob', subject: 'loose', body: '...' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const {messages} = await MailboxService.listMessages({ status: 'all' });
            const threaded   = messages.find(message => message.subject === 'threaded');
            const loose      = messages.find(message => message.subject === 'loose');

            // The PART_OF_THREAD edge was resolved for filtering but never returned, so every
            // consumer of the summary read a thread-less mailbox. Callers group threads from
            // this field; an unthreaded message must stay absent rather than carry a null.
            expect(threaded.partOfThread).toBe('thread-X');
            expect(Object.hasOwn(loose, 'partOfThread')).toBe(false);
        });
    });

    test('addMessage supports 6 new edge types and priority', async () => {
        GraphService.upsertNode({ id: 'SESSION:123', type: 'SESSION', name: 'S123', properties: {} });
        GraphService.upsertNode({ id: 'SESSION:456', type: 'SESSION', name: 'S456', properties: {} });
        GraphService.upsertNode({ id: 'issue-10168', type: 'ISSUE', name: 'I10168', properties: {} });
        GraphService.upsertNode({ id: 'MESSAGE:abc', type: 'MESSAGE', name: 'MABC', properties: {} });
        GraphService.upsertNode({ id: 'THREAD:xyz', type: 'THREAD', name: 'TXYZ', properties: {} });
        GraphService.upsertNode({ id: 'CONCEPT:test', type: 'CONCEPT', name: 'CTest', properties: {} });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({
                to             : '@bob',
                subject        : 'Rich semantics',
                body           : 'body',
                priority       : 'high',
                originSessionId: 'SESSION:123',
                relatedSessions: ['SESSION:456'],
                relatedTickets : ['neomjs/neo#10168'],
                inReplyTo      : 'MESSAGE:abc',
                partOfThread   : 'THREAD:xyz',
                taggedConcepts : ['CONCEPT:test']
            });
            msgId = res.messageId;
            expect(res.priority).toBe('high');
        });

        const node = GraphService.db.nodes.get(msgId);
        expect(node.properties.priority).toBe('high');
        expect(node.properties.from).toBe('@alice');
        expect(node.properties.to).toBe('@bob');
        expect(node.properties.inReplyTo).toBe('MESSAGE:abc');
        expect(node.properties.partOfThread).toBe('THREAD:xyz');
        expect(node.properties.taggedConcepts).toEqual(['test']);
        expect(node.properties.wakeSuppressed).toBe(false);

        let edges = GraphService.db.edges.items.filter(e => e.source === msgId);
        expect(edges.find(e => e.type === 'ORIGINATES_IN' && e.target === 'SESSION:123')).toBeDefined();
        expect(edges.find(e => e.type === 'RELATED_SESSION' && e.target === 'SESSION:456')).toBeDefined();
        expect(edges.find(e => e.type === 'REFERENCES_TICKET' && e.target === 'issue-10168')).toBeDefined();
        expect(edges.find(e => e.type === 'IN_REPLY_TO' && e.target === 'MESSAGE:abc')).toBeDefined();
        expect(edges.find(e => e.type === 'PART_OF_THREAD' && e.target === 'THREAD:xyz')).toBeDefined();
        expect(edges.find(e => e.type === 'TAGGED_CONCEPT' && e.target === 'test')).toBeDefined();
        expect(GraphService.db.nodes.get('test').properties.canonicalConceptId).toBe('test');

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const byLegacyFilter = await MailboxService.listMessages({
                status        : 'all',
                taggedConcepts: ['CONCEPT:test']
            });

            expect(byLegacyFilter.messages.map(message => message.messageId)).toContain(msgId);
        });
    });

    test('addMessage persists wakeSuppressed mailbox-only messages as unread inbox items', async () => {
        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({
                to            : '@alice',
                subject       : 'Sunset handover',
                body          : 'handover payload',
                taggedConcepts: ['sunset-protocol-handover'],
                wakeSuppressed: true
            });
            msgId = res.messageId;

            const inbox = await MailboxService.listMessages({ status: 'unread' });
            expect(inbox.messages.map(msg => msg.messageId)).toContain(msgId);

            const message = await MailboxService.getMessage({ messageId: msgId });
            expect(message.wakeSuppressed).toBe(true);
            expect(message.readAt).toBeNull();
        });

        const node = GraphService.db.nodes.get(msgId);
        expect(node.properties.wakeSuppressed).toBe(true);
        expect(node.properties.taggedConcepts).toEqual(['sunset-protocol-handover']);
        expect(node.properties.from).toBe('@alice');
        expect(node.properties.to).toBe('@alice');
        expect(node.properties.readAt).toBeNull();
    });

    test('addMessage stores the writer stamp as given, and keeps a malformed one off the node', async () => {
        const {WRITER_STAMP_MAX_CHARS} = await import('../../../../../../ai/daemons/wake/sunsetReceipt.mjs'),
              stamp                    = {writerKey: 'v1:0123456789abcdef0123456789abcdef', writerTurn: 'turn-stamp-1'};
        let stampedId, malformedId;

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            stampedId = (await MailboxService.addMessage({
                to            : '@alice', subject: 'Sunset handover', body: 'handover payload',
                taggedConcepts: ['sunset-protocol-handover'], wakeSuppressed: true, ...stamp
            })).messageId;
            malformedId = (await MailboxService.addMessage({
                to       : '@alice', subject: 'A note', body: 'note', wakeSuppressed: true,
                writerKey: 'k'.repeat(WRITER_STAMP_MAX_CHARS + 1), writerTurn: ''
            })).messageId;
        });

        expect(GraphService.db.nodes.get(stampedId).properties).toMatchObject(stamp);
        expect(GraphService.db.nodes.get(malformedId).properties).not.toHaveProperty('writerKey');
        expect(GraphService.db.nodes.get(malformedId).properties).not.toHaveProperty('writerTurn');
    });

    test('#1739 + #1872 a sunset handover to self and the successor marker that answers it carry the server session as originSessionId; a note to self and a message to a peer carry none', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const ids = {};

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const send = async (key, args) => { ids[key] = (await MailboxService.addMessage(args, { serverSessionId: 'session-writer' })).messageId };

            await send('handover',      { to: '@alice', subject: 'Sunset handover', body: 'handover payload', taggedConcepts: ['sunset-protocol-handover'], wakeSuppressed: true });
            await send('successor',     { to: '@alice', subject: '[sunset successor] MESSAGE:handover', body: 'picked up', taggedConcepts: ['sunset-successor'], wakeSuppressed: true });
            await send('note',          { to: '@alice', subject: 'a note to self', body: 'note' });
            await send('peer',          { to: '@bob', subject: 'a peer message', body: 'hello', taggedConcepts: ['sunset-protocol-handover'] });
            await send('peerSuccessor', { to: '@bob', subject: 'a peer message', body: 'hello', taggedConcepts: ['sunset-successor'] });
        });

        for (const key of ['handover', 'successor']) {
            expect(GraphService.db.nodes.get(ids[key]).properties.originSessionId, key).toBe('session-writer');
        }

        for (const key of ['note', 'peer', 'peerSuccessor']) {
            expect(Object.hasOwn(GraphService.db.nodes.get(ids[key]).properties, 'originSessionId'), key).toBe(false);
        }
    });

    test('#1880 a sunset handover stores its wake time in UTC, and a refused one leaves no message behind', async () => {
        const handover = { to: '@alice', subject: 'Sunset handover', body: 'handover payload', taggedConcepts: ['sunset-protocol-handover'], wakeSuppressed: true },
              wakeAt   = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await expect(MailboxService.addMessage({ ...handover, wakeAt })).rejects.toThrow(/no rotation route/);

            GraphService.upsertNode({ id: 'WAKE_SUB:alice-rotate', type: 'WAKE_SUBSCRIPTION', properties: { agentIdentity: '@alice', trigger: 'SESSION_ROTATE', status: 'active' } });

            await expect(MailboxService.addMessage({ ...handover, wakeAt: 'tomorrow' })).rejects.toThrow(/Invalid wakeAt/);
            expect((await MailboxService.listMessages({ status: 'all' })).messages).toEqual([]);

            const { messageId } = await MailboxService.addMessage({ ...handover, wakeAt: String(Date.parse(wakeAt)), wakeEarly: false });

            expect(GraphService.db.nodes.get(messageId).properties).toMatchObject({ wakeAt, wakeEarly: false });
        });
    });

    test('#1250 addMessage rejects every wakeSuppressed direct message to a peer — the operator rule of 2026-10-24 retires the awareness carve-out', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const rule = /Cannot suppress wake for a direct message to a peer \(a peer address always wakes/;

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            // The specimen that drew the rule: a quiet ack. Nothing about it is "actionable", and
            // the recipient, idled out, would have read it at its next boot — hours later.
            await expect(MailboxService.addMessage({
                to            : '@bob',
                subject       : '[re: #1250 · ack] folded, nothing pending',
                body          : 'An awareness note to one peer.',
                wakeSuppressed: true
            })).rejects.toThrow(rule);

            // The arms the guard already refused keep refusing, now under the one rule.
            await expect(MailboxService.addMessage({
                to            : '@bob',
                subject       : '[review][REQUEST_CHANGES] #13290 — close-target gate',
                body          : 'This must wake the PR author.',
                wakeSuppressed: true
            })).rejects.toThrow(rule);

            await expect(MailboxService.addMessage({
                to            : '@bob',
                subject       : 'urgent direct escalation',
                body          : 'High-priority direct messages must wake.',
                priority      : 'high',
                wakeSuppressed: true
            })).rejects.toThrow(rule);

            // Omitting the flag is the fix the error names: the same ack lands, and wakes.
            const {messageId} = await MailboxService.addMessage({
                to     : '@bob',
                subject: '[re: #1250 · ack] folded, nothing pending',
                body   : 'An awareness note to one peer.'
            });
            expect(GraphService.db.nodes.get(messageId).properties.wakeSuppressed).toBe(false);
        });

        expect(GraphService.db.nodes.items.filter(node =>
            node.label === 'MESSAGE' &&
            node.properties?.wakeSuppressed === true
        )).toHaveLength(0);
    });

    test('#1250 the self-DM, a human recipient and a system sender keep the pre-rule arms', async () => {
        GraphService.upsertNode({id: '@operator', type: 'AgentIdentity', name: 'Operator', properties: {accountType: 'human'}});
        GraphService.upsertNode({id: '@sentinel', type: 'AgentIdentity', name: 'Sentinel', properties: {accountType: 'system'}});

        await RequestContextService.run({ agentIdentityNodeId: '@operator' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@sentinel', scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            // A seat's message to itself is not a message to a peer: the sunset handover stays quiet
            // (pinned above) and the pre-rule arms still guard the self-DM.
            await expect(MailboxService.addMessage({
                to            : '@alice',
                subject       : '[review][REQUEST_CHANGES] #13290 — a note to myself',
                body          : 'An actionable subject on a self-DM keeps its own reason.',
                wakeSuppressed: true
            })).rejects.toThrow(/Cannot suppress wake for actionable direct lifecycle subject/);

            // The human operator has no wake route an idled seat depends on: a quiet FYI to the
            // operator is accepted — publication custody (requestPublish) rides the same arm.
            const toOperator = await MailboxService.addMessage({
                to            : '@operator',
                subject       : '[fyi] the week plan is on main',
                body          : 'Read at your next queue drain.',
                wakeSuppressed: true
            });
            expect(GraphService.db.nodes.get(toOperator.messageId).properties.wakeSuppressed).toBe(true);
        });

        // A system principal writes audit records: mailbox-only by design, whatever the subject —
        // the KB alerting daemon's `deliveryMode: 'audit'` under its `@system` sender.
        await RequestContextService.run({ agentIdentityNodeId: '@sentinel' }, async () => {
            const audit = await MailboxService.addMessage({
                to            : '@bob',
                subject       : '[alert] the embed drain has stalled — audit record',
                body          : 'deliveryMode: audit',
                priority      : 'high',
                wakeSuppressed: true
            });
            const node = GraphService.db.nodes.get(audit.messageId);
            expect(node.properties.wakeSuppressed).toBe(true);
            expect(node.properties.senderPrincipalClass).toBe('system');
        });
    });

    test('addMessage defaults claim-class broadcasts to wakeSuppressed (#15987 — supersedes the #14100 polarity)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const ids = {};

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            // The default flip, red-proved: a claim BROADCAST with the flag OMITTED resolves to
            // quiet. Pre-flip this persisted false (fleet-wide wake); the collision defense lives
            // at the claim surfaces (assignee gate + intake claim-race re-check), not in the wake.
            ({messageId: ids.omittedBroadcast} = await MailboxService.addMessage({
                to     : 'AGENT:*',
                subject: '[lane-claim] #99999 — extract the foo helper',
                body   : 'Claiming the foo leaf.'
            }));

            // Explicit suppression is ACCEPTED — pre-flip the guard threw `collision-prone` here.
            ({messageId: ids.explicitBroadcast} = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : '[review-claim] PR #99998 — cross-family seat taken',
                body          : 'Seat claim.',
                wakeSuppressed: true
            }));

            // The contested-lane escalation survives as a sender ELECTION: explicit false wakes.
            ({messageId: ids.contested} = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : '[lane-claim] #99997 — contested-lane resolution, do not re-file',
                body          : 'First-claim-timestamp-wins resolution; this one must wake.',
                wakeSuppressed: false
            }));

            // Direct claims are NOT fan-out noise: the quiet default is scoped to `AGENT:*`,
            // so a DM keeps the plain default (wakes) while explicit suppression is now legal.
            ({messageId: ids.directOmitted} = await MailboxService.addMessage({
                to     : '@bob',
                subject: '[lane-claim] #99996 — the bar leaf',
                body   : 'Claiming bar, direct.'
            }));
        });

        expect(GraphService.db.nodes.get(ids.omittedBroadcast).properties.wakeSuppressed).toBe(true);
        expect(GraphService.db.nodes.get(ids.explicitBroadcast).properties.wakeSuppressed).toBe(true);
        expect(GraphService.db.nodes.get(ids.contested).properties.wakeSuppressed).toBe(false);
        expect(GraphService.db.nodes.get(ids.directOmitted).properties.wakeSuppressed).toBe(false);
    });

    /**
     * @summary The quiet default is scoped to `AGENT:*` fan-out, not to a tag vocabulary.
     *
     * The predecessor suppressed broadcasts only when `collisionPreventionTag` matched, so
     * the routine lifecycle vocabulary — `pr-merged`, `merge-readiness`, `PR-opened`, `handoff`,
     * `defect-note` — woke every active seat unless its author remembered the flag. Every subject
     * below is chosen so the classifier returns `null`: an arm using a claim-class subject would
     * pass under the OLD code too and would prove nothing about the change.
     */
    test('#17646 an AGENT:* broadcast is quiet with the flag omitted WHATEVER its subject', async () => {
        // Real lifecycle subjects from the live corpus, none of them collision-classified.
        const lifecycleSubjects = [
            '[pr-merged][PR #17652 @ b909f8baa2][#17647 closed]',
            '[merge-readiness][PR #17652][APPROVED cross-family · CLEAN] → @tobiu',
            '[PR-opened][PR #17653 → #17533]',
            '[handoff][claimable][PR #17650 / #17645]',
            '[defect-note] manage_wake_subscription resync throws on an empty endpoint',
            '[runtime-maintenance-complete][OC/MC/KB/Fleet][7f608560b0]'
        ];

        const ids = [];

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            for (const subject of lifecycleSubjects) {
                // NON-VACUITY: this is the whole point of the arm. If any of these classified as a
                // collision tag, the old default would already have quieted it.
                expect(collisionPreventionTag({subject}), `must NOT be collision-classified: ${subject}`).toBe(null);

                const {messageId} = await MailboxService.addMessage({to: 'AGENT:*', subject, body: 'status'});
                ids.push([subject, messageId]);
            }
        });

        for (const [subject, id] of ids) {
            expect(GraphService.db.nodes.get(id).properties.wakeSuppressed, subject).toBe(true);
        }
    });

    test('#17646 the sender election survives on a non-claim broadcast, and 1:1 traffic is untouched', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        const ids = {};

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            // Explicit `false` still wakes the fleet — the inversion changed the DEFAULT, not the
            // election. Verified red against a change that made broadcasts unconditionally quiet.
            ({messageId: ids.elected} = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : '[alert] the embed drain has stalled — semantic recall is degrading',
                body          : 'Fleet-wide alarm.',
                wakeSuppressed: false
            }));

            // The operator's boundary: a DIRECT message with the flag omitted still wakes. The
            // noise was never in 1:1 traffic, and an inversion that leaked into it would be the
            // mirror defect — a reviewer's REQUEST_CHANGES arriving at next boot.
            ({messageId: ids.direct} = await MailboxService.addMessage({
                to     : '@bob',
                subject: '[review-result][PR #99999][REQUEST_CHANGES]',
                body   : 'One blocking RA.'
            }));
        });

        expect(GraphService.db.nodes.get(ids.elected).properties.wakeSuppressed).toBe(false);
        expect(GraphService.db.nodes.get(ids.direct).properties.wakeSuppressed).toBe(false);
    });

    /**
     * @summary `priority: 'high'` and a suppressed wake cannot silently disagree.
     *
     * Before the quiet default this pair was an authoring slip; after it, it is what every
     * high-priority broadcast becomes by default, so the message would read as urgent in every
     * listing while nothing woke for it. The gate makes the sender resolve the contradiction.
     */
    test('#17646 priority high on an AGENT:* broadcast is rejected unless the wake is elected', async () => {
        // Self-contained: the direct arm below needs its own grant, since state does not carry
        // across tests in this suite.
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
        });

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            // Omitted flag → quiet by default → `high` claims urgency nothing wakes for.
            await expect(MailboxService.addMessage({
                to      : 'AGENT:*',
                subject : '[pr-merged][PR #99999] shipped',
                body    : 'status',
                priority: 'high'
            })).rejects.toThrow(/high.*AGENT:\*.*wakeSuppressed: false|wakeSuppressed: false.*priority: 'normal'/s);

            // Explicit `true` + high is DURABLE-HIGH and is ACCEPTED: file it at the top of the
            // queue, interrupt nobody. Narrowed in review — the first cut rejected this and would
            // have made a real producer's alert unsendable (see the composed arm below).
            const {messageId: durableHigh} = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : '[pr-merged][PR #99998] shipped',
                body          : 'status',
                priority      : 'high',
                wakeSuppressed: true
            });

            expect(GraphService.db.nodes.get(durableHigh).properties.wakeSuppressed).toBe(true);

            // The error has to name BOTH knobs, or the author cannot tell which one to move.
            let message = '';
            try {
                await MailboxService.addMessage({to: 'AGENT:*', subject: '[handoff] x', body: 'y', priority: 'high'});
            } catch (e) {
                message = e.message;
            }
            expect(message).toContain('wakeSuppressed: false');
            expect(message).toContain("priority: 'normal'");

            // ACCEPTED: the two knobs agree. This is the shape the orchestrator's stall alarms use.
            const {messageId} = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : '[alert] REM consolidation has stalled',
                body          : 'Fleet-wide alarm.',
                priority      : 'high',
                wakeSuppressed: false
            });

            expect(GraphService.db.nodes.get(messageId).properties.wakeSuppressed).toBe(false);

            // UNAFFECTED: a high-priority DIRECT message needs no election — it already wakes.
            const {messageId: directId} = await MailboxService.addMessage({
                to      : '@bob',
                subject : '[review-request][PR #99997] you are the cross-family seat',
                body    : 'Please review.',
                priority: 'high'
            });

            expect(GraphService.db.nodes.get(directId).properties.wakeSuppressed).toBe(false);
        });
    });

    /**
     * @summary The composed acceptance seam, using a real producer's exact argument shape.
     *
     * `KbAlertingService.dispatchA2A` builds `{to, subject, body, priority, wakeSuppressed}` where
     * `priority` is `severity === 'critical' ? 'high' : 'normal'` and `wakeSuppressed` is
     * `deliveryMode === 'audit'`. A rule with a `critical` severity, `audit` delivery and an
     * `a2a:AGENT:*` channel therefore produces high + suppressed + broadcast.
     *
     * This arm exists because a capture stub cannot see the defect: the producer's own dispatcher
     * catches and logs, so a rejection here does not surface as a failed send — the durable alert
     * is simply LOST. Only the real acceptance seam can prove the message is accepted. RED before
     * the gate was narrowed to fire on silence rather than on explicit suppression.
     */
    test('#17646 a critical AUDIT broadcast in a real producer shape is ACCEPTED, not rejected', async () => {
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            const {messageId} = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : '[kb-alert][critical] retention sweep breached its floor',
                body          : 'Durable audit alert; nobody is woken for it.',
                priority      : 'high',                 // severity === 'critical'
                wakeSuppressed: true                    // deliveryMode === 'audit'
            });

            const node = GraphService.db.nodes.get(messageId);

            expect(node.properties.wakeSuppressed).toBe(true);
            expect(node.properties.priority).toBe('high');
        });
    });

    /**
     * @summary The quiet-by-default seam covers the collision CLASS, and only where a tag is structural.
     *
     * Every subject below is VERBATIM from the live `AGENT:*` corpus (2026-07-24T21:46Z →
     * 2026-07-25T13:07Z). That is deliberate: the predecessor `/^\s*\[lane-claim\]/i` passed every
     * hand-written fixture anyone had thought to author, while 8 of 15 real claims walked past it
     * because the fleet writes `[ticket-created][lane-claim][#N]`. The corpus is the reproducer —
     * the same subjects that once proved the wake-mandatory guard's coverage now prove the
     * default-quiet seam's coverage (the polarity flipped; the matcher did not).
     */
    test('#15905 corpus: collision signals default to suppressed in NON-LEADING tag positions and across the class (#15987)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            // The 8 real subjects the `^`-anchored predecessor let through, plus the wider class.
            const collisionSubjects = [
                '[ticket-created][lane-claim][#15900] ai:config-print — dump resolved AiConfig leaves at a head',
                '[ticket-created][lane-claim][#15886] the ESM-module-cache pollution class — split from #15874',
                '[ticket-created][lane-claim][#15899] + [pr-opened][PR #15901] the morph beat found a SECOND defect',
                '[ticket-created][lane-claim][#15875] the AC5 crash root-caused: logger.mjs carries a live A1 fallback',
                '[ticket-created][lane-claim][#15873] ADR 0012 §2.2 alignment + firing-history correction',
                '[ticket-created][lane-claim][#15868] Found it: the registry says createdAt is immutable, the reconciler deletes it',
                '[ticket-created][lane-claim][#15863] The 4th+5th engine-fact sites are PROSE',
                // Compound subject: the claim rides AFTER a `·` separator, not at the start.
                '[pr-updated][PR #15840][95f859b706] workstation tear-out is spec-proven · [ticket-created][lane-claim][#15895] the morph beat exposed a real engine gap',
                // A review SEAT is claimable — an observed collision had two families take the same seat.
                '[review-claim][PR #15867][6d81c7b332] GPT cross-family seat taken',
                // A RELEASE is as collision-relevant as a claim: silencing it leaves a free lane looking taken.
                '[claim-corrected][#15805 → #15803] my #15805 claim was premature — released with intake record',
                '[drive-claimed][wake-routing ideation] I take the sandbox drive'
            ];

            for (const subject of collisionSubjects) {
                // The load-bearing assertion moved here. The mailbox seam below now quiets
                // EVERY `AGENT:*` broadcast, so asserting only `wakeSuppressed === true` would stay
                // green with `collisionPreventionTag` deleted outright — a control that cannot fail
                // is not a control. The corpus keeps its value against the CLASSIFIER, which is
                // where the "IS a claim vs MENTIONS one" question still has a consumer.
                expect(collisionPreventionTag({subject}), subject).not.toBe(null);

                // Flag OMITTED on purpose.
                const {messageId} = await MailboxService.addMessage({
                    to  : 'AGENT:*',
                    subject,
                    body: 'collision signal'
                });

                // Still quiet — but now because it is a broadcast, not because of the tag.
                expect(GraphService.db.nodes.get(messageId).properties.wakeSuppressed, subject).toBe(true);
            }
        });
    });

    test('#15905 a message that MENTIONS a collision tag in prose does not CLASSIFY as one (#17646 moved this off the wake seam)', async () => {
        // The matcher's negative arm: a substring matcher would classify every message *discussing*
        // claims as a claim. All three subjects are real sends from the wake-routing divergence.
        //
        // This arm used to assert that prose mentions were NOT default-suppressed at the mailbox.
        // That reading was retired rather than the property: `AGENT:*` fan-out is now quiet
        // unconditionally, so the wake seam cannot express the distinction any more and asserting
        // `false` here would be asserting a policy that no longer exists. The distinction itself is
        // still real and still consumed — `fleetA2AActivityAdapter` reads it to identify lane
        // claims — so it is asserted against the classifier below, where it now lives.
        const metaSubjects = [
            '[falsifier-positive][D#15904] the [lane-claim] guard is ^-anchored — 53% of LIVE lane-claims bypass #14100',
            '[evidence][wake-routing] the guard ALREADY exempts broadcasts — why [lane-claim] must never be suppressible',
            '[census-delivered][D#15904] the collision class is WIDER than lane-claims — 71% unguarded'
        ];

        const explicit = [];
        const omitted  = [];

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            for (const subject of metaSubjects) {
                const sentExplicit = await MailboxService.addMessage({
                    to            : 'AGENT:*',
                    subject,
                    body          : 'meta-discussion about the collision class',
                    wakeSuppressed: true
                });
                explicit.push(sentExplicit.messageId);

                const sentOmitted = await MailboxService.addMessage({
                    to     : 'AGENT:*',
                    subject: `${subject} (omitted-flag twin)`,
                    body   : 'meta-discussion about the collision class'
                });
                omitted.push(sentOmitted.messageId);
            }
        });

        for (const id of explicit) {
            expect(GraphService.db.nodes.get(id).properties.wakeSuppressed, 'meta subject must stay suppressible').toBe(true);
        }

        for (const id of omitted) {
            expect(GraphService.db.nodes.get(id).properties.wakeSuppressed, 'a broadcast is quiet regardless of its subject').toBe(true);
        }

        for (const subject of metaSubjects) {
            expect(collisionPreventionTag({subject}), `prose mention must not classify as a claim: ${subject}`).toBe(null);
        }
    });

    test('#15905 taggedConcepts is the structural signal — the quiet default fires with no tag in the subject at all', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            // The preferred contract: declared data, not prose a parser must interpret. A sender that
            // labels the message structurally gets the quiet default even with a bare subject.
            const {messageId} = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : 'taking the foo leaf',
                body          : 'no bracket tags anywhere in this subject',
                taggedConcepts: ['lane-claim']
            });

            expect(GraphService.db.nodes.get(messageId).properties.wakeSuppressed).toBe(true);
        });
    });

    test('#822 a summary carries the declared taggedConcepts, so a reader types a claim without parsing its subject', async () => {
        let taggedId, plainId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            taggedId = (await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : 'taking the foo leaf',
                body          : 'declared, not parsed',
                taggedConcepts: ['lane-claim', 'CONCEPT:fm-v1']
            })).messageId;
            plainId  = (await MailboxService.addMessage({to: 'AGENT:*', subject: 'nothing declared', body: 'plain'})).messageId;
        });

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            const
                {messages} = await MailboxService.listMessages({box: 'all'}),
                tagged     = messages.find(message => message.messageId === taggedId),
                plain      = messages.find(message => message.messageId === plainId);

            expect(tagged.taggedConcepts).toEqual(['lane-claim', 'fm-v1']);
            expect(collisionPreventionTag(tagged)).toBe('lane-claim');
            expect(plain).toBeDefined();
            expect(plain).not.toHaveProperty('taggedConcepts');
        });

        // a withdrawn claim must not keep typing as one: retraction keeps the stored concepts
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, () => MailboxService.deleteMessage({messageId: taggedId}));
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            const retracted = (await MailboxService.listMessages({box: 'all'})).messages.find(message => message.messageId === taggedId);

            expect(retracted).toMatchObject({retracted: true, subject: '[retracted by sender]'});
            expect(retracted).not.toHaveProperty('taggedConcepts');
        });
    });

    /**
     * @summary The broadcast-delivery series reads shipped graph state, it does not count.
     *
     * Every assertion here pins a claim the JSDoc makes, because the series' whole value is that a
     * PRE-flip baseline is possible: a counter added today could only measure forward, while a
     * reader describes traffic that already happened. If the read silently changed shape, a
     * post-flip comparison would be against a differently-derived number and nobody would see it.
     */
    test('#15919 deliveries count BROADCAST fan-out only — a DM raises sends and not deliveries', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        // The scope boundary, asserted rather than assumed: `DELIVERED_TO` edges exist for
        // AGENT:* fan-out only, so a DM is invisible to `deliveries` by construction. This is
        // the assertion that would have caught the original JSDoc claiming more than the
        // mechanism delivers — it failed RED against exactly that overstatement.
        const beforeDm = getWakeDeliverySeries({});

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({to: '@bob', subject: '[series] direct', body: 'd'});
        });

        const afterDm = getWakeDeliverySeries({});

        expect(afterDm.totals.sends, 'a DM is a send').toBeGreaterThan(beforeDm.totals.sends);
        expect(afterDm.totals.broadcastDeliveries, 'a DM has no broadcast delivery cohort').toBe(beforeDm.totals.broadcastDeliveries);

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({to: 'AGENT:*', subject: '[series] broadcast', body: 'b'});
        });

        const afterBroadcast = getWakeDeliverySeries({});

        expect(afterBroadcast.totals.broadcasts).toBeGreaterThan(afterDm.totals.broadcasts);
        expect(afterBroadcast.totals.broadcastDeliveries, 'a broadcast fans out').toBeGreaterThan(afterDm.totals.broadcastDeliveries);
        // perRecipient is the per-pair breakdown AC5 asks for, loudest inbox first.
        expect(afterBroadcast.perRecipient.length).toBeGreaterThan(0);
        expect(afterBroadcast.perRecipient[0].broadcastDeliveries)
            .toBeGreaterThanOrEqual(afterBroadcast.perRecipient.at(-1).broadcastDeliveries);
    });

    test('#15919 the window filters on the message sentAt, so the series is retroactive', async () => {
        // Self-seeding deliberately: reading another test's traffic would make this order-dependent,
        // which is the defect class this suite's own neighbourhood was bisected for. It seeds what
        // it asserts and depends on no sibling.
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({to: 'AGENT:*', subject: '[series] window probe', body: 'w'});
        });

        // The retroactive property is the reason a pre-flip baseline exists at all: the message was
        // sent BEFORE this read and is still counted. A window excluding already-sent traffic would
        // make the reader a counter with extra steps, and no pre-flip baseline would be possible.
        const all    = getWakeDeliverySeries({}),
              future = getWakeDeliverySeries({since: '2099-01-01T00:00:00Z'}),
              past   = getWakeDeliverySeries({until: '2000-01-01T00:00:00Z'});

        expect(all.totals.broadcastDeliveries).toBeGreaterThan(0);
        expect(future.totals.broadcastDeliveries).toBe(0);
        expect(future.perRecipient).toEqual([]);
        expect(past.totals.broadcastDeliveries).toBe(0);
        expect(all.window).toEqual({since: null, until: null});
    });

    test('#15919 suppressed is the sender ELECTION, counted per delivery — not a wake outcome', async () => {
        const before = getWakeDeliverySeries({});

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : '[series] quiet broadcast',
                body          : 'q',
                wakeSuppressed: true
            });
        });

        const after = getWakeDeliverySeries({});

        // Suppression rides the MESSAGE node, so it must multiply across the delivery cohort —
        // one suppressed broadcast suppresses N deliveries, not one.
        expect(after.totals.suppressed).toBeGreaterThan(before.totals.suppressed);
        expect(after.totals.suppressed - before.totals.suppressed)
            .toBe(after.totals.broadcastDeliveries - before.totals.broadcastDeliveries);
    });

    test('#15376 a human-class sender defaults durable-quiet + priority-high; an explicit false elects the wake', async () => {
        GraphService.upsertNode({id: '@operator', type: 'AgentIdentity', name: 'Operator', properties: {accountType: 'human'}});

        let quietId, wakeId;
        await RequestContextService.run({ agentIdentityNodeId: '@operator' }, async () => {
            // No wakeSuppressed and no priority supplied → the operator-steering class defaults:
            // durable-quiet (a late wake is noise, not steering) + priority-high drain metadata.
            const quiet = await MailboxService.addMessage({
                to     : 'AGENT:*',
                subject: 'weekend focus: the FM ladder',
                body   : 'steering payload'
            });
            quietId = quiet.messageId;

            // Wake is the sender's PER-MESSAGE election: explicit false wakes like peer traffic.
            const wake = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : 'act now: rebase onto healed dev',
                body          : 'steering payload',
                wakeSuppressed: false
            });
            wakeId = wake.messageId;
        });

        const quietNode = GraphService.db.nodes.get(quietId);
        expect(quietNode.properties.wakeSuppressed).toBe(true);
        expect(quietNode.properties.priority).toBe('high');
        expect(quietNode.properties.senderPrincipalClass).toBe('human');

        const wakeNode = GraphService.db.nodes.get(wakeId);
        expect(wakeNode.properties.wakeSuppressed).toBe(false);
        expect(wakeNode.properties.priority).toBe('high');
        expect(wakeNode.properties.senderPrincipalClass).toBe('human');
    });

    test('#15376 operator-steering suppression is always safe — the shapes agents are rejected for are the human-class default mode', async () => {
        GraphService.upsertNode({id: '@operator', type: 'AgentIdentity', name: 'Operator', properties: {accountType: 'human'}});

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@operator', scope: 'CAN_REPLY_TO' });
        });

        // The exact shape the agent-sender reject test above refuses (high-priority direct,
        // suppressed) is legitimate quiet steering when the server-stamped class is human.
        await RequestContextService.run({ agentIdentityNodeId: '@operator' }, async () => {
            const direct = await MailboxService.addMessage({
                to            : '@bob',
                subject       : 'urgent direct escalation',
                body          : 'quiet steering to one peer',
                priority      : 'high',
                wakeSuppressed: true
            });
            expect(direct.messageId).toBeTruthy();

            const stored = GraphService.db.nodes.get(direct.messageId);
            expect(stored.properties.wakeSuppressed).toBe(true);
            expect(stored.properties.senderPrincipalClass).toBe('human');
        });
    });

    test('#15376 rows carry the write-time senderPrincipalClass stamp; absent stamps read unclassified — never inferred', async () => {
        GraphService.upsertNode({id: '@operator',   type: 'AgentIdentity', name: 'Operator',  properties: {accountType: 'human'}});
        GraphService.upsertNode({id: '@agentclass', type: 'AgentIdentity', name: 'Agent',     properties: {accountType: 'agent'}});
        GraphService.upsertNode({id: '@classless',  type: 'AgentIdentity', name: 'Classless', properties: {}});

        let operatorMsg, agentMsg, classlessMsg;
        await RequestContextService.run({ agentIdentityNodeId: '@operator' }, async () => {
            operatorMsg = (await MailboxService.addMessage({to: 'AGENT:*', subject: 'stamped human', body: 'x'})).messageId;
        });
        await RequestContextService.run({ agentIdentityNodeId: '@agentclass' }, async () => {
            agentMsg = (await MailboxService.addMessage({to: 'AGENT:*', subject: 'stamped agent', body: 'x'})).messageId;
        });
        await RequestContextService.run({ agentIdentityNodeId: '@classless' }, async () => {
            classlessMsg = (await MailboxService.addMessage({to: 'AGENT:*', subject: 'stamped unclassified', body: 'x'})).messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const {messages} = await MailboxService.listMessages({status: 'all'});
            const row        = id => messages.find(message => message.messageId === id);

            expect(row(operatorMsg).senderPrincipalClass).toBe('human');
            expect(row(agentMsg).senderPrincipalClass).toBe('agent');
            // An absent/unknown accountType stamps 'unclassified' at write — the read path never
            // re-resolves the sender node, so provenance cannot be rewritten after the fact.
            expect(row(classlessMsg).senderPrincipalClass).toBe('unclassified');

            const single = await MailboxService.getMessage({messageId: operatorMsg});
            expect(single.senderPrincipalClass).toBe('human');
        });

        // The true LEGACY shape: a pre-stamp MESSAGE node with no senderPrincipalClass property at
        // all. Strip the stamp in place and re-read — the projection's fallback must report the
        // honest absent-marker rather than inferring a class.
        delete GraphService.db.nodes.get(classlessMsg).properties.senderPrincipalClass;
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const {messages} = await MailboxService.listMessages({status: 'all'});
            expect(messages.find(message => message.messageId === classlessMsg).senderPrincipalClass).toBe('unclassified');
        });
    });

    test('addMessage still allows wakeSuppressed non-claim FYI/progress broadcasts (the scoping that avoids the blanket-ban trap)', async () => {
        let msgId;

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            // The guard is scoped to [lane-claim]: plain awareness/progress broadcasts stay suppressible,
            // so noise-reduction for true FYI is preserved (the blanket-ban the ticket explicitly avoids).
            const res = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : '[lifecycle] 3 approvals acked — merge-eligible',
                body          : 'FYI lane-progress, no claim.',
                wakeSuppressed: true
            });
            msgId = res.messageId;
        });

        const node = GraphService.db.nodes.get(msgId);
        expect(node.properties.wakeSuppressed).toBe(true);
    });

    test('#1250 the broadcast is the one standing exception: the lead-role baton and an agent-sent [alert] to one peer wake now', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const rule = /Cannot suppress wake for a direct message to a peer/;

            // The baton's tag exemption is retired: the new lead is exactly a seat that may have
            // idled out, so the baton wakes it.
            await expect(MailboxService.addMessage({
                to            : '@bob',
                subject       : '[handoff] Lead Role Baton',
                body          : 'fromLead: @alice\ntoLead: @bob',
                taggedConcepts: ['lead-role-baton'],
                wakeSuppressed: true
            })).rejects.toThrow(rule);

            // An [alert] subject exempts a SYSTEM sender's audit record, not an agent's quiet DM.
            await expect(MailboxService.addMessage({
                to            : '@bob',
                subject       : '[alert] critical: errorRate 0.9 over threshold 0.1 (tenant tenant-x)',
                body          : 'KB audit alert.',
                priority      : 'high',
                wakeSuppressed: true
            })).rejects.toThrow(rule);

            // A TRUE awareness broadcast stays suppressible — fleet awareness is what AGENT:* is for.
            const awareness = await MailboxService.addMessage({
                to            : 'AGENT:*',
                subject       : '[lane-progress] #13295 — non-overlapping awareness',
                body          : 'Broadcast awareness only.',
                wakeSuppressed: true
            });

            expect((await MailboxService.getMessage({ messageId: awareness.messageId })).wakeSuppressed).toBe(true);
        });
    });

    test('Reachable Counterparty exception permits replies without explicit grant', async () => {
        // Alice sends to Bob (alice can send to broadcast or we need to ensure alice can send)
        // Actually, to send initially, we need permission unless it is broadcast.
        // Let's grant Bob CAN_REPLY_TO Alice so Bob can start. No wait, Reachable Counterparty:
        // "if they ever sent us a message, we can reply"

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        // 1. Alice sends to Bob (allowed via explicit grant)
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({ to: '@bob', subject: 'Hi Bob', body: 'body' });
        });

        // 2. Bob sends to Alice (no explicit grant, but Bob is replying to Alice)
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const res = await MailboxService.addMessage({ to: '@alice', subject: 'Re: Hi Bob', body: 'body' });
            expect(res.status).toBe('sent');
        });

        // 3. Charlie tries to send to Alice (no grant, no history)
        await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            await expect(MailboxService.addMessage({ to: '@alice', subject: 'Spam', body: 'spam' })).rejects.toThrow(/Unauthorized/);
        });
    });

    test('the strict-mode refusal names the POSTURE, so the reader is not sent to pairwise grants', async () => {
        // A refusal that says only "requires CAN_REPLY_TO" reads as a per-pair problem, and an operator
        // acts on it per pair: on a 15-member single-org deployment that is 210 directed grants, plus 28
        // per new hire, when one deployment-level policy change replaces all of them. The message has to
        // carry which cause it is.
        await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            // `@alice` is registered and charlie's earlier attempt FAILED, so it created no SENT_TO edge
            // and the pair still has no history — the trust-lift stays unlifted.
            let message = null;

            try {
                await MailboxService.addMessage({to: '@alice', subject: 'Hi', body: 'body'})
            } catch (error) {
                message = error.message
            }

            expect(message, 'the send must still be refused').toBeTruthy();

            // The policy is named, so the reader can tell "you need a grant" from "this deployment does
            // not permit intra-plane initiation" — the distinction the old wording erased.
            expect(message).toMatch(/mailbox\.defaultReplyPolicy='blocked'/);
            // And it must steer AWAY from the per-pair remedy rather than merely omitting it.
            expect(message).toMatch(/rather than granting each pair/);
            // The grant path stays discoverable — naming the posture must not hide the legitimate
            // per-pair remedy for a genuinely cross-boundary send.
            expect(message).toMatch(/CAN_REPLY_TO/)
        })
    });

    test('#1607 the plane\'s system sender reaches a fresh seat with no history under strict isolation', async () => {
        GraphService.upsertNode({id: '@system', type: 'System', name: 'System Sender', properties: {accountType: 'system'}});
        GraphService.upsertNode({id: '@fresh-seat', type: 'AgentIdentity', name: 'Fresh', properties: {accountType: 'agent'}});

        // control: an agent with no history is still refused under the same policy
        await expect(RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
            MailboxService.addMessage({to: '@fresh-seat', subject: 'Hi', body: 'body'}))).rejects.toThrow(/Unauthorized/);

        const sent = await RequestContextService.run({agentIdentityNodeId: '@system', principalClass: 'system'}, () =>
            MailboxService.addMessage({to: '@fresh-seat', subject: '[open-work:repair-ci] acme/app#7: observed CI is red on your head', body: 'body', wakeSuppressed: false}));

        expect(GraphService.db.nodes.get(sent.messageId).properties).toMatchObject({from: '@system', senderPrincipalClass: 'system'})
    });

    test('#10179 broadcast recipient can DM-reply to broadcaster without explicit grant', async () => {
        // Bob broadcasts (always-permitted — broadcast bypasses the CAN_REPLY_TO gate).
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.addMessage({ to: 'AGENT:*', subject: 'ping', body: 'body' });
        });

        // Alice — a broadcast recipient without explicit CAN_REPLY_TO — DM-replies to Bob.
        // Pre-fix, this was rejected with Unauthorized because the reachable-counterparty
        // iteration only matched SENT_TO edges whose target equaled the caller directly,
        // never the AGENT:* sentinel. Replicates the empirical 2026-04-22 Opus↔Gemini
            // handshake failure documented by the reachable-counterparty regression history.
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'Re: ping', body: 'body' });
            expect(res.status).toBe('sent');
        });
    });

    test('#10179 unrelated broadcast does NOT grant DM access to non-broadcaster', async () => {
        GraphService.upsertNode({ id: '@ed', type: 'AgentIdentity', name: 'Ed', properties: {accountType: 'agent'} });

        // Ed broadcasts. Alice and Bob receive it but have no other substrate signal.
        await RequestContextService.run({ agentIdentityNodeId: '@ed' }, async () => {
            await MailboxService.addMessage({ to: 'AGENT:*', subject: 'from ed', body: 'body' });
        });

        // Alice tries to DM Bob — must still be rejected. Ed's broadcast grants DM access
            // *to Ed* for every authenticated recipient (per reachable-counterparty trust lift), but does not
        // transitively grant Alice reply-access to unrelated third parties. Validates the
        // guard's core invariant survives the broadcast-receipt extension.
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await expect(MailboxService.addMessage({ to: '@bob', subject: 'Hi', body: 'body' })).rejects.toThrow(/Unauthorized/);
        });
    });

    test('Role-based addressing dispatch modes', async () => {
        GraphService.upsertNode({ id: 'role:librarian', type: 'ROLE', name: 'Librarian', properties: {} });
        GraphService.upsertNode({ id: 'human:tobiu', type: 'HUMAN', name: 'Tobias', properties: {} });

        // Any agent can dispatch to a role or human without CAN_REPLY_TO
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({ to: 'role:librarian', subject: 'Need book', body: 'body' });
            await MailboxService.addMessage({ to: 'human:tobiu', subject: 'Help', body: 'body' });
        });

        // Verify they were dispatched
        let librarianCount = 0;
        let humanCount     = 0;
        for (const edge of GraphService.db.edges.items) {
            if (edge.type === 'SENT_TO') {
                if (edge.target === 'role:librarian') librarianCount++;
                if (edge.target === 'human:tobiu') humanCount++;
            }
        }
        expect(librarianCount).toBe(1);
        expect(humanCount).toBe(1);

        // Reading requires CAN_READ_INBOX_OF if the target isn't the caller
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await expect(MailboxService.listMessages({ to: 'role:librarian' })).rejects.toThrow(/Unauthorized/);

            // Grant bob permission to read librarian role
            GraphService.linkNodes('@bob', 'role:librarian', 'CAN_READ_INBOX_OF', 1.0);

            const res = await MailboxService.listMessages({ to: 'role:librarian' });
            expect(res.messages.length).toBe(1);
            expect(res.messages[0].to).toBe('role:librarian');
        });
    });

    test('#10180 AC4: countMessages matches listMessages.length for small inbox', async () => {
        // Pin equivalence between the direct-SQL count and the in-memory listMessages
        // length so future drift between the two paths surfaces as a test failure.
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({ to: '@bob', subject: 'count-1', body: '...' });
            await MailboxService.addMessage({ to: '@bob', subject: 'count-2', body: '...' });
            await MailboxService.addMessage({ to: '@bob', subject: 'count-3', body: '...' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const list  = await MailboxService.listMessages({ box: 'inbox', status: 'unread' });
            const count = await MailboxService.countMessages({ box: 'inbox', status: 'unread' });

            expect(count.count).toBe(list.messages.length);
            expect(count.count).toBe(3);

            const allList  = await MailboxService.listMessages({ box: 'inbox', status: 'all' });
            const allCount = await MailboxService.countMessages({ box: 'inbox', status: 'all' });
            expect(allCount.count).toBe(allList.messages.length);
        });
    });

    test('#10180 AC3: countMessages returns correct value for inbox depth > 100 (no silent cap)', async () => {
        // Regression for the original 100-cap proxy pattern: getHealthcheckPreview
        // previously fetched `listMessages({limit: 100})` and counted unreads. An inbox
        // with > 100 unread messages would silently under-report. countMessages must
        // return the true value via direct SQL.
        const RECIPIENT    = '@countmany-bob';
        const SENDER       = '@countmany-alice';
        const TARGET_DEPTH = 150;

        // Seed agent identities matching the production convention.
        GraphService.upsertNode({ id: RECIPIENT, type: 'AgentIdentity', name: 'CountManyBob',   properties: { accountType: 'agent' } });
        GraphService.upsertNode({ id: SENDER,    type: 'AgentIdentity', name: 'CountManyAlice', properties: { accountType: 'agent' } });

        await RequestContextService.run({ agentIdentityNodeId: RECIPIENT }, async () => {
            await PermissionService.grantPermission({ to: SENDER, scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: SENDER }, async () => {
            for (let i = 0; i < TARGET_DEPTH; i++) {
                await MailboxService.addMessage({ to: RECIPIENT, subject: `bulk-${i}`, body: '...' });
            }
        });

        await RequestContextService.run({ agentIdentityNodeId: RECIPIENT }, async () => {
            const result = await MailboxService.countMessages({ box: 'inbox', status: 'unread' });
            expect(result.count).toBe(TARGET_DEPTH);
            expect(result.count).toBeGreaterThan(100); // explicit anti-regression assertion vs old proxy

            // getHealthcheckPreview now uses countMessages — should also be uncapped.
            const preview = await MailboxService.getHealthcheckPreview();
            expect(preview.unreadCount).toBe(TARGET_DEPTH);
            expect(preview.inbox.length).toBe(3); // preview-surface limit unchanged
        });
    });

    test('#10180 AC1: countMessages outbox counts SENT_BY edges from caller', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await MailboxService.addMessage({ to: '@bob', subject: 'out-1', body: '...' });
            await MailboxService.addMessage({ to: '@bob', subject: 'out-2', body: '...' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const outbox = await MailboxService.countMessages({ box: 'outbox' });
            expect(outbox.count).toBe(2);
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const outbox = await MailboxService.countMessages({ box: 'outbox' });
            expect(outbox.count).toBe(0); // Bob hasn't sent any
        });
    });

    test('#10180 AC1: countMessages throws on unbound identity', async () => {
        await expect(MailboxService.countMessages({ box: 'inbox', status: 'unread' }))
            .rejects.toThrow(/no agent identity context bound/);
    });

    test('#10180 cycle-1 hardening: countMessages rejects unsupported box values explicitly', async () => {
        // Per review feedback: previously, `if (box === 'outbox') ... else ...`
        // silently aliased `box='all'` (deferred per PR body) AND any typo to the inbox query —
        // returning a plausible but partial-result count. This regression pins fail-fast semantics
        // on unsupported enums so callers see the deferred-vs-implemented boundary at call-time
        // rather than receiving silent partial-results.
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await expect(MailboxService.countMessages({ box: 'all' }))
                .rejects.toThrow(/unsupported box value 'all'/);
            await expect(MailboxService.countMessages({ box: 'unknown-typo' }))
                .rejects.toThrow(/unsupported box value 'unknown-typo'/);
            await expect(MailboxService.countMessages({ box: '' }))
                .rejects.toThrow(/unsupported box value/);

            // Sanity: supported values still work after the guard
            await expect(MailboxService.countMessages({ box: 'inbox' })).resolves.toMatchObject({ count: expect.any(Number) });
            await expect(MailboxService.countMessages({ box: 'outbox' })).resolves.toMatchObject({ count: expect.any(Number) });
        });
    });

    test('#10148 AC1+AC4: archiveMessage hides direct-DM from default listMessages; includeArchived surfaces', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let messageId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const m = await MailboxService.addMessage({ to: '@bob', subject: 'archive-me', body: 'body' });
            messageId = m.messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            // Pre-archive: appears in default listMessages
            const before = await MailboxService.listMessages({ box: 'inbox' });
            expect(before.messages.some(m => m.messageId === messageId)).toBe(true);

            // Archive it
            const archiveResult = await MailboxService.archiveMessage({ messageId });
            expect(archiveResult.status).toBe('archived');
            expect(archiveResult.archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/); // ISO timestamp shape
            expect(archiveResult.messageId).toBe(messageId);

            // Default listMessages now excludes it
            const after = await MailboxService.listMessages({ box: 'inbox' });
            expect(after.messages.some(m => m.messageId === messageId)).toBe(false);

            // includeArchived: true surfaces it with archivedAt in summary
            const withArchived = await MailboxService.listMessages({ box: 'inbox', includeArchived: true });
            const archived     = withArchived.messages.find(m => m.messageId === messageId);
            expect(archived).toBeDefined();
            expect(archived.archivedAt).toBe(archiveResult.archivedAt);
        });
    });

    test('#13091: countMessages excludes archived direct-DMs by default', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let archivedId;

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            archivedId = (await MailboxService.addMessage({ to: '@bob', subject: 'done', body: 'body' })).messageId;
            await MailboxService.addMessage({ to: '@bob', subject: 'still-open', body: 'body' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.archiveMessage({ messageId: archivedId });

            const list = await MailboxService.listMessages({ box: 'inbox', status: 'unread' });
            expect(list.messages.map(msg => msg.messageId)).not.toContain(archivedId);

            const count = await MailboxService.countMessages({ box: 'inbox', status: 'unread' });
            expect(count.count).toBe(list.messages.length);
            expect(count.count).toBe(1);

            const withArchived = await MailboxService.countMessages({
                box            : 'inbox',
                status         : 'unread',
                includeArchived: true
            });
            expect(withArchived.count).toBe(2);

            const preview = await MailboxService.getHealthcheckPreview();
            expect(preview.unreadCount).toBe(1);
            expect(preview.inbox.map(msg => msg.id)).not.toContain(archivedId);
        });
    });

    test('#13091: countMessages excludes archived per-recipient broadcasts by default', async () => {
        const
            senderIdentity   = '@neo-mailbox-archive-broadcast-sender',
            archivedIdentity = '@neo-mailbox-archive-broadcast-recipient',
            unreadIdentity   = '@neo-mailbox-archive-broadcast-unread';

        GraphService.upsertNode({ id: senderIdentity,   type: 'AgentIdentity', name: 'ArchiveBroadcastSender',    properties: { accountType: 'agent' } });
        GraphService.upsertNode({ id: archivedIdentity, type: 'AgentIdentity', name: 'ArchiveBroadcastRecipient', properties: { accountType: 'agent' } });
        GraphService.upsertNode({ id: unreadIdentity,   type: 'AgentIdentity', name: 'ArchiveBroadcastUnread',    properties: { accountType: 'agent' } });

        let messageId;

        await RequestContextService.run({ agentIdentityNodeId: senderIdentity }, async () => {
            messageId = (await MailboxService.addMessage({ to: 'AGENT:*', subject: 'broadcast done', body: 'body' })).messageId;
        });

        await RequestContextService.run({ agentIdentityNodeId: archivedIdentity }, async () => {
            await MailboxService.archiveMessage({ messageId });

            const list = await MailboxService.listMessages({ box: 'inbox', status: 'unread' });
            expect(list.messages.map(msg => msg.messageId)).not.toContain(messageId);

            const count = await MailboxService.countMessages({ box: 'inbox', status: 'unread' });
            expect(count.count).toBe(0);

            const withArchived = await MailboxService.countMessages({
                box            : 'inbox',
                status         : 'unread',
                includeArchived: true
            });
            expect(withArchived.count).toBe(1);
        });

        await RequestContextService.run({ agentIdentityNodeId: unreadIdentity }, async () => {
            const count = await MailboxService.countMessages({ box: 'inbox', status: 'unread' });
            expect(count.count).toBe(1);
        });
    });

    test('#10148 AC1: archiveMessage rejects non-recipient (sender + third-party)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        // Seed a third-party identity
        GraphService.upsertNode({ id: '@carol-archive', type: 'AgentIdentity', name: 'Carol', properties: { accountType: 'agent' } });

        let messageId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const m = await MailboxService.addMessage({ to: '@bob', subject: 'not-yours-to-archive', body: '...' });
            messageId = m.messageId;
        });

        // Sender (Alice) cannot archive Bob's inbox copy
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await expect(MailboxService.archiveMessage({ messageId })).rejects.toThrow(/Unauthorized.*not the recipient/);
        });

        // Third-party (Carol) cannot archive either
        await RequestContextService.run({ agentIdentityNodeId: '@carol-archive' }, async () => {
            await expect(MailboxService.archiveMessage({ messageId })).rejects.toThrow(/Unauthorized.*not the recipient/);
        });

        // Recipient (Bob) still can — sanity-check the permission gate is recipient-specific not just deny-by-default
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const res = await MailboxService.archiveMessage({ messageId });
            expect(res.status).toBe('archived');
        });
    });

    test('#10148 AC2+AC3: deleteMessage sender-side retraction replaces subject + body with placeholder, preserves thread edges', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        // Seed a thread: original message + a reply that references it via inReplyTo
        let originalId, replyId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const original = await MailboxService.addMessage({ to: '@bob', subject: 'original-content', body: 'sensitive-original-body' });
            originalId = original.messageId;
            const reply = await MailboxService.addMessage({ to: '@bob', subject: 're: original', body: 'reply body', inReplyTo: originalId });
            replyId = reply.messageId;
        });

        // Sender (Alice) retracts the original
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const result = await MailboxService.deleteMessage({ messageId: originalId });
            expect(result.status).toBe('retracted');
            expect(result.retracted).toBe(true);
            expect(result.messageId).toBe(originalId);
        });

        // Direct node inspection: subject + bodyText overwritten; retracted flag set
        const node = GraphService.db.nodes.get(originalId);
        expect(node.properties.retracted).toBe(true);
        expect(node.properties.subject).toBe('[retracted by sender]');
        expect(node.properties.bodyText).toBe('[retracted by sender]');

        // Thread context preserved: SENT_BY + SENT_TO + reply's inReplyTo edges survive
        const edgesFromOriginal = [];
        const edgesToOriginal   = [];
        for (const e of GraphService.db.edges.items) {
            if (GraphService.db.edges.items.constructor) {} // no-op, shape sanity
            const src = e.isRecord ? e.get('source') : e.source;
            const tgt = e.isRecord ? e.get('target') : e.target;
            const typ = e.isRecord ? e.get('type')   : e.type;
            if (src === originalId) edgesFromOriginal.push({type: typ, target: tgt});
            if (tgt === originalId) edgesToOriginal.push({type: typ, source: src});
        }
        // SENT_BY → @alice + SENT_TO → @bob both still present
        expect(edgesFromOriginal.some(e => e.type === 'SENT_BY'   && e.target === '@alice')).toBe(true);
        expect(edgesFromOriginal.some(e => e.type === 'SENT_TO'   && e.target === '@bob')).toBe(true);
        // Reply's IN_REPLY_TO edge still points at the retracted original — thread context intact
        expect(edgesToOriginal.some(e => e.source === replyId && (e.type === 'IN_REPLY_TO' || e.type === 'inReplyTo'))).toBe(true);

        // Receiver views the retracted message with placeholder subject + retracted flag
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const list             = await MailboxService.listMessages({ box: 'inbox' });
            const retractedSummary = list.messages.find(m => m.messageId === originalId);
            expect(retractedSummary).toBeDefined();
            expect(retractedSummary.subject).toBe('[retracted by sender]');
            expect(retractedSummary.retracted).toBe(true);

            // getMessage returns placeholder body + subject too
            const full = await MailboxService.getMessage({ messageId: originalId });
            expect(full.subject).toBe('[retracted by sender]');
            expect(full.body).toBe('[retracted by sender]');
        });
    });

    test('#10148 AC2: deleteMessage rejects non-sender (recipient + third-party)', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        // Seed third-party
        GraphService.upsertNode({ id: '@carol-delete', type: 'AgentIdentity', name: 'CarolDelete', properties: { accountType: 'agent' } });

        let messageId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const m = await MailboxService.addMessage({ to: '@bob', subject: 'not-yours-to-delete', body: '...' });
            messageId = m.messageId;
        });

        // Recipient (Bob) cannot retract — only the sender can
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await expect(MailboxService.deleteMessage({ messageId })).rejects.toThrow(/Unauthorized.*only the sender can retract/);
        });

        // Third-party (Carol) cannot retract
        await RequestContextService.run({ agentIdentityNodeId: '@carol-delete' }, async () => {
            await expect(MailboxService.deleteMessage({ messageId })).rejects.toThrow(/Unauthorized.*only the sender can retract/);
        });

        // Sender (Alice) still can — sanity-check permission gate is sender-specific
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.deleteMessage({ messageId });
            expect(res.status).toBe('retracted');
        });
    });

    test('getHealthcheckPreview returns formatted mailbox metrics', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const m1 = await MailboxService.addMessage({ to: '@bob', subject: 'Msg 1', body: '...' });
            const m2 = await MailboxService.addMessage({ to: '@bob', subject: 'Msg 2', body: '...' });

            // artificially space them to ensure predictable sorting
            GraphService.db.nodes.get(m1.messageId).properties.sentAt = new Date(1000).toISOString();
            GraphService.db.nodes.get(m2.messageId).properties.sentAt = new Date(2000).toISOString();
        });

        // Test from Bob's perspective (Inbox)
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const preview = await MailboxService.getHealthcheckPreview();
            expect(preview.unreadCount).toBe(2);
            expect(preview.inbox.length).toBe(2);
            expect(preview.inbox[0].subject).toBe('Msg 2');
            expect(preview.outboxRecent.length).toBe(0);
        });

        // Test from Alice's perspective (Outbox)
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const preview = await MailboxService.getHealthcheckPreview();
            expect(preview.unreadCount).toBe(0);
            expect(preview.inbox.length).toBe(0);
            expect(preview.outboxRecent.length).toBe(2);
            expect(preview.outboxRecent[0].subject).toBe('Msg 2');
        });

        // Test no identity returns null
        const noIdentityPreview = await MailboxService.getHealthcheckPreview();
        expect(noIdentityPreview).toBeNull();
    });

    // ------------------------------------------------------------------
    // Regression coverage — production-convention addressing
    //
    // The tests above use the `AGENT:<name>` test-fixture convention. Production seeds
    // AgentIdentity nodes under bare `@login` (per ai/scripts/setup/seedAgentIdentities.mjs), and
    // `RequestContextService.getAgentIdentityNodeId()` returns that bare form. The divergence
    // between test and production conventions hid the SENT_TO cull bug for months — the
    // following block mirrors the REAL seed so end-to-end regressions catch it.
    // ------------------------------------------------------------------
    test.describe('#10174 production-convention addressing', () => {
        test.beforeEach(async () => {
            // Mirror the seedAgentIdentities.mjs convention + AGENT:* broadcast sentinel.
            GraphService.upsertNode({ id: '@opus',   type: 'AgentIdentity', name: 'Opus',   properties: { accountType: 'agent' } });
            GraphService.upsertNode({ id: '@gemini', type: 'AgentIdentity', name: 'Gemini', properties: { accountType: 'agent' } });
            GraphService.upsertNode({ id: '@gpt',    type: 'AgentIdentity', name: 'GPT',    properties: { accountType: 'agent' } });
            // (`AGENT:*` already seeded by the outer beforeEach — retained because production
            //  uses the same sentinel id and this test block validates its addressability.)
        });

        test('bare `@login` addressing persists SENT_TO edge and surfaces in inbox', async () => {
            await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                await PermissionService.grantPermission({ to: '@opus', scope: 'CAN_REPLY_TO' });
            });

            let messageId;
            await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                const res = await MailboxService.addMessage({ to: '@gemini', subject: 'direct ping', body: 'hello' });
                expect(res.status).toBe('sent');
                messageId = res.messageId;

                // Core production-convention assertion: SENT_TO edge MUST persist. Pre-fix, GraphService.linkNodes
                // culled this silently because @gemini was a seeded AgentIdentity node — wait,
                // it should have worked. Actually: this specific case was the ONE that worked
                // pre-fix (bare `@login` IS the seeded form). The value of this test is as a
                // baseline against which the next two tests (`AGENT:@login` + `AGENT:*`) prove
                // the fix by not regressing what already worked.
                const sentToEdge = GraphService.db.edges.items.find(
                    e => e.source === messageId && e.type === 'SENT_TO'
                );
                expect(sentToEdge).toBeDefined();
                expect(sentToEdge.target).toBe('@gemini');
            });

            const inbox = await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                return await MailboxService.listMessages({ box: 'inbox' });
            });
            expect(inbox.messages.length).toBe(1);
            expect(inbox.messages[0].subject).toBe('direct ping');
        });

        test('additional Claude identity routes by canonical identity while family alias stays ambiguous', async () => {
            MailboxService.familySourceReader = () => buildAdmittedFamilySource([
                {id: '@neo-opus-4-7',   family: 'claude', providerUserId: '5010'},
                {id: '@neo-opus-grace', family: 'claude', providerUserId: '5011'}
            ]);

            try {
                GraphService.upsertNode({
                    id        : '@neo-opus-4-7',
                    type      : 'AgentIdentity',
                    name      : 'Claude Opus 4.7',
                    properties: {accountType: 'agent', modelFamily: 'claude'}
                });
                GraphService.upsertNode({
                    id        : '@neo-opus-grace',
                    type      : 'AgentIdentity',
                    name      : 'Neo Claude Opus',
                    properties: {accountType: 'agent', modelFamily: 'claude'}
                });

                await RequestContextService.run({ agentIdentityNodeId: '@neo-opus-grace' }, async () => {
                    await PermissionService.grantPermission({ to: '@neo-opus-4-7', scope: 'CAN_REPLY_TO' });
                });

                await RequestContextService.run({ agentIdentityNodeId: '@neo-opus-4-7' }, async () => {
                    const res = await MailboxService.addMessage({
                        to     : '@neo-opus-grace',
                        subject: 'additional Claude direct ping',
                        body   : 'Canonical same-family Claude address must remain routable.'
                    });

                    expect(res.status).toBe('sent');
                    await expect(MailboxService.addMessage({
                        to     : 'AGENT:claude/opus',
                        subject: 'ambiguous Claude ping',
                        body   : 'Family alias must fail closed once two Claude identities exist.'
                    })).rejects.toThrow(/Ambiguous 'to' alias.*modelFamily='claude'/);
                });

                const inbox = await RequestContextService.run({ agentIdentityNodeId: '@neo-opus-grace' }, async () => {
                    return await MailboxService.listMessages({ box: 'inbox' });
                });

                expect(inbox.messages.map(message => message.subject)).toContain('additional Claude direct ping');
            } finally {
                MailboxService.familySourceReader = null;
            }
        });

        test('`AGENT:@login` prefixed form normalizes to bare `@login` SENT_TO target', async () => {
            await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                await PermissionService.grantPermission({ to: '@opus', scope: 'CAN_REPLY_TO' });
            });

            let messageId;
            await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                // The ambiguous tool-schema form — pre-fix, this was culled because the
                // literal 'AGENT:@gemini' string isn't a seeded node. Post-fix,
                // normalizeMailboxTarget strips the `AGENT:` prefix.
                const res = await MailboxService.addMessage({ to: 'AGENT:@gemini', subject: 'prefixed', body: 'body' });
                expect(res.status).toBe('sent');
                messageId = res.messageId;

                const sentToEdge = GraphService.db.edges.items.find(
                    e => e.source === messageId && e.type === 'SENT_TO'
                );
                expect(sentToEdge).toBeDefined();
                // Must be the canonical bare `@login`, NOT the raw input `AGENT:@gemini`.
                expect(sentToEdge.target).toBe('@gemini');
            });

            // Recipient bound under bare `@gemini` sees the message via listMessages.
            const inbox = await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                return await MailboxService.listMessages({ box: 'inbox' });
            });
            expect(inbox.messages.length).toBe(1);
            expect(inbox.messages[0].subject).toBe('prefixed');
        });

        test('#10259 missing `@` prefix auto-prepends to canonical `@login`', async () => {
            // The MORE COMMON typo case per tobi's polish request: author writes a bare
            // GitHub login (`gemini`) rather than the canonical `@`-prefixed form. Without
            // normalization, `linkNodes`' FK guard culls the SENT_TO edge because `gemini`
            // is not a seeded AgentIdentity node. With the prepend, it routes to the
            // canonical `@gemini` seed and the recipient sees the message.
            await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                await PermissionService.grantPermission({ to: '@opus', scope: 'CAN_REPLY_TO' });
            });

            let messageId;
            await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                const res = await MailboxService.addMessage({ to: 'gemini', subject: 'missing-prefix', body: 'body' });
                expect(res.status).toBe('sent');
                messageId = res.messageId;

                const sentToEdge = GraphService.db.edges.items.find(
                    e => e.source === messageId && e.type === 'SENT_TO'
                );
                expect(sentToEdge).toBeDefined();
                // Must be the canonical `@`-prefixed form, NOT the raw bare input.
                expect(sentToEdge.target).toBe('@gemini');
            });

            const inbox = await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                return await MailboxService.listMessages({ box: 'inbox' });
            });
            expect(inbox.messages.find(m => m.subject === 'missing-prefix')).toBeDefined();
        });

        test('#10259 missing-prefix normalization preserves canonical `@` and alternative schemes', async () => {
            // Load-bearing negative test: `@bob` should NOT be transformed to
            // `@@bob`. The `includes(':')` guard in normalizeMailboxTarget must
            // preserve the fixture path. Also covers `role:`/`human:` target patterns
            // by the same mechanism. Without this invariant, existing spec scenarios
            // seeded with `@alice` / `role:librarian` / `human:tobiu` would break.
            GraphService.upsertNode({ id: '@bob', type: 'AgentIdentity', name: 'Bob', properties: {accountType: 'agent'} });

            await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
            });

            let messageId;
            await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                const res = await MailboxService.addMessage({ to: '@bob', subject: 'fixture-preserved', body: 'body' });
                expect(res.status).toBe('sent');
                messageId = res.messageId;

                const sentToEdge = GraphService.db.edges.items.find(
                    e => e.source === messageId && e.type === 'SENT_TO'
                );
                expect(sentToEdge).toBeDefined();
                expect(sentToEdge.target).toBe('@bob');  // unchanged
            });
        });

        test('#10259 accidental `@@login` double-prefix normalizes to canonical `@login`', async () => {
            // Defense-in-depth: if misformed automation or ID copy-paste
            // sends `to: '@@gemini'`, the normalizeMailboxTarget strip brings it back
            // to the canonical `@gemini` form before linkNodes' FK-style guard runs.
            // Without the strip, the SENT_TO edge gets culled because `@@gemini` is
            // not a seeded AgentIdentity node.
            await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                await PermissionService.grantPermission({ to: '@opus', scope: 'CAN_REPLY_TO' });
            });

            let messageId;
            await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                const res = await MailboxService.addMessage({ to: '@@gemini', subject: 'double-prefix', body: 'body' });
                expect(res.status).toBe('sent');
                messageId = res.messageId;

                const sentToEdge = GraphService.db.edges.items.find(
                    e => e.source === messageId && e.type === 'SENT_TO'
                );
                expect(sentToEdge).toBeDefined();
                // Must be the canonical single-@ form, NOT the raw double-@ input.
                expect(sentToEdge.target).toBe('@gemini');
            });

            // Recipient bound under bare `@gemini` sees the message via listMessages.
            const inbox = await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                return await MailboxService.listMessages({ box: 'inbox' });
            });
            expect(inbox.messages.find(m => m.subject === 'double-prefix')).toBeDefined();
        });

        test('`@me` alias normalizes to the sentBy identity (Future-Self Routing)', async () => {
            let messageId;
            await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                const res = await MailboxService.addMessage({ to: '@me', subject: 'note to self', body: 'body' });
                expect(res.status).toBe('sent');
                messageId = res.messageId;

                const sentToEdge = GraphService.db.edges.items.find(
                    e => e.source === messageId && e.type === 'SENT_TO'
                );
                expect(sentToEdge).toBeDefined();
                expect(sentToEdge.target).toBe('@opus');
            });

            // Opus should see their own message in the inbox
            const inbox = await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                return await MailboxService.listMessages({ box: 'inbox' });
            });
            expect(inbox.messages.find(m => m.subject === 'note to self')).toBeDefined();
        });

        test('`@me` alias falls through when sentBy is absent', async () => {
            // Simulate missing identity context. The MailboxService guards against missing context
            // at the start of addMessage, so we expect an error to be thrown before normalization,
            // but if that guard is ever removed, the normalization safely falls through.
            await RequestContextService.run({ agentIdentityNodeId: null }, async () => {
                let error;
                try {
                    await MailboxService.addMessage({ to: '@me', subject: 'fallthrough', body: 'body' });
                } catch (e) {
                    error = e;
                }
                expect(error).toBeDefined();
                expect(error.message).toContain('no agent identity context bound');
            });
        });

        test('`AGENT:*` broadcast creates SENT_TO edge to the seeded sentinel and fans out', async () => {
            let messageId;
            await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                const res = await MailboxService.addMessage({ to: 'AGENT:*', subject: 'broadcast', body: 'body' });
                expect(res.status).toBe('sent');
                messageId = res.messageId;

                const sentToEdge = GraphService.db.edges.items.find(
                    e => e.source === messageId && e.type === 'SENT_TO'
                );
                expect(sentToEdge).toBeDefined();
                expect(sentToEdge.target).toBe('AGENT:*');

                const deliveryTargets = GraphService.db.edges.items
                    .filter(e => e.source === messageId && e.type === 'DELIVERED_TO')
                    .map(e => e.target)
                    .sort();

                expect(deliveryTargets).toEqual(expect.arrayContaining(['@gemini', '@gpt']));
                expect(deliveryTargets).not.toContain('@opus');
            });

            // Sender sees it in outbox
            const opusOutbox = await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                return await MailboxService.listMessages({ box: 'outbox' });
            });
            expect(opusOutbox.messages.length).toBe(1);

            // Every OTHER authenticated identity sees it in inbox via broadcast fan-out
            const geminiInbox = await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                return await MailboxService.listMessages({ box: 'inbox' });
            });
            expect(geminiInbox.messages.length).toBe(1);
            expect(geminiInbox.messages[0].subject).toBe('broadcast');
        });

        test('#11029 broadcast markRead updates only the caller delivery receipt', async () => {
            const
                senderIdentity = '@neo-mailbox-markread-sender',
                readIdentity   = '@neo-mailbox-markread-reader',
                unreadIdentity = '@neo-mailbox-markread-unread';

            let messageId;

            GraphService.upsertNode({ id: senderIdentity, type: 'AgentIdentity', name: 'MarkReadSender', properties: { accountType: 'agent' } });
            GraphService.upsertNode({ id: readIdentity,   type: 'AgentIdentity', name: 'MarkReadReader', properties: { accountType: 'agent' } });
            GraphService.upsertNode({ id: unreadIdentity, type: 'AgentIdentity', name: 'MarkReadUnread', properties: { accountType: 'agent' } });

            await RequestContextService.run({ agentIdentityNodeId: senderIdentity }, async () => {
                const res = await MailboxService.addMessage({ to: 'AGENT:*', subject: 'receipt split', body: 'body' });
                messageId = res.messageId;
            });

            await RequestContextService.run({ agentIdentityNodeId: readIdentity }, async () => {
                const before = await MailboxService.listMessages({ status: 'unread' });
                expect(before.messages.map(msg => msg.messageId)).toContain(messageId);

                const read = await MailboxService.markRead({ messageId });
                expect(read.status).toBe('read');

                const after = await MailboxService.listMessages({ status: 'unread' });
                expect(after.messages.map(msg => msg.messageId)).not.toContain(messageId);

                const full = await MailboxService.getMessage({ messageId });
                expect(full.readAt).toBe(read.readAt);
            });

            const messageNode = GraphService.db.nodes.get(messageId);
            expect(messageNode.properties.readAt).toBeNull();

            const geminiDelivery = GraphService.db.edges.items.find(e =>
                e.source === messageId && e.type === 'DELIVERED_TO' && e.target === readIdentity
            );
            const gptDelivery = GraphService.db.edges.items.find(e =>
                e.source === messageId && e.type === 'DELIVERED_TO' && e.target === unreadIdentity
            );

            expect(geminiDelivery.properties.readAt).toBeTruthy();
            expect(gptDelivery.properties.readAt).toBeNull();

            const gptUnread = await RequestContextService.run({ agentIdentityNodeId: unreadIdentity }, async () => {
                return await MailboxService.listMessages({ status: 'unread' });
            });
            expect(gptUnread.messages.map(msg => msg.messageId)).toContain(messageId);

            const geminiDelta = await RequestContextService.run({ agentIdentityNodeId: readIdentity }, () => buildMailboxDelta());
            const gptDelta    = await RequestContextService.run({ agentIdentityNodeId: unreadIdentity }, () => buildMailboxDelta());
            expect(geminiDelta.unreadCount).toBe(0);
            expect(gptDelta.unreadCount).toBe(1);

            try {
                SwarmHeartbeatService.identity = readIdentity;
                expect(await SwarmHeartbeatService.getUnreadCount()).toBe(0);
                SwarmHeartbeatService.identity = unreadIdentity;
                expect(await SwarmHeartbeatService.getUnreadCount()).toBe(1);
            } finally {
                SwarmHeartbeatService.identity = null;
            }
        });

        test('buildMailboxDelta counts unread and surfaces latest preview for bound identity', async () => {
            await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                await PermissionService.grantPermission({ to: '@opus', scope: 'CAN_REPLY_TO' });
            });

            await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                const first = await MailboxService.addMessage({ to: '@gemini', subject: 'one', body: '1' });
                // Force distinct sentAt so the ORDER BY ... LIMIT 1 is deterministic.
                GraphService.db.nodes.get(first.messageId).properties.sentAt = '2026-04-22T13:00:00.000Z';
                // Writes reflect through to SQLite via the upsert path used by addEdge → autoSave
                // but explicit properties updates need a direct storage push or we rely on the
                // in-memory store matching SQLite; since the test uses `:memory:` SQLite there's
                // no cross-process coherence to worry about.
                const second = await MailboxService.addMessage({ to: '@gemini', subject: 'two', body: '2' });
                GraphService.db.nodes.get(second.messageId).properties.sentAt = '2026-04-22T14:00:00.000Z';

                // Persist the patched sentAt to SQLite so the SELECT json_extract(...) read
                // matches. addMessage wrote the original sentAt; we patched the in-memory copy
                // but still need to write that through.
                persistMessageNode(first.messageId);
                persistMessageNode(second.messageId);
            });

            const delta = await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, () => {
                return buildMailboxDelta();
            });

            expect(delta).not.toBeNull();
            expect(delta.unreadCount).toBe(2);
            expect(delta.latestPreview).not.toBeNull();
            expect(delta.latestPreview.subject).toBe('two');  // newest-first ordering
            expect(delta.latestPreview.from).toBe('@opus');
            expect(delta.latestPreview.messageId).toMatch(/^MESSAGE:/);
        });

        test('#13091: buildMailboxDelta excludes archived direct-DMs from count and preview', async () => {
            await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                await PermissionService.grantPermission({ to: '@opus', scope: 'CAN_REPLY_TO' });
            });

            let visibleId, archivedId;

            await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                visibleId = (await MailboxService.addMessage({ to: '@gemini', subject: 'visible', body: '1' })).messageId;
                GraphService.db.nodes.get(visibleId).properties.sentAt = '2026-04-22T13:00:00.000Z';
                persistMessageNode(visibleId);

                archivedId = (await MailboxService.addMessage({ to: '@gemini', subject: 'archived-newer', body: '2' })).messageId;
                GraphService.db.nodes.get(archivedId).properties.sentAt = '2026-04-22T14:00:00.000Z';
                persistMessageNode(archivedId);
            });

            await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, async () => {
                await MailboxService.archiveMessage({ messageId: archivedId });

                const delta = buildMailboxDelta();

                expect(delta).not.toBeNull();
                expect(delta.unreadCount).toBe(1);
                expect(delta.latestPreview.messageId).toBe(visibleId);
                expect(delta.latestPreview.subject).toBe('visible');
            });
        });

        test('buildMailboxDelta returns null when identity is unbound (single-tenant fallthrough)', async () => {
            // No agentIdentityNodeId = unbound context, the stdio single-tenant case.
            const delta = await RequestContextService.run({}, () => {
                return buildMailboxDelta();
            });
            expect(delta).toBeNull();
        });

        test('buildMailboxDelta includes broadcast messages in unread count for all recipients', async () => {
            await RequestContextService.run({ agentIdentityNodeId: '@opus' }, async () => {
                await MailboxService.addMessage({ to: 'AGENT:*', subject: 'hello all', body: 'broadcast body' });
            });

            // Gemini's delta counts the broadcast even though it wasn't directly addressed
            const delta = await RequestContextService.run({ agentIdentityNodeId: '@gemini' }, () => {
                return buildMailboxDelta();
            });
            expect(delta).not.toBeNull();
            expect(delta.unreadCount).toBe(1);
            expect(delta.latestPreview.subject).toBe('hello all');
        });

        test('#13091: buildMailboxDelta excludes archived per-recipient broadcasts', async () => {
            const
                senderIdentity   = '@neo-mailbox-delta-broadcast-sender',
                archivedIdentity = '@neo-mailbox-delta-broadcast-recipient',
                unreadIdentity   = '@neo-mailbox-delta-broadcast-unread';

            GraphService.upsertNode({ id: senderIdentity,   type: 'AgentIdentity', name: 'DeltaBroadcastSender',    properties: { accountType: 'agent' } });
            GraphService.upsertNode({ id: archivedIdentity, type: 'AgentIdentity', name: 'DeltaBroadcastRecipient', properties: { accountType: 'agent' } });
            GraphService.upsertNode({ id: unreadIdentity,   type: 'AgentIdentity', name: 'DeltaBroadcastUnread',    properties: { accountType: 'agent' } });

            let visibleId, archivedId;

            await RequestContextService.run({ agentIdentityNodeId: senderIdentity }, async () => {
                visibleId = (await MailboxService.addMessage({ to: 'AGENT:*', subject: 'visible broadcast', body: '1' })).messageId;
                GraphService.db.nodes.get(visibleId).properties.sentAt = '2026-04-22T13:00:00.000Z';
                persistMessageNode(visibleId);

                archivedId = (await MailboxService.addMessage({ to: 'AGENT:*', subject: 'archived broadcast', body: '2' })).messageId;
                GraphService.db.nodes.get(archivedId).properties.sentAt = '2026-04-22T14:00:00.000Z';
                persistMessageNode(archivedId);
            });

            await RequestContextService.run({ agentIdentityNodeId: archivedIdentity }, async () => {
                await MailboxService.archiveMessage({ messageId: archivedId });

                const delta = buildMailboxDelta();

                expect(delta).not.toBeNull();
                expect(delta.unreadCount).toBe(1);
                expect(delta.latestPreview.messageId).toBe(visibleId);
                expect(delta.latestPreview.subject).toBe('visible broadcast');
            });

            const unreadDelta = await RequestContextService.run({ agentIdentityNodeId: unreadIdentity }, () => buildMailboxDelta());
            expect(unreadDelta.unreadCount).toBe(2);
            expect(unreadDelta.latestPreview.messageId).toBe(archivedId);
        });

        test('BLOCKED_BY overrides CAN_REPLY_TO in blocked mode', async () => {
            // Bob grants Alice CAN_REPLY_TO
            await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
                // And then blocks her
                await PermissionService.grantPermission({ to: '@alice', scope: 'BLOCKED_BY' });
            });

            // Alice tries to DM Bob -> fails because BLOCKED_BY overrides
            await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                await expect(MailboxService.addMessage({ to: '@bob', subject: 'Fail', body: 'Blocked' }))
                    .rejects.toThrow('Unauthorized: @bob has blocked messages from @alice.');
            });

            // Broadcasts bypass BLOCKED_BY
            await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                const res = await MailboxService.addMessage({ to: 'AGENT:*', subject: 'Broadcast', body: 'Passes' });
                expect(res.status).toBe('sent');
            });

            // Revoke the block
            await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                await PermissionService.revokePermission({ to: '@alice', scope: 'BLOCKED_BY' });
            });

            // Alice tries to DM Bob again -> succeeds because CAN_REPLY_TO remains
            await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                const res = await MailboxService.addMessage({ to: '@bob', subject: 'Success', body: 'Unblocked' });
                expect(res.status).toBe('sent');
            });
        });
    });

    // ------------------------------------------------------------------
    // Reject or resolve invalid `to:` in add_message instead of silent null-storage.
    //
    // Pre-fix the canonical `to:` field accepted any string, and `GraphService.linkNodes`
    // silently culled the SENT_TO edge when the target did not match a registered Node.
    // The MESSAGE node still stored the malformed value in its `to:` property; the missing
    // edge surfaced as `to: null` in `get_message` reads. Result: orphan messages invisible
    // to the intended recipient, breaking cross-skill A2A coordination.
    //
    // `validateMailboxTarget` (introduced in this PR) gates the failure surface: targets
    // that don't resolve to a real graph node OR an unambiguous `AGENT:<family>/<model>`
    // alias against `AgentIdentity.modelFamily` are rejected with a clear error.
    // ------------------------------------------------------------------
    test.describe('#11417 add_message reject/resolve invalid `to:`', () => {
        test('rejects unrecognized AGENT:<family>/<model> alias with explicit error', async () => {
            MailboxService.familySourceReader = () => buildAdmittedFamilySource([
                {id: '@alice', family: 'gpt', providerUserId: '5020'}
            ]);

            try {
                await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                    await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
                });

                await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                    await expect(MailboxService.addMessage({
                        to     : 'AGENT:nonsense/blob',
                        subject: 'Should reject',
                        body   : 'Pre-#11417 this stored as to: null and orphaned the message.'
                    })).rejects.toThrow(/Unrecognized 'to' format.*AGENT:nonsense\/blob/);
                });
            } finally {
                MailboxService.familySourceReader = null;
            }
        });

        test('resolves AGENT:<family>/<model> alias when exactly one AgentIdentity matches', async () => {
            MailboxService.familySourceReader = () => buildAdmittedFamilySource([
                {id: '@neo-test-agent', family: 'testfamily', providerUserId: '5021'}
            ]);

            try {
                // Seed an AgentIdentity with a unique modelFamily so the alias-resolve path can hit.
                GraphService.upsertNode({
                    id        : '@neo-test-agent',
                    type      : 'AgentIdentity',
                    name      : 'Test Agent',
                    properties: { modelFamily: 'testfamily', accountType: 'agent' }
                });

                await RequestContextService.run({ agentIdentityNodeId: '@neo-test-agent' }, async () => {
                    await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
                });

                const res = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                    return MailboxService.addMessage({
                        to     : 'AGENT:testfamily/anymodel',
                        subject: 'Alias-resolve path',
                        body   : 'AGENT:<family>/<model> should resolve when unambiguous.'
                    });
                });

                expect(res.status).toBe('sent');

                // Verify the SENT_TO edge points at the resolved canonical identity, not null.
                let sentTo;
                for (const edge of GraphService.db.edges.items) {
                    if (edge.source === res.messageId && edge.type === 'SENT_TO') {
                        sentTo = edge.target;
                    }
                }
                expect(sentTo).toBe('@neo-test-agent');

                // Verify the MESSAGE node's to: property also carries the resolved canonical form,
                // not the alias and not null.
                const messageNode = GraphService.db.nodes.get(res.messageId);
                expect(messageNode.properties.to).toBe('@neo-test-agent');
            } finally {
                MailboxService.familySourceReader = null;
            }
        });

        test('rejects ambiguous AGENT:<family>/<model> alias when multiple AgentIdentities match', async () => {
            MailboxService.familySourceReader = () => buildAdmittedFamilySource([
                {id: '@neo-test-a', family: 'multifam', providerUserId: '5022'},
                {id: '@neo-test-b', family: 'multifam', providerUserId: '5023'}
            ]);

            try {
                // Seed two AgentIdentities with the same modelFamily so the alias-resolve path
                // finds multiple candidates and rejects rather than picking arbitrarily.
                GraphService.upsertNode({
                    id        : '@neo-test-a',
                    type      : 'AgentIdentity',
                    name      : 'Test A',
                    properties: { modelFamily: 'multifam', accountType: 'agent' }
                });
                GraphService.upsertNode({
                    id        : '@neo-test-b',
                    type      : 'AgentIdentity',
                    name      : 'Test B',
                    properties: { modelFamily: 'multifam', accountType: 'agent' }
                });

                await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                    await expect(MailboxService.addMessage({
                        to     : 'AGENT:multifam/anymodel',
                        subject: 'Ambiguous',
                        body   : 'Multiple AgentIdentities match modelFamily=multifam'
                    })).rejects.toThrow(/Ambiguous 'to' alias.*multifam/);
                });
            } finally {
                MailboxService.familySourceReader = null;
            }
        });

        test('#14750 rostered residents resolve via admitted family source: a spoofed flat node property neither matches nor masks', async () => {
            MailboxService.familySourceReader = () => buildAdmittedFamilySource([
                {id: '@neo-gemini-julia', family: 'gemini', providerUserId: '5024'}
            ]);

            try {
                GraphService.upsertNode({
                    id        : '@neo-gemini-julia',
                    type      : 'AgentIdentity',
                    name      : 'Gemini Pro',
                    properties: { modelFamily: 'spoofed-family', accountType: 'agent' }
                });

                await RequestContextService.run({ agentIdentityNodeId: '@neo-gemini-julia' }, async () => {
                    await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
                });

                await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                    const res = await MailboxService.addMessage({
                        to     : 'AGENT:gemini/pro',
                        subject: 'admitted-family resolution',
                        body   : 'The admitted family snapshot + SubjectBinding, not the node property, owns the family fact.'
                    });
                    expect(res.status).toBe('sent');

                    let sentTo;
                    for (const edge of GraphService.db.edges.items) {
                        if (edge.source === res.messageId && edge.type === 'SENT_TO') {
                            sentTo = edge.target;
                        }
                    }
                    expect(sentTo).toBe('@neo-gemini-julia');

                    await expect(MailboxService.addMessage({
                        to     : 'AGENT:spoofed-family/pro',
                        subject: 'spoof must not resolve',
                        body   : 'A flat property divergence cannot re-route a bound identity.'
                    })).rejects.toThrow(/Unrecognized 'to' format/);
                });
            } finally {
                MailboxService.familySourceReader = null;
            }
        });

        test('#14750 / #1513 unbound runtime identities never resolve via flat modelFamily, and unavailable source fails closed', async () => {
            GraphService.upsertNode({
                id        : '@runtime-provisioned-x',
                type      : 'AgentIdentity',
                name      : 'Runtime Provisioned',
                properties: { modelFamily: 'provisioned-fam', accountType: 'agent' }
            });

            await RequestContextService.run({ agentIdentityNodeId: '@runtime-provisioned-x' }, async () => {
                await PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'});
            });

            try {
                // Available observation that does NOT bind @runtime-provisioned-x must not fall back to flat modelFamily
                MailboxService.familySourceReader = () => buildAdmittedFamilySource([
                    {id: '@alice', family: 'gpt', providerUserId: '5025'}
                ]);

                await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                    await expect(MailboxService.addMessage({
                        to     : 'AGENT:provisioned-fam/any',
                        subject: 'unbound flat property refused',
                        body   : 'Unbound graph-only identities must not resolve via flat modelFamily.'
                    })).rejects.toThrow(/Unrecognized 'to' format/);
                });

                // Unavailable family source must fail closed by code rather than falling back to flat node properties
                MailboxService.familySourceReader = () => ({state: 'unavailable', code: 'publication-restore-fenced'});

                await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                    await expect(MailboxService.addMessage({
                        to     : 'AGENT:provisioned-fam/any',
                        subject: 'unavailable source fails closed',
                        body   : 'Unavailable source must fail closed with its named code.'
                    })).rejects.toMatchObject({code: 'publication-restore-fenced'});
                });
            } finally {
                MailboxService.familySourceReader = null;
            }
        });
    });

    test.describe('#1900 get_message default read stamp & session-end broadcast drain', () => {
        const seedDirectMessage = async ({sender = '@alice', recipient = '@bob', subject = 'direct #1900'} = {}) => {
            await RequestContextService.run({agentIdentityNodeId: recipient}, () =>
                PermissionService.grantPermission({to: sender, scope: 'CAN_REPLY_TO'})
            );

            return RequestContextService.run({agentIdentityNodeId: sender}, () =>
                MailboxService.addMessage({to: recipient, subject, body: `body:${subject}`})
            );
        };

        const storedNodeReadAt = messageId => {
            const row = GraphService.db.storage.db
                .prepare('SELECT data FROM Nodes WHERE id = ?')
                .get(messageId);
            return row ? (JSON.parse(row.data).properties?.readAt ?? null) : null;
        };

        const storedDeliveryReadAt = (messageId, recipient) => {
            const row = GraphService.db.storage.db
                .prepare("SELECT data FROM Edges WHERE type = 'DELIVERED_TO' AND source = ? AND target = ?")
                .get(messageId, recipient);
            return row ? (JSON.parse(row.data).properties?.readAt ?? null) : null;
        };

        test('AC-1 (#1900): get_message through the MCP adapter by a direct recipient marks it read and removes it from unread list', async () => {
            const {messageId} = await seedDirectMessage({subject: 'ac1-direct'});

            const opened = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('get_message', {messageId})
            );

            expect(opened.readAt).toBeTruthy();
            expect(opened.body).toBe('body:ac1-direct');
            expect(opened.readReceipt).toEqual({status: 'read', durable: true, readAt: opened.readAt});
            expect(storedNodeReadAt(messageId)).toBe(opened.readAt);

            const unread = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('list_messages', {box: 'inbox', status: 'unread'})
            );
            expect(unread.messages.map(row => row.messageId)).not.toContain(messageId);

            const reopened = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('get_message', {messageId})
            );
            expect(reopened.readAt).toBe(opened.readAt);
            expect(reopened.readReceipt).toBeUndefined();
        });

        test('RA-1 (#1900): get_message through the MCP adapter preserves body and distinguishes in-memory-only and not_applied readReceipt outcomes', async () => {
            const {messageId: missingRowId} = await seedDirectMessage({subject: 'ra1-missing-row'});
            const originalSetRecordProperty = GraphService.db.storage.setRecordProperty;
            GraphService.db.storage.setRecordProperty = () => false;
            try {
                const unapplied = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                    callMemoryCoreTool('get_message', {messageId: missingRowId})
                );
                expect(unapplied.body).toBe('body:ra1-missing-row');
                expect(unapplied.readAt).toBeNull();
                expect(unapplied.readReceipt).toEqual({
                    status   : 'not_applied',
                    durable  : false,
                    retryable: true,
                    warning  : expect.stringContaining('did NOT apply')
                });
            } finally {
                GraphService.db.storage.setRecordProperty = originalSetRecordProperty;
            }

            const {messageId: inMemoryId} = await seedDirectMessage({subject: 'ra1-in-memory'});
            const originalStorage         = GraphService.db.storage;
            GraphService.db.storage       = null;
            try {
                const memoryOnly = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                    callMemoryCoreTool('get_message', {messageId: inMemoryId})
                );
                expect(memoryOnly.body).toBe('body:ra1-in-memory');
                expect(memoryOnly.readAt).toBeTruthy();
                expect(memoryOnly.readReceipt).toEqual({
                    status : 'read',
                    durable: false,
                    readAt : memoryOnly.readAt,
                    warning: expect.stringContaining('applied in memory but NOT persisted')
                });
            } finally {
                GraphService.db.storage = originalStorage;
            }
        });

        test('RA-2 (#1900): mark_read rejects includeUnseen: true combined with includeUnseenBroadcasts: true so unseen direct messages cannot be swept', async () => {
            const {messageId: unseenDirect} = await seedDirectMessage({subject: 'ra2-unseen-direct'});

            await expect(
                RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                    callMemoryCoreTool('mark_read', {all: true, includeUnseen: true, includeUnseenBroadcasts: true})
                )
            ).rejects.toThrow(/accepts includeUnseen or includeUnseenBroadcasts, not both/);

            expect(storedNodeReadAt(unseenDirect)).toBeNull();
        });

        test('AC-2 (#1900): get_message on a receipt-backed broadcast stamps only the caller delivery edge', async () => {
            GraphService.upsertNode({id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}});

            const {messageId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                MailboxService.addMessage({to: 'AGENT:*', subject: 'ac2-broadcast', body: 'broadcast payload'})
            );

            const bobOpened = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('get_message', {messageId})
            );

            expect(bobOpened.readAt).toBeTruthy();
            expect(storedDeliveryReadAt(messageId, '@bob')).toBe(bobOpened.readAt);
            expect(storedDeliveryReadAt(messageId, '@charlie')).toBeNull();

            const bobUnread = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('list_messages', {box: 'inbox', status: 'unread'})
            );
            const charlieUnread = await RequestContextService.run({agentIdentityNodeId: '@charlie'}, () =>
                callMemoryCoreTool('list_messages', {box: 'inbox', status: 'unread'})
            );

            expect(bobUnread.messages.map(row => row.messageId)).not.toContain(messageId);
            expect(charlieUnread.messages.map(row => row.messageId)).toContain(messageId);
        });

        test('AC-3 (#1900): keepUnread, observer read, direct service call, sender read, CAN_READ_INBOX_OF reader, and legacy broadcast leave read state unchanged', async () => {
            GraphService.upsertNode({id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'}});
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                PermissionService.grantPermission({to: '@charlie', scope: 'CAN_READ_INBOX_OF'})
            );

            const {messageId} = await seedDirectMessage({subject: 'ac3-five-arms'});

            // Arm 1: keepUnread: true via MCP adapter
            const keptUnread = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('get_message', {messageId, keepUnread: true})
            );
            expect(keptUnread.readAt).toBeNull();
            expect(storedNodeReadAt(messageId)).toBeNull();

            // Arm 2: observer read via MCP adapter
            const observed = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('get_message', {messageId, observer: {scope: 'own'}})
            );
            expect(observed.readAt).toBeNull();
            expect(storedNodeReadAt(messageId)).toBeNull();

            // Arm 3: direct service call under recipient identity
            const serviceRead = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                MailboxService.getMessage({messageId})
            );
            expect(serviceRead.readAt).toBeNull();
            expect(storedNodeReadAt(messageId)).toBeNull();

            // Arm 4: sender reading own message via MCP adapter (direct + broadcast)
            const senderDirectRead = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                callMemoryCoreTool('get_message', {messageId})
            );
            expect(senderDirectRead.readAt).toBeNull();
            expect(storedNodeReadAt(messageId)).toBeNull();

            const {messageId: broadcastId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                MailboxService.addMessage({to: 'AGENT:*', subject: 'ac3-sender-bcast', body: 'sender check'})
            );
            const senderBroadcastRead = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                callMemoryCoreTool('get_message', {messageId: broadcastId})
            );
            expect(senderBroadcastRead.readAt).toBeNull();
            expect(storedDeliveryReadAt(broadcastId, '@bob')).toBeNull();

            // Arm 5: CAN_READ_INBOX_OF reader via MCP adapter
            const delegatedRead = await RequestContextService.run({agentIdentityNodeId: '@charlie'}, () =>
                callMemoryCoreTool('get_message', {messageId})
            );
            expect(delegatedRead.readAt).toBeNull();
            expect(storedNodeReadAt(messageId)).toBeNull();

            // Contract Ledger fallback: legacy broadcast without DELIVERED_TO edges + boolean validation
            const legacyId = 'MESSAGE:legacy-bcast-1900';
            GraphService.upsertNode({
                id        : legacyId,
                type      : 'MESSAGE',
                name      : 'legacy',
                properties: {subject: 'legacy', bodyText: 'legacy body', sentAt: '2026-11-25T00:00:00.000Z', readAt: null}
            });
            GraphService.linkNodes(legacyId, '@alice', 'SENT_BY');
            GraphService.linkNodes(legacyId, 'AGENT:*', 'SENT_TO');

            const legacyRead = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('get_message', {messageId: legacyId})
            );
            expect(legacyRead.readAt).toBeNull();
            expect(storedNodeReadAt(legacyId)).toBeNull();

            await expect(
                RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                    MailboxService.getMessage({messageId, keepUnread: 'yes'})
                )
            ).rejects.toThrow(TypeError);
        });

        test('AC-4 (#1900): mark_read({all: true, includeUnseenBroadcasts: true}) drains seen and unseen broadcasts while withholding unseen direct messages', async () => {
            const {messageId: seenDirect} = await seedDirectMessage({subject: 'seen-direct'});
            const {messageId: seenBcast}  = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                MailboxService.addMessage({to: 'AGENT:*', subject: 'seen-bcast', body: 'seen broadcast'})
            );

            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('list_messages', {box: 'inbox', status: 'unread'})
            );

            const {messageId: unseenDirectOne} = await seedDirectMessage({subject: 'unseen-direct-1'});
            const {messageId: unseenDirectTwo} = await seedDirectMessage({subject: 'unseen-direct-2'});
            const {messageId: unseenBcastOne}  = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                MailboxService.addMessage({to: 'AGENT:*', subject: 'unseen-bcast-1', body: 'unseen broadcast 1'})
            );
            const {messageId: unseenBcastTwo} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                MailboxService.addMessage({to: 'AGENT:*', subject: 'unseen-bcast-2', body: 'unseen broadcast 2'})
            );

            const receipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('mark_read', {all: true, includeUnseenBroadcasts: true})
            );

            expect(receipt).toMatchObject({
                status             : 'read',
                matchedCount       : 4,
                readCount          : 4,
                durableCount       : 4,
                failureCount       : 0,
                withheldUnseenCount: 2
            });

            expect(storedNodeReadAt(seenDirect)).toBeTruthy();
            expect(storedDeliveryReadAt(seenBcast, '@bob')).toBeTruthy();
            expect(storedDeliveryReadAt(unseenBcastOne, '@bob')).toBeTruthy();
            expect(storedDeliveryReadAt(unseenBcastTwo, '@bob')).toBeTruthy();
            expect(storedNodeReadAt(unseenDirectOne)).toBeNull();
            expect(storedNodeReadAt(unseenDirectTwo)).toBeNull();
        });

        test('bulk mark_read({all: true, includeUnseenBroadcasts: true}) drains cold broadcasts in chunks without hydrating cold graph records into memory', async () => {
            const {messageId: cachedDirect} = await seedDirectMessage({subject: 'cached-direct'});
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('list_messages', {box: 'inbox', status: 'unread'})
            );

            const coldBroadcastIds = [];
            for (let i = 0; i < 6; i++) {
                const {messageId} = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                    MailboxService.addMessage({to: 'AGENT:*', subject: `cold-bcast-${i}`, body: `body ${i}`})
                );
                coldBroadcastIds.push(messageId);
            }

            // Evict only the in-memory cache (`autoSave = false` leaves SQLite intact), plus seed 255 more
            // cold broadcasts in SQLite so the 250-row chunk loop spans two chunks.
            const
                db       = GraphService.db,
                sqlite   = db.storage.db,
                autoSave = db.autoSave;
            db.autoSave = false;
            try {
                for (const id of coldBroadcastIds) {
                    const edgeIds = [...db.edges.items].filter(e => e.source === id).map(e => e.id);
                    if (edgeIds.length > 0) db.edges.remove(edgeIds);
                    db.nodes.remove(id);
                    db.vicinityLoadedNodes?.delete(id);
                }
            } finally {
                db.autoSave = autoSave;
            }

            const insertNode = sqlite.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)'),
                  insertEdge = sqlite.prepare('INSERT INTO Edges (id, source, target, type, data) VALUES (?, ?, ?, ?, ?)');
            sqlite.transaction(() => {
                for (let i = 0; i < 255; i++) {
                    const id     = `MESSAGE:cold-chunk-${i}`,
                          edgeId = `EDGE:delivered:${id}:@bob`;
                    coldBroadcastIds.push(id);
                    insertNode.run(id, JSON.stringify({id, label: 'MESSAGE', properties: {subject: `cold-chunk-${i}`, readAt: null, archivedAt: null}}));
                    insertEdge.run(edgeId, id, '@bob', 'DELIVERED_TO', JSON.stringify({id: edgeId, source: id, target: '@bob', type: 'DELIVERED_TO', properties: {readAt: null, archivedAt: null}}));
                }
            })();

            const
                nodesBefore       = db.nodes.count,
                edgesBefore       = db.edges.count,
                origAdjacentNodes = db.getAdjacentNodes.bind(db);
            let adjacentCalls = 0;
            db.getAdjacentNodes   = (...args) => {
                adjacentCalls++;
                return origAdjacentNodes(...args)
            };

            let receipt;
            try {
                receipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                    callMemoryCoreTool('mark_read', {all: true, includeUnseenBroadcasts: true})
                );
            } finally {
                db.getAdjacentNodes = origAdjacentNodes;
            }

            expect(receipt).toMatchObject({
                status             : 'read',
                matchedCount       : 262,
                readCount          : 262,
                durableCount       : 262,
                failureCount       : 0,
                notAppliedCount    : 0,
                withheldUnseenCount: 0
            });
            expect(adjacentCalls, 'bulk drain must never call db.getAdjacentNodes on cold rows').toBe(0);
            expect(db.nodes.count, 'bulk drain must not hydrate cold MESSAGE nodes into RAM').toBe(nodesBefore);
            expect(db.edges.count, 'bulk drain must not hydrate cold DELIVERED_TO edges into RAM').toBe(edgesBefore);
            expect(db.nodes.get(cachedDirect)?.properties?.readAt, 'already-cached node updates in place').toBeTruthy();
            for (const id of coldBroadcastIds) {
                expect(storedDeliveryReadAt(id, '@bob'), `cold broadcast ${id} persisted durably`).toBeTruthy();
            }
        });

        test('AC-5 (#1900): mark_read({all: true}) and mark_read({all: true, includeUnseen: true}) without includeUnseenBroadcasts behave identically to before', async () => {
            const {messageId: seenDirect} = await seedDirectMessage({subject: 'ac5-seen-direct'});
            const {messageId: seenBcast}  = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                MailboxService.addMessage({to: 'AGENT:*', subject: 'ac5-seen-bcast', body: 'seen'})
            );

            await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('list_messages', {box: 'inbox', status: 'unread'})
            );

            const {messageId: unseenDirect} = await seedDirectMessage({subject: 'ac5-unseen-direct'});
            const {messageId: unseenBcast}  = await RequestContextService.run({agentIdentityNodeId: '@alice'}, () =>
                MailboxService.addMessage({to: 'AGENT:*', subject: 'ac5-unseen-bcast', body: 'unseen'})
            );

            await expect(
                RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                    MailboxService.markRead({messageId: seenDirect, includeUnseenBroadcasts: 'invalid'})
                )
            ).rejects.toThrow(TypeError);

            const narrowReceipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('mark_read', {all: true})
            );
            expect(narrowReceipt).toMatchObject({
                status             : 'read',
                matchedCount       : 2,
                readCount          : 2,
                withheldUnseenCount: 2
            });
            expect(storedNodeReadAt(unseenDirect)).toBeNull();
            expect(storedDeliveryReadAt(unseenBcast, '@bob')).toBeNull();

            const wideReceipt = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
                callMemoryCoreTool('mark_read', {all: true, includeUnseen: true})
            );
            expect(wideReceipt).toMatchObject({
                status             : 'read',
                matchedCount       : 2,
                readCount          : 2,
                withheldUnseenCount: 0
            });
            expect(storedNodeReadAt(unseenDirect)).toBeTruthy();
            expect(storedDeliveryReadAt(unseenBcast, '@bob')).toBeTruthy();
        });
    });
});

/**
 * Mailbox reply policy — `'open'` mode behavior.
 *
 * Separate top-level describe so the config mutation + serial ordering are
 * self-contained. Mirrors the setup pattern of the parent suite (isolated tmp
 * SQLite + symmetric afterAll cleanup) but pins `defaultReplyPolicy: 'open'`
 * for the duration of these tests.
 *
 * Validates the three invariants of `'open'` mode:
 *   1. First-contact DM between two identities with no prior history and no
 *      `CAN_REPLY_TO` grant SUCCEEDS (the core UX deliverable).
 *   2. `PermissionService.grantPermission` remains callable and `CAN_REPLY_TO`
 *      edges remain graph-queryable — primitives unchanged, only enforcement
 *      path differs.
 *   3. Read-path scoping (`CAN_READ_INBOX_OF`) remains strict — reading
 *      another agent's inbox without a grant still throws Unauthorized.
 */
test.describe('Neo.ai.services.memory-core.MailboxService — open policy mode (#10252)', () => {
    test.describe.configure({ mode: 'serial' });
    let MailboxService, GraphService, PermissionService, LifecycleService, mailboxAiConfig, originalAutoSave, originalMailboxPolicy;

    test.beforeAll(async () => {

        GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        MailboxService = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
        PermissionService = (await import('../../../../../../ai/services/memory-core/PermissionService.mjs')).default;
        LifecycleService = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;

        mailboxAiConfig = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;

        mailboxAiConfig.data.mailbox ??= {};
        originalMailboxPolicy = mailboxAiConfig.data.mailbox.defaultReplyPolicy;
        mailboxAiConfig.data.mailbox.defaultReplyPolicy = 'open';

        if (!LifecycleService._initPromise) {
            await LifecycleService.initAsync();
        } else {
            await LifecycleService.ready();
        }
        originalAutoSave = GraphService.db.autoSave;
        GraphService.db.autoSave = true;
    });

    test.afterAll(async () => {
        const { cleanupChromaManager } = await import('./util.mjs');
        await cleanupChromaManager();
        GraphService.db.autoSave = originalAutoSave;
        if (mailboxAiConfig?.data?.mailbox) {
            mailboxAiConfig.data.mailbox.defaultReplyPolicy = originalMailboxPolicy;
        }
    });

    test.beforeEach(async () => {
        MailboxService.clearRelatedPullRequestStateCache();
        if (GraphService.db) {
            GraphService.db.nodes.clear();
            GraphService.db.edges.clear();
            GraphService.db.vicinityLoadedNodes.clear();

            if (GraphService.db.storage?.db) {
                await GraphService.db.storage.clear();
                GraphService.db.storage.db.exec('DELETE FROM GraphLog');
            }
        }

        GraphService.upsertNode({ id: '@alice', type: 'AgentIdentity', name: 'Alice', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: '@bob', type: 'AgentIdentity', name: 'Bob', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: 'AGENT:*', type: 'BroadcastSentinel', name: 'Broadcast', properties: {} });
    });

    test.afterEach(() => {
        MailboxService.familySourceReader = null;
    });

    test('first-contact DM succeeds without grant or prior history', async () => {
        // Charlie sends to Alice with no CAN_REPLY_TO edge and no prior message history.
        // Strict mode would throw Unauthorized here (see the parent suite's Reachable-
        // Counterparty Trust test); open mode accepts the send.
        const res = await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, () => {
            return MailboxService.addMessage({ to: '@alice', subject: 'First contact', body: 'hi' });
        });

        expect(res.status).toBe('sent');
        expect(res.messageId).toMatch(/^MESSAGE:/);
    });

    test('grantPermission remains callable and edges remain graph-queryable', async () => {
        // Even in 'open' mode, operators can still explicitly grant CAN_REPLY_TO.
        // The edge is created and visible via listPermissions — only the enforcement
        // path on addMessage is bypassed.
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const result = await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
            expect(result.success).toBe(true);
        });

        // Alice (the grantee) can list her capabilities and sees the grant.
        const perms = await RequestContextService.run({ agentIdentityNodeId: '@alice' }, () => {
            return PermissionService.listPermissions();
        });

        expect(perms.capabilities).toContainEqual(expect.objectContaining({
            target: '@bob',
            scope : 'CAN_REPLY_TO'
        }));
    });

    test('read-path scoping stays strict — CAN_READ_INBOX_OF still enforced', async () => {
        // Bob sends Alice a message (allowed in open mode).
        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const res = await MailboxService.addMessage({ to: '@alice', subject: 'inbox test', body: 'body' });
            msgId = res.messageId;
        });

        // Charlie tries to read Alice's inbox — should fail regardless of reply policy.
        // Open mode only relaxes the WRITE gate; read-path isolation is a separate
        // scope (`CAN_READ_INBOX_OF`) and stays strict per the reply-policy boundary.
        await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            await expect(MailboxService.listMessages({ to: '@alice' })).rejects.toThrow(/Unauthorized/);
        });

        // Charlie also can't fetch the specific message by ID without the scope.
        await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            await expect(MailboxService.getMessage({ messageId: msgId })).rejects.toThrow(/Unauthorized/);
        });
    });

    test('broadcast sends and role/human targets behave identically in both modes', async () => {
        // Open mode does not change the always-allowed paths: broadcast sends,
        // self-sends, and role/human targets all continue to work regardless of policy.
        GraphService.upsertNode({ id: 'role:librarian', type: 'ROLE', name: 'Librarian', properties: {} });
        GraphService.upsertNode({ id: 'human:tobiu', type: 'HUMAN', name: 'Tobias', properties: {} });

        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const broadcast = await MailboxService.addMessage({ to: 'AGENT:*', subject: 'announce', body: 'body' });
            expect(broadcast.status).toBe('sent');

            const toRole = await MailboxService.addMessage({ to: 'role:librarian', subject: 'need book', body: 'body' });
            expect(toRole.status).toBe('sent');

            const toHuman = await MailboxService.addMessage({ to: 'human:tobiu', subject: 'fyi', body: 'body' });
            expect(toHuman.status).toBe('sent');
        });
    });

    test('BLOCKED_BY overrides default-allow in open mode', async () => {
        // Bob blocks Alice
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'BLOCKED_BY' });
        });

        // Alice tries to DM Bob -> fails because BLOCKED_BY overrides open mode default
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await expect(MailboxService.addMessage({ to: '@bob', subject: 'Fail', body: 'Blocked' }))
                .rejects.toThrow('Unauthorized: @bob has blocked messages from @alice.');
        });

        // Bob can still DM Alice (directional block)
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const res = await MailboxService.addMessage({ to: '@alice', subject: 'Passes', body: 'Directional' });
            expect(res.status).toBe('sent');
        });

        // Broadcasts bypass BLOCKED_BY
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: 'AGENT:*', subject: 'Broadcast', body: 'Passes' });
            expect(res.status).toBe('sent');
        });

        // Revoke the block
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.revokePermission({ to: '@alice', scope: 'BLOCKED_BY' });
        });

        // Alice tries to DM Bob again -> succeeds
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({ to: '@bob', subject: 'Success', body: 'Unblocked' });
            expect(res.status).toBe('sent');
        });
    });

    // A2A Task envelope primitive.
    // The write path clones caller-authored Task JSON, overwrites the server-owned assignee, and
    // roundtrips the resulting envelope through get_message + list_messages. State-machine
    // semantics + RBAC enforcement layer on top. Schema follows Option C hybrid: A2A spec subset + Neo
    // extensions (`expiresAt`, `Blocked`) per the originating Discussion graduation. See
    // https://a2a-protocol.org/latest/specification/.
    test('#10334 task envelope: roundtrips through addMessage/getMessage/listMessages', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const taskPayload = {
            state: 'Submitted',
            input: {
                parts: [
                    { kind: 'text', text: 'Please review PR #N' },
                    { kind: 'data', data: { prNumber: 12345 } }
                ]
            },
            metadata: {
                sessionId     : 'session-abc-123',
                relatedTickets: ['#10334', '#10311'],
                parentTask    : null
            },
            expectedOutput: { shape: 'review', locationHint: 'post as PR comment' },
            budget        : { deadline: '2026-04-30T00:00:00Z', maxTokens: 8000 },
            expiresAt     : '2026-04-30T00:00:00Z'
        };

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({
                to     : '@bob',
                subject: 'Task delegation',
                body   : 'See task envelope',
                task   : taskPayload
            });
            msgId = res.messageId;
        });

        // Verify caller fields survive while assignment authority stays server-owned.
        const
            node       = GraphService.db.nodes.get(msgId),
            storedTask = {...taskPayload, assignee: '@bob'};

        expect(node.properties.task).toEqual(storedTask);
        expect(node.properties.taskAssignmentAuthority).toBe('memory-core.v1');

        // Verify getMessage returns task field
        const bobRead = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.getMessage({ messageId: msgId });
        });
        expect(bobRead.task).toEqual(storedTask);
        expect(bobRead.body).toBe('See task envelope');

        // Verify listMessages includes task field in summary
        const bobList = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.listMessages({ status: 'all' });
        });
        const found = bobList.messages.find(m => m.messageId === msgId);
        expect(found).toBeDefined();
        expect(found.task).toEqual(storedTask);
    });

    test('#13411 related PR state echo: getMessage/listMessages surface live state', async () => {
        const threadId = 'thread-related-pr-live-state';
        GraphService.upsertNode({ id: threadId, type: 'THREAD', name: 'Related PR live state', properties: {} });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const originalResolvePullRequestState = MailboxService.resolvePullRequestState,
            calls                             = [];

        MailboxService.resolvePullRequestState = async (number) => {
            calls.push(number);

            return number === 13411
                ? { ticket: '#13411', number, state: 'OPEN', mergedAt: null }
                : null
        };

        try {
            let msgId;
            await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                const res = await MailboxService.addMessage({
                    to            : '@bob',
                    subject       : 'Review request',
                    body          : 'Please review the PR.',
                    partOfThread  : threadId,
                    relatedTickets: ['#13411', '#13412']
                });
                msgId = res.messageId;
            });

            const bobRead = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                return await MailboxService.getMessage({ messageId: msgId });
            });
            expect(bobRead.relatedTickets).toEqual(['#13411', '#13412']);
            expect(bobRead.relatedPullRequests).toEqual([
                { ticket: '#13411', number: 13411, state: 'OPEN', mergedAt: null }
            ]);

            const bobList = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                return await MailboxService.listMessages({ status: 'all', threadId });
            });
            const found = bobList.messages.find(m => m.messageId === msgId);
            expect(found.relatedTickets).toEqual(['#13411', '#13412']);
            expect(found.relatedPullRequests).toEqual([
                { ticket: '#13411', number: 13411, state: 'OPEN', mergedAt: null }
            ]);
            expect(calls).toEqual([13411, 13412]);
        } finally {
            MailboxService.resolvePullRequestState = originalResolvePullRequestState;
        }
    });

    test('#13411 related PR state echo: fetch failure omits echo but keeps message', async () => {
        const threadId = 'thread-related-pr-fetch-failure';
        GraphService.upsertNode({ id: threadId, type: 'THREAD', name: 'Related PR fetch failure', properties: {} });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        const originalResolvePullRequestState = MailboxService.resolvePullRequestState;
        let   calls                           = 0;
        MailboxService.resolvePullRequestState = async () => {
            calls++;
            return null
        };

        try {
            let msgId;
            await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
                const res = await MailboxService.addMessage({
                    to            : '@bob',
                    subject       : 'Review request',
                    body          : 'Please review the PR.',
                    partOfThread  : threadId,
                    relatedTickets: ['#13411']
                });
                msgId = res.messageId;
            });

            const bobRead = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                return await MailboxService.getMessage({ messageId: msgId });
            });
            expect(bobRead.relatedTickets).toEqual(['#13411']);
            expect(bobRead.relatedPullRequests).toBeUndefined();
            expect(bobRead.body).toBe('Please review the PR.');

            const bobList = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
                return await MailboxService.listMessages({ status: 'all', threadId });
            });
            const found = bobList.messages.find(m => m.messageId === msgId);
            expect(found.relatedPullRequests).toBeUndefined();
            expect(calls).toBe(1);
        } finally {
            MailboxService.resolvePullRequestState = originalResolvePullRequestState;
        }
    });

    test('#13411 related PR state echo: cloud deployment mode skips GitHub CLI resolution', async () => {
        const originalResolvePullRequestState = MailboxService.resolvePullRequestState,
            originalDeploymentMode            = mailboxAiConfig.orchestrator.deploymentMode;
        let calls = 0;

        MailboxService.resolvePullRequestState = async (number) => {
            calls++;
            return { ticket: `#${number}`, number, state: 'OPEN', mergedAt: null }
        };
        mailboxAiConfig.orchestrator.deploymentMode = 'cloud';

        try {
            const states = await MailboxService.resolveRelatedPullRequestStates(['#13411']);
            expect(states).toEqual([]);
            expect(calls).toBe(0);
        } finally {
            mailboxAiConfig.orchestrator.deploymentMode = originalDeploymentMode;
            MailboxService.resolvePullRequestState = originalResolvePullRequestState;
        }
    });

    test('#10334 task envelope: backward-compatible — messages without task field unaffected', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
        });

        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({
                to: '@bob', subject: 'Plain message', body: 'No task envelope'
            });
            msgId = res.messageId;
        });

        // Node should NOT have task property
        const node = GraphService.db.nodes.get(msgId);
        expect(node.properties.task).toBeUndefined();

        // getMessage return should NOT have task field
        const bobRead = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.getMessage({ messageId: msgId });
        });
        expect(bobRead.task).toBeUndefined();
        expect(bobRead.body).toBe('No task envelope');

        // listMessages summary should NOT have task field
        const bobList = await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            return await MailboxService.listMessages({ status: 'all' });
        });
        const found = bobList.messages.find(m => m.messageId === msgId);
        expect(found.task).toBeUndefined();
    });
});

/**
 * A2A_TASK state-machine + transition authority + idempotency claim-and-lock
 */
test.describe('Neo.ai.services.memory-core.MailboxService — A2A_TASK (#10338)', () => {
    test.describe.configure({ mode: 'serial' });
    let MailboxService, GraphService, PermissionService, LifecycleService, mailboxAiConfig, originalAutoSave;

    test.beforeAll(async () => {

        GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        MailboxService = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
        PermissionService = (await import('../../../../../../ai/services/memory-core/PermissionService.mjs')).default;
        LifecycleService = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;

        mailboxAiConfig = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;

        if (!LifecycleService._initPromise) {
            await LifecycleService.initAsync();
        } else {
            await LifecycleService.ready();
        }
        originalAutoSave = GraphService.db.autoSave;
        GraphService.db.autoSave = true;
    });

    test.afterAll(async () => {
        const { cleanupChromaManager } = await import('./util.mjs');
        await cleanupChromaManager();
        GraphService.db.autoSave = originalAutoSave;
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

        GraphService.upsertNode({ id: '@alice', type: 'AgentIdentity', name: 'Alice', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: '@bob', type: 'AgentIdentity', name: 'Bob', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: '@charlie', type: 'AgentIdentity', name: 'Charlie', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: 'AGENT:*', type: 'BroadcastSentinel', name: 'Broadcast', properties: {} });

        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await PermissionService.grantPermission({ to: '@alice', scope: 'CAN_REPLY_TO' });
            await PermissionService.grantPermission({ to: '@charlie', scope: 'CAN_REPLY_TO' });
        });
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await PermissionService.grantPermission({ to: '@bob', scope: 'CAN_REPLY_TO' });
            await PermissionService.grantPermission({ to: '@charlie', scope: 'CAN_REPLY_TO' });
        });
    });

    function clearTaskCacheWithoutStorageMutation() {
        const wasAutoSave = GraphService.db.autoSave;

        GraphService.db.autoSave = false;
        GraphService.db.nodes.clear();
        GraphService.db.edges.clear();
        GraphService.db.autoSave = wasAutoSave;
        GraphService.db.vicinityLoadedNodes.clear();
        GraphService.db.lastAccessMap.clear();
    }

    function readStoredTask(taskId) {
        const row = GraphService.db.storage.db.prepare(`
            SELECT
                json_extract(data, '$.properties.task')                    AS task,
                json_extract(data, '$.properties.taskAssignmentAuthority') AS taskAssignmentAuthority,
                json_extract(data, '$.properties.lastModifiedAt')          AS lastModifiedAt
            FROM Nodes
            WHERE id = ?
        `).get(taskId);

        return {
            ...row,
            task: row?.task ? JSON.parse(row.task) : row?.task
        };
    }

    function readTaskEvents(taskId) {
        return GraphService.db.storage.db.prepare(`
            SELECT log_id, entity_id, entity_type, event_id, event_payload
            FROM GraphLog
            WHERE entity_id = ? AND entity_type = 'task_state_changed'
            ORDER BY log_id ASC
        `).all(taskId).map(row => ({
            ...row,
            event_payload: JSON.parse(row.event_payload)
        }))
    }

    test('addMessage and transitionTask enforce state enum validation', async () => {
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await expect(MailboxService.addMessage({
                to  : '@bob', subject: 'task', body: 'body',
                task: { state: 'InvalidState' }
            })).rejects.toThrow(/Invalid task state: InvalidState/);

            const res = await MailboxService.addMessage({
                to  : '@bob', subject: 'task', body: 'body',
                task: { state: 'Submitted' }
            });

            await expect(MailboxService.transitionTask({
                taskId: res.messageId, newState: 'AlsoInvalid'
            })).rejects.toThrow(/Invalid new task state: AlsoInvalid/);
        });
    });

    test('transitionTask explains that taskId must be the message id', async () => {
        const openApiDoc = yaml.load(await fsPromises.readFile(
            new URL('../../../../../../ai/mcp/server/memory-core/openapi.yaml', import.meta.url), 'utf8'
        ));
        const taskIdDescription = openApiDoc.paths['/mailbox/tasks/transition'].post.requestBody
            .content['application/json'].schema.properties.taskId.description;

        expect(taskIdDescription).toContain('MESSAGE:<uuid>');
        expect(taskIdDescription).toContain("not the envelope's `task.id`");
        expect(taskIdDescription.length).toBeLessThanOrEqual(1024);

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(MailboxService.transitionTask({
                taskId: 'open-work:["neomjs/neo-agent-brain",1605]', newState: 'Completed'
            })).rejects.toThrow(/Task not found: open-work:.*Use the message id \(`MESSAGE:<uuid>`\).*not the envelope task\.id/);
        });
    });

    test('transitionTask keeps cross-tenant message ids indistinguishable from missing ids', async () => {
        let msgId;

        await RequestContextService.run({agentIdentityNodeId: '@alice', userId: 'alice'}, async () => {
            msgId = (await MailboxService.addMessage({
                to: '@bob', subject: 'tenant isolation', body: 'body', task: {state: 'Submitted'}
            })).messageId;
        });

        // Model a tenant-owned row while leaving the node cached, so the service's tenant guard
        // must run before any message-specific diagnostic is constructed.
        GraphService.db.storage.db.prepare(`
            UPDATE Nodes
            SET user_id = ?, data = json_set(data, '$.properties.sharedEntity', json('false'))
            WHERE id = ?
        `).run('alice', msgId);

        await RequestContextService.run({agentIdentityNodeId: '@charlie', userId: 'charlie'}, async () => {
            let error;
            try {
                await MailboxService.transitionTask({taskId: msgId, newState: 'Working'});
            } catch (caught) {
                error = caught;
            }
            expect(error?.message).toBe(`Task not found: ${msgId}`);
        });
    });

    test('successful transitions append one immutable typed event while mismatch paths append none (#15114)', async () => {
        let msgId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            msgId = (await MailboxService.addMessage({
                to: '@bob', subject: 'typed transition event', body: 'body', task: {state: 'Submitted'}
            })).messageId;
        });

        const mismatch = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.transitionTask({
                taskId              : msgId,
                newState            : 'Working',
                expectedCurrentState: 'InputRequired'
            })
        );

        expect(mismatch).toMatchObject({success: false, rowsAffected: 0});
        expect(readTaskEvents(msgId)).toEqual([]);

        const transition = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.transitionTask({taskId: msgId, newState: 'Working'})
        );
        const [event] = readTaskEvents(msgId);

        expect(transition).toMatchObject({success: true, rowsAffected: 1});
        expect(event.event_id).toBeTruthy();
        expect(event.event_payload).toEqual({
            schemaVersion      : 'task-state-change.v1',
            taskId             : msgId,
            previousState      : 'Submitted',
            newState           : 'Working',
            originator         : '@alice',
            assignee           : '@bob',
            assignmentAuthority: 'memory-core.v1',
            lastModifiedAt     : readStoredTask(msgId).lastModifiedAt
        });

        const genericRows = GraphService.db.storage.db.prepare(`
            SELECT COUNT(*) AS count FROM GraphLog
            WHERE entity_id = ? AND entity_type = 'nodes'
        `).get(msgId).count;
        expect(genericRows).toBeGreaterThan(0);
    });

    test('Task state write rolls back when its typed event cannot commit (#15114)', async () => {
        let msgId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            msgId = (await MailboxService.addMessage({
                to: '@bob', subject: 'event rollback', body: 'body', task: {state: 'Submitted'}
            })).messageId;
        });

        const storage        = GraphService.db.storage;
        const originalAppend = storage.appendGraphLogEvent;

        storage.appendGraphLogEvent = () => {
            throw new Error('injected typed-event failure')
        };

        try {
            await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
                await expect(MailboxService.transitionTask({taskId: msgId, newState: 'Working'}))
                    .rejects.toThrow(/injected typed-event failure/);
            });
        } finally {
            storage.appendGraphLogEvent = originalAppend;
        }

        expect(readStoredTask(msgId).task).toMatchObject({state: 'Submitted', assignee: '@bob'});
        expect(readStoredTask(msgId).lastModifiedAt).toBeNull();
        expect(readTaskEvents(msgId)).toEqual([]);
    });

    test('Task assignment is server-owned for direct and broadcast messages without mutating caller input', async () => {
        const
            directInput    = {state: 'Submitted', assignee: '@charlie', metadata: {keep: true}},
            broadcastInput = {state: 'Submitted', assignee: '@charlie', metadata: {keep: true}};
        let directId, broadcastId, roleId;

        GraphService.upsertNode({id: 'role:task-triage', type: 'ROLE', name: 'Task triage', properties: {}});

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            directId = (await MailboxService.addMessage({
                to: '@bob', subject: 'direct server-owned assignee', body: 'body', task: directInput
            })).messageId;
            broadcastId = (await MailboxService.addMessage({
                to: 'AGENT:*', subject: 'broadcast unclaimed', body: 'body', task: broadcastInput
            })).messageId;
            roleId = (await MailboxService.addMessage({
                to  : 'role:task-triage', subject: 'non-agent target', body: 'body',
                task: {state: 'Submitted', assignee: '@bob'}
            })).messageId;
        });

        expect(directInput).toEqual({state: 'Submitted', assignee: '@charlie', metadata: {keep: true}});
        expect(broadcastInput).toEqual({state: 'Submitted', assignee: '@charlie', metadata: {keep: true}});

        const
            directNode    = GraphService.db.nodes.get(directId),
            broadcastNode = GraphService.db.nodes.get(broadcastId);

        expect(directNode.properties.task).toEqual({
            state: 'Submitted', assignee: '@bob', metadata: {keep: true}
        });
        expect(directNode.properties.taskAssignmentAuthority).toBe('memory-core.v1');
        expect(broadcastNode.properties.task).toEqual({
            state: 'Submitted', assignee: null, metadata: {keep: true}
        });
        expect(broadcastNode.properties.taskAssignmentAuthority).toBe('memory-core.v1');
        expect(GraphService.db.nodes.get(roleId).properties.task.assignee).toBeNull();

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await expect(MailboxService.transitionTask({taskId: roleId, newState: 'Working'}))
                .rejects.toThrow(/Unauthorized|assignee/i);
        });

        const {readWalMessagesByIds} = await import('../../../../../../ai/services/memory-core/helpers/messageWalStore.mjs');
        const records                = await readWalMessagesByIds({
            dir: mailboxAiConfig.messageWal.dir,
            ids: [directId, broadcastId]
        });
        const recordsById = new Map(records.map(record => [record.id, record]));

        expect(recordsById.get(directId).message.properties.task.assignee).toBe('@bob');
        expect(recordsById.get(directId).message.properties.taskAssignmentAuthority).toBe('memory-core.v1');
        expect(recordsById.get(broadcastId).message.properties.task.assignee).toBeNull();
        expect(recordsById.get(broadcastId).message.properties.taskAssignmentAuthority).toBe('memory-core.v1');

        const directRead = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.getMessage({messageId: directId})
        );
        const broadcastList = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.listMessages({status: 'all'})
        );

        expect(directRead.task.assignee).toBe('@bob');
        expect(broadcastList.messages.find(message => message.messageId === broadcastId).task.assignee).toBeNull();
    });

    test('broadcast claim is receipt-cohort-bound and persists one canonical winner', async () => {
        let msgId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            msgId = (await MailboxService.addMessage({
                to: 'AGENT:*', subject: 'cohort claim', body: 'body', task: {state: 'Submitted'}
            })).messageId;
        });

        // Created after send: authenticated, but absent from the immutable delivery cohort.
        GraphService.upsertNode({
            id: '@late', type: 'AgentIdentity', name: 'Late', properties: {accountType: 'agent'}
        });

        await RequestContextService.run({agentIdentityNodeId: '@late'}, async () => {
            await expect(MailboxService.transitionTask({taskId: msgId, newState: 'Working'}))
                .rejects.toThrow(/Unauthorized|delivery cohort|assignee/i);
        });
        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            await expect(MailboxService.transitionTask({taskId: msgId, newState: 'Working'}))
                .rejects.toThrow(/Unauthorized|delivery cohort|assignee/i);
        });

        const claim = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.transitionTask({taskId: msgId, newState: 'Working'})
        );
        const stored = readStoredTask(msgId);
        const cached = GraphService.db.nodes.get(msgId);

        expect(claim).toMatchObject({success: true, rowsAffected: 1, task: {state: 'Working', assignee: '@bob'}});
        expect(stored.task).toMatchObject({state: 'Working', assignee: '@bob'});
        expect(stored.taskAssignmentAuthority).toBe('memory-core.v1');
        expect(stored.lastModifiedAt).toBeTruthy();
        expect(cached.properties.task).toEqual(stored.task);
        expect(cached.properties.taskAssignmentAuthority).toBe('memory-core.v1');
        expect(cached.properties.lastModifiedAt).toBe(stored.lastModifiedAt);

        clearTaskCacheWithoutStorageMutation();

        const claimedRead = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.getMessage({messageId: msgId})
        );
        const claimedList = await RequestContextService.run({agentIdentityNodeId: '@charlie'}, () =>
            MailboxService.listMessages({status: 'all'})
        );

        expect(claimedRead.task).toMatchObject({state: 'Working', assignee: '@bob'});
        expect(claimedList.messages.find(message => message.messageId === msgId).task)
            .toMatchObject({state: 'Working', assignee: '@bob'});

        await RequestContextService.run({agentIdentityNodeId: '@charlie'}, async () => {
            await expect(MailboxService.transitionTask({taskId: msgId, newState: 'Completed'}))
                .rejects.toThrow(/Unauthorized|assignee/i);
        });
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await expect(MailboxService.transitionTask({taskId: msgId, newState: 'Completed'}))
                .resolves.toMatchObject({success: true, task: {state: 'Completed', assignee: '@bob'}});
        });
    });

    test('race loser refreshes winner state, assignee, authority, and clock without a second write', async () => {
        let msgId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            msgId = (await MailboxService.addMessage({
                to: 'AGENT:*', subject: 'two claimant race', body: 'body', task: {state: 'Submitted'}
            })).messageId;
        });
        const sqlite         = GraphService.db.storage.db;
        const nodeWriteCount = () => sqlite.prepare(`
            SELECT COUNT(*) AS count FROM GraphLog WHERE entity_id = ? AND entity_type = 'nodes'
        `).get(msgId).count;
        const writesBefore    = nodeWriteCount();
        const originalPrepare = sqlite.prepare;
        const winnerClock     = '2026-07-12T20:30:00.000Z';
        let   injected        = false, loser;

        // Interpose the peer winner after Charlie's authoritative read/RBAC pass but immediately
        // before Charlie prepares the guarded UPDATE. This is the actual cross-process race window;
        // mutating only the local cache cannot model it now that transitionTask reads SQLite first.
        sqlite.prepare = function(sql) {
            if (!injected && sql.includes("'$.properties.task.assignee'") && sql.includes('UPDATE Nodes')) {
                injected = true;
                originalPrepare.call(sqlite, `
                    UPDATE Nodes
                    SET data = json_set(
                        data,
                        '$.properties.task.state', 'Working',
                        '$.properties.task.assignee', '@bob',
                        '$.properties.taskAssignmentAuthority', 'memory-core.v1',
                        '$.properties.lastModifiedAt', ?
                    )
                    WHERE id = ? AND json_extract(data, '$.properties.task.state') = 'Submitted'
                `).run(winnerClock, msgId);
            }

            return originalPrepare.call(sqlite, sql);
        };

        try {
            loser = await RequestContextService.run({agentIdentityNodeId: '@charlie'}, () =>
                MailboxService.transitionTask({taskId: msgId, newState: 'Working'})
            );
        } finally {
            sqlite.prepare = originalPrepare;
        }

        const winner = readStoredTask(msgId);

        expect(loser).toMatchObject({
            success     : false,
            rowsAffected: 0,
            task        : {state: 'Working', assignee: '@bob'}
        });
        expect(loser.reason).toMatch(/Race lost: state changed to Working/);
        expect(readStoredTask(msgId)).toEqual(winner);
        expect(GraphService.db.nodes.get(msgId).properties.task).toEqual(winner.task);
        expect(GraphService.db.nodes.get(msgId).properties.taskAssignmentAuthority).toBe(winner.taskAssignmentAuthority);
        expect(GraphService.db.nodes.get(msgId).properties.lastModifiedAt).toBe(winner.lastModifiedAt);
        expect(winner.lastModifiedAt).toBe(winnerClock);
        expect(nodeWriteCount()).toBe(writesBefore + 1);
        expect(readTaskEvents(msgId)).toEqual([]); // interposed winner bypasses this producer; loser emits none
    });

    test('legacy direct Task backfills its one canonical recipient before a later transition', async () => {
        let msgId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            msgId = (await MailboxService.addMessage({
                to: '@bob', subject: 'legacy direct', body: 'body', task: {state: 'Working'}
            })).messageId;
        });

        GraphService.db.storage.db.prepare(`
            UPDATE Nodes
            SET data = json_remove(
                json_remove(data, '$.properties.task.assignee'),
                '$.properties.taskAssignmentAuthority'
            )
            WHERE id = ?
        `).run(msgId);
        clearTaskCacheWithoutStorageMutation();

        const result = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.transitionTask({taskId: msgId, newState: 'Completed'})
        );

        expect(result).toMatchObject({success: true, task: {state: 'Completed', assignee: '@bob'}});
        expect(readStoredTask(msgId)).toMatchObject({
            task                   : {state: 'Completed', assignee: '@bob'},
            taskAssignmentAuthority: 'memory-core.v1'
        });
    });

    test('untrusted legacy broadcast post-claim states fail closed even with a spoofed assignee', async () => {
        for (const state of ['Working', 'InputRequired']) {
            let msgId;

            await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
                msgId = (await MailboxService.addMessage({
                    to: 'AGENT:*', subject: `legacy ${state}`, body: 'body', task: {state}
                })).messageId;
            });

            GraphService.db.storage.db.prepare(`
                UPDATE Nodes
                SET data = json_set(
                    json_remove(data, '$.properties.taskAssignmentAuthority'),
                    '$.properties.task.assignee',
                    '@charlie'
                )
                WHERE id = ?
            `).run(msgId);
            clearTaskCacheWithoutStorageMutation();

            const actor = state === 'InputRequired' ? '@alice' : '@charlie';

            await RequestContextService.run({agentIdentityNodeId: actor}, async () => {
                await expect(MailboxService.transitionTask({
                    taskId  : msgId,
                    newState: state === 'InputRequired' ? 'Working' : 'Completed'
                })).rejects.toThrow(/owner.*unknown|unknown.*owner/i);
            });
        }
    });

    test('full WAL replay preserves committed Task state, winner, authority, and transition clock', async () => {
        let msgId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            msgId = (await MailboxService.addMessage({
                to: 'AGENT:*', subject: 'replay claimed task', body: 'body', task: {state: 'Submitted'}
            })).messageId;
        });
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.transitionTask({taskId: msgId, newState: 'Working'})
        );

        const committed              = readStoredTask(msgId);
        const {readWalMessagesByIds} = await import('../../../../../../ai/services/memory-core/helpers/messageWalStore.mjs');
        const [record]               = await readWalMessagesByIds({
            dir: mailboxAiConfig.messageWal.dir,
            ids: [msgId]
        });

        expect(record.message.properties.task).toMatchObject({state: 'Submitted', assignee: null});
        await MailboxService._projectMessageWalRecord(record, {pumpWake: false});

        expect(readStoredTask(msgId)).toEqual(committed);
    });

    test('existing-node full replay is storage-neutral across an interposed peer transition', async () => {
        let msgId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            msgId = (await MailboxService.addMessage({
                to: 'AGENT:*', subject: 'replay race', body: 'body', task: {state: 'Submitted'}
            })).messageId;
        });
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.transitionTask({taskId: msgId, newState: 'Working'})
        );

        const {readWalMessagesByIds} = await import('../../../../../../ai/services/memory-core/helpers/messageWalStore.mjs');
        const [record]               = await readWalMessagesByIds({
            dir: mailboxAiConfig.messageWal.dir,
            ids: [msgId]
        });
        const
            sqlite          = GraphService.db.storage.db,
            originalPrepare = sqlite.prepare,
            peerClock       = '2026-07-12T21:15:00.000Z';
        let injected = false;

        sqlite.prepare = function(sql) {
            const statement = originalPrepare.call(sqlite, sql);

            if (sql.includes('SELECT count(*) AS count FROM Nodes WHERE id = ?')) {
                return {
                    get(...args) {
                        const result = statement.get(...args);

                        if (!injected && args[0] === msgId) {
                            injected = true;
                            originalPrepare.call(sqlite, `
                                UPDATE Nodes
                                SET data = json_set(
                                    data,
                                    '$.properties.task.state', 'Completed',
                                    '$.properties.lastModifiedAt', ?
                                )
                                WHERE id = ?
                            `).run(peerClock, msgId);
                        }

                        return result;
                    }
                };
            }

            return statement;
        };

        try {
            await MailboxService._projectMessageWalRecord(record, {pumpWake: false});
        } finally {
            sqlite.prepare = originalPrepare;
        }

        expect(injected).toBe(true);
        expect(readStoredTask(msgId)).toMatchObject({
            task                   : {state: 'Completed', assignee: '@bob'},
            taskAssignmentAuthority: 'memory-core.v1',
            lastModifiedAt         : peerClock
        });
    });

    test('post-marker Task node-loss repair restores non-claimable Unknown, never WAL Submitted', async () => {
        let msgId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            msgId = (await MailboxService.addMessage({
                to: 'AGENT:*', subject: 'lost claimed task', body: 'body', task: {state: 'Submitted'}
            })).messageId;
        });
        await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.transitionTask({taskId: msgId, newState: 'Working'})
        );

        GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(msgId);
        clearTaskCacheWithoutStorageMutation();

        const repair = await MailboxService.repairMessageGraphIntegrity({ids: [msgId]});
        const stored = readStoredTask(msgId);

        expect(repair).toMatchObject({scanned: 1, repaired: 1, failed: 0});
        expect(stored).toMatchObject({
            task                   : {state: 'Unknown', assignee: null},
            taskAssignmentAuthority: 'memory-core.v1'
        });
        expect(stored.lastModifiedAt).toBeNull();

        const readBack = await RequestContextService.run({agentIdentityNodeId: '@bob'}, () =>
            MailboxService.getMessage({messageId: msgId})
        );
        expect(readBack.task).toMatchObject({state: 'Unknown', assignee: null});

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await expect(MailboxService.transitionTask({taskId: msgId, newState: 'Working'}))
                .rejects.toThrow(/owner.*unknown|unknown.*owner/i);
        });
    });

    test('RBAC Matrix: Originator and Assignee authority', async () => {
        let msgId;
        // Alice creates task for Bob
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({
                to  : '@bob', subject: 'task', body: 'body',
                task: { state: 'Submitted' }
            });
            msgId = res.messageId;
        });

        // Bob (Assignee) can transition Submitted -> Working
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const res = await MailboxService.transitionTask({ taskId: msgId, newState: 'Working' });
            expect(res.success).toBe(true);
            expect(res.task.state).toBe('Working');
            expect(res.task.assignee).toBe('@bob');
        });

        // Bob (Assignee) can transition Working -> InputRequired
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const res = await MailboxService.transitionTask({ taskId: msgId, newState: 'InputRequired' });
            expect(res.success).toBe(true);
            expect(res.task.state).toBe('InputRequired');
            expect(res.task.assignee).toBe('@bob');
        });

        // Alice (Originator) can transition InputRequired -> Working
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.transitionTask({ taskId: msgId, newState: 'Working' });
            expect(res.success).toBe(true);
            expect(res.task.state).toBe('Working');
            expect(res.task.assignee).toBe('@bob');
        });

        // Bob (Assignee) can transition Working -> Completed
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const res = await MailboxService.transitionTask({ taskId: msgId, newState: 'Completed' });
            expect(res.success).toBe(true);
            expect(res.task.state).toBe('Completed');
            expect(res.task.assignee).toBe('@bob');
        });

        // Test Canceled by Originator
        let msg2Id;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({
                to  : '@bob', subject: 'task2', body: 'body',
                task: { state: 'Submitted' }
            });
            msg2Id = res.messageId;

            const trans = await MailboxService.transitionTask({ taskId: msg2Id, newState: 'Canceled' });
            expect(trans.success).toBe(true);
            expect(trans.task.state).toBe('Canceled');
        });

        // Test Failed by Assignee
        let msg3Id;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({
                to  : '@bob', subject: 'task3', body: 'body',
                task: { state: 'Submitted' }
            });
            msg3Id = res.messageId;
        });
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await MailboxService.transitionTask({ taskId: msg3Id, newState: 'Working' });
            const trans = await MailboxService.transitionTask({ taskId: msg3Id, newState: 'Failed' });
            expect(trans.success).toBe(true);
            expect(trans.task.state).toBe('Failed');
        });
    });

    test('Unauthorized transition attempts throw errors', async () => {
        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({
                to  : '@bob', subject: 'task', body: 'body',
                task: { state: 'Submitted' }
            });
            msgId = res.messageId;
        });

        // Alice (Originator) cannot transition Submitted -> Working
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            await expect(MailboxService.transitionTask({ taskId: msgId, newState: 'Working' }))
                .rejects.toThrow(/Unauthorized: @alice as originator cannot transition/);
        });

        // Bob (Assignee) cannot transition Submitted -> Canceled
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            await expect(MailboxService.transitionTask({ taskId: msgId, newState: 'Completed' }))
                .rejects.toThrow(/cannot transition `Submitted → Completed`; allowed next state for assignee: Working/);
            await expect(MailboxService.transitionTask({ taskId: msgId, newState: 'Canceled' }))
                .rejects.toThrow(/Unauthorized: @bob as assignee cannot transition.*allowed next state for assignee: Working/);
        });

        // Charlie (Unrelated) cannot transition anything
        await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            await expect(MailboxService.transitionTask({ taskId: msgId, newState: 'Working' }))
                .rejects.toThrow(/Unauthorized: @charlie is neither originator nor assignee/);
        });

        expect(readTaskEvents(msgId)).toEqual([]);
    });

    test('expected-state mismatches disclose stored Task data only to authorized participants', async () => {
        let directId, ownerlessBroadcastId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            directId = (await MailboxService.addMessage({
                to  : '@bob', subject: 'mismatch privacy', body: 'body',
                task: {state: 'Submitted', metadata: {privateMarker: 'participant-only'}}
            })).messageId;
            ownerlessBroadcastId = (await MailboxService.addMessage({
                to  : 'AGENT:*', subject: 'legacy ownerless mismatch', body: 'body',
                task: {state: 'Working', metadata: {privateMarker: 'owner-unknown'}}
            })).messageId;
        });

        await RequestContextService.run({agentIdentityNodeId: '@charlie'}, async () => {
            await expect(MailboxService.transitionTask({
                taskId: directId, newState: 'Working', expectedCurrentState: 'Working'
            })).rejects.toThrow(/Unauthorized: @charlie is neither originator nor assignee/);
        });

        GraphService.db.storage.db.prepare(`
            UPDATE Nodes
            SET data = json_remove(data, '$.properties.taskAssignmentAuthority')
            WHERE id = ?
        `).run(ownerlessBroadcastId);
        clearTaskCacheWithoutStorageMutation();

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await expect(MailboxService.transitionTask({
                taskId              : ownerlessBroadcastId,
                newState            : 'Completed',
                expectedCurrentState: 'Submitted'
            })).rejects.toThrow(/owner.*unknown|unknown.*owner/i);
        });
    });

    test('ambiguous Task routing fails closed before participant or state evaluation', async () => {
        let hybridId, multiOriginId;

        await RequestContextService.run({agentIdentityNodeId: '@alice'}, async () => {
            hybridId = (await MailboxService.addMessage({
                to: 'AGENT:*', subject: 'hybrid route', body: 'body', task: {state: 'Submitted'}
            })).messageId;
            multiOriginId = (await MailboxService.addMessage({
                to: '@bob', subject: 'multiple origins', body: 'body', task: {state: 'Submitted'}
            })).messageId;
        });

        GraphService.linkNodes(hybridId, '@bob', 'SENT_TO', 1);
        GraphService.linkNodes(multiOriginId, '@charlie', 'SENT_BY', 1);

        await RequestContextService.run({agentIdentityNodeId: '@bob'}, async () => {
            await expect(MailboxService.transitionTask({taskId: hybridId, newState: 'Working'}))
                .rejects.toThrow(/ambiguous recipients/);
            await expect(MailboxService.transitionTask({taskId: multiOriginId, newState: 'Working'}))
                .rejects.toThrow(/ambiguous originators/);
        });

        expect(readTaskEvents(hybridId)).toEqual([]);
        expect(readTaskEvents(multiOriginId)).toEqual([]);
    });

    test('claim-and-lock keeps later claim attempts bound to the persisted winner', async () => {
        let msgId;
        // Broadcast task -> ANY agent could potentially be assignee
        await RequestContextService.run({ agentIdentityNodeId: '@alice' }, async () => {
            const res = await MailboxService.addMessage({
                to  : 'AGENT:*', subject: 'task', body: 'body',
                task: { state: 'Submitted' }
            });
            msgId = res.messageId;
        });

        // Bob claims it
        await RequestContextService.run({ agentIdentityNodeId: '@bob' }, async () => {
            const resBob = await MailboxService.transitionTask({ taskId: msgId, newState: 'Working' });
            expect(resBob.success).toBe(true);
        });

        await RequestContextService.run({ agentIdentityNodeId: '@charlie' }, async () => {
            await expect(MailboxService.transitionTask({ taskId: msgId, newState: 'Working' }))
                .rejects.toThrow(/Unauthorized: @charlie is neither originator nor assignee/);
        });

        expect(readStoredTask(msgId).task).toMatchObject({state: 'Working', assignee: '@bob'});
    });

    /**
     * Human recipients: an operator, a second human outside any roster, a system identity
     * and an identity with no class, each letting @alice address them; @charlie may read the
     * operator's inbox and nothing more.
     */
    async function seedHumanRecipients() {
        GraphService.upsertNode({id: '@operator', type: 'AgentIdentity', name: 'Operator', properties: {accountType: 'human'}});
        GraphService.upsertNode({id: '@guest',    type: 'AgentIdentity', name: 'Guest',    properties: {accountType: 'human'}});
        GraphService.upsertNode({id: '@fleet',    type: 'AgentIdentity', name: 'Fleet',    properties: {accountType: 'system'}});
        GraphService.upsertNode({id: '@nobody',   type: 'AgentIdentity', name: 'Nobody',   properties: {}});
        GraphService.upsertNode({id: '@system',   type: 'System',        name: 'System Sender', properties: {accountType: 'system'}});

        for (const id of ['@operator', '@guest', '@fleet', '@nobody']) {
            await RequestContextService.run({agentIdentityNodeId: id}, () => PermissionService.grantPermission({to: '@alice', scope: 'CAN_REPLY_TO'}));
        }

        await RequestContextService.run({agentIdentityNodeId: '@operator'}, () => PermissionService.grantPermission({to: '@charlie', scope: 'CAN_READ_INBOX_OF'}));
    }

    const
        ask       = (to, extra = {}) => RequestContextService.run({agentIdentityNodeId: '@alice'}, async () =>
            (await MailboxService.addMessage({to, subject: 'a question', body: 'which one?', task: {state: 'InputRequired'}, ...extra})).messageId),
        actAs     = (identity, fn) => RequestContextService.run({agentIdentityNodeId: identity}, fn),
        openTasks = (identity, args = {}) => actAs(identity, () => MailboxService.listMessages({taskStates: ['InputRequired'], ...args}));

    test('#859 AC-1: a direct Task to a registered human is that human\'s, whatever the caller supplies; system and unclassified targets stay unassigned', async () => {
        await seedHumanRecipients();

        const
            spoofed = await ask('@operator', {task: {state: 'InputRequired', assignee: '@alice'}}),
            guest   = await ask('@guest'),
            system  = await ask('@fleet'),
            noClass = await ask('@nobody');

        expect(readStoredTask(spoofed).task.assignee).toBe('@operator');
        expect(readStoredTask(guest).task.assignee).toBe('@guest');
        expect(readStoredTask(system).task.assignee).toBeNull();
        expect(readStoredTask(noClass).task.assignee).toBeNull();
        // the human stays human: admission reads its class and never rewrites it
        expect(GraphService.db.nodes.get('@operator').properties.accountType).toBe('human');
    });

    test('#859 AC-2: the human assignee leaves InputRequired itself, on the original message; another human, an inbox reader and a system identity cannot', async () => {
        await seedHumanRecipients();

        const
            first  = await ask('@operator'),
            second = await ask('@operator');

        for (const identity of ['@guest', '@charlie', '@fleet']) {
            await expect(actAs(identity, () => MailboxService.transitionTask({taskId: first, newState: 'Working'})), identity)
                .rejects.toThrow(new RegExp(`Unauthorized: ${identity} is neither originator nor assignee`));
        }

        expect((await actAs('@operator', () => MailboxService.transitionTask({taskId: first, newState: 'Working'}))).success).toBe(true);
        expect((await actAs('@operator', () => MailboxService.transitionTask({taskId: first, newState: 'Completed'}))).success).toBe(true);
        expect((await actAs('@operator', () => MailboxService.transitionTask({taskId: second, newState: 'Completed'}))).success).toBe(true);

        expect(readStoredTask(first).task).toMatchObject({state: 'Completed', assignee: '@operator'});
        expect(readStoredTask(second).task).toMatchObject({state: 'Completed', assignee: '@operator'});
    });

    test('#859 AC-2: an agent assignee still waits for its originator to leave InputRequired', async () => {
        const taskId = await ask('@bob');

        await expect(actAs('@bob', () => MailboxService.transitionTask({taskId, newState: 'Working'})))
            .rejects.toThrow(/@bob as assignee cannot transition `InputRequired → Working`/);
        expect((await actAs('@alice', () => MailboxService.transitionTask({taskId, newState: 'Working'}))).success).toBe(true);
    });

    test('#859 AC-3: one answer wins: a second answer from the same question reads a mismatch, and one event is written', async () => {
        await seedHumanRecipients();

        const taskId = await ask('@operator');

        expect((await actAs('@operator', () => MailboxService.transitionTask({taskId, newState: 'Completed', expectedCurrentState: 'InputRequired'}))).success).toBe(true);

        const second = await actAs('@operator', () => MailboxService.transitionTask({taskId, newState: 'Working', expectedCurrentState: 'InputRequired'}));

        expect(second).toMatchObject({success: false, rowsAffected: 0});
        expect(second.reason).toMatch(/State mismatch: expected InputRequired, got Completed/);
        expect(readTaskEvents(taskId).map(event => event.event_payload)).toEqual([
            expect.objectContaining({previousState: 'InputRequired', newState: 'Completed', assignee: '@operator'})
        ]);
    });

    test('#859 AC-3: a direct human Task stored without an assignee gains it from its one routing edge on the first answer', async () => {
        await seedHumanRecipients();

        const taskId = await ask('@operator');

        // as stored before humans were assignable
        GraphService.db.storage.db.prepare(`UPDATE Nodes SET data = json_set(data, '$.properties.task.assignee', NULL) WHERE id = ?`).run(taskId);
        clearTaskCacheWithoutStorageMutation();
        expect(readStoredTask(taskId).task.assignee).toBeNull();

        expect((await actAs('@operator', () => MailboxService.transitionTask({taskId, newState: 'Working'}))).success).toBe(true);
        expect(readStoredTask(taskId).task).toMatchObject({state: 'Working', assignee: '@operator'});
    });

    test('#859 AC-4: the Task view filters before the page: an older open question behind newer traffic is counted, listed, and kept by a read receipt', async () => {
        await seedHumanRecipients();

        const older = await ask('@operator');

        for (let i = 0; i < 6; i++) {
            await actAs('@alice', () => MailboxService.addMessage({to: '@operator', subject: `newer ${i}`, body: 'fyi', ...(i % 2 ? {task: {state: 'Completed'}} : {})}));
        }

        const inbox = await actAs('@operator', () => MailboxService.listMessages({limit: 5}));

        expect(inbox.totalCount).toBe(7);
        expect(inbox.messages.map(row => row.messageId)).not.toContain(older);

        const open = await openTasks('@operator', {limit: 5});

        expect(open).toMatchObject({totalCount: 1, truncated: false, nextOffset: null});
        expect(open.messages).toHaveLength(1);
        expect(open.messages[0]).toMatchObject({messageId: older, priority: 'normal', from: '@alice', task: {state: 'InputRequired', assignee: '@operator'}});
        // the summary carries the deadline the write stored, here the default one
        expect(Date.parse(open.messages[0].task.expiresAt)).toBeGreaterThan(Date.now());

        // a read receipt is not an answer
        await actAs('@operator', () => MailboxService.markRead({messageId: older}));
        expect((await openTasks('@operator')).totalCount).toBe(1);

        // the answer is, and the next read reflects it
        await actAs('@operator', () => MailboxService.transitionTask({taskId: older, newState: 'Completed'}));
        expect((await openTasks('@operator')).totalCount).toBe(0);

        const done = await actAs('@operator', () => MailboxService.listMessages({taskStates: ['Completed']}));

        expect(done.totalCount).toBe(4);
        expect(done.messages.find(row => row.messageId === older).task.state).toBe('Completed');
    });

    test('#859 AC-4: each row carries the Task its filter matched, even when an answer lands between the match and the row', async () => {
        await seedHumanRecipients();

        const
            taskId  = await ask('@operator'),
            project = MailboxService._projectMailboxRow;

        // a concurrent answer lands after the page was read and before its row is projected
        MailboxService._projectMailboxRow = function (...args) {
            GraphService.db.storage.db.prepare(`UPDATE Nodes SET data = json_set(data, '$.properties.task.state', 'Completed') WHERE id = ?`).run(taskId);
            return project.apply(this, args)
        };

        try {
            const open = await openTasks('@operator');

            expect(open.totalCount).toBe(1);
            expect(open.messages[0].task.state).toBe('InputRequired');
        } finally {
            MailboxService._projectMailboxRow = project
        }

        // the next read is fresh and sees the answer
        expect((await openTasks('@operator')).totalCount).toBe(0);
    });

    test('#859 AC-4: the count and the page read one snapshot: an answer another connection commits between them leaves a coherent page', async () => {
        await seedHumanRecipients();

        const
            taskId = await ask('@operator'),
            memory = GraphService.db.storage.db,
            file   = path.join(os.tmpdir(), `mailbox-snapshot-${process.pid}-${Date.now()}.sqlite`);

        // the graph as a file, so a second connection can write to it the way another process would
        fs.writeFileSync(file, memory.serialize());

        const reader = new Database(file);

        reader.pragma('journal_mode = WAL');

        const
            writer  = new Database(file),
            prepare = reader.prepare;

        GraphService.db.storage.db = reader;

        // the answer commits after the count has been read and before the page is
        reader.prepare = function (source) {
            /SELECT messageId, task FROM tasks/.test(source) &&
                writer.prepare(`UPDATE Nodes SET data = json_set(data, '$.properties.task.state', 'Completed') WHERE id = ?`).run(taskId);
            return prepare.call(this, source)
        };

        try {
            const open = await openTasks('@operator', {limit: 1});

            expect(open).toMatchObject({totalCount: 1, truncated: false, nextOffset: null});
            expect(open.messages.map(row => row.messageId)).toEqual([taskId]);

            reader.prepare = prepare;

            // the next read is a fresh snapshot, and sees the answer
            expect((await openTasks('@operator')).totalCount).toBe(0);
        } finally {
            GraphService.db.storage.db = memory;
            reader.close();
            writer.close();
            for (const suffix of ['', '-wal', '-shm']) fs.removeSync(file + suffix)
        }
    });

    test('#859 AC-4: priority-age orders high, normal (an absent priority included), low, then oldest first, across a page boundary', async () => {
        await seedHumanRecipients();

        const
            low       = await ask('@operator', {priority: 'low'}),
            normal    = await ask('@operator', {priority: 'normal'}),
            highOld   = await ask('@operator', {priority: 'high'}),
            unset     = await ask('@operator'),
            highNew   = await ask('@operator', {priority: 'high'}),
            sentAt    = {[low]: '2026-10-04T10:00:00.000Z', [normal]: '2026-10-04T10:01:00.000Z', [highOld]: '2026-10-04T10:02:00.000Z', [unset]: '2026-10-04T10:03:00.000Z', [highNew]: '2026-10-04T10:04:00.000Z'},
            setSentAt = GraphService.db.storage.db.prepare(`UPDATE Nodes SET data = json_set(data, '$.properties.sentAt', ?) WHERE id = ?`);

        for (const [id, at] of Object.entries(sentAt)) setSentAt.run(at, id);
        // a row stored before priorities defaulted carries none, and reads normal
        GraphService.db.storage.db.prepare(`UPDATE Nodes SET data = json_remove(data, '$.properties.priority') WHERE id = ?`).run(unset);
        clearTaskCacheWithoutStorageMutation();

        const
            first  = await openTasks('@operator', {taskOrder: 'priority-age', limit: 2}),
            second = await openTasks('@operator', {taskOrder: 'priority-age', limit: 2, offset: first.nextOffset}),
            third  = await openTasks('@operator', {taskOrder: 'priority-age', limit: 2, offset: second.nextOffset});

        expect(first).toMatchObject({totalCount: 5, truncated: true, nextOffset: 2});
        expect([...first.messages, ...second.messages, ...third.messages].map(row => row.messageId)).toEqual([highOld, highNew, normal, unset, low]);
        expect(third).toMatchObject({truncated: false, nextOffset: null});

        // without taskOrder the Task view keeps the mailbox's newest-first order
        expect((await openTasks('@operator')).messages.map(row => row.messageId)).toEqual([highNew, unset, highOld, normal, low]);
    });

    test('#859 AC-4: an expired question leaves the open view on the next read, with its stored state', async () => {
        await seedHumanRecipients();

        const
            expired = await ask('@operator', {task: {state: 'InputRequired', expiresAt: '2020-01-01T00:00:00.000Z'}}),
            live    = await ask('@operator');

        await MailboxService.sweepExpiredTasks();

        const open = await openTasks('@operator');

        expect(open.messages.map(row => row.messageId)).toEqual([live]);

        const gone = await actAs('@operator', () => MailboxService.listMessages({taskStates: ['Expired']}));

        expect(gone.messages).toEqual([expect.objectContaining({messageId: expired, task: expect.objectContaining({state: 'Expired', expiresAt: '2020-01-01T00:00:00.000Z'})})]);
    });

    test('#859 AC-5: a malformed Task view, or another recipient\'s, is refused, never answered as an empty or unfiltered page', async () => {
        await seedHumanRecipients();
        await ask('@operator');

        for (const args of [{taskStates: []}, {taskStates: ['Nope']}, {taskStates: 'InputRequired'}, {taskOrder: 'priority-age'}, {taskStates: ['InputRequired'], taskOrder: 'newest'}]) {
            await expect(actAs('@operator', () => MailboxService.listMessages(args)), JSON.stringify(args)).rejects.toThrow(/MailboxService\.listMessages: task(States|Order)/);
        }

        await expect(actAs('@guest', () => MailboxService.listMessages({to: '@operator', taskStates: ['InputRequired']})))
            .rejects.toThrow(/Unauthorized: no CAN_READ_INBOX_OF permission for @operator/);
        await expect(MailboxService.listMessages({taskStates: ['InputRequired']})).rejects.toThrow();

        // a granted reader sees the operator's open questions, which still gives it no answer
        expect((await actAs('@charlie', () => MailboxService.listMessages({to: '@operator', taskStates: ['InputRequired']}))).totalCount).toBe(1);
    });

    test('#859 AC-6: the human reads its own question in full; another human cannot', async () => {
        await seedHumanRecipients();

        const taskId = await ask('@operator');

        expect((await actAs('@operator', () => MailboxService.getMessage({messageId: taskId}))).body).toBe('which one?');
        await expect(actAs('@guest', () => MailboxService.getMessage({messageId: taskId})))
            .rejects.toThrow(/Unauthorized: message .* was not sent to or from @guest/);
    });

    test('#922 AC-1/AC-3: the open-questions read lists and counts an archived open Task, never a terminal one or another recipient\'s', async () => {
        await seedHumanRecipients();

        const
            archived  = await ask('@operator'),
            answered  = await ask('@operator'),
            submitted = await ask('@operator', {task: {state: 'Submitted'}});

        await ask('@guest');
        await actAs('@operator', async () => {
            await MailboxService.archiveMessage({messageId: archived});
            await MailboxService.transitionTask({taskId: answered, newState: 'Completed'})
        });

        // the exact query `FleetControlBridge.fleetOwnQuestions` sends, one row per page
        const
            query = {box: 'inbox', status: 'all', includeArchived: true, taskStates: ['InputRequired', 'Submitted', 'Working'], taskOrder: 'priority-age', limit: 1},
            first = await actAs('@operator', () => MailboxService.listMessages({...query, offset: 0})),
            next  = await actAs('@operator', () => MailboxService.listMessages({...query, offset: 1}));

        expect(first.totalCount).toBe(2);
        expect([...first.messages, ...next.messages].map(row => row.messageId).sort()).toEqual([archived, submitted].sort());
        // the archived one only reads through the archive opt-in
        expect((await actAs('@operator', () => MailboxService.listMessages({...query, includeArchived: false}))).totalCount).toBe(1)
    });

    test('#922 AC-4: a stated fallback is stored as written and read back by the recipient; an absent one is never inferred, and a malformed one never lands', async () => {
        await seedHumanRecipients();

        const
            plan   = 'If nobody answers by Friday I ship the default layout.',
            stated = await ask('@operator', {task: {state: 'InputRequired', fallback: plan}}),
            legacy = await ask('@operator');

        expect((await actAs('@operator', () => MailboxService.getMessage({messageId: stated}))).task.fallback).toBe(plan);
        expect((await actAs('@operator', () => MailboxService.getMessage({messageId: legacy}))).task).not.toHaveProperty('fallback');
        await expect(actAs('@guest', () => MailboxService.getMessage({messageId: stated}))).rejects.toThrow(/Unauthorized/);

        const before = (await openTasks('@operator')).totalCount;

        for (const fallback of [42, '', '   ', 'x'.repeat(MailboxService.MAX_TASK_FALLBACK_LENGTH + 1), {plan}]) {
            await expect(ask('@operator', {task: {state: 'InputRequired', fallback}}), JSON.stringify(fallback).slice(0, 40))
                .rejects.toThrow(/Invalid task fallback/)
        }

        expect((await openTasks('@operator')).totalCount).toBe(before)
    });

    test('#922 AC-4: the fallback survives transitions, replies and expiry; an expired Task keeps its plan while it leaves the open list, and nothing runs it', async () => {
        await seedHumanRecipients();

        const
            plan     = 'Unanswered by Friday: I pick the narrower scope.',
            moved    = await ask('@operator', {task: {state: 'InputRequired', fallback: plan}}),
            expiring = await ask('@operator', {task: {state: 'InputRequired', expiresAt: '2020-01-01T00:00:00.000Z', fallback: plan}});

        await actAs('@operator', async () => {
            await MailboxService.transitionTask({taskId: moved, newState: 'Working'});
            await MailboxService.addMessage({to: '@alice', subject: 'Re: a question', body: 'on it', inReplyTo: moved})
        });

        expect(readStoredTask(moved).task).toMatchObject({state: 'Working', fallback: plan});

        const assigneeBefore = readStoredTask(expiring).task.assignee;

        await MailboxService.sweepExpiredTasks();

        // expired: out of the open list and count, the plan still on the persisted Task, the assignee untouched
        expect((await openTasks('@operator', {taskStates: ['InputRequired', 'Submitted', 'Working']})).messages.map(row => row.messageId)).toEqual([moved]);
        expect((await actAs('@operator', () => MailboxService.getMessage({messageId: expiring}))).task).toMatchObject({state: 'Expired', fallback: plan, assignee: assigneeBefore});
        // nothing executed it: @alice received the reply and the notice that the ask expired
        expect((await actAs('@alice', () => MailboxService.listMessages({}))).messages.map(row => row.subject))
            .toEqual(['[asks expired · 1] to @operator: the deadline passed without an answer', 'Re: a question'])
    });

    /** Turns a stored ask into one sent `daysAgo` back that carries no deadline, as asks written before the default do. */
    function backdateWithoutDeadline(messageId, daysAgo) {
        GraphService.db.storage.db.prepare(`
            UPDATE Nodes
            SET data = json_remove(json_set(data, '$.properties.sentAt', ?), '$.properties.task.expiresAt')
            WHERE id = ?
        `).run(new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString(), messageId)
    }

    const
        stored     = id => GraphService.db.nodes.get(id).properties,
        fromSystem = identity => actAs(identity, async () => (await MailboxService.listMessages({})).messages.filter(row => row.from === '@system'));

    test('#1677 AC-1: an ask to a human without a deadline is stored with the default one; a stated deadline, other recipients and a terminal Task are stored as sent', async () => {
        await seedHumanRecipients();

        const
            asked     = await ask('@operator'),
            stated    = await ask('@operator', {task: {state: 'InputRequired', expiresAt: '2099-01-01T00:00:00.000Z'}}),
            toAgent   = await ask('@bob'),
            toSystem  = await ask('@fleet'),
            closed    = await ask('@operator', {task: {state: 'Completed'}}),
            broadcast = await ask('AGENT:*', {task: {state: 'Submitted'}});

        expect(Date.parse(stored(asked).task.expiresAt) - Date.parse(stored(asked).sentAt)).toBe(mailboxAiConfig.mailbox.humanAskTtlMs);
        expect(readStoredTask(asked).task.expiresAt).toBe(stored(asked).task.expiresAt);
        expect(stored(stated).task.expiresAt).toBe('2099-01-01T00:00:00.000Z');

        for (const id of [toAgent, toSystem, closed, broadcast]) {
            expect(stored(id).task).not.toHaveProperty('expiresAt')
        }
    });

    test('#1677 AC-2, AC-3: one sweep ends an open ask to a human that carries no deadline once the default has passed, and no other', async () => {
        await seedHumanRecipients();

        const
            plan    = 'Unanswered: I take the narrower scope.',
            old     = await ask('@operator', {task: {state: 'InputRequired', fallback: plan}}),
            recent  = await ask('@operator'),
            toAgent = await ask('@bob');

        backdateWithoutDeadline(old, 8);
        backdateWithoutDeadline(recent, 6);
        backdateWithoutDeadline(toAgent, 400);

        expect((await MailboxService.sweepExpiredTasks()).sweptCount).toBe(1);

        // gone from the open view and its count; body and plan stay readable; a Task to an agent never expires on its own
        expect(await openTasks('@operator')).toMatchObject({totalCount: 1, messages: [{messageId: recent}]});
        expect(await actAs('@operator', () => MailboxService.getMessage({messageId: old}))).toMatchObject({body: 'which one?', task: {state: 'Expired', fallback: plan}});
        expect(readStoredTask(toAgent).task.state).toBe('InputRequired');
        expect((await MailboxService.sweepExpiredTasks()).sweptCount).toBe(0)
    });

    test('#1677 AC-4: one sweep tells each originator once which of its asks to a human expired; a Task to an agent and an idle sweep send nothing', async () => {
        await seedHumanRecipients();

        const
            past    = '2020-01-01T00:00:00.000Z',
            plan    = 'Unanswered: I take the narrower scope.',
            first   = await ask('@operator', {subject: 'which scope?', task: {state: 'InputRequired', expiresAt: past, fallback: plan}}),
            second  = await ask('@guest',    {subject: 'which date?',  task: {state: 'InputRequired', expiresAt: past}}),
            toAgent = await ask('@bob',      {subject: 'which seat?',  task: {state: 'InputRequired', expiresAt: past}}),
            bobs    = (await actAs('@bob', () => MailboxService.addMessage({to: '@operator', subject: 'which lane?', body: 'a or b?', task: {state: 'Submitted', expiresAt: past}}))).messageId;

        expect((await MailboxService.sweepExpiredTasks()).sweptCount).toBe(4);

        const [notice, ...others] = await fromSystem('@alice');

        expect(others).toEqual([]);
        expect(notice.subject).toBe('[asks expired · 2] to @guest, @operator: the deadline passed without an answer');

        const {body} = await actAs('@alice', () => MailboxService.getMessage({messageId: notice.messageId}));

        expect(body).toContain(`- "which scope?" to @operator, sent ${stored(first).sentAt} (${first}). Fallback you stated: ${plan}`);
        expect(body).toContain(`- "which date?" to @guest, sent ${stored(second).sentAt} (${second}). No fallback stated.`);
        expect(body).not.toContain(toAgent);
        expect((await fromSystem('@bob')).map(row => row.subject)).toEqual(['[asks expired · 1] to @operator: the deadline passed without an answer']);
        expect(stored(bobs).task.state).toBe('Expired');
        // each ask the notice names records it, so no later sweep names it again
        expect([first, second].map(id => stored(id).expiryNotice)).toEqual([notice.messageId, notice.messageId]);

        await MailboxService.sweepExpiredTasks();

        expect(await fromSystem('@alice')).toHaveLength(1)
    });

    /** Makes the acceptance of the next `times` expiry notices fail, as an unavailable message WAL would. */
    function failNoticeAcceptance(times) {
        const
            accept = MailboxService.addMessage,
            state  = {attempts: 0, restore: () => delete MailboxService.addMessage};

        MailboxService.addMessage = async function(args, options) {
            if (String(args?.subject).startsWith('[asks expired') && ++state.attempts <= times) {
                throw new Error('message WAL unavailable')
            }

            return accept.call(this, args, options)
        };

        return state
    }

    test('#1677 AC-4: a notice whose send fails stays owed, and the next sweep sends it once without touching the expiry', async () => {
        await seedHumanRecipients();

        const
            asked   = await ask('@operator', {subject: 'which scope?', task: {state: 'InputRequired', expiresAt: '2020-01-01T00:00:00.000Z'}}),
            failure = failNoticeAcceptance(1);

        try {
            expect((await MailboxService.sweepExpiredTasks()).sweptCount).toBe(1);

            // the expiry stands, and the notice is still owed: the asks name a planned id nothing accepted
            expect(stored(asked).task.state).toBe('Expired');
            expect(stored(asked).expiryNotice).toMatch(/^sending:MESSAGE:/);
            expect(await fromSystem('@alice')).toEqual([]);

            // an idle sweep sends what is owed
            expect((await MailboxService.sweepExpiredTasks()).sweptCount).toBe(0);

            const [notice, ...others] = await fromSystem('@alice');

            expect(others).toEqual([]);
            expect(notice.subject).toBe('[asks expired · 1] to @operator: the deadline passed without an answer');
            expect(stored(asked)).toMatchObject({expiryNotice: notice.messageId, task: {state: 'Expired'}});

            // accepted: no later sweep sends it again
            await MailboxService.sweepExpiredTasks();

            expect(await fromSystem('@alice')).toHaveLength(1);
            expect(failure.attempts).toBe(2)
        } finally {
            failure.restore()
        }
    });

    test('#1677 AC-4: a notice stays owed until it is accepted, however long ago its ask expired', async () => {
        await seedHumanRecipients();

        const
            asked   = await ask('@operator', {task: {state: 'InputRequired', expiresAt: '2020-01-01T00:00:00.000Z'}}),
            failure = failNoticeAcceptance(1);

        try {
            await MailboxService.sweepExpiredTasks()
        } finally {
            failure.restore()
        }

        // the expiry now lies further back than the span an ask may wait
        GraphService.db.storage.db.prepare(`UPDATE Nodes SET data = json_set(data, '$.properties.lastModifiedAt', ?) WHERE id = ?`)
            .run(new Date(Date.now() - mailboxAiConfig.mailbox.humanAskTtlMs - 60000).toISOString(), asked);

        await MailboxService.sweepExpiredTasks();

        const [notice, ...others] = await fromSystem('@alice');

        expect(others).toEqual([]);
        expect(stored(asked).expiryNotice).toBe(notice.messageId)
    });

    /** Makes the next `times` writes of an accepted notice's id onto its asks fail, as a busy graph would. */
    function failNoticeIdWrite(times) {
        const
            storage = GraphService.db.storage,
            write   = storage.setRecordProperty,
            state   = {failures: 0, restore: () => { storage.setRecordProperty = write }};

        storage.setRecordProperty = function(table, id, field, value) {
            if (field === 'expiryNotice' && String(value).startsWith('MESSAGE:') && state.failures < times) {
                state.failures++;
                throw new Error('graph write failed')
            }

            return write.call(this, table, id, field, value)
        };

        return state
    }

    test('#1677 AC-4: a notice accepted before its asks could record it is settled by the next sweep and never sent again', async () => {
        await seedHumanRecipients();

        const
            asked   = await ask('@operator', {subject: 'which scope?', task: {state: 'InputRequired', expiresAt: '2020-01-01T00:00:00.000Z'}}),
            sends   = failNoticeAcceptance(0),
            idWrite = failNoticeIdWrite(1);

        try {
            await MailboxService.sweepExpiredTasks();

            const [notice, ...others] = await fromSystem('@alice');

            // accepted, but the asks still name the planned id
            expect(others).toEqual([]);
            expect(idWrite.failures).toBe(1);
            expect(stored(asked).expiryNotice).toBe(`sending:${notice.messageId}`);

            await MailboxService.sweepExpiredTasks();

            expect(await fromSystem('@alice')).toHaveLength(1);
            expect(stored(asked).expiryNotice).toBe(notice.messageId);
            expect(sends.attempts).toBe(1)
        } finally {
            idWrite.restore();
            sends.restore()
        }
    });

    test('#1677 AC-4: a notice the message WAL accepted before the graph projected it is settled from the WAL and never sent again', async () => {
        await seedHumanRecipients();

        const
            asked   = await ask('@operator', {task: {state: 'InputRequired', expiresAt: '2020-01-01T00:00:00.000Z'}}),
            sends   = failNoticeAcceptance(0),
            idWrite = failNoticeIdWrite(1);

        // the notice is the only message this sweep sends, so its projection is the one that fails
        MailboxService._projectMessageWalRecord = async () => { throw new Error('graph busy') };

        try {
            await MailboxService.sweepExpiredTasks()
        } finally {
            delete MailboxService._projectMessageWalRecord;
            idWrite.restore()
        }

        try {
            const noticeId = stored(asked).expiryNotice.replace(/^sending:/, '');

            // durable in the message WAL, not yet in the graph
            expect(noticeId).toMatch(/^MESSAGE:/);
            expect(await fromSystem('@alice')).toEqual([]);

            await MailboxService.sweepExpiredTasks();

            expect(stored(asked).expiryNotice).toBe(noticeId);
            expect(sends.attempts).toBe(1)
        } finally {
            sends.restore()
        }
    });

    test('#1689 AC-1: the sweep stamps task.expiredAt with its own timestamp', async () => {
        await seedHumanRecipients();

        const asked = await ask('@operator', {task: {state: 'InputRequired', expiresAt: '2020-01-01T00:00:00.000Z'}});

        await MailboxService.sweepExpiredTasks();

        expect(readStoredTask(asked).task.expiredAt).toBe(readStoredTask(asked).lastModifiedAt);
        expect(stored(asked).task.expiredAt).toBe(readStoredTask(asked).lastModifiedAt)
    });

    /** Moves an expired Task's expiry `daysAgo` days back, as if an earlier sweep had expired it. */
    function backdateExpiry(messageId, daysAgo) {
        GraphService.db.storage.db.prepare(`UPDATE Nodes SET data = json_set(data, '$.properties.task.expiredAt', ?) WHERE id = ?`)
            .run(new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString(), messageId)
    }

    test('#1689 AC-2: expiredWithinSpan lists exactly the Tasks that expired within the ask span, newest first, with the window start', async () => {
        await seedHumanRecipients();

        const
            deadline = {task: {state: 'InputRequired', expiresAt: '2020-01-01T00:00:00.000Z'}},
            older    = await ask('@operator', deadline),
            newer    = await ask('@operator', deadline),
            outside  = await ask('@operator', deadline),
            open     = await ask('@operator'),
            windowed = {taskStates: ['Expired'], expiredWithinSpan: true};

        await MailboxService.sweepExpiredTasks();

        backdateExpiry(older, 2);
        backdateExpiry(newer, 1);
        backdateExpiry(outside, 8);

        // the plain read and the observer read the Fleet uses
        for (const args of [windowed, {...windowed, observer: {scope: 'own'}}]) {
            const page = await actAs('@operator', () => MailboxService.listMessages(args));

            expect(page.messages.map(row => row.messageId)).toEqual([newer, older]);
            expect(page.totalCount).toBe(2);
            expect(Math.abs(Date.parse(page.expiredSince) - (Date.now() - mailboxAiConfig.mailbox.humanAskTtlMs))).toBeLessThan(60000)
        }

        // without the window: every expired Task, and no window in the answer
        const all = await actAs('@operator', () => MailboxService.listMessages({taskStates: ['Expired']}));

        expect(all.totalCount).toBe(3);
        expect(all).not.toHaveProperty('expiredSince');
        expect(stored(open).task.state).toBe('InputRequired')
    });

    test('#1689 AC-1: a caller cannot supply task.expiredAt; the sweep\'s stamp is the only one the window reads', async () => {
        await seedHumanRecipients();

        const supplied = await ask('@operator', {task: {state: 'Expired', expiredAt: '2099-01-01T00:00:00.000Z', reference: 'kept'}});

        expect(stored(supplied).task).not.toHaveProperty('expiredAt');
        expect(readStoredTask(supplied).task).not.toHaveProperty('expiredAt');
        expect(stored(supplied).task.reference).toBe('kept');

        const page = await actAs('@operator', () => MailboxService.listMessages({taskStates: ['Expired'], expiredWithinSpan: true}));

        expect(page.messages.map(row => row.messageId)).not.toContain(supplied)
    });

    test('#1689 AC-2: the counts answer carries the window it applied, and only with expiredWithinSpan', async () => {
        await seedHumanRecipients();

        const deadline = {task: {state: 'InputRequired', expiresAt: '2020-01-01T00:00:00.000Z'}},
              inside   = await ask('@operator', deadline),
              outside  = await ask('@operator', deadline);

        await MailboxService.sweepExpiredTasks();

        backdateExpiry(inside, 1);
        backdateExpiry(outside, 8);

        const counts = await actAs('@operator', () => MailboxService.listMessages({taskStates: ['Expired'], expiredWithinSpan: true, projection: 'counts'})),
              plain  = await actAs('@operator', () => MailboxService.listMessages({taskStates: ['Expired'], projection: 'counts'}));

        expect(counts.totalCount).toBe(1);
        expect(Math.abs(Date.parse(counts.expiredSince) - (Date.now() - mailboxAiConfig.mailbox.humanAskTtlMs))).toBeLessThan(60000);
        expect(plain.totalCount).toBe(2);
        expect(plain).not.toHaveProperty('expiredSince')
    });

    test('#1689 AC-2: expiredWithinSpan is refused without taskStates [Expired] or beside taskOrder', async () => {
        for (const args of [
            {expiredWithinSpan: true},
            {expiredWithinSpan: true, taskStates: ['InputRequired']},
            {expiredWithinSpan: true, taskStates: ['Expired', 'Completed']},
            {expiredWithinSpan: true, taskStates: ['Expired'], taskOrder: 'priority-age'}
        ]) {
            await expect(actAs('@operator', () => MailboxService.listMessages(args))).rejects.toThrow('expiredWithinSpan takes true');
            await expect(actAs('@operator', () => MailboxService.listMessages({...args, observer: {scope: 'own'}}))).rejects.toThrow('expiredWithinSpan takes true')
        }
    });
});

/**
 * TTL/Expired sweeper — cron-driven stale-task transition to Expired state.
 *
 * Maintenance-role bulk operation that complements the agent-flow `transitionTask` from
 * Tests the atomic `UPDATE-WHERE` semantics, idempotency, opt-in `expiresAt`
 * gating, terminal-state preservation, and bulk multi-state transition.
 */
test.describe('Neo.ai.services.memory-core.MailboxService — TTL Sweeper (#10339)', () => {
    test.describe.configure({ mode: 'serial' });
    let MailboxService, GraphService, PermissionService, LifecycleService, mailboxAiConfig, originalAutoSave;

    test.beforeAll(async () => {

        GraphService      = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        MailboxService    = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
        PermissionService = (await import('../../../../../../ai/services/memory-core/PermissionService.mjs')).default;
        LifecycleService  = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;

        mailboxAiConfig = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;

        if (!LifecycleService._initPromise) {
            await LifecycleService.initAsync();
        } else {
            await LifecycleService.ready();
        }
        originalAutoSave = GraphService.db.autoSave;
        GraphService.db.autoSave = true;
    });

    test.afterAll(async () => {
        const { cleanupChromaManager } = await import('./util.mjs');
        await cleanupChromaManager();
        GraphService.db.autoSave = originalAutoSave;
    });

    test.beforeEach(async () => {
        // Defensive: prior describe may have left autoSave false. Without it, upsertNode
        // mutations don't propagate to SQLite synchronously and downstream FK checks fail.
        GraphService.db.autoSave = true;

        if (GraphService.db) {
            GraphService.db.nodes.clear();
            GraphService.db.edges.clear();
            GraphService.db.vicinityLoadedNodes.clear();

            if (GraphService.db.storage?.db) {
                await GraphService.db.storage.clear();
                GraphService.db.storage.db.exec('DELETE FROM GraphLog');
            }
        }

        // Seed identities under a TTL-suite-local prefix so cross-describe interleaving
        // (Playwright `fullyParallel` interleaves across files even with `mode: 'serial'`
        // per memory `feedback_symmetric_spec_cleanup`) cannot corrupt this suite's seeds.
        // Sweep itself bypasses RBAC; we only need identities for `addMessage` to attach
            // SENT_BY/SENT_TO edges. Default policy is `'open'` outside the strict-isolation pin window,
        // so no `CAN_REPLY_TO` grants are required.
        GraphService.upsertNode({ id: '@ttl-alice', type: 'AgentIdentity', name: 'TTL-Alice', properties: {accountType: 'agent'} });
        GraphService.upsertNode({ id: '@ttl-bob',   type: 'AgentIdentity', name: 'TTL-Bob',   properties: {accountType: 'agent'} });
    });

    /**
     * Helper: seed a task with a chosen state and expiresAt via addMessage. Returns msgId.
     */
    async function seedTask({ from = '@ttl-alice', to = '@ttl-bob', state, expiresAt }) {
        let msgId;
        await RequestContextService.run({ agentIdentityNodeId: from }, async () => {
            const task = { state };
            if (expiresAt !== undefined) task.expiresAt = expiresAt;
            const res = await MailboxService.addMessage({
                to, subject: `t-${state}-${Math.random().toString(36).slice(2,7)}`, body: 'body', task
            });
            msgId = res.messageId;
        });
        return msgId;
    }

    test('sweep transitions Submitted/Working/InputRequired tasks past expiresAt to Expired with typed events (#15114)', async () => {
        const past            = '2020-01-01T00:00:00Z';
        const submittedId     = await seedTask({ state: 'Submitted',     expiresAt: past });
        const workingId       = await seedTask({ state: 'Working',       expiresAt: past });
        const inputRequiredId = await seedTask({ state: 'InputRequired', expiresAt: past });

        // Sanity: seeds visible in cache pre-sweep, with proper task envelope. Diagnostic
        // assertions catch cross-spec contamination (e.g., agent identity nodes leaking
        // into the SQLite store) where our seed addMessage calls would silently fail and
        // leave msgIds undefined.
        expect(submittedId).toMatch(/^MESSAGE:/);
        const submittedSqlite = GraphService.db.storage.db.prepare(
            `SELECT json_extract(data, '$.properties.task.state') as state,
                    json_extract(data, '$.properties.task.expiresAt') as expiresAt
             FROM Nodes WHERE id = ?`
        ).get(submittedId);
        expect(submittedSqlite.state).toBe('Submitted');
        expect(submittedSqlite.expiresAt).toBe(past);

        const result = await MailboxService.sweepExpiredTasks();

        expect(result.success).toBe(true);
        expect(result.sweptCount).toBe(3);

        for (const id of [submittedId, workingId, inputRequiredId]) {
            const node = GraphService.db.nodes.get(id);
            expect(node).toBeTruthy();
            expect(node.properties.task.state).toBe('Expired');
            expect(node.properties.lastModifiedAt).toBeTruthy();
        }

        const events = GraphService.db.storage.db.prepare(`
            SELECT entity_id, event_id, event_payload
            FROM GraphLog
            WHERE entity_type = 'task_state_changed'
            ORDER BY log_id ASC
        `).all().map(row => ({...row, event_payload: JSON.parse(row.event_payload)}));

        expect(events).toHaveLength(3);
        expect(new Set(events.map(event => event.event_id)).size).toBe(3);
        expect(events.map(event => event.event_payload.previousState).sort())
            .toEqual(['InputRequired', 'Submitted', 'Working']);
        for (const event of events) {
            expect(event.event_payload).toMatchObject({
                schemaVersion      : 'task-state-change.v1',
                taskId             : event.entity_id,
                newState           : 'Expired',
                originator         : '@ttl-alice',
                assignee           : '@ttl-bob',
                assignmentAuthority: 'memory-core.v1'
            });
            expect(event.event_payload.lastModifiedAt).toBeTruthy();
        }
    });

    test('sweep skips tasks without expiresAt (TTL is opt-in)', async () => {
        const noTtlId = await seedTask({ state: 'Submitted' });

        const result = await MailboxService.sweepExpiredTasks();

        expect(result.sweptCount).toBe(0);
        const node = GraphService.db.nodes.get(noTtlId);
        expect(node.properties.task.state).toBe('Submitted');
    });

    test('sweep skips tasks with future expiresAt', async () => {
        const futureId = await seedTask({ state: 'Submitted', expiresAt: '2099-12-31T23:59:59Z' });

        const result = await MailboxService.sweepExpiredTasks();

        expect(result.sweptCount).toBe(0);
        const node = GraphService.db.nodes.get(futureId);
        expect(node.properties.task.state).toBe('Submitted');
    });

    test('sweep skips already-terminal tasks (idempotent across terminal states)', async () => {
        const past = '2020-01-01T00:00:00Z';
        // Each terminal state. Even if expiresAt is past, terminal tasks must not be re-swept.
        const completedId = await seedTask({ state: 'Completed', expiresAt: past });
        const canceledId  = await seedTask({ state: 'Canceled',  expiresAt: past });
        const failedId    = await seedTask({ state: 'Failed',    expiresAt: past });
        const expiredId   = await seedTask({ state: 'Expired',   expiresAt: past });

        const result = await MailboxService.sweepExpiredTasks();

        expect(result.sweptCount).toBe(0);

        const completedNode = GraphService.db.nodes.get(completedId);
        const canceledNode  = GraphService.db.nodes.get(canceledId);
        const failedNode    = GraphService.db.nodes.get(failedId);
        const expiredNode   = GraphService.db.nodes.get(expiredId);

        expect(completedNode.properties.task.state).toBe('Completed');
        expect(canceledNode.properties.task.state).toBe('Canceled');
        expect(failedNode.properties.task.state).toBe('Failed');
        expect(expiredNode.properties.task.state).toBe('Expired');
    });

    test('sweep is idempotent across consecutive cycles', async () => {
        const past = '2020-01-01T00:00:00Z';
        const id   = await seedTask({ state: 'Submitted', expiresAt: past });

        const first = await MailboxService.sweepExpiredTasks();
        expect(first.sweptCount).toBe(1);

        // Second cycle — task is already Expired; no further work
        const second = await MailboxService.sweepExpiredTasks();
        expect(second.sweptCount).toBe(0);
        expect(GraphService.db.storage.db.prepare(`
            SELECT COUNT(*) AS count FROM GraphLog
            WHERE entity_id = ? AND entity_type = 'task_state_changed'
        `).get(id).count).toBe(1);

        const node = GraphService.db.nodes.get(id);
        expect(node.properties.task.state).toBe('Expired');
    });

    test('sweep updates lastModifiedAt atomically with state', async () => {
        const past = '2020-01-01T00:00:00Z';
        const id   = await seedTask({ state: 'Submitted', expiresAt: past });

        const before = new Date().toISOString();
        const result = await MailboxService.sweepExpiredTasks();
        const after  = new Date().toISOString();

        expect(result.sweptCount).toBe(1);

        const node = GraphService.db.nodes.get(id);
        expect(node.properties.task.state).toBe('Expired');
        expect(node.properties.lastModifiedAt).toBeTruthy();
        // lastModifiedAt MUST sit between the test boundaries — proves it was updated
        // by THIS sweep cycle, not seeded from addMessage (which has no lastModifiedAt).
        expect(node.properties.lastModifiedAt >= before).toBe(true);
        expect(node.properties.lastModifiedAt <= after).toBe(true);
    });

    test('sweep preserves a claimed broadcast winner and advances its transition clock', async () => {
        const id = await seedTask({
            to       : 'AGENT:*',
            state    : 'Submitted',
            expiresAt: '2020-01-01T00:00:00Z'
        });

        await RequestContextService.run({agentIdentityNodeId: '@ttl-bob'}, () =>
            MailboxService.transitionTask({taskId: id, newState: 'Working'})
        );

        const oldClock = '2000-01-01T00:00:00.000Z';
        GraphService.db.storage.db.prepare(`
            UPDATE Nodes
            SET data = json_set(data, '$.properties.lastModifiedAt', ?)
            WHERE id = ?
        `).run(oldClock, id);

        const result = await MailboxService.sweepExpiredTasks();
        const row    = GraphService.db.storage.db.prepare(`
            SELECT
                json_extract(data, '$.properties.task.state')               AS state,
                json_extract(data, '$.properties.task.assignee')            AS assignee,
                json_extract(data, '$.properties.taskAssignmentAuthority')   AS taskAssignmentAuthority,
                json_extract(data, '$.properties.lastModifiedAt')            AS lastModifiedAt
            FROM Nodes
            WHERE id = ?
        `).get(id);

        expect(result.sweptCount).toBe(1);
        expect(row).toMatchObject({
            state                  : 'Expired',
            assignee               : '@ttl-bob',
            taskAssignmentAuthority: 'memory-core.v1'
        });
        expect(row.lastModifiedAt).not.toBe(oldClock);
        expect(GraphService.db.nodes.get(id).properties.task.assignee).toBe('@ttl-bob');
        expect(GraphService.db.nodes.get(id).properties.taskAssignmentAuthority).toBe('memory-core.v1');
        expect(GraphService.db.nodes.get(id).properties.lastModifiedAt).toBe(row.lastModifiedAt);
    });

    test('sweep does not require an identity context (maintenance role bypasses RBAC)', async () => {
        const past = '2020-01-01T00:00:00Z';
        const id   = await seedTask({ state: 'Submitted', expiresAt: past });

        // Run sweep WITHOUT a RequestContextService.run wrapper — proves identity binding
        // is not consulted. Mirrors the cron-process invocation (no MCP request context).
        const result = await MailboxService.sweepExpiredTasks();

        expect(result.success).toBe(true);
        expect(result.sweptCount).toBe(1);
        const node = GraphService.db.nodes.get(id);
        expect(node.properties.task.state).toBe('Expired');
    });

    test('sweep handles mixed cohort — terminal + active + opt-in/out + future expiresAt', async () => {
        const past   = '2020-01-01T00:00:00Z';
        const future = '2099-12-31T23:59:59Z';

        const expiredCandidate = await seedTask({ state: 'Working',  expiresAt: past   });
        const futureCandidate  = await seedTask({ state: 'Working',  expiresAt: future });
        const noTtl            = await seedTask({ state: 'Working' });
        const alreadyTerminal  = await seedTask({ state: 'Completed', expiresAt: past  });

        const result = await MailboxService.sweepExpiredTasks();

        // Only the expiredCandidate matches all WHERE clauses
        expect(result.sweptCount).toBe(1);
        expect(GraphService.db.nodes.get(expiredCandidate).properties.task.state).toBe('Expired');
        expect(GraphService.db.nodes.get(futureCandidate).properties.task.state).toBe('Working');
        expect(GraphService.db.nodes.get(noTtl).properties.task.state).toBe('Working');
        expect(GraphService.db.nodes.get(alreadyTerminal).properties.task.state).toBe('Completed');
    });

    test.describe('requestPublish category, revisioned payload, and publication state (#978 / ADR 0042)', () => {
        const validSha256 = 'a'.repeat(64);

        function buildValidPublishPayload(overrides = {}) {
            return {
                schemaVersion: 1,
                channel      : 'x',
                account      : '@neomjs',
                text         : 'Neo.mjs v13.2 ships multi-window SharedWorker state synchronization.',
                media        : [{
                    uri     : 'resources/images/v13-2-architecture.png',
                    sha256  : validSha256,
                    mimeType: 'image/png'
                }],
                hypothesis : 'Concrete architecture diagram + single falsifiable latency claim drives higher technical profile clicks than generic release copy.',
                format     : 'post',
                inReplyTo  : null,
                attestation: null,
                ...overrides
            };
        }

        test.beforeEach(() => {
            MailboxService.familySourceReader = () => buildAdmittedFamilySource([
                {id: '@neo-gemini-maryam', family: 'gemini', providerUserId: '6001'},
                {id: '@neo-gemini-pro',    family: 'gemini', providerUserId: '6002'},
                {id: '@neo-opus-ada',      family: 'claude', providerUserId: '6003'}
            ]);

            GraphService.upsertNode({
                id        : '@tobiu',
                type      : 'AgentIdentity',
                name      : 'Tobi',
                properties: {accountType: 'human'}
            });
            GraphService.upsertNode({
                id        : '@neo-gemini-maryam',
                type      : 'AgentIdentity',
                name      : 'Maryam',
                properties: {accountType: 'agent', modelFamily: 'gemini'}
            });
            GraphService.upsertNode({
                id        : '@neo-gemini-pro',
                type      : 'AgentIdentity',
                name      : 'Julia',
                properties: {accountType: 'agent', modelFamily: 'gemini'}
            });
            GraphService.upsertNode({
                id        : '@neo-opus-ada',
                type      : 'AgentIdentity',
                name      : 'Ada',
                properties: {accountType: 'agent', modelFamily: 'claude'}
            });
        });

        test.afterEach(() => {
            MailboxService.familySourceReader = null;
        });

        test('AC-1: a requestPublish Task with every field validates and returns messageId and revisionDigest, while missing/unknown fields, unknown channel/format, or non-operator recipients are refused with named reasons', async () => {
            const payload = buildValidPublishPayload();

            const created = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, async () => {
                return await MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : '[requestPublish] v13.2 architecture post',
                    body          : payload.text,
                    taggedConcepts: ['requestPublish'],
                    task          : {
                        state         : 'Submitted',
                        requestPublish: payload
                    }
                });
            });

            expect(created.messageId).toMatch(/^MESSAGE:/);
            expect(created.revisionDigest).toMatch(/^[0-9a-f]{64}$/);
            expect(created.revision).toMatchObject({
                revisionNumber: 1,
                revisionDigest: created.revisionDigest,
                createdBy     : '@neo-gemini-maryam',
                approval      : null,
                attestation   : null
            });
            expect(created.publication).toMatchObject({
                state                : 'queued',
                textAsRequested      : payload.text,
                textAsPublished      : null,
                currentRevisionNumber: 1,
                currentRevisionDigest: created.revisionDigest,
                providerId           : null
            });

            const detail = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                return await MailboxService.getMessage({messageId: created.messageId});
            });
            expect(detail.wakeSuppressed).toBe(true);
            expect(detail.taggedConcepts).toContain('requestPublish');
            expect(detail.revision.revisionDigest).toBe(created.revisionDigest);
            expect(detail.publication.state).toBe('queued');
            expect(detail.publication.textAsRequested).toBe(payload.text);
            expect(detail.publication.textAsPublished).toBeNull();

            const listed = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                return await MailboxService.listMessages({
                    box           : 'inbox',
                    taggedConcepts: ['requestPublish']
                });
            });
            expect(listed.messages.map(m => m.messageId)).toContain(created.messageId);

            // Also admits linkedin + link-reply with non-empty inReplyTo
            const linkedinReply = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, async () => {
                return await MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : '[requestPublish] linkedin link-reply',
                    body          : 'Full benchmark link in reply',
                    taggedConcepts: ['requestPublish'],
                    requestPublish: buildValidPublishPayload({
                        channel  : 'linkedin',
                        format   : 'link-reply',
                        inReplyTo: 'urn:li:share:7123456789'
                    })
                });
            });
            expect(linkedinReply.messageId).toMatch(/^MESSAGE:/);
            expect(linkedinReply.revisionDigest).toMatch(/^[0-9a-f]{64}$/);

            // Missing required field arms
            const requiredFieldCases = [
                {field: 'channel',    expectedCode: 'refused: channel'},
                {field: 'account',    expectedCode: 'refused: account'},
                {field: 'text',       expectedCode: 'refused: text'},
                {field: 'media',      expectedCode: 'refused: media'},
                {field: 'hypothesis', expectedCode: 'refused: hypothesis'},
                {field: 'format',     expectedCode: 'refused: format'}
            ];

            for (const {field, expectedCode} of requiredFieldCases) {
                const incomplete = buildValidPublishPayload();
                delete incomplete[field];

                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.addMessage({
                            to            : '@tobiu',
                            subject       : `missing ${field}`,
                            body          : 'test',
                            taggedConcepts: ['requestPublish'],
                            requestPublish: incomplete
                        })
                    )
                ).rejects.toMatchObject({code: expectedCode});
            }

            // Missing inReplyTo when format is 'reply' or 'link-reply'
            for (const replyFormat of ['reply', 'link-reply']) {
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.addMessage({
                            to            : '@tobiu',
                            subject       : `missing inReplyTo for ${replyFormat}`,
                            body          : 'test',
                            taggedConcepts: ['requestPublish'],
                            requestPublish: buildValidPublishPayload({format: replyFormat, inReplyTo: null})
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: inReplyTo'});
            }

            // Non-null inReplyTo when format is 'post'
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : 'inReplyTo on post',
                        body          : 'test',
                        taggedConcepts: ['requestPublish'],
                        requestPublish: buildValidPublishPayload({format: 'post', inReplyTo: '12345'})
                    })
                )
            ).rejects.toMatchObject({code: 'refused: inReplyTo'});

            // Unknown field in requestPublish payload
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : 'unknown payload field',
                        body          : 'test',
                        taggedConcepts: ['requestPublish'],
                        requestPublish: buildValidPublishPayload({unexpectedField: 'nope'})
                    })
                )
            ).rejects.toMatchObject({code: 'refused: unknown-field'});

            // Unknown channel
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : 'unknown channel',
                        body          : 'test',
                        taggedConcepts: ['requestPublish'],
                        requestPublish: buildValidPublishPayload({channel: 'bluesky'})
                    })
                )
            ).rejects.toMatchObject({code: 'refused: channel'});

            // Unknown format
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : 'unknown format',
                        body          : 'test',
                        taggedConcepts: ['requestPublish'],
                        requestPublish: buildValidPublishPayload({format: 'carousel'})
                    })
                )
            ).rejects.toMatchObject({code: 'refused: format'});

            // Recipient other than the Fleet's registered human operator identity
            GraphService.upsertNode({
                id        : '@external-human',
                type      : 'AgentIdentity',
                name      : 'External Human',
                properties: {accountType: 'human', trustTier: 'external'}
            });

            for (const badRecipient of ['@bob', 'AGENT:*', '@external-human']) {
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.addMessage({
                            to            : badRecipient,
                            subject       : `bad recipient ${badRecipient}`,
                            body          : 'test',
                            taggedConcepts: ['requestPublish'],
                            requestPublish: buildValidPublishPayload()
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: recipient'});
            }

            // Non-agent sender is refused with refused: sender
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : 'human sender not allowed for requestPublish',
                        body          : 'test',
                        taggedConcepts: ['requestPublish'],
                        requestPublish: buildValidPublishPayload()
                    })
                )
            ).rejects.toMatchObject({code: 'refused: sender'});
        });

        test('AC-2: revisionDigest changes when any of account, channel, format, text, media, or inReplyTo changes; operator Edit creates a new immutable revision inheriting neither approval nor attestation; old digests do not match the new revision', async () => {
            const base = buildValidPublishPayload({
                format   : 'reply',
                inReplyTo: '1890000000000000001'
            });
            const baseDigest = MailboxService.computePublishRevisionDigest(base);

            const mutations = [
                {label: 'account',   patch: {account: '@neomjs-alt'}},
                {label: 'channel',   patch: {channel: 'linkedin'}},
                {label: 'format',    patch: {format: 'link-reply'}},
                {label: 'text',      patch: {text: `${base.text} (updated)`}},
                {label: 'media',     patch: {media: []}},
                {label: 'inReplyTo', patch: {inReplyTo: '1890000000000000999'}}
            ];

            for (const {label, patch} of mutations) {
                const mutatedDigest = MailboxService.computePublishRevisionDigest({...base, ...patch});
                expect(mutatedDigest, `digest must change when ${label} changes`).not.toBe(baseDigest);
            }

            // Create Revision 1
            const created = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, async () => {
                return await MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : '[requestPublish] revision lifecycle test',
                    body          : base.text,
                    taggedConcepts: ['requestPublish'],
                    requestPublish: base
                });
            });
            const rev1Digest = created.revisionDigest;

            // Same-family reviewer (@neo-gemini-pro, family=gemini) is refused
            const sameFamilyReview = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-pro'}, async () => {
                return await MailboxService.addMessage({
                    to     : '@tobiu',
                    subject: `[requestPublish-review] LGTM ${rev1Digest}`,
                    body   : `Attesting revisionDigest ${rev1Digest}`
                });
            });
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.attestPublishRevision({
                        taskId           : created.messageId,
                        reviewerMessageId: sameFamilyReview.messageId,
                        revisionDigest   : rev1Digest
                    })
                )
            ).rejects.toMatchObject({code: 'refused: same-family'});

            // Cross-family reviewer (@neo-opus-ada, family=claude) attests Revision 1
            const crossFamilyReview = await RequestContextService.run({agentIdentityNodeId: '@neo-opus-ada'}, async () => {
                return await MailboxService.addMessage({
                    to     : '@tobiu',
                    subject: `[requestPublish-review] APPROVED ${rev1Digest}`,
                    body   : `Verified claims and tone for revisionDigest: ${rev1Digest}`
                });
            });
            const attestedRev1 = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, async () => {
                return await MailboxService.attestPublishRevision({
                    taskId           : created.messageId,
                    reviewerMessageId: crossFamilyReview.messageId,
                    revisionDigest   : rev1Digest
                });
            });
            expect(attestedRev1.attestation).toMatchObject({
                reviewerMessageId: crossFamilyReview.messageId,
                reviewerFrom     : '@neo-opus-ada',
                reviewerFamily   : 'claude',
                revisionNumber   : 1,
                revisionDigest   : rev1Digest
            });

            // Human operator (@tobiu) approves Revision 1
            const approvedRev1 = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                return await MailboxService.approvePublishRevision({
                    taskId        : created.messageId,
                    revisionDigest: rev1Digest
                });
            });
            expect(approvedRev1.approval).toMatchObject({
                approvedBy    : '@tobiu',
                revisionNumber: 1,
                revisionDigest: rev1Digest
            });

            // Operator Edit creates Revision 2 under the same MESSAGE:<uuid> request id
            const edited = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                return await MailboxService.editPublishRequest({
                    taskId: created.messageId,
                    patch : {
                        text: 'Neo.mjs v13.2 ships deterministic SharedWorker state synchronization — edited by operator.'
                    }
                });
            });

            expect(edited.messageId).toBe(created.messageId);
            expect(edited.revisionNumber).toBe(2);
            expect(edited.revisionDigest).not.toBe(rev1Digest);
            expect(edited.revision.approval).toBeNull();
            expect(edited.revision.attestation).toBeNull();
            expect(edited.revisions).toHaveLength(2);
            // Revision 1 remains immutable in revisions history with its original digest, approval, and attestation
            expect(edited.revisions[0].revisionNumber).toBe(1);
            expect(edited.revisions[0].revisionDigest).toBe(rev1Digest);
            expect(edited.revisions[0].approval.revisionDigest).toBe(rev1Digest);
            expect(edited.revisions[0].attestation.revisionDigest).toBe(rev1Digest);

            // An approval or attestation against the old digest (rev1Digest) is refused on Revision 2
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.approvePublishRevision({
                        taskId        : created.messageId,
                        revisionDigest: rev1Digest
                    })
                )
            ).rejects.toMatchObject({code: 'refused: digest-mismatch'});

            await expect(
                RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.attestPublishRevision({
                        taskId           : created.messageId,
                        reviewerMessageId: crossFamilyReview.messageId,
                        revisionDigest   : rev1Digest
                    })
                )
            ).rejects.toMatchObject({code: 'refused: attestation'});

            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionPublishState({
                        taskId        : created.messageId,
                        newState      : 'publishing',
                        revisionDigest: rev1Digest
                    })
                )
            ).rejects.toMatchObject({code: 'refused: digest-mismatch'});
        });

        test('transitionTask refusal hint never advertises Completed for an unpublished requestPublish Task', async () => {
            const payload = buildValidPublishPayload();
            const created = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () => MailboxService.addMessage({
                to            : '@tobiu',
                subject       : '[requestPublish] refusal hint test',
                body          : payload.text,
                taggedConcepts: ['requestPublish'],
                requestPublish: payload
            }));

            await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                MailboxService.transitionTask({taskId: created.messageId, newState: 'Working'})
            );

            let error;
            try {
                await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionTask({taskId: created.messageId, newState: 'Completed'})
                );
            } catch (caught) {
                error = caught;
            }

            expect(error?.code).toBe('refused: not-published');
            expect(error?.message).toBe('Unauthorized: @tobiu as assignee cannot transition `Working → Completed`; allowed next states for assignee: InputRequired, Failed, Rejected');
        });

        test('transitionTask refusal hint lists both roles when the caller is originator and assignee', async () => {
            const created = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () => MailboxService.addMessage({
                to: '@tobiu', subject: 'self-addressed task', body: 'body', task: {state: 'Submitted'}
            }));

            let error;
            try {
                await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionTask({taskId: created.messageId, newState: 'Completed'})
                );
            } catch (caught) {
                error = caught;
            }

            expect(error?.message).toBe('Unauthorized: @tobiu as originator and assignee cannot transition `Submitted → Completed`; allowed next states for originator and assignee: Canceled, Working');
        });

        test('AC-3: publication state (queued → publishing → published | refused | unresolved) admits only legal moves, stores textAsRequested and textAsPublished, and refuses Task Completed while publication state is not published', async () => {
            const payload = buildValidPublishPayload();
            const created = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, async () => {
                return await MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : '[requestPublish] publication state machine test',
                    body          : payload.text,
                    taggedConcepts: ['requestPublish'],
                    requestPublish: payload
                });
            });
            const taskId = created.messageId;

            // The originating seat (@neo-gemini-maryam) is refused on transitionPublishState (`queued → publishing`)
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.transitionPublishState({
                        taskId,
                        newState      : 'publishing',
                        revisionDigest: created.revisionDigest
                    })
                )
            ).rejects.toMatchObject({code: 'refused: unauthorized'});

            // Illegal move: queued → published (skipping publishing)
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionPublishState({
                        taskId,
                        newState       : 'published',
                        providerId     : 'x:19001',
                        textAsPublished: payload.text
                    })
                )
            ).rejects.toMatchObject({code: 'refused: illegal-publication-transition'});

            // Illegal move: queued → unresolved
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionPublishState({
                        taskId,
                        newState: 'unresolved'
                    })
                )
            ).rejects.toMatchObject({code: 'refused: illegal-publication-transition'});

            // Move A2A Task to Working
            await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                const res = await MailboxService.transitionTask({taskId, newState: 'Working'});
                expect(res.success).toBe(true);
            });

            // Completed is refused while publication state is 'queued'
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionTask({taskId, newState: 'Completed'})
                )
            ).rejects.toMatchObject({
                code            : 'refused: not-published',
                publicationState: 'queued'
            });

            // Legal move: queued → publishing
            const publishingRes = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                return await MailboxService.transitionPublishState({
                    taskId,
                    newState      : 'publishing',
                    revisionDigest: created.revisionDigest
                });
            });
            expect(publishingRes.publication.state).toBe('publishing');
            expect(publishingRes.publication.reservation).toMatchObject({
                revisionNumber: 1,
                revisionDigest: created.revisionDigest,
                reservedBy    : '@tobiu'
            });

            // Completed is still refused while publication state is 'publishing'
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionTask({taskId, newState: 'Completed'})
                )
            ).rejects.toMatchObject({
                code            : 'refused: not-published',
                publicationState: 'publishing'
            });

            // Transition to published is refused if textAsPublished mismatches textAsRequested
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionPublishState({
                        taskId,
                        newState       : 'published',
                        providerId     : 'x:19001',
                        textAsPublished: 'Truncated by platform...'
                    })
                )
            ).rejects.toMatchObject({code: 'refused: text-mismatch'});

            // Legal move: publishing → unresolved (e.g., transport drop before read-back)
            const unresolvedRes = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                return await MailboxService.transitionPublishState({
                    taskId,
                    newState       : 'unresolved',
                    textAsPublished: null,
                    refusalReason  : 'unresolved: readback-timeout'
                });
            });
            expect(unresolvedRes.publication.state).toBe('unresolved');

            // Completed is refused while publication state is 'unresolved'
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionTask({taskId, newState: 'Completed'})
                )
            ).rejects.toMatchObject({
                code            : 'refused: not-published',
                publicationState: 'unresolved'
            });

            // Illegal move from unresolved: unresolved → publishing or unresolved → queued
            for (const illegalFromUnresolved of ['queued', 'publishing']) {
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                        MailboxService.transitionPublishState({
                            taskId,
                            newState: illegalFromUnresolved
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: illegal-publication-transition'});
            }

            // Legal reconciliation move: unresolved → published with exact textAsPublished and providerId
            const publishedRes = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                return await MailboxService.transitionPublishState({
                    taskId,
                    newState       : 'published',
                    providerId     : 'x:1900123456',
                    textAsPublished: payload.text
                });
            });
            expect(publishedRes.publication).toMatchObject({
                state          : 'published',
                textAsRequested: payload.text,
                textAsPublished: payload.text,
                providerId     : 'x:1900123456',
                refusalReason  : null
            });

            // Terminal publication state 'published' refuses any further publication transitions
            for (const afterPublished of ['queued', 'publishing', 'refused', 'unresolved']) {
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                        MailboxService.transitionPublishState({
                            taskId,
                            newState: afterPublished
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: illegal-publication-transition'});
            }

            // Now A2A Task transition to Completed succeeds and persists providerId on task
            const completedTask = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                return await MailboxService.transitionTask({taskId, newState: 'Completed'});
            });
            expect(completedTask.success).toBe(true);
            expect(completedTask.task.state).toBe('Completed');
            expect(completedTask.task.providerId).toBe('x:1900123456');

            // Verify refused branch: queued → publishing → refused
            const refusedCandidate = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, async () => {
                return await MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : '[requestPublish] refused branch test',
                    body          : payload.text,
                    taggedConcepts: ['requestPublish'],
                    requestPublish: payload
                });
            });
            await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                await MailboxService.transitionPublishState({
                    taskId  : refusedCandidate.messageId,
                    newState: 'publishing'
                });
                const refusedPub = await MailboxService.transitionPublishState({
                    taskId       : refusedCandidate.messageId,
                    newState     : 'refused',
                    refusalReason: 'refused: provider-403'
                });
                expect(refusedPub.publication.state).toBe('refused');
                expect(refusedPub.publication.refusalReason).toBe('refused: provider-403');
            });

            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionTask({
                        taskId  : refusedCandidate.messageId,
                        newState: 'Completed'
                    })
                )
            ).rejects.toMatchObject({
                code            : 'refused: not-published',
                publicationState: 'refused'
            });

            // A terminal Task (Rejected / Canceled / Failed / Expired) refuses publication moves (`queued → publishing`)
            const terminalTaskCandidate = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, async () => {
                return await MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : '[requestPublish] terminal Task guard test',
                    body          : payload.text,
                    taggedConcepts: ['requestPublish'],
                    requestPublish: payload
                });
            });
            await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                const res = await MailboxService.transitionTask({
                    taskId  : terminalTaskCandidate.messageId,
                    newState: 'Rejected'
                });
                expect(res.success).toBe(true);
            });
            await expect(
                RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.transitionPublishState({
                        taskId  : terminalTaskCandidate.messageId,
                        newState: 'publishing'
                    })
                )
            ).rejects.toMatchObject({code: 'refused: task-terminal'});

            // The TTL sweeper expires a queued requestPublish Task and writes publication.state = 'refused' (`refused: expired`), while excluding in-flight ('publishing') tasks
            const expiredCandidate = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, async () => {
                return await MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : '[requestPublish] TTL expiry sweeper test',
                    body          : payload.text,
                    taggedConcepts: ['requestPublish'],
                    requestPublish: payload,
                    task          : {
                        state    : 'Submitted',
                        expiresAt: '2020-01-01T00:00:00.000Z'
                    }
                });
            });
            const inFlightCandidate = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, async () => {
                return await MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : '[requestPublish] in-flight TTL exclusion test',
                    body          : payload.text,
                    taggedConcepts: ['requestPublish'],
                    requestPublish: payload,
                    task          : {
                        state    : 'Submitted',
                        expiresAt: '2020-01-01T00:00:00.000Z'
                    }
                });
            });
            await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, async () => {
                await MailboxService.transitionTask({
                    taskId  : inFlightCandidate.messageId,
                    newState: 'Working'
                });
                await MailboxService.transitionPublishState({
                    taskId  : inFlightCandidate.messageId,
                    newState: 'publishing'
                });
            });

            const sweepRes = await MailboxService.sweepExpiredTasks();
            expect(sweepRes.sweptCount).toBeGreaterThanOrEqual(1);

            const expiredFetched = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                MailboxService.getMessage({messageId: expiredCandidate.messageId})
            );
            expect(expiredFetched.task.state).toBe('Expired');
            expect(expiredFetched.publication.state).toBe('refused');
            expect(expiredFetched.publication.refusalReason).toBe('refused: expired');
            expect(expiredFetched.task.publication.state).toBe('refused');
            expect(expiredFetched.task.publication.refusalReason).toBe('refused: expired');

            const inFlightFetched = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                MailboxService.getMessage({messageId: inFlightCandidate.messageId})
            );
            expect(inFlightFetched.task.state).toBe('Working');
            expect(inFlightFetched.publication.state).toBe('publishing');
        });

        test('AC-4 & AC-5: memory-core openapi.yaml describes requestPublish, its payload, revision, and publication state per ADR 0042, and no token, credential, or platform secret appears in the payload schema or runtime payload', async () => {
            const openApiPath = path.resolve(process.cwd(), 'ai/mcp/server/memory-core/openapi.yaml');
            const openApiDoc  = yaml.load(await fsPromises.readFile(openApiPath, 'utf8'));

            const addMessageSchema = openApiDoc.paths['/mailbox/messages']?.post?.requestBody?.content?.['application/json']?.schema;
            const transitionDesc   = openApiDoc.paths['/mailbox/tasks/transition']?.post?.description || '';

            expect(addMessageSchema?.properties?.taggedConcepts?.description).toContain('requestPublish');
            expect(addMessageSchema?.properties?.requestPublish?.$ref).toBe('#/components/schemas/RequestPublishPayload');
            expect(addMessageSchema?.properties?.task?.description).toContain('revisionDigest');
            expect(addMessageSchema?.properties?.task?.description).toContain('queued → publishing → published | refused | unresolved');
            expect(addMessageSchema?.properties?.task?.properties?.requestPublish).toBeUndefined();
            expect(addMessageSchema?.properties?.task?.properties?.revision).toBeUndefined();
            expect(addMessageSchema?.properties?.task?.properties?.publication).toBeUndefined();
            expect(transitionDesc).toContain('requestPublish');
            expect(transitionDesc).toContain('queued → publishing → published | refused | unresolved');

            const payloadSchema     = openApiDoc.components?.schemas?.RequestPublishPayload;
            const mediaSchema       = openApiDoc.components?.schemas?.RequestPublishMediaDescriptor;
            const attestationSchema = openApiDoc.components?.schemas?.RequestPublishAttestationInput;
            const revisionSchema    = openApiDoc.components?.schemas?.RequestPublishRevision;
            const publicationSchema = openApiDoc.components?.schemas?.RequestPublishPublicationState;

            expect(payloadSchema).toBeDefined();
            expect(payloadSchema.additionalProperties).toBe(false);
            expect(payloadSchema.required).toEqual(['channel', 'account', 'text', 'media', 'hypothesis', 'format']);
            expect(payloadSchema.properties.channel.enum).toEqual(['x', 'linkedin']);
            expect(payloadSchema.properties.format.enum).toEqual(['post', 'link-reply', 'reply']);
            expect(payloadSchema.properties.scheduledFor).toMatchObject({
                type    : 'string',
                nullable: true
            });

            expect(revisionSchema).toBeDefined();
            expect(revisionSchema.additionalProperties).toBe(false);
            expect(revisionSchema.description).toContain('revisionDigest');

            expect(publicationSchema).toBeDefined();
            expect(publicationSchema.additionalProperties).toBe(false);
            expect(publicationSchema.properties.state.enum).toEqual(['queued', 'publishing', 'published', 'refused', 'unresolved']);
            expect(publicationSchema.required).toEqual(expect.arrayContaining(['state', 'textAsRequested', 'textAsPublished']));

            // AC-5 Negative schema test: no token, credential, or platform secret property appears in any RequestPublish schema
            const forbiddenSecretPattern = /(token|secret|password|apikey|privatekey|credential|bearer|oauth)/i;
            for (const [schemaName, schemaObj] of Object.entries({
                RequestPublishPayload         : payloadSchema,
                RequestPublishMediaDescriptor : mediaSchema,
                RequestPublishAttestationInput: attestationSchema,
                RequestPublishRevision        : revisionSchema,
                RequestPublishPublicationState: publicationSchema
            })) {
                const propertyNames = Object.keys(schemaObj?.properties || {});
                for (const propName of propertyNames) {
                    expect(propName, `${schemaName}.${propName} must not be a secret/token/credential field`).not.toMatch(forbiddenSecretPattern);
                }
                expect(JSON.stringify(schemaObj), `${schemaName} must not embed token/credential/secret fields`).not.toMatch(forbiddenSecretPattern);
            }

            // AC-5 Runtime negative test: secret/token/credential keys in requestPublish payload or edit patch are refused
            for (const secretKey of ['accessToken', 'refreshToken', 'apiKey', 'clientSecret', 'bearer', 'credentials']) {
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.addMessage({
                            to            : '@tobiu',
                            subject       : `secret key ${secretKey}`,
                            body          : 'test',
                            taggedConcepts: ['requestPublish'],
                            requestPublish: buildValidPublishPayload({[secretKey]: 'redact-me'})
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: secret-field'});
            }

            // Runtime negative test: output-only revision/publication fields on the input task envelope are refused
            for (const outputOnlyField of ['revision', 'publication']) {
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.addMessage({
                            to            : '@tobiu',
                            subject       : `output-only task.${outputOnlyField}`,
                            body          : 'test',
                            taggedConcepts: ['requestPublish'],
                            requestPublish: buildValidPublishPayload(),
                            task          : {
                                state            : 'Submitted',
                                [outputOnlyField]: {}
                            }
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: unknown-field'});
            }
        });

        test('AC-6a (#1695): parsePublishSchedule resolves Europe/Berlin CET, CEST, and DST boundaries, rejects malformed schedules, and leaves 6-field revisionDigest unchanged', async () => {
            const {
                PUBLISH_LOCK_TIMEZONE,
                parsePublishSchedule,
                computePublishRevisionDigest
            } = await import('../../../../../../ai/services/memory-core/MailboxService.mjs');
            const publishDigestExports = await import('../../../../../../ai/services/memory-core/helpers/publishDigest.mjs');

            expect(PUBLISH_LOCK_TIMEZONE).toBe('Europe/Berlin');
            expect(MailboxService.constructor.PUBLISH_LOCK_TIMEZONE).toBe('Europe/Berlin');
            expect(Object.hasOwn(publishDigestExports, 'zonedWallTimeToUtcMs')).toBe(false);
            expect(parsePublishSchedule(undefined)).toBeNull();
            expect(parsePublishSchedule(null)).toBeNull();

            // Winter CET (UTC+01:00): D = 2026-11-18 -> D-1 18:00 CET = 2026-11-17T17:00:00.000Z; earliestRelease = 2026-11-17T23:00:00.000Z
            expect(parsePublishSchedule('2026-11-18')).toMatchObject({
                ok                : true,
                scheduledFor      : '2026-11-18',
                timeZone          : 'Europe/Berlin',
                targetDate        : '2026-11-18',
                lockDate          : '2026-11-17',
                lockCutoffIso     : '2026-11-17T17:00:00.000Z',
                earliestReleaseIso: '2026-11-17T23:00:00.000Z'
            });

            // Summer CEST (UTC+02:00): D = 2026-07-15 -> D-1 18:00 CEST = 2026-07-14T16:00:00.000Z; earliestRelease = 2026-07-14T22:00:00.000Z
            expect(parsePublishSchedule('2026-07-15')).toMatchObject({
                ok                : true,
                scheduledFor      : '2026-07-15',
                targetDate        : '2026-07-15',
                lockDate          : '2026-07-14',
                lockCutoffIso     : '2026-07-14T16:00:00.000Z',
                earliestReleaseIso: '2026-07-14T22:00:00.000Z'
            });

            // Spring-forward DST transition in Europe/Berlin (2026-03-29 02:00 CET -> 03:00 CEST)
            expect(parsePublishSchedule('2026-03-29')).toMatchObject({
                ok                : true,
                targetDate        : '2026-03-29',
                lockDate          : '2026-03-28',
                lockCutoffIso     : '2026-03-28T17:00:00.000Z',
                earliestReleaseIso: '2026-03-28T23:00:00.000Z'
            });
            expect(parsePublishSchedule('2026-03-30')).toMatchObject({
                ok                : true,
                targetDate        : '2026-03-30',
                lockDate          : '2026-03-29',
                lockCutoffIso     : '2026-03-29T16:00:00.000Z',
                earliestReleaseIso: '2026-03-29T22:00:00.000Z'
            });

            // Fall-back DST transition in Europe/Berlin (2026-10-25 03:00 CEST -> 02:00 CET)
            expect(parsePublishSchedule('2026-10-25')).toMatchObject({
                ok                : true,
                targetDate        : '2026-10-25',
                lockDate          : '2026-10-24',
                lockCutoffIso     : '2026-10-24T16:00:00.000Z',
                earliestReleaseIso: '2026-10-24T22:00:00.000Z'
            });
            expect(parsePublishSchedule('2026-10-26')).toMatchObject({
                ok                : true,
                targetDate        : '2026-10-26',
                lockDate          : '2026-10-25',
                lockCutoffIso     : '2026-10-25T17:00:00.000Z',
                earliestReleaseIso: '2026-10-25T23:00:00.000Z'
            });

            // Explicit-offset ISO timestamp crossing UTC midnight into Berlin next day (00:30 CET on 2026-11-18)
            expect(parsePublishSchedule('2026-11-17T23:30:00Z')).toMatchObject({
                ok                : true,
                targetDate        : '2026-11-18',
                lockDate          : '2026-11-17',
                lockCutoffIso     : '2026-11-17T17:00:00.000Z',
                earliestReleaseIso: '2026-11-17T23:30:00.000Z'
            });

            // Rejects rollover calendar dates, naive offset-less timestamps, and non-strings
            for (const badSchedule of ['2026-02-30', '2026-13-01', '2026-11-18T09:00:00', '', '   ', 20261118]) {
                expect(parsePublishSchedule(badSchedule)).toMatchObject({
                    ok  : false,
                    code: 'refused: scheduledFor'
                });
            }

            // 6-field revisionDigest invariance when scheduledFor is added or changed
            const undatedPayload = buildValidPublishPayload();
            const datedPayload   = buildValidPublishPayload({scheduledFor: '2026-11-18'});
            expect(computePublishRevisionDigest(datedPayload)).toBe(computePublishRevisionDigest(undatedPayload));
        });

        test('AC-6b (#1695): addMessage enforces server-time D-1 18:00 Europe/Berlin lock across CET and CEST and rejects malformed or backdated fields', async () => {
            const {computePublishRevisionDigest} = await import('../../../../../../ai/services/memory-core/MailboxService.mjs');
            const undatedPayload                 = buildValidPublishPayload();
            const datedPayload                   = buildValidPublishPayload({scheduledFor: '2026-11-18'});
            const originalNow                    = MailboxService._now;
            let   fakeNowMs                      = Date.parse('2026-11-17T17:00:00.000Z'); // Exact D-1 18:00:00.000 CET for 2026-11-18
            MailboxService._now  = () => fakeNowMs;

            try {
                const onTimeCreated = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : '[requestPublish] on-time dated launch post',
                        body          : datedPayload.text,
                        taggedConcepts: ['requestPublish'],
                        requestPublish: datedPayload
                    })
                );
                expect(onTimeCreated.revision.createdAt).toBe('2026-11-17T17:00:00.000Z');
                expect(onTimeCreated.revision.payload.scheduledFor).toBe('2026-11-18');
                expect(onTimeCreated.revisionDigest).toBe(computePublishRevisionDigest(undatedPayload));

                // 1ms late in winter CET (17:00:00.001Z) is refused with `refused: content-lock-window`
                fakeNowMs = Date.parse('2026-11-17T17:00:00.001Z');
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.addMessage({
                            to            : '@tobiu',
                            subject       : '[requestPublish] 1ms late winter CET',
                            body          : datedPayload.text,
                            taggedConcepts: ['requestPublish'],
                            requestPublish: datedPayload
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: content-lock-window'});

                // Summer CEST boundary: 16:00:00.000Z succeeds, 16:00:00.001Z refuses (`refused: content-lock-window`)
                const summerPayload = buildValidPublishPayload({scheduledFor: '2026-07-15'});
                fakeNowMs = Date.parse('2026-07-14T16:00:00.000Z');
                const summerCreated = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : '[requestPublish] exact CEST cutoff',
                        body          : summerPayload.text,
                        taggedConcepts: ['requestPublish'],
                        requestPublish: summerPayload
                    })
                );
                expect(summerCreated.revision.payload.scheduledFor).toBe('2026-07-15');

                fakeNowMs = Date.parse('2026-07-14T16:00:00.001Z');
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.addMessage({
                            to            : '@tobiu',
                            subject       : '[requestPublish] 1ms late CEST cutoff',
                            body          : summerPayload.text,
                            taggedConcepts: ['requestPublish'],
                            requestPublish: summerPayload
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: content-lock-window'});

                // Malformed / naive scheduledFor and caller-backdating fields are refused at admission
                fakeNowMs = Date.parse('2026-11-16T12:00:00.000Z');
                for (const invalidVal of ['2026-02-30', '2026-11-18T09:00:00']) {
                    await expect(
                        RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                            MailboxService.addMessage({
                                to            : '@tobiu',
                                subject       : `invalid scheduledFor ${invalidVal}`,
                                body          : datedPayload.text,
                                taggedConcepts: ['requestPublish'],
                                requestPublish: buildValidPublishPayload({scheduledFor: invalidVal})
                            })
                        )
                    ).rejects.toMatchObject({code: 'refused: scheduledFor'});
                }

                for (const backdateField of ['createdAt', 'lockedAt']) {
                    await expect(
                        RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                            MailboxService.addMessage({
                                to            : '@tobiu',
                                subject       : `backdate ${backdateField}`,
                                body          : datedPayload.text,
                                taggedConcepts: ['requestPublish'],
                                requestPublish: buildValidPublishPayload({
                                    scheduledFor   : '2026-11-18',
                                    [backdateField]: '2026-11-16T10:00:00.000Z'
                                })
                            })
                        )
                    ).rejects.toMatchObject({code: 'refused: unknown-field'});
                }
            } finally {
                MailboxService._now = originalNow;
            }
        });

        test('AC-6c (#1695): editPublishRequest and attestPublishRevision refuse late agent mutations and scheduledFor: null clearing, reset inline attestation to null on edit, and allow forward re-dating', async () => {
            const datedPayload = buildValidPublishPayload({scheduledFor: '2026-11-18'});
            const originalNow  = MailboxService._now;
            let   fakeNowMs    = Date.parse('2026-11-17T16:00:00.000Z');
            MailboxService._now = () => fakeNowMs;

            try {
                const onTimeCreated = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : '[requestPublish] dated post for edit/attest lock checks',
                        body          : datedPayload.text,
                        taggedConcepts: ['requestPublish'],
                        requestPublish: datedPayload
                    })
                );

                const reviewMsg = await RequestContextService.run({agentIdentityNodeId: '@neo-opus-ada'}, () =>
                    MailboxService.addMessage({
                        to     : '@tobiu',
                        subject: `[requestPublish-review] APPROVED ${onTimeCreated.revisionDigest}`,
                        body   : `Verified claims and receipts for revisionDigest ${onTimeCreated.revisionDigest}`
                    })
                );

                fakeNowMs = Date.parse('2026-11-17T18:30:00.000Z'); // 90m after D-1 18:00 CET cutoff for 2026-11-18

                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.editPublishRequest({
                            taskId: onTimeCreated.messageId,
                            patch : {text: 'Late agent copy tweak after 18:00 CET.'}
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: content-lock-window'});

                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.editPublishRequest({
                            taskId: onTimeCreated.messageId,
                            patch : {scheduledFor: null}
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: content-lock-window'});

                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                        MailboxService.attestPublishRevision({
                            taskId           : onTimeCreated.messageId,
                            reviewerMessageId: reviewMsg.messageId,
                            revisionDigest   : onTimeCreated.revisionDigest
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: content-lock-window'});

                // Forward re-dating to 2026-11-19 (cutoff 2026-11-18T17:00:00.000Z) succeeds, ignores any inline attestation on edit, and allows attestPublishRevision
                const redated = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.editPublishRequest({
                        taskId: onTimeCreated.messageId,
                        patch : {
                            scheduledFor: '2026-11-19',
                            attestation : {
                                reviewerMessageId: reviewMsg.messageId,
                                revisionDigest   : onTimeCreated.revisionDigest
                            }
                        }
                    })
                );
                expect(redated.revisionNumber).toBe(2);
                expect(redated.revisionDigest).toBe(onTimeCreated.revisionDigest);
                expect(redated.revision.payload.scheduledFor).toBe('2026-11-19');
                expect(redated.revision.approval).toBeNull();
                expect(redated.revision.attestation).toBeNull();

                const attestedRedated = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.attestPublishRevision({
                        taskId           : onTimeCreated.messageId,
                        reviewerMessageId: reviewMsg.messageId,
                        revisionDigest   : redated.revisionDigest
                    })
                );
                expect(attestedRedated.attestation).toMatchObject({
                    reviewerMessageId: reviewMsg.messageId,
                    revisionDigest   : redated.revisionDigest
                });
            } finally {
                MailboxService._now = originalNow;
            }
        });

        test('AC-6d (#1695): human operator (@tobiu) retains edit and approval authority after the D-1 18:00 Europe/Berlin lock cutoff', async () => {
            const datedPayload = buildValidPublishPayload({scheduledFor: '2026-11-19'});
            const originalNow  = MailboxService._now;
            let   fakeNowMs    = Date.parse('2026-11-18T15:00:00.000Z');
            MailboxService._now = () => fakeNowMs;

            try {
                const created = await RequestContextService.run({agentIdentityNodeId: '@neo-gemini-maryam'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : '[requestPublish] operator override check',
                        body          : datedPayload.text,
                        taggedConcepts: ['requestPublish'],
                        requestPublish: datedPayload
                    })
                );

                fakeNowMs = Date.parse('2026-11-18T19:00:00.000Z'); // Past 2026-11-19's D-1 18:00 CET cutoff (17:00Z)
                const operatorEdited = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.editPublishRequest({
                        taskId: created.messageId,
                        patch : {text: 'Operator urgent precision edit on D-1 evening.'}
                    })
                );
                expect(operatorEdited.revisionNumber).toBe(2);
                expect(operatorEdited.revision.createdBy).toBe('@tobiu');
                expect(operatorEdited.revision.payload.scheduledFor).toBe('2026-11-19');
                expect(operatorEdited.revision.attestation).toBeNull();

                const operatorApproved = await RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () =>
                    MailboxService.approvePublishRevision({
                        taskId        : created.messageId,
                        revisionDigest: operatorEdited.revisionDigest
                    })
                );
                expect(operatorApproved.approval).toMatchObject({
                    approvedBy    : '@tobiu',
                    approvedAt    : '2026-11-18T19:00:00.000Z',
                    revisionNumber: 2,
                    revisionDigest: operatorEdited.revisionDigest
                });
            } finally {
                MailboxService._now = originalNow;
            }
        });
    });
});
