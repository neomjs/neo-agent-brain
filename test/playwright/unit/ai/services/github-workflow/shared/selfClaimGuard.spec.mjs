import {test, expect} from '@playwright/test';
import {
    CANONICAL_MAINTAINER_LOGINS,
    SELF_CLAIM_REASON_CATEGORIES,
    appendSelfClaimReasonFooter,
    evaluatePublicSelfClaim,
    findMaintainerAssignees,
    formatSelfClaimAuditComment,
    getCanonicalMaintainerLogins,
    isEpicLabelSet,
    normalizeLogin,
    persistSelfClaimAuditComment,
    validateSelfClaimReason
} from '../../../../../../../ai/services/github-workflow/shared/selfClaimGuard.mjs';

test.describe('ai/services/github-workflow/shared/selfClaimGuard (#3089)', () => {
    test('exposes exact E.1 selfClaimReason categories', () => {
        expect(SELF_CLAIM_REASON_CATEGORIES).toEqual([
            'live-blocker',
            'blocks-wave',
            'maintainer-only-surface',
            'operator-directed'
        ]);
    });

    test('derives canonical maintainer logins strictly from agent IDENTITIES (no neo-* prefix)', () => {
        expect(CANONICAL_MAINTAINER_LOGINS.has('neo-gemini-julia')).toBe(true);
        expect(CANONICAL_MAINTAINER_LOGINS.has('neo-opus-grace')).toBe(true);
        expect(CANONICAL_MAINTAINER_LOGINS.has('neo-opus-4-7')).toBe(true); // formerLogin
        expect(CANONICAL_MAINTAINER_LOGINS.has('neo-gpt')).toBe(true);      // formerLogin
        expect(CANONICAL_MAINTAINER_LOGINS.has('tobiu')).toBe(false);       // human owner
        expect(CANONICAL_MAINTAINER_LOGINS.has('system')).toBe(false);
        expect(CANONICAL_MAINTAINER_LOGINS.has('neo-external-contributor')).toBe(false);
        expect(normalizeLogin('  @Neo-Gemini-Julia ')).toBe('neo-gemini-julia');

        const custom = getCanonicalMaintainerLogins([
            {properties: {accountType: 'agent', githubLogin: '@Seat-A', formerLogins: ['@Legacy-A']}},
            {properties: {accountType: 'human', githubLogin: '@Operator'}}
        ]);
        expect([...custom].sort()).toEqual(['legacy-a', 'seat-a']);
    });

    test('validates structured selfClaimReason and rejects blanket or invalid shapes', () => {
        expect(validateSelfClaimReason(null)).toEqual({present: false, valid: true, normalized: null});
        expect(validateSelfClaimReason(undefined)).toEqual({present: false, valid: true, normalized: null});

        expect(validateSelfClaimReason({
            category: 'blocks-wave',
            detail  : '  Wave 0 baseline contract  '
        })).toEqual({
            present   : true,
            valid     : true,
            normalized: {category: 'blocks-wave', detail: 'Wave 0 baseline contract'}
        });

        for (const bad of [true, 'live-blocker', [], {}, {category: 'other', detail: 'x'}, {category: 'live-blocker', detail: '   '}]) {
            const verdict = validateSelfClaimReason(bad);
            expect(verdict.valid).toBe(false);
            expect(verdict.code).toBe('INVALID_SELF_CLAIM_REASON');
        }
    });

    test('recognizes epic carve-out labels case-insensitively', () => {
        expect(isEpicLabelSet(['epic'])).toBe(true);
        expect(isEpicLabelSet(['bug', 'EPIC'])).toBe(true);
        expect(isEpicLabelSet([{name: 'Epic'}])).toBe(true);
        expect(isEpicLabelSet(['bug', 'ai'])).toBe(false);
    });

    test('evaluates public, private, epic, outsider, unknown-visibility, and prospective cutover rules', () => {
        expect(evaluatePublicSelfClaim({
            assignees: ['rodrigoDearo', 'neo-outside-contributor', 'tobiu'],
            isPrivate: false,
            repo     : 'neomjs/neo'
        })).toMatchObject({allowed: true, persist: false, exemptReason: 'no-new-maintainer-assignee'});

        expect(evaluatePublicSelfClaim({
            assignees: ['neo-gemini-julia'],
            labels   : ['epic'],
            isPrivate: false,
            repo     : 'neomjs/neo'
        })).toMatchObject({allowed: true, persist: false, exemptReason: 'epic'});

        expect(evaluatePublicSelfClaim({
            assignees: ['neo-gemini-julia'],
            labels   : ['bug'],
            isPrivate: true,
            repo     : 'neomjs/neo-stage'
        })).toMatchObject({allowed: true, persist: false, exemptReason: 'private-repo'});

        const publicRefusal = evaluatePublicSelfClaim({
            assignees: ['neo-gemini-julia'],
            labels   : ['bug'],
            isPrivate: false,
            repo     : 'neomjs/neo'
        });
        expect(publicRefusal.allowed).toBe(false);
        expect(publicRefusal.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(publicRefusal.message).toContain('live-blocker');
        expect(publicRefusal.message).toContain('blocks-wave');
        expect(publicRefusal.message).toContain('maintainer-only-surface');
        expect(publicRefusal.message).toContain('operator-directed');

        const unknownRefusal = evaluatePublicSelfClaim({
            assignees: ['neo-gemini-julia'],
            labels   : ['bug'],
            isPrivate: null,
            repo     : 'neomjs/neo'
        });
        expect(unknownRefusal.allowed).toBe(false);
        expect(unknownRefusal.code).toBe('REPO_VISIBILITY_UNKNOWN');

        const unknownWithReason = evaluatePublicSelfClaim({
            assignees      : ['neo-gemini-julia'],
            labels         : ['bug'],
            isPrivate      : null,
            selfClaimReason: {category: 'live-blocker', detail: 'CI red on dev'},
            repo           : 'neomjs/neo'
        });
        expect(unknownWithReason).toMatchObject({
            allowed        : true,
            persist        : true,
            selfClaimReason: {category: 'live-blocker', detail: 'CI red on dev'}
        });

        // Prospective cutover: pre-existing seat stays exempt; newly added seat triggers guard.
        expect(findMaintainerAssignees(['neo-gemini-julia', 'external'], {
            existingAssignees: ['neo-gemini-julia']
        })).toEqual([]);
        expect(findMaintainerAssignees(['neo-gemini-julia', 'neo-opus-grace'], {
            existingAssignees: ['neo-gemini-julia']
        })).toEqual(['neo-opus-grace']);
    });

    test('formats visible GitHub body footer and audit comment without internal shorthand', () => {
        const footer = appendSelfClaimReasonFooter('Issue body.', {
            category: 'maintainer-only-surface',
            detail  : 'MCP github-workflow server contract'
        }, ['neo-gemini-julia']);

        expect(footer).toContain('Issue body.\n\nSelf-claim reason: `maintainer-only-surface` — MCP github-workflow server contract (assignees: `@neo-gemini-julia`)');
        expect(footer).not.toContain('E.1');

        const comment = formatSelfClaimAuditComment(['neo-opus-grace'], {
            category: 'live-blocker',
            detail  : 'dev workflow broken'
        });
        expect(comment).toContain('`[self-claim-reason]`');
        expect(comment).not.toContain('E.1');
        expect(comment).toContain('`@neo-opus-grace`');
        expect(comment).toContain('`live-blocker`');
        expect(comment).toContain('dev workflow broken');
    });

    test('persistSelfClaimAuditComment reports persisted state and returns manual-post warning on failure', async () => {
        const base = {
            issueNumber       : 1,
            matchedMaintainers: ['neo-gemini-julia'],
            selfClaimReason   : {category: 'blocks-wave', detail: 'why'},
            repoFullName      : 'neomjs/neo',
            issueNodeId       : 'I_1'
        };

        const ok = await persistSelfClaimAuditComment({...base, postComment: async () => {}});
        expect(ok).toEqual({persisted: true});

        const missingId = await persistSelfClaimAuditComment({...base, issueNodeId: null, getIssueNodeId: async () => null, postComment: async () => {}});
        expect(missingId.persisted).toBe(false);
        expect(missingId.warning.message).toContain('not persisted');
        expect(missingId.warning.commentBody).toContain('`blocks-wave`');

        const rateLimited = await persistSelfClaimAuditComment({
            ...base,
            postComment: async () => { throw new Error('You have exceeded a secondary rate limit'); }
        });
        expect(rateLimited.persisted).toBe(false);
        expect(rateLimited.warning.error).toContain('secondary rate limit');
        expect(rateLimited.warning.message).toContain('Post it manually');
        expect(rateLimited.warning.commentBody).toContain('`blocks-wave`');
        expect(rateLimited.warning.commentBody).toContain('why');
    });
});
