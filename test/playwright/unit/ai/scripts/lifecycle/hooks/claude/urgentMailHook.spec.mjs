import {test, expect}  from '@playwright/test';
import {spawnSync}     from 'node:child_process';
import fs              from 'node:fs';
import fsPromises      from 'node:fs/promises';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

import {
    formatUrgentMail,
    LEASE_MS,
    READ_INTERVAL_MS,
    READ_LIMIT,
    readDirectMail,
    runBatch,
    runStop,
    runWatcher,
    selectUrgentMail,
    startWatcher,
    STATE_MAX_AGE_MS,
    STATE_RELATIVE,
    WATCHER_STALE_MS
} from '../../../../../../../../ai/scripts/lifecycle/hooks/claude/urgentMailHook.mjs';

/**
 * The Claude seat's urgent mail (`urgentMailHook.mjs`): a working session hears an unread high-priority
 * direct message before its next model request, once, from a record its watcher keeps current.
 */

const
    HOOK     = fileURLToPath(new URL('../../../../../../../../ai/scripts/lifecycle/hooks/claude/urgentMailHook.mjs', import.meta.url)),
    MANIFEST = fileURLToPath(new URL('../../../../../../../../ai/scripts/lifecycle/hooks/claude/events.manifest.json', import.meta.url)),
    IDENTITY = '@neo-seat',
    SESSION  = 'b4f0c1d2-7a55-4e0e-9f3a-1c2d3e4f5a6b',
    PAYLOAD  = {hook_event_name: 'PostToolBatch', session_id: SESSION},
    SUBAGENT = {...PAYLOAD, agent_id: 'agent-1', agent_type: 'Explore'},
    MINUTE   = 60 * 1000,
    NOW      = Date.now(),
    at       = offsetMs => new Date(NOW + offsetMs).toISOString();

const mail = (id, extra) => ({
    messageId     : `MESSAGE:${id}`,
    from          : '@neo-peer',
    to            : IDENTITY,
    sentAt        : at(-22 * MINUTE),
    readAt        : null,
    wakeSuppressed: false,
    priority      : 'high',
    taskState     : null,
    subject       : 'Hold the build',
    ...extra
});

let homeDir;

test.beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'urgent-mail-'))
});

test.afterEach(() => {
    fs.rmSync(homeDir, {force: true, recursive: true})
});

const stateDir = () => path.join(homeDir, STATE_RELATIVE),
      batchOf  = (session = SESSION) => path.join(stateDir(), `${session}.batch.json`),
      watchOf  = (session = SESSION) => path.join(stateDir(), `${session}.watch.json`),
      recorded = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function record(file, value) {
    fs.mkdirSync(stateDir(), {recursive: true});
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}

/**
 * @summary One batch of the session, beside a watcher that runs unless `isAlive` says otherwise.
 * @param {Object} [options] `after` ms since `NOW`, and whatever replaces an option of `runBatch`.
 * @returns {Promise<Object>} `{line, started}`: what the session hears, and the watchers the batch started.
 */
async function batch({after = 0, ...options} = {}) {
    const started = [];

    return {line: await runBatch({homeDir, isAlive: () => true, now: NOW + after, payload: PAYLOAD, start: id => started.push(id), ...options}), started}
}

/**
 * @summary The session's watcher on a clock that only its sleeps move.
 * @param {Function} read Replaces the plane read.
 * @param {Object} [options] `onSleep` runs at each sleep; the rest replaces an option of `runWatcher`.
 * @returns {Promise<Object>} `{reason, elapsed}`
 */
async function watch(read, {onSleep, ...options} = {}) {
    let clock = NOW;

    const reason = await runWatcher({
        homeDir,
        now      : () => clock,
        pid      : 777,
        read,
        sessionId: SESSION,
        sleep    : async ms => {
            clock += ms;
            await onSleep?.()
        },
        ...options
    });

    return {reason, elapsed: clock - NOW}
}

test.describe('what a session is handed', () => {
    test('an unread high-priority message to the seat itself, while it is fresh, and nothing else', () => {
        const stop = mail('stop'),
              rows = [
                  stop,
                  mail('normal',     {priority: 'normal'}),
                  mail('low',        {priority: 'low'}),
                  mail('broadcast',  {to: 'AGENT:*'}),
                  mail('other-seat', {to: '@neo-other'}),
                  mail('read',       {readAt: at(-MINUTE)}),
                  mail('no-wake',    {wakeSuppressed: true}),
                  mail('old',        {sentAt: at(-61 * MINUTE)})
              ];

        expect(selectUrgentMail({rows, identity: IDENTITY, handed: [], now: NOW})).toEqual([stop]);
        expect(selectUrgentMail({rows, identity: IDENTITY, handed: [stop.messageId], now: NOW})).toEqual([])
    });

    test('the line names sender, time, subject, id and the act, and carries no "own lane first"', () => {
        const one = mail('stop'),
              two = mail('second', {from: '@neo-lead', subject: 'Say "stop"'});

        expect(formatUrgentMail([one])).toBe(
            'A high-priority direct message arrived and is unread:\n' +
            `- ${one.sentAt} · @neo-peer · "Hold the build" · MESSAGE:stop\n` +
            'Open it with get_message before the next build, draw, push, merge or helper brief.'
        );

        expect(formatUrgentMail([one, two])).toBe(
            '2 high-priority direct messages arrived and are unread:\n' +
            `- ${one.sentAt} · @neo-peer · "Hold the build" · MESSAGE:stop\n` +
            `- ${two.sentAt} · @neo-lead · "Say \\"stop\\"" · MESSAGE:second\n` +
            'Open each with get_message before the next build, draw, push, merge or helper brief.'
        );

        expect(formatUrgentMail([one, two])).not.toMatch(/own lane first|wait in your inbox/i)
    })
});

test.describe('a batch', () => {
    test('hands over what the record holds, once, and renews the lease each time', async () => {
        const stop = mail('stop');

        record(watchOf(), {beatAt: NOW, identity: IDENTITY, pid: 4242, rows: [stop]});

        expect(await batch()).toEqual({line: formatUrgentMail([stop]), started: []});
        expect(recorded(batchOf())).toEqual({batchAt: NOW, handed: ['MESSAGE:stop']});

        // Still unread: the digest at the end of the turn lists it, this hook does not repeat it
        expect((await batch({after: 5000})).line).toBeNull();
        expect(recorded(batchOf())).toEqual({batchAt: NOW + 5000, handed: ['MESSAGE:stop']})
    });

    test('starts the watcher when none is recorded, when its process is gone and when it fell silent', async () => {
        expect((await batch()).started, 'no record').toEqual([SESSION]);

        record(watchOf(), {beatAt: NOW, pid: 4242});
        expect((await batch({isAlive: () => false})).started, 'gone').toEqual([SESSION]);
        expect((await batch()).started, 'running').toEqual([]);

        record(watchOf(), {beatAt: NOW - WATCHER_STALE_MS, pid: 4242});
        expect((await batch()).started, 'at the limit').toEqual([]);

        record(watchOf(), {beatAt: NOW - WATCHER_STALE_MS - 1, pid: 4242});
        expect((await batch()).started, 'silent').toEqual([SESSION])
    });

    test('a record that cannot be read is an empty one, and one that cannot be written repeats the line', async () => {
        const stop     = mail('stop'),
              readOnly = {...fsPromises, mkdir: async () => {throw new Error('EROFS')}};

        record(batchOf(), '{"handed":["MESS');
        record(watchOf(), {beatAt: NOW, identity: IDENTITY, pid: 4242, rows: [stop]});

        expect(await batch({fs: readOnly})).toEqual({line: formatUrgentMail([stop]), started: []});
        expect((await batch({fs: readOnly})).line, 'no record was kept').toBe(formatUrgentMail([stop]));

        record(watchOf(), '{"rows":[{"messageId"');
        expect(await batch()).toEqual({line: null, started: [SESSION]})
    });

    test('a watcher that cannot start costs the session nothing', async () => {
        const stop = mail('stop');

        record(watchOf(), {identity: IDENTITY, rows: [stop]});

        expect((await batch({start: () => {throw new Error('EAGAIN')}})).line).toBe(formatUrgentMail([stop]))
    });

    test('starts no watcher while a refusal of the plane stands, and one again once it is older than the lease', async () => {
        record(watchOf(), {beatAt: NOW, pid: 4242, rows: [], refused: {reason: 'not this seat', at: NOW}});

        expect(await batch({isAlive: () => false})).toEqual({line: null, started: []});
        expect(await batch({after: LEASE_MS, isAlive: () => false}), 'at the limit').toEqual({line: null, started: []});
        expect((await batch({after: LEASE_MS + 1, isAlive: () => false})).started, 'expired').toEqual([SESSION])
    });

    test('of a subagent, and a payload that names no session, say nothing, write nothing and start nothing', async () => {
        record(watchOf(), {beatAt: NOW, identity: IDENTITY, pid: 4242, rows: [mail('stop')]});

        for (const payload of [SUBAGENT, {session_id: '../../etc/passwd'}, {session_id: 42}, {}]) {
            expect(await batch({payload}), JSON.stringify(payload)).toEqual({line: null, started: []})
        }

        expect(fs.readdirSync(stateDir())).toEqual([path.basename(watchOf())])
    })
});

test.describe('the watcher', () => {
    test('keeps the record current, so mail that arrived during a long tool call is handed over when it returns', async () => {
        const stop    = mail('stop'),
              answers = [[], [stop]];
        let reads = 0;

        await batch();

        const {reason} = await watch(async () => ({identity: IDENTITY, rows: answers[reads++]}), {
            // The turn ends once the plane has answered twice
            onSleep: () => reads === answers.length && runStop({homeDir, payload: PAYLOAD})
        });

        expect(reason).toBe('the turn ended');
        expect(reads).toBe(2);
        expect(recorded(watchOf())).toEqual({beatAt: NOW + READ_INTERVAL_MS, identity: IDENTITY, pid: 777, rows: [stop]});

        expect(await batch({after: 2 * READ_INTERVAL_MS, isAlive: () => false})).toEqual({line: formatUrgentMail([stop]), started: [SESSION]})
    });

    test('ends with its lease when no Stop ended the turn, and at once for a session that ran no batch', async () => {
        let reads = 0;

        const read = async () => (reads++, {identity: IDENTITY, rows: []});

        expect(await watch(read)).toEqual({reason: 'the turn ended', elapsed: 0});
        expect(reads).toBe(0);

        await batch();

        expect(await watch(read)).toEqual({reason: 'the turn ended', elapsed: LEASE_MS + READ_INTERVAL_MS});
        expect(reads).toBe(LEASE_MS / READ_INTERVAL_MS + 1)
    });

    test('gives way to a watcher that took the record, and writes nothing over it', async () => {
        const taken = {beatAt: NOW, identity: IDENTITY, pid: 888, rows: [mail('theirs')]};

        await batch();

        const {reason} = await watch(async () => {
            record(watchOf(), taken);
            return {identity: IDENTITY, rows: []}
        });

        expect(reason).toBe('another watcher took the record');
        expect(recorded(watchOf())).toEqual(taken)
    });

    test('keeps the last rows through a read that fails or comes too late, and asks again an interval later', async () => {
        const stop  = mail('stop'),
              seen  = [],
              reads = [
                  async () => {throw new Error('the plane is down')},
                  () => new Promise(() => {}),
                  async () => ({identity: IDENTITY, rows: []})
              ];
        let next = 0;

        record(watchOf(), {beatAt: NOW - 5 * MINUTE, identity: IDENTITY, pid: 1, rows: [stop]});
        await batch();

        const {elapsed} = await watch(() => reads[next++](), {
            deadlineMs: 20,
            onSleep   : () => {
                seen.push(recorded(watchOf()).rows.length);
                return next === reads.length && runStop({homeDir, payload: PAYLOAD})
            }
        });

        expect(seen).toEqual([1, 1, 0]);
        expect(elapsed).toBe(3 * READ_INTERVAL_MS)
    });

    test('takes the record with the rows its predecessor read, and removes the records of last week', async () => {
        const stop  = mail('stop'),
              stale = batchOf('a-session-of-last-week'),
              young = watchOf('a-session-of-yesterday'),
              age   = (file, ms) => fs.utimesSync(file, new Date(NOW - ms), new Date(NOW - ms));

        record(watchOf(), {beatAt: NOW - 5 * MINUTE, identity: IDENTITY, pid: 1, rows: [stop]});
        [stale, young].forEach(file => record(file, {}));
        age(stale, STATE_MAX_AGE_MS + MINUTE);
        age(young, STATE_MAX_AGE_MS - MINUTE);

        await watch(async () => {throw new Error('read without a lease')});

        expect(recorded(watchOf())).toEqual({beatAt: NOW, identity: IDENTITY, pid: 777, rows: [stop]});
        expect(fs.existsSync(stale)).toBe(false);
        expect(fs.existsSync(young)).toBe(true)
    });

    test('ends at once when the plane refused the seat, and records the refusal in place of the rows', async () => {
        let reads = 0;

        record(watchOf(), {beatAt: NOW - 5 * MINUTE, identity: IDENTITY, pid: 1, rows: [mail('stop')]});
        await batch();

        const {reason} = await watch(async () => (reads++, {refused: 'not this seat'}));

        expect(reason).toBe('the plane refused the seat');
        expect(reads).toBe(1);
        expect(recorded(watchOf())).toEqual({beatAt: NOW, identity: IDENTITY, pid: 777, rows: [], refused: {reason: 'not this seat', at: NOW}})
    });

    test('drops the refusal of a record it takes over, so a seat wired since is read again', async () => {
        const stop = mail('stop');
        let taken;

        record(watchOf(), {beatAt: NOW - 5 * MINUTE, pid: 1, rows: [], refused: {reason: 'no plane', at: NOW - LEASE_MS - 1}});
        await batch();

        await watch(async () => (taken = recorded(watchOf()), {identity: IDENTITY, rows: [stop]}), {
            onSleep: () => runStop({homeDir, payload: PAYLOAD})
        });

        expect(taken, 'the first write').toEqual({beatAt: NOW, pid: 777, rows: []});
        expect(recorded(watchOf())).toEqual({beatAt: NOW, identity: IDENTITY, pid: 777, rows: [stop]})
    });

    test('starts as a process of its own that holds none of the hook\'s pipes', () => {
        const calls = [],
              child = {on: event => calls.push({event}), unref: () => calls.push('unref')};

        startWatcher(SESSION, (command, args, options) => (calls.push({command, args, options}), child));

        expect(calls).toEqual([
            {command: process.execPath, args: [HOOK, 'watch', SESSION], options: {detached: true, stdio: 'ignore'}},
            {event: 'error'},
            'unref'
        ])
    })
});

test('the end of a turn ends the lease, keeps what was handed, and writes nothing for a session that ran no batch', async () => {
    await runStop({homeDir, payload: PAYLOAD});
    expect(fs.existsSync(stateDir())).toBe(false);

    record(batchOf(), {batchAt: NOW, handed: ['MESSAGE:stop']});

    await runStop({homeDir, payload: SUBAGENT});
    expect(recorded(batchOf()).batchAt).toBe(NOW);

    await runStop({homeDir, payload: {...PAYLOAD, hook_event_name: 'StopFailure'}});
    expect(recorded(batchOf())).toEqual({batchAt: 0, handed: ['MESSAGE:stop']})
});

test.describe('the read', () => {
    const plane = answer => {
        const calls  = [],
              client = {
                  callTool: async (name, args) => {
                      calls.push({name, args});
                      return answer
                  },
                  close: async () => {calls.push('close')}
              };

        return {calls, connect: async seat => (calls.push({seat}), {client, identity: IDENTITY})}
    };

    test('asks for the seat\'s direct mail of the last hour as an observer, which stamps nothing, and closes its session', async () => {
        const rows             = [mail('stop')],
              seat             = {planeBase: 'http://127.0.0.1:3102', planeBearer: 'bearer', identity: 'neo-seat'},
              {calls, connect} = plane({messages: rows, totalCount: 1});

        expect(await readDirectMail({config: seat, connect, now: NOW})).toEqual({identity: IDENTITY, rows});
        expect(calls).toEqual([
            {seat},
            {name: 'list_messages', args: {
                directOnly: true,
                limit     : READ_LIMIT,
                observer  : {scope: 'own'},
                projection: 'compact',
                since     : at(-60 * MINUTE)
            }},
            'close'
        ])
    });

    test('throws without a session the plane did not refuse, and on an answer without rows, with its session closed', async () => {
        const {calls, connect} = plane({totalCount: 0});

        await expect(readDirectMail({config: {}, connect, now: NOW})).rejects.toThrow('the plane answered without rows');
        expect(calls.at(-1)).toBe('close');

        await expect(readDirectMail({config: {}, connect: async () => ({reason: 'the plane is down', refused: false})}))
            .rejects.toThrow('the plane is down')
    });

    test('returns the reason of a refused seat instead of throwing', async () => {
        const reason = 'seat.planeBase is not configured';

        expect(await readDirectMail({config: {}, connect: async () => ({reason, refused: true})})).toEqual({refused: reason})
    })
});

test.describe('the process the harness runs', () => {
    const run = (args, input = '') => spawnSync(process.execPath, [HOOK, ...args], {
        encoding: 'utf8',
        env     : {HOME: homeDir, PATH: process.env.PATH, UNIT_TEST_MODE: 'true'},
        input   : typeof input === 'string' ? input : JSON.stringify(input)
    });

    test('says nothing inside a subagent and without a payload', () => {
        expect(run([], SUBAGENT)).toMatchObject({status: 0, stdout: ''});
        expect(run([], '{half')).toMatchObject({status: 0, stdout: ''});
        expect(run(['stop'], '{half')).toMatchObject({status: 0, stdout: ''});
        expect(fs.existsSync(stateDir())).toBe(false)
    });

    test('ends a lease at the end of a turn, and the watcher of an ended turn takes the record and leaves', () => {
        record(batchOf(), {batchAt: Date.now(), handed: []});

        expect(run(['stop'], {...PAYLOAD, hook_event_name: 'Stop'})).toMatchObject({status: 0, stdout: ''});
        expect(recorded(batchOf()).batchAt).toBe(0);

        expect(run(['watch', SESSION])).toMatchObject({status: 0, stdout: ''});
        expect(recorded(watchOf()).pid).toBeGreaterThan(0);

        expect(run(['watch', '../outside'])).toMatchObject({status: 0, stdout: ''});
        expect(fs.readdirSync(stateDir()).sort()).toEqual([batchOf(), watchOf()].map(file => path.basename(file)))
    })
});

test('the shipped manifest runs it in the foreground: on every batch, and its stop arm at both ends of a turn', () => {
    const wired = Object.entries(JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).events).flatMap(([event, buckets]) => buckets
        .flatMap(({hooks, matcher}) => hooks
            .filter(({command}) => command.includes(`/.claude/hooks/${path.basename(HOOK)}"`))
            .map(hook => ({event, matcher, arm: hook.command.split(`${path.basename(HOOK)}"`)[1], background: Boolean(hook.async || hook.asyncRewake)}))));

    expect(wired).toEqual([
        {event: 'PostToolBatch', matcher: undefined, arm: '',      background: false},
        {event: 'Stop',          matcher: undefined, arm: ' stop', background: false},
        {event: 'StopFailure',   matcher: undefined, arm: ' stop', background: false}
    ])
});
