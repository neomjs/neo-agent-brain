import {test, expect} from '@playwright/test';

import {
    createCapabilityEnvelope,
    getMessageStatus,
    getRecipientClass,
    normalizeError,
    normalizeRelatedTickets,
    normalizeSubject,
    redactReason,
    wireFleetBridgeSource
} from '../../../../../../ai/services/fleet/fleetReadModelPrimitives.mjs';

/**
 * @summary Direct contract guards for the shared Fleet read-model primitives.
 *
 * Covers the boundary traps called out on the extraction: secret redaction BEFORE length
 * truncation (so tokens straddling the cut boundary never leak prefixes like `github_pat_`),
 * narrow active-inbox mirror vocabularies (`archived`, `role`, `human`) and frozen return
 * objects, and truthy non-function `now` passthrough at the bridge wiring boundary.
 */
test.describe('ai/services/fleet/fleetReadModelPrimitives (#2780)', () => {
    const boundaryToken = 'github_pat_11ABCDEF0123456789_secretTokenValue0123456789ABCDEF';

    test('redacts credentials BEFORE truncating in redactReason, normalizeError, and normalizeSubject', () => {
        // Place the token so `github_pat_` starts right before the truncation cut; slicing first
        // would sever the token before `redactCredentials` matches and leak `github_pat_`.
        const reasonInput  = `${'x'.repeat(225)} ${boundaryToken}`,
              subjectInput = `${'s'.repeat(165)} ${boundaryToken}`;

        const redactedReason     = redactReason(reasonInput),
              redactedReasonFb   = redactReason(new Error(reasonInput), {emptyFallback: 'source unavailable'}),
              normalizedErr      = normalizeError(new Error(reasonInput)),
              normalizedSubject  = normalizeSubject(subjectInput);

        for (const output of [redactedReason, redactedReasonFb, normalizedErr, normalizedSubject]) {
            expect(output).not.toContain('github_pat_');
            expect(output).not.toContain('secretTokenValue');
        }

        expect(redactedReason.length).toBeLessThanOrEqual(240);
        expect(normalizedErr.length).toBeLessThanOrEqual(240);
        expect(normalizedSubject.length).toBeLessThanOrEqual(180);
    });

    test('preserves narrow mirror status/recipient vocabularies by default and widens only on explicit opt-in', () => {
        const archivedMessage = {archivedAt: '2026-12-26T00:00:00Z', readAt: null, retracted: false};

        expect(getMessageStatus(archivedMessage)).toBe('unread');
        expect(getMessageStatus(archivedMessage)).not.toBe('archived');
        expect(getMessageStatus(archivedMessage, {includeArchived: true})).toBe('archived');

        expect(getRecipientClass('role:maintainers')).toBe('other');
        expect(getRecipientClass('human:tobiu')).toBe('other');
        expect(getRecipientClass('role:maintainers', {includeNamespaceClasses: true})).toBe('role');
        expect(getRecipientClass('human:tobiu', {includeNamespaceClasses: true})).toBe('human');
        expect(getRecipientClass('AGENT:*')).toBe('broadcast');
        expect(getRecipientClass('@neo-opus-ada')).toBe('agent');
    });

    test('freezes capability envelopes and related ticket arrays when freeze: true is requested', () => {
        const frozenEnvelope  = createCapabilityEnvelope({
            source    : 'fleet:mirror',
            state     : 'wired',
            confidence: 'observed',
            capturedAt: '2026-12-26T00:00:00Z',
            freeze    : true
        });
        const mutableEnvelope = createCapabilityEnvelope({
            source    : 'fleet:mirror',
            state     : 'wired',
            confidence: 'observed',
            capturedAt: '2026-12-26T00:00:00Z'
        });

        expect(Object.isFrozen(frozenEnvelope)).toBe(true);
        expect(Object.isFrozen(mutableEnvelope)).toBe(false);

        const frozenTickets  = normalizeRelatedTickets(['#2780', 42, 'bad'], {freeze: true}),
              mutableTickets = normalizeRelatedTickets(['#2780', 42]);

        expect(frozenTickets).toEqual([42, 2780]);
        expect(Object.isFrozen(frozenTickets)).toBe(true);
        expect(Object.isFrozen(mutableTickets)).toBe(false);
    });

    test('passes a truthy non-function `now` through wireFleetBridgeSource so the source guard can throw', () => {
        let receivedOptions = null;

        const bridge = {};
        const result = wireFleetBridgeSource(
            {
                bridge,
                listMessages: () => [],
                optionalFn  : 'not-a-function',
                now         : 'not-a-function'
            },
            {
                bridge,
                slot             : 'mailboxSource',
                required         : ['listMessages'],
                optionalFunctions: ['optionalFn'],
                passthrough      : ['now'],
                createSource     : options => {
                    receivedOptions = options;
                    return {wired: true};
                }
            }
        );

        expect(result).toEqual({wired: true});
        expect(receivedOptions.now).toBe('not-a-function');
        expect('optionalFn' in receivedOptions).toBe(false);
    });
});
