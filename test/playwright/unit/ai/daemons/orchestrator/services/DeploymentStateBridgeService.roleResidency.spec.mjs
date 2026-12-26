import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'DeploymentStateBridgeRoleResidencyTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect}                 from '@playwright/test';
import fs                             from 'fs-extra';
import os                             from 'os';
import path                           from 'path';
import Neo                            from 'neo.mjs/src/Neo.mjs';
import * as core                      from 'neo.mjs/src/core/_export.mjs';
import {DeploymentStateBridgeService} from '../../../../../../../ai/daemons/orchestrator/services/DeploymentStateBridgeService.mjs';
import {
    createDeploymentStateSnapshot,
    readDeploymentStateSnapshot,
    writeDeploymentStateSnapshot
} from '../../../../../../../ai/services/memory-core/helpers/deploymentStateBridgeStore.mjs';

const OBSERVED_AT = 1_710_000_000_000;

function makeRuntimeStub() {
    return {
        async readObserve({operation}) {
            if (operation === 'inspect') {
                return {
                    data : {State: {Status: 'running', StartedAt: new Date(OBSERVED_AT - 60_000).toISOString()}},
                    proof: {operation: 'inspect', target: {containerId: 'c-1'}}
                };
            }
            if (operation === 'stats') {
                return {
                    data : {
                        cpu_stats   : {online_cpus: 2, system_cpu_usage: 1_000_000_000, cpu_usage: {total_usage: 0}},
                        precpu_stats: {system_cpu_usage: 0, cpu_usage: {total_usage: 0}},
                        memory_stats: {usage: 100, limit: 1000}
                    },
                    proof: {operation: 'stats', target: {containerId: 'c-1'}}
                };
            }
            return {data: null, proof: {operation}};
        }
    };
}

test.describe('DeploymentStateBridgeService — per-role residency observation (#461 AC-1)', () => {
    test('collectSnapshot observes per-role residency keyed by role regardless of Compose service list', async () => {
        const expectedRoleResidency = {
            chat: {
                role                 : 'chat',
                provider             : 'openAiCompatible',
                model                : 'google/gemma-4-26b-a4b',
                state                : 'resident',
                contextLength        : 131072,
                requiredContextLength: 131072,
                observedAt           : OBSERVED_AT
            },
            embedding: {
                role                 : 'embedding',
                provider             : 'openAiCompatible',
                model                : 'text-embedding-qwen3-embedding-8b',
                state                : 'missing',
                contextLength        : null,
                requiredContextLength: 32768,
                observedAt           : OBSERVED_AT,
                detail               : "Model 'text-embedding-qwen3-embedding-8b' is not loaded in LM Studio."
            }
        };

        const bridge = Neo.create(DeploymentStateBridgeService, {
            runtimeAccessService  : makeRuntimeStub(),
            diagnosisService      : {diagnose: () => ({status: 'healthy'})},
            providerResidencyProbe: async () => null,
            roleResidencyProbe    : async ({observedAt}) => {
                expect(observedAt).toBe(OBSERVED_AT);
                return expectedRoleResidency;
            },
            writeLog: () => {},
            nowFn   : () => OBSERVED_AT
        });

        // No model container in getServiceKeys() — roleResidency is NOT gated on compose services!
        bridge.getServiceKeys = () => ['chroma', 'mc-server'];

        const snapshot = await bridge.collectSnapshot({generatedAt: OBSERVED_AT});

        expect(snapshot.services.map(s => s.serviceKey)).toEqual(['chroma', 'mc-server']);
        for (const service of snapshot.services) {
            expect(service.providerResidencyEligible).toBe(false);
            expect(service.providerResidency).toBeNull();
        }

        expect(snapshot.roleResidency).toEqual(expectedRoleResidency);
        expect(snapshot.producer.sections).toContain('roleResidency');
    });

    test('a throwing roleResidencyProbe degrades every configured role to unknown with the probe error instead of failing the snapshot', async () => {
        const logs   = [];
        const bridge = Neo.create(DeploymentStateBridgeService, {
            runtimeAccessService  : makeRuntimeStub(),
            diagnosisService      : {diagnose: () => ({status: 'healthy'})},
            providerResidencyProbe: async () => null,
            roleResidencyProbe    : async () => {
                throw new Error('role residency endpoint unreachable');
            },
            writeLog: (level, message) => logs.push({level, message}),
            nowFn   : () => OBSERVED_AT
        });

        bridge.getServiceKeys = () => ['mc-server'];

        const snapshot = await bridge.collectSnapshot({generatedAt: OBSERVED_AT});

        expect(snapshot.roleResidency.chat).toMatchObject({
            role      : 'chat',
            state     : 'unknown',
            observedAt: OBSERVED_AT,
            error     : 'role residency endpoint unreachable'
        });
        expect(snapshot.roleResidency.embedding).toMatchObject({
            role      : 'embedding',
            state     : 'unknown',
            observedAt: OBSERVED_AT,
            error     : 'role residency endpoint unreachable'
        });
        expect(logs.some(entry => entry.level === 'WARN' && entry.message.includes('per-role residency observation failed'))).toBe(true);
    });

    test('deploymentStateBridgeStore persists roleResidency and tolerates legacy snapshots without it', async () => {
        const dir      = await fs.mkdtemp(path.join(os.tmpdir(), 'role-residency-snapshot-')),
              filePath = path.join(dir, 'snapshot.json'),
              roles    = {
                  chat: {
                      role                 : 'chat',
                      provider             : 'ollama',
                      model                : 'gemma4:26b',
                      state                : 'resident',
                      contextLength        : 131072,
                      requiredContextLength: 131072,
                      observedAt           : OBSERVED_AT
                  },
                  embedding: {
                      role                 : 'embedding',
                      provider             : 'openAiCompatible',
                      model                : 'text-embedding-qwen3-embedding-8b',
                      state                : 'transient',
                      contextLength        : 32768,
                      requiredContextLength: 32768,
                      observedAt           : OBSERVED_AT
                  }
              };

        const snapshot = createDeploymentStateSnapshot({
            generatedAt  : OBSERVED_AT,
            services     : [],
            roleResidency: roles
        });

        await writeDeploymentStateSnapshot({filePath, snapshot});
        const read = await readDeploymentStateSnapshot({filePath, now: OBSERVED_AT + 100});

        expect(read.ok).toBe(true);
        expect(read.status).toBe('available');
        expect(read.snapshot.roleResidency).toEqual(roles);
        expect(read.snapshot.producer.sections).toContain('roleResidency');

        // Additive compatibility: legacy snapshot omitting roleResidency still validates as available.
        const legacyPath     = path.join(dir, 'legacy.json'),
              legacySnapshot = createDeploymentStateSnapshot({generatedAt: OBSERVED_AT, services: []});

        expect('roleResidency' in legacySnapshot).toBe(false);
        await writeDeploymentStateSnapshot({filePath: legacyPath, snapshot: legacySnapshot});

        const legacyRead = await readDeploymentStateSnapshot({filePath: legacyPath, now: OBSERVED_AT + 100});
        expect(legacyRead.ok).toBe(true);
        expect(legacyRead.status).toBe('available');
    });
});
