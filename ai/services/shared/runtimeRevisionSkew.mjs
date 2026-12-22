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
    DEFAULT_COMPARE_INTERVAL_MS = 5 * 60 * 1000,
    DEFAULT_COMPARE_TIMEOUT_MS  = 5000,
    GIT_SHA_PATTERN             = /^[0-9a-f]{7,64}$/i,
    MAX_REASON_LENGTH           = 200,
    DEFAULT_BUILD_INFO_PATHS    = Object.freeze([
        path.resolve(__dirname, '../../../organism-build-info.json'),
        path.resolve(__dirname, '../../../../../organism-build-info.json')
    ]);

export const
    BRAIN_GITHUB_API_BASE_URL = 'https://api.github.com',
    BRAIN_REPOSITORY          = 'neomjs/neo-agent-brain';

/**
 * @summary Reads the current epoch timestamp in milliseconds, falling back to `Date.now()` on invalid clocks.
 * @param {Function} [nowFn] Optional clock override for tests.
 * @returns {Number}
 */
function readNowMs(nowFn) {
    try {
        const candidate = typeof nowFn === 'function' ? nowFn() : Date.now();
        return Number.isFinite(candidate) ? candidate : Date.now();
    } catch {
        return Date.now();
    }
}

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
 * @summary Compares a running Brain revision against a target ref via the published GitHub REST API (`fetch`).
 *
 * Used by containerized plane services (`mc-server`, `kb-server`) that ship Node without the `gh`
 * CLI. Queries the public `neomjs/neo-agent-brain` repository unauthenticated against
 * {@link BRAIN_GITHUB_API_BASE_URL} so no server-local credential leaf leaves the container.
 *
 * @param {Object} options
 * @param {String} [options.repo='neomjs/neo-agent-brain'] Repository slug.
 * @param {String} [options.base='dev'] Base branch or SHA to compare against.
 * @param {String} options.head Running Brain SHA.
 * @param {Number} [options.timeoutMs=5000] Request deadline in milliseconds.
 * @param {Function} [options.fetchImpl=globalThis.fetch] Injectable `fetch` implementation.
 * @returns {Promise<Object>} Parsed GitHub compare response JSON.
 */
export async function compareBrainRevisionsWithFetch({
    repo      = BRAIN_REPOSITORY,
    base      = DEFAULT_COMPARED_TO,
    head,
    timeoutMs = DEFAULT_COMPARE_TIMEOUT_MS,
    fetchImpl = globalThis.fetch
} = {}) {
    if (typeof fetchImpl !== 'function') {
        throw new Error('fetch API unavailable');
    }

    const
        url      = `${BRAIN_GITHUB_API_BASE_URL}/${buildBrainCompareEndpoint({repo, base, head})}`,
        response = await fetchImpl(url, {
            headers: {
                Accept      : 'application/vnd.github+json',
                'User-Agent': 'neo-agent-os'
            },
            signal: AbortSignal.timeout(timeoutMs)
        });

    if (!response.ok) {
        throw new Error(`GitHub compare returned HTTP ${response.status}`);
    }

    return response.json();
}

/**
 * @summary Shared plane-container entry point for {@link readRuntimeRevisionSkew} over GitHub REST.
 *
 * Keeps `mc-server` and `kb-server` `HealthService` classes thin by selecting the unauthenticated
 * `fetch` transport when callers do not inject a test `compare` override.
 *
 * @param {Object} [options]
 * @param {Function} [options.compare] Optional test override replacing the REST compare transport.
 * @returns {Promise<{revision: (String|null), behindBy: (Number|null), comparedTo: String, checkedAt: String, reason: (String|null)}>}
 */
export async function readPlaneRuntimeRevisionSkew({compare, ...rest} = {}) {
    return readRuntimeRevisionSkew({
        compare: compare ?? compareBrainRevisionsWithFetch,
        ...rest
    });
}

/**
 * @summary Creates a single-flight TTL holder for plane runtime-revision skew reads.
 *
 * Keeps the last outcome — successes and failures alike — for `intervalMs` regardless of the
 * calling service's health status, so degraded or unhealthy polling and tool gates run at most one
 * GitHub compare per interval per service and never multiply timeouts under outage.
 *
 * @param {Object} [options]
 * @param {Number} [options.intervalMs=300000] Cache window in milliseconds (default 5 minutes).
 * @param {Function} [options.read=readPlaneRuntimeRevisionSkew] Underlying skew reader.
 * @returns {{resolve: Function, clearCache: Function}}
 */
export function createCachedRuntimeRevisionReader({
    intervalMs = DEFAULT_COMPARE_INTERVAL_MS,
    read       = readPlaneRuntimeRevisionSkew
} = {}) {
    let cached    = null,
        expiresAt = 0,
        inFlight  = null;

    return {
        resolve(options = {}) {
            const nowMs = readNowMs(options.now);

            if (cached && nowMs < expiresAt) {
                return Promise.resolve(cached);
            }

            if (inFlight) {
                return inFlight;
            }

            const
                ttlMs  = Number.isFinite(options.intervalMs) && options.intervalMs >= 0
                    ? options.intervalMs
                    : intervalMs,
                flight = Promise.resolve()
                    .then(() => read(options))
                    .then(result => {
                        if (inFlight === flight) {
                            cached    = result;
                            expiresAt = readNowMs(options.now) + ttlMs;
                        }
                        return result;
                    })
                    .finally(() => {
                        if (inFlight === flight) {
                            inFlight = null;
                        }
                    });

            inFlight = flight;
            return flight;
        },

        clearCache() {
            cached    = null;
            expiresAt = 0;
            inFlight  = null;
        }
    };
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
        checkedAt  = new Date(readNowMs(options.now)).toISOString();

    let runningRevision = null;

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
