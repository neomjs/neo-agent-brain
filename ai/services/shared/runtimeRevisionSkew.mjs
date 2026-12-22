import {execFile}             from 'node:child_process';
import fs                     from 'fs-extra';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';
import {promisify}            from 'node:util';
import {readDeployedRevision} from './deployedRevision.mjs';

const
    __dirname         = path.dirname(fileURLToPath(import.meta.url)),
    execFileAsync     = promisify(execFile),
    GIT_SHA_PATTERN   = /^[0-9a-f]{7,64}$/i,
    MAX_REASON_LENGTH = 200;

export const BRAIN_REPOSITORY           = 'neomjs/neo-agent-brain';
export const DEFAULT_COMPARED_TO        = 'dev';
export const DEFAULT_CACHE_DURATION_MS  = 5 * 60 * 1000;
export const DEFAULT_COMPARE_TIMEOUT_MS = 5000;
export const DEFAULT_BUILD_INFO_PATHS   = Object.freeze([
    path.resolve(__dirname, '../../../organism-build-info.json'),
    path.resolve(__dirname, '../../../../../organism-build-info.json')
]);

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
 * @summary Compares a running Brain revision against a target ref via the GitHub CLI REST endpoint.
 *
 * Calls `repos/<repo>/compare/<base>...<head>` with `base = comparedTo` and `head = runningRevision`,
 * so GitHub's `behind_by` is the exact count of commits on `base` missing from `head` and the
 * response carries zero commit/file payloads when `head` is identical or strictly behind `base`.
 *
 * @param {Object} options
 * @param {String} [options.repo='neomjs/neo-agent-brain'] Repository slug.
 * @param {String} [options.base='dev'] Base branch or SHA to compare against.
 * @param {String} options.head Running Brain SHA.
 * @param {Number} [options.timeoutMs=5000] Subprocess deadline in milliseconds.
 * @returns {Promise<Object>} Parsed GitHub compare response JSON.
 */
export async function compareBrainRevisionsWithGh({
    repo      = BRAIN_REPOSITORY,
    base      = DEFAULT_COMPARED_TO,
    head,
    timeoutMs = DEFAULT_COMPARE_TIMEOUT_MS
} = {}) {
    const
        endpoint = `repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
        {stdout} = await execFileAsync('gh', ['api', endpoint], {
            timeout  : timeoutMs,
            maxBuffer: 1024 * 1024
        });

    return JSON.parse(stdout);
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
 * @summary Creates a cached, never-throws reader for running-Brain distance behind `dev`.
 *
 * Caches successful (`behindBy !== null`) observations for `cacheDurationMs` and leaves failed or
 * unreachable lookups uncached so recovery surfaces on the next healthcheck.
 *
 * @param {Object} [defaults] Default reader options applied to every call.
 * @returns {{clearCache: Function, read: Function}}
 */
export function createRuntimeRevisionSkewReader(defaults = {}) {
    const cache = new Map();

    /**
     * Clears cached successful revision-skew comparisons.
     * @returns {void}
     */
    function clearCache() {
        cache.clear();
    }

    /**
     * Reads the running Brain revision and compares its distance behind `comparedTo`.
     * Never throws; unavailable provenance or compare errors yield `behindBy: null` with a `reason`.
     *
     * @param {Object} [overrides] Per-call option overrides.
     * @returns {Promise<{revision: (String|null), behindBy: (Number|null), comparedTo: String, checkedAt: String, reason: (String|null)}>}
     */
    async function read(overrides = {}) {
        const
            options = {...defaults, ...overrides},
            repo    = typeof options.repo === 'string' && options.repo.trim()
                ? options.repo.trim()
                : BRAIN_REPOSITORY,
            comparedTo      = typeof options.comparedTo === 'string' && options.comparedTo.trim()
                ? options.comparedTo.trim()
                : DEFAULT_COMPARED_TO,
            cacheDurationMs = Number.isFinite(options.cacheDurationMs) && options.cacheDurationMs >= 0
                ? options.cacheDurationMs
                : DEFAULT_CACHE_DURATION_MS,
            timeoutMs       = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
                ? options.timeoutMs
                : DEFAULT_COMPARE_TIMEOUT_MS,
            nowFn           = typeof options.now === 'function' ? options.now : Date.now;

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
            if (typeof options.revision === 'string' && options.revision.trim()) {
                runningRevision = options.revision.trim();
            } else if (typeof options.revisionReader === 'function') {
                const rawRevision = await options.revisionReader();
                runningRevision = typeof rawRevision === 'string' && rawRevision.trim()
                    ? rawRevision.trim()
                    : null;
            } else {
                runningRevision = readRunningBrainRevision({
                    filePath     : options.filePath,
                    buildInfoPath: options.buildInfoPath
                });
            }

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

            const cacheKey = `${repo}|${comparedTo}|${runningRevision}`;

            if (cacheDurationMs > 0 && cache.has(cacheKey)) {
                const entry = cache.get(cacheKey);

                if ((timestampMs - entry.cachedAt) < cacheDurationMs) {
                    return entry.result;
                }
            }

            const
                compareFn = typeof options.compare === 'function' ? options.compare : compareBrainRevisionsWithGh,
                response  = await compareFn({
                    repo,
                    base: comparedTo,
                    head: runningRevision,
                    timeoutMs
                });

            const rawBehindBy = typeof response?.behind_by === 'number'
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

            const result = {
                revision: runningRevision,
                behindBy: rawBehindBy,
                comparedTo,
                checkedAt,
                reason  : null
            };

            if (cacheDurationMs > 0) {
                cache.set(cacheKey, {result, cachedAt: timestampMs});
            }

            return result;
        } catch (error) {
            return {
                revision: runningRevision,
                behindBy: null,
                comparedTo,
                checkedAt,
                reason  : `compare endpoint unreachable: ${formatErrorReason(error)}`
            };
        }
    }

    return {clearCache, read};
}

const defaultSkewReader = createRuntimeRevisionSkewReader();

/**
 * @summary Clears the default module-level runtime revision skew cache.
 * @returns {void}
 */
export function clearRuntimeRevisionSkewCache() {
    defaultSkewReader.clearCache();
}

/**
 * @summary Reads the running Brain revision and its cached commit distance behind `dev`.
 * @param {Object} [options] Optional overrides (`repo`, `comparedTo`, `filePath`, `buildInfoPath`, `revision`, `revisionReader`, `compare`, `cacheDurationMs`, `timeoutMs`, `now`).
 * @returns {Promise<{revision: (String|null), behindBy: (Number|null), comparedTo: String, checkedAt: String, reason: (String|null)}>}
 */
export async function readRuntimeRevisionSkew(options = {}) {
    return defaultSkewReader.read(options);
}
