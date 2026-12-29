import {test, expect} from '@playwright/test';

import {
    RECOVERY_KNOBS,
    isKnownKnob,
    knobEnvBindings,
    knobLeafPaths,
    knobRequiredContext,
    selectAutomaticKnobTransaction,
    validateKnobTransaction
} from '../../../../../../../ai/services/memory-core/helpers/recoveryKnobRegistry.mjs';
import {
    SERVICE_NON_HEAP_MB,
    totalServiceNonHeapMb
} from '../../../../../../../ai/services/shared/serviceNonHeapMb.mjs';

const MIB = 1024 * 1024;

const HEAP_KNOBS = [
    {
        knob          : 'kb-server-heap-ceiling',
        serviceKey    : 'kb-server',
        leafPath      : 'deploy.kbServer.heapCeilingMb',
        env           : 'NEO_KB_SERVER_HEAP_MB',
        liveLimitKey  : 'runtime.kb-server.liveMemoryLimitBytes',
        declaredKey   : 'runtime.kb-server.declaredHeapCeilingMb',
        defaultLimitMb: 1536,
        nonHeapMb     : 316,
        maxAdmittedMb : 1220,
        firstRefusedMb: 1221,
        typicalRaiseMb: 1152
    },
    {
        knob          : 'mc-server-heap-ceiling',
        serviceKey    : 'mc-server',
        leafPath      : 'deploy.mcServer.heapCeilingMb',
        env           : 'NEO_MC_SERVER_HEAP_MB',
        liveLimitKey  : 'runtime.mc-server.liveMemoryLimitBytes',
        declaredKey   : 'runtime.mc-server.declaredHeapCeilingMb',
        defaultLimitMb: 2048,
        nonHeapMb     : 473,
        maxAdmittedMb : 1575,
        firstRefusedMb: 1576,
        typicalRaiseMb: 1280
    }
];

test.describe('serviceNonHeapMb — shared measured non-heap RSS table (#2993)', () => {
    test('exports frozen measured non-heap components and exact totals for API servers', () => {
        expect(Object.isFrozen(SERVICE_NON_HEAP_MB)).toBe(true);
        expect(Object.isFrozen(SERVICE_NON_HEAP_MB['kb-server'])).toBe(true);
        expect(Object.isFrozen(SERVICE_NON_HEAP_MB['mc-server'])).toBe(true);
        expect(Object.isFrozen(SERVICE_NON_HEAP_MB['fleet-server'])).toBe(true);

        expect(totalServiceNonHeapMb('kb-server')).toBe(316);
        expect(totalServiceNonHeapMb('mc-server')).toBe(473);
        expect(totalServiceNonHeapMb('fleet-server')).toBe(216);
        expect(totalServiceNonHeapMb('orchestrator')).toBeNull();
        expect(totalServiceNonHeapMb('chroma')).toBeNull();
        expect(totalServiceNonHeapMb('')).toBeNull();
        expect(totalServiceNonHeapMb(null)).toBeNull()
    })
});

test.describe('recoveryKnobRegistry — API server V8 heap ceiling knobs (#2993)', () => {
    for (const spec of HEAP_KNOBS) {
        const defaultContext = (overrides = {}) => ({
            [spec.liveLimitKey]: spec.defaultLimitMb * MIB,
            [spec.declaredKey] : 768,
            ...overrides
        });

        test.describe(spec.knob, () => {
            test('declares closed-set metadata, v8-heap resource, no fixed min/max, and no automatic selector', () => {
                const descriptor = RECOVERY_KNOBS[spec.knob];

                expect(isKnownKnob(spec.knob)).toBe(true);
                expect(Object.isFrozen(descriptor)).toBe(true);
                expect(Object.isFrozen(descriptor.leaves)).toBe(true);
                expect(descriptor.serviceKey).toBe(spec.serviceKey);
                expect(descriptor.selectAutomaticValues).toBeUndefined();
                expect(knobLeafPaths(spec.knob)).toEqual([spec.leafPath]);
                expect(knobEnvBindings(spec.knob)).toEqual([{path: spec.leafPath, env: spec.env}]);
                expect(knobRequiredContext(spec.knob)).toEqual([spec.liveLimitKey, spec.declaredKey]);

                const [leaf] = descriptor.leaves;

                expect(leaf).toEqual({
                    path    : spec.leafPath,
                    env     : spec.env,
                    role    : 'ceiling',
                    resource: 'v8-heap',
                    type    : 'number'
                });
                expect(leaf.min).toBeUndefined();
                expect(leaf.max).toBeUndefined();

                expect(selectAutomaticKnobTransaction({
                    knob   : spec.knob,
                    context: defaultContext()
                })).toEqual({
                    valid     : false,
                    values    : null,
                    violations: [`knob '${spec.knob}' has no automatic value-selection policy`]
                })
            });

            test('raise-not-lower accepts strict integer raises and refuses equal, lower, non-integer, or invalid values', () => {
                expect(validateKnobTransaction({
                    knob   : spec.knob,
                    values : {[spec.leafPath]: spec.typicalRaiseMb},
                    context: defaultContext()
                })).toEqual({valid: true, violations: []});

                for (const badProposed of [768, 512, 0, -256, 1024.5]) {
                    const result = validateKnobTransaction({
                        knob   : spec.knob,
                        values : {[spec.leafPath]: badProposed},
                        context: defaultContext()
                    });

                    expect(result.valid, `proposed=${badProposed}`).toBe(false);
                    expect(result.violations.some(v => v.includes('raise-not-lower')), `proposed=${badProposed}`).toBe(true)
                }

                for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, '1024', null]) {
                    const result = validateKnobTransaction({
                        knob   : spec.knob,
                        values : {[spec.leafPath]: nonFinite},
                        context: defaultContext()
                    });

                    expect(result.valid, `nonFinite=${String(nonFinite)}`).toBe(false);
                    expect(result.violations.some(v => v.includes('finite number')), `nonFinite=${String(nonFinite)}`).toBe(true)
                }
            });

            test('raise-not-lower refuses missing, null, unknown, or non-positive declared ceilings', () => {
                for (const badDeclared of [undefined, null, 'unknown', 0, -1, '768']) {
                    const context = defaultContext();

                    if (badDeclared === undefined) {
                        delete context[spec.declaredKey]
                    } else {
                        context[spec.declaredKey] = badDeclared
                    }

                    const result = validateKnobTransaction({
                        knob  : spec.knob,
                        values: {[spec.leafPath]: spec.typicalRaiseMb},
                        context
                    });

                    expect(result.valid, `declared=${JSON.stringify(badDeclared)}`).toBe(false)
                }
            });

            test(`headroom-for-non-heap-rss enforces exact boundary (${spec.maxAdmittedMb} accepted, ${spec.firstRefusedMb} refused at ${spec.defaultLimitMb} MiB)`, () => {
                expect(validateKnobTransaction({
                    knob   : spec.knob,
                    values : {[spec.leafPath]: spec.maxAdmittedMb},
                    context: defaultContext()
                })).toEqual({valid: true, violations: []});

                const over = validateKnobTransaction({
                    knob   : spec.knob,
                    values : {[spec.leafPath]: spec.firstRefusedMb},
                    context: defaultContext()
                });

                expect(over.valid).toBe(false);
                expect(over.violations.some(v => v.includes('headroom-for-non-heap-rss'))).toBe(true);

                // Dynamic upper bound: widening the live container limit admits higher raises with no registry edit.
                const widenedLimitMb = spec.defaultLimitMb + 512;

                expect(validateKnobTransaction({
                    knob   : spec.knob,
                    values : {[spec.leafPath]: widenedLimitMb - spec.nonHeapMb},
                    context: defaultContext({[spec.liveLimitKey]: widenedLimitMb * MIB})
                }).valid).toBe(true);

                expect(validateKnobTransaction({
                    knob   : spec.knob,
                    values : {[spec.leafPath]: widenedLimitMb - spec.nonHeapMb + 1},
                    context: defaultContext({[spec.liveLimitKey]: widenedLimitMb * MIB})
                }).valid).toBe(false)
            });

            test('headroom-for-non-heap-rss refuses missing, unlimited (0), or unreadable live memory limits', () => {
                for (const badLimit of [undefined, null, 0, -1, '2g']) {
                    const context = defaultContext();

                    if (badLimit === undefined) {
                        delete context[spec.liveLimitKey]
                    } else {
                        context[spec.liveLimitKey] = badLimit
                    }

                    const result = validateKnobTransaction({
                        knob  : spec.knob,
                        values: {[spec.leafPath]: spec.typicalRaiseMb},
                        context
                    });

                    expect(result.valid, `liveLimit=${JSON.stringify(badLimit)}`).toBe(false)
                }
            });

            test('matchesCurrentDeployment admits idempotent equality inside headroom and refuses shrunk containers or unknown bounds', () => {
                const {matchesCurrentDeployment} = RECOVERY_KNOBS[spec.knob];

                expect(matchesCurrentDeployment(
                    {[spec.leafPath]: spec.typicalRaiseMb},
                    defaultContext({[spec.declaredKey]: spec.typicalRaiseMb})
                )).toBe(true);

                expect(matchesCurrentDeployment(
                    {[spec.leafPath]: spec.maxAdmittedMb},
                    defaultContext({[spec.declaredKey]: spec.maxAdmittedMb})
                )).toBe(true);

                // Container limit shrunk below (proposed + nonHeapMb) MiB -> refuse idempotent match!
                expect(matchesCurrentDeployment(
                    {[spec.leafPath]: spec.maxAdmittedMb},
                    defaultContext({
                        [spec.declaredKey] : spec.maxAdmittedMb,
                        [spec.liveLimitKey]: (spec.defaultLimitMb - 1) * MIB
                    })
                )).toBe(false);

                // Different declared ceiling, unknown/missing declared, or unlimited container -> refuse.
                expect(matchesCurrentDeployment(
                    {[spec.leafPath]: spec.typicalRaiseMb},
                    defaultContext({[spec.declaredKey]: spec.typicalRaiseMb + 64})
                )).toBe(false);
                expect(matchesCurrentDeployment(
                    {[spec.leafPath]: spec.typicalRaiseMb},
                    defaultContext({[spec.declaredKey]: 'unknown'})
                )).toBe(false);
                expect(matchesCurrentDeployment(
                    {[spec.leafPath]: spec.typicalRaiseMb},
                    defaultContext({[spec.declaredKey]: null})
                )).toBe(false);
                expect(matchesCurrentDeployment(
                    {[spec.leafPath]: spec.typicalRaiseMb},
                    defaultContext({[spec.declaredKey]: spec.typicalRaiseMb, [spec.liveLimitKey]: 0})
                )).toBe(false)
            })
        })
    }
});
