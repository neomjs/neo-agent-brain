import {test, expect} from '@playwright/test';
import {spawnSync}    from 'node:child_process';
import Neo            from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';

import {
    getCoreSwarmAgentFamilies,
    groupReviewsByFamily,
    parseSelfIdLogin,
    resolveAgentIdentityAlias,
    resolveAuthorFamily,
    resolveAuthorFamilyFromLogins,
    resolveCrossFamilyVerdict,
    resolveFormerLoginMentions,
    resolveResidentFamily,
    resolveReviewerFamily
} from '../../../../../../ai/services/graph/agentFamilyResolution.mjs';
import {IDENTITIES}                                               from '../../../../../../ai/graph/identityRoots.mjs';
import {migrateResident}                                          from '../../../../../../ai/graph/identityRootsMigration.mjs';
import {identityFamilyComparisonKey, isIdentityPublicationFamily} from '../../../../../../ai/services/shared/identityPublicationOperation.mjs';

/**
 * Compatibility coverage for legacy family readers while admitted-source consumers migrate.
 * These readers preserve the hydration-first map; the checked-in family field remains the
 * reviewed founding input rather than a field an era backfill may silently retire.
 */
test.describe('ai/services/graph/agentFamilyResolution — hydration-index family reads', () => {
    test('the reviewed founding catalog contains no distinct labels with the same comparison key', () => {
        const labels = IDENTITIES.filter(row => row.type === 'AgentIdentity' && row.properties?.accountType === 'agent')
            .map(row => row.properties.modelFamily), known = new Map();
        expect(labels.length).toBeGreaterThan(0);
        for (const label of labels) {
            expect(isIdentityPublicationFamily(label)).toBe(true);
            const key = identityFamilyComparisonKey(label);
            if (known.has(key)) expect(label).toBe(known.get(key));
            else known.set(key, label);
        }
    });
    test('#17702 pure consumers import without bootstrapping Neo or AiConfig', () => {
        const child = spawnSync(process.execPath, ['--input-type=module', '--eval', [
            'await import("./ai/services/graph/agentFamilyResolution.mjs");',
            'await import("./ai/scripts/lifecycle/revalidationSweep.mjs");',
            'process.stdout.write("IMPORT_SAFE");'
        ].join(' ')], {
            cwd     : process.cwd(),
            encoding: 'utf8'
        });

        expect(child.status, child.stderr).toBe(0);
        expect(child.stdout).toBe('IMPORT_SAFE')
    });

    test('#17702 runtime owners inject drift warnings without changing family verdicts', () => {
        const
            families = {'neo-gpt-emmy': 'gpt', 'neo-opus-grace': 'claude'},
            warnings = [],
            options  = {warn: message => warnings.push(message)};

        expect(resolveAuthorFamilyFromLogins({
            selfIdLogin: 'neo-gpt-emmy',
            openerLogin: 'neo-opus-grace'
        }, families, options)).toBe('gpt');
        expect(resolveAuthorFamily({
            number: 17702,
            author: {login: 'neo-opus-grace'},
            body  : 'Authored by Emmy (GPT-5.6 Sol Ultra, Codex). Session test.'
        }, families, options)).toBe('gpt');

        expect(warnings).toHaveLength(2);
        expect(warnings[0]).toContain('author identity drift');
        expect(warnings[1]).toContain('PR #17702');

        const originalWarn = console.warn, fallbackWarnings = [];

        console.warn = message => fallbackWarnings.push(message);

        try {
            expect(resolveAuthorFamilyFromLogins({
                selfIdLogin: 'neo-gpt-emmy',
                openerLogin: 'neo-opus-grace'
            }, families, {warn: () => { throw new Error('broken sink') }})).toBe('gpt')
        } finally {
            console.warn = originalWarn
        }

        expect(fallbackWarnings).toHaveLength(1)
    });

    test('REGRESSION AC: the login-to-family map is IDENTICAL to the flat-property derivation', () => {
        const flatDerived = Object.fromEntries(
            IDENTITIES
                .filter(identity =>
                    identity.type === 'AgentIdentity' &&
                    identity.properties?.accountType === 'agent' &&
                    identity.properties?.githubLogin &&
                    identity.properties?.modelFamily
                )
                .map(identity => [identity.properties.githubLogin.replace(/^@/, ''), identity.properties.modelFamily])
        );

        expect(getCoreSwarmAgentFamilies()).toEqual(flatDerived);
    });

    test('the index path is LOAD-BEARING: a designated resident resolves without its flat property', () => {
        // Strip the flat field from a real pre-epoch resident: the era chain alone must resolve.
        const real     = IDENTITIES.find(identity => identity.id === '@neo-opus-vega'),
              stripped = {...real, properties: {...real.properties}};

        delete stripped.properties.modelFamily;

        expect(real.properties.modelFamily).toBe('claude');
        expect(resolveResidentFamily(stripped)).toBe('claude');
    });

    test('the legacy fallback boundary: a migration-refused resident reads the recorded founding property', () => {
        // Post-epoch residents are refused by migrateResident BY DESIGN (first era is
        // observation-owned). Legacy readers retain the recorded founding field until their
        // admitted-source replacement; this test does not authorize retroactive era seeding.
        const postEpoch = IDENTITIES.filter(identity =>
            identity.properties?.accountType === 'agent' &&
            !migrateResident(identity).valid
        );

        for (const identity of postEpoch) {
            expect(resolveResidentFamily(identity)).toBe(identity.properties.modelFamily);
        }

        // Pin today's exact fallback population so silent growth (or the retirement moment)
        // surfaces as a conscious spec update, never an invisible behavior change.
        expect(postEpoch.map(identity => identity.id)).toEqual([
            '@neo-gemini-maryam', '@neo-gpt-emmy', '@neo-gpt-sophie', '@neo-kimi-phoebe', '@neo-kimi-iris',
            // Provisioned 2026-08-22 ahead of first boot. Its `modelFamily` is 'unknown' rather than
            // a vendor, so this arm additionally witnesses that the flat-field fallback carries an
            // unresolved family unchanged — it must never resolve to a guessed lab.
            '@neo-preview'
        ]);
    });

    test('every current index-path resolution agrees with the recorded founding property', () => {
        for (const identity of IDENTITIES.filter(i => i.properties?.accountType === 'agent')) {
            const migrated = migrateResident(identity);

            if (migrated.valid) {
                expect(resolveResidentFamily(identity)).toBe(identity.properties.modelFamily);
            }
        }
    });

    test('an unresolvable entry yields undefined and is excluded from the family map', () => {
        expect(resolveResidentFamily({properties: {accountType: 'agent'}})).toBeUndefined();
        expect(resolveResidentFamily(null)).toBeUndefined();
        expect(Object.values(getCoreSwarmAgentFamilies())).not.toContain(undefined);
    });
});

/**
 * Reviewer-side family resolution: the seam a per-family review budget spends against.
 *
 * The budget's unit is the FAMILY, so the question "which family does this review spend?" has to be
 * answerable, and — more importantly — has to be answerable as UNANSWERED. A resolver that returns
 * `undefined` for both "not a Neo agent" and "no login at all" hands the caller one value for two
 * situations that demand opposite handling, and the caller then picks whichever branch reads more
 * naturally. That is how an unrostered reviewer ends up spending nobody's budget and reviewing
 * without limit.
 */
test.describe('ai/services/graph/agentFamilyResolution — reviewer-side budget classification', () => {
    const families = {'neo-opus-grace': 'claude', 'neo-gpt-emmy': 'gpt', 'neo-kimi-phoebe': 'kimi'};
    const review   = login => ({author: {login}});

    test('a rostered reviewer resolves to the family whose budget the review spends', () => {
        expect(resolveReviewerFamily(review('neo-gpt-emmy'), families))
            .toEqual({classified: true, family: 'gpt', login: 'neo-gpt-emmy'});

        // The `@`-prefixed spelling is the A2A/identity form and reaches this seam through more than
        // one caller, so it resolves rather than reading as a stranger.
        expect(resolveReviewerFamily(review('@neo-gpt-emmy'), families).family).toBe('gpt');
    });

    test('an unrostered login is UNCLASSIFIED, and says so distinguishably from having no login', () => {
        // Both refuse, and both must remain legible: a human contributor is a real reviewer whose
        // family is unknown; a payload with no author is a broken record. The caller fails closed on
        // each, but an operator debugging them needs to know which one happened.
        const stranger = resolveReviewerFamily(review('some-human-contributor'), families);
        const headless = resolveReviewerFamily({}, families);

        expect(stranger).toEqual({classified: false, family: null, login: 'some-human-contributor'});
        expect(headless).toEqual({classified: false, family: null, login: null});
        expect(stranger.login, 'the refusal still names who it refused').not.toBe(headless.login);
    });

    test('a renamed handle does not silently inherit its old family', () => {
        // The failure this guards: a login that USED to be rostered keeps spending a family budget
        // after the roster moved on, because the resolver matched a name rather than the registry.
        // Absence from the map is the whole verdict — there is no fuzzy or prefix fallback.
        expect(resolveReviewerFamily(review('neo-opus-4-7'), families).classified).toBe(false);
        expect(resolveReviewerFamily(review('neo-gpt-emmy-old'), families).classified).toBe(false);
    });

    test('the counting unit is the FAMILY, so two identities of one family are one spender', () => {
        // Otherwise a family buys extra rounds by rotating seats, which is the exact loophole a
        // per-family budget exists to close.
        const {byFamily, unclassified} = groupReviewsByFamily([
            review('neo-gpt-emmy'), review('neo-gpt-emmy'), review('neo-kimi-phoebe')
        ], {...families, 'neo-gpt': 'gpt'});

        expect(byFamily).toEqual({gpt: 2, kimi: 1});
        expect(unclassified).toEqual([]);
    });

    test('unclassified reviews are reported separately, never dropped and never pooled', () => {
        // Dropping them lets an unrostered login review without limit; pooling them under one
        // placeholder makes two unrelated strangers share a budget. Neither is a decision this
        // function may take silently, so it hands both facts to the admission point.
        const {byFamily, unclassified} = groupReviewsByFamily([
            review('neo-opus-grace'), review('stranger-one'), review('stranger-two')
        ], families);

        expect(byFamily).toEqual({claude: 1});
        expect(unclassified).toEqual([{login: 'stranger-one'}, {login: 'stranger-two'}]);
    });

    test('the live roster resolves every named maintainer — the map is not empty by construction', () => {
        // The non-vacuity control. Every assertion above uses a hand-built map, so all of them would
        // still pass against a registry that resolved nobody. This one drives the real one.
        const live = getCoreSwarmAgentFamilies();

        expect(resolveReviewerFamily(review('neo-opus-grace'),   live).family).toBe('claude');
        expect(resolveReviewerFamily(review('neo-fable-clio'),   live).family, 'fable is claude').toBe('claude');
        expect(resolveReviewerFamily(review('neo-gemini-maryam'),live).family).toBe('gemini');
        expect(resolveReviewerFamily(review('neo-gpt-emmy'),     live).family).toBe('gpt');
        expect(resolveReviewerFamily(review('neo-kimi-phoebe'),  live).family).toBe('kimi');
    });
});

test.describe('ai/services/graph/agentFamilyResolution — formerLogins alias & mention resolution (#1190)', () => {
    test('#1190 resolveAgentIdentityAlias resolves former logins and returns null for current or unknown handles', () => {
        expect(resolveAgentIdentityAlias('@neo-fable')).toEqual({
            id          : '@neo-fable-mnemosyne',
            githubLogin : 'neo-fable-mnemosyne',
            displayName : 'Mnemosyne',
            formerLogin : '@neo-fable',
            formerLogins: ['@neo-fable'],
            notice      : '@neo-fable resolved to @neo-fable-mnemosyne (Mnemosyne)'
        });
        expect(resolveAgentIdentityAlias('neo-gpt')).toEqual({
            id          : '@neo-gpt-euclid',
            githubLogin : 'neo-gpt-euclid',
            displayName : 'Euclid',
            formerLogin : '@neo-gpt',
            formerLogins: ['@neo-gpt'],
            notice      : '@neo-gpt resolved to @neo-gpt-euclid (Euclid)'
        });
        expect(resolveAgentIdentityAlias('AGENT:@neo-gemini-pro')).toMatchObject({
            id         : '@neo-gemini-julia',
            githubLogin: 'neo-gemini-julia',
            displayName: 'Julia',
            formerLogin: '@neo-gemini-pro'
        });
        expect(resolveAgentIdentityAlias('@neo-fable-mnemosyne')).toBeNull();
        expect(resolveAgentIdentityAlias('@stranger-handle')).toBeNull();
    });

    test('#1190 resolveFormerLoginMentions expands @-prefixed whole-token former handles and ignores sibling prefixes, emails, paths, or bare Fleet ids', () => {
        const resolved = resolveFormerLoginMentions('What did @neo-fable and @neo-gpt build with @neo-gpt-emmy and neo-fable@neomjs.com?');

        expect(resolved.aliases.map(a => ({formerLogin: a.formerLogin, id: a.id, displayName: a.displayName}))).toEqual([
            {formerLogin: '@neo-fable', id: '@neo-fable-mnemosyne', displayName: 'Mnemosyne'},
            {formerLogin: '@neo-gpt',   id: '@neo-gpt-euclid',      displayName: 'Euclid'}
        ]);
        expect(resolved.expandedQuery).toContain('@neo-fable-mnemosyne Mnemosyne');
        expect(resolved.expandedQuery).toContain('@neo-gpt-euclid Euclid');
        expect(resolved.notice).toBe('Identity alias resolution: @neo-fable resolves to @neo-fable-mnemosyne (Mnemosyne); @neo-gpt resolves to @neo-gpt-euclid (Euclid).');

        for (const nonMention of [
            'Ask @neo-gpt-emmy or email neo-fable@neomjs.com',
            'the seat folder ~/.neo-ai/agents/neo-fable/memory',
            'registry id neo-fable beside githubUsername neo-fable-mnemosyne'
        ]) {
            const unchanged = resolveFormerLoginMentions(nonMention);
            expect(unchanged.aliases, nonMention).toEqual([]);
            expect(unchanged.expandedQuery, nonMention).toBe(nonMention);
            expect(unchanged.notice, nonMention).toBeNull();
        }
    });

    test('#1190 resolveAuthorFamily resolves legacy Authored by … @former-handle self-identification lines', () => {
        const live = getCoreSwarmAgentFamilies();

        expect(resolveAuthorFamily({
            number: 1190,
            author: {login: 'neo-fable-mnemosyne'},
            body  : 'Authored by Mnemosyne (Claude Fable 5.1, Claude Code) @neo-fable. Session test.'
        }, live)).toBe('claude');
    });
});


test.describe('ai/services/graph/agentFamilyResolution — own-entry authority', () => {
    const keys   = ['constructor', 'toString', '__proto__'];
    const review = login => ({author: {login}});

    test('inherited names are not reviewers or authors', () => {
        for (const login of [...keys, 'inherited-agent']) {
            const families = Object.create({'inherited-agent': 'claude'});

            expect(resolveReviewerFamily(review(login), families))
                .toEqual({classified: false, family: null, login});
            expect(resolveAuthorFamilyFromLogins({selfIdLogin: login}, families)).toBeUndefined();
            expect(resolveAuthorFamilyFromLogins({openerLogin: login}, families)).toBeUndefined();
            expect(resolveAuthorFamily({author: {login}}, families)).toBeUndefined();
            expect(resolveAuthorFamily({body: `Authored by @${login}`}, families)).toBeUndefined();
        }
    });

    test('an inherited self-id cannot displace a registered opener', () => {
        const families = Object.assign(Object.create({'inherited-agent': 'claude'}), {opener: 'gpt'});

        for (const selfIdLogin of ['constructor', 'inherited-agent']) {
            expect(resolveAuthorFamilyFromLogins({selfIdLogin, openerLogin: 'opener'}, families))
                .toBe('gpt');
            expect(resolveAuthorFamily({
                body: `Authored by @${selfIdLogin}`, author: {login: 'opener'}
            }, families)).toBe('gpt');
        }
    });

    test('unregistered prototype-named social authors do not parse as logins', () => {
        for (const name of keys) {
            expect(parseSelfIdLogin(`Authored by ${name} (probe)`)).toBeNull();
        }

        expect(parseSelfIdLogin('Authored by Sophie (probe)')).toBe('neo-gpt-sophie');
        expect(parseSelfIdLogin('Authored by Maryam (probe)')).toBe('neo-gemini-maryam');
    });

    test('explicit own login and family values keep their exact identity', () => {
        for (const family of [...keys, 'New Lab ', 'unknown']) {
            const families = Object.fromEntries(keys.map(login => [login, family]));

            for (const login of keys) {
                expect(resolveReviewerFamily(review(`@${login}`), families))
                    .toEqual({classified: true, family, login: `@${login}`});
                expect(resolveAuthorFamilyFromLogins({selfIdLogin: login}, families)).toBe(family);
                expect(resolveAuthorFamily({author: {login}}, families)).toBe(family);
            }
        }
    });

    test('exact family counts remain numeric, including absent and empty populations', () => {
        const values                   = [...keys, 'New Lab ', 'unknown'];
        const families                 = Object.fromEntries(values.map((family, i) => [`agent-${i}`, family]));
        const reviews                  = Object.keys(families).flatMap(login => [review(login), review(login)]);
        const expected                 = Object.fromEntries(values.map(family => [family, 2]));
        const {byFamily, unclassified} = groupReviewsByFamily(reviews, families);
        const empty                    = groupReviewsByFamily([], families).byFamily;

        expect(unclassified).toEqual([]);
        expect(Object.entries(byFamily)).toEqual(Object.entries(expected));
        expect(JSON.parse(JSON.stringify(byFamily))).toEqual(expected);

        for (const family of values) {
            expect(byFamily[family]).toBe(2);
            expect(empty[family]).toBeUndefined();
        }

        expect(byFamily.valueOf).toBeUndefined();
        expect(JSON.stringify(empty)).toBe('{}');
    });

    test('inherited approvers cannot establish cross-family coverage', () => {
        const families = Object.assign(Object.create({'inherited-agent': 'claude'}), {
            author: 'gpt', peer: 'unknown'
        });
        const pr = {
            author : {login: 'author'},
            reviews: [...keys, 'inherited-agent'].map(login => ({...review(login), state: 'APPROVED'}))
        };

        expect(resolveCrossFamilyVerdict(pr, families)).toMatchObject({
            authorFamily         : 'gpt',
            approvingFamilies    : [],
            unclassifiedApprovers: [...keys, 'inherited-agent'],
            crossFamily          : false
        });
        expect(resolveCrossFamilyVerdict({
            ...pr, reviews: [{...review('peer'), state: 'APPROVED'}]
        }, families).crossFamily).toBe(true);
    });
});

/**
 * An outside author's family is the one the pull request names (operator ruling, 2026-11-14). The
 * roster here is explicit so each arm reads as the family table it relies on.
 */
test.describe('ai/services/graph/agentFamilyResolution — outside authors', () => {
    const families       = {'seat-claude': 'claude', 'seat-gpt': 'gpt'};
    const approvedBy     = (...logins) => logins.map(login => ({state: 'APPROVED', author: {login}}));
    const approvedOnHead = (oid, ...logins) => logins.map(login => ({state: 'APPROVED', author: {login}, commit: {oid}}));
    const OUTSIDE_HEAD   = 'a'.repeat(40);
    const outsidePr      = overrides => ({
        author           : {login: 'outside-dev'},
        authorAssociation: 'CONTRIBUTOR',
        headRefOid       : OUTSIDE_HEAD,
        commits          : [{oid: OUTSIDE_HEAD, author: {login: 'outside-dev'}, committer: {login: 'outside-dev'}, parents: {totalCount: 1, oids: ['0'.repeat(40)]}}],
        commitsComplete  : true,
        body             : 'Resolves #1\n\nAuthored by Jo, assisted by Claude Opus 5.5 (Claude Code).',
        ...overrides
    });

    test('a Claude-named outside pull request needs an approver from another family', () => {
        expect(resolveCrossFamilyVerdict(outsidePr({reviews: approvedBy('seat-claude')}), families)).toMatchObject({
            authorFamily: 'claude', authorFamilies: ['claude'], outside: true, approvingFamilies: ['claude'], crossFamily: false
        });
        expect(resolveCrossFamilyVerdict(outsidePr({reviews: approvedBy('seat-claude', 'seat-gpt')}), families).crossFamily).toBe(true)
    });

    test('a pull request naming two families needs a third, and a commit trailer counts', () => {
        const pr = outsidePr({
            commitMessages: ['feat: x\n\nCo-authored-by: Codex <codex@openai.com>'],
            reviews       : approvedBy('seat-claude', 'seat-gpt')
        });

        expect(resolveCrossFamilyVerdict(pr, families)).toMatchObject({authorFamilies: ['claude', 'gpt'], crossFamily: false})
    });

    test('a caller\'s derived families win over re-reading the body', () => {
        const pr = outsidePr({disclosedFamilies: ['gpt'], reviews: approvedBy('seat-claude')});

        expect(resolveCrossFamilyVerdict(pr, families)).toMatchObject({authorFamilies: ['gpt'], crossFamily: true})
    });

    test('an outside pull request that names no model reports no verdict, marked outside', () => {
        const pr = outsidePr({body: 'Resolves #1\n\nA plain description.', reviews: approvedBy('seat-claude')});

        expect(resolveCrossFamilyVerdict(pr, families)).toMatchObject({authorFamily: null, authorFamilies: [], outside: true, crossFamily: null})
    });

    test('unread commits degrade a cross-family pass to no verdict and leave a same-family miss standing', () => {
        const unread = {disclosedFamilies: ['claude'], disclosureTruncated: true};

        expect(resolveCrossFamilyVerdict(outsidePr({...unread, reviews: approvedBy('seat-gpt')}), families))
            .toMatchObject({authorFamilies: ['claude'], disclosureTruncated: true, crossFamily: null});
        expect(resolveCrossFamilyVerdict(outsidePr({...unread, reviews: approvedBy('seat-claude')}), families).crossFamily).toBe(false);
        // a member's family is its seat's, so its commits are never read for one
        expect(resolveCrossFamilyVerdict(outsidePr({...unread, authorAssociation: 'MEMBER', reviews: approvedBy('seat-gpt')}), families))
            .toMatchObject({outside: false, disclosureTruncated: false})
    });

    test('a member, or a caller that passes no association, never reads the body for a family', () => {
        for (const authorAssociation of ['MEMBER', 'OWNER', 'COLLABORATOR', undefined]) {
            const verdict = resolveCrossFamilyVerdict(outsidePr({authorAssociation, reviews: approvedBy('seat-claude')}), families);

            expect(verdict, String(authorAssociation)).toMatchObject({authorFamilies: [], outside: false, crossFamily: null})
        }
    });

    test('a rostered author keeps its own family whatever its body names', () => {
        const pr = {author: {login: 'seat-gpt'}, authorAssociation: 'CONTRIBUTOR', body: 'Generated with Claude Code.', reviews: approvedBy('seat-claude')};

        expect(resolveCrossFamilyVerdict(pr, families)).toMatchObject({authorFamilies: ['gpt'], outside: false, crossFamily: true})
    });

    test('maintainer content repair excludes repairing seat, resolves former login aliases, and leaves benign maintenance clear (#1765)', () => {
        const
            OID_1         = '1'.repeat(40),
            OID_2         = '2'.repeat(40),
            OID_3         = '3'.repeat(40),
            BASE          = 'b'.repeat(40),
            aliasFamilies = {'seat-claude': 'claude', 'seat-gpt': 'gpt', 'neo-gemini-julia': 'gemini'},
            contentDiff   = {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-a\n+b'}]};

        // AC-1 & AC-4: Former alias `neo-gemini-pro` resolves to `neo-gemini-julia` (gemini), excluding both `neo-gemini-pro` and `neo-gemini-julia` approvals
        const aliasRepaired = outsidePr({
            body             : 'Plain outside PR.',
            headRefOid       : OID_2,
            commitsTotalCount: 2,
            commits          : [
                {oid: OID_1, author: {login: 'outside-dev'}, committer: {login: 'outside-dev'}, parents: {totalCount: 1, oids: [BASE]}},
                {oid: OID_2, author: {login: 'neo-gemini-pro'}, committer: {login: 'neo-gemini-pro'}, parents: {totalCount: 1, oids: [OID_1]}, diffEvidence: contentDiff}
            ],
            reviews: approvedOnHead(OID_2, 'neo-gemini-julia')
        });
        expect(resolveCrossFamilyVerdict(aliasRepaired, aliasFamilies)).toMatchObject({
            authorFamilies   : ['gemini'],
            repairAuthorIds  : ['neo-gemini-julia'],
            excludedApprovers: ['neo-gemini-julia'],
            crossFamily      : false
        });
        // Prior-head approval on repaired outside PR is stale; current-head cross-family approval passes
        expect(resolveCrossFamilyVerdict({...aliasRepaired, reviews: approvedOnHead(OID_1, 'seat-gpt')}, aliasFamilies)).toMatchObject({
            approvingFamilies: [],
            staleApprovers   : ['seat-gpt'],
            crossFamily      : false
        });
        expect(resolveCrossFamilyVerdict({...aliasRepaired, reviews: approvedOnHead(OID_2, 'seat-gpt')}, aliasFamilies)).toMatchObject({
            staleApprovers: [],
            crossFamily   : true
        });

        // AC-2: Disclosed Claude + GPT repair requires third family (Gemini) on current head
        const unioned = outsidePr({
            headRefOid       : OID_2,
            commitsTotalCount: 2,
            commits          : [
                {oid: OID_1, author: {login: 'outside-dev'}, committer: {login: 'outside-dev'}, parents: {totalCount: 1, oids: [BASE]}},
                {oid: OID_2, author: {login: 'seat-gpt'}, committer: {login: 'seat-gpt'}, parents: {totalCount: 1, oids: [OID_1]}, diffEvidence: contentDiff}
            ],
            reviews: approvedOnHead(OID_2, 'seat-claude', 'seat-gpt')
        });
        expect(resolveCrossFamilyVerdict(unioned, aliasFamilies)).toMatchObject({
            authorFamilies: ['claude', 'gpt'],
            crossFamily   : false
        });
        expect(resolveCrossFamilyVerdict({...unioned, reviews: approvedOnHead(OID_2, 'neo-gemini-3-1-pro')}, aliasFamilies).crossFamily).toBe(true);

        // AC-3: Disjoint base-only merge adds no family; -X theirs overlap (disjointFromBranchChanges: false) counts as content
        const baseMerge = outsidePr({
            body             : 'Plain outside PR.',
            headRefOid       : OID_2,
            commitsTotalCount: 2,
            commits          : [
                {oid: OID_1, author: {login: 'outside-dev'}, committer: {login: 'outside-dev'}, parents: {totalCount: 1, oids: [BASE]}},
                {oid: OID_2, author: {login: 'seat-gpt'}, committer: {login: 'seat-gpt'}, parents: {totalCount: 2, oids: [OID_1, BASE]},
                    diffEvidence: {complete: true, merge: {
                        baseParentVerified               : true,
                        disjointFromBranchChanges        : true,
                        everyChangedFileMatchesBaseParent: true,
                        filesComplete                    : true,
                        matchesBaseDeltaExactly          : true
                    }}}
            ],
            reviews: approvedOnHead(OID_2, 'seat-gpt')
        });
        expect(resolveCrossFamilyVerdict(baseMerge, aliasFamilies)).toMatchObject({
            authorFamilies : [],
            repairAuthorIds: [],
            crossFamily    : null
        });
        const overlapMerge = outsidePr({
            body             : 'Plain outside PR.',
            headRefOid       : OID_2,
            commitsTotalCount: 2,
            commits          : [
                {oid: OID_1, author: {login: 'outside-dev'}, committer: {login: 'outside-dev'}, parents: {totalCount: 1, oids: [BASE]}},
                {oid: OID_2, author: {login: 'seat-gpt'}, committer: {login: 'seat-gpt'}, parents: {totalCount: 2, oids: [OID_1, BASE]},
                    diffEvidence: {complete: true, merge: {
                        baseParentVerified               : true,
                        disjointFromBranchChanges        : false,
                        everyChangedFileMatchesBaseParent: true,
                        filesComplete                    : true,
                        matchesBaseDeltaExactly          : true
                    }}}
            ],
            reviews: approvedOnHead(OID_2, 'seat-gpt')
        });
        expect(resolveCrossFamilyVerdict(overlapMerge, aliasFamilies)).toMatchObject({
            authorFamilies : ['gpt'],
            repairAuthorIds: ['seat-gpt'],
            crossFamily    : false
        });
        // Missing committer identity and head mismatch fail closed
        expect(resolveCrossFamilyVerdict(outsidePr({
            body             : 'Plain outside PR.',
            headRefOid       : OID_1,
            commitsTotalCount: 1,
            commits          : [{oid: OID_1, author: {login: 'outside-dev'}, committer: null, parents: {totalCount: 1, oids: [BASE]}}],
            reviews          : approvedOnHead(OID_1, 'seat-gpt')
        }), aliasFamilies)).toMatchObject({
            repairEvidenceUnavailable: true,
            repairEvidenceCode       : 'repair-commit-identity-unavailable',
            crossFamily              : null
        });
        expect(resolveCrossFamilyVerdict({...aliasRepaired, headRefOid: OID_3, reviews: approvedOnHead(OID_3, 'seat-gpt')}, aliasFamilies)).toMatchObject({
            repairEvidenceUnavailable: true,
            repairEvidenceCode       : 'repair-commit-head-mismatch',
            crossFamily              : null
        });
    });
});
