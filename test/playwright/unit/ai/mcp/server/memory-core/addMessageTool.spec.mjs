import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {
        name             : 'MemoryCoreAddMessageToolTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';

/**
 * @summary The `add_message` tool hands the request's resolved logical Memory Core session to the
 * mailbox as a server-owned option (echoed back as `sessionId` by `MailboxService.addMessage`). A
 * call carrying verified binding evidence (`writerKey` or Codex `_meta.threadId`) resolves the same
 * logical session as `add_memory` across transport respawns; an unstamped call passes `null` so
 * Option C callers keep their owner-validated `originSessionId`. A wire field can never set it.
 */
test.describe('Memory Core add_message tool boundary (#1739, #1885)', () => {
    let GraphService, MailboxService, RequestContextService, SessionService, createFacade, originalAddMessage;

    test.beforeAll(async () => {
        ({createTransportVisibleToolFacade: createFacade} = await import(
            '../../../../../../../ai/mcp/server/memory-core/toolService.mjs'
        ));
        GraphService          = (await import('../../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        MailboxService        = (await import('../../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
        SessionService        = (await import('../../../../../../../ai/services/memory-core/SessionService.mjs')).default;
        RequestContextService = (await import('../../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs')).default;
        await GraphService.ready();
        originalAddMessage    = MailboxService.addMessage;
    });

    test.afterAll(() => {
        MailboxService.addMessage = originalAddMessage
    });

    test('stamped writerKey resolves one logical serverSessionId across transports; unstamped calls pass null and wire fields cannot forge it', async () => {
        const calls     = [];
        const writerKey = 'v1:addmessagetool1885000000000001';

        MailboxService.addMessage = async (args, options) => {
            calls.push({args, options});
            return {messageId: 'MESSAGE:00000000-0000-4000-8000-000000000001', sentAt: '2026-11-15T01:50:08.824Z', priority: 'normal', status: 'sent'}
        };

        // 1. Stamped calls across two different transports resolve to one logical session id (not the transport ids).
        for (const [transport, transportId] of [['stdio', 'transport-1'], ['streamable-http', 'transport-2']]) {
            await RequestContextService.run({agentIdentityNodeId: '@neo-rotation-seat', userId: 'neo-rotation-seat', sessionId: transportId}, () =>
                createFacade({resolveTransport: () => transport}).callTool('add_message', {
                    to             : '@neo-rotation-seat', subject: '[sunset]', body: 'handover', wakeSuppressed: true,
                    taggedConcepts : ['sunset-protocol-handover'],
                    wakeAt         : '2026-11-16T06:00:00Z',
                    wakeEarly      : false,
                    writerKey,
                    serverSessionId: 'session-forged'
                })
            )
        }

        // 2. Codex fixture (_meta.threadId) resolves its own logical serverSessionId across transports.
        const codexThreadId = 'codex-thread-addmessagetool-1885';
        await RequestContextService.run({agentIdentityNodeId: '@neo-rotation-seat', userId: 'neo-rotation-seat', sessionId: 'transport-codex', callMeta: {threadId: codexThreadId}}, () =>
            createFacade({resolveTransport: () => 'streamable-http'}).callTool('add_message', {
                to             : '@neo-rotation-seat', subject: '[sunset]', body: 'handover', wakeSuppressed: true,
                taggedConcepts : ['sunset-protocol-handover'],
                serverSessionId: 'session-forged'
            })
        );

        // 3. Unstamped call on a shared transport passes null (never the transport id) so Option C keeps originSessionId.
        await RequestContextService.run({agentIdentityNodeId: '@neo-rotation-seat', userId: 'neo-rotation-seat', sessionId: 'shared-transport-3'}, () =>
            createFacade({resolveTransport: () => 'streamable-http'}).callTool('add_message', {
                to             : '@neo-rotation-seat', subject: '[sunset]', body: 'handover', wakeSuppressed: true,
                taggedConcepts : ['sunset-protocol-handover'],
                originSessionId: 'option-c-session',
                serverSessionId: 'session-forged'
            })
        );

        expect(calls).toHaveLength(4);

        const boundId      = calls[0].options.serverSessionId;
        const codexBoundId = calls[2].options.serverSessionId;
        expect(boundId).toBeTruthy();
        expect(codexBoundId).toBeTruthy();
        expect(codexBoundId).not.toBe(boundId);
        expect(codexBoundId).not.toBe(codexThreadId);
        expect(boundId).not.toBe('transport-1');
        expect(boundId).not.toBe('transport-2');
        expect(boundId).not.toBe('session-forged');
        expect(calls[0].options).toEqual({deferProjection: true, serverSessionId: boundId});
        expect(calls[1].options).toEqual({deferProjection: true, serverSessionId: boundId});
        expect(calls[2].options).toEqual({deferProjection: true, serverSessionId: codexBoundId});
        expect(calls[3].options).toEqual({deferProjection: true, serverSessionId: null});

        for (const {args} of calls) {
            expect(Object.hasOwn(args, 'serverSessionId')).toBe(false)
        }
        expect(calls[0].args).toMatchObject({wakeAt: '2026-11-16T06:00:00Z', wakeEarly: false, writerKey});
        expect(calls[3].args).toMatchObject({originSessionId: 'option-c-session'});
        expect(SessionService.resolveLogicalSessionId({writerKey})).toBeNull();
    });
});
