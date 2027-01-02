import Base                                                                               from 'neo.mjs/src/core/Base.mjs';
import {createPlaneMailboxClient}                                                         from '../fleet/planeMailboxClient.mjs';
import {normalizeAgentIdentity, normalizeExpectedPlaneTarget, normalizeSecureMcpEndpoint} from '../fleet/mcpWireParsing.mjs';
import {agentLoginSetOf}                                                                  from '../../graph/agentIdentityParticipation.mjs';
import {buildConservativeTrustByLogin}                                                    from '../../graph/agentIdentityTrust.mjs';

/**
 * @module ai/services/shared/identityTrustClient
 * @summary Read-only Memory Core client for graph-backed author trust tiers and agent maintainer logins via
 * `who_is_online({verbose: true})`. Owns one explicitly bound `planeMailboxClient` connection, one shared
 * short-TTL `verboseAgentsCache`, and a terminal close barrier.
 */

/** @summary Returns bounded unavailable state without leaking transport diagnostics. */
const unavailable = code => Object.freeze({state: 'unavailable', code});

/**
 * @summary Owns one explicitly bound, read-only Memory Core connection for reading author trust tiers and
 * agent maintainer logins from verbose presence rows.
 * @class Neo.ai.services.shared.IdentityTrustClient
 * @extends Neo.core.Base
 */
class IdentityTrustClient extends Base {
    static config = {
        /** @member {String} className @protected */
        className: 'Neo.ai.services.shared.IdentityTrustClient',
        /** @member {String|null} baseUrl Explicit Memory Core endpoint. */
        baseUrl: null,
        /** @member {String|null} credential Caller-owned remote MC bearer. */
        credential: null,
        /** @member {String|null} expectedIdentity Independently authenticated bootstrap viewer. */
        expectedIdentity: null,
        /** @member {Object|null} expectedTarget Independently bound planeId/dataRoot. */
        expectedTarget: null,
        /** @member {Function|null} fetchImpl Explicit transport test seam. */
        fetchImpl: null,
        /** @member {Function|null} createSession Explicit session test seam. */
        createSession: null,
        /** @member {String[]} allowPlainHttpHosts Deployment-declared confidential endpoints. */
        allowPlainHttpHosts: []
    }

    /** @member {Object|null} planeClient Owned direct MC transport. @private */
    planeClient = null;
    /** @member {Promise|null} initialization Shared initial proof. @private */
    initialization = null;
    /** @member {Promise|null} closing Terminal resource barrier. @private */
    closing = null;
    /** @member {Boolean} closed Prevents reacquisition after disposal. @private */
    closed = false;
    /** @member {Object|null} verboseAgentsCache Shared short-TTL cache for verbose presence rows. @private */
    verboseAgentsCache = null;

    /** @summary Validates bootstrap inputs before allocating the passive transport. @param {Object} config */
    construct(config = {}) {
        const
            identity = normalizeAgentIdentity(config.expectedIdentity),
            target   = normalizeExpectedPlaneTarget(config.expectedTarget),
            endpoint = normalizeSecureMcpEndpoint(config.baseUrl, {allowPlainHttpHosts: config.allowPlainHttpHosts});

        if (!identity || !target || !endpoint || typeof config.credential !== 'string' || !config.credential || config.credential.trim() !== config.credential) {
            throw Object.assign(new Error('Identity trust client requires an explicit credential, authenticated viewer and remote target.'),
                {code: 'trust-source-configuration-unavailable'});
        }

        super.construct({...config, baseUrl: endpoint, expectedIdentity: identity, expectedTarget: target});
        this.planeClient = createPlaneMailboxClient({
            baseUrl            : this.baseUrl,
            credential         : this.credential,
            fetchImpl          : this.fetchImpl,
            createSession      : this.createSession,
            allowPlainHttpHosts: this.allowPlainHttpHosts
        });
    }

    /** @summary Proves the explicit identity and target on the owned plane connection. @returns {Promise<Object>} */
    async connect() {
        if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('trust-source-closed');
        try {
            this.initialization ??= this.planeClient.init({expectedIdentity: this.expectedIdentity, expectedTarget: this.expectedTarget});
            const result = await this.initialization;
            if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('trust-source-closed');
            if (!result.ok) {
                this.initialization = null;
                return unavailable(result.blockerCode ?? 'trust-source-unavailable');
            }
            return Object.freeze({state: 'bound'});
        } catch {
            if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('trust-source-closed');
            this.initialization = null;
            return unavailable('trust-source-unavailable');
        }
    }

    /**
     * @summary Reads and caches validated `who_is_online({verbose: true})` agent rows across client projections.
     * Refuses uncached (`null`) when Memory Core is unreachable, returns a non-array `agents` field, reports a
     * non-wired / zero-confidence `axes.presence.capability`, or (when `requireAccountType` is true) serves
     * pre-restart rows missing a non-empty string `accountType`. A validly mounted empty table (`agents: []`
     * with wired presence or omitted axes) remains distinct and caches as `[]`.
     * @param {Object}  [options]
     * @param {Number}  [options.maxAgeMs=15000]          Cache TTL in milliseconds (`<= 0` bypasses cache).
     * @param {Boolean} [options.requireAccountType=false] Require every returned row to carry a non-empty `accountType`.
     * @returns {Promise<Object[]|null>}
     * @protected
     */
    async readVerboseAgents({maxAgeMs = 15000, requireAccountType = false} = {}) {
        if (this.closed || this.isDestroying || this.isDestroyed) return null;

        const cached = maxAgeMs > 0 && this.verboseAgentsCache && (Date.now() - this.verboseAgentsCache.fetchedAt) < maxAgeMs
            ? this.verboseAgentsCache
            : null;

        if (cached && (!requireAccountType || cached.hasAccountType)) {
            return cached.agents;
        }

        const state = await this.connect();
        if (state.state !== 'bound') {
            this.verboseAgentsCache = null;
            return null;
        }

        try {
            const result             = await this.planeClient.callTool('who_is_online', {verbose: true});
            const presenceCapability = result?.axes?.presence?.capability;
            if (this.closed || this.isDestroying || this.isDestroyed
                || !Array.isArray(result?.agents)
                || (presenceCapability && (presenceCapability.state !== 'wired' || presenceCapability.confidence === 'none'))
            ) {
                this.verboseAgentsCache = null;
                return null;
            }

            const agents         = result.agents;
            const hasAccountType = !agents.some(row => typeof row?.accountType !== 'string' || !row.accountType.trim());

            if (requireAccountType && !hasAccountType) {
                this.verboseAgentsCache = null;
                return null;
            }

            this.verboseAgentsCache = {agents, hasAccountType, fetchedAt: Date.now()};
            return agents;
        } catch {
            this.verboseAgentsCache = null;
            return null;
        }
    }

    /**
     * @summary Reads graph-backed login -> trustTier map via `who_is_online({verbose: true})`.
     * Shares `verboseAgentsCache` for `maxAgeMs` (`maxAgeMs <= 0` bypasses cache).
     * Errors and malformed/unavailable responses return `null` without caching so callers fail closed.
     * @param {Object} [options]
     * @param {Number} [options.maxAgeMs=15000] Cache TTL in milliseconds (`<= 0` bypasses cache).
     * @returns {Promise<Map<String, String>|null>}
     */
    async readIdentityTrustByLogin({maxAgeMs = 15000} = {}) {
        const agents = await this.readVerboseAgents({maxAgeMs});
        return agents ? buildConservativeTrustByLogin(agents) : null;
    }

    /**
     * @summary Reads normalized `accountType === 'agent'` logins (plus `formerLogins`) via `who_is_online({verbose: true})`.
     * Shares `verboseAgentsCache` with {@link #readIdentityTrustByLogin} so both projections reuse one RPC within TTL.
     * Returns `null` (uncached) when Memory Core is unreachable, returns malformed data, or serves pre-restart rows
     * missing a non-empty string `accountType` (while an empty `agents: []` roster returns an empty `Set`).
     * @param {Object} [options]
     * @param {Number} [options.maxAgeMs=15000] Cache TTL in milliseconds (`<= 0` bypasses cache).
     * @returns {Promise<Set<String>|null>}
     */
    async readMaintainerLogins({maxAgeMs = 15000} = {}) {
        const agents = await this.readVerboseAgents({maxAgeMs, requireAccountType: true});
        return agents ? agentLoginSetOf(agents) : null;
    }

    /** @summary Fences new reads and drains initial proof and transport teardown exactly once. @returns {Promise<void>} */
    close() {
        this.closed             = true;
        this.verboseAgentsCache = null;
        if (!this.closing) {
            const client = this.planeClient, initialization = this.initialization, stopping = client?.close();
            this.closing = (async () => {
                await Promise.allSettled([stopping, initialization]);
                await client?.close();
            })();
        }
        return this.closing;
    }

    /** @summary Retires the owned connection when the Neo owner is destroyed. @param {...*} args */
    destroy(...args) {
        this.close().catch(() => {});
        super.destroy(...args);
    }
}

const IdentityTrustClientClass = Neo.setupClass(IdentityTrustClient);
export default IdentityTrustClientClass;

/** @summary Constructs an owned IdentityTrustClient Neo instance. @param {Object} options @returns {Object} */
export function createIdentityTrustClient(options) {
    return Neo.create(IdentityTrustClientClass, options);
}
