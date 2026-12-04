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
    enrichOutsideCommitsWithDiffEvidence,
    extractPullRequestCommits
} from '../../../../../../ai/services/github-workflow/outsideRepairEvidence.mjs';

const
    OID_1  = '1'.repeat(40),
    OID_2  = '2'.repeat(40),
    OID_3  = '3'.repeat(40),
    BASE   = 'b'.repeat(40),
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

test.describe('ai/services/graph/outsideCommitRepair (#1765)', () => {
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

    test('parses verified neo-assistance:v1 push receipts while ignoring fenced, quoted, duplicate, or non-member markers', () => {
        const validPayload = JSON.stringify({
            kind        : 'push',
            head        : OID_2,
            previousHead: OID_1,
            operation   : 'mechanical'
        });
        const contentPayload = JSON.stringify({
            kind            : 'push',
            head            : OID_3,
            previousHead    : OID_2,
            operation       : 'content-repair',
            offerCommentId  : 10,
            consentCommentId: 11
        });

        const parsed = parseAssistancePushRecord({
            authorAssociation: 'MEMBER',
            author           : ADA,
            body             : `Cleaned trailing whitespace.\n<!-- neo-assistance:v1 ${validPayload} -->`
        });
        expect(parsed).toMatchObject({
            kind        : 'push',
            head        : OID_2,
            previousHead: OID_1,
            operation   : 'mechanical',
            author      : {login: 'neo-opus-ada', databaseId: '201'}
        });

        expect(collectAssistancePushRecords([
            {authorAssociation: 'CONTRIBUTOR', author: OPENER, body: `<!-- neo-assistance:v1 ${validPayload} -->`},
            {authorAssociation: 'MEMBER', author: ADA, body: `\`\`\`md\n<!-- neo-assistance:v1 ${validPayload} -->\n\`\`\``},
            {authorAssociation: 'MEMBER', author: ADA, body: `> <!-- neo-assistance:v1 ${validPayload} -->`},
            {authorAssociation: 'MEMBER', author: ADA, body: `<!-- neo-assistance:v1 ${validPayload} -->\n<!-- neo-assistance:v1 ${validPayload} -->`},
            {authorAssociation: 'MEMBER', author: ADA, body: '<!-- neo-assistance:v1 {"kind":"push"} -->'},
            {authorAssociation: 'COLLABORATOR', author: EMMY, body: `<!-- neo-assistance:v1 ${contentPayload} -->`}
        ])).toHaveLength(1);
    });

    test('verifies mechanical-only patches strictly for EOL and EOF newline while rejecting trailing whitespace', () => {
        expect(isMechanicalOnlyPatch('@@ -1,2 +1,2 @@\n-const a = 1;\r\n+const a = 1;\n-const b = 2;\r\n+const b = 2;')).toBe(true);
        expect(isMechanicalOnlyPatch('@@ -1,1 +1,1 @@\n-const a = 1;\n\\ No newline at end of file\n+const a = 1;')).toBe(true);

        // Trailing whitespace can be semantically significant (Markdown hard breaks, string literals, snapshots)
        expect(isMechanicalOnlyPatch('@@ -1,1 +1,1 @@\n-line with hard break  \n+line with hard break')).toBe(false);
        expect(isMechanicalOnlyPatch('@@ -1,1 +1,1 @@\n-const s = "abc   ";\n+const s = "abc";')).toBe(false);
        expect(isMechanicalOnlyPatch('@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;')).toBe(false);
        expect(isMechanicalOnlyPatch('@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;')).toBe(false);
        expect(isMechanicalOnlyPatch('Binary files a/x.png and b/x.png differ')).toBe(false);
        expect(isMechanicalOnlyPatch('')).toBe(false);
    });

    test('classifies base-only merges, mechanical maintenance, semantic conflict merges, and spoofed titles/markers accurately', () => {
        // Contribution-preserving base-only merge (disjoint from branch changes + matches base delta + matching P2 blobs) -> base-only-merge
        expect(classifyRepairCommit({
            oid         : OID_2,
            parents     : {totalCount: 2, oids: [OID_1, BASE]},
            diffEvidence: {complete: true, merge: {
                baseParentVerified               : true,
                disjointFromBranchChanges        : true,
                everyChangedFileMatchesBaseParent: true,
                filesComplete                    : true,
                matchesBaseDeltaExactly          : true
            }}
        })).toEqual({classification: 'base-only-merge', code: null});

        // Semantic conflict resolution choosing base parent verbatim (-X theirs: overlaps contributor branch changes) -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            parents     : {totalCount: 2, oids: [OID_1, BASE]},
            diffEvidence: {complete: true, merge: {
                baseParentVerified               : true,
                disjointFromBranchChanges        : false,
                everyChangedFileMatchesBaseParent: true,
                filesComplete                    : true,
                matchesBaseDeltaExactly          : true
            }}
        })).toEqual({classification: 'content', code: null});

        // Semantic conflict resolution choosing branch parent verbatim (-s ours: drops base delta) -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            parents     : {totalCount: 2, oids: [OID_1, BASE]},
            diffEvidence: {complete: true, merge: {
                baseParentVerified               : true,
                disjointFromBranchChanges        : true,
                everyChangedFileMatchesBaseParent: true,
                filesComplete                    : true,
                matchesBaseDeltaExactly          : false
            }}
        })).toEqual({classification: 'content', code: null});

        // Base-only merge (clean 3-way tree match) -> base-only-merge
        expect(classifyRepairCommit({
            oid         : OID_2,
            parents     : {totalCount: 2, oids: [OID_1, BASE]},
            diffEvidence: {complete: true, merge: {baseParentVerified: true, cleanThreeWayTreeMatch: true}}
        })).toEqual({classification: 'base-only-merge', code: null});

        // Merge with semantic conflict resolution -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            parents     : {totalCount: 2, oids: [OID_1, BASE]},
            diffEvidence: {complete: true, merge: {baseParentVerified: true, filesComplete: true, everyChangedFileMatchesBaseParent: false, cleanThreeWayTreeMatch: false}}
        })).toEqual({classification: 'content', code: null});

        // Merge from non-base parent -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            parents     : {totalCount: 2, oids: [OID_1, OID_3]},
            diffEvidence: {complete: true, merge: {
                baseParentVerified               : false,
                disjointFromBranchChanges        : true,
                everyChangedFileMatchesBaseParent: true,
                filesComplete                    : true,
                matchesBaseDeltaExactly          : true
            }}
        })).toEqual({classification: 'content', code: null});

        // 1-parent commit titled "Merge branch 'dev'" -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            message     : "Merge branch 'dev'",
            author      : ADA,
            committer   : ADA,
            parents     : {totalCount: 1, oids: [OID_1]},
            diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-a\n+b'}]}
        })).toEqual({classification: 'content', code: null});

        const mechReceipt = parseAssistancePushRecord({
            authorAssociation: 'MEMBER',
            author           : ADA,
            body             : `<!-- neo-assistance:v1 ${JSON.stringify({kind: 'push', head: OID_2, previousHead: OID_1, operation: 'mechanical'})} -->`
        });
        const wrongPrevReceipt = parseAssistancePushRecord({
            authorAssociation: 'MEMBER',
            author           : ADA,
            body             : `<!-- neo-assistance:v1 ${JSON.stringify({kind: 'push', head: OID_2, previousHead: BASE, operation: 'mechanical'})} -->`
        });
        const wrongActorReceipt = parseAssistancePushRecord({
            authorAssociation: 'MEMBER',
            author           : EMMY,
            body             : `<!-- neo-assistance:v1 ${JSON.stringify({kind: 'push', head: OID_2, previousHead: OID_1, operation: 'mechanical'})} -->`
        });

        // Pure CRLF->LF patch + operation-bound mechanical receipt (matching head, previousHead, actor) -> mechanical
        expect(classifyRepairCommit({
            oid         : OID_2,
            author      : ADA,
            committer   : ADA,
            parents     : {totalCount: 1, oids: [OID_1]},
            diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-const x = 1;\r\n+const x = 1;'}]}
        }, {assistanceReceipts: [mechReceipt]})).toEqual({classification: 'mechanical', code: null});

        // Trailing-whitespace change even WITH valid mechanical receipt -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            author      : ADA,
            committer   : ADA,
            parents     : {totalCount: 1, oids: [OID_1]},
            diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-hard break  \n+hard break'}]}
        }, {assistanceReceipts: [mechReceipt]})).toEqual({classification: 'content', code: null});

        // Receipt for wrong previousHead -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            author      : ADA,
            committer   : ADA,
            parents     : {totalCount: 1, oids: [OID_1]},
            diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-const x = 1;\r\n+const x = 1;'}]}
        }, {assistanceReceipts: [wrongPrevReceipt]})).toEqual({classification: 'content', code: null});

        // Receipt from different actor than pushing committer -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            author      : ADA,
            committer   : ADA,
            parents     : {totalCount: 1, oids: [OID_1]},
            diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-const x = 1;\r\n+const x = 1;'}]}
        }, {assistanceReceipts: [wrongActorReceipt]})).toEqual({classification: 'content', code: null});

        // Mechanical patch WITHOUT verified receipt -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            author      : ADA,
            committer   : ADA,
            parents     : {totalCount: 1, oids: [OID_1]},
            diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-const x = 1;\r\n+const x = 1;'}]}
        })).toEqual({classification: 'content', code: null});

        // Mechanical receipt over semantic code edit -> content
        expect(classifyRepairCommit({
            oid         : OID_2,
            author      : ADA,
            committer   : ADA,
            parents     : {totalCount: 1, oids: [OID_1]},
            diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-const x = 1;\n+const x = 2;'}]}
        }, {assistanceReceipts: [mechReceipt]})).toEqual({classification: 'content', code: null});

        // Explicit content-repair receipt -> always content even over empty diff
        const contentReceipt = parseAssistancePushRecord({
            authorAssociation: 'MEMBER',
            author           : ADA,
            body             : `<!-- neo-assistance:v1 ${JSON.stringify({kind: 'push', head: OID_2, previousHead: OID_1, operation: 'content-repair', offerCommentId: 1, consentCommentId: 2})} -->`
        });
        expect(classifyRepairCommit({
            oid         : OID_2,
            author      : ADA,
            committer   : ADA,
            parents     : {totalCount: 1, oids: [OID_1]},
            diffEvidence: {complete: true, filesComplete: true, files: []}
        }, {assistanceReceipts: [contentReceipt]})).toEqual({classification: 'content', code: null});

        // Missing diff evidence -> unavailable
        expect(classifyRepairCommit({oid: OID_2, author: ADA, committer: ADA, parents: {totalCount: 1, oids: [OID_1]}}))
            .toEqual({classification: 'unavailable', code: 'repair-diff-unavailable'});
    });

    test('evaluateOutsideRepairCommits handles opener/web-flow, mixed benign+content commits, and fails closed on incomplete evidence or unlinked committer', () => {
        // Opener commit committed via GitHub web-flow -> clean complete empty repair
        expect(evaluateOutsideRepairCommits({
            opener              : OPENER,
            headRefOid          : OID_1,
            commits             : [{oid: OID_1, author: OPENER, committer: WEB, parents: {totalCount: 1, oids: [BASE]}}],
            commitsComplete     : true,
            commitsTotalCount   : 1,
            resolveActorIdentity: resolveActor
        })).toEqual({
            code                   : null,
            commitCount            : 1,
            contentRepairCommitOids: [],
            repairAuthorFamilies   : [],
            repairAuthorIds        : [],
            repairAuthorLogins     : [],
            repairSeats            : [],
            state                  : 'complete'
        });

        // Base-only merge (by EMMY) + semantic content repair (by ADA) -> only ADA joins repair sets
        const mixed = evaluateOutsideRepairCommits({
            opener           : OPENER,
            headRefOid       : OID_3,
            commitsTotalCount: 3,
            commitsComplete  : true,
            commits          : [
                {oid: OID_1, author: OPENER, committer: OPENER, parents: {totalCount: 1, oids: [BASE]}},
                {oid: OID_2, author: EMMY,   committer: EMMY,   parents: {totalCount: 2, oids: [OID_1, BASE]}, diffEvidence: {complete: true, merge: {baseParentVerified: true, cleanThreeWayTreeMatch: true}}},
                {oid: OID_3, author: ADA,    committer: ADA,    parents: {totalCount: 1, oids: [OID_2]}, diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-a\n+b'}]}}
            ],
            resolveActorIdentity: resolveActor
        });
        expect(mixed).toEqual({
            code                   : null,
            commitCount            : 3,
            contentRepairCommitOids: [OID_3],
            repairAuthorFamilies   : ['claude'],
            repairAuthorIds        : ['201'],
            repairAuthorLogins     : ['neo-opus-ada'],
            repairSeats            : ['@neo-opus-ada'],
            state                  : 'complete'
        });

        // Fail-closed matrix (including unlinked GitHub committer on an opener-authored commit)
        const baseArgs = {
            opener              : OPENER,
            headRefOid          : OID_1,
            commits             : [{oid: OID_1, author: OPENER, committer: OPENER, parents: {totalCount: 1, oids: [BASE]}}],
            commitsComplete     : true,
            commitsTotalCount   : 1,
            resolveActorIdentity: resolveActor
        };
        expect(evaluateOutsideRepairCommits({...baseArgs, commits: undefined})).toMatchObject({state: 'unavailable', code: 'repair-commit-history-unavailable'});
        expect(evaluateOutsideRepairCommits({...baseArgs, commitsComplete: false})).toMatchObject({state: 'unavailable', code: 'repair-commit-history-unavailable'});
        expect(evaluateOutsideRepairCommits({...baseArgs, commitsTotalCount: 2})).toMatchObject({state: 'unavailable', code: 'repair-commit-history-truncated'});
        expect(evaluateOutsideRepairCommits({...baseArgs, headRefOid: OID_2})).toMatchObject({state: 'unavailable', code: 'repair-commit-head-mismatch'});
        expect(evaluateOutsideRepairCommits({...baseArgs, commits: [{oid: OID_1, author: {__typename: 'User', login: 'ghost'}, committer: OPENER, parents: {totalCount: 1, oids: [BASE]}}]}))
            .toMatchObject({state: 'unavailable', code: 'repair-commit-identity-unavailable'});
        // Opener-authored commit with missing or unlinked GitHub committer must fail closed (not treated as opener-only)
        expect(evaluateOutsideRepairCommits({...baseArgs, commits: [{oid: OID_1, author: OPENER, committer: null, parents: {totalCount: 1, oids: [BASE]}}]}))
            .toMatchObject({state: 'unavailable', code: 'repair-commit-identity-unavailable'});
        const unlinkedGraphql = extractPullRequestCommits({
            totalCount: 1,
            pageInfo  : {hasNextPage: false},
            nodes     : [{commit: {oid: OID_1, message: 'feat: opener', parents: {totalCount: 1, nodes: [{oid: BASE}]}, author: {user: OPENER}, committer: {user: null}}}]
        });
        expect(unlinkedGraphql.commits[0].committer).toEqual({__typename: null, databaseId: null, login: null});
        expect(evaluateOutsideRepairCommits({...baseArgs, commits: unlinkedGraphql.commits}))
            .toMatchObject({state: 'unavailable', code: 'repair-commit-identity-unavailable'});

        expect(evaluateOutsideRepairCommits({
            ...baseArgs,
            headRefOid       : OID_2,
            commitsTotalCount: 2,
            commits          : [
                {oid: OID_1, author: OPENER, committer: OPENER, parents: {totalCount: 1, oids: [BASE]}},
                {oid: OID_2, author: {__typename: 'User', databaseId: 999, login: 'unknown-member'}, committer: {__typename: 'User', databaseId: 999, login: 'unknown-member'}, parents: {totalCount: 1, oids: [OID_1]},
                    diffEvidence: {complete: true, filesComplete: true, files: [{status: 'modified', patchTruncated: false, patch: '@@ -1 +1 @@\n-a\n+b'}]}}
            ]
        })).toMatchObject({state: 'unavailable', code: 'repair-author-family-unclassified'});
    });

    test('resolveOutsideApprovalEligibility excludes repairing seats (even unknown family) and unions families', () => {
        // Plain outside PR repaired by unknown-family seat -> seat excluded, other family passes
        const unknownSeatRepair = resolveOutsideApprovalEligibility({
            eligible         : true,
            head             : OID_1,
            disclosedFamilies: [],
            outsideRepair    : {state: 'complete', head: OID_1, repairSeats: ['@neo-new'], repairAuthorIds: ['501'], repairAuthorFamilies: []},
            seatFamilies     : {'@neo-new': 'unknown', '@neo-gpt': 'gpt'},
            opinions         : [{reviewer: '@neo-new', reviewerId: '501', state: 'APPROVED', onHead: true}]
        });
        expect(unknownSeatRepair.approved).toBe(false);
        expect(unknownSeatRepair.authorFamilies).toEqual(['unknown']);
        expect(unknownSeatRepair.counts({reviewer: '@neo-new', reviewerId: '501'})).toBe(false);
        expect(unknownSeatRepair.counts({reviewer: '@neo-gpt', reviewerId: '101'})).toBe(true);

        // Stale-head repair evidence fails closed
        const stale = resolveOutsideApprovalEligibility({
            eligible         : true,
            head             : OID_2,
            disclosedFamilies: ['claude'],
            outsideRepair    : {state: 'complete', head: OID_1, repairSeats: [], repairAuthorIds: [], repairAuthorFamilies: []},
            seatFamilies     : {'@neo-gpt': 'gpt'},
            opinions         : [{reviewer: '@neo-gpt', state: 'APPROVED', onHead: true}]
        });
        expect(stale.approved).toBe(false);
        expect(stale.repairEvidenceMissing).toBe(true);
        expect(stale.counts('@neo-gpt')).toBe(false);
    });

    test('outsideRepairEvidence incurs zero REST calls for opener-only commits and verifies REST merge/diff evidence', async () => {
        const restCalls = [];
        const openerOnlyCommits = extractPullRequestCommits({
            totalCount: 1,
            pageInfo  : {hasNextPage: false},
            nodes     : [{commit: {oid: OID_1, message: 'feat: opener', parents: {totalCount: 1, nodes: [{oid: BASE}]}, author: {user: OPENER}, committer: {user: WEB}}}]
        });
        expect(openerOnlyCommits.commitsComplete).toBe(true);
        expect(commitHasNonOpenerActor(openerOnlyCommits.commits[0], OPENER, 'admitted')).toBe(false);

        const untouched = await enrichOutsideCommitsWithDiffEvidence({
            owner     : 'neomjs',
            repo      : 'neo',
            baseRefOid: BASE,
            commits   : openerOnlyCommits.commits,
            opener    : OPENER,
            rest      : async path => { restCalls.push(path); return {}; }
        });
        expect(restCalls).toEqual([]);
        expect(untouched).toHaveLength(1);

        // Disjoint contribution-preserving base-only merge verified via REST merge-base + branch/base compare + p2 tree
        const MERGE_BASE = '0'.repeat(40);
        const mergeExtracted = extractPullRequestCommits({
            totalCount: 2,
            pageInfo  : {hasNextPage: false},
            nodes     : [
                {commit: {oid: OID_1, message: 'feat: opener', parents: {totalCount: 1, nodes: [{oid: MERGE_BASE}]}, author: {user: OPENER}, committer: {user: OPENER}}},
                {commit: {oid: OID_2, message: "Merge branch 'dev'", parents: {totalCount: 2, nodes: [{oid: OID_1}, {oid: BASE}]}, author: {user: ADA}, committer: {user: ADA}}}
            ]
        });
        const enrichedMerge = await enrichOutsideCommitsWithDiffEvidence({
            owner     : 'neomjs',
            repo      : 'neo',
            baseRefOid: BASE,
            commits   : mergeExtracted.commits,
            opener    : OPENER,
            rest      : async path => {
                restCalls.push(path);
                if (path === `/repos/neomjs/neo/compare/${BASE}...${BASE}`) return {status: 'identical'};
                if (path === `/repos/neomjs/neo/compare/${OID_1}...${OID_2}`) return {files: [{filename: 'base-only.mjs', status: 'modified', sha: 'sha-base'}]};
                if (path === `/repos/neomjs/neo/compare/${OID_1}...${BASE}`) return {merge_base_commit: {sha: MERGE_BASE}};
                if (path === `/repos/neomjs/neo/compare/${MERGE_BASE}...${OID_1}`) return {files: [{filename: 'contrib.mjs', status: 'modified'}]};
                if (path === `/repos/neomjs/neo/compare/${MERGE_BASE}...${BASE}`) return {files: [{filename: 'base-only.mjs', status: 'modified'}]};
                if (path === `/repos/neomjs/neo/git/trees/${BASE}?recursive=1`) return {truncated: false, tree: [{type: 'blob', path: 'base-only.mjs', sha: 'sha-base'}]};
                throw new Error('unexpected path ' + path);
            }
        });
        expect(restCalls).toHaveLength(6);
        expect(classifyRepairCommit(enrichedMerge[1])).toEqual({classification: 'base-only-merge', code: null});

        // Semantic conflict choice taking base parent verbatim (-X theirs on overlapping shared.mjs) -> content!
        const conflictTheirs = await enrichOutsideCommitsWithDiffEvidence({
            owner     : 'neomjs',
            repo      : 'neo',
            baseRefOid: BASE,
            commits   : mergeExtracted.commits,
            opener    : OPENER,
            rest      : async path => {
                if (path === `/repos/neomjs/neo/compare/${BASE}...${BASE}`) return {status: 'identical'};
                if (path === `/repos/neomjs/neo/compare/${OID_1}...${OID_2}`) return {files: [{filename: 'shared.mjs', status: 'modified', sha: 'sha-base-shared'}]};
                if (path === `/repos/neomjs/neo/compare/${OID_1}...${BASE}`) return {merge_base_commit: {sha: MERGE_BASE}};
                if (path === `/repos/neomjs/neo/compare/${MERGE_BASE}...${OID_1}`) return {files: [{filename: 'shared.mjs', status: 'modified'}]};
                if (path === `/repos/neomjs/neo/compare/${MERGE_BASE}...${BASE}`) return {files: [{filename: 'shared.mjs', status: 'modified'}]};
                if (path === `/repos/neomjs/neo/git/trees/${BASE}?recursive=1`) return {truncated: false, tree: [{type: 'blob', path: 'shared.mjs', sha: 'sha-base-shared'}]};
                throw new Error('unexpected path ' + path);
            }
        });
        expect(classifyRepairCommit(conflictTheirs[1])).toEqual({classification: 'content', code: null});
    });

    test('outsideCommitRepair.mjs and openWorkHolder.mjs import zero Node-only modules for Fleet browser safety', () => {
        for (const rel of ['ai/services/graph/outsideCommitRepair.mjs', 'ai/services/fleet/openWorkHolder.mjs']) {
            const source = readFileSync(new URL(`../../../../../../${rel}`, import.meta.url), 'utf8');
            expect(source, rel).not.toMatch(/from\s+['"](?:node:|fs|path|crypto|os|child_process)/);
        }
    });
});
