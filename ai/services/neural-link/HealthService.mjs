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
        }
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
                connected: status.bridgeConnected,
                state    : bridgeState,
                agentId  : status.agentId,
                // From the status projection, which resolves the port the connection actually
                // uses. Reading `ConnectionService.port` reported a class-field default, so a
                // server on a configured port still answered 8081 and sent operators to the
                // wrong socket.
                port     : status.port,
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
