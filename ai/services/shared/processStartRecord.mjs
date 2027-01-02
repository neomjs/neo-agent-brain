/**
 * @module ai/services/shared/processStartRecord
 * @summary The small start record a host process writes once in its own state directory: the component,
 * the commit it was started from, its start time and its pid. The record is the only answer to "which
 * commit is this process running": the checkout's `HEAD` moves while an old process keeps running, so a
 * reader never resolves `HEAD`.
 *
 * The record is written atomically with the 0600 mode the other host state files carry. A process that
 * cannot tell its commit writes the record without `revision`; a prior record's commit never survives a
 * later start, and a reader answers unknown for a record without a commit or whose process is gone.
 */
import {execFileSync} from 'node:child_process';
import fs             from 'node:fs';
import path           from 'node:path';
import {fileURLToPath} from 'node:url';

import {isPidAlive}           from '../../daemons/shared/fileLease.mjs';
import {writeFileAtomic}      from './atomicFileWrite.mjs';
import {readRunningBrainRevision} from './runtimeRevisionSkew.mjs';

/**
 * The record's file name inside a process's own state directory.
 * @type {String}
 */
export const PROCESS_START_RECORD_FILE = 'process-start.json';

const
    REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
    SHA       = /^[0-9a-f]{40}$/;

/**
 * @summary Whether a value is a full 40-character Git commit id.
 * @param {*} value
 * @returns {Boolean}
 */
function isCommit(value) {
    return typeof value === 'string' && SHA.test(value.trim().toLowerCase())
}

/**
 * @summary Resolves the commit this Brain process was started from: packaged provenance first
 * (`readRunningBrainRevision`), then the checkout's `HEAD` captured once at start. Unavailable
 * provenance answers `null`, never a guessed commit.
 * @param {Object} [options]
 * @param {String} [options.rootDir=REPO_ROOT] Checkout root for the git fallback.
 * @param {Function} [options.readRevision=readRunningBrainRevision] Packaged provenance reader seam.
 * @param {Function} [options.runGit] Git invocation seam.
 * @returns {String|null} A lowercase 40-character SHA, or `null`.
 */
export function resolveProcessStartRevision({rootDir = REPO_ROOT, readRevision = readRunningBrainRevision, runGit} = {}) {
    let revision = null;

    try { revision = readRevision() } catch { /* provenance unavailable is an answered unknown */ }

    if (!isCommit(revision)) {
        try {
            const git = runGit ?? (args => execFileSync('git', args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}));
            revision = git(['-C', rootDir, 'rev-parse', 'HEAD'])
        } catch {
            revision = null
        }
    }

    return isCommit(revision) ? revision.trim().toLowerCase() : null
}

/**
 * @summary Atomically writes this process's start record, replacing any earlier one. Without a
 * known commit the record carries no `revision`, and the previous record's commit does not stay.
 * @param {Object} options
 * @param {String} options.stateDir Absolute process state directory.
 * @param {String} options.component Component name, e.g. `wake-receiver` or `host-edge`.
 * @param {String|null} [options.revision=null] Commit the process was started from.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @param {Number} [options.pid=process.pid] Process id seam.
 * @returns {Promise<Object>} The record written.
 */
export async function recordProcessStart({stateDir, component, revision = null, now = Date.now, pid = process.pid} = {}) {
    if (typeof stateDir !== 'string' || stateDir.length === 0) throw new TypeError('recordProcessStart requires a stateDir');
    if (typeof component !== 'string' || component.length === 0) throw new TypeError('recordProcessStart requires a component');

    const record = {
        component,
        ...(isCommit(revision) ? {revision: revision.trim().toLowerCase()} : {}),
        startedAt: new Date(now()).toISOString(),
        pid
    };

    await writeFileAtomic(path.join(stateDir, PROCESS_START_RECORD_FILE), JSON.stringify(record) + '\n', {mode: 0o600});

    return record
}

/**
 * @summary Reads the commit a live process recorded for one component. No record, a record without a
 * commit, a record for another component, or a record whose process is gone all answer `null`
 * (unknown): a reader must start no clock and clear none on this answer.
 * @param {Object} options
 * @param {String} options.stateDir Process state directory.
 * @param {String} options.component Component name the caller expects.
 * @param {Function} [options.isAlive=isPidAlive] Process liveness probe seam.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {String|null} The recorded commit, or `null` when unknown.
 */
export function readProcessStartRevision({stateDir, component, isAlive = isPidAlive, fsModule = fs} = {}) {
    if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) return null;

    let record;

    try {
        record = JSON.parse(fsModule.readFileSync(path.join(stateDir, PROCESS_START_RECORD_FILE), 'utf8'))
    } catch {
        return null
    }

    if (!record || typeof record !== 'object' ||
        record.component !== component ||
        !isCommit(record.revision) ||
        !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
        !isAlive(record.pid)) {
        return null
    }

    return record.revision.trim().toLowerCase()
}
