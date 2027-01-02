import BaseServer                     from '../BaseServer.mjs';
import aiConfig                       from './config.mjs';
import logger                         from './logger.mjs';
import HealthService                  from '../../../services/github-workflow/HealthService.mjs';
import RepositoryService              from '../../../services/github-workflow/RepositoryService.mjs';
import SyncService                    from '../../../services/github-workflow/SyncService.mjs';
import {createGitHubToolService}      from './toolService.mjs';
import {createIdentityTrustClient}    from '../../../services/shared/identityTrustClient.mjs';
import {readTenantFamilyRosterSource} from '../../../services/graph/tenantFamilyRoster.mjs';
import {normalizeAgentIdentity, normalizeSeatPlaneTarget, normalizeSecureMcpEndpoint, planeMcpResources}
    from '../../../services/fleet/mcpWireParsing.mjs';

/** @summary Names reader unavailability without changing ordinary GitHub startup or exposing credentials. */
const familySourceUnavailable = code => Object.freeze({state: 'unavailable', code});

/**
 * @summary The GitHub Workflow MCP Server application.
 *
 * Handles initialization, configuration, and lifecycle management for the GitHub Workflow MCP server.
 * It sets up the MCP server instance, connects the stdio transport, registers tool handlers,
 * and performs initial health checks and permission validation.
 *
 * @class Neo.ai.mcp.server.github-workflow.Server
 * @extends Neo.ai.mcp.server.BaseServer
 */
class Server extends BaseServer {
    static config = {
        /**
         * @member {String} className='Neo.ai.mcp.server.github-workflow.Server'
         * @protected
         */
        className: 'Neo.ai.mcp.server.github-workflow.Server'
    }

    aiConfig = aiConfig
    logger   = logger

    /** @member {Object|null} identityTrustClient One Server-owned, explicitly bound MC trust reader. */
    identityTrustClient = null;
    /** @member {Promise|null} identityTrustClosing Shared close barrier for this reader epoch. @private */
    identityTrustClosing = null;
    /** @member {Object|null} familyToolService Per-Server dispatch registry with this reader's lifetime. @private */
    familyToolService = null;

    /**
     * @summary MCP server identity for `createMcpServer()`.
     * @returns {{name: String, version: String, capabilities: Object}}
     */
    getServerMetadata() {
        return {
            name        : 'neo-github-workflow',
            version     : process.env.npm_package_version || '1.0.0',
            capabilities: {
                tools: {listChanged: false}
            }
        };
    }

    /**
     * @summary Per-server tool registry for ListTools / CallTool dispatch.
     * @returns {{listTools: Function, callTool: Function}}
     */
    getToolService() {
        const service = this.familyToolService ??= createGitHubToolService({
            readFamilySource    : viewer => this.readFamilySourceForViewer(viewer),
            readTrustByLogin    : () => this.readTrustByLogin(),
            readMaintainerLogins: () => this.readMaintainerLogins()
        });
        return {
            buildToolCatalog: service.buildToolCatalog.bind(service),
            listTools       : service.listTools.bind(service),
            callTool        : service.callTool.bind(service)
        };
    }

    /**
     * @summary Singleton services to await ready() before transport-connect. SyncService runs
     * a startup sync against GitHub; we wait for it to settle before announcing the server ready.
     * @returns {Array<Object>}
     */
    getDependentServices() {
        return [SyncService];
    }

    /**
     * @summary HealthService for the healthcheck gate + startup-status logging.
     * @returns {Object}
     */
    getHealthService() {
        return HealthService;
    }

    /**
     * @summary Tools allowed without the healthcheck gate. The github-workflow OpenAPI spec
     * declares a single canonical `healthcheck` operation; matches the original substring-based
     * exemption (`name.includes('healthcheck')`) since no other tool name contains it.
     * @returns {Array<String>}
     */
    getHealthExemptTools() {
        return ['healthcheck'];
    }

    /**
     * @summary Fetches the current authenticated viewer, then constructs its independently bound MC trust reader.
     * GitHub startup does not await the optional connection. The fresh API response owns expected identity.
     * @param {Object} health
     */
    async afterHealthcheck(health) {
        await this.closeIdentityTrustClient();
        if (this.isDestroying || this.isDestroyed) return;
        if (health?.status === 'unhealthy') return;

        const permission = await RepositoryService.fetchAndCacheViewerPermission();
        if (this.isDestroying || this.isDestroyed) return;
        const expectedIdentity = normalizeAgentIdentity(RepositoryService.viewerLogin);
        if (typeof permission !== 'string' || !expectedIdentity) return;

        const expectedTarget = normalizeSeatPlaneTarget(this.aiConfig.seat.planeTarget),
              endpoint       = normalizeSecureMcpEndpoint(this.aiConfig.seat.planeBase);
        if (!expectedTarget || !endpoint || !this.aiConfig.seat.planeBearer.trim()) {
            return;
        }
        try {
            this.identityTrustClosing = null;
            const client = this.identityTrustClient = createIdentityTrustClient({
                baseUrl   : planeMcpResources(endpoint)['memory-core'].url,
                credential: this.aiConfig.seat.planeBearer,
                expectedIdentity,
                expectedTarget
            });
            client.connect().catch(() => {});
        } catch {
            await this.closeIdentityTrustClient();
        }
    }

    /** @summary Supplies live graph-backed author trust tiers from Memory Core, or `null` when unavailable. @returns {Promise<Map<String, String>|null>} */
    async readTrustByLogin() {
        if (this.isDestroying || this.isDestroyed || !this.identityTrustClient) return null;
        return this.identityTrustClient.readIdentityTrustByLogin();
    }

    /** @summary Supplies live graph-backed agent maintainer logins from Memory Core, or `null` when unavailable. @returns {Promise<Set<String>|null>} */
    async readMaintainerLogins() {
        if (this.isDestroying || this.isDestroyed || !this.identityTrustClient) return null;
        return this.identityTrustClient.readMaintainerLogins();
    }

    /**
     * @summary Supplies one fresh Option D tenant-roster source for GitHub family decisions.
     * Always reads `this.aiConfig.auth.tenantFamilyRosterPath` at decision time.
     * @returns {Promise<Object>} One fresh tenant-roster source or named unavailability.
     */
    async readFamilySourceForViewer() {
        if (this.isDestroying || this.isDestroyed) return familySourceUnavailable('family-source-closed');
        return readTenantFamilyRosterSource({aiConfig: this.aiConfig});
    }

    /** @summary Detaches the owned trust reader before awaiting its terminal resource barrier. @returns {Promise<void>} */
    closeIdentityTrustClient() {
        const client = this.identityTrustClient;
        this.identityTrustClient = null;
        this.identityTrustClosing ??= (async () => {
            if (client) {
                try {await client.close();} finally {client.destroy();}
            }
        })();
        return this.identityTrustClosing;
    }

    /** @summary Retires the optional reader with its Server owner. @param {...*} args */
    destroy(...args) {
        this.closeIdentityTrustClient().catch(() => {});
        this.familyToolService?.destroy();
        this.familyToolService = null;
        super.destroy(...args);
    }

    /**
     * @summary github-workflow-specific startup status formatting with `gh` CLI tip on unhealthy.
     * @param {Object} health
     */
    logStartupStatus(health) {
        if (health.status === 'unhealthy') {
            logger.warn('⚠️  [Startup] GitHub CLI is not available. Server will start but tools will fail until resolved.');
            health.githubCli.details.forEach(detail => logger.warn(`    ${detail}`));
            logger.warn('    The server will periodically retry and recover automatically once dependencies are met.');
        } else if (health.status === 'degraded') {
            logger.warn('⚠️  [Startup] GitHub CLI is partially configured. Some operations may fail.');
            health.githubCli.details.forEach(detail => logger.warn(`    ${detail}`));
        } else {
            logger.info('✅ [Startup] GitHub CLI health check passed');
        }
    }
}

export default Neo.setupClass(Server);
