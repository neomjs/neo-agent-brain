import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpTranscriptTest'}
});

import {test, expect}         from '@playwright/test';
import {spawn}                from 'node:child_process';
import fs                     from 'node:fs';
import os                     from 'node:os';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';
import zlib                   from 'node:zlib';
import Neo                    from 'neo.mjs/src/Neo.mjs';
import * as core              from 'neo.mjs/src/core/_export.mjs';
import FleetControlBridge     from '../../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import {dispatchFleetRequest} from '../../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {CREDENTIAL_FAMILIES}  from '../../../../../../../ai/services/fleet/redactCredentials.mjs';
import Seat                   from '../../../../../../../ai/services/fleet/acp/Seat.mjs';
import Transcript             from '../../../../../../../ai/services/fleet/acp/Transcript.mjs';
import {
    cutLargeResult,
    DROPPED_UPDATE_KINDS,
    joinStreamChunk,
    MAX_TRANSCRIPT_READ_BYTES,
    MAX_TRANSCRIPT_READ_ENTRIES,
    sessionFileStem
}                                                from '../../../../../../../ai/services/fleet/acp/transcriptParts.mjs';
import {
    enforceSeatSizeLimit,
    listTranscripts,
    readTranscript
}                                                from '../../../../../../../ai/services/fleet/acp/transcriptStore.mjs';
import {
    createFleetWireRequest,
    FLEET_WIRE_RESPONSE_STATES
}                                                from '../../../../../../../src/fleet/contract/wire.mjs';
import {findSecrets}                             from '../../../../../../../node_modules/neo-agent-skills/scripts/check-secrets.mjs';

const
    AGENT            = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url)),
    REPO_ROOT        = fileURLToPath(new URL('../../../../../../../', import.meta.url)),
    TRANSCRIPT_STORE = fileURLToPath(new URL('../../../../../../../ai/services/fleet/acp/transcriptStore.mjs', import.meta.url));

/**
 * @summary Durable ACP seat transcript suite covering Seat integration, chunk joining, crash
 * survival across 20 random kills, complete secret redaction across all known shapes, sub-50 ms
 * reverse tail reads on a 200 MB file, concurrent 2-reader/1-writer access, owner-only permissions,
 * per-seat gzip retention, and Fleet wire verbs (`readTranscript`, `listTranscripts`).
 */
test.describe('Neo.ai.services.fleet.acp.Transcript', () => {
    let root, seats, transcripts;

    const
        mkDir     = name => path.join(root, name),
        trackSeat = (config={}) => {
            const seat = Neo.create(Seat, {
                args   : [AGENT],
                command: process.execPath,
                cwd    : root,
                ...config
            });

            seats.push(seat);
            return seat
        },
        trackTranscript = (config={}) => {
            const transcript = Neo.create(Transcript, config);

            transcripts.push(transcript);
            return transcript
        };

    test.beforeEach(() => {
        root        = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-transcript-')));
        seats       = [];
        transcripts = []
    });

    test.afterEach(() => {
        transcripts.forEach(item => item.isDestroyed || item.destroy());
        seats.forEach(seat => seat.isDestroyed || seat.destroy());
        fs.rmSync(root, {force: true, recursive: true})
    });

    test('Seat creates and destroys Transcript while recording turns, tools, permissions, replay-dedup, and interrupts', async () => {
        const
            dir  = mkDir('seat-transcripts'),
            seat = trackSeat({agentId: 'neo-test-seat', transcriptDir: dir});

        expect(seat.transcript).toBeInstanceOf(Transcript);
        expect(await seat.start()).toBe('idle');

        await seat.prompt('say Hello Ada');
        await seat.prompt('tool');

        seat.permissionFn = () => 'yes';
        await seat.prompt('ask');

        await seat.stop();

        const firstRead = readTranscript({agentId: 'neo-test-seat', dir, sessionId: 'session-1'});

        expect(firstRead.reason).toBeNull();
        expect(firstRead.entries.map(({seq}) => seq))
            .toEqual(firstRead.entries.map((_, index) => index + 1));
        expect(firstRead.entries.every(entry => entry.agentId === 'neo-test-seat' && entry.sessionId === 'session-1' && typeof entry.ts === 'string')).toBe(true);

        const agentMessages = firstRead.entries.filter(entry => entry.kind === 'message' && entry.role === 'agent');

        // 'say Hello Ada' emits two chunks ('Hello', ' Ada') -> joined into one line 'Hello Ada'
        expect(agentMessages.map(({text}) => text)).toEqual(['Hello Ada', 'yes']);

        const toolEntries = firstRead.entries.filter(entry => entry.kind === 'tool_call');

        expect(toolEntries).toHaveLength(1);
        expect(toolEntries[0]).toMatchObject({status: 'completed', title: 'Read notes.txt', toolCallId: 'call-1', toolKind: 'read'});

        const permissions = firstRead.entries.filter(entry => entry.kind === 'permission');

        expect(permissions).toHaveLength(1);
        expect(permissions[0]).toMatchObject({optionId: 'yes', outcome: 'selected'});

        const turnEnds = firstRead.entries.filter(entry => entry.kind === 'turn_end');

        expect(turnEnds.map(({turn}) => turn)).toEqual([1, 2, 3]);

        // Restarting the same session uses session/load replay: replay frames must not duplicate persisted history.
        const countBeforeReload = firstRead.entries.length;
        const second            = trackSeat({agentId: 'neo-test-seat', sessionId: 'session-1', transcriptDir: dir});

        await second.start();
        await second.prompt('say Again');

        // Crash mid-turn marks any open entry interrupted and still keeps the transcript readable.
        await second.prompt('die').catch(() => {});

        const afterReload = readTranscript({agentId: 'neo-test-seat', dir, sessionId: 'session-1'});

        expect(afterReload.entries.length).toBeGreaterThan(countBeforeReload);
        expect(afterReload.entries.map(({seq}) => seq))
            .toEqual(afterReload.entries.map((_, index) => index + 1));
        expect(afterReload.entries.filter(entry => entry.kind === 'message' && entry.role === 'agent' && entry.text === 'Hello Ada'))
            .toHaveLength(1);

        const turn5Ends = afterReload.entries.filter(entry => entry.kind === 'turn_end' && entry.turn === 5);

        expect(turn5Ends).toHaveLength(1);
        expect(turn5Ends[0]).toMatchObject({interrupted: true, kind: 'turn_end', stopReason: 'error', turn: 5});
        expect(turn5Ends[0].error).toContain('code 3');

        // Destroying the seat destroys its transcript cleanly.
        const ref = second.transcript;

        second.destroy();
        expect(ref.isDestroyed).toBe(true)
    });

    test('AC-1: 10,000 streaming updates collapse to fewer than 1,000 lines, preserve all visible content, and name what is dropped', () => {
        const
            dir        = mkDir('ac1-coalesce'),
            transcript = trackTranscript({agentId: 'neo-ac1', dir});

        transcript.openSession('session-10k');

        // Explicitly name every update kind dropped by the transcript pipeline:
        // 1. Ephemeral protocol chatter: DROPPED_UPDATE_KINDS ('available_commands_update')
        // 2. Chunk framing boundaries: consecutive streaming chunk updates joined into one line per finished thought/message/tool call
        // 3. Superseded intermediate progress frames inside a single tool call, back-to-back plan updates, and back-to-back usage updates
        expect(DROPPED_UPDATE_KINDS).toEqual([
            'available_commands_update'
        ]);

        const
            expectedMessages = [],
            expectedThoughts = [];

        let totalUpdates = 0;

        for (let turn = 1; turn <= 40; turn++) {
            transcript.onTurnStart({content: `Prompt ${turn}`, sessionId: 'session-10k'});

            // 10 dropped protocol chatter updates per turn (400 total)
            for (let c = 0; c < 10; c++) {
                transcript.onUpdate({
                    sessionId: 'session-10k',
                    update   : {sessionUpdate: DROPPED_UPDATE_KINDS[c % DROPPED_UPDATE_KINDS.length]}
                });
                totalUpdates++
            }

            // 80 thought chunks per turn (3,200 total) -> 1 thought line per turn
            const thoughtPieces = [];

            for (let k = 0; k < 80; k++) {
                const piece = `t${turn}-${k} `;

                thoughtPieces.push(piece);
                transcript.onUpdate({
                    sessionId: 'session-10k',
                    update   : {content: {text: piece, type: 'text'}, sessionUpdate: 'agent_thought_chunk'}
                });
                totalUpdates++
            }

            expectedThoughts.push(thoughtPieces.join(''));

            // 1 tool_call + 39 intermediate tool_call_update frames per turn (1,600 total) -> 1 tool_call line per turn
            transcript.onUpdate({
                sessionId: 'session-10k',
                update   : {kind: 'read', sessionUpdate: 'tool_call', status: 'pending', title: `Read file ${turn}`, toolCallId: `call-${turn}`}
            });
            totalUpdates++;

            for (let u = 1; u < 39; u++) {
                transcript.onUpdate({
                    sessionId: 'session-10k',
                    update   : {content: `step-${u}`, sessionUpdate: 'tool_call_update', status: 'in_progress', toolCallId: `call-${turn}`}
                });
                totalUpdates++
            }

            transcript.onUpdate({
                sessionId: 'session-10k',
                update   : {rawOutput: `output-${turn}`, sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: `call-${turn}`}
            });
            totalUpdates++;

            // 120 agent message chunks + 1 non-text block per turn (4,840 total) -> 1 message line per turn
            const msgPieces = [];

            for (let m = 0; m < 120; m++) {
                const piece = `m${turn}-${m} `;

                msgPieces.push(piece);
                transcript.onUpdate({
                    sessionId: 'session-10k',
                    update   : {content: {text: piece, type: 'text'}, sessionUpdate: 'agent_message_chunk'}
                });
                totalUpdates++
            }

            transcript.onUpdate({
                sessionId: 'session-10k',
                update   : {content: {type: 'resource_link', uri: `file:///artifact-${turn}.md`}, sessionUpdate: 'agent_message_chunk'}
            });
            totalUpdates++;
            expectedMessages.push(msgPieces.join(''));

            transcript.onUpdate({
                sessionId: 'session-10k',
                update   : {entries: [{content: `Step ${turn}`, status: 'completed'}], sessionUpdate: 'plan'}
            });
            totalUpdates++;

            transcript.onUpdate({
                sessionId: 'session-10k',
                update   : {inputTokens: turn * 100, outputTokens: turn * 50, sessionUpdate: 'usage_update'}
            });
            totalUpdates++;

            transcript.onTurnEnd({sessionId: 'session-10k', stopReason: 'end_turn'})
        }

        expect(totalUpdates).toBeGreaterThanOrEqual(10000);

        const
            rawLines = fs.readFileSync(path.join(dir, 'session-10k.jsonl'), 'utf8').trim().split('\n'),
            entries  = rawLines.map(line => JSON.parse(line));

        // 40 turns * 7 finished entries (user, thought, tool, agent, plan, usage, turn_end) = 280 lines << 1,000
        expect(rawLines.length).toBeLessThan(1000);
        expect(rawLines.length).toBe(280);

        // Nothing a person would miss is lost.
        expect(entries.filter(e => e.kind === 'thought').map(e => e.text)).toEqual(expectedThoughts);
        expect(entries.filter(e => e.kind === 'message' && e.role === 'agent').map(e => e.text)).toEqual(expectedMessages);
        expect(entries.filter(e => e.kind === 'message' && e.role === 'agent')[0].blocks)
            .toEqual([{type: 'resource_link', uri: 'file:///artifact-1.md'}]);
        expect(entries.filter(e => e.kind === 'tool_call').map(e => e.rawOutput))
            .toEqual(Array.from({length: 40}, (_, i) => `output-${i + 1}`));
        expect(entries.filter(e => e.kind === 'plan')).toHaveLength(40);
        expect(entries.filter(e => e.kind === 'usage')).toHaveLength(40);

        // None of the explicitly dropped chatter kinds entered the file.
        for (const dropped of DROPPED_UPDATE_KINDS) {
            expect(entries.some(e => e.kind === dropped)).toBe(false)
        }

        // Option changes are no longer dropped chatter: Transcript#onOptionChange records actor + values cleanly.
        transcript.onOptionChange({
            actor        : 'owner:conn-1:1001',
            category     : 'model',
            changeKind   : 'changed',
            name         : 'Model',
            optionId     : 'model',
            previousValue: 'opencode/big-pickle',
            reason       : 'user-selected',
            sessionId    : 'session-10k',
            value        : 'opencode/deepseek-v4.1-flash-free'
        });

        const updatedEntries = fs.readFileSync(path.join(dir, 'session-10k.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map(line => JSON.parse(line));

        expect(updatedEntries.at(-1)).toMatchObject({
            actor        : 'owner:conn-1:1001',
            category     : 'model',
            kind         : 'config_option',
            optionId     : 'model',
            previousValue: 'opencode/big-pickle',
            reason       : 'user-selected',
            value        : 'opencode/deepseek-v4.1-flash-free'
        })
    });

    test('AC-2: process killed with SIGKILL at 20 random places and 20 mid-byte truncations stays readable, losing at most the open message', async () => {
        const
            dir         = mkDir('ac2-crash'),
            sessionId   = 'session-crash',
            childSource = `
import {setup} from './test/playwright/setup.mjs';
setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'TranscriptKillChild'}});
import Neo        from 'neo.mjs/src/Neo.mjs';
import * as core  from 'neo.mjs/src/core/_export.mjs';
import Transcript from './ai/services/fleet/acp/Transcript.mjs';

const [dir, sessionId, targetCommits] = process.argv.slice(1);
const t = Neo.create(Transcript, {agentId: 'neo-crash', dir});
t.openSession(sessionId);
const startSeq = t.seq;
const target = Number(targetCommits);

const tick = () => {
    for (let i = 0; i < 2; i++) {
        t.onTurnStart({content: 'prompt-' + (t.seq + 1), sessionId});
        t.onUpdate({sessionId, update: {content: {text: 'committed-' + (t.seq + 1) + ' ' + 'x'.repeat(256), type: 'text'}, sessionUpdate: 'agent_message_chunk'}});
        t.onTurnEnd({sessionId, stopReason: 'end_turn'});
        process.stdout.write(t.seq + '\\n');
        if (t.seq - startSeq >= target) {
            // Leave an open buffered turn in flight waiting to be killed
            t.onTurnStart({content: 'in-flight-prompt', sessionId});
            t.onUpdate({sessionId, update: {content: {text: 'open-unflushed-reply', type: 'text'}, sessionUpdate: 'agent_message_chunk'}});
            setInterval(() => {}, 1000);
            return;
        }
    }
    setImmediate(tick);
};
tick();
`;

        // Part A: 20 real OS SIGKILL runs against the production Transcript recorder at 20 distinct kill points.
        let prevSeq = 0;

        for (let run = 1; run <= 20; run++) {
            const killAfter = 1 + ((run * 7) % 11);

            const child = spawn(process.execPath, ['--input-type=module', '-e', childSource, dir, sessionId, String(killAfter + 6)], {
                cwd  : REPO_ROOT,
                stdio: ['ignore', 'pipe', 'pipe']
            });

            let reportedSeq = prevSeq,
                killed      = false;

            await new Promise(resolve => {
                let buf = '';

                child.stdout.setEncoding('utf8').on('data', chunk => {
                    buf += chunk;
                    const parts = buf.split('\n');

                    buf = parts.pop();

                    for (const line of parts) {
                        const n = Number(line);

                        if (Number.isInteger(n)) reportedSeq = n;

                        if (!killed && reportedSeq - prevSeq >= killAfter) {
                            killed = true;
                            process.kill(child.pid, 'SIGKILL')
                        }
                    }
                });

                child.once('exit', () => resolve())
            });

            const afterKill = readTranscript({agentId: 'neo-crash', dir, limit: 200, sessionId});

            expect(afterKill.reason).toBeNull();
            expect(afterKill.entries.length).toBeGreaterThan(0);

            // Strictly monotonic sequences with zero corrupted lines
            for (let i = 1; i < afterKill.entries.length; i++) {
                expect(afterKill.entries[i].seq).toBe(afterKill.entries[i - 1].seq + 1)
            }

            const diskLastSeq = afterKill.entries.at(-1).seq;

            // Every committed message is readable; at most the open in-flight message is absent
            expect(diskLastSeq).toBeGreaterThanOrEqual(reportedSeq);
            prevSeq = diskLastSeq
        }

        // Part B: 20 random mid-byte truncations simulating power loss inside a partially flushed JSONL line.
        const
            truncDir = mkDir('ac2-truncate'),
            t        = trackTranscript({agentId: 'neo-trunc', dir: truncDir});

        t.openSession('session-trunc');

        for (let i = 1; i <= 5; i++) {
            t.onTurnStart({content: `seed-${i}`, sessionId: 'session-trunc'});
            t.onTurnEnd({sessionId: 'session-trunc', stopReason: 'end_turn'})
        }

        t.destroy();

        const truncFile = path.join(truncDir, 'session-trunc.jsonl');

        for (let cutIndex = 0; cutIndex < 20; cutIndex++) {
            const
                beforeBytes = fs.readFileSync(truncFile),
                beforeCount = readTranscript({agentId: 'neo-trunc', dir: truncDir, limit: 200, sessionId: 'session-trunc'}).entries.length,
                fakeEntry   = JSON.stringify({
                    agentId  : 'neo-trunc',
                    kind     : 'message',
                    role     : 'agent',
                    seq      : beforeCount + 1,
                    sessionId: 'session-trunc',
                    text     : '日本語-partial-line-crash-payload-abcdefghijklmnopqrstuvwxyz',
                    ts       : new Date().toISOString(),
                    turn     : 99
                }) + '\n',
                fakeBuf     = Buffer.from(fakeEntry, 'utf8'),
                cutLen      = 1 + Math.floor(((cutIndex + 1) / 21) * (fakeBuf.length - 1));

            // Append a torn partial fragment (no trailing newline, mid-JSON / mid-UTF-8).
            fs.writeFileSync(truncFile, Buffer.concat([beforeBytes, fakeBuf.subarray(0, cutLen)]));

            const readable = readTranscript({agentId: 'neo-trunc', dir: truncDir, limit: 200, sessionId: 'session-trunc'});

            expect(readable.entries.length).toBe(beforeCount);
            expect(readable.entries.at(-1).seq).toBe(beforeCount);

            // Reopening repairs the torn fragment cleanly and appends the next monotonic turn cleanly.
            const recovered = trackTranscript({agentId: 'neo-trunc', dir: truncDir});

            recovered.openSession('session-trunc');
            recovered.onTurnStart({content: `recovered-${cutIndex}`, sessionId: 'session-trunc'});
            recovered.onTurnEnd({sessionId: 'session-trunc', stopReason: 'end_turn'});
            recovered.destroy();

            const afterRecover = readTranscript({agentId: 'neo-trunc', dir: truncDir, limit: 200, sessionId: 'session-trunc'});

            expect(afterRecover.entries.length).toBe(beforeCount + 2);
            expect(afterRecover.entries.at(-1).seq).toBe(beforeCount + 2)
        }
    });

    test('AC-3: every known secret shape (including split-chunk tokens and spilled large results) never reaches disk', () => {
        const
            dir        = mkDir('ac3-secrets'),
            transcript = trackTranscript({agentId: 'neo-secret', dir, resultMaxBytes: 512});

        transcript.openSession('session-secrets');

        // Build full-length check-secrets.mjs scanner shapes dynamically so no static secret literal enters the test file.
        const scannerSecrets = [
            {name: 'scanner-google-api',    value: `AIza${'Z'.repeat(35)}`},
            {name: 'scanner-google-oauth',  value: `ya29.${'y'.repeat(36)}`},
            {name: 'scanner-openai-proj',   value: `sk-proj-${'p'.repeat(44)}`},
            {name: 'scanner-openai-legacy', value: `sk-${'q'.repeat(48)}`},
            {name: 'scanner-anthropic',     value: `sk-ant-api03-${'k'.repeat(84)}`},
            {name: 'scanner-github-token',  value: `ghp_${'G'.repeat(36)}`},
            {name: 'scanner-github-fg',     value: `github_pat_${'A'.repeat(22)}_${'B'.repeat(59)}`},
            {name: 'scanner-aws-access',    value: `AKIA${'7'.repeat(16)}`},
            {name: 'scanner-aws-session',   value: `ASIA${'8'.repeat(16)}`}
        ];

        // 1. Every family in CREDENTIAL_FAMILIES planted into messages & thoughts.
        for (const family of CREDENTIAL_FAMILIES) {
            transcript.onTurnStart({content: `user saw ${family.sample}`, sessionId: 'session-secrets'});
            transcript.onUpdate({
                sessionId: 'session-secrets',
                update   : {content: {text: `thought ${family.sample}`, type: 'text'}, sessionUpdate: 'agent_thought_chunk'}
            });
            transcript.onUpdate({
                sessionId: 'session-secrets',
                update   : {content: {text: `reply ${family.sample}`, type: 'text'}, sessionUpdate: 'agent_message_chunk'}
            });
            transcript.onTurnEnd({sessionId: 'session-secrets', stopReason: 'end_turn'})
        }

        // 2. Every check-secrets.mjs scanner shape planted BOTH split across two chunks AND inside an oversized spilled tool result.
        transcript.onTurnStart({content: 'check scanner shapes', sessionId: 'session-secrets'});

        for (const {name, value} of scannerSecrets) {
            const half = Math.floor(value.length / 2);

            // Split the token across two consecutive streaming chunks so chunk joining catches cross-boundary tokens.
            transcript.onUpdate({
                sessionId: 'session-secrets',
                update   : {content: {text: `split ${name}: ${value.slice(0, half)}`, type: 'text'}, sessionUpdate: 'agent_message_chunk'}
            });
            transcript.onUpdate({
                sessionId: 'session-secrets',
                update   : {content: {text: `${value.slice(half)}\n`, type: 'text'}, sessionUpdate: 'agent_message_chunk'}
            })
        }

        const bigPayload = `${'padding-line\n'.repeat(60)}${scannerSecrets.map(s => `${s.name}=${s.value}`).join('\n')}`;

        transcript.onUpdate({
            sessionId: 'session-secrets',
            update   : {
                rawOutput    : bigPayload,
                sessionUpdate: 'tool_call',
                status       : 'completed',
                title        : 'Dump secrets',
                toolCallId   : 'call-spill-secret'
            }
        });
        transcript.onTurnEnd({sessionId: 'session-secrets', stopReason: 'end_turn'});
        transcript.destroy();

        const filesOnDisk = fs.readdirSync(dir);

        // Must have both the .jsonl transcript AND the spilled large-result artifact file
        expect(filesOnDisk.some(name => name.endsWith('.jsonl'))).toBe(true);
        expect(filesOnDisk.some(name => name.includes('.rawOutput.'))).toBe(true);

        for (const name of filesOnDisk) {
            const raw = fs.readFileSync(path.join(dir, name), 'utf8');

            for (const family of CREDENTIAL_FAMILIES) {
                expect(raw, `${name} leaked CREDENTIAL_FAMILIES[${family.name}]`).not.toContain(family.secret)
            }

            for (const {name: kind, value} of scannerSecrets) {
                expect(raw, `${name} leaked ${kind}`).not.toContain(value)
            }

            expect(findSecrets(raw), `${name} triggered repository secret scanner`).toEqual([])
        }
    });

    test('AC-4: reading the last 50 entries of a 200 MB file takes less than 50 ms', () => {
        const
            dir        = mkDir('ac4-200mb'),
            filePath   = path.join(dir, 'session-200mb.jsonl'),
            targetSize = 200 * 1024 * 1024,
            pad        = 'a'.repeat(900);

        fs.mkdirSync(dir, {mode: 0o700, recursive: true});

        const fd  = fs.openSync(filePath, 'w', 0o600);
        let   seq = 0,
              written = 0;

        try {
            // Write ~200 MB in 256 KB batches so fixture generation stays under ~1 second.
            while (written < targetSize) {
                let batch = '';

                for (let i = 0; i < 256; i++) {
                    seq++;
                    batch += `{"agentId":"neo-bench","kind":"message","role":"agent","seq":${seq},"sessionId":"session-200mb","text":"entry-${seq} ${pad}","ts":"2026-12-27T20:00:00.000Z","turn":${Math.ceil(seq / 10)}}\n`
                }

                const buf = Buffer.from(batch, 'utf8');

                fs.writeSync(fd, buf);
                written += buf.length
            }
        } finally {
            fs.closeSync(fd)
        }

        expect(fs.statSync(filePath).size).toBeGreaterThanOrEqual(targetSize);

        const
            started = performance.now(),
            result  = readTranscript({agentId: 'neo-bench', dir, limit: 50, sessionId: 'session-200mb'}),
            elapsed = performance.now() - started;

        expect(result.reason).toBeNull();
        expect(result.entries).toHaveLength(50);
        expect(result.entries[0].seq).toBe(seq - 49);
        expect(result.entries[49].seq).toBe(seq);
        expect(result.hasMore).toBe(true);
        expect(elapsed).toBeLessThan(50);

        // Verify listTranscripts also reads only head + tail and stays well under 50 ms on a 200 MB file.
        const
            listStart   = performance.now(),
            listed      = listTranscripts({agentId: 'neo-bench', dir}),
            listElapsed = performance.now() - listStart;

        expect(listed.sessions).toHaveLength(1);
        expect(listed.sessions[0].lastSeq).toBe(seq);
        expect(listElapsed).toBeLessThan(50)
    });

    test('AC-5: two concurrent readers and one active writer see zero broken lines', async () => {
        const
            dir          = mkDir('ac5-concurrent'),
            readerScript = path.join(root, 'concurrent-reader.mjs'),
            transcript   = trackTranscript({agentId: 'neo-conc', dir});

        transcript.openSession('session-conc');
        transcript.onTurnStart({content: 'seed', sessionId: 'session-conc'});
        transcript.onTurnEnd({sessionId: 'session-conc', stopReason: 'end_turn'});

        fs.writeFileSync(readerScript, `
import {readTranscript} from ${JSON.stringify(TRANSCRIPT_STORE)};

const [dir, sessionId, mode, stopSeq] = process.argv.slice(2);
const target = Number(stopSeq);
let reads = 0;
let lastSeen = 0;

process.stdout.write('READY\\n');

const loop = () => {
    const page = mode === 'forward'
        ? readTranscript({after: Math.max(0, lastSeen - 5), agentId: 'neo-conc', dir, limit: 40, sessionId})
        : readTranscript({agentId: 'neo-conc', dir, limit: 40, sessionId});

    reads++;

    for (let i = 0; i < page.entries.length; i++) {
        const entry = page.entries[i];
        if (!entry || !Number.isInteger(entry.seq) || typeof entry.kind !== 'string') {
            console.error('BROKEN_ENTRY', JSON.stringify(entry));
            process.exit(2);
        }
        if (i > 0 && entry.seq <= page.entries[i - 1].seq) {
            console.error('NON_MONOTONIC', page.entries[i - 1].seq, entry.seq);
            process.exit(3);
        }
    }

    if (page.entries.length) {
        lastSeen = Math.max(lastSeen, page.entries.at(-1).seq);
    }

    if (lastSeen >= target) {
        console.log(JSON.stringify({lastSeen, reads}));
        process.exit(0);
    }

    setTimeout(loop, 1);
};
loop();
`);

        const
            totalTurns  = 150,
            stopSeq     = totalTurns * 3,
            spawnReader = mode => {
                const
                    ready = Promise.withResolvers(),
                    child = spawn(process.execPath, [readerScript, dir, 'session-conc', mode, String(stopSeq)], {
                        stdio: ['ignore', 'pipe', 'pipe']
                    });

                let out = '', err = '';

                child.stdout.setEncoding('utf8').on('data', chunk => {
                    out += chunk;
                    if (out.includes('READY\n')) ready.resolve()
                });
                child.stderr.setEncoding('utf8').on('data', d => {err += d});

                const done = new Promise((resolve, reject) => {
                    child.once('exit', code => {
                        if (code !== 0) {
                            reject(new Error(`reader ${mode} exited ${code}: ${err}`));
                            return
                        }

                        const jsonLine = out.trim().split('\n').at(-1);

                        resolve(JSON.parse(jsonLine))
                    })
                });

                return {done, ready: ready.promise}
            },
            readerA = spawnReader('tail'),
            readerB = spawnReader('forward');

        // Wait until both reader processes are live and actively reading before starting writes.
        await Promise.all([readerA.ready, readerB.ready]);

        // Active writer appending continuously alongside both live reader processes.
        for (let i = 1; i <= totalTurns; i++) {
            transcript.onTurnStart({content: `prompt-${i}`, sessionId: 'session-conc'});
            transcript.onUpdate({
                sessionId: 'session-conc',
                update   : {content: {text: `response-${i} ${'z'.repeat(400)}`, type: 'text'}, sessionUpdate: 'agent_message_chunk'}
            });
            transcript.onTurnEnd({sessionId: 'session-conc', stopReason: 'end_turn'});

            if (i % 5 === 0) {
                await new Promise(resolve => setTimeout(resolve, 3))
            }
        }

        const [statsA, statsB] = await Promise.all([readerA.done, readerB.done]);

        expect(statsA.reads).toBeGreaterThan(5);
        expect(statsB.reads).toBeGreaterThan(5);
        expect(statsA.lastSeen).toBeGreaterThanOrEqual(stopSeq);
        expect(statsB.lastSeen).toBeGreaterThanOrEqual(stopSeq)
    });

    test('AC-6: transcript directory is owner-only (0o700) and files are owner-only (0o600)', () => {
        const
            dir        = mkDir('ac6-perms'),
            transcript = trackTranscript({agentId: 'neo-perms', dir, resultMaxBytes: 128});

        transcript.openSession('session-perms');
        transcript.onTurnStart({content: 'hello', sessionId: 'session-perms'});
        transcript.onUpdate({
            sessionId: 'session-perms',
            update   : {
                rawOutput    : 'x'.repeat(512),
                sessionUpdate: 'tool_call',
                status       : 'completed',
                title        : 'Big output',
                toolCallId   : 'call-big'
            }
        });
        transcript.onTurnEnd({sessionId: 'session-perms', stopReason: 'end_turn'});

        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);

        for (const name of fs.readdirSync(dir)) {
            expect(fs.statSync(path.join(dir, name)).mode & 0o777, name).toBe(0o600)
        }
    });

    test('pure helpers, large-result spillover, pagination modes, byte/entry wire caps, retention gzip, and Fleet wire verbs', async () => {
        // Pure chunk joiner & large-result cutter & safe filename stem
        const
            step1 = joinStreamChunk(null, {content: {text: 'Hel', type: 'text'}, sessionUpdate: 'agent_message_chunk'}),
            step2 = joinStreamChunk(step1.open, {content: {text: 'lo', type: 'text'}, sessionUpdate: 'agent_message_chunk'}),
            cut   = cutLargeResult('A'.repeat(2000), {maxBytes: 256, previewBytes: 128});

        expect(step1.flushed).toBeNull();
        expect(step2.open.text).toBe('Hello');
        expect(step2.open.chunkCount).toBe(2);
        expect(cut).toMatchObject({bytes: 2000, extension: 'txt', truncated: true});
        expect(cut.preview.length).toBeLessThanOrEqual(128);
        expect(sessionFileStem('../../etc/passwd')).not.toContain('..');
        expect(sessionFileStem('../../etc/passwd')).not.toContain('/');

        // Create 3 sessions under a tight per-seat byte limit to verify oldest-closed compression.
        const
            agentsRoot = mkDir('agents-root'),
            agentId    = 'neo-wire-seat',
            dir        = path.join(agentsRoot, agentId, 'transcripts'),
            transcript = trackTranscript({agentId, dir, resultMaxBytes: 256, seatMaxBytes: 4000});

        // Session 1: oldest, multi-turn, includes a large spilled tool result.
        transcript.openSession('s1');
        transcript.onTurnStart({content: 'First session title', sessionId: 's1'});
        transcript.onUpdate({
            sessionId: 's1',
            update   : {rawOutput: 'payload-'.repeat(120), sessionUpdate: 'tool_call', status: 'completed', title: 'Read huge', toolCallId: 'c1'}
        });
        transcript.onUpdate({
            sessionId: 's1',
            update   : {content: {text: 'Done turn 1', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        transcript.onTurnEnd({sessionId: 's1', stopReason: 'end_turn'});

        transcript.onTurnStart({content: 'Turn 2 question', sessionId: 's1'});
        transcript.onUpdate({
            sessionId: 's1',
            update   : {content: {text: 'Turn 2 answer', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        transcript.onTurnEnd({sessionId: 's1', stopReason: 'end_turn'});

        // Verify spilled tool artifact exists beside s1.jsonl with exact recorded byte size.
        const s1Full  = readTranscript({agentId, dir, sessionId: 's1'});
        const toolRow = s1Full.entries.find(e => e.kind === 'tool_call');

        expect(toolRow.rawOutput).toMatchObject({bytes: Buffer.byteLength('payload-'.repeat(120), 'utf8'), truncated: true});
        expect(fs.readFileSync(path.join(dir, toolRow.rawOutput.artifact), 'utf8')).toBe('payload-'.repeat(120));

        // Reading by number (forward & backward), by turn, and lastTurnFirst
        expect(readTranscript({after: 2, agentId, dir, limit: 2, sessionId: 's1'}).entries.map(e => e.seq)).toEqual([3, 4]);
        expect(readTranscript({agentId, before: 5, dir, limit: 2, sessionId: 's1'}).entries.map(e => e.seq)).toEqual([3, 4]);
        expect(readTranscript({agentId, dir, sessionId: 's1', turn: 2}).entries.every(e => e.turn === 2)).toBe(true);

        const lastFirst = readTranscript({agentId, dir, lastTurnFirst: true, sessionId: 's1'});

        expect(lastFirst.entries[0].turn).toBe(2);
        expect(lastFirst.entries.at(-1).turn).toBe(1);

        // Backdate s1 before opening s2 so oldest-closed ordering is deterministic regardless of mtime granularity.
        const oldTime = new Date(Date.now() - 60000);

        fs.utimesSync(path.join(dir, 's1.jsonl'), oldTime, oldTime);

        // Session 2 and active Session 3 push total bytes over seatMaxBytes (4000) -> s1 compresses to .jsonl.gz, active s3 stays uncompressed.
        const filler = 'session-body-'.repeat(150);

        transcript.openSession('s2');
        transcript.onTurnStart({content: 'Second session', sessionId: 's2'});
        transcript.onUpdate({sessionId: 's2', update: {content: {text: filler, type: 'text'}, sessionUpdate: 'agent_message_chunk'}});
        transcript.onTurnEnd({sessionId: 's2', stopReason: 'end_turn'});

        transcript.openSession('s3');
        transcript.onTurnStart({content: 'Third active session', sessionId: 's3'});
        transcript.onUpdate({sessionId: 's3', update: {content: {text: filler, type: 'text'}, sessionUpdate: 'agent_message_chunk'}});
        transcript.onTurnEnd({sessionId: 's3', stopReason: 'end_turn'});

        const retention = enforceSeatSizeLimit({activeSessionId: 's3', dir, maxBytes: 4000});

        expect(fs.existsSync(path.join(dir, 's1.jsonl.gz'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 's1.jsonl'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 's3.jsonl'))).toBe(true);
        expect(fs.statSync(path.join(dir, 's1.jsonl.gz')).mode & 0o777).toBe(0o600);
        expect(retention.totalBytes).toBeGreaterThan(0);

        // Compressed s1 remains completely readable (never cut in the middle) and listed!
        const s1Compressed = readTranscript({agentId, dir, sessionId: 's1'});

        expect(s1Compressed.entries).toEqual(s1Full.entries);

        // Wire caps: >200 entries clamped to 200, and large entries capped at <= 256 KB.
        const capSession = 'session-caps';

        transcript.openSession(capSession);

        for (let i = 1; i <= 260; i++) {
            transcript.onTurnStart({content: `line-${i}`, sessionId: capSession})
        }

        const entryCapped = readTranscript({agentId, dir, limit: 500, sessionId: capSession});

        expect(entryCapped.entries).toHaveLength(MAX_TRANSCRIPT_READ_ENTRIES);
        expect(entryCapped.hasMore).toBe(true);

        const byteSession   = 'session-bytes';
        const bigTranscript = trackTranscript({agentId, dir, resultMaxBytes: 32 * 1024, seatMaxBytes: 64 * 1024 * 1024});

        bigTranscript.openSession(byteSession);

        for (let i = 1; i <= 40; i++) {
            bigTranscript.onTurnStart({content: 'B'.repeat(12 * 1024), sessionId: byteSession})
        }

        const byteCapped = readTranscript({agentId, dir, limit: 200, sessionId: byteSession});

        expect(byteCapped.bytes).toBeLessThanOrEqual(MAX_TRANSCRIPT_READ_BYTES);
        expect(byteCapped.truncatedByBytes).toBe(true);
        expect(byteCapped.hasMore).toBe(true);

        // Fleet wire integration via dispatchFleetRequest + FleetControlBridge
        const prevRegistry = FleetControlBridge.registry;

        FleetControlBridge.registry = {getAgentsRoot: () => agentsRoot};

        try {
            const listedRes = await dispatchFleetRequest(
                createFleetWireRequest('listTranscripts', {agentId}),
                FleetControlBridge
            );

            expect(listedRes.ok).toBe(true);
            expect(listedRes.state).toBe(FLEET_WIRE_RESPONSE_STATES.ok);

            const s1Summary = listedRes.result.sessions.find(item => item.sessionId === 's1');

            expect(s1Summary).toMatchObject({
                compressed: true,
                sessionId : 's1',
                title     : 'First session title',
                turns     : 2
            });
            expect(typeof s1Summary.begin).toBe('string');
            expect(typeof s1Summary.end).toBe('string');
            expect(s1Summary.lastLine).toContain('Turn 2 answer');

            const readRes = await dispatchFleetRequest(
                createFleetWireRequest('readTranscript', {agentId, limit: 5, sessionId: 's1'}),
                FleetControlBridge
            );

            expect(readRes.ok).toBe(true);
            expect(readRes.result.entries).toHaveLength(5);

            // Unknown session returns empty with an explicit reason
            const unknownRes = await dispatchFleetRequest(
                createFleetWireRequest('readTranscript', {agentId, sessionId: 'does-not-exist'}),
                FleetControlBridge
            );

            expect(unknownRes.ok).toBe(true);
            expect(unknownRes.result.entries).toEqual([]);
            expect(unknownRes.result.reason).toContain('unknown session');

            // Path-escaping agentId is refused safely
            const escapeRes = await dispatchFleetRequest(
                createFleetWireRequest('readTranscript', {agentId: '../escape', sessionId: 's1'}),
                FleetControlBridge
            );

            expect(escapeRes.ok).toBe(true);
            expect(escapeRes.result.entries).toEqual([]);
            expect(escapeRes.result.reason).toContain('agentId')
        } finally {
            FleetControlBridge.registry = prevRegistry
        }
    });

    test('RA-1: resuming an archived session across A -> B -> A -> B preserves monotone turns, sequences, large sidecars, and skips duplicate replay', () => {
        const
            dir        = mkDir('ra1-archive-resume'),
            transcript = trackTranscript({agentId: 'neo-ra1', dir, resultMaxBytes: 1024, seatMaxBytes: 1});

        // Turn 1 in A with a spilled large tool result
        transcript.openSession('session-A');
        transcript.onTurnStart({content: 'A turn 1 prompt', sessionId: 'session-A'});
        transcript.onUpdate({
            sessionId: 'session-A',
            update   : {
                rawOutput    : 'A-large-result-'.repeat(200),
                sessionUpdate: 'tool_call',
                status       : 'completed',
                title        : 'dump',
                toolCallId   : 'call-a1'
            }
        });
        transcript.onTurnEnd({sessionId: 'session-A', stopReason: 'end_turn'});

        const
            aAfterTurn1  = readTranscript({agentId: 'neo-ra1', dir, sessionId: 'session-A'}),
            aToolEntry   = aAfterTurn1.entries.find(e => e.kind === 'tool_call'),
            aSidecarPath = path.join(dir, aToolEntry.rawOutput.artifact);

        expect(aAfterTurn1.entries.map(e => e.seq)).toEqual([1, 2, 3]);
        expect(aAfterTurn1.entries.map(e => e.turn)).toEqual([1, 1, 1]);
        expect(aToolEntry.rawOutput.truncated).toBe(true);
        expect(fs.existsSync(aSidecarPath)).toBe(true);

        // Switch to B -> forces A to compress to session-A.jsonl.gz
        transcript.openSession('session-B');
        transcript.onTurnStart({content: 'B turn 1 prompt', sessionId: 'session-B'});
        transcript.onTurnEnd({sessionId: 'session-B', stopReason: 'end_turn'});

        expect(fs.existsSync(path.join(dir, 'session-A.jsonl'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'session-A.jsonl.gz'))).toBe(true);
        expect(readTranscript({agentId: 'neo-ra1', dir, sessionId: 'session-A'}).entries.map(e => e.seq)).toEqual([1, 2, 3]);

        // Reopen A -> must restore earlier entries immediately, reject duplicate replay, and continue monotonically
        transcript.openSession('session-A');

        expect(fs.existsSync(path.join(dir, 'session-A.jsonl'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'session-A.jsonl.gz'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'session-B.jsonl.gz'))).toBe(true);
        expect(readTranscript({agentId: 'neo-ra1', dir, sessionId: 'session-A'}).entries.map(e => e.seq)).toEqual([1, 2, 3]);

        // Replay frames arriving on an already-recorded session must not duplicate history
        transcript.onUpdate({
            replay   : true,
            sessionId: 'session-A',
            update   : {content: {text: 'A turn 1 prompt', type: 'text'}, sessionUpdate: 'user_message_chunk'}
        });
        transcript.onUpdate({
            replay   : true,
            sessionId: 'session-A',
            update   : {content: {text: 'stale replay reply', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });

        // Turn 2 in A
        transcript.onTurnStart({content: 'A turn 2 prompt', sessionId: 'session-A'});
        transcript.onUpdate({
            sessionId: 'session-A',
            update   : {content: {text: 'A turn 2 reply', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        transcript.onTurnEnd({sessionId: 'session-A', stopReason: 'end_turn'});

        const aAfterTurn2 = readTranscript({agentId: 'neo-ra1', dir, sessionId: 'session-A'});

        expect(aAfterTurn2.entries.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(aAfterTurn2.entries.map(e => e.turn)).toEqual([1, 1, 1, 2, 2, 2]);
        expect(aAfterTurn2.entries.some(e => e.text === 'stale replay reply')).toBe(false);

        // Return to B -> A re-compresses with ALL 6 entries intact, B restores turn 1 and records turn 2
        transcript.openSession('session-B');

        expect(fs.existsSync(path.join(dir, 'session-A.jsonl'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'session-A.jsonl.gz'))).toBe(true);
        expect(fs.existsSync(aSidecarPath)).toBe(true);
        expect(fs.readFileSync(aSidecarPath, 'utf8')).toBe('A-large-result-'.repeat(200));

        const aArchivedFull = readTranscript({agentId: 'neo-ra1', dir, sessionId: 'session-A'});

        expect(aArchivedFull.entries.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(aArchivedFull.entries.map(e => e.turn)).toEqual([1, 1, 1, 2, 2, 2]);

        transcript.onTurnStart({content: 'B turn 2 prompt', sessionId: 'session-B'});
        transcript.onTurnEnd({sessionId: 'session-B', stopReason: 'end_turn'});

        const bAfterTurn2 = readTranscript({agentId: 'neo-ra1', dir, sessionId: 'session-B'});

        expect(bAfterTurn2.entries.map(e => e.seq)).toEqual([1, 2, 3, 4]);
        expect(bAfterTurn2.entries.map(e => e.turn)).toEqual([1, 1, 2, 2])
    });

    test('RA-2: binary search guarantees O(log N) progress on records longer than the 64 KiB read chunk across after, before, and turn', () => {
        const
            dir       = mkDir('ra2-long-line-search'),
            sessionId = 'session-long-plan',
            filePath  = path.join(dir, `${sessionId}.jsonl`),
            planItems = Array.from({length: 1100}, (_, i) => ({
                content : `Pending verification step ${i + 1} with detailed audit payload`,
                priority: 'medium',
                status  : 'pending'
            })),
            rawEntries = [
                {agentId: 'neo-ra2', kind: 'message', role: 'user', seq: 1, sessionId, text: 'Run full audit', ts: '2026-12-27T00:00:01.000Z', turn: 1},
                {agentId: 'neo-ra2', entries: planItems, kind: 'plan', seq: 2, sessionId, ts: '2026-12-27T00:00:02.000Z', turn: 1},
                {agentId: 'neo-ra2', kind: 'turn_end', seq: 3, sessionId, stopReason: 'end_turn', ts: '2026-12-27T00:00:03.000Z', turn: 1},
                {agentId: 'neo-ra2', kind: 'message', role: 'user', seq: 4, sessionId, text: 'Second turn', ts: '2026-12-27T00:00:04.000Z', turn: 2},
                {agentId: 'neo-ra2', kind: 'turn_end', seq: 5, sessionId, stopReason: 'end_turn', ts: '2026-12-27T00:00:05.000Z', turn: 2}
            ];

        fs.mkdirSync(dir, {mode: 0o700, recursive: true});
        fs.writeFileSync(filePath, rawEntries.map(e => JSON.stringify(e)).join('\n') + '\n', {mode: 0o600});

        const fileSize = fs.statSync(filePath).size;

        expect(fileSize).toBeGreaterThan(100 * 1024);

        const
            sequential = fs.readFileSync(filePath, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
            tailPage   = readTranscript({agentId: 'neo-ra2', dir, sessionId}),
            after1     = readTranscript({after: 1, agentId: 'neo-ra2', dir, sessionId}),
            before3    = readTranscript({agentId: 'neo-ra2', before: 3, dir, sessionId}),
            turn1      = readTranscript({agentId: 'neo-ra2', dir, sessionId, turn: 1}),
            turn2      = readTranscript({agentId: 'neo-ra2', dir, sessionId, turn: 2});

        expect(tailPage.entries.map(e => e.seq)).toEqual(sequential.map(e => e.seq));
        expect(after1.entries.map(e => e.seq)).toEqual(sequential.filter(e => e.seq > 1).map(e => e.seq));
        expect(before3.entries.map(e => e.seq)).toEqual(sequential.filter(e => e.seq < 3).map(e => e.seq));
        expect(turn1.entries.map(e => e.seq)).toEqual(sequential.filter(e => e.turn === 1).map(e => e.seq));
        expect(turn2.entries.map(e => e.seq)).toEqual(sequential.filter(e => e.turn === 2).map(e => e.seq));

        // Exact 3-entry 100 KB shape (no turn 2) with after: 1, before: 3, turn: 1
        const threeFile = path.join(dir, 'three-entry.jsonl');

        fs.writeFileSync(threeFile, rawEntries.slice(0, 3).map(e => JSON.stringify(e)).join('\n') + '\n', {mode: 0o600});

        expect(readTranscript({after: 1, agentId: 'neo-ra2', dir, sessionId: 'three-entry'}).entries.map(e => e.seq)).toEqual([2, 3]);
        expect(readTranscript({agentId: 'neo-ra2', before: 3, dir, sessionId: 'three-entry'}).entries.map(e => e.seq)).toEqual([1, 2]);
        expect(readTranscript({agentId: 'neo-ra2', dir, sessionId: 'three-entry', turn: 1}).entries.map(e => e.seq)).toEqual([1, 2, 3])
    });

    test('RA-3: complete encoded entries bound non-text blocks, large plans, and arbitrary payloads, and readers always make progress on oversized records', () => {
        const
            dir        = mkDir('ra3-entry-bounds'),
            transcript = trackTranscript({agentId: 'neo-ra3', dir, resultMaxBytes: 16 * 1024}),
            imageData  = 'I'.repeat(280000),
            planItems  = Array.from({length: 1100}, (_, i) => ({
                content : `Plan item ${i + 1} with long description text for size testing`,
                priority: 'high',
                status  : 'pending'
            }));

        transcript.openSession('session-bounded');

        // 1. User message carrying a 280,000-char synthetic image block
        transcript.onTurnStart({
            content: [
                {text: 'Inspect this screenshot', type: 'text'},
                {data: imageData, mimeType: 'image/png', type: 'image'}
            ],
            sessionId: 'session-bounded'
        });

        // 2. Plan with 1,100 entries (~100 KB)
        transcript.onUpdate({
            sessionId: 'session-bounded',
            update   : {entries: planItems, sessionUpdate: 'plan'}
        });

        // 3. Unknown future update kind carrying a 120 KB arbitrary field
        transcript.onUpdate({
            sessionId: 'session-bounded',
            update   : {customPayload: 'Z'.repeat(120000), sessionUpdate: 'future_custom_event'}
        });

        transcript.onTurnEnd({sessionId: 'session-bounded', stopReason: 'end_turn'});

        const
            jsonlPath = path.join(dir, 'session-bounded.jsonl'),
            rawLines  = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n');

        // Every written JSONL line stays tightly bounded well under 24 KiB (and far below 256 KiB page cap)
        for (const line of rawLines) {
            expect(Buffer.byteLength(line, 'utf8')).toBeLessThan(24 * 1024)
        }

        const page = readTranscript({agentId: 'neo-ra3', dir, sessionId: 'session-bounded'});

        expect(page.entries).toHaveLength(4);
        expect(page.firstSeq).toBe(1);
        expect(page.lastSeq).toBe(4);

        const
            userEntry   = page.entries.find(e => e.kind === 'message'),
            planEntry   = page.entries.find(e => e.kind === 'plan'),
            customEntry = page.entries.find(e => e.kind === 'future_custom_event');

        expect(userEntry.blocks[0]).toMatchObject({mimeType: 'image/png', truncated: true, type: 'image'});
        expect(userEntry.blocks[0].bytes).toBeGreaterThan(280000);
        const restoredBlock = JSON.parse(fs.readFileSync(path.join(dir, userEntry.blocks[0].artifact), 'utf8'));
        expect(restoredBlock.data).toBe(imageData);

        expect(planEntry.count).toBe(1100);
        expect(planEntry.entries.truncated).toBe(true);
        expect(planEntry.entries.bytes).toBeGreaterThan(80000);
        expect(JSON.parse(fs.readFileSync(path.join(dir, planEntry.entries.artifact), 'utf8'))).toHaveLength(1100);

        expect(customEntry.customPayload.truncated).toBe(true);
        expect(fs.readFileSync(path.join(dir, customEntry.customPayload.artifact), 'utf8')).toBe('Z'.repeat(120000));

        // Read-side guarantee: even an externally written single 280 KB line > 256 KB read cap returns entry + cursors
        const
            oversizedPlain = path.join(dir, 'legacy-huge.jsonl'),
            oversizedEntry = {
                agentId  : 'neo-ra3',
                kind     : 'message',
                role     : 'user',
                seq      : 1,
                sessionId: 'legacy-huge',
                text     : 'L'.repeat(280000),
                ts       : '2026-12-27T00:00:01.000Z',
                turn     : 1
            },
            secondEntry = {
                agentId   : 'neo-ra3',
                kind      : 'turn_end',
                seq       : 2,
                sessionId : 'legacy-huge',
                stopReason: 'end_turn',
                ts        : '2026-12-27T00:00:02.000Z',
                turn      : 1
            };

        fs.writeFileSync(oversizedPlain, `${JSON.stringify(oversizedEntry)}\n`, {mode: 0o600});

        const singleHugeTail = readTranscript({agentId: 'neo-ra3', dir, sessionId: 'legacy-huge'});

        expect(singleHugeTail.entries).toHaveLength(1);
        expect(singleHugeTail.firstSeq).toBe(1);
        expect(singleHugeTail.lastSeq).toBe(1);

        // With a second entry after it, paging backward with before: 2 and forward with after: 0 both make progress
        fs.appendFileSync(oversizedPlain, `${JSON.stringify(secondEntry)}\n`);

        const
            hugeBefore = readTranscript({agentId: 'neo-ra3', before: 2, dir, sessionId: 'legacy-huge'}),
            hugeAfter  = readTranscript({after: 0, agentId: 'neo-ra3', dir, sessionId: 'legacy-huge'});

        expect(hugeBefore.entries.map(e => e.seq)).toEqual([1]);
        expect(hugeBefore.firstSeq).toBe(1);
        expect(hugeBefore.lastSeq).toBe(1);
        expect(hugeAfter.entries.map(e => e.seq)).toEqual([1]);
        expect(hugeAfter.hasMore).toBe(true);
        expect(hugeAfter.lastSeq).toBe(1);

        // Same progress guarantee on compressed `.jsonl.gz`
        const gzPath = path.join(dir, 'legacy-huge-gz.jsonl.gz');

        fs.writeFileSync(gzPath, zlib.gzipSync(`${JSON.stringify({...oversizedEntry, sessionId: 'legacy-huge-gz'})}\n`), {mode: 0o600});

        const gzHugeTail = readTranscript({agentId: 'neo-ra3', dir, sessionId: 'legacy-huge-gz'});

        expect(gzHugeTail.entries).toHaveLength(1);
        expect(gzHugeTail.firstSeq).toBe(1);
        expect(gzHugeTail.lastSeq).toBe(1)
    });

    test('RA-4: replay restores turn boundaries into empty files and writer restart marks unfinished live turns interrupted (real recorder)', async () => {
        const
            replayDir = mkDir('ra4-replay'),
            recorder  = trackTranscript({agentId: 'neo-ra4', dir: replayDir});

        recorder.openSession('replay-turns');

        recorder.onUpdate({
            replay   : true,
            sessionId: 'replay-turns',
            update   : {content: {text: 'First question', type: 'text'}, sessionUpdate: 'user_message_chunk'}
        });
        recorder.onUpdate({
            replay   : true,
            sessionId: 'replay-turns',
            update   : {content: {text: 'First answer', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        recorder.onUpdate({
            replay   : true,
            sessionId: 'replay-turns',
            update   : {content: {text: 'Second question', type: 'text'}, sessionUpdate: 'user_message_chunk'}
        });
        recorder.onUpdate({
            replay   : true,
            sessionId: 'replay-turns',
            update   : {content: {text: 'Second answer', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });

        // Subsequent live turn must become turn 3 (flushing second replayed answer at turn 2 first)
        recorder.onTurnStart({content: 'Third live question', sessionId: 'replay-turns'});
        recorder.onUpdate({
            sessionId: 'replay-turns',
            update   : {content: {text: 'Third live answer', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        recorder.onTurnEnd({sessionId: 'replay-turns', stopReason: 'end_turn'});

        const replayed = readTranscript({agentId: 'neo-ra4', dir: replayDir, sessionId: 'replay-turns'});

        expect(replayed.entries.map(e => [e.kind, e.role ?? null, e.turn])).toEqual([
            ['message',  'user',  1],
            ['message',  'agent', 1],
            ['message',  'user',  2],
            ['message',  'agent', 2],
            ['message',  'user',  3],
            ['message',  'agent', 3],
            ['turn_end', null,    3]
        ]);

        // Part B: Real production Transcript recorder inside a child process killed mid-turn vs clean-end control
        const
            crashDir    = mkDir('ra4-real-recorder-crash'),
            childSource = `
import {setup} from './test/playwright/setup.mjs';
setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'TranscriptCrashChild'}});
import Neo        from 'neo.mjs/src/Neo.mjs';
import * as core  from 'neo.mjs/src/core/_export.mjs';
import Transcript from './ai/services/fleet/acp/Transcript.mjs';

const dir = process.argv[1];
const t = Neo.create(Transcript, {agentId: 'neo-ra4-child', dir});

// Control session: clean turn end
t.openSession('clean-control');
t.onTurnStart({content: 'Clean prompt', sessionId: 'clean-control'});
t.onUpdate({sessionId: 'clean-control', update: {content: {text: 'Clean answer', type: 'text'}, sessionUpdate: 'agent_message_chunk'}});
t.onTurnEnd({sessionId: 'clean-control', stopReason: 'end_turn'});

// Crashed session: prompt written + buffered answer chunk, killed with SIGKILL without onTurnEnd or destroy
t.openSession('crashed-turn');
t.onTurnStart({content: 'Interrupted prompt', sessionId: 'crashed-turn'});
t.onUpdate({sessionId: 'crashed-turn', update: {content: {text: 'Buffered partial answer', type: 'text'}, sessionUpdate: 'agent_message_chunk'}});
process.kill(process.pid, 'SIGKILL');
`;

        const exitResult = await new Promise(resolve => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', childSource, crashDir], {
                cwd  : REPO_ROOT,
                stdio: ['ignore', 'pipe', 'pipe']
            });
            let stderr = '';

            child.stderr.on('data', chunk => {stderr += chunk.toString('utf8')});
            child.once('exit', (code, signal) => resolve({code, signal, stderr}))
        });

        expect(exitResult.signal).toBe('SIGKILL');

        // Reopen both sessions with the production Transcript recorder in a fresh process
        const reopened = trackTranscript({agentId: 'neo-ra4-child', dir: crashDir});

        // 1. Crashed session receives an explicit interrupted turn_end on turn 1 before turn 2 begins
        reopened.openSession('crashed-turn');

        const crashedAfterReopen = readTranscript({agentId: 'neo-ra4-child', dir: crashDir, sessionId: 'crashed-turn'});

        expect(crashedAfterReopen.entries.map(e => ({interrupted: Boolean(e.interrupted), kind: e.kind, seq: e.seq, stopReason: e.stopReason ?? null, turn: e.turn}))).toEqual([
            {interrupted: false, kind: 'message',  seq: 1, stopReason: null,          turn: 1},
            {interrupted: true,  kind: 'turn_end', seq: 2, stopReason: 'interrupted', turn: 1}
        ]);

        reopened.onTurnStart({content: 'Follow-up after crash', sessionId: 'crashed-turn'});
        reopened.onUpdate({sessionId: 'crashed-turn', update: {content: {text: 'Recovered reply', type: 'text'}, sessionUpdate: 'agent_message_chunk'}});
        reopened.onTurnEnd({sessionId: 'crashed-turn', stopReason: 'end_turn'});

        const crashedAfterTurn2 = readTranscript({agentId: 'neo-ra4-child', dir: crashDir, sessionId: 'crashed-turn'});

        expect(crashedAfterTurn2.entries.map(e => [e.seq, e.turn, e.kind, e.stopReason ?? null])).toEqual([
            [1, 1, 'message',  null],
            [2, 1, 'turn_end', 'interrupted'],
            [3, 2, 'message',  null],
            [4, 2, 'message',  null],
            [5, 2, 'turn_end', 'end_turn']
        ]);

        // 2. Clean-end control gets NO spurious interruption marker and starts live turn 2 cleanly
        reopened.openSession('clean-control');

        const cleanAfterReopen = readTranscript({agentId: 'neo-ra4-child', dir: crashDir, sessionId: 'clean-control'});

        expect(cleanAfterReopen.entries).toHaveLength(3);
        expect(cleanAfterReopen.entries.some(e => e.interrupted)).toBe(false);

        reopened.onTurnStart({content: 'Clean turn 2', sessionId: 'clean-control'});
        reopened.onTurnEnd({sessionId: 'clean-control', stopReason: 'end_turn'});

        const cleanAfterTurn2 = readTranscript({agentId: 'neo-ra4-child', dir: crashDir, sessionId: 'clean-control'});

        expect(cleanAfterTurn2.entries.map(e => [e.seq, e.turn, e.kind, e.stopReason ?? null])).toEqual([
            [1, 1, 'message',  null],
            [2, 1, 'message',  null],
            [3, 1, 'turn_end', 'end_turn'],
            [4, 2, 'message',  null],
            [5, 2, 'turn_end', 'end_turn']
        ])
    });

    test('message and thought text up to 128 KB stay whole across entry events, readTranscript, and disk while 20 KB tool results still spill at 16 KB', () => {
        const
            dir           = mkDir('long-message-vs-tool'),
            sessionId     = 'session-long-text',
            transcript    = trackTranscript({agentId: 'neo-long', dir}),
            emitted       = [],
            answerBlock   = 'Section summary — verified transcript integrity.\n',
            longAnswer    = (answerBlock.repeat(Math.ceil(20018 / answerBlock.length))).slice(0, 20018),
            longPrompt    = ('User prompt payload — please inspect every section.\n'.repeat(400)).slice(0, 20018),
            longThought   = ('Reasoning step with details.\n'.repeat(700)).slice(0, 20018),
            longToolOut   = 'tool-output-row-'.repeat(1300);

        expect(longAnswer.length).toBe(20018);
        expect(longPrompt.length).toBe(20018);
        expect(longThought.length).toBe(20018);
        expect(Buffer.byteLength(longToolOut, 'utf8')).toBeGreaterThan(20018);

        transcript.on('entry', ({entry}) => emitted.push(entry));
        transcript.openSession(sessionId);

        // Turn 1: 20,018-char prompt + 20,018-char streamed thought + 20 KB tool output + 20,018-char streamed agent answer
        transcript.onTurnStart({content: longPrompt, sessionId});

        for (let offset = 0; offset < longThought.length; offset += 512) {
            transcript.onUpdate({
                sessionId,
                update: {
                    content      : {text: longThought.slice(offset, offset + 512), type: 'text'},
                    sessionUpdate: 'agent_thought_chunk'
                }
            })
        }

        transcript.onUpdate({
            sessionId,
            update: {
                content      : longToolOut,
                rawOutput    : longToolOut,
                sessionUpdate: 'tool_call',
                status       : 'completed',
                title        : 'Large command output',
                toolCallId   : 'call-large-output'
            }
        });

        for (let offset = 0; offset < longAnswer.length; offset += 389) {
            transcript.onUpdate({
                sessionId,
                update: {
                    content      : {text: longAnswer.slice(offset, offset + 389), type: 'text'},
                    sessionUpdate: 'agent_message_chunk'
                }
            })
        }

        transcript.onTurnEnd({sessionId, stopReason: 'end_turn'});

        const
            fromDisk = fs.readFileSync(path.join(dir, `${sessionId}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
            fromRead = readTranscript({agentId: 'neo-long', dir, sessionId});

        for (const [label, list] of [['entry event', emitted], ['readTranscript', fromRead.entries], ['jsonl file', fromDisk]]) {
            const
                userEntry    = list.find(e => e.kind === 'message' && e.role === 'user'),
                thoughtEntry = list.find(e => e.kind === 'thought'),
                agentEntry   = list.find(e => e.kind === 'message' && e.role === 'agent'),
                toolEntry    = list.find(e => e.kind === 'tool_call');

            expect(typeof userEntry.text, `${label} user prompt must stay a plain string`).toBe('string');
            expect(userEntry.text, `${label} user prompt`).toBe(longPrompt);

            expect(typeof thoughtEntry.text, `${label} thought must stay a plain string`).toBe('string');
            expect(thoughtEntry.text, `${label} thought`).toBe(longThought);

            expect(typeof agentEntry.text, `${label} agent answer must stay a plain string`).toBe('string');
            expect(agentEntry.text, `${label} agent answer`).toBe(longAnswer);

            // Tool results stay cut at the 16 KB result bound with a compact 1 KB preview and sidecar artifact.
            expect(toolEntry.rawOutput, `${label} tool rawOutput`).toMatchObject({
                bytes    : Buffer.byteLength(longToolOut, 'utf8'),
                truncated: true
            });
            expect(Buffer.byteLength(toolEntry.rawOutput.preview, 'utf8')).toBeLessThanOrEqual(1024);
            expect(toolEntry.content, `${label} tool content`).toMatchObject({
                bytes    : Buffer.byteLength(longToolOut, 'utf8'),
                truncated: true
            });
            expect(Buffer.byteLength(toolEntry.content.preview, 'utf8')).toBeLessThanOrEqual(1024)
        }

        const sidecars = fs.readdirSync(dir).filter(name => !name.endsWith('.jsonl'));

        expect(sidecars.some(name => name.includes('.text.'))).toBe(false);
        expect(sidecars.some(name => name.includes('.rawOutput.'))).toBe(true);
        expect(sidecars.some(name => name.includes('.content.'))).toBe(true)
    });

    test('a 300 KB answer keeps its UTF-8-safe prefix up to the 128 KB bound, records full size, and loads on a page together with its neighbours', () => {
        const
            dir        = mkDir('over-128kb-answer'),
            sessionId  = 'session-300kb',
            transcript = trackTranscript({agentId: 'neo-300kb', dir}),
            boundBytes = 128 * 1024;

        transcript.openSession(sessionId);

        // Preceding neighbour turn
        transcript.onTurnStart({content: 'Earlier question before the long answer', sessionId});
        transcript.onUpdate({
            sessionId,
            update: {content: {text: 'Earlier short reply', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        transcript.onTurnEnd({sessionId, stopReason: 'end_turn'});

        // Place a 4-byte emoji surrogate pair and 3-byte CJK character right across the 128 KB byte boundary.
        const
            prefixAscii    = 'A'.repeat(boundBytes - 2),
            boundaryBridge = '😀日本語',
            tailPadding    = 'Z'.repeat(300 * 1024 - boundBytes),
            hugeAnswer     = `${prefixAscii}${boundaryBridge}${tailPadding}`,
            fullBytes      = Buffer.byteLength(hugeAnswer, 'utf8');

        expect(fullBytes).toBeGreaterThan(300 * 1024);

        transcript.onTurnStart({content: 'Write a 300 KB report', sessionId});
        transcript.onUpdate({
            sessionId,
            update: {content: {text: hugeAnswer, type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        transcript.onTurnEnd({sessionId, stopReason: 'end_turn'});

        // Following neighbour turn
        transcript.onTurnStart({content: 'Follow-up question after the long answer', sessionId});
        transcript.onUpdate({
            sessionId,
            update: {content: {text: 'Follow-up short reply', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        transcript.onTurnEnd({sessionId, stopReason: 'end_turn'});

        // Every read mode returns the truncated 300 KB entry together with both preceding and following neighbours.
        const
            tailPage    = readTranscript({agentId: 'neo-300kb', dir, sessionId}),
            forwardPage = readTranscript({after: 0, agentId: 'neo-300kb', dir, sessionId}),
            beforeLast  = readTranscript({agentId: 'neo-300kb', before: 9, dir, sessionId}),
            turn2Page   = readTranscript({agentId: 'neo-300kb', dir, sessionId, turn: 2});

        expect(tailPage.entries.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(forwardPage.entries.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(beforeLast.entries.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(turn2Page.entries.map(e => e.seq)).toEqual([4, 5, 6]);
        expect(tailPage.bytes).toBeLessThanOrEqual(MAX_TRANSCRIPT_READ_BYTES);

        const hugeEntry = tailPage.entries.find(e => e.seq === 5);

        expect(hugeEntry.text).toMatchObject({
            bytes    : fullBytes,
            truncated: true
        });
        expect(typeof hugeEntry.text.preview).toBe('string');

        const keptBytes = Buffer.byteLength(hugeEntry.text.preview, 'utf8');

        expect(keptBytes).toBeGreaterThan(boundBytes - 4);
        expect(keptBytes).toBeLessThanOrEqual(boundBytes);
        expect(hugeAnswer.startsWith(hugeEntry.text.preview)).toBe(true);

        // No character or UTF-16 surrogate pair cut in half: UTF-8 round-trip is exact and no trailing high surrogate exists.
        expect(Buffer.from(hugeEntry.text.preview, 'utf8').toString('utf8')).toBe(hugeEntry.text.preview);
        expect(hugeEntry.text.preview).not.toContain('\uFFFD');

        const lastCodeUnit = hugeEntry.text.preview.charCodeAt(hugeEntry.text.preview.length - 1);

        expect(lastCodeUnit < 0xD800 || lastCodeUnit > 0xDBFF).toBe(true);
        expect(hugeEntry.text.preview).toBe(prefixAscii);

        // Sidecar preserves the full 300 KB text cleanly.
        expect(fs.readFileSync(path.join(dir, hugeEntry.text.artifact), 'utf8')).toBe(hugeAnswer);

        // Pathological JSON escaping (300 KB of newlines, 2x expansion when serialized) still fits beside neighbours.
        const escapeSession = 'session-300kb-escaped';

        transcript.openSession(escapeSession);
        transcript.onTurnStart({content: 'Before escaped wall', sessionId: escapeSession});
        transcript.onUpdate({
            sessionId: escapeSession,
            update   : {content: {text: '\n'.repeat(300 * 1024), type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        transcript.onTurnEnd({sessionId: escapeSession, stopReason: 'end_turn'});
        transcript.onTurnStart({content: 'After escaped wall', sessionId: escapeSession});
        transcript.onTurnEnd({sessionId: escapeSession, stopReason: 'end_turn'});

        const escapedPage = readTranscript({agentId: 'neo-300kb', dir, sessionId: escapeSession});

        expect(escapedPage.entries.map(e => e.seq)).toEqual([1, 2, 3, 4, 5]);
        expect(escapedPage.bytes).toBeLessThanOrEqual(MAX_TRANSCRIPT_READ_BYTES);
        expect(escapedPage.entries[1].text).toMatchObject({
            bytes    : 300 * 1024,
            truncated: true
        });
        expect(escapedPage.entries[1].text.preview.length).toBeGreaterThan(64 * 1024)
    });

    test('secrets embedded inside long whole answers and 300 KB spilled answers never reach events, readTranscript, or disk', () => {
        const
            dir        = mkDir('long-answer-secrets'),
            sessionId  = 'session-long-secrets',
            transcript = trackTranscript({agentId: 'neo-long-secret', dir}),
            emitted    = [],
            secrets    = [
                `ghp_${'M'.repeat(36)}`,
                `sk-proj-${'N'.repeat(44)}`,
                `sk-ant-api03-${'P'.repeat(84)}`,
                `AKIA${'9'.repeat(16)}`
            ],
            // 20,018+ char answer with secrets split across streaming chunks past the 16 KB mark
            wholeWithSecrets = `${'safe-line '.repeat(1800)}tokenA=${secrets[0]} tokenB=${secrets[1]} ${'tail '.repeat(600)}`,
            // 300 KB answer with secrets both inside the kept 128 KB prefix AND inside the spilled tail beyond 128 KB
            hugeWithSecrets  = `${'prefix '.repeat(2000)}prefixSecret=${secrets[2]}\n${'mid '.repeat(40000)}tailSecret=${secrets[3]}\n${'end '.repeat(40000)}`;

        expect(wholeWithSecrets.length).toBeGreaterThan(20018);
        expect(Buffer.byteLength(hugeWithSecrets, 'utf8')).toBeGreaterThan(300 * 1024);

        transcript.on('entry', ({entry}) => emitted.push(entry));
        transcript.openSession(sessionId);

        // Stream the 20 KB answer in small pieces so secrets cross chunk boundaries.
        transcript.onTurnStart({content: `prompt carrying ${secrets[0]} ${'q'.repeat(20000)}`, sessionId});

        for (let offset = 0; offset < wholeWithSecrets.length; offset += 257) {
            transcript.onUpdate({
                sessionId,
                update: {
                    content      : {text: wholeWithSecrets.slice(offset, offset + 257), type: 'text'},
                    sessionUpdate: 'agent_message_chunk'
                }
            })
        }

        transcript.onTurnEnd({sessionId, stopReason: 'end_turn'});

        // Second turn: 300 KB answer with secrets in both kept prefix and spilled tail
        transcript.onTurnStart({content: 'send huge secret report', sessionId});
        transcript.onUpdate({
            sessionId,
            update: {content: {text: hugeWithSecrets, type: 'text'}, sessionUpdate: 'agent_message_chunk'}
        });
        transcript.onTurnEnd({sessionId, stopReason: 'end_turn'});
        transcript.destroy();

        const
            readBack    = readTranscript({agentId: 'neo-long-secret', dir, sessionId}),
            wholeAgent  = readBack.entries.find(e => e.kind === 'message' && e.role === 'agent' && e.turn === 1),
            hugeAgent   = readBack.entries.find(e => e.kind === 'message' && e.role === 'agent' && e.turn === 2),
            filesOnDisk = fs.readdirSync(dir);

        expect(typeof wholeAgent.text).toBe('string');
        expect(wholeAgent.text.length).toBeGreaterThan(20018);
        expect(hugeAgent.text.truncated).toBe(true);
        expect(filesOnDisk.some(name => name.includes('.text.'))).toBe(true);

        const serializedEmitted = JSON.stringify(emitted);
        const serializedRead    = JSON.stringify(readBack.entries);

        for (const secret of secrets) {
            expect(serializedEmitted).not.toContain(secret);
            expect(serializedRead).not.toContain(secret)
        }

        expect(findSecrets(serializedEmitted)).toEqual([]);
        expect(findSecrets(serializedRead)).toEqual([]);

        for (const name of filesOnDisk) {
            const raw = fs.readFileSync(path.join(dir, name), 'utf8');

            for (const secret of secrets) {
                expect(raw, `${name} leaked secret`).not.toContain(secret)
            }

            expect(findSecrets(raw), `${name} triggered repository secret scanner`).toEqual([])
        }
    });

    test('stopping, crashing, cancelling, closing, or restarting a seat mid-turn emits exactly one turn_end across v1 and v2', async () => {
        const until = predicate => expect.poll(predicate, {timeout: 5000}).toBe(true);

        // 1. Stop mid-turn across both protocol v1 and v2: one interrupted turn_end, no error,
        //    no duplicate on destroy/closeSession, and retention runs on seat exit.
        for (const [label, extraArgs, allowProtocolV2] of [['v1', [], false], ['v2', ['--protocol', '2'], true]]) {
            const
                dir            = mkDir(`single-end-stop-${label}`),
                workDir        = mkDir(`single-end-stop-work-${label}`),
                gateFile       = path.join(workDir, 'hold.flag'),
                presenceEvents = [],
                seat           = trackSeat({
                    agentId       : `seat-stop-${label}`,
                    allowProtocolV2,
                    args          : [AGENT, ...extraArgs],
                    cwd           : workDir,
                    recordPresence: payload => { presenceEvents.push(payload) },
                    transcriptDir : dir
                });

            fs.mkdirSync(workDir, {recursive: true});

            // Seed an older closed session so enforcing retention on stop can compress it.
            const seed = trackTranscript({agentId: `seat-stop-${label}`, dir, seatMaxBytes: 1000});

            seed.openSession('older-session');
            seed.onTurnStart({content: 'x'.repeat(1200), sessionId: 'older-session'});
            seed.onTurnEnd({sessionId: 'older-session', stopReason: 'end_turn'});
            seed.destroy();

            seat.transcript.seatMaxBytes = 1000;
            expect(await seat.start()).toBe('idle');
            const sessionId = seat.sessionId;
            let   seenChunk = false;

            seat.transcript.on('chunk', ({role, text}) => {
                if (role === 'agent' && text.includes('working')) seenChunk = true
            });

            const pending = seat.prompt(`hold ${gateFile}`).catch(error => error);

            await until(() => seenChunk);
            await seat.stop();

            const promptError = await pending;

            expect(promptError).toBeInstanceOf(Error);
            expect(promptError.message).toContain('the seat was stopped');

            // Destroying immediately after stop must not write a second turn_end via closeSession(true).
            seat.destroy();

            const
                recorded = readTranscript({agentId: `seat-stop-${label}`, dir, sessionId}),
                turnEnds = recorded.entries.filter(entry => entry.kind === 'turn_end');

            expect(turnEnds, `${label} stop should leave one turn_end`).toHaveLength(1);
            expect(turnEnds[0]).toMatchObject({
                interrupted: true,
                kind       : 'turn_end',
                stopReason : 'interrupted',
                turn       : 1
            });
            expect(turnEnds[0].error).toBeUndefined();
            expect(fs.existsSync(path.join(dir, 'older-session.jsonl.gz'))).toBe(true);
            expect(presenceEvents.filter(event => event.action === 'terminal').at(-1))
                .toMatchObject({action: 'terminal', terminalState: 'aborted'})
        }

        // 2. Crash mid-turn (die and SIGKILL) across v1 and v2: one error turn_end with redacted crash reason,
        //    and restarting the same Seat instance continues cleanly with one turn_end on Turn 2.
        for (const [label, extraArgs, allowProtocolV2, mode] of [
            ['v1-die',     [],                  false, 'die'],
            ['v1-sigkill', [],                  false, 'sigkill'],
            ['v2-die',     ['--protocol', '2'], true,  'die'],
            ['v2-sigkill', ['--protocol', '2'], true,  'sigkill']
        ]) {
            const
                dir      = mkDir(`single-end-crash-${label}`),
                workDir  = mkDir(`single-end-crash-work-${label}`),
                gateFile = path.join(workDir, 'hold-crash.flag'),
                seat     = trackSeat({
                    agentId      : `seat-crash-${label}`,
                    allowProtocolV2,
                    args         : [AGENT, ...extraArgs],
                    cwd          : workDir,
                    transcriptDir: dir
                });

            fs.mkdirSync(workDir, {recursive: true});
            expect(await seat.start()).toBe('idle');
            const sessionId = seat.sessionId;

            if (mode === 'die') {
                await seat.prompt('die').catch(() => {})
            } else {
                let seenChunk = false;

                seat.transcript.on('chunk', ({role, text}) => {
                    if (role === 'agent' && text.includes('working')) seenChunk = true
                });

                const pending = seat.prompt(`hold ${gateFile}`).catch(() => {});

                await until(() => seenChunk);
                process.kill(seat.child.pid, 'SIGKILL');
                await pending
            }

            expect(seat.state).toBe('failed');

            const
                recorded  = readTranscript({agentId: `seat-crash-${label}`, dir, sessionId}),
                turn1Ends = recorded.entries.filter(entry => entry.kind === 'turn_end' && entry.turn === 1);

            expect(turn1Ends, `${label} crash should leave one turn_end`).toHaveLength(1);
            expect(turn1Ends[0]).toMatchObject({
                interrupted: true,
                kind       : 'turn_end',
                stopReason : 'error',
                turn       : 1
            });
            expect(turn1Ends[0].error).toContain(mode === 'die' ? 'code 3' : 'SIGKILL');

            // Restarting the same Seat instance and completing Turn 2 records one clean turn_end on Turn 2.
            expect(await seat.start()).toBe('idle');
            await seat.prompt('say after-crash');
            await seat.stop();

            const afterRestart = readTranscript({agentId: `seat-crash-${label}`, dir, sessionId});

            expect(afterRestart.entries.filter(entry => entry.kind === 'turn_end').map(entry => ({
                interrupted: Boolean(entry.interrupted),
                stopReason : entry.stopReason,
                turn       : entry.turn
            }))).toEqual([
                {interrupted: true,  stopReason: 'error',    turn: 1},
                {interrupted: false, stopReason: 'end_turn', turn: 2}
            ])
        }

        // 3. Crash reason redaction: seat tokens and credential patterns never leak into turn_end.error.
        const
            redactDir  = mkDir('single-end-crash-redact'),
            redactWork = mkDir('single-end-crash-redact-work'),
            seatToken  = 'tok_crash_secret_987654321',
            ghToken    = `ghp_${'R'.repeat(36)}`,
            redactSeat = trackSeat({
                agentId      : 'seat-crash-redact',
                cwd          : redactWork,
                serverToken  : seatToken,
                transcriptDir: redactDir
            });

        fs.mkdirSync(redactWork, {recursive: true});
        expect(await redactSeat.start()).toBe('idle');
        const redactSessionId = redactSeat.sessionId;
        const redactPending   = redactSeat.prompt('wait').catch(() => {});

        await until(() => redactSeat.state === 'busy');
        redactSeat.connection.close(new Error(`pipe broke with ${seatToken} and ${ghToken}`));
        await redactPending;

        const
            redactRead = readTranscript({agentId: 'seat-crash-redact', dir: redactDir, sessionId: redactSessionId}),
            redactEnds = redactRead.entries.filter(entry => entry.kind === 'turn_end');

        expect(redactEnds).toHaveLength(1);
        expect(redactEnds[0]).toMatchObject({interrupted: true, kind: 'turn_end', stopReason: 'error', turn: 1});
        expect(redactEnds[0].error).not.toContain(seatToken);
        expect(redactEnds[0].error).not.toContain(ghToken);

        // 4. Cancel mid-turn across v1 and v2: one cancelled turn_end with cancelledBy, interrupted, no error.
        for (const [label, extraArgs, allowProtocolV2] of [['v1', [], false], ['v2', ['--protocol', '2'], true]]) {
            const
                dir     = mkDir(`single-end-cancel-${label}`),
                workDir = mkDir(`single-end-cancel-work-${label}`),
                seat    = trackSeat({
                    agentId      : `seat-cancel-${label}`,
                    allowProtocolV2,
                    args         : [AGENT, ...extraArgs],
                    cwd          : workDir,
                    transcriptDir: dir
                });

            fs.mkdirSync(workDir, {recursive: true});
            expect(await seat.start()).toBe('idle');
            const sessionId = seat.sessionId;
            let   seenWait  = false;

            seat.transcript.on('chunk', ({role, text}) => {
                if (role === 'agent' && text.includes('waiting')) seenWait = true
            });

            const pending = seat.prompt('wait');

            await until(() => seenWait);
            expect(seat.cancel({actor: 'owner:test-cancel'})).toBe(true);
            await pending;
            await seat.stop();

            const
                recorded = readTranscript({agentId: `seat-cancel-${label}`, dir, sessionId}),
                turnEnds = recorded.entries.filter(entry => entry.kind === 'turn_end');

            expect(turnEnds, `${label} cancel should leave one turn_end`).toHaveLength(1);
            expect(turnEnds[0]).toMatchObject({
                cancelledBy: 'owner:test-cancel',
                interrupted: true,
                kind       : 'turn_end',
                stopReason : 'cancelled',
                turn       : 1
            });
            expect(turnEnds[0].error).toBeUndefined()
        }

        // 5. Server killed mid-turn (no stateChange/turnEnd before exit): reopening writes one interrupted
        //    turn_end, and reopening repeatedly never duplicates it; direct closeSession(true) + trailing
        //    onTurnEnd also writes only one turn_end.
        const
            reopenDir   = mkDir('single-end-reopen'),
            crashedPath = path.join(reopenDir, 'mid-turn-kill.jsonl');

        fs.mkdirSync(reopenDir, {mode: 0o700, recursive: true});
        fs.writeFileSync(crashedPath, `${JSON.stringify({
            agentId  : 'seat-reopen',
            kind     : 'message',
            role     : 'user',
            seq      : 1,
            sessionId: 'mid-turn-kill',
            text     : 'killed before turn end',
            ts       : '2026-12-27T00:00:00.000Z',
            turn     : 1
        })}\n`, {mode: 0o600});

        const firstOpen = trackTranscript({agentId: 'seat-reopen', dir: reopenDir});

        firstOpen.openSession('mid-turn-kill');
        firstOpen.openSession('mid-turn-kill');
        firstOpen.destroy();

        const secondOpen = trackTranscript({agentId: 'seat-reopen', dir: reopenDir});

        secondOpen.openSession('mid-turn-kill');
        secondOpen.destroy();

        const
            reopenRead = readTranscript({agentId: 'seat-reopen', dir: reopenDir, sessionId: 'mid-turn-kill'}),
            reopenEnds = reopenRead.entries.filter(entry => entry.kind === 'turn_end');

        expect(reopenEnds).toHaveLength(1);
        expect(reopenEnds[0]).toMatchObject({interrupted: true, kind: 'turn_end', stopReason: 'interrupted', turn: 1});
        expect(reopenEnds[0].error).toBeUndefined();

        const closeRace = trackTranscript({agentId: 'seat-close-race', dir: reopenDir});

        closeRace.openSession('close-then-turnend');
        closeRace.onTurnStart({content: 'active turn', sessionId: 'close-then-turnend'});
        closeRace.closeSession(true);
        closeRace.onTurnEnd({error: 'late error', sessionId: 'close-then-turnend', stopReason: 'error'});
        closeRace.destroy();

        const closeRaceEnds = readTranscript({agentId: 'seat-close-race', dir: reopenDir, sessionId: 'close-then-turnend'})
            .entries.filter(entry => entry.kind === 'turn_end');

        expect(closeRaceEnds).toHaveLength(1);
        expect(closeRaceEnds[0]).toMatchObject({interrupted: true, kind: 'turn_end', stopReason: 'interrupted', turn: 1});
        expect(closeRaceEnds[0].error).toBeUndefined()
    })
});
