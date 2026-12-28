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
    CACHE_FILE     = 'acp-registry-cache.json',
    PRIVATE_FILE   = 'acp-registry-private.json',
    SNAPSHOT_URL   = new URL('./registrySnapshot.json', import.meta.url),
    CACHE_SCHEMA   = 1,
    FILE_MODE      = 0o600;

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
     * @summary Resets in-memory state so the next read reloads cleanly from disk/bundled snapshot.
     * Intended for isolated tests.
     * @protected
     */
    reset() {
        this.set({
            catalogDigest   : null,
            etag            : null,
            fetchedAt       : BUNDLED_SNAPSHOT_DATE,
            inFlightRefresh : null,
            lastCheckedAt   : null,
            lastError       : null,
            loaded          : false,
            privateAgents   : [],
            privateFileStamp: null,
            privateRejected : [],
            publicAgents    : [],
            publicRejected  : [],
            source          : 'bundled',
            version         : '1.0.0'
        })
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

            if (!parsed.ok) {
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
            schemaVersion: CACHE_SCHEMA,
            version      : this.version
        };

        writeFileAtomicSync(cachePath, `${JSON.stringify(payload, null, 2)}\n`, {mode: FILE_MODE})
    }

    /**
     * @summary Reads and validates `acp-registry-private.json` beside the cache when its file
     * signature changed. Emits `change` when loaded private overrides modify the effective catalog.
     * @param {Boolean} [emitChange=true]
     * @protected
     */
    syncPrivateFile(emitChange = true) {
        const privatePath = this.getPrivateFilePath();
        let nextStamp = 'absent';

        try {
            const stat = fs.statSync(privatePath);

            nextStamp = `${stat.mtimeMs}:${stat.size}`
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                this.privateAgents   = [];
                this.privateRejected = [{id: null, reason: `failed to stat private registry: ${error.message}`, source: 'private'}];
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
                    this.privateAgents   = [];
                    this.privateRejected = [{id: null, reason: parsed.reason, source: 'private'}]
                }
            } catch (error) {
                this.privateAgents   = [];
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
                this.version        = cached.version;
                this.source         = 'cache'
            } else {
                const bundled = this.loadBundledSnapshot();

                this.publicAgents   = bundled.agents;
                this.publicRejected = bundled.rejected;
                this.etag           = null;
                this.fetchedAt      = bundled.fetchedAt;
                this.lastCheckedAt  = null;
                this.version        = bundled.version;
                this.source         = 'bundled'
            }

            this.loaded = true;
            this.syncPrivateFile(false);
            this.catalogDigest = computeCatalogDigest(mergeRegistryEntries(this.publicAgents, this.privateAgents));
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
        const merged     = mergeRegistryEntries(this.publicAgents, this.privateAgents);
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
     * @summary Returns whether the kept public registry is stale (either its last refresh failed or
     * its last check/fetch is older than `AiConfig.fleet.acp.registryMaxAgeMs`).
     * @returns {Boolean}
     * @protected
     */
    isStale() {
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
     * @summary Fetches the public ACP agent registry with conditional `ETag` (`If-None-Match`) and
     * a bounded timeout, at most once per `AiConfig.fleet.acp.registryMaxAgeMs` unless `force` is
     * true. Any network, timeout, truncated-file, or schema error leaves the kept list untouched
     * and records `lastError`.
     * @param {Object} [options]
     * @param {Boolean} [options.force=false] Bypass the daily freshness interval.
     * @returns {Promise<{changed: Boolean, error: String|null, fetchedAt: String, source: String, stale: Boolean, status: String}>}
     */
    async refresh({force = false} = {}) {
        this.ensureLoaded();

        if (this.inFlightRefresh) {
            return this.inFlightRefresh
        }

        const nowMs    = this.currentTimeMs();
        const maxAgeMs = AiConfig.fleet.acp.registryMaxAgeMs;

        if (!force && this.lastCheckedAt !== null && nowMs - this.lastCheckedAt < maxAgeMs) {
            return {
                changed  : false,
                error    : this.lastError,
                fetchedAt: this.fetchedAt,
                source   : this.source,
                stale    : this.isStale(),
                status   : 'fresh'
            }
        }

        const run = this.performRefresh(nowMs);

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
     * the payload, persists valid updates atomically, and emits `change` if the merged catalog moved.
     * @param {Number} startedAtMs
     * @returns {Promise<{changed: Boolean, error: String|null, fetchedAt: String, source: String, stale: Boolean, status: String}>}
     * @protected
     */
    async performRefresh(startedAtMs) {
        const
            url       = AiConfig.fleet.acp.registryUrl,
            timeoutMs = AiConfig.fleet.acp.registryTimeoutMs,
            fetcher   = this.fetchImpl ?? globalThis.fetch,
            headers   = {Accept: 'application/json'};

        if (this.etag) {
            headers['If-None-Match'] = this.etag
        }

        const fallback = reason => {
            this.lastError = reason;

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

        if (response.status === 304) {
            const responseEtag = response.headers?.get?.('etag');

            if (responseEtag) this.etag = responseEtag;

            this.lastCheckedAt = startedAtMs;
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

        const parsed = parseRegistryDocument(raw);

        if (!parsed.ok) {
            return fallback(parsed.reason)
        }

        const responseEtag = response.headers?.get?.('etag') || null;
        const isoNow       = new Date(startedAtMs).toISOString();

        this.publicAgents   = parsed.agents;
        this.publicRejected = parsed.rejected.map(item => ({...item, source: 'public'}));
        this.version        = parsed.version;
        this.etag           = responseEtag;
        this.fetchedAt      = isoNow;
        this.lastCheckedAt  = startedAtMs;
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
     * @summary Builds the command-availability lookup function for runnability evaluation.
     * @param {Object|Function|undefined} availableCommands
     * @param {String} platform
     * @returns {Function}
     * @protected
     */
    buildCommandProbe(availableCommands, platform) {
        if (typeof availableCommands === 'function') {
            return availableCommands
        }

        if (availableCommands && typeof availableCommands === 'object') {
            return cmd => Object.prototype.hasOwnProperty.call(availableCommands, cmd)
                ? Boolean(availableCommands[cmd])
                : this.probeHostCommand(cmd, platform)
        }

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
     * @param {Function} options.availableCommands
     * @param {String} options.platform
     * @returns {Object}
     * @protected
     */
    projectAgentRecord(entry, {arch, availableCommands, platform}) {
        const runnability = evaluateAgentRunnability(entry, {arch, availableCommands, platform});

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
     * provenance (`fetchedAt`, `source`, `stale`, `version`, `rejected`, `lastError`).
     * @param {Object} [options]
     * @param {String} [options.platform=process.platform]
     * @param {String} [options.arch=process.arch]
     * @param {Object|Function} [options.availableCommands] Optional override for `npx`/`uvx` availability.
     * @returns {{agents: Object[], fetchedAt: String, lastError: String|null, rejected: Object[], source: String, stale: Boolean, version: String}}
     */
    listAgents({
        arch              = process.arch,
        availableCommands,
        platform          = process.platform
    } = {}) {
        this.ensureLoaded();

        const
            probe  = this.buildCommandProbe(availableCommands, platform),
            merged = mergeRegistryEntries(this.publicAgents, this.privateAgents),
            agents = merged.map(entry => this.projectAgentRecord(entry, {arch, availableCommands: probe, platform}));

        return {
            agents,
            fetchedAt: this.fetchedAt,
            lastError: this.lastError,
            rejected : structuredClone([...this.publicRejected, ...this.privateRejected]),
            source   : this.source,
            stale    : this.isStale(),
            version  : this.version
        }
    }

    /**
     * @summary Returns one caller-owned agent record by `id` (with runnability and provenance),
     * or `null` when absent.
     * @param {String} id
     * @param {Object} [options]
     * @param {String} [options.platform=process.platform]
     * @param {String} [options.arch=process.arch]
     * @param {Object|Function} [options.availableCommands]
     * @returns {Object|null}
     */
    getAgent(id, {
        arch              = process.arch,
        availableCommands,
        platform          = process.platform
    } = {}) {
        if (typeof id !== 'string' || !id.trim()) {
            return null
        }

        this.ensureLoaded();

        const
            merged = mergeRegistryEntries(this.publicAgents, this.privateAgents),
            entry  = merged.find(item => item.id === id);

        if (!entry) {
            return null
        }

        const probe = this.buildCommandProbe(availableCommands, platform);

        return this.projectAgentRecord(entry, {arch, availableCommands: probe, platform})
    }
}

export default Neo.setupClass(RegistryService);
