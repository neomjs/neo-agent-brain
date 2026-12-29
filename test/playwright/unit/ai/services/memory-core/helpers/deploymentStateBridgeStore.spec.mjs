import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import os             from 'os';
import path           from 'path';

import {
    boundUtf8Head,
    boundUtf8Tail,
    createDeploymentStateSnapshot,
    foldDockerDeathWindow,
    readDeploymentStateSnapshot,
    selectLastServiceDeath,
    writeDeploymentStateSnapshot
} from '../../../../../../../ai/services/memory-core/helpers/deploymentStateBridgeStore.mjs';

test.describe('deploymentStateBridgeStore', () => {
    test('a split OOM survives an empty window and pairs only with the next death of its container', () => {
        const oom    = {action: 'oom', containerId: 'old', atMs: 8500},
              die    = {action: 'die', containerId: 'old', atMs: 10100, exitCode: 137},
              first  = foldDockerDeathWindow([oom]),
              empty  = foldDockerDeathWindow([], first),
              second = foldDockerDeathWindow([{...die, containerId: 'other', atMs: 10000}, die], empty),
              replay = foldDockerDeathWindow([oom, die, {...die, atMs: 12000}], second);

        expect(first.deaths).toEqual([]);
        expect(second.deaths).toEqual([
            {at: new Date(10100).toISOString(), exitCode: 137, oomKilled: true},
            {at: new Date(10000).toISOString(), exitCode: 137, oomKilled: false}
        ]);
        expect(replay.deaths).toEqual([{at: new Date(12000).toISOString(), exitCode: 137, oomKilled: false}, ...second.deaths]);
        expect(replay.pending).toEqual([])
    });

    test('replaying a death followed by an OOM at the same timestamp preserves their order', () => {
        const pair = [{containerId: 'one', action: 'die', atMs: 200, exitCode: 0}, {containerId: 'one', action: 'oom', atMs: 200}],
              once = foldDockerDeathWindow(pair);

        expect(once.deaths[0].oomKilled).toBe(false);
        expect(foldDockerDeathWindow(pair, once)).toEqual(once)
    });

    test('a replayed earlier death cannot consume a later OOM, and pending evidence expires and stays bounded', () => {
        const events = [300, 100, 200].map(atMs => ({action: 'oom', containerId: String(atMs), atMs})),
              first  = foldDockerDeathWindow(events, undefined, 2),
              die    = {action: 'die', containerId: '300', atMs: 250, exitCode: 0},
              back   = foldDockerDeathWindow([die], first, 2, 300);

        expect(first.pending.map(e => e.atMs)).toEqual([300, 200]);
        expect(back.deaths[0].oomKilled).toBe(false);
        expect(back.pending).toEqual([events[0]]);
        expect(foldDockerDeathWindow([{...die, atMs: 400}], back, 2, 300).deaths[0].oomKilled).toBe(true);
        expect(foldDockerDeathWindow([{...die, atMs: 400}], back, 2, 301).deaths[0].oomKilled).toBe(false);
        expect(foldDockerDeathWindow(events, undefined, 0)).toEqual({deaths: [], pending: []})
    });

    test('writes and reads a fresh deployment-state snapshot', async () => {
        const dir      = await fs.mkdtemp(path.join(os.tmpdir(), 'deployment-state-bridge-')),
              filePath = path.join(dir, 'snapshot.json'),
              snapshot = createDeploymentStateSnapshot({
                  generatedAt: 1710000000000,
                  services   : [{serviceKey: 'model', status: 'available'}]
              });

        const written = await writeDeploymentStateSnapshot({filePath, snapshot});
        const read    = await readDeploymentStateSnapshot({filePath, now: 1710000000100});

        expect(written.ok).toBe(true);
        expect(read).toMatchObject({
            ok               : true,
            status           : 'available',
            ageMs            : 100,
            snapshot,
            schemaDiagnostics: {
                status                 : 'available',
                producerMetadataPresent: true,
                missingSections        : []
            }
        });
    });

    test('selects the newest death only from a fresh service snapshot', () => {
        const death = {at: '2024-03-09T16:00:01.000Z', exitCode: 137, oomKilled: true};

        expect(selectLastServiceDeath({
            ok: true,
            snapshot: {services: [{serviceKey: 'mc-server', deaths: [death]}]}
        }, 'mc-server')).toEqual({status: 'available', record: death, reason: null});

        // The stale snapshot is a DISTINCT answer, not the same null as "no death". Before the split
        // both returned `null`, so a caller could not tell a snapshot it had not read from a service
        // that had not died — which is the incident this channel exists to close, one layer up.
        expect(selectLastServiceDeath({
            ok: false,
            status: 'stale',
            reason: 'snapshot-stale',
            snapshot: {services: [{serviceKey: 'mc-server', deaths: [death]}]}
        }, 'mc-server')).toEqual({status: 'stale', record: null, reason: 'snapshot-stale'});
    });

    // The helper's whole contract, in one place: `record` is non-null ONLY under `available`, and
    // each non-available status says why. Pinned here as well as in both healthcheck specs, because
    // the helper is the shared seam and the two callers only prove the wiring.
    test.describe('selectLastServiceDeath keeps every observation state apart (#466 RA-1)', () => {
        const withDeath = {at: '2024-03-09T16:00:01.000Z', exitCode: 137, oomKilled: true};

        test('observed and empty is the ONLY null-record state', () => {
            expect(selectLastServiceDeath({
                ok: true, status: 'available', snapshot: {services: [{serviceKey: 'mc-server', deaths: []}]}
            }, 'mc-server')).toEqual({status: 'available', record: null, reason: null})
        });

        test('a failed read forwards the inspection status and reason', () => {
            expect(selectLastServiceDeath({ok: false, status: 'unavailable', reason: 'snapshot-missing'}, 'mc-server'))
                .toEqual({status: 'unavailable', record: null, reason: 'snapshot-missing'});
            expect(selectLastServiceDeath({ok: false, status: 'degraded', reason: 'section-missing'}, 'mc-server'))
                .toEqual({status: 'degraded', record: null, reason: 'section-missing'});
            // No status at all is still not "no death".
            expect(selectLastServiceDeath({ok: false}, 'mc-server'))
                .toEqual({status: 'unavailable', record: null, reason: 'snapshot-unreadable'})
        });

        test('a disabled channel is named regardless of what the snapshot holds', () => {
            // Channel off wins even when a death IS present: the channel is not being watched, so a
            // recorded death is a leftover, not an observation. Reporting it would imply surveillance
            // the deployment is not doing.
            expect(selectLastServiceDeath({
                ok: true, status: 'available', snapshot: {services: [{serviceKey: 'mc-server', deaths: [withDeath]}]}
            }, 'mc-server', {channelEnabled: false}))
                .toEqual({status: 'disabled', record: null, reason: 'event-channel-disabled'})
        });

        test('a service whose OWN event read failed is `unavailable` with the bridge\'s reason, never observed-none', () => {
            // The plane's mc-server aborted at 07:24Z and the healthcheck read "observed, no death"
            // 48 minutes later, because the bridge's Docker event read had failed every cycle
            // (`deathRead.unavailableReason: 'runtime-access-error'`) and this helper read the
            // snapshot's presence of the service as observation.
            expect(selectLastServiceDeath({
                ok: true, status: 'available', snapshot: {services: [{
                    serviceKey: 'mc-server',
                    deaths    : null,
                    deathRead : {status: 'unavailable', source: 'docker-events', limit: 10, unavailableReason: 'runtime-access-error'}
                }]}
            }, 'mc-server')).toEqual({status: 'unavailable', record: null, reason: 'runtime-access-error'});

            // A channel the bridge itself switched off is `disabled`, with the bridge's reason.
            expect(selectLastServiceDeath({
                ok: true, status: 'available', snapshot: {services: [{
                    serviceKey: 'mc-server',
                    deaths    : null,
                    deathRead : {status: 'disabled', source: 'docker-events', limit: 10, unavailableReason: 'channel-disabled'}
                }]}
            }, 'mc-server')).toEqual({status: 'disabled', record: null, reason: 'channel-disabled'});

            // A read that succeeded keeps the observed reading, death or none.
            expect(selectLastServiceDeath({
                ok: true, status: 'available', snapshot: {services: [{
                    serviceKey: 'mc-server',
                    deaths    : [withDeath],
                    deathRead : {status: 'available', source: 'docker-events', limit: 10, unavailableReason: null}
                }]}
            }, 'mc-server')).toEqual({status: 'available', record: withDeath, reason: null});
        });

        test('a service absent from a snapshot we DID read is `unknown`', () => {
            expect(selectLastServiceDeath({
                ok: true, status: 'available', snapshot: {services: [{serviceKey: 'kb-server', deaths: []}]}
            }, 'mc-server')).toEqual({status: 'unknown', record: null, reason: 'service-absent'})
        });

        test('an unidentifiable service key is `unknown`, not a null record', () => {
            expect(selectLastServiceDeath({ok: true, status: 'available', snapshot: {services: []}}, null))
                .toEqual({status: 'unknown', record: null, reason: 'service-key-absent'})
        });
    });

    test('carries additive bridge diagnostics and self-heal status when provided, null by default (#14163 AC2)', () => {
        const bridgeDiagnostics = {status: 'degraded', reason: 'broad-service-lookup-failure'},
              selfHeal          = {status: 'available', summary: {total: 3, currentlyFrozen: ['c2']}, recentEvents: [{type: 'heal', at: 9}]},
              snapshot          = createDeploymentStateSnapshot({generatedAt: 1710000000000, bridgeDiagnostics, selfHeal});

        expect(snapshot.bridgeDiagnostics).toEqual(bridgeDiagnostics);
        expect(snapshot.selfHeal).toEqual(selfHeal);                       // passed through verbatim
        expect(snapshot.producer).toMatchObject({
            name    : 'orchestrator-deployment-state-bridge',
            sections: expect.arrayContaining(['bridgeDiagnostics', 'selfHeal', 'tenantRepoSync'])
        });
        expect(createDeploymentStateSnapshot({generatedAt: 1}).bridgeDiagnostics).toBeNull(); // additive + back-compat
        expect(createDeploymentStateSnapshot({generatedAt: 1}).selfHeal).toBeNull(); // additive + back-compat (omitted → null)
    });

    test('degrades fresh legacy snapshots without producer metadata (#14408)', async () => {
        const dir      = await fs.mkdtemp(path.join(os.tmpdir(), 'deployment-state-bridge-')),
              filePath = path.join(dir, 'snapshot.json'),
              snapshot = {
                  schemaVersion    : 1,
                  recordType       : 'deployment-state-snapshot',
                  generatedAt      : 1710000000000,
                  source           : 'orchestrator-deployment-state-bridge',
                  services         : [],
                  bridgeDiagnostics: null,
                  recoveryRuns     : null,
                  selfHeal         : null,
                  tenantRepoSync   : null
              };

        await writeDeploymentStateSnapshot({filePath, snapshot});

        await expect(readDeploymentStateSnapshot({filePath, now: 1710000000100})).resolves.toMatchObject({
            ok               : false,
            status           : 'degraded',
            reason           : 'snapshot-producer-metadata-missing',
            schemaDiagnostics: {
                status                 : 'degraded',
                producerMetadataPresent: false,
                missingSections        : []
            }
        });
    });

    test('degrades fresh snapshots missing current top-level sections (#14408)', async () => {
        const dir      = await fs.mkdtemp(path.join(os.tmpdir(), 'deployment-state-bridge-')),
              filePath = path.join(dir, 'snapshot.json'),
              snapshot = {
                  schemaVersion: 1,
                  recordType   : 'deployment-state-snapshot',
                  generatedAt  : 1710000000000,
                  source       : 'orchestrator-deployment-state-bridge',
                  producer     : {
                      name         : 'orchestrator-deployment-state-bridge',
                      schemaVersion: 1,
                      sections     : ['services']
                  },
                  services: []
              };

        await writeDeploymentStateSnapshot({filePath, snapshot});

        await expect(readDeploymentStateSnapshot({filePath, now: 1710000000100})).resolves.toMatchObject({
            ok               : false,
            status           : 'degraded',
            reason           : 'snapshot-section-missing',
            schemaDiagnostics: {
                status         : 'degraded',
                missingSections: expect.arrayContaining(['bridgeDiagnostics', 'recoveryRuns', 'selfHeal', 'tenantRepoSync'])
            }
        });
    });

    test('reports missing and stale snapshots explicitly', async () => {
        const dir      = await fs.mkdtemp(path.join(os.tmpdir(), 'deployment-state-bridge-')),
              filePath = path.join(dir, 'snapshot.json');

        await expect(readDeploymentStateSnapshot({filePath})).resolves.toMatchObject({
            ok    : false,
            status: 'unavailable',
            reason: 'snapshot-missing'
        });

        await writeDeploymentStateSnapshot({
            filePath,
            snapshot: createDeploymentStateSnapshot({generatedAt: 1000})
        });

        await expect(readDeploymentStateSnapshot({filePath, now: 10000, staleAfterMs: 1000})).resolves.toMatchObject({
            ok    : false,
            status: 'stale',
            reason: 'snapshot-stale'
        });
    });

    test('bounds log tails by UTF-8 bytes', () => {
        const bounded = boundUtf8Tail('0123456789', 4);

        expect(bounded).toEqual({
            text     : '6789',
            truncated: true,
            maxBytes : 4
        });
    });

    test('bounds log HEADS from the opposite end, cut on a line boundary (#17357)', () => {
        // The twin of the tail bound, and the contrast IS the test: same input, same cap, opposite
        // survivor. A tail keeps the end because that is where a death is written; a head keeps the
        // beginning because that is where a process reports what it decided, exactly once.
        expect(boundUtf8Tail('0123456789', 4).text).toBe('6789');
        expect(boundUtf8Head('0123456789', 4).text).toBe('0123');

        // Cuts back to the last complete line, which the tail deliberately does not: a truncated head
        // is read FORWARD by a human hunting a reported value, so a dangling half-line invites
        // misreading a number that was cut in two.
        const lines = boundUtf8Head('aaaa\nbbbb\ncccc\n', 7);

        expect(lines.text).toBe('aaaa\n');
        expect(lines.truncated).toBe(true);

        // A single line longer than the whole budget still yields bytes rather than nothing — an
        // over-long line is evidence, and returning '' would read as "printed nothing".
        expect(boundUtf8Head('xxxxxxxxxx', 4)).toEqual({text: 'xxxx', truncated: true, maxBytes: 4});

        // Under the cap: untouched and not marked truncated, matching its twin.
        expect(boundUtf8Head('short\n', 1024)).toEqual({text: 'short\n', truncated: false, maxBytes: 1024});

        // Degenerate caps behave as the twin does rather than throwing.
        expect(boundUtf8Head('abc', 0)).toEqual({text: '', truncated: true, maxBytes: 0});
        expect(boundUtf8Head(null, 8)).toEqual({text: '', truncated: false, maxBytes: 8});
    });

    test('the multi-byte guarantee holds on the NO-NEWLINE branch too (#17371)', () => {
        // The JSDoc claimed cutting to a line boundary removes the split-character case "for free".
        // True — when there IS a newline inside the cap. A single line longer than the budget takes
        // the byte cut instead, and that is the branch this covers: exactly the shape a one-enormous-
        // line head has, where a U+FFFD can land inside a reported value a human is reading forward.
        const euro = '€'.repeat(10);                       // 3 bytes each, 30 total

        // Cap of 8 lands mid-character (8 = 2 chars + 2 bytes of a third).
        const cut = boundUtf8Head(euro, 8);

        expect(cut.truncated).toBe(true);
        expect(cut.text).toBe('€€');
        expect(cut.text).not.toContain('�');
        // The decoder withholds the partial sequence rather than emitting it, so the result is
        // SHORTER than the cap. A byte-exact cut would have been 8 bytes ending in a broken char.
        expect(Buffer.byteLength(cut.text, 'utf8')).toBe(6);

        // The newline branch is unaffected — the guarantee it always had still holds.
        const withNewline = boundUtf8Head(`€€\n${euro}`, 8);

        expect(withNewline.text).toBe('€€\n');

        // A clean boundary is not trimmed back: an exact multiple keeps every whole character.
        expect(boundUtf8Head(euro, 9).text).toBe('€€€');
    });
});

test.describe('#17049 — heavyMaintenanceStarvation snapshot section', () => {
    test('tolerated-absent: omitted when null/undefined, carried verbatim when present', () => {
        expect('heavyMaintenanceStarvation' in createDeploymentStateSnapshot({})).toBe(false);
        expect('heavyMaintenanceStarvation' in createDeploymentStateSnapshot({heavyMaintenanceStarvation: null})).toBe(false);

        const block = {taskName: 'heavy-maintenance-starvation-watchdog', posture: 'degraded', breaches: []};
        expect(createDeploymentStateSnapshot({heavyMaintenanceStarvation: block}).heavyMaintenanceStarvation).toEqual(block);
    });

    test('the section is REGISTERED: producer metadata declares it and sanitization preserves the declaration', () => {
        // An emitted-but-undeclared section is wire-format drift: the producer cannot claim it and
        // sanitizeProducerMetadata() strips it, so consumers can never trust its presence. The
        // default producer metadata must therefore carry the section name end-to-end.
        const snapshot = createDeploymentStateSnapshot({
            heavyMaintenanceStarvation: {taskName: 'heavy-maintenance-starvation-watchdog', posture: 'healthy', breaches: []}
        });

        expect(snapshot.producer.sections).toContain('heavyMaintenanceStarvation');
        expect(snapshot.producer.sections).toContain('maintenance');
    });
});
