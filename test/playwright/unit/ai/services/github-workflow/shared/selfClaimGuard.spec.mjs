import fs             from 'node:fs';
import path           from 'node:path';
import {test, expect} from '@playwright/test';
import * as guardMod  from '../../../../../../../ai/services/github-workflow/shared/selfClaimGuard.mjs';
import {
    GOVERNED_SELF_CLAIM_OWNERS,
    SELF_CLAIM_REASON_CATEGORIES,
    appendSelfClaimReasonFooter,
    evaluatePublicSelfClaim,
    evaluatePublicSelfClaimWithRoster,
    findMaintainerAssignees,
    findNewAssignees,
    formatSelfClaimAuditComment,
    isEpicLabelSet,
    isGovernedSelfClaimRepo,
    normalizeLogin,
    persistSelfClaimAuditComment,
    validateSelfClaimReason
} from '../../../../../../../ai/services/github-workflow/shared/selfClaimGuard.mjs';

const REPO_ROOT     = path.resolve(import.meta.dirname, '../../../../../../..');
const SAMPLE_ROSTER = new Set(['acme-alpha', 'acme-old', 'acme-beta']);

test.describe('ai/services/github-workflow/shared/selfClaimGuard', () => {
    test('does not import identityRoots.mjs or export a static CANONICAL_MAINTAINER_LOGINS roster', () => {
        const source = fs.readFileSync(
            path.join(REPO_ROOT, 'ai/services/github-workflow/shared/selfClaimGuard.mjs'),
            'utf8'
        );

        expect(source).not.toMatch(/from\s+['"][^'"]*identityRoots(?:\.mjs)?['"]/);
        expect(source).not.toMatch(/\bIDENTITIES\b/);
        expect('CANONICAL_MAINTAINER_LOGINS' in guardMod).toBe(false);
    });

    test('exposes exact E.1 selfClaimReason categories and governed neomjs owner border', () => {
        expect(SELF_CLAIM_REASON_CATEGORIES).toEqual([
            'live-blocker',
            'blocks-wave',
            'maintainer-only-surface',
            'operator-directed'
        ]);

        expect(Object.isFrozen(GOVERNED_SELF_CLAIM_OWNERS)).toBe(true);
        expect(GOVERNED_SELF_CLAIM_OWNERS).toEqual(['neomjs']);

        expect(isGovernedSelfClaimRepo('neomjs/neo')).toBe(true);
        expect(isGovernedSelfClaimRepo('NEOMJS/neo-agent-brain')).toBe(true);
        expect(isGovernedSelfClaimRepo('  NeoMJS / devindex ')).toBe(true);
        expect(isGovernedSelfClaimRepo('acme/app')).toBe(false);
        expect(isGovernedSelfClaimRepo('acme/neomjs')).toBe(false);
        expect(isGovernedSelfClaimRepo('neomjs-fork/neo')).toBe(false);
        expect(isGovernedSelfClaimRepo('constructor/app')).toBe(false);
        expect(isGovernedSelfClaimRepo('neomjs')).toBe(false);
        expect(isGovernedSelfClaimRepo('neomjs/')).toBe(false);
        expect(isGovernedSelfClaimRepo('/neo')).toBe(false);
        expect(isGovernedSelfClaimRepo('neomjs/neo/extra')).toBe(false);
        expect(isGovernedSelfClaimRepo('')).toBe(false);
        expect(isGovernedSelfClaimRepo(null)).toBe(false);
        expect(isGovernedSelfClaimRepo(undefined)).toBe(false);
        expect(isGovernedSelfClaimRepo('acme/app', ['acme'])).toBe(true);
        expect(isGovernedSelfClaimRepo('acme/app', new Set(['ACME']))).toBe(true);
        expect(isGovernedSelfClaimRepo('neomjs/neo', [])).toBe(false);
    });

    test('normalizes logins, extracts new assignees, and matches only against the supplied plane roster', () => {
        expect(normalizeLogin('  @Acme-Alpha ')).toBe('acme-alpha');
        expect(findNewAssignees(['@Acme-Alpha', 'acme-alpha', 'rodrigoDearo'], {
            existingAssignees: ['acme-alpha']
        })).toEqual(['rodrigoDearo']);

        expect(findMaintainerAssignees(['@Acme-Alpha', 'acme-old', 'acme-owner', 'neo-gemini-julia'], {
            maintainerLogins: SAMPLE_ROSTER
        })).toEqual(['@Acme-Alpha', 'acme-old']);

        expect(findMaintainerAssignees(['acme-alpha'], {
            existingAssignees: ['acme-alpha'],
            maintainerLogins : SAMPLE_ROSTER
        })).toEqual([]);

        expect(findMaintainerAssignees(['acme-alpha', 'acme-beta'], {
            existingAssignees: ['acme-alpha'],
            maintainerLogins : SAMPLE_ROSTER
        })).toEqual(['acme-beta']);

        expect(findMaintainerAssignees(['acme-alpha'], {maintainerLogins: null})).toEqual([]);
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

    test('evaluates public, private, epic, outsider, unmanaged-owner, unknown-visibility, and prospective cutover rules', () => {
        expect(evaluatePublicSelfClaim({
            assignees       : ['rodrigoDearo', 'acme-owner', 'neo-gemini-julia'],
            isPrivate       : false,
            repo            : 'neomjs/neo',
            maintainerLogins: SAMPLE_ROSTER
        })).toMatchObject({allowed: true, persist: false, exemptReason: 'no-new-maintainer-assignee'});

        expect(evaluatePublicSelfClaim({
            assignees       : ['acme-alpha'],
            labels          : ['epic'],
            isPrivate       : false,
            repo            : 'neomjs/neo',
            maintainerLogins: SAMPLE_ROSTER
        })).toMatchObject({allowed: true, persist: false, exemptReason: 'epic'});

        expect(evaluatePublicSelfClaim({
            assignees       : ['acme-alpha'],
            labels          : ['bug'],
            isPrivate       : true,
            repo            : 'neomjs/neo-stage',
            maintainerLogins: SAMPLE_ROSTER
        })).toMatchObject({allowed: true, persist: false, exemptReason: 'private-repo'});

        // Unmanaged owner (acme/app) is free whether Memory Core roster is supplied or unavailable, and regardless of visibility
        for (const [assignees, maintainerLogins, isPrivate] of [
            [['acme-alpha'], SAMPLE_ROSTER, false],
            [['acme-alpha'], null, false],
            [['acme-owner'], null, false],
            [['acme-alpha'], null, null]
        ]) {
            expect(evaluatePublicSelfClaim({
                assignees,
                labels: ['bug'],
                isPrivate,
                repo  : 'acme/app',
                maintainerLogins
            })).toEqual({allowed: true, persist: false, exemptReason: 'unmanaged-owner', matchedMaintainers: []});
        }

        const publicRefusal = evaluatePublicSelfClaim({
            assignees       : ['acme-alpha'],
            labels          : ['bug'],
            isPrivate       : false,
            repo            : 'NEOMJS/neo-agent-brain',
            maintainerLogins: SAMPLE_ROSTER
        });
        expect(publicRefusal.allowed).toBe(false);
        expect(publicRefusal.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(publicRefusal.message).toContain('live-blocker');
        expect(publicRefusal.message).toContain('blocks-wave');
        expect(publicRefusal.message).toContain('maintainer-only-surface');
        expect(publicRefusal.message).toContain('operator-directed');

        const unknownRefusal = evaluatePublicSelfClaim({
            assignees       : ['acme-old'],
            labels          : ['bug'],
            isPrivate       : null,
            repo            : 'neomjs/neo',
            maintainerLogins: SAMPLE_ROSTER
        });
        expect(unknownRefusal.allowed).toBe(false);
        expect(unknownRefusal.code).toBe('REPO_VISIBILITY_UNKNOWN');

        const unknownWithReason = evaluatePublicSelfClaim({
            assignees       : ['acme-alpha'],
            labels          : ['bug'],
            isPrivate       : null,
            selfClaimReason : {category: 'live-blocker', detail: 'CI red on dev'},
            repo            : 'neomjs/neo',
            maintainerLogins: SAMPLE_ROSTER
        });
        expect(unknownWithReason).toMatchObject({
            allowed        : true,
            persist        : true,
            selfClaimReason: {category: 'live-blocker', detail: 'CI red on dev'}
        });
    });

    test('evaluatePublicSelfClaimWithRoster enforces the governed neomjs owner border, short-circuits exempt paths with zero roster reads, and handles outages symmetrically', async () => {
        let   reads                = 0;
        const readMaintainerLogins = async () => {
            reads++;
            return SAMPLE_ROSTER;
        };

        // 1. Short-circuits before roster read: invalid reason, empty assignees, pre-existing only, unmanaged owner, epic, private
        const invalidRes = await evaluatePublicSelfClaimWithRoster({
            assignees      : ['acme-alpha'],
            isPrivate      : false,
            repo           : 'neomjs/neo',
            selfClaimReason: {category: 'invalid', detail: 'nope'}
        }, {readMaintainerLogins});
        expect(invalidRes.code).toBe('INVALID_SELF_CLAIM_REASON');

        const emptyRes = await evaluatePublicSelfClaimWithRoster({
            assignees: [],
            isPrivate: false,
            repo     : 'neomjs/neo'
        }, {readMaintainerLogins});
        expect(emptyRes).toMatchObject({allowed: true, persist: false, exemptReason: 'no-new-maintainer-assignee'});

        const existingOnlyRes = await evaluatePublicSelfClaimWithRoster({
            assignees        : ['acme-alpha'],
            existingAssignees: ['acme-alpha'],
            isPrivate        : false,
            repo             : 'neomjs/neo'
        }, {readMaintainerLogins});
        expect(existingOnlyRes).toMatchObject({allowed: true, persist: false, exemptReason: 'no-new-maintainer-assignee'});

        const epicRes = await evaluatePublicSelfClaimWithRoster({
            assignees: ['acme-alpha'],
            labels   : ['epic'],
            isPrivate: false,
            repo     : 'neomjs/neo'
        }, {readMaintainerLogins});
        expect(epicRes).toMatchObject({allowed: true, persist: false, exemptReason: 'epic'});

        const privateRes = await evaluatePublicSelfClaimWithRoster({
            assignees: ['acme-alpha'],
            labels   : ['bug'],
            isPrivate: true,
            repo     : 'neomjs/neo-stage'
        }, {readMaintainerLogins});
        expect(privateRes).toMatchObject({allowed: true, persist: false, exemptReason: 'private-repo'});

        // Unmanaged owner (acme/app): agent with MC on, agent with MC off, human with MC off -> all allowed with 0 roster reads
        const foreignAgentMcOn = await evaluatePublicSelfClaimWithRoster({
            assignees: ['acme-alpha'],
            labels   : ['bug'],
            isPrivate: false,
            repo     : 'acme/app'
        }, {readMaintainerLogins});
        expect(foreignAgentMcOn).toEqual({allowed: true, persist: false, exemptReason: 'unmanaged-owner', matchedMaintainers: []});

        for (const [assignees, deps] of [
            [['acme-alpha'], {}],
            [['acme-alpha'], {readMaintainerLogins: async () => null}],
            [['acme-owner'], {}],
            [['acme-owner'], {readMaintainerLogins: async () => null}]
        ]) {
            const res = await evaluatePublicSelfClaimWithRoster({
                assignees,
                labels   : ['bug'],
                isPrivate: false,
                repo     : 'acme/app'
            }, deps);
            expect(res).toEqual({allowed: true, persist: false, exemptReason: 'unmanaged-owner', matchedMaintainers: []});
        }

        expect(reads).toBe(0);

        // 2. Governed public non-epic with new assignees calls readMaintainerLogins and guards plane-supplied roster seats
        //    Caller-supplied governedOwners option must never bypass the internal dependency seam.
        const guardedRes = await evaluatePublicSelfClaimWithRoster({
            assignees     : ['acme-alpha'],
            labels        : ['bug'],
            isPrivate     : false,
            repo          : 'neomjs/neo',
            governedOwners: []
        }, {readMaintainerLogins});
        expect(guardedRes.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(reads).toBe(1);

        // 3. Unavailable roster on governed public repo (missing, throwing, null, non-Set) refuses unreasoned and admits reasoned claims
        for (const deps of [
            {},
            {readMaintainerLogins: async () => null},
            {readMaintainerLogins: async () => { throw new Error('MC offline'); }},
            {readMaintainerLogins: async () => ['acme-alpha']}
        ]) {
            const refused = await evaluatePublicSelfClaimWithRoster({
                assignees       : ['acme-alpha'],
                labels          : ['bug'],
                isPrivate       : false,
                repo            : 'neomjs/neo',
                maintainerLogins: new Set() // Caller-supplied option must never bypass internal dependency seam
            }, deps);
            expect(refused).toMatchObject({
                allowed: false,
                error  : 'Maintainer Roster Unavailable',
                code   : 'MAINTAINER_ROSTER_UNAVAILABLE'
            });

            const admitted = await evaluatePublicSelfClaimWithRoster({
                assignees      : ['acme-alpha'],
                labels         : ['bug'],
                isPrivate      : false,
                repo           : 'neomjs/neo',
                selfClaimReason: {category: 'live-blocker', detail: 'Memory Core offline during incident'}
            }, deps);
            expect(admitted).toMatchObject({
                allowed           : true,
                persist           : true,
                rosterUnavailable : true,
                matchedMaintainers: ['acme-alpha'],
                selfClaimReason   : {category: 'live-blocker', detail: 'Memory Core offline during incident'}
            });
        }
    });

    test('formats visible GitHub body footer and audit comment without internal shorthand', () => {
        const footer = appendSelfClaimReasonFooter('Issue body.', {
            category: 'maintainer-only-surface',
            detail  : 'MCP github-workflow server contract'
        }, ['acme-alpha']);

        expect(footer).toContain('Issue body.\n\nSelf-claim reason: `maintainer-only-surface` — MCP github-workflow server contract (assignees: `@acme-alpha`)');
        expect(footer).not.toContain('E.1');

        const comment = formatSelfClaimAuditComment(['acme-beta'], {
            category: 'live-blocker',
            detail  : 'dev workflow broken'
        });
        expect(comment).toContain('`[self-claim-reason]`');
        expect(comment).not.toContain('E.1');
        expect(comment).toContain('`@acme-beta`');
        expect(comment).toContain('`live-blocker`');
        expect(comment).toContain('dev workflow broken');
    });

    test('persistSelfClaimAuditComment reports persisted state and returns manual-post warning on failure', async () => {
        const base = {
            issueNumber       : 1,
            matchedMaintainers: ['acme-alpha'],
            selfClaimReason   : {category: 'blocks-wave', detail: 'why'},
            repoFullName      : 'acme/app',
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
