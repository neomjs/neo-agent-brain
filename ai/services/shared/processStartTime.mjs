import {spawnSync} from 'node:child_process';

/**
 * @module ai/services/shared/processStartTime
 * @summary Canonical `LC_ALL=C` / `TZ=UTC` environment and `ps -o lstart=` reader for reuse-safe
 * process-epoch tokens across wake producers, consumers, hooks, and runtime cleanups.
 */

/**
 * @summary Returns a `ps` child environment pinned to `LC_ALL=C` and `TZ=UTC` while preserving
 * caller variables such as `PATH` so identical live PIDs never drift across host/container timezones.
 * @param {Object} [baseEnv=process.env]
 * @returns {Object}
 */
export function utcPsEnv(baseEnv = process.env) {
    return {...baseEnv, LC_ALL: 'C', TZ: 'UTC'}
}

/**
 * @summary Reads a process's canonical UTC `ps -o lstart=` start stamp, or `null` when unavailable.
 * @param {Number} pid
 * @returns {String|null}
 */
export function readProcessStartTime(pid) {
    try {
        const out = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
            encoding: 'utf8',
            env     : utcPsEnv()
        }).stdout?.trim();
        return out || null
    } catch {
        return null
    }
}
