import {exec}                          from 'child_process';
import {promisify}                     from 'util';
import aiConfig                        from '../../mcp/server/github-workflow/config.mjs';
import BaseHealthService               from '../../mcp/server/shared/services/BaseHealthService.mjs';
import logger                          from '../../mcp/server/github-workflow/logger.mjs';
import semver                          from 'semver';
import {assertExpectedIdentity}        from '../../graph/assertExpectedIdentity.mjs';
import {formatRuntimeRevisionAdvisory} from '../shared/runtimeRevisionSkew.mjs';

const execAsync = promisify(exec);

/**
 * GitHub notification reasons that should become active wake-content signals.
 * `review_requested` is included alongside direct mentions because both are
 * user-addressed GitHub notification primitives an agent must discover in-session.
 * @type {String[]}
 */
export const GITHUB_WAKE_NOTIFICATION_REASONS = Object.freeze(['mention', 'review_requested']);

/**
 * @summary Projects a raw GitHub notification into the wake-safe shape shared by
 * the health preview and swarm-heartbeat ingestion.
 * @param {Object} notification Raw `gh api notifications` entry.
 * @returns {Object}
 */
export function projectWakeNotification(notification = {}) {
    return {
        id    : notification.id,
        reason: notification.reason,
        type  : notification.subject?.type,
        title : notification.subject?.title,
        url   : notification.subject?.url
    }
}

/**
 * @summary Filters raw GitHub notifications down to wake-relevant reasons.
 * @param {Object[]} notifications Raw `gh api notifications` payload.
 * @returns {Object[]} Wake-safe projected notifications.
 */
export function getWakeRelevantNotifications(notifications = []) {
    if (!Array.isArray(notifications)) return [];
    return notifications
        .filter(notification => GITHUB_WAKE_NOTIFICATION_REASONS.includes(notification?.reason))
        .map(projectWakeNotification)
        .filter(notification => notification.id)
}

/**
 * @summary Builds the passive healthcheck preview from the same notification
 * projection that the heartbeat lane consumes.
 * @param {Object[]} notifications Raw `gh api notifications` payload.
 * @returns {{unreadCount:Number,latest:Object[]}}
 */
export function buildNotificationPreview(notifications = []) {
    const relevant = getWakeRelevantNotifications(notifications);
    return {
        unreadCount: relevant.length,
        latest     : relevant.slice(0, 5)
    }
}

/**
 * @summary Builds open healthcheck advisories from non-fatal runtime skew observations.
 *
 * Returns an empty array when the running Brain revision is current (`behindBy === 0`) or
 * unknown (`behindBy === null`). Never mutates healthcheck `status`.
 *
 * @param {Object|null} runtimeRevision Result from {@link HealthService#resolveRuntimeRevisionSkew}.
 * @returns {Object[]}
 */
export function buildHealthAdvisories(runtimeRevision) {
    const message = formatRuntimeRevisionAdvisory(runtimeRevision);

    if (!message) {
        return [];
    }

    return [{
        axis : 'runtimeRevision',
        state: 'behind',
        message
    }];
}

/**
 * @summary Monitors and validates the GitHub CLI dependency for the MCP server.
 *
 * This service acts as a gatekeeper, ensuring that the GitHub CLI (`gh`) is properly
 * installed, authenticated, and meets version requirements before any tools are executed.
 *
 * Key responsibilities:
 * - Version validation: Ensures `gh` meets the minimum required version using semantic versioning
 * - Authentication verification: Confirms the user is logged in to github.com
 * - Intelligent caching: Reduces overhead by caching health status for 5 minutes
 * - Graceful degradation: Provides clear, actionable error messages when dependencies are missing
 * - Recovery detection: Automatically detects when issues are resolved (e.g., after `gh auth login`)
 *
 * The service is designed to be non-blocking at startup, allowing the server to run even
 * when `gh` is not available, while failing gracefully at the tool-call level with helpful
 * error messages to guide users toward resolution.
 *
 * @class Neo.ai.services.github-workflow.HealthService
 * @extends Neo.ai.mcp.server.shared.services.BaseHealthService
 * @singleton
 */
class HealthService extends BaseHealthService {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.github-workflow.HealthService'
         * @protected
         */
        className: 'Neo.ai.services.github-workflow.HealthService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * @member {Boolean} cacheHealthyResponses=true
         * @protected
         */
        cacheHealthyResponses: true,
        /**
         * GitHub Workflow accepts both `healthy` and `degraded` so degraded identity-drift diagnostics stay readable.
         * @member {String[]} ensureHealthyAcceptStatuses=['healthy', 'degraded']
         * @protected
         */
        ensureHealthyAcceptStatuses: ['healthy', 'degraded'],
        /**
         * @member {Object} runtimeFreshnessConfig
         * @protected
         */
        runtimeFreshnessConfig: {
            serverKey          : 'github-workflow',
            serviceName        : 'GitHub Workflow MCP server',
            includeConfigDigest: false,
            identityLabel      : 'schema identity',
            restartScope       : 'cached tool definitions',
            unavailableSummary : 'git metadata and OpenAPI digest'
        },
        /**
         * @member {String} serviceLabel='GitHub CLI'
         * @protected
         */
        serviceLabel: 'GitHub CLI'
    }

    /**
     * GitHub Workflow logger reference for BaseHealthService cache/transition diagnostics.
     * @member {Object} logger
     * @protected
     */
    logger = logger;

    /**
     * Optional unit-test seam replacing `execAsync` for `gh` CLI probes in {@link performHealthCheck}.
     * @member {Function|null} commandRunner
     */
    commandRunner = null;

    /**
     * Optional unit-test seam for injecting the authenticated GitHub login read. Defaults to
     * resolving it via `gh api user --jq .login`; tests inject a drifted login to exercise the
     * degraded path without a live `gh`.
     * @member {Function|null} agentLoginReader
     */
    agentLoginReader = null;

    /**
     * Injectable reader for the Memory-Core self-identity — the second surface that shares the
     * agent's token. Its source (the MCP request context) lives above this service layer, so the
     * github-workflow server injects it at wire-up; left null elsewhere, where the GitHub-login leg
     * still asserts. A null or unresolvable read skips the Memory-Core leg rather than failing the
     * healthcheck on a missing supplementary signal. Mirrors {@link agentLoginReader}.
     * @member {Function|null} memoryCoreIdentityReader
     */
    memoryCoreIdentityReader = null;

    /**
     * @summary Supplies the GitHub Workflow runtime-freshness tracker options with `rootDir`
     * read inline from `aiConfig.projectRoot`.
     * @returns {Object}
     * @protected
     */
    getRuntimeFreshnessOptions() {
        return {...super.getRuntimeFreshnessOptions(), rootDir: aiConfig.projectRoot};
    }

    /**
     * @summary Extracts GitHub CLI detail lines for `ensureHealthy()` failure formatting.
     * @param {Object} health Payload returned by `healthcheck()`.
     * @returns {String[]}
     * @protected
     */
    getHealthErrorDetails(health) {
        return health.githubCli.details;
    }

    /**
     * Executes a shell command via the injected test seam or `execAsync`.
     * @param {String} command
     * @returns {Promise<{stdout: String, stderr: String}>}
     * @protected
     */
    execCommand(command) {
        return (this.commandRunner || execAsync)(command);
    }

    /**
     * Verifies that the user is authenticated with GitHub via the `gh` CLI.
     *
     * Intent: Authentication is required for all GitHub API operations. This check
     * ensures the user has run `gh auth login` and has valid credentials stored.
     *
     * @returns {Promise<Object>} {authenticated: boolean, error?: string}
     * @private
     */
    async #checkGhAuth() {
        try {
            const {stdout, stderr} = await this.execCommand('gh auth status');

            return this.#parseAuthOutput(this.#combineOutput(stdout, stderr));
        } catch (e) {
            return {
                authenticated: false,
                error        : this.#interpretExecError(e)
                    ? 'GitHub CLI is not installed or not available in PATH. Please install it or run `gh auth login`.'
                    : 'GitHub CLI is not authenticated. Please run `gh auth login`.'
            };
        }
    }

    /**
     * Checks if the GitHub CLI is installed and meets the minimum version requirement.
     *
     * Intent: This is the most critical check. Without `gh` installed, no GitHub
     * operations are possible. The version check ensures compatibility with the
     * specific `gh` commands and flags we rely on (e.g., `--json` output formats).
     *
     * We use semantic versioning comparison via the `semver` library to correctly
     * handle version strings like "2.10.0" vs "2.9.0" (which would fail with string
     * comparison).
     *
     * @returns {Promise<Object>} {installed: boolean, versionOk: boolean, version: string|null, error?: string}
     * @private
     */
    async #checkGhVersion() {
        try {
            const {stdout, stderr} = await this.execCommand('gh --version');

            return this.#parseVersionOutput(this.#combineOutput(stdout, stderr), aiConfig.minGhVersion);
        } catch (e) {
            return {
                installed: false,
                versionOk: false,
                version  : null,
                error    : this.#interpretExecError(e)
                    ? 'GitHub CLI is not installed. Please install it from https://cli.github.com/'
                    : 'GitHub CLI is not installed or could not be queried.'
            };
        }
    }

    /**
     * @param stdout
     * @param stderr
     * @returns {string}
     */
    #combineOutput(stdout, stderr) {
        return `${stdout || ''}\n${stderr || ''}`;
    }

    /**
     * @param err
     * @returns {boolean}
     */
    #interpretExecError(err) {
        if (!err) return false;
        if (err.code === 'ENOENT') return true;
        const msg = String(err.message || err || '');
        return /not found|ENOENT|is not recognized as an internal or external command/i.test(msg);
    }

    /**
     * @summary Asserts the live authenticated identity is the EXPECTED agent (`NEO_AGENT_IDENTITY`).
     *
     * A drifted `GH_TOKEN` authenticates cleanly yet acts as the wrong identity — the silent failure
     * class that mis-attributes PRs and reviews. This resolves the live login (via {@link agentLoginReader},
     * defaulting to `gh api user --jq .login`) and, when a {@link memoryCoreIdentityReader} is injected,
     * the Memory-Core self-identity (the second surface sharing the token), then delegates the
     * fail-closed comparison to the pure `assertExpectedIdentity` core — so a drift on EITHER surface
     * degrades the healthcheck. Returns `{ok:true}` (a no-op) when no expected identity is configured,
     * fails closed when the login cannot be resolved, and skips the Memory-Core leg when its reader is
     * absent or yields nothing.
     *
     * @returns {Promise<{ok: Boolean, reason: (String|null)}>}
     */
    async checkAgentIdentity() {
        const expectedIdentity = process.env.NEO_AGENT_IDENTITY;

        // No expected identity declared (non-harness / unconfigured) — nothing to assert against.
        if (!expectedIdentity) {
            return {ok: true, reason: null};
        }

        let actualLogin;

        try {
            const readLogin = this.agentLoginReader || (async () => (await this.execCommand('gh api user --jq .login')).stdout.trim());
            actualLogin = await readLogin();
        } catch (e) {
            // The authed login could not be resolved — fail closed; a drift cannot be ruled out.
            return {ok: false, reason: `identity drift: could not resolve the authed GitHub login (${e.message})`};
        }

        // Second surface that shares the drifted token: the Memory-Core self-identity. Sourced via the
        // injected reader (its MCP request context lives above this layer); absent or unresolvable ->
        // left null so the core asserts the GitHub surface alone rather than failing the healthcheck on
        // a missing supplementary signal.
        let memoryCoreIdentity = null;

        if (this.memoryCoreIdentityReader) {
            try {
                memoryCoreIdentity = await this.memoryCoreIdentityReader();
            } catch (e) {
                memoryCoreIdentity = null;
            }
        }

        return assertExpectedIdentity({expected: expectedIdentity, actualLogin, memoryCoreIdentity});
    }

    /**
     * Performs a comprehensive health check without using the cache.
     *
     * Intent: This is the core health check logic, separated from the caching layer
     * for clarity. It systematically verifies each dependency and builds a detailed
     * status payload that can be used for diagnostics, logging, and error messages.
     *
     * The checks are performed in order of criticality:
     * 1. Installation check (if `gh` isn't installed, nothing else matters)
     * 2. Version check (ensures compatibility)
     * 3. Authentication check (required for API operations)
     *
     * @returns {Promise<object>} A comprehensive health status payload
     * @protected
     */
    async performHealthCheck() {
        const payload = {
            status   : 'healthy',
            timestamp: new Date().toISOString(),
            version  : process.env.npm_package_version || '1.0.0',
            githubCli: {
                installed    : false,
                authenticated: false,
                versionOk    : false,
                version      : null,
                details      : []
            }
        };

        payload.runtimeFreshness = await this.resolveRuntimeFreshness();
        payload.runtimeRevision  = await this.resolveRuntimeRevisionSkew();
        payload.advisories       = buildHealthAdvisories(payload.runtimeRevision);

        // Step 1: Check version and installation
        // This single check answers both "is gh installed?" and "is the version OK?"
        const versionCheck = await this.#checkGhVersion();
        payload.githubCli.installed = versionCheck.installed;
        payload.githubCli.versionOk = versionCheck.versionOk;
        payload.githubCli.version   = versionCheck.version;

        // If `gh` is not installed, this is a fatal error. No other checks matter.
        // Mark as unhealthy and return immediately.
        if (!versionCheck.installed) {
            payload.status = 'unhealthy';
            payload.githubCli.details.push(versionCheck.error);
            // Emit a short structured diagnostic line so monitoring/CI can detect
            // that `gh` is missing without parsing free-form logs.
            // Example: `[HealthService] gh-status: missing; reason=GitHub CLI is not installed...`
            logger.info(`[HealthService] gh-status: missing; reason=${versionCheck.error}`);

            return payload;
        }

        // If the version is outdated, mark as unhealthy.
        // We consider this fatal because using an older version could lead to
        // unpredictable behavior or missing features we depend on.
        if (!versionCheck.versionOk) {
            payload.status = 'unhealthy';
            payload.githubCli.details.push(versionCheck.error);
            // Note: We still continue to check auth for a complete diagnostic picture
        }

        // Step 2: Check authentication
        // Even if the version is bad, checking auth is useful for providing a
        // complete list of what needs to be fixed.
        const authCheck = await this.#checkGhAuth();
        payload.githubCli.authenticated = authCheck.authenticated;

        if (!authCheck.authenticated) {
            payload.status = 'unhealthy';
            payload.githubCli.details.push(authCheck.error);
            logger.info('[HealthService] gh-status: unauthenticated');
        } else {
            // Step 3: Identity-drift assertion. The agent IS authenticated — but is it the EXPECTED
            // agent? A drifted GH_TOKEN authenticates cleanly yet acts as the wrong identity — the
            // silent failure that mis-attributes PRs and reviews. Degrade (not unhealthy: auth is
            // valid) so a drifted token is surfaced loudly here, before any state-changing write.
            const identityResult = await this.checkAgentIdentity();

            if (!identityResult.ok) {
                payload.status                  = 'degraded';
                payload.githubCli.identityDrift = identityResult.reason;
                payload.githubCli.details.push(identityResult.reason);
                logger.warn(`[HealthService] gh-status: degraded; ${identityResult.reason}`);
            }

            // Step 4: Enrich with Notifications (Passive Inbox) if authenticated
            try {
                const { stdout }    = await this.execCommand("gh api 'notifications?participating=true'");
                const notifications = JSON.parse(stdout);
                payload.notificationPreview = buildNotificationPreview(notifications);
            } catch (e) {
                logger.warn(`[HealthService] Failed to fetch notifications for preview: ${e.message}`);
                // Don't fail the healthcheck if notifications fail, just omit the preview
            }
        }

        // If we made it here with no issues, everything is healthy
        if (payload.status === 'healthy') {
            payload.githubCli.details.push('GitHub CLI is installed, authenticated, and up to date.');
            logger.info('[HealthService] gh-status: healthy');
        }

        return payload;
    }

    #parseAuthOutput(out) {
        if (typeof out !== 'string') out = String(out || '');
        if (out.includes('Logged in to github.com')) {
            return { authenticated: true };
        }
        return { authenticated: false, error: 'Not logged in to github.com. Please run `gh auth login`.' };
    }

    #parseVersionOutput(out, minVersion = '2.0.0') {
        if (typeof out !== 'string') out = String(out || '');

        // Match version string, including pre-release versions
        const m = out.match(/gh version ([\d.]+(?:-[\w.]+)?)/);
        if (!m) {
            return { installed: false, versionOk: false, version: null, error: 'GitHub CLI is not installed. Please install it from https://cli.github.com/' };
        }
        const version = m[1];
        try {
            // Use semver library for robust version comparison
            // Handles edge cases like pre-release versions (e.g., v11.0.0-alpha.2)
            const versionOk = semver.gte(version, minVersion);

            if (versionOk) return { installed: true, versionOk: true, version };
            return { installed: true, versionOk: false, version, error: `gh version (${version}) is outdated. Please upgrade to at least ${minVersion}.` };
        } catch (e) {
            return { installed: true, versionOk: false, version, error: `Could not parse gh version: ${e.message}` };
        }
    }
}

export default Neo.setupClass(HealthService);
