import {test, expect}                                    from '@playwright/test';
import Neo                                               from 'neo.mjs/src/Neo.mjs';
import * as core                                         from 'neo.mjs/src/core/_export.mjs';
import {DataIntegrityDiagnosisService}                   from '../../../../../../../ai/daemons/orchestrator/services/DataIntegrityDiagnosisService.mjs';
import {decideSystemicCircuit, foldSystemicCircuitState} from '../../../../../../../ai/services/memory-core/helpers/healSystemicCircuit.mjs';

const OBSERVED_AT = 1710000000000;

/**
 * Records every actuator surface reached so a test can assert SELF-HEAL behavior: `applyHeal` is the only
 * sink — there is no `escalateDiagnosis`/operator path by construction.
 */
function fakeActuator({failOn = null} = {}) {
    const calls = {applyHeal: []};

    return {
        calls,
        async applyHeal({action, collection, evidence, now}) {
            calls.applyHeal.push({action, collection, evidence, now});
            if (failOn && failOn === collection) {
                throw new Error(`heal failed for ${collection}`);
            }
            return {status: 'healed', action};
        }
    };
}

/** A clean per-collection evidence row. */
function clean(collection = 'neo-agent-memory') {
    return {collection, rowCount: 1000};
}

/** A WAL-stall row: metadata-without-vector, documents intact → autonomous re-embed-missing. */
function walStall(collection = 'neo-agent-memory') {
    return {collection, rowCount: 1000, missingFromVectorCount: 200, documentsPresentCount: 200};
}

function createService(config = {}) {
    return Neo.create(DataIntegrityDiagnosisService, {
        serviceId: 'memory-core',
        nowFn    : () => OBSERVED_AT,
        ...config
    });
}

test.describe('Neo.ai.daemons.services.DataIntegrityDiagnosisService', () => {
    test('clean evidence → clean decision, nothing healed', async () => {
        const actuator = fakeActuator(),
              service  = createService({
                  evidenceGatherer: async () => [clean()],
                  recoveryActuator: actuator
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision).toMatchObject({
            recordType: 'data-integrity-self-heal-decision',
            serviceId : 'memory-core',
            observedAt: OBSERVED_AT,
            status    : 'clean'
        });
        expect(decision.heals).toHaveLength(0);
        expect(actuator.calls.applyHeal).toHaveLength(0);
    });

    test('WAL-stall → routes an autonomous re-embed-missing heal to applyHeal (no escalate)', async () => {
        const actuator = fakeActuator(),
              service  = createService({
                  evidenceGatherer: async () => [walStall()],
                  recoveryActuator: actuator
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('healed');
        expect(decision.heals).toHaveLength(1);
        expect(decision.heals[0]).toMatchObject({collection: 'neo-agent-memory', action: 're-embed-missing', mode: 'wal-stall'});
        expect(actuator.calls.applyHeal).toHaveLength(1);
        expect(actuator.calls.applyHeal[0]).toMatchObject({action: 're-embed-missing', collection: 'neo-agent-memory', now: OBSERVED_AT});
        expect(actuator.calls.applyHeal[0].evidence).toMatchObject({missingFromVectorCount: 200, documentsPresentCount: 200});
    });

    test('wipe (docs gone) → quarantine; systemic mismatch → freeze (never mass re-embed)', async () => {
        const actuator = fakeActuator(),
              service  = createService({
                  evidenceGatherer: async () => [
                      {collection: 'neo-agent-memory',   rowCount: 1000, missingFromVectorCount: 200, documentsPresentCount: 0},
                      {collection: 'neo-agent-sessions', rowCount: 1000, mismatchedVectorCount: 900}
                  ],
                  recoveryActuator: actuator
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('healed');
        const actions = decision.heals.map(h => h.action);
        expect(actions).toContain('quarantine');
        expect(actions).toContain('freeze');
        expect(actuator.calls.applyHeal).toHaveLength(2);
    });

    test('probe-unavailable: a failing gatherer heals NOTHING (failed probe ≠ corruption signal)', async () => {
        const actuator = fakeActuator(),
              service  = createService({
                  evidenceGatherer: async () => { throw new Error('Chroma unreachable'); },
                  recoveryActuator: actuator
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision).toMatchObject({status: 'probe-unavailable', probeError: 'Chroma unreachable'});
        expect(decision.heals).toHaveLength(0);
        expect(actuator.calls.applyHeal).toHaveLength(0);
    });

    test('a single heal failure is recorded, not thrown — the cycle still heals the other collections', async () => {
        const actuator = fakeActuator({failOn: 'neo-agent-memory'}),
              service  = createService({
                  evidenceGatherer: async () => [walStall('neo-agent-memory'), walStall('neo-agent-sessions')],
                  recoveryActuator: actuator
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('unresolved');
        expect(decision.heals).toHaveLength(2);
        const memHeal = decision.heals.find(h => h.collection === 'neo-agent-memory');
        expect(memHeal.outcome).toMatchObject({status: 'failed'});
        const sessHeal = decision.heals.find(h => h.collection === 'neo-agent-sessions');
        expect(sessHeal.outcome).toMatchObject({status: 'healed'});
    });

    test('INVARIANT: the runner reaches applyHeal ONLY — there is no escalate/operator sink', async () => {
        const actuator = fakeActuator(),
              service  = createService({
                  evidenceGatherer: async () => [walStall()],
                  recoveryActuator: actuator
              });

        await service.gatherAndDiagnose();

        // The fake actuator exposes no escalateDiagnosis; the runner must only ever call applyHeal.
        expect(typeof actuator.escalateDiagnosis).toBe('undefined');
        expect(actuator.calls.applyHeal).toHaveLength(1);
    });

    test('threads the injected clock into every heal call', async () => {
        const actuator = fakeActuator(),
              service  = createService({
                  evidenceGatherer: async () => [walStall()],
                  recoveryActuator: actuator
              });

        await service.gatherAndDiagnose();

        expect(actuator.calls.applyHeal[0].now).toBe(OBSERVED_AT);
    });

    test('fail-closed: a missing evidenceGatherer throws', async () => {
        const service = createService({recoveryActuator: fakeActuator()});

        await expect(service.gatherAndDiagnose()).rejects.toThrow(/evidenceGatherer is required/);
    });

    test('fail-closed: a recoveryActuator without applyHeal throws', async () => {
        const service = createService({
            evidenceGatherer: async () => [clean()],
            recoveryActuator: {}
        });

        await expect(service.gatherAndDiagnose()).rejects.toThrow(/recoveryActuator with applyHeal/);
    });

    test('reversibility: a clean re-audit lifts a prior serving fence (terminalAction none → un-quarantine)', async () => {
        const lifted  = [],
              service = createService({
                  evidenceGatherer: async () => [clean('neo-agent-memory')],
                  recoveryActuator: fakeActuator(),
                  liftQuarantine  : async collection => { lifted.push(collection); return true; } // simulate: was fenced, now clean
              });

        const decision = await service.gatherAndDiagnose();

        expect(lifted).toEqual(['neo-agent-memory']);                                             // the clean re-audit probed the fence
        expect(decision.heals).toContainEqual(expect.objectContaining({
            collection: 'neo-agent-memory', action: 'unquarantine', outcome: {status: 'unquarantined'}
        }));
    });

    test('reversibility: a clean collection that was never fenced records NO un-quarantine (no spurious heal)', async () => {
        const service = createService({
            evidenceGatherer: async () => [clean('neo-agent-memory')],
            recoveryActuator: fakeActuator(),
            liftQuarantine  : async () => false                                                   // not fenced → no-op
        });

        const decision = await service.gatherAndDiagnose();

        expect(decision.heals).toHaveLength(0);                                                   // nothing fenced → nothing recorded
    });

    test('reversibility: a lift that fails is recorded, and the other collections still come back (#3037)', async () => {
        const service = createService({
            evidenceGatherer: async () => [clean('neo-agent-memory'), clean('neo-agent-sessions')],
            recoveryActuator: fakeActuator(),
            liftQuarantine  : async collection => {
                if (collection === 'neo-agent-memory') throw new Error('freeze records unreadable');
                return true;
            }
        });

        expect((await service.gatherAndDiagnose()).heals.map(({collection, outcome}) => [collection, outcome])).toEqual([
            ['neo-agent-memory',   {status: 'failed', error: 'freeze records unreadable'}],
            ['neo-agent-sessions', {status: 'unquarantined'}]
        ]);
    });

    test('systemic circuit TRIPPED → suppresses every heal + records circuit-open (no mass-heal storm)', async () => {
        const actuator = fakeActuator(),
              events   = [],
              service  = createService({
                  evidenceGatherer   : async () => [walStall('neo-agent-memory'), walStall('neo-agent-sessions')],
                  recoveryActuator   : actuator,
                  systemicCircuitGate: async () => ({open: true, status: 'tripped', reason: '3 distinct collections failing an embedder outage'}),
                  recordCircuitEvent : async event => { events.push(event); }
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('circuit-open');
        expect(decision.heals).toHaveLength(0);                          // the per-collection storm was suppressed
        expect(actuator.calls.applyHeal).toHaveLength(0);                // NOTHING hammered the dead embedder
        expect(events).toContainEqual(expect.objectContaining({type: 'circuit-open'}));
    });

    test('circuit riding-out (circuit-open) → suppresses, but does NOT re-record (only the fresh trip opens)', async () => {
        const events  = [],
              service = createService({
                  evidenceGatherer   : async () => [walStall()],
                  recoveryActuator   : fakeActuator(),
                  systemicCircuitGate: async () => ({open: true, status: 'circuit-open', reason: 'riding out the suppression window'}),
                  recordCircuitEvent : async event => { events.push(event); }
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('circuit-open');
        expect(events).toHaveLength(0);                                  // riding-out is not a fresh trip
    });

    test('a half-open failure refreshes the cooldown at the observation time', async () => {
        const events  = [],
              service = createService({
                  evidenceGatherer   : async () => [walStall(), walStall('next')],
                  recoveryActuator   : fakeActuator({failOn: 'neo-agent-memory'}),
                  systemicCircuitGate: async () => ({open: false, status: 'half-open-probe'}),
                  recordCircuitEvent : event => events.push(event)
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision.heals).toHaveLength(1);
        expect(events).toEqual([expect.objectContaining({type: 'circuit-open', at: OBSERVED_AT})]);
    });

    for (const [label, row, status] of [
        ['clean audit', clean(), null],
        ['containment', {collection: 'kb', countRegressed: true}, 'quarantined'],
        ['freeze', {collection: 'kb', mismatchedVectorCount: 1}, 'frozen']
    ]) {
        test(`half-open circuit closes after a successful ${label}`, async () => {
            const events  = [],
                  service = createService({
                      evidenceGatherer   : async () => [row],
                      recoveryActuator   : {applyHeal: () => ({status})},
                      systemicCircuitGate: async () => ({open: false, status: 'half-open-probe'}),
                      recordCircuitEvent : event => events.push(event)
                  });

            expect((await service.gatherAndDiagnose()).heals).toHaveLength(status ? 1 : 0);
            expect(events.map(e => e.type)).toEqual(['circuit-close']);
        });
    }

    for (const status of ['deferred', 'unsafe-input', 'thrash-cooldown', 'rate-limited', 'no-op', 'unknown-action', 'unexpected', null]) {
        test(`half-open ${status ?? 'absent'} outcome retains one trial despite an independent fence lift`, async () => {
            const bounds  = {systemicThreshold: 3, windowMs: 60_000, openDurationMs: 60_000},
                  events  = [{type: 'circuit-open', at: OBSERVED_AT - bounds.openDurationMs}],
                  kb      = {collection: 'kb', sizeAnomaly: true},
                  peer    = walStall('next'),
                  retry   = fakeActuator(),
                  sweeps  = [[clean(), kb, peer], [kb, clean(), peer], [walStall(), peer]],
                  service = createService({
                      evidenceGatherer   : async () => sweeps.shift(),
                      liftQuarantine     : async () => true,
                      recoveryActuator   : {applyHeal: args => args.action === 'defrag' ? status && {status} : retry.applyHeal(args)},
                      systemicCircuitGate: ({now}) => decideSystemicCircuit({
                          ...foldSystemicCircuitState(events, {now, windowMs: bounds.windowMs}), now, bounds
                      }),
                      recordCircuitEvent : event => events.push(event)
                  });

            for (const order of [['unquarantine', 'defrag'], ['defrag', 'unquarantine']]) {
                const decision = await service.gatherAndDiagnose();

                expect(decision.heals.map(heal => heal.action)).toEqual(order);
                expect(decision.heals.find(heal => heal.action === 'defrag').outcome?.status ?? null).toBe(status);
                expect(events).toHaveLength(1);
            }

            const next = await service.gatherAndDiagnose({observedAt: OBSERVED_AT + 1});

            expect(next.status).toBe('healed');
            expect(next.heals).toHaveLength(1);
            expect(retry.calls.applyHeal).toHaveLength(1);
            expect(events.map(e => e.type)).toEqual(['circuit-open', 'circuit-close']);
        });
    }

    test('circuit CLOSED → proceeds normally (heals run, no circuit event recorded)', async () => {
        const actuator = fakeActuator(),
              events   = [],
              service  = createService({
                  evidenceGatherer   : async () => [walStall()],
                  recoveryActuator   : actuator,
                  systemicCircuitGate: async () => ({open: false, status: 'closed', reason: 'not systemic'}),
                  recordCircuitEvent : async event => { events.push(event); }
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('healed');
        expect(actuator.calls.applyHeal).toHaveLength(1);
        expect(events).toHaveLength(0);
    });

    test('surfaces a chronic unsafe-input mis-wire in the decision (observability only — does not gate)', async () => {
        const service = createService({
            evidenceGatherer          : async () => [clean()],
            recoveryActuator          : fakeActuator(),
            chronicUnsafeInputDetector: async () => [{action: 're-embed-missing', collection: 'neo-agent-memory', count: 7}]
        });

        const decision = await service.gatherAndDiagnose();

        expect(decision.chronicUnsafeInput).toEqual([{action: 're-embed-missing', collection: 'neo-agent-memory', count: 7}]);
        expect(decision.status).toBe('clean'); // observability only — the detector does NOT change the heal status
    });

    test('no chronic detector wired → decision.chronicUnsafeInput defaults to []', async () => {
        const service  = createService({evidenceGatherer: async () => [clean()], recoveryActuator: fakeActuator()}),
              decision = await service.gatherAndDiagnose();

        expect(decision.chronicUnsafeInput).toEqual([]);
    });

    test('accepts {rows, probes} envelope from evidenceGatherer and preserves per-probe status on decision (#1434)', async () => {
        const actuator = fakeActuator(),
              probes   = {
                  coverage      : {status: 'probe-unavailable', probeError: 'spawn sqlite3 ENOENT'},
                  kbDeadElements: {status: 'bloated', collection: 'neo-knowledge-base', hnswOccupancy: 253_743, liveCount: 86_560}
              },
              service  = createService({
                  evidenceGatherer: async () => ({
                      rows: [{collection: 'neo-knowledge-base', rowCount: 86_560, sizeAnomaly: true}],
                      probes
                  }),
                  recoveryActuator: actuator
              }),
              decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('healed');
        expect(decision.probes).toEqual(probes);
        expect(actuator.calls.applyHeal).toEqual([
            expect.objectContaining({action: 'defrag', collection: 'neo-knowledge-base', now: OBSERVED_AT})
        ]);
    });

    test('deferred actionable heal stays visibly unresolved (never healed), preserves serving fence, and never closes half-open circuit (#3047)', async () => {
        const events = [],
              lifts  = [],
              service = createService({
                  evidenceGatherer   : async () => [
                      {collection: 'neo-agent-memory', rowCount: 4, mismatchedVectorCount: 1, dimensionSampledCount: 4}
                  ],
                  liftQuarantine     : async collection => { lifts.push(collection); return true; },
                  systemicCircuitGate: async () => ({open: false, status: 'half-open-probe'}),
                  recordCircuitEvent : async event => { events.push(event.type); },
                  recoveryActuator   : {
                      async applyHeal({action, collection}) {
                          return {action, collection, status: 'deferred', detail: `no heal operation wired for '${action}'`, healedAt: OBSERVED_AT};
                      }
                  }
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('deferred');
        expect(decision.status).not.toBe('healed');
        expect(decision.classifications).toEqual([
            expect.objectContaining({collection: 'neo-agent-memory', mode: 'dimension-targeted', terminalAction: 're-embed-rows'})
        ]);
        expect(decision.heals).toEqual([
            expect.objectContaining({collection: 'neo-agent-memory', action: 're-embed-rows', outcome: expect.objectContaining({status: 'deferred'})})
        ]);
        expect(lifts).toEqual([]);
        expect(events).toEqual([]);
    });

    test('all-failed or gate-held actionable heals report unresolved rather than healed (#3047)', async () => {
        const service = createService({
            evidenceGatherer: async () => [walStall()],
            recoveryActuator: {
                async applyHeal({action, collection}) {
                    return {action, collection, status: 'rate-limited', detail: 'rate limit hit', healedAt: OBSERVED_AT};
                }
            }
        });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('unresolved');
        expect(decision.status).not.toBe('healed');
    });

    test('preserves containment via fallback quarantine when confirmed repair is deferred/failed without masking unresolved status', async () => {
        const calls   = [],
              service = createService({
                  evidenceGatherer: async () => [
                      {collection: 'neo-agent-memory', rowCount: 4, mismatchedVectorCount: 1, dimensionSampledCount: 4}
                  ],
                  recoveryActuator: {
                      async applyHeal(req) {
                          calls.push(req);
                          if (req.action === 'quarantine') {
                              return {action: 'quarantine', collection: req.collection, status: 'quarantined', healedAt: OBSERVED_AT};
                          }
                          return {action: req.action, collection: req.collection, status: 'deferred', healedAt: OBSERVED_AT};
                      }
                  }
              });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('deferred');
        expect(decision.classifications).toEqual([
            expect.objectContaining({collection: 'neo-agent-memory', mode: 'dimension-targeted', terminalAction: 're-embed-rows'})
        ]);
        expect(calls.map(c => c.action)).toEqual(['re-embed-rows', 'quarantine']);
        expect(decision.heals).toEqual([
            expect.objectContaining({
                collection : 'neo-agent-memory',
                action     : 're-embed-rows',
                mode       : 'dimension-targeted',
                outcome    : expect.objectContaining({status: 'deferred'}),
                containment: expect.objectContaining({action: 'quarantine', status: 'quarantined'})
            })
        ]);
    });

    test('preserves unresolved aggregate status when 1/4 targeted is deferred alongside a quarantined sibling', async () => {
        const service = createService({
            evidenceGatherer: async () => [
                {collection: 'neo-agent-memory',   rowCount: 4, mismatchedVectorCount: 1, dimensionSampledCount: 4},
                {collection: 'neo-agent-sessions', rowCount: 4, missingFromVectorCount: 4, documentsPresentCount: 0, documentsAbsentCount: 4, documentsVerifiedCount: 4, documentPresenceComplete: true}
            ],
            recoveryActuator: {
                async applyHeal({action, collection}) {
                    if (action === 're-embed-rows') {
                        return {action, collection, status: 'deferred', healedAt: OBSERVED_AT};
                    }
                    return {action, collection, status: 'quarantined', healedAt: OBSERVED_AT};
                }
            }
        });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('deferred');
        expect(decision.status).not.toBe('healed');
        expect(decision.heals.map(h => [h.collection, h.action, h.outcome.status])).toEqual([
            ['neo-agent-memory',   're-embed-rows', 'deferred'],
            ['neo-agent-sessions', 'quarantine',    'quarantined']
        ]);
    });

    test('never reports clean alongside an unavailable dimension probe when no verified row exists', async () => {
        const service = createService({
            evidenceGatherer: async () => ({
                rows  : [],
                probes: {
                    coverage        : {status: 'ok'},
                    dimensions      : {status: 'probe-unavailable', probeError: 'neo-agent-memory: incomplete-response', incompleteCollections: ['neo-agent-memory']},
                    documentPresence: {status: 'ok'},
                    kbDeadElements  : {status: 'clean'}
                }
            }),
            recoveryActuator: fakeActuator()
        });

        const decision = await service.gatherAndDiagnose();

        expect(decision.status).toBe('probe-unavailable');
        expect(decision.status).not.toBe('clean');
        expect(decision.probes.dimensions.status).toBe('probe-unavailable');
    });
});
