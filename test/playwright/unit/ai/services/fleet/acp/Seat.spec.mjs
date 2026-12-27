import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpSeatTest'}
});

import {test, expect}          from '@playwright/test';
import fs                      from 'node:fs';
import os                      from 'node:os';
import path                    from 'node:path';
import {fileURLToPath}         from 'node:url';
import Neo                     from 'neo.mjs/src/Neo.mjs';
import * as core               from 'neo.mjs/src/core/_export.mjs';
import Seat                    from '../../../../../../../ai/services/fleet/acp/Seat.mjs';
import {AMBIENT_ENV_ALLOWLIST} from '../../../../../../../ai/services/fleet/deriveHarnessLaunchSpec.mjs';

const AGENT = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url));

/**
 * @summary The seat with a real process at the other end: turns in their order, a no by default, an end that leaves
 * nothing running, and a conversation that goes on after a kill.
 */
test.describe('Neo.ai.services.fleet.acp.Seat', () => {
    let cwd, seats, states, updates;

    const
        alive   = pid => {
            try {
                return process.kill(pid, 0)
            } catch {
                return false
            }
        },
        create  = (flags=[], config={}) => {
            const seat = Neo.create(Seat, {
                args     : [AGENT, ...flags],
                command  : process.execPath,
                cwd,
                listeners: {update: data => {updates.push(data)}},
                ...config
            });

            seat.observeConfig(seat, 'state', value => {states.push(value)});
            seats.push(seat);

            return seat
        },
        said    = () => updates.filter(({replay, update}) => !replay && update.sessionUpdate === 'agent_message_chunk').map(({update}) => update.content.text),
        settle  = promise => promise.then(value => ({value}), error => ({message: error.message})),
        until   = predicate => expect.poll(predicate).toBeTruthy();

    test.beforeEach(() => {
        cwd     = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-seat-')));
        seats   = [];
        states  = [];
        updates = []
    });

    test.afterEach(() => {
        seats.forEach(seat => seat.isDestroyed || seat.destroy());
        fs.rmSync(cwd, {force: true, recursive: true})
    });

    test('a first turn: hello, a session, text in pieces, a tool call, a clean stop', async () => {
        const seat = create();

        expect(await seat.start()).toBe('idle');
        expect(seat.agent.info).toEqual({name: 'acp-agent', title: 'Test agent', version: '1.0.0'});
        expect(seat.sessionId).toBe('session-1');

        expect(await seat.prompt('say Hello Ada')).toEqual({stopReason: 'end_turn'});
        expect(await seat.prompt([{type: 'text', text: 'tool'}])).toEqual({stopReason: 'end_turn'});

        expect(said()).toEqual(['Hello', ' Ada']);
        expect(updates.map(({seq}) => seq), 'each update has the next number').toEqual(updates.map((data, index) => index + 1));
        expect(updates.filter(({update}) => update.toolCallId).map(({update}) => update.status)).toEqual(['pending', 'completed']);

        const {pid} = seat.child;

        await seat.stop();

        expect(alive(pid)).toBe(false);
        expect(seat.exitReason).toBe('the seat was stopped');
        expect(states).toEqual(['starting', 'idle', 'busy', 'idle', 'busy', 'idle', 'stopped']);
        expect(await settle(seat.prompt('say no'))).toEqual({message: 'session/prompt: the seat is stopped'})
    });

    test('prompts run one after another, also those that came before the session was open', async () => {
        const seat    = create(),
              started = seat.start(),
              turns   = ['say one', 'say two', 'say six'].map(text => seat.prompt(text));

        expect(seat.queue.length).toBe(3);

        await Promise.all([started, ...turns]);

        expect(said().join('')).toBe('onetwosix');
        expect(states).toEqual(['starting', 'idle', 'busy', 'idle', 'busy', 'idle', 'busy', 'idle'])
    });

    test('a cancelled turn ends as cancelled, and the next one follows', async () => {
        const seat = create();

        await seat.start();
        expect(seat.cancel(), 'nothing runs yet').toBe(false);

        const running = seat.prompt('wait'),
              next    = seat.prompt('say next');

        await until(() => said().includes('waiting'));
        expect(seat.cancel()).toBe(true);

        expect(await running).toEqual({stopReason: 'cancelled'});
        expect(await next).toEqual({stopReason: 'end_turn'});
        expect(said()).toEqual(['waiting', 'ne', 'xt'])
    });

    test('the agent may do nothing unless someone says yes, and a cancelled turn answers for them', async () => {
        const seat = create(), asked = [];

        await seat.start();
        await seat.prompt('ask');

        seat.permissionFn = async ({toolCall}) => {asked.push(toolCall.title); return 'yes'};
        await seat.prompt('ask');

        seat.permissionFn = () => 'whatever';
        await seat.prompt('ask');

        seat.permissionFn = () => {throw new Error('the cockpit is gone')};
        expect(await settle(seat.prompt('ask')), 'a decider that fails is no yes').toEqual({message: expect.stringContaining('session/prompt')});

        expect(said()).toEqual(['no', 'yes', 'no']);
        expect(asked).toEqual(['Write notes.txt']);

        seat.permissionFn = () => new Promise(() => {asked.push('open')});

        const running = seat.prompt('ask-wait');

        await until(() => asked.includes('open'));
        seat.cancel();

        expect(await running).toEqual({stopReason: 'cancelled'});
        expect(said().at(-1)).toBe('cancelled')
    });

    test('what the seat does not offer is refused', async () => {
        const seat = create();

        await seat.start();
        await seat.prompt('read');

        expect(said()).toEqual(['-32601'])
    });

    test('an agent that dies in the middle fails the seat first, then its prompts', async () => {
        const seat = create(), seen = [];

        await seat.start();

        const ends = ['die', 'say never'].map(text => settle(seat.prompt(text).catch(error => {
            seen.push(seat.state);
            throw error
        })));

        expect(await Promise.all(ends)).toEqual(Array(2).fill({
            message: 'session/prompt: the agent closed its output; it ended with code 3'
        }));

        expect(seen, 'the sender can read the state when it hears of the loss').toEqual(['failed', 'failed']);
        expect(states).toEqual(['starting', 'idle', 'busy', 'failed']);
        expect(seat.queue).toEqual([])
    });

    test('a prompt is told the reason also when a child the agent left behind holds its output', async () => {
        const seat = create();

        await seat.start();

        const lost = await seat.prompt('escape').catch(error => error);

        process.kill(Number(fs.readFileSync(path.join(cwd, 'escaped'), 'utf8')), 'SIGKILL');

        expect(lost.message).toBe('session/prompt: the agent is gone; it ended with code 7');
        expect([seat.state, seat.child]).toEqual(['failed', null])
    });

    test('a seat that is being stopped starts no other prompt', async () => {
        const seat = create();

        await seat.start();

        const last = seat.prompt('last'),
              next = settle(seat.prompt('say never'));

        await until(() => seat.state === 'busy');

        const stopped = seat.stop();

        expect(await last).toEqual({stopReason: 'end_turn'});
        expect(await settle(seat.prompt('say late'))).toEqual({message: 'session/prompt: the seat is ending'});
        await stopped;

        expect(await next).toEqual({message: 'session/prompt: the seat was stopped'});
        expect(states).toEqual(['starting', 'idle', 'busy', 'stopped']);
        expect(said()).toEqual([])
    });

    for (const [name, flags, repeats] of [['repeats the conversation', [], true], ['continues quietly', ['--resume'], false]]) {
        test(`a killed agent that ${name} still knows the word from before`, async () => {
            const seat = create(flags);

            await seat.start();
            await seat.prompt('remember lighthouse');

            process.kill(seat.child.pid, 'SIGKILL');
            await until(() => seat.state === 'failed');
            expect(seat.exitReason).toContain('SIGKILL');

            updates.length = 0;

            expect(await seat.start()).toBe('idle');
            expect(seat.sessionId).toBe('session-1');

            await seat.prompt('recall');

            expect(said()).toEqual(['lighthouse']);
            expect(updates.filter(({replay}) => replay).map(({update}) => update.content.text)).toEqual(repeats ? ['remember lighthouse'] : []);
            expect(updates.find(({update}) => update.sessionUpdate === 'available_commands_update').replay, 'news after the repetition is live').toBe(false)
        })
    }

    test('a new seat continues the conversation of an old one, and an agent that can not gets a new one', async () => {
        const first = create();

        await first.start();
        await first.prompt('remember lighthouse');
        await first.stop();

        const second = create([], {sessionId: 'session-1'});

        await second.start();
        await second.prompt('recall');
        expect(said()).toEqual(['lighthouse']);

        const third = create(['--no-load'], {sessionId: 'session-1'});

        await third.start();
        expect(third.sessionId).toBe('session-2')
    });

    test('an agent that wants a login waits for it with its prompts', async () => {
        const seat = create(['--login']);

        expect(await seat.start()).toBe('login');
        expect(seat.agent.authMethods).toEqual([{id: 'file', name: 'A file named login'}]);
        expect(await seat.openSession(), 'nobody logged in yet').toBe('login');

        const waiting = seat.prompt('say in');

        fs.writeFileSync(path.join(cwd, 'login'), '');

        expect(await seat.openSession()).toBe('idle');
        expect(await waiting).toEqual({stopReason: 'end_turn'})
    });

    test('an agent that does not start fails the seat with its reason and leaves no process', async () => {
        const missing = create([], {command: path.join(cwd, 'no-such-agent')}),
              early   = create(['--exit']),
              foreign = create(['--protocol', '2']),
              unset   = create([], {command: null});

        expect((await settle(missing.start())).message).toContain('ENOENT');
        expect((await settle(unset.start())).message).toContain('"file" argument');
        expect((await settle(early.start())).message).toMatch(/^initialize: .*it ended with code 4$/);
        expect(await settle(foreign.start())).toEqual({message: 'initialize: the agent speaks version 2 of the protocol, the seat speaks 1'});

        for (const seat of [missing, early, foreign, unset]) {
            expect([seat.state, seat.child]).toEqual(['failed', null]);
            expect(seat.exitReason).toBeTruthy()
        }

        early.args = [AGENT];
        expect(await early.start(), 'a failed seat can be started again').toBe('idle')
    });

    test('nothing of ours reaches the agent beyond the ambient list and what the seat was given', async () => {
        const kept = {...process.env};

        Object.assign(process.env, {GH_TOKEN: 'ghp_x', NEO_ACP_SPEC: 'ours'});

        try {
            const seat = create([], {env: {LANG: 'C', SEAT_SAYS: 'hi'}});

            await seat.start();
            await seat.prompt('env');

            const seen = JSON.parse(said().join(''));

            // macOS adds this one to every process itself
            delete seen.__CF_USER_TEXT_ENCODING;

            expect(seen).toMatchObject({LANG: 'C', PATH: process.env.PATH, SEAT_SAYS: 'hi'});
            expect(Object.keys(seen).filter(key => key !== 'SEAT_SAYS' && !AMBIENT_ENV_ALLOWLIST.includes(key))).toEqual([])
        } finally {
            Object.keys(process.env).forEach(key => key in kept || delete process.env[key]);
            Object.assign(process.env, kept)
        }
    });

    test('what the agent started ends with it, whether it is stopped or dies', async () => {
        const seat = create();

        for (const [end, state] of [[() => seat.stop(), 'stopped'], [() => process.kill(seat.child.pid, 'SIGKILL'), 'failed']]) {
            updates.length = 0;

            await seat.start();
            await seat.prompt('child');

            const pid = Number(said()[0]);

            expect(alive(pid)).toBe(true);
            await end();
            await until(() => seat.state === state);
            await until(() => !alive(pid))
        }
    });

    test("the agent's error output is passed on", async () => {
        const seat = create(), logs = [];

        seat.on('log', ({text}) => {logs.push(text)});

        await seat.start();
        await seat.prompt('log a warning');
        await until(() => logs.join('') === 'a warning')
    });

    test('an agent that ignores every request to end is killed', async () => {
        const seat = create(['--stubborn']);

        await seat.start();

        const {pid} = seat.child;

        await Promise.all([seat.stop(), seat.stop()]);

        expect(alive(pid)).toBe(false);
        expect(seat.state).toBe('stopped')
    });

    test('a destroyed seat leaves no process and nobody waiting', async () => {
        const seat = create();

        await seat.start();

        const {pid}   = seat.child,
              waiting = [seat.prompt('wait'), seat.prompt('say never')].map(turn => turn.catch(error => error));

        seat.destroy();

        expect(await Promise.all(waiting)).toEqual([Neo.isDestroyed, Neo.isDestroyed]);
        await until(() => !alive(pid))
    })
});
