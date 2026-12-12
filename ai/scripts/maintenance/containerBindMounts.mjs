import fs             from 'node:fs';
import path           from 'node:path';
import {execFile}     from 'node:child_process';
import {promisify}    from 'node:util';

/**
 * @module ai/scripts/maintenance/containerBindMounts
 * @summary Read-only evaluator and Docker metadata observer for container bind mounts across a
 * Compose project: detects missing host bind-mount source paths (deleted-inode reboot outages such
 * as #1794/#1798) and live-versus-rendered Compose mount drift on non-recreated services (`ingress`,
 * `chroma`, etc.).
 *
 * ## Neo-free on purpose
 *
 * Shared by both `redeployPreflight.mjs` and the Neo-free `migrateDeployment.mjs`, so this module
 * imports neither Neo nor `AiConfig`. Every Docker call here is strictly read-only metadata
 * inspection (`docker ps -a`, `docker inspect`, `docker compose ... config --format json`); no
 * container lifecycle or exec command is ever invoked.
 */

const
    COMPOSE_PROJECT_LABEL = 'com.docker.compose.project',
    COMPOSE_SERVICE_LABEL = 'com.docker.compose.service',
    execFileAsync         = promisify(execFile);

/**
 * Tri-state / diagnostic outcomes for the read-only bind-mount observer.
 * @type {Object}
 */
export const BIND_MOUNT_PROBE_STATE = Object.freeze({
    CLEAN             : 'clean',
    MISSING_HOST_PATHS: 'missing-host-paths',
    NO_CONTAINERS     : 'no-containers',
    SKIPPED           : 'skipped',
    UNAVAILABLE       : 'unavailable'
});

/**
 * @summary Normalizes a container mount destination path for stable set comparisons.
 * @param {String} target Container path.
 * @returns {String}
 */
function normalizeContainerPath(target) {
    if (typeof target !== 'string') {
        return ''
    }

    const trimmed = target.trim();

    if (!trimmed) {
        return ''
    }

    return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
}

/**
 * @summary Normalizes a host bind source path, collapsing symlinks when the path exists on disk
 * (e.g. macOS `/var` -> `/private/var`) so live container mounts and rendered Compose mounts match.
 * @param {String} source Host source path.
 * @param {Object} [options]
 * @param {Function|null} [options.realpathSync=null] Optional `fs.realpathSync` seam.
 * @returns {String}
 */
function normalizeHostPath(source, {realpathSync = null} = {}) {
    if (typeof source !== 'string') {
        return ''
    }

    const trimmed = source.trim();

    if (!trimmed) {
        return ''
    }

    const resolved = path.resolve(trimmed);

    if (typeof realpathSync === 'function') {
        try {
            return realpathSync(resolved)
        } catch {
            // Missing or unreadable host path stays at its resolved lexical path.
        }
    }

    return resolved
}

/**
 * @summary Extracts normalized bind mounts from a Docker `inspect` `.Mounts` array (or already
 * normalized mount entries).
 * @param {Object[]} mounts Raw Docker `.Mounts` array or normalized entries.
 * @returns {Array<{source: String, destination: String, readOnly: Boolean}>}
 */
export function extractBindMountsFromInspect(mounts) {
    if (!Array.isArray(mounts)) {
        return []
    }

    const result = [];

    for (const mount of mounts) {
        if (!mount || typeof mount !== 'object') {
            continue
        }

        const type = mount.Type ?? mount.type ?? (typeof mount.source === 'string' && typeof mount.destination === 'string' ? 'bind' : null);

        if (type !== 'bind') {
            continue
        }

        const source      = typeof (mount.Source ?? mount.source) === 'string' ? (mount.Source ?? mount.source).trim() : '',
              destination = normalizeContainerPath(mount.Destination ?? mount.destination ?? mount.target);

        if (!source || !destination) {
            continue
        }

        const readOnly = typeof mount.RW === 'boolean'
            ? !mount.RW
            : Boolean(mount.readOnly ?? mount.read_only);

        result.push({source, destination, readOnly})
    }

    return result
}

/**
 * @summary Formats the targeted, non-destructive Compose recreate command for a single drifted service.
 * @param {String} service Compose service name.
 * @param {Object|null} [composeIdentity=null] `{project, configFiles}` discovered from the plane.
 * @returns {String}
 */
export function formatRecreateServiceCommand(service, composeIdentity = null) {
    const parts = ['docker', 'compose'];

    if (composeIdentity?.project) {
        parts.push('-p', composeIdentity.project)
    }

    if (Array.isArray(composeIdentity?.configFiles)) {
        composeIdentity.configFiles.forEach(file => {
            if (typeof file === 'string' && file.trim()) {
                parts.push('-f', file.trim())
            }
        })
    }

    parts.push('up', '-d', '--no-deps', '--force-recreate', service);

    return parts.join(' ')
}

/**
 * @summary Pure evaluator: checks every bind mount across all observed containers in a Compose
 * project for host `Source` paths that no longer exist on disk.
 * @param {Array<{containerName: String, service: String, mounts: Object[]}>} containers
 * @param {Object} [options]
 * @param {Object|null} [options.composeIdentity=null] Optional Compose identity for remediation commands.
 * @param {Function} [options.existsSync=fs.existsSync] Host filesystem existence seam.
 * @returns {{clean: Boolean, checkedContainers: Number, checkedBindMounts: Number, missing: Object[]}}
 */
export function evaluateMissingBindMountSources(containers, {composeIdentity = null, existsSync = fs.existsSync} = {}) {
    const list    = Array.isArray(containers) ? containers : [],
          missing = [];

    let checkedBindMounts = 0;

    for (const container of list) {
        if (!container || typeof container !== 'object') {
            continue
        }

        const containerName = String(container.containerName ?? '').replace(/^\/+/, ''),
              service       = String(container.service ?? ''),
              binds         = extractBindMountsFromInspect(container.mounts);

        for (const bind of binds) {
            checkedBindMounts++;

            if (!existsSync(bind.source)) {
                missing.push({
                    containerName,
                    service,
                    source         : bind.source,
                    destination    : bind.destination,
                    readOnly       : bind.readOnly,
                    recreateCommand: service ? formatRecreateServiceCommand(service, composeIdentity) : null
                })
            }
        }
    }

    return {
        clean            : missing.length === 0,
        checkedContainers: list.length,
        checkedBindMounts,
        missing
    }
}

/**
 * @summary Extracts rendered per-service bind mounts from `docker compose ... config --format json`
 * output, including file-backed Compose `secrets` (which Docker mounts as read-only bind mounts
 * under `/run/secrets/<target>`).
 * @param {Object} composeConfig Parsed JSON output from `docker compose config --format json`.
 * @returns {Object<String, Array<{source: String, destination: String, readOnly: Boolean}>>}
 */
export function extractRenderedBindMounts(composeConfig) {
    const services      = composeConfig?.services,
          topSecrets    = composeConfig?.secrets || {},
          bindsByService = {};

    if (!services || typeof services !== 'object') {
        return bindsByService
    }

    for (const [service, serviceConfig] of Object.entries(services)) {
        if (!serviceConfig || typeof serviceConfig !== 'object') {
            continue
        }

        const mounts = [];

        for (const volume of Array.isArray(serviceConfig.volumes) ? serviceConfig.volumes : []) {
            if (!volume || typeof volume !== 'object' || volume.type !== 'bind') {
                continue
            }

            const source      = typeof volume.source === 'string' ? volume.source.trim() : '',
                  destination = normalizeContainerPath(volume.target);

            if (source && destination) {
                mounts.push({source, destination, readOnly: Boolean(volume.read_only)})
            }
        }

        for (const secretRef of Array.isArray(serviceConfig.secrets) ? serviceConfig.secrets : []) {
            const secretName = typeof secretRef === 'string' ? secretRef : secretRef?.source,
                  secretDef  = secretName ? topSecrets[secretName] : null,
                  fileSource = typeof secretDef?.file === 'string' ? secretDef.file.trim() : '';

            if (!fileSource) {
                continue
            }

            const rawTarget   = typeof secretRef === 'object' && typeof secretRef?.target === 'string' && secretRef.target.trim()
                      ? secretRef.target.trim()
                      : secretName,
                  destination = normalizeContainerPath(rawTarget.startsWith('/') ? rawTarget : `/run/secrets/${rawTarget}`);

            mounts.push({source: fileSource, destination, readOnly: true})
        }

        bindsByService[service] = mounts
    }

    return bindsByService
}

/**
 * @summary Formats one mount entry concisely for operator diagnostics.
 * @param {{source: String, destination: String, readOnly: Boolean}} mount
 * @returns {String}
 */
function formatMountSpec(mount) {
    return `${mount.source}:${mount.destination}${mount.readOnly ? ':ro' : ':rw'}`
}

/**
 * @summary Pure evaluator: checks all observed containers for missing host bind paths and compares
 * non-recreated project services' live bind mounts against the rendered Compose profile.
 * @param {Object} [options]
 * @param {Array<{containerName: String, service: String, mounts: Object[]}>} [options.observedContainers=[]]
 * @param {Object<String, Object[]>|null} [options.renderedByService=null] Output of {@link extractRenderedBindMounts}.
 * @param {Set<String>|String[]|null} [options.recreatedServices=null] Services recreated by a routine deploy;
 *                                                                      when provided, drift checks focus on services
 *                                                                      outside this set (e.g. `ingress`, `chroma`).
 * @param {Object|null} [options.composeIdentity=null] `{project, configFiles}` for remediation commands.
 * @param {Function} [options.existsSync=fs.existsSync] Host filesystem existence seam.
 * @param {Function|null} [options.realpathSync=fs.realpathSync] Host symlink canonicalization seam.
 * @returns {{clean: Boolean, checkedContainers: Number, checkedBindMounts: Number, missing: Object[], drift: Object[]}}
 */
export function evaluateBindMountDrift({
    observedContainers = [],
    renderedByService  = null,
    recreatedServices  = null,
    composeIdentity    = null,
    existsSync         = fs.existsSync,
    realpathSync       = fs.realpathSync
} = {}) {
    const missingReport = evaluateMissingBindMountSources(observedContainers, {composeIdentity, existsSync}),
          recreatedSet  = recreatedServices instanceof Set
              ? recreatedServices
              : (Array.isArray(recreatedServices) ? new Set(recreatedServices) : null),
          drift         = [];

    if (renderedByService && typeof renderedByService === 'object') {
        const canonicalKey = mount => {
            const source      = normalizeHostPath(mount.source, {realpathSync}),
                  destination = normalizeContainerPath(mount.destination);

            return `${destination}\0${source}\0${mount.readOnly ? 'ro' : 'rw'}`
        };

        for (const container of Array.isArray(observedContainers) ? observedContainers : []) {
            const service = String(container?.service ?? '');

            if (!service || !Object.prototype.hasOwnProperty.call(renderedByService, service)) {
                continue
            }

            if (recreatedSet && recreatedSet.has(service)) {
                continue
            }

            const containerName = String(container.containerName ?? '').replace(/^\/+/, ''),
                  liveBinds     = extractBindMountsFromInspect(container.mounts),
                  renderedBinds = extractBindMountsFromInspect(renderedByService[service]),
                  liveByKey     = new Map(liveBinds.map(mount => [canonicalKey(mount), mount])),
                  renderedByKey = new Map(renderedBinds.map(mount => [canonicalKey(mount), mount])),
                  extraInLive   = [...liveByKey.entries()]
                      .filter(([key]) => !renderedByKey.has(key))
                      .map(([, mount]) => mount),
                  missingFromLive = [...renderedByKey.entries()]
                      .filter(([key]) => !liveByKey.has(key))
                      .map(([, mount]) => mount);

            if (extraInLive.length > 0 || missingFromLive.length > 0) {
                const detailParts = [];

                if (extraInLive.length > 0) {
                    detailParts.push(`live has unexpected [${extraInLive.map(formatMountSpec).join(', ')}]`)
                }
                if (missingFromLive.length > 0) {
                    detailParts.push(`profile expects [${missingFromLive.map(formatMountSpec).join(', ')}]`)
                }

                drift.push({
                    containerName,
                    service,
                    extraInLive,
                    missingFromLive,
                    summary        : detailParts.join('; '),
                    recreateCommand: formatRecreateServiceCommand(service, composeIdentity)
                })
            }
        }
    }

    return {
        clean            : missingReport.missing.length === 0 && drift.length === 0,
        checkedContainers: missingReport.checkedContainers,
        checkedBindMounts: missingReport.checkedBindMounts,
        missing          : missingReport.missing,
        drift
    }
}

/**
 * @summary Read-only Docker observer: inspects all containers (running or stopped) belonging to a
 * Compose project and reports any bind mount whose host `Source` path is absent on disk.
 * @param {Object} [options]
 * @param {String} [options.composeProject] Compose project label value.
 * @param {Function} [options.execFileFn=execFileAsync] Promise-based `execFile` seam.
 * @param {Function} [options.existsSync=fs.existsSync] Host filesystem existence seam.
 * @returns {Promise<Object>}
 */
export async function observeProjectContainerBindMounts({
    composeProject,
    execFileFn = execFileAsync,
    existsSync = fs.existsSync
} = {}) {
    const project = typeof composeProject === 'string' ? composeProject.trim() : '';

    if (!project) {
        return {
            checkedBindMounts: 0,
            checkedContainers: 0,
            containers       : [],
            missing          : [],
            reason           : 'compose-project-unavailable',
            state            : BIND_MOUNT_PROBE_STATE.SKIPPED
        }
    }

    const commandOptions = {
        encoding : 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        timeout  : 5000
    };

    try {
        const listResult = await execFileFn('docker', [
                  'ps', '-a',
                  '--filter', `label=${COMPOSE_PROJECT_LABEL}=${project}`,
                  '--format', '{{.Names}}'
              ], commandOptions),
              containerNames = String(listResult.stdout ?? '')
                  .split(/\r?\n/)
                  .map(name => name.trim())
                  .filter(Boolean);

        if (containerNames.length === 0) {
            return {
                checkedBindMounts: 0,
                checkedContainers: 0,
                containers       : [],
                missing          : [],
                reason           : 'no-project-containers',
                state            : BIND_MOUNT_PROBE_STATE.NO_CONTAINERS
            }
        }

        const inspectResult = await execFileFn('docker', ['inspect', ...containerNames], commandOptions);

        let inspected;

        try {
            inspected = JSON.parse(String(inspectResult.stdout ?? '').trim())
        } catch {
            return {
                checkedBindMounts: 0,
                checkedContainers: 0,
                containers       : [],
                missing          : [],
                reason           : 'container-inspect-malformed',
                state            : BIND_MOUNT_PROBE_STATE.UNAVAILABLE
            }
        }

        if (!Array.isArray(inspected)) {
            return {
                checkedBindMounts: 0,
                checkedContainers: 0,
                containers       : [],
                missing          : [],
                reason           : 'container-inspect-malformed',
                state            : BIND_MOUNT_PROBE_STATE.UNAVAILABLE
            }
        }

        const containers = inspected.map(item => ({
                  containerName: String(item?.Name ?? '').replace(/^\/+/, ''),
                  service      : String(item?.Config?.Labels?.[COMPOSE_SERVICE_LABEL] ?? ''),
                  mounts       : extractBindMountsFromInspect(item?.Mounts)
              })),
              firstLabels     = inspected.find(item => item?.Config?.Labels?.['com.docker.compose.project.config_files'])?.Config?.Labels || {},
              configFiles     = String(firstLabels['com.docker.compose.project.config_files'] ?? '')
                  .split(',').map(entry => entry.trim()).filter(Boolean),
              composeIdentity = {project, configFiles},
              evaluated       = evaluateMissingBindMountSources(containers, {composeIdentity, existsSync});

        return {
            checkedBindMounts: evaluated.checkedBindMounts,
            checkedContainers: evaluated.checkedContainers,
            containers,
            missing          : evaluated.missing,
            reason           : evaluated.missing.length > 0 ? 'missing-bind-mount-host-paths' : 'all-bind-mount-host-paths-present',
            state            : evaluated.missing.length > 0
                ? BIND_MOUNT_PROBE_STATE.MISSING_HOST_PATHS
                : BIND_MOUNT_PROBE_STATE.CLEAN
        }
    } catch (error) {
        return {
            checkedBindMounts: 0,
            checkedContainers: 0,
            containers       : [],
            errorCode        : error && typeof error.code === 'string' ? error.code : null,
            missing          : [],
            reason           : 'docker-container-query-failed',
            state            : BIND_MOUNT_PROBE_STATE.UNAVAILABLE
        }
    }
}

/**
 * @summary Read-only Compose config renderer: asks `docker compose ... config --format json` for
 * the effective per-service bind mounts across all declared profiles without mutating containers.
 * @param {Object} options
 * @param {String[]} options.composeFiles Ordered Compose file paths.
 * @param {String|null} [options.project=null] Compose project name.
 * @param {String|null} [options.workingDir=null] Optional Compose project working directory.
 * @param {String|null} [options.envFile=null] Optional env file path.
 * @param {Function} [options.execFileFn=execFileAsync] Promise-based `execFile` seam.
 * @returns {Promise<{renderedByService: Object|null, error: String|null}>}
 */
export async function renderComposeBindMounts({
    composeFiles = [],
    project      = null,
    workingDir   = null,
    envFile      = null,
    execFileFn   = execFileAsync
} = {}) {
    const files = Array.isArray(composeFiles) ? composeFiles.filter(file => typeof file === 'string' && file.trim()) : [];

    if (files.length === 0) {
        return {renderedByService: null, error: 'no Compose files available to render'}
    }

    const args = ['compose'];

    if (project) {
        args.push('-p', project)
    }
    if (envFile) {
        args.push('--env-file', envFile)
    }
    files.forEach(file => args.push('-f', file));
    args.push('--profile', '*', 'config', '--format', 'json');

    try {
        const result = await execFileFn('docker', args, {
                  cwd      : workingDir || path.dirname(files[0]),
                  encoding : 'utf8',
                  maxBuffer: 8 * 1024 * 1024,
                  timeout  : 10000
              }),
              parsed = JSON.parse(String(result.stdout ?? '').trim());

        return {renderedByService: extractRenderedBindMounts(parsed), error: null}
    } catch (error) {
        const detail = (error?.stderr || error?.message || 'docker compose config failed').trim();

        return {renderedByService: null, error: detail}
    }
}
