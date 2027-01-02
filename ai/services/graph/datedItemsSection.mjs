import fs from 'node:fs';

/**
 * @module ai/services/graph/datedItemsSection
 * @summary Pure scalar-path reader for the business repository's `strategy/dated-items.json`
 * (`dated-items.v1` schema).
 *
 * Reads the dated-items register from an operator-placed file path (`datedItemsSourcePath`)
 * without reading environment variables or persisting any derived state. Partitioning is
 * computed on read against the UTC calendar date of `now`:
 * - `overdue`: `state !== 'receipted'` and `due` is an ISO date (`YYYY-MM-DD`) strictly before today (UTC).
 * - `next`: `state !== 'receipted'` and `due` is an ISO date (`YYYY-MM-DD`) today or later (UTC),
 *   sorted by `due` ascending and bounded to the three soonest rows.
 * - `missing`: `state !== 'receipted'` and `due` is `null`.
 *
 * Load-bearing invariants:
 * 1. Only `state === 'receipted'` lets a row leave; the text in `receipt` is never read.
 * 2. Nothing is stored — overdue state is derived on every read, avoiding stale stored flags.
 * 3. An empty `sourcePath` returns `{status: 'unconfigured'}`; a missing/corrupt file or any
 *    `schema` other than `'dated-items.v1'` returns `{status: 'unreadable', reason}`.
 */

/**
 * Canonical schema identifier for `strategy/dated-items.json`.
 * @type {String}
 */
export const DATED_ITEMS_SCHEMA = 'dated-items.v1';

/**
 * Maximum number of upcoming rows returned in the `next` bucket.
 * @type {Number}
 */
export const DATED_ITEMS_NEXT_LIMIT = 3;

/**
 * `kind` of a look back, the row in which a seat decides what it stops.
 * @type {String}
 */
export const LOOK_BACK_KIND = 'look-back';

/**
 * `kind` of an open P0, which only the operator closes. It needs no date, and its `seats` name whom it binds.
 * @type {String}
 */
export const P0_KIND = 'p0';

/**
 * `kind` of a mountain, the one large outcome its `seats` work on for weeks. It has no date.
 * @type {String}
 */
export const MOUNTAIN_KIND = 'mountain';

/**
 * How many days ahead of its date a row already is its owner's next promise.
 * @type {Number}
 */
export const NEXT_PROMISE_DAYS = 7;

/**
 * How many days lie between two look backs on one repository at the most.
 * @type {Number}
 */
export const LOOK_BACK_DAYS = 2;

const
    DAY_MS          = 86_400_000,
    ISO_DATE_REGEXP = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @summary Normalizes a Date, ISO string, `'YYYY-MM-DD'` date string, or epoch millisecond timestamp
 * into a UTC `'YYYY-MM-DD'` date string.
 * @param {Date|String|Number} [now=new Date()] Clock input.
 * @returns {String} UTC calendar date (`YYYY-MM-DD`).
 */
export function toUtcDateString(now = new Date()) {
    if (typeof now === 'string' && ISO_DATE_REGEXP.test(now.trim())) {
        return now.trim();
    }

    const date = now instanceof Date ? now : new Date(now);

    if (Number.isNaN(date.getTime())) {
        throw new TypeError(`readDatedItems: invalid "now" value: ${String(now)}`);
    }

    return date.toISOString().slice(0, 10);
}

/**
 * @summary Computes the number of whole UTC calendar days a `YYYY-MM-DD` due date is past `today`.
 * @param {String} due ISO calendar date (`YYYY-MM-DD`).
 * @param {String} today Current UTC calendar date (`YYYY-MM-DD`).
 * @returns {Number} Whole UTC days past due (`>= 0`).
 */
export function computeDaysOverdue(due, today) {
    const dueMs   = Date.parse(`${due}T00:00:00.000Z`),
          todayMs = Date.parse(`${today}T00:00:00.000Z`);

    if (!Number.isFinite(dueMs) || !Number.isFinite(todayMs) || todayMs <= dueMs) {
        return 0;
    }

    return Math.round((todayMs - dueMs) / DAY_MS);
}

/**
 * @summary Parses the text of a `dated-items.v1` register, or says why it is none.
 * @param {String} text
 * @returns {{rows: Object[]}|{reason: String}}
 */
export function parseDatedItems(text) {
    let register;

    try {
        register = JSON.parse(text);
    } catch (error) {
        return {reason: error?.message || 'invalid JSON'};
    }

    if (!register || typeof register !== 'object' || Array.isArray(register)) {
        return {reason: 'register root must be a JSON object'};
    }

    if (register.schema !== DATED_ITEMS_SCHEMA) {
        return {reason: `unexpected schema: ${String(register.schema ?? 'missing')} (expected ${DATED_ITEMS_SCHEMA})`};
    }

    return Array.isArray(register.rows) ? {rows: register.rows} : {reason: 'missing rows array'};
}

/**
 * @summary Reads and partitions the `dated-items.v1` register into `overdue`, `next`, and `missing` buckets.
 *
 * Pure function over its scalar `sourcePath` and `now` inputs; reads no environment variables.
 *
 * @param {Object} [options={}]
 * @param {String} [options.sourcePath=''] Resolved `datedItemsSourcePath` leaf value.
 * @param {Date|String|Number} [options.now=new Date()] Current time used to derive the UTC calendar date.
 * @param {String} [options.owner] Handle without `@`; only rows whose `owner` or `seats` name it are read, and `next`
 *   holds all of them.
 * @param {Function} [options.readFile=fs.readFileSync] Injectable file reader (`(path, 'utf8') => string`).
 * @returns {{
 *   status: ('unconfigured'|'unreadable'|'ok'),
 *   sourcePath: String,
 *   today: String,
 *   reason?: String,
 *   overdue: Object[],
 *   next: Object[],
 *   missing: Object[]
 * }}
 */
export function readDatedItems({
    sourcePath = '',
    now        = new Date(),
    owner,
    readFile   = fs.readFileSync
} = {}) {
    const today = toUtcDateString(now);

    if (typeof sourcePath !== 'string' || sourcePath.trim() === '') {
        return {
            status    : 'unconfigured',
            sourcePath: '',
            today,
            overdue   : [],
            next      : [],
            missing   : []
        };
    }

    const trimmedPath = sourcePath.trim();
    let   register;

    try {
        register = parseDatedItems(readFile(trimmedPath, 'utf8'));
    } catch (error) {
        register = {reason: error?.code || error?.message || 'unreadable'};
    }

    if (!register.rows) {
        return {
            status    : 'unreadable',
            sourcePath: trimmedPath,
            today,
            reason    : register.reason,
            overdue   : [],
            next      : [],
            missing   : []
        };
    }

    const overdue        = [],
          nextCandidates = [],
          missing        = [];

    register.rows.forEach((row, index) => {
        if (!row || typeof row !== 'object' || (owner && row.owner !== owner && !(Array.isArray(row.seats) && row.seats.includes(owner)))) {
            return;
        }

        // Only `state: 'receipted'` lets a row leave; `row.receipt` is never read.
        if (row.state === 'receipted') {
            return;
        }

        if (row.due === null || row.due === undefined) {
            missing.push(row);
            return;
        }

        if (typeof row.due === 'string' && ISO_DATE_REGEXP.test(row.due)) {
            if (row.due < today) {
                overdue.push(row);
            } else {
                nextCandidates.push({row, index});
            }
        }
    });

    const next = nextCandidates
        .sort((a, b) => a.row.due !== b.row.due ? a.row.due.localeCompare(b.row.due) : a.index - b.index)
        .slice(0, owner ? undefined : DATED_ITEMS_NEXT_LIMIT)
        .map(entry => entry.row);

    return {
        status    : 'ok',
        sourcePath: trimmedPath,
        today,
        overdue,
        next,
        missing
    };
}

/** @summary Picks the first open row of a kind, dated or not, out of one {@link readDatedItems} answer, or `null`. */
const findOpen = ({overdue, next, missing}, kind) => [...overdue, ...next, ...missing].find(row => row.kind === kind) ?? null;

/**
 * @summary Returns the open P0 that binds a seat, dated or not, or `null`.
 * @param {Object} options
 * @param {String} options.identity The seat, `@<handle>`.
 * @param {String} [options.sourcePath] As in {@link readDatedItems}.
 * @param {Function} [options.readFile] As in {@link readDatedItems}.
 * @returns {Object|null}
 */
export function readOpenP0({identity, readFile, sourcePath}) {
    return findOpen(readDatedItems({owner: identity.replace(/^@/, ''), readFile, sourcePath}), P0_KIND);
}

/**
 * @summary Returns the mountain a seat works on, or `null`.
 * @param {Object} options As in {@link readOpenP0}.
 * @returns {Object|null}
 */
export function readMountain({identity, readFile, sourcePath}) {
    return findOpen(readDatedItems({owner: identity.replace(/^@/, ''), readFile, sourcePath}), MOUNTAIN_KIND);
}

/**
 * @summary Returns the one row a seat has to move first: an open P0 ({@link readOpenP0}), then its look back once it is
 * due, else its open row with the earliest date, overdue or due within {@link NEXT_PROMISE_DAYS}.
 *
 * The look back comes before an older missed row, because it decides what becomes of that one. A row whose date
 * was moved is still found here, while `overdue` loses it.
 * @param {Object} options
 * @param {String} options.identity The seat, `@<handle>`.
 * @param {Date|String|Number} [options.now=new Date()]
 * @param {String} [options.sourcePath] As in {@link readDatedItems}.
 * @param {Function} [options.readFile] As in {@link readDatedItems}.
 * @returns {Object|null} The register row, `null` without one or without a readable register.
 */
export function readNextPromise({identity, now = new Date(), readFile, sourcePath}) {
    const items                  = readDatedItems({now, owner: identity.replace(/^@/, ''), readFile, sourcePath}),
          {overdue, next, today} = items,
          lastDay                = toUtcDateString(Date.parse(today) + NEXT_PROMISE_DAYS * DAY_MS),
          isLookBackDue          = row => row.kind === LOOK_BACK_KIND && row.due <= today;

    return findOpen(items, P0_KIND) ?? [...overdue, ...next]
        .filter(row => row.due <= lastDay)
        .sort((a, b) => isLookBackDue(b) - isLookBackDue(a) || a.due.localeCompare(b.due))[0] ?? null;
}

/**
 * @summary Returns the look back that a repository owes on this UTC day, or `null`.
 *
 * A row counts from its `due`, and at the latest {@link LOOK_BACK_DAYS} after the day it was opened, so a moved date gains
 * nothing. Where every round is receipted, the next one is owed {@link LOOK_BACK_DAYS} after the newest: without that, a
 * round that nobody opens would free its repository for good.
 * @param {Object} options
 * @param {Date|String|Number} [options.now=new Date()]
 * @param {String} options.repository Its name without the owner.
 * @param {Object[]} options.rows The register's rows, see {@link parseDatedItems}.
 * @returns {{row: Object, due: String, opened: Boolean}|null} The row owed longest and the day it was owed. Where nobody
 *     `opened` the owed round, `row` is the one before it.
 */
export function findOverdueLookBack({now = new Date(), repository, rows}) {
    const today  = toUtcDateString(now),
          name   = repository.toLowerCase(),
          isDay  = day => typeof day === 'string' && ISO_DATE_REGEXP.test(day) && Number.isFinite(Date.parse(day)),
          later  = day => toUtcDateString(Date.parse(day) + LOOK_BACK_DAYS * DAY_MS),
          byDue  = (a, b) => a.due.localeCompare(b.due),
          rounds = rows.filter(row => row?.kind === LOOK_BACK_KIND && Array.isArray(row.repositories) && row.repositories.includes(name)),
          newest = rounds.filter(row => isDay(row.due)).sort(byDue).at(-1),
          open   = rounds.filter(row => row.state !== 'receipted')
              .map(row => ({row, due: [row.due, isDay(row.firstNamed) && later(row.firstNamed)].filter(isDay).sort()[0], opened: true})),
          owed   = open.length || !newest ? open : [{row: newest, due: later(newest.due), opened: false}];

    return owed.filter(({due}) => due < today).sort(byDue)[0] ?? null;
}
