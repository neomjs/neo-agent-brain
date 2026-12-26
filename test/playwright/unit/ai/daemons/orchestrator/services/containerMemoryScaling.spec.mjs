import {test, expect} from '@playwright/test';

import {
    WORKING_SET_BUCKET_MS,
    deriveWorkingSetBucketRetentionCap,
    describeMemoryDownscaleWindowReachability,
    evaluateCeilingDirectionCooldown,
    evaluateMemoryOverprovisioning,
    inspectHeavyMaintenanceDownscaleGate,
    recordWorkingSetObservation
} from '../../../../../../../ai/daemons/orchestrator/services/containerMemoryScaling.mjs';

const GIB     = 1024 ** 3,
      MIN_MS  = 60 * 1000,
      HOUR_MS = 60 * MIN_MS;

function statsSample(usage, limit = 16 * GIB, inactiveFile = 0) {
    return {
        memory_stats: {usage, limit, stats: {inactive_file: inactiveFile}}
    };
}

function buildContiguousBuckets({
    containerId = 'c-1',
    memoryLimitBytes = 16 * GIB,
    usageBytes = 2 * GIB,
    inactiveFileBytes = 0,
    startMs = 0,
    endMs = 26 * HOUR_MS,
    windowMs = 26 * HOUR_MS,
    stepMs = WORKING_SET_BUCKET_MS,
    skipBucket = null,
    overrideAt = null
} = {}) {
    let buckets = [];

    for (let ts = startMs; ts <= endMs; ts += stepMs) {
        const bucketIdx = Math.floor(ts / WORKING_SET_BUCKET_MS);
        if (typeof skipBucket === 'function' && skipBucket(bucketIdx, ts)) continue;

        const override = typeof overrideAt === 'function' ? overrideAt(ts, bucketIdx) : null;
        buckets = recordWorkingSetObservation({
            buckets,
            stats           : statsSample(
                override?.usageBytes ?? usageBytes,
                memoryLimitBytes,
                override?.inactiveFileBytes ?? inactiveFileBytes
            ),
            observedAt      : ts,
            containerId,
            memoryLimitBytes,
            windowMs
        });
    }

    return buckets;
}

test.describe('containerMemoryScaling helpers (#2172)', () => {
    test('recordWorkingSetObservation preserves peak working set (excluding inactive_file), dynamically sizes retention, and resets on ceiling or container change', () => {
        const windowMs = 26 * HOUR_MS;
        let   buckets  = [];

        // Dynamic retention scales with configured window (>24h is never truncated at 256 buckets = 21.3h).
        expect(deriveWorkingSetBucketRetentionCap(26 * HOUR_MS)).toBe(316);
        expect(deriveWorkingSetBucketRetentionCap(48 * HOUR_MS)).toBe(580);

        // Two observations in the same 5m bucket: second has higher working set (3 GiB vs 1 GiB) -> peak preserved.
        buckets = recordWorkingSetObservation({
            buckets,
            stats           : statsSample(5 * GIB, 16 * GIB, 4 * GIB), // working set = 1 GiB
            observedAt      : 1_000,
            containerId     : 'c-1',
            memoryLimitBytes: 16 * GIB,
            windowMs
        });
        buckets = recordWorkingSetObservation({
            buckets,
            stats           : statsSample(9 * GIB, 16 * GIB, 6 * GIB), // working set = 3 GiB
            observedAt      : 31_000,
            containerId     : 'c-1',
            memoryLimitBytes: 16 * GIB,
            windowMs
        });

        expect(buckets).toHaveLength(1);
        expect(buckets[0]).toMatchObject({
            containerId        : 'c-1',
            memoryLimitBytes   : 16 * GIB,
            firstObservedAtMs  : 1_000,
            observedAtMs       : 31_000,
            peakWorkingSetBytes: 3 * GIB,
            sampleCount        : 2
        });

        // Full 26h stream retains all 313 buckets (not truncated at 256).
        const fullDay = buildContiguousBuckets({windowMs, startMs: 0, endMs: 26 * HOUR_MS});
        expect(fullDay.length).toBe(313);

        // Live memory ceiling change resets history immediately so pre-move samples cannot satisfy hysteresis.
        buckets = recordWorkingSetObservation({
            buckets         : fullDay,
            stats           : statsSample(2 * GIB, 12 * GIB, 0),
            observedAt      : 26 * HOUR_MS + 30_000,
            containerId     : 'c-1',
            memoryLimitBytes: 12 * GIB,
            windowMs
        });
        expect(buckets).toHaveLength(1);
        expect(buckets[0].memoryLimitBytes).toBe(12 * GIB);

        // Container incarnation change also resets history immediately.
        buckets = recordWorkingSetObservation({
            buckets,
            stats           : statsSample(2 * GIB, 12 * GIB, 0),
            observedAt      : 26 * HOUR_MS + 60_000,
            containerId     : 'c-2',
            memoryLimitBytes: 12 * GIB,
            windowMs
        });
        expect(buckets).toHaveLength(1);
        expect(buckets[0].containerId).toBe('c-2');
    });

    test('RA-1: watched window refuses sparse samples (>window apart) and missing middle bucket holes', () => {
        const windowMs = 26 * HOUR_MS,
              inspect  = {State: {Status: 'running'}, HostConfig: {Memory: 16 * GIB}};

        // (a) Two samples 26h apart (and two samples 6h apart against a 6h window) MUST NOT lower.
        const sparse26h = [
            {containerId: 'c-1', memoryLimitBytes: 16 * GIB, bucketIndex: 0, firstObservedAtMs: 0, observedAtMs: 0, peakWorkingSetBytes: 2 * GIB},
            {containerId: 'c-1', memoryLimitBytes: 16 * GIB, bucketIndex: 312, firstObservedAtMs: 26 * HOUR_MS, observedAtMs: 26 * HOUR_MS, peakWorkingSetBytes: 2 * GIB}
        ];
        expect(evaluateMemoryOverprovisioning({
            serviceKey             : 'chroma',
            inspect,
            memoryWorkingSetSamples: sparse26h,
            runtimeContainerId     : 'c-1',
            lowWatermarkPercent    : 40,
            hysteresisWindowMs     : windowMs
        })).toBeNull();

        const sparse6h = [
            {containerId: 'c-1', memoryLimitBytes: 16 * GIB, bucketIndex: 0, firstObservedAtMs: 0, observedAtMs: 0, peakWorkingSetBytes: 2 * GIB},
            {containerId: 'c-1', memoryLimitBytes: 16 * GIB, bucketIndex: 72, firstObservedAtMs: 6 * HOUR_MS, observedAtMs: 6 * HOUR_MS, peakWorkingSetBytes: 2 * GIB}
        ];
        expect(evaluateMemoryOverprovisioning({
            serviceKey             : 'chroma',
            inspect,
            memoryWorkingSetSamples: sparse6h,
            runtimeContainerId     : 'c-1',
            lowWatermarkPercent    : 40,
            hysteresisWindowMs     : 6 * HOUR_MS
        })).toBeNull();

        // (b) A hole of missing buckets in the middle of the window MUST NOT lower.
        const withHole = buildContiguousBuckets({
            windowMs,
            startMs   : 0,
            endMs     : windowMs,
            skipBucket: bucketIdx => bucketIdx >= 150 && bucketIdx <= 152
        });
        expect(evaluateMemoryOverprovisioning({
            serviceKey             : 'chroma',
            inspect,
            memoryWorkingSetSamples: withHole,
            runtimeContainerId     : 'c-1',
            lowWatermarkPercent    : 40,
            hysteresisWindowMs     : windowMs
        })).toBeNull();

        // Single missing bucket in the middle also refuses.
        const withSingleHole = buildContiguousBuckets({
            windowMs,
            startMs   : 0,
            endMs     : windowMs,
            skipBucket: bucketIdx => bucketIdx === 100
        });
        expect(evaluateMemoryOverprovisioning({
            serviceKey             : 'chroma',
            inspect,
            memoryWorkingSetSamples: withSingleHole,
            runtimeContainerId     : 'c-1',
            lowWatermarkPercent    : 40,
            hysteresisWindowMs     : windowMs
        })).toBeNull();

        // Positive control: contiguous 26h bucket stream with zero holes admits downscale.
        const complete = buildContiguousBuckets({windowMs, startMs: 0, endMs: windowMs});
        const admitted = evaluateMemoryOverprovisioning({
            serviceKey             : 'chroma',
            inspect,
            memoryWorkingSetSamples: complete,
            runtimeContainerId     : 'c-1',
            lowWatermarkPercent    : 40,
            hysteresisWindowMs     : windowMs
        });
        expect(admitted).toMatchObject({
            knob                       : 'container-memory-ceiling',
            proposedMemoryLimitBytes   : 12 * GIB,
            observedPeakWorkingSetBytes: 2 * GIB,
            observedBucketCount        : 313,
            requiredBucketCount        : 313,
            downscaleAdmitted          : true
        });
    });

    test('RA-2: 3-day trace with a nightly 30-minute peak at 11 GiB (on 16 GiB ceiling) NEVER lowers and NEVER ping-pongs', () => {
        const windowMs         = 26 * HOUR_MS,
              totalDurationMs  = 72 * HOUR_MS,
              memoryLimitBytes = 16 * GIB,
              inspect          = {State: {Status: 'running'}, HostConfig: {Memory: memoryLimitBytes}};

        let buckets       = [],
            lowerTriggers = 0,
            peakBuckets   = 0;

        for (let ts = 0; ts <= totalDurationMs; ts += WORKING_SET_BUCKET_MS) {
            // Nightly 30-minute peak at 02:00..02:30 UTC every 24h (11 GiB working set on 16 GiB ceiling).
            const hourOfDay   = (ts % (24 * HOUR_MS)) / HOUR_MS,
                  inPeak      = hourOfDay >= 2 && hourOfDay < 2.5,
                  usageBytes  = inPeak ? 11 * GIB : 2 * GIB;

            if (inPeak) peakBuckets++;

            buckets = recordWorkingSetObservation({
                buckets,
                stats           : statsSample(usageBytes, memoryLimitBytes, 0),
                observedAt      : ts,
                containerId     : 'c-chroma',
                memoryLimitBytes,
                windowMs
            });

            const evaluation = evaluateMemoryOverprovisioning({
                serviceKey             : 'chroma',
                inspect,
                memoryWorkingSetSamples: buckets,
                runtimeContainerId     : 'c-chroma',
                lowWatermarkPercent    : 40,
                hysteresisWindowMs     : windowMs
            });

            if (evaluation !== null) lowerTriggers++;
        }

        expect(peakBuckets).toBeGreaterThanOrEqual(18);
        expect(lowerTriggers).toBe(0);
    });

    test('RA-2: describeMemoryDownscaleWindowReachability validates shipped defaults and rejects unreachable cadence/bounds', () => {
        expect(describeMemoryDownscaleWindowReachability({
            windowMs           : 26 * HOUR_MS,
            lowWatermarkPercent: 40,
            writeIntervalMs    : 30_000
        })).toMatchObject({reachable: true, reason: null, maxBuckets: 316});

        expect(describeMemoryDownscaleWindowReachability({
            windowMs           : 26 * HOUR_MS,
            lowWatermarkPercent: 40,
            writeIntervalMs    : 10 * MIN_MS // > 5m bucket width -> skips buckets!
        })).toMatchObject({reachable: false, reason: 'cadence-exceeds-bucket-width'});

        expect(describeMemoryDownscaleWindowReachability({
            windowMs           : 26 * HOUR_MS,
            lowWatermarkPercent: 0,
            writeIntervalMs    : 30_000
        })).toMatchObject({reachable: false, reason: 'invalid-low-watermark'});

        expect(describeMemoryDownscaleWindowReachability({
            windowMs           : 60_000, // < 5m bucket width
            lowWatermarkPercent: 40,
            writeIntervalMs    : 30_000
        })).toMatchObject({reachable: false, reason: 'invalid-hysteresis-window'});

        // Legacy 256-bucket cap would be unreachable for a 26h window!
        expect(describeMemoryDownscaleWindowReachability({
            windowMs           : 26 * HOUR_MS,
            lowWatermarkPercent: 40,
            writeIntervalMs    : 30_000,
            maxBuckets         : 256
        })).toMatchObject({reachable: false, reason: 'retention-cap-shorter-than-window'});
    });

    test('inspectHeavyMaintenanceDownscaleGate fails closed on active task, active lease, or inspection fault', () => {
        expect(inspectHeavyMaintenanceDownscaleGate({
            maintenanceBackpressureService: {getActiveHeavyMaintenanceTask: () => 'kbSync'},
            isHeavyMaintenanceLeaseActive : () => false
        })).toMatchObject({admitted: false, active: true, unreadable: false, reason: 'heavy-maintenance-task-active:kbSync'});

        expect(inspectHeavyMaintenanceDownscaleGate({
            maintenanceBackpressureService: {getActiveHeavyMaintenanceTask: () => null},
            isHeavyMaintenanceLeaseActive : () => true
        })).toMatchObject({admitted: false, active: true, unreadable: false, reason: 'heavy-maintenance-lease-active'});

        expect(inspectHeavyMaintenanceDownscaleGate({
            maintenanceBackpressureService: {getActiveHeavyMaintenanceTask: () => { throw new Error('boom'); }},
            isHeavyMaintenanceLeaseActive : () => false
        })).toMatchObject({admitted: false, active: true, unreadable: true});

        expect(inspectHeavyMaintenanceDownscaleGate({
            maintenanceBackpressureService: {getActiveHeavyMaintenanceTask: () => null},
            isHeavyMaintenanceLeaseActive : () => { throw new Error('corrupt lease'); }
        })).toMatchObject({admitted: false, active: true, unreadable: true});

        expect(inspectHeavyMaintenanceDownscaleGate({
            maintenanceBackpressureService: {getActiveHeavyMaintenanceTask: () => null},
            isHeavyMaintenanceLeaseActive : () => false
        })).toEqual({admitted: true, active: false, unreadable: false, reason: null});
    });

    test('RA-3: evaluateCeilingDirectionCooldown blocks lower-after-raise for cooldown using lastActionedAt, and admits raise-after-lower immediately', () => {
        const attempts = {
            'chroma:raise-ceiling': {
                lastStatus    : 'failed',
                lastAttemptAt : 100_000 + 2 * HOUR_MS,
                lastActionedAt: 100_000
            },
            'chroma:lower-ceiling': {
                lastStatus    : 'actioned',
                lastAttemptAt : 100_000 + 6 * HOUR_MS,
                lastActionedAt: 100_000 + 6 * HOUR_MS
            }
        };

        // Lower after raise within 6h -> blocked using lastActionedAt (failed attempt does not erase cooldown).
        expect(evaluateCeilingDirectionCooldown({
            attempts,
            serviceKey         : 'chroma',
            action             : 'lower-ceiling',
            now                : 100_000 + 3 * HOUR_MS,
            getAttemptKey      : ({serviceKey, action}) => `${serviceKey}:${action}`,
            downscaleCooldownMs: 6 * HOUR_MS
        })).toEqual({
            blocked     : true,
            backoffUntil: 100_000 + 6 * HOUR_MS,
            reasonCode  : 'ceiling-direction-cooldown-active'
        });

        // Lower after 6h cooldown expiry -> admitted.
        expect(evaluateCeilingDirectionCooldown({
            attempts,
            serviceKey         : 'chroma',
            action             : 'lower-ceiling',
            now                : 100_000 + 6 * HOUR_MS,
            getAttemptKey      : ({serviceKey, action}) => `${serviceKey}:${action}`,
            downscaleCooldownMs: 6 * HOUR_MS
        })).toEqual({blocked: false, backoffUntil: null, reasonCode: null});

        // Raise immediately (even 1ms!) after lower -> ALWAYS admitted with zero reverse cooldown.
        expect(evaluateCeilingDirectionCooldown({
            attempts,
            serviceKey         : 'chroma',
            action             : 'raise-ceiling',
            now                : 100_000 + 6 * HOUR_MS + 1,
            getAttemptKey      : ({serviceKey, action}) => `${serviceKey}:${action}`,
            downscaleCooldownMs: 6 * HOUR_MS
        })).toEqual({blocked: false, backoffUntil: null, reasonCode: null});
    });

    test('RA-4: missing required AiConfig-owned policy settings fail loudly instead of falling back to hidden defaults', () => {
        expect(() => recordWorkingSetObservation({
            buckets         : [],
            stats           : statsSample(2 * GIB),
            observedAt      : 1_000,
            containerId     : 'c-1',
            memoryLimitBytes: 16 * GIB
        })).toThrow(TypeError);

        expect(() => evaluateMemoryOverprovisioning({
            serviceKey        : 'chroma',
            inspect           : {HostConfig: {Memory: 16 * GIB}},
            runtimeContainerId: 'c-1',
            hysteresisWindowMs: 26 * HOUR_MS
        })).toThrow(TypeError);

        expect(() => evaluateMemoryOverprovisioning({
            serviceKey         : 'chroma',
            inspect            : {HostConfig: {Memory: 16 * GIB}},
            runtimeContainerId : 'c-1',
            lowWatermarkPercent: 40
        })).toThrow(TypeError);

        expect(() => evaluateCeilingDirectionCooldown({
            attempts     : {},
            serviceKey   : 'chroma',
            action       : 'lower-ceiling',
            now          : 100_000,
            getAttemptKey: ({serviceKey, action}) => `${serviceKey}:${action}`
        })).toThrow(TypeError);
    });
});
