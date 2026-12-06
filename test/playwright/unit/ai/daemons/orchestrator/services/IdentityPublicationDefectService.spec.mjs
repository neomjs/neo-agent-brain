import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import AiConfig       from '../../../../../../../ai/config.template.mjs';
import IdentityPublicationDefectService, {
    IDENTITY_PUBLICATION_DEFECT_TAGGED_CONCEPTS,
    IDENTITY_PUBLICATION_DEPENDENCY_NAME,
    IDENTITY_PUBLICATION_EPISODE_STATE_FILE,
    IDENTITY_PUBLICATION_RECOVERY_TAGGED_CONCEPTS,
    reconcileSnapshotDefects,
    UNOBSERVED_PLANE_ID
} from '../../../../../../../ai/daemons/orchestrator/services/IdentityPublicationDefectService.mjs';
import {projectIdentityPublicationObservation} from '../../../../../../../ai/daemons/orchestrator/services/deploymentDirectProbe.mjs';
import {
    composeMemoryCoreHealthcheck,
    describeIdentityPublicationHealth,
    readMemoryCoreHealthcheck
} from '../../../../../../../ai/mcp/server/memory-core/toolService.mjs';
import {runHealthcheck} from '../../../../../../../ai/scripts/diagnostics/mcpHealthcheck.mjs';
import {
    defectNoteFingerprint,
    foldDefectObservations,
    inspectDefectNoteCapture,
    parseDefectNote
} from '../../../../../../../ai/services/memory-core/helpers/defectObservationFold.mjs';
import {
    buildDigestBody,
    collectSuppressedFingerprints,
    isImmediateAttention,
    parseDigestCoverage,
    selectDigestRecords
} from '../../../../../../../ai/services/memory-core/helpers/defectObservationTriggers.mjs';

const BASE_TIME = Date.parse('2026-12-06T20:00:00.000Z'),
      GRACE_MS  = 5 * 60 * 1000,
      PLANE_ID  = 'neo-local-canonical';

function createService({stateDir, hasObservationWriteAuthority = () => true, publishDefectNote, nowFn = () => BASE_TIME}) {
    return Neo.create(IdentityPublicationDefectService, {
        stateDir,
        hasObservationWriteAuthority,
        publishDefectNote,
        nowFn
    });
}

test.describe('Neo.ai.daemons.orchestrator.services.IdentityPublicationDefectService (#2147)', () => {
    test('AC-1: emits exactly one P0 defect-note naming dependency, state code and plane id after grace window, deduped across polls and restarts', async () => {
        const stateDir       = fs.mkdtempSync(path.join(os.tmpdir(), 'idpub-defect-ac1-')),
              publishedNotes = [],
              service        = createService({
                  stateDir,
                  publishDefectNote: async note => {
                      publishedNotes.push(note);
                      return {messageId: `MESSAGE:idpub-${publishedNotes.length}`};
                  }
              });

        try {
            const nonReady = {
                ready  : false,
                state  : 'unavailable',
                code   : 'publication-not-provisioned',
                planeId: PLANE_ID
            };

            // First observation starts the grace window without alarming.
            const first = await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME});
            expect(first).toEqual({
                action      : 'pending',
                pendingSince: BASE_TIME,
                elapsedMs   : 0,
                remainingMs : GRACE_MS
            });
            expect(publishedNotes).toHaveLength(0);

            // Still inside grace window -> stays quiet.
            const mid = await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS - 1});
            expect(mid.action).toBe('pending');
            expect(publishedNotes).toHaveLength(0);

            // At/past grace window -> emits exactly one P0 defect-note.
            const opened = await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS});
            expect(opened).toEqual({
                action   : 'opened',
                subject  : `defect-note: ${IDENTITY_PUBLICATION_DEPENDENCY_NAME} broke non-ready on plane ${PLANE_ID} (publication-not-provisioned)`,
                stateCode: 'publication-not-provisioned',
                planeId  : PLANE_ID
            });
            expect(publishedNotes).toHaveLength(1);
            expect(publishedNotes[0]).toMatchObject({
                subject       : `defect-note: identity-publication broke non-ready on plane ${PLANE_ID} (publication-not-provisioned)`,
                priority      : 'high',
                wakeSuppressed: false,
                taggedConcepts: [...IDENTITY_PUBLICATION_DEFECT_TAGGED_CONCEPTS]
            });
            expect(publishedNotes[0].body).toContain('- dependency: identity-publication');
            expect(publishedNotes[0].body).toContain('- stateCode: publication-not-provisioned');
            expect(publishedNotes[0].body).toContain(`- planeId: ${PLANE_ID}`);

            // Capture and digest pipeline check: P0 single occurrence surfaces in digest immediately.
            expect(inspectDefectNoteCapture({...publishedNotes[0], to: 'AGENT:*'})).toMatchObject({
                admitted : true,
                parseable: true
            });
            const folded = foldDefectObservations([{
                from    : '@system',
                sentAt  : new Date(BASE_TIME + GRACE_MS).toISOString(),
                priority: publishedNotes[0].priority,
                subject : publishedNotes[0].subject
            }], {now: BASE_TIME + GRACE_MS + 1000});
            expect(folded).toHaveLength(1);
            expect(isImmediateAttention(folded[0])).toBe(true);
            const selected = selectDigestRecords({records: folded});
            expect(selected).toHaveLength(1);
            expect(buildDigestBody({records: selected})).toContain('[P0]');

            // Repeated poll while outage persists emits no second alarm.
            expect(await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS + 60_000})).toEqual({action: 'noop'});
            expect(publishedNotes).toHaveLength(1);

            // Fresh instance after orchestrator restart reads persisted state and emits no duplicate.
            const restarted = createService({
                stateDir,
                publishDefectNote: async note => {
                    publishedNotes.push(note);
                    return {messageId: 'MESSAGE:unexpected'};
                }
            });
            expect(await restarted.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS + 120_000})).toEqual({action: 'noop'});
            expect(publishedNotes).toHaveLength(1);
            restarted.destroy();
        } finally {
            service.destroy();
            fs.rmSync(stateDir, {recursive: true, force: true});
        }
    });

    test('AC-2: dependency turning ready emits matching [recovered] note and a fresh outage re-opens on the same fingerprint', async () => {
        const stateDir       = fs.mkdtempSync(path.join(os.tmpdir(), 'idpub-defect-ac2-')),
              publishedNotes = [],
              service        = createService({
                  stateDir,
                  publishDefectNote: async note => {
                      publishedNotes.push(note);
                      return {messageId: `MESSAGE:idpub-${publishedNotes.length}`};
                  }
              });

        try {
            const nonReady = {ready: false, state: 'unavailable', code: 'membership-unknown', planeId: PLANE_ID},
                  ready    = {ready: true, state: 'available', code: null, planeId: PLANE_ID};

            await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME});
            const ep1 = await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS});
            expect(ep1.action).toBe('opened');

            // Absent/null observation must never falsely close an active episode.
            expect(await service.reconcile({observation: null, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS + 30_000})).toEqual({action: 'noop'});
            expect(publishedNotes).toHaveLength(1);

            // Ready closes the active episode with a matching [recovered] note.
            const recovered = await service.reconcile({observation: ready, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS + 60_000});
            expect(recovered).toEqual({
                action : 'recovered',
                subject: `defect-note: [recovered] identity-publication broke non-ready on plane ${PLANE_ID} (membership-unknown)`
            });
            expect(publishedNotes).toHaveLength(2);
            expect(publishedNotes[1]).toMatchObject({
                priority      : 'normal',
                wakeSuppressed: true,
                taggedConcepts: [...IDENTITY_PUBLICATION_RECOVERY_TAGGED_CONCEPTS]
            });
            expect(service.readEpisodeState().active).toBe(false);

            // Repeated ready poll stays silent.
            expect(await service.reconcile({observation: ready, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS + 90_000})).toEqual({action: 'noop'});
            expect(publishedNotes).toHaveLength(2);

            // Fresh outage starts a new grace window and re-opens cleanly once elapsed.
            const reopenStart = BASE_TIME + GRACE_MS + 120_000;
            expect((await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: reopenStart})).action).toBe('pending');
            expect(publishedNotes).toHaveLength(2);

            const ep2 = await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: reopenStart + GRACE_MS});
            expect(ep2.action).toBe('opened');
            expect(publishedNotes).toHaveLength(3);

            const [open1, recovery, open2] = publishedNotes,
                  fp1                      = defectNoteFingerprint(open1.subject),
                  fpRec                    = defectNoteFingerprint(recovery.subject),
                  fp2                      = defectNoteFingerprint(open2.subject);

            expect(fpRec).toBe(fp1);
            expect(fp2).toBe(fp1);
            expect(parseDefectNote(open1.subject)).toMatchObject({parseable: true, recovered: false, surface: 'identity-publication'});
            expect(parseDefectNote(recovery.subject)).toMatchObject({parseable: true, recovered: true, surface: 'identity-publication'});

            // Fold + digest lifecycle: open1 -> digested; recovery -> silent; open2 -> re-surfaces because count grew.
            const rows = [
                {from: '@system', sentAt: new Date(BASE_TIME + GRACE_MS).toISOString(), priority: open1.priority, subject: open1.subject},
                {from: '@system', sentAt: new Date(BASE_TIME + GRACE_MS + 60_000).toISOString(), priority: recovery.priority, subject: recovery.subject},
                {from: '@system', sentAt: new Date(reopenStart + GRACE_MS).toISOString(), priority: open2.priority, subject: open2.subject}
            ];
            const afterOpen1 = foldDefectObservations(rows.slice(0, 1), {now: reopenStart + GRACE_MS + 1000});
            const digest1    = selectDigestRecords({records: afterOpen1});
            expect(digest1).toHaveLength(1);
            const coverage1 = parseDigestCoverage([buildDigestBody({records: digest1})]);

            const afterRec = foldDefectObservations(rows.slice(0, 2), {now: reopenStart + GRACE_MS + 1000});
            expect(afterRec[0].state).toBe('recovered');
            expect(selectDigestRecords({records: afterRec, priorCoverage: coverage1})).toHaveLength(0);

            const afterOpen2 = foldDefectObservations(rows, {now: reopenStart + GRACE_MS + 1000});
            expect(afterOpen2[0]).toMatchObject({state: 'red', count: 3, priority: 'high'});
            expect(selectDigestRecords({records: afterOpen2, priorCoverage: coverage1})).toHaveLength(1);
            expect(selectDigestRecords({
                records               : afterOpen2,
                suppressedFingerprints: collectSuppressedFingerprints([{
                    from   : '@neo-gemini-maryam',
                    subject: open1.subject.replace('defect-note:', 'defect-note: [promoted #2147]')
                }])
            })).toHaveLength(0);
        } finally {
            service.destroy();
            fs.rmSync(stateDir, {recursive: true, force: true});
        }
    });

    test('AC-3: dependency becoming ready within the grace window produces no alarm and resets the grace timer', async () => {
        const stateDir       = fs.mkdtempSync(path.join(os.tmpdir(), 'idpub-defect-ac3-')),
              publishedNotes = [],
              service        = createService({
                  stateDir,
                  publishDefectNote: async note => {
                      publishedNotes.push(note);
                      return {messageId: `MESSAGE:unexpected-${publishedNotes.length}`};
                  }
              });

        try {
            const nonReady = {ready: false, state: 'unavailable', code: 'publication-boot-unavailable', planeId: PLANE_ID},
                  ready    = {ready: true, state: 'available', code: null, planeId: PLANE_ID};

            expect((await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME})).action).toBe('pending');
            expect((await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS - 30_000})).action).toBe('pending');

            // Becomes ready before grace window elapses -> clears pending timer with zero notes.
            expect(await service.reconcile({observation: ready, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS - 10_000})).toEqual({action: 'cleared'});
            expect(publishedNotes).toEqual([]);
            expect(service.readEpisodeState()).toMatchObject({active: false, pendingSince: null});

            // A subsequent brief outage starts a brand-new grace window rather than inheriting the old pendingSince.
            const laterStart = BASE_TIME + GRACE_MS;
            expect((await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: laterStart})).action).toBe('pending');
            expect((await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: laterStart + GRACE_MS - 1})).action).toBe('pending');
            expect(publishedNotes).toEqual([]);
        } finally {
            service.destroy();
            fs.rmSync(stateDir, {recursive: true, force: true});
        }
    });

    test('observation without planeId reports unobserved rather than host AiConfig.plane.id, and recovery matches it (#2147)', async () => {
        const stateDir       = fs.mkdtempSync(path.join(os.tmpdir(), 'idpub-defect-unobserved-')),
              publishedNotes = [],
              service        = createService({
                  stateDir,
                  publishDefectNote: async note => {
                      publishedNotes.push(note);
                      return {messageId: `MESSAGE:unobserved-${publishedNotes.length}`};
                  }
              });

        try {
            const hostPlaneId = AiConfig.plane.id;
            expect(hostPlaneId).toBeTruthy();
            expect(hostPlaneId).not.toBe(UNOBSERVED_PLANE_ID);

            const nonReadyNoPlane = {ready: false, state: 'unavailable', code: 'publication-not-provisioned'},
                  readyNoPlane    = {ready: true,  state: 'available',   code: null};

            expect((await service.reconcile({observation: nonReadyNoPlane, graceWindowMs: GRACE_MS, now: BASE_TIME})).action).toBe('pending');
            const opened = await service.reconcile({observation: nonReadyNoPlane, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS});

            expect(opened).toMatchObject({action: 'opened', planeId: UNOBSERVED_PLANE_ID});
            expect(publishedNotes).toHaveLength(1);
            expect(publishedNotes[0].subject).toBe(`defect-note: ${IDENTITY_PUBLICATION_DEPENDENCY_NAME} broke non-ready on plane ${UNOBSERVED_PLANE_ID} (publication-not-provisioned)`);
            expect(publishedNotes[0].body).toContain(`- planeId: ${UNOBSERVED_PLANE_ID}`);
            expect(publishedNotes[0].body).not.toContain(hostPlaneId);

            const recovered = await service.reconcile({observation: readyNoPlane, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS + 60_000});
            expect(recovered.action).toBe('recovered');
            expect(publishedNotes).toHaveLength(2);
            expect(publishedNotes[1].subject).toBe(`defect-note: [recovered] ${IDENTITY_PUBLICATION_DEPENDENCY_NAME} broke non-ready on plane ${UNOBSERVED_PLANE_ID} (publication-not-provisioned)`);
            expect(publishedNotes[1].body).toContain(`- planeId: ${UNOBSERVED_PLANE_ID}`);
            expect(publishedNotes[1].body).not.toContain(hostPlaneId);
            expect(defectNoteFingerprint(publishedNotes[0].subject)).toBe(defectNoteFingerprint(publishedNotes[1].subject));

            // When an earlier observation in the episode carried a planeId, later plane-less ticks preserve it.
            const t2 = BASE_TIME + 2 * GRACE_MS;
            await service.reconcile({
                observation  : {ready: false, state: 'unavailable', code: 'membership-unknown', planeId: 'observed-plane-b'},
                graceWindowMs: GRACE_MS,
                now          : t2
            });
            const openedFromEpisode = await service.reconcile({
                observation  : {ready: false, state: 'unavailable', code: 'membership-unknown'},
                graceWindowMs: GRACE_MS,
                now          : t2 + GRACE_MS
            });
            expect(openedFromEpisode).toMatchObject({action: 'opened', planeId: 'observed-plane-b'});
            expect(publishedNotes[2].body).toContain('- planeId: observed-plane-b');

            await service.reconcile({observation: readyNoPlane, graceWindowMs: GRACE_MS, now: t2 + GRACE_MS + 30_000});
            expect(publishedNotes[3].subject).toBe(`defect-note: [recovered] ${IDENTITY_PUBLICATION_DEPENDENCY_NAME} broke non-ready on plane observed-plane-b (membership-unknown)`);
            expect(publishedNotes[3].body).toContain('- planeId: observed-plane-b');
        } finally {
            service.destroy();
            fs.rmSync(stateDir, {recursive: true, force: true});
        }
    });

    test('fences publication/persistence on authority loss, retries on publish error, and keeps plane-scope healthcheck assertion-free', async () => {
        const stateDir       = fs.mkdtempSync(path.join(os.tmpdir(), 'idpub-defect-fence-')),
              publishedNotes = [];
        let failOnce = true;

        const service = createService({
            stateDir,
            publishDefectNote: async note => {
                if (failOnce) {
                    failOnce = false;
                    throw new Error('transient mailbox failure');
                }
                publishedNotes.push(note);
                return {messageId: `MESSAGE:retry-${publishedNotes.length}`};
            }
        });

        try {
            const nonReady = {ready: false, state: 'unavailable', code: 'publication-not-provisioned', planeId: PLANE_ID};

            // Fenced up front: writes no state and publishes nothing.
            expect(await service.reconcile({
                observation                 : nonReady,
                graceWindowMs               : GRACE_MS,
                now                         : BASE_TIME,
                hasObservationWriteAuthority: () => false
            })).toEqual({action: 'noop'});
            expect(fs.existsSync(path.join(stateDir, IDENTITY_PUBLICATION_EPISODE_STATE_FILE))).toBe(false);

            // Publish failure leaves episode inactive so the next tick retries cleanly.
            await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME});
            await expect(service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS}))
                .rejects.toThrow('transient mailbox failure');
            expect(service.readEpisodeState().active).toBe(false);

            const retried = await service.reconcile({observation: nonReady, graceWindowMs: GRACE_MS, now: BASE_TIME + GRACE_MS + 1000});
            expect(retried.action).toBe('opened');
            expect(publishedNotes).toHaveLength(1);

            // Plane-scope healthcheck contract remains assertion-free (no identityPublication field).
            const planeOnly = await readMemoryCoreHealthcheck({scope: 'plane'});
            expect(planeOnly).toHaveProperty('plane');
            expect(planeOnly).toHaveProperty('deployedRevision');
            expect(planeOnly).not.toHaveProperty('identityPublication');

            // Full healthcheck projection preserves serving status while exposing bounded readiness.
            const projected = describeIdentityPublicationHealth({state: 'unavailable', code: 'publication-not-provisioned'});
            expect(projected).toEqual({ready: false, state: 'unavailable', code: 'publication-not-provisioned'});
            expect(describeIdentityPublicationHealth({state: 'available', snapshot: {}})).toEqual({ready: true, state: 'available', code: null});

            const composed = composeMemoryCoreHealthcheck({
                health             : {status: 'healthy', backup: {}, details: []},
                memoryWalDrain     : {state: 'idle'},
                plane              : {id: PLANE_ID, dataRoot: '/app/.neo-ai-data'},
                identityPublication: projected
            });
            expect(composed.status).toBe('healthy');
            expect(composed.identityPublication).toEqual(projected);

            // mcpHealthcheck opt-in reporting carries identityPublication and plane into direct probe projection.
            class StubClient {
                async connect() {}
                async callTool() {
                    return {
                        structuredContent: {
                            status             : 'healthy',
                            plane              : {id: PLANE_ID, dataRoot: '/app/.neo-ai-data'},
                            identityPublication: projected
                        }
                    };
                }
                async close() {}
            }
            class StubTransport {}

            const probeResult = await runHealthcheck({
                url                      : 'http://mc-server:3001',
                expectedStatus           : 'healthy,degraded',
                reportServedPlane        : true,
                reportIdentityPublication: true,
                ClientClass              : StubClient,
                TransportClass           : StubTransport
            });
            expect(probeResult.identityPublication).toEqual(projected);
            expect(projectIdentityPublicationObservation(probeResult)).toEqual({
                ready  : false,
                state  : 'unavailable',
                code   : 'publication-not-provisioned',
                planeId: PLANE_ID
            });

            // Snapshot coordinator isolates reconciler errors with a WARN log.
            const logs = [];
            await reconcileSnapshotDefects({
                snapshot                        : {services: [{serviceKey: 'mc-server', identityPublication: nonReady}]},
                stateDir,
                identityPublicationDefectService: {async reconcile() { throw new Error('simulated idpub failure'); }},
                hasObservationWriteAuthority    : () => true,
                publishDefectNote               : async () => ({}),
                writeLog                        : (level, message) => logs.push({level, message})
            });
            expect(logs).toEqual([{
                level  : 'WARN',
                message: '[Orchestrator] Identity-publication defect episode reconciliation failed: simulated idpub failure'
            }]);
        } finally {
            service.destroy();
            fs.rmSync(stateDir, {recursive: true, force: true});
        }
    });
});
