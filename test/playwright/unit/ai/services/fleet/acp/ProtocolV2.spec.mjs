import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpProtocolV2Test'}
});

import {test, expect}  from '@playwright/test';
import {EventEmitter}  from 'node:events';
import {execFile}      from 'node:child_process';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify}     from 'node:util';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import Connection      from '../../../../../../../ai/services/fleet/acp/Connection.mjs';
import Seat            from '../../../../../../../ai/services/fleet/acp/Seat.mjs';
import SeatStreamHub   from '../../../../../../../ai/services/fleet/acp/SeatStreamHub.mjs';
import Transcript      from '../../../../../../../ai/services/fleet/acp/Transcript.mjs';
import Walk            from '../../../../../../../ai/services/fleet/acp/Walk.mjs';
import {
    applyPatch,
    createState,
    encodeInitialize,
    encodeSessionOpen,
    translateNotification
} from '../../../../../../../ai/services/fleet/acp/protocolV2.mjs';
import {readTranscript} from '../../../../../../../ai/services/fleet/acp/transcriptStore.mjs';

const
    ACP_DIR = fileURLToPath(new URL('../../../../../../../ai/services/fleet/acp/', import.meta.url)),
    AGENT   = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url)),
    ENTRY   = fileURLToPath(new URL('../../../../../../../ai/scripts/diagnostics/acpWalk.mjs', import.meta.url));

/**
 * @summary Proves ACP protocol version 2 end-to-end against the published v2 wire contract:
 * symmetric `initialize` (`info`/`capabilities`), `session/resume` with `capabilities.session` and
 * `replayFrom`, `replay_complete` boundary before RPC reply, `session/prompt` `{messageId}` +
 * `user_message` reconciliation in either order, whole content arrays + replacement by id + flat
 * non-text blocks, published `plan_update` (`items`/`markdown`) and `plan_removed` parity,
 * idempotent session-scoped `state_update` (`running`, `requires_action`, `idle`, `unknown`,
 * `background` array), v1 fallback without process restart, unknown update resilience, seat
 * protocol-version state visibility, `auth/login`, Walk `--protocol 2`, and single-importer
 * translator isolation in `Connection.mjs`.
 */
test.describe('ACP protocol version 2', () => {
    let cwd, seats, walks;

    const
        createSeat = (flags=[], config={}) => {
            const seat = Neo.create(Seat, {
                args   : [AGENT, ...flags],
                command: process.execPath,
                cwd,
                ...config
            });

            seats.push(seat);
            return seat
        },
        stripVolatile = entries => entries.map(({decidedAt: _decidedAt, ts: _ts, ...rest}) => rest);

    test.beforeEach(() => {
        cwd   = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-v2-')));
        seats = [];
        walks = []
    });

    test.afterEach(() => {
        walks.forEach(walk => walk.isDestroyed || walk.destroy());
        seats.forEach(seat => seat.isDestroyed || seat.destroy());
        fs.rmSync(cwd, {force: true, recursive: true})
    });

    test('translator isolation: only Connection.mjs imports protocolV1.mjs or protocolV2.mjs', () => {
        const files = fs.readdirSync(ACP_DIR).filter(name => name.endsWith('.mjs'));

        for (const name of files) {
            const source    = fs.readFileSync(path.join(ACP_DIR, name), 'utf8'),
                  importsV1 = /from\s+['"]\.\/protocolV1\.mjs['"]/.test(source),
                  importsV2 = /from\s+['"]\.\/protocolV2\.mjs['"]/.test(source);

            if (name === 'Connection.mjs') {
                expect(importsV1, 'Connection.mjs imports protocolV1.mjs').toBe(true);
                expect(importsV2, 'Connection.mjs imports protocolV2.mjs').toBe(true)
            } else {
                expect(importsV1, `${name} must not import protocolV1.mjs`).toBe(false);
                expect(importsV2, `${name} must not import protocolV2.mjs`).toBe(false)
            }

            if (name !== 'Connection.mjs' && name !== 'protocolV1.mjs' && name !== 'protocolV2.mjs' && name !== 'Seat.mjs' && name !== 'Walk.mjs') {
                expect(source, `${name} must not branch on protocol version 2`).not.toMatch(/protocolVersion\s*===?\s*2|version\s*===?\s*2/)
            }
        }
    });

    test('AC-1: the same recorded conversation (including plans and permissions) played in v1 and strict v2 produces the same transcript', async () => {
        const
            dirV1  = path.join(cwd, 'transcripts-v1'),
            dirV2  = path.join(cwd, 'transcripts-v2'),
            dirV2b = path.join(cwd, 'transcripts-v2-before'),
            cwdV1  = path.join(cwd, 'work-v1'),
            cwdV2  = path.join(cwd, 'work-v2'),
            cwdV2b = path.join(cwd, 'work-v2-before');

        fs.mkdirSync(cwdV1);
        fs.mkdirSync(cwdV2);
        fs.mkdirSync(cwdV2b);

        const
            seatV1  = createSeat([], {agentId: 'seat-parity', cwd: cwdV1, transcriptDir: dirV1}),
            seatV2  = createSeat(['--protocol', '2'], {agentId: 'seat-parity', allowProtocolV2: true, cwd: cwdV2, transcriptDir: dirV2}),
            seatV2b = createSeat(['--protocol', '2', '--user-before-response'], {agentId: 'seat-parity', allowProtocolV2: true, cwd: cwdV2b, transcriptDir: dirV2b});

        for (const seat of [seatV1, seatV2, seatV2b]) {
            expect(await seat.start()).toBe('idle');
            await seat.prompt('say Hello Ada');
            await seat.prompt('story');
            await seat.prompt('plans');
            seat.permissionFn = () => 'yes';
            await seat.prompt('ask');
            await seat.stop()
        }

        expect(seatV1.protocolVersion).toBe(1);
        expect(seatV2.protocolVersion).toBe(2);
        expect(seatV2b.protocolVersion).toBe(2);

        const
            t1  = readTranscript({agentId: 'seat-parity', dir: dirV1,  sessionId: 'session-1'}),
            t2  = readTranscript({agentId: 'seat-parity', dir: dirV2,  sessionId: 'session-1'}),
            t2b = readTranscript({agentId: 'seat-parity', dir: dirV2b, sessionId: 'session-1'});

        expect(t1.reason).toBeNull();
        expect(t2.reason).toBeNull();
        expect(t2b.reason).toBeNull();

        // Confirm every turn wrote exactly ONE user message (no duplicate from user_message + turnStart)
        expect(t2.entries.filter(e => e.kind === 'message' && e.role === 'user')).toHaveLength(4);
        expect(t2b.entries.filter(e => e.kind === 'message' && e.role === 'user')).toHaveLength(4);

        // Confirm both published plan variants (items & markdown) and plan_removed round-tripped identically
        expect(t2.entries.some(e => e.kind === 'plan' && Array.isArray(e.entries))).toBe(true);
        expect(t2.entries.some(e => e.kind === 'plan' && e.planType === 'markdown' && e.path === '/workspace/plan.md')).toBe(true);
        expect(t2.entries.some(e => e.kind === 'plan_removed' && e.planId === 'plan-md')).toBe(true);

        expect(stripVolatile(t2.entries)).toEqual(stripVolatile(t1.entries));
        expect(stripVolatile(t2b.entries)).toEqual(stripVolatile(t1.entries))
    });

    test('AC-2: v2 patch rules handle left out, null, value, whole content arrays, flat non-text blocks, _meta patches, and chunk after value', () => {
        // 1. Direct message translator probes matching published v2 whole content arrays + replacement by messageId
        const state = createState();

        const [firstUser] = translateNotification({
            method: 'session/update',
            params: {
                sessionId: 's1',
                update   : {
                    content      : [{text: 'one', type: 'text'}],
                    messageId    : 'u1',
                    sessionUpdate: 'user_message'
                }
            }
        }, state);

        expect(firstUser).toMatchObject({
            blocks        : [],
            contentChanged: true,
            deltaText     : 'one',
            id            : 'u1',
            itemKind      : 'message',
            replace       : false,
            role          : 'user',
            type          : 'item_appear'
        });

        const [replacedUser] = translateNotification({
            method: 'session/update',
            params: {
                sessionId: 's1',
                update   : {
                    content      : [{text: 'two', type: 'text'}, {data: 'AQID', mimeType: 'image/png', type: 'image'}],
                    messageId    : 'u1',
                    sessionUpdate: 'user_message'
                }
            }
        }, state);

        expect(replacedUser.replace).toBe(true);
        expect(replacedUser.deltaText).toBe('two');
        expect(replacedUser.item.text).toBe('two');
        expect(replacedUser.item.blocks).toEqual([{data: 'AQID', mimeType: 'image/png', type: 'image'}]);

        // Omitted content leaves stored text and flat blocks untouched
        const [omittedUser] = translateNotification({
            method: 'session/update',
            params: {
                sessionId: 's1',
                update   : {
                    _meta        : {edited: true},
                    messageId    : 'u1',
                    sessionUpdate: 'user_message'
                }
            }
        }, state);

        expect(omittedUser.contentChanged).toBe(false);
        expect(omittedUser.replace).toBe(false);
        expect(omittedUser.item.text).toBe('two');
        expect(omittedUser.item.blocks).toEqual([{data: 'AQID', mimeType: 'image/png', type: 'image'}]);
        expect(omittedUser.item._meta).toEqual({edited: true});

        // Chunk after whole value appends cleanly
        const [chunkedUser] = translateNotification({
            method: 'session/update',
            params: {
                sessionId: 's1',
                update   : {
                    content      : {text: '!', type: 'text'},
                    messageId    : 'u1',
                    sessionUpdate: 'user_message_chunk'
                }
            }
        }, state);

        expect(chunkedUser.replace).toBe(false);
        expect(chunkedUser.deltaText).toBe('!');
        expect(chunkedUser.item.text).toBe('two!');
        expect(chunkedUser.item.blocks).toEqual([{data: 'AQID', mimeType: 'image/png', type: 'image'}]);

        // Explicit null clears message content; subsequent chunk starts cleanly without literal "null"
        const [clearedUser] = translateNotification({
            method: 'session/update',
            params: {
                sessionId: 's1',
                update   : {
                    content      : null,
                    messageId    : 'u1',
                    sessionUpdate: 'user_message'
                }
            }
        }, state);

        expect(clearedUser.cleared).toBe(true);
        expect(clearedUser.replace).toBe(true);
        expect(clearedUser.item.text).toBe('');
        expect(clearedUser.item.blocks).toEqual([]);

        const [restartedUser] = translateNotification({
            method: 'session/update',
            params: {
                sessionId: 's1',
                update   : {
                    content      : {text: 'fresh', type: 'text'},
                    messageId    : 'u1',
                    sessionUpdate: 'user_message_chunk'
                }
            }
        }, state);

        expect(restartedUser.item.text).toBe('fresh');

        // Same messageId across distinct message types (user_message vs agent_message vs agent_thought) stays distinct
        const [agentSameId] = translateNotification({
            method: 'session/update',
            params: {
                sessionId: 's1',
                update   : {
                    content      : [{text: 'agent text', type: 'text'}],
                    messageId    : 'u1',
                    sessionUpdate: 'agent_message'
                }
            }
        }, state);

        expect(agentSameId.type).toBe('item_appear');
        expect(agentSameId.item.text).toBe('agent text');

        // 2. Tool call three-state patch rules: initial value, omitted, explicit null, replacement, _meta patch, content chunks
        const firstTool = applyPatch(null, {
            _meta     : {keep: 1, remove: 2},
            kind      : 'read',
            rawInput  : {path: 'notes.txt'},
            status    : 'pending',
            title     : 'Read notes.txt',
            toolCallId: 'c1'
        });

        const omittedTool = applyPatch(firstTool.item, {status: 'in_progress', title: undefined});

        expect(omittedTool.item).toMatchObject({
            _meta   : {keep: 1, remove: 2},
            kind    : 'read',
            rawInput: {path: 'notes.txt'},
            status  : 'in_progress',
            title   : 'Read notes.txt'
        });

        const clearedTool = applyPatch(omittedTool.item, {_meta: {added: 3, remove: null}, rawInput: null, title: null});

        expect(clearedTool.item.rawInput).toBeNull();
        expect(clearedTool.item.title).toBeNull();
        expect(clearedTool.item._meta).toEqual({added: 3, keep: 1});

        const withChunk1 = applyPatch(clearedTool.item, {content: {content: {text: 'line 1', type: 'text'}, type: 'content'}}, {appendContent: true});
        const withChunk2 = applyPatch(withChunk1.item,  {content: {content: {text: 'line 2', type: 'text'}, type: 'content'}}, {appendContent: true});

        expect(withChunk2.item.content).toHaveLength(2);
        expect(withChunk2.item.content.map(c => c.content.text)).toEqual(['line 1', 'line 2'])
    });

    test('RA-1: symmetric v2 initialize, capabilities.session continuation with replayFrom, and replay_complete boundary before RPC reply', async () => {
        // Direct translator assertions against strict published v2 shapes
        expect(encodeInitialize({capabilities: {}, info: {name: 'neo-fleet', title: 'Neo Fleet', version: '1.0.0'}})).toEqual({
            method: 'initialize',
            params: {
                capabilities   : {},
                info           : {name: 'neo-fleet', title: 'Neo Fleet', version: '1.0.0'},
                protocolVersion: 2
            }
        });

        expect(encodeSessionOpen({
            capabilities: {session: {}},
            cwd         : '/workspace',
            replayFrom  : {type: 'start'},
            sessionId   : 's'
        })).toEqual({
            method: 'session/resume',
            params: {
                cwd       : '/workspace',
                replayFrom: {type: 'start'},
                sessionId : 's'
            }
        });

        // Full process-level strict fixture verification
        const
            dir   = path.join(cwd, 'transcripts-resume'),
            first = createSeat(['--protocol', '2'], {agentId: 'seat-resume', allowProtocolV2: true, transcriptDir: dir});

        expect(await first.start()).toBe('idle');
        expect(first.agent.capabilities).toEqual({session: {mcp: {http: {}}}});
        expect(first.agent.info).toEqual({name: 'acp-agent', title: 'Test agent', version: '1.0.0'});

        const p1 = await first.prompt('say hello');

        expect(p1).toMatchObject({messageId: expect.any(String), stopReason: 'end_turn'});
        await first.stop();

        // Restarting with a retained sessionId resumes without replay by default; passing replayFrom
        // explicitly to openSession({replayFrom}) requests a one-shot replay (closing on replay_complete
        // before the live update and RPC reply).
        const
            seen   = [],
            second = createSeat(['--protocol', '2', '--live-after-replay'], {
                agentId        : 'seat-resume',
                allowProtocolV2: true,
                listeners      : {
                    update: ({event, replay}) => {
                        seen.push({id: event?.id ?? null, replay, text: event?.deltaText ?? null, type: event?.type})
                    }
                },
                sessionId    : 'session-1',
                transcriptDir: dir
            });

        expect(await second.start()).toBe('idle');
        expect(JSON.parse(fs.readFileSync(path.join(cwd, 'session-1.session.json'), 'utf8')).lastResume).toEqual({
            cwd,
            mcpServers: [],
            method    : 'session/resume',
            replayFrom: null,
            sessionId : 'session-1'
        });

        expect(await second.openSession({replayFrom: {type: 'start'}})).toBe('idle');
        await second.stop();

        // Strict fixture recorded the exact session/resume payload on disk
        const sessionFile = JSON.parse(fs.readFileSync(path.join(cwd, 'session-1.session.json'), 'utf8'));

        expect(sessionFile.lastResume).toEqual({
            cwd,
            mcpServers: [],
            method    : 'session/resume',
            replayFrom: {type: 'start'},
            sessionId : 'session-1'
        });

        // Replayed user message arrived with replay: true; replay_complete ended replay BEFORE the live update arrived
        expect(seen.some(item => item.replay === true && item.text === 'say hello')).toBe(true);
        expect(seen.some(item => item.type === 'replay_complete' && item.replay === false)).toBe(true);

        const liveAfterReplay = seen.find(item => item.id === 'msg_live_after_replay');

        expect(liveAfterReplay, 'live update after replay_complete must NOT be marked replay: true').toMatchObject({
            id    : 'msg_live_after_replay',
            replay: false,
            text  : 'live-after-replay'
        });

        // Live update after replay_complete reached disk without re-writing replayed history or writing replay_complete as unknown
        const recorded = readTranscript({agentId: 'seat-resume', dir, sessionId: 'session-1'}).entries;

        expect(recorded.filter(e => e.kind === 'message' && e.role === 'user' && e.text === 'say hello')).toHaveLength(1);
        expect(recorded.some(e => e.kind === 'unknown')).toBe(false);
        expect(recorded.some(e => e.kind === 'message' && e.role === 'agent' && e.text === 'live-after-replay')).toBe(true)
    });

    test('RA-2: end-to-end user/agent message replacement by id, flat non-text blocks, streamed user chunks, and tool content chunks', async () => {
        const
            dir  = path.join(cwd, 'transcripts-replace'),
            seat = createSeat(['--protocol', '2', '--user-chunks'], {agentId: 'seat-replace', allowProtocolV2: true, transcriptDir: dir});

        expect(await seat.start()).toBe('idle');
        const result = await seat.prompt('replace-msg');

        expect(result).toMatchObject({messageId: expect.any(String), stopReason: 'end_turn'});
        await seat.stop();

        const
            entries      = readTranscript({agentId: 'seat-replace', dir, sessionId: 'session-1'}).entries,
            userMessages = entries.filter(e => e.kind === 'message' && e.role === 'user'),
            agentMsgs    = entries.filter(e => e.kind === 'message' && e.role === 'agent'),
            tools        = entries.filter(e => e.kind === 'tool_call');

        expect(userMessages, 'exactly one user message after chunk insert + whole replace + trailing chunk').toHaveLength(1);
        expect(userMessages[0]).toMatchObject({
            blocks: [{data: 'AQID', mimeType: 'image/png', type: 'image'}],
            text  : 'revised user!'
        });

        expect(agentMsgs).toHaveLength(1);
        expect(agentMsgs[0]).toMatchObject({
            blocks: [{name: 'spec', type: 'resource_link', uri: 'file:///spec.md'}],
            text  : 'final answer'
        });

        expect(tools).toHaveLength(1);
        expect(tools[0]).toMatchObject({
            content   : [
                {content: {text: 'part 1', type: 'text'}, type: 'content'},
                {content: {text: 'part 2', type: 'text'}, type: 'content'}
            ],
            status    : 'completed',
            title     : 'Stream tool',
            toolCallId: 'call-chunked',
            toolKind  : 'read'
        });
        expect(tools[0].rawInput).toBeUndefined()
    });

    test('RA-2: interleaved message updates and post-agent same-ID user corrections survive active-ID changes', async () => {
        // 1. Isolated translator -> Transcript -> readTranscript: agent_message(a,[A]), chunk(b,B),
        //    agent_message(a,[C]), chunk(a,D) -> turnEnd produces ONLY [a: CD, b: B] (never A, B, CD)
        const
            isoDir     = path.join(cwd, 'transcripts-interleave-iso'),
            transcript = Neo.create(Transcript, {agentId: 'seat-interleave-iso', dir: isoDir}),
            state      = createState(),
            feed       = update => {
                for (const event of translateNotification({method: 'session/update', params: {sessionId: 's-iso', update}}, state)) {
                    transcript.onUpdate({event, sessionId: 's-iso', update: event.wireUpdate})
                }
            };

        try {
            transcript.openSession('s-iso');

            // Turn 1: isolated user + interleaved agent messages (a -> b -> a replace -> a chunk) + post-agent user correction
            feed({content: [{text: 'initial prompt', type: 'text'}], messageId: 'u1', sessionUpdate: 'user_message'});
            feed({content: [{text: 'thought v1', type: 'text'}],     messageId: 't1', sessionUpdate: 'agent_thought'});
            feed({content: [{text: 'A', type: 'text'}, {data: 'AAAA', mimeType: 'image/png', type: 'image'}], messageId: 'a', sessionUpdate: 'agent_message'});
            feed({content: {text: 'B', type: 'text'},                messageId: 'b',  sessionUpdate: 'agent_message_chunk'});
            feed({content: [{text: 'C', type: 'text'}, {name: 'doc', type: 'resource_link', uri: 'file:///doc.md'}], messageId: 'a', sessionUpdate: 'agent_message'});
            feed({content: {text: 'D', type: 'text'},                messageId: 'a',  sessionUpdate: 'agent_message_chunk'});
            feed({content: [{text: 'thought v2', type: 'text'}],     messageId: 't1', sessionUpdate: 'agent_thought'});
            feed({content: [{text: 'corrected prompt', type: 'text'}], messageId: 'u1', sessionUpdate: 'user_message'});
            feed({content: {text: '!', type: 'text'},                messageId: 'u1', sessionUpdate: 'user_message_chunk'});
            transcript.onTurnEnd({sessionId: 's-iso', stopReason: 'end_turn'});

            // Turn 2: onTurnStart + promptAccepted WITHOUT initial user_message before agent output, then late user correction
            transcript.onTurnStart({content: 'draft prompt', sessionId: 's-iso'});
            transcript.onPromptAccepted({messageId: 'u2', sessionId: 's-iso'});
            feed({content: [{text: 'reply 2', type: 'text'}],        messageId: 'a2', sessionUpdate: 'agent_message'});
            feed({content: [{text: 'edited prompt 2', type: 'text'}], messageId: 'u2', sessionUpdate: 'user_message'});
            transcript.onTurnEnd({sessionId: 's-iso', stopReason: 'end_turn'});

            // Turn 3: cleared interleaved message (content: null) leaves no stale draft row
            transcript.onTurnStart({content: 'turn 3', sessionId: 's-iso'});
            transcript.onPromptAccepted({messageId: 'u3', sessionId: 's-iso'});
            feed({content: [{text: 'ephemeral', type: 'text'}],      messageId: 'a3', sessionUpdate: 'agent_message'});
            feed({content: {text: 'kept', type: 'text'},             messageId: 'b3', sessionUpdate: 'agent_message_chunk'});
            feed({content: null,                                     messageId: 'a3', sessionUpdate: 'agent_message'});
            transcript.onTurnEnd({sessionId: 's-iso', stopReason: 'end_turn'})
        } finally {
            transcript.destroy()
        }

        const isoEntries = readTranscript({agentId: 'seat-interleave-iso', dir: isoDir, sessionId: 's-iso'}).entries;

        const
            turn1      = isoEntries.filter(e => e.turn === 1),
            turn1Users = turn1.filter(e => e.kind === 'message' && e.role === 'user'),
            turn1Agent = turn1.filter(e => e.kind === 'message' && e.role === 'agent'),
            turn1Think = turn1.filter(e => e.kind === 'thought');

        expect(turn1Users).toHaveLength(1);
        expect(turn1Users[0].text).toBe('corrected prompt!');
        expect(turn1Think.map(e => e.text)).toEqual(['thought v2']);
        expect(turn1Agent.map(e => e.text)).toEqual(['CD', 'B']);
        expect(turn1Agent[0].blocks).toEqual([{name: 'doc', type: 'resource_link', uri: 'file:///doc.md'}]);

        const
            turn2      = isoEntries.filter(e => e.turn === 2),
            turn2Users = turn2.filter(e => e.kind === 'message' && e.role === 'user'),
            turn2Agent = turn2.filter(e => e.kind === 'message' && e.role === 'agent');

        expect(turn2Users).toHaveLength(1);
        expect(turn2Users[0].text).toBe('edited prompt 2');
        expect(turn2Agent.map(e => e.text)).toEqual(['reply 2']);

        const turn3Agent = isoEntries.filter(e => e.turn === 3 && e.kind === 'message' && e.role === 'agent');

        expect(turn3Agent.map(e => e.text)).toEqual(['kept']);

        // 2. End-to-end Seat + strict v2 subprocess fixture: interleaved a/b + same-ID user correction after agent output
        const
            e2eDir = path.join(cwd, 'transcripts-interleave-e2e'),
            seat   = createSeat(['--protocol', '2'], {agentId: 'seat-interleave-e2e', allowProtocolV2: true, transcriptDir: e2eDir});

        expect(await seat.start()).toBe('idle');
        await seat.prompt('interleave-msg');
        await seat.stop();

        const
            e2eEntries = readTranscript({agentId: 'seat-interleave-e2e', dir: e2eDir, sessionId: 'session-1'}).entries,
            e2eUsers   = e2eEntries.filter(e => e.kind === 'message' && e.role === 'user'),
            e2eAgents  = e2eEntries.filter(e => e.kind === 'message' && e.role === 'agent');

        expect(e2eUsers).toHaveLength(1);
        expect(e2eUsers[0].text).toBe('corrected after agent!');
        expect(e2eAgents.map(e => e.text)).toEqual(['CD', 'B']);
        expect(e2eAgents[0].blocks).toEqual([{name: 'note', type: 'resource_link', uri: 'file:///note.md'}])
    });

    test('SeatStream integration: control viewer and mid-flight joining viewer both preserve every interleaved message ID, user revision, and live plan', async () => {
        const
            dir        = path.join(cwd, 'transcripts-sse-join'),
            transcript = Neo.create(Transcript, {agentId: 'seat-sse-join', dir}),
            hub        = Neo.create(SeatStreamHub, {coalesceMs: 10}),
            state      = createState(),
            feed       = update => {
                for (const event of translateNotification({method: 'session/update', params: {sessionId: 's-join', update}}, state)) {
                    transcript.onUpdate({event, sessionId: 's-join', update: event.wireUpdate})
                }
            },
            openMockViewer = viewerKey => {
                const
                    req    = new EventEmitter(),
                    res    = new EventEmitter(),
                    frames = [];

                let buf = '';

                res.writeHead    = () => {};
                res.flushHeaders = () => {};
                res.end          = () => {res.writableEnded = true};
                res.write        = chunk => {
                    buf += String(chunk);
                    const blocks = buf.split('\n\n');

                    buf = blocks.pop() ?? '';

                    for (const block of blocks) {
                        if (!block || block.startsWith(':')) continue;

                        let event = 'message',
                            data  = '';

                        for (const line of block.split('\n')) {
                            if (line.startsWith('event: ')) event = line.slice(7);
                            else if (line.startsWith('data: ')) data += line.slice(6)
                        }

                        if (data) frames.push({event, json: JSON.parse(data)})
                    }

                    return true
                };

                const stream = hub.openStream({after: 0, req, res, seatId: 'seat-sse-join', viewerKey});

                return {frames, req, res, stream}
            },
            reduceLive = frames => {
                const
                    liveStreams = new Map(),
                    livePlans   = new Map(),
                    entries     = [];

                for (const {event, json} of frames) {
                    if (event === 'chunk') {
                        const key = `${json.kind}:${json.role ?? 'none'}:${json.id ?? ''}`;

                        if (json.reset || !liveStreams.has(key)) {
                            liveStreams.set(key, json.text ?? '')
                        } else {
                            liveStreams.set(key, liveStreams.get(key) + (json.text ?? ''))
                        }
                    } else if (event === 'plan') {
                        livePlans.set(json.planId ?? '__default__', json)
                    } else if (event === 'entries') {
                        entries.push(...(json.entries ?? []))
                    }
                }

                return {entries, livePlans, liveStreams}
            };

        try {
            transcript.openSession('s-join');
            hub.attachSeat('seat-sse-join', {transcript, transcriptDir: dir});

            // Control viewer connects BEFORE the interleaved turn starts
            const control = openMockViewer('viewer-control');

            await expect.poll(() => control.frames.some(f => f.event === 'ready')).toBe(true);

            // Emit interleaved messages (u1, a, b) AND two live plans without ending the turn
            feed({content: [{text: 'initial prompt', type: 'text'}], messageId: 'u1', sessionUpdate: 'user_message'});
            feed({content: [{text: 'A', type: 'text'}],              messageId: 'a',  sessionUpdate: 'agent_message'});
            feed({content: {text: 'B', type: 'text'},                messageId: 'b',  sessionUpdate: 'agent_message_chunk'});
            feed({
                plan         : {entries: [{content: 'Step 1', priority: 'high', status: 'in_progress'}], planId: 'plan-items', type: 'items'},
                sessionUpdate: 'plan_update'
            });
            feed({
                plan         : {content: '# Notes', path: '/workspace/plan.md', planId: 'plan-md', type: 'markdown'},
                sessionUpdate: 'plan_update'
            });

            // Verify Transcript#getOpenSnapshot exposes every in-flight message ID and plan
            const snap = transcript.getOpenSnapshot();

            expect(snap.openStreams.map(s => [s.id, s.text])).toEqual([['u1', 'initial prompt'], ['a', 'A'], ['b', 'B']]);
            expect(snap.openPlans.map(p => p.planId)).toEqual(['plan-items', 'plan-md']);

            // Joining viewer attaches mid-flight while u1, a, b, and both plans are open
            const joining = openMockViewer('viewer-joining');

            await expect.poll(() => {
                const stateJoin = reduceLive(joining.frames);

                return {
                    a    : stateJoin.liveStreams.get('message:agent:a'),
                    b    : stateJoin.liveStreams.get('message:agent:b'),
                    plans: [...stateJoin.livePlans.keys()].sort(),
                    u1   : stateJoin.liveStreams.get('message:user:u1')
                }
            }).toEqual({
                a    : 'A',
                b    : 'B',
                plans: ['plan-items', 'plan-md'],
                u1   : 'initial prompt'
            });

            // Now replace a -> C, append D -> CD, revise u1 after agent output, advance plan-items, and finish the turn
            feed({content: [{text: 'C', type: 'text'}],              messageId: 'a',  sessionUpdate: 'agent_message'});
            feed({content: {text: 'D', type: 'text'},                messageId: 'a',  sessionUpdate: 'agent_message_chunk'});
            feed({content: [{text: 'revised prompt', type: 'text'}], messageId: 'u1', sessionUpdate: 'user_message'});
            feed({
                plan         : {entries: [{content: 'Step 1', priority: 'high', status: 'completed'}], planId: 'plan-items', type: 'items'},
                sessionUpdate: 'plan_update'
            });
            transcript.onTurnEnd({sessionId: 's-join', stopReason: 'end_turn'});

            for (const viewer of [control, joining]) {
                await expect.poll(() => reduceLive(viewer.frames).entries.some(e => e.kind === 'turn_end')).toBe(true);

                const reduced = reduceLive(viewer.frames);

                expect(reduced.liveStreams.get('message:user:u1')).toBe('revised prompt');
                expect(reduced.liveStreams.get('message:agent:a')).toBe('CD');
                expect(reduced.liveStreams.get('message:agent:b')).toBe('B');
                expect(reduced.livePlans.get('plan-items')?.entries?.[0]?.status).toBe('completed');
                expect(reduced.livePlans.get('plan-md')?.content).toBe('# Notes');

                expect(reduced.entries.filter(e => e.kind === 'message' && e.role === 'user').map(e => e.text)).toEqual(['revised prompt']);
                expect(reduced.entries.filter(e => e.kind === 'message' && e.role === 'agent').map(e => e.text)).toEqual(['CD', 'B']);
                expect(reduced.entries.map(e => e.seq)).toEqual(reduced.entries.map((_, i) => i + 1))
            }
        } finally {
            hub.destroy();
            transcript.destroy()
        }
    });

    test('RA-3: foreground state_update is idempotent, handles background:[], requires_action, error stopReason, and is session-scoped', async () => {
        // 1. Direct translator probes for running -> idle -> idle, background: [], requires_action, and unknown
        const state = createState();

        const [evRun] = translateNotification({
            method: 'session/update',
            params: {sessionId: 's1', update: {background: [], sessionUpdate: 'state_update', state: 'running'}}
        }, state);

        expect(evRun).toMatchObject({background: false, backgroundReported: true, state: 'running', type: 'turn_start'});

        const [evReqAction] = translateNotification({
            method: 'session/update',
            params: {sessionId: 's1', update: {background: [], sessionUpdate: 'state_update', state: 'requires_action'}}
        }, state);

        expect(evReqAction.type).toBe('foreground_state');
        expect(evReqAction.state).toBe('requires_action');

        const [evUnknownState] = translateNotification({
            method: 'session/update',
            params: {sessionId: 's1', update: {sessionUpdate: 'state_update', state: 'unknown'}}
        }, state);

        expect(evUnknownState.type).toBe('foreground_state');
        expect(evUnknownState.state).toBe('unknown');

        // Re-enter running then transition to idle twice: ONLY ONE turn_end, and background: [] gives false
        translateNotification({
            method: 'session/update',
            params: {sessionId: 's1', update: {background: [], sessionUpdate: 'state_update', state: 'running'}}
        }, state);

        const [evIdle1] = translateNotification({
            method: 'session/update',
            params: {sessionId: 's1', update: {background: [], sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn'}}
        }, state);

        const evIdle2 = translateNotification({
            method: 'session/update',
            params: {sessionId: 's1', update: {background: [], sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn'}}
        }, state);

        expect(evIdle1).toMatchObject({background: false, state: 'idle', stopReason: 'end_turn', type: 'turn_end'});
        expect(evIdle2.some(ev => ev.type === 'turn_end')).toBe(false);

        // 2. End-to-end seat probe: repeated idle after turn 1, foreign session idle during pending permission + background work
        const
            dir  = path.join(cwd, 'transcripts-scoped'),
            seat = createSeat(['--protocol', '2', '--repeat-idle'], {agentId: 'seat-scoped', allowProtocolV2: true, transcriptDir: dir});

        expect(await seat.start()).toBe('idle');

        // Turn 1 emits duplicate idle frames; Turn 2 must NOT resolve early from turn 1's duplicate idle
        let releasePermission;
        const permissionOpened = new Promise(resolve => {
            seat.permissionFn = () => new Promise(answer => {
                releasePermission = answer;
                resolve()
            })
        });

        const
            turn1 = seat.prompt('say first'),
            turn2 = seat.prompt('ask-scoped');

        const turn1Result = await turn1;

        expect(turn1Result).toMatchObject({stopReason: 'end_turn'});
        expect(turn1Result.background).toBeUndefined();

        // Wait until Turn 2 is actively waiting on permission (while foreign-session sends running->idle and background work is active)
        await permissionOpened;
        await new Promise(resolve => setTimeout(resolve, 60));

        let turn2Settled = false;

        turn2.then(() => {turn2Settled = true});
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(turn2Settled, 'repeated idle or foreign-session idle must not complete Turn 2 while permission is pending').toBe(false);
        expect(seat.state).toBe('asks');

        releasePermission('yes');

        const turn2Result = await turn2;

        expect(turn2Result).toMatchObject({background: true, stopReason: 'end_turn'});

        // Turn 3 after Turn 2's repeated idle with active background still runs cleanly and clears background via background: []
        const turn3Result = await seat.prompt('say third');

        expect(turn3Result).toMatchObject({messageId: expect.any(String), stopReason: 'end_turn'});
        expect(turn3Result.background).toBeUndefined();

        // Post-insertion error arrives via idle state_update with stopReason: 'error' + error payload
        await expect(seat.prompt('error-after-insert')).rejects.toThrow('session/prompt: Model overloaded');

        await seat.stop();

        // Confirm requires_action never landed in the transcript as kind: 'unknown'
        const recorded = readTranscript({agentId: 'seat-scoped', dir, sessionId: 'session-1'}).entries;

        expect(recorded.some(e => e.kind === 'unknown')).toBe(false)
    });

    test('AC-3 & AC-5: v1 fallback works on the same process (direct v1 answer and retry hello) and protocolVersion is visible in seat state', async () => {
        const
            directV1 = createSeat(['--answer-v1'], {allowProtocolV2: true}),
            observed = [];

        directV1.observeConfig(directV1, 'protocolVersion', value => {observed.push(value)});

        expect(await directV1.start()).toBe('idle');
        const pidDirect = directV1.child.pid;

        expect(directV1.protocolVersion).toBe(1);
        expect(directV1.agent.protocolVersion).toBe(1);
        expect(directV1.connection.protocolVersion).toBe(1);
        expect(directV1.connection.translator.PROTOCOL_VERSION).toBe(1);
        expect(observed).toEqual([1]);

        expect(await directV1.prompt('say ok')).toEqual({stopReason: 'end_turn'});
        expect(directV1.child.pid, 'worked without restarting the agent process').toBe(pidDirect);
        await directV1.stop();

        // Agent rejects v2 initialize -> Seat retries with a v1 hello on the same connection
        const retryV1 = createSeat(['--retry-v1'], {allowProtocolV2: true});

        expect(await retryV1.start()).toBe('idle');
        const pidRetry = retryV1.child.pid;

        expect(retryV1.protocolVersion).toBe(1);
        expect(await retryV1.prompt('say fallback')).toEqual({stopReason: 'end_turn'});
        expect(retryV1.child.pid).toBe(pidRetry);
        await retryV1.stop();

        // Unsupported version 99 is still refused cleanly with both numbers
        const unsupported = createSeat(['--protocol', '99'], {allowProtocolV2: true});

        await expect(unsupported.start()).rejects.toThrow('the agent speaks version 99 of the protocol, the seat speaks 1 or 2')
    });

    test('AC-4: unknown update kinds are kept in the transcript as unknown and stop nothing', async () => {
        const
            dir  = path.join(cwd, 'transcripts-unknown'),
            seat = createSeat(['--protocol', '2'], {agentId: 'seat-unknown', allowProtocolV2: true, transcriptDir: dir});

        expect(await seat.start()).toBe('idle');
        expect(await seat.prompt('unknown')).toMatchObject({messageId: expect.any(String), stopReason: 'end_turn'});
        await seat.stop();

        const
            read    = readTranscript({agentId: 'seat-unknown', dir, sessionId: 'session-1'}),
            unknown = read.entries.find(entry => entry.kind === 'unknown'),
            reply   = read.entries.find(entry => entry.kind === 'message' && entry.role === 'agent');

        expect(unknown).toMatchObject({
            detail    : 'v3-preview',
            kind      : 'unknown',
            updateKind: 'future_widget_update'
        });
        expect(reply).toMatchObject({kind: 'message', role: 'agent', text: 'continued'});
        expect(read.entries.at(-1)).toMatchObject({kind: 'turn_end', stopReason: 'end_turn'})
    });

    test('v2 auth/login and background work continuing into the next prompt', async () => {
        const
            dir  = path.join(cwd, 'transcripts-v2-features'),
            seat = createSeat(['--protocol', '2', '--login'], {agentId: 'seat-v2-features', allowProtocolV2: true, transcriptDir: dir});

        expect(await seat.start()).toBe('login');
        expect(seat.protocolVersion).toBe(2);
        expect(seat.agent.authMethods).toEqual([{methodId: 'file', name: 'A file named login', type: 'agent'}]);

        // v2 authenticate routes to auth/login
        const authResult = await seat.authenticate({methodId: 'file'});

        expect(authResult).toMatchObject({authenticated: true, method: 'auth/login'});
        expect(await seat.openSession()).toBe('idle');

        // Turn 1 starts background work that finishes while Turn 2 runs
        const first  = seat.prompt('background'),
              second = seat.prompt('say parallel');

        const
            firstResult  = await first,
            secondResult = await second;

        expect(firstResult).toMatchObject({background: true, messageId: expect.any(String), stopReason: 'end_turn'});
        expect(secondResult).toMatchObject({messageId: expect.any(String), stopReason: 'end_turn'});
        expect(secondResult.background).toBeUndefined();

        // Wait briefly for the background tool call to emit its completion frame
        await expect.poll(() => {
            const entries = readTranscript({agentId: 'seat-v2-features', dir, sessionId: 'session-1'}).entries;

            return entries.some(entry => entry.kind === 'tool_call' && entry.toolCallId === 'bg-1' && entry.status === 'completed')
        }).toBe(true);

        await seat.stop()
    });

    test('AC-6: Walk and ai:acp-walk CLI run cleanly with --protocol 2 against the strict v2 fixture', async () => {
        const walk = Neo.create(Walk, {
            agentId        : 'acp-agent-v2',
            args           : [AGENT, '--protocol', '2'],
            command        : process.execPath,
            freshHome      : true,
            idleMs         : 300,
            protocolVersion: 2,
            turnTimeoutMs  : 10000
        });

        walks.push(walk);

        const report  = await walk.run(),
              results = Object.fromEntries(report.steps.map(({name, result}) => [name, result])),
              passed  = Object.fromEntries(Walk.steps.map(name => [name, 'passed']));

        expect(results).toEqual(passed);
        expect(report.protocolVersion).toBe(2);
        expect(report.capabilities).toEqual({session: {mcp: {http: {}}}});

        // Verify the CLI entrypoint accepts `--protocol 2` end-to-end
        const outFile = path.join(cwd, 'walk-v2-report.json');

        await promisify(execFile)(process.execPath, [
            ENTRY,
            '--agent', 'acp-agent-v2',
            '--command', `${process.execPath} ${AGENT} --protocol 2`,
            '--fresh-home',
            '--idle', '0',
            '--only', 'hello,login,restart',
            '--out', outFile,
            '--protocol', '2',
            '--turn', '1'
        ], {cwd});

        const cliReport = JSON.parse(fs.readFileSync(outFile, 'utf8'));

        expect(cliReport.protocolVersion).toBe(2);
        expect(cliReport.steps.find(({name}) => name === 'hello').result).toBe('passed');
        expect(cliReport.steps.find(({name}) => name === 'restart').result).toBe('passed')
    })
});
