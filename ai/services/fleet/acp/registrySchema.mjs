/**
 * @summary Pure validation, foreign-text sanitization, platform-target resolution, and runnability
 * evaluation for Agent Client Protocol (ACP) registry documents and entries.
 *
 * Kept free of Neo/filesystem/network imports so registry validation and runnability rules remain
 * directly testable without a host environment or live network.
 *
 * @module Neo.ai.services.fleet.acp.registrySchema
 */

/**
 * Timestamp of the bundled initial registry snapshot shipped alongside this module.
 * @type {String}
 */
export const BUNDLED_SNAPSHOT_DATE = '2026-12-28T01:09:00.000Z';

/**
 * Supported major version of the public ACP registry JSON schema (`1.x`).
 * @type {Number}
 */
export const SUPPORTED_SCHEMA_MAJOR = 1;

/**
 * Maximum lengths and collection ceilings applied to foreign registry strings and maps.
 * @type {Object}
 */
export const FOREIGN_TEXT_LIMITS = Object.freeze({
    arg          : 512,
    author       : 160,
    cmd          : 256,
    description  : 500,
    envKey       : 128,
    envValue     : 512,
    id           : 128,
    license      : 120,
    maxArgs      : 64,
    maxAuthors   : 16,
    maxEnvEntries: 64,
    name         : 120,
    package      : 256,
    url          : 512,
    version      : 64
});

const
    // ASCII C0/DEL, C1 controls, and Unicode bidirectional override / isolate formatting characters.
    CONTROL_CHAR_RE  = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g,
    WHITESPACE_RE    = /\s+/g,
    AGENT_ID_RE      = /^[a-z0-9][a-z0-9._-]{0,127}$/i,
    SCHEMA_VERSION_RE = /^(\d+)(?:\.\d+\.\d+)?$/,
    SHA256_HEX_RE    = /^[0-9a-f]{64}$/i,
    PLATFORM_KEY_RE  = /^[a-z0-9][a-z0-9._-]{1,63}$/i,
    PLATFORM_ALIASES = Object.freeze({
        darwin : 'darwin',
        linux  : 'linux',
        macos  : 'darwin',
        osx    : 'darwin',
        win32  : 'windows',
        windows: 'windows'
    }),
    ARCH_ALIASES = Object.freeze({
        aarch64: 'aarch64',
        amd64  : 'x86_64',
        arm64  : 'aarch64',
        x64    : 'x86_64',
        x86_64 : 'x86_64'
    });

/**
 * @summary Checks whether `value` is a plain JSON object (not null, not an array).
 * @param {*} value
 * @returns {Boolean}
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @summary Sanitizes a foreign string into plain bounded single-line text with all ASCII/Unicode
 * control and bidirectional override characters stripped.
 * @param {*} value
 * @param {Number} maxLength
 * @returns {String|null} Sanitized string, or `null` when `value` is not a string.
 */
export function sanitizeForeignText(value, maxLength) {
    if (typeof value !== 'string') {
        return null
    }

    const cleaned = value
        .replace(CONTROL_CHAR_RE, ' ')
        .replace(WHITESPACE_RE, ' ')
        .trim();

    return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned
}

/**
 * @summary Sanitizes a foreign URL string (stripping control chars, enforcing max length) and
 * verifies it is a well-formed `https:` URL.
 * @param {*} value
 * @param {String} fieldName
 * @returns {{ok: Boolean, value?: String, reason?: String}}
 */
export function validateHttpsUrl(value, fieldName = 'url') {
    if (typeof value !== 'string') {
        return {ok: false, reason: `${fieldName} must be a string`}
    }

    // Reject control chars embedded inside a URL after stripping whitespace/controls into a clean string
    const cleaned = value.replace(CONTROL_CHAR_RE, '').trim();

    if (!cleaned) {
        return {ok: false, reason: `${fieldName} must be a non-empty https URL`}
    }

    if (cleaned.length > FOREIGN_TEXT_LIMITS.url) {
        return {ok: false, reason: `${fieldName} exceeds ${FOREIGN_TEXT_LIMITS.url} characters`}
    }

    let parsed;

    try {
        parsed = new URL(cleaned)
    } catch {
        return {ok: false, reason: `${fieldName} is not a valid URL`}
    }

    if (parsed.protocol !== 'https:') {
        return {ok: false, reason: `${fieldName} must use https (got ${parsed.protocol})`}
    }

    return {ok: true, value: parsed.href}
}

/**
 * @summary Validates an optional array of command-line arguments as bounded plain strings.
 * @param {*} args
 * @param {String} label
 * @returns {{ok: Boolean, value?: String[], reason?: String}}
 */
function validateArgs(args, label) {
    if (args === undefined) {
        return {ok: true, value: []}
    }

    if (!Array.isArray(args)) {
        return {ok: false, reason: `${label}.args must be an array`}
    }

    if (args.length > FOREIGN_TEXT_LIMITS.maxArgs) {
        return {ok: false, reason: `${label}.args exceeds ${FOREIGN_TEXT_LIMITS.maxArgs} entries`}
    }

    const out = [];

    for (let i = 0; i < args.length; i++) {
        const cleaned = sanitizeForeignText(args[i], FOREIGN_TEXT_LIMITS.arg);

        if (cleaned === null) {
            return {ok: false, reason: `${label}.args[${i}] must be a string`}
        }

        out.push(cleaned)
    }

    return {ok: true, value: out}
}

/**
 * @summary Validates an optional string-to-string environment map for a distribution descriptor.
 * @param {*} env
 * @param {String} label
 * @returns {{ok: Boolean, value?: Object, reason?: String}}
 */
function validateEnvMap(env, label) {
    if (env === undefined) {
        return {ok: true, value: {}}
    }

    if (!isPlainObject(env)) {
        return {ok: false, reason: `${label}.env must be an object`}
    }

    const entries = Object.entries(env);

    if (entries.length > FOREIGN_TEXT_LIMITS.maxEnvEntries) {
        return {ok: false, reason: `${label}.env exceeds ${FOREIGN_TEXT_LIMITS.maxEnvEntries} entries`}
    }

    const out = {};

    for (const [rawKey, rawVal] of entries) {
        const
            key = sanitizeForeignText(rawKey, FOREIGN_TEXT_LIMITS.envKey),
            val = sanitizeForeignText(rawVal, FOREIGN_TEXT_LIMITS.envValue);

        if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
            return {ok: false, reason: `${label}.env has an invalid key`}
        }

        if (val === null) {
            return {ok: false, reason: `${label}.env.${key} must be a string`}
        }

        out[key] = val
    }

    return {ok: true, value: out}
}

/**
 * @summary Validates an `npx` or `uvx` package distribution descriptor.
 * @param {*} spec
 * @param {String} kind `'npx'` or `'uvx'`
 * @returns {{ok: Boolean, value?: Object, reason?: String}}
 */
function validatePackageDistribution(spec, kind) {
    if (!isPlainObject(spec)) {
        return {ok: false, reason: `distribution.${kind} must be an object`}
    }

    const pkg = sanitizeForeignText(spec.package, FOREIGN_TEXT_LIMITS.package);

    if (!pkg) {
        return {ok: false, reason: `distribution.${kind}.package must be a non-empty string`}
    }

    const argsResult = validateArgs(spec.args, `distribution.${kind}`);

    if (!argsResult.ok) return argsResult;

    const envResult = validateEnvMap(spec.env, `distribution.${kind}`);

    if (!envResult.ok) return envResult;

    const result = {package: pkg};

    if (argsResult.value.length > 0) result.args = argsResult.value;
    if (Object.keys(envResult.value).length > 0) result.env = envResult.value;

    return {ok: true, value: result}
}

/**
 * @summary Validates a `binary` distribution map, enforcing that every target's `archive` uses
 * `https:` and carries a non-empty `cmd` plus optional valid `sha256`, `args`, and `env`.
 * @param {*} binary
 * @returns {{ok: Boolean, value?: Object, reason?: String}}
 */
function validateBinaryDistribution(binary) {
    if (!isPlainObject(binary)) {
        return {ok: false, reason: 'distribution.binary must be an object'}
    }

    const entries = Object.entries(binary);

    if (entries.length === 0) {
        return {ok: false, reason: 'distribution.binary must declare at least one platform target'}
    }

    const targets = {};

    for (const [platformKey, spec] of entries) {
        if (!PLATFORM_KEY_RE.test(platformKey) || platformKey === '__proto__' || platformKey === 'constructor' || platformKey === 'prototype') {
            return {ok: false, reason: `distribution.binary has an invalid platform key "${platformKey}"`}
        }

        if (!isPlainObject(spec)) {
            return {ok: false, reason: `distribution.binary.${platformKey} must be an object`}
        }

        const archiveResult = validateHttpsUrl(spec.archive, `distribution.binary.${platformKey}.archive`);

        if (!archiveResult.ok) return archiveResult;

        const cmd = sanitizeForeignText(spec.cmd, FOREIGN_TEXT_LIMITS.cmd);

        if (!cmd) {
            return {ok: false, reason: `distribution.binary.${platformKey}.cmd must be a non-empty string`}
        }

        if (spec.sha256 !== undefined) {
            if (typeof spec.sha256 !== 'string' || !SHA256_HEX_RE.test(spec.sha256.trim())) {
                return {ok: false, reason: `distribution.binary.${platformKey}.sha256 must be a 64-hex digest`}
            }
        }

        const argsResult = validateArgs(spec.args, `distribution.binary.${platformKey}`);

        if (!argsResult.ok) return argsResult;

        const envResult = validateEnvMap(spec.env, `distribution.binary.${platformKey}`);

        if (!envResult.ok) return envResult;

        const target = {
            archive: archiveResult.value,
            cmd
        };

        if (spec.sha256 !== undefined) target.sha256 = spec.sha256.trim().toLowerCase();
        if (argsResult.value.length > 0) target.args = argsResult.value;
        if (Object.keys(envResult.value).length > 0) target.env = envResult.value;

        targets[platformKey] = target
    }

    return {ok: true, value: targets}
}

/**
 * @summary Validates and sanitizes a single ACP registry agent entry.
 *
 * Refuses entries with missing required fields, malformed distributions, or any non-`https:` binary
 * archive URL. Names, descriptions, authors, licenses, and icon/reference URLs are treated as
 * untrusted foreign text: plain strings, bounded in length, with control characters stripped.
 *
 * @param {*} rawEntry
 * @returns {{ok: Boolean, entry?: Object, id: String|null, reason?: String}}
 */
export function validateRegistryEntry(rawEntry) {
    if (!isPlainObject(rawEntry)) {
        return {ok: false, id: null, reason: 'entry must be a plain object'}
    }

    const rawId = sanitizeForeignText(rawEntry.id, FOREIGN_TEXT_LIMITS.id);

    if (!rawId || !AGENT_ID_RE.test(rawId)) {
        return {ok: false, id: rawId || null, reason: 'id must be a non-empty slug'}
    }

    const
        name        = sanitizeForeignText(rawEntry.name, FOREIGN_TEXT_LIMITS.name),
        version     = sanitizeForeignText(rawEntry.version, FOREIGN_TEXT_LIMITS.version),
        description = rawEntry.description === undefined ? '' : sanitizeForeignText(rawEntry.description, FOREIGN_TEXT_LIMITS.description),
        license     = rawEntry.license === undefined ? '' : sanitizeForeignText(rawEntry.license, FOREIGN_TEXT_LIMITS.license);

    if (!name) {
        return {ok: false, id: rawId, reason: 'name must be a non-empty string'}
    }

    if (!version) {
        return {ok: false, id: rawId, reason: 'version must be a non-empty string'}
    }

    if (description === null) {
        return {ok: false, id: rawId, reason: 'description must be a string'}
    }

    if (license === null) {
        return {ok: false, id: rawId, reason: 'license must be a string'}
    }

    if (rawEntry.authors !== undefined && !Array.isArray(rawEntry.authors)) {
        return {ok: false, id: rawId, reason: 'authors must be an array of strings'}
    }

    const authors = [];

    if (Array.isArray(rawEntry.authors)) {
        const limit = Math.min(rawEntry.authors.length, FOREIGN_TEXT_LIMITS.maxAuthors);

        for (let i = 0; i < limit; i++) {
            const author = sanitizeForeignText(rawEntry.authors[i], FOREIGN_TEXT_LIMITS.author);

            if (author === null) {
                return {ok: false, id: rawId, reason: `authors[${i}] must be a string`}
            }

            if (author) authors.push(author)
        }
    }

    let icon = null;

    if (rawEntry.icon !== undefined && rawEntry.icon !== null && rawEntry.icon !== '') {
        const iconResult = validateHttpsUrl(rawEntry.icon, 'icon');

        if (!iconResult.ok) {
            return {ok: false, id: rawId, reason: iconResult.reason}
        }

        icon = iconResult.value
    }

    let repository = null;

    if (rawEntry.repository !== undefined && rawEntry.repository !== null && rawEntry.repository !== '') {
        const repoResult = validateHttpsUrl(rawEntry.repository, 'repository');

        if (repoResult.ok) repository = repoResult.value
    }

    let website = null;

    if (rawEntry.website !== undefined && rawEntry.website !== null && rawEntry.website !== '') {
        const siteResult = validateHttpsUrl(rawEntry.website, 'website');

        if (siteResult.ok) website = siteResult.value
    }

    let licenseUrl = null;
    const rawLicenseUrl = rawEntry.licenseUrl ?? rawEntry.license_url;

    if (rawLicenseUrl !== undefined && rawLicenseUrl !== null && rawLicenseUrl !== '') {
        const licResult = validateHttpsUrl(rawLicenseUrl, 'license_url');

        if (licResult.ok) licenseUrl = licResult.value
    }

    if (!isPlainObject(rawEntry.distribution)) {
        return {ok: false, id: rawId, reason: 'distribution must be an object'}
    }

    const distribution = {};

    if (rawEntry.distribution.binary !== undefined) {
        const binResult = validateBinaryDistribution(rawEntry.distribution.binary);

        if (!binResult.ok) {
            return {ok: false, id: rawId, reason: binResult.reason}
        }

        distribution.binary = binResult.value
    }

    if (rawEntry.distribution.npx !== undefined) {
        const npxResult = validatePackageDistribution(rawEntry.distribution.npx, 'npx');

        if (!npxResult.ok) {
            return {ok: false, id: rawId, reason: npxResult.reason}
        }

        distribution.npx = npxResult.value
    }

    if (rawEntry.distribution.uvx !== undefined) {
        const uvxResult = validatePackageDistribution(rawEntry.distribution.uvx, 'uvx');

        if (!uvxResult.ok) {
            return {ok: false, id: rawId, reason: uvxResult.reason}
        }

        distribution.uvx = uvxResult.value
    }

    if (Object.keys(distribution).length === 0) {
        return {ok: false, id: rawId, reason: 'distribution must provide at least one of binary, npx, or uvx'}
    }

    const entry = {
        authors,
        description,
        distribution,
        icon,
        id     : rawId,
        license,
        name,
        version
    };

    if (licenseUrl) entry.licenseUrl = licenseUrl;
    if (repository) entry.repository = repository;
    if (website)    entry.website    = website;

    return {ok: true, entry, id: rawId}
}

/**
 * @summary Validates a full ACP registry document (`{version, agents}`), keeping valid entries and
 * collecting per-entry rejection reasons while rejecting unknown schema versions or corrupt shapes.
 * @param {*} raw
 * @param {Object} [options]
 * @param {Boolean} [options.allowArray=false] Permit a bare array of entries (used for private overrides).
 * @returns {{ok: Boolean, version?: String, agents?: Object[], rejected?: Object[], reason?: String}}
 */
export function parseRegistryDocument(raw, {allowArray = false} = {}) {
    let rawAgents, version = `${SUPPORTED_SCHEMA_MAJOR}.0.0`;

    if (allowArray && Array.isArray(raw)) {
        rawAgents = raw
    } else if (isPlainObject(raw)) {
        if (!allowArray || raw.version !== undefined) {
            const verStr = sanitizeForeignText(raw.version, FOREIGN_TEXT_LIMITS.version);
            const match  = verStr ? SCHEMA_VERSION_RE.exec(verStr) : null;

            if (!match) {
                return {ok: false, reason: 'registry document is missing a valid schema version'}
            }

            const major = Number(match[1]);

            if (major !== SUPPORTED_SCHEMA_MAJOR) {
                return {ok: false, reason: `unsupported registry schema version "${verStr}" (expected ${SUPPORTED_SCHEMA_MAJOR}.x)`}
            }

            version = verStr
        }

        if (!Array.isArray(raw.agents)) {
            return {ok: false, reason: 'registry document must contain an agents array'}
        }

        rawAgents = raw.agents
    } else {
        return {ok: false, reason: 'registry document must be a JSON object'}
    }

    const
        agents   = [],
        rejected = [],
        seen     = new Set();

    for (const rawEntry of rawAgents) {
        const result = validateRegistryEntry(rawEntry);

        if (!result.ok) {
            rejected.push({id: result.id, reason: result.reason});
            continue
        }

        if (seen.has(result.id)) {
            rejected.push({id: result.id, reason: 'duplicate agent id'});
            continue
        }

        seen.add(result.id);
        agents.push(result.entry)
    }

    return {agents, ok: true, rejected, version}
}

/**
 * @summary Maps Node (`process.platform`, `process.arch`) or ACP (`windows`, `aarch64`, `x86_64`)
 * host identifiers into ordered candidate binary platform keys and a canonical system label.
 * @param {String} [platform=process.platform]
 * @param {String} [arch=process.arch]
 * @returns {{arch: String, label: String, platform: String, targets: String[]}}
 */
export function resolvePlatformTargets(platform = process.platform, arch = process.arch) {
    const
        normPlatform = PLATFORM_ALIASES[String(platform || '').toLowerCase()] ?? String(platform || '').toLowerCase(),
        normArch     = ARCH_ALIASES[String(arch || '').toLowerCase()] ?? String(arch || '').toLowerCase(),
        primary      = `${normPlatform}-${normArch}`,
        targets      = [primary];

    if (normPlatform === 'linux' && (normArch === 'x86_64' || normArch === 'aarch64')) {
        targets.push(`${primary}-musl`)
    }

    return {arch: normArch, label: primary, platform: normPlatform, targets}
}

/**
 * @summary Evaluates whether a validated agent entry can run on the requested host platform and
 * architecture, and names how (`binary`, `npx`, `uvx`) or why not (`no build for ...`, `uvx missing`,
 * `npx missing`).
 * @param {Object} entry Validated agent entry.
 * @param {Object} [options]
 * @param {String} [options.platform=process.platform]
 * @param {String} [options.arch=process.arch]
 * @param {Object|Function} [options.availableCommands] Map `{npx: Boolean, uvx: Boolean}` or `(cmd) => Boolean`.
 * @returns {{method: String|null, reason: String|null, runnable: Boolean, target: String|null}}
 */
export function evaluateAgentRunnability(entry, {
    arch              = process.arch,
    availableCommands = null,
    platform          = process.platform
} = {}) {
    const
        {label, targets} = resolvePlatformTargets(platform, arch),
        dist             = entry.distribution,
        hasCommand       = cmd => {
            if (typeof availableCommands === 'function') return Boolean(availableCommands(cmd));
            if (availableCommands && typeof availableCommands === 'object' && cmd in availableCommands) {
                return Boolean(availableCommands[cmd])
            }
            return true
        },
        reasons = [];

    if (dist.binary) {
        const matchedTarget = targets.find(key => Object.prototype.hasOwnProperty.call(dist.binary, key));

        if (matchedTarget) {
            return {method: 'binary', reason: null, runnable: true, target: matchedTarget}
        }

        reasons.push(`no build for ${label}`)
    }

    if (dist.npx) {
        if (hasCommand('npx')) {
            return {method: 'npx', reason: null, runnable: true, target: null}
        }

        reasons.push('npx missing')
    }

    if (dist.uvx) {
        if (hasCommand('uvx')) {
            return {method: 'uvx', reason: null, runnable: true, target: null}
        }

        reasons.push('uvx missing')
    }

    return {
        method  : null,
        reason  : reasons.length > 0 ? reasons.join('; ') : `no supported distribution for ${label}`,
        runnable: false,
        target  : null
    }
}

/**
 * @summary Merges public and private agent entries so private entries win by `id`, records whether
 * each private entry overrides a public entry, and returns records sorted deterministically by name.
 * @param {Object[]} publicAgents
 * @param {Object[]} [privateAgents=[]]
 * @returns {Object[]}
 */
export function mergeRegistryEntries(publicAgents, privateAgents = []) {
    const byId = Object.create(null);

    for (const agent of publicAgents) {
        byId[agent.id] = {
            ...agent,
            overridesPublic: false,
            source         : 'public'
        }
    }

    for (const agent of privateAgents) {
        const hadPublic = Object.prototype.hasOwnProperty.call(byId, agent.id);

        byId[agent.id] = {
            ...agent,
            overridesPublic: hadPublic,
            source         : 'private'
        }
    }

    return Object.values(byId).sort((a, b) => {
        const nameCmp = a.name.localeCompare(b.name, 'en', {sensitivity: 'base'});

        return nameCmp !== 0 ? nameCmp : a.id.localeCompare(b.id, 'en')
    })
}
