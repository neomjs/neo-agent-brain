import {test, expect}  from '@playwright/test';
import {spawnSync}     from 'node:child_process';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

import {
    countAutoCompactions,
    HANDOVER_SHARE,
    MODEL_WINDOW,
    readContextTokens,
    readHandoverLine,
    TAIL_BYTES
} from '../../../../../../../ai/scripts/lifecycle/hooks/claude/contextGaugeHook.mjs';

/**
 * The Claude seat's context gauge (`contextGaugeHook.mjs`): a session past the handover line, or one the
 * harness has compacted, hears it before a model request, after a compaction and before a wake digest.
 */

const
    HOOK     = fileURLToPath(new URL('../../../../../../../ai/scripts/lifecycle/hooks/claude/contextGaugeHook.mjs', import.meta.url)),
    MANIFEST = fileURLToPath(new URL('../../../../../../../ai/scripts/lifecycle/hooks/claude/events.manifest.json', import.meta.url)),
    LINE     = MODEL_WINDOW * HANDOVER_SHARE;

const
    // The harness splits one context over the four counters
    request    = (tokens, extra) => ({type: 'assistant', message: {role: 'assistant', usage: {
        input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: tokens - 1502, output_tokens: 500
    }}, ...extra}),
    toolResult = text    => ({type: 'user', message: {role: 'user', content: [{type: 'tool_result', content: text}]}}),
    compacted  = trigger => ({type: 'system', subtype: 'compact_boundary', compactMetadata: {trigger, preTokens: 818000}}),
    here       = async () => false,
    away       = async () => true;

let dir, transcript;

test.beforeEach(() => {
    dir        = fs.mkdtempSync(path.join(os.tmpdir(), 'context-gauge-'));
    transcript = path.join(dir, 'session.jsonl')
});

test.afterEach(() => {
    fs.rmSync(dir, {force: true, recursive: true})
});

const write = (...records) => fs.writeFileSync(transcript, records.map(record => `${JSON.stringify(record)}\n`).join(''));

const hear = (event, {isAway = here, ...payload} = {}) => readHandoverLine({hook_event_name: event, transcript_path: transcript, ...payload}, isAway);

test.describe('the gauge', () => {
    test('is the last request of the session itself, however much its tools returned after it', () => {
        write(
            request(400000),
            request(612000),
            request(30000, {isSidechain: true}),
            // An API error: the harness writes the message itself, without a request behind it
            {type: 'assistant', message: {model: '<synthetic>', usage: {input_tokens: 0, output_tokens: 0}}},
            toolResult('x'.repeat(5 * 1024 * 1024))
        );

        expect(readContextTokens(transcript)).toBe(612000)
    });

    test('a quoted transcript in a tool result is no request and no compaction', () => {
        write(request(1000), toolResult(`${JSON.stringify(request(900000))}\n${JSON.stringify(compacted('auto'))}`));

        expect(readContextTokens(transcript)).toBe(1000);
        expect(countAutoCompactions(transcript)).toBe(0)
    });

    test('counts automatic compactions only, and one that lies across two chunks once', () => {
        const mark = JSON.stringify(compacted('auto')),
              // The second record starts so that the chunk border cuts through its trigger
              pad  = JSON.stringify(toolResult('x'.repeat(TAIL_BYTES - 2 * mark.length - 60)));

        fs.writeFileSync(transcript, `${mark}\n${pad}\n${mark}\n${JSON.stringify(compacted('manual'))}\n${mark}\n`);

        const border = fs.readFileSync(transcript).indexOf('"compactMetadata"', mark.length);

        expect(border).toBeLessThan(TAIL_BYTES);
        expect(border + '"compactMetadata":{"trigger":"auto"'.length).toBeGreaterThan(TAIL_BYTES);
        expect(countAutoCompactions(transcript)).toBe(3)
    })
});

test.describe('before a model request', () => {
    test('says nothing at 749k and names the gauge at 750k', async () => {
        write(request(LINE - 1000));
        expect(await hear('PostToolBatch')).toBeNull();

        write(request(LINE));
        expect(await hear('PostToolBatch')).toBe(
            'Context 750k of 1000k tokens: trigger 1 of session-sunset holds. ' +
            'This session hands over once the step at hand is done, and starts nothing new.'
        )
    });

    test('takes the model window the harness names', async () => {
        write(request(150000));

        expect(await hear('PostToolBatch')).toBeNull();
        expect(await hear('PostToolBatch', {context_window: {context_window_size: 200000}})).toContain('Context 150k of 200k tokens')
    });

    test('says nothing inside a subagent, whose context is not this one', async () => {
        write(request(900000));

        expect(await hear('PostToolBatch', {agent_id: 'agent-1', agent_type: 'Explore'})).toBeNull()
    })
});

test.describe('after a compaction', () => {
    test('the handover the session missed is still due, before the harness has written the compaction down', async () => {
        write(request(816000));

        expect(await hear('SessionStart', {source: 'compact'})).toMatch(/^Compacted at 816k of 1000k tokens: trigger 1 of session-sunset holds\./)
    });

    test('a person who compacts a session below the line hears nothing', async () => {
        write(request(300000));

        expect(await hear('SessionStart', {source: 'compact'})).toBeNull()
    })
});

test.describe('before a wake digest', () => {
    test('a compacted session hears it at any gauge, one that was never compacted only past the line', async () => {
        write(request(816000), compacted('auto'), request(210000));
        expect(await hear('Stop')).toBe(
            'Context 210k of 1000k tokens, compacted once: trigger 1 of session-sunset holds. ' +
            'This session hands over now, and its successor takes the wakes below.'
        );

        write(compacted('auto'), compacted('auto'), request(210000));
        expect(await hear('StopFailure')).toContain('compacted 2 times');

        write(request(300000), compacted('manual'), request(210000));
        expect(await hear('Stop')).toBeNull();

        write(request(LINE));
        expect(await hear('Stop')).toMatch(/^Context 750k of 1000k tokens: /)
    })
});

test('while the operator is away nobody hears anything, and their presence is only read for a line', async () => {
    write(request(816000), compacted('auto'), request(800000));

    for (const event of ['PostToolBatch', 'SessionStart', 'Stop']) {
        expect(await hear(event), event).not.toBeNull();
        expect(await hear(event, {isAway: away}), event).toBeNull()
    }

    write(request(1000));
    expect(await hear('Stop', {isAway: async () => {throw new Error('read without a line to say')}})).toBeNull()
});

test.describe('the process the harness runs', () => {
    const run = (input, env = {}) => spawnSync(process.execPath, [HOOK], {
        encoding: 'utf8',
        env     : {PATH: process.env.PATH, UNIT_TEST_MODE: 'true', ...env},
        input   : typeof input === 'string' ? input : JSON.stringify(input)
    });

    test('prints the context Claude Code reads, and nothing while the Fleet\'s record says away', () => {
        const presence = path.join(dir, 'operator-presence.json'),
              payload  = {hook_event_name: 'PostToolBatch', transcript_path: transcript},
              record   = mode => fs.writeFileSync(presence, JSON.stringify({mode, since: '2026-12-26T22:00:00.000Z', until: null}));

        write(request(800000));
        record('present');

        const {status, stdout}     = run(payload, {NEO_OPERATOR_PRESENCE_PATH: presence}),
              {hookSpecificOutput} = JSON.parse(stdout);

        expect(status).toBe(0);
        expect(hookSpecificOutput.hookEventName).toBe('PostToolBatch');
        expect(hookSpecificOutput.additionalContext).toContain('Context 800k of 1000k tokens');

        record('away');
        expect(run(payload, {NEO_OPERATOR_PRESENCE_PATH: presence})).toMatchObject({status: 0, stdout: ''})
    });

    test('a missing, empty or broken transcript costs the session its line and nothing else', () => {
        const batch = {hook_event_name: 'PostToolBatch', transcript_path: transcript};

        expect(run(batch), 'missing').toMatchObject({status: 0, stdout: ''});

        fs.writeFileSync(transcript, '');
        expect(run(batch), 'empty').toMatchObject({status: 0, stdout: ''});

        fs.writeFileSync(transcript, '{"type":"assistant","message":{"usage":{"input_tok');
        expect(run(batch), 'cut').toMatchObject({status: 0, stdout: ''});

        expect(run('{half'), 'no payload').toMatchObject({status: 0, stdout: ''})
    })
});

test('the shipped manifest runs it in the foreground, on every batch and after a compaction only', () => {
    const wired = Object.entries(JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).events).flatMap(([event, buckets]) => buckets
        .filter(({hooks}) => hooks.some(({command}) => command.endsWith(`/.claude/hooks/${path.basename(HOOK)}"`)))
        .map(({hooks, matcher}) => ({event, matcher, background: hooks.some(hook => hook.async || hook.asyncRewake)})));

    expect(wired).toEqual([
        {event: 'SessionStart',  matcher: 'compact',  background: false},
        {event: 'PostToolBatch', matcher: undefined, background: false}
    ])
});
