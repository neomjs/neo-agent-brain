import {execFile}  from 'node:child_process';
import {promisify} from 'node:util';

/**
 * @module ai/services/fleet/primaryStoreVolume
 * @summary Observes whether a plane's Memory Core primary store exists, from Docker's volume metadata
 * alone. `docker compose up` creates that volume and a stopped plane keeps it, so only its measured
 * absence proves a first install: the redeploy preflight gates `--initialize` on it, and setup gates
 * the implied empty founding seed on it. Nothing here starts, execs or mounts a container.
 */

const
    COMPOSE_PROJECT_LABEL = 'com.docker.compose.project',
    COMPOSE_VOLUME_LABEL  = 'com.docker.compose.volume',
    execFileAsync         = promisify(execFile);

/**
 * Compose volume key that carries the Memory Core primary store.
 * @type {String}
 */
export const PRIMARY_STORE_VOLUME_NAME = 'shared-sqlite-data';

/**
 * Tri-state result for the read-only Docker-plane observation. Only `ABSENT` can authorize a
 * genuine first initialization; every unmeasurable or ambiguous result stays `UNKNOWN`.
 * @type {Object}
 */
export const PRIMARY_VOLUME_STATE = Object.freeze({
    ABSENT : 'absent',
    PRESENT: 'present',
    UNKNOWN: 'unknown'
});

/**
 * @summary Observes the Compose primary-store volume using read-only Docker metadata operations.
 *
 * The lookup first narrows by BOTH canonical Compose labels, then inspects the single match and
 * verifies those labels exactly. Zero matches is a measured absence for the declared project.
 * Multiple matches, malformed labels, command failures, and missing project identity remain unknown
 * and can never authorize initialization.
 *
 * @param {Object} [options]
 * @param {String} [options.composeProject] Expected Compose project label.
 * @param {Function} [options.execFileFn=execFileAsync] Promise-based `execFile` seam; setup passes its host's `run`.
 * @returns {Promise<Object>} Tri-state observation with bounded audit metadata.
 */
export async function observePrimaryStoreVolume({composeProject, execFileFn = execFileAsync} = {}) {
    const project = typeof composeProject === 'string' ? composeProject.trim() : '';

    if (!project) {
        return {
            state : PRIMARY_VOLUME_STATE.UNKNOWN,
            reason: 'compose-project-unavailable'
        }
    }

    const commandOptions = {
        encoding : 'utf8',
        maxBuffer: 64 * 1024,
        timeout  : 5000
    };

    try {
        const listResult = await execFileFn('docker', [
                  'volume',
                  'ls',
                  '--quiet',
                  '--filter',
                  `label=${COMPOSE_PROJECT_LABEL}=${project}`,
                  '--filter',
                  `label=${COMPOSE_VOLUME_LABEL}=${PRIMARY_STORE_VOLUME_NAME}`
              ], commandOptions),
              matches = String(listResult.stdout ?? '')
                  .split(/\r?\n/)
                  .map(item => item.trim())
                  .filter(Boolean);

        if (matches.length === 0) {
            return {
                matchCount: 0,
                reason    : 'volume-not-found',
                state     : PRIMARY_VOLUME_STATE.ABSENT
            }
        }

        if (matches.length !== 1) {
            return {
                matchCount: matches.length,
                reason    : 'volume-match-ambiguous',
                state     : PRIMARY_VOLUME_STATE.UNKNOWN
            }
        }

        const volumeName    = matches[0],
              inspectResult = await execFileFn('docker', [
                  'volume',
                  'inspect',
                  '--format',
                  '{{json .Labels}}',
                  volumeName
              ], commandOptions);

        let labels;

        try {
            labels = JSON.parse(String(inspectResult.stdout ?? '').trim())
        } catch {
            return {
                matchCount: 1,
                reason    : 'volume-labels-malformed',
                state     : PRIMARY_VOLUME_STATE.UNKNOWN,
                volumeName
            }
        }

        if (!labels || Array.isArray(labels) || typeof labels !== 'object') {
            return {
                matchCount: 1,
                reason    : 'volume-labels-malformed',
                state     : PRIMARY_VOLUME_STATE.UNKNOWN,
                volumeName
            }
        }

        if (labels[COMPOSE_PROJECT_LABEL] !== project ||
            labels[COMPOSE_VOLUME_LABEL] !== PRIMARY_STORE_VOLUME_NAME) {
            return {
                matchCount: 1,
                reason    : 'volume-label-mismatch',
                state     : PRIMARY_VOLUME_STATE.UNKNOWN,
                volumeName
            }
        }

        return {
            matchCount: 1,
            reason    : 'volume-labels-verified',
            state     : PRIMARY_VOLUME_STATE.PRESENT,
            volumeName
        }
    } catch (error) {
        return {
            errorCode: error && typeof error.code === 'string' ? error.code : null,
            reason   : 'docker-volume-query-failed',
            state    : PRIMARY_VOLUME_STATE.UNKNOWN
        }
    }
}
