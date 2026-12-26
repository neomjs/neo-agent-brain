import fs                                                                                                       from 'fs/promises';
import {appendJsonlLine, createPerRunJsonlStore, getJsonlLedgerFilePath, readJsonStateFile, writeJsonStateFile} from '../../shared/jsonlLedgerStore.mjs';

const ACTIVE_REM_CALL_FILE = 'active-rem-call.json';

const perRunStore = createPerRunJsonlStore({
    getFileNameCaller: 'getRemRunStateFileName',
    getSortTime      : entry => Number.isFinite(entry.completedAt) ? entry.completedAt : 0,
    idParamName      : 'runId'
});

/**
 * @summary Builds the gitignored file name used for one REM run state artifact.
 *
 * @param {String} runId Stable cycle id.
 * @returns {String} JSONL file name.
 */
export const getRemRunStateFileName = perRunStore.getFileName;

/**
 * @summary Builds the gitignored active-call state file path used while REM is in flight.
 *
 * @param {String} dir Directory for REM run state files.
 * @returns {String} Active-call state file path.
 */
export function getActiveRemCallStateFilePath(dir) {
    return getJsonlLedgerFilePath(dir, ACTIVE_REM_CALL_FILE, 'getActiveRemCallStateFilePath');
}

/**
 * @summary Calculates a wall-clock duration from epoch millisecond timestamps.
 *
 * @param {Number} startedAt Epoch milliseconds.
 * @param {Number} completedAt Epoch milliseconds.
 * @returns {Number} Non-negative wall-clock duration.
 */
export function getWallClockMs(startedAt, completedAt) {
    if (!Number.isFinite(startedAt)) {
        throw new TypeError('getWallClockMs: startedAt must be a finite number');
    }
    if (!Number.isFinite(completedAt)) {
        throw new TypeError('getWallClockMs: completedAt must be a finite number');
    }

    return Math.max(0, completedAt - startedAt);
}

/**
 * @summary Creates one phase-state entry with derived wall-clock timing.
 *
 * @param {Object} options
 * @param {String} options.phase Phase identifier.
 * @param {Number} options.startedAt Epoch milliseconds.
 * @param {Number} options.completedAt Epoch milliseconds.
 * @param {String} options.status completed | skipped | failed.
 * @param {Object} [options.details={}] Phase-specific diagnostics.
 * @returns {Object} Phase state entry.
 */
export function createRemPhaseState({
    phase,
    startedAt,
    completedAt,
    status,
    details = {}
}) {
    if (typeof phase !== 'string' || phase.length === 0) {
        throw new TypeError('createRemPhaseState: phase is required');
    }
    if (!['completed', 'skipped', 'failed'].includes(status)) {
        throw new TypeError(`createRemPhaseState: invalid status '${status}'`);
    }

    return {
        phase,
        startedAt,
        completedAt,
        wallClockMs: getWallClockMs(startedAt, completedAt),
        status,
        details
    };
}

/**
 * @summary Creates the durable cycle-level REM state entry.
 *
 * @param {Object} options
 * @returns {Object} JSONL-ready state entry.
 */
export function createRemRunStateEntry({
    runId,
    reason,
    startedAt,
    completedAt,
    configuredCadenceMs,
    overflowThreshold,
    outcome,
    reasonCode,
    failurePhase = null,
    failureReason = null,
    perPhaseStates = [],
    perSessionStates = []
}) {
    if (typeof runId !== 'string' || runId.length === 0) {
        throw new TypeError('createRemRunStateEntry: runId is required');
    }
    if (!Number.isFinite(configuredCadenceMs) || configuredCadenceMs <= 0) {
        throw new TypeError('createRemRunStateEntry: configuredCadenceMs must be a positive number');
    }
    if (!Number.isFinite(overflowThreshold) || overflowThreshold <= 0) {
        throw new TypeError('createRemRunStateEntry: overflowThreshold must be a positive number');
    }

    const wallClockMs             = getWallClockMs(startedAt, completedAt);
    const cycleOverflowRatio      = wallClockMs / configuredCadenceMs;
    const completedPhases         = perPhaseStates.filter(item => item.status === 'completed');
    const lastCompletedPhaseEntry = completedPhases.length > 0 ? completedPhases[completedPhases.length - 1] : null;

    return {
        runId,
        reason,
        startedAt,
        completedAt,
        wallClockMs,
        configuredCadenceMs,
        cycleOverflowSignal: wallClockMs > configuredCadenceMs * overflowThreshold,
        cycleOverflowRatio,
        outcome,
        reasonCode,
        failurePhase,
        failureReason,
        lastSuccessfulPhase: lastCompletedPhaseEntry ? lastCompletedPhaseEntry.phase : null,
        cycleScopePhases   : perPhaseStates.map(item => item.phase),
        perPhaseStates,
        perSessionStates
    };
}

/**
 * @summary Prunes the REM run-state directory down to the most-recent `retentionLimit` artifacts.
 *
 * This is the write-side retention cap: bounding the on-disk artifact count on each append also
 * bounds the read-path stat fan-out, because {@link readRecentRemRunStates} can never scan more
 * files than the retained set. Choosing a write-side cap over an orchestrator cleanup lane avoids
 * a cross-service boundary (the JSONL store stays self-contained, filesystem-durable). Retention
 * sorts by `mtime` so it is robust to any run-id shape, and removes the oldest beyond the bound.
 *
 * @param {Object} options
 * @param {String} options.dir Directory for per-run state files.
 * @param {Number} options.retentionLimit Maximum artifacts to retain; older ones are removed.
 *   Non-positive / non-finite values disable pruning (no-op).
 * @returns {Promise<Number>} Count of artifacts removed.
 */
export const pruneRemRunStates = perRunStore.prune;

/**
 * @summary Appends one REM run state entry into its per-run JSONL artifact, then applies a
 * write-side retention cap when `retentionLimit` is supplied.
 *
 * @param {Object} entry JSONL-ready REM run state entry.
 * @param {Object} options
 * @param {String} options.dir Directory for per-run state files.
 * @param {Number} [options.retentionLimit] Maximum artifacts to retain; older ones are pruned
 *   after the append. Omitted / non-positive disables retention (no prune).
 * @returns {Promise<String>} Written file path.
 */
export async function appendRemRunState(entry, {dir, retentionLimit} = {}) {
    if (!dir) {
        throw new TypeError('appendRemRunState: dir is required');
    }

    const {filePath} = await appendJsonlLine(dir, getRemRunStateFileName(entry.runId), entry);

    // Write-side retention cap: bound the artifact count (and thus the read-path stat fan-out)
    // on each append, instead of relying on a separate orchestrator cleanup lane.
    if (Number.isFinite(retentionLimit) && retentionLimit > 0) {
        await pruneRemRunStates({dir, retentionLimit});
    }

    return filePath;
}

/**
 * @summary Writes the currently in-flight REM provider call before dispatch.
 *
 * The completed-run JSONL artifact is written only when a cycle finalizes. This file is the
 * bounded live counterpart: logs and local diagnostics can identify the exact session/chunk
 * responsible while a provider call is still streaming without changing the public MCP contract.
 *
 * @param {Object} state Active-call diagnostic state.
 * @param {Object} options
 * @param {String} options.dir Directory for REM run state files.
 * @returns {Promise<String>} Written file path.
 */
export async function writeActiveRemCallState(state, {dir} = {}) {
    if (!dir) {
        throw new TypeError('writeActiveRemCallState: dir is required');
    }

    // Was a fixed `${filePath}.tmp`: two REM runs in one process raced the same scratch, and a throw
    // between write and rename stranded it beside the state file. The primitive owns both.
    return writeJsonStateFile(getActiveRemCallStateFilePath(dir), state);
}

/**
 * @summary Removes the active REM provider-call marker after the call completes or fails.
 *
 * @param {Object} options
 * @param {String} options.dir Directory for REM run state files.
 * @returns {Promise<void>}
 */
export async function clearActiveRemCallState({dir} = {}) {
    if (!dir) {
        throw new TypeError('clearActiveRemCallState: dir is required');
    }

    await fs.rm(getActiveRemCallStateFilePath(dir), {force: true});
}

/**
 * @summary Reads the active REM provider-call marker, if one exists.
 *
 * @param {Object} options
 * @param {String} options.dir Directory for REM run state files.
 * @returns {Promise<Object|null>} Parsed active-call state, or null when absent/corrupt.
 */
export async function readActiveRemCallState({dir} = {}) {
    if (!dir) {
        return null;
    }

    return readJsonStateFile(getActiveRemCallStateFilePath(dir), {swallowErrors: true});
}

/**
 * @summary Reads the most recent REM run state entries from the JSONL store.
 *
 * @param {Object} options
 * @param {String} options.dir Directory for per-run state files.
 * @param {Number} options.limit Maximum entries to return.
 * @returns {Promise<Object[]>} Most recent state entries, newest first.
 */
// A corrupt diagnostic artifact should not take down the healthcheck surface.
export const readRecentRemRunStates = perRunStore.readRecent;
