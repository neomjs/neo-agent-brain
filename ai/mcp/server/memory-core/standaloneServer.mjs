import Neo                             from 'neo.mjs/src/Neo.mjs';
import BaseServer                      from '../BaseServer.mjs';
import {createLogger}                  from '../shared/logger.mjs';
import {collectPlaneMembers}           from '../../../planeConfig.mjs';
import StandaloneSqliteIndex           from '../../../services/memory-core/helpers/standaloneSqliteIndex.mjs';
import {resolveStandaloneWorkspaceKey} from '../../../services/memory-core/helpers/standaloneWorkspaceKey.mjs';
import StandaloneConfigBase, {
    STANDALONE_PLANE_MEMBER_PATHS,
    createStandaloneConfig
}                                        from './standaloneConfigBase.mjs';
import {createStandaloneToolService}     from './standaloneToolService.mjs';

const STANDALONE_SERVER_VERSION = '1.0.0';

/**
 * @summary Standalone zero-daemon Memory Core MCP server backed by JSONL WAL and `node:sqlite` FTS5.
 * @class Neo.ai.mcp.server.memory-core.StandaloneServer
 * @extends Neo.ai.mcp.server.BaseServer
 */
class StandaloneServer extends BaseServer {
    static config = {
        /**
         * @member {String} className='Neo.ai.mcp.server.memory-core.StandaloneServer'
         * @protected
         */
        className: 'Neo.ai.mcp.server.memory-core.StandaloneServer'
    }

    autoBoot           = true
    clientInfo         = null
    connectOnBoot      = true
    cwd                = null
    defaultSessionId   = null
    execGit            = undefined
    ownsConfigInstance = false
    sqliteIndex        = null
    toolProjectionMode = 'standalone'
    workspaceInfo      = null

    #bootPromise   = null
    #healthService = null
    #toolFacade    = null

    /**
     * @summary Declares standalone Memory Core as an active plane member checked fail-closed at boot.
     * @returns {Boolean}
     * @override
     */
    isPlaneMember() {
        return true;
    }

    /**
     * @summary Collects only the 3 standalone plane members without inheriting Tier-1 full-plane members.
     * @returns {Object[]}
     * @override
     */
    getPlaneMembers() {
        return collectPlaneMembers({
            memberPaths   : STANDALONE_PLANE_MEMBER_PATHS,
            resolvedConfig: this.aiConfig,
            descriptorData: this.aiConfig.descriptorData
        });
    }

    /**
     * @summary Returns MCP server identity metadata for the standalone Memory Core server.
     * @returns {{capabilities: Object, name: String, version: String}}
     * @override
     */
    getServerMetadata() {
        return {
            name        : 'neo-memory-core-standalone',
            version     : STANDALONE_SERVER_VERSION,
            capabilities: {
                tools: {
                    listChanged: false
                }
            }
        };
    }

    /**
     * @summary Returns the active standalone `ToolService` facade.
     * @returns {Object}
     * @override
     */
    getToolService() {
        return this.#toolFacade;
    }

    /**
     * @summary Reads and caches the initialized MCP client identity (`clientInfo`) from the protocol server.
     * @returns {{name: String, version?: String}|null}
     * @protected
     */
    captureClientInfo() {
        const raw = this.mcpServer?.server?.getClientVersion?.();
        if (!raw || typeof raw !== 'object') {
            return null;
        }

        const name = typeof raw.name === 'string' ? raw.name.trim() : '';
        if (!name) {
            return null;
        }

        const version = typeof raw.version === 'string' && raw.version.trim().length > 0
            ? raw.version.trim()
            : undefined;

        this.clientInfo = version ? {name, version} : {name};
        return this.clientInfo;
    }

    /**
     * @summary Returns the captured MCP client identity after `initialize`, resolving lazily when needed.
     * @returns {{name: String, version?: String}|null}
     * @protected
     */
    getCapturedClientInfo() {
        return this.clientInfo ?? this.captureClientInfo();
    }

    /**
     * @summary Wires MCP request handlers and captures client identity on the `initialized` notification.
     * @param {McpServer} mcpServer Target MCP server instance.
     * @override
     * @protected
     */
    setupRequestHandlers(mcpServer) {
        super.setupRequestHandlers(mcpServer);

        if (!mcpServer?.server) {
            return;
        }

        const previousOnInitialized = mcpServer.server.oninitialized;
        mcpServer.server.oninitialized = () => {
            this.captureClientInfo();
            previousOnInitialized?.();
        };
    }

    /**
     * @summary Returns the standalone health service adapter gating non-exempt MCP tool dispatches.
     * @returns {{healthcheck: Function}}
     * @override
     */
    getHealthService() {
        return this.#healthService;
    }

    /**
     * @summary Builds MCP `initialize` instructions directing session-start `query_recent_turns` and turn-end `add_memory`.
     * @param {Object} [options={}]
     * @returns {String}
     * @override
     */
    getServerInstructions(options = {}) {
        const workflowGuidance = [
            'Standalone Memory Core workflow:',
            '1. At session start, call query_recent_turns (and query_raw_memories for targeted lexical lookup) to recover prior cross-harness decisions before re-deriving context.',
            '2. At task or turn completion, call add_memory with prompt, decisionContext, and response so future sessions inherit durable episodic memory.'
        ].join('\n');

        const baseCatalog = super.getServerInstructions(options);
        return [workflowGuidance, baseCatalog].filter(Boolean).join('\n\n');
    }

    /**
     * @summary Computes the standalone `healthcheck` payload over plane identity, workspace resolution, and WAL/SQLite storage.
     * @returns {Object}
     */
    buildHealthcheckPayload() {
        const stats = this.sqliteIndex
            ? this.sqliteIndex.getStorageStats()
            : {walBytes: 0, indexBytes: 0, memoryCount: 0};

        return {
            status          : 'healthy',
            mode            : 'standalone',
            version         : STANDALONE_SERVER_VERSION,
            deployedRevision: null,
            timestamp       : new Date().toISOString(),
            plane           : {
                id      : this.aiConfig.plane.id,
                dataRoot: this.aiConfig.plane.dataRoot
            },
            workspace      : this.workspaceInfo.workspace,
            workspaceSource: this.workspaceInfo.workspaceSource,
            storage        : {
                walBytes       : stats.walBytes,
                indexBytes     : stats.indexBytes,
                memoryCount    : stats.memoryCount,
                retentionPolicy: 'none-v1'
            }
        };
    }

    /**
     * @summary Logs standalone plane and workspace readiness after healthcheck passes.
     * @param {Object|null} health Healthcheck payload.
     * @override
     */
    logStartupStatus(health) {
        if (!health || !this.logger) {
            return;
        }
        this.logger.info(
            `[neo-memory-core-standalone] Ready (plane=${health.plane.id}, workspace=${health.workspace} [${health.workspaceSource}], memories=${health.storage.memoryCount})`
        );
    }

    /**
     * @summary Validates transport and plane coherence first, then initializes shared logger, workspace key, SQLite FTS5 index, and MCP transport.
     * @returns {Promise<void>}
     * @override
     */
    async boot() {
        if (!this.aiConfig) {
            this.aiConfig           = createStandaloneConfig();
            this.ownsConfigInstance = true;
        }

        if (typeof this.aiConfig.ready === 'function') {
            await this.aiConfig.ready();
        }

        await this.loadCustomConfig();

        if (this.aiConfig.transport !== 'stdio') {
            throw new Error(
                `[${this.className}] Standalone Memory Core supports only "stdio" transport; received "${this.aiConfig.transport}".`
            );
        }

        // Fail closed on plane or member incoherence before creating log or SQLite files on disk.
        this.assertPlaneIdentity();

        if (!this.logger) {
            this.logger = createLogger(this.aiConfig, {
                filePrefix    : 'mc-standalone',
                fileSink      : true,
                flush         : true,
                stderrMode    : 'debug',
                timestampStyle: 'plain'
            });
        }

        this.workspaceInfo = resolveStandaloneWorkspaceKey({
            explicitWorkspace: this.aiConfig.workspace,
            cwd              : this.cwd || process.cwd(),
            ...(this.execGit ? {execGit: this.execGit} : {})
        });

        this.sqliteIndex = new StandaloneSqliteIndex({
            indexPath: this.aiConfig.standaloneIndexPath,
            walDir   : this.aiConfig.memoryWal.dirProd
        });

        this.#healthService = {
            healthcheck: async () => this.buildHealthcheckPayload()
        };

        this.#toolFacade = createStandaloneToolService({
            getClientInfo   : () => this.getCapturedClientInfo(),
            getConfig       : () => this.aiConfig,
            getSqliteIndex  : () => this.sqliteIndex,
            getWorkspaceInfo: () => this.workspaceInfo,
            runHealthcheck  : async () => this.buildHealthcheckPayload(),
            ...(this.defaultSessionId ? {defaultSessionId: this.defaultSessionId} : {})
        });

        await this.beforeMcpServerInit();
        this.mcpServer = this.createMcpServer();
        await this.waitForDependentServices();
        await this.beforeHealthcheck();
        const health = await this.runHealthcheckAndLogStatus();
        await this.afterHealthcheck(health);
        await this.logger?.flush?.();

        if (this.connectOnBoot) {
            await this.connectTransport();
            await this.afterTransportConnected();
        }
    }

    /**
     * @summary Captures boot promises so fail-closed startup errors propagate through `ready()` without unhandled rejections.
     * @returns {Promise<void>}
     * @override
     */
    async initAsync() {
        if (!this.autoBoot) {
            return;
        }
        this.#bootPromise = super.initAsync();
        this.#bootPromise.catch(() => {});
        try {
            await this.#bootPromise;
        } catch {
            // Propagated deterministically to callers awaiting ready().
        }
    }

    /**
     * @summary Resolves when standalone boot completes or rejects with the startup failure.
     * @returns {Promise<StandaloneServer>}
     * @override
     */
    async ready() {
        await super.ready();
        if (this.#bootPromise) {
            await this.#bootPromise;
        }
        return this;
    }

    /**
     * @summary Closes the derived SQLite index, tool facade, and owned config instance on shutdown.
     * @override
     */
    destroy() {
        this.clientInfo = null;
        if (this.sqliteIndex) {
            this.sqliteIndex.close();
            this.sqliteIndex = null;
        }
        if (this.#toolFacade) {
            this.#toolFacade.destroy();
            this.#toolFacade = null;
        }
        if (this.ownsConfigInstance && this.aiConfig && typeof this.aiConfig.destroy === 'function') {
            this.aiConfig.destroy();
            this.aiConfig = null;
        }
        super.destroy();
    }
}

export default Neo.setupClass(StandaloneServer);
