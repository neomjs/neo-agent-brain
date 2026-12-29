import BaseHealthService from '../../mcp/server/shared/services/BaseHealthService.mjs';
import ConnectionService from './ConnectionService.mjs';
import logger            from '../../mcp/server/neural-link/logger.mjs';

/**
 * @summary Monitors the health of the Neural Link MCP Server.
 *
 * This service checks the status of the WebSocket server and the active connections
 * to the App Worker(s). It provides a `healthcheck` tool that agents can use
 * to verify if the runtime bridge is operational.
 *
 * A long-lived Neural Link MCP process can stay bridge-healthy while its checkout, config, or
 * OpenAPI schema has moved underneath it — the gap that lets a stale bridge process keep forwarding
 * pre-merge frames undetected. The `runtimeFreshness` block in the healthcheck payload surfaces that
 * drift via the shared, digest-based {@link Neo.ai.mcp.server.shared.services.RuntimeFreshnessService}
 * (cloud-safe — no `gitHead` coupling), bringing the bridge to parity with the Memory Core, Knowledge
 * Base, and GitHub Workflow MCP servers. Health checks stay live and uncached (`cacheHealthyResponses: false`).
 *
 * @class Neo.ai.services.neural-link.HealthService
 * @extends Neo.ai.mcp.server.shared.services.BaseHealthService
 * @singleton
 */
class HealthService extends BaseHealthService {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.neural-link.HealthService'
         * @protected
         */
        className: 'Neo.ai.services.neural-link.HealthService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * @member {String|null} cacheLogMethod=null
         * @protected
         */
        cacheLogMethod: null,
        /**
         * @member {Object} runtimeFreshnessConfig
         * @protected
         */
        runtimeFreshnessConfig: {
            serverKey  : 'neural-link',
            serviceName: 'Neural Link MCP server'
        },
        /**
         * @member {String} serviceLabel='Neural Link'
         * @protected
         */
        serviceLabel: 'Neural Link'
    }

    /**
     * Neural Link logger reference for unexpected error diagnostics.
     * @member {Object} logger
     * @protected
     */
    logger = logger;

    /**
     * Checks the live health of the Neural Link server, reporting the observed Bridge state
     * (`connected`, `spawn_failed`, `starting`, or `unreachable`) alongside active sessions and
     * runtime freshness.
     * @returns {Promise<Object>} The health status payload.
     * @protected
     */
    async performHealthCheck() {
        const status      = ConnectionService.getStatus(),
              bridgeState = status.bridgeConnected
                  ? 'connected'
                  : status.lastSpawnFailure
                      ? 'spawn_failed'
                      : status.bridgeConnecting
                          ? 'starting'
                          : 'unreachable';
        let health = 'healthy';

        if (!status.bridgeConnected) {
            health = 'unhealthy';
        }

        return {
            status   : health,
            timestamp: new Date().toISOString(),
            bridge   : {
                connected        : status.bridgeConnected,
                state            : bridgeState,
                agentId          : status.agentId,
                registeredAgentId: status.registeredAgentId ?? null,
                // From the status projection, which resolves the port the connection actually
                // uses. Reading `ConnectionService.port` reported a class-field default, so a
                // server on a configured port still answered 8081 and sent operators to the
                // wrong socket.
                port             : status.port,
                // Present only when a spawn failed, so "unhealthy" carries its cause instead of
                // leaving the operator to guess whether the Bridge is down, slow, or unspawnable.
                ...(status.lastSpawnFailure ? {spawnFailure: status.lastSpawnFailure} : {}),
                // Present only when the assigned `--cwd` cannot run the Bridge script. Known before the
                // first spawn, so a wrong runtime root is named while nothing has failed yet.
                ...(status.cwdFinding ? {cwdFinding: status.cwdFinding} : {})
            },
            sessions        : status.sessions,
            windows         : status.windows,
            agents          : status.agents,
            version         : '1.1.0',
            uptime          : process.uptime(),
            runtimeFreshness: await this.resolveRuntimeFreshness()
        };
    }

    /**
     * @summary Extracts Neural Link Bridge failure details for {@link ensureHealthy} errors.
     * @param {Object} health Health status payload.
     * @returns {String[]}
     * @protected
     */
    getHealthErrorDetails(health) {
        if (Array.isArray(health?.details) && health.details.length) return health.details;

        const details = [];

        if (health?.bridge?.state) details.push(`Bridge state: ${health.bridge.state}`);
        if (health?.bridge?.spawnFailure) {
            const sf = health.bridge.spawnFailure;
            details.push(`Spawn failure: ${typeof sf === 'string' ? sf : (sf.message || sf.code || JSON.stringify(sf))}`);
        }
        if (health?.bridge?.cwdFinding) {
            const cf = health.bridge.cwdFinding;
            details.push(`Working directory finding: ${typeof cf === 'string' ? cf : (cf.message || cf.reason || JSON.stringify(cf))}`);
        }
        if (!details.length && health?.message) details.push(health.message);

        return details.length ? details : ['Neural Link Bridge is not connected'];
    }

    /**
     * @summary Returns a structured unhealthy payload on unexpected bridge inspection errors.
     * @param {Error} error Unexpected failure.
     * @returns {Object}
     * @protected
     */
    onHealthCheckError(error) {
        return this.buildUnexpectedHealthError(error);
    }
}

export default Neo.setupClass(HealthService);
