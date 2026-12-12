// Bootstrap Neo namespace BEFORE importing runtime config; `ConfigProvider` consumes core utilities
// through `Neo.gatekeep()` / `Neo.isObject()` once the config module is loaded.
import Neo                             from 'neo.mjs/src/Neo.mjs';
import * as core                       from 'neo.mjs/src/core/_export.mjs';
import {Command, InvalidArgumentError} from 'commander';
import Database                        from 'better-sqlite3';
import path                            from 'path';
import {setTimeout as pause}           from 'node:timers/promises';
import {isEntryModule}                 from '../../services/shared/isEntryModule.mjs';

/**
 * @module ai.scripts.maintenance.compactGraphLog
 * @summary Keeps the newest GraphLog rows and deletes the rest. A dry run unless `--apply` is given.
 *
 * `GraphLog` is the Native Edge Graph's change log. A process starts reading it at the newest row when it boots, and a
 * client that returns with a position older than the kept tail is answered from current state
 * (`WakeSubscriptionService#_collectSubscriptionEvents`). So no reader needs an older row. The script does not ask where
 * the readers are, because a client keeps its position to itself.
 *
 * Usage:
 *   node ai/scripts/maintenance/compactGraphLog.mjs
 *   node ai/scripts/maintenance/compactGraphLog.mjs --apply --json
 *   node ai/scripts/maintenance/compactGraphLog.mjs --apply --vacuum
 *
 * @see ai/graph/storage/SQLite.mjs
 */

/**
 * The tail must outlast the longest time a living process goes without reading the graph, because
 * `Database#syncCache` takes a missing row for "nothing changed". This is about eight days at the highest growth
 * measured, 634,000 rows a day.
 * @type {Number}
 */
export const DEFAULT_KEEP_ROWS = 5000000;

const
    BATCH_ROWS     = 50000,
    BATCH_PAUSE_MS = 25;

/**
 * @summary Deletes every GraphLog row older than the newest `keepRows`, in short transactions.
 *
 * SQLite has one write lock, and a writer that waits for it only polls. The pause between two transactions is what lets
 * the Memory Core write while a long backlog goes.
 * @param {Object} options
 * @param {String} options.dbPath
 * @param {Number} [options.keepRows=DEFAULT_KEEP_ROWS]
 * @param {Number} [options.batchRows=BATCH_ROWS] Rows one transaction deletes.
 * @param {Boolean} [options.apply=false] Without it nothing is deleted.
 * @param {Boolean} [options.vacuum=false] Rewrites the file afterwards, which blocks every writer until it is done.
 * @returns {Promise<{success:Boolean, status:String, keepRows:Number, cutoffLogId:Number, eligibleRows:Number, deletedRows:Number}>}
 */
export async function runGraphLogCompaction({
    dbPath,
    keepRows  = DEFAULT_KEEP_ROWS,
    batchRows = BATCH_ROWS,
    apply     = false,
    vacuum    = false
}) {
    const db = new Database(dbPath, {fileMustExist: true});

    try {
        db.pragma('journal_mode = WAL');
        db.pragma('busy_timeout = 5000');

        const
            // Two subqueries, because SQLite reads the whole table for MIN and MAX in one SELECT.
            {oldest, newest} = db.prepare(`
                SELECT (SELECT MIN(log_id) FROM GraphLog) AS oldest, (SELECT MAX(log_id) FROM GraphLog) AS newest
            `).get(),
            cutoffLogId  = Math.max(0, newest - keepRows),
            eligibleRows = Math.max(0, cutoffLogId - (oldest ?? 1) + 1),
            remove       = db.prepare('DELETE FROM GraphLog WHERE log_id <= ?');

        let deletedRows = 0;

        if (apply && eligibleRows > 0) {
            for (let upTo = oldest - 1; upTo < cutoffLogId;) {
                upTo         = Math.min(upTo + batchRows, cutoffLogId);
                deletedRows += remove.run(upTo).changes;

                await pause(BATCH_PAUSE_MS)
            }

            db.pragma('wal_checkpoint(TRUNCATE)');

            if (vacuum) {
                db.exec('VACUUM')
            }
        }

        return {
            success: true,
            status : eligibleRows === 0 ? 'up-to-date' : apply ? 'applied' : 'dry-run',
            keepRows,
            cutoffLogId,
            eligibleRows,
            deletedRows
        }
    } finally {
        db.close()
    }
}

/**
 * @summary Parses the `--keep-rows` value.
 * @param {String} value
 * @returns {Number}
 */
function parseKeepRows(value) {
    const rows = Number(value);

    if (!Number.isSafeInteger(rows) || rows < 1) {
        throw new InvalidArgumentError('It must be a positive integer.')
    }

    return rows
}

/**
 * @summary Runs the CLI from process argv.
 * @param {String[]} argv
 * @returns {Promise<void>}
 */
export async function runCli(argv = process.argv) {
    const
        {default: aiConfig}                 = await import('../../mcp/server/memory-core/config.mjs'),
        {apply, db, json, keepRows, vacuum} = new Command()
            .name('compactGraphLog')
            .description('Keeps the newest GraphLog rows and deletes the rest.')
            .option('--apply', 'Delete the rows. Without this flag the script only reports them.', false)
            .option('--db <path>', 'SQLite graph db path.', aiConfig.storagePaths.graph)
            .option('--keep-rows <rows>', 'Newest rows to keep.', parseKeepRows, DEFAULT_KEEP_ROWS)
            .option('--json', 'Emit one machine-readable outcome on stdout instead of the report.', false)
            .option('--vacuum', 'Run VACUUM after the deletion to shrink the file. Blocks every writer meanwhile.', false)
            .parse(argv)
            .opts(),
        outcome = await runGraphLogCompaction({apply, dbPath: path.resolve(db), keepRows, vacuum});

    console.log(json ? JSON.stringify(outcome) : [
        `GraphLog compaction: ${outcome.status}`,
        `  keeps the newest ${keepRows} rows; ${outcome.eligibleRows} older rows up to log_id ${outcome.cutoffLogId}`,
        `  deleted: ${outcome.deletedRows}`
    ].join('\n'))
}

if (isEntryModule(import.meta.url)) {
    await runCli();
}
