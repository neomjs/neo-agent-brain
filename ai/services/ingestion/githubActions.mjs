import {inflateRawSync} from 'node:zlib';

/**
 * @summary The GitHub Actions REST reads the CI failure ingestor needs — runs in a creation window
 * (optionally bounded above, so an unfinished window can be drained slice by slice), one run by id,
 * a run's jobs, a job's log — behind an injectable `fetch`.
 *
 * The Actions surface is REST-only (workflow runs, jobs and logs have no GraphQL projection), so
 * this is a sibling of `Neo.ai.services.github-workflow.GraphqlService`, not a replacement. The
 * credential is the same env pair that service reads first (`GH_TOKEN`, then `GITHUB_TOKEN`);
 * its `gh auth token` fallback is deliberately absent here, because this module sits in the
 * closure of a container-plane orchestrator task and a shell-out would pin that task to the host.
 * A listing is bounded by pages and SAYS when it hit the bound; a log fetch follows the API's
 * redirect to blob storage and returns text.
 *
 * @module ai/services/ingestion/githubActions
 */

const API_VERSION = '2022-11-28';
const USER_AGENT  = 'neo-agent-brain ci-failure-ingestor';

/** @summary Default upper bound on a downloaded artifact `.zip` archive before materialization (5 MiB). */
export const DEFAULT_MAX_ARTIFACT_ARCHIVE_BYTES = 5 * 1024 * 1024;

/** @summary Default upper bound on extracted UTF-8 pass-manifest text before materialization (16 MiB). */
export const DEFAULT_MAX_ARTIFACT_TEXT_BYTES = 16 * 1024 * 1024;

/**
 * @summary Resolves and validates a positive integer byte limit so callers cannot accidentally disable bounds.
 * @param {Number|undefined} value
 * @param {Number}           fallback
 * @param {String}           name
 * @returns {Number}
 */
function resolveByteLimit(value, fallback, name) {
    const resolved = value === undefined ? fallback : value;

    if (!Number.isInteger(resolved) || resolved <= 0) {
        throw new RangeError(`githubActions: ${name} must be a positive integer, got ${resolved}`);
    }

    return resolved;
}

/**
 * @summary Reads a binary response body up to `maxBytes` without materializing an oversized archive.
 * Rejects early on `Content-Length` or as soon as streamed chunks cross `maxBytes` (cancelling the stream).
 * @param {Response} response
 * @param {Number}   maxBytes
 * @returns {Promise<Buffer|null>} Bounded buffer, or `null` when the payload exceeds `maxBytes`.
 */
async function readBoundedBinary(response, maxBytes) {
    const rawLength     = response.headers?.get?.('content-length'),
          contentLength = rawLength !== null && rawLength !== undefined && String(rawLength).trim() !== ''
              ? Number(rawLength)
              : NaN;

    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel?.();
        return null;
    }

    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader(),
              chunks = [];
        let total = 0;

        try {
            while (true) {
                const {done, value} = await reader.read();

                if (done) break;
                if (!value) continue;

                const chunk = Buffer.isBuffer(value)
                    ? value
                    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);

                total += chunk.length;

                if (total > maxBytes) {
                    await reader.cancel();
                    return null;
                }

                chunks.push(chunk);
            }
        } finally {
            reader.releaseLock?.();
        }

        return Buffer.concat(chunks, total);
    }

    // Fallback for minimal non-streaming test doubles lacking `response.body`.
    const buf = Buffer.from(await response.arrayBuffer());

    return buf.length > maxBytes ? null : buf;
}

/**
 * @summary Extracts the first file entry from a `.zip` archive buffer as UTF-8 text using built-in
 * `node:zlib` (no shell-outs, no external dependencies), enforcing `maxBytes` before materializing
 * uncompressed text. Reads compression method, compressed size, and uncompressed size from the
 * Central Directory header so bit-3 data-descriptor archives inflate reliably and oversized entries
 * fail closed before full inflation.
 * @param {Buffer|Uint8Array|ArrayBuffer} input Raw zip bytes.
 * @param {Object} [options]
 * @param {Number} [options.maxBytes=DEFAULT_MAX_ARTIFACT_TEXT_BYTES] Maximum extracted byte length.
 * @returns {String|null} Extracted UTF-8 contents, or `null` when malformed, unsupported, or over `maxBytes`.
 */
export function extractFirstZipText(input, {maxBytes = DEFAULT_MAX_ARTIFACT_TEXT_BYTES} = {}) {
    const limit = resolveByteLimit(maxBytes, DEFAULT_MAX_ARTIFACT_TEXT_BYTES, 'maxBytes'),
          buf   = Buffer.isBuffer(input)
              ? input
              : input instanceof ArrayBuffer
                  ? Buffer.from(input)
                  : ArrayBuffer.isView(input)
                      ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
                      : null;

    if (!buf || buf.length < 22) return null;

    let eocdOffset = -1;

    for (let offset = buf.length - 22; offset >= Math.max(0, buf.length - 65557); offset--) {
        if (buf.readUInt32LE(offset) === 0x06054b50) {
            eocdOffset = offset;
            break;
        }
    }

    if (eocdOffset === -1) return null;

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    let   cdOffset     = buf.readUInt32LE(eocdOffset + 16);

    for (let entry = 0; entry < totalEntries; entry++) {
        if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) return null;

        const method            = buf.readUInt16LE(cdOffset + 10),
              compressedSize    = buf.readUInt32LE(cdOffset + 20),
              uncompressedSize  = buf.readUInt32LE(cdOffset + 24),
              cdNameLength      = buf.readUInt16LE(cdOffset + 28),
              cdExtraLength     = buf.readUInt16LE(cdOffset + 30),
              cdCommentLength   = buf.readUInt16LE(cdOffset + 32),
              localHeaderOffset = buf.readUInt32LE(cdOffset + 42),
              entryName         = buf.subarray(cdOffset + 46, cdOffset + 46 + cdNameLength).toString('utf8');

        cdOffset += 46 + cdNameLength + cdExtraLength + cdCommentLength;

        if (entryName.endsWith('/')) continue;
        if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) return null;
        if (uncompressedSize > limit) return null;
        if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) return null;

        const nameLength  = buf.readUInt16LE(localHeaderOffset + 26),
              extraLength = buf.readUInt16LE(localHeaderOffset + 28),
              dataStart   = localHeaderOffset + 30 + nameLength + extraLength,
              dataEnd     = dataStart + compressedSize;

        if (dataEnd > buf.length) return null;

        const payload = buf.subarray(dataStart, dataEnd);

        if (method === 0) return payload.length > limit ? null : payload.toString('utf8');
        if (method === 8) {
            try {
                return inflateRawSync(payload, {maxOutputLength: limit}).toString('utf8');
            } catch {
                return null;
            }
        }

        return null;
    }

    return null;
}

/**
 * @summary Reads the GitHub credential: explicit override → `GH_TOKEN` → `GITHUB_TOKEN`, `null` when
 * none is set. For a caller whose GitHub use is optional; {@link resolveGithubToken} is the refusing form.
 * @param {Object} [options]
 * @param {String} [options.override]
 * @param {Object} [options.env=process.env]
 * @returns {String|null}
 */
export function readGithubToken({override = null, env = process.env} = {}) {
    return (override && String(override).trim()) || env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || null
}

/**
 * @summary Resolves the GitHub credential ({@link readGithubToken}) and refuses without one.
 * The token is never logged; the failure names the knobs to set.
 * @param {Object} [options] As {@link readGithubToken}.
 * @returns {String}
 * @throws {Error} `code: 'github-token-unset'` when no credential is available, so a caller can tell an
 *     unconfigured credential from a failing one.
 */
export function resolveGithubToken(options) {
    const token = readGithubToken(options);

    if (token) return token;

    throw Object.assign(new Error('Could not authenticate with GitHub: set GH_TOKEN or GITHUB_TOKEN.'), {code: 'github-token-unset'});
}

/**
 * @summary Projects one API run into the shape the ingestor reads.
 * @param {Object} run A `workflow_runs` entry.
 * @returns {{id: Number, name: String, path: String, event: String, headBranch: String, headSha: String, htmlUrl: String, createdAt: String, updatedAt: String, status: String, conclusion: String|null}}
 */
function mapRun(run) {
    return {
        id        : run.id,
        name      : run.name,
        path      : run.path,
        event     : run.event,
        headBranch: run.head_branch,
        headSha   : run.head_sha,
        htmlUrl   : run.html_url,
        createdAt : run.created_at,
        updatedAt : run.updated_at,
        status    : run.status,
        conclusion: run.conclusion
    };
}

/**
 * @summary Builds a bounded Actions REST client for one repository.
 * @param {Object}   options
 * @param {String}   options.repoSlug  e.g. `neomjs/neo`
 * @param {String}   options.token
 * @param {Function} [options.fetchImpl=globalThis.fetch]
 * @param {String}   [options.apiBase='https://api.github.com']
 * @param {Number}   [options.timeoutMs=30000] Per-request bound — a supervised child must not hang on one read.
 * @param {Number}   [options.maxArtifactArchiveBytes=DEFAULT_MAX_ARTIFACT_ARCHIVE_BYTES] Maximum downloaded artifact zip size in bytes.
 * @param {Number}   [options.maxArtifactTextBytes=DEFAULT_MAX_ARTIFACT_TEXT_BYTES] Maximum extracted artifact UTF-8 text size in bytes.
 * @returns {{listRuns: Function, getRun: Function, listJobs: Function, fetchJobLog: Function, fetchRunArtifactText: Function}}
 */
export function createGithubActionsClient({
    repoSlug,
    token,
    fetchImpl               = globalThis.fetch,
    apiBase                 = 'https://api.github.com',
    timeoutMs               = 30000,
    maxArtifactArchiveBytes = DEFAULT_MAX_ARTIFACT_ARCHIVE_BYTES,
    maxArtifactTextBytes    = DEFAULT_MAX_ARTIFACT_TEXT_BYTES
}) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(repoSlug || ''))) {
        throw new Error(`githubActions: repoSlug must be owner/name, got "${repoSlug}"`);
    }
    if (!token) {
        throw new Error('githubActions: a token is required');
    }

    const archiveLimit = resolveByteLimit(maxArtifactArchiveBytes, DEFAULT_MAX_ARTIFACT_ARCHIVE_BYTES, 'maxArtifactArchiveBytes'),
          textLimit    = resolveByteLimit(maxArtifactTextBytes, DEFAULT_MAX_ARTIFACT_TEXT_BYTES, 'maxArtifactTextBytes'),
          base         = `${apiBase.replace(/\/+$/, '')}/repos/${repoSlug}`,
          headers      = {
              Accept                : 'application/vnd.github+json',
              Authorization         : `Bearer ${token}`,
              'User-Agent'          : USER_AGENT,
              'X-GitHub-Api-Version': API_VERSION
          };

    async function request(url, {text = false, binary = false, maxBytes = archiveLimit} = {}) {
        const response = await fetchImpl(url, {headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs)});

        if (!response.ok) {
            throw new Error(`githubActions: ${response.status} ${response.statusText || ''} for ${url.replace(apiBase, '')}`.trim());
        }

        if (binary) return readBoundedBinary(response, maxBytes);
        return text ? response.text() : response.json();
    }

    return {
        /**
         * @summary Runs created inside a window, oldest first, across every workflow and every status —
         * the caller keeps the ones still running as pending and finishes them by id later, because the
         * API filters on creation time and a run can complete hours after it was created.
         *
         * Pages arrive newest first and the read is bounded by `maxPages`; `complete` says whether the
         * window was read to its start. An incomplete read hands back the newest runs and the caller
         * keeps the older remainder as a slice (`since` .. the oldest run read) to drain on a later tick.
         * @param {Object} options
         * @param {String} options.since  ISO-8601 instant, inclusive.
         * @param {String} [options.until] ISO-8601 instant, inclusive; bounds the window from above.
         * @param {Number} [options.perPage=100]
         * @param {Number} [options.maxPages=5]
         * @returns {Promise<{runs: Object[], complete: Boolean}>} Runs per {@link mapRun}.
         */
        async listRuns({since, until = null, perPage = 100, maxPages = 5}) {
            const runs    = [],
                  sinceMs = Date.parse(since),
                  created = until ? `${since}..${until}` : `>=${since}`;
            let complete = false;

            for (let page = 1; page <= maxPages; page++) {
                const query    = new URLSearchParams({per_page: String(perPage), page: String(page), created}),
                      data     = await request(`${base}/actions/runs?${query}`),
                      pageRuns = data.workflow_runs || [];

                for (const run of pageRuns) {
                    if (Date.parse(run.created_at) < sinceMs) continue;

                    runs.push(mapRun(run));
                }

                // A short page, or a page whose oldest run predates the window, is the window's start —
                // whatever the server made of the `created` filter.
                if (pageRuns.length < perPage || Date.parse(pageRuns[pageRuns.length - 1].created_at) < sinceMs) {
                    complete = true;
                    break;
                }
            }

            return {runs: runs.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)), complete};
        },

        /**
         * @summary One run by id — how a run that was still running when its window was read is
         * finished on a later tick.
         * @param {Number} runId
         * @returns {Promise<Object>} See {@link mapRun}.
         */
        async getRun(runId) {
            return mapRun(await request(`${base}/actions/runs/${runId}`));
        },

        /**
         * @summary A run's jobs with their attempt coordinate and steps — step conclusions and
         * `runAttempt` are the evidence rule's inputs.
         * @param {Number} runId
         * @returns {Promise<Object[]>} `{id, name, runAttempt, conclusion, htmlUrl, steps: [{name, conclusion}]}`
         */
        async listJobs(runId) {
            const data = await request(`${base}/actions/runs/${runId}/jobs?per_page=100`);

            return (data.jobs || []).map(job => ({
                id        : job.id,
                name      : job.name,
                runAttempt: Number.isInteger(job.run_attempt) && job.run_attempt > 0 ? job.run_attempt : null,
                conclusion: job.conclusion,
                htmlUrl   : job.html_url,
                steps     : (job.steps || []).map(step => ({name: step.name, conclusion: step.conclusion}))
            }));
        },

        /**
         * @summary The job's plain-text log, timestamps included — the failing set of a red job, and the
         * per-test pass marks of a green one.
         * @param {Number} jobId
         * @returns {Promise<String>}
         */
        fetchJobLog(jobId) {
            return request(`${base}/actions/jobs/${jobId}/logs`, {text: true});
        },

        /**
         * @summary Downloads the unique non-expired named artifact of a workflow run within bounded
         * archive and extracted-text byte limits and returns its first entry as UTF-8 text, or `null`
         * when absent, ambiguous (multiple active matches), or over either byte limit.
         * @param {Number} runId
         * @param {String} artifactName e.g. `pass-manifest-unit-121`
         * @param {Object} [options]
         * @param {Number} [options.maxArchiveBytes] Per-call archive byte cap override.
         * @param {Number} [options.maxTextBytes]    Per-call extracted UTF-8 byte cap override.
         * @returns {Promise<String|null>}
         */
        async fetchRunArtifactText(runId, artifactName, {maxArchiveBytes = archiveLimit, maxTextBytes = textLimit} = {}) {
            const effectiveArchiveLimit = resolveByteLimit(maxArchiveBytes, archiveLimit, 'maxArchiveBytes'),
                  effectiveTextLimit    = resolveByteLimit(maxTextBytes, textLimit, 'maxTextBytes'),
                  query                 = new URLSearchParams({name: artifactName, per_page: '10'}),
                  data                  = await request(`${base}/actions/runs/${runId}/artifacts?${query}`),
                  active                = (data.artifacts || []).filter(entry => entry?.name === artifactName && !entry.expired && entry.archive_download_url);

            if (active.length !== 1) return null;

            const [artifact] = active;

            if (Number.isFinite(artifact.size_in_bytes) && artifact.size_in_bytes > effectiveArchiveLimit) {
                return null;
            }

            const zip = await request(artifact.archive_download_url, {binary: true, maxBytes: effectiveArchiveLimit});

            if (zip === null) return null;

            return extractFirstZipText(zip, {maxBytes: effectiveTextLimit});
        }
    };
}
