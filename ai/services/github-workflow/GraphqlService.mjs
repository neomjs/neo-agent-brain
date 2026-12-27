import {exec}                                  from 'child_process';
import {promisify}                             from 'util';
import Base                                    from 'neo.mjs/src/core/Base.mjs';
import logger                                  from '../../mcp/server/github-workflow/logger.mjs';
import {executeGraphqlRequest, fetchWithRetry} from '../shared/forgeGraphqlTransport.mjs';

const execAsync = promisify(exec);

/**
 * @summary A centralized, singleton service for interacting with the GitHub GraphQL API.
 *
 * This service encapsulates all the logic for making authenticated GraphQL queries and mutations.
 * It resolves the credential (explicit override → `GH_TOKEN` → `GITHUB_TOKEN` → cached `gh auth
 * token`; see {@link #getAuthToken}), attaches it to all outgoing requests, and provides a generic
 * `query` method for executing GraphQL operations plus basic error handling.
 *
 * @class Neo.ai.services.github-workflow.GraphqlService
 * @extends Neo.core.Base
 * @singleton
 */
class GraphqlService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.github-workflow.GraphqlService'
         * @protected
         */
        className: 'Neo.ai.services.github-workflow.GraphqlService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * The GitHub GraphQL API endpoint.
         * @member {String} apiUrl='https://api.github.com/graphql'
         * @protected
         */
        apiUrl: 'https://api.github.com/graphql',
        /**
         * The GitHub REST API base URL. REST requests share this service's resolved credential
         * and retry machinery (see {@link #rest}), so REST writes run through the same
         * authenticated, retry-equipped path as GraphQL instead of a fresh per-call `spawn('gh')`.
         * @member {String} restApiUrl='https://api.github.com'
         * @protected
         */
        restApiUrl: 'https://api.github.com',
        /**
         * Optional explicit token override for tests or controlled embedded callers. Outranks every
         * other source. Absent it, runtime auth reads `GH_TOKEN`/`GITHUB_TOKEN` and falls back to
         * `gh auth token` for interactive use, never for a seat (see {@link #getAuthToken}).
         * @member {String|null} authTokenOverride=null
         * @protected
         */
        authTokenOverride: null,
        /**
         * Maximum retry attempts for transient GitHub transport/gateway failures.
         * @member {Number} maxRetryAttempts=3
         * @protected
         */
        maxRetryAttempts: 3,
        /**
         * Initial retry delay in milliseconds.
         * @member {Number} retryBaseDelayMs=1000
         * @protected
         */
        retryBaseDelayMs: 1000,
        /**
         * Maximum retry delay in milliseconds.
         * @member {Number} retryMaxDelayMs=10000
         * @protected
         */
        retryMaxDelayMs: 10000,
        /**
         * Jitter ratio applied to exponential retry delays.
         * @member {Number} retryJitterRatio=0.2
         * @protected
         */
        retryJitterRatio: 0.2,
        /**
         * HTTP statuses that represent transient GitHub/proxy failures.
         * @member {Number[]} retryableHttpStatuses=[429,502,503,504]
         * @protected
         */
        retryableHttpStatuses: [429, 502, 503, 504]
    }

    /**
     * The cached GitHub authentication token.
     * @member {String|null} #authToken=null
     * @private
     */
    #authToken = null;

    /**
     * @summary Captures one credential and supported endpoint pair for a decision's reads and mutation.
     * Source metadata identifies the acquisition namespace, not an authenticated viewer. Tokens stay
     * private; later service changes affect the next operation. Existing mutation retry semantics remain.
     * @returns {Promise<Object>} Frozen {source, query, rest}; original responses remain unchanged.
     */
    async createOperationClient() {
        const apiUrl  = this.apiUrl, configuredRest = this.restApiUrl;
        const unbound = () => Object.assign(new Error('The GitHub operation requires a supported HTTPS GraphQL/REST endpoint pair.'),
            {code: 'GITHUB_SOURCE_UNBOUND'});
        let graphql, rest, restApiUrl;
        try {
            if (typeof apiUrl !== 'string' || typeof configuredRest !== 'string' ||
                apiUrl.trim() !== apiUrl || configuredRest.trim() !== configuredRest) throw unbound();
            restApiUrl = configuredRest.replace(/\/+$/, '');
            graphql = new URL(apiUrl);
            rest = new URL(restApiUrl);
        } catch {throw unbound();}
        const clean  = url => url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
        const paired = graphql.origin === rest.origin &&
            (rest.pathname === '/' && graphql.pathname === '/graphql' ||
                rest.pathname === '/api/v3' && graphql.pathname === '/api/graphql');
        if (!clean(graphql) || !clean(rest) || !paired) throw unbound();

        const token = await this.#getAuthToken();
        return Object.freeze({
            source: Object.freeze({authProvider: 'github', providerBaseUrl: restApiUrl}),
            query : (query, variables = {}, options = false) => this.#queryAt(apiUrl, token, query, variables, options, true),
            rest  : (method, requestPath, body = null, options = {}) => this.#restAt(restApiUrl, token, method, requestPath, body, true, options)
        });
    }

    /**
     * @summary Resolves the GitHub credential, preferring the ambient environment over the `gh` CLI.
     *
     * Precedence: explicit override → `GH_TOKEN` → `GITHUB_TOKEN` → cached CLI token → `gh auth token`.
     * This is the only method in the service that interacts with the `gh` CLI.
     *
     * **Why the env vars come before the CLI.** The CLI shell-out is an interactive-developer
     * affordance, and it was once the *only* path here. CI runners have no `gh` login, so a missing
     * credential surfaced as `no oauth token found for github.com` plus advice to run `gh auth login`
     * — on a machine where that is meaningless, which turned a missing-credential condition into an
     * apparent tooling fault and hid it through repeated scheduled failures. Reading the environment
     * first makes that failure mode structurally impossible for every CI consumer of this service,
     * not just the caller that surfaced it.
     *
     * **Why the env value is deliberately NOT cached.** `process.env` is already the cache — re-reading
     * it costs nothing, so memoizing it buys no performance while adding a staleness window. The
     * asymmetry with the CLI branch is therefore about cost, not safety: shelling out is expensive, so
     * that result is cached; an env read is not, so it is not.
     *
     * The staleness window matters for **long-lived in-process consumers** whose credential can be
     * re-pointed between calls — an embedded caller swapping identity, or a rotated token in a
     * persistent server. A memoized env value would keep serving the pre-rotation credential for the
     * lifetime of the process. This is NOT justified by the per-stage scoping in
     * `buildScripts/dataSyncPipeline.mjs`: that pipeline spawns a **fresh child process per stage**
     * (`executeCommand()`), so a singleton cache cannot cross stages there and its isolation does not
     * depend on this choice.
     *
     * **Invariant:** the raw token is never logged. On failure the message names the env vars to set,
     * because the previous message sent CI operators down an interactive path that cannot exist there.
     *
     * **A seat never reaches the CLI.** When `NEO_AGENT_IDENTITY` names a seat, its token must come
     * from the environment: `gh auth token` answers with the host keyring's account, which would act
     * for the seat, so the method refuses instead.
     *
     * @returns {Promise<String>} The authentication token.
     * @throws {Error} When no credential is available from the override, the environment, or the CLI,
     *     or when a seat's environment carries none.
     * @private
     */
    async #getAuthToken() {
        if (this.authTokenOverride) {
            return String(this.authTokenOverride).trim();
        }

        const envToken = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();

        if (envToken) {
            return envToken;
        }

        const seat = process.env.NEO_AGENT_IDENTITY?.trim();

        if (seat) {
            logger.error(`No GitHub token for seat '${seat}': GH_TOKEN and GITHUB_TOKEN are unset, and the \`gh\` keyring fallback is refused.`);
            throw new Error(`Could not authenticate with GitHub as '${seat}'. Set GH_TOKEN to this seat's own token; the \`gh\` keyring would act as the host's account.`);
        }

        if (this.#authToken) {
            return this.#authToken;
        }

        try {
            const { stdout } = await execAsync('gh auth token');
            this.#authToken = stdout.trim();
            return this.#authToken;
        } catch (e) {
            logger.error('Failed to get a GitHub token: neither GH_TOKEN nor GITHUB_TOKEN is set, and the `gh` CLI holds no token.', e);
            throw new Error('Could not authenticate with GitHub. Set GH_TOKEN or GITHUB_TOKEN (CI), or run `gh auth login` (interactive).');
        }
    }

    /**
     * Executes a GraphQL query or mutation against the GitHub API.
     * @param {string}         query                         The GraphQL query string.
     * @param {object}         [variables={}]                Optional variables for the query.
     * @param {boolean|object} [options=false]               Legacy boolean enables sub-issues; object form configures behavior.
     * @param {boolean}        [options.enableSubIssues=false] Whether to enable sub-issues feature header.
     * @param {boolean}        [options.strict=true]         Whether any GraphQL `errors` entry is a hard failure.
     * @returns {Promise<object>} The `data` object, or `{data, errors}` for non-strict partial-data responses.
     * @throws {Error} If the request fails, or if strict GraphQL error handling rejects the response.
     */
    async query(query, variables={}, options=false) {
        const enableSubIssues = typeof options === 'boolean' ? options : Boolean(options?.enableSubIssues);
        const strict          = typeof options === 'object' ? options?.strict !== false : true;
        const token           = await this.#getAuthToken();

        return this.#queryAt(null, token, query, variables, {enableSubIssues, strict});
    }

    /** @summary Runs shared GraphQL handling; ordinary callers retain their live endpoint lookup on each retry. */
    async #queryAt(apiUrl, token, query, variables, options, bound = false) {
        const enableSubIssues = typeof options === 'boolean' ? options : Boolean(options?.enableSubIssues);
        const strict          = typeof options === 'object' ? options?.strict !== false : true;

        const headers = {
            'Content-Type' : 'application/json',
            'Authorization': `bearer ${token}`
        };

        // Sub-issues require a feature flag header
        if (enableSubIssues) {
            headers['GraphQL-Features'] = 'sub_issues';
        }

        return executeGraphqlRequest({
            url                : bound ? apiUrl : () => this.apiUrl,
            headers,
            query,
            variables,
            strict,
            attachGraphqlErrors: true,
            bound,
            forgeName          : 'GitHub',
            logPrefix          : 'GraphqlService',
            logger,
            retryConfig        : this
        });
    }

    /**
     * @summary Executes an authenticated request against the GitHub REST API.
     *
     * Shares the cached `gh auth token` (`#getAuthToken`) and the transient-failure retry
     * machinery used by {@link #query}, so REST writes run through the same single,
     * cached-token, retry-equipped path as the GraphQL tools — instead of a fresh per-call
     * `spawn('gh')` that re-resolves gh-auth on every invocation.
     *
     * REST is preferred (over a GraphQL mutation) where the operation accepts human-facing
     * names/logins directly — e.g. issue labels and assignees — avoiding the extra node-ID
     * resolution a GraphQL mutation would require, and preserving the exact semantics of the
     * `gh` command it replaces.
     *
     * @param {String} method         HTTP method, e.g. 'GET', 'POST', 'PATCH', 'DELETE'.
     * @param {String} path           REST path beginning with '/', e.g. '/repos/owner/name/issues'.
     * @param {Object} [body=null]    Optional JSON request body; omitted for bodyless methods.
     * @param {Object} [options={}]   Optional request behavior (`{retry: false}` disables transient retries for non-idempotent writes).
     * @returns {Promise<Object|null>} The parsed JSON response, or `null` for an empty `204` response.
     * @throws {Error} If authentication fails, or the request fails after exhausting transient retries.
     */
    async rest(method, path, body=null, options={}) {
        const token = await this.#getAuthToken();

        return this.#restAt(null, token, method, path, body, false, options);
    }

    /** @summary Runs shared REST handling; ordinary calls capture their base at request construction as before. */
    async #restAt(restApiUrl, token, method, path, body, bound = false, options = {}) {
        const headers = {
            'Accept'              : 'application/vnd.github+json',
            'Authorization'       : `bearer ${token}`,
            'X-GitHub-Api-Version': '2022-11-28'
        };

        const init = {method, headers};

        if (body != null) {
            headers['Content-Type'] = 'application/json';
            init.body               = JSON.stringify(body);
        }

        const unbound = () => Object.assign(new Error('A bound REST request must stay beneath its captured API base.'),
            {code: 'GITHUB_SOURCE_UNBOUND'});
        if (bound && (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\'))) {
            throw unbound();
        }
        const url = `${bound ? restApiUrl : this.restApiUrl}${path}`;
        if (bound) {
            const target = new URL(url), base = new URL(restApiUrl);
            if (target.origin !== base.origin || target.hash ||
                !target.pathname.startsWith(`${base.pathname.replace(/\/$/, '')}/`)) throw unbound();
        }

        const retryConfig = options?.retry === false
            ? {maxRetryAttempts: 0, retryableHttpStatuses: []}
            : this;

        const response = await fetchWithRetry({
            url,
            init,
            retryConfig,
            logger,
            logPrefix          : 'GraphqlService',
            bound,
            formatNetworkReason: e   => `Transient GitHub REST transport failure (${e.message})`,
            formatHttpError    : res => `GitHub REST ${method} ${path} -> ${res.status} ${res.statusText}`,
            createHttpError    : async res => {
                let detail = '';

                try {
                    const errorBody = await res.json();
                    detail = errorBody?.message ? ` - ${errorBody.message}` : '';
                } catch (ignore) {
                    // Non-JSON error body; the status line is the best available detail.
                }

                return new Error(`GitHub REST request failed: ${method} ${path} -> ${res.status} ${res.statusText}${detail}`);
            }
        });

        if (response.status === 204) {
            return null;
        }

        return response.json();
    }
}

export default Neo.setupClass(GraphqlService);
