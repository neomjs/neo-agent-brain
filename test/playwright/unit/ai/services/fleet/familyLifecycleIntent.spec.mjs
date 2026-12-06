import {setup} from '../../../../setup.mjs';

const appName = 'FamilyLifecycleIntentTest';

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

import {expect, test}                                        from '@playwright/test';
import Database                                              from 'better-sqlite3';
import {generateKeyPairSync, sign}                           from 'node:crypto';
import fs                                                    from 'node:fs';
import os                                                    from 'node:os';
import path                                                  from 'node:path';
import Neo                                                   from 'neo.mjs/src/Neo.mjs';
import * as core                                             from 'neo.mjs/src/core/_export.mjs';
import {compileFoundingFamilySeed}                           from '../../../../../../ai/graph/identityFoundingSeed.mjs';
import FleetControlBridge                                    from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import {createPlaneFleetClient}                             from '../../../../../../ai/services/fleet/planeFleetClient.mjs';
import {relayRemovalOperationId}                            from '../../../../../../ai/services/fleet/familyLifecycleIntent.mjs';
import McpLaunchAdmissionService                            from '../../../../../../ai/services/fleet/McpLaunchAdmissionService.mjs';
import {familyMembershipKey}                               from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';
import {dispatchFleetS1Request}                             from '../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import FleetLifecycleService                                 from '../../../../../../ai/services/fleet/FleetLifecycleService.mjs';
import FleetManager                                          from '../../../../../../ai/services/fleet/FleetManager.mjs';
import FleetRegistryService                                  from '../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import SeatOperatorRegistryService                           from '../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import {openFamilyPublicationJournal}                        from '../../../../../../ai/services/fleet/familyPublicationJournal.mjs';
import {installIdentityFoundingSource}                       from '../../../../../../ai/services/memory-core/helpers/identityFoundingStorage.mjs';
import {admitIdentityPublication,
        readIdentityPublicationSnapshot}                     from '../../../../../../ai/services/memory-core/helpers/identityPublicationAdmission.mjs';
import {consumeIdentityPublicationBoot}                       from '../../../../../../ai/services/memory-core/helpers/identityPublicationLineage.mjs';
import {stringifyCanonicalJson}                               from '../../../../../../ai/services/shared/canonicalJson.mjs';
import {issuer, reservation, target, writePublicationJournal} from './fixtures/familyPublicationFixture.mjs';

const key    = generateKeyPairSync('ed25519');
const reserve = {
    version    : 1,
    target,
    issuer,
    reservation,
    trust      : null
};
const boot = stringifyCanonicalJson({
    ...reserve,
    trust: [{kid: 'key-a', publicKey: key.publicKey.export({type: 'spki', format: 'der'}).toString('base64url')}]
});

const USER_IDS = {
    alice: 101,
    bob  : 102,
    carol: 103
};

let root, fleetDir, emptyDir, agentsDir, journalDir, db, lineage, mcClock;

/** @summary Compiles a detached founding seed covering standard model families. */
function catalogSeed() {
    const rows = ['gpt', 'claude', 'gemini', 'unknown'].map((family, index) => ({
        identityKey: '@catalog-' + index,
        family,
        subject    : {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: 'catalog-' + index}
    }));

    return compileFoundingFamilySeed({
        identities: rows.map(row => ({
            id        : row.identityKey,
            type      : 'AgentIdentity',
            properties: {accountType: 'agent', modelFamily: row.family}
        })),
        subjects  : rows.map(({identityKey, subject}) => ({identityKey, subject}))
    });
}

/** @summary Signs an identity publication operation with the test plane Ed25519 key. */
function signOperation(operation, issuedAt) {
    const payload = Buffer.from(stringifyCanonicalJson({
        version  : 1,
        purpose  : 'identity-family-publication',
        audience : target.planeId,
        issuer,
        kid      : 'key-a',
        issuedAt,
        expiresAt: issuedAt + 300000,
        operation
    }));

    return payload.toString('base64url') + '.' + sign(
        null,
        Buffer.concat([Buffer.from('neo.identity-family-publication.v1\0'), payload]),
        key.privateKey
    ).toString('base64url');
}

/** @summary Admits an operation against the real SQLite Memory Core admission engine. */
function admitInMemoryCore(operation) {
    mcClock += 10;
    const token = signOperation(operation, mcClock);
    return admitIdentityPublication(db, token, {bootText: boot, target, clock: () => mcClock});
}

/** @summary Reopens the real durable publication journal backed by real MC observations. */
function openJournal() {
    return openFamilyPublicationJournal({
        directory               : journalDir,
        target,
        issuer,
        readPublicationObservation: ({operationId}) => {
            const read = readIdentityPublicationSnapshot(db, {bootText: boot, target, operationId});
            return read.publicationObservation
                ? {state: 'available', publicationObservation: read.publicationObservation}
                : read;
        }
    });
}

/** @summary Reads the live MC snapshot for revision projection. */
function readLiveSnapshot() {
    return readIdentityPublicationSnapshot(db, {bootText: boot, target});
}

/** @summary Provides a deterministic forge account proof bound to the fixture PAT. */
function forgeResponse(url, {headers, redirect}) {
    expect(redirect).toBe('error');
    const login = headers.Authorization.replace(/^Bearer fixture-/, '').replace(/-\d+$/, '');
    const id    = USER_IDS[login];
    expect(id).toBeGreaterThan(0);
    if (url === 'https://gitlab.example/api/v4/user') {
        return Promise.resolve({ok: true, json: async () => ({username: login, id})});
    }
    expect(url).toBe('https://api.github.com/user');
    return Promise.resolve({ok: true, json: async () => ({login, id})});
}

/** @summary Defines a seat via FleetRegistryService with a fixture PAT. */
function defineSeat(id, options = {}) {
    return FleetRegistryService.defineAgent({
        id,
        githubUsername: options.githubUsername ?? id,
        credential    : options.credential ?? `fixture-${options.githubUsername ?? id}`,
        harnessType   : 'codex',
        ...options
    }, {ownerPrincipal: 'owner:github:tobiu'});
}

/** @summary Renames a seat row via FleetRegistryService using its current or previous seat home. */
function renameSeatRow(id, to) {
    const existing = FleetRegistryService.getAgent(id);
    const from     = existing ? existing.seatHome : path.join(agentsDir, id);
    return FleetRegistryService.renameAgent(id, {
        to,
        from,
        seatHome: path.join(agentsDir, to)
    });
}

/** @summary Forces FleetRegistryService to drop its in-memory cache and reload from `fleetDir`. */
function simulateRegistryRestart() {
    FleetRegistryService.dataDir = emptyDir;
    FleetRegistryService.listAgents();
    FleetRegistryService.dataDir = fleetDir;
    FleetRegistryService.listAgents();
}

/** @summary Dispatches one journal operation, admits it in real MC, and reconciles the journal receipt. */
async function dispatchAndAdmit(operationId) {
    const journal    = openJournal();
    const dispatched = journal.recordDispatch(operationId);
    const admitted   = admitInMemoryCore(dispatched.operation);
    expect(['accepted', 'idempotent']).toContain(admitted.state);
    const reconciled = await journal.reconcile(operationId, lineage);
    expect(reconciled.state).toBe('accepted');
    return {admitted, reconciled};
}

/** @summary Captures, dispatches, admits in MC, and reconciles the initial baseline. */
async function establishAndAdmitBaseline({seedEmptyRegistry = false} = {}) {
    if (seedEmptyRegistry) {
        fs.writeFileSync(path.join(fleetDir, 'registry.json'), '{"agents":{}}');
    }
    const prepared = await FleetRegistryService.preparePublicationBaseline({
        journal        : openJournal(),
        expectedLineage: lineage,
        fetchFn        : forgeResponse
    });
    expect(prepared.state).toBe('prepared');
    const {admitted, reconciled} = await dispatchAndAdmit(prepared.operation.operationId);
    return {prepared, admitted, reconciled};
}

test.beforeEach(() => {
    root       = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-lifecycle-intent-')));
    fleetDir   = path.join(root, 'fleet');
    emptyDir   = path.join(root, 'empty-fleet');
    agentsDir  = path.join(root, 'agents');
    journalDir = path.join(root, 'journal');
    fs.mkdirSync(fleetDir, {recursive: true, mode: 0o700});
    fs.mkdirSync(emptyDir, {recursive: true, mode: 0o700});
    fs.mkdirSync(agentsDir, {recursive: true, mode: 0o700});
    writePublicationJournal(journalDir);

    FleetRegistryService.dataDir        = fleetDir;
    FleetRegistryService.agentsRoot     = agentsDir;
    SeatOperatorRegistryService.dataDir = fleetDir;

    mcClock = Date.now() + 1000;
    db = new Database(':memory:');
    db.exec(`PRAGMA foreign_keys = ON;
        CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
        CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT NOT NULL REFERENCES Nodes(id) ON DELETE CASCADE,
            target TEXT NOT NULL REFERENCES Nodes(id) ON DELETE CASCADE, type TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE GraphLog (log_id INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, entity_type TEXT NOT NULL);
        CREATE TRIGGER node_insert AFTER INSERT ON Nodes BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (NEW.id, 'nodes'); END;
        CREATE TRIGGER node_update AFTER UPDATE ON Nodes BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (NEW.id, 'nodes'); END;`);
    expect(consumeIdentityPublicationBoot(db, stringifyCanonicalJson(reserve), target).state).toBe('reserved');
    expect(consumeIdentityPublicationBoot(db, boot, target).state).toBe('bound');
    expect(installIdentityFoundingSource(db, {
        bootText      : boot,
        target,
        seed          : catalogSeed(),
        sourceRevision: 'fixture-reviewed-source',
        clock         : () => mcClock
    }).state).toBe('installed');
    lineage = readIdentityPublicationSnapshot(db, {bootText: boot, target}).publicationObservation.lineage;
});

test.afterEach(() => {
    FleetManager.lifecycleService       = null;
    FleetRegistryService.dataDir        = null;
    FleetRegistryService.agentsRoot     = null;
    SeatOperatorRegistryService.dataDir = null;
    db.close();
    fs.rmSync(root, {force: true, recursive: true});
});

test.describe('AC-1: define/recreate lifecycle intent retention and real MC admission', () => {
    test('retains ONE bind with original operationId and incarnation across restart, transient forge failure, sequential retry, and concurrent calls', async () => {
        await establishAndAdmitBaseline({seedEmptyRegistry: true});

        const defined     = defineSeat('alice');
        const transitions = FleetRegistryService.getPublicationTransitions();
        expect(transitions).toHaveLength(1);
        expect(transitions[0]).toMatchObject({
            kind       : 'bind',
            seatId     : 'alice',
            incarnation: defined.bindingIncarnation
        });

        simulateRegistryRestart();

        const unavailable = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: async () => ({ok: false, status: 503, json: async () => ({})})
        });
        expect(unavailable).toMatchObject({
            state       : 'unavailable',
            code        : 'lifecycle-subject-unavailable',
            seatId      : 'alice',
            transitionId: transitions[0].id
        });
        expect(openJournal().listEntries()).toHaveLength(1);

        const retained = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: forgeResponse
        });
        expect(retained.state).toBe('retained');
        expect(retained.operations).toHaveLength(1);
        const firstBind = retained.operations[0];
        expect(firstBind.operation).toMatchObject({
            kind                      : 'bind',
            operationId               : transitions[0].id,
            expectedMembershipRevision: 0,
            expectedAdmissionRevision : 0,
            binding                   : {
                seatId     : 'alice',
                incarnation: defined.bindingIncarnation,
                subject    : {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '101', providerUsername: 'alice'}
            }
        });

        const sequentialRetry = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: () => {throw new Error('cached proved subject and retained journal entry need no second forge call');}
        });
        expect(sequentialRetry).toEqual(retained);

        // Remove retainedOperationId cache hint by resetting registry cache from a copy or testing concurrent race on fresh transition
        const bob         = defineSeat('bob');
        const bobBindId   = FleetRegistryService.getPublicationTransitions().at(-1).id;
        const [r1, r2]    = await Promise.all([
            FleetRegistryService.retainPublicationLifecycleIntents({journal: openJournal(), fetchFn: forgeResponse}),
            FleetRegistryService.retainPublicationLifecycleIntents({journal: openJournal(), fetchFn: forgeResponse})
        ]);
        expect(r1.state).toBe('retained');
        expect(r2.state).toBe('retained');
        expect(r1.operations.map(op => [op.operation.operationId, op.digest])).toEqual(
            r2.operations.map(op => [op.operation.operationId, op.digest])
        );
        expect(r1.operations.map(op => op.operation.operationId)).toEqual([transitions[0].id, bobBindId]);
        expect(openJournal().listEntries().map(entry => entry.operation.operationId)).toHaveLength(3);

        await dispatchAndAdmit(firstBind.operation.operationId);
        await dispatchAndAdmit(bobBindId);
        const snap = readLiveSnapshot();
        expect(snap.state).toBe('available');
        expect(snap.snapshot.counts.memberships).toBe(2);
        expect(snap.snapshot.subjects.find(s => s.subject.providerUserId === '102').bindings[0].binding.incarnation)
            .toBe(bob.bindingIncarnation);
    });

    test('retains bind(I1) -> retire(I1) -> bind(I2) with distinct incarnations and stable subject after managed removal and recreate, admitting cleanly in MC', async () => {
        await establishAndAdmitBaseline({seedEmptyRegistry: true});

        const first = defineSeat('alice');
        expect(await FleetRegistryService.captureSeatPublicationSubject('alice', {fetchFn: forgeResponse})).toMatchObject({
            state  : 'available',
            subject: {providerUserId: '101', providerUsername: 'alice'}
        });

        const pending = FleetRegistryService.beginAgentRemoval('alice');
        expect(pending).toMatchObject({state: 'pending', seatId: 'alice', incarnation: first.bindingIncarnation});

        const retired = FleetRegistryService.completeAgentRemoval({
            cleanupUnresolved: false,
            completedAt      : Date.now(),
            incarnation      : first.bindingIncarnation,
            outcome          : 'removed',
            removalId        : pending.removalId,
            seatId           : 'alice'
        });
        expect(retired).toMatchObject({state: 'retired', id: 'alice', incarnation: first.bindingIncarnation, success: true});

        const second = defineSeat('alice');
        expect(second.bindingIncarnation).not.toBe(first.bindingIncarnation);

        const retained = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: forgeResponse
        });
        expect(retained.state).toBe('retained');
        expect(retained.operations.map(op => ({
            kind                      : op.operation.kind,
            incarnation               : op.operation.binding.incarnation,
            providerUserId            : op.operation.binding.subject.providerUserId,
            expectedMembershipRevision: op.operation.expectedMembershipRevision
        }))).toEqual([
            {kind: 'bind',   incarnation: first.bindingIncarnation,  providerUserId: '101', expectedMembershipRevision: 0},
            {kind: 'retire', incarnation: first.bindingIncarnation,  providerUserId: '101', expectedMembershipRevision: 1},
            {kind: 'bind',   incarnation: second.bindingIncarnation, providerUserId: '101', expectedMembershipRevision: 2}
        ]);

        for (const entry of retained.operations) {
            await dispatchAndAdmit(entry.operation.operationId);
        }

        const snap        = readLiveSnapshot();
        const aliceSubj   = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(aliceSubj.membershipRevision).toBe(3);
        expect(aliceSubj.bindings.map(b => b.binding.incarnation)).toEqual([first.bindingIncarnation, second.bindingIncarnation]);
        expect(aliceSubj.source.memberships[0].until).not.toBeNull();
        expect(aliceSubj.source.memberships[1].until).toBeNull();
    });

    test('skips baseline-subsumed bind and pre-baseline rename while retaining and admitting post-baseline rekey', async () => {
        defineSeat('a', {githubUsername: 'alice'});
        const preRenamed = renameSeatRow('a', 'b');
        expect(preRenamed.id).toBe('b');

        const {prepared} = await establishAndAdmitBaseline();
        expect(prepared.operation.bindings).toHaveLength(1);
        expect(prepared.operation.bindings[0].seatId).toBe('b');

        const postRenamed = renameSeatRow('b', 'c');
        expect(postRenamed.id).toBe('c');

        const retained = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: () => {throw new Error('baseline-cached subject needs no extra forge probe');}
        });
        expect(retained.state).toBe('retained');
        expect(retained.operations).toHaveLength(1);
        expect(retained.operations[0].operation).toMatchObject({
            kind                      : 'rekey',
            newSeatId                 : 'c',
            expectedMembershipRevision: 1,
            expectedAdmissionRevision : 0,
            binding                   : {seatId: 'b', incarnation: preRenamed.bindingIncarnation}
        });

        await dispatchAndAdmit(retained.operations[0].operation.operationId);
        const snap      = readLiveSnapshot();
        const aliceSubj = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(aliceSubj.bindings).toHaveLength(1);
        expect(aliceSubj.bindings[0].currentSeatId).toBe('c');
    });

    test('legacy seat without persisted bindingIncarnation preserves exact incarnation across read-only baseline, rename, and managed retirement in MC', async () => {
        defineSeat('alice');
        const registryFile = path.join(fleetDir, 'registry.json');
        const raw          = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
        delete raw.agents.alice.bindingIncarnation;
        delete raw.publicationTransitions;
        fs.writeFileSync(registryFile, JSON.stringify(raw, null, 2));
        simulateRegistryRestart();

        const beforeBaseline = fs.readFileSync(registryFile, 'utf8');
        const {prepared}     = await establishAndAdmitBaseline();
        expect(fs.readFileSync(registryFile, 'utf8')).toBe(beforeBaseline);

        const baselineIncarnation = prepared.operation.bindings[0].incarnation;
        expect(baselineIncarnation).toMatch(/^legacy-binding-[a-f0-9]{64}$/);

        const renamed = renameSeatRow('alice', 'alice-v2');
        expect(renamed.bindingIncarnation).toBe(baselineIncarnation);

        const pending = FleetRegistryService.beginAgentRemoval('alice-v2', {
            subject: prepared.operation.bindings[0].subject
        });
        expect(pending.incarnation).toBe(baselineIncarnation);
        const retired = FleetRegistryService.completeAgentRemoval({
            cleanupUnresolved: false,
            completedAt      : Date.now(),
            incarnation      : baselineIncarnation,
            outcome          : 'removed',
            removalId        : pending.removalId,
            seatId           : 'alice-v2'
        });
        expect(retired.state).toBe('retired');

        const retained = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: () => {throw new Error('baseline-cached subject needs no forge call');}
        });
        expect(retained.state).toBe('retained');
        expect(retained.operations.map(op => [op.operation.kind, op.operation.binding.incarnation])).toEqual([
            ['rekey',  baselineIncarnation],
            ['retire', baselineIncarnation]
        ]);
        for (const entry of retained.operations) {
            await dispatchAndAdmit(entry.operation.operationId);
        }

        const snap = readLiveSnapshot();
        const subj = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(subj.membershipRevision).toBe(3);
        expect(subj.bindings[0].currentSeatId).toBe('alice-v2');
        expect(subj.source.memberships[0].until).not.toBeNull();
    });
});

test.describe('AC-2: single same-incarnation rekey, queue serialization, and pending-removal guard', () => {
    test('chained rename and crash-recovery retry emit one same-incarnation rekey per rename without intermediate smaller membership set', async () => {
        await establishAndAdmitBaseline({seedEmptyRegistry: true});
        const created = defineSeat('a', {githubUsername: 'alice'});

        const firstRename = renameSeatRow('a', 'b');
        expect(firstRename.bindingIncarnation).toBe(created.bindingIncarnation);

        // Crash-recovery retry where `renamed.previousId === 'a'` must not emit a duplicate rekey
        const retryRename = renameSeatRow('a', 'b');
        expect(retryRename.id).toBe('b');
        expect(FleetRegistryService.getPublicationTransitions().filter(t => t.kind === 'rekey')).toHaveLength(1);

        const secondRename = renameSeatRow('b', 'c');
        expect(secondRename.bindingIncarnation).toBe(created.bindingIncarnation);

        const retained = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: forgeResponse
        });
        expect(retained.state).toBe('retained');
        expect(retained.operations.map(op => ({
            kind                      : op.operation.kind,
            seatId                    : op.operation.binding.seatId,
            newSeatId                 : op.operation.newSeatId ?? null,
            incarnation               : op.operation.binding.incarnation,
            expectedMembershipRevision: op.operation.expectedMembershipRevision
        }))).toEqual([
            {kind: 'bind',  seatId: 'a', newSeatId: null, incarnation: created.bindingIncarnation, expectedMembershipRevision: 0},
            {kind: 'rekey', seatId: 'a', newSeatId: 'b',  incarnation: created.bindingIncarnation, expectedMembershipRevision: 1},
            {kind: 'rekey', seatId: 'b', newSeatId: 'c',  incarnation: created.bindingIncarnation, expectedMembershipRevision: 2}
        ]);

        await dispatchAndAdmit(retained.operations[0].operation.operationId);
        await dispatchAndAdmit(retained.operations[1].operation.operationId);

        let snap = readLiveSnapshot();
        let subj = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(snap.snapshot.counts.memberships).toBe(1);
        expect(subj.bindings[0].currentSeatId).toBe('b');
        expect(subj.source.memberships[0].until).toBeNull();

        await dispatchAndAdmit(retained.operations[2].operation.operationId);

        snap = readLiveSnapshot();
        subj = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(snap.snapshot.counts.memberships).toBe(1);
        expect(subj.bindings[0].currentSeatId).toBe('c');
        expect(subj.source.memberships[0].until).toBeNull();
    });

    test('serializes rekey behind prepared and dispatched-but-unreconciled manual confirm without double-counting admissionRevision', async () => {
        const alice = defineSeat('alice');
        const {prepared} = await establishAndAdmitBaseline();
        const baselineBinding = prepared.operation.bindings[0];

        const confirmOp = {
            kind                      : 'confirm',
            operationId               : 'op-manual-confirm-1',
            effectiveAt               : Date.now(),
            binding                   : baselineBinding,
            expectedMembershipRevision: 1,
            expectedAdmissionRevision : 0,
            family                    : 'gpt',
            model                     : null,
            newFamily                 : false,
            operatorPrincipal         : 'owner:github:tobiu',
            unattestedReason          : 'No bound model proposal.'
        };
        openJournal().prepare({operation: confirmOp, retryToken: 'confirm-retry-1'});

        renameSeatRow('alice', 'alice-v2');
        const firstRetain = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal     : openJournal(),
            readSnapshot: readLiveSnapshot,
            fetchFn     : forgeResponse
        });
        expect(firstRetain.state).toBe('retained');
        expect(firstRetain.operations).toHaveLength(1);
        const rekey1 = firstRetain.operations[0];
        expect(rekey1.operation).toMatchObject({
            kind                      : 'rekey',
            newSeatId                 : 'alice-v2',
            expectedMembershipRevision: 1,
            expectedAdmissionRevision : 1
        });

        expect(() => openJournal().recordDispatch(rekey1.operation.operationId)).toThrow('operation-out-of-order');

        // Dispatch and admit confirm in MC BEFORE reconciling confirm in the journal
        const dispatchedConfirm = openJournal().recordDispatch(confirmOp.operationId);
        expect(() => openJournal().recordDispatch(rekey1.operation.operationId)).toThrow('operation-out-of-order');
        expect(admitInMemoryCore(dispatchedConfirm.operation).state).toBe('accepted');

        // Rename again while confirm is dispatched in journal AND already admitted in MC snapshot:
        // admissionRevision must NOT double-count (must stay 1, not become 2)
        renameSeatRow('alice-v2', 'alice-v3');
        const secondRetain = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal     : openJournal(),
            readSnapshot: readLiveSnapshot,
            fetchFn     : forgeResponse
        });
        expect(secondRetain.state).toBe('retained');
        expect(secondRetain.operations).toHaveLength(2);
        const rekey2 = secondRetain.operations[1];
        expect(rekey2.operation).toMatchObject({
            kind                      : 'rekey',
            newSeatId                 : 'alice-v3',
            expectedMembershipRevision: 2,
            expectedAdmissionRevision : 1
        });

        expect((await openJournal().reconcile(confirmOp.operationId, lineage)).state).toBe('accepted');
        await dispatchAndAdmit(rekey1.operation.operationId);
        await dispatchAndAdmit(rekey2.operation.operationId);

        const snap = readLiveSnapshot();
        const subj = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(subj.membershipRevision).toBe(3);
        expect(subj.admissionRevision).toBe(1);
        expect(subj.bindings[0].currentSeatId).toBe('alice-v3');
        expect(alice.bindingIncarnation).toBe(subj.bindings[0].binding.incarnation);
    });

    test('renameAgent refuses when a pending removal exists for that seat', () => {
        defineSeat('alice');
        FleetRegistryService.beginAgentRemoval('alice');

        expect(() => renameSeatRow('alice', 'alice-renamed')).toThrow(/pending removal/);
        expect(FleetRegistryService.getAgent('alice')).not.toBeNull();
        expect(FleetRegistryService.getAgent('alice-renamed')).toBeNull();
        expect(FleetRegistryService.getPublicationTransitions().some(t => t.kind === 'rekey')).toBe(false);
    });

    test('interleaved manual confirm retained while forge subject proof is awaiting binds lifecycle op to live queue position and admits both in real MC', async () => {
        defineSeat('alice');
        const {prepared}      = await establishAndAdmitBaseline();
        const baselineBinding = prepared.operation.bindings[0];

        // Define a second seat on the same subject whose bind starts with subject: null, requiring async forge proof
        const twin = defineSeat('alice-twin', {githubUsername: 'alice', credential: 'fixture-alice'});

        let releaseForge;
        let enteredForge;
        const forgeEntered = new Promise(resolve => { enteredForge = resolve; });
        const forgeGate    = new Promise(resolve => { releaseForge = resolve; });

        const deferredForge = async (url, init) => {
            enteredForge();
            await forgeGate;
            return forgeResponse(url, init);
        };

        const retainPromise = FleetRegistryService.retainPublicationLifecycleIntents({
            journal     : openJournal(),
            readSnapshot: readLiveSnapshot,
            fetchFn     : deferredForge
        });

        await forgeEntered;

        // Interleave a manual confirm act for the SAME subject while forge subject proof is still in flight
        const confirmOp = {
            kind                      : 'confirm',
            operationId               : 'op-interleaved-confirm-1',
            effectiveAt               : Date.now(),
            binding                   : baselineBinding,
            expectedMembershipRevision: 1,
            expectedAdmissionRevision : 0,
            family                    : 'gpt',
            model                     : null,
            newFamily                 : false,
            operatorPrincipal         : 'owner:github:tobiu',
            unattestedReason          : 'Interleaved manual confirmation during forge probe.'
        };
        openJournal().prepare({operation: confirmOp, retryToken: 'interleaved-confirm-retry-1'});

        releaseForge();
        const retained = await retainPromise;
        expect(retained.state).toBe('retained');
        expect(retained.operations).toHaveLength(1);
        const twinBind = retained.operations[0];
        expect(twinBind.operation).toMatchObject({
            kind                      : 'bind',
            expectedMembershipRevision: 1,
            expectedAdmissionRevision : 1,
            binding                   : {seatId: 'alice-twin', incarnation: twin.bindingIncarnation}
        });

        // Out-of-order dispatch before interleaved confirm is refused by the journal
        expect(() => openJournal().recordDispatch(twinBind.operation.operationId)).toThrow('operation-out-of-order');

        // Dispatch and admit both in exact queue order against real SQLite MC
        await dispatchAndAdmit(confirmOp.operationId);
        await dispatchAndAdmit(twinBind.operation.operationId);

        let snap = readLiveSnapshot();
        let subj = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(subj.membershipRevision).toBe(2);
        expect(subj.admissionRevision).toBe(1);

        // Second interleaving arm: manual act prepared, admitted in MC, AND reconciled while forge proof awaits with live readSnapshot
        const third = defineSeat('alice-third', {githubUsername: 'alice', credential: 'fixture-alice'});
        let releaseSecondForge;
        let enteredSecondForge;
        const secondEntered = new Promise(resolve => { enteredSecondForge = resolve; });
        const secondGate    = new Promise(resolve => { releaseSecondForge = resolve; });

        const secondRetainPromise = FleetRegistryService.retainPublicationLifecycleIntents({
            journal     : openJournal(),
            readSnapshot: readLiveSnapshot,
            fetchFn     : async (url, init) => {
                enteredSecondForge();
                await secondGate;
                return forgeResponse(url, init);
            }
        });

        await secondEntered;

        const confirmOp2 = {
            kind                      : 'confirm',
            operationId               : 'op-interleaved-confirm-2',
            effectiveAt               : Date.now(),
            binding                   : baselineBinding,
            expectedMembershipRevision: 2,
            expectedAdmissionRevision : 1,
            family                    : 'gpt',
            model                     : null,
            newFamily                 : false,
            operatorPrincipal         : 'owner:github:tobiu',
            unattestedReason          : 'Admitted during second forge probe.'
        };
        openJournal().prepare({operation: confirmOp2, retryToken: 'interleaved-confirm-retry-2'});
        await dispatchAndAdmit(confirmOp2.operationId);

        releaseSecondForge();
        const secondRetained = await secondRetainPromise;
        expect(secondRetained.state).toBe('retained');
        const thirdBind = secondRetained.operations.find(op => op.operation.binding.seatId === 'alice-third');
        expect(thirdBind.operation).toMatchObject({
            kind                      : 'bind',
            expectedMembershipRevision: 2,
            expectedAdmissionRevision : 2,
            binding                   : {seatId: 'alice-third', incarnation: third.bindingIncarnation}
        });

        await dispatchAndAdmit(thirdBind.operation.operationId);
        snap = readLiveSnapshot();
        subj = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(subj.membershipRevision).toBe(3);
        expect(subj.admissionRevision).toBe(2);
    });
});

/** @summary Uses the removal owner with a stub Stop, so the exact registry and completion checks stay real. */
function removalLifecycle(stop) {
    return Object.assign(Object.create(FleetLifecycleService), {
        getRegistry: () => FleetRegistryService,
        adoptLeasedSeats() {},
        processes: new Map(),
        stop
    });
}

test.describe('AC-3: managed removal authority, refusals, grant non-authority, FleetManager.removeAgent, and fail-closed registry', () => {
    test('beginAgentRemoval is idempotent across retries and rejects conflicting removalId without emitting retire', () => {
        expect(FleetRegistryService.beginAgentRemoval('absent')).toBeNull();

        const alice = defineSeat('alice');
        const p1    = FleetRegistryService.beginAgentRemoval('alice');
        const p2    = FleetRegistryService.beginAgentRemoval('alice');
        const p3    = FleetRegistryService.beginAgentRemoval('alice', {removalId: p1.removalId});

        expect(p1).toEqual({
            incarnation: alice.bindingIncarnation,
            removalId  : p1.removalId,
            seatId     : 'alice',
            state      : 'pending',
            subject    : null
        });
        expect(p2).toEqual(p1);
        expect(p3).toEqual(p1);
        expect(() => FleetRegistryService.beginAgentRemoval('alice', {removalId: 'conflicting-removal-id'}))
            .toThrow(/already has pending removal/);
        expect(() => FleetRegistryService.beginAgentRemoval('alice', {removalId: ' invalid'}))
            .toThrow(TypeError);
        expect(FleetRegistryService.getPublicationTransitions().some(t => t.kind === 'retire')).toBe(false);
    });

    test('completeAgentRemoval refuses unproved-subject, mismatched, unresolved, unsupported, malformed, and stale-replayed removals without mutating state', async () => {
        expect(FleetRegistryService.completeAgentRemoval({
            cleanupUnresolved: false,
            completedAt      : 1000,
            incarnation      : 'inc-none',
            outcome          : 'removed',
            removalId        : 'rem-none',
            seatId           : 'nobody'
        })).toEqual({state: 'refused', code: 'removal-not-pending'});

        const alice   = defineSeat('alice');
        const pending = FleetRegistryService.beginAgentRemoval('alice');
        const valid   = {
            cleanupUnresolved: false,
            completedAt      : 1700000000000,
            incarnation      : alice.bindingIncarnation,
            outcome          : 'removed',
            removalId        : pending.removalId,
            seatId           : 'alice'
        };

        // Must refuse erasing custody while subject proof is still missing
        expect(FleetRegistryService.completeAgentRemoval(valid)).toEqual({state: 'refused', code: 'removal-subject-unproved'});
        expect(FleetRegistryService.getAgent('alice')).not.toBeNull();
        expect(FleetRegistryService.resolveCredential('alice')).toBe('fixture-alice');
        expect(FleetRegistryService.getPendingRemovals()).toHaveLength(1);
        expect(FleetRegistryService.getPublicationTransitions().some(t => t.kind === 'retire')).toBe(false);

        expect(await FleetRegistryService.captureSeatPublicationSubject('alice', {fetchFn: forgeResponse})).toMatchObject({
            state  : 'available',
            subject: {providerUserId: '101', providerUsername: 'alice'}
        });

        const refusals = [
            [{...valid, removalId: 'wrong-removal-id'}, 'removal-id-mismatch'],
            [{...valid, seatId: 'wrong-seat'}, 'removal-seat-mismatch'],
            [{...valid, incarnation: 'wrong-incarnation'}, 'removal-incarnation-mismatch'],
            [{...valid, cleanupUnresolved: true}, 'removal-cleanup-unresolved'],
            [{...valid, outcome: 'failed'}, 'removal-outcome-unsupported'],
            [{...valid, outcome: 'pending'}, 'removal-outcome-unsupported'],
            [{...valid, outcome: 'grant-revoked'}, 'removal-outcome-unsupported'],
            [{...valid, completedAt: -1}, 'removal-timestamp-invalid'],
            [{...valid, completedAt: 1.5}, 'removal-timestamp-invalid'],
            [{...valid, completedAt: '1000'}, 'removal-timestamp-invalid'],
            [{...valid, extra: true}, 'removal-result-invalid'],
            [null, 'removal-result-invalid']
        ];

        for (const [payload, expectedCode] of refusals) {
            expect(FleetRegistryService.completeAgentRemoval(payload)).toEqual({state: 'refused', code: expectedCode});
            expect(FleetRegistryService.getAgent('alice')).not.toBeNull();
            expect(FleetRegistryService.getPendingRemovals()).toHaveLength(1);
            expect(FleetRegistryService.getPublicationTransitions().some(t => t.kind === 'retire')).toBe(false);
        }

        const firstComplete = FleetRegistryService.completeAgentRemoval(valid);
        expect(firstComplete).toMatchObject({
            state      : 'retired',
            id         : 'alice',
            incarnation: alice.bindingIncarnation,
            removalId  : pending.removalId,
            success    : true
        });
        expect(FleetRegistryService.getAgent('alice')).toBeNull();
        expect(FleetRegistryService.getPendingRemovals()).toEqual([]);
        expect(FleetRegistryService.getPublicationTransitions().filter(t => t.kind === 'retire')).toHaveLength(1);

        // Exact retry of already-completed removal is idempotent
        expect(FleetRegistryService.completeAgentRemoval(valid)).toEqual(firstComplete);
        expect(FleetRegistryService.getPublicationTransitions().filter(t => t.kind === 'retire')).toHaveLength(1);

        // Recreate seat and replay the old already-completed removalId
        const recreated = defineSeat('alice');
        expect(FleetRegistryService.completeAgentRemoval({
            ...valid,
            incarnation: recreated.bindingIncarnation
        })).toEqual({state: 'refused', code: 'removal-already-completed'});
        expect(FleetRegistryService.getAgent('alice')).not.toBeNull();
        expect(FleetRegistryService.getPublicationTransitions().filter(t => t.kind === 'retire')).toHaveLength(1);
    });

    test('mere grant revocations and legacy removeAgent emit zero retire transitions and preserve pendingRemovals', () => {
        defineSeat('alice');
        const pending = FleetRegistryService.beginAgentRemoval('alice');
        defineSeat('bob');

        FleetRegistryService.replaceCredential('bob', 'fixture-bob-rotated');
        FleetRegistryService.setLaunchOwner('bob', 'external');
        expect(SeatOperatorRegistryService.release({seatId: 'bob'}).ok).toBe(true);
        FleetRegistryService.removeCredential('bob');
        expect(FleetRegistryService.removeAgent('bob')).toEqual({success: true, id: 'bob'});

        expect(FleetRegistryService.getPublicationTransitions().some(t => t.kind === 'retire')).toBe(false);
        expect(FleetRegistryService.getPendingRemovals()).toMatchObject([{
            removalId: pending.removalId,
            seatId   : 'alice'
        }]);
    });

    test('FleetManager.removeAgent halts on unresolved cleanup, preserves pending removalId across retry, emits one retire, and admits in real MC', async () => {
        await establishAndAdmitBaseline({seedEmptyRegistry: true});
        const alice = defineSeat('alice');
        const initialRetain = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: forgeResponse
        });
        expect(initialRetain.state).toBe('retained');
        await dispatchAndAdmit(initialRetain.operations[0].operation.operationId);

        let cleanupUnresolved = true;
        FleetManager.lifecycleService = removalLifecycle(async id => ({
            success: !cleanupUnresolved, id, state: cleanupUnresolved ? 'failed' : 'stopped', cleanupUnresolved
        }));

        await expect(FleetManager.removeAgent('alice')).rejects.toThrow(/cleanup failed.*refusing to deregister/);
        expect(FleetRegistryService.getAgent('alice')).not.toBeNull();
        const pendingAfterFailure = FleetRegistryService.getPendingRemovals();
        expect(pendingAfterFailure).toHaveLength(1);
        expect(pendingAfterFailure[0]).toMatchObject({seatId: 'alice', incarnation: alice.bindingIncarnation});
        expect(FleetRegistryService.getPublicationTransitions().some(t => t.kind === 'retire')).toBe(false);

        FleetManager.lifecycleService = removalLifecycle(async id => ({success: false, id, state: 'running', cleanupUnresolved: false}));
        await expect(FleetManager.removeAgent('alice')).rejects.toThrow(/exact completed Stop/);
        expect(FleetRegistryService.getPendingRemovals()).toEqual(pendingAfterFailure);
        expect(FleetRegistryService.getPublicationTransitions().some(t => t.kind === 'retire')).toBe(false);

        cleanupUnresolved = false;
        FleetManager.lifecycleService = removalLifecycle(async id => ({success: true, id, state: 'stopped', cleanupUnresolved}));
        const removed = await FleetManager.removeAgent('alice');
        expect(removed).toEqual({success: true, id: 'alice'});
        expect(FleetRegistryService.getAgent('alice')).toBeNull();
        expect(FleetRegistryService.getPendingRemovals()).toEqual([]);

        const retireTransitions = FleetRegistryService.getPublicationTransitions().filter(t => t.kind === 'retire');
        expect(retireTransitions).toHaveLength(1);
        expect(retireTransitions[0]).toMatchObject({
            kind       : 'retire',
            seatId     : 'alice',
            incarnation: alice.bindingIncarnation,
            removal    : {
                operationId: pendingAfterFailure[0].removalId,
                outcome    : 'removed'
            }
        });

        const finalRetain = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: forgeResponse
        });
        expect(finalRetain.state).toBe('retained');
        const retireOp = finalRetain.operations.find(op => op.operation.kind === 'retire');
        expect(retireOp.operation.removal).toEqual(retireTransitions[0].removal);
        await dispatchAndAdmit(retireOp.operation.operationId);

        const snap = readLiveSnapshot();
        const subj = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(subj.membershipRevision).toBe(2);
        expect(subj.source.memberships[0].until).not.toBeNull();
    });

    test('a legacy mirror can explicitly confirm a current plane birth after a stale candidate is refused', async () => {
        const alice = defineSeat('alice');
        simulateRegistryRestart();
        expect(FleetRegistryService.getDefinition('alice')).not.toHaveProperty('planeBindingIncarnation');

        const stableSubject = {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '101'};
        let canonical = 'original-remote-birth', running = false;
        const registered = createPlaneFleetClient({baseUrl: 'https://fleet.example.test', credential: 'fixture-fleet-owner',
            fetchImpl: async (url, init) => {
                const request = JSON.parse(init.body);
                expect(init.headers.Authorization).toBe('Bearer fixture-fleet-owner');
                const result = await dispatchFleetS1Request(request, {
                    fleetAdmittedBinding(query) {
                        expect(query).toMatchObject({seatId: 'alice', target, providerSubject: stableSubject});
                        return {status: 'admitted', seatId: 'alice', target, code: null, pending: null,
                            binding: {seatId: 'alice', incarnation: canonical, providerSubject: stableSubject,
                                admissionRevision: 0, admittedMembershipRevision: 1, planeRevision: 1,
                                bindingId: familyMembershipKey({incarnation: canonical, planeId: target.planeId, subject: stableSubject})}};
                    }
                }, {});
                return new Response(JSON.stringify(result), {status: 200});
            }
        });
        const registry = {
            getDefinition: id => FleetRegistryService.getDefinition(id),
            getPendingRemovals: () => FleetRegistryService.getPendingRemovals(),
            captureSeatPublicationSubject: id => FleetRegistryService.captureSeatPublicationSubject(id, {fetchFn: forgeResponse}),
            reconcilePlaneBinding: proof => FleetRegistryService.reconcilePlaneBinding(proof)
        };
        const issuer = Object.assign(Object.create(McpLaunchAdmissionService), {
            requireAdmittedBinding: true,
            readAdmittedBinding: query => registered.readAdmittedBinding(query)
        });
        const lifecycle = Object.assign(Object.create(FleetLifecycleService), {
            getLaunchAdmission: () => issuer,
            getRegistry: () => registry,
            readStartBindingTarget: () => target,
            status: () => ({state: running ? 'running' : 'stopped', running, cleanupUnresolved: false, pid: running ? 42 : null})
        });
        FleetManager.lifecycleService = lifecycle;
        const relay = Object.assign(Object.create(FleetControlBridge), {planeFleet: registered, manager: FleetManager});

        await expect(lifecycle.verifyStartBinding('alice')).rejects.toMatchObject({code: 'admitted-binding-missing'});
        expect(await relay.reconcileFleetRegistration({id: 'alice'})).toMatchObject({state: 'candidate', incarnation: canonical});
        canonical = 'replacement-remote-birth';
        expect(await relay.reconcileFleetRegistration({id: 'alice', expectedIncarnation: 'original-remote-birth'}))
            .toEqual({state: 'refused', code: 'admitted-binding-refused'});
        expect(FleetRegistryService.getDefinition('alice')).not.toHaveProperty('planeBindingIncarnation');

        running = true;
        expect(await relay.reconcileFleetRegistration({id: 'alice', expectedIncarnation: canonical}))
            .toEqual({state: 'refused', code: 'registration-stop-required'});
        running = false;
        expect(await relay.reconcileFleetRegistration({id: 'alice', expectedIncarnation: canonical}))
            .toEqual({state: 'reconciled', id: 'alice', incarnation: canonical});

        simulateRegistryRestart();
        expect(FleetRegistryService.getDefinition('alice')).toMatchObject({
            bindingIncarnation: alice.bindingIncarnation, planeBindingIncarnation: canonical
        });
        expect(await lifecycle.verifyStartBinding('alice')).toMatchObject({
            reference: {seatId: 'alice', incarnation: canonical, providerSubject: stableSubject, target}
        });
    });

    test('the relay completes the canonical removal over Fleet and adopts its exact receipt after a lost reply', async () => {
        await establishAndAdmitBaseline({seedEmptyRegistry: true});
        const alice = defineSeat('alice');
        await FleetRegistryService.captureSeatPublicationSubject('alice', {fetchFn: forgeResponse});
        const bridge = Object.assign(Object.create(FleetControlBridge), {managedRemovalOwner: {target, registry: FleetRegistryService}});
        const sent = [];
        let losePrepareReply = true, loseCompletionReply = true;
        const fetchImpl = async (url, init) => {
            const request = JSON.parse(init.body);
            const authorization = init.headers.Authorization;
            const ownerPrincipal = authorization === 'Bearer fixture-fleet-owner' ? 'owner:github:tobiu' : 'owner:github:other';
            const result = await dispatchFleetS1Request(request, bridge, {ownerPrincipal});
            sent.push([request.params.phase, result.result?.state]);
            if (request.params.phase === 'prepare' && result.result?.state === 'pending' && losePrepareReply) {
                losePrepareReply = false;
                throw Error('fixture dropped the response after canonical prepare');
            }
            if (request.params.phase === 'complete' && result.result?.state === 'retired' && loseCompletionReply) {
                expect(request.params.target).toEqual(target);
                loseCompletionReply = false;
                throw Error('fixture dropped the response after canonical retirement');
            }
            return new Response(JSON.stringify(result), {status: 200});
        };
        const planeFleet = createPlaneFleetClient({baseUrl: 'https://fleet.example.test', credential: 'fixture-fleet-owner', fetchImpl});
        const other = createPlaneFleetClient({baseUrl: 'https://fleet.example.test', credential: 'fixture-other-owner', fetchImpl});
        const identity = {seatId: 'alice', incarnation: alice.bindingIncarnation,
            removalId: relayRemovalOperationId('alice', alice.bindingIncarnation)};
        const prepare = {phase: 'prepare', target, removal: identity};

        expect(await planeFleet.managedRemoval({...prepare, target: {...target, planeId: 'wrong-plane'}}))
            .toEqual({state: 'refused', code: 'removal-target-mismatch'});
        expect(await other.managedRemoval(prepare)).toEqual({state: 'refused', code: 'removal-operator-refused'});
        expect(await planeFleet.managedRemoval({...prepare, removal: {...identity, incarnation: 'older-birth'}}))
            .toEqual({state: 'refused', code: 'removal-incarnation-mismatch'});
        expect(await planeFleet.managedRemoval({phase: 'complete', target,
            removal: {...identity, completedAt: Date.now(), outcome: 'removed', cleanupUnresolved: false}}))
            .toEqual({state: 'refused', code: 'removal-not-pending'});

        let live = true, stopped = 0, localPending = null;
        const local = {
            beginAgentRemoval(id, options) {
                expect(id).toBe('alice');
                expect(options).toEqual({removalId: identity.removalId, expectedIncarnation: 'local-birth',
                    expectedPlaneIncarnation: alice.bindingIncarnation});
                return localPending = {state: 'pending', ...identity, incarnation: 'local-birth', subject: {proved: true}};
            },
            getPendingRemovals: () => localPending ? [localPending] : [],
            getDefinition: () => live ? {id: 'alice', bindingIncarnation: 'local-birth', planeBindingIncarnation: alice.bindingIncarnation} : null,
            completeAgentRemoval(result) {
                expect(result).toMatchObject({seatId: 'alice', incarnation: 'local-birth', removalId: identity.removalId});
                live = false;
                return {state: 'retired', id: 'alice', success: true};
            }
        };
        FleetManager.lifecycleService = Object.assign(removalLifecycle(async id => {
            stopped++;
            return {success: true, id, state: 'stopped', cleanupUnresolved: false};
        }), {getRegistry: () => local, readStartBindingTarget: () => null});

        expect(await FleetManager.removeAgent('alice', {planeFleet: other}))
            .toMatchObject({state: 'refused', success: false, code: 'removal-operator-refused'});
        expect(local.getPendingRemovals()).toEqual([]);
        expect(() => FleetManager.lifecycleService.assertNoPendingRemoval('alice')).not.toThrow();
        expect(stopped).toBe(0);
        expect(await FleetManager.removeAgent('alice', {planeFleet}))
            .toMatchObject({state: 'refused', success: false, code: 'removal-publication-unavailable'});
        expect(local.getPendingRemovals()).toEqual([]);
        expect(FleetRegistryService.getPendingRemovals()).toMatchObject([identity]);
        expect(stopped).toBe(0);

        expect(await FleetManager.removeAgent('alice', {planeFleet})).toMatchObject({state: 'pending', success: false});
        expect(live).toBe(true);
        expect(stopped).toBe(1);
        expect(FleetRegistryService.getAgent('alice')).toBeNull();
        simulateRegistryRestart();
        expect(await other.managedRemoval(prepare)).toEqual({state: 'refused', code: 'removal-operation-conflict'});
        expect(await FleetManager.removeAgent('alice', {planeFleet})).toEqual({success: true, id: 'alice'});
        expect(live).toBe(false);
        expect(stopped).toBe(2);
        expect(sent.slice(-4)).toEqual([['prepare', 'pending'], ['complete', 'retired'], ['prepare', 'refused'], ['prepare', 'retired']]);
        expect(FleetRegistryService.getPublicationTransitions().filter(row => row.kind === 'retire')).toMatchObject([
            {seatId: 'alice', incarnation: alice.bindingIncarnation, removal: {operationId: identity.removalId, outcome: 'removed'}}
        ]);
        const retained = await FleetRegistryService.retainPublicationLifecycleIntents({journal: openJournal(), fetchFn: forgeResponse});
        expect(retained.operations.some(row => row.operation.kind === 'retire' && row.operation.removal.operationId === identity.removalId)).toBe(true);
    });

    test('FleetManager.removeAgent before first retention pass leaves removal pending with custody intact on forge outage, then captures subject before erasure so bind and retire retain and admit in order', async () => {
        await establishAndAdmitBaseline({seedEmptyRegistry: true});
        const alice = defineSeat('alice');

        FleetManager.lifecycleService = removalLifecycle(async id => ({success: true, id, state: 'stopped', cleanupUnresolved: false}));

        // First attempt: forge temporarily unavailable -> must leave seat, PAT, and pending removal intact with zero retire emitted
        await expect(FleetManager.removeAgent('alice', {
            fetchFn: async () => ({ok: false, status: 503, json: async () => ({})})
        })).rejects.toThrow(/subject proof unavailable.*leaving removal pending/);

        expect(FleetRegistryService.getAgent('alice')).not.toBeNull();
        expect(FleetRegistryService.resolveCredential('alice')).toBe('fixture-alice');
        const pendingAfterOutage = FleetRegistryService.getPendingRemovals();
        expect(pendingAfterOutage).toHaveLength(1);
        expect(pendingAfterOutage[0]).toMatchObject({seatId: 'alice', incarnation: alice.bindingIncarnation});
        expect(FleetRegistryService.getPublicationTransitions().some(t => t.kind === 'retire')).toBe(false);

        // Retry after forge recovers: proves subject BEFORE erasing row/PAT, reuses exact pending removalId, emits retire
        const removed = await FleetManager.removeAgent('alice', {fetchFn: forgeResponse});
        expect(removed).toEqual({success: true, id: 'alice'});
        expect(FleetRegistryService.getAgent('alice')).toBeNull();
        expect(FleetRegistryService.resolveCredential('alice')).toBeNull();
        expect(FleetRegistryService.getPendingRemovals()).toEqual([]);

        // Simulate restart after PAT erasure, then run first retention pass with ZERO forge access
        simulateRegistryRestart();
        const retained = await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: () => { throw new Error('proved subject preserved before PAT erasure needs no forge call'); }
        });
        expect(retained.state).toBe('retained');
        expect(retained.operations.map(op => ({
            kind                      : op.operation.kind,
            incarnation               : op.operation.binding.incarnation,
            providerUserId            : op.operation.binding.subject.providerUserId,
            expectedMembershipRevision: op.operation.expectedMembershipRevision,
            removalId                 : op.operation.removal?.operationId ?? null
        }))).toEqual([
            {kind: 'bind',   incarnation: alice.bindingIncarnation, providerUserId: '101', expectedMembershipRevision: 0, removalId: null},
            {kind: 'retire', incarnation: alice.bindingIncarnation, providerUserId: '101', expectedMembershipRevision: 1, removalId: pendingAfterOutage[0].removalId}
        ]);

        for (const entry of retained.operations) {
            await dispatchAndAdmit(entry.operation.operationId);
        }

        const snap = readLiveSnapshot();
        const subj = snap.snapshot.subjects.find(s => s.subject.providerUserId === '101');
        expect(subj.membershipRevision).toBe(2);
        expect(subj.source.memberships[0].until).not.toBeNull();
    });

    test('malformed publicationTransitions and pendingRemovals in registry.json fail closed', async () => {
        await establishAndAdmitBaseline({seedEmptyRegistry: true});
        const registryFile = path.join(fleetDir, 'registry.json');

        fs.writeFileSync(registryFile, JSON.stringify({
            agents                : {},
            publicationTransitions: 'not-an-array'
        }));
        simulateRegistryRestart();
        expect(await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: forgeResponse
        })).toEqual({state: 'unavailable', code: 'registry-unavailable'});

        fs.writeFileSync(registryFile, JSON.stringify({
            agents                : {},
            publicationTransitions: [{
                id         : 'bad-retire',
                kind       : 'retire',
                seatId     : 'alice',
                incarnation: 'inc-1',
                effectiveAt: 100,
                removal    : {operationId: 'rem-1', completedAt: 200, outcome: 'removed'}
            }]
        }));
        simulateRegistryRestart();
        expect(await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: forgeResponse
        })).toEqual({state: 'unavailable', code: 'registry-unavailable'});

        fs.writeFileSync(registryFile, JSON.stringify({
            agents         : {},
            pendingRemovals: [{removalId: 'bad'}]
        }));
        simulateRegistryRestart();
        expect(await FleetRegistryService.retainPublicationLifecycleIntents({
            journal: openJournal(),
            fetchFn: forgeResponse
        })).toEqual({state: 'unavailable', code: 'registry-unavailable'});
    });
});
