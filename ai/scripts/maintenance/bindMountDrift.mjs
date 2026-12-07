import {execFile}  from 'node:child_process';
import fs          from 'node:fs';
import path        from 'node:path';
import {promisify} from 'node:util';

/**
 * @module ai/scripts/maintenance/bindMountDrift
 * @summary Pure, Neo-free, read-only observers and evaluators for Docker Compose bind-mount host-path
 * existence and live-vs-rendered Compose bind-mount drift on plane containers.
 *
 * Detects two silent failure modes on running or stopped planes:
 * 1. A live container bind-mounting a host path that no longer exists on disk (guaranteed
 *    restart/reboot failure), across ALL containers in the Compose project.
 * 2. A live container whose `.Mounts` diverge from the rendered Compose profile (e.g., an old
 *    single-file bind `/etc/caddy/Caddyfile` surviving on a non-recreated container when the profile
 *    moved to a directory bind `/etc/caddy`), emitting targeted recreate commands.
 */

const execFileAsync = promisify(execFile);

const COMPOSE_PROJECT_LABEL          = 'com.docker.compose.project';
const COMPOSE_SERVICE_LABEL          = 'com.docker.compose.service';
const COMPOSE_CONFIG_FILES_LABEL     = 'com.docker.compose.project.config_files';
const COMPOSE_WORKING_DIR_LABEL      = 'com.docker.compose.project.working_dir';
const COMPOSE_ENVIRONMENT_FILE_LABEL = 'com.docker.compose.project.environment_file';
const SAFE_SHELL_TOKEN_RE            = /^[A-Za-z0-9_./:=+-]+$/;
const VM_RESOLVED_DOCKER_SOCKETS     = new Set(['/var/run/docker.sock', '/run/docker.sock']);

/**
 * States returned by {@link observeProjectBindMounts}.
 * @type {Readonly<{CLEAN: String, MISSING_HOST_PATHS: String, SKIPPED: String, UNAVAILABLE: String}>}
 */
export const BIND_MOUNT_CHECK_STATE = Object.freeze({
    CLEAN             : 'clean',
    MISSING_HOST_PATHS: 'missing-host-paths',
    SKIPPED           : 'skipped',
    UNAVAILABLE       : 'unavailable'
});

/**
 * @summary Compares two mount entries deterministically by `target`, then `source`.
 * @param {Object} left
 * @param {Object} right
 * @returns {Number}
 */
function compareBindMounts(left, right) {
    if (left.target !== right.target) {
        return left.target < right.target ? -1 : 1
    }

    if (left.source !== right.source) {
        return left.source < right.source ? -1 : 1
    }

    return 0
}

/**
 * @summary Normalizes a POSIX container target path, stripping trailing slashes except for `/`.
 * @param {String} target
 * @returns {String}
 */
function normalizeTargetPath(target) {
    const normalized = path.posix.normalize(String(target || '').trim());

    if (normalized.length > 1 && normalized.endsWith('/')) {
        return normalized.slice(0, -1)
    }

    return normalized
}

/**
 * @summary Quotes a CLI token for shell display only when it contains whitespace or metacharacters.
 * @param {String} token
 * @returns {String}
 */
function quoteShellToken(token) {
    const text = String(token);

    if (text.length > 0 && SAFE_SHELL_TOKEN_RE.test(text)) {
        return text
    }

    return `'${text.replace(/'/g, "'\\''")}'`
}

/**
 * @summary Splits a Compose short-form volume string (`src:target[:mode]`) on `:` outside `${...}`.
 * @param {String} spec
 * @returns {String[]}
 */
function splitShortVolumeSpec(spec) {
    const parts = [];

    let depth = 0;
    let start = 0;

    for (let index = 0; index < spec.length; index++) {
        const ch   = spec[index];
        const next = spec[index + 1];

        if (ch === '$' && next === '{') {
            depth += 1;
            index += 1;
            continue
        }

        if (ch === '}' && depth > 0) {
            depth -= 1;
            continue
        }

        if (ch === ':' && depth === 0) {
            parts.push(spec.slice(start, index));
            start = index + 1
        }
    }

    parts.push(spec.slice(start));

    return parts
}

/**
 * @summary Parses `Mode` strings (e.g. `'ro'`, `'ro,Z'`) for read-only semantics.
 * @param {String|undefined} mode
 * @returns {Boolean}
 */
function isReadOnlyMode(mode) {
    if (typeof mode !== 'string' || !mode.trim()) {
        return false
    }

    return mode.split(',').map(part => part.trim()).includes('ro')
}

/**
 * @summary Normalizes a host bind-mount path, resolving symlinks such as macOS `/var` -> `/private/var`
 * when the target exists and falling back to `path.resolve` on ENOENT or error.
 * @param {String} rawPath
 * @param {Object} [options]
 * @param {Function} [options.realpathSync=fs.realpathSync]
 * @returns {String|null}
 */
export function normalizeBindMountPath(rawPath, {realpathSync = fs.realpathSync} = {}) {
    if (typeof rawPath !== 'string') {
        return null
    }

    const trimmed = rawPath.trim();

    if (!trimmed) {
        return null
    }

    const resolved = path.resolve(trimmed);

    try {
        return realpathSync(resolved)
    } catch {
        return resolved
    }
}

/**
 * @summary Extracts canonical `{source, target, readOnly}` entries from a Docker container's `.Mounts`
 * array, keeping strictly `Type === 'bind'` mounts and ignoring `volume`, `tmpfs`, and non-objects.
 * @param {Array} mounts
 * @returns {Array<{source: String, target: String, readOnly: Boolean}>}
 */
export function extractLiveBindMounts(mounts) {
    if (!Array.isArray(mounts)) {
        return []
    }

    const result = [];

    for (const entry of mounts) {
        if (!entry || typeof entry !== 'object' || entry.Type !== 'bind') {
            continue
        }

        result.push({
            source  : String(entry.Source || ''),
            target  : String(entry.Destination || ''),
            readOnly: entry.RW === false || isReadOnlyMode(entry.Mode)
        })
    }

    return result.sort(compareBindMounts)
}

/**
 * @summary Extracts bind mounts per service from a rendered Compose JSON document, handling
 * long-form `{type: 'bind', ...}` objects, short-form `'src:target[:ro]'` strings, and file-backed
 * Compose `secrets:` (which Docker Engine mounts as read-only bind mounts under `/run/secrets/`).
 * @param {Object} renderedCompose
 * @param {Object} [options]
 * @param {String|null} [options.workingDir=null]
 * @returns {Object<String, Array<{source: String, target: String, readOnly: Boolean, interpolated: Boolean}>>}
 */
export function extractRenderedComposeBindMounts(renderedCompose, {workingDir = null} = {}) {
    const services = renderedCompose?.services;

    if (!services || typeof services !== 'object' || Array.isArray(services)) {
        return {}
    }

    const topLevelSecrets     = renderedCompose?.secrets && typeof renderedCompose.secrets === 'object'
        ? renderedCompose.secrets
        : {};
    const bindMountsByService = {};

    for (const serviceName of Object.keys(services).sort()) {
        const serviceConfig = services[serviceName];
        const volumes       = Array.isArray(serviceConfig?.volumes) ? serviceConfig.volumes : [];
        const secretRefs    = Array.isArray(serviceConfig?.secrets) ? serviceConfig.secrets : [];
        const binds         = [];

        for (const entry of volumes) {
            let rawSource = '';
            let target    = '';
            let readOnly  = false;

            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                if (entry.type !== 'bind') {
                    continue
                }

                rawSource = String(entry.source || '').trim();
                target    = String(entry.target || '').trim();
                readOnly  = Boolean(entry.read_only);
            } else if (typeof entry === 'string') {
                const parts = splitShortVolumeSpec(entry.trim());

                if (parts.length < 2) {
                    continue
                }

                rawSource = parts[0].trim();
                target    = parts[1].trim();
                readOnly  = isReadOnlyMode(parts[2]);

                if (!rawSource.startsWith('.') &&
                    !rawSource.startsWith('/') &&
                    !rawSource.startsWith('~') &&
                    !rawSource.startsWith('${')) {
                    continue
                }
            } else {
                continue
            }

            if (!rawSource || !target) {
                continue
            }

            const interpolated = !/\$\{[^}]+\}/.test(rawSource);
            const source       = interpolated &&
                workingDir &&
                !path.isAbsolute(rawSource) &&
                !rawSource.startsWith('~')
                ? path.resolve(workingDir, rawSource)
                : rawSource;

            binds.push({
                source,
                target,
                readOnly,
                interpolated
            })
        }

        // Compose file-backed secrets mount into Docker containers as `Type: 'bind'` at `/run/secrets/<target>`.
        for (const secretRef of secretRefs) {
            const secretName = typeof secretRef === 'string'
                ? secretRef.trim()
                : String(secretRef?.source || '').trim();

            if (!secretName) {
                continue
            }

            const secretDef = topLevelSecrets[secretName];
            const rawFile   = typeof secretDef?.file === 'string' ? secretDef.file.trim() : '';

            if (!rawFile) {
                continue
            }

            const rawTarget = typeof secretRef === 'object' && typeof secretRef?.target === 'string' && secretRef.target.trim()
                ? secretRef.target.trim()
                : secretName;
            const target       = rawTarget.startsWith('/') ? rawTarget : `/run/secrets/${rawTarget}`;
            const interpolated = !/\$\{[^}]+\}/.test(rawFile);
            const source       = interpolated &&
                workingDir &&
                !path.isAbsolute(rawFile) &&
                !rawFile.startsWith('~')
                ? path.resolve(workingDir, rawFile)
                : rawFile;

            binds.push({
                source,
                target,
                readOnly: true,
                interpolated
            })
        }

        bindMountsByService[serviceName] = binds.sort(compareBindMounts)
    }

    return bindMountsByService
}

/**
 * @summary Formats a copy-pasteable targeted `docker compose up -d --no-deps --force-recreate`
 * command for one service using the discovered Compose project, env file, and config files.
 * @param {Object} options
 * @param {String|null} [options.project]
 * @param {String[]} [options.configFiles=[]]
 * @param {String|null} [options.environmentFile=null]
 * @param {String} options.service
 * @returns {String}
 */
export function formatRecreateRemediation({project = null, configFiles = [], environmentFile = null, service} = {}) {
    const tokens = ['docker', 'compose'];

    if (typeof project === 'string' && project.trim()) {
        tokens.push('-p', project.trim())
    }

    if (typeof environmentFile === 'string' && environmentFile.trim()) {
        tokens.push('--env-file', environmentFile.trim())
    }

    if (Array.isArray(configFiles)) {
        for (const file of configFiles) {
            if (typeof file === 'string' && file.trim()) {
                tokens.push('-f', file.trim())
            }
        }
    }

    tokens.push('up', '-d', '--no-deps', '--force-recreate');

    if (typeof service === 'string' && service.trim()) {
        tokens.push(service.trim())
    }

    return tokens.map(quoteShellToken).join(' ')
}

/**
 * @summary Evaluates whether every live bind-mount host source across ALL observed containers
 * exists on disk, flagging any missing host path with exact service, container, and remediation.
 *
 * On non-Linux hosts (macOS/Windows), Docker Engine runs inside a Linux VM where `/var/run/docker.sock`
 * is resolved inside the VM rather than on the host OS filesystem; that well-known daemon socket path
 * is therefore skipped for host `pathExistsFn` checks on non-Linux hosts (and checked normally on Linux).
 *
 * @param {Array<{service: String, containerName: String, mounts: Array, composeIdentity?: Object}>} observedContainers
 * @param {Object} [options]
 * @param {Function} [options.pathExistsFn=fs.existsSync]
 * @param {Function} [options.realpathSync=fs.realpathSync]
 * @param {Object|null} [options.composeIdentity=null]
 * @param {String} [options.platform=process.platform]
 * @returns {{containerCount: Number, checkedBindCount: Number, missingHostPaths: Array<Object>}}
 */
export function evaluateBindMountSources(
    observedContainers,
    {pathExistsFn = fs.existsSync, realpathSync = fs.realpathSync, composeIdentity = null, platform = process.platform} = {}
) {
    const containers       = Array.isArray(observedContainers) ? observedContainers : [];
    const missingHostPaths = [];

    let checkedBindCount = 0;

    for (const container of containers) {
        if (!container || typeof container !== 'object') {
            continue
        }

        const service       = String(container.service || '');
        const containerName = String(container.containerName || '');
        const identity      = container.composeIdentity || composeIdentity;
        const liveBinds     = extractLiveBindMounts(container.mounts);

        checkedBindCount += liveBinds.length;

        for (const mount of liveBinds) {
            if (platform !== 'linux' && VM_RESOLVED_DOCKER_SOCKETS.has(mount.source)) {
                continue
            }

            const normalizedSource = normalizeBindMountPath(mount.source, {realpathSync});
            const exists           = mount.source
                ? Boolean(pathExistsFn(mount.source) || (normalizedSource && pathExistsFn(normalizedSource)))
                : false;

            if (!exists) {
                missingHostPaths.push({
                    service,
                    containerName,
                    source     : mount.source,
                    target     : mount.target,
                    readOnly   : mount.readOnly,
                    remediation: formatRecreateRemediation({
                        project        : identity?.project,
                        configFiles    : identity?.configFiles,
                        environmentFile: identity?.environmentFile,
                        service
                    })
                })
            }
        }
    }

    return {
        containerCount  : containers.length,
        checkedBindCount,
        missingHostPaths
    }
}

/**
 * @summary Compares live container bind mounts against rendered Compose bind mounts per service,
 * classifying drifted services as non-recreated vs recreated and sparing uninterpolated `${VAR}`
 * source comparisons while still verifying targets and `readOnly` modes.
 * @param {Object} [options]
 * @param {Array<{service: String, containerName: String, mounts: Array}>} [options.observedContainers=[]]
 * @param {Object<String, Array>} [options.renderedBindMountsByService={}]
 * @param {String[]} [options.recreatedServices=[]]
 * @param {Object|null} [options.composeIdentity=null]
 * @param {Function} [options.realpathSync=fs.realpathSync]
 * @returns {{driftedServices: Array<Object>, uninterpolatedSources: Array<Object>, unmatchedServices: String[]}}
 */
export function evaluateComposeBindMountDrift({
    observedContainers = [],
    renderedBindMountsByService = {},
    recreatedServices = [],
    composeIdentity = null,
    realpathSync = fs.realpathSync
} = {}) {
    const containers            = Array.isArray(observedContainers) ? observedContainers : [];
    const recreatedSet          = new Set(Array.isArray(recreatedServices) ? recreatedServices : []);
    const driftedServices       = [];
    const uninterpolatedSources = [];
    const unmatchedServices     = [];

    for (const container of containers) {
        if (!container || typeof container !== 'object') {
            continue
        }

        const service       = String(container.service || '');
        const containerName = String(container.containerName || '');

        if (!service ||
            !renderedBindMountsByService ||
            !Object.prototype.hasOwnProperty.call(renderedBindMountsByService, service)) {
            if (service) {
                unmatchedServices.push(service)
            }

            continue
        }

        const liveMounts    = extractLiveBindMounts(container.mounts);
        const desiredMounts = Array.isArray(renderedBindMountsByService[service])
            ? renderedBindMountsByService[service]
            : [];
        const liveByTarget    = new Map();
        const desiredByTarget = new Map();
        const differences     = [];

        for (const live of liveMounts) {
            liveByTarget.set(normalizeTargetPath(live.target), live)
        }

        for (const desired of desiredMounts) {
            desiredByTarget.set(normalizeTargetPath(desired.target), desired)
        }

        for (const [normTarget, desired] of desiredByTarget.entries()) {
            const live = liveByTarget.get(normTarget);

            if (!live) {
                differences.push({
                    kind           : 'missing-in-live',
                    target         : desired.target,
                    desiredSource  : desired.source,
                    desiredReadOnly: Boolean(desired.readOnly)
                });
                continue
            }

            if (desired.interpolated !== false) {
                const liveNorm    = normalizeBindMountPath(live.source, {realpathSync});
                const desiredNorm = normalizeBindMountPath(desired.source, {realpathSync});

                if (liveNorm !== desiredNorm) {
                    differences.push({
                        kind         : 'source-mismatch',
                        target       : desired.target,
                        liveSource   : live.source,
                        desiredSource: desired.source
                    })
                }
            } else {
                uninterpolatedSources.push({
                    service,
                    target       : desired.target,
                    desiredSource: desired.source
                })
            }

            if (Boolean(live.readOnly) !== Boolean(desired.readOnly)) {
                differences.push({
                    kind           : 'read-only-mismatch',
                    target         : desired.target,
                    liveReadOnly   : Boolean(live.readOnly),
                    desiredReadOnly: Boolean(desired.readOnly)
                })
            }
        }

        for (const [normTarget, live] of liveByTarget.entries()) {
            if (!desiredByTarget.has(normTarget)) {
                differences.push({
                    kind        : 'extra-in-live',
                    target      : live.target,
                    liveSource  : live.source,
                    liveReadOnly: Boolean(live.readOnly)
                })
            }
        }

        if (differences.length > 0) {
            const identity = container.composeIdentity || composeIdentity;

            driftedServices.push({
                service,
                containerName,
                nonRecreated: !recreatedSet.has(service),
                differences,
                remediation : formatRecreateRemediation({
                    project        : identity?.project,
                    configFiles    : identity?.configFiles,
                    environmentFile: identity?.environmentFile,
                    service
                })
            })
        }
    }

    return {
        driftedServices,
        uninterpolatedSources,
        unmatchedServices
    }
}

/**
 * @summary Extracts Compose identity metadata from a container's `Config.Labels` object.
 * @param {Object|null} labels
 * @param {String} fallbackProject
 * @returns {Object|null}
 */
function extractComposeIdentityFromLabels(labels, fallbackProject) {
    if (!labels || typeof labels !== 'object' || Array.isArray(labels)) {
        return null
    }

    const configFiles = String(labels[COMPOSE_CONFIG_FILES_LABEL] || '')
        .split(',')
        .map(entry => entry.trim())
        .filter(Boolean);

    if (configFiles.length === 0) {
        return null
    }

    return {
        project        : labels[COMPOSE_PROJECT_LABEL] || fallbackProject,
        configFiles,
        workingDir     : labels[COMPOSE_WORKING_DIR_LABEL] || null,
        environmentFile: labels[COMPOSE_ENVIRONMENT_FILE_LABEL] || null
    }
}

/**
 * @summary Read-only Docker observer that lists ALL containers (running and stopped) in a Compose
 * project, inspects `.Mounts` and `.Config.Labels`, and checks whether every bind-mount host path
 * exists on disk.
 * @param {Object} [options]
 * @param {String} [options.composeProject]
 * @param {Function} [options.execFileFn=execFileAsync]
 * @param {Function} [options.pathExistsFn=fs.existsSync]
 * @param {Function} [options.realpathSync=fs.realpathSync]
 * @returns {Promise<Object>}
 */
export async function observeProjectBindMounts({
    composeProject,
    execFileFn = execFileAsync,
    pathExistsFn = fs.existsSync,
    realpathSync = fs.realpathSync
} = {}) {
    const project = typeof composeProject === 'string' ? composeProject.trim() : '';

    if (!project) {
        return {
            state           : BIND_MOUNT_CHECK_STATE.SKIPPED,
            reason          : 'compose-project-unavailable',
            containerCount  : 0,
            checkedBindCount: 0,
            missingHostPaths: [],
            containers      : []
        }
    }

    const commandOptions = {
        encoding : 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout  : 10000
    };

    try {
        const listResult = await execFileFn('docker', [
            'ps', '-a',
            '--filter', `label=${COMPOSE_PROJECT_LABEL}=${project}`,
            '--format', `{{.Names}}\t{{.Label "${COMPOSE_SERVICE_LABEL}"}}`
        ], commandOptions);

        const rows = String(listResult?.stdout ?? '')
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean);

        if (rows.length === 0) {
            return {
                state           : BIND_MOUNT_CHECK_STATE.CLEAN,
                reason          : 'no-containers-for-project',
                containerCount  : 0,
                checkedBindCount: 0,
                missingHostPaths: [],
                containers      : []
            }
        }

        const containers = [];

        let sharedIdentity = null;

        for (const row of rows) {
            const [rawName, rawService] = row.split('\t');
            const containerName         = String(rawName || '').trim();

            if (!containerName) {
                continue
            }

            const inspectResult = await execFileFn('docker', [
                'inspect', containerName,
                '--format', '{"Mounts":{{json .Mounts}},"Labels":{{json .Config.Labels}}}'
            ], commandOptions);

            const parsed = JSON.parse(String(inspectResult?.stdout ?? '').trim());

            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error(`unexpected inspect payload for container '${containerName}'`)
            }

            const identity = extractComposeIdentityFromLabels(parsed.Labels, project);

            if (identity && !sharedIdentity) {
                sharedIdentity = identity
            }

            const service = String(rawService || parsed.Labels?.[COMPOSE_SERVICE_LABEL] || containerName).trim();

            containers.push({
                service,
                containerName,
                mounts         : Array.isArray(parsed.Mounts) ? parsed.Mounts : [],
                composeIdentity: identity
            })
        }

        const evaluation = evaluateBindMountSources(containers, {
            pathExistsFn,
            realpathSync,
            composeIdentity: sharedIdentity
        });

        const hasMissing = evaluation.missingHostPaths.length > 0;

        return {
            state           : hasMissing ? BIND_MOUNT_CHECK_STATE.MISSING_HOST_PATHS : BIND_MOUNT_CHECK_STATE.CLEAN,
            reason          : hasMissing ? 'missing-host-bind-paths' : 'all-host-bind-paths-present',
            containerCount  : evaluation.containerCount,
            checkedBindCount: evaluation.checkedBindCount,
            missingHostPaths: evaluation.missingHostPaths,
            containers
        }
    } catch (error) {
        return {
            state           : BIND_MOUNT_CHECK_STATE.UNAVAILABLE,
            reason          : error?.message || 'docker-bind-mount-query-failed',
            containerCount  : 0,
            checkedBindCount: 0,
            missingHostPaths: [],
            containers      : []
        }
    }
}

/**
 * @summary Read-only Docker Compose config renderer that outputs extracted bind mounts per service,
 * falling back to `--no-interpolate` if variable substitution cannot complete without host env.
 * @param {Object} [options]
 * @param {Object|null} [options.composeIdentity=null]
 * @param {String[]} [options.composeFiles=[]]
 * @param {Function} [options.execFileFn=execFileAsync]
 * @param {Function} [options.pathExistsFn=fs.existsSync]
 * @returns {Promise<{ok: Boolean, bindMountsByService: Object|null, interpolated: Boolean, error: String|null}>}
 */
export async function renderComposeBindMounts({
    composeIdentity = null,
    composeFiles = [],
    execFileFn = execFileAsync,
    pathExistsFn = fs.existsSync
} = {}) {
    const rawFiles = composeIdentity?.configFiles?.length ? composeIdentity.configFiles : composeFiles;
    const files    = (Array.isArray(rawFiles) ? rawFiles : []).filter(file => typeof file === 'string' && file.trim());

    if (files.length === 0) {
        return {
            ok                 : false,
            bindMountsByService: null,
            interpolated       : false,
            error              : 'no compose files available to render'
        }
    }

    const workingDir     = composeIdentity?.workingDir || null;
    const envFile        = composeIdentity?.environmentFile || null;
    const commandOptions = {
        encoding : 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout  : 10000
    };
    const baseArgs = [
        'compose',
        '--profile', '*',
        ...(workingDir ? ['--project-directory', workingDir] : []),
        ...(envFile && pathExistsFn(envFile) ? ['--env-file', envFile] : []),
        ...files.flatMap(file => ['-f', file]),
        'config'
    ];

    try {
        const result = await execFileFn('docker', [...baseArgs, '--format', 'json'], commandOptions);
        const parsed = JSON.parse(String(result?.stdout ?? '').trim());

        return {
            ok                 : true,
            bindMountsByService: extractRenderedComposeBindMounts(parsed, {workingDir}),
            interpolated       : true,
            error              : null
        }
    } catch (firstError) {
        try {
            const fallbackResult = await execFileFn(
                'docker',
                [...baseArgs, '--no-interpolate', '--format', 'json'],
                commandOptions
            );
            const parsed = JSON.parse(String(fallbackResult?.stdout ?? '').trim());

            return {
                ok                 : true,
                bindMountsByService: extractRenderedComposeBindMounts(parsed, {workingDir}),
                interpolated       : false,
                error              : null
            }
        } catch (retryError) {
            return {
                ok                 : false,
                bindMountsByService: null,
                interpolated       : false,
                error              : retryError?.message || firstError?.message || 'docker compose config failed'
            }
        }
    }
}
