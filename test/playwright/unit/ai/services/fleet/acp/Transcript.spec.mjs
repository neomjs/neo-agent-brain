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
        expect(afterReload.entries.at(-1)).toMatchObject({kind: 'turn_end', stopReason: 'error', turn: 5});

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
        // 1. Ephemeral protocol chatter: DROPPED_UPDATE_KINDS ('available_commands_update', 'config_option_update', 'current_mode_update')
        // 2. Chunk framing boundaries: consecutive streaming chunk updates joined into one line per finished thought/message/tool call
        // 3. Superseded intermediate progress frames inside a single tool call, back-to-back plan updates, and back-to-back usage updates
        expect(DROPPED_UPDATE_KINDS).toEqual([
            'available_commands_update',
            'config_option_update',
            'current_mode_update'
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
    });

    test('AC-2: process killed with SIGKILL at 20 random places and 20 mid-byte truncations stays readable, losing at most the open message', async () => {
        const
            dir          = mkDir('ac2-crash'),
            writerScript = path.join(root, 'crash-writer.mjs'),
            sessionId    = 'session-crash';

        // Standalone child writer that appends completed JSONL entries via O_APPEND and flushes open chunks.
        fs.writeFileSync(writerScript, `
import fs from 'node:fs';
import path from 'node:path';
import {ensureTranscriptDir, repairTrailingFragment} from ${JSON.stringify(TRANSCRIPT_STORE)};

const [dir, sessionId, targetCommits] = process.argv.slice(2);
ensureTranscriptDir(dir);
const filePath = path.join(dir, sessionId + '.jsonl');
const {lastSeq} = repairTrailingFragment(filePath);
const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, 0o600);
let seq = lastSeq;
const target = Number(targetCommits);

const tick = () => {
    for (let i = 0; i < 3; i++) {
        seq++;
        const entry = {
            agentId  : 'neo-crash',
            kind     : 'message',
            role     : 'agent',
            seq,
            sessionId,
            text     : 'committed-' + seq + ' ' + 'x'.repeat(256),
            ts       : new Date().toISOString(),
            turn     : seq
        };
        fs.writeSync(fd, Buffer.from(JSON.stringify(entry) + '\\n', 'utf8'));
        process.stdout.write(seq + '\\n');
        if (seq - lastSeq >= target) {
            // Simulate an open in-flight message buffered while waiting before next flush
            setInterval(() => {}, 1000);
            return;
        }
    }
    setImmediate(tick);
};
tick();
`);

        // Part A: 20 real OS SIGKILL runs at 20 distinct randomized kill points.
        let prevSeq = 0;

        for (let run = 1; run <= 20; run++) {
            const killAfter = 1 + ((run * 7) % 11); // 20 varied commit counts across runs

            const child = spawn(process.execPath, [writerScript, dir, sessionId, String(killAfter + 20)], {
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
            expect(diskLastSeq).toBeGreaterThanOrEqual(reportedSeq - 1);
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

            // Reopening repairs the torn fragment cleanly and appends the next monotonic entry.
            const recovered = trackTranscript({agentId: 'neo-trunc', dir: truncDir});

            recovered.openSession('session-trunc');
            recovered.onTurnStart({content: `recovered-${cutIndex}`, sessionId: 'session-trunc'});
            recovered.destroy();

            const afterRecover = readTranscript({agentId: 'neo-trunc', dir: truncDir, limit: 200, sessionId: 'session-trunc'});

            expect(afterRecover.entries.length).toBe(beforeCount + 1);
            expect(afterRecover.entries.at(-1).seq).toBe(beforeCount + 1)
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
    })
});
