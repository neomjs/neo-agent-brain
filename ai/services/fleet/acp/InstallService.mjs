import {spawn}           from 'node:child_process';
import crypto            from 'node:crypto';
import fs                from 'node:fs';
import fsPromises        from 'node:fs/promises';
import path              from 'node:path';
import process           from 'node:process';
import AiConfig          from '../../../config.mjs';
import Base              from 'neo.mjs/src/core/Base.mjs';
import {writeFileAtomic} from '../../shared/atomicFileWrite.mjs';
import RegistryService   from './RegistryService.mjs';
import {
    createInstallError,
    detectArchiveFormat,
    extractArchiveSafe,
    isPathInside,
    normalizeNpxPackageSpec,
    normalizeUvxPackageSpec,
    relocateVenvScripts,
    resolveNpxBinCommand,
    resolveUvxBinCommand,
    scanNodeModulesLifecycleScripts,
    validateInstallSegment,
    verifyExtractedCommand
}                        from './installArchive.mjs';
import {resolvePlatformTargets} from './registrySchema.mjs';

const
    RECEIPT_FILE   = 'install.json',
    RECEIPT_SCHEMA = 1,
    SHA256_RE      = /^[0-9a-f]{64}$/i;

/**
 * @summary Compares two 64-character SHA-256 hex digests in constant time.
 * @param {String} actualHex
 * @param {String} expectedHex
 * @returns {Boolean}
 * @private
 */
function sha256Equal(actualHex, expectedHex) {
    if (!SHA256_RE.test(actualHex) || !SHA256_RE.test(expectedHex)) return false;

    const
        actualBuf   = Buffer.from(actualHex.toLowerCase(), 'hex'),
        expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'hex');

    return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)
}

/**
 * @summary Runs a child process (`npm`, `uv`) with explicit `AbortSignal` cancellation and bounded
 * output capture, terminating the child immediately when aborted.
 * @param {String}      command
 * @param {String[]}    args
 * @param {Object}      [options={}]
 * @param {String}      [options.cwd]
 * @param {Object}      [options.env]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{code: Number, stderr: String, stdout: String}>}
 * @private
 */
function runChildCommand(command, args, {cwd, env, signal} = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason ?? createInstallError('installation aborted', {code: 'aborted', step: 'install-package'}));
            return
        }

        const
            child  = spawn(command, args, {
                cwd,
                env        : env ?? process.env,
                stdio      : ['ignore', 'pipe', 'pipe'],
                windowsHide: true
            });

        let stdout  = '',
            stderr  = '',
            settled = false;

        const finish = (err, result) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            err ? reject(err) : resolve(result)
        };

        const onAbort = () => {
            try {
                child.kill('SIGKILL')
            } catch {
                // Already exited
            }
            finish(signal.reason ?? createInstallError('installation aborted', {code: 'aborted', step: 'install-package'}))
        };

        signal?.addEventListener('abort', onAbort, {once: true});
        child.stdout.on('data', chunk => {stdout += chunk.toString('utf8')});
        child.stderr.on('data', chunk => {stderr += chunk.toString('utf8')});
        child.once('error', error => finish(error));
        child.once('close', code => {
            if (code === 0) {
                finish(null, {code, stderr, stdout})
            } else {
                finish(createInstallError(
                    `${command} ${args.join(' ')} exited with code ${code}: ${stderr.trim() || stdout.trim()}`.trim(),
                    {code: 'command-failed', exitCode: code, stderr, stdout, step: 'install-package'}
                ))
            }
        })
    })
}

/**
 * @summary Builds a combined `AbortSignal` uniting the caller's signal and `AiConfig.fleet.acp.downloadTimeoutMs`.
 * @param {AbortSignal|null|undefined} callerSignal
 * @param {Number}                     timeoutMs
 * @returns {AbortSignal}
 * @private
 */
function buildDeadlineSignal(callerSignal, timeoutMs) {
    const signals = [];

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        signals.push(AbortSignal.timeout(timeoutMs))
    }

    if (callerSignal) {
        signals.push(callerSignal)
    }

    if (signals.length === 0) return AbortSignal.timeout(300000);
    if (signals.length === 1) return signals[0];

    return AbortSignal.any(signals)
}

/**
 * @summary Singleton service that downloads, verifies, unpacks, and pins ACP registry agents into
 * isolated per-agent, per-version folders (`<installRoot>/<id>/<version>/`).
 *
 * Security and lifecycle invariants:
 * - **Isolated version folders:** Nothing is installed globally. Two versions of one agent run side
 *   by side under `<installRoot>/<id>/<version>/`, and seats stay pinned to their version until
 *   explicitly upgraded; old versions are refused removal while in use and removed once unused.
 * - **Explicit pre-download inspection:** {@link #inspect} reports source, size, licence, and
 *   checksum presence before downloading any bytes.
 * - **Checksum & consent:** Binary downloads with `sha256` must match in constant time; entries
 *   without `sha256` refuse installation until `allowUnverifiedChecksum: true` is passed, and record
 *   the verified hash of that first download in `install.json`.
 * - **Safe unpacking:** Archives are audited before extraction for path traversal (`../`), absolute
 *   paths, escaping symlinks/hardlinks, and broken streams, and the resolved `cmd` must lie strictly
 *   inside the version folder.
 * - **No unagreed package scripts:** `npx` packages install exact pinned versions with
 *   `--ignore-scripts` first and refuse execution of `preinstall`/`install`/`postinstall` scripts
 *   until `allowScripts: true` is passed. `uvx` packages install exact pinned versions inside a
 *   dedicated `.venv`.
 * - **Atomic staging & clean abort:** Every install runs in a unique staging sibling and is promoted
 *   atomically only after all checks pass; failed or aborted installs leave nothing behind.
 * - **Offline start:** {@link #resolveInstalled} reads local `install.json` and verifies command
 *   containment without touching the network.
 *
 * Events:
 * - `progress`: `{bytesReceived, id, message, method, percent, phase, totalBytes, version}`
 * - `installed`: `{id, installDir, method, sha256, version}`
 * - `uninstalled`: `{id, version}`
 *
 * @class Neo.ai.services.fleet.acp.InstallService
 * @extends Neo.core.Base
 * @singleton
 */
class InstallService extends Base {
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.InstallService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.InstallService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * Optional `fetch` override for offline unit tests. Production leaves `null` and uses global `fetch`.
         * @member {Function|null} fetchImpl=null
         */
        fetchImpl: null,
        /**
         * Optional install-root override for isolated tests. Production leaves `null` and reads
         * `AiConfig.fleet.acp.installRoot` at the use site.
         * @member {String|null} installRoot=null
         */
        installRoot: null,
        /**
         * Optional clock override `() => Number` (epoch ms) for deterministic tests.
         * @member {Function|null} now=null
         */
        now: null,
        /**
         * Optional registry service override for isolated tests. Production defaults to {@link RegistryService}.
         * @member {Object|null} registryService=null
         */
        registryService: null,
        /**
         * Optional child-command runner `(command, args, opts) => Promise` for isolated `npm`/`uv` tests.
         * @member {Function|null} runCommandImpl=null
         */
        runCommandImpl: null
    }

    /**
     * Active seat version pins (`seatId -> {id, version}`) preventing removal of versions in use.
     * @member {Map<String, {id: String, version: String}>} seatPins
     * @protected
     */
    seatPins = new Map()

    /**
     * @summary Returns the active install root (`installRoot` test override or `AiConfig.fleet.acp.installRoot`).
     * @returns {String}
     */
    resolveInstallRoot() {
        return path.resolve(this.installRoot || AiConfig.fleet.acp.installRoot)
    }

    /**
     * @summary Computes the validated `<installRoot>/<id>/<version>` directory path.
     * @param {String} id
     * @param {String} version
     * @returns {String}
     */
    getVersionDir(id, version) {
        const
            safeId  = validateInstallSegment(id, 'id'),
            safeVer = validateInstallSegment(version, 'version'),
            root    = this.resolveInstallRoot(),
            dir     = path.resolve(root, safeId, safeVer);

        if (!isPathInside(root, dir, false)) {
            throw createInstallError(`install path for ${safeId}@${safeVer} escapes install root`, {
                code: 'invalid-segment',
                step: 'validate'
            })
        }

        return dir
    }

    /**
     * @summary Pins a running seat to `(id, version)` so {@link #uninstall} and {@link #pruneUnused}
     * cannot remove files underneath it.
     * @param {String} seatId
     * @param {Object} pin
     * @param {String} pin.id
     * @param {String} pin.version
     */
    pinSeat(seatId, {id, version}) {
        const
            safeId  = validateInstallSegment(id, 'id'),
            safeVer = validateInstallSegment(version, 'version');

        this.seatPins.set(String(seatId), Object.freeze({id: safeId, version: safeVer}))
    }

    /**
     * @summary Releases a seat's version pin once the seat has stopped or migrated to another version.
     * @param {String} seatId
     * @returns {Boolean}
     */
    unpinSeat(seatId) {
        return this.seatPins.delete(String(seatId))
    }

    /**
     * @summary Lists seat IDs currently pinned to `(id, version)`.
     * @param {String} id
     * @param {String} version
     * @returns {String[]}
     */
    getActiveSeatsForVersion(id, version) {
        const seats = [];

        for (const [seatId, pin] of this.seatPins.entries()) {
            if (pin.id === id && pin.version === version) {
                seats.push(seatId)
            }
        }

        return seats
    }

    /**
     * @summary Reports whether any running seat currently pins `(id, version)`.
     * @param {String} id
     * @param {String} version
     * @returns {Boolean}
     */
    isVersionInUse(id, version) {
        return this.getActiveSeatsForVersion(id, version).length > 0
    }

    /**
     * @summary Resolves the registry entry and distribution target for an install/inspect call,
     * binding the requested version strictly to the artifact offered by the distribution.
     * @param {Object} options
     * @returns {{entry: Object, method: String, packageSpec: Object|null, source: String, spec: Object, target: String|null, version: String}}
     * @protected
     */
    resolveDistribution({
        arch     = process.arch,
        entry    = null,
        id,
        method   = null,
        platform = process.platform,
        version  = null
    }) {
        const
            safeId           = validateInstallSegment(id ?? entry?.id, 'id'),
            requestedVersion = version !== null && version !== undefined
                ? validateInstallSegment(version, 'version')
                : null,
            registry         = this.registryService ?? RegistryService,
            resolved         = entry ?? registry.getAgent(safeId, {arch, platform});

        if (!resolved) {
            throw createInstallError(`unknown ACP agent "${safeId}"`, {
                code: 'unknown-agent',
                step: 'resolve-entry'
            })
        }

        const
            entryVersion = resolved.version !== null && resolved.version !== undefined
                ? validateInstallSegment(resolved.version, 'version')
                : null,
            dist         = resolved.distribution ?? {},
            {targets}    = resolvePlatformTargets(platform, arch),
            chosenMethod = method ?? (
                dist.binary && targets.some(t => Object.hasOwn(dist.binary, t)) ? 'binary'
                    : (dist.npx ? 'npx' : (dist.uvx ? 'uvx' : null))
            ),
            bindVersion  = (artifactVersion, activeMethod) => {
                const boundVersion = validateInstallSegment(artifactVersion, 'version');

                if (requestedVersion && requestedVersion !== boundVersion) {
                    throw createInstallError(
                        `requested version "${requestedVersion}" for "${safeId}" is unavailable (registry offers "${boundVersion}")`,
                        {
                            availableVersion: boundVersion,
                            code            : 'version-unavailable',
                            id              : safeId,
                            method          : activeMethod,
                            requestedVersion,
                            step            : 'resolve-entry'
                        }
                    )
                }

                return boundVersion
            };

        if (!chosenMethod) {
            throw createInstallError(`no supported distribution for "${safeId}" on ${platform}-${arch}`, {
                code: 'unsupported-platform',
                step: 'resolve-entry'
            })
        }

        if (chosenMethod === 'binary') {
            const matchedTarget = targets.find(t => dist.binary && Object.hasOwn(dist.binary, t));

            if (!matchedTarget) {
                throw createInstallError(`no binary build for "${safeId}" on ${platform}-${arch}`, {
                    code: 'unsupported-platform',
                    step: 'resolve-entry'
                })
            }

            const
                binarySpec   = dist.binary[matchedTarget],
                boundVersion = bindVersion(entryVersion, 'binary');

            return {
                entry      : resolved,
                method     : 'binary',
                packageSpec: null,
                source     : binarySpec.archive,
                spec       : binarySpec,
                target     : matchedTarget,
                version    : boundVersion
            }
        }

        if (chosenMethod === 'npx' && dist.npx) {
            const
                parsed       = normalizeNpxPackageSpec(dist.npx.package, entryVersion),
                boundVersion = bindVersion(parsed.version, 'npx');

            return {
                entry      : resolved,
                method     : 'npx',
                packageSpec: parsed,
                source     : `npm:${parsed.spec}`,
                spec       : dist.npx,
                target     : null,
                version    : boundVersion
            }
        }

        if (chosenMethod === 'uvx' && dist.uvx) {
            const
                parsed       = normalizeUvxPackageSpec(dist.uvx.package, entryVersion),
                boundVersion = bindVersion(parsed.version, 'uvx');

            return {
                entry      : resolved,
                method     : 'uvx',
                packageSpec: parsed,
                source     : `pypi:${parsed.spec}`,
                spec       : dist.uvx,
                target     : null,
                version    : boundVersion
            }
        }

        throw createInstallError(`distribution method "${chosenMethod}" not available for "${safeId}"`, {
            code: 'unsupported-method',
            step: 'resolve-entry'
        })
    }

    /**
     * @summary Returns pre-download metadata for the user before any archive or package is fetched:
     * source URL/package, size (when known or probed via `HEAD`), licence, and whether a checksum exists.
     * @param {Object}      options
     * @param {String}      [options.arch=process.arch]
     * @param {Object|null} [options.entry=null]
     * @param {String}      options.id
     * @param {String|null} [options.method=null]
     * @param {String}      [options.platform=process.platform]
     * @param {Boolean}     [options.probeSize=true] Probe `Content-Length` via `HEAD` for binary entries.
     * @param {AbortSignal} [options.signal]
     * @param {String|null} [options.version=null]
     * @returns {Promise<Object>}
     */
    async inspect({
        arch      = process.arch,
        entry     = null,
        id,
        method    = null,
        platform  = process.platform,
        probeSize = true,
        signal    = null,
        version   = null
    }) {
        if (version !== null && version !== undefined) {
            const
                safeId       = validateInstallSegment(id ?? entry?.id, 'id'),
                requestedVer = validateInstallSegment(version, 'version'),
                installedPin = await this.resolveInstalled({id: safeId, version: requestedVer});

            if (installedPin && (!method || method === installedPin.receipt.method)) {
                const
                    registry = this.registryService ?? RegistryService,
                    agent    = entry ?? registry.getAgent(safeId, {arch, platform}) ?? null,
                    rec      = installedPin.receipt,
                    hasSha   = Boolean(rec.sha256);

                return {
                    alreadyInstalled       : true,
                    hasChecksum            : hasSha,
                    id                     : safeId,
                    installedPath          : installedPin.installDir,
                    license                : rec.license ?? agent?.license ?? null,
                    licenseUrl             : rec.licenseUrl ?? agent?.licenseUrl ?? null,
                    method                 : rec.method,
                    name                   : agent?.name ?? safeId,
                    requiresChecksumConsent: false,
                    sha256                 : rec.sha256 ?? null,
                    sizeBytes              : null,
                    sizeKnown              : false,
                    source                 : rec.source,
                    target                 : rec.target ?? null,
                    version                : rec.version
                }
            }
        }

        const
            {entry: agent, method: chosenMethod, source, spec, target, version: resolvedVer} = this.resolveDistribution({
                arch, entry, id, method, platform, version
            }),
            installed = await this.resolveInstalled({id: agent.id, version: resolvedVer}),
            fetchFn   = this.fetchImpl ?? globalThis.fetch;

        let hasChecksum, sha256 = null, sizeBytes = null;

        if (chosenMethod === 'binary') {
            sha256      = typeof spec.sha256 === 'string' && SHA256_RE.test(spec.sha256) ? spec.sha256.toLowerCase() : null;
            hasChecksum = Boolean(sha256);

            if (probeSize && typeof fetchFn === 'function' && /^https:\/\//i.test(source)) {
                try {
                    const response = await fetchFn(source, {
                        method: 'HEAD',
                        signal: buildDeadlineSignal(signal, Math.min(AiConfig.fleet.acp.downloadTimeoutMs, 15000))
                    });

                    if (response.ok) {
                        const rawLen = Number(response.headers?.get?.('content-length'));

                        if (Number.isFinite(rawLen) && rawLen > 0) {
                            sizeBytes = rawLen
                        }
                    }
                } catch {
                    // Offline or HEAD unsupported: report sizeKnown: false cleanly
                }
            }
        } else if (chosenMethod === 'npx') {
            hasChecksum = true;
            sizeBytes   = typeof spec.size === 'number' && Number.isFinite(spec.size) ? spec.size : null
        } else {
            hasChecksum = false;
            sizeBytes   = typeof spec.size === 'number' && Number.isFinite(spec.size) ? spec.size : null
        }

        return {
            alreadyInstalled       : Boolean(installed),
            hasChecksum,
            id                     : agent.id,
            installedPath          : installed?.installDir ?? null,
            license                : agent.license ?? null,
            licenseUrl             : agent.licenseUrl ?? null,
            method                 : chosenMethod,
            name                   : agent.name ?? agent.id,
            requiresChecksumConsent: chosenMethod === 'binary' && !hasChecksum,
            sha256,
            sizeBytes,
            sizeKnown              : sizeBytes !== null,
            source,
            target,
            version                : resolvedVer
        }
    }

    /**
     * @summary Emits a structured `progress` event for active download/install observers.
     * @param {Object} payload
     * @protected
     */
    emitProgress(payload) {
        this.fire('progress', {
            bytesReceived: payload.bytesReceived ?? 0,
            id           : payload.id,
            message      : payload.message ?? '',
            method       : payload.method,
            percent      : payload.percent ?? null,
            phase        : payload.phase,
            totalBytes   : payload.totalBytes ?? null,
            version      : payload.version
        })
    }

    /**
     * @summary Downloads, verifies, unpacks, and pins an ACP agent version into its isolated folder
     * (`<installRoot>/<id>/<version>/`), returning `{launch: {args, command, env}, ...}`.
     * Interrupted or failed installations remove all staging artifacts and leave nothing behind.
     * @param {Object}      options
     * @param {Boolean}     [options.acceptWithoutScripts=false] Keep an `npx` install even when lifecycle scripts were skipped.
     * @param {Boolean}     [options.allowScripts=false]         Explicit user agreement to run `npm` lifecycle scripts.
     * @param {Boolean}     [options.allowUnverifiedChecksum=false] Explicit user agreement when a binary entry has no `sha256`.
     * @param {String}      [options.arch=process.arch]
     * @param {Object|null} [options.entry=null]
     * @param {String}      options.id
     * @param {String|null} [options.method=null]
     * @param {String}      [options.platform=process.platform]
     * @param {AbortSignal} [options.signal=null]
     * @param {String|null} [options.version=null]
     * @returns {Promise<Object>}
     */
    async install({
        acceptWithoutScripts    = false,
        allowScripts            = false,
        allowUnverifiedChecksum = false,
        arch                    = process.arch,
        entry                   = null,
        id,
        method                  = null,
        platform                = process.platform,
        signal                  = null,
        version                 = null
    }) {
        const formatExisting = (agentId, ver, existing) => {
            this.emitProgress({
                id     : agentId,
                message: 'already installed',
                method : existing.receipt.method,
                percent: 100,
                phase  : 'done',
                version: ver
            });

            return {
                alreadyInstalled: true,
                args            : existing.args,
                checksumAgreed  : existing.receipt.checksumAgreed,
                checksumProvided: existing.receipt.checksumProvided,
                command         : existing.command,
                env             : existing.env,
                id              : agentId,
                installDir      : existing.installDir,
                launch          : {args: existing.args, command: existing.command, env: existing.env},
                method          : existing.receipt.method,
                receipt         : existing.receipt,
                scriptsAllowed  : existing.receipt.scriptsAllowed,
                sha256          : existing.receipt.sha256,
                skippedScripts  : existing.receipt.skippedScripts ?? [],
                target          : existing.receipt.target,
                version         : ver
            }
        };

        if (version !== null && version !== undefined) {
            const
                safeId       = validateInstallSegment(id ?? entry?.id, 'id'),
                requestedVer = validateInstallSegment(version, 'version'),
                existingPin  = await this.resolveInstalled({id: safeId, version: requestedVer});

            if (existingPin && (!method || method === existingPin.receipt.method)) {
                return formatExisting(safeId, existingPin.receipt.version, existingPin)
            }
        }

        const
            {entry: agent, method: chosenMethod, packageSpec, spec, target, version: resolvedVer} = this.resolveDistribution({
                arch, entry, id, method, platform, version
            }),
            existing = await this.resolveInstalled({id: agent.id, version: resolvedVer});

        if (existing) {
            return formatExisting(agent.id, resolvedVer, existing)
        }

        if (chosenMethod === 'binary') {
            const hasExpectedSha = typeof spec.sha256 === 'string' && SHA256_RE.test(spec.sha256);

            if (!hasExpectedSha && !allowUnverifiedChecksum) {
                throw createInstallError(
                    `binary entry for "${agent.id}@${resolvedVer}" provides no sha256 checksum; explicit user agreement is required`,
                    {code: 'checksum-consent-required', id: agent.id, step: 'verify-checksum', version: resolvedVer}
                )
            }
        }

        const
            versionDir = this.getVersionDir(agent.id, resolvedVer),
            agentDir   = path.dirname(versionDir),
            stageDir   = path.join(agentDir, `.stage-${resolvedVer}-${process.pid}-${crypto.randomUUID()}`),
            deadline   = buildDeadlineSignal(signal, AiConfig.fleet.acp.downloadTimeoutMs);

        await fsPromises.mkdir(stageDir, {recursive: true});

        let promoted = false;

        try {
            let installResult;

            if (chosenMethod === 'binary') {
                installResult = await this.installBinaryIntoStage({
                    agent,
                    allowUnverifiedChecksum,
                    deadline,
                    spec,
                    stageDir,
                    target,
                    version: resolvedVer
                })
            } else if (chosenMethod === 'npx') {
                installResult = await this.installNpxIntoStage({
                    acceptWithoutScripts,
                    agent,
                    allowScripts,
                    deadline,
                    packageSpec,
                    spec,
                    stageDir,
                    version: resolvedVer
                })
            } else {
                installResult = await this.installUvxIntoStage({
                    agent,
                    deadline,
                    packageSpec,
                    spec,
                    stageDir,
                    version   : resolvedVer,
                    versionDir
                })
            }

            if (deadline.aborted) {
                throw deadline.reason ?? createInstallError('installation aborted', {code: 'aborted', step: 'commit'})
            }

            this.emitProgress({
                id     : agent.id,
                message: 'committing version folder',
                method : chosenMethod,
                percent: 98,
                phase  : 'commit',
                version: resolvedVer
            });

            const nowIso  = new Date(typeof this.now === 'function' ? this.now() : Date.now()).toISOString(),
                  receipt = {
                      args            : [...installResult.args],
                      checksumAgreed  : installResult.checksumAgreed,
                      checksumProvided: installResult.checksumProvided,
                      cmdRelative     : installResult.relativeCmd,
                      env             : {...installResult.env},
                      id              : agent.id,
                      installedAt     : nowIso,
                      license         : agent.license ?? null,
                      licenseUrl      : agent.licenseUrl ?? null,
                      method          : chosenMethod,
                      packageSpec     : installResult.packageSpec ?? null,
                      schemaVersion   : RECEIPT_SCHEMA,
                      scriptsAllowed  : installResult.scriptsAllowed,
                      sha256          : installResult.sha256,
                      skippedScripts  : installResult.skippedScripts ?? [],
                      source          : installResult.source,
                      target          : target ?? null,
                      version         : resolvedVer
                  };

            await writeFileAtomic(path.join(stageDir, RECEIPT_FILE), `${JSON.stringify(receipt, null, 2)}\n`, {mode: 0o644});

            try {
                await fsPromises.rename(stageDir, versionDir);
                promoted = true
            } catch (error) {
                const raced = await this.resolveInstalled({id: agent.id, version: resolvedVer});

                if (raced) {
                    return {
                        alreadyInstalled: true,
                        args            : raced.args,
                        checksumAgreed  : raced.receipt.checksumAgreed,
                        checksumProvided: raced.receipt.checksumProvided,
                        command         : raced.command,
                        env             : raced.env,
                        id              : agent.id,
                        installDir      : raced.installDir,
                        launch          : {args: raced.args, command: raced.command, env: raced.env},
                        method          : raced.receipt.method,
                        receipt         : raced.receipt,
                        scriptsAllowed  : raced.receipt.scriptsAllowed,
                        sha256          : raced.receipt.sha256,
                        skippedScripts  : raced.receipt.skippedScripts ?? [],
                        target          : raced.receipt.target,
                        version         : resolvedVer
                    }
                }

                throw error
            }

            const finalResolved = await this.resolveInstalled({id: agent.id, version: resolvedVer});

            if (!finalResolved) {
                throw createInstallError(`installed command verification failed after commit for "${agent.id}@${resolvedVer}"`, {
                    code: 'commit-verification-failed',
                    step: 'commit'
                })
            }

            this.emitProgress({
                id     : agent.id,
                message: 'installed',
                method : chosenMethod,
                percent: 100,
                phase  : 'done',
                version: resolvedVer
            });

            this.fire('installed', {
                id        : agent.id,
                installDir: finalResolved.installDir,
                method    : chosenMethod,
                sha256    : receipt.sha256,
                version   : resolvedVer
            });

            return {
                alreadyInstalled: false,
                args            : finalResolved.args,
                checksumAgreed  : receipt.checksumAgreed,
                checksumProvided: receipt.checksumProvided,
                command         : finalResolved.command,
                env             : finalResolved.env,
                id              : agent.id,
                installDir      : finalResolved.installDir,
                launch          : {args: finalResolved.args, command: finalResolved.command, env: finalResolved.env},
                method          : chosenMethod,
                receipt,
                scriptsAllowed  : receipt.scriptsAllowed,
                sha256          : receipt.sha256,
                skippedScripts  : receipt.skippedScripts,
                target          : receipt.target,
                version         : resolvedVer
            }
        } finally {
            if (!promoted) {
                await fsPromises.rm(stageDir, {force: true, recursive: true}).catch(() => {})
            }
        }
    }

    /**
     * @summary Downloads, hashes, unpacks, and verifies a `binary` registry entry inside `stageDir`.
     * @param {Object} options
     * @returns {Promise<Object>}
     * @protected
     */
    async installBinaryIntoStage({agent, allowUnverifiedChecksum, deadline, spec, stageDir, target, version}) {
        const
            archiveUrl = spec.archive,
            fetchFn    = this.fetchImpl ?? globalThis.fetch;

        if (typeof archiveUrl !== 'string' || !/^https:\/\//i.test(archiveUrl)) {
            throw createInstallError(`binary archive URL must use https: "${archiveUrl}"`, {
                code: 'insecure-url',
                step: 'download'
            })
        }

        const
            expectedSha = typeof spec.sha256 === 'string' && SHA256_RE.test(spec.sha256)
                ? spec.sha256.toLowerCase()
                : null;

        if (!expectedSha && !allowUnverifiedChecksum) {
            throw createInstallError(`binary entry for "${agent.id}@${version}" lacks a sha256 checksum`, {
                code: 'checksum-consent-required',
                step: 'verify-checksum'
            })
        }

        this.emitProgress({
            id     : agent.id,
            message: `downloading ${archiveUrl}`,
            method : 'binary',
            percent: 0,
            phase  : 'download',
            version
        });

        let response;

        try {
            response = await fetchFn(archiveUrl, {signal: deadline})
        } catch (error) {
            throw createInstallError(`download failed for "${agent.id}@${version}": ${error.message}`, {
                cause: error,
                code : deadline.aborted ? 'aborted' : 'download-failed',
                step : 'download'
            })
        }

        if (!response || !response.ok) {
            throw createInstallError(`download failed with HTTP ${response?.status ?? 'unknown'} for "${archiveUrl}"`, {
                code  : 'download-failed',
                status: response?.status ?? null,
                step  : 'download'
            })
        }

        const
            rawTotal   = Number(response.headers?.get?.('content-length')),
            totalBytes = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : null,
            hash       = crypto.createHash('sha256'),
            chunks     = [];

        let bytesReceived = 0;

        try {
            if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
                for await (const chunk of response.body) {
                    if (deadline.aborted) {
                        throw deadline.reason ?? createInstallError('download aborted', {code: 'aborted', step: 'download'})
                    }

                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

                    chunks.push(buf);
                    hash.update(buf);
                    bytesReceived += buf.length;

                    this.emitProgress({
                        bytesReceived,
                        id     : agent.id,
                        message: 'downloading',
                        method : 'binary',
                        percent: totalBytes ? Math.min(90, Math.round((bytesReceived / totalBytes) * 90)) : null,
                        phase  : 'download',
                        totalBytes,
                        version
                    })
                }
            } else {
                const buf = Buffer.from(await response.arrayBuffer());

                chunks.push(buf);
                hash.update(buf);
                bytesReceived = buf.length;
                this.emitProgress({
                    bytesReceived,
                    id        : agent.id,
                    message   : 'downloaded',
                    method    : 'binary',
                    percent   : 90,
                    phase     : 'download',
                    totalBytes: totalBytes ?? bytesReceived,
                    version
                })
            }
        } catch (error) {
            throw createInstallError(`download interrupted for "${agent.id}@${version}": ${error.message}`, {
                cause: error,
                code : deadline.aborted ? 'aborted' : 'download-failed',
                step : 'download'
            })
        }

        const
            archiveBuffer = Buffer.concat(chunks),
            actualSha     = hash.digest('hex');

        this.emitProgress({
            bytesReceived,
            id     : agent.id,
            message: 'verifying checksum',
            method : 'binary',
            percent: 92,
            phase  : 'verify-checksum',
            totalBytes,
            version
        });

        if (expectedSha && !sha256Equal(actualSha, expectedSha)) {
            throw createInstallError(
                `checksum mismatch for "${agent.id}@${version}" (expected ${expectedSha}, got ${actualSha})`,
                {
                    actualSha256  : actualSha,
                    code          : 'checksum-mismatch',
                    expectedSha256: expectedSha,
                    step          : 'verify-checksum'
                }
            )
        }

        const
            format      = detectArchiveFormat(archiveUrl),
            tempArchive = (format === 'tar.bz2' || format === 'tar.xz')
                ? path.join(path.dirname(stageDir), `.download-${process.pid}-${crypto.randomUUID()}.${format}`)
                : null;

        this.emitProgress({
            bytesReceived,
            id     : agent.id,
            message: `unpacking (${format})`,
            method : 'binary',
            percent: 95,
            phase  : 'unpack',
            totalBytes,
            version
        });

        try {
            if (tempArchive) {
                await fsPromises.writeFile(tempArchive, archiveBuffer)
            }

            await extractArchiveSafe({
                archiveBuffer,
                archivePath: tempArchive,
                cmd        : spec.cmd,
                format,
                targetDir  : stageDir
            })
        } finally {
            if (tempArchive) {
                await fsPromises.rm(tempArchive, {force: true}).catch(() => {})
            }
        }

        const {relativeCmd} = await verifyExtractedCommand(stageDir, spec.cmd);

        return {
            args            : Array.isArray(spec.args) ? [...spec.args] : [],
            checksumAgreed  : !expectedSha && Boolean(allowUnverifiedChecksum),
            checksumProvided: Boolean(expectedSha),
            env             : spec.env && typeof spec.env === 'object' ? {...spec.env} : {},
            relativeCmd,
            scriptsAllowed  : false,
            sha256          : actualSha,
            skippedScripts  : [],
            source          : archiveUrl
        }
    }

    /**
     * @summary Installs an exact-version `npx` package into `stageDir` with `--ignore-scripts` first,
     * scanning for lifecycle scripts before running any script only with explicit agreement.
     * @param {Object} options
     * @returns {Promise<Object>}
     * @protected
     */
    async installNpxIntoStage({acceptWithoutScripts, agent, allowScripts, deadline, packageSpec = null, spec, stageDir, version}) {
        const
            parsed     = packageSpec ?? normalizeNpxPackageSpec(spec.package, version),
            runCommand = this.runCommandImpl ?? runChildCommand,
            npmCmd     = process.platform === 'win32' ? 'npm.cmd' : 'npm';

        await writeFileAtomic(path.join(stageDir, 'package.json'), JSON.stringify({private: true}, null, 2), {mode: 0o644});

        this.emitProgress({
            id     : agent.id,
            message: `installing ${parsed.spec} with --ignore-scripts`,
            method : 'npx',
            percent: 25,
            phase  : 'install-package',
            version
        });

        await runCommand(npmCmd, [
            'install',
            '--prefix', stageDir,
            '--no-save',
            '--no-audit',
            '--no-fund',
            '--ignore-scripts',
            '--omit=dev',
            parsed.spec
        ], {cwd: stageDir, signal: deadline});

        const lifecycleScripts = await scanNodeModulesLifecycleScripts(stageDir);

        let scriptsAllowed = false;

        if (lifecycleScripts.length > 0) {
            if (!allowScripts && !acceptWithoutScripts) {
                throw createInstallError(
                    `package "${parsed.spec}" declares install scripts (${lifecycleScripts.map(item => item.package).join(', ')}); user agreement required before running scripts`,
                    {
                        code          : 'scripts-consent-required',
                        id            : agent.id,
                        packageSpec   : parsed.spec,
                        skippedScripts: lifecycleScripts,
                        step          : 'npm-scripts',
                        version
                    }
                )
            }

            if (allowScripts) {
                this.emitProgress({
                    id     : agent.id,
                    message: `running agreed lifecycle scripts for ${parsed.spec}`,
                    method : 'npx',
                    percent: 75,
                    phase  : 'install-scripts',
                    version
                });

                await runCommand(npmCmd, ['rebuild', '--prefix', stageDir], {cwd: stageDir, signal: deadline});
                scriptsAllowed = true
            }
        }

        const {relativeCmd} = await resolveNpxBinCommand(stageDir, parsed.name);

        let integrity = null;

        try {
            const lockRaw = await fsPromises.readFile(path.join(stageDir, 'package-lock.json'), 'utf8');
            const lock    = JSON.parse(lockRaw);
            const pkgKey  = `node_modules/${parsed.name}`;

            integrity = lock?.packages?.[pkgKey]?.integrity ?? null
        } catch {
            // Optional when injected test runner creates minimal node_modules without package-lock.json
        }

        return {
            args            : Array.isArray(spec.args) ? [...spec.args] : [],
            checksumAgreed  : false,
            checksumProvided: Boolean(integrity),
            env             : spec.env && typeof spec.env === 'object' ? {...spec.env} : {},
            packageSpec     : parsed.spec,
            relativeCmd,
            scriptsAllowed,
            sha256          : integrity,
            skippedScripts  : scriptsAllowed ? [] : lifecycleScripts,
            source          : `npm:${parsed.spec}`
        }
    }

    /**
     * @summary Installs an exact-version Python package inside a dedicated `uv` virtual environment
     * (`<stageDir>/.venv`) without touching global Python tools.
     * @param {Object} options
     * @returns {Promise<Object>}
     * @protected
     */
    async installUvxIntoStage({agent, deadline, packageSpec = null, spec, stageDir, version, versionDir = null}) {
        const
            parsed     = packageSpec ?? normalizeUvxPackageSpec(spec.package, version),
            runCommand = this.runCommandImpl ?? runChildCommand,
            venvDir    = path.join(stageDir, '.venv'),
            venvPython = process.platform === 'win32'
                ? path.join(venvDir, 'Scripts', 'python.exe')
                : path.join(venvDir, 'bin', 'python');

        this.emitProgress({
            id     : agent.id,
            message: `creating isolated venv for ${parsed.spec}`,
            method : 'uvx',
            percent: 25,
            phase  : 'install-package',
            version
        });

        await runCommand('uv', ['venv', venvDir], {cwd: stageDir, signal: deadline});

        this.emitProgress({
            id     : agent.id,
            message: `installing ${parsed.spec} into isolated venv`,
            method : 'uvx',
            percent: 65,
            phase  : 'install-package',
            version
        });

        await runCommand('uv', ['pip', 'install', '--python', venvPython, parsed.spec], {cwd: stageDir, signal: deadline});

        if (versionDir) {
            await relocateVenvScripts(stageDir, versionDir)
        }

        const {relativeCmd} = await resolveUvxBinCommand(stageDir, parsed.name, spec.cmd ?? null);

        return {
            args            : Array.isArray(spec.args) ? [...spec.args] : [],
            checksumAgreed  : false,
            checksumProvided: false,
            env             : spec.env && typeof spec.env === 'object' ? {...spec.env} : {},
            packageSpec     : parsed.spec,
            relativeCmd,
            scriptsAllowed  : false,
            sha256          : null,
            skippedScripts  : [],
            source          : `pypi:${parsed.spec}`
        }
    }

    /**
     * @summary Resolves an already-installed `(id, version)` strictly from local disk (no network),
     * re-verifying that its command still lies inside its version folder.
     * @param {Object} options
     * @param {String} options.id
     * @param {String} options.version
     * @returns {Promise<{args: String[], command: String, env: Object, installDir: String, receipt: Object}|null>}
     */
    async resolveInstalled({id, version}) {
        const
            versionDir  = this.getVersionDir(id, version),
            receiptPath = path.join(versionDir, RECEIPT_FILE);

        if (!fs.existsSync(receiptPath)) return null;

        let receipt;

        try {
            receipt = JSON.parse(await fsPromises.readFile(receiptPath, 'utf8'))
        } catch {
            return null
        }

        if (!receipt || receipt.id !== id || receipt.version !== version || typeof receipt.cmdRelative !== 'string') {
            return null
        }

        const
            realRoot = await fsPromises.realpath(versionDir),
            cmdPath  = path.resolve(realRoot, receipt.cmdRelative);

        if (!isPathInside(realRoot, cmdPath, false) || !fs.existsSync(cmdPath)) {
            return null
        }

        const realCmd = await fsPromises.realpath(cmdPath);

        if (!isPathInside(realRoot, realCmd, false)) {
            return null
        }

        return {
            args      : Array.isArray(receipt.args) ? [...receipt.args] : [],
            command   : cmdPath,
            env       : receipt.env && typeof receipt.env === 'object' ? {...receipt.env} : {},
            installDir: realRoot,
            receipt
        }
    }

    /**
     * @summary Lists installed agent versions found on disk, optionally filtered by `id`.
     * @param {Object}      [options={}]
     * @param {String|null} [options.id=null]
     * @returns {Promise<Array<Object>>}
     */
    async listInstalled({id = null} = {}) {
        const
            root    = this.resolveInstallRoot(),
            results = [];

        if (!fs.existsSync(root)) return results;

        const agentIds = id
            ? [validateInstallSegment(id, 'id')]
            : (await fsPromises.readdir(root, {withFileTypes: true}))
                .filter(d => d.isDirectory() && !d.name.startsWith('.'))
                .map(d => d.name)
                .sort();

        for (const agentId of agentIds) {
            const agentDir = path.join(root, agentId);

            if (!fs.existsSync(agentDir)) continue;

            const versionDirs = (await fsPromises.readdir(agentDir, {withFileTypes: true}))
                .filter(d => d.isDirectory() && !d.name.startsWith('.'))
                .map(d => d.name)
                .sort();

            for (const version of versionDirs) {
                const resolved = await this.resolveInstalled({id: agentId, version});

                if (resolved) {
                    const activeSeats = this.getActiveSeatsForVersion(agentId, version);

                    results.push({
                        activeSeats,
                        args      : resolved.args,
                        command   : resolved.command,
                        env       : resolved.env,
                        id        : agentId,
                        inUse     : activeSeats.length > 0,
                        installDir: resolved.installDir,
                        method    : resolved.receipt.method,
                        receipt   : resolved.receipt,
                        sha256    : resolved.receipt.sha256,
                        version
                    })
                }
            }
        }

        return results
    }

    /**
     * @summary Compares a seat's pinned version against the registry's latest version without
     * mutating anything, reporting whether an upgrade offer should be shown in the cockpit.
     * @param {Object}      options
     * @param {Object|null} [options.entry=null]
     * @param {String}      options.id
     * @param {String|null} [options.pinnedVersion=null]
     * @returns {Promise<Object>}
     */
    async getUpdateOffer({entry = null, id, pinnedVersion = null}) {
        const
            safeId    = validateInstallSegment(id ?? entry?.id, 'id'),
            registry  = this.registryService ?? RegistryService,
            agent     = entry ?? registry.getAgent(safeId),
            installed = await this.listInstalled({id: safeId}),
            latest    = agent?.version ?? null;

        return {
            id               : safeId,
            installedVersions: installed.map(item => item.version),
            latestVersion    : latest,
            pinnedVersion,
            removableVersions: installed.filter(item => !item.inUse && item.version !== pinnedVersion && item.version !== latest).map(item => item.version),
            updateAvailable  : Boolean(latest && pinnedVersion && latest !== pinnedVersion)
        }
    }

    /**
     * @summary Removes an installed `(id, version)` folder unless a running seat currently uses it.
     * @param {Object}        options
     * @param {String[]|Set}  [options.activeVersions=null] Additional externally tracked versions currently in use.
     * @param {String}        options.id
     * @param {String}        options.version
     * @returns {Promise<{id: String, removed: Boolean, version: String}>}
     */
    async uninstall({activeVersions = null, id, version}) {
        const
            safeId      = validateInstallSegment(id, 'id'),
            safeVer     = validateInstallSegment(version, 'version'),
            activeSeats = this.getActiveSeatsForVersion(safeId, safeVer),
            externalUse = activeVersions instanceof Set
                ? activeVersions.has(safeVer)
                : (Array.isArray(activeVersions) && activeVersions.includes(safeVer));

        if (activeSeats.length > 0 || externalUse) {
            throw createInstallError(
                `cannot uninstall "${safeId}@${safeVer}" while in use${activeSeats.length ? ` by seat(s): ${activeSeats.join(', ')}` : ''}`,
                {
                    activeSeats,
                    code   : 'version-in-use',
                    id     : safeId,
                    step   : 'uninstall',
                    version: safeVer
                }
            )
        }

        const
            versionDir = this.getVersionDir(safeId, safeVer),
            agentDir   = path.dirname(versionDir);

        if (!fs.existsSync(versionDir)) {
            return {id: safeId, removed: false, version: safeVer}
        }

        await fsPromises.rm(versionDir, {force: true, recursive: true});

        try {
            const remaining = await fsPromises.readdir(agentDir);

            if (remaining.length === 0) {
                await fsPromises.rmdir(agentDir)
            }
        } catch {
            // Leave non-empty or already removed parent intact
        }

        this.fire('uninstalled', {id: safeId, version: safeVer});

        return {id: safeId, removed: true, version: safeVer}
    }

    /**
     * @summary Removes old installed versions of `id` that no running seat uses and that are not in
     * `keepVersions`.
     * @param {Object}   options
     * @param {String}   options.id
     * @param {String[]} [options.keepVersions=[]]
     * @returns {Promise<{id: String, kept: String[], removed: String[]}>}
     */
    async pruneUnused({id, keepVersions = []}) {
        const
            safeId    = validateInstallSegment(id, 'id'),
            keepSet   = new Set(keepVersions),
            installed = await this.listInstalled({id: safeId}),
            removed   = [],
            kept      = [];

        for (const item of installed) {
            if (item.inUse || keepSet.has(item.version)) {
                kept.push(item.version);
                continue
            }

            const res = await this.uninstall({id: safeId, version: item.version});

            if (res.removed) removed.push(item.version)
        }

        return {id: safeId, kept, removed}
    }

    /**
     * @summary Resets test overrides and in-memory seat pins between isolated unit tests.
     */
    resetForTests() {
        this.fetchImpl       = null;
        this.installRoot     = null;
        this.now             = null;
        this.registryService = null;
        this.runCommandImpl  = null;
        this.seatPins.clear()
    }
}

export default Neo.setupClass(InstallService);
