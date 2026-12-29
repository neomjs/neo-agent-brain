import {setup} from '../../../../setup.mjs';

const appName = 'NeuralLinkHealthServiceTest';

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

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';

/**
 * @summary Unit coverage for the Neural Link HealthService runtime-freshness diagnostic.
 *
 * The Neural Link bridge runs as a long-lived MCP process that can stay bridge-healthy while its
 * checkout/config/schema has moved underneath it — a stale process keeps forwarding pre-merge frames
 * undetected. This wires the bridge to the shared digest-based RuntimeFreshnessService for parity with
 * the Memory Core, Knowledge Base, and GitHub Workflow servers. These specs verify the wiring via the
 * injected reader seam: matching identity reports `current`, a changed config/OpenAPI digest reports
 * `stale` with Neural-Link restart guidance, gitHead drift is ignored (no rootDir → digest-only,
 * cloud-safe), and an unreadable identity degrades to `unknown` without throwing.
 */
test.describe.serial('Neo.ai.services.neural-link.HealthService runtimeFreshness', () => {
    let HealthService, bootRuntimeIdentity, bootRuntimeFreshnessErrors;

    test.beforeAll(async () => {
        HealthService              = (await import('../../../../../../ai/services/neural-link/HealthService.mjs')).default;
        bootRuntimeIdentity        = HealthService.bootRuntimeIdentity;
        bootRuntimeFreshnessErrors = HealthService.bootRuntimeFreshnessErrors;
    });

    test.afterEach(() => {
        HealthService.runtimeFreshnessReader        = null;
        HealthService.runtimeFreshnessCacheDuration = 30 * 1000;
        HealthService.bootRuntimeIdentity           = bootRuntimeIdentity;
        HealthService.bootRuntimeFreshnessErrors    = bootRuntimeFreshnessErrors;
        HealthService.clearCache();
    });

    test('classifies matching boot/current identity as current', async () => {
        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {configDigest: 'sha256:same-config', openApiDigest: 'sha256:same-openapi'},
            current: {configDigest: 'sha256:same-config', openApiDigest: 'sha256:same-openapi'}
        });

        const result = await HealthService.resolveRuntimeFreshness();

        expect(result).toMatchObject({
            status: 'current',
            stale : {configDigest: false, openApiDigest: false},
            hint  : null
        });
        expect(result.details).toContain(
            'Runtime config/schema identity matches its boot-time digests (configDigest, openApiDigest); this check does not measure distance to dev.'
        );
        expect(result.boot).toBeUndefined();
        expect(result.current).toBeUndefined();
    });

    test('classifies stale config + OpenAPI identity with Neural Link restart guidance', async () => {
        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {configDigest: 'sha256:old-config', openApiDigest: 'sha256:old-openapi'},
            current: {configDigest: 'sha256:new-config', openApiDigest: 'sha256:new-openapi'}
        });

        const result = await HealthService.resolveRuntimeFreshness();

        expect(result).toMatchObject({
            status: 'stale',
            stale : {configDigest: true, openApiDigest: true},
            hint  : 'Restart or reconnect the Neural Link MCP server to refresh cached source, config, and tool definitions.'
        });
        expect(result.details[0]).toContain('Neural Link MCP server');
        expect(result.details[0]).toContain('configDigest');
    });

    test('ignores gitHead drift entirely — digest-only, cloud-safe (no rootDir)', async () => {
        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {gitHead: 'old-head', configDigest: 'sha256:same-config', openApiDigest: 'sha256:same-openapi'},
            current: {gitHead: 'new-head', configDigest: 'sha256:same-config', openApiDigest: 'sha256:same-openapi'}
        });

        const result = await HealthService.resolveRuntimeFreshness();

        expect(result.status).toBe('current');
        expect(result.stale).not.toHaveProperty('gitHead');
        expect(result.stale).toEqual({configDigest: false, openApiDigest: false});
    });

    test('classifies missing identity as unknown without throwing', async () => {
        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {},
            current: {},
            errors : ['current config digest unavailable: fixture']
        });

        const result = await HealthService.resolveRuntimeFreshness();

        expect(result).toMatchObject({
            status: 'unknown',
            stale : {configDigest: null, openApiDigest: null},
            hint  : null
        });
        expect(result.details).toContain('current config digest unavailable: fixture');
    });

    test('healthcheck reports distinct observed bridge.state values without duplicating readiness (#2428)', async () => {
        const ConnectionService = (await import('../../../../../../ai/services/neural-link/ConnectionService.mjs')).default;
        const originalGetStatus = ConnectionService.getStatus;

        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {configDigest: 'sha256:ok', openApiDigest: 'sha256:ok'},
            current: {configDigest: 'sha256:ok', openApiDigest: 'sha256:ok'}
        });

        try {
            const baseStatus = {
                agentId         : 'agent-test',
                agents          : [],
                bridgeConnected : false,
                bridgeConnecting: false,
                cwdFinding      : null,
                lastSpawnFailure: null,
                port            : 8081,
                sessions        : [],
                windows         : []
            };

            ConnectionService.getStatus = () => ({...baseStatus, bridgeConnecting: true});
            const starting = await HealthService.healthcheck();
            expect(starting.status).toBe('unhealthy');
            expect(starting.bridge.state).toBe('starting');
            expect(starting.readiness).toBeUndefined();

            ConnectionService.getStatus = () => ({...baseStatus, lastSpawnFailure: 'BRIDGE_EXIT_1'});
            const spawnFailed = await HealthService.healthcheck();
            expect(spawnFailed.bridge.state).toBe('spawn_failed');
            expect(spawnFailed.bridge.spawnFailure).toBe('BRIDGE_EXIT_1');
            expect(spawnFailed.readiness).toBeUndefined();

            ConnectionService.getStatus = () => ({...baseStatus});
            const unreachable = await HealthService.healthcheck();
            expect(unreachable.bridge.state).toBe('unreachable');
            expect(unreachable.readiness).toBeUndefined();

            ConnectionService.getStatus = () => ({...baseStatus, bridgeConnected: true});
            const connected = await HealthService.healthcheck();
            expect(connected.status).toBe('healthy');
            expect(connected.bridge.state).toBe('connected');
            expect(connected.sessions).toEqual([]);
            expect(connected.readiness).toBeUndefined();
        } finally {
            ConnectionService.getStatus = originalGetStatus
        }
    });

    test('healthcheck reports the name the Bridge registered beside the local id, null when none was confirmed', async () => {
        const ConnectionService = (await import('../../../../../../ai/services/neural-link/ConnectionService.mjs')).default;
        const originalGetStatus = ConnectionService.getStatus;

        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {configDigest: 'sha256:ok', openApiDigest: 'sha256:ok'},
            current: {configDigest: 'sha256:ok', openApiDigest: 'sha256:ok'}
        });

        try {
            const status = {agentId: 'agent-test', agents: [], bridgeConnected: true, port: 8081, sessions: [], windows: []};

            ConnectionService.getStatus = () => ({...status, registeredAgentId: 'seat-a'});
            expect((await HealthService.healthcheck()).bridge).toMatchObject({agentId: 'agent-test', registeredAgentId: 'seat-a'});

            ConnectionService.getStatus = () => ({...status});
            expect((await HealthService.healthcheck()).bridge.registeredAgentId).toBeNull();
        } finally {
            ConnectionService.getStatus = originalGetStatus
        }
    });

    test('healthcheck reports package version 1.1.0 even when npm_package_version is set to a foreign project version (#2488)', async () => {
        const ConnectionService = (await import('../../../../../../ai/services/neural-link/ConnectionService.mjs')).default;
        const originalGetStatus = ConnectionService.getStatus;
        const hadEnvVersion     = 'npm_package_version' in process.env;
        const originalEnvVer    = process.env.npm_package_version;

        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {configDigest: 'sha256:ok', openApiDigest: 'sha256:ok'},
            current: {configDigest: 'sha256:ok', openApiDigest: 'sha256:ok'}
        });

        try {
            process.env.npm_package_version = '9.9.9';
            ConnectionService.getStatus = () => ({
                agentId         : 'agent-test',
                agents          : [],
                bridgeConnected : true,
                bridgeConnecting: false,
                cwdFinding      : null,
                lastSpawnFailure: null,
                port            : 8081,
                sessions        : [],
                windows         : []
            });

            const result = await HealthService.healthcheck();
            expect(result.version).toBe('1.1.0');
        } finally {
            ConnectionService.getStatus = originalGetStatus;
            if (hadEnvVersion) {
                process.env.npm_package_version = originalEnvVer
            } else {
                delete process.env.npm_package_version
            }
        }
    });

    test('ensureHealthy names Neural Link, formats Bridge diagnostics, and fails closed on unknown statuses', async () => {
        const ConnectionService   = (await import('../../../../../../ai/services/neural-link/ConnectionService.mjs')).default;
        const originalGetStatus   = ConnectionService.getStatus;
        const originalHealthcheck = HealthService.healthcheck;

        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {configDigest: 'sha256:ok', openApiDigest: 'sha256:ok'},
            current: {configDigest: 'sha256:ok', openApiDigest: 'sha256:ok'}
        });

        try {
            ConnectionService.getStatus = () => ({
                agentId         : 'agent-test',
                agents          : [],
                bridgeConnected : false,
                bridgeConnecting: false,
                cwdFinding      : {message: 'wrong runtime root'},
                lastSpawnFailure: 'BRIDGE_EXIT_1',
                port            : 8081,
                sessions        : [],
                windows         : []
            });

            await expect(HealthService.ensureHealthy()).rejects.toThrow(
                /Neural Link is not available:[\s\S]*Bridge state: spawn_failed[\s\S]*Spawn failure: BRIDGE_EXIT_1[\s\S]*Working directory finding: wrong runtime root/
            );

            HealthService.healthcheck = async () => ({status: 'unrecognized_status'});
            await expect(HealthService.ensureHealthy()).rejects.toThrow(/Neural Link is not available:/);

            HealthService.healthcheck = async () => ({});
            await expect(HealthService.ensureHealthy()).rejects.toThrow(/Neural Link is not available:/);
        } finally {
            ConnectionService.getStatus = originalGetStatus;
            HealthService.healthcheck   = originalHealthcheck
        }
    });
});
