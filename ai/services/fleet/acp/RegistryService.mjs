import crypto                from 'node:crypto';
import fs                    from 'node:fs';
import path                  from 'node:path';
import process               from 'node:process';
import AiConfig              from '../../../config.mjs';
import Base                  from 'neo.mjs/src/core/Base.mjs';
import {writeFileAtomicSync} from '../../shared/atomicFileWrite.mjs';
import {
    BUNDLED_SNAPSHOT_DATE,
    evaluateAgentRunnability,
    mergeRegistryEntries,
    parseRegistryDocument
}                            from './registrySchema.mjs';

const
    CACHE_FILE             = 'acp-registry-cache.json',
    PRIVATE_FILE           = 'acp-registry-private.json',
    SNAPSHOT_URL           = new URL('./registrySnapshot.json', import.meta.url),
    CACHE_SCHEMA           = 1,
    FAILURE_RETRY_PAUSE_MS = 5 * 60 * 1000,
    FILE_MODE              = 0o600;

/**
 * @summary Checks whether an executable command exists on the host's `PATH`.
 * @param {String} command
 * @param {Object} [env=process.env]
 * @param {String} [platform=process.platform]
 * @returns {Boolean}
 * @private
 */
function commandExistsOnPath(command, env = process.env, platform = process.platform) {
    const pathEnv = env.PATH || env.Path || '';

    if (!pathEnv) {
        return false
    }

    const
        dirs = pathEnv.split(path.delimiter).filter(Boolean),
        exts = platform === 'win32'
            ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
            : [''];

    for (const dir of dirs) {
        for (const ext of exts) {
            const candidate = path.join(dir, ext ? `${command}${ext}` : command);

            try {
                fs.accessSync(candidate, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
                return true
            } catch {
                // Keep searching remaining PATH entries.
            }
        }
    }

    return false
}

/**
 * @summary Computes a deterministic content digest over merged registry entries so `change` events
 * fire strictly when the effective agent catalog changes.
 * @param {Object[]} mergedAgents
 * @returns {String}
 * @private
 */
function computeCatalogDigest(mergedAgents) {
    return crypto.createHash('sha256').update(JSON.stringify(mergedAgents)).digest('hex')
}

/**
 * @summary Observable Fleet registry for agents speaking the Agent Client Protocol (ACP).
 *
 * Reads the public ACP registry (`AiConfig.fleet.acp.registryUrl`) with conditional `ETag`
 * (`If-None-Match`) caching, bounded fetch timeout (`AiConfig.fleet.acp.registryTimeoutMs`), and a
 * minimum refresh interval (`AiConfig.fleet.acp.registryMaxAgeMs`, once a day by default).
 *
 * Every agent entry passes through `registrySchema.mjs` so broken entries or non-`https:` binary
 * archives are left out with a recorded reason while valid siblings survive, and foreign strings
 * (names, descriptions, icons) are sanitized and bounded. On network failures, timeouts, truncated
 * payloads, or unknown schema versions, the last good on-disk list — or the bundled snapshot on
 * first offline start — answers along with its `fetchedAt` timestamp. Private entries placed in
 * `acp-registry-private.json` beside the cache override public entries with the same `id` and mark
 * `source: 'private'` / `overridesPublic: true`.
 *
 * Events:
 * - `change`: `{count, fetchedAt, source, version}` — fired whenever the effective merged agent
 *   list changes (via refresh or updated private overrides).
 *
 * @class Neo.ai.services.fleet.acp.RegistryService
 * @extends Neo.core.Base
 * @singleton
 */
class RegistryService extends Base {
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.RegistryService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.RegistryService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * Optional command-availability probe `(cmd) => Boolean` for isolated tests. Production
         * leaves this `null` and probes `PATH` directly.
         * @member {Function|null} commandChecker=null
         */
        commandChecker: null,
        /**
         * Optional Fleet data-root override for isolated tests. Production leaves this `null` and
         * reads `AiConfig.fleet.dataDir` at the use site.
         * @member {String|null} dataDir=null
         */
        dataDir: null,
        /**
         * Optional `fetch` implementation override for offline unit tests. Production leaves this
         * `null` and uses the runtime `fetch`.
         * @member {Function|null} fetchImpl=null
         */
        fetchImpl: null,
        /**
         * Optional clock override `() => Number` (epoch ms) for deterministic tests. Production
         * leaves this `null` and calls `Date.now()`.
         * @member {Function|null} now=null
         */
        now: null
    }

    /**
     * Validated public agent entries currently loaded.
     * @member {Object[]} publicAgents=[]
     * @protected
     */
    publicAgents = []
    /**
     * Validated private agent override entries loaded from `acp-registry-private.json`.
     * @member {Object[]} privateAgents=[]
     * @protected
     */
    privateAgents = []
    /**
     * Entries rejected from the public document during validation (`{id, reason, source}`).
     * @member {Object[]} publicRejected=[]
     * @protected
     */
    publicRejected = []
    /**
     * Entries rejected from the private override file during validation (`{id, reason, source}`).
     * @member {Object[]} privateRejected=[]
     * @protected
     */
    privateRejected = []
    /**
     * ISO-8601 timestamp when the currently kept public list was fetched (or bundled).
     * @member {String} fetchedAt=BUNDLED_SNAPSHOT_DATE
     * @protected
     */
    fetchedAt = BUNDLED_SNAPSHOT_DATE
    /**
     * Epoch ms of the most recent successful network check (`200` or `304`), or `null` before one.
     * @member {Number|null} lastCheckedAt=null
     * @protected
     */
    lastCheckedAt = null
    /**
     * Epoch ms of the most recent network refresh attempt (success or failure) for failure backoff.
     * @member {Number|null} lastAttemptAt=null
     * @protected
     */
    lastAttemptAt = null
    /**
     * Public registry URL from which the currently held cached/live list was fetched, or `null` for bundled.
     * @member {String|null} registryUrl=null
     * @protected
     */
    registryUrl = null
    /**
     * Last HTTP `ETag` returned by the public registry endpoint, if any.
     * @member {String|null} etag=null
     * @protected
     */
    etag = null
    /**
     * Origin of the currently held public list (`'bundled' | 'cache' | 'live'`).
     * @member {String} source='bundled'
     * @protected
     */
    source = 'bundled'
    /**
     * Schema version of the currently held public list.
     * @member {String} version='1.0.0'
     * @protected
     */
    version = '1.0.0'
    /**
     * Reason for the most recent refresh failure (when falling back to the kept list), or `null`.
     * @member {String|null} lastError=null
     * @protected
     */
    lastError = null
    /**
     * Whether the initial load from disk/bundled snapshot has run.
     * @member {Boolean} loaded=false
     * @protected
     */
    loaded = false
    /**
     * Last observed stat signature (`mtimeMs:size`) of the private overrides file.
     * @member {String|null} privateFileStamp=null
     * @protected
     */
    privateFileStamp = null
    /**
     * Content digest of the last effective merged catalog (used to emit `change` strictly on diff).
     * @member {String|null} catalogDigest=null
     * @protected
     */
    catalogDigest = null
    /**
     * Coalesced promise for an in-flight `refresh()` request, or `null`.
     * @member {Promise<Object>|null} inFlightRefresh=null
     * @protected
     */
    inFlightRefresh = null

    /**
     * @summary Returns the current wall-clock timestamp in epoch milliseconds.
     * @returns {Number}
     * @protected
     */
    currentTimeMs() {
        return typeof this.now === 'function' ? this.now() : Date.now()
    }

    /**
     * @summary Resolves the active Fleet data root, reading `AiConfig.fleet.dataDir` at the use
     * site in production.
     * @returns {String}
     * @protected
     */
    resolveDataDir() {
        return this.dataDir ?? AiConfig.fleet.dataDir
    }

    /**
     * @summary Returns the on-disk cache file path (`acp-registry-cache.json`).
     * @returns {String}
     */
    getCacheFilePath() {
        return path.join(this.resolveDataDir(), CACHE_FILE)
    }

    /**
     * @summary Returns the on-disk private overrides file path (`acp-registry-private.json`).
     * @returns {String}
     */
    getPrivateFilePath() {
        return path.join(this.resolveDataDir(), PRIVATE_FILE)
    }

    /**
     * @summary Loads the bundled initial snapshot shipped with the Brain package.
     * @returns {{agents: Object[], fetchedAt: String, rejected: Object[], version: String}}
     * @protected
     */
    loadBundledSnapshot() {
        const raw    = JSON.parse(fs.readFileSync(SNAPSHOT_URL, 'utf8'));
        const parsed = parseRegistryDocument(raw);

        if (!parsed.ok) {
            throw new Error(`RegistryService: bundled ACP registry snapshot is invalid: ${parsed.reason}`)
        }

        return {
            agents   : parsed.agents,
            fetchedAt: BUNDLED_SNAPSHOT_DATE,
            rejected : parsed.rejected.map(item => ({...item, source: 'bundled'})),
            version  : parsed.version
        }
    }

    /**
     * @summary Attempts to load the last persisted good public list from `acp-registry-cache.json`.
     * Returns `null` when absent or corrupt so the caller falls back to the bundled snapshot.
     * @returns {Object|null}
     * @protected
     */
    readDiskCache() {
        const cachePath = this.getCacheFilePath();

        if (!fs.existsSync(cachePath)) {
            return null
        }

        try {
            const payload = JSON.parse(fs.readFileSync(cachePath, 'utf8'));

            if (!payload || typeof payload !== 'object' || payload.schemaVersion !== CACHE_SCHEMA) {
                return null
            }

            const parsed = parseRegistryDocument({
                agents : payload.agents,
                version: payload.version
            });

            if (!parsed.ok || parsed.agents.length === 0) {
                return null
            }

            const fetchedAt = typeof payload.fetchedAt === 'string' && !Number.isNaN(Date.parse(payload.fetchedAt))
                ? payload.fetchedAt
                : BUNDLED_SNAPSHOT_DATE;

            const lastCheckedAt = Number.isFinite(payload.lastCheckedAt)
                ? payload.lastCheckedAt
                : Date.parse(fetchedAt);

            return {
                agents       : parsed.agents,
                etag         : typeof payload.etag === 'string' && payload.etag ? payload.etag : null,
                fetchedAt,
                lastCheckedAt: Number.isFinite(lastCheckedAt) ? lastCheckedAt : null,
                registryUrl  : typeof payload.registryUrl === 'string' && payload.registryUrl ? payload.registryUrl : null,
                rejected     : parsed.rejected.map(item => ({...item, source: 'cache'})),
                version      : parsed.version
            }
        } catch {
            return null
        }
    }

    /**
     * @summary Atomically persists the validated public registry state to `acp-registry-cache.json`.
     * @protected
     */
    writeDiskCache() {
        const cachePath = this.getCacheFilePath();
        const payload   = {
            agents       : this.publicAgents,
            etag         : this.etag,
            fetchedAt    : this.fetchedAt,
            lastCheckedAt: this.lastCheckedAt,
            registryUrl  : this.registryUrl,
            schemaVersion: CACHE_SCHEMA,
            version      : this.version
        };

        writeFileAtomicSync(cachePath, `${JSON.stringify(payload, null, 2)}\n`, {mode: FILE_MODE})
    }

    /**
     * @summary Reads and validates `acp-registry-private.json` beside the cache when its file
     * signature changed. While the file cannot be parsed, the last good private entries stay in
     * memory so a syntax typo never silently reverts an overridden id back to the public entry.
     * Emits `change` when loaded private overrides modify the effective catalog.
     * @param {Boolean} [emitChange=true]
     * @protected
     */
    syncPrivateFile(emitChange = true) {
        const privatePath = this.getPrivateFilePath();
        let   nextStamp   = 'absent';

        try {
            const stat = fs.statSync(privatePath);

            nextStamp = `${stat.mtimeMs}:${stat.size}`
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                this.privateRejected  = [{id: null, reason: `failed to stat private registry: ${error.message}`, source: 'private'}];
                this.privateFileStamp = null;
                return
            }
        }

        if (nextStamp === this.privateFileStamp) {
            return
        }

        this.privateFileStamp = nextStamp;

        if (nextStamp === 'absent') {
            this.privateAgents   = [];
            this.privateRejected = []
        } else {
            try {
                const raw    = JSON.parse(fs.readFileSync(privatePath, 'utf8'));
                const parsed = parseRegistryDocument(raw, {allowArray: true});

                if (parsed.ok) {
                    this.privateAgents   = parsed.agents;
                    this.privateRejected = parsed.rejected.map(item => ({...item, source: 'private'}))
                } else {
                    // Keep the last good private entries while the file shape is invalid.
                    this.privateRejected = [{id: null, reason: parsed.reason, source: 'private'}]
                }
            } catch (error) {
                // Keep the last good private entries while the file cannot be parsed.
                this.privateRejected = [{id: null, reason: `invalid private registry JSON: ${error.message}`, source: 'private'}]
            }
        }

        this.reconcileCatalogDigest(emitChange)
    }

    /**
     * @summary Ensures the public list (disk cache or bundled fallback) and private overrides are
     * loaded into memory before serving reads or refreshes.
     * @protected
     */
    ensureLoaded() {
        if (!this.loaded) {
            const cached = this.readDiskCache();

            if (cached) {
                this.publicAgents   = cached.agents;
                this.publicRejected = cached.rejected;
                this.etag           = cached.etag;
                this.fetchedAt      = cached.fetchedAt;
                this.lastCheckedAt  = cached.lastCheckedAt;
                this.registryUrl    = cached.registryUrl;
                this.version        = cached.version;
                this.source         = 'cache'
            } else {
                const bundled = this.loadBundledSnapshot();

                this.publicAgents   = bundled.agents;
                this.publicRejected = bundled.rejected;
                this.etag           = null;
                this.fetchedAt      = bundled.fetchedAt;
                this.lastCheckedAt  = null;
                this.registryUrl    = null;
                this.version        = bundled.version;
                this.source         = 'bundled'
            }

            this.loaded = true;
            this.syncPrivateFile(false);
            this.catalogDigest = computeCatalogDigest(mergeRegistryEntries(this.publicAgents, this.privateAgents, this.privateRejected));
            return
        }

        this.syncPrivateFile(true)
    }

    /**
     * @summary Recomputes the effective merged catalog digest and fires `change` when it differs
     * from the previously observed digest.
     * @param {Boolean} emitChange
     * @returns {Boolean} `true` when the effective catalog changed.
     * @protected
     */
    reconcileCatalogDigest(emitChange) {
        const merged     = mergeRegistryEntries(this.publicAgents, this.privateAgents, this.privateRejected);
        const nextDigest = computeCatalogDigest(merged);
        const changed    = this.catalogDigest !== null && nextDigest !== this.catalogDigest;

        this.catalogDigest = nextDigest;

        if (changed && emitChange) {
            this.fire('change', {
                count    : merged.length,
                fetchedAt: this.fetchedAt,
                source   : this.source,
                version  : this.version
            })
        }

        return changed
    }

    /**
     * @summary Reports whether the currently kept list came from a different `AiConfig.fleet.acp.registryUrl`.
     * @returns {Boolean}
     * @protected
     */
    hasRegistryUrlChanged() {
        return this.registryUrl !== null && this.registryUrl !== AiConfig.fleet.acp.registryUrl
    }

    /**
     * @summary Returns whether the kept public registry is stale (from another `registryUrl`,
     * last refresh failed, or older than `AiConfig.fleet.acp.registryMaxAgeMs`).
     * @returns {Boolean}
     * @protected
     */
    isStale() {
        if (this.hasRegistryUrlChanged()) {
            return true
        }

        if (this.lastError) {
            return true
        }

        const maxAgeMs = AiConfig.fleet.acp.registryMaxAgeMs;
        const anchorMs = this.lastCheckedAt ?? Date.parse(this.fetchedAt);

        if (!Number.isFinite(anchorMs)) {
            return true
        }

        return this.currentTimeMs() - anchorMs >= maxAgeMs
    }

    /**
     * @summary Triggers an unawaited background `refresh()` on read when the kept list is stale or
     * came from another `registryUrl`, bounded by the daily interval and failure backoff pause.
     * @protected
     */
    maybeTriggerRefresh() {
        if (this.isDestroyed || this.inFlightRefresh) {
            return
        }

        const
            nowMs        = this.currentTimeMs(),
            maxAgeMs     = AiConfig.fleet.acp.registryMaxAgeMs,
            retryPauseMs = Math.min(FAILURE_RETRY_PAUSE_MS, maxAgeMs),
            urlChanged   = this.hasRegistryUrlChanged();

        if (this.lastError && this.lastAttemptAt !== null && nowMs - this.lastAttemptAt < retryPauseMs) {
            return
        }

        if (!urlChanged && this.lastCheckedAt !== null && nowMs - this.lastCheckedAt < maxAgeMs) {
            return
        }

        this.refresh().catch(() => {})
    }

    /**
     * @summary Fetches the public ACP agent registry with conditional `ETag` (`If-None-Match`) and
     * a bounded timeout, at most once per `AiConfig.fleet.acp.registryMaxAgeMs` (with a retry pause
     * after failed attempts) unless `force` is true or `AiConfig.fleet.acp.registryUrl` changed.
     * Any network, timeout, truncated-file, unknown-schema, or zero-usable-agent response leaves
     * the kept list untouched in memory and on disk and records `lastError`.
     * @param {Object} [options]
     * @param {Boolean} [options.force=false] Bypass the daily freshness interval and failure pause.
     * @returns {Promise<{changed: Boolean, error: String|null, fetchedAt: String, source: String, stale: Boolean, status: String}>}
     */
    async refresh({force = false} = {}) {
        this.ensureLoaded();

        if (this.inFlightRefresh) {
            return this.inFlightRefresh
        }

        const
            nowMs        = this.currentTimeMs(),
            maxAgeMs     = AiConfig.fleet.acp.registryMaxAgeMs,
            retryPauseMs = Math.min(FAILURE_RETRY_PAUSE_MS, maxAgeMs),
            urlChanged   = this.hasRegistryUrlChanged();

        if (!force && this.lastError && this.lastAttemptAt !== null && nowMs - this.lastAttemptAt < retryPauseMs) {
            return {
                changed  : false,
                error    : this.lastError,
                fetchedAt: this.fetchedAt,
                source   : this.source,
                stale    : true,
                status   : 'backoff'
            }
        }

        if (!force && !urlChanged && this.lastCheckedAt !== null && nowMs - this.lastCheckedAt < maxAgeMs) {
            return {
                changed  : false,
                error    : this.lastError,
                fetchedAt: this.fetchedAt,
                source   : this.source,
                stale    : this.isStale(),
                status   : 'fresh'
            }
        }

        const run = this.performRefresh(nowMs, {urlChanged});

        this.inFlightRefresh = run;

        try {
            return await run
        } finally {
            if (this.inFlightRefresh === run) {
                this.inFlightRefresh = null
            }
        }
    }

    /**
     * @summary Executes one bounded HTTP fetch against `AiConfig.fleet.acp.registryUrl`, validates
     * the payload, refuses answers containing zero usable agents, persists valid updates atomically,
     * and emits `change` if the merged catalog moved.
     * @param {Number} startedAtMs
     * @param {Object} [options]
     * @param {Boolean} [options.urlChanged=false]
     * @returns {Promise<{changed: Boolean, error: String|null, fetchedAt: String, source: String, stale: Boolean, status: String}>}
     * @protected
     */
    async performRefresh(startedAtMs, {urlChanged = false} = {}) {
        const
            url       = AiConfig.fleet.acp.registryUrl,
            timeoutMs = AiConfig.fleet.acp.registryTimeoutMs,
            fetcher   = this.fetchImpl ?? globalThis.fetch,
            headers   = {Accept: 'application/json'};

        this.lastAttemptAt = startedAtMs;

        if (this.etag && !urlChanged) {
            headers['If-None-Match'] = this.etag
        }

        const fallback = reason => {
            if (!this.isDestroyed) {
                this.lastError = reason
            }

            return {
                changed  : false,
                error    : reason,
                fetchedAt: this.fetchedAt,
                source   : this.source,
                stale    : true,
                status   : 'fallback'
            }
        };

        if (typeof fetcher !== 'function') {
            return fallback('fetch is unavailable in this runtime')
        }

        let response;

        try {
            response = await fetcher(url, {
                headers,
                signal: AbortSignal.timeout(timeoutMs)
            })
        } catch (error) {
            return fallback(error?.message || 'network request failed')
        }

        if (this.isDestroyed) {
            return fallback('service destroyed')
        }

        if (response.status === 304) {
            const responseEtag = response.headers?.get?.('etag');

            if (responseEtag) this.etag = responseEtag;

            this.lastCheckedAt = startedAtMs;
            this.registryUrl   = url;
            this.lastError     = null;

            if (this.source === 'bundled') {
                this.source = 'cache'
            }

            try {
                this.writeDiskCache()
            } catch {
                // Keep in-memory state if disk write fails.
            }

            return {
                changed  : false,
                error    : null,
                fetchedAt: this.fetchedAt,
                source   : this.source,
                stale    : false,
                status   : 'not-modified'
            }
        }

        if (!response.ok) {
            return fallback(`registry HTTP ${response.status}`)
        }

        let text, raw;

        try {
            text = await response.text();
            raw  = JSON.parse(text)
        } catch (error) {
            return fallback(`invalid registry JSON: ${error?.message || 'parse error'}`)
        }

        if (this.isDestroyed) {
            return fallback('service destroyed')
        }

        const parsed = parseRegistryDocument(raw);

        if (!parsed.ok) {
            return fallback(parsed.reason)
        }

        if (parsed.agents.length === 0) {
            return fallback('registry response contained no usable agents')
        }

        const responseEtag = response.headers?.get?.('etag') || null;
        const isoNow       = new Date(startedAtMs).toISOString();

        this.publicAgents   = parsed.agents;
        this.publicRejected = parsed.rejected.map(item => ({...item, source: 'public'}));
        this.version        = parsed.version;
        this.etag           = responseEtag;
        this.fetchedAt      = isoNow;
        this.lastCheckedAt  = startedAtMs;
        this.registryUrl    = url;
        this.source         = 'live';
        this.lastError      = null;

        try {
            this.writeDiskCache()
        } catch {
            // Keep validated in-memory list even if cache disk write fails.
        }

        const changed = this.reconcileCatalogDigest(true);

        return {
            changed,
            error    : null,
            fetchedAt: this.fetchedAt,
            source   : this.source,
            stale    : false,
            status   : 'updated'
        }
    }

    /**
     * @summary Builds a per-read cached host-command availability lookup backed by `probeHostCommand()`.
     * @param {String} platform
     * @returns {Function}
     * @protected
     */
    createCommandProbe(platform) {
        const cache = Object.create(null);

        return cmd => {
            if (!Object.prototype.hasOwnProperty.call(cache, cmd)) {
                cache[cmd] = this.probeHostCommand(cmd, platform)
            }

            return cache[cmd]
        }
    }

    /**
     * @summary Probes whether `command` is available on the host (or via injected `commandChecker`).
     * @param {String} command
     * @param {String} platform
     * @returns {Boolean}
     * @protected
     */
    probeHostCommand(command, platform) {
        if (typeof this.commandChecker === 'function') {
            return Boolean(this.commandChecker(command, platform))
        }

        return commandExistsOnPath(command, process.env, platform)
    }

    /**
     * @summary Projects one merged registry entry into a caller-owned record annotated with
     * runnability (`runnable`, `method`, `target`, `reason`) and provenance (`source`,
     * `overridesPublic`, `registryFetchedAt`).
     * @param {Object} entry
     * @param {Object} options
     * @param {String} options.arch
     * @param {Function} options.commandProbe
     * @param {String} options.platform
     * @returns {Object}
     * @protected
     */
    projectAgentRecord(entry, {arch, commandProbe, platform}) {
        const runnability = evaluateAgentRunnability(entry, {arch, availableCommands: commandProbe, platform});

        return structuredClone({
            ...entry,
            method           : runnability.method,
            reason           : runnability.reason,
            registryFetchedAt: this.fetchedAt,
            runnable         : runnability.runnable,
            target           : runnability.target
        })
    }

    /**
     * @summary Returns caller-owned agent records sorted by name, each annotated with `runnable`,
     * `method`, `target`, `reason`, `source`, and `overridesPublic`, alongside the kept list's
     * provenance (`fetchedAt`, `source`, `stale`, `version`, `rejected`, `lastError`). Starts an
     * unawaited background `refresh()` when the kept list is stale or came from another `registryUrl`.
     * @param {Object} [options]
     * @param {String} [options.platform=process.platform]
     * @param {String} [options.arch=process.arch]
     * @returns {{agents: Object[], fetchedAt: String, lastError: String|null, rejected: Object[], source: String, stale: Boolean, version: String}}
     */
    listAgents({
        arch     = process.arch,
        platform = process.platform
    } = {}) {
        this.ensureLoaded();

        const
            probe  = this.createCommandProbe(platform),
            merged = mergeRegistryEntries(this.publicAgents, this.privateAgents, this.privateRejected),
            agents = merged.map(entry => this.projectAgentRecord(entry, {arch, commandProbe: probe, platform})),
            result = {
                agents,
                fetchedAt: this.fetchedAt,
                lastError: this.lastError,
                rejected : structuredClone([...this.publicRejected, ...this.privateRejected]),
                source   : this.source,
                stale    : this.isStale(),
                version  : this.version
            };

        this.maybeTriggerRefresh();
        return result
    }

    /**
     * @summary Returns one caller-owned agent record by `id` (with runnability and provenance),
     * or `null` when absent. Starts an unawaited background `refresh()` when `refresh` is `true`
     * (default) and the kept list is stale or came from another `registryUrl`.
     * @param {String}  id
     * @param {Object}  [options]
     * @param {String}  [options.arch=process.arch]
     * @param {String}  [options.platform=process.platform]
     * @param {Boolean} [options.refresh=true] Trigger a background refresh when the kept list is stale.
     * @returns {Object|null}
     */
    getAgent(id, {
        arch     = process.arch,
        platform = process.platform,
        refresh  = true
    } = {}) {
        if (typeof id !== 'string' || !id.trim()) {
            return null
        }

        this.ensureLoaded();

        const
            merged = mergeRegistryEntries(this.publicAgents, this.privateAgents, this.privateRejected),
            entry  = merged.find(item => item.id === id),
            record = entry
                ? this.projectAgentRecord(entry, {arch, commandProbe: this.createCommandProbe(platform), platform})
                : null;

        if (refresh) {
            this.maybeTriggerRefresh()
        }

        return record
    }
}

export default Neo.setupClass(RegistryService);
