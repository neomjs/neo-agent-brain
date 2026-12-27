import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpConnectionTest'}
});

import {test, expect} from '@playwright/test';
import {PassThrough}  from 'node:stream';
import {setImmediate} from 'node:timers/promises';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import AiConfig       from '../../../../../../../ai/config.template.mjs';
import Connection     from '../../../../../../../ai/services/fleet/acp/Connection.mjs';
import {ERROR_CODES}  from '../../../../../../../ai/services/fleet/acp/framing.mjs';

/**
 * @summary The connection against two plain streams: whatever way the agent's text is cut, each question gets its own
 * answer, and a pipe that ends leaves nobody waiting.
 */
test.describe('Neo.ai.services.fleet.acp.Connection', () => {
    let connection, events, input, output;

    const
        connect = config => {
            input      = new PassThrough();
            output     = new PassThrough();
            events     = [];
            connection = Neo.create(Connection, {
                input,
                listeners: {
                    close       : ({reason})         => {events.push(['close', reason.message])},
                    notification: ({method, params}) => {events.push([method, params])}
                },
                output,
                ...config
            })
        },
        line   = message => `${JSON.stringify({jsonrpc: '2.0', ...message})}\n`,
        sent   = ()      => (input.read()?.toString() ?? '').split('\n').filter(Boolean).map(text => JSON.parse(text)),
        settle = promise => promise.then(value => ({value}), error => ({code: error.code, message: error.message}));

    test.beforeEach(() => connect());

    test.afterEach(() => connection.isDestroyed || connection.destroy());

    test('two answers in one piece, in the other order, each reach their own question', async () => {
        const first  = connection.request({method: 'a', params: {n: 1}}),
              second = connection.request({method: 'b', params: {n: 2}});

        expect(sent()).toEqual([
            {id: 1, jsonrpc: '2.0', method: 'a', params: {n: 1}},
            {id: 2, jsonrpc: '2.0', method: 'b', params: {n: 2}}
        ]);

        output.write(line({id: 2, result: 'two'}) + line({id: 1, result: 'one'}));

        expect(await Promise.all([first, second])).toEqual(['one', 'two'])
    });

    test('a message cut anywhere, also inside a character, arrives whole and once', async () => {
        const bytes = Buffer.from(line({method: 'session/update', params: {text: 'Grüße 🌍'}}));

        for (let cut = 1; cut < bytes.length; cut++) {
            events.length = 0;
            output.write(bytes.subarray(0, cut));
            await setImmediate();
            output.write(bytes.subarray(cut));
            await setImmediate();

            expect(events, `cut after byte ${cut}`).toEqual([['session/update', {text: 'Grüße 🌍'}]])
        }
    });

    test('a line that is no message is counted and changes nothing', async () => {
        const answer = connection.request({method: 'a', params: {}});

        output.write(`npm warn old lockfile\n\n[]\n{"id":1}\nnull\n${line({id: 1, result: 'one'})}`);

        expect(await answer).toBe('one');
        expect(connection.foreignLines, 'the empty line is none').toBe(4);
        expect(events).toEqual([])
    });

    test("an error of the agent names the question and keeps the agent's code", async () => {
        const answer = settle(connection.request({method: 'session/new', params: {}}));

        output.write(line({id: 1, error: {code: ERROR_CODES.authRequired, message: 'Authentication required'}}));

        expect(await answer).toEqual({code: ERROR_CODES.authRequired, message: 'session/new: Authentication required'})
    });

    test('a question of the agent gets one answer: a result, our code, a plain "Internal error", or "Method not found"', async () => {
        connection.handlers = {
            coded  : () => {throw Object.assign(new Error('no such file'), {code: -32002})},
            broken : () => {throw new Error('/Users/someone/secret')},
            nothing: () => {},
            sum    : async ({a, b}) => a + b
        };

        output.write(['sum', 'nothing', 'coded', 'broken', 'other', 'constructor'].map((method, index) =>
            line({id: `q${index}`, method, params: {a: 1, b: 2}})).join(''));

        await setImmediate();

        expect(Object.fromEntries(sent().map(({id, error, result}) => [id, error ?? {result}]))).toEqual({
            q0: {result: 3},
            q1: {result: null},
            q2: {code: -32002, message: 'no such file'},
            q3: {code: ERROR_CODES.internal, message: 'Internal error'},
            q4: {code: ERROR_CODES.methodNotFound, message: 'Method not found: other'},
            q5: {code: ERROR_CODES.methodNotFound, message: 'Method not found: constructor'}
        })
    });

    test('both sides can withdraw a question', async () => {
        const controller = new AbortController(),
              ours       = settle(connection.request({method: 'slow', params: {}, signal: controller.signal}));

        sent();
        controller.abort(new Error('nobody needs it'));

        expect(await ours).toEqual({code: ERROR_CODES.cancelled, message: 'slow: nobody needs it'});
        expect(sent()).toEqual([{jsonrpc: '2.0', method: '$/cancel_request', params: {requestId: 1}}]);

        output.write(line({id: 1, result: 'too late'}));

        connection.handlers = {
            ask: (params, {signal}) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
        };

        output.write(line({id: 7, method: 'ask', params: {}}) + line({method: '$/cancel_request', params: {requestId: 7}}));
        await setImmediate();

        expect(sent()).toEqual([{id: 7, jsonrpc: '2.0', error: {code: ERROR_CODES.cancelled, message: 'Request cancelled'}}]);

        expect(await settle(connection.request({method: 'late', params: {}, signal: controller.signal})), 'an aborted signal asks nothing')
            .toEqual({code: ERROR_CODES.cancelled, message: 'late: nobody needs it'});
        expect(await settle(connection.request({method: 'late', params: {}, signal: AbortSignal.abort('no error at all')})))
            .toEqual({code: ERROR_CODES.cancelled, message: 'late: no error at all'});
        expect(sent()).toEqual([])
    });

    test('an update that follows the answer in the same piece no longer belongs to the question', async () => {
        const seen = [];

        connection.on('notification', () => {seen.push(connection.isWaitingFor('session/load'))});
        connection.request({method: 'session/load', params: {}});

        output.write(line({method: 'session/update', params: {}}) + line({id: 1, result: {}}) + line({method: 'session/update', params: {}}));
        await setImmediate();

        expect(seen).toEqual([true, false])
    });

    test('a pipe that ends rejects every open question, aborts the handlers and fires close once', async () => {
        let aborted = 0;

        connection.handlers = {ask: (params, {signal}) => new Promise(() => signal.addEventListener('abort', () => aborted++))};

        const open = [settle(connection.request({method: 'a', params: {}})), settle(connection.request({method: 'b', params: {}}))];

        output.write(line({id: 1, method: 'ask', params: {}}) + '{"half":');
        await setImmediate();
        output.end();

        expect(await Promise.all(open)).toEqual([
            {code: null, message: 'a: the agent closed its output'},
            {code: null, message: 'b: the agent closed its output'}
        ]);
        expect(await settle(connection.request({method: 'c', params: {}}))).toEqual({code: null, message: 'c: the agent closed its output'});

        input.emit('error', new Error('write EPIPE'));

        expect(aborted).toBe(1);
        expect(events, 'a late EPIPE is no second close and no uncaught error').toEqual([['close', 'the agent closed its output']])
    });

    test('an input that breaks closes the connection as well', async () => {
        const answer = settle(connection.request({method: 'a', params: {}}));

        input.emit('error', new Error('write EPIPE'));

        expect(await answer).toEqual({code: null, message: 'a: write EPIPE'})
    });

    test('a line without an end closes the connection at the limit', async () => {
        const piece = 'x'.repeat(AiConfig.fleet.acp.maxLineLength / 2);

        output.write(piece);
        output.write(piece);
        await setImmediate();
        expect(connection.closeReason, 'exactly the limit is allowed').toBe(null);

        output.write('x');
        await setImmediate();
        expect(events).toEqual([['close', `the agent sent a line of more than ${AiConfig.fleet.acp.maxLineLength} characters`]])
    });

    for (const [name, cuts] of [['in one piece', 1], ['in three', 3]]) {
        test(`a line that is too long closes the connection although it ends, sent ${name}, and what came before it is read`, async () => {
            const big    = line({method: 'big', params: {text: 'x'.repeat(AiConfig.fleet.acp.maxLineLength)}}),
                  size   = Math.ceil(big.length / cuts),
                  pieces = Array.from({length: cuts}, (value, index) => big.slice(index * size, (index + 1) * size));

            pieces[0] = line({method: 'small', params: {}}) + pieces[0];
            pieces.forEach(piece => output.write(piece));
            await setImmediate();

            expect(events).toEqual([
                ['small', {}],
                ['close', `the agent sent a line of more than ${AiConfig.fleet.acp.maxLineLength} characters`]
            ])
        })
    }

    test('the same message twice is read twice, wherever the second one is cut', async () => {
        const text = line({method: 'x', params: {}});

        output.write(text + text.slice(0, -1));
        await setImmediate();
        output.write('\n');
        await setImmediate();

        expect(events).toEqual([['x', {}], ['x', {}]])
    });

    for (const how of ['close', 'destroy']) {
        test(`whoever ends the conversation with ${how}() on one line reads none of the next`, async () => {
            const seen   = [],
                  answer = connection.request({method: 'a', params: {}}).catch(error => error);

            connection.on('notification', ({params}) => {
                seen.push(params.n);
                connection[how](new Error('enough'))
            });

            output.write(line({method: 'x', params: {n: 1}}) + line({id: 1, result: 'late'}) + line({method: 'x', params: {n: 2}}));

            expect(await answer).not.toBe('late');
            await setImmediate();
            expect(seen).toEqual([1])
        })
    }

    test('destroying it rejects with Neo.isDestroyed and lets the streams go', async () => {
        const answer = connection.request({method: 'a', params: {}}).catch(error => error);

        connection.destroy();

        expect(await answer).toBe(Neo.isDestroyed);
        expect(output.listenerCount('data')).toBe(0);
        expect(() => input.emit('error', new Error('write EPIPE'))).not.toThrow()
    })
});
