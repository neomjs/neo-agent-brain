import {expect, test} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {
    classifyRepairCommit,
    collectAssistancePushRecords,
    evaluateOutsideRepairCommits,
    isGitHubWebFlow,
    isMechanicalOnlyPatch,
    normalizeCommitActor,
    parseAssistancePushRecord,
    resolveOutsideApprovalEligibility
} from '../../../../../../ai/services/graph/outsideCommitRepair.mjs';
import {
    commitHasNonOpenerActor,
    enrichOutsideAssistanceReceipts,
    enrichOutsideCommitsWithDiffEvidence,
    extractPullRequestCommits
} from '../../../../../../ai/services/github-workflow/outsideRepairEvidence.mjs';
import {OUTSIDE_COMMIT_FIELDS}                                       from '../../../../../../ai/services/github-workflow/queries/pullRequestQueries.mjs';
import {completeOutsideRepair, mockMergeRest, outsideCommitMessages} from '../../helpers/outsideRepairFixtures.mjs';

const
    OID_1  = '1'.repeat(40), OID_2 = '2'.repeat(40), OID_3 = '3'.repeat(40),
    BASE   = 'b'.repeat(40), MERGE_BASE = '0'.repeat(40),
    OPENER = {__typename: 'User', databaseId: 99, login: 'outside-dev'},
    ADA    = {__typename: 'User', databaseId: 201, login: 'neo-opus-ada'},
    EMMY   = {__typename: 'User', databaseId: 101, login: 'neo-gpt-emmy'},
    WEB    = {__typename: 'User', databaseId: 19864447, login: 'web-flow'};

const actorMap = new Map([
    ['201', {classified: true, family: 'claude', id: '201', login: 'neo-opus-ada', seat: '@neo-opus-ada'}],
    ['101', {classified: true, family: 'gpt',    id: '101', login: 'neo-gpt-emmy', seat: '@neo-gpt-emmy'}]
]);
const resolveActor = actor => actorMap.get(String(actor?.databaseId)) ??
    {classified: false, code: 'repair-author-family-unclassified', family: null};

const singleCommit = (patch, extra = {}) => ({
    oid         : OID_2,
    author      : ADA,
    committer   : ADA,
    parents     : {totalCount: 1, oids: [OID_1]},
    diffEvidence: {complete: true, filesComplete: true, files: patch === null ? [] : [{status: 'modified', patchTruncated: false, patch}]},
    ...extra
});

const mergeCommit = (merge, oids = [OID_1, BASE]) => ({
    oid         : OID_2,
    parents     : {totalCount: 2, oids},
    diffEvidence: {complete: true, merge}
});

const receiptComment = (payload, author = ADA, authorAssociation = 'MEMBER') =>
    parseAssistancePushRecord({authorAssociation, author, body: `<!-- neo-assistance:v1 ${JSON.stringify(payload)} -->`});

test.describe('ai/services/graph/outsideCommitRepair', () => {
    test('normalizes commit actors and recognizes genuine GitHub web-flow only', () => {
        expect(normalizeCommitActor({__typename: 'User', databaseId: 201, login: ' neo-opus-ada '}))
            .toEqual({__typename: 'User', databaseId: '201', login: 'neo-opus-ada'});
        expect(normalizeCommitActor({__typename: 'Bot', databaseId: 42, login: 'dependabot[bot]'}))
            .toEqual({__typename: 'Bot', databaseId: null, login: 'dependabot[bot]'});
        expect(normalizeCommitActor({__typename: 'User', databaseId: '01', login: 'bad'}))
            .toEqual({__typename: 'User', databaseId: null, login: 'bad'});

        expect(isGitHubWebFlow(WEB)).toBe(true);
        expect(isGitHubWebFlow({login: 'web-flow'})).toBe(true);
        expect(isGitHubWebFlow({__typename: 'User', databaseId: 999, login: 'web-flow'})).toBe(false);
        expect(isGitHubWebFlow({__typename: 'Bot', login: 'web-flow'})).toBe(false);
        expect(isGitHubWebFlow(ADA)).toBe(false);
    });

    test('parses verified member push receipts while ignoring fenced, quoted, duplicate, or non-member markers', () => {
        const mech    = JSON.stringify({kind: 'push', head: OID_2, previousHead: OID_1, operation: 'mechanical'});
        const content = JSON.stringify({kind: 'push', head: OID_3, previousHead: OID_2, operation: 'content-repair', offerCommentId: 10, consentCommentId: 11});

        expect(parseAssistancePushRecord({authorAssociation: 'MEMBER', author: ADA, body: `Done.\n<!-- neo-assistance:v1 ${mech} -->`}))
            .toMatchObject({kind: 'push', head: OID_2, previousHead: OID_1, operation: 'mechanical', author: {login: 'neo-opus-ada', databaseId: '201'}});

        expect(collectAssistancePushRecords([
            {authorAssociation: 'CONTRIBUTOR', author: OPENER, body: `<!-- neo-assistance:v1 ${mech} -->`},
            {authorAssociation: 'MEMBER', author: ADA, body: `\`\`\`md\n<!-- neo-assistance:v1 ${mech} -->\n\`\`\``},
            {authorAssociation: 'MEMBER', author: ADA, body: `> <!-- neo-assistance:v1 ${mech} -->`},
            {authorAssociation: 'MEMBER', author: ADA, body: `<!-- neo-assistance:v1 ${mech} -->\n<!-- neo-assistance:v1 ${mech} -->`},
            {authorAssociation: 'MEMBER', author: ADA, body: '<!-- neo-assistance:v1 {"kind":"push"} -->'},
            {authorAssociation: 'COLLABORATOR', author: EMMY, body: `<!-- neo-assistance:v1 ${content} -->`}
        ])).toHaveLength(1);
    });

    test('verifies mechanical-only patches strictly for EOL and EOF newline while rejecting trailing whitespace', () => {
        expect(isMechanicalOnlyPatch('@@ -1,2 +1,2 @@\n-const a = 1;\r\n+const a = 1;\n-const b = 2;\r\n+const b = 2;')).toBe(true);
        expect(isMechanicalOnlyPatch('@@ -1,1 +1,1 @@\n-const a = 1;\n\\ No newline at end of file\n+const a = 1;')).toBe(true);
        expect(isMechanicalOnlyPatch('@@ -1,1 +1,1 @@\n----\n\\ No newline at end of file\n+---')).toBe(true);
        expect(isMechanicalOnlyPatch('@@ -1,2 +1,2 @@\n-const a = 1;\r\n+const a = 1;\n const b = 2;\n\\ No newline at end of file')).toBe(true);
        expect(isMechanicalOnlyPatch('diff --git a/x.md b/x.md\nindex 111..222 10064\n--- a/x.md\n+++ b/x.md\n@@ -1 +1 @@\n-a\r\n+a')).toBe(true);

        for (const semantic of [
            '@@ -1,1 +1,1 @@\n-line with hard break  \n+line with hard break',
            '@@ -1,1 +1,1 @@\n-const s = "abc   ";\n+const s = "abc";',
            '@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;',
            '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;',
            '@@ -1,1 +1,1 @@\n---old\n\\ No newline at end of file\n+++new',
            '@@ -1,1 +1,1 @@\n---old\n+++new',
            '@@ -1,1 +1,1 @@\n const a = 1;\n\\ No newline at end of file',
            '@@ -1,1 +1,1 @@\n\\ No newline at end of file',
            '@@ -1,2 +1,2 @@\n-a\r\n+a',
            '@@ -1 +1 @@\n-a\r\n+a\n-b\r\n+b',
            'Binary files a/x.png and b/x.png differ',
            ''
        ]) {
            expect(isMechanicalOnlyPatch(semantic), semantic).toBe(false);
        }
    });

    test('classifies base-only merges, mechanical maintenance, semantic conflict merges, and spoofed titles/markers accurately', () => {
        const cleanMerge = {baseParentVerified: true, disjointFromBranchChanges: true, everyChangedFileMatchesBaseParent: true, filesComplete: true, matchesBaseDeltaExactly: true};
        expect(classifyRepairCommit(mergeCommit(cleanMerge)).classification).toBe('base-only-merge');
        expect(classifyRepairCommit(mergeCommit({baseParentVerified: true, cleanThreeWayTreeMatch: true})).classification).toBe('base-only-merge');
        expect(classifyRepairCommit(mergeCommit({...cleanMerge, disjointFromBranchChanges: false})).classification).toBe('content');
        expect(classifyRepairCommit(mergeCommit({...cleanMerge, matchesBaseDeltaExactly: false})).classification).toBe('content');
        expect(classifyRepairCommit(mergeCommit({...cleanMerge, everyChangedFileMatchesBaseParent: false})).classification).toBe('content');
        expect(classifyRepairCommit(mergeCommit({...cleanMerge, baseParentVerified: false}, [OID_1, OID_3])).classification).toBe('content');
        expect(classifyRepairCommit(singleCommit('@@ -1 +1 @@\n-a\n+b', {message: "Merge branch 'dev'"})).classification).toBe('content');

        const mechReceipt       = receiptComment({kind: 'push', head: OID_2, previousHead: OID_1, operation: 'mechanical'}, ADA);
        const wrongPrevReceipt  = receiptComment({kind: 'push', head: OID_2, previousHead: BASE, operation: 'mechanical'}, ADA);
        const wrongActorReceipt = receiptComment({kind: 'push', head: OID_2, previousHead: OID_1, operation: 'mechanical'}, EMMY);
        const contentReceipt    = receiptComment({kind: 'push', head: OID_2, previousHead: OID_1, operation: 'content-repair', offerCommentId: 1, consentCommentId: 2}, ADA);
        const crlfPatch         = '@@ -1 +1 @@\n-const x = 1;\r\n+const x = 1;';

        expect(classifyRepairCommit(singleCommit(crlfPatch), {assistanceReceipts: [mechReceipt]}).classification).toBe('mechanical');
        expect(classifyRepairCommit(singleCommit('@@ -1 +1 @@\n-hard break  \n+hard break'), {assistanceReceipts: [mechReceipt]}).classification).toBe('content');
        expect(classifyRepairCommit(singleCommit(crlfPatch), {assistanceReceipts: [wrongPrevReceipt]}).classification).toBe('content');
        expect(classifyRepairCommit(singleCommit(crlfPatch), {assistanceReceipts: [wrongActorReceipt]}).classification).toBe('content');
        expect(classifyRepairCommit(singleCommit(crlfPatch)).classification).toBe('content');
        expect(classifyRepairCommit(singleCommit('@@ -1 +1 @@\n-const x = 1;\n+const x = 2;'), {assistanceReceipts: [mechReceipt]}).classification).toBe('content');
        expect(classifyRepairCommit(singleCommit('@@ -1,1 +1,1 @@\n---old\n\\ No newline at end of file\n+++new'), {assistanceReceipts: [mechReceipt]}).classification).toBe('content');
        expect(classifyRepairCommit(singleCommit(crlfPatch), {assistanceReceiptsTruncated: true}))
            .toEqual({classification: 'unavailable', code: 'repair-receipt-comments-truncated'});
        expect(classifyRepairCommit(singleCommit('@@ -1 +1 @@\n-const x = 1;\n+const x = 2;'), {assistanceReceiptsTruncated: true}).classification)
            .toBe('content');
        expect(classifyRepairCommit(singleCommit(crlfPatch), {assistanceReceipts: [mechReceipt], assistanceReceiptsTruncated: true}).classification)
            .toBe('mechanical');
        expect(classifyRepairCommit(singleCommit(null), {assistanceReceipts: [contentReceipt]}).classification).toBe('content');
        expect(classifyRepairCommit({oid: OID_2, author: ADA, committer: ADA, parents: {totalCount: 1, oids: [OID_1]}}))
            .toEqual({classification: 'unavailable', code: 'repair-diff-unavailable'});
    });

    test('evaluateOutsideRepairCommits handles web-flow, mixed benign+content commits, and fails closed on incomplete evidence', () => {
        const baseArgs = {
            opener : OPENER, headRefOid: OID_1, commitsComplete: true, commitsTotalCount: 1, resolveActorIdentity: resolveActor,
            commits: [{oid: OID_1, author: OPENER, committer: WEB, parents: {totalCount: 1, oids: [BASE]}}]
        };
        expect(evaluateOutsideRepairCommits(baseArgs)).toMatchObject({state: 'complete', commitCount: 1, repairAuthorFamilies: [], repairAuthorIds: []});

        const mixed = evaluateOutsideRepairCommits({
            ...baseArgs, headRefOid: OID_3, commitsTotalCount: 3,
            commits: [
                {oid: OID_1, author: OPENER, committer: OPENER, parents: {totalCount: 1, oids: [BASE]}},
                {oid: OID_2, author: EMMY,   committer: EMMY,   parents: {totalCount: 2, oids: [OID_1, BASE]}, diffEvidence: {complete: true, merge: {baseParentVerified: true, cleanThreeWayTreeMatch: true}}},
                singleCommit('@@ -1 +1 @@\n-a\n+b', {oid: OID_3, parents: {totalCount: 1, oids: [OID_2]}})
            ]
        });
        expect(mixed).toMatchObject({state: 'complete', contentRepairCommitOids: [OID_3], repairAuthorFamilies: ['claude'], repairAuthorIds: ['201'], repairSeats: ['@neo-opus-ada']});

        const unlinkedGraphql = extractPullRequestCommits({
            totalCount: 1, pageInfo: {hasNextPage: false},
            nodes     : [{commit: {oid: OID_1, message: 'feat: opener', parents: {totalCount: 1, nodes: [{oid: BASE}]}, author: {user: OPENER}, committer: {user: null}}}]
        });
        expect(unlinkedGraphql.commits[0].committer).toEqual({__typename: null, databaseId: null, login: null});

        const failCases = [
            [{commits: undefined}, 'repair-commit-history-unavailable'],
            [{commitsComplete: false}, 'repair-commit-history-unavailable'],
            [{commitsTotalCount: 2}, 'repair-commit-history-truncated'],
            [{headRefOid: OID_2}, 'repair-commit-head-mismatch'],
            [{commits: [{oid: OID_1, author: {__typename: 'User', login: 'ghost'}, committer: OPENER, parents: {totalCount: 1, oids: [BASE]}}]}, 'repair-commit-identity-unavailable'],
            [{commits: [{oid: OID_1, author: OPENER, committer: null, parents: {totalCount: 1, oids: [BASE]}}]}, 'repair-commit-identity-unavailable'],
            [{commits: unlinkedGraphql.commits}, 'repair-commit-identity-unavailable'],
            [{headRefOid: OID_2, commitsTotalCount: 2, commits: [
                {oid: OID_1, author: OPENER, committer: OPENER, parents: {totalCount: 1, oids: [BASE]}},
                singleCommit('@@ -1 +1 @@\n-a\n+b', {author: {__typename: 'User', databaseId: 999, login: 'unknown'}, committer: {__typename: 'User', databaseId: 999, login: 'unknown'}})
            ]}, 'repair-author-family-unclassified']
        ];
        for (const [override, code] of failCases) {
            expect(evaluateOutsideRepairCommits({...baseArgs, ...override}), code).toMatchObject({state: 'unavailable', code});
        }
    });

    test('resolveOutsideApprovalEligibility excludes repairing seats, rejects unknown sentinel families, and flags unverifiable approvals (#1765, #2245)', () => {
        const unknownSeat = resolveOutsideApprovalEligibility({
            eligible     : true, head: OID_1, disclosedFamilies: [],
            outsideRepair: completeOutsideRepair(OID_1, {repairSeats: ['@neo-new'], repairAuthorIds: ['501']}),
            seatFamilies : {'@neo-new': 'unknown', '@neo-gpt': 'gpt'},
            opinions     : [{reviewer: '@neo-new', reviewerId: '501', state: 'APPROVED', onHead: true}]
        });
        expect(unknownSeat).toMatchObject({
            approved            : false,
            authorFamilies      : [],
            evidenceComplete    : false,
            evidenceCode        : 'repair-author-family-unclassified',
            unverifiableApproval: false
        });
        expect(unknownSeat.counts({reviewer: '@neo-new', reviewerId: '501'})).toBe(false);
        expect(unknownSeat.counts({reviewer: '@neo-gpt', reviewerId: '101'})).toBe(false);

        const unknownStoredRepairFamily = resolveOutsideApprovalEligibility({
            eligible     : true, head: OID_1, disclosedFamilies: [],
            outsideRepair: completeOutsideRepair(OID_1, {repairSeats: ['@neo-new'], repairAuthorIds: ['501'], repairAuthorFamilies: ['unknown']}),
            seatFamilies : {'@neo-gpt': 'gpt'},
            opinions     : [{reviewer: '@neo-gpt', reviewerId: '101', state: 'APPROVED', onHead: true}]
        });
        expect(unknownStoredRepairFamily).toMatchObject({approved: false, evidenceComplete: false, evidenceCode: 'repair-author-family-unclassified', unverifiableApproval: true});

        const unknownApprover = resolveOutsideApprovalEligibility({
            eligible     : true, head: OID_1, disclosedFamilies: ['gemini'],
            outsideRepair: completeOutsideRepair(OID_1),
            seatFamilies : {'@neo-preview': 'unknown', '@neo-gpt': 'gpt'},
            opinions     : [{reviewer: '@neo-preview', reviewerId: '319961410', state: 'APPROVED', onHead: true}]
        });
        expect(unknownApprover).toMatchObject({approved: false, unverifiableApproval: false});
        expect(unknownApprover.counts({reviewer: '@neo-preview'})).toBe(false);
        expect(unknownApprover.counts({reviewer: '@neo-gpt'})).toBe(true);

        const unclassifiedViaSet = resolveOutsideApprovalEligibility({
            eligible         : true, head: OID_1, disclosedFamilies: ['gemini'],
            outsideRepair    : completeOutsideRepair(OID_1),
            seatFamilies     : {'@neo-gpt': 'gpt'},
            unclassifiedSeats: ['@neo-preview'],
            opinions         : [{reviewer: '@neo-preview', reviewerId: '319961410', state: 'APPROVED', onHead: true}]
        });
        expect(unclassifiedViaSet).toMatchObject({approved: false, unverifiableApproval: false});

        const partialSeedUnbound = resolveOutsideApprovalEligibility({
            eligible         : true, head: OID_1, disclosedFamilies: ['claude'],
            outsideRepair    : completeOutsideRepair(OID_1),
            seatFamilies     : {'@neo-gpt': 'gpt'},
            unclassifiedSeats: ['@neo-preview'],
            opinions         : [{reviewer: '@neo-gemini-julia', state: 'APPROVED', onHead: true}]
        });
        expect(partialSeedUnbound).toMatchObject({approved: false, unverifiableApproval: true});

        const emptyFamilies = resolveOutsideApprovalEligibility({
            eligible     : true, head: OID_1, disclosedFamilies: ['claude'],
            outsideRepair: completeOutsideRepair(OID_1),
            seatFamilies : {},
            opinions     : [{reviewer: '@neo-gemini-julia', state: 'APPROVED', onHead: true}]
        });
        expect(emptyFamilies).toMatchObject({approved: false, unverifiableApproval: true});

        const sameLab = resolveOutsideApprovalEligibility({
            eligible     : true, head: OID_1, disclosedFamilies: ['claude'],
            outsideRepair: completeOutsideRepair(OID_1),
            seatFamilies : {'@neo-opus-vega': 'claude', '@neo-gpt': 'gpt'},
            opinions     : [{reviewer: '@neo-opus-vega', state: 'APPROVED', onHead: true}]
        });
        expect(sameLab).toMatchObject({approved: false, unverifiableApproval: false});

        const stale = resolveOutsideApprovalEligibility({
            eligible     : true, head: OID_2, disclosedFamilies: ['claude'],
            outsideRepair: completeOutsideRepair(OID_1),
            seatFamilies : {'@neo-gpt': 'gpt'},
            opinions     : [{reviewer: '@neo-gpt', state: 'APPROVED', onHead: true}]
        });
        expect(stale).toMatchObject({approved: false, repairEvidenceMissing: true, unverifiableApproval: false});
        expect(stale.counts('@neo-gpt')).toBe(false);
    });

    test('outsideRepairEvidence incurs zero REST calls for opener-only commits and distinguishes clean vs overlapping merges', async () => {
        const restCalls  = [];
        const openerOnly = extractPullRequestCommits(outsideCommitMessages({
            head: OID_1, parentOid: BASE, author: OPENER, committer: WEB, messages: ['feat: opener']
        }));
        expect(commitHasNonOpenerActor(openerOnly.commits[0], OPENER, 'admitted')).toBe(false);
        await enrichOutsideCommitsWithDiffEvidence({owner: 'neomjs', repo: 'neo', baseRefOid: BASE, commits: openerOnly.commits, opener: OPENER, rest: async p => { restCalls.push(p); return {}; }});
        expect(restCalls).toEqual([]);

        const mergeNodes = extractPullRequestCommits(outsideCommitMessages({
            messages: [
                {oid: OID_1, message: 'feat: opener', parents: [MERGE_BASE], author: OPENER, committer: OPENER},
                {oid: OID_2, message: "Merge branch 'dev'", parents: [OID_1, BASE], author: ADA, committer: ADA}
            ]
        })).commits;

        const clean = await enrichOutsideCommitsWithDiffEvidence({owner: 'neomjs', repo: 'neo', baseRefOid: BASE, commits: mergeNodes, opener: OPENER, rest: mockMergeRest({base: BASE, branchHead: OID_1, head: OID_2, mergeBase: MERGE_BASE, branchFile: 'contrib.mjs', baseFile: 'base-only.mjs', calls: restCalls})});
        expect(restCalls).toHaveLength(6);
        expect(classifyRepairCommit(clean[1]).classification).toBe('base-only-merge');

        const overlap = await enrichOutsideCommitsWithDiffEvidence({owner: 'neomjs', repo: 'neo', baseRefOid: BASE, commits: mergeNodes, opener: OPENER, rest: mockMergeRest({base: BASE, branchHead: OID_1, head: OID_2, mergeBase: MERGE_BASE, branchFile: 'shared.mjs', baseFile: 'shared.mjs'})});
        expect(classifyRepairCommit(overlap[1]).classification).toBe('content');

        const mechBody   = `<!-- neo-assistance:v1 ${JSON.stringify({kind: 'push', head: OID_2, previousHead: OID_1, operation: 'mechanical'})} -->`;
        const pagedCalls = [];
        const paged      = await enrichOutsideAssistanceReceipts({
            authorAssociation: 'CONTRIBUTOR',
            commentsTruncated: true,
            commits          : mergeNodes,
            commitsComplete  : true,
            number           : 77,
            opener           : OPENER,
            owner            : 'neomjs',
            repo             : 'neo',
            rest             : async path => {
                pagedCalls.push(path);
                if (path.endsWith('page=1')) {
                    return Array.from({length: 100}, (_, idx) => ({id: idx + 1, body: 'chat', author_association: 'NONE', user: {id: 99, login: 'outside-dev', type: 'User'}}));
                }
                return [{id: 101, body: mechBody, author_association: 'MEMBER', user: {id: 201, login: 'neo-opus-ada', type: 'User'}}];
            }
        });
        expect(pagedCalls).toEqual([
            '/repos/neomjs/neo/issues/77/comments?per_page=100&page=1',
            '/repos/neomjs/neo/issues/77/comments?per_page=100&page=2'
        ]);
        expect(paged.assistanceReceiptsTruncated).toBe(false);
        expect(paged.assistanceReceipts).toHaveLength(1);

        const capped = await enrichOutsideAssistanceReceipts({
            authorAssociation: 'CONTRIBUTOR',
            commentsTruncated: true,
            commits          : mergeNodes,
            commitsComplete  : true,
            number           : 77,
            opener           : OPENER,
            owner            : 'neomjs',
            repo             : 'neo',
            rest             : async () => Array.from({length: 100}, () => ({body: 'chat', author_association: 'NONE', user: {id: 99, login: 'outside-dev', type: 'User'}}))
        });
        expect(capped.assistanceReceiptsTruncated).toBe(true);
    });

    test('outsideRepairEvidence resolves verified GitHub web-flow GraphQL signatures while failing closed on unverified or mismatched identities (#2260)', async () => {
        expect(OUTSIDE_COMMIT_FIELDS).toMatch(/committer\s*\{[\s\S]*\bname\b[\s\S]*\bemail\b[\s\S]*user\s*\{/);
        expect(OUTSIDE_COMMIT_FIELDS).toMatch(/signature\s*\{[\s\S]*\bisValid\b[\s\S]*\bstate\b[\s\S]*signer\s*\{[\s\S]*__typename[\s\S]*login[\s\S]*databaseId/);

        const
            ghCommitter = {name: 'GitHub', email: 'noreply@github.com', user: null},
            validSig    = {isValid: true, state: 'VALID', signer: WEB},
            extracted   = extractPullRequestCommits({
                totalCount: 2,
                pageInfo  : {hasNextPage: false},
                nodes     : [
                    {commit: {oid: OID_1, message: 'feat: opener', parents: {totalCount: 1, nodes: [{oid: MERGE_BASE}]}, author: {user: OPENER}, committer: ghCommitter, signature: validSig}},
                    {commit: {oid: OID_2, message: "Merge branch 'dev' into feat", parents: {totalCount: 2, nodes: [{oid: OID_1}, {oid: BASE}]}, author: {user: EMMY}, committer: ghCommitter, signature: validSig}}
                ]
            });

        expect(extracted.commits[0].committer).toEqual({__typename: 'User', databaseId: '19864447', login: 'web-flow'});
        expect(extracted.commits[1].committer).toEqual({__typename: 'User', databaseId: '19864447', login: 'web-flow'});
        expect(commitHasNonOpenerActor(extracted.commits[0], OPENER, 'admitted')).toBe(false);

        const restCalls = [];
        const enriched  = await enrichOutsideCommitsWithDiffEvidence({
            owner     : 'neomjs',
            repo      : 'neo',
            baseRefOid: BASE,
            commits   : extracted.commits,
            opener    : OPENER,
            rest      : mockMergeRest({base: BASE, branchHead: OID_1, head: OID_2, mergeBase: MERGE_BASE, branchFile: 'contrib.mjs', baseFile: 'base-only.mjs', calls: restCalls})
        });
        expect(restCalls).toHaveLength(6);
        expect(evaluateOutsideRepairCommits({
            opener              : OPENER,
            headRefOid          : OID_2,
            commits             : enriched,
            commitsComplete     : true,
            commitsTotalCount   : 2,
            resolveActorIdentity: resolveActor
        })).toMatchObject({state: 'complete', commitCount: 2, contentRepairCommitOids: [], repairAuthorFamilies: [], repairAuthorIds: []});

        const failClosedCases = [
            ['missing signature', {author: {user: OPENER}, committer: ghCommitter, signature: null}],
            ['invalid signature', {author: {user: OPENER}, committer: ghCommitter, signature: {isValid: false, state: 'INVALID', signer: WEB}}],
            ['non-VALID state', {author: {user: OPENER}, committer: ghCommitter, signature: {isValid: true, state: 'EXPIRED_KEY', signer: WEB}}],
            ['non-web-flow signer', {author: {user: OPENER}, committer: ghCommitter, signature: {isValid: true, state: 'VALID', signer: EMMY}}],
            ['wrong signer databaseId', {author: {user: OPENER}, committer: ghCommitter, signature: {isValid: true, state: 'VALID', signer: {__typename: 'User', databaseId: 999, login: 'web-flow'}}}],
            ['missing signer databaseId', {author: {user: OPENER}, committer: ghCommitter, signature: {isValid: true, state: 'VALID', signer: {__typename: 'User', login: 'web-flow'}}}],
            ['wrong committer name', {author: {user: OPENER}, committer: {name: 'Other', email: 'noreply@github.com', user: null}, signature: validSig}],
            ['wrong committer email', {author: {user: OPENER}, committer: {name: 'GitHub', email: 'other@example.com', user: null}, signature: validSig}],
            ['missing author with valid web-flow sig', {author: {user: null}, committer: ghCommitter, signature: validSig}]
        ];
        for (const [label, fields] of failClosedCases) {
            const parsed = extractPullRequestCommits({
                totalCount: 1,
                pageInfo  : {hasNextPage: false},
                nodes     : [{commit: {oid: OID_1, message: 'feat: opener', parents: {totalCount: 1, nodes: [{oid: BASE}]}, ...fields}}]
            });
            expect(evaluateOutsideRepairCommits({
                opener              : OPENER,
                headRefOid          : OID_1,
                commits             : parsed.commits,
                commitsComplete     : true,
                commitsTotalCount   : 1,
                resolveActorIdentity: resolveActor
            }), label).toMatchObject({state: 'unavailable', code: 'repair-commit-identity-unavailable'});
        }
    });

    test('outsideCommitRepair.mjs and openWorkHolder.mjs import zero Node-only modules for Fleet browser safety', () => {
        for (const rel of ['ai/services/graph/outsideCommitRepair.mjs', 'ai/services/fleet/openWorkHolder.mjs']) {
            expect(readFileSync(new URL(`../../../../../../${rel}`, import.meta.url), 'utf8'), rel)
                .not.toMatch(/from\s+['"](?:node:|fs|path|crypto|os|child_process)/);
        }
    });
});
