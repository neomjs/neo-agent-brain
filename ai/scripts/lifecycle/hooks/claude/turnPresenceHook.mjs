import crypto from 'node:crypto';
import fs     from 'node:fs';
import os     from 'node:os';
import path   from 'node:path';
import {
    readHookPayload,
    recordTurnPresenceFromHook
} from '../../../../mcp/server/memory-core/helpers/TurnPresenceHookWriter.mjs';
import {readClaudeWeeklyResetRule, readPlaneConfig, readSeatConfig, readTurnPresenceDeadlineMs} from '../seatConfig.mjs';
import {isEntryModule}                                                                          from '../../../../services/shared/isEntryModule.mjs';
import {hardQuotaCapacity, nextClaudeWeeklyReset}                                               from '../../../../daemons/wake/hardQuotaEvidence.mjs';
import {findUserDataDir}                                                                        from './seatModelGuardHook.mjs';

/**
 * @summary The key derivation's version, which prefixes every key; shared with `writerStampHook.mjs`. A changed
 * derivation must change it: the plane then reads the old and the new key as two writers and holds the
 * rotation instead of releasing it.
 * @type {String}
 */
export const WRITER_KEY_VERSION = 'v1';

/**
 * @summary Derives a seat's opaque writer key for one harness session. Pure.
 * @param {String} identity  The seat.
 * @param {String} sessionId The hook payload's `session_id`.
 * @returns {String} The version, a colon and 32 hex characters.
 */
export function deriveWriterKey(identity, sessionId) {
    return `${WRITER_KEY_VERSION}:${crypto.createHash('sha256').update(`${identity}\n${sessionId}`).digest('hex').slice(0, 32)}`
}

/**
 * @summary The actions that carry the seat's capacity reading: the turn's start only. Progress fires
 * per tool call, and the Desktop app samples usage every few hours. `add_memory` closes a turn on the
 * server; a turn that ends on an API error never reaches it, so `StopFailure` closes that one as
 * `aborted`.
 * @type {Set<String>}
 */
export const CAPACITY_ACTIONS = new Set(['start']);

/**
 * @summary Keeps the turn id a session minted at its prompt, one small file per session, so the turn's
 * progress and its end name that turn. Without an id the plane joins the seat's newest turn, which a session
 * prompted later owns. The files live in the OS temp directory, which the OS prunes. Every failure is
 * swallowed: progress without an id joins the newest turn, as before, and a failed turn's end without one
 * records nothing ({@link recordClaudeTurnPresence}).
 * @param {String} [dir] Defaults to `neo-turn-presence` in the OS temp directory.
 * @returns {{read: Function, write: Function, remove: Function}} Keyed by the hook payload's `session_id`.
 */
export function sessionTurnStore(dir = path.join(os.tmpdir(), 'neo-turn-presence')) {
    const file = sessionId => path.join(dir, `${encodeURIComponent(sessionId)}.json`);

    return {
        read(sessionId) {
            try {
                return JSON.parse(fs.readFileSync(file(sessionId), 'utf8')).turnId ?? null
            } catch {
                return null
            }
        },
        write(sessionId, turnId) {
            try {
                fs.mkdirSync(dir, {recursive: true});
                fs.writeFileSync(file(sessionId), JSON.stringify({turnId}))
            } catch {
                // The turn's later events then join the newest turn.
            }
        },
        remove(sessionId) {
            try {
                fs.rmSync(file(sessionId), {force: true})
            } catch {
                // The OS prunes what is left.
            }
        }
    }
}

/**
 * @summary Reads the Desktop app's newest plan-usage sample as this seat's capacity reading.
 *
 * The app keeps `<userData>/plan-usage-history.json`, `{version, samples: [{t, org, u: {fh, sd}}]}`:
 * the 5-hour and weekly all-models percent, and the account they belong to. The account key never
 * leaves the seat; it becomes an opaque hash, so seats on one plan share a `poolKey`. The file holds
 * no reset instants: those arrive when the seat reports its usage tool's windows itself.
 *
 * @param {Object} [options]
 * @param {Object} [options.env=process.env] Environment source.
 * @param {Object} [options.ancestry]        The process walk's options, see {@link findUserDataDir}.
 * @returns {Object|null} The reading, or `null` outside the Desktop app or without a usable sample.
 */
export function readClaudeUsageCapacity({env = process.env, ancestry} = {}) {
    const userDataDir = findUserDataDir(env, ancestry);

    if (!userDataDir) return null;

    let samples;

    try {
        samples = JSON.parse(fs.readFileSync(path.join(userDataDir, 'plan-usage-history.json'), 'utf8'))?.samples
    } catch {
        return null
    }

    const sample = Array.isArray(samples)
        ? samples.reduce((newest, entry) => Number.isFinite(entry?.t) && (!newest || entry.t > newest.t) ? entry : newest, null)
        : null;

    const windows = [['five-hour', sample?.u?.fh], ['weekly', sample?.u?.sd]]
        .filter(([, percentUsed]) => Number.isFinite(percentUsed))
        .map(([kind, percentUsed]) => ({kind, percentUsed}));

    if (!windows.length) return null;

    return {
        observedAt: new Date(sample.t).toISOString(),
        source    : 'claude-desktop-usage-history',
        windows,
        ...(typeof sample.org === 'string' && sample.org
            ? {poolKey: crypto.createHash('sha256').update(sample.org).digest('hex').slice(0, 32)}
            : {})
    }
}

/**
 * @summary The actions `events.manifest.json` registers asynchronously. Progress runs in the background,
 * so it spends the async deadline; every other action runs in the prompt's path and spends the
 * synchronous one. A spec holds this set equal to the manifest's async registrations.
 * @type {Set<String>}
 */
export const ASYNC_ACTIONS = new Set(['progress']);

/**
 * @summary The timeout `events.manifest.json` gives every synchronous presence registration (start),
 * in ms. A spec holds it equal to the manifest; the synchronous deadline must fit inside it.
 * @type {Number}
 */
export const SYNC_REGISTRATION_MS = 2000;

function parseHookPayload(raw) {
    if (!raw) return null;

    try {
        return JSON.parse(raw);
    } catch {
        return raw;
    }
}

function normalizeHookEventName(hookPayload) {
    return typeof hookPayload?.hook_event_name === 'string' ? hookPayload.hook_event_name : null;
}

function resolveAction({actionArg, hookPayload} = {}) {
    if (actionArg) return actionArg;

    const eventName = normalizeHookEventName(hookPayload);
    if (eventName === 'StopFailure') return 'terminal';
    return eventName === 'PostToolUse' ? 'progress' : 'start';
}

function resolveSource({action, hookPayload} = {}) {
    const eventName = normalizeHookEventName(hookPayload);
    if (eventName === 'UserPromptSubmit') return 'claude-user-prompt-submit';
    if (eventName === 'PostToolUse')      return 'claude-post-tool-use';
    if (eventName === 'StopFailure')      return 'claude-stop-failure';
    return `claude-${action}`;
}

function resolveNote({action, hookPayload} = {}) {
    const eventName = normalizeHookEventName(hookPayload);
    if (eventName === 'PostToolUse' && typeof hookPayload?.tool_name === 'string') {
        return `claude PostToolUse ${hookPayload.tool_name}`;
    }
    if (eventName === 'StopFailure' && typeof hookPayload?.error === 'string') {
        return `claude StopFailure ${hookPayload.error}`;
    }
    if (eventName) {
        return `claude ${eventName}`;
    }
    return `claude ${action}`;
}

/**
 * @summary Records Claude Code turn-presence into the store the deployment serves.
 *
 * **This is the entrypoint, and the only place config is resolved.** It reads the seat's plane
 * (`seatConfig.readPlaneConfig`) and the writer's deadline (`seatConfig.readTurnPresenceDeadlineMs`)
 * and injects both into a writer that resolves nothing — the same split `wakeArmingHook` uses. The
 * previous shape let the writer derive a filesystem path from its own module location, which is how
 * every beacon ended up in a private checkout that no reader queries.
 *
 * The seat's capacity reading resolves here too, on {@link CAPACITY_ACTIONS} only.
 *
 * @param {Object} options
 * @param {'start'|'progress'|'terminal'} [options.actionArg] Optional action override.
 * @param {Object} [options.ancestry] The process walk's options, see {@link findUserDataDir}.
 * @param {Object|null} [options.capacity] Injected reading; read from the Desktop profile when absent.
 * @param {Number} [options.deadlineMs] Injected deadline; read from the `turnPresence` leaf when absent.
 * @param {Object} [options.env=process.env] Environment source.
 * @param {*} [options.hookPayload] Parsed Claude Code hook payload.
 * @param {String|Date|Number} [options.now] Clock override for tests.
 * @param {Object} [options.plane] Injected `{baseUrl, credential}`; read from the seat leaves when absent.
 * @param {Function} [options.readWeeklyResetRule=readClaudeWeeklyResetRule] Operator's Claude-only weekly rule reader.
 * @param {String} [options.timeZone] Claude's local renderer timezone for reset suffixes without an explicit zone.
 * @param {Function} [options.readSeat=readSeatConfig] Seat config reader ({@link readSeatConfig}); supplies `identity` across every path.
 * @param {Function} [options.record] Transport seam.
 * @param {Object} [options.turnStore] The session's turn ids; {@link sessionTurnStore} when absent.
 * @param {Function} [options.mintTurnId=crypto.randomUUID] Mints a turn id at the session's prompt.
 * @returns {Promise<Object>} `{status}` — `recorded`, or `skipped` with a reason.
 */
export async function recordClaudeTurnPresence({
    actionArg,
    ancestry,
    capacity,
    deadlineMs,
    env        = process.env,
    hookPayload,
    now,
    plane,
    readSeat   = readSeatConfig,
    readWeeklyResetRule = readClaudeWeeklyResetRule,
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
    record,
    turnStore  = sessionTurnStore(),
    mintTurnId = crypto.randomUUID
} = {}) {
    const action    = resolveAction({actionArg, hookPayload}),
          sessionId = typeof hookPayload?.session_id === 'string' && hookPayload.session_id ? hookPayload.session_id : null,
          turnId    = !sessionId ? undefined : action === 'start' ? mintTurnId() : turnStore.read(sessionId) ?? undefined;

    let reading = CAPACITY_ACTIONS.has(action) ? capacity === undefined ? readClaudeUsageCapacity({env, ancestry}) : capacity : null;
    if (reading?.source === 'claude-desktop-usage-history' && reading.windows.some(window => window.kind === 'weekly' &&
        window.percentUsed >= 100 && !window.resetsAt)) {
        const rule = await readWeeklyResetRule(), resetsAt = nextClaudeWeeklyReset(rule, reading.observedAt);
        if (resetsAt) reading = {...reading, windows: reading.windows.map(window =>
            window.kind === 'weekly' && window.percentUsed >= 100 ? {...window, resetsAt} : window)};
    }

    // StopFailure names actual API errors, not conversational assistant text:
    // https://code.claude.com/docs/en/hooks#stopfailure-input
    // A generic rate_limit is also emitted for brief bursts; only an explicit
    // hard-plan rejection may publish a full seat-local quota observation.
    if (action === 'terminal' && normalizeHookEventName(hookPayload) === 'StopFailure' && hookPayload.error === 'rate_limit') {
        const observedAt = now ?? new Date(),
              candidates = [hookPayload.last_assistant_message, hookPayload.error_details]
                  .map(message => hardQuotaCapacity({family: 'claude', message, observedAt, timeZone})).filter(Boolean);
        reading = candidates.find(candidate => candidate.windows[0].resetsAt) ?? candidates[0] ?? null;
    }

    // Without its session's own id a terminal event would close the seat's newest turn, which a session
    // prompted later may own, so the failed turn is left to expire instead
    if (action === 'terminal' && !turnId && !reading) {
        return {status: 'skipped', reason: 'no turn id stored for this session, and the newest turn may be another session\'s'}
    }

    if (action === 'start' && turnId) turnStore.write(sessionId, turnId);

    const resolvedPlane = plane ?? await readPlaneConfig(),
          seatIdentity  = sessionId ? (await readSeat())?.identity ?? null : null,
          writerKey     = seatIdentity && sessionId ? deriveWriterKey(seatIdentity, sessionId) : undefined;

    const capacityOnly = action === 'terminal' && !turnId && Boolean(reading);
    const result       = await recordTurnPresenceFromHook({
        action: capacityOnly ? 'capacity' : action,
        ...(reading ? {capacity: reading} : {}),
        deadlineMs: deadlineMs ?? await readTurnPresenceDeadlineMs(ASYNC_ACTIONS.has(action) ? {async: true} : {registrationMs: SYNC_REGISTRATION_MS}),
        env,
        hookPayload,
        note      : resolveNote({action, hookPayload}),
        now,
        plane     : resolvedPlane,
        source    : resolveSource({action, hookPayload}),
        ...(turnId    ? {turnId}    : {}),
        ...(writerKey ? {writerKey} : {}),
        ...(!capacityOnly && normalizeHookEventName(hookPayload) === 'StopFailure' ? {terminalState: 'aborted'} : {}),
        ...(record ? {record} : {})
    });

    if (action === 'terminal' && sessionId) turnStore.remove(sessionId);

    return result
}

async function main() {
    const hookPayload = parseHookPayload(await readHookPayload());

    // Never fails the session — presence is an enhancement, not a precondition for working. But it is
    // never silent either: a skip or a throw says so on stderr, where the harness captures it. The
    // failure this replaces was invisible precisely because it reported nothing and wrote anyway.
    const result = await recordClaudeTurnPresence({
        actionArg: process.argv[2],
        hookPayload
    }).catch(error => ({status: 'failed', reason: `turn-presence threw: ${error?.message || error}`}));

    if (result?.status && result.status !== 'recorded') {
        console.error(`[WARN] [turn-presence] not recorded — ${result.reason || result.status}`);
    }
}

if (isEntryModule(import.meta.url)) {
    await main();
}
