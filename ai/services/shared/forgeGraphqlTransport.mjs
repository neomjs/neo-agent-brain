const RETRYABLE_NETWORK_PATTERNS = [
    'fetch failed', 'network', 'terminated', 'timeout',
    'econnreset', 'etimedout', 'enotfound', 'eai_again', 'socket hang up'
];

/**
 * @summary Calculates the retry delay for a transient forge HTTP/transport failure.
 * Honors an HTTP `retry-after` header (delta seconds or HTTP date) when present, falling back
 * to capped exponential backoff with jitter bounded by `retryConfig.retryMaxDelayMs`.
 * @param {Number}        attempt         The 1-based retry attempt.
 * @param {Object}        retryConfig     Retry parameters (`retryBaseDelayMs`, `retryMaxDelayMs`, `retryJitterRatio`).
 * @param {Response|null} [response=null] The failed response, if one exists.
 * @returns {Number} Delay in milliseconds.
 */
export function getRetryDelay(attempt, retryConfig, response=null) {
    const retryAfter = response?.headers?.get?.('retry-after');

    if (retryAfter) {
        const seconds = Number(retryAfter);
        if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

        const retryAt = Date.parse(retryAfter);
        if (Number.isFinite(retryAt)) return Math.max(0, retryAt - Date.now());
    }

    const baseDelay = Math.min(retryConfig.retryMaxDelayMs, retryConfig.retryBaseDelayMs * 2 ** (attempt - 1));
    const jitter    = baseDelay * retryConfig.retryJitterRatio * Math.random();

    return Math.round(baseDelay + jitter);
}

/**
 * @summary Determines whether a thrown fetch error represents a transient network/transport failure.
 * @param {Error|*} error The thrown fetch error.
 * @returns {Boolean}
 */
export function isRetryableNetworkError(error) {
    const message = [error?.message, error?.cause?.message, error?.cause?.code, error?.code, String(error)]
        .filter(Boolean).join(' ').toLowerCase();

    return RETRYABLE_NETWORK_PATTERNS.some(pattern => message.includes(pattern));
}

/**
 * @summary Reports whether an HTTP status code is configured as retryable.
 * @param {Number} status      The HTTP response status.
 * @param {Object} retryConfig Retry parameters (`retryableHttpStatuses`).
 * @returns {Boolean}
 */
export function isRetryableHttpStatus(status, retryConfig) {
    return retryConfig.retryableHttpStatuses.includes(status);
}

/**
 * @summary Waits for the specified delay before a retry attempt.
 * @param {Number} delay Delay in milliseconds.
 * @returns {Promise<void>}
 */
export async function sleep(delay) {
    if (delay > 0) {
        await new Promise(resolve => setTimeout(resolve, delay));
    }
}

/**
 * @summary Logs a transient retry attempt and sleeps for the computed backoff delay.
 * @param {Object}        options
 * @param {Object}        options.logger          Logger exposing `.warn()`.
 * @param {String}        options.logPrefix       Service name prefix for the warning log.
 * @param {String}        options.reason          Safe retry reason for logs.
 * @param {Number}        options.attempt         The 1-based retry attempt.
 * @param {Object}        options.retryConfig     Retry parameters (`maxRetryAttempts`, delay/jitter bounds).
 * @param {Response|null} [options.response=null] The failed response, if one exists.
 * @returns {Promise<void>}
 */
export async function waitForRetry({logger, logPrefix, reason, attempt, retryConfig, response=null}) {
    const delay = getRetryDelay(attempt, retryConfig, response);

    logger.warn(`[${logPrefix}] ${reason}; retrying in ${delay}ms (attempt ${attempt}/${retryConfig.maxRetryAttempts})`);
    await sleep(delay);
}

/**
 * @summary Detects whether a GraphQL response contains usable partial data.
 *
 * A top-level `data` object with at least one non-null field (or non-empty array with a non-null
 * entry) is usable partial data; `null`, empty, or all-null payloads remain hard failures.
 *
 * @param {*} data The GraphQL `data` payload.
 * @returns {Boolean}
 */
export function hasPartialData(data) {
    if (data == null) return false;
    if (Array.isArray(data)) return data.some(item => item != null);
    if (typeof data === 'object') return Object.values(data).some(value => value != null);

    return true;
}

/**
 * @summary Executes an HTTP fetch with bounded retries on transient network errors and retryable
 * HTTP status codes.
 * @param {Object}          options
 * @param {String|Function} options.url                 Target URL or per-attempt URL resolver.
 * @param {Object}          options.init                Fetch API request options.
 * @param {Object}          options.retryConfig         Retry parameters read live per attempt.
 * @param {Object}          options.logger              Logger exposing `.warn()`.
 * @param {String}          options.logPrefix           Service prefix for retry warning logs.
 * @param {Function}        options.formatNetworkReason `(error) => String` warning message for network retries.
 * @param {Function}        options.formatHttpError     `(response) => String` retry warning / default error message.
 * @param {Function}        [options.createHttpError]   `async (response, errorMessage) => Error` custom HTTP error builder.
 * @param {Boolean}         [options.bound=false]       When `true`, sets `redirect: 'error'` so credentials never follow redirects.
 * @returns {Promise<Response>}
 */
export async function fetchWithRetry({
    url, init, retryConfig, logger, logPrefix,
    formatNetworkReason, formatHttpError, createHttpError, bound=false
}) {
    const requestInit = bound ? {...init, redirect: 'error'} : init;
    let lastResponse  = null,
        lastError     = null;

    for (let attempt = 0; attempt <= retryConfig.maxRetryAttempts; attempt++) {
        let response;

        try {
            response = await fetch(typeof url === 'function' ? url() : url, requestInit);
        } catch (e) {
            lastError    = e;
            lastResponse = null;

            if (attempt < retryConfig.maxRetryAttempts && isRetryableNetworkError(e)) {
                await waitForRetry({logger, logPrefix, reason: formatNetworkReason(e), attempt: attempt + 1, retryConfig});
                continue;
            }

            throw e;
        }

        if (response.ok) return response;

        lastResponse = response;
        lastError    = null;

        const errorMessage = formatHttpError(response);

        if (attempt < retryConfig.maxRetryAttempts && isRetryableHttpStatus(response.status, retryConfig)) {
            await waitForRetry({logger, logPrefix, reason: errorMessage, attempt: attempt + 1, retryConfig, response});
            continue;
        }

        throw createHttpError ? await createHttpError(response, errorMessage) : new Error(errorMessage);
    }

    if (lastResponse) {
        const errorMessage = formatHttpError(lastResponse);

        throw createHttpError ? await createHttpError(lastResponse, errorMessage) : new Error(errorMessage);
    }

    if (lastError) throw lastError;

    throw new Error(`${logPrefix} Request aborted: retry budget (${retryConfig.maxRetryAttempts}) prevented any attempt`);
}

/**
 * @summary Executes a forge GraphQL query or mutation through the shared retry loop and applies
 * strict vs non-strict partial-data error semantics.
 * @param {Object}          options
 * @param {String|Function} options.url                         GraphQL endpoint URL or per-attempt URL resolver.
 * @param {Object}          options.headers                     HTTP headers including the forge auth scheme.
 * @param {String}          options.query                       GraphQL query or mutation document.
 * @param {Object}          [options.variables={}]              GraphQL variables object.
 * @param {Boolean}         [options.strict=true]               Whether any GraphQL `errors` entry rejects the call.
 * @param {Boolean}         [options.attachGraphqlErrors=false] Whether to attach `error.graphqlErrors = json.errors` on throw.
 * @param {Boolean}         [options.bound=false]               When `true`, sets `redirect: 'error'`.
 * @param {String}          options.forgeName                   Display name for logs and errors (`'GitHub'` | `'GitLab'`).
 * @param {String}          options.logPrefix                   Service name prefix for retry warnings.
 * @param {Object}          options.logger                      Logger exposing `.warn()` and `.error()`.
 * @param {Object}          options.retryConfig                 Retry parameters read live per attempt.
 * @returns {Promise<Object>} Parsed `data`, or `{data, errors}` for non-strict partial-data responses.
 */
export async function executeGraphqlRequest({
    url, headers, query, variables={}, strict=true, attachGraphqlErrors=false,
    bound=false, forgeName, logPrefix, logger, retryConfig
}) {
    const response = await fetchWithRetry({
        url,
        init               : {method: 'POST', headers, body: JSON.stringify({query, variables})},
        retryConfig,
        logger,
        logPrefix,
        bound,
        formatNetworkReason: e   => `Transient ${forgeName} GraphQL transport failure (${e.message})`,
        formatHttpError    : res => `${forgeName} API request failed: ${res.status} ${res.statusText}`
    });

    const json = await response.json();

    if (json.errors) {
        if (!strict && hasPartialData(json.data)) {
            logger.warn(`${forgeName} API returned partial data with GraphQL errors:`, json.errors);
            return {data: json.data, errors: json.errors};
        }

        logger.error(`${forgeName} API returned errors:`, json.errors);
        const error = new Error(`${forgeName} API error: ${json.errors.map(e => e.message).join(', ')}`);

        if (attachGraphqlErrors) {
            error.graphqlErrors = json.errors;
        }

        throw error;
    }

    return json.data;
}
