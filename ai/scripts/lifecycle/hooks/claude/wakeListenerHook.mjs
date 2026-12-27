import {execFile}  from 'node:child_process';
import fsPromises  from 'node:fs/promises';
import os          from 'node:os';
import path        from 'node:path';
import {promisify} from 'node:util';

import {connectSeatPlane, resolvePullRoute, seatPlaneGap} from '../../../../daemons/wake/armSeatWakePull.mjs';
import {toBareIdentity}                                   from '../../../../daemons/wake/armSeatWakeRoute.mjs';
import {withOutboxLock}                                   from '../../../../daemons/wake/outboxLock.mjs';
import {readHookPayload}                                  from '../../../../mcp/server/memory-core/helpers/TurnPresenceHookWriter.mjs';
import {readHandoverLine}                                 from './contextGaugeHook.mjs';
import {readSeatConfig}                                   from '../seatConfig.mjs';
import {isEntryModule}                                    from '../../../../services/shared/isEntryModule.mjs';
import {writeFileAtomic}                                  from '../../../../services/shared/atomicFileWrite.mjs';
import {utcPsEnv}                                         from '../../../../services/shared/processStartTime.mjs';

const execFileAsync = promisify(execFile);

/**
 * Where each seat's listener record lives: one file per identity, beside the receiver's own state, and
 * outside every checkout, because a seat's sessions may run in several.
 * @type {String}
 */
export const LISTENER_STATE_RELATIVE = 'Library/Application Support/Neo/AgentOS/wake/listeners';

/**
 * How often the owning listener polls. Each poll stamps `lastPollAt` on the subscription, which the
 * graph logs as one row, so the cadence is a cost as well as a latency.
 * @type {Number}
 */
export const POLL_INTERVAL_MS = 15000;

/**
 * Ceiling for the doubling back-off after a failed connect, poll, or non-quota transient failure.
 * @type {Number}
 */
export const MAX_BACKOFF_MS = 120000;

/**
 * Ceiling for the doubling back-off after consecutive `rate_limit` `StopFailure` turns (30 min).
 * Brief burst limits still recover at `15 s → 120 s`; sustained 5-hour or weekly quota exhaustion
 * ramps to 30 min so a rate-limited seat neither storms the API every 2 min nor stays deaf after reset.
 * @type {Number}
 */
export const RATE_LIMIT_MAX_BACKOFF_MS = 30 * 60 * 1000;

/**
 * The event Claude Code runs instead of `Stop` when a turn ends on an API error. Its payload's `error`
 * names the class.
 * @type {String}
 */
export const FAILURE_EVENT = 'StopFailure';

/**
 * `StopFailure` errors a later turn may not repeat, so the listener re-arms after them. Every other class
 * (an auth or billing failure, an invalid request, a missing model) fails each rewake the same way and would
 * spend the wake again: those wait for the next turn that reaches `Stop`, such as the operator's prompt
 * after signing the seat in.
 * @type {Set<String>}
 */
export const TRANSIENT_FAILURES = new Set(['overloaded', 'rate_limit', 'server_error', 'unknown']);

/**
 * `StopFailure` errors only the operator repairs: the seat's account is signed out, refused or unpaid.
 * Fleet reads one in the seat's listener record as the seat needing its sign-in.
 * @type {Set<String>}
 */
export const AUTH_FAILURES = new Set(['account_on_hold', 'authentication_failed', 'billing_error', 'cloud_credential_error', 'oauth_org_not_allowed']);

/**
 * Executables the harness may run a hook command through before it reaches `node`.
 * @type {Set<String>}
 */
const SHELLS = new Set(['bash', 'dash', 'env', 'fish', 'ksh', 'sh', 'zsh']);

/**
 * @summary The wait before a re-armed listener's first poll after `count` failed turns in a row: one poll
 * interval, doubling per failure, up to `maxBackoffMs`. Only consecutive `rate_limit` turns (`rateLimitCount`,
 * defaulting to `count` when omitted) ramp past `maxBackoffMs` up to `rateLimitMaxBackoffMs`, so a first
 * `rate_limit` after unrelated failures cannot inherit a 30-minute quota delay.
 * @param {Number} count
 * @param {Object} [options]
 * @param {String} [options.error] The `StopFailure` error class.
 * @param {Number} [options.rateLimitCount] Consecutive `rate_limit` failures in the current series.
 * @param {Number} [options.pollIntervalMs=POLL_INTERVAL_MS]
 * @param {Number} [options.maxBackoffMs=MAX_BACKOFF_MS]
 * @param {Number} [options.rateLimitMaxBackoffMs=RATE_LIMIT_MAX_BACKOFF_MS]
 * @returns {Number}
 */
export function failureBackoffMs(count, {
    error,
    rateLimitCount,
    pollIntervalMs        = POLL_INTERVAL_MS,
    maxBackoffMs          = MAX_BACKOFF_MS,
    rateLimitMaxBackoffMs = RATE_LIMIT_MAX_BACKOFF_MS
} = {}) {
    const general = Math.min(maxBackoffMs, pollIntervalMs * 2 ** Math.max(0, count - 1));

    if (error !== 'rate_limit') return general;

    const streak = rateLimitCount ?? count;

    return Math.max(general, Math.min(rateLimitMaxBackoffMs, pollIntervalMs * 2 ** Math.max(0, streak - 1)))
}

/**
 * @summary What the end of a turn settles in the seat's record. Pure.
 *
 * A wake moves the watermark past its events before the woken turn runs, so it records the session it
 * went to and the cursor it delivered from (`delivered`). That session's `Stop` commits the delivery. Its
 * `StopFailure` rolls the watermark back, so the next listener delivers the same events once more. The
 * owner's failed turns are counted until one of its turns reaches `Stop`, and consecutive `rate_limit`
 * turns are tracked separately (`rateLimitCount`) so mixed failure histories stay bounded at the normal
 * ceiling until a sustained quota series accumulates. A session that lost the seat settles only the
 * delivery it received: its turns say nothing about the owner's.
 * @param {Object} options
 * @param {String} [options.error] The `StopFailure` payload's `error`; absent when the turn reached `Stop`.
 * @param {Boolean} options.owns Whether the session whose turn ended owns the seat after this hook run.
 * @param {Object|null} options.record The seat's listener record.
 * @param {String} options.sessionId The session whose turn ended.
 * @returns {Object} Only the fields that change; a field set to `undefined` is dropped from the record.
 */
export function settleTurn({error, owns, record, sessionId}) {
    const mine = record?.delivered?.sessionId === sessionId;

    if (error === undefined) {
        return {
            ...(mine                    ? {delivered: undefined} : {}),
            ...(owns && record?.failure ? {failure  : undefined} : {})
        }
    }

    const prior = record?.failure,
          count = (prior?.count ?? 0) + 1,
          // A legacy record without `rateLimitCount` only proves its last failure was `rate_limit`,
          // not that earlier failures in `count` were too, so seed its consecutive streak at 1.
          priorStreak    = prior?.error === 'rate_limit'
              ? (Number.isInteger(prior.rateLimitCount) && prior.rateLimitCount > 0 ? prior.rateLimitCount : 1)
              : 0,
          rateLimitCount = error === 'rate_limit' ? priorStreak + 1 : undefined;

    return {
        ...(mine ? {watermark: record.delivered.from, delivered: undefined} : {}),
        ...(owns ? {failure: {error, count, ...(rateLimitCount !== undefined ? {rateLimitCount} : {})}} : {})
    }
}

/**
 * @summary Reads a process's parent, start time and command, or `null` once it is gone.
 *
 * The start time makes a pid an identity: a reused pid starts later, so it never matches a record.
 * @param {Number} pid
 * @param {Object} [options]
 * @param {Function} [options.exec=execFileAsync]
 * @returns {Promise<Object|null>} `{pid, ppid, startedAt, command}`
 */
export async function readProcess(pid, {exec = execFileAsync} = {}) {
    try {
        const {stdout} = await exec('ps', ['-o', 'ppid=,lstart=,command=', '-p', String(pid)], {env: utcPsEnv()}),
              match    = stdout.trim().match(/^(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/);

        return match ? {pid, ppid: Number(match[1]), startedAt: match[2].replace(/\s+/g, ' '), command: match[3]} : null
    } catch {
        // `ps -p` exits non-zero for a pid that does not exist.
        return null
    }
}

/**
 * @summary Finds the harness session this hook runs under: the nearest ancestor that is not a shell.
 *
 * The harness runs a hook command through a shell, which may or may not exec into `node`, so the
 * parent is either the session or a shell beneath it. Each Claude Code session is its own long-lived
 * process, so its pid and start time name the session's life.
 * @param {Object} [options]
 * @param {Number} [options.ppid=process.ppid]
 * @param {Function} [options.read=readProcess]
 * @returns {Promise<Object|null>}
 */
export async function findSessionProcess({ppid = process.ppid, read = readProcess} = {}) {
    let pid = ppid;

    for (let depth = 0; pid > 1 && depth < 8; depth++) {
        const proc = await read(pid);

        if (!proc) return null;
        if (!SHELLS.has(path.basename(proc.command.split(/\s+/)[0]))) return proc;

        pid = proc.ppid
    }

    return null
}

/**
 * @summary Is the process a record names still the same live process?
 * @param {Object} [proc] `{pid, startedAt}`
 * @param {Function} [read=readProcess]
 * @returns {Promise<Boolean>}
 */
export async function isLive(proc, read = readProcess) {
    return Boolean(proc?.pid) && (await read(proc.pid))?.startedAt === proc.startedAt
}

/**
 * @summary Decides what one hook run does with the seat. Pure.
 *
 * The live session that last received a prompt owns the seat. A prompt marks the session someone uses;
 * a process start does not, because resuming an old session starts a process that nobody may ever
 * prompt, and an owner that never reaches `Stop` never polls. So a prompt takes the seat from any other
 * owner, and a `Stop` polls only while its session owns the seat: another live owner was prompted
 * later. A dead or absent owner frees the seat for either event. An owning session whose listener is
 * already running arms nothing new, so a second `Stop` is a no-op. Owning needs the recorded process
 * alive: a resumed session keeps its id and may get the old PID back.
 * @param {Object} options
 * @param {String} [options.event] `UserPromptSubmit` claims; any other event listens.
 * @param {Object|null} options.record The seat's listener record.
 * @param {Object} options.me `{sessionId, session: {pid, startedAt}}`
 * @param {Object} options.live `{owner, listener}` — whether the record's session and listener still run.
 * @returns {String} `claim` or `already-owner` for a prompt; `listen`, `superseded` or `already-listening` otherwise.
 */
export function decideClaim({event, record, me, live}) {
    const owner = record?.owner,
          owned = live.owner && owner.sessionId === me.sessionId && owner.session.pid === me.session.pid;

    if (event === 'UserPromptSubmit') {
        return owned ? 'already-owner' : 'claim'
    }

    if (owned) {
        // A successful Stop after a failed turn supersedes a pending backoff sleeper so normal
        // polling resumes immediately without waiting out a prior failure delay.
        if (event !== FAILURE_EVENT && record?.failure) return 'listen';

        return live.listener ? 'already-listening' : 'listen'
    }

    return live.owner ? 'superseded' : 'listen'
}

async function readRecord(statePath, fs) {
    try {
        return JSON.parse(await fs.readFile(statePath, 'utf8'))
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error
    }
}

async function writeRecord(statePath, record, fs) {
    await writeFileAtomic(statePath, JSON.stringify(record, null, 2), {fsModule: fs})
}

/**
 * @summary Runs this session's listener until it has a digest to wake with, or a reason to stop.
 *
 * One record per seat holds the owning session, its listener and the watermark, so the next owner
 * inherits where the last one stopped. A watermark is a position in one plane's GraphLog, so it is kept
 * with the plane that wrote it, and a session on another plane starts from a fresh baseline instead.
 * The record is only read and written under its lock, and never held across a network call.
 *
 * The event decides the run ({@link decideClaim}). `UserPromptSubmit` only takes the seat and exits: the
 * harness holds the prompt for it, and the takeover makes an older poll stand down before this turn's
 * digest. `SessionStart` touches nothing, since a resumed session may never be prompted. `Stop` polls.
 * `StopFailure` first settles what its turn lost ({@link settleTurn}). It polls again only after a
 * {@link TRANSIENT_FAILURES} error, and only after {@link failureBackoffMs}; any other error holds the seat
 * without a listener, a running one included, until a turn reaches `Stop`.
 *
 * Polling stops with `exit: 0` when the plane is not configured, when another session was prompted
 * later, or when this session has ended. It returns `exit: 2` only with a digest, and only for
 * events past a stored watermark: a first poll records the baseline, because a seat's backlog is not
 * news. A credential the plane refuses for this seat stops it by name; any other connect or poll
 * failure backs off and retries.
 *
 * @param {Object} options
 * @param {Object} options.payload The hook's stdin: `session_id` names the session, `hook_event_name` the event.
 * @param {String} [options.homeDir=os.homedir()]
 * @param {Object} [options.config] Injected `{planeBase, planeBearer, identity}`; read from the seat leaves when absent.
 * @param {Function} [options.connect=connectSeatPlane]
 * @param {Function} [options.resolveRoute=resolvePullRoute]
 * @param {Function} [options.findSession=findSessionProcess]
 * @param {Function} [options.read=readProcess]
 * @param {Function} [options.lock=withOutboxLock]
 * @param {Function} [options.gauge=readHandoverLine] The line a digest opens with while the session's handover is due.
 * @param {Object} [options.fs=fsPromises]
 * @param {Function} [options.sleep]
 * @param {Number} [options.pid=process.pid] This listener.
 * @param {Number} [options.pollIntervalMs=POLL_INTERVAL_MS]
 * @param {Number} [options.maxBackoffMs=MAX_BACKOFF_MS]
 * @param {Number} [options.rateLimitMaxBackoffMs=RATE_LIMIT_MAX_BACKOFF_MS]
 * @returns {Promise<Object>} `{exit: 2, digest}` or `{exit: 0, reason}`.
 */
export async function runListener({
    payload,
    homeDir               = os.homedir(),
    config,
    connect               = connectSeatPlane,
    resolveRoute          = resolvePullRoute,
    findSession           = findSessionProcess,
    read                  = readProcess,
    lock                  = withOutboxLock,
    gauge                 = readHandoverLine,
    fs                    = fsPromises,
    sleep                 = ms => new Promise(resolve => setTimeout(resolve, ms)),
    pid                   = process.pid,
    pollIntervalMs        = POLL_INTERVAL_MS,
    maxBackoffMs          = MAX_BACKOFF_MS,
    rateLimitMaxBackoffMs = RATE_LIMIT_MAX_BACKOFF_MS
} = {}) {
    const sessionId = payload?.session_id,
          event     = payload?.hook_event_name,
          error     = event === FAILURE_EVENT ? String(payload?.error || 'unknown') : undefined;

    if (typeof sessionId !== 'string' || !sessionId) return {exit: 0, reason: 'the hook payload names no session_id'};
    if (event === 'SessionStart')                    return {exit: 0, reason: 'a session start claims nothing'};

    const seat = config ?? await readSeatConfig(),
          gap  = seatPlaneGap(seat);

    if (gap) return {exit: 0, reason: gap};

    const session = await findSession({read});

    if (!session) return {exit: 0, reason: 'the session process this hook runs under could not be named'};

    const me        = {sessionId, session: {pid: session.pid, startedAt: session.startedAt}},
          listener  = {pid, startedAt: (await read(pid))?.startedAt},
          source    = String(seat.planeBase).trim().replace(/\/+$/, ''),
          statePath = path.join(homeDir, LISTENER_STATE_RELATIVE, `${toBareIdentity(seat.identity)}.json`),
          mine      = record => record?.owner?.sessionId === sessionId &&
              record.listener?.pid === pid &&
              record.listener?.startedAt === listener.startedAt;

    await fs.mkdir(path.dirname(statePath), {recursive: true});

    const {claim: decision, failures, rateLimitCount} = await lock(statePath, async () => {
        const record  = await readRecord(statePath, fs),
              live    = {owner: await isLive(record?.owner?.session, read), listener: await isLive(record?.listener, read)},
              claim   = decideClaim({event, record, me, live}),
              owns    = claim === 'listen' || claim === 'already-listening',
              held    = error !== undefined && !TRANSIENT_FAILURES.has(error),
              settled = event === 'UserPromptSubmit' ? {} : settleTurn({error, owns, record, sessionId});

        if (claim === 'claim' || claim === 'listen') {
            await writeRecord(statePath, {
                ...record,
                ...settled,
                owner   : me,
                listener: claim === 'listen' && !held ? listener : null,
                ...(record?.source === source ? {} : {source, watermark: null})
            }, fs)
        } else if (owns && held) {
            // The running listener stands down too: its next digest would wake a session that fails the same way.
            await writeRecord(statePath, {...record, ...settled, listener: null}, fs)
        } else if (Object.keys(settled).length > 0) {
            // A turn that ended after its session lost the seat still settles what its wake delivered.
            await writeRecord(statePath, {...record, ...settled}, fs)
        }

        return {
            claim         : owns && held ? 'held' : claim,
            failures      : settled.failure?.count ?? 0,
            rateLimitCount: settled.failure?.rateLimitCount ?? 0
        }
    });

    if (decision === 'claim')  return {exit: 0, reason: 'claimed'};
    if (decision === 'held')   return {exit: 0, reason: `the turn failed on ${error}, which a rewake would repeat: the next turn that reaches Stop delivers the pending wakes`};
    if (decision !== 'listen') return {exit: 0, reason: decision};

    let backoff = 0, client = null, subscriptionId = null;

    if (failures > 0) await sleep(failureBackoffMs(failures, {error, rateLimitCount, pollIntervalMs, maxBackoffMs, rateLimitMaxBackoffMs}));

    try {
        for (;;) {
            const record = await lock(statePath, () => readRecord(statePath, fs));

            if (!mine(record))                return {exit: 0, reason: 'superseded'};
            if (!await isLive(me.session, read)) return {exit: 0, reason: 'its session ended'};

            try {
                if (!client) {
                    const session = await connect(seat);

                    if (session.refused) return {exit: 0, reason: session.reason};
                    if (!session.client) throw new Error(session.reason);

                    client         = session.client;
                    subscriptionId = await resolveRoute({client})
                }

                const baseline = record.watermark == null,
                      answer   = await client.callTool('manage_wake_subscription', {
                          action    : 'poll-digest',
                          sinceLogId: baseline ? 0 : record.watermark,
                          subscriptionId
                      }),
                      wake     = !baseline && answer.pending > 0 && typeof answer.digest === 'string',
                      // Read before the watermark moves: past that write, only the delivery may follow
                      line     = wake ? await gauge(payload).catch(() => null) : null;

                // Re-read before writing: a newer session that claimed during the poll keeps the old
                // watermark, and so receives these events itself.
                const kept = await lock(statePath, async () => {
                    const current = await readRecord(statePath, fs);

                    if (!mine(current)) return false;

                    await writeRecord(statePath, {
                        ...current,
                        watermark: answer.watermark ?? current.watermark,
                        listener : wake ? null : current.listener,
                        delivered: wake ? {sessionId, from: record.watermark} : current.delivered
                    }, fs);

                    return true
                });

                if (!kept) return {exit: 0, reason: 'superseded'};
                if (wake)  return {exit: 2, digest: line ? `${line}\n\n${answer.digest}` : answer.digest};

                backoff = 0;
                await sleep(pollIntervalMs)
            } catch {
                await Promise.resolve(client?.close?.()).catch(() => {});
                client  = null;
                backoff = Math.min(maxBackoffMs, backoff ? backoff * 2 : pollIntervalMs);
                await sleep(backoff)
            }
        }
    } finally {
        await Promise.resolve(client?.close?.()).catch(() => {})
    }
}

async function main() {
    let payload = null;

    try {
        payload = JSON.parse(await readHookPayload())
    } catch {
        // No payload means no session_id, which runListener reports.
    }

    const outcome = await runListener({payload})
        .catch(error => ({exit: 0, reason: `the listener threw: ${error?.message || error}`}));

    if (outcome.exit === 2) {
        // Exit 2 makes the harness wake the session with stderr as a system reminder. Write the digest
        // exactly, and exit only once it is flushed: a pipe on macOS is written asynchronously.
        process.stderr.write(outcome.digest, () => process.exit(2));
        return
    }

    console.error(`[INFO] [wake-listener] stopped: ${outcome.reason}`);
    process.exit(0)
}

if (isEntryModule(import.meta.url)) {
    await main();
}
