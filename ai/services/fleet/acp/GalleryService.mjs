import fs                from 'node:fs';
import fsPromises        from 'node:fs/promises';
import net               from 'node:net';
import path              from 'node:path';
import process           from 'node:process';
import AiConfig          from '../../../config.mjs';
import Base              from 'neo.mjs/src/core/Base.mjs';
import {writeFileAtomic} from '../../shared/atomicFileWrite.mjs';
import InstallService    from './InstallService.mjs';
import RegistryService   from './RegistryService.mjs';
import {
    MAX_SVG_BYTES,
    sanitizeSvg
}                        from './svgSanitizer.mjs';

/**
 * Strict agent-id pattern used for ACP gallery lookups and icon proxy paths.
 * Disallows path separators, whitespace, and control characters; combined with
 * {@link isSafeAgentId} it also forbids `..` segments.
 * @type {RegExp}
 */
export const SAFE_AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

/**
 * Public HTTP route prefix serving sanitized ACP registry icons behind Fleet ingress auth.
 * @type {String}
 */
export const ACP_ICON_ROUTE_PREFIX = '/fleet/acp/registry/icons';

/**
 * Registry agent IDs backed by verified evidence of a no-cost start without a paid key or
 * subscription. Open-source license metadata alone is never treated as free-to-start evidence.
 * @type {Readonly<Record<String, String>>}
 */
export const VERIFIED_FREE_TO_START_EVIDENCE = Object.freeze({
    opencode: 'ADR 0044 (2026-12-27 empty-home run with free model)'
});

const
    ICON_CACHE_DIR        = 'acp-icons',
    ICON_FILE_MODE        = 0o600,
    ICON_DIR_MODE         = 0o700,
    MAX_ICON_REDIRECTS    = 3,
    GROUP_ORDER           = Object.freeze({installed: 0, free: 1, other: 2}),
    BLOCKED_HOST_SUFFIXES = Object.freeze(['.localhost', '.local', '.internal', '.arpa']);

/**
 * @summary Validates an ACP agent identifier for wire lookups and on-disk icon cache filenames,
 * preventing path traversal (`..`, `/`, `\`) and invalid slugs.
 * @param {*} agentId
 * @returns {Boolean}
 */
export function isSafeAgentId(agentId) {
    return typeof agentId === 'string' && SAFE_AGENT_ID_RE.test(agentId) && !agentId.includes('..')
}

/**
 * @summary Reports whether a registry agent carries verified no-cost-start evidence, either via
 * an explicit boolean `freeToStart` override on the entry or via {@link VERIFIED_FREE_TO_START_EVIDENCE}.
 * @param {Object|null|undefined} agent
 * @returns {Boolean}
 */
export function hasFreeToStartEvidence(agent) {
    if (typeof agent?.freeToStart === 'boolean') {
        return agent.freeToStart
    }

    return typeof agent?.id === 'string' && Object.hasOwn(VERIFIED_FREE_TO_START_EVIDENCE, agent.id)
}

/**
 * @summary Normalizes locally installed receipt versions and distinguishes any local install
 * (`alreadyInstalled`) from whether the registry's advertised version is present (`currentVersionInstalled`).
 * @param {String|null|undefined} advertisedVersion
 * @param {Iterable<String>}      [installedVersions=[]]
 * @returns {{alreadyInstalled: Boolean, currentVersionInstalled: Boolean, installedVersions: String[]}}
 */
export function summarizeInstalledState(advertisedVersion, installedVersions = []) {
    const unique = new Set();

    if (installedVersions && typeof installedVersions[Symbol.iterator] === 'function') {
        for (const version of installedVersions) {
            if (typeof version === 'string' && version.trim()) {
                unique.add(version.trim())
            }
        }
    }

    const sorted = [...unique].sort();

    return {
        alreadyInstalled       : sorted.length > 0,
        currentVersionInstalled: Boolean(
            typeof advertisedVersion === 'string' && advertisedVersion && sorted.includes(advertisedVersion)
        ),
        installedVersions      : sorted
    }
}

/**
 * @summary Computes deterministic Gallery classification (`freeToStart` and `group`) for one agent:
 * - `'installed'` when `alreadyInstalled === true`
 * - `'free'` when `!alreadyInstalled && runnable` and verified no-cost-start evidence exists
 * - `'other'` otherwise
 * @param {Object}       options
 * @param {Boolean}      options.alreadyInstalled
 * @param {Object|null}  [options.agent=null]
 * @param {Boolean|null} [options.freeToStart=null]
 * @param {Boolean}      options.runnable
 * @returns {{freeToStart: Boolean, group: 'installed'|'free'|'other'}}
 */
export function classifyGalleryGroup({alreadyInstalled, agent = null, freeToStart = null, runnable}) {
    const hasEvidence  = typeof freeToStart === 'boolean' ? freeToStart : hasFreeToStartEvidence(agent);
    const canStartFree = Boolean(runnable && hasEvidence);
    const group        = alreadyInstalled ? 'installed' : (canStartFree ? 'free' : 'other');

    return {freeToStart: canStartFree, group}
}

/**
 * @summary Shared install-state and Gallery group projection used by both `listGalleryAgents` and
 * `inspectGalleryAgent` so list and detail views always agree on `installedVersions`,
 * `alreadyInstalled`, `currentVersionInstalled`, `freeToStart`, and `group`.
 * @param {Object}                agent
 * @param {Iterable<String>}      [installedVersions=[]]
 * @param {String|null|undefined} [advertisedVersion=agent?.version]
 * @returns {{alreadyInstalled: Boolean, currentVersionInstalled: Boolean, freeToStart: Boolean, group: 'installed'|'free'|'other', installedVersions: String[]}}
 * @private
 */
function projectGalleryInstallAndGroup(agent, installedVersions = [], advertisedVersion = agent?.version) {
    const installState         = summarizeInstalledState(advertisedVersion, installedVersions);
    const {freeToStart, group} = classifyGalleryGroup({
        alreadyInstalled: installState.alreadyInstalled,
        agent,
        runnable        : Boolean(agent?.runnable)
    });

    return {
        ...installState,
        freeToStart,
        group
    }
}

/**
 * @summary Reports whether a dotted-decimal IPv4 address falls inside any private, loopback,
 * link-local, CGNAT, unspecified, multicast, or reserved range.
 * @param {String} ip
 * @returns {Boolean}
 * @private
 */
function isPrivateIpv4(ip) {
    const parts = ip.split('.').map(n => Number.parseInt(n, 10));

    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
        return true
    }

    const [a, b, c] = parts;

    return a === 0 ||
        a === 10 ||
        (a === 100 && b >= 64 && b <= 127) ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 0 && c === 0) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
}

/**
 * @summary Reports whether an IPv6 literal is loopback, unspecified, unique-local (`fc00::/7`),
 * link-local (`fe80::/10`), multicast (`ff00::/8`), or maps a private IPv4 address (`::ffff:...`).
 * @param {String} rawIp
 * @returns {Boolean}
 * @private
 */
function isPrivateIpv6(rawIp) {
    const ip = rawIp.toLowerCase().split('%')[0];

    if (ip === '::' || ip === '::1') return true;
    if (/^0{0,4}(:0{0,4}){0,6}:0{0,3}[01]$/.test(ip)) return true;

    // IPv4-mapped IPv6 in dotted (`::ffff:127.0.0.1`) or hex (`::ffff:7f00:1`) form
    const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);

    if (mappedDotted) {
        return isPrivateIpv4(mappedDotted[1])
    }

    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);

    if (mappedHex) {
        const hi = Number.parseInt(mappedHex[1], 16);
        const lo = Number.parseInt(mappedHex[2], 16);

        return isPrivateIpv4(`${(hi >> 8) & 0xFF}.${hi & 0xFF}.${(lo >> 8) & 0xFF}.${lo & 0xFF}`)
    }

    const firstGroup = ip.split(':')[0];

    if (firstGroup) {
        const val = Number.parseInt(firstGroup, 16);

        if (Number.isFinite(val)) {
            if ((val & 0xFE00) === 0xFC00) return true; // fc00::/7 unique local
            if ((val & 0xFFC0) === 0xFE80) return true; // fe80::/10 link-local
            if ((val & 0xFF00) === 0xFF00) return true  // ff00::/8 multicast
        }
    }

    return false
}

/**
 * @summary Validates that `rawUrl` is a public `https:` icon URL safe from SSRF: refuses
 * non-`https:` schemes, embedded credentials, loopback/private/link-local IPs, `localhost`,
 * `.local` / `.internal` / `.arpa` domains, and single-label hostnames.
 * @param {*} rawUrl
 * @returns {{ok: true, url: String}|{ok: false, reason: String}}
 */
export function validateSafeIconUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        return {ok: false, reason: 'missing-icon-url'}
    }

    let parsed;

    try {
        parsed = new URL(rawUrl.trim())
    } catch {
        return {ok: false, reason: 'invalid-icon-url'}
    }

    if (parsed.protocol !== 'https:') {
        return {ok: false, reason: 'icon-url-must-be-https'}
    }

    if (parsed.username || parsed.password) {
        return {ok: false, reason: 'icon-url-credentials-forbidden'}
    }

    let host = parsed.hostname.toLowerCase().replace(/\.+$/, '');

    if (host.startsWith('[') && host.endsWith(']')) {
        host = host.slice(1, -1)
    }

    if (!host) {
        return {ok: false, reason: 'invalid-icon-host'}
    }

    if (host === 'localhost' || host === 'localhost.localdomain' ||
        BLOCKED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) {
        return {ok: false, reason: 'blocked-private-host'}
    }

    const ipFamily = net.isIP(host);

    if (ipFamily === 4) {
        return isPrivateIpv4(host)
            ? {ok: false, reason: 'blocked-private-ip'}
            : {ok: true, url: parsed.href}
    }

    if (ipFamily === 6) {
        return isPrivateIpv6(host)
            ? {ok: false, reason: 'blocked-private-ip'}
            : {ok: true, url: parsed.href}
    }

    if (!host.includes('.')) {
        return {ok: false, reason: 'blocked-private-host'}
    }

    return {ok: true, url: parsed.href}
}

/**
 * @summary Builds the Fleet icon proxy path for an agent with a valid public HTTPS icon URL, or
 * `null` when the entry has no safe icon URL.
 * @param {Object} agent
 * @returns {{hasIcon: Boolean, iconPath: String|null}}
 * @private
 */
function projectIconFields(agent) {
    const hasIcon = Boolean(agent?.icon && validateSafeIconUrl(agent.icon).ok);

    return {
        hasIcon,
        iconPath: hasIcon ? `${ACP_ICON_ROUTE_PREFIX}/${encodeURIComponent(agent.id)}.svg` : null
    }
}

/**
 * @summary Reads an HTTP response body into a UTF-8 Buffer while enforcing a strict byte ceiling so
 * oversized upstream icon payloads are aborted early without exhausting memory.
 * @param {Object}          response
 * @param {Number}          maxBytes
 * @param {AbortController} controller
 * @returns {Promise<{ok: true, buffer: Buffer}|{ok: false, reason: String}>}
 * @private
 */
async function readBoundedResponseBuffer(response, maxBytes, controller) {
    const rawContentLen = response.headers?.get?.('content-length');

    if (rawContentLen !== null && rawContentLen !== undefined && rawContentLen !== '') {
        const len = Number(rawContentLen);

        if (Number.isFinite(len) && len > maxBytes) {
            controller.abort();
            return {ok: false, reason: 'exceeds-max-bytes'}
        }
    }

    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let   total  = 0;

        try {
            while (true) {
                const {done, value} = await reader.read();

                if (done) break;

                const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);

                total += buf.byteLength;
                if (total > maxBytes) {
                    controller.abort();
                    await reader.cancel().catch(() => {});
                    return {ok: false, reason: 'exceeds-max-bytes'}
                }

                chunks.push(buf)
            }
        } finally {
            reader.releaseLock?.()
        }

        return {buffer: Buffer.concat(chunks, total), ok: true}
    }

    if (typeof response.arrayBuffer === 'function') {
        const buf = Buffer.from(await response.arrayBuffer());

        return buf.byteLength > maxBytes
            ? {ok: false, reason: 'exceeds-max-bytes'}
            : {buffer: buf, ok: true}
    }

    if (typeof response.text === 'function') {
        const buf = Buffer.from(await response.text(), 'utf8');

        return buf.byteLength > maxBytes
            ? {ok: false, reason: 'exceeds-max-bytes'}
            : {buffer: buf, ok: true}
    }

    return {ok: false, reason: 'unreadable-response'}
}

/**
 * @summary Composes {@link Neo.ai.services.fleet.acp.RegistryService} and
 * {@link Neo.ai.services.fleet.acp.InstallService} to project the Fleet ACP Gallery catalog,
 * pre-download inspection records, and an SSRF-hardened, allowlist-sanitized on-disk SVG icon proxy.
 *
 * Security and offline invariants:
 * - **Offline catalog projection:** `listGalleryAgents` joins the registry snapshot with local
 *   `InstallService.listInstalled()` without touching the network unless `refresh: true` is passed.
 * - **Deterministic grouping:** agents sort by `installed` -> `free` (runnable + verified
 *   no-cost-start evidence) -> `other`, then case-insensitive `name`, then `id`.
 * - **Strict icon proxy:** `getCleanedIcon` validates `agentId`, enforces public HTTPS URLs
 *   (including across redirects), checks mode-`0600` on-disk cache first, bounds fetch size and
 *   timeout, sanitizes via {@link sanitizeSvg}, and returns `{available: false, agentId, reason}`
 *   cleanly on any network/HTTP/sanitization failure.
 *
 * @class Neo.ai.services.fleet.acp.GalleryService
 * @extends Neo.core.Base
 * @singleton
 */
class GalleryService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.GalleryService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.GalleryService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * Optional Fleet data-root override for isolated tests. Production leaves this `null` and
         * reads `AiConfig.fleet.dataDir` at the use site.
         * @member {String|null} dataDir=null
         */
        dataDir: null,
        /**
         * Optional `fetch` override for offline unit tests. Production leaves this `null` and uses
         * runtime `globalThis.fetch`.
         * @member {Function|null} fetchImpl=null
         */
        fetchImpl: null,
        /**
         * Optional {@link InstallService} override for isolated tests.
         * @member {Object|null} installService=null
         */
        installService: null,
        /**
         * Optional {@link RegistryService} override for isolated tests.
         * @member {Object|null} registryService=null
         */
        registryService: null
    }

    /**
     * @summary Resolves the active Fleet data directory, reading `AiConfig.fleet.dataDir` at the
     * use site in production.
     * @returns {String}
     * @protected
     */
    resolveDataDir() {
        return this.dataDir ?? AiConfig.fleet.dataDir
    }

    /**
     * @summary Returns the on-disk icon cache directory (`<dataDir>/acp-icons`).
     * @returns {String}
     */
    getIconCacheDir() {
        return path.join(this.resolveDataDir(), ICON_CACHE_DIR)
    }

    /**
     * @summary Resolves the validated on-disk cache path for one safe `agentId`.
     * @param {String} agentId
     * @returns {String|null}
     * @protected
     */
    getIconCachePath(agentId) {
        if (!isSafeAgentId(agentId)) return null;

        const
            dir      = path.resolve(this.getIconCacheDir()),
            filePath = path.resolve(dir, `${agentId}.svg`);

        if (path.dirname(filePath) !== dir) return null;

        return filePath
    }

    /**
     * @summary Returns the active registry collaborator (`registryService` override or singleton).
     * @returns {Object}
     * @protected
     */
    getRegistry() {
        return this.registryService ?? RegistryService
    }

    /**
     * @summary Returns the active install collaborator (`installService` override or singleton).
     * @returns {Object}
     * @protected
     */
    getInstallService() {
        return this.installService ?? InstallService
    }

    /**
     * @summary Projects the full ACP Gallery catalog enriched with offline `alreadyInstalled`,
     * deterministic `group` (`'installed' | 'free' | 'other'`), `freeToStart`, `hasIcon`, and
     * `iconPath`, sorted by group order -> case-insensitive name -> id.
     * @param {Object}  [params={}]
     * @param {String}  [params.arch=process.arch]
     * @param {String}  [params.platform=process.platform]
     * @param {Boolean} [params.refresh=false] Trigger a registry refresh before projecting.
     * @returns {Promise<{agents: Object[], fetchedAt: String, lastError: String|null, rejected: Object[], source: String, stale: Boolean, version: String}>}
     */
    async listGalleryAgents(params = {}) {
        const
            opts     = params && typeof params === 'object' && !Array.isArray(params) ? params : {},
            arch     = typeof opts.arch === 'string' && opts.arch.trim() ? opts.arch.trim() : process.arch,
            platform = typeof opts.platform === 'string' && opts.platform.trim() ? opts.platform.trim() : process.platform,
            refresh  = opts.refresh === true,
            registry = this.getRegistry(),
            installs = this.getInstallService();

        if (refresh && typeof registry.refresh === 'function') {
            try {
                await registry.refresh({force: true})
            } catch {
                // Swallow refresh failures cleanly onto the stale/cached snapshot.
            }
        }

        const [catalog, installedList] = await Promise.all([
            Promise.resolve(registry.listAgents({arch, platform})),
            typeof installs.listInstalled === 'function'
                ? installs.listInstalled().catch(() => [])
                : Promise.resolve([])
        ]);

        const installedByAgent = new Map();

        for (const item of installedList) {
            if (!item?.id) continue;

            if (!installedByAgent.has(item.id)) {
                installedByAgent.set(item.id, [])
            }

            if (item.version) {
                installedByAgent.get(item.id).push(item.version)
            }
        }

        const agents = (catalog.agents ?? []).map(agent => {
            const
                projection          = projectGalleryInstallAndGroup(agent, installedByAgent.get(agent.id) ?? [], agent.version),
                {hasIcon, iconPath} = projectIconFields(agent);

            return {
                ...agent,
                ...projection,
                hasIcon,
                iconPath
            }
        });

        agents.sort((a, b) => {
            const groupCmp = (GROUP_ORDER[a.group] ?? 99) - (GROUP_ORDER[b.group] ?? 99);

            if (groupCmp !== 0) return groupCmp;

            const nameCmp = a.name.localeCompare(b.name, 'en', {sensitivity: 'base'});

            return nameCmp !== 0 ? nameCmp : a.id.localeCompare(b.id, 'en')
        });

        return {
            agents,
            fetchedAt: catalog.fetchedAt,
            lastError: catalog.lastError,
            rejected : catalog.rejected,
            source   : catalog.source,
            stale    : catalog.stale,
            version  : catalog.version
        }
    }

    /**
     * @summary Returns combined registry + pre-download installation inspection details for one
     * ACP agent, or `{found: false, agentId}` cleanly when unknown or invalid.
     * @param {Object}  [params={}]
     * @param {String}   params.agentId
     * @param {String}  [params.arch=process.arch]
     * @param {String}  [params.platform=process.platform]
     * @param {Boolean} [params.probeSize=false]
     * @returns {Promise<Object>}
     */
    async inspectGalleryAgent(params = {}) {
        const
            opts      = params && typeof params === 'object' && !Array.isArray(params) ? params : {},
            rawId     = typeof params === 'string' ? params : (opts.agentId ?? opts.id),
            agentId   = typeof rawId === 'string' ? rawId.trim() : '',
            arch      = typeof opts.arch === 'string' && opts.arch.trim() ? opts.arch.trim() : process.arch,
            platform  = typeof opts.platform === 'string' && opts.platform.trim() ? opts.platform.trim() : process.platform,
            probeSize = opts.probeSize === true;

        if (!isSafeAgentId(agentId)) {
            return {agentId, found: false}
        }

        const
            registry = this.getRegistry(),
            installs = this.getInstallService(),
            agent    = registry.getAgent(agentId, {arch, platform});

        if (!agent) {
            return {agentId, found: false}
        }

        const [inspected, installedList] = await Promise.all([
            typeof installs.inspect === 'function'
                ? installs.inspect({arch, entry: agent, id: agentId, platform, probeSize}).catch(() => null)
                : Promise.resolve(null),
            typeof installs.listInstalled === 'function'
                ? installs.listInstalled({id: agentId}).catch(() => [])
                : Promise.resolve([])
        ]);

        const
            advertisedVersion = inspected?.version ?? agent.version,
            observedVersions  = installedList.filter(item => item?.version).map(item => item.version);

        if (inspected?.alreadyInstalled && inspected.version) {
            observedVersions.push(inspected.version)
        }

        const
            projection  = projectGalleryInstallAndGroup(agent, observedVersions, advertisedVersion),
            method      = inspected?.method ?? agent.method ?? null,
            target      = inspected?.target ?? agent.target ?? null,
            packageName = method === 'npx'
                ? (agent.distribution?.npx?.package ?? null)
                : (method === 'uvx' ? (agent.distribution?.uvx?.package ?? null) : null),
            sourceUrl           = inspected?.source ?? null,
            {hasIcon, iconPath} = projectIconFields(agent);

        return {
            agentId                : agent.id,
            alreadyInstalled       : projection.alreadyInstalled,
            authors                : [...(agent.authors ?? [])],
            currentVersionInstalled: projection.currentVersionInstalled,
            description            : agent.description ?? '',
            found                  : true,
            freeToStart            : projection.freeToStart,
            group                  : projection.group,
            hasChecksum            : Boolean(inspected?.hasChecksum),
            hasIcon,
            iconPath,
            installedVersions      : projection.installedVersions,
            license                : inspected?.license ?? agent.license ?? null,
            licenseUrl             : inspected?.licenseUrl ?? agent.licenseUrl ?? null,
            method,
            name                   : agent.name,
            packageName,
            reason                 : agent.reason ?? null,
            repository             : agent.repository ?? null,
            runnable               : Boolean(agent.runnable),
            sha256                 : inspected?.sha256 ?? null,
            sizeBytes              : inspected?.sizeBytes ?? null,
            sizeKnown              : Boolean(inspected?.sizeKnown),
            sourceUrl,
            target,
            version                : advertisedVersion,
            website                : agent.website ?? null
        }
    }

    /**
     * @summary Fetches (or serves from mode-`0600` on-disk cache), sanitizes, and returns one
     * cleaned SVG icon for an ACP registry agent. Never throws raw fetch/parse errors and never
     * returns unsanitized markup.
     * @param {String|Object} agentIdOrParams Agent slug or `{agentId}`.
     * @param {Object}        [options={}]
     * @param {Function|null} [options.fetchImpl=null] Optional fetch override for isolated tests.
     * @returns {Promise<{available: true, agentId: String, cached: Boolean, contentType: 'image/svg+xml', dataUri: String, sha256: String, svg: String}|{available: false, agentId: String, reason: String}>}
     */
    async getCleanedIcon(agentIdOrParams, {fetchImpl = null} = {}) {
        const
            rawId   = typeof agentIdOrParams === 'string'
                ? agentIdOrParams
                : (agentIdOrParams?.agentId ?? agentIdOrParams?.id),
            agentId = typeof rawId === 'string' ? rawId.trim() : '';

        if (!isSafeAgentId(agentId)) {
            return {agentId, available: false, reason: 'invalid-agent-id'}
        }

        const agent = this.getRegistry().getAgent(agentId, {refresh: false});

        if (!agent) {
            return {agentId, available: false, reason: 'unknown-agent'}
        }

        if (!agent.icon) {
            return {agentId, available: false, reason: 'no-icon'}
        }

        const urlCheck = validateSafeIconUrl(agent.icon);

        if (!urlCheck.ok) {
            return {agentId, available: false, reason: urlCheck.reason}
        }

        // 1. Offline mode-0600 disk cache check first (zero network calls on cache hit)
        const cachePath = this.getIconCachePath(agentId);

        if (cachePath && fs.existsSync(cachePath)) {
            try {
                const stat = await fsPromises.stat(cachePath);

                if (stat.isFile() && stat.size > 0 && stat.size <= MAX_SVG_BYTES) {
                    const cachedRaw = await fsPromises.readFile(cachePath, 'utf8');
                    const cleaned   = sanitizeSvg(cachedRaw, {maxBytes: MAX_SVG_BYTES});

                    if (cleaned.ok) {
                        return {
                            agentId,
                            available  : true,
                            cached     : true,
                            contentType: 'image/svg+xml',
                            dataUri    : cleaned.dataUri,
                            sha256     : cleaned.sha256,
                            svg        : cleaned.svg
                        }
                    }
                }
            } catch {
                // Corrupt/unreadable cache entry falls through to fresh bounded fetch.
            }
        }

        // 2. Bounded HTTPS fetch with redirect re-validation against SSRF
        const fetcher = fetchImpl ?? this.fetchImpl ?? globalThis.fetch;

        if (typeof fetcher !== 'function') {
            return {agentId, available: false, reason: 'fetch-unavailable'}
        }

        const
            controller = new AbortController(),
            timer      = setTimeout(() => controller.abort(), AiConfig.fleet.acp.registryTimeoutMs);

        let currentUrl = urlCheck.url,
            response;

        try {
            for (let hops = 0; hops <= MAX_ICON_REDIRECTS; hops++) {
                response = await fetcher(currentUrl, {
                    headers : {Accept: 'image/svg+xml, text/plain;q=0.5'},
                    redirect: 'manual',
                    signal  : controller.signal
                });

                if (response.status >= 300 && response.status < 400) {
                    const location = response.headers?.get?.('location');

                    if (!location || hops === MAX_ICON_REDIRECTS) {
                        return {agentId, available: false, reason: 'icon-redirect-refused'}
                    }

                    let resolvedNext;

                    try {
                        resolvedNext = new URL(location, currentUrl).href
                    } catch {
                        return {agentId, available: false, reason: 'icon-redirect-invalid'}
                    }

                    const nextCheck = validateSafeIconUrl(resolvedNext);

                    if (!nextCheck.ok) {
                        return {agentId, available: false, reason: nextCheck.reason}
                    }

                    currentUrl = nextCheck.url;
                    continue
                }

                break
            }

            if (!response?.ok) {
                return {agentId, available: false, reason: `icon-http-${response?.status ?? 'error'}`}
            }

            const bodyResult = await readBoundedResponseBuffer(response, MAX_SVG_BYTES, controller);

            if (!bodyResult.ok) {
                return {agentId, available: false, reason: bodyResult.reason}
            }

            const sanitized = sanitizeSvg(bodyResult.buffer, {maxBytes: MAX_SVG_BYTES});

            if (!sanitized.ok) {
                return {agentId, available: false, reason: sanitized.reason}
            }

            if (cachePath) {
                try {
                    await fsPromises.mkdir(path.dirname(cachePath), {mode: ICON_DIR_MODE, recursive: true});
                    await writeFileAtomic(cachePath, sanitized.svg, {mode: ICON_FILE_MODE})
                } catch {
                    // Disk cache write failure never blocks returning the sanitized icon.
                }
            }

            return {
                agentId,
                available  : true,
                cached     : false,
                contentType: 'image/svg+xml',
                dataUri    : sanitized.dataUri,
                sha256     : sanitized.sha256,
                svg        : sanitized.svg
            }
        } catch (error) {
            const reason = controller.signal.aborted
                ? 'icon-fetch-timeout'
                : (error?.name === 'AbortError' ? 'icon-fetch-timeout' : 'icon-fetch-failed');

            return {agentId, available: false, reason}
        } finally {
            clearTimeout(timer)
        }
    }
}

export default Neo.setupClass(GalleryService);
