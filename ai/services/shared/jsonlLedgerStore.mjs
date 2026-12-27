import fs                from 'fs/promises';
import path              from 'path';
import {writeFileAtomic} from './atomicFileWrite.mjs';

/**
 * @module ai/services/shared/jsonlLedgerStore
 * @summary Pure edge-I/O and record-query primitives shared across durable JSONL ledgers and
 * per-run JSONL state directories. Imports no config provider, reads no `process.env`, and owns
 * no production retention defaults.
 */

/**
 * @summary Reads a UTF-8 file, returning `null` on `ENOENT` and rethrowing any other error.
 * @param {String} filePath
 * @returns {Promise<String|null>}
 */
async function readUtf8OrNull(filePath) {
    try {
        return await fs.readFile(filePath, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
    }
}

/**
 * @summary Resolves a single-file JSONL ledger path inside `dir`, failing closed on missing `dir`.
 * @param {String} dir Durable state directory.
 * @param {String} filename Ledger leaf filename inside `dir`.
 * @param {String} callerName Exported caller name used verbatim in the `TypeError` prefix.
 * @returns {String}
 */
export function getJsonlLedgerFilePath(dir, filename, callerName) {
    if (typeof dir !== 'string' || dir.length === 0) {
        throw new TypeError(`${callerName}: dir is required`);
    }

    return path.join(dir, filename);
}

/**
 * @summary Validates a retention policy pair (`maxEvents`, `triggerBytes`) at the config boundary.
 * @param {Number} maxEvents Maximum records to retain.
 * @param {Number} triggerBytes Byte threshold that arms append-time pruning.
 * @param {String} label Domain label used verbatim in the `TypeError` prefix.
 * @returns {{maxEvents: Number, triggerBytes: Number}}
 */
export function validateJsonlRetention(maxEvents, triggerBytes, label) {
    for (const [name, value] of [['maxEvents', maxEvents], ['pruneTriggerBytes', triggerBytes]]) {
        if (!Number.isFinite(value) || value < 0) {
            throw new TypeError(`${label}: ${name} must be a finite, non-negative number (the AiConfig leaf), got ${value}`);
        }
    }

    return {maxEvents, triggerBytes};
}

/**
 * @summary Ensures `dir` exists, samples any live authority oracle synchronously with zero awaits
 * before the write, and appends one JSONL record line.
 * @param {String} dir Target directory.
 * @param {String} filename Leaf filename inside `dir`.
 * @param {Object} record JSON-serializable record to append.
 * @param {Object} [options] Optional authority fence (`{isAuthorityHeld, preserveOnAuthorityLoss, refusalMessage}`).
 * @returns {Promise<{filePath: String, record: Object}>}
 */
export async function appendJsonlLine(dir, filename, record, options = {}) {
    await fs.mkdir(dir, {recursive: true});

    // Sampled AFTER `mkdir` yields with zero awaits before `appendFile` so takeover cannot race the write.
    const {isAuthorityHeld = null, preserveOnAuthorityLoss = false, refusalMessage} = options,
          filePath    = path.join(dir, filename),
          heldAtWrite = typeof isAuthorityHeld === 'function' ? isAuthorityHeld() === true : null;

    if (heldAtWrite === false && !preserveOnAuthorityLoss) {
        const error = new Error(refusalMessage || 'Authority moved before the JSONL append; refusing.');

        error.reason = 'runtime-authority-lost';
        throw error;
    }

    const stamped = heldAtWrite === null ? record : {...record, heldAtWrite};

    await fs.appendFile(filePath, `${JSON.stringify(stamped)}\n`, 'utf8');

    return {filePath, record: stamped};
}

/**
 * @summary Reads all valid JSONL records from a single ledger file (oldest → newest).
 * `ENOENT` returns `[]`; corrupt lines are skipped; file-level read errors rethrow visibly.
 * @param {String} filePath Ledger file path.
 * @returns {Promise<Object[]>}
 */
export async function readJsonlLedger(filePath) {
    const text = await readUtf8OrNull(filePath);

    if (text === null) return [];

    const records = [];

    for (const line of text.split('\n')) {
        if (!line) continue;
        try {
            records.push(JSON.parse(line));
        } catch {
            // Skip corrupt lines so a partial append never breaks the whole read surface.
        }
    }

    return records;
}

/**
 * @summary Rewrites a single-file JSONL ledger atomically to retain the newest `maxEvents` tail
 * (or the subset returned by `selectRetained`), preserving existing file permission bits.
 * @param {Object} [options] `{dir, filename, maxEvents, callerName, allowNonPositiveNoOp, maxEventsLabel, preserveMode, selectRetained}`.
 * @returns {Promise<{pruned: Number, retained: Number}>}
 */
export async function pruneJsonlLedger(options = {}) {
    const {allowNonPositiveNoOp = false, callerName, dir, filename, maxEvents} = options,
          {maxEventsLabel = 'the AiConfig retention leaf', preserveMode = true, selectRetained = null} = options;

    if (typeof dir !== 'string' || dir.length === 0) {
        throw new TypeError(`${callerName}: dir is required`);
    }
    if (!allowNonPositiveNoOp && (!Number.isFinite(maxEvents) || maxEvents < 0)) {
        throw new TypeError(`${callerName}: a finite, non-negative maxEvents is required (${maxEventsLabel}), got ${maxEvents}`);
    }

    const filePath = path.join(dir, filename),
          records  = await readJsonlLedger(filePath);

    if (allowNonPositiveNoOp && (!Number.isFinite(maxEvents) || maxEvents <= 0)) {
        return {pruned: 0, retained: records.length};
    }

    // Append order is oldest → newest; retain the newest tail (never the oldest head).
    const retained = typeof selectRetained === 'function'
        ? selectRetained(records, maxEvents)
        : (records.length <= maxEvents ? records : records.slice(records.length - maxEvents));

    if (retained.length === records.length) {
        return {pruned: 0, retained: retained.length};
    }

    const text = retained.length ? `${retained.map(record => JSON.stringify(record)).join('\n')}\n` : '';

    await writeFileAtomic(filePath, text, {preserveMode});

    return {pruned: records.length - retained.length, retained: retained.length};
}

/**
 * @summary Creates bound single-file JSONL ledger operations (`getFilePath`, `validateRetention`,
 * `append`, `read`, `prune`) for one domain ledger without introducing helper-owned defaults.
 * @param {Object} config Store binding configuration (`filename`, caller names, optional hooks/strategies).
 * @returns {{append: Function, getFilePath: Function, prune: Function, read: Function, validateRetention: Function}}
 */
export function createJsonlLedgerStore(config) {
    const resolveLeaf       = filename => (config.allowFilenameOverride && filename !== undefined ? filename : config.filename),
          validateRetention = (maxEvents, triggerBytes) => validateJsonlRetention(maxEvents, triggerBytes, config.retentionLabel);

    const getFilePath = (dir, filename) => {
        const leaf = resolveLeaf(filename);

        return config.getPathCaller ? getJsonlLedgerFilePath(dir, leaf, config.getPathCaller) : path.join(dir, leaf);
    };

    const read  = ({dir, filename} = {}) => readJsonlLedger(getFilePath(dir, filename)),
          prune = ({dir, filename, maxEvents} = {}) => pruneJsonlLedger({
              ...config,
              callerName  : config.pruneCaller,
              dir,
              filename    : resolveLeaf(filename),
              maxEvents,
              preserveMode: true
          });

    const append = async (entry, {dir, filename, now, triggerBytes, maxEvents, isAuthorityHeld = null} = {}) => {
        if (!entry || typeof entry !== 'object') {
            throw new TypeError(`${config.appendCaller}: entry object is required`);
        }
        if (typeof dir !== 'string' || dir.length === 0) {
            throw new TypeError(`${config.appendCaller}: dir is required`);
        }

        const leaf     = resolveLeaf(filename),
              prepared = config.stampAt
                  ? {...entry, at: Number.isFinite(entry.at) ? entry.at : (Number.isFinite(now) ? now : null)}
                  : entry;

        const {filePath} = await appendJsonlLine(dir, leaf, prepared, {
            isAuthorityHeld,
            refusalMessage: config.authorityRefusalMessage
        });

        if (Number.isFinite(triggerBytes) && Number.isFinite(maxEvents)) {
            try {
                const {size}     = await fs.stat(filePath),
                      needsPrune = typeof config.shouldPrune === 'function' ? config.shouldPrune(size, triggerBytes) : size > triggerBytes;

                if (needsPrune) {
                    const pruneFn = typeof config.prune === 'function' ? config.prune : prune;

                    await pruneFn({dir, filename: leaf, maxEvents});
                }
            } catch {
                // A partial/failed prune leaves the prior ledger intact; the next append retries the gate.
            }
        }

        return filePath;
    };

    return {append, getFilePath, prune, read, validateRetention};
}

/**
 * @summary Increments a string-keyed counter on a plain summary object without touching prototype keys.
 * @param {Object} counts Plain counter map.
 * @param {*} key Candidate string key.
 * @param {Boolean} [allowEmpty=false] Whether empty strings should be counted.
 * @returns {void}
 */
export function incrementLedgerCount(counts, key, allowEmpty = false) {
    if (typeof key === 'string' && (allowEmpty || key.length > 0)) {
        counts[key] = (Object.hasOwn(counts, key) ? counts[key] : 0) + 1;
    }
}

/**
 * @summary Converts an object of optional array filters into active `[field, Set]` pairs.
 * @param {Object|null} filterMap Map of record field names to optional allowed-value arrays.
 * @returns {Array<[String, Set]>}
 */
function buildFilterSets(filterMap) {
    return filterMap
        ? Object.entries(filterMap)
            .filter(([, values]) => Array.isArray(values) && values.length > 0)
            .map(([field, values]) => [field, new Set(values)])
        : [];
}

/**
 * @summary Filters a ledger record stream by inclusive time bounds and field/array filters, sorts
 * newest-first by `at` (sinking untimed records to the end), and optionally caps at `limit`.
 * Untimed rows are excluded whenever `sinceMs` or `untilMs` is finite.
 * @param {Object[]} [records=[]] Ledger records.
 * @param {Object} [options] `{sinceMs, untilMs, fieldIn, arrayIntersects, predicate, limit}`.
 * @returns {Object[]}
 */
export function queryJsonlRecords(records = [], options = {}) {
    const {arrayIntersects = null, fieldIn = null, limit, predicate = null, sinceMs, untilMs} = options,
          rows          = Array.isArray(records) ? records : [],
          fieldSets     = buildFilterSets(fieldIn),
          intersectSets = buildFilterSets(arrayIntersects);

    const filtered = rows.filter(record => {
        if (!record || typeof record !== 'object')                                             return false;
        if (Number.isFinite(sinceMs) && !(Number.isFinite(record.at) && record.at >= sinceMs)) return false;
        if (Number.isFinite(untilMs) && !(Number.isFinite(record.at) && record.at <= untilMs)) return false;
        if (fieldSets.some(([field, set]) => !set.has(record[field])))                         return false;
        if (intersectSets.some(([field, set]) => !(Array.isArray(record[field]) && record[field].some(value => set.has(value))))) {
            return false;
        }
        return typeof predicate !== 'function' || predicate(record);
    });

    // Newest-first by `at`; untimed records (-Infinity) sink to the end (Array.sort is stable in V8).
    const atOf = record => (Number.isFinite(record.at) ? record.at : -Infinity);

    filtered.sort((a, b) => {
        const aAt = atOf(a), bAt = atOf(b);

        return aAt === bAt ? 0 : bAt - aAt;
    });

    return Number.isFinite(limit) && limit >= 0 ? filtered.slice(0, limit) : filtered;
}

/**
 * @summary Sanitizes a stable run id into a portable per-run `.jsonl` filename.
 * @param {String} id Stable run identifier.
 * @param {String} paramName Parameter name used verbatim in the `TypeError` message.
 * @param {String} callerName Exported caller name used verbatim in the `TypeError` prefix.
 * @returns {String}
 */
export function getPerRunJsonlFileName(id, paramName, callerName) {
    if (typeof id !== 'string' || id.length === 0) {
        throw new TypeError(`${callerName}: ${paramName} is required`);
    }

    return `${id.replace(/[^a-zA-Z0-9_.-]/g, '_')}.jsonl`;
}

/**
 * @summary Lists `.jsonl` filenames inside `dir`, returning `[]` when `dir` does not exist.
 * @param {String} dir Per-run JSONL directory.
 * @returns {Promise<String[]>}
 */
export async function listJsonlDirectoryNames(dir) {
    try {
        return (await fs.readdir(dir)).filter(name => name.endsWith('.jsonl'));
    } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
    }
}

/**
 * @summary Lists `.jsonl` artifacts in `dir`, ordered newest-first by filesystem `mtimeMs`.
 * @param {String} dir Per-run JSONL directory.
 * @param {String[]|null} [existingNames=null] Optional pre-listed `.jsonl` leaf names in `dir`.
 * @returns {Promise<Array<{filePath: String, mtimeMs: Number}>>}
 */
export async function listJsonlDirectoryFiles(dir, existingNames = null) {
    const names = existingNames ?? await listJsonlDirectoryNames(dir);

    if (!names.length) return [];

    const files = await Promise.all(names.map(async name => {
        const filePath = path.join(dir, name);

        return {filePath, mtimeMs: (await fs.stat(filePath)).mtimeMs};
    }));

    return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * @summary Reads the newest valid JSON object line from a per-run JSONL file, falling back across
 * a torn final append so crash-truncated tails never erase preceding durable rows.
 * @param {String} filePath Per-run JSONL file path.
 * @returns {Promise<Object|null>}
 */
export async function readLatestValidJsonlRecord(filePath) {
    const text = await readUtf8OrNull(filePath);

    if (text === null) return null;

    const lines = text.split('\n');

    for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index].trim();

        if (!line) continue;
        try {
            const entry = JSON.parse(line);

            if (entry && typeof entry === 'object' && !Array.isArray(entry)) return entry;
        } catch {
            // A torn final append cannot erase the preceding durable record.
        }
    }

    return null;
}

/**
 * @summary Prunes a per-run JSONL directory down to the newest `retentionLimit` non-exempt
 * artifacts ordered by `mtimeMs`. Exempt artifacts are never evicted and never count against `retentionLimit`.
 * @param {Object} [options] `{dir, retentionLimit, isRetainedExempt}`.
 * @returns {Promise<Number>} Count of artifacts removed.
 */
export async function pruneJsonlDirectory({dir, retentionLimit, isRetainedExempt = null} = {}) {
    if (!dir || !Number.isFinite(retentionLimit) || retentionLimit <= 0) return 0;

    const names = await listJsonlDirectoryNames(dir);

    if (names.length <= retentionLimit) return 0;

    const files    = await listJsonlDirectoryFiles(dir, names),
          prunable = typeof isRetainedExempt === 'function'
              ? (await Promise.all(files.map(async file => (await isRetainedExempt(file)) ? null : file))).filter(Boolean)
              : files,
          toRemove = prunable.slice(retentionLimit);

    await Promise.all(toRemove.map(file => fs.rm(file.filePath, {force: true})));

    return toRemove.length;
}

/**
 * @summary Reads up to `limit` most-recent valid records from a per-run JSONL directory, sorted
 * newest-first by `getSortTime`.
 * @param {Object} [options] `{dir, limit, getSortTime}`.
 * @returns {Promise<Object[]>}
 */
export async function readRecentJsonlDirectoryRecords({dir, limit, getSortTime} = {}) {
    if (!dir || !Number.isFinite(limit) || limit <= 0) return [];

    const files   = await listJsonlDirectoryFiles(dir),
          entries = [];

    for (const file of files) {
        if (entries.length >= limit) break;

        const entry = await readLatestValidJsonlRecord(file.filePath);

        if (entry) entries.push(entry);
    }

    return entries
        .sort((a, b) => getSortTime(b) - getSortTime(a))
        .slice(0, limit);
}

/**
 * @summary Creates bound per-run JSONL directory helpers (`getFileName`, `prune`, `readRecent`).
 * @param {Object} config `{idParamName, getFileNameCaller, getSortTime, isRetainedExempt}`.
 * @returns {{getFileName: Function, prune: Function, readRecent: Function}}
 */
export function createPerRunJsonlStore({getFileNameCaller, getSortTime, idParamName, isRetainedExempt = null}) {
    return {
        getFileName: id => getPerRunJsonlFileName(id, idParamName, getFileNameCaller),
        prune      : ({dir, retentionLimit} = {}) => pruneJsonlDirectory({dir, isRetainedExempt, retentionLimit}),
        readRecent : ({dir, limit} = {}) => readRecentJsonlDirectoryRecords({dir, getSortTime, limit})
    };
}

/**
 * @summary Reads and parses a JSON state marker file, returning `null` when absent.
 * @param {String} filePath Marker file path.
 * @param {Object} [options] `{swallowErrors}` — return `null` on corrupt JSON or read failures.
 * @returns {Promise<Object|null>}
 */
export async function readJsonStateFile(filePath, {swallowErrors = false} = {}) {
    try {
        const text = await readUtf8OrNull(filePath);

        return text === null ? null : JSON.parse(text);
    } catch (error) {
        if (swallowErrors) return null;
        throw error;
    }
}

/**
 * @summary Writes a pretty-printed JSON state marker atomically via {@link writeFileAtomic}.
 * @param {String} filePath Marker file path.
 * @param {Object} state JSON-serializable marker payload.
 * @param {Object} [options] Options forwarded to {@link writeFileAtomic}.
 * @returns {Promise<String>} The `filePath` argument written.
 */
export async function writeJsonStateFile(filePath, state, options = {}) {
    await writeFileAtomic(filePath, `${JSON.stringify(state, null, 2)}\n`, options);

    return filePath;
}
