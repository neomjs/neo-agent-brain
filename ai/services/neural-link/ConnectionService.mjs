import aiConfig                  from '../../mcp/server/neural-link/config.mjs';
import {spawn}                   from 'child_process';
import crypto                    from 'crypto';
import fs                        from 'fs';
import net                       from 'net';
import path                      from 'path';
import WebSocket                 from 'ws';
import Base                      from 'neo.mjs/src/core/Base.mjs';
import {requestParentEnvRefresh} from '../../mcp/client/fleetMcpLauncher.mjs';
import logger                    from '../../mcp/server/neural-link/logger.mjs';

/**
 * The npm script `spawnBridge` runs. Exported so an entrypoint deriving its own `cwd` can validate
 * that candidate against the script that will actually be run there, rather than against a copy of
 * this name that is free to drift from it.
 * @type {String}
 */
export const BRIDGE_NPM_SCRIPT = 'ai:server-neural-link';

/**
 * The finding `getCwdFinding()` reports for a `cwd` whose `package.json` cannot run the Bridge. A code and no path:
 * it travels on the healthcheck payload, which carries no host paths.
 * @type {String}
 */
export const BRIDGE_CWD_MISSING_SCRIPT = 'BRIDGE_CWD_MISSING_SCRIPT';

/**
 * @summary Identifies explicit loss of the App Worker targeted by a pending call.
 * @type {String}
 */
export const TARGET_DISCONNECTED_ERROR_CODE = 'NEURAL_LINK_TARGET_DISCONNECTED';

/**
 * @summary Identifies loss of the Bridge socket carrying a pending call.
 * @type {String}
 */
export const BRIDGE_CLOSED_ERROR_CODE = 'NEURAL_LINK_BRIDGE_CLOSED';

/**
 * What `--cwd` has to be. One sentence, shared by the spawn refusal and the start error so the two cannot drift.
 * @type {String}
 */
const BRIDGE_CWD_RULE         = `\`--cwd\` names the Agent OS runtime root, whose package.json defines \`${BRIDGE_NPM_SCRIPT}\` - never the target workspace (ADR-0040).`,
      RETRYABLE_CONNECT_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT']);

/**
 * @summary Returns true when a Bridge socket connect failure is transient and worth retrying while a freshly spawned Bridge finishes binding.
 * @param {Error} error
 * @returns {Boolean}
 */
function isRetryableBridgeConnectError(error) {
    if (!error || error.code === STALE_BRIDGE_ERROR_CODE || error.protocolFreshnessFailed || error.authenticationFailed) {
        return false
    }

    return RETRYABLE_CONNECT_CODES.has(error.code)
}

/**
 * @summary Decides what `initAsync()` may do about the Bridge at construction time.
 *
 * Exported as a plain function so specs drive the production decision rather than a mirror of it:
 * the live branch sits behind `Neo.config.unitTestMode`, which is exactly false in every unit run,
 * so the interesting cases are otherwise unreachable without mutating the config singleton.
 *
 * `'defer'` is the answer whenever the working directory is still unknown. The singleton is
 * constructed by its own import inside the Neural Link entrypoint, several steps before that
 * entrypoint assigns `--cwd`, so an unresolved cwd at this moment is the ORDINARY boot path and
 * not a misconfiguration. Treating it as one is what made a correctly-launched server fail.
 *
 * @param {Object} options
 * @param {Boolean} options.unitTestMode Whether the hermetic unit harness is active.
 * @param {Boolean} options.autoConnect  The resolved `autoConnect` config leaf.
 * @param {String|null} options.cwd      The entrypoint-supplied working directory, if assigned yet.
 * @returns {'connect'|'defer'|'disabled'}
 */
export function resolveBridgeAutoConnect({unitTestMode, autoConnect, cwd}) {
    if (unitTestMode || !autoConnect) return 'disabled';

    return cwd ? 'connect' : 'defer'
}
import {
    BRIDGE_INFO_TYPE,
    STALE_BRIDGE_ERROR_CODE,
    createStaleBridgeError,
    isBridgeInfoPayloadFresh
} from '../../mcp/server/neural-link/BridgeProtocol.mjs';
import {resolveCallTarget} from './resolveCallTarget.mjs';

/**
 * @summary Validates the Neural Link bridge payload debug-log cap from AiConfig.
 * @param {Number} maxChars
 * @returns {Number}
 */
export const normalizeBridgePayloadDebugMaxChars = maxChars => {
    const value = Number(maxChars);

    if (!Number.isFinite(value) || value <= 0) {
        throw new Error('Invalid aiConfig.bridgePayloadDebugMaxChars value')
    }

    return Math.floor(value)
};

/**
 * @summary Serializes a bridge payload for opt-in debug logging, capped for file safety.
 * @param {*} payload
 * @param {Number} maxChars
 * @returns {String}
 */
export const stringifyBridgePayloadForDebug = (payload, maxChars) => {
    let serialized;

    if (payload instanceof Error) {
        serialized = `${payload.name}: ${payload.message}\n${payload.stack || ''}`.trim()
    } else {
        try {
            serialized = JSON.stringify(payload)
        } catch {
            serialized = String(payload)
        }
    }

    serialized ??= String(payload);

    const limit = normalizeBridgePayloadDebugMaxChars(maxChars);

    if (serialized.length <= limit) {
        return serialized
    }

    return `${serialized.slice(0, limit)}... [truncated ${serialized.length - limit} chars]`
};

/**
 * @summary Measures a payload's serialized byte size without exposing its body.
 * @param {*} payload
 * @returns {Number|null}
 */
export const getBridgePayloadByteLength = payload => {
    try {
        return Buffer.byteLength(JSON.stringify(payload) ?? String(payload), 'utf8')
    } catch {
        return null
    }
};

/**
 * @summary Resolves the detached Bridge process stdout/stderr log file.
 * @param {Object} [options={}]
 * @param {String} [options.logPath=aiConfig.logPath]
 * @returns {String}
 */
export const getBridgeStdioLogPath = ({
    logPath = aiConfig.logPath
} = {}) => {
    if (typeof logPath !== 'string' || logPath.trim() === '') {
        throw new Error(
            'Missing aiConfig.logPath: Neural Link Bridge stdio requires an injected log directory'
        )
    }

    return path.join(logPath, 'neural-link-bridge-stdio.log')
};

/**
 * @summary Creates a bounded, payload-free bridge receive log line.
 * @param {Object} payload
 * @returns {String}
 */
export const formatBridgePayloadSummary = payload => {
    const message = payload?.message ?? {},
          error   = message?.error ?? payload?.error,
          fields  = [
              ['type',         payload?.type],
              ['appWorkerId',  payload?.appWorkerId],
              ['agentId',      payload?.agentId],
              ['messageId',    message?.id],
              ['method',       message?.method],
              ['errorCode',    error?.code],
              ['payloadBytes', getBridgePayloadByteLength(payload) ?? 'unknown']
          ];

    return `[ConnectionService] Bridge message ${fields
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([key, value]) => `${key}=${value}`)
        .join(' ')}`
};

/**
 * @summary Logs a bridge payload without dumping its full body unless debug is enabled.
 * @param {Object} payload
 * @param {Object} options
 * @param {Object} options.logger
 * @param {Boolean} options.debug
 * @param {Number} options.maxChars
 */
export const logBridgePayload = (payload, {logger, debug, maxChars}) => {
    logger.info(formatBridgePayloadSummary(payload));

    if (debug) {
        logger.debug(`[ConnectionService] Bridge payload ${stringifyBridgePayloadForDebug(payload, maxChars)}`);
    }
};

/**
 * @summary Manages the connection to the Neural Link Bridge and orchestrates RPC calls.
 *
 * **Architecture Change (v2):**
 * This service no longer hosts a WebSocket Server. Instead, it acts as a **Client** to the
 * standalone Neural Link Bridge process (running on port 8081).
 *
 * **Responsibilities:**
 * 1.  **Bridge Management**: Ensures the Bridge process is running (spawns it if missing in standalone mode).
 * 2.  **Agent Identity**: Connects to the Bridge as an 'agent' and refreshes expired Fleet Bridge tokens over parent IPC.
 * 3.  **Session Tracking**: Maintains a local cache of active App Worker sessions based on Bridge events.
 * 4.  **RPC Routing**: Routes requests to specific App Workers via the Bridge.
 *
 * @class Neo.ai.services.neural-link.ConnectionService
 * @extends Neo.core.Base
 * @singleton
 */
class ConnectionService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.neural-link.ConnectionService'
         * @protected
         */
        className: 'Neo.ai.services.neural-link.ConnectionService',
        /**
         * @member {String|null} cwd=null @protected
         */
        cwd: null,
        /**
         * @member {String|null} lastSpawnFailure=null
         * Sanitized reason the most recent Bridge spawn failed (error `code`, or a short message
         * with no paths/argv), surfaced through `getStatus()` so healthcheck can attribute an
         * unconnected Bridge instead of only reporting that it is down.
         * @protected
         */
        lastSpawnFailure: null,
        /**
         * @member {Number} bridgeInfoTimeout=1000
         * @protected
         */
        bridgeInfoTimeout: 1000,
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * The `cwd` {@link #getCwdFinding} last read, so one assigned `cwd` costs one `package.json` read.
     * @member {String|null} #cwdChecked=null
     */
    #cwdChecked = null
    /**
     * @member {String|null} #cwdFinding=null
     */
    #cwdFinding = null
    /**
     * In-flight ensureBridgeAndConnect() promise used to coalesce concurrent connection attempts.
     * @member {Promise<void>|null} #ensureConnectPromise=null
     */
    #ensureConnectPromise = null
    /**
     * Active Agents connected to the Bridge.
     * Set<agentId>
     */
    activeAgents = new Set()
    /**
     * Unique ID for this Agent instance.
     */
    agentId = `agent-${crypto.randomUUID()}`
    /**
     * Bridge child process (if spawned by this service).
     */
    bridgeProcess = null
    /**
     * Port on which {@link #bridgeProcess} was spawned by this service, or `null` when no managed Bridge is tracked.
     * @type {Number|null}
     */
    spawnedBridgePort = null
    /**
     * The WebSocket connection to the Bridge.
     */
    bridgeSocket = null
    /**
     * Latest Fleet-minted Bridge token (`NEO_FLEET_BRIDGE_TOKEN`), refreshed on demand via {@link #refreshEnvFn}.
     * @type {String|null}
     */
    bridgeToken = null
    /**
     * The id the Bridge registered this connection under, from its `bridge_info` frame; null until a handshake
     * carried one (an older Bridge sends none).
     * @type {String|null}
     */
    registeredAgentId = null
    /**
     * Whether this instance has already attempted its initial Bridge connection.
     * @type {Boolean}
     */
    hasAttemptedInitialConnect = false
    /**
     * True after an explicit `manage_connection({action: 'stop'})` until the next `start`.
     * @type {Boolean}
     */
    manualDisconnect = false
    /**
     * Upper bound on automatic Bridge reconnect backoff (ms).
     * @type {Number}
     */
    maxReconnectDelayMs = 5000
    /**
     * Pending RPC requests awaiting response from Browser.
     * Map<messageId, {sessionId, socket, resolve, reject, timeout}>
     */
    pendingRequests = new Map()
    /**
     * Initial automatic Bridge reconnect delay (ms).
     * @type {Number}
     */
    reconnectDelayMs = 500
    /**
     * Active timer handle for a scheduled automatic Bridge reconnect.
     * @type {Timeout|null}
     */
    reconnectTimer = null
    /**
     * Seam for requesting fresh admitted environment values from the parent `fleetMcpLauncher` process.
     * @type {Function}
     */
    refreshEnvFn = requestParentEnvRefresh
    /**
     * Active App Worker sessions (Metadata only).
     * Map<sessionId, Object>
     */
    sessionData = new Map()

    /**
     * Async initialization sequence.
     * @returns {Promise<void>}
     */
    async initAsync() {
        // Skip the Bridge auto-connect under unitTestMode: unit specs that import this singleton (e.g. via
        // HealthService) must stay hermetic and must not reach or spawn the live Bridge. The e2e harness
        // connects explicitly via manageConnection(); production (non-unitTestMode) auto-connects as before.
        // Defer when `cwd` is still unresolved. This singleton is constructed by its own import
        // (`Server.mjs:4`), which runs BEFORE the entrypoint assigns `ConnectionService.cwd` from
        // `--cwd`. Spawning here therefore races the assignment and loses: a server launched
        // perfectly with `--cwd` would still spawn its Bridge from the wrong directory — or, once
        // the hidden `process.cwd()` default is gone, fail outright on the good path.
        //
        // The entrypoint owns connection startup because it is the only participant that knows the
        // real working directory. `spawnBridge()` keeps its loud refusal for the case where nothing
        // ever supplies one, which is a genuine misconfiguration rather than a boot ordering artifact.
        if (resolveBridgeAutoConnect({
            unitTestMode: Neo.config.unitTestMode,
            autoConnect : aiConfig.autoConnect,
            cwd         : this.cwd
        }) === 'connect') {
            await this.ensureBridgeAndConnect();
        } else if (!Neo.config.unitTestMode && aiConfig.autoConnect) {
            logger.fileDebug('[ConnectionService] Bridge auto-connect deferred: awaiting entrypoint-supplied cwd.');
        }
    }

    /**
     * @summary The name this server goes by on the Bridge: the registered one, or the local id while none is confirmed.
     * @returns {String}
     */
    get bridgeIdentity() {
        return this.registeredAgentId ?? this.agentId
    }

    /**
     * @summary Builds the agent-side Bridge WebSocket URL from the resolved config leaf.
     * @param {Object} [options={}]
     * @param {String} [options.agentId=this.agentId]
     * @param {Number} [options.port=aiConfig.port]
     * @param {String} [options.token=this.bridgeToken || process.env.NEO_FLEET_BRIDGE_TOKEN]
     * @returns {String}
     */
    createBridgeUrl({agentId = this.agentId, port = aiConfig.port, token = this.bridgeToken || process.env.NEO_FLEET_BRIDGE_TOKEN} = {}) {
        const url = new URL(`ws://127.0.0.1:${port}`);

        url.searchParams.set('role', 'agent');
        url.searchParams.set('id', agentId);

        if (token) {
            url.searchParams.set('token', token)
        }

        return url.toString()
    }

    /**
     * @summary Requests fresh admitted Bridge credentials from the parent `fleetMcpLauncher` process over IPC.
     *
     * Updates `bridgeToken` and `process.env.NEO_FLEET_BRIDGE_TOKEN` when the parent returns a non-empty
     * `NEO_FLEET_BRIDGE_TOKEN`. Never throws if the parent IPC channel is absent or refuses.
     * @returns {Promise<String|null>} The refreshed or current Bridge token, or `null` when unset.
     */
    async refreshBridgeCredentials() {
        try {
            const refreshed = await this.refreshEnvFn?.();

            if (refreshed && typeof refreshed.NEO_FLEET_BRIDGE_TOKEN === 'string' && refreshed.NEO_FLEET_BRIDGE_TOKEN.trim() !== '') {
                this.bridgeToken                   = refreshed.NEO_FLEET_BRIDGE_TOKEN;
                process.env.NEO_FLEET_BRIDGE_TOKEN = refreshed.NEO_FLEET_BRIDGE_TOKEN
            }
        } catch (error) {
            logger.warn('[ConnectionService] Failed to refresh Bridge credentials from parent launcher:', error?.message ?? error)
        }

        return this.bridgeToken || process.env.NEO_FLEET_BRIDGE_TOKEN || null
    }

    /**
     * @summary Cancels any pending automatic Bridge reconnect timer.
     * @returns {void}
     */
    clearReconnectTimer() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null
        }
    }

    /**
     * @summary Whether an unexpected close of the active Bridge socket should schedule an automatic reconnect.
     * @returns {Boolean}
     */
    shouldAutoReconnect() {
        if (this.manualDisconnect) return false;

        return Boolean(this.bridgeToken || process.env.NEO_FLEET_BRIDGE_TOKEN) ||
            resolveBridgeAutoConnect({
                unitTestMode: Neo.config.unitTestMode,
                autoConnect : aiConfig.autoConnect,
                cwd         : this.cwd
            }) === 'connect'
    }

    /**
     * @summary Schedules a bounded exponential-backoff reconnect to the Neural Link Bridge after an unexpected close.
     * @param {Number} [delayMs=this.reconnectDelayMs]
     * @returns {void}
     */
    scheduleReconnect(delayMs = this.reconnectDelayMs) {
        if (!this.shouldAutoReconnect() || this.reconnectTimer || this.bridgeSocket?.readyState === WebSocket.OPEN) {
            return
        }

        const timer = setTimeout(async () => {
            if (this.reconnectTimer === timer) {
                this.reconnectTimer = null
            }

            if (this.manualDisconnect || this.bridgeSocket?.readyState === WebSocket.OPEN) {
                return
            }

            try {
                await this.ensureBridgeAndConnect()
            } catch {
                if (this.shouldAutoReconnect() && this.bridgeSocket?.readyState !== WebSocket.OPEN) {
                    this.scheduleReconnect(Math.min(delayMs * 2, this.maxReconnectDelayMs))
                }
            }
        }, delayMs);

        timer.unref?.();
        this.reconnectTimer = timer
    }

    /**
     * Sends a JSON-RPC request to a specific session via the Bridge.
     * @summary Uses requester-independent IDs and settles explicit target/socket loss before the ordinary timeout.
     * App loss rejects with NEURAL_LINK_TARGET_DISCONNECTED and sessionId; socket loss uses NEURAL_LINK_BRIDGE_CLOSED.
     * @param {String} sessionId    The target session ID.
     * @param {String} method      The RPC method name.
     * @param {Object} [params={}] The RPC parameters.
     * @param {Object} [options]
     * @param {Number} [options.executionBudgetMs=0] Time allowed for bounded work in the target, in addition to the transport deadline.
     * @returns {Promise<any>}
     */
    async call(sessionId, method, params={}, {executionBudgetMs=0}={}) {
        const socket = this.bridgeSocket;
        if (!socket) {
            throw new Error('Not connected to Neural Link Bridge');
        }

        // Resolve the target session (explicit target honored; silent multi-session auto-targeting denied —
        // the refusal names each live session with its app and its last addresser).
        sessionId = resolveCallTarget(sessionId, this.describeSessions());

        const id         = crypto.randomUUID();
        const rpcMessage = {
            jsonrpc: '2.0',
            method,
            params,
            id
        };

        const bridgePayload = {
            target : sessionId,
            message: rpcMessage
        };

        logger.info(`[ConnectionService] Sending call ${id} to ${sessionId}: ${method}`);

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                if (this.settleRequest(id, new Error('Request timed out'))) {
                    logger.error(`[ConnectionService] Call ${id} timed out`);
                }
            }, aiConfig.rpcTimeout + executionBudgetMs);

            this.pendingRequests.set(id, {sessionId, socket, resolve, reject, timeout});

            socket.send(JSON.stringify(bridgePayload));
        });
    }

    /**
     * Connects to the Bridge WebSocket.
     * @returns {Promise<void>}
     */
    async connectToBridge() {
        return new Promise((resolve, reject) => {
            // Present the FM-minted, asymmetrically-signed Bridge token (injected at spawn under
            // NEO_FLEET_BRIDGE_TOKEN) so the Bridge authenticates this agent from the signature, not
            // the `?id=` claim. Absent in no-FM dev → the Bridge's legacy unauthenticated path.
            const port = aiConfig.port,
                  url  = this.createBridgeUrl({port}),
                  ws   = new WebSocket(url);

            let established = false,
                settled     = false;

            const rejectOnce = (error, closeSocket = true) => {
                if (settled) return;

                settled = true;
                clearTimeout(handshakeTimeout);

                if (closeSocket && ws.readyState === WebSocket.OPEN) {
                    ws.close()
                }

                reject(error);
            };

            const resolveOnce = () => {
                if (settled) return;

                settled     = true;
                established = true;
                clearTimeout(handshakeTimeout);

                this.markBridgeConnected(ws);
                resolve();
            };

            const handshakeTimeout = setTimeout(() => {
                rejectOnce(createStaleBridgeError(
                    `Stale Neural Link Bridge on port ${port}: missing ${BRIDGE_INFO_TYPE} freshness handshake. ` +
                    'Stop or refresh the existing bridge, or run against a dedicated fresh Bridge port.'
                ));
            }, this.bridgeInfoTimeout);

            ws.on('open', () => {
                logger.info(`Connected to Neural Link Bridge as ${this.agentId}; awaiting ${BRIDGE_INFO_TYPE}`);
            });

            ws.on('message', (data) => {
                if (!settled) {
                    let payload;

                    try {
                        payload = JSON.parse(data.toString())
                    } catch {
                        return
                    }

                    if (payload?.type !== BRIDGE_INFO_TYPE) {
                        return
                    }

                    if (!isBridgeInfoPayloadFresh(payload)) {
                        rejectOnce(createStaleBridgeError(
                            `Stale Neural Link Bridge on port ${port}: incompatible ${BRIDGE_INFO_TYPE} ` +
                            `payload ${JSON.stringify(payload)}.`
                        ));
                        return
                    }

                    this.registeredAgentId = typeof payload.agentId === 'string' && payload.agentId ? payload.agentId : null;

                    logger.info(`Verified Neural Link Bridge freshness on port ${port}`);
                    resolveOnce();
                    return
                }

                this.handleBridgeMessage(data)
            });

            ws.on('close', (code, reason) => {
                const reasonText      = reason?.toString() || 'none',
                      wasActiveSocket = this.bridgeSocket === ws;

                logger.warn(`Disconnected from Neural Link Bridge (code=${code ?? 'none'}, reason=${reasonText})`);

                if (wasActiveSocket) {
                    this.bridgeSocket      = null;
                    this.registeredAgentId = null;
                    this.sessionData.clear();
                    this.activeAgents.clear();
                }

                for (const [id, pending] of this.pendingRequests) {
                    if (pending.socket === ws) {
                        const error = new Error('Neural Link Bridge closed');
                        error.code = BRIDGE_CLOSED_ERROR_CODE;
                        this.settleRequest(id, error);
                    }
                }

                const closeErr = new Error(
                    code === 1008
                        ? `Neural Link Bridge rejected authentication (code=1008, reason=${reasonText}).`
                        : 'Neural Link Bridge closed before freshness handshake completed.'
                );

                if (code === 1008) {
                    closeErr.authenticationFailed = true;
                    closeErr.closeCode            = 1008;
                }

                rejectOnce(closeErr, false);

                if (wasActiveSocket && established && !this.manualDisconnect) {
                    this.scheduleReconnect();
                }
            });

            ws.on('error', (err) => {
                if (!settled) {
                    rejectOnce(err, false); // Reject if error happens during initial connect
                } else {
                    logger.error('Bridge Socket Error:', err);
                }
            });
        });
    }

    /**
     * Ensures the Bridge is running and connects to it.
     * Short-circuits when `bridgeSocket` is already open and coalesces concurrent callers onto one attempt.
     * When this call spawns a fresh Bridge, retries transient socket refusals up to `connectRetryTimeoutMs`
     * so cold-start launches wait for the Bridge to listen while aborting immediately on recorded spawn failure.
     * @param {Object} [options={}]
     * @param {Number} [options.connectRetryTimeoutMs=10000] Max ms to poll `connectToBridge()` after spawning a Bridge.
     * @param {Number} [options.connectRetryIntervalMs=200] Delay between post-spawn readiness retries.
     * @returns {Promise<void>}
     */
    async ensureBridgeAndConnect({connectRetryTimeoutMs = 10000, connectRetryIntervalMs = 200} = {}) {
        if (this.bridgeSocket?.readyState === WebSocket.OPEN) {
            return;
        }

        if (this.#ensureConnectPromise) {
            return this.#ensureConnectPromise;
        }

        this.#ensureConnectPromise = (async () => {
            const isSubsequentAttempt = this.hasAttemptedInitialConnect;
            this.hasAttemptedInitialConnect = true;

            if (isSubsequentAttempt && Boolean(this.bridgeToken || process.env.NEO_FLEET_BRIDGE_TOKEN)) {
                await this.refreshBridgeCredentials();
            }

            let connected = false;

            // 1. Try to connect to existing Bridge
            try {
                await this.connectToBridge();
                connected = true;
            } catch (e) {
                if (e?.code === STALE_BRIDGE_ERROR_CODE || e?.protocolFreshnessFailed) {
                    logger.error(e.message);
                    throw e
                }

                if (e?.authenticationFailed) {
                    const previousToken  = this.bridgeToken || process.env.NEO_FLEET_BRIDGE_TOKEN || null,
                          refreshedToken = await this.refreshBridgeCredentials();

                    if (refreshedToken && refreshedToken !== previousToken) {
                        await this.connectToBridge();
                        return
                    }

                    throw e
                }

                if (Boolean(this.bridgeToken || process.env.NEO_FLEET_BRIDGE_TOKEN)) {
                    logger.info('Failed to connect to Fleet-managed Bridge:', e.message);
                    throw e
                }

                logger.info('Failed to connect to existing bridge:', e.message);
                logger.info('Assuming Bridge not running. Spawning new Bridge process...');
            }

            // 2. Spawn if missing and poll until the Bridge listens, exits, or the readiness deadline expires
            if (!connected) {
                await this.spawnBridge();

                const deadline = Date.now() + Math.max(0, connectRetryTimeoutMs);

                while (true) {
                    try {
                        await this.connectToBridge();
                        break
                    } catch (error) {
                        // The refused socket is the symptom. A spawn that recorded why it died is the cause, and it used to
                        // reach `healthcheck` only, so `manage_connection start` answered ECONNREFUSED for a missing script.
                        if (this.lastSpawnFailure) {
                            throw this.createSpawnFailureError(error)
                        }

                        const remainingMs = deadline - Date.now();

                        if (!isRetryableBridgeConnectError(error) || remainingMs <= 0) {
                            throw error
                        }

                        await new Promise(resolve => setTimeout(resolve, Math.min(connectRetryIntervalMs, remainingMs)))
                    }
                }
            }
        })();

        try {
            return await this.#ensureConnectPromise;
        } finally {
            this.#ensureConnectPromise = null;
        }
    }

    /**
     * The error a start reports when its own spawn recorded a failure: the code, the script and where it ran, with
     * the refused connection kept as `cause`.
     * @param {Error} cause The connection error that followed the failed spawn
     * @returns {Error}
     * @protected
     */
    createSpawnFailureError(cause) {
        const error = new Error(
            `The Neural Link Bridge did not start: \`npm run ${BRIDGE_NPM_SCRIPT}\` in ${this.cwd} ended with ` +
            `${this.lastSpawnFailure}. ${BRIDGE_CWD_RULE}`,
            {cause}
        );

        error.code = this.lastSpawnFailure;

        return error
    }

    /**
     * Says whether the assigned `cwd` can run the Bridge at all: its `package.json` has to define
     * {@link BRIDGE_NPM_SCRIPT}. A target workspace passed as `--cwd` does not, `npm run` exits 1 there with
     * `Missing script`, and the only trace was a refused socket. Read once per assigned `cwd`.
     *
     * An unassigned `cwd` is no finding: that is the ordinary boot order, and {@link #spawnBridge} names it itself.
     * Neither is a `package.json` that cannot be read: a finding needs a manifest that WAS read and lacks the script,
     * and a directory that does not exist keeps the attribution its spawn already has (`ENOENT`).
     * @returns {String|null} {@link BRIDGE_CWD_MISSING_SCRIPT}, or null
     */
    getCwdFinding() {
        const me    = this,
              {cwd} = me;

        if (!cwd) {
            return null
        }

        if (me.#cwdChecked !== cwd) {
            let scripts;

            try {
                scripts = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts ?? {}
            } catch (error) {
                scripts = null
            }

            me.#cwdChecked = cwd;
            me.#cwdFinding = scripts && !scripts[BRIDGE_NPM_SCRIPT] ? BRIDGE_CWD_MISSING_SCRIPT : null
        }

        return me.#cwdFinding
    }

    /**
     * @param {Object} params
     * @param {String} params.sessionId
     * @param {String} [params.filter]
     * @param {String} [params.type]
     */
    getConsoleLogs({sessionId, filter, type}) {
        // If no sessionId, pick the most recent one (Auto-Targeting)
        if (!sessionId) {
            if (this.sessionData.size > 0) {
                sessionId = Array.from(this.sessionData.keys()).pop();
                logger.warn(`No sessionId provided. Defaulting to ${sessionId}`);
            } else {
                throw new Error('No active App Worker sessions found.');
            }
        }

        const meta = this.sessionData.get(sessionId);
        if (!meta || !meta.logs) {
            return [];
        }

        let logs = meta.logs;

        if (type) {
            logs = logs.filter(log => log.type === type);
        }

        if (filter) {
            const lowerFilter = filter.toLowerCase();
            logs = logs.filter(log => log.message && log.message.toLowerCase().includes(lowerFilter));
        }

        return logs
    }

    /**
     * @returns {String|null}
     */
    getDefaultSessionId() {
        if (this.sessionData.size > 0) {
            return Array.from(this.sessionData.keys()).pop();
        }
        return null;
    }

    /**
     * @summary Commits the connected-Bridge state transition: the live socket, and the retirement of
     * any prior spawn failure.
     *
     * A named method rather than two inline assignments because the retirement is the half that is
     * hard to witness — the failure-to-recovery path needs a CONNECTED state, and a spec that only
     * starts another spawn clears at attempt-start instead and passes with this deleted. Driving the
     * same method production drives is what makes the recovery assertion able to fail.
     *
     * @param {Object} ws The live Bridge WebSocket.
     * @returns {void}
     */
    markBridgeConnected(ws) {
        this.bridgeSocket              = ws;
        this.hasAttemptedInitialConnect = true;
        this.clearReconnectTimer();

        // A live connection is proof the previous failure no longer describes reality. Leaving it set
        // reports `{connected: true, spawnFailure: 'ENOENT'}` — internally contradictory, and it sends
        // an operator hunting a problem that is already resolved.
        this.lastSpawnFailure = null
    }

    /**
     * @summary The status `healthcheck` reads: sessions and who addressed them, windows, Bridge state and peers.
     * @returns {Object}
     */
    getStatus() {
        const
            sessions = [],
            windows  = [];

        for (const [id, meta] of this.sessionData.entries()) {
            const addressed = meta.addressed ?? null;

            sessions.push({
                id,
                appName       : meta.appName ?? null,
                environment   : meta.environment ?? null,
                userAgent     : meta.userAgent ?? null,
                isSharedWorker: meta.isSharedWorker ?? null,
                connectedAt   : meta.connectedAt,
                activeApps    : meta.windows ? meta.windows.size : 0,
                // Who drove this session: the first addresser is the closest thing to "who opened it" (a page a
                // seat's browser opened announces no seat), the last is who is in it now. Access stays shared.
                firstAddressedBy: addressed?.first ?? null,
                lastAddressedBy : addressed?.last ?? null,
                addressedBy     : addressed ? addressed.agents.map(entry => entry.agentId) : [],
                addressedByMe   : !!addressed?.agents.some(entry => entry.agentId === this.bridgeIdentity)
            });

            if (meta.windows) {
                for (const win of meta.windows.values()) {
                    windows.push({
                        id     : win.windowId,
                        appName: win.appName,
                        width  : win.outerRect?.width,
                        height : win.outerRect?.height,
                        x      : win.outerRect?.x,
                        y      : win.outerRect?.y
                    })
                }
            }
        }

        return {
            sessions,
            windows,
            bridgeConnected  : !!this.bridgeSocket,
            bridgeConnecting : Boolean(this.#ensureConnectPromise),
            agentId          : this.agentId,
            registeredAgentId: this.registeredAgentId,
            agents           : Array.from(this.activeAgents),
            // Resolved at the use site from the SSOT, exactly like `createBridgeUrl()` and the spawn
            // path. Reporting a class-field default here is how healthcheck came to answer 8081 for
            // a server configured on another port — the operator then debugs the wrong socket.
            port             : aiConfig.port,
            // Sanitized on capture, not here: an operator needs to know the Bridge failed to spawn
            // and why, without the payload carrying host paths or argv.
            lastSpawnFailure : this.lastSpawnFailure,
            // Known before any spawn is attempted, and a code for the same reason
            cwdFinding       : this.getCwdFinding()
        }
    }

    /**
     * @param {String} agentId
     */
    handleAgentConnected(agentId) {
        // Ignore self
        if (agentId !== this.bridgeIdentity) {
            logger.info(`Agent connected: ${agentId}`);
            this.activeAgents.add(agentId);
        }
    }

    /**
     * @param {String} agentId
     */
    handleAgentDisconnected(agentId) {
        if (this.activeAgents.has(agentId)) {
            logger.info(`Agent disconnected: ${agentId}`);
            this.activeAgents.delete(agentId);
        }
    }

    /**
     * @param {String} appWorkerId
     * @param {String} [appName='Unknown']
     * @param {Object|null} [addressed=null] The Bridge's snapshot of who drove the App before this server joined:
     * `{first, last, agents: [{agentId, count, lastAt}]}`
     */
    handleAppConnected(appWorkerId, appName = 'Unknown', addressed = null) {
        logger.info(`App Worker connected: ${appWorkerId} (${appName})`);
        this.sessionData.set(appWorkerId, {
            addressed  : addressed ?? null,
            appName,
            connectedAt: Date.now(),
            logs       : [],
            sessionId  : appWorkerId
        });
    }

    /**
     * @summary Folds a Bridge `app_addressed` frame into the session: who drove it first, who last, who at all.
     * @param {Object} frame
     * @param {String} frame.appWorkerId
     * @param {String} frame.agentId
     * @param {Number} frame.at
     */
    handleAppAddressed({appWorkerId, agentId, at}) {
        const meta = this.sessionData.get(appWorkerId);

        if (!meta) return;

        const stamp = {agentId, at};

        meta.addressed ??= {first: stamp, last: stamp, agents: []};
        meta.addressed.last = stamp;

        const entry = meta.addressed.agents.find(item => item.agentId === agentId);

        if (entry) {
            entry.count++;
            entry.lastAt = at
        } else {
            meta.addressed.agents.push({agentId, count: 1, lastAt: at})
        }
    }

    /**
     * @summary The live sessions as the target resolver names them in a refusal: id, app name, last addresser.
     * @returns {Object[]}
     */
    describeSessions() {
        return Array.from(this.sessionData, ([id, meta]) => ({
            id,
            appName        : meta.appName ?? null,
            lastAddressedBy: meta.addressed?.last ?? null
        }))
    }

    /**
     * @summary Retires only the departed App Worker's pending calls, without cancelling renderer work.
     * @param {String} appWorkerId
     */
    handleAppDisconnected(appWorkerId) {
        logger.info(`App Worker disconnected: ${appWorkerId}`);
        this.sessionData.delete(appWorkerId);
        for (const [id, pending] of this.pendingRequests) {
            if (pending.sessionId === appWorkerId) {
                const error = new Error(`App Worker ${appWorkerId} disconnected`);
                error.code = TARGET_DISCONNECTED_ERROR_CODE;
                error.sessionId = appWorkerId;
                this.settleRequest(id, error);
            }
        }
    }

    /**
     * Handles unwrapped message from an App.
     * @param {String} sessionId
     * @param {Object} message
     */
    handleAppMessage(sessionId, message) {
        // 1. Response to a pending request
        if (message.id && (message.result !== undefined || message.error !== undefined)) {
            this.resolveRequest(sessionId, message);
            return;
        }

        // 2. Notification (e.g. window_connected)
        if (message.method) {
            this.handleNotification(sessionId, message);
        }
    }

    /**
     * Handles messages received from the Bridge.
     * @param {Buffer} data
     */
    handleBridgeMessage(data) {
        try {
            const payload = JSON.parse(data.toString());
            logBridgePayload(payload, {
                logger,
                debug   : aiConfig.debug,
                maxChars: aiConfig.bridgePayloadDebugMaxChars
            });

            switch (payload.type) {
                case 'app_connected':
                    this.handleAppConnected(payload.appWorkerId, payload.appName, payload.addressed);
                    break;
                case 'app_addressed':
                    this.handleAppAddressed(payload);
                    break;
                case 'app_disconnected':
                    this.handleAppDisconnected(payload.appWorkerId);
                    break;
                case 'app_message':
                    this.handleAppMessage(payload.appWorkerId, payload.message);
                    break;
                case 'agent_connected':
                    this.handleAgentConnected(payload.agentId);
                    break;
                case 'agent_disconnected':
                    this.handleAgentDisconnected(payload.agentId);
                    break;
                default:
                    logger.debug('Unknown message type from Bridge:', payload.type);
            }
        } catch (err) {
            logger.error('Error parsing Bridge message:', err);
        }
    }

    /**
     * Handles notifications (updates metadata).
     * @param {String} sessionId
     * @param {Object} message
     */
    handleNotification(sessionId, message) {
        if (message.method === 'console_log') {
            const meta = this.sessionData.get(sessionId);
            if (meta) {
                meta.logs = meta.logs || [];
                meta.logs.push(message.params);
                // Keep last 1000 logs
                if (meta.logs.length > 1000) {
                    meta.logs.shift();
                }
            }
            return;
        }

        if (message.method === 'register') {
            const meta = this.sessionData.get(sessionId);
            if (meta) {
                Object.assign(meta, message.params);
                logger.info(`Registered App Worker: ${meta.appWorkerId}`);
            }
            return;
        }

        if (message.method === 'window_connected') {
            const meta = this.sessionData.get(sessionId);
            if (meta) {
                meta.windows = meta.windows || new Map();
                meta.windows.set(message.params.windowId, {
                    ...message.params,
                    connectedAt: Date.now()
                });
                logger.info(`Window connected: ${message.params.windowId}`);
            }
            return;
        }

        if (message.method === 'window_disconnected') {
            const meta = this.sessionData.get(sessionId);
            if (meta && meta.windows) {
                meta.windows.delete(message.params.windowId);
                logger.info(`Window disconnected: ${message.params.windowId}`);
            }
            return;
        }

        // Log other methods
        logger.debug(`Notification from ${sessionId}: ${message.method}`);
    }

    /**
     * Tool handler: Manages the WebSocket server connection.
     * @param {Object} opts
     * @param {String} opts.action 'start' | 'stop'
     * @returns {Promise<Object>}
     */
    async manageConnection({action}) {
        logger.info(`Tool: manage_connection called with action=${action}`);

        if (action === 'start') {
            this.manualDisconnect = false;
            this.clearReconnectTimer();
            await this.ensureBridgeAndConnect();
            const status = this.getStatus();

            if (status.bridgeConnected) {
                return {message: 'Neural Link Bridge started and connected successfully.'};
            } else {
                throw new Error('Failed to connect to Neural Link Bridge after spawn attempt.');
            }
        } else if (action === 'stop') {
            // 1. Disconnect Client
            this.disconnectFromBridge();

            // 2. Kill Process
            if (this.bridgeProcess) {
                await this.stopBridgeProcess(this.bridgeProcess, {port: this.spawnedBridgePort});
                this.bridgeProcess     = null;
                this.spawnedBridgePort = null;
                logger.info('Bridge process terminated.');
                return {message: 'Neural Link Bridge stopped.'};
            } else {
                logger.warn('No managed Bridge process found. Server might have been started externally.');
                return {message: 'Disconnected. Bridge process was not managed by this session (not killed).'};
            }
        }

        throw new Error(`Invalid action: ${action}`);
    }

    /**
     * @summary Marks the connection as manually disconnected, clears the reconnect timer, closes any
     * active Bridge WebSocket, and clears tracked session state.
     * @returns {void}
     */
    disconnectFromBridge() {
        this.manualDisconnect = true;
        this.clearReconnectTimer();

        if (this.bridgeSocket) {
            try {
                this.bridgeSocket.close()
            } catch {}
            this.bridgeSocket = null
        }

        this.registeredAgentId = null;
        this.sessionData.clear();
        this.activeAgents.clear()
    }

    /**
     * @summary Checks whether a TCP listener is accepting connections on the given Bridge port.
     * @param {Object} options
     * @param {String} [options.host='127.0.0.1']
     * @param {Number} options.port
     * @param {Number} [options.timeoutMs=200]
     * @returns {Promise<Boolean>}
     */
    isBridgePortListening({host = '127.0.0.1', port, timeoutMs = 200} = {}) {
        if (!Number.isInteger(port) || port <= 0) {
            return Promise.reject(new Error('ConnectionService#isBridgePortListening requires a valid port.'))
        }

        return new Promise(resolve => {
            const socket  = net.connect({host, port});
            let   settled = false;

            const finish = listening => {
                if (settled) return;

                settled = true;
                socket.destroy();
                resolve(listening)
            };

            socket.setTimeout(timeoutMs);
            socket.once('connect', () => finish(true));
            socket.once('timeout', () => finish(false));
            socket.once('error',   () => finish(false))
        })
    }

    /**
     * @summary Sends a signal to a spawned Bridge process and, on POSIX, its detached process group.
     * @param {Object} bridgeProcess
     * @param {String} [signal='SIGTERM']
     * @returns {void}
     */
    signalBridgeProcess(bridgeProcess, signal = 'SIGTERM') {
        const pid = Number(bridgeProcess?.pid);

        if (process.platform !== 'win32' && Number.isInteger(pid) && pid > 0) {
            try {
                process.kill(-pid, signal)
            } catch (error) {
                if (error?.code !== 'ESRCH') {
                    logger.warn(`[ConnectionService] Failed to signal Bridge process group -${pid} (${signal}): ${error.message}`)
                }
            }
        }

        try {
            bridgeProcess.kill(signal)
        } catch (error) {
            if (error?.code !== 'ESRCH') {
                logger.warn(`[ConnectionService] Failed to signal Bridge process (${signal}): ${error.message}`)
            }
        }
    }

    /**
     * @summary Checks whether the spawned Bridge process or its POSIX process group is still alive.
     * @param {Object} bridgeProcess
     * @returns {Boolean}
     */
    isBridgeProcessAlive(bridgeProcess) {
        const pid = Number(bridgeProcess?.pid);

        if (!Number.isInteger(pid) || pid <= 0) {
            return false
        }

        if (process.platform !== 'win32') {
            try {
                process.kill(-pid, 0);
                return true
            } catch (error) {
                if (error?.code === 'EPERM') return true
            }
        }

        try {
            process.kill(pid, 0);
            return true
        } catch (error) {
            return error?.code === 'EPERM'
        }
    }

    /**
     * @summary Terminates a Bridge process spawned by this service and waits until its listener port closes.
     *
     * `spawnBridge` launches `npm run ai:server-neural-link` with `detached: true`, placing `npm` and its
     * child `run-bridge.mjs` in a dedicated process group (`pgid === bridgeProcess.pid`). Signaling only
     * `bridgeProcess.kill()` kills the `npm` wrapper and leaves `run-bridge.mjs` bound to the Bridge port.
     * This method signals the process group, polls until both the group and the Bridge port close, escalates
     * to `SIGKILL` when needed, and throws if the port remains open after `timeoutMs`.
     * @param {Object} bridgeProcess
     * @param {Object} options
     * @param {Number} [options.pollIntervalMs=50]
     * @param {Number} options.port
     * @param {Number} [options.sigkillAfterMs=1500]
     * @param {Number} [options.timeoutMs=5000]
     * @returns {Promise<void>}
     */
    async stopBridgeProcess(bridgeProcess, {
        pollIntervalMs = 50,
        port,
        sigkillAfterMs = 1500,
        timeoutMs      = 5000
    } = {}) {
        if (!Number.isInteger(port) || port <= 0) {
            throw new Error('ConnectionService#stopBridgeProcess requires a valid port.')
        }
        const startedAt = Date.now();
        let   escalated = false;

        this.signalBridgeProcess(bridgeProcess, 'SIGTERM');

        while (Date.now() - startedAt < timeoutMs) {
            const [portListening, processAlive] = await Promise.all([
                this.isBridgePortListening({port}),
                Promise.resolve(this.isBridgeProcessAlive(bridgeProcess))
            ]);

            if (!portListening && !processAlive) {
                return
            }

            if (!escalated && Date.now() - startedAt >= sigkillAfterMs) {
                escalated = true;
                this.signalBridgeProcess(bridgeProcess, 'SIGKILL')
            }

            await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
        }

        if (!escalated) {
            this.signalBridgeProcess(bridgeProcess, 'SIGKILL')
        }

        if (await this.isBridgePortListening({port})) {
            throw new Error(`Failed to stop Neural Link Bridge: port ${port} is still listening.`)
        }
    }

    /**
     * Resolves a pending RPC request.
     * @summary Unrelated app replies leave the expected owner's request and timeout intact.
     * @param {String} sessionId The App Worker that sent the response.
     * @param {Object} message
     */
    resolveRequest(sessionId, message) {
        const pending = this.pendingRequests.get(message.id);
        if (pending && pending.sessionId === sessionId) {
            logger.info(`[ConnectionService] Received response for ${message.id} from ${sessionId}`);
            this.settleRequest(message.id, message.error ? new Error(message.error.message || 'Unknown RPC Error') : null,
                message.result);
        }
    }

    /**
     * @summary Removes one pending entry and its deadline before notifying its caller, at most once.
     * @param {String} id The requester-independent message ID.
     * @param {Error|null} error A rejection reason, or null for a reply result.
     * @param {*} [result] The successful reply value.
     * @returns {Boolean} True when this call settled a still-pending entry.
     * @protected
     */
    settleRequest(id, error, result) {
        const pending = this.pendingRequests.get(id);
        if (!pending) return false;

        this.pendingRequests.delete(id);
        clearTimeout(pending.timeout);
        if (error) pending.reject(error);
        else pending.resolve(result);
        return true;
    }

    /**
     * Opens the detached Bridge stdout/stderr log file.
     * @param {String} [filePath=getBridgeStdioLogPath()]
     * @returns {Number}
     */
    openBridgeLogFile(filePath = getBridgeStdioLogPath()) {
        fs.mkdirSync(path.dirname(filePath), {recursive: true});

        return fs.openSync(filePath, 'a')
    }

    /**
     * Spawns a detached child process. Kept as a method so tests can verify spawn wiring without
     * launching the live Bridge.
     * @param {String} command
     * @param {String[]} args
     * @param {Object} options
     * @returns {Object}
     */
    spawnBridgeProcess(command, args, options) {
        return spawn(command, args, options)
    }

    /**
     * Spawns the Bridge process.
     * @param {Object} [options={}]
     * @param {String} [options.logPath=aiConfig.logPath] Directory for spawned Bridge stdout/stderr.
     * @param {Number} [options.port=aiConfig.port] Port passed to the spawned Bridge process.
     * @param {Number} [options.startupDelayMs=200] Initial settle delay before readiness polling begins.
     * @returns {Promise<void>}
     */
    async spawnBridge({logPath = aiConfig.logPath, port = aiConfig.port, startupDelayMs = 200} = {}) {
        // `this.cwd || process.cwd()` was a hidden-default fallback, and it substituted the WRONG
        // value silently. A GUI-launched MCP server has `process.cwd() === '/'`, so `npm run` looked
        // for `/package.json`, the Bridge never started, and the resulting ECONNREFUSED took the whole
        // server down — the seat lost every Neural Link tool for the session.
        //
        // The cwd is assigned by the entrypoint (`--cwd` → `Server.mjs`), but this singleton is
        // constructed at module import, so an auto-connect can outrun that assignment. Failing loudly
        // here is what makes the race legible: a named error names the missing input, where `/` named
        // nothing and produced an ENOENT three layers away. A hidden default that substitutes a
        // wrong value is worse than no default: it converts a missing input into a distant symptom.
        return new Promise((resolve, reject) => {
            const args    = ['run', BRIDGE_NPM_SCRIPT];
            const file    = getBridgeStdioLogPath({logPath});
            const logFile = this.openBridgeLogFile(file);

            // Checked AFTER argument validation and immediately before the spawn: a caller who passed
            // a bad `logPath` should hear about their argument, not about instance state they did not
            // supply. Both refusals still precede any process launch.
            if (!this.cwd) {
                throw new Error(
                    'ConnectionService.spawnBridge: `cwd` is unresolved. It is supplied by the Neural ' +
                    'Link MCP entrypoint (`--cwd`) and must be assigned before a spawn. Refusing to ' +
                    'substitute process.cwd() — on a GUI-launched server that is `/`, and the Bridge ' +
                    'cannot start there.'
                );
            }

            // An assigned cwd that cannot run the script is refused here rather than spawned: `npm run` would
            // exit 1 a moment later, and the caller would hear about a socket.
            if (this.getCwdFinding()) {
                throw new Error(
                    `ConnectionService.spawnBridge: ${this.cwd} defines no \`${BRIDGE_NPM_SCRIPT}\` script, so ` +
                    `no Bridge can start there. ${BRIDGE_CWD_RULE}`
                );
            }

            this.spawnedBridgePort = port;
            this.bridgeProcess     = this.spawnBridgeProcess('npm', args, {
                cwd     : this.cwd,
                detached: true,
                env     : {...process.env, NEO_NL_PORT: String(port)},
                stdio   : ['ignore', logFile, logFile]
            });

            // A spawn failure arrives as an asynchronous 'error' EVENT, not a throw and not a
            // rejection — so `boot()`'s try/catch cannot see it, and an unhandled 'error' on an
            // EventEmitter is fatal to the process. Without this listener a Bridge that cannot be
            // spawned (missing cwd, npm not on PATH) takes the whole MCP server down with it —
            // the opposite of the survivability this boot path exists to provide. Rejecting instead
            // routes the failure back into the caller's existing non-fatal handling.
            // This attempt owns the reported state from here on. Without the reset, a failure from a
            // previous attempt outlives it and is still reported after a later attempt succeeds.
            this.lastSpawnFailure = null;

            let   startupTimer  = null;
            const settleResolve = () => {
                if (startupTimer) {
                    clearTimeout(startupTimer);
                    startupTimer = null;
                }
                resolve()
            };

            this.bridgeProcess.once('error', error => {
                // Sanitized deliberately: `error.message` carries the spawn path and argv, and this
                // value travels to any healthcheck caller. The code (ENOENT, EACCES) is what an
                // operator acts on; the path is what leaks.
                if (startupTimer) {
                    clearTimeout(startupTimer);
                    startupTimer = null;
                }
                this.lastSpawnFailure = error.code || 'BRIDGE_SPAWN_FAILED';
                logger.error(`[ConnectionService] Bridge spawn failed: ${error.message}`);
                reject(error)
            });

            // `error` fires only when the process could not be CREATED. The failure that actually
            // shows up in production is the opposite: `npm` starts fine and its script exits
            // non-zero a moment later. That path emits `exit`, never `error`, so it was invisible —
            // the spawn resolved, the Bridge was dead, and healthcheck had nothing to attribute.
            this.bridgeProcess.once('exit', (code, signal) => {
                if (code) {
                    this.lastSpawnFailure = `BRIDGE_EXIT_${code}`;
                    logger.error(`[ConnectionService] Bridge exited with code ${code}`)
                } else if (signal) {
                    this.lastSpawnFailure = `BRIDGE_SIGNAL_${signal}`;
                    logger.error(`[ConnectionService] Bridge terminated on ${signal}`)
                }
                settleResolve()
            });

            this.bridgeProcess.unref();

            // Honors the PARAMETER it declares. Readiness polling in `ensureBridgeAndConnect` handles
            // slow cold-start binds beyond this initial settle window.
            startupTimer = setTimeout(settleResolve, startupDelayMs);
        });
    }

    /**
     * Waits for a session matching the given ID or AppName to become active.
     * @param {String} target The appWorkerId or appName to wait for.
     * @param {Number} [timeout=10000] Ms to wait before rejecting.
     * @returns {Promise<String>} The matched appWorkerId.
     */
    async waitForSession(target, timeout = 10000) {
        const check = () => {
             // Tolerate a non-string target (e.g. an unresolved worker-id envelope): degrade to a clean
             // timeout rather than a TypeError. Callers should pass a string appWorkerId or appName.
             const targetLower = String(target ?? '').toLowerCase();
             for (const [id, meta] of this.sessionData.entries()) {
                 if (id === target || meta.appName?.toLowerCase() === targetLower) {
                     return id;
                 }
             }
             return null;
        };

        let found = check();
        if (found) return found;

        return new Promise((resolve, reject) => {
            const startTime = Date.now();
            const interval  = setInterval(() => {
                found = check();
                if (found) {
                    clearInterval(interval);
                    resolve(found);
                } else if (Date.now() - startTime > timeout) {
                    clearInterval(interval);
                    reject(new Error(`waitForSession timed out looking for: ${target}`));
                }
            }, 100);
        });
    }
}

export default Neo.setupClass(ConnectionService);
