import {spawnSync}                   from 'node:child_process';
import {createHash, timingSafeEqual} from 'node:crypto';
import nodeFs                        from 'node:fs';
import {createRequire}               from 'node:module';
import path                          from 'node:path';
import {
    acquireHarnessArchive,
    compareDottedVersions,
    harnessAdmitterId,
    serializeHarnessAcquisition
} from './acquireHarnessArchive.mjs';
import {
    HARNESS_GENERATION_FAMILIES,
    isBindingRejection,
    readHarnessGenerationLedger,
    selectHarnessGeneration
} from './harnessGeneration.mjs';

export {compareDottedVersions};

/**
 * @module ai/services/fleet/antigravityUpdate
 * @summary Acquires Antigravity (`Antigravity.app`) updates from its `electron-updater` feed
 * (`Contents/Resources/app-update.yml` -> `latest-${arch}-mac.yml`) and hands the verified
 * archive to {@link acquireHarnessArchive} (`family: 'antigravity'`).
 */

// Physical fs reader so Electron's ASAR virtualization never intercepts bundle inspection.
const fs = process.versions.electron ? createRequire(import.meta.url)('original-fs') : nodeFs;

const
    PLIST_BUDDY                    = '/usr/libexec/PlistBuddy',
    ANTIGRAVITY_FAMILY             = 'antigravity',
    ANTIGRAVITY_BUNDLE_ID          = HARNESS_GENERATION_FAMILIES[ANTIGRAVITY_FAMILY].bundleId,
    DEFAULT_ANTIGRAVITY_APP_BUNDLE = '/Applications/Antigravity.app',
    MAX_MANIFEST_BYTES             = 1024 * 1024,
    MAX_ARCHIVE_BYTES              = 1024 * 1024 * 1024,
    SHA512_BYTE_LENGTH             = 64,
    ADMITTER_FILES                 = ['harnessGeneration.mjs', 'probeAntigravityRuntime.mjs', 'acquireHarnessArchive.mjs', 'antigravityUpdate.mjs'];

/**
 * @summary Construct a deterministic refusal Error with `.code`.
 * @param {String} code
 * @param {String} [detail='']
 * @returns {Error}
 */
function refusal(code, detail = '') {
    return Object.assign(new Error(`antigravityUpdate: ${code}${detail ? ` — ${detail}` : ''}`), {code})
}

/**
 * @summary Read one key from a macOS `.plist` via `/usr/libexec/PlistBuddy` without invoking a shell.
 * @param {String} plistPath
 * @param {String} key
 * @returns {String}
 */
function defaultReadPlistKey(plistPath, key) {
    const result = spawnSync(PLIST_BUDDY, ['-c', `Print :${key}`, plistPath], {
        encoding : 'utf8',
        maxBuffer: 64 * 1024,
        timeout  : 5000
    });
    if (result.error || result.status !== 0) {
        throw refusal('plist-key-unavailable', `${key} in ${plistPath}`)
    }
    return (result.stdout ?? '').trim()
}

/**
 * @summary Read Antigravity's `electron-updater` feed configuration and current version metadata
 * from an installed or admitted `Antigravity.app` bundle (`Contents/Resources/app-update.yml` + `Contents/Info.plist`).
 * @param {String} [appBundle='/Applications/Antigravity.app']
 * @param {Object} [options]
 * @param {Object} [options.fsImpl]
 * @param {String} [options.architecture=process.arch]
 * @param {Function} [options.readPlistKey]
 * @returns {{appBundle: String, bundleId: String, shortVersion: String, buildVersion: String,
 *            provider: String, baseUrl: String, channel: String, manifestUrl: String, updaterCacheDirName: String|null}}
 */
export function readAntigravityUpdateConfig(appBundle = DEFAULT_ANTIGRAVITY_APP_BUNDLE, {
    fsImpl = fs,
    architecture = process.arch,
    readPlistKey = defaultReadPlistKey
} = {}) {
    if (typeof appBundle !== 'string' || !path.isAbsolute(appBundle)) {
        throw refusal('invalid-app-bundle-path', String(appBundle))
    }

    if (architecture !== 'arm64' && architecture !== 'x64') {
        throw refusal('unsupported-architecture', String(architecture))
    }

    const
        resolvedBundle = path.resolve(appBundle),
        infoPlist      = path.join(resolvedBundle, 'Contents', 'Info.plist'),
        appUpdateYml   = path.join(resolvedBundle, 'Contents', 'Resources', 'app-update.yml');

    if (!fsImpl.existsSync(infoPlist)) {
        throw refusal('info-plist-missing', infoPlist)
    }
    if (!fsImpl.existsSync(appUpdateYml)) {
        throw refusal('update-config-missing', appUpdateYml)
    }

    const
        bundleId     = readPlistKey(infoPlist, 'CFBundleIdentifier'),
        shortVersion = readPlistKey(infoPlist, 'CFBundleShortVersionString'),
        buildVersion = readPlistKey(infoPlist, 'CFBundleVersion');

    if (bundleId !== ANTIGRAVITY_BUNDLE_ID) {
        throw refusal('unsupported-bundle-identity', bundleId)
    }

    const
        rawYml              = String(fsImpl.readFileSync(appUpdateYml, 'utf8')),
        fields              = parseTopLevelYamlScalars(rawYml),
        provider            = fields.get('provider') ?? '',
        rawUrl              = fields.get('url') ?? '',
        updaterCacheDirName = fields.get('updaterCacheDirName') ?? null;

    if (provider !== 'generic') {
        throw refusal('update-provider-unsupported', provider || 'missing')
    }

    let parsedBaseUrl;
    try {
        parsedBaseUrl = new URL(rawUrl);
    } catch {
        throw refusal('update-url-invalid', rawUrl)
    }
    if (parsedBaseUrl.protocol !== 'https:') {
        throw refusal('update-url-insecure', parsedBaseUrl.protocol)
    }

    const
        baseUrl     = parsedBaseUrl.href.endsWith('/') ? parsedBaseUrl.href : `${parsedBaseUrl.href}/`,
        channel     = `latest-${architecture}`,
        manifestUrl = new URL(`${channel}-mac.yml`, baseUrl).href;

    return {
        appBundle: resolvedBundle,
        bundleId,
        shortVersion,
        buildVersion,
        provider,
        baseUrl,
        channel,
        manifestUrl,
        updaterCacheDirName
    }
}

/**
 * @summary Parse top-level `key: value` scalar pairs from a simple YAML document.
 * @param {String} yamlText
 * @returns {Map<String, String>}
 */
function parseTopLevelYamlScalars(yamlText) {
    const map = new Map();
    for (const rawLine of String(yamlText).split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trimEnd();
        if (!line || /^\s/.test(line)) continue;
        const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!match) continue;
        const value = unquoteYamlScalar(match[2].trim());
        if (value !== '') map.set(match[1], value);
    }
    return map
}

/**
 * @summary Strip optional single or double quotes around a YAML scalar value.
 * @param {String} raw
 * @returns {String}
 */
function unquoteYamlScalar(raw) {
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
        return raw.slice(1, -1)
    }
    return raw
}

/**
 * @summary Parse an `electron-updater` `latest-${arch}-mac.yml` manifest and validate its HTTPS archive URL,
 * 64-byte base64 SHA-512 digest, and positive archive byte size.
 * @param {String} yamlText Raw YAML string from `latest-${arch}-mac.yml`.
 * @param {Object} [options]
 * @param {String} [options.manifestUrl=''] Optional manifest URL used to resolve relative file paths.
 * @returns {{version: String, archiveUrl: String, sha512: String, size: Number, releaseDate: String|null}}
 */
export function parseAntigravityUpdateManifest(yamlText, {manifestUrl = ''} = {}) {
    if (typeof yamlText !== 'string' || !yamlText.trim()) {
        throw refusal('manifest-empty')
    }
    if (Buffer.byteLength(yamlText, 'utf8') > MAX_MANIFEST_BYTES) {
        throw refusal('manifest-too-large')
    }

    const
        topLevel    = parseTopLevelYamlScalars(yamlText),
        version     = topLevel.get('version') ?? '',
        releaseDate = topLevel.get('releaseDate') ?? null;

    if (!version) {
        throw refusal('manifest-version-missing')
    }

    const
        fileEntries = parseYamlFilesList(yamlText),
        primaryFile = fileEntries.find(entry => (entry.url || '').endsWith('.zip')) ?? fileEntries[0] ?? {},
        rawUrl      = primaryFile.url || topLevel.get('path') || topLevel.get('url') || '',
        rawSha512   = primaryFile.sha512 || topLevel.get('sha512') || '',
        rawSize     = primaryFile.size ?? topLevel.get('size') ?? '';

    if (!rawUrl) {
        throw refusal('manifest-files-missing', `version ${version} has no downloadable file entry`)
    }

    let parsedUrl;
    try {
        parsedUrl = manifestUrl ? new URL(rawUrl, manifestUrl) : new URL(rawUrl);
    } catch {
        throw refusal('manifest-url-invalid', rawUrl)
    }
    if (parsedUrl.protocol !== 'https:') {
        throw refusal('manifest-url-insecure', parsedUrl.protocol)
    }

    decodeSha512Base64(rawSha512);

    const size = Number(rawSize);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_ARCHIVE_BYTES) {
        throw refusal('manifest-size-invalid', String(rawSize))
    }

    return {
        version,
        archiveUrl: parsedUrl.href,
        sha512    : rawSha512,
        size,
        releaseDate
    }
}

/**
 * @summary Parse the `files:` block of an `electron-updater` YAML manifest into `{url, sha512, size}` objects.
 * @param {String} yamlText
 * @returns {Array<{url?: String, sha512?: String, size?: String}>}
 */
function parseYamlFilesList(yamlText) {
    const
        lines   = String(yamlText).split(/\r?\n/),
        entries = [];
    let inFiles = false,
        current = null;

    for (const rawLine of lines) {
        const stripped = rawLine.replace(/#.*$/, '').trimEnd();
        if (!stripped.trim()) continue;

        if (/^files\s*:\s*$/.test(stripped)) {
            inFiles = true;
            continue
        }

        if (inFiles && !/^\s/.test(stripped)) {
            break
        }

        if (!inFiles) continue;

        const itemStart = stripped.match(/^\s*-\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (itemStart) {
            current = {[itemStart[1]]: unquoteYamlScalar(itemStart[2].trim())};
            entries.push(current);
            continue
        }

        const itemProp = stripped.match(/^\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (itemProp && current) {
            current[itemProp[1]] = unquoteYamlScalar(itemProp[2].trim())
        }
    }

    return entries
}

/**
 * @summary Decode and validate a base64-encoded 64-byte (512-bit) SHA-512 digest.
 * @param {String} sha512Base64
 * @returns {Buffer}
 */
function decodeSha512Base64(sha512Base64) {
    if (typeof sha512Base64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(sha512Base64.trim())) {
        throw refusal('manifest-sha512-invalid')
    }
    const bytes = Buffer.from(sha512Base64.trim(), 'base64');
    if (bytes.length !== SHA512_BYTE_LENGTH) {
        throw refusal('manifest-sha512-invalid', `expected ${SHA512_BYTE_LENGTH} bytes, got ${bytes.length}`)
    }
    return bytes
}

/**
 * @summary Verify an archive Buffer's byte length and SHA-512 digest against the `electron-updater`
 * manifest before any archive extraction occurs.
 * @param {Buffer} archiveBuffer
 * @param {Object} options
 * @param {String} options.expectedSha512 Base64-encoded SHA-512 digest from `latest-${arch}-mac.yml`.
 * @param {Number|null} [options.expectedSize=null] Expected byte length from `latest-${arch}-mac.yml`.
 * @returns {{verified: Boolean, sha512: String, byteLength: Number}}
 */
export function verifyAntigravityArchive(archiveBuffer, {expectedSha512, expectedSize = null} = {}) {
    if (!Buffer.isBuffer(archiveBuffer) || archiveBuffer.length === 0) {
        throw refusal('archive-empty')
    }
    if (archiveBuffer.length > MAX_ARCHIVE_BYTES) {
        throw refusal('archive-too-large', String(archiveBuffer.length))
    }

    if (expectedSize !== null && expectedSize !== undefined) {
        if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
            throw refusal('manifest-size-invalid', String(expectedSize))
        }
        if (archiveBuffer.length !== expectedSize) {
            throw refusal('archive-size-mismatch', `expected ${expectedSize}, got ${archiveBuffer.length}`)
        }
    }

    const
        expectedDigest = decodeSha512Base64(expectedSha512),
        actualDigest   = createHash('sha512').update(archiveBuffer).digest();

    if (!timingSafeEqual(actualDigest, expectedDigest)) {
        throw refusal('sha512-mismatch')
    }

    return {
        verified  : true,
        sha512    : actualDigest.toString('base64'),
        byteLength: archiveBuffer.length
    }
}

/** @summary Only the legacy HTTPS-only renderer verdict on 2.40.0 can be reconsidered. @private */
function blocksBindingRetry(entry, version) {
    if (!isBindingRejection(entry) || entry.shortVersion !== version) return false;
    return version !== '2.40.0' || entry.reason !== 'binding-refused:renderer-unproven' ||
        Object.hasOwn(entry, 'bindingProofRevision')
}

/**
 * @summary Check Antigravity's `electron-updater` feed for a newer build than the currently admitted
 * or installed `Antigravity.app` bundle.
 * @param {Object} [options]
 * @param {String|null} [options.root=null] Optional harness generation store root to inspect admitted versions.
 * @param {String} [options.appBundle='/Applications/Antigravity.app'] The installed bundle. Its `app-update.yml`
 * names the feed only until `root` holds a selected generation, whose copy names it from then on.
 * @param {Function} [options.fetchImpl=globalThis.fetch] Fetch implementation (`(url, options) => Promise<Response>`).
 * @param {Object} [options.fsImpl]
 * @param {String} [options.architecture=process.arch]
 * @param {Function} [options.readPlistKey]
 * @param {Function} [options.readLedger] Injectable ledger reader (`readHarnessGenerationLedger`).
 * @returns {Promise<{updateAvailable: Boolean, alreadyAdmitted: Boolean, alreadyRejected: Boolean, currentVersion: String,
 *                    selectedGenerationId: String|null, candidate: Object, feedUrl: String}>} `alreadyRejected` names a
 *     version whose recorded binding refusal still applies to the current renderer proof.
 */
export async function checkAntigravityUpdate({
    root = null,
    appBundle = DEFAULT_ANTIGRAVITY_APP_BUNDLE,
    fetchImpl = globalThis.fetch,
    fsImpl = fs,
    architecture = process.arch,
    readPlistKey = defaultReadPlistKey,
    readLedger = readHarnessGenerationLedger
} = {}) {
    if (typeof fetchImpl !== 'function') {
        throw refusal('fetch-unavailable')
    }

    const
        storeRoot          = typeof root === 'string' && path.isAbsolute(root) ? root : null,
        selectedGeneration = storeRoot ? selectHarnessGeneration({root: storeRoot, family: ANTIGRAVITY_FAMILY}) : null,
        // the selected build names the feed; the installed bundle only until a generation is selected
        config             = readAntigravityUpdateConfig(selectedGeneration?.appBundle ?? appBundle, {fsImpl, architecture, readPlistKey}),
        response           = await fetchImpl(config.manifestUrl, {
            headers: {
                'Accept': 'text/yaml, text/plain, */*'
            }
        });

    if (!response?.ok) {
        throw refusal('manifest-fetch-failed', `HTTP ${response?.status ?? 'unknown'}`)
    }

    const
        yamlText        = await response.text(),
        candidate       = parseAntigravityUpdateManifest(yamlText, {manifestUrl: config.manifestUrl}),
        ledger          = storeRoot === null ? null : readLedger({root: storeRoot, family: ANTIGRAVITY_FAMILY}),
        alreadyAdmitted = ledger !== null && ledger.admitted.some(gen => gen.shortVersion === candidate.version),
        alreadyRejected = !alreadyAdmitted && ledger !== null && ledger.rejected.some(gen => blocksBindingRetry(gen, candidate.version));

    const
        currentVersion     = selectedGeneration?.shortVersion ?? config.shortVersion,
        isNewerThanCurrent = compareDottedVersions(candidate.version, currentVersion) > 0;

    return {
        updateAvailable     : !alreadyAdmitted && !alreadyRejected && isNewerThanCurrent,
        alreadyAdmitted,
        alreadyRejected,
        currentVersion,
        selectedGenerationId: selectedGeneration?.id ?? null,
        candidate,
        feedUrl             : config.manifestUrl
    }
}

/**
 * @summary Fetch, SHA-512-verify, extract, and admit a new Antigravity build from its `electron-updater`
 * feed into the Fleet harness generation store via {@link acquireHarnessArchive}.
 *
 * Security & operational invariants:
 * 1. If the feed's candidate version is already admitted (or not newer than `currentVersion` unless `force: true`),
 *    returns `{status: 'up-to-date'}` without downloading the archive. A version whose project binding was refused
 *    while a proven build bound is skipped unless its sole disqualifying evidence predates support for its renderer.
 * 2. Runs for one store never overlap (`serializeHarnessAcquisition`), and the shared pipeline verifies size and
 *    SHA-512 before extraction, passes `candidate.version` as `expectedShortVersion`, and always cleans staging.
 *
 * @param {Object} options
 * @param {String} options.root Absolute directory for the harness generation store.
 * @param {String} [options.appBundle='/Applications/Antigravity.app'] The installed bundle. Its `app-update.yml`
 * names the feed only until `root` holds a selected generation, whose copy names it from then on.
 * @param {Boolean} [options.force=false] When true, downloads and admits even if `updateAvailable` is false.
 * @param {Boolean} [options.retryRejected=false] When `false`, skips a build already rejected by the current `admitterId`.
 * @param {String} [options.admitterId] Injectable admitter fingerprint for rejection-skip scoping.
 * @param {Object} [options.seams] Remaining options forwarded to {@link checkAntigravityUpdate} and
 * {@link acquireHarnessArchive} (`fetchImpl`, `fsImpl`, `architecture`, `readPlistKey`, `readLedger`,
 * `maxBytes`, `extractArchive`, `materializeGeneration`).
 * @returns {Promise<{status: 'up-to-date'|'already-rejected'|'admitted'|'rejected', check: Object,
 *                    generation: Object|null, reason?: String|null, verification?: Object}>}
 */
export function acquireAntigravityUpdate({root, appBundle = DEFAULT_ANTIGRAVITY_APP_BUNDLE, force = false, retryRejected = false, admitterId, ...seams} = {}) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) {
        return Promise.reject(refusal('invalid-root', 'root must be an absolute path'))
    }

    return serializeHarnessAcquisition({root, family: ANTIGRAVITY_FAMILY}, async () => {
        const check = await checkAntigravityUpdate({...seams, root, appBundle});

        if (!force && check.alreadyRejected) {
            return {status: 'already-rejected', check, generation: null, reason: 'binding-refused'}
        }

        if (!force && (!check.updateAvailable || check.alreadyAdmitted)) {
            return {status: 'up-to-date', check, generation: null}
        }

        const {candidate} = check;

        return {
            check,
            ...await acquireHarnessArchive({
                ...seams,
                root,
                family        : ANTIGRAVITY_FAMILY,
                version       : candidate.version,
                archiveUrl    : candidate.archiveUrl,
                algorithm     : 'sha512',
                expectedDigest: decodeSha512Base64(candidate.sha512),
                expectedSize  : candidate.size,
                admitterId    : admitterId ?? harnessAdmitterId(ADMITTER_FILES),
                retryRejected
            })
        }
    })
}
