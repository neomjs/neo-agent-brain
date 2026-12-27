import {execFile}  from 'node:child_process';
import {existsSync} from 'node:fs';
import path         from 'node:path';
import {promisify}  from 'node:util';

/**
 * @module ai/scripts/maintenance/bindMountDrift
 * @summary Read-only detection of missing bind-mount host paths and live-vs-rendered Compose
 * mount drift across every container in a Compose project.
 *
 * ## Why this exists
 *
 * A container keeps running on a deleted host inode after its bind source disappears: a deploy
 * moved `deploy/cloud/Caddyfile.local-agent-os` to `deploy/cloud/ingress-local/Caddyfile`, but the
 * ingress container was never recreated, so it kept serving the deleted Nov 15 inode for 19 days
 * while every healthcheck reported green. The next reboot then failed with exit 127.
 *
 * Static Compose specs verify the checked-in YAML and `migrateDeployment.mjs` verifies
 * `/app/.neo-revision` on Neo-built services, but neither observes the live `.Mounts` of every
 * container in the project — including non-recreated services such as `ingress` and `chroma`.
 *
 * Every Docker call here is metadata-only (`ps`, `inspect`, `compose config`); this module never
 * creates, starts, stops, removes, recreates or execs a container.
 */

const execFileAsync = promisify(execFile);

/**
 * Docker-internal bind mounts every container carries. Their sources live under the daemon's
 * root-only data directory, so a non-root operator cannot `stat` them; treating them as missing
 * would flag every healthy container. Secrets are mounted under `/run/secrets` by Compose and are
 * not part of the rendered `volumes` contract.
 * @type {Set<String>}
 */
const IGNORED_BIND_TARGETS = new Set(['/etc/hosts', '/etc/hostname', '/etc/resolv.conf']);

/**
 * @summary Whether a Docker inspect mount is a user-declared bind mount worth checking.
 * @param {Object} mount Raw `docker inspect` `.Mounts[]` entry.
 * @returns {Boolean}
 */
function isRelevantBindMount(mount) {
    if (mount?.Type !== 'bind') {
        return false
    }

    const target = typeof mount.Destination === 'string' ? mount.Destination : '';

    if (!target || IGNORED_BIND_TARGETS.has(target) || target.startsWith('/run/secrets/')) {
        return false
    }

    return typeof mount.Source === 'string' && mount.Source.length > 0
}

/**
 * @summary Normalizes one `docker inspect` container record to the fields this check needs.
 * @param {Object} container Raw `docker inspect` container object.
 * @returns {{name: String, service: String|null, mounts: Object[]}}
 */
function normalizeContainer(container) {
    const labels  = container?.Config?.Labels && typeof container.Config.Labels === 'object'
              ? container.Config.Labels
              : {},
          service = typeof labels['com.docker.compose.service'] === 'string' && labels['com.docker.compose.service']
              ? labels['com.docker.compose.service']
              : null,
          name    = typeof container?.Name === 'string' && container.Name
              ? container.Name.replace(/^\//, '')
              : typeof container?.Id === 'string' && container.Id
                  ? container.Id.slice(0, 12)
                  : '<unknown>';

    return {
        name,
        service,
        mounts: (Array.isArray(container?.Mounts) ? container.Mounts : [])
            .filter(isRelevantBindMount)
            .map(mount => ({
                source  : mount.Source,
                target  : mount.Destination,
                readOnly: mount.RW === false
            }))
    }
}

/**
 * @summary Builds the operator remediation command for one service.
 * @param {String[]} composeArgs Compose flags such as `['-f', 'a.yml', '-p', 'project']`.
 * @param {String} service Service name.
 * @returns {String}
 */
function buildRecreateCommand(composeArgs, service) {
    return ['docker', 'compose', ...composeArgs, 'up', '-d', '--no-deps', '--force-recreate', service].join(' ')
}

/**
 * @summary Pure evaluator: flags bind mounts whose host source is absent and, when a rendered
 * Compose profile is supplied, non-recreated services whose live bind mounts diverge from it.
 *
 * @param {Object}   options
 * @param {Object[]} [options.containers=[]] Parsed `docker inspect` container records.
 * @param {Object|null} [options.renderedMountsByService=null] Service name → rendered bind mounts
 *                                              (`{source, target, readOnly}`) from `docker compose config`.
 * @param {String[]} [options.recreatedServices=[]] Services the declared action will recreate; drift
 *                                              on these is expected to be repaired by that action.
 * @param {Function} [options.pathExists=existsSync] Host path existence seam.
 * @param {String[]} [options.composeArgs=[]] Compose flags used in remediation commands.
 * @returns {Object[]} Findings, each `{kind, container, service, ...}`.
 */
export function evaluateBindMountDrift({
    containers = [],
    renderedMountsByService = null,
    recreatedServices = [],
    pathExists = existsSync,
    composeArgs = []
} = {}) {
    const findings  = [],
          recreated = new Set(Array.isArray(recreatedServices) ? recreatedServices : []),
          args      = Array.isArray(composeArgs) ? composeArgs : [];

    for (const container of Array.isArray(containers) ? containers : []) {
        const normalized = normalizeContainer(container);

        for (const mount of normalized.mounts) {
            let exists = false;

            try {
                exists = pathExists(mount.source) === true
            } catch {
                exists = false
            }

            if (!exists) {
                findings.push({
                    kind       : 'missing-host-bind-source',
                    container  : normalized.name,
                    service    : normalized.service,
                    source     : mount.source,
                    target     : mount.target,
                    remediation: normalized.service ? buildRecreateCommand(args, normalized.service) : null
                })
            }
        }

        if (!renderedMountsByService || !normalized.service || recreated.has(normalized.service)) {
            continue
        }

        const rendered = renderedMountsByService[normalized.service];

        if (!Array.isArray(rendered)) {
            continue
        }

        const liveByTarget     = new Map(normalized.mounts.map(mount => [mount.target, mount])),
              renderedByTarget = new Map(
                  rendered
                      .filter(mount => mount && typeof mount.target === 'string'
                          && !IGNORED_BIND_TARGETS.has(mount.target)
                          && !mount.target.startsWith('/run/secrets/'))
                      .map(mount => [mount.target, mount])
              ),
              differences    = [];

        for (const [target, expected] of renderedByTarget) {
            const live = liveByTarget.get(target);

            if (!live) {
                differences.push({
                    kind          : 'missing-live-mount',
                    target,
                    renderedSource: expected.source
                });
                continue
            }

            if (path.resolve(live.source) !== path.resolve(String(expected.source))) {
                differences.push({
                    kind          : 'source-mismatch',
                    target,
                    liveSource    : live.source,
                    renderedSource: expected.source
                })
            }

            if (Boolean(live.readOnly) !== Boolean(expected.readOnly)) {
                differences.push({
                    kind           : 'read-only-mismatch',
                    target,
                    liveReadOnly   : Boolean(live.readOnly),
                    renderedReadOnly: Boolean(expected.readOnly)
                })
            }
        }

        for (const [target, live] of liveByTarget) {
            if (!renderedByTarget.has(target)) {
                differences.push({
                    kind      : 'unexpected-live-mount',
                    target,
                    liveSource: live.source
                })
            }
        }

        if (differences.length > 0) {
            findings.push({
                kind       : 'bind-mount-drift',
                container  : normalized.name,
                service    : normalized.service,
                differences,
                remediation: buildRecreateCommand(args, normalized.service)
            })
        }
    }

    return findings
}

/**
 * @summary Extracts bind mounts per service from a rendered `docker compose config --format json`
 * document. Secrets are excluded because Compose mounts them under `/run/secrets`, which the
 * evaluator ignores on both sides.
 * @param {Object} document Parsed Compose config JSON.
 * @returns {Object<String, Object[]>} Service name → rendered bind mounts.
 */
export function parseRenderedComposeBindMounts(document) {
    const services = document?.services,
          result   = {};

    if (!services || typeof services !== 'object') {
        return result
    }

    for (const [serviceName, service] of Object.entries(services)) {
        const mounts = [];

        for (const volume of Array.isArray(service?.volumes) ? service.volumes : []) {
            if (volume?.type !== 'bind' || typeof volume.source !== 'string' || typeof volume.target !== 'string') {
                continue
            }

            if (IGNORED_BIND_TARGETS.has(volume.target) || volume.target.startsWith('/run/secrets/')) {
                continue
            }

            mounts.push({
                source  : path.resolve(volume.source),
                target  : volume.target,
                readOnly: Boolean(volume.read_only)
            })
        }

        result[serviceName] = mounts
    }

    return result
}

/**
 * @summary Read-only observer: lists every container in the Compose project (including non-Neo
 * services such as `ingress` and `chroma`) and inspects their `.Mounts`.
 * @param {Object}   options
 * @param {String}   options.composeProject Compose project label.
 * @param {Function} [options.execFileFn=execFileAsync] Injectable command runner.
 * @returns {Promise<{containers: Object[], error: String|null}>}
 */
export async function observeProjectBindMounts({composeProject, execFileFn = execFileAsync} = {}) {
    const project = typeof composeProject === 'string' ? composeProject.trim() : '';

    if (!project) {
        return {containers: [], error: 'compose-project-unavailable'}
    }

    const commandOptions = {
        encoding : 'utf8',
        maxBuffer: 32 * 1024 * 1024
    };

    try {
        const listResult = await execFileFn('docker', [
                  'ps', '-a', '-q',
                  '--filter', `label=com.docker.compose.project=${project}`
              ], commandOptions),
              ids = String(listResult?.stdout ?? '')
                  .split(/\r?\n/)
                  .map(entry => entry.trim())
                  .filter(Boolean);

        if (ids.length === 0) {
            return {containers: [], error: null}
        }

        const inspectResult = await execFileFn('docker', ['inspect', ...ids], commandOptions),
              parsed        = JSON.parse(String(inspectResult?.stdout ?? ''));

        if (!Array.isArray(parsed)) {
            return {containers: [], error: 'docker inspect did not return a JSON array'}
        }

        return {
            containers: parsed.filter(container => {
                const oneOff = container?.Config?.Labels?.['com.docker.compose.oneoff'];

                return !(typeof oneOff === 'string' && oneOff.trim().toLowerCase() === 'true')
            }),
            error: null
        }
    } catch (error) {
        return {containers: [], error: error?.message || String(error)}
    }
}

/**
 * @summary Read-only renderer: asks Compose for the resolved bind mounts of every service in the
 * selected profile, including services behind profiles (`--profile '*'`).
 * @param {Object}   options
 * @param {String[]} options.composeFiles Ordered Compose file paths.
 * @param {String}   [options.composeProject] Compose project name.
 * @param {String}   [options.cwd] Working directory for repo-relative Compose paths.
 * @param {Function} [options.execFileFn=execFileAsync] Injectable command runner.
 * @returns {Promise<{mountsByService: Object|null, error: String|null}>}
 */
export async function renderComposeBindMounts({composeFiles, composeProject, cwd, execFileFn = execFileAsync} = {}) {
    if (!Array.isArray(composeFiles) || composeFiles.length === 0) {
        return {mountsByService: null, error: 'compose-files-unavailable'}
    }

    const args = ['compose'];

    for (const file of composeFiles) {
        args.push('-f', file)
    }

    if (typeof composeProject === 'string' && composeProject.trim()) {
        args.push('-p', composeProject.trim())
    }

    args.push('--profile', '*', 'config', '--format', 'json');

    try {
        const result = await execFileFn('docker', args, {
            encoding : 'utf8',
            maxBuffer: 32 * 1024 * 1024,
            ...(cwd ? {cwd} : {})
        });

        return {
            mountsByService: parseRenderedComposeBindMounts(JSON.parse(String(result?.stdout ?? ''))),
            error          : null
        }
    } catch (error) {
        return {mountsByService: null, error: error?.message || String(error)}
    }
}

/**
 * @summary Collects bind-mount findings for a Compose project: missing host sources for every
 * container, plus live-vs-rendered drift for non-recreated services when the rendered profile is
 * available. Read-only; failures become unchecked notes rather than mutations.
 * @param {Object}   options
 * @param {String}   options.composeProject Compose project name.
 * @param {String[]} [options.composeFiles=null] Ordered Compose files for the rendered profile.
 * @param {String[]} [options.recreatedServices=[]] Services the declared action will recreate.
 * @param {Function} [options.execFileFn=execFileAsync] Injectable command runner.
 * @param {Function} [options.pathExists=existsSync] Host path existence seam.
 * @param {String[]} [options.composeArgs=null] Compose flags for remediation commands.
 * @param {String}   [options.cwd] Working directory for repo-relative Compose paths.
 * @returns {Promise<{findings: Object[], uncheckedNotes: String[], containerCount: Number, observationError: String|null, renderedError: String|null}>}
 */
export async function collectProjectBindMountFindings({
    composeProject,
    composeFiles = null,
    recreatedServices = [],
    execFileFn = execFileAsync,
    pathExists = existsSync,
    composeArgs = null,
    cwd
} = {}) {
    const observation    = await observeProjectBindMounts({composeProject, execFileFn}),
          uncheckedNotes = [];

    if (observation.error) {
        uncheckedNotes.push(`bind-mount host-path check: NOT evaluated — ${observation.error}`);

        return {
            findings        : [],
            uncheckedNotes,
            containerCount  : 0,
            observationError: observation.error,
            renderedError   : null
        }
    }

    let renderedMountsByService = null,
        renderedError           = null;

    if (Array.isArray(composeFiles) && composeFiles.length > 0) {
        const rendered = await renderComposeBindMounts({composeFiles, composeProject, cwd, execFileFn});

        renderedMountsByService = rendered.mountsByService;
        renderedError           = rendered.error;

        if (renderedError) {
            uncheckedNotes.push(`bind-mount drift: NOT evaluated — ${renderedError}`)
        }
    }

    const resolvedComposeArgs = Array.isArray(composeArgs)
        ? composeArgs
        : [
            ...(Array.isArray(composeFiles) ? composeFiles.flatMap(file => ['-f', file]) : []),
            ...(typeof composeProject === 'string' && composeProject.trim() ? ['-p', composeProject.trim()] : [])
        ];

    return {
        findings: evaluateBindMountDrift({
            containers             : observation.containers,
            renderedMountsByService,
            recreatedServices,
            pathExists,
            composeArgs: resolvedComposeArgs
        }),
        uncheckedNotes,
        containerCount  : observation.containers.length,
        observationError: null,
        renderedError
    }
}
