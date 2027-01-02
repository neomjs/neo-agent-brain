import {setup}        from '../../../../../setup.mjs';
import {expect, test} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    APPROVER_MERGE_SWITCH_PATH,
    APPROVER_MERGE_SWITCH_REPO,
    APPROVER_MERGE_SWITCH_VARIABLE,
    executeApproverMerge,
    parsePullRequestBranchContext,
    READ_AFTER_WRITE_RETRY_DELAYS_MS
} from '../../../../../../../ai/services/github-workflow/shared/approverMergeExecution.mjs';
import {readApproverFacts, resolveApproverMerge} from '../../../../../../../ai/services/github-workflow/shared/approverMerge.mjs';
import {readMergeHoldComments}                   from '../../../../../../../ai/services/github-workflow/shared/mergeHoldTokens.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'ApproverMergeExecutionTest'}
});

/**
 * @summary Exhaustive adversarial coverage for commit-pinned approver auto-merge execution,
 * aligned with `approverMerge.mjs` (`STOP` / `TALK_INCOMPLETE`) and the two-layer uncached live kill-switch.
 */
test.describe('ai/services/github-workflow/shared/approverMergeExecution (#2784)', () => {
    const HEAD      = 'a'.repeat(40),
          OTHER     = 'b'.repeat(40),
          MERGE_SHA = 'c'.repeat(40),
          OWNER     = 'neomjs',
          REPO      = 'neo',
          PR_NUMBER = 2784,
          AT_09     = '2026-12-26T09:00:00Z',
          AT_10     = '2026-12-26T10:00:00Z',
          AT_10_05  = '2026-12-26T10:05:00Z',
          VIEWER    = {login: 'neo-gpt-emmy', databaseId: 101};

    /** @summary Builds a clean, merge-ready observation matching `buildMergeReadinessProjection`. */
    const readyObservation = (overrides = {}) => {
        const approverMerge = overrides.approverMerge === undefined
            ? {
                allowed: true,
                head   : HEAD,
                review : {login: VIEWER.login, family: 'gpt', submittedAt: AT_10, commit: HEAD},
                reasons: []
            }
            : overrides.approverMerge;

        return {
            verdict         : 'merge-ready-observed',
            state           : 'OPEN',
            mergedAt        : null,
            base            : 'dev',
            head            : HEAD,
            reviewDecision  : 'APPROVED',
            mergeStateStatus: 'CLEAN',
            checksGreen     : true,
            checksVerdict   : 'green',
            reviewRequests  : [],
            acquisition     : {viewer: {login: VIEWER.login}},
            principals      : {githubLogin: VIEWER.login},
            blockers        : [],
            ...overrides,
            approverMerge
        };
    };

    /** @summary Builds a mock REST dispatcher handling the live remote switch, PR reconcile GET, merge PUT, and branch DELETE. */
    const makeRest = ({
        switchHandler = () => ({name: APPROVER_MERGE_SWITCH_VARIABLE, value: 'on'}),
        prHandler     = () => ({merged: false, merge_commit_sha: null, merged_by: null, head: {sha: HEAD}}),
        mergeHandler  = () => ({merged: true, sha: MERGE_SHA}),
        deleteHandler = () => null
    } = {}) => {
        const calls = [];

        const rest = async (method, requestPath, body = null, options = undefined) => {
            calls.push({method, path: requestPath, body, ...(options !== undefined ? {options} : {})});

            if (method === 'GET' && requestPath === APPROVER_MERGE_SWITCH_PATH) {
                return switchHandler(calls.filter(item => item.path === APPROVER_MERGE_SWITCH_PATH).length);
            }

            if (method === 'GET' && requestPath === `/repos/${OWNER}/${REPO}/pulls/${PR_NUMBER}`) {
                return prHandler(requestPath);
            }

            if (method === 'PUT' && requestPath.endsWith('/merge')) {
                return mergeHandler(body, requestPath, options);
            }

            if (method === 'DELETE' && requestPath.includes('/git/refs/heads/')) {
                return deleteHandler(requestPath);
            }

            throw new Error(`Unexpected REST call: ${method} ${requestPath}`);
        };

        return {rest, calls};
    };

    const httpError = (status, detail = 'error') =>
        new Error(`GitHub REST request failed: PUT /repos/${OWNER}/${REPO}/pulls/${PR_NUMBER}/merge -> ${status} ${detail}`);

    const switchHttpError = (status, detail = 'error') =>
        new Error(`GitHub REST request failed: GET ${APPROVER_MERGE_SWITCH_PATH} -> ${status} ${detail}`);

    test('happy path: merges green and checks-none commits with commit-pinned squash and two uncached switch reads', async () => {
        for (const checksVerdict of ['green', 'none']) {
            const {rest, calls} = makeRest();
            let   reads         = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                branchContext    : {headRefName: 'agent/2784-test', isCrossRepository: false, deleteBranchOnMerge: false},
                readReadiness    : async () => { reads++; return readyObservation({checksVerdict}); },
                rest,
                isEnabled        : () => true,
                waitFn           : async () => { throw new Error('must not retry'); }
            });

            expect(receipt, checksVerdict).toMatchObject({
                attempted    : true,
                merged       : true,
                sha          : MERGE_SHA,
                head         : HEAD,
                branchDeleted: true,
                review       : {login: VIEWER.login, family: 'gpt', submittedAt: AT_10, commit: HEAD},
                stopObserved : false,
                checksVerdict,
                attempts     : 1,
                reasons      : []
            });
            expect(receipt.summary).toContain('Approval recorded');
            expect(receipt.summary).toContain(MERGE_SHA.slice(0, 12));
            expect(reads).toBe(1);

            const switchReads = calls.filter(item => item.path === APPROVER_MERGE_SWITCH_PATH),
                  mergeCalls  = calls.filter(item => item.method === 'PUT'),
                  deleteCalls = calls.filter(item => item.method === 'DELETE');

            expect(switchReads).toHaveLength(2);
            expect(mergeCalls).toEqual([{
                method : 'PUT',
                path   : `/repos/${OWNER}/${REPO}/pulls/${PR_NUMBER}/merge`,
                body   : {sha: HEAD, merge_method: 'squash'},
                options: {retry: false}
            }]);
            expect(deleteCalls).toEqual([{
                method: 'DELETE',
                path  : `/repos/${OWNER}/${REPO}/git/refs/heads/agent/2784-test`,
                body  : null
            }]);
        }
    });

    test('push before readiness read stops immediately with HEAD_CHANGED_AFTER_APPROVAL (0 retries, 0 merges)', async () => {
        for (const [label, obs] of [
            ['direct head drift', readyObservation({head: OTHER, approverMerge: {allowed: false, head: OTHER, review: null, reasons: [{code: 'APPROVAL_NOT_ON_HEAD', message: 'stale'}]}})],
            ['SOURCE_CHANGED_DURING_READ with moved final head', {
                verdict : 'unavailable',
                source  : {initial: {base: 'dev', head: HEAD, state: 'OPEN'}, final: {base: 'dev', head: OTHER, state: 'OPEN'}},
                blockers: [{code: 'SOURCE_CHANGED_DURING_READ', message: 'changed'}]
            }],
            ['SOURCE_CHANGED_DURING_READ with moved initial head', {
                verdict : 'unavailable',
                source  : {initial: {base: 'dev', head: OTHER, state: 'OPEN'}, final: {base: 'dev', head: HEAD, state: 'OPEN'}},
                blockers: [{code: 'SOURCE_CHANGED_DURING_READ', message: 'changed'}]
            }]
        ]) {
            const {rest, calls} = makeRest();
            let   waits         = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => obs,
                rest,
                isEnabled        : () => true,
                waitFn           : async () => { waits++; }
            });

            expect(receipt.attempted, label).toBe(false);
            expect(receipt.merged, label).toBe(false);
            expect(receipt.attempts, label).toBe(1);
            expect(waits, label).toBe(0);
            expect(receipt.reasons.map(r => r.code), label).toEqual(['HEAD_CHANGED_AFTER_APPROVAL']);
            expect(calls.filter(c => c.method === 'PUT'), label).toHaveLength(0);
        }
    });

    test('maps REST merge failures (409/405/403/422/500) and unverifiable payloads non-fatally', async () => {
        const cases = [
            ['409 conflict', () => { throw httpError(409, 'Conflict - Head branch was modified'); }, 'MERGE_HEAD_CONFLICT'],
            ['405 not allowed', () => { throw httpError(405, 'Method Not Allowed - Pull Request is not mergeable'); }, 'MERGE_NOT_ALLOWED'],
            ['403 forbidden', () => { throw httpError(403, 'Forbidden'); }, 'MERGE_FORBIDDEN'],
            ['422 validation', () => { throw httpError(422, 'Unprocessable Entity'); }, 'MERGE_VALIDATION_FAILED'],
            ['500 generic', () => { throw httpError(500, 'Internal Server Error'); }, 'MERGE_REQUEST_FAILED'],
            ['merged: false', () => ({merged: false, sha: MERGE_SHA}), 'MERGE_RESPONSE_UNVERIFIABLE'],
            ['missing sha', () => ({merged: true, sha: ''}), 'MERGE_RESPONSE_UNVERIFIABLE'],
            ['null body', () => null, 'MERGE_RESPONSE_UNVERIFIABLE']
        ];

        for (const [label, mergeHandler, expectedCode] of cases) {
            const {rest, calls} = makeRest({mergeHandler});
            const receipt       = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                branchContext    : {headRefName: 'feat/x', isCrossRepository: false, deleteBranchOnMerge: false},
                readReadiness    : async () => readyObservation(),
                rest,
                isEnabled        : () => true
            });

            expect(receipt.attempted, label).toBe(true);
            expect(receipt.merged, label).toBe(false);
            expect(receipt.sha, label).toBeNull();
            expect(receipt.branchDeleted, label).toBeNull();
            expect(receipt.reasons.map(r => r.code), label).toEqual([expectedCode]);
            expect(calls.filter(c => c.method === 'DELETE'), label).toHaveLength(0);
        }
    });

    test('STOP (comment, description, review) and TALK_INCOMPLETE set stopObserved verbatim with 0 retries', async () => {
        const cases = [
            ['STOP in comment', [{code: 'STOP', message: 'peer holds it with [MERGE_HOLD] in a comment.'}], true],
            ['STOP in description', [{code: 'STOP', message: 'author holds it with [MERGE_HOLD] in the description.'}], true],
            ['STOP in review', [{code: 'STOP', message: 'reviewer holds it with [MERGE_HOLD] in a review.'}], true],
            ['TALK_INCOMPLETE', [{code: 'TALK_INCOMPLETE', message: 'Not every comment and review was read.'}], null]
        ];

        for (const [label, approverReasons, expectedStopObserved] of cases) {
            const {rest, calls} = makeRest();
            let   waits         = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => readyObservation({
                    approverMerge: {
                        allowed: false,
                        head   : HEAD,
                        review : {login: VIEWER.login, family: 'gpt', submittedAt: AT_10, commit: HEAD},
                        reasons: approverReasons
                    }
                }),
                rest,
                isEnabled: () => true,
                waitFn   : async () => { waits++; }
            });

            expect(receipt.merged, label).toBe(false);
            expect(receipt.attempted, label).toBe(false);
            expect(receipt.attempts, label).toBe(1);
            expect(waits, label).toBe(0);
            expect(receipt.stopObserved, label).toBe(expectedStopObserved);
            expect(receipt.reasons.map(r => r.code), label).toEqual(approverReasons.map(r => r.code));
            expect(calls.filter(c => c.method === 'PUT'), label).toHaveLength(0);
        }
    });

    test('Sophie two-holder pre-first-approval stop sequence via real resolveApproverMerge + executeApproverMerge', async () => {
        const toHtml        = (text = '') => `<p>${text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replaceAll('\n\n', '</p>\n<p>')}</p>`,
              evalReadiness = async ({comments, onHead, reviewNodes = []}) => {
                  const commentNodes = comments.map(([login, body], index) => ({
                            author    : {login},
                            body,
                            bodyHTML  : toHtml(body),
                            createdAt : `2026-12-26T09:3${index}:00Z`,
                            databaseId: 10 + index
                        })),
                        snapshot     = {
                            number      : PR_NUMBER,
                            baseRefName : 'dev',
                            headRefOid  : HEAD,
                            checks      : {nodes: []},
                            approvals   : {available: true, hasPreviousPage: false, nodes: onHead.map(() => ({oid: HEAD}))},
                            holdComments: readMergeHoldComments({
                                pageInfo: {hasPreviousPage: false},
                                nodes   : commentNodes
                            }),
                            approverFacts: readApproverFacts({
                                author        : {login: 'neo-opus-ada'},
                                body          : 'Resolves #2784',
                                bodyHTML      : '<p>Resolves #2784</p>',
                                changedFiles  : 1,
                                baseRepository: {defaultBranchRef: {name: 'dev'}},
                                comments      : {pageInfo: {hasPreviousPage: false}, nodes: commentNodes},
                                timelineItems : {nodes: []},
                                reviews       : {pageInfo: {hasPreviousPage: false}, nodes: reviewNodes.map(r => ({...r, bodyHTML: r.bodyHTML ?? toHtml(r.body)}))}
                            })
                        },
                        approverMerge = await resolveApproverMerge({
                            repo         : `${OWNER}/${REPO}`,
                            ready        : true,
                            familyVerdict: {headApprovals: onHead},
                            rest         : async () => [{filename: 'src/a.mjs'}],
                            readSnapshot : async () => snapshot,
                            snapshot
                        });

                  return readyObservation({
                      acquisition: {viewer: {login: onHead.at(-1).login}},
                      principals : {githubLogin: onHead.at(-1).login},
                      approverMerge
                  });
              };

        const sophieApproval = {login: 'neo-gpt-sophie', family: 'gpt', submittedAt: AT_10},
              maryamApproval = {login: 'neo-gemini-maryam', family: 'gemini', submittedAt: AT_10_05};

        // 1. Reviewer with no prior review sets [MERGE_HOLD] AND approves -> stays open (no review lifts a stop).
        {
            const {rest, calls} = makeRest();
            const r1            = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: 'neo-gpt-sophie'},
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : () => evalReadiness({
                    comments: [['neo-gpt-sophie', '[MERGE_HOLD] hold pending follow-up check']],
                    onHead  : [sophieApproval]
                }),
                rest,
                isEnabled: () => true
            });

            expect(r1.merged).toBe(false);
            expect(r1.stopObserved).toBe(true);
            expect(r1.reasons.map(r => r.code)).toEqual(['STOP']);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }

        // 2. Second holder sets [MERGE_HOLD] and second reviewer approves -> stays open.
        {
            const {rest, calls} = makeRest();
            const r2            = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: 'neo-gemini-maryam'},
                submittedReview  : {submittedAt: AT_10_05},
                readReadiness    : () => evalReadiness({
                    comments: [
                        ['neo-gpt-sophie', '[MERGE_HOLD] hold pending follow-up check'],
                        ['neo-opus-grace', '[MERGE_HOLD] checking second invariant']
                    ],
                    onHead: [sophieApproval, maryamApproval]
                }),
                rest,
                isEnabled: () => true
            });

            expect(r2.merged).toBe(false);
            expect(r2.stopObserved).toBe(true);
            expect(r2.reasons).toHaveLength(2);
            expect(r2.reasons.every(r => r.code === 'STOP')).toBe(true);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }

        // 3. First issuer releases (removes token from their comment); second holder's stop survives -> stays open.
        {
            const {rest, calls} = makeRest();
            const r3            = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: 'neo-gemini-maryam'},
                readReadiness    : () => evalReadiness({
                    comments: [
                        ['neo-gpt-sophie', 'follow-up check passed'],
                        ['neo-opus-grace', '[MERGE_HOLD] checking second invariant']
                    ],
                    onHead: [sophieApproval, maryamApproval]
                }),
                rest,
                isEnabled: () => true
            });

            expect(r3.merged).toBe(false);
            expect(r3.stopObserved).toBe(true);
            expect(r3.reasons).toHaveLength(1);
            expect(r3.reasons[0].code).toBe('STOP');
            expect(r3.reasons[0].message).toContain('neo-opus-grace');
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }

        // 4. All holders release -> same-head re-check merges!
        {
            const {rest, calls} = makeRest();
            const r4            = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: 'neo-gemini-maryam'},
                readReadiness    : () => evalReadiness({
                    comments: [
                        ['neo-gpt-sophie', 'follow-up check passed'],
                        ['neo-opus-grace', 'second invariant verified']
                    ],
                    onHead: [sophieApproval, maryamApproval]
                }),
                rest,
                isEnabled: () => true
            });

            expect(r4.merged).toBe(true);
            expect(r4.stopObserved).toBe(false);
            expect(r4.sha).toBe(MERGE_SHA);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(1);
        }
    });

    test('second requested reviewer pending expands NOT_READY with concrete deduplicated blockers and actionable summary', async () => {
        const {rest, calls} = makeRest();
        const blocker       = {
            code   : 'STRICT_MERGE_READINESS',
            message: 'outstanding requested reviewer(s) [neo-opus-grace] — an explicit reviewer contract is not strict-merge-ready until each is disposed.'
        };
        let waits = 0;

        const receipt = await executeApproverMerge({
            mode             : 'approval',
            owner            : OWNER,
            repo             : REPO,
            prNumber         : PR_NUMBER,
            verifiedCommitOid: HEAD,
            viewer           : VIEWER,
            submittedReview  : {submittedAt: AT_10},
            readReadiness    : async () => readyObservation({
                verdict       : 'not-merge-ready',
                reviewRequests: ['neo-opus-grace'],
                blockers      : [blocker, {...blocker}],
                approverMerge : {
                    allowed: false,
                    head   : HEAD,
                    review : {login: VIEWER.login, family: 'gpt', submittedAt: AT_10, commit: HEAD},
                    reasons: [{code: 'NOT_READY', message: 'Strict readiness does not hold, see `blockers`.'}]
                }
            }),
            rest,
            isEnabled: () => true,
            waitFn   : async () => { waits++; }
        });

        expect(receipt.merged).toBe(false);
        expect(receipt.attempts).toBe(1);
        expect(waits).toBe(0);
        expect(receipt.reasons).toEqual([
            {code: 'NOT_READY', message: 'Strict readiness does not hold, see `blockers`.'},
            blocker
        ]);
        expect(receipt.summary).toContain('Approval recorded; PR left open.');
        expect(receipt.summary).toContain('neo-opus-grace');
        expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
    });

    test('two-layer kill-switch: per-seat ADR-0019 leaf + uncached fail-closed org-wide repo variable at entry and pre-PUT', async () => {
        // (a) Per-seat reactive AiConfig leaf false at entry -> 0 remote switch reads, 0 readiness reads, 0 PUTs (even if remote is 'on').
        {
            const {rest, calls} = makeRest({switchHandler: () => ({value: 'on'})});
            let   reads         = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                readReadiness    : async () => { reads++; return readyObservation(); },
                rest,
                isEnabled        : () => false
            });

            expect(receipt.merged).toBe(false);
            expect(receipt.attempted).toBe(false);
            expect(receipt.attempts).toBe(0);
            expect(receipt.stopObserved).toBeNull();
            expect(receipt.reasons.map(r => r.code)).toEqual(['APPROVER_MERGE_DISABLED']);
            expect(reads).toBe(0);
            expect(calls).toHaveLength(0);
        }

        // (b) Per-seat reactive AiConfig leaf flipped off right before PUT /merge -> 0 PUTs.
        {
            const {rest, calls} = makeRest({switchHandler: () => ({value: 'on'})});
            let   checks        = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                readReadiness    : async () => readyObservation(),
                rest,
                isEnabled        : () => ++checks === 1
            });

            expect(receipt.merged).toBe(false);
            expect(receipt.attempted).toBe(false);
            expect(receipt.attempts).toBe(1);
            expect(receipt.reasons.map(r => r.code)).toEqual(['APPROVER_MERGE_DISABLED']);
            expect(checks).toBe(2);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }

        // (c) Remote repo variable missing (404) -> APPROVER_MERGE_SWITCH_OFF (door shut by default), 0 readiness reads, 0 PUTs.
        {
            const {rest, calls} = makeRest({switchHandler: () => { throw switchHttpError(404, 'Not Found'); }});
            let   reads         = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                readReadiness    : async () => { reads++; return readyObservation(); },
                rest,
                isEnabled        : () => true
            });

            expect(receipt.merged).toBe(false);
            expect(receipt.attempted).toBe(false);
            expect(receipt.attempts).toBe(0);
            expect(receipt.reasons.map(r => r.code)).toEqual(['APPROVER_MERGE_SWITCH_OFF']);
            expect(receipt.summary).toContain(APPROVER_MERGE_SWITCH_REPO);
            expect(receipt.summary).toContain(APPROVER_MERGE_SWITCH_VARIABLE);
            expect(reads).toBe(0);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }

        // (d) Remote repo variable set to anything other than 'on' ('off', 'false', '', 'true', null) -> APPROVER_MERGE_SWITCH_OFF.
        for (const value of ['off', 'false', '', 'true', null, undefined]) {
            const {rest, calls} = makeRest({switchHandler: () => ({value})});
            let   reads         = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                readReadiness    : async () => { reads++; return readyObservation(); },
                rest,
                isEnabled        : () => true
            });

            expect(receipt.reasons.map(r => r.code), String(value)).toEqual(['APPROVER_MERGE_SWITCH_OFF']);
            expect(reads, String(value)).toBe(0);
            expect(calls.filter(c => c.method === 'PUT'), String(value)).toHaveLength(0);
        }

        // (e) Remote repo variable read error (500 / 403 / network) -> APPROVER_MERGE_SWITCH_UNREADABLE, 0 readiness reads, 0 PUTs.
        for (const err of [switchHttpError(500, 'Internal Server Error'), switchHttpError(403, 'Forbidden'), new Error('ECONNRESET')]) {
            const {rest, calls} = makeRest({switchHandler: () => { throw err; }});
            let   reads         = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                readReadiness    : async () => { reads++; return readyObservation(); },
                rest,
                isEnabled        : () => true
            });

            expect(receipt.reasons.map(r => r.code), err.message).toEqual(['APPROVER_MERGE_SWITCH_UNREADABLE']);
            expect(receipt.attempts, err.message).toBe(0);
            expect(reads, err.message).toBe(0);
            expect(calls.filter(c => c.method === 'PUT'), err.message).toHaveLength(0);
        }

        // (f) Remote repo variable 'on' at entry, flipped to 'off' right before PUT /merge -> 0 PUTs (zero caching!).
        {
            const {rest, calls} = makeRest({
                switchHandler: callNum => ({value: callNum === 1 ? ' ON ' : 'off'})
            });

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                readReadiness    : async () => readyObservation(),
                rest,
                isEnabled        : () => true
            });

            expect(receipt.merged).toBe(false);
            expect(receipt.attempted).toBe(false);
            expect(receipt.attempts).toBe(1);
            expect(receipt.reasons.map(r => r.code)).toEqual(['APPROVER_MERGE_SWITCH_OFF']);
            expect(calls.filter(c => c.path === APPROVER_MERGE_SWITCH_PATH)).toHaveLength(2);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }
    });

    test('isolated ConfigBase leaf defaults to true and parses NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED without mutating singleton', async () => {
        const ConfigBase  = (await import('../../../../../../../ai/mcp/server/github-workflow/configBase.mjs')).default;
        const originalEnv = process.env.NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED;

        try {
            delete process.env.NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED;
            const defaultCfg = Neo.create(ConfigBase);

            try {
                expect(defaultCfg.getData('pullRequest.approverMergeEnabled')).toBe(true);
            } finally {
                defaultCfg.destroy();
            }

            process.env.NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED = 'false';
            const disabledCfg = Neo.create(ConfigBase);

            try {
                expect(disabledCfg.getData('pullRequest.approverMergeEnabled')).toBe(false);
                process.env.NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED = 'true';
                disabledCfg.refreshEnv();
                expect(disabledCfg.getData('pullRequest.approverMergeEnabled')).toBe(true);
            } finally {
                disabledCfg.destroy();
            }
        } finally {
            if (originalEnv === undefined) {
                delete process.env.NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED;
            } else {
                process.env.NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED = originalEnv;
            }
        }
    });

    test('VIEWER_NOT_QUALIFYING_APPROVER, VIEWER_MISMATCH, and APPROVAL_SAME_FAMILY stop immediately with 0 retries', async () => {
        const cases = [
            ['VIEWER_NOT_QUALIFYING_APPROVER', readyObservation({
                approverMerge: {
                    allowed: true,
                    head   : HEAD,
                    review : {login: 'neo-opus-ada', family: 'claude', submittedAt: AT_10_05, commit: HEAD},
                    reasons: []
                }
            }), 'VIEWER_NOT_QUALIFYING_APPROVER'],
            ['VIEWER_MISMATCH via acquisition viewer', readyObservation({
                acquisition: {viewer: {login: 'neo-opus-ada'}},
                principals : {githubLogin: 'neo-opus-ada'}
            }), 'VIEWER_MISMATCH'],
            ['VIEWER_MISMATCH via GITHUB_VIEWER_MISMATCH blocker', {
                verdict : 'unavailable',
                blockers: [{code: 'GITHUB_VIEWER_MISMATCH', message: 'viewer mismatch'}]
            }, 'VIEWER_MISMATCH'],
            ['APPROVAL_SAME_FAMILY', readyObservation({
                verdict      : 'not-merge-ready',
                approverMerge: {
                    allowed: false,
                    head   : HEAD,
                    review : null,
                    reasons: [{code: 'APPROVAL_SAME_FAMILY', message: 'same family only'}]
                }
            }), 'APPROVAL_SAME_FAMILY']
        ];

        for (const [label, obs, expectedCode] of cases) {
            const {rest, calls} = makeRest();
            let   waits         = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => obs,
                rest,
                isEnabled        : () => true,
                waitFn           : async () => { waits++; }
            });

            expect(receipt.merged, label).toBe(false);
            expect(receipt.attempts, label).toBe(1);
            expect(waits, label).toBe(0);
            expect(receipt.reasons.map(r => r.code), label).toEqual([expectedCode]);
            expect(calls.filter(c => c.method === 'PUT'), label).toHaveLength(0);
        }
    });

    test('eventual consistency retries same-head lag with frozen delays [350, 850, 1500] and fails closed on exhaustion', async () => {
        expect(READ_AFTER_WRITE_RETRY_DELAYS_MS).toEqual([350, 850, 1500]);

        // Succeeds on attempt 3: same-head SOURCE_CHANGED_DURING_READ -> viewer still in reviewRequests -> ready.
        {
            const {rest, calls} = makeRest();
            const delays        = [];
            let   step          = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => {
                    step++;
                    if (step === 1) {
                        return {
                            verdict : 'unavailable',
                            source  : {initial: {base: 'dev', head: HEAD, state: 'OPEN'}, final: {base: 'dev', head: HEAD, state: 'OPEN'}},
                            blockers: [{code: 'SOURCE_CHANGED_DURING_READ', message: 'read lag'}]
                        };
                    }
                    if (step === 2) {
                        return readyObservation({
                            verdict       : 'not-merge-ready',
                            reviewRequests: [VIEWER.login],
                            blockers      : [{code: 'STRICT_MERGE_READINESS', message: `outstanding requested reviewer(s) [${VIEWER.login}]`}],
                            approverMerge : {
                                allowed: false,
                                head   : HEAD,
                                review : {login: VIEWER.login, family: 'gpt', submittedAt: AT_10, commit: HEAD},
                                reasons: [{code: 'NOT_READY', message: 'Strict readiness does not hold.'}]
                            }
                        });
                    }
                    return readyObservation();
                },
                rest,
                isEnabled: () => true,
                waitFn   : async ms => { delays.push(ms); }
            });

            expect(receipt.merged).toBe(true);
            expect(receipt.attempts).toBe(3);
            expect(delays).toEqual([350, 850]);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(1);
        }

        // Succeeds on attempt 2: older prior approval visible before viewer's approval lands.
        {
            const {rest} = makeRest();
            const delays = [];
            let   step   = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => {
                    step++;
                    if (step === 1) {
                        return readyObservation({
                            approverMerge: {
                                allowed: true,
                                head   : HEAD,
                                review : {login: 'neo-opus-grace', family: 'claude', submittedAt: AT_09, commit: HEAD},
                                reasons: []
                            }
                        });
                    }
                    return readyObservation();
                },
                rest,
                isEnabled: () => true,
                waitFn   : async ms => { delays.push(ms); }
            });

            expect(receipt.merged).toBe(true);
            expect(receipt.attempts).toBe(2);
            expect(delays).toEqual([350]);
        }

        // Exhaustion on APPROVAL_NOT_ON_HEAD (4 reads, 3 delays, 0 merges).
        {
            const {rest, calls} = makeRest();
            const delays        = [];

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => readyObservation({
                    verdict         : 'not-merge-ready',
                    reviewDecision  : 'REVIEW_REQUIRED',
                    mergeStateStatus: 'BLOCKED',
                    blockers        : [{code: 'STRICT_MERGE_READINESS', message: "reviewDecision is 'REVIEW_REQUIRED', not APPROVED."}],
                    approverMerge   : {
                        allowed: false,
                        head   : HEAD,
                        review : null,
                        reasons: [
                            {code: 'NOT_READY', message: 'Strict readiness does not hold.'},
                            {code: 'APPROVAL_NOT_ON_HEAD', message: 'No approval names head.'}
                        ]
                    }
                }),
                rest,
                isEnabled: () => true,
                waitFn   : async ms => { delays.push(ms); }
            });

            expect(receipt.merged).toBe(false);
            expect(receipt.attempted).toBe(false);
            expect(receipt.attempts).toBe(4);
            expect(delays).toEqual([350, 850, 1500]);
            expect(receipt.reasons[0].code).toBe('APPROVAL_NOT_OBSERVED');
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }

        // Exhaustion on same-head SOURCE_CHANGED_DURING_READ (4 reads, 0 merges).
        {
            const {rest, calls} = makeRest();
            const delays        = [];

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => ({
                    verdict : 'unavailable',
                    source  : {initial: {base: 'dev', head: HEAD, state: 'OPEN'}, final: {base: 'dev', head: HEAD, state: 'OPEN'}},
                    blockers: [{code: 'SOURCE_CHANGED_DURING_READ', message: 'changed during read'}]
                }),
                rest,
                isEnabled: () => true,
                waitFn   : async ms => { delays.push(ms); }
            });

            expect(receipt.merged).toBe(false);
            expect(receipt.attempts).toBe(4);
            expect(delays).toEqual([350, 850, 1500]);
            expect(receipt.reasons.map(r => r.code)).toEqual(['SOURCE_CHANGED_DURING_READ']);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }
    });

    test('GOVERNED_PATH (including approverMergeExecution.mjs itself) and metadata/policy refusals stop with 0 retries', async () => {
        // Real resolveApproverMerge proves approverMergeExecution.mjs itself is governed.
        const governedSnapshot = {
                  number       : PR_NUMBER,
                  baseRefName  : 'dev',
                  headRefOid   : HEAD,
                  checks       : {nodes: []},
                  approvals    : {available: true, hasPreviousPage: false, nodes: [{oid: HEAD}]},
                  holdComments : readMergeHoldComments({pageInfo: {hasPreviousPage: false}, nodes: []}),
                  approverFacts: readApproverFacts({
                      author        : {login: 'neo-opus-ada'},
                      body          : 'Resolves #2784',
                      bodyHTML      : '<p>Resolves #2784</p>',
                      changedFiles  : 1,
                      baseRepository: {defaultBranchRef: {name: 'dev'}},
                      comments      : {pageInfo: {hasPreviousPage: false}, nodes: []},
                      timelineItems : {nodes: []},
                      reviews       : {pageInfo: {hasPreviousPage: false}, nodes: []}
                  })
              },
              governedVerdict  = await resolveApproverMerge({
                  repo         : `${OWNER}/${REPO}`,
                  ready        : true,
                  familyVerdict: {headApprovals: [{login: VIEWER.login, family: 'gpt', submittedAt: AT_10}]},
                  rest         : async () => [{filename: 'ai/services/github-workflow/shared/approverMergeExecution.mjs'}],
                  readSnapshot : async () => governedSnapshot,
                  snapshot     : governedSnapshot
              });

        expect(governedVerdict.allowed).toBe(false);
        expect(governedVerdict.reasons.map(r => r.code)).toEqual(['GOVERNED_PATH']);

        const deterministicCases = [
            ['GOVERNED_PATH (self)', readyObservation({approverMerge: governedVerdict}), 'GOVERNED_PATH'],
            ['PATHS_INCOMPLETE', readyObservation({approverMerge: {allowed: false, head: HEAD, review: null, reasons: [{code: 'PATHS_INCOMPLETE', message: 'incomplete'}]}}), 'PATHS_INCOMPLETE'],
            ['BASE_NOT_DEFAULT', readyObservation({base: 'main', approverMerge: {allowed: false, head: HEAD, review: null, reasons: [{code: 'BASE_NOT_DEFAULT', message: 'non-default'}]}}), 'BASE_NOT_DEFAULT'],
            ['APPROVAL_BEFORE_FORCE_PUSH', readyObservation({approverMerge: {allowed: false, head: HEAD, review: null, reasons: [{code: 'APPROVAL_BEFORE_FORCE_PUSH', message: 'force-pushed'}]}}), 'APPROVAL_BEFORE_FORCE_PUSH'],
            ['FORCE_PUSHES_UNREAD', readyObservation({approverMerge: {allowed: false, head: HEAD, review: null, reasons: [{code: 'FORCE_PUSHES_UNREAD', message: 'unread'}]}}), 'FORCE_PUSHES_UNREAD'],
            ['failing check', readyObservation({verdict: 'not-merge-ready', checksGreen: false, checksVerdict: 'not-green', blockers: [{code: 'FAILING', message: 'ci failed'}], approverMerge: {allowed: false, head: HEAD, review: null, reasons: [{code: 'NOT_READY', message: 'not ready'}, {code: 'APPROVAL_NOT_ON_HEAD', message: 'not on head'}]}}), 'FAILING'],
            ['dirty mergeable', readyObservation({verdict: 'not-merge-ready', mergeStateStatus: 'DIRTY', blockers: [{code: 'STRICT_MERGE_READINESS', message: "mergeStateStatus is 'DIRTY'"}], approverMerge: {allowed: false, head: HEAD, review: null, reasons: [{code: 'NOT_READY', message: 'not ready'}, {code: 'APPROVAL_NOT_ON_HEAD', message: 'not on head'}]}}), 'STRICT_MERGE_READINESS'],
            ['active CHANGES_REQUESTED', readyObservation({verdict: 'not-merge-ready', reviewDecision: 'CHANGES_REQUESTED', blockers: [{code: 'STRICT_MERGE_READINESS', message: "reviewDecision is 'CHANGES_REQUESTED'"}], approverMerge: {allowed: false, head: HEAD, review: null, reasons: [{code: 'NOT_READY', message: 'not ready'}, {code: 'APPROVAL_NOT_ON_HEAD', message: 'not on head'}]}}), 'STRICT_MERGE_READINESS'],
            ['family-evidence-unavailable', readyObservation({verdict: 'unavailable', blockers: [{code: 'family-evidence-unavailable', message: 'unavailable'}], approverMerge: {allowed: false, head: HEAD, review: null, reasons: [{code: 'NOT_READY', message: 'not ready'}]}}), 'family-evidence-unavailable']
        ];

        for (const [label, obs, expectedCode] of deterministicCases) {
            const {rest, calls} = makeRest();
            let   waits         = 0;

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => obs,
                rest,
                isEnabled        : () => true,
                waitFn           : async () => { waits++; }
            });

            expect(receipt.merged, label).toBe(false);
            expect(receipt.attempts, label).toBe(1);
            expect(waits, label).toBe(0);
            expect(receipt.reasons.map(r => r.code), label).toContain(expectedCode);
            expect(calls.filter(c => c.method === 'PUT'), label).toHaveLength(0);
        }
    });

    test('branch deletion matrix covers repo-managed, 204/404/422/500, fork, base-ref, and REST parser', async () => {
        expect(parsePullRequestBranchContext({
            head: {ref: 'agent/feat', repo: {full_name: 'neomjs/neo'}},
            base: {repo: {full_name: 'neomjs/neo', delete_branch_on_merge: false}}
        })).toEqual({headRefName: 'agent/feat', isCrossRepository: false, deleteBranchOnMerge: false});

        expect(parsePullRequestBranchContext({
            head: {ref: 'patch-1', repo: {full_name: 'contributor/neo'}},
            base: {repo: {full_name: 'neomjs/neo', delete_branch_on_merge: true}}
        })).toEqual({headRefName: 'patch-1', isCrossRepository: true, deleteBranchOnMerge: true});

        expect(parsePullRequestBranchContext({
            head: {ref: 'deleted-fork', repo: null},
            base: {repo: {full_name: 'neomjs/neo'}}
        })).toEqual({headRefName: 'deleted-fork', isCrossRepository: true, deleteBranchOnMerge: null});

        const matrix = [
            ['repo-managed', {headRefName: 'feat/a', isCrossRepository: false, deleteBranchOnMerge: true}, () => { throw new Error('must not delete'); }, 'repo-managed', 0],
            ['204 deleted', {headRefName: 'feat/a', isCrossRepository: false, deleteBranchOnMerge: false}, () => null, true, 1],
            ['404 already gone', {headRefName: 'feat/a', isCrossRepository: false, deleteBranchOnMerge: false}, () => { throw new Error('HTTP 404'); }, true, 1],
            ['422 already gone', {headRefName: 'feat/a', isCrossRepository: false, deleteBranchOnMerge: false}, () => { throw new Error('HTTP 422'); }, true, 1],
            ['500 non-fatal', {headRefName: 'feat/a', isCrossRepository: false, deleteBranchOnMerge: false}, () => { throw new Error('HTTP 500'); }, false, 1],
            ['fork PR', {headRefName: 'feat/a', isCrossRepository: true, deleteBranchOnMerge: false}, () => { throw new Error('must not delete fork'); }, null, 0],
            ['isCrossRepository null', {headRefName: 'feat/unknown-repo', isCrossRepository: null, deleteBranchOnMerge: false}, () => { throw new Error('must not delete when cross-repo is unknown'); }, null, 0],
            ['head equals base', {headRefName: 'dev', isCrossRepository: false, deleteBranchOnMerge: false}, () => { throw new Error('must not delete base'); }, null, 0]
        ];

        for (const [label, branchContext, deleteHandler, expectedDeleted, expectedDeleteCalls] of matrix) {
            const {rest, calls} = makeRest({deleteHandler});
            const receipt       = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                branchContext,
                readReadiness    : async () => readyObservation(),
                rest,
                isEnabled        : () => true
            });

            expect(receipt.merged, label).toBe(true);
            expect(receipt.sha, label).toBe(MERGE_SHA);
            expect(receipt.branchDeleted, label).toBe(expectedDeleted);
            expect(calls.filter(c => c.method === 'DELETE'), label).toHaveLength(expectedDeleteCalls);
        }

        // Slashed branch preserves literal '/', special chars encode per segment, traversal/empty segments refuse.
        {
            const {rest, calls} = makeRest();
            const receipt       = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                branchContext    : {headRefName: 'agent/2784-approver-merge-door', isCrossRepository: false, deleteBranchOnMerge: false},
                readReadiness    : async () => readyObservation(),
                rest,
                isEnabled        : () => true
            });

            expect(receipt.branchDeleted).toBe(true);
            expect(calls.filter(c => c.method === 'DELETE')).toEqual([{
                method: 'DELETE',
                path  : `/repos/${OWNER}/${REPO}/git/refs/heads/agent/2784-approver-merge-door`,
                body  : null
            }]);
        }

        {
            const {rest, calls} = makeRest();
            const receipt       = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                branchContext    : {headRefName: 'feat/a#b c', isCrossRepository: false, deleteBranchOnMerge: false},
                readReadiness    : async () => readyObservation(),
                rest,
                isEnabled        : () => true
            });

            expect(receipt.branchDeleted).toBe(true);
            expect(calls.filter(c => c.method === 'DELETE')).toEqual([{
                method: 'DELETE',
                path  : `/repos/${OWNER}/${REPO}/git/refs/heads/feat/a%23b%20c`,
                body  : null
            }]);
        }

        for (const badRef of ['agent/../dev', 'agent/./foo', '/leading', 'trailing/', 'a//b']) {
            const {rest, calls} = makeRest();
            const receipt       = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                branchContext    : {headRefName: badRef, isCrossRepository: false, deleteBranchOnMerge: false},
                readReadiness    : async () => readyObservation(),
                rest,
                isEnabled        : () => true
            });

            expect(receipt.merged, badRef).toBe(true);
            expect(receipt.branchDeleted, badRef).toBeNull();
            expect(calls.filter(c => c.method === 'DELETE'), badRef).toHaveLength(0);
        }
    });

    test('recheck mode executes a single fresh read with zero retries even on approval lag', async () => {
        const {rest, calls} = makeRest();
        let   waits         = 0;

        const refused = await executeApproverMerge({
            mode             : 'recheck',
            owner            : OWNER,
            repo             : REPO,
            prNumber         : PR_NUMBER,
            verifiedCommitOid: HEAD,
            viewer           : VIEWER,
            readReadiness    : async () => readyObservation({
                verdict      : 'not-merge-ready',
                approverMerge: {
                    allowed: false,
                    head   : HEAD,
                    review : null,
                    reasons: [{code: 'APPROVAL_NOT_ON_HEAD', message: 'No approval names head.'}]
                }
            }),
            rest,
            isEnabled: () => true,
            waitFn   : async () => { waits++; }
        });

        expect(refused.merged).toBe(false);
        expect(refused.attempts).toBe(1);
        expect(waits).toBe(0);
        expect(refused.summary).toContain('Re-check stopped; PR left open.');
        expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
    });

    test('CHECKS_RUNNING stops immediately with 0 retries, names the checks, and directs merge_approved_pull_request', async () => {
        const {rest, calls} = makeRest();
        let   waits         = 0;

        const refused = await executeApproverMerge({
            mode             : 'approval',
            owner            : OWNER,
            repo             : REPO,
            prNumber         : PR_NUMBER,
            verifiedCommitOid: HEAD,
            viewer           : VIEWER,
            submittedReview  : {submittedAt: AT_10},
            readReadiness    : async () => readyObservation({
                verdict      : 'merge-ready-observed',
                checksVerdict: 'green',
                approverMerge: {
                    allowed: false,
                    head   : HEAD,
                    review : {login: VIEWER.login, family: 'gemini', submittedAt: AT_10, commit: HEAD},
                    reasons: [{code: 'CHECKS_RUNNING', message: 'Still running: CodeQL, integration-parity.'}]
                }
            }),
            rest,
            isEnabled: () => true,
            waitFn   : async () => { waits++; }
        });

        expect(refused.merged).toBe(false);
        expect(refused.attempts).toBe(1);
        expect(waits).toBe(0);
        expect(refused.reasons.map(r => r.code)).toEqual(['CHECKS_RUNNING']);
        expect(refused.summary).toContain('Still running: CodeQL, integration-parity.');
        expect(refused.summary).toContain('merge_approved_pull_request');
        expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
    });

    test('CHANGED_DURING_READ retries boundedly on same head in approval mode, fails closed on exhaustion, and never retries in recheck mode', async () => {
        const changedObservation = () => readyObservation({
            verdict      : 'merge-ready-observed',
            approverMerge: {
                allowed: false,
                head   : HEAD,
                review : {login: VIEWER.login, family: 'gemini', submittedAt: AT_10, commit: HEAD},
                reasons: [{code: 'CHANGED_DURING_READ', message: 'The pull request or its target moved while the files were read. Ask again.'}]
            }
        });

        // Recovers on 2nd read in approval mode.
        {
            const {rest, calls} = makeRest();
            const delays        = [];
            let   reads         = 0;

            const merged = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => (++reads === 1 ? changedObservation() : readyObservation()),
                rest,
                isEnabled        : () => true,
                waitFn           : async ms => { delays.push(ms); }
            });

            expect(merged.merged).toBe(true);
            expect(merged.attempts).toBe(2);
            expect(delays).toEqual([350]);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(1);
        }

        // Exhausts after 4 reads preserving CHANGED_DURING_READ.
        {
            const {rest, calls} = makeRest();
            const delays        = [];

            const exhausted = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => changedObservation(),
                rest,
                isEnabled        : () => true,
                waitFn           : async ms => { delays.push(ms); }
            });

            expect(exhausted.merged).toBe(false);
            expect(exhausted.attempts).toBe(4);
            expect(delays).toEqual([350, 850, 1500]);
            expect(exhausted.reasons.map(r => r.code)).toEqual(['CHANGED_DURING_READ']);
            expect(exhausted.summary).toContain('merge_approved_pull_request');
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }

        // Zero retries in recheck mode.
        {
            const {rest, calls} = makeRest();
            let   waits         = 0;

            const recheckRefused = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                readReadiness    : async () => changedObservation(),
                rest,
                isEnabled        : () => true,
                waitFn           : async () => { waits++; }
            });

            expect(recheckRefused.merged).toBe(false);
            expect(recheckRefused.attempts).toBe(1);
            expect(waits).toBe(0);
            expect(recheckRefused.reasons.map(r => r.code)).toEqual(['CHANGED_DURING_READ']);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }
    });

    test('simultaneous second approver race: one merges cleanly, the other receives a clear non-fatal refusal', async () => {
        const secondViewer = {login: 'neo-opus-ada'};
        let   mergedOnce   = false;

        const {rest} = makeRest({
            mergeHandler: () => {
                if (!mergedOnce) {
                    mergedOnce = true;
                    return {merged: true, sha: MERGE_SHA};
                }
                throw new Error('GitHub REST request failed: PUT /repos/neomjs/neo/pulls/2784/merge -> 405 Method Not Allowed - Pull Request is not mergeable');
            }
        });

        const [first, second] = await Promise.all([
            executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => readyObservation(),
                rest,
                isEnabled        : () => true
            }),
            executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : secondViewer,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => readyObservation({
                    acquisition  : {viewer: {login: secondViewer.login}},
                    principals   : {githubLogin: secondViewer.login},
                    approverMerge: {
                        allowed: true,
                        head   : HEAD,
                        review : {login: secondViewer.login, family: 'claude', submittedAt: AT_10, commit: HEAD},
                        reasons: []
                    }
                }),
                rest,
                isEnabled        : () => true
            })
        ]);

        const outcomes = [first, second];

        expect(outcomes.filter(r => r.merged)).toHaveLength(1);
        const loser = outcomes.find(r => !r.merged);
        expect(loser.attempted).toBe(true);
        expect(loser.reasons.map(r => r.code)).toEqual(['MERGE_NOT_ALLOWED']);
        expect(loser.summary).toContain('HTTP 405');
    });

    test('a merge whose answer got lost (502 or network reset) is reported as merged, and is sent once with real GraphqlService.rest', async () => {
        const {default: GraphqlService} = await import('../../../../../../../ai/services/github-workflow/GraphqlService.mjs'),
              json                      = (status, body) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}}),
              before                    = globalThis.fetch,
              beforeToken               = GraphqlService.authTokenOverride;

        GraphqlService.authTokenOverride = 'test-token-ra2';

        // 1. 502 after GitHub actually merged: sent ONCE, reconciled as merged, never says "left open".
        {
            let merged = false, sent = 0;

            globalThis.fetch = async (url, {method}) => {
                if (String(url).includes('/actions/variables/')) return json(200, {value: 'on'});
                if (method === 'GET') return json(200, {merged, merge_commit_sha: MERGE_SHA, head: {sha: HEAD}});
                sent++;
                if (merged) return json(405, {message: 'Pull Request is not mergeable'});
                merged = true;
                return json(502, {message: 'Server Error'});
            };

            try {
                const receipt = await executeApproverMerge({
                    mode             : 'approval',
                    owner            : OWNER,
                    repo             : REPO,
                    prNumber         : PR_NUMBER,
                    verifiedCommitOid: HEAD,
                    viewer           : VIEWER,
                    readReadiness    : async () => readyObservation(),
                    rest             : GraphqlService.rest.bind(GraphqlService),
                    isEnabled        : () => true
                });

                expect(sent).toBe(1);
                expect(receipt).toMatchObject({attempted: true, merged: true, sha: MERGE_SHA, reasons: []});
                expect(receipt.summary).not.toContain('left open');
            } finally {
                globalThis.fetch = before;
            }
        }

        // 2. Network reset after GitHub actually merged: sent ONCE, reconciled as merged.
        {
            let merged = false, sent = 0;

            globalThis.fetch = async (url, {method}) => {
                if (String(url).includes('/actions/variables/')) return json(200, {value: 'on'});
                if (method === 'GET') return json(200, {merged, merge_commit_sha: MERGE_SHA, merged_by: {login: VIEWER.login}, head: {sha: HEAD}});
                sent++;
                merged = true;
                throw new Error('fetch failed: socket hang up');
            };

            try {
                const receipt = await executeApproverMerge({
                    mode             : 'approval',
                    owner            : OWNER,
                    repo             : REPO,
                    prNumber         : PR_NUMBER,
                    verifiedCommitOid: HEAD,
                    viewer           : VIEWER,
                    readReadiness    : async () => readyObservation(),
                    rest             : GraphqlService.rest.bind(GraphqlService),
                    isEnabled        : () => true
                });

                expect(sent).toBe(1);
                expect(receipt).toMatchObject({attempted: true, merged: true, sha: MERGE_SHA, mergedBy: VIEWER.login, reasons: []});
                expect(receipt.summary).not.toContain('left open');
            } finally {
                globalThis.fetch                 = before;
                GraphqlService.authTokenOverride = beforeToken;
            }
        }
    });

    test('already-merged PR (in readiness or merged concurrently by another actor on PUT 405) is never reported as open', async () => {
        // 1. Already MERGED observed in readiness (0 PUT calls, reconciled commit + mergedBy).
        {
            const {rest, calls} = makeRest({
                prHandler: () => ({merged: true, merge_commit_sha: MERGE_SHA, merged_by: {login: 'neo-opus-ada'}, head: {sha: HEAD}})
            });

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                readReadiness    : async () => readyObservation({
                    verdict      : 'not-merge-ready',
                    state        : 'MERGED',
                    mergedAt     : AT_10_05,
                    blockers     : [{code: 'STRICT_MERGE_READINESS', message: "state is 'MERGED', not OPEN"}],
                    approverMerge: {allowed: false, head: HEAD, review: null, reasons: [{code: 'NOT_READY', message: 'not ready'}]}
                }),
                rest,
                isEnabled        : () => true
            });

            expect(receipt).toMatchObject({
                attempted    : false,
                merged       : true,
                sha          : MERGE_SHA,
                mergedBy     : 'neo-opus-ada',
                branchDeleted: null,
                reasons      : []
            });
            expect(receipt.summary).toContain('already merged');
            expect(receipt.summary).toContain(MERGE_SHA.slice(0, 12));
            expect(receipt.summary).toContain('@neo-opus-ada');
            expect(receipt.summary).not.toContain('left open');
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }

        // 2. Concurrent merge by another actor between readiness and PUT /merge -> 405 reconciled truthfully.
        {
            const {rest, calls} = makeRest({
                mergeHandler: () => { throw httpError(405, 'Pull Request is not mergeable'); },
                prHandler   : () => ({merged: true, merge_commit_sha: MERGE_SHA, merged_by: {login: 'neo-opus-ada'}, head: {sha: HEAD}})
            });

            const receipt = await executeApproverMerge({
                mode             : 'approval',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                submittedReview  : {submittedAt: AT_10},
                branchContext    : {headRefName: 'feat/concurrent', isCrossRepository: false, deleteBranchOnMerge: false},
                readReadiness    : async () => readyObservation(),
                rest,
                isEnabled        : () => true
            });

            expect(receipt).toMatchObject({
                attempted    : true,
                merged       : true,
                sha          : MERGE_SHA,
                mergedBy     : 'neo-opus-ada',
                branchDeleted: null,
                reasons      : []
            });
            expect(receipt.summary).toContain('already merged');
            expect(receipt.summary).toContain('@neo-opus-ada');
            expect(receipt.summary).not.toContain('left open');
            expect(calls.filter(c => c.method === 'DELETE')).toHaveLength(0);
        }
    });

    test('passesStrictPostReadGate refuses re-check when standing approval commit or readiness head differs from pinned head_sha', async () => {
        const cases = [
            [
                'approval stands on OTHER while re-check names HEAD',
                readyObservation({
                    head         : HEAD,
                    approverMerge: {
                        allowed: true,
                        head   : HEAD,
                        review : {login: VIEWER.login, family: 'gpt', submittedAt: AT_10, commit: OTHER},
                        reasons: []
                    }
                }),
                'APPROVAL_NOT_ON_HEAD'
            ],
            [
                'approverMerge.head is OTHER while re-check names HEAD',
                readyObservation({
                    head         : HEAD,
                    approverMerge: {
                        allowed: true,
                        head   : OTHER,
                        review : {login: VIEWER.login, family: 'gpt', submittedAt: AT_10, commit: HEAD},
                        reasons: []
                    }
                }),
                'HEAD_CHANGED_AFTER_APPROVAL'
            ],
            [
                'readiness.head is OTHER while re-check names HEAD',
                readyObservation({
                    head         : OTHER,
                    approverMerge: {
                        allowed: true,
                        head   : HEAD,
                        review : {login: VIEWER.login, family: 'gpt', submittedAt: AT_10, commit: HEAD},
                        reasons: []
                    }
                }),
                'HEAD_CHANGED_AFTER_APPROVAL'
            ]
        ];

        for (const [label, obs, expectedCode] of cases) {
            const {rest, calls} = makeRest();
            const receipt       = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                readReadiness    : async () => obs,
                rest,
                isEnabled        : () => true
            });

            expect(receipt.merged, label).toBe(false);
            expect(receipt.attempted, label).toBe(false);
            expect(receipt.reasons.map(r => r.code), label).toEqual([expectedCode]);
            expect(calls.filter(c => c.method === 'PUT'), label).toHaveLength(0);
        }
    });

    test('multi-approver admission lets any standing post-force-push cross-family approver merge while refusing all others', async () => {
        const earlierApprover  = {login: 'neo-gemini-maryam', family: 'gemini', submittedAt: AT_10},
              laterApprover    = {login: 'neo-gpt-euclid', family: 'gpt', submittedAt: AT_10_05},
              buildRealVerdict = async ({onHead, forcePushedAt = null, reviewSubmissions = []}) => {
                  const snapshot = {
                      number       : PR_NUMBER,
                      baseRefName  : 'dev',
                      headRefOid   : HEAD,
                      checks       : {nodes: []},
                      approvals    : {available: true, hasPreviousPage: false, nodes: onHead.map(a => ({oid: HEAD, submittedAt: a.submittedAt, author: {login: a.login}}))},
                      reviewSubmissions,
                      holdComments : readMergeHoldComments({pageInfo: {hasPreviousPage: false}, nodes: []}),
                      approverFacts: readApproverFacts({
                          author        : {login: 'neo-fable-mnemosyne'},
                          body          : 'Resolves #1',
                          bodyHTML      : '<p>Resolves #1</p>',
                          changedFiles  : 1,
                          baseRepository: {defaultBranchRef: {name: 'dev'}},
                          comments      : {pageInfo: {hasPreviousPage: false}, nodes: []},
                          timelineItems : {nodes: forcePushedAt ? [{createdAt: forcePushedAt}] : []},
                          reviews       : {pageInfo: {hasPreviousPage: false}, nodes: []}
                      })
                  };

                  return resolveApproverMerge({
                      repo         : `${OWNER}/${REPO}`,
                      ready        : true,
                      familyVerdict: {headApprovals: onHead},
                      rest         : async () => [{filename: 'src/a.mjs'}],
                      readSnapshot : async () => snapshot,
                      snapshot
                  });
              };

        // 1. Two standing post-force-push cross-family approvers: earlier approver A AND later approver B both execute commit-pinned PUT /merge.
        const bothVerdict = await buildRealVerdict({onHead: [earlierApprover, laterApprover]});

        expect(bothVerdict.allowed).toBe(true);
        expect(bothVerdict.review.login).toBe(laterApprover.login);
        expect(bothVerdict.qualifyingLogins).toEqual([earlierApprover.login, laterApprover.login]);

        for (const actor of [earlierApprover, laterApprover]) {
            const {rest, calls} = makeRest();
            const receipt       = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: actor.login},
                readReadiness    : async () => readyObservation({
                    acquisition  : {viewer: {login: actor.login}},
                    principals   : {githubLogin: actor.login},
                    approverMerge: bothVerdict
                }),
                rest,
                isEnabled        : () => true
            });

            expect(receipt.merged, actor.login).toBe(true);
            expect(receipt.attempted, actor.login).toBe(true);
            expect(receipt.sha, actor.login).toBe(MERGE_SHA);
            expect(receipt.reasons, actor.login).toEqual([]);
            expect(calls.filter(c => c.method === 'PUT'), actor.login).toEqual([{
                method : 'PUT',
                path   : `/repos/${OWNER}/${REPO}/pulls/${PR_NUMBER}/merge`,
                body   : {sha: HEAD, merge_method: 'squash'},
                options: {retry: false}
            }]);
        }

        // 2. Unrelated third seat or PR author is refused with VIEWER_NOT_QUALIFYING_APPROVER naming all qualifying logins.
        for (const deniedLogin of ['neo-opus-vega', 'neo-fable-mnemosyne']) {
            const {rest, calls} = makeRest();
            const receipt       = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: deniedLogin},
                readReadiness    : async () => readyObservation({
                    acquisition  : {viewer: {login: deniedLogin}},
                    principals   : {githubLogin: deniedLogin},
                    approverMerge: bothVerdict
                }),
                rest,
                isEnabled        : () => true
            });

            expect(receipt.merged, deniedLogin).toBe(false);
            expect(receipt.attempted, deniedLogin).toBe(false);
            expect(receipt.reasons.map(r => r.code), deniedLogin).toEqual(['VIEWER_NOT_QUALIFYING_APPROVER']);
            expect(receipt.reasons[0].message, deniedLogin).toContain(earlierApprover.login);
            expect(receipt.reasons[0].message, deniedLogin).toContain(laterApprover.login);
            expect(calls.filter(c => c.method === 'PUT'), deniedLogin).toHaveLength(0);
        }

        // 3. Explicit empty qualifyingLogins fails closed even if legacy review.login matches viewer.
        {
            const {rest, calls} = makeRest();
            const receipt       = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : VIEWER,
                readReadiness    : async () => readyObservation({
                    approverMerge: {
                        allowed         : true,
                        head            : HEAD,
                        review          : {login: VIEWER.login, family: 'gpt', submittedAt: AT_10, commit: HEAD},
                        qualifyingLogins: [],
                        reasons         : []
                    }
                }),
                rest,
                isEnabled        : () => true
            });

            expect(receipt.merged).toBe(false);
            expect(receipt.reasons.map(r => r.code)).toEqual(['VIEWER_NOT_QUALIFYING_APPROVER']);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
        }

        // 4. Force-push boundary: earlier A predates forcePushedAt, later B postdates it -> only B is admitted; A is refused.
        const postForcePushVerdict = await buildRealVerdict({
            onHead       : [{...earlierApprover, submittedAt: AT_09}, laterApprover],
            forcePushedAt: AT_10
        });

        expect(postForcePushVerdict.qualifyingLogins).toEqual([laterApprover.login]);
        {
            const {rest, calls} = makeRest();
            const deniedEarly   = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: earlierApprover.login},
                readReadiness    : async () => readyObservation({
                    acquisition  : {viewer: {login: earlierApprover.login}},
                    principals   : {githubLogin: earlierApprover.login},
                    approverMerge: postForcePushVerdict
                }),
                rest,
                isEnabled        : () => true
            });

            expect(deniedEarly.merged).toBe(false);
            expect(deniedEarly.reasons.map(r => r.code)).toEqual(['VIEWER_NOT_QUALIFYING_APPROVER']);
            expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);

            const {rest: restB, calls: callsB} = makeRest();
            const allowedLate                  = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: laterApprover.login},
                readReadiness    : async () => readyObservation({
                    acquisition  : {viewer: {login: laterApprover.login}},
                    principals   : {githubLogin: laterApprover.login},
                    approverMerge: postForcePushVerdict
                }),
                rest     : restB,
                isEnabled: () => true
            });

            expect(allowedLate.merged).toBe(true);
            expect(callsB.filter(c => c.method === 'PUT')).toHaveLength(1);
        }

        // 5. Superseded review: earlier A approved then submitted CHANGES_REQUESTED/DISMISSED while B stands -> A refused, B succeeds.
        for (const revokingState of ['CHANGES_REQUESTED', 'DISMISSED']) {
            const supersededVerdict = await buildRealVerdict({
                onHead           : [earlierApprover, laterApprover],
                reviewSubmissions: [
                    {login: earlierApprover.login, state: 'APPROVED', submittedAt: AT_10},
                    {login: earlierApprover.login, state: revokingState, submittedAt: '2026-12-26T10:02:00Z'},
                    {login: laterApprover.login, state: 'APPROVED', submittedAt: AT_10_05}
                ]
            });

            expect(supersededVerdict.qualifyingLogins, revokingState).toEqual([laterApprover.login]);

            const {rest, calls} = makeRest();
            const denied        = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: earlierApprover.login},
                readReadiness    : async () => readyObservation({
                    acquisition  : {viewer: {login: earlierApprover.login}},
                    principals   : {githubLogin: earlierApprover.login},
                    approverMerge: supersededVerdict
                }),
                rest,
                isEnabled        : () => true
            });

            expect(denied.merged, revokingState).toBe(false);
            expect(denied.reasons.map(r => r.code), revokingState).toEqual(['VIEWER_NOT_QUALIFYING_APPROVER']);
            expect(calls.filter(c => c.method === 'PUT'), revokingState).toHaveLength(0);
        }

        // 6. Concurrent two-approver race: B merges first; A's PUT /merge hits 405 and reconciles truthfully as already merged by B with no error.
        {
            let mergedBy = null;

            const {rest, calls} = makeRest({
                mergeHandler: () => {
                    if (!mergedBy) {
                        mergedBy = laterApprover.login;
                        return {merged: true, sha: MERGE_SHA};
                    }
                    throw httpError(405, 'Pull Request is not mergeable');
                },
                prHandler   : () => ({
                    merged          : Boolean(mergedBy),
                    merge_commit_sha: mergedBy ? MERGE_SHA : null,
                    merged_by       : mergedBy ? {login: mergedBy} : null,
                    head            : {sha: HEAD}
                })
            });

            const winner = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: laterApprover.login},
                branchContext    : {headRefName: 'feat/race', isCrossRepository: false, deleteBranchOnMerge: false},
                readReadiness    : async () => readyObservation({
                    acquisition  : {viewer: {login: laterApprover.login}},
                    principals   : {githubLogin: laterApprover.login},
                    approverMerge: bothVerdict
                }),
                rest,
                isEnabled        : () => true
            });

            const second = await executeApproverMerge({
                mode             : 'recheck',
                owner            : OWNER,
                repo             : REPO,
                prNumber         : PR_NUMBER,
                verifiedCommitOid: HEAD,
                viewer           : {login: earlierApprover.login},
                branchContext    : {headRefName: 'feat/race', isCrossRepository: false, deleteBranchOnMerge: false},
                readReadiness    : async () => readyObservation({
                    acquisition  : {viewer: {login: earlierApprover.login}},
                    principals   : {githubLogin: earlierApprover.login},
                    approverMerge: bothVerdict
                }),
                rest,
                isEnabled        : () => true
            });

            expect(winner).toMatchObject({attempted: true, merged: true, sha: MERGE_SHA, branchDeleted: true, reasons: []});
            expect(second).toMatchObject({
                attempted    : true,
                merged       : true,
                sha          : MERGE_SHA,
                mergedBy     : laterApprover.login,
                branchDeleted: null,
                reasons      : []
            });
            expect(second.summary).toContain('already merged');
            expect(second.summary).toContain(`@${laterApprover.login}`);
            expect(second.summary).not.toContain('left open');
            expect(calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
        }
    });
});
