import path from 'node:path';
import {
    acquireHarnessArchive,
    compareDottedVersions,
    harnessAdmitterId,
    serializeHarnessAcquisition
} from './acquireHarnessArchive.mjs';
import {
    readHarnessBundleInfo,
    readHarnessGenerationLedger,
    selectHarnessGeneration
} from './harnessGeneration.mjs';

/**
 * @module ai/services/fleet/claudeDesktopUpdate
 * @summary Acquires Claude Desktop (`Claude.app`) builds using two public sources with separate trust roles:
 * 1. **Anthropic's public macOS release manifest** (`RELEASES.json` under `downloads.claude.ai`) is an
 *    unauthenticated, version-only discovery signal. It announces the latest published universal build even
 *    while Homebrew's cask lags, but carries no independent SHA-256 digest and NEVER enters the archive
 *    downloader.
 * 2. **Homebrew's public cask record** (`claude.json`) names the versioned universal vendor zip and its
 *    SHA-256 digest. Its URL must match the vendor's release shape for the record's own version and commit,
 *    and the downloaded bytes must match its digest before extraction. Admission then proves the bundle itself
 *    (Team ID, codesign, Gatekeeper, the runtime probe) and refuses one whose signed version differs from the
 *    record's, so a mismatched record can cost a download but never changes the selection.
 *
 * When the manifest announces a newer build than the selected/installed version while the cask has not caught
 * up yet, acquisition reports `update-available` with the announced candidate and leaves the store, ledger,
 * and running seats untouched. When the cask names an independently eligible build, digest-backed acquisition
 * proceeds even if the manifest check fails; when the cask names no newer build, a manifest failure surfaces
 * as an error rather than being treated as proof of freshness.
 */

const
    FAMILY             = 'claude-desktop',
    DEFAULT_APP_BUNDLE = '/Applications/Claude.app',
    // Homebrew's JSON API for the `claude` cask: `version` is `<version>,<commit>`, `url` the zip, `sha256` its digest
    CASK_RECORD_URL          = 'https://formulae.brew.sh/api/cask/claude.json',
    // Anthropic's public Squirrel macOS manifest: announces `currentRelease` + universal zip URL (no SHA-256)
    RELEASE_MANIFEST_URL     = 'https://downloads.claude.ai/releases/darwin/universal/RELEASES.json',
    MAX_RECORD_CHARS         = 1024 * 1024,
    DEFAULT_FETCH_TIMEOUT_MS = 15_000,
    DOTTED_VERSION           = /^\d+(?:\.\d+)+$/,
    RELEASE_URL              = /^https:\/\/downloads\.claude\.ai\/releases\/darwin\/universal\/(\d+(?:\.\d+)+)\/Claude-([0-9a-f]{7,64})\.zip$/,
    // the code whose verdict a remembered rejection stands for
    ADMITTER_FILES           = ['harnessGeneration.mjs', 'probeClaudeDesktopRuntime.mjs', 'acquireHarnessArchive.mjs', 'claudeDesktopUpdate.mjs'];

/**
 * @summary A refusal with a stable `.code`.
 * @param {String} code
 * @param {String} [detail='']
 * @returns {Error}
 */
function refusal(code, detail = '') {
    return Object.assign(new Error(`claudeDesktopUpdate: ${code}${detail ? ` — ${detail}` : ''}`), {code})
}

/**
 * @summary Reads the candidate a cask record names, refusing any record whose URL is not the vendor's release
 * zip for the record's own version and commit, or whose digest is not a SHA-256.
 * @param {Object} record The parsed `claude.json`.
 * @returns {{version: String, commit: String, archiveUrl: String, sha256: String}} `sha256` in lowercase hex.
 * @throws {Error} `record-version-invalid`, `record-url-invalid`, `record-url-mismatch` or `record-digest-invalid`.
 */
export function parseClaudeCaskRecord(record) {
    const [version = '', commit = ''] = typeof record?.version === 'string' ? record.version.split(',') : [];

    if (!DOTTED_VERSION.test(version) || !/^[0-9a-f]{7,64}$/.test(commit)) {
        throw refusal('record-version-invalid', String(record?.version))
    }

    const match = typeof record.url === 'string' ? RELEASE_URL.exec(record.url) : null;

    if (!match)                                      throw refusal('record-url-invalid', String(record.url));
    if (match[1] !== version || match[2] !== commit) throw refusal('record-url-mismatch', `${record.url} for ${record.version}`);

    const sha256 = typeof record.sha256 === 'string' ? record.sha256.toLowerCase() : '';

    if (!/^[0-9a-f]{64}$/.test(sha256)) throw refusal('record-digest-invalid', String(record.sha256));

    return {version, commit, archiveUrl: record.url, sha256}
}

/**
 * @summary Parses Anthropic's public macOS release manifest (`RELEASES.json`), matching `currentRelease` to
 * its single universal vendor release zip entry and rejecting malformed bodies, wrong hosts, or contradictory
 * release versions. Carries no SHA-256 digest and never authorizes archive downloads.
 * @param {Object} manifest The parsed `RELEASES.json`.
 * @returns {{version: String, commit: String, archiveUrl: String, publishedAt: String|null}}
 * @throws {Error} `manifest-invalid`, `manifest-version-missing`, `manifest-version-mismatch` or `manifest-url-invalid`.
 */
export function parseClaudeReleaseManifest(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw refusal('manifest-invalid', 'expected JSON object')
    }

    const version = typeof manifest.currentRelease === 'string' ? manifest.currentRelease.trim() : '';

    if (!DOTTED_VERSION.test(version)) {
        throw refusal('manifest-version-missing', String(manifest.currentRelease))
    }

    if (!Array.isArray(manifest.releases) || manifest.releases.length === 0) {
        throw refusal('manifest-invalid', 'releases must be a non-empty array')
    }

    const matches = manifest.releases.filter(entry => entry && typeof entry === 'object' && entry.version === version);

    if (matches.length !== 1) {
        throw refusal('manifest-version-mismatch', matches.length === 0
            ? `no release entry matching ${version}`
            : `multiple release entries matching ${version}`)
    }

    const updateTo = matches[0].updateTo;

    if (!updateTo || typeof updateTo !== 'object' || Array.isArray(updateTo)) {
        throw refusal('manifest-invalid', 'missing updateTo object')
    }

    if (typeof updateTo.version !== 'string' || updateTo.version.trim() !== version) {
        throw refusal('manifest-version-mismatch', `${String(updateTo.version)} vs ${version}`)
    }

    const archiveUrl = typeof updateTo.url === 'string' ? updateTo.url : '';
    const match      = RELEASE_URL.exec(archiveUrl);

    if (!match)               throw refusal('manifest-url-invalid', String(updateTo.url));
    if (match[1] !== version) throw refusal('manifest-version-mismatch', `${archiveUrl} for ${version}`);

    const publishedAt = typeof updateTo.pub_date === 'string' && !Number.isNaN(Date.parse(updateTo.pub_date))
        ? updateTo.pub_date
        : null;

    return {version, commit: match[2], archiveUrl, publishedAt}
}

/**
 * @summary Reads a response body as UTF-8 text while enforcing a hard byte/character upper bound.
 * @param {Object} response Fetch response or double.
 * @param {Number} maxChars
 * @param {String} tooLargeCode
 * @returns {Promise<String>}
 */
async function readBoundedText(response, maxChars, tooLargeCode) {
    const contentLength = typeof response.headers?.get === 'function' ? Number(response.headers.get('content-length')) : NaN;

    if (Number.isFinite(contentLength) && contentLength > maxChars) {
        throw refusal(tooLargeCode, String(contentLength))
    }

    if (response.body && typeof response.body.getReader === 'function') {
        const
            reader  = response.body.getReader(),
            decoder = new TextDecoder();
        let total = 0, text = '';

        try {
            while (true) {
                const {done, value} = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > maxChars) {
                    await reader.cancel().catch(() => {});
                    throw refusal(tooLargeCode, String(total))
                }
                text += decoder.decode(value, {stream: true})
            }
            text += decoder.decode();
            return text
        } finally {
            reader.releaseLock?.()
        }
    }

    const text = await response.text();

    if (text.length > maxChars) throw refusal(tooLargeCode, String(text.length));

    return text
}

/**
 * @summary Fetches and parses a JSON discovery document with bounded response size and wall-clock timeout.
 * @param {Function} fetchImpl
 * @param {String} url
 * @param {Object} options
 * @param {Number} options.maxChars
 * @param {Number} options.timeoutMs
 * @param {{fetchFailed: String, timeout: String, tooLarge: String, empty?: String, invalid: String}} options.codes
 * @returns {Promise<Object>}
 */
async function fetchBoundedJson(fetchImpl, url, {maxChars, timeoutMs, codes}) {
    const
        effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_FETCH_TIMEOUT_MS,
        controller       = new AbortController();
    let timedOut = false, timer = null;

    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(refusal(codes.timeout, `${effectiveTimeout}ms`))
        }, effectiveTimeout);
        timer.unref?.()
    });

    try {
        const text = await Promise.race([
            (async () => {
                let response;

                try {
                    response = await fetchImpl(url, {
                        headers: {Accept: 'application/json'},
                        signal : controller.signal
                    })
                } catch (error) {
                    if (timedOut) throw refusal(codes.timeout, `${effectiveTimeout}ms`);
                    throw refusal(codes.fetchFailed, error?.code ?? error?.message ?? String(error))
                }

                if (!response?.ok) throw refusal(codes.fetchFailed, `HTTP ${response?.status ?? 'unknown'}`);

                return readBoundedText(response, maxChars, codes.tooLarge)
            })(),
            timeoutPromise
        ]);

        if (!text.trim()) throw refusal(codes.empty ?? codes.invalid, 'empty body');

        try {
            return JSON.parse(text)
        } catch {
            throw refusal(codes.invalid, 'not JSON')
        }
    } finally {
        clearTimeout(timer)
    }
}

/**
 * @summary Fetches and parses the cask record.
 * @param {Function} fetchImpl
 * @param {String} recordUrl
 * @param {Number} timeoutMs
 * @returns {Promise<Object>}
 */
function fetchCaskRecord(fetchImpl, recordUrl, timeoutMs) {
    return fetchBoundedJson(fetchImpl, recordUrl, {
        maxChars: MAX_RECORD_CHARS,
        timeoutMs,
        codes   : {
            fetchFailed: 'record-fetch-failed',
            timeout    : 'record-fetch-failed',
            tooLarge   : 'record-too-large',
            invalid    : 'record-invalid'
        }
    })
}

/**
 * @summary Fetches and parses Anthropic's public release manifest.
 * @param {Function} fetchImpl
 * @param {String} manifestUrl
 * @param {Number} timeoutMs
 * @returns {Promise<Object>}
 */
function fetchReleaseManifest(fetchImpl, manifestUrl, timeoutMs) {
    return fetchBoundedJson(fetchImpl, manifestUrl, {
        maxChars: MAX_RECORD_CHARS,
        timeoutMs,
        codes   : {
            fetchFailed: 'manifest-fetch-failed',
            timeout    : 'manifest-fetch-timeout',
            tooLarge   : 'manifest-too-large',
            empty      : 'manifest-empty',
            invalid    : 'manifest-invalid'
        }
    })
}

/**
 * @summary Checks both the digest-backed cask record and Anthropic's public release manifest against the
 * build Claude seats start from next (the selected generation, else the installed bundle). Separates the
 * announced version-only candidate (`announcedCandidate`, `announcedUpdateAvailable`) from eligibility to
 * download and admit (`candidate`, `downloadAvailable`). A cask failure throws; a manifest failure is
 * captured in `manifestError` so an eligible cask update is never lost while a non-newer cask cannot claim
 * freshness without a verified manifest.
 * @param {Object} [options]
 * @param {String|null} [options.root=null] Absolute store root; without it no generation is selected or admitted.
 * @param {String} [options.appBundle='/Applications/Claude.app'] The installed bundle.
 * @param {Function} [options.fetchImpl=globalThis.fetch]
 * @param {Function} [options.readBundleInfo=readHarnessBundleInfo]
 * @param {Function} [options.readLedger=readHarnessGenerationLedger]
 * @param {Function} [options.select=selectHarnessGeneration]
 * @param {String} [options.recordUrl] The cask record's URL.
 * @param {String} [options.manifestUrl] Anthropic's public `RELEASES.json` URL.
 * @param {Number} [options.fetchTimeoutMs] Per-request timeout in ms for discovery fetches.
 * @returns {Promise<{updateAvailable: Boolean, downloadAvailable: Boolean, alreadyAdmitted: Boolean,
 *     announcedUpdateAvailable: Boolean, announcedAlreadyAdmitted: Boolean, currentVersion: String|null,
 *     selectedGenerationId: String|null, candidate: Object, announcedCandidate: Object|null,
 *     manifestError: {code: String, message: String}|null, recordUrl: String, manifestUrl: String}>}
 */
export async function checkClaudeDesktopUpdate({
    root           = null,
    appBundle      = DEFAULT_APP_BUNDLE,
    fetchImpl      = globalThis.fetch,
    readBundleInfo = readHarnessBundleInfo,
    readLedger     = readHarnessGenerationLedger,
    select         = selectHarnessGeneration,
    recordUrl      = CASK_RECORD_URL,
    manifestUrl    = RELEASE_MANIFEST_URL,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS
} = {}) {
    if (typeof fetchImpl !== 'function') throw refusal('fetch-unavailable');

    const
        storeRoot = typeof root === 'string' && path.isAbsolute(root) ? root : null,
        selected  = storeRoot ? select({root: storeRoot, family: FAMILY}) : null;

    const [caskResult, manifestResult] = await Promise.allSettled([
        fetchCaskRecord(fetchImpl, recordUrl, fetchTimeoutMs).then(parseClaudeCaskRecord),
        fetchReleaseManifest(fetchImpl, manifestUrl, fetchTimeoutMs).then(parseClaudeReleaseManifest)
    ]);

    if (caskResult.status === 'rejected') throw caskResult.reason;

    const
        candidate          = caskResult.value,
        announcedCandidate = manifestResult.status === 'fulfilled' ? manifestResult.value : null,
        manifestError      = manifestResult.status === 'rejected'
            ? {
                code   : manifestResult.reason?.code ?? 'manifest-fetch-failed',
                message: manifestResult.reason?.message ?? String(manifestResult.reason)
            }
            : null;

    let currentVersion = selected?.shortVersion ?? null;

    if (!currentVersion) {
        try {
            currentVersion = readBundleInfo(appBundle).shortVersion || null
        } catch {
            currentVersion = null
        }
    }

    const
        admittedVersions         = storeRoot !== null
            ? new Set(readLedger({root: storeRoot, family: FAMILY}).admitted.map(generation => generation.shortVersion))
            : new Set(),
        alreadyAdmitted          = admittedVersions.has(candidate.version),
        downloadAvailable        = !alreadyAdmitted && (currentVersion === null || compareDottedVersions(candidate.version, currentVersion) > 0),
        announcedAlreadyAdmitted = announcedCandidate !== null && admittedVersions.has(announcedCandidate.version),
        announcedNewerThanCask   = announcedCandidate !== null && compareDottedVersions(announcedCandidate.version, candidate.version) > 0,
        announcedUpdateAvailable = announcedCandidate !== null &&
            !announcedAlreadyAdmitted &&
            announcedNewerThanCask &&
            (currentVersion === null || compareDottedVersions(announcedCandidate.version, currentVersion) > 0),
        updateAvailable          = downloadAvailable || announcedUpdateAvailable;

    return {
        updateAvailable,
        downloadAvailable,
        alreadyAdmitted,
        announcedUpdateAvailable,
        announcedAlreadyAdmitted,
        currentVersion,
        selectedGenerationId: selected?.id ?? null,
        candidate,
        announcedCandidate,
        manifestError,
        recordUrl,
        manifestUrl
    }
}

/**
 * @summary One acquisition run for Claude Desktop: {@link checkClaudeDesktopUpdate}, then, only when the
 * digest-backed cask candidate is eligible (or `force` is set), {@link acquireHarnessArchive} with the cask
 * record's SHA-256. A version-only manifest announcement returns `update-available` without touching the
 * downloader, store, or running seats; a manifest failure when the cask names no newer build throws so a
 * failed check is never reported as `up-to-date`. Runs for one store never overlap.
 * @param {Object} options
 * @param {String} options.root Absolute store root.
 * @param {String} [options.appBundle] The installed bundle.
 * @param {Boolean} [options.force=false] Download the digest-backed cask candidate even when not newer.
 * @param {Boolean} [options.retryRejected=false] Download a build this admitting code already rejected.
 * @param {String} [options.admitterId] The admitting code's fingerprint.
 * @param {Object} [options.seams] The remaining options: {@link checkClaudeDesktopUpdate}'s (`fetchImpl`,
 * `readBundleInfo`, `readLedger`, `select`, `recordUrl`, `manifestUrl`, `fetchTimeoutMs`) and
 * {@link acquireHarnessArchive}'s (`fetchImpl`, `maxBytes`, `extractArchive`, `materializeGeneration`,
 * `fsImpl`); each reads its own and ignores the rest.
 * @returns {Promise<{status: 'up-to-date'|'update-available'|'already-rejected'|'admitted'|'rejected',
 *     check: Object, generation: Object|null, reason?: String|null, verification?: Object}>}
 */
export function acquireClaudeDesktopUpdate({root, appBundle, force = false, retryRejected = false, admitterId, ...seams} = {}) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) {
        return Promise.reject(refusal('invalid-root', 'root must be an absolute path'))
    }

    return serializeHarnessAcquisition({root, family: FAMILY}, async () => {
        const check = await checkClaudeDesktopUpdate({...seams, root, appBundle});

        if (!force && !check.downloadAvailable) {
            if (check.announcedUpdateAvailable) {
                return {status: 'update-available', check, generation: null}
            }

            if (check.manifestError) {
                throw Object.assign(new Error(check.manifestError.message), {code: check.manifestError.code})
            }

            return {status: 'up-to-date', check, generation: null}
        }

        const {candidate} = check;

        return {
            check,
            ...await acquireHarnessArchive({
                ...seams,
                root,
                family        : FAMILY,
                version       : candidate.version,
                archiveUrl    : candidate.archiveUrl,
                algorithm     : 'sha256',
                expectedDigest: Buffer.from(candidate.sha256, 'hex'),
                admitterId    : admitterId ?? harnessAdmitterId(ADMITTER_FILES),
                retryRejected
            })
        }
    })
}

export default acquireClaudeDesktopUpdate;
