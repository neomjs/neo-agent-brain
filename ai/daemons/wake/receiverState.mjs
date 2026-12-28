/**
 * @module ai/daemons/wake/receiverState
 * @summary Durable, graphless state for the signed host wake receiver.
 *
 * One file per stable event/source identity keeps acceptance atomic and retry-safe without
 * importing Memory Core, SQLite, or a second graph authority. `pending` is the only replayable
 * state. The receiver writes `dispatching` before invoking a non-idempotent local adapter; if the
 * process dies there, startup terminalizes the record as `unknown` rather than risking a second
 * GUI side effect. The mailbox remains the recovery authority for that ambiguity.
 *
 * Terminal records retire into a sibling `archive/` after {@link RECORD_RETENTION_MS}, so `records/`
 * holds what can still change plus the recent attempts a delivery verdict reads. Retirement moves a
 * record instead of deleting it: the file is the acceptance dedupe, and a retired key still answers
 * `duplicate`. Its fate stays in `records/` as one line of {@link RETIRED_INDEX_FILE}, so a
 * per-message delivery verdict outlives the window.
 */
import crypto            from 'node:crypto';
import fs                from 'node:fs/promises';
import path              from 'node:path';
import {writeFileAtomic} from '../../services/shared/atomicFileWrite.mjs';

const RECORD_FILE_NAME   = /^[a-f0-9]{64}\.json$/;
const RECORD_FILE_SUFFIX = '.json';
const REPLAYABLE_STATE   = 'pending';

/**
 * @summary How long a terminal record stays in `records/` after acceptance. Every reader of
 * `records/` pays per file, including the Memory Core's `who_is_online`, which lists it through a
 * host bind mount, and a delivery verdict needs only recent attempts.
 * @type {Number}
 */
export const RECORD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @summary The file in `records/` that keeps each retired record's fate: one JSON line per record that
 * carried source events, holding its `state`, `sourceEventIds` and attempt times, never its envelope or
 * route. A per-message delivery verdict reads it; a roster or health read never does. It does not end in
 * `.json`, so no reader lists it as a record.
 * @type {String}
 */
export const RETIRED_INDEX_FILE = 'retired.ndjson';

/**
 * @summary The states a record never leaves. `transition()` refuses a terminal expected state, so a
 * terminal record's file is final, and the Memory Core's wake delivery reader holds it by file name
 * instead of re-reading it on every call.
 * @type {Set<String>}
 */
export const TERMINAL_STATES = new Set(['delivered', 'skipped', 'failed', 'unknown']);

/**
 * @summary Builds a filesystem-safe stable key from the subscription plus canonical source ids.
 * @param {Object} options
 * @param {String} options.subscriptionId
 * @param {String} options.eventId
 * @param {String[]} [options.sourceEventIds=[]]
 * @returns {String}
 */
export function getWakeRecordKey({subscriptionId, eventId, sourceEventIds = []} = {}) {
    if (typeof subscriptionId !== 'string' || subscriptionId.length === 0) {
        throw new Error('getWakeRecordKey requires subscriptionId');
    }
    if (typeof eventId !== 'string' || eventId.length === 0) {
        throw new Error('getWakeRecordKey requires eventId');
    }

    const canonicalSources = sourceEventIds
        .filter(value => typeof value === 'string' && value.length > 0)
        .sort();
    const identity = canonicalSources.length > 0
        ? ['sources', subscriptionId, canonicalSources]
        : ['event', subscriptionId, eventId];

    return crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/**
 * @summary Atomic 0600 JSON record store for receiver acceptance and dispatch transitions.
 */
export class WakeReceiverState {
    /**
     * @param {Object} options
     * @param {String} options.stateDir Absolute host-local state directory.
     */
    constructor({stateDir} = {}) {
        if (!path.isAbsolute(stateDir || '')) {
            throw new Error('WakeReceiverState requires an absolute stateDir');
        }

        this.stateDir   = stateDir;
        this.recordsDir = path.join(stateDir, 'records');
        this.archiveDir = path.join(stateDir, 'archive');
        this.keyLock    = Promise.resolve();

        // File name → acceptance time of each terminal record this process has read. Such a file is final
        // ({@link TERMINAL_STATES}), so no later pass opens it again.
        this.finished = new Map()
    }

    /**
     * @summary Creates and tightens the receiver state directories.
     * @returns {Promise<void>}
     */
    async init() {
        await fs.mkdir(this.recordsDir, {recursive: true, mode: 0o700});
        await fs.mkdir(this.archiveDir, {recursive: true, mode: 0o700});
        await fs.chmod(this.stateDir, 0o700);
        await fs.chmod(this.recordsDir, 0o700);
        await fs.chmod(this.archiveDir, 0o700);
    }

    /**
     * @summary Durably accepts one signed event before the HTTP layer returns 2xx.
     *
     * A fully-synced temp file is atomically linked into the record namespace. `link()` never
     * overwrites an existing stable key, so concurrent webhook retries converge on one record. A key
     * retired by {@link WakeReceiverState#pruneRecords} answers `duplicate` before anything is staged,
     * so its replay writes nothing to `records/`. The archive check, the staging and the link hold the
     * key lock that every retirement step takes, so no retry slips between them.
     *
     * @param {Object} options
     * @param {String} options.subscriptionId
     * @param {String} options.eventId
     * @param {String[]} [options.sourceEventIds=[]]
     * @param {Object} options.envelope Parsed signed wake envelope.
     * @param {Object} options.route Graphless host route metadata (never the signing key).
     * @param {String|null} [options.acceptedAt=null] Explicit acceptance ISO timestamp when supplied by caller clock.
     * @param {Object|null} [options.metadata=null] Initial stage/timing metadata recorded alongside acceptance.
     * @returns {Promise<Object>} Acceptance status (`accepted` or `duplicate`) plus the record.
     */
    async accept({subscriptionId, eventId, sourceEventIds = [], envelope, route, acceptedAt = null, metadata = null} = {}) {
        const recordKey  = getWakeRecordKey({subscriptionId, eventId, sourceEventIds});
        const recordPath = this.getRecordPath(recordKey);
        const now        = typeof acceptedAt === 'string' && acceptedAt.length > 0 ? acceptedAt : new Date().toISOString();
        const record     = {
            recordKey,
            subscriptionId,
            eventId,
            sourceEventIds,
            ...(metadata && typeof metadata === 'object' ? metadata : {}),
            state     : REPLAYABLE_STATE,
            acceptedAt: now,
            updatedAt : now,
            envelope,
            route
        };

        return this._withKeyLock(async () => {
            const retired = await this._readRetired(recordKey);

            if (retired) return {status: 'duplicate', record: retired};

            const tempPath = `${recordPath}.${process.pid}.${crypto.randomUUID()}.tmp`;

            try {
                await this._writeSynced(tempPath, JSON.stringify(record) + '\n');

                try {
                    await fs.link(tempPath, recordPath);
                } catch (error) {
                    if (error.code !== 'EEXIST') throw error;
                    return {status: 'duplicate', record: await this.read(recordKey)};
                }
            } finally {
                await fs.unlink(tempPath).catch(() => {});
            }

            await fs.chmod(recordPath, 0o600);
            await this._syncDirectory();
            return {status: 'accepted', record};
        });
    }

    /**
     * @summary Retires every terminal record accepted before the retention window into `archive/`.
     *
     * No expired record leaves `records/` before every one of them is durable in the archive, with
     * every directory on its path synced, and its fate is in {@link RETIRED_INDEX_FILE}. Those syncs
     * are strict: a failed or unsupported one fails the pass with every live file in place, so a crash
     * at any point leaves each key in at least one place. A record an interrupted pass already archived
     * just finishes its move. Non-terminal and unparsable records stay at any age.
     *
     * @param {Object} [options]
     * @param {Number} [options.now=Date.now()] Clock epoch ms.
     * @param {Function} [options.moved] Called after each file, so a watchdog can tell slow from stuck.
     * @returns {Promise<Number>} Number of records retired.
     */
    async pruneRecords({now = Date.now(), moved = () => {}} = {}) {
        const cutoff  = now - RECORD_RETENTION_MS,
              expired = [];

        for (const entry of await this._listRecordFiles()) {
            if (this.finished.get(entry) >= cutoff) continue;

            const record = await this._readFile(entry);

            moved();
            if (TERMINAL_STATES.has(record?.state) && Date.parse(record.acceptedAt) < cutoff) {
                expired.push({recordKey: entry.slice(0, -RECORD_FILE_SUFFIX.length), record})
            }
        }

        if (expired.length === 0) return 0;

        const shards = new Set();

        for (const {recordKey} of expired) {
            const archivePath = this.getArchivePath(recordKey);

            shards.add(path.dirname(archivePath));
            await fs.mkdir(path.dirname(archivePath), {recursive: true, mode: 0o700});
            await this._withKeyLock(() => fs.link(this.getRecordPath(recordKey), archivePath).catch(error => {
                if (error.code !== 'EEXIST') throw error;
            }));
            moved()
        }

        // A shard this pass created and the `archive/` that init() created are entries in their parents.
        for (const directory of [...shards, this.archiveDir, this.stateDir]) {
            await this._syncDirectory(directory, {strict: true});
            moved()
        }

        await this._appendRetired(expired.map(({record}) => record));

        for (const {recordKey} of expired) {
            await this._withKeyLock(() => fs.unlink(this.getRecordPath(recordKey)));
            this.finished.delete(`${recordKey}${RECORD_FILE_SUFFIX}`);
            moved()
        }

        await this._syncDirectory();

        return expired.length
    }

    /**
     * @summary Reads one record by stable key.
     * @param {String} recordKey
     * @returns {Promise<Object>}
     */
    async read(recordKey) {
        return JSON.parse(await fs.readFile(this.getRecordPath(recordKey), 'utf8'));
    }

    /**
     * @summary Reads one record by stable key from live `records/`, falling back to `archive/` on `ENOENT`.
     * Returns `null` when absent from both live and archived storage; rethrows corrupt or non-`ENOENT` errors.
     * @param {String} recordKey
     * @returns {Promise<Object|null>}
     */
    async readIncludingRetired(recordKey) {
        try {
            return await this.read(recordKey);
        } catch (error) {
            if (error?.code === 'ENOENT') return this._readRetired(recordKey);
            throw error;
        }
    }

    /**
     * @summary Lists records in acceptance order, optionally filtered by state. A list of an open state
     * reads only what can still change: the terminal records this process knows stay closed.
     * @param {String|null} [state=null]
     * @param {Object} [options]
     * @param {Function} [options.moved] Called after each file, so a watchdog can tell slow from stuck.
     * @returns {Promise<Object[]>}
     */
    async list(state = null, {moved = () => {}} = {}) {
        const records = [],
              open    = state !== null && !TERMINAL_STATES.has(state);

        for (const entry of await this._listRecordFiles()) {
            if (open && this.finished.has(entry)) continue;

            const record = await this._readFile(entry);

            moved();
            if (record && (state === null || record.state === state)) records.push(record)
        }

        return records.sort((left, right) => String(left.acceptedAt).localeCompare(String(right.acceptedAt)));
    }

    /**
     * @summary Atomically transitions a record when its current state matches the expected state.
     *
     * `dispatching → pending` is the context gate's deferral path: the gate runs after the
     * non-idempotency marker is taken, finds the target session over budget, and returns the record
     * to the only replayable state. A crash between defer and re-dispatch replays from `pending` —
     * never from `dispatching` — so the defer cannot duplicate a GUI side effect.
     *
     * @param {String} recordKey
     * @param {String} expectedState
     * @param {String} nextState
     * @param {Object} [details={}]
     * @returns {Promise<Object|null>} Updated record, or null when another actor already advanced it.
     */
    async transition(recordKey, expectedState, nextState, details = {}) {
        if (!['dispatching', REPLAYABLE_STATE].includes(nextState) && !TERMINAL_STATES.has(nextState)) {
            throw new Error(`Unsupported receiver state transition target '${nextState}'`);
        }

        if (TERMINAL_STATES.has(expectedState)) {
            throw new Error(`A '${expectedState}' record is final and cannot transition`);
        }

        const current = await this.read(recordKey);
        if (current.state !== expectedState) return null;

        const updated = {
            ...current,
            ...details,
            state    : nextState,
            updatedAt: new Date().toISOString()
        };

        await this._replace(recordKey, updated);
        return updated;
    }

    /**
     * @summary Restores interrupted native records for receipt reconciliation; legacy effects remain unknown.
     *
     * @returns {Promise<Number>} Number of interrupted records recovered to pending or unknown.
     */
    async recoverInterrupted() {
        const interrupted = await this.list('dispatching');
        let   recovered   = 0;

        for (const record of interrupted) {
            const adapter    = record.route?.harnessTargetMetadata?.adapter;
            const idempotent = adapter === 'primary-session' || adapter === 'acp-session';
            const updated    = await this.transition(record.recordKey, 'dispatching', idempotent ? 'pending' : 'unknown', {
                outcomeReason: adapter === 'primary-session'
                    ? 'receiver-restarted-native-reconciliation'
                    : (adapter === 'acp-session'
                        ? 'receiver-restarted-acp-reconciliation'
                        : 'receiver-restarted-during-non-idempotent-dispatch')
            });
            if (updated) recovered++;
        }

        return recovered;
    }

    /**
     * @summary Returns the canonical path for one hashed record key.
     * @param {String} recordKey
     * @returns {String}
     */
    getRecordPath(recordKey) {
        if (!/^[a-f0-9]{64}$/.test(recordKey || '')) {
            throw new Error('Invalid wake receiver record key');
        }
        return path.join(this.recordsDir, `${recordKey}${RECORD_FILE_SUFFIX}`);
    }

    /**
     * @summary Returns the archive path for one hashed record key, sharded by its first two hex digits.
     * @param {String} recordKey
     * @returns {String}
     */
    getArchivePath(recordKey) {
        if (!/^[a-f0-9]{64}$/.test(recordKey || '')) {
            throw new Error('Invalid wake receiver record key');
        }
        return path.join(this.archiveDir, recordKey.slice(0, 2), `${recordKey}${RECORD_FILE_SUFFIX}`);
    }

    /**
     * @summary Appends the fates of retiring records to {@link RETIRED_INDEX_FILE} through the strict
     * atomic write, so a reader never sees a partial line. A pass that dies before its unlinks appends
     * the same lines again next time, which changes no verdict.
     * @param {Object[]} records
     * @returns {Promise<void>}
     * @private
     */
    async _appendRetired(records) {
        const lines = records
            .filter(record => Array.isArray(record.sourceEventIds) && record.sourceEventIds.length > 0)
            .map(({state, sourceEventIds, acceptedAt, updatedAt, dispatchFinishedAt}) =>
                JSON.stringify({state, sourceEventIds, acceptedAt, updatedAt, dispatchFinishedAt}) + '\n');

        if (lines.length === 0) return;

        const indexPath = path.join(this.recordsDir, RETIRED_INDEX_FILE),
              current   = await fs.readFile(indexPath, 'utf8').catch(error => {
                  if (error.code === 'ENOENT') return '';
                  throw error
              });

        await writeFileAtomic(indexPath, current + lines.join(''), {fsync: true});
    }

    /**
     * @summary Lists the record file names in `records/`: temp files, the retired index and the
     * receiver's liveness file are not records.
     * @returns {Promise<String[]>}
     * @private
     */
    async _listRecordFiles() {
        const entries = await fs.readdir(this.recordsDir).catch(error => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });

        return entries.filter(entry => RECORD_FILE_NAME.test(entry))
    }

    /**
     * @summary Reads one listed record file and remembers a terminal one by name.
     * @param {String} entry File name in `records/`.
     * @returns {Promise<Object|null>} `null` for a file that is gone or malformed: it is never guessed into a state.
     * @private
     */
    async _readFile(entry) {
        const record = await fs.readFile(path.join(this.recordsDir, entry), 'utf8').then(JSON.parse).catch(() => null);

        TERMINAL_STATES.has(record?.state) && this.finished.set(entry, Date.parse(record.acceptedAt));

        return record
    }

    /**
     * @summary Reads a retired record, or `null` when the key was never retired.
     * @param {String} recordKey
     * @returns {Promise<Object|null>}
     * @private
     */
    async _readRetired(recordKey) {
        try {
            return JSON.parse(await fs.readFile(this.getArchivePath(recordKey), 'utf8'));
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
    }

    /**
     * @summary Runs one step under the key lock, which serializes acceptance against retirement.
     * @param {Function} task
     * @returns {Promise<*>} The task's outcome.
     * @private
     */
    _withKeyLock(task) {
        const next = this.keyLock.then(task, task);

        this.keyLock = next.catch(() => {});
        return next
    }

    /**
     * @summary Replaces one record through a synced 0600 temp file + atomic rename.
     * @param {String} recordKey
     * @param {Object} record
     * @returns {Promise<void>}
     * @private
     */
    async _replace(recordKey, record) {
        const recordPath = this.getRecordPath(recordKey);
        const tempPath   = `${recordPath}.${process.pid}.${crypto.randomUUID()}.tmp`;

        await this._writeSynced(tempPath, JSON.stringify(record) + '\n');
        // _syncDirectory() below deliberately tolerates EINVAL/ENOTSUP/EPERM. The shared primitive's
        // fsync is STRICT by contract, so migrating would turn a tolerated platform degradation into a
        // hard failure on exactly the platforms that cannot fsync a directory.
        await fs.rename(tempPath, recordPath); // atomic-write-ok: strict primitive fsync vs this site's tolerated directory sync
        await fs.chmod(recordPath, 0o600);
        await this._syncDirectory();
    }

    /**
     * @summary Writes and fsyncs one new 0600 file.
     * @param {String} filePath
     * @param {String} text
     * @returns {Promise<void>}
     * @private
     */
    async _writeSynced(filePath, text) {
        const handle = await fs.open(filePath, 'wx', 0o600);

        try {
            await handle.writeFile(text, 'utf8');
            await handle.sync();
        } finally {
            await handle.close();
        }
    }

    /**
     * @summary Directory fsync for durable link/rename metadata. A platform that cannot sync a
     * directory is tolerated unless `strict`, which a step whose durability gates a removal sets.
     * @param {String} [directory=this.recordsDir]
     * @param {Object} [options]
     * @param {Boolean} [options.strict=false] Rethrow every failure, unsupported ones included.
     * @returns {Promise<void>}
     * @private
     */
    async _syncDirectory(directory = this.recordsDir, {strict = false} = {}) {
        let handle;

        try {
            handle = await fs.open(directory, 'r');
            await handle.sync();
        } catch (error) {
            if (strict || !['EINVAL', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error;
        } finally {
            await handle?.close();
        }
    }
}
