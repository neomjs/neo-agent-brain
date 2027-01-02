import {spawn}         from 'node:child_process';
import fsPromises      from 'node:fs/promises';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

import {isUrgentWakeEvent, MESSAGE_WAKE_MAX_AGE_MS} from '../../../../services/memory-core/wakeCoalescePolicy.mjs';
import {writeFileAtomic}                            from '../../../../services/shared/atomicFileWrite.mjs';
import {isEntryModule}                              from '../../../../services/shared/isEntryModule.mjs';

/**
 * @module ai/scripts/lifecycle/hooks/claude/urgentMailHook
 * @summary Hands a Claude session its unread high-priority direct mail while it works.
 *
 * `wakeListenerHook` speaks when a turn ends, and a fresh or a woken turn runs with no listener at all. A seat
 * in a long turn is the seat that is spending, so a stop sent to it arrived after the work it was meant to
 * stop. Three arms share one record per session:
 * - Before each model request (`PostToolBatch`) the hook hands over each urgent message in the record once,
 *   and starts the watcher when none runs. It reaches no plane: the harness holds the request for it.
 * - The watcher, a process of its own, reads the seat's direct mail every {@link READ_INTERVAL_MS} into the
 *   record, so the record is current when a long tool call returns. When the plane refuses the seat, the
 *   watcher ends, and no batch starts another for {@link LEASE_MS}.
 * - At the end of a turn (`Stop`, `StopFailure`) the hook ends the watcher. From there the listener polls.
 */

/** Where each session's record lives: beside the listeners' records, and outside every checkout. @type {String} */
export const STATE_RELATIVE = 'Library/Application Support/Neo/AgentOS/wake/urgent-mail';

/** How often the watcher reads the plane: the listener's cadence between turns. @type {Number} */
export const READ_INTERVAL_MS = 15000;

/** One budget for a whole read, so a plane that never answers cannot hold the watcher. @type {Number} */
export const READ_DEADLINE_MS = 30000;

/** The most rows one read asks for: an hour of one seat's direct mail, newest first. @type {Number} */
export const READ_LIMIT = 100;

/**
 * How long a watcher outlives the last batch of a turn that no `Stop` ended, such as an interrupted one. It
 * is longer than any tool call a turn waits for.
 * @type {Number}
 */
export const LEASE_MS = 30 * 60 * 1000;

/** A watcher that wrote nothing for this long is taken for dead: more than an interval and a whole read. @type {Number} */
export const WATCHER_STALE_MS = 60000;

/** How long a session's record is kept after its last write. @type {Number} */
export const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** A harness session id, as far as it may name a file. @type {RegExp} */
const SESSION_ID = /^[\w-]{1,128}$/;

/** @summary The session a payload names, or `null`. A subagent's turn is its parent's, which hears at its own batch. */
function sessionOf(payload) {
    const sessionId = payload?.session_id;

    return !payload?.agent_id && typeof sessionId === 'string' && SESSION_ID.test(sessionId) ? sessionId : null
}

/** @summary A record's two files. Each has one writer: the hook its batch file, the watcher its watch file. */
function statePaths(homeDir, sessionId) {
    const dir = path.join(homeDir, STATE_RELATIVE);

    return {dir, batch: path.join(dir, `${sessionId}.batch.json`), watch: path.join(dir, `${sessionId}.watch.json`)}
}

/** @summary Reads one file of a record. A missing or unreadable one reads as empty. */
async function readJson(file, fs) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'))
    } catch {
        return {}
    }
}

/**
 * @summary The rows a session is handed now. Pure.
 *
 * Urgent is the plane's own line for a message that interrupts ({@link isUrgentWakeEvent}): high priority
 * and not older than an hour. Mail to the seat alone counts, so a broadcast of any priority stays out, and
 * so does a message its sender sent without a wake.
 * @param {Object} options
 * @param {Object[]} options.rows Compact `list_messages` rows.
 * @param {String} options.identity The seat, `@login`.
 * @param {String[]} options.handed Message ids this session was handed already.
 * @param {Number} options.now Epoch ms.
 * @returns {Object[]}
 */
export function selectUrgentMail({rows, identity, handed, now}) {
    return rows.filter(row =>
        row.to === identity && row.readAt == null && !row.wakeSuppressed &&
        !handed.includes(row.messageId) && isUrgentWakeEvent({...row, type: 'message'}, now))
}

/**
 * @summary The line a session hears. It names the act and carries no "own lane first": a high-priority
 * message interrupts, which is why its digest carries no defer directive either.
 * @param {Object[]} rows At least one row of {@link selectUrgentMail}.
 * @returns {String}
 */
export function formatUrgentMail(rows) {
    const one = rows.length === 1;

    return `${one ? 'A high-priority direct message' : `${rows.length} high-priority direct messages`} arrived and ${one ? 'is' : 'are'} unread:\n` +
        rows.map(row => `- ${row.sentAt} · ${row.from} · ${JSON.stringify(row.subject)} · ${row.messageId}`).join('\n') +
        `\nOpen ${one ? 'it' : 'each'} with get_message before the next build, draw, push, merge or helper brief.`
}

/** @summary Whether a pid names a running process. One of another user exists as well. */
function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true
    } catch (error) {
        return error.code === 'EPERM'
    }
}

/**
 * @summary Whether the watcher a record names still runs.
 * @param {Object} options
 * @param {Object} options.watch The watch file, `{pid, beatAt}`.
 * @param {Number} options.now Epoch ms.
 * @param {Function} [options.isAlive=isProcessAlive]
 * @returns {Boolean}
 */
export function isWatcherLive({watch, now, isAlive = isProcessAlive}) {
    return Number.isInteger(watch.pid) && now - watch.beatAt <= WATCHER_STALE_MS && isAlive(watch.pid)
}

/** @summary Whether the record holds a refusal by the plane that is at most {@link LEASE_MS} old. Pure. */
export function isRefused({watch, now}) {
    return now - watch.refused?.at <= LEASE_MS
}

/**
 * @summary Starts a session's watcher as a process of its own, which outlives the hook run that started it.
 * @param {String} sessionId
 * @param {Function} [spawnProcess=spawn]
 */
export function startWatcher(sessionId, spawnProcess = spawn) {
    const child = spawnProcess(process.execPath, [fileURLToPath(import.meta.url), 'watch', sessionId], {detached: true, stdio: 'ignore'});

    // Without its watcher the session keeps its request and loses only the line
    child.on('error', () => {});
    child.unref()
}

/**
 * @summary One batch of a working session: the line it hears now, or `null`. Every batch renews the
 * watcher's lease, and a record that can't be written repeats a line rather than losing it.
 * @param {Object} options
 * @param {Object} options.payload The hook's parsed stdin: `session_id` names the session.
 * @param {String} [options.homeDir=os.homedir()]
 * @param {Number} [options.now=Date.now()]
 * @param {Object} [options.fs=fsPromises]
 * @param {Function} [options.isAlive] Whether a pid names a running process.
 * @param {Function} [options.start=startWatcher]
 * @returns {Promise<String|null>}
 */
export async function runBatch({payload, homeDir = os.homedir(), now = Date.now(), fs = fsPromises, isAlive, start = startWatcher} = {}) {
    const sessionId = sessionOf(payload);

    if (!sessionId) return null;

    const files          = statePaths(homeDir, sessionId),
          [batch, watch] = await Promise.all([readJson(files.batch, fs), readJson(files.watch, fs)]),
          handed         = Array.isArray(batch.handed) ? batch.handed : [],
          urgent         = selectUrgentMail({rows: Array.isArray(watch.rows) ? watch.rows : [], identity: watch.identity, handed, now});

    try {
        await writeFileAtomic(files.batch, JSON.stringify({batchAt: now, handed: [...handed, ...urgent.map(row => row.messageId)]}), {fsModule: fs});

        if (!isWatcherLive({watch, now, isAlive}) && !isRefused({watch, now})) start(sessionId)
    } catch {
        // The next batch tries again
    }

    return urgent.length > 0 ? formatUrgentMail(urgent) : null
}

/**
 * @summary The end of a turn: the session's lease ends, and its watcher with it.
 * @param {Object} options
 * @param {Object} options.payload The hook's parsed stdin.
 * @param {String} [options.homeDir=os.homedir()]
 * @param {Object} [options.fs=fsPromises]
 * @returns {Promise<void>}
 */
export async function runStop({payload, homeDir = os.homedir(), fs = fsPromises} = {}) {
    const sessionId = sessionOf(payload);

    if (!sessionId) return;

    const {batch: file} = statePaths(homeDir, sessionId),
          batch         = await readJson(file, fs);

    // Only a session that ran a batch has a watcher to end
    if (batch.batchAt > 0) await writeFileAtomic(file, JSON.stringify({...batch, batchAt: 0}), {fsModule: fs})
}

/**
 * @summary Reads the seat's direct mail of the last hour from its plane, and stamps nothing.
 *
 * An ordinary `list_messages` records its rows as seen. An `observer` read does not, so the inbox stays as
 * the session left it, and the digest at the end of the turn still lists what this hook handed over.
 * @param {Object} [options]
 * @param {Number} [options.now=Date.now()]
 * @param {Object} [options.config] Injected `{planeBase, planeBearer, identity}`; read from the seat leaves when absent.
 * @param {Function} [options.connect] Replaces `connectSeatPlane`.
 * @returns {Promise<Object>} `{identity, rows}`, or `{refused}` with the reason when the plane refused the seat.
 * @throws {Error} When the plane gives no session and did not refuse the seat, or answers without rows.
 */
export async function readDirectMail({now = Date.now(), config, connect} = {}) {
    const seat    = config ?? await (await import('../seatConfig.mjs')).readSeatConfig(),
          session = await (connect ?? (await import('../../../../daemons/wake/armSeatWakePull.mjs')).connectSeatPlane)(seat);

    if (session.refused) return {refused: session.reason};
    if (!session.client) throw new Error(session.reason);

    try {
        const {messages} = await session.client.callTool('list_messages', {
            directOnly: true,
            limit     : READ_LIMIT,
            observer  : {scope: 'own'},
            projection: 'compact',
            since     : new Date(now - MESSAGE_WAKE_MAX_AGE_MS).toISOString()
        });

        if (!Array.isArray(messages)) throw new Error('the plane answered without rows');

        return {identity: session.identity, rows: messages}
    } finally {
        await Promise.resolve(session.client.close?.()).catch(() => {})
    }
}

/** @summary Settles a read within its budget: its answer, or `null` when it failed or came too late. */
function withinDeadline(reading, deadlineMs) {
    let timer;

    return Promise.race([
        reading.catch(() => null),
        new Promise(resolve => {timer = setTimeout(resolve, deadlineMs, null)})
    ]).finally(() => clearTimeout(timer))
}

/** @summary Removes the records no session wrote for {@link STATE_MAX_AGE_MS}. */
async function pruneStates(dir, now, fs) {
    for (const name of await fs.readdir(dir)) {
        const file = path.join(dir, name);

        if (name.endsWith('.json') && now - (await fs.stat(file)).mtimeMs > STATE_MAX_AGE_MS) await fs.rm(file, {force: true})
    }
}

/**
 * @summary A session's watcher: it keeps the record current until the turn ends.
 *
 * Taking the record ends an older watcher at its next write, and keeps the rows that one read. A read that
 * fails or comes too late keeps the last rows. It ends when the lease ran out ({@link runStop}, or
 * {@link LEASE_MS} without a batch), when another watcher took the record, and when the plane refused the
 * seat, which leaves the refusal in the record in place of the rows.
 * @param {Object} options
 * @param {String} options.sessionId
 * @param {String} [options.homeDir=os.homedir()]
 * @param {Function} [options.read=readDirectMail]
 * @param {Object} [options.fs=fsPromises]
 * @param {Function} [options.sleep]
 * @param {Function} [options.now=Date.now]
 * @param {Number} [options.pid=process.pid] This watcher.
 * @param {Number} [options.deadlineMs=READ_DEADLINE_MS]
 * @returns {Promise<String>} Why it ended.
 */
export async function runWatcher({
    sessionId,
    homeDir    = os.homedir(),
    read       = readDirectMail,
    fs         = fsPromises,
    sleep      = ms => new Promise(resolve => setTimeout(resolve, ms)),
    now        = Date.now,
    pid        = process.pid,
    deadlineMs = READ_DEADLINE_MS
} = {}) {
    const files = statePaths(homeDir, sessionId),
          write = record => writeFileAtomic(files.watch, JSON.stringify(record), {fsModule: fs});

    // This watcher asks the plane itself, so an older refusal does not outlive the takeover
    let watch = {...await readJson(files.watch, fs), beatAt: now(), pid, refused: undefined};

    await write(watch);
    await pruneStates(files.dir, now(), fs).catch(() => {});

    for (;;) {
        if (!(now() - (await readJson(files.batch, fs)).batchAt <= LEASE_MS)) return 'the turn ended';

        const answer = await withinDeadline(read({now: now()}), deadlineMs);

        if ((await readJson(files.watch, fs)).pid !== pid) return 'another watcher took the record';

        if (answer?.refused) {
            await write({...watch, beatAt: now(), rows: [], refused: {reason: answer.refused, at: now()}});
            return 'the plane refused the seat'
        }

        watch = {...watch, ...answer, beatAt: now()};
        await write(watch);
        await sleep(READ_INTERVAL_MS)
    }
}

async function main() {
    const [arm, sessionId] = process.argv.slice(2);

    if (arm === 'watch') {
        if (SESSION_ID.test(sessionId ?? '')) await runWatcher({sessionId}).catch(() => {});

        // By hand, because a read past its deadline still holds the process open
        process.exit(0)
    }

    let raw = '';

    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;

    const payload = JSON.parse(raw);

    if (arm === 'stop') return runStop({payload});

    const additionalContext = await runBatch({payload});

    if (additionalContext) {
        process.stdout.write(JSON.stringify({hookSpecificOutput: {hookEventName: payload.hook_event_name, additionalContext}}))
    }
}

if (isEntryModule(import.meta.url)) {
    // Mail that can't be read costs the session its line, never its request
    await main().catch(error => console.error(`[WARN] [urgent-mail] not read: ${error?.message || error}`))
}
