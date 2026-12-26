import {test, expect} from '@playwright/test';

import {
    evaluateCeilingDirectionCooldown,
    inspectHeavyMaintenanceDownscaleGate,
    recordWorkingSetObservation
} from '../../../../../../../ai/daemons/orchestrator/services/containerMemoryScaling.mjs';

const GIB     = 1024 ** 3,
      MIN_MS  = 60 * 1000,
      HOUR_MS = 60 * MIN_MS;

test.describe('containerMemoryScaling helpers (#2172)', () => {
    test('recordWorkingSetObservation preserves peak working set (excluding inactive_file) and resets on ceiling or container change', () => {
        let buckets = [];

        const sample = (usage, inactiveFile = 0) => ({
            memory_stats: {usage, limit: 16 * GIB, stats: {inactive_file: inactiveFile}}
        });

        // Two observations in the same 5m bucket: second has higher working set (3 GiB vs 1 GiB) -> peak preserved.
        buckets = recordWorkingSetObservation({
            buckets,
            stats           : sample(5 * GIB, 4 * GIB), // working set = 1 GiB
            observedAt      : 1_000,
            containerId     : 'c-1',
            memoryLimitBytes: 16 * GIB
        });
        buckets = recordWorkingSetObservation({
            buckets,
            stats           : sample(9 * GIB, 6 * GIB), // working set = 3 GiB
            observedAt      : 31_000,
            containerId     : 'c-1',
            memoryLimitBytes: 16 * GIB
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

        // Next 5m bucket appends cleanly.
        buckets = recordWorkingSetObservation({
            buckets,
            stats           : sample(2 * GIB, 0),
            observedAt      : 6 * HOUR_MS + 1_000,
            containerId     : 'c-1',
            memoryLimitBytes: 16 * GIB
        });
        expect(buckets).toHaveLength(2);

        // Live memory ceiling change resets history immediately so pre-move samples cannot satisfy hysteresis.
        buckets = recordWorkingSetObservation({
            buckets,
            stats           : sample(2 * GIB, 0),
            observedAt      : 6 * HOUR_MS + 31_000,
            containerId     : 'c-1',
            memoryLimitBytes: 12 * GIB
        });
        expect(buckets).toHaveLength(1);
        expect(buckets[0].memoryLimitBytes).toBe(12 * GIB);

        // Container incarnation change also resets history immediately.
        buckets = recordWorkingSetObservation({
            buckets,
            stats           : sample(2 * GIB, 0),
            observedAt      : 6 * HOUR_MS + 61_000,
            containerId     : 'c-2',
            memoryLimitBytes: 12 * GIB
        });
        expect(buckets).toHaveLength(1);
        expect(buckets[0].containerId).toBe('c-2');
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

    test('evaluateCeilingDirectionCooldown uses lastActionedAt so a subsequent failed attempt cannot erase anti-oscillation cooldown', () => {
        const attempts = {
            'chroma:raise-ceiling': {
                lastStatus    : 'failed',
                lastAttemptAt : 100_000 + 2 * HOUR_MS,
                lastActionedAt: 100_000
            }
        };

        expect(evaluateCeilingDirectionCooldown({
            attempts,
            serviceKey                 : 'chroma',
            action                     : 'lower-ceiling',
            now                        : 100_000 + 3 * HOUR_MS,
            getAttemptKey              : ({serviceKey, action}) => `${serviceKey}:${action}`,
            downscaleCooldownMs        : 6 * HOUR_MS,
            upscaleAfterLowerCooldownMs: 15 * MIN_MS
        })).toEqual({
            blocked     : true,
            backoffUntil: 100_000 + 6 * HOUR_MS,
            reasonCode  : 'ceiling-direction-cooldown-active'
        });

        expect(evaluateCeilingDirectionCooldown({
            attempts,
            serviceKey                 : 'chroma',
            action                     : 'lower-ceiling',
            now                        : 100_000 + 6 * HOUR_MS,
            getAttemptKey              : ({serviceKey, action}) => `${serviceKey}:${action}`,
            downscaleCooldownMs        : 6 * HOUR_MS,
            upscaleAfterLowerCooldownMs: 15 * MIN_MS
        })).toEqual({blocked: false, backoffUntil: null, reasonCode: null});
    });
});
