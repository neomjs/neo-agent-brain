import {execFile}             from 'node:child_process';
import fs                     from 'fs-extra';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';
import {promisify}            from 'node:util';
import {readDeployedRevision} from './deployedRevision.mjs';

const
    __dirname                   = path.dirname(fileURLToPath(import.meta.url)),
    execFileAsync               = promisify(execFile),
    DEFAULT_COMPARED_TO         = 'dev',
    DEFAULT_COMPARE_TIMEOUT_MS  = 5000,
    DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com',
    GIT_SHA_PATTERN             = /^[0-9a-f]{7,64}$/i,
    MAX_REASON_LENGTH           = 200,
    DEFAULT_BUILD_INFO_PATHS    = Object.freeze([
        path.resolve(__dirname, '../../../organism-build-info.json'),
        path.resolve(__dirname, '../../../../../organism-build-info.json')
    ]);

export const BRAIN_REPOSITORY = 'neomjs/neo-agent-brain';

/**
 * @summary Normalizes an error or reason string to a single bounded diagnostic line.
 * @param {*} error Thrown value or message.
 * @returns {String}
 */
function formatErrorReason(error) {
    const raw = (error?.message || String(error || 'unknown error'))
        .replace(/\s+/g, ' ')
        .trim();

    if (!raw) {
        return 'unknown error';
    }

    return raw.length > MAX_REASON_LENGTH
        ? `${raw.slice(0, MAX_REASON_LENGTH - 3)}...`
        : raw;
}

/**
 * @summary Builds the GitHub compare REST path with `base` first and `head` second.
 *
 * Placing the target ref (`dev`) as `base` and the running revision as `head` ensures GitHub's
 * `behind_by` reports commits on `base` missing from `head` while keeping commit/file arrays empty
 * whenever `head` is identical to or strictly behind `base`.
 *
 * @param {Object} options
 * @param {String} [options.repo='neomjs/neo-agent-brain'] Repository slug.
 * @param {String} [options.base='dev'] Target ref compared against.
 * @param {String} options.head Running Brain SHA.
 * @returns {String}
 */
export function buildBrainCompareEndpoint({
    repo = BRAIN_REPOSITORY,
    base = DEFAULT_COMPARED_TO,
    head
} = {}) {
    return `repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
}

/**
 * @summary Compares a running Brain revision against a target ref via the GitHub CLI REST endpoint.
 * @param {Object} options
 * @param {String} [options.repo='neomjs/neo-agent-brain'] Repository slug.
 * @param {String} [options.base='dev'] Base branch or SHA to compare against.
 * @param {String} options.head Running Brain SHA.
 * @param {Number} [options.timeoutMs=5000] Subprocess deadline in milliseconds.
 * @returns {Promise<Object>} Parsed GitHub compare response JSON.
 */
async function compareBrainRevisionsWithGh({
    repo      = BRAIN_REPOSITORY,
    base      = DEFAULT_COMPARED_TO,
    head,
    timeoutMs = DEFAULT_COMPARE_TIMEOUT_MS
} = {}) {
    const
        endpoint = buildBrainCompareEndpoint({repo, base, head}),
        {stdout} = await execFileAsync('gh', ['api', endpoint], {
            timeout  : timeoutMs,
            maxBuffer: 1024 * 1024
        });

    return JSON.parse(stdout);
}

/**
 * @summary Resolves an optional GitHub PAT from declared `github-pat` auth values without throwing.
 *
 * Only reads credentials when `authMode === 'github-pat'` so non-GitHub bearer classes (OIDC,
 * seat tokens) are never sent to GitHub REST endpoints. Absent or unreadable files return `null`.
 *
 * @param {Object} [options]
 * @param {String} [options.authMode=''] Active auth mode (`aiConfig.auth.mode`).
 * @param {String} [options.directToken=''] Direct bootstrap PAT (`aiConfig.auth.providerBootstrapPat`).
 * @param {String[]} [options.tokenFiles=[]] Ordered secret-file paths (`providerBootstrapPatFile`, `admissionTokenFile`).
 * @returns {String|null}
 */
export function resolveGitHubPatToken({authMode = '', directToken = '', tokenFiles = []} = {}) {
    if (authMode !== 'github-pat') {
        return null;
    }

    if (typeof directToken === 'string' && directToken.trim()) {
        return directToken.trim();
    }

    for (const filePath of tokenFiles) {
        if (typeof filePath !== 'string' || !filePath.trim()) {
            continue;
        }

        try {
            const value = fs.readFileSync(filePath.trim(), 'utf8').trim();
            if (value) {
                return value;
            }
        } catch {
            // Unreadable optional PAT files fall back cleanly to unauthenticated public compare.
        }
    }

    return null;
}

/**
 * @summary Compares a running Brain revision against a target ref via the GitHub REST API (`fetch`).
 *
 * Used by containerized plane services (`mc-server`, `kb-server`) that ship Node without the `gh`
 * CLI. When a `token` is supplied and GitHub responds with HTTP 401/403, retries once unauthenticated
 * so public-repository comparisons stay resilient. Error messages omit credential bytes.
 *
 * @param {Object} options
 * @param {String} [options.repo='neomjs/neo-agent-brain'] Repository slug.
 * @param {String} [options.base='dev'] Base branch or SHA to compare against.
 * @param {String} options.head Running Brain SHA.
 * @param {Number} [options.timeoutMs=5000] Request deadline in milliseconds.
 * @param {String} [options.apiBaseUrl='https://api.github.com'] GitHub REST API base URL.
 * @param {String|null} [options.token=null] Optional GitHub PAT for authenticated rate limits.
 * @param {Function} [options.fetchImpl=globalThis.fetch] Injectable `fetch` implementation.
 * @returns {Promise<Object>} Parsed GitHub compare response JSON.
 */
export async function compareBrainRevisionsWithFetch({
    repo       = BRAIN_REPOSITORY,
    base       = DEFAULT_COMPARED_TO,
    head,
    timeoutMs  = DEFAULT_COMPARE_TIMEOUT_MS,
    apiBaseUrl = DEFAULT_GITHUB_API_BASE_URL,
    token      = null,
    fetchImpl  = globalThis.fetch
} = {}) {
    if (typeof fetchImpl !== 'function') {
        throw new Error('fetch API unavailable');
    }

    const
        normalizedBase = (typeof apiBaseUrl === 'string' && apiBaseUrl.trim()
            ? apiBaseUrl.trim()
            : DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, ''),
        url            = `${normalizedBase}/${buildBrainCompareEndpoint({repo, base, head})}`,
        baseHeaders    = {
            Accept      : 'application/vnd.github+json',
            'User-Agent': 'neo-agent-os'
        },
        trimmedToken   = typeof token === 'string' && token.trim() ? token.trim() : null,
        requestOnce    = async useToken => fetchImpl(url, {
            headers: useToken ? {...baseHeaders, Authorization: `Bearer ${useToken}`} : {...baseHeaders},
            signal : AbortSignal.timeout(timeoutMs)
        });

    let response = await requestOnce(trimmedToken);

    if (trimmedToken && (response.status === 401 || response.status === 403)) {
        response = await requestOnce(null);
    }

    if (!response.ok) {
        throw new Error(`GitHub compare returned HTTP ${response.status}`);
    }

    return response.json();
}

/**
 * @summary Shared plane-container entry point for {@link readRuntimeRevisionSkew} over GitHub REST.
 *
 * Keeps `mc-server` and `kb-server` `HealthService` classes thin: callers read their declared
 * `aiConfig` leaves at the use site and pass them as scalars here.
 *
 * @param {Object} [options]
 * @param {String} [options.apiBaseUrl='https://api.github.com'] GitHub REST API base URL.
 * @param {String} [options.authMode=''] Active auth mode (`aiConfig.auth.mode`).
 * @param {String} [options.directToken=''] Direct bootstrap PAT (`aiConfig.auth.providerBootstrapPat`).
 * @param {String[]} [options.tokenFiles=[]] Ordered PAT file paths.
 * @param {Function} [options.compare] Optional test override replacing the REST compare transport.
 * @returns {Promise<{revision: (String|null), behindBy: (Number|null), comparedTo: String, checkedAt: String, reason: (String|null)}>}
 */
export async function readPlaneRuntimeRevisionSkew({
    apiBaseUrl  = DEFAULT_GITHUB_API_BASE_URL,
    authMode    = '',
    directToken = '',
    tokenFiles  = [],
    compare,
    ...rest
} = {}) {
    return readRuntimeRevisionSkew({
        compare: compare ?? (args => compareBrainRevisionsWithFetch({
            ...args,
            apiBaseUrl,
            token: resolveGitHubPatToken({authMode, directToken, tokenFiles})
        })),
        ...rest
    });
}

/**
 * @summary Reads the running Brain source revision from image or seat-runtime provenance.
 *
 * Checks the packaged `.neo-revision` image marker first via {@link readDeployedRevision}, then
 * falls back to `organism-build-info.json` (`owners.brain.revision`) for packaged seat runtimes.
 * Never throws: absent, unreadable, or malformed provenance returns `null` (or preserves a
 * non-SHA marker such as `local-build` when no build receipt overrides it).
 *
 * @param {Object} [options]
 * @param {String} [options.filePath] Override `.neo-revision` path for tests.
 * @param {String|String[]} [options.buildInfoPath] Override `organism-build-info.json` path(s) for tests.
 * @returns {String|null}
 */
export function readRunningBrainRevision({filePath, buildInfoPath} = {}) {
    const deployed = readDeployedRevision(filePath !== undefined ? {filePath} : undefined);

    if (deployed && GIT_SHA_PATTERN.test(deployed)) {
        return deployed;
    }

    const candidates = Array.isArray(buildInfoPath)
        ? buildInfoPath
        : (buildInfoPath !== undefined ? [buildInfoPath] : DEFAULT_BUILD_INFO_PATHS);

    for (const candidate of candidates) {
        if (typeof candidate !== 'string' || !candidate) {
            continue;
        }

        try {
            const
                parsed   = JSON.parse(fs.readFileSync(candidate, 'utf8')),
                revision = typeof parsed?.owners?.brain?.revision === 'string'
                    ? parsed.owners.brain.revision.trim()
                    : '';

            if (revision) {
                return revision;
            }
        } catch {
            // Absent, unreadable, or malformed receipts never fail a healthcheck.
        }
    }

    return deployed;
}

/**
 * @summary Formats a count-only advisory when the running Brain revision lags its comparison ref.
 *
 * Names only the running revision, commit count, and comparison ref — never claims which missing
 * commits affect the reporting service. Returns `null` when caught up (`0`) or unknown (`null`).
 *
 * @param {Object} [skew] Result from {@link readRuntimeRevisionSkew}.
 * @param {String|null} [skew.revision] Running Brain revision.
 * @param {Number|null} [skew.behindBy] Commits behind `comparedTo`.
 * @param {String} [skew.comparedTo='dev'] Target ref compared against.
 * @returns {String|null}
 */
export function formatRuntimeRevisionAdvisory({
    revision   = null,
    behindBy   = null,
    comparedTo = DEFAULT_COMPARED_TO
} = {}) {
    if (!Number.isInteger(behindBy) || behindBy <= 0) {
        return null;
    }

    const
        shortRev = typeof revision === 'string' && revision.length > 8
            ? revision.slice(0, 8)
            : (revision || 'unknown'),
        unit     = behindBy === 1 ? 'commit' : 'commits';

    return `Running Brain revision ${shortRev} is ${behindBy} ${unit} behind ${comparedTo}.`;
}

/**
 * @summary Reads the running Brain revision and compares its commit distance behind `dev`.
 *
 * Stateless and never throws; callers that gate hot paths (such as `HealthService#healthcheck`)
 * own caching and in-flight deduplication so this function never maintains a second cache beside
 * its caller. Unavailable provenance or compare failures yield `behindBy: null` with a `reason`.
 *
 * @param {Object} [options] Optional overrides (`repo`, `comparedTo`, `filePath`, `buildInfoPath`, `revision`, `compare`, `timeoutMs`, `now`).
 * @returns {Promise<{revision: (String|null), behindBy: (Number|null), comparedTo: String, checkedAt: String, reason: (String|null)}>}
 */
export async function readRuntimeRevisionSkew(options = {}) {
    const
        repo       = typeof options.repo === 'string' && options.repo.trim()
            ? options.repo.trim()
            : BRAIN_REPOSITORY,
        comparedTo = typeof options.comparedTo === 'string' && options.comparedTo.trim()
            ? options.comparedTo.trim()
            : DEFAULT_COMPARED_TO,
        timeoutMs  = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
            ? options.timeoutMs
            : DEFAULT_COMPARE_TIMEOUT_MS,
        nowFn      = typeof options.now === 'function' ? options.now : Date.now;

    let timestampMs;

    try {
        const candidateNow = nowFn();
        timestampMs = Number.isFinite(candidateNow) ? candidateNow : Date.now();
    } catch {
        timestampMs = Date.now();
    }

    const checkedAt       = new Date(timestampMs).toISOString();
    let   runningRevision = null;

    try {
        runningRevision = typeof options.revision === 'string' && options.revision.trim()
            ? options.revision.trim()
            : readRunningBrainRevision({
                filePath     : options.filePath,
                buildInfoPath: options.buildInfoPath
            });

        if (!runningRevision) {
            return {
                revision: null,
                behindBy: null,
                comparedTo,
                checkedAt,
                reason  : 'packaged Brain revision unavailable (.neo-revision and organism-build-info.json absent or empty)'
            };
        }

        if (!GIT_SHA_PATTERN.test(runningRevision)) {
            return {
                revision: runningRevision,
                behindBy: null,
                comparedTo,
                checkedAt,
                reason  : `running revision is not a git SHA (${runningRevision})`
            };
        }

        if (runningRevision.toLowerCase() === comparedTo.toLowerCase()) {
            return {
                revision: runningRevision,
                behindBy: 0,
                comparedTo,
                checkedAt,
                reason  : null
            };
        }

        const
            compareFn = typeof options.compare === 'function' ? options.compare : compareBrainRevisionsWithGh,
            response  = await compareFn({
                repo,
                base: comparedTo,
                head: runningRevision,
                timeoutMs
            }),
            rawBehindBy = typeof response?.behind_by === 'number'
                ? response.behind_by
                : response?.behindBy;

        if (!Number.isInteger(rawBehindBy) || rawBehindBy < 0) {
            return {
                revision: runningRevision,
                behindBy: null,
                comparedTo,
                checkedAt,
                reason  : 'compare endpoint response did not include a valid behind_by count'
            };
        }

        return {
            revision: runningRevision,
            behindBy: rawBehindBy,
            comparedTo,
            checkedAt,
            reason  : null
        };
    } catch (error) {
        const
            detail = formatErrorReason(error),
            prefix = /HTTP\s+[45]\d\d/i.test(detail)
                ? 'compare request failed'
                : 'compare endpoint unreachable';

        return {
            revision: runningRevision,
            behindBy: null,
            comparedTo,
            checkedAt,
            reason  : `${prefix}: ${detail}`
        };
    }
}
