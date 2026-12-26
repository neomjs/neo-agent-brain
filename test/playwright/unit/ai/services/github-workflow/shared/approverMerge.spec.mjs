import {expect, test}                            from '@playwright/test';
import {readApproverFacts, resolveApproverMerge} from '../../../../../../../ai/services/github-workflow/shared/approverMerge.mjs';
import {readMergeHoldComments}                   from '../../../../../../../ai/services/github-workflow/shared/mergeHoldTokens.mjs';

/**
 * @summary The approver's verdict (`approverMerge`): every rule passes once and refuses once, by its own reason.
 */
test.describe('ai/services/github-workflow/shared/approverMerge', () => {
    const HEAD = 'a'.repeat(40), OLD = 'b'.repeat(40), at = time => `2026-12-26T${time}:00Z`;

    /** A pull request that an approver may merge: approved on its head at 10:00 by a seat of another family, one plain file. */
    const verdict = async ({
        repo = 'neomjs/neo', files = ['src/a.mjs'], changedFiles, onHead = [{login: 'reviewer', family: 'gpt', submittedAt: at('10:00')}],
        approvals = [{oid: HEAD}], comments = [], truncated = false, reviewsRead = {available: true, hasPreviousPage: false}, ready = true, rest, node = {}, base = 'dev'
    } = {}) => {
        const rows = files.map(file => typeof file === 'string' ? {filename: file} : file), paths = [];

        return {
            paths,
            ...await resolveApproverMerge({
                repo, ready,
                familyVerdict: {headApprovals: onHead},
                rest         : rest ?? (async (method, path) => { paths.push(`${method} ${path}`); return rows.slice(100 * (new URL(path, 'https://x').searchParams.get('page') - 1)).slice(0, 100) }),
                snapshot     : {
                    number       : 7, baseRefName: base, headRefOid: HEAD, approvals: {...reviewsRead, nodes: approvals},
                    holdComments : readMergeHoldComments(comments && {pageInfo: {hasPreviousPage: truncated}, nodes: comments.map(([login, body]) => ({author: {login}, body, createdAt: at('10:30')}))}),
                    approverFacts: readApproverFacts({
                        author: {login: 'author'}, body: 'Resolves #1', changedFiles: changedFiles ?? files.length, baseRepository: {defaultBranchRef: {name: 'dev'}}, timelineItems: {nodes: []}, ...node
                    })
                }
            })
        }
    };
    const codes = ({reasons}) => reasons.map(({code}) => code);

    test('lets the seat merge that approved this commit, and names the approval', async () => {
        expect(await verdict()).toEqual({
            allowed: true, head: HEAD, reasons: [], paths: ['GET /repos/neomjs/neo/pulls/7/files?per_page=100&page=1'],
            review : {login: 'reviewer', family: 'gpt', submittedAt: at('10:00'), commit: HEAD}
        })
    });

    test('the newest of several approvals on the head counts', async () => {
        const {review} = await verdict({onHead: [{login: 'first', family: 'gpt', submittedAt: at('09:00')}, {login: 'second', family: 'claude', submittedAt: at('10:00')}]});
        expect(review.login).toBe('second')
    });

    test('an approval counts only for the commit its reviewer saw', async () => {
        const forced = time => ({timelineItems: {nodes: time ? [{createdAt: at(time)}] : []}});

        expect(codes(await verdict({onHead: [], approvals: [{oid: OLD}]}))).toEqual(['APPROVAL_NOT_ON_HEAD']);
        expect(codes(await verdict({onHead: [], approvals: []}))).toEqual(['APPROVAL_NOT_ON_HEAD']);
        // A rival family on the old commit beside the own family on the head: nobody of another family saw this one.
        expect(codes(await verdict({onHead: [], approvals: [{oid: OLD}, {oid: HEAD}]}))).toEqual(['APPROVAL_SAME_FAMILY']);
        // GitHub may carry an approval over to the rewritten commit.
        expect(codes(await verdict({node: forced('10:01')}))).toEqual(['APPROVAL_BEFORE_FORCE_PUSH']);
        expect(codes(await verdict({node: forced('10:00')}))).toEqual(['APPROVAL_BEFORE_FORCE_PUSH']);
        expect((await verdict({node: forced('09:59')})).allowed).toBe(true);
        expect(codes(await verdict({node: {timelineItems: undefined}}))).toEqual(['FORCE_PUSHES_UNREAD'])
    });

    test('a stop holds, whoever wrote it and wherever', async () => {
        for (const login of ['author', 'peer', 'reviewer']) {
            const {allowed, reasons} = await verdict({comments: [[login, '[MERGE_HOLD] wait']]});
            expect(allowed).toBe(false);
            expect(reasons).toEqual([{code: 'STOP', message: `${login} holds it with [MERGE_HOLD] in a comment. Whoever wrote it takes it out there.`}])
        }
        const written = await verdict({node: {body: 'Resolves #1\n\n[MERGE_HOLD] not before the release'}});
        expect(written.reasons[0].message).toContain('author holds it with [MERGE_HOLD] in the description');
        // Approved, but please wait: one text says both, so no moment lies between them.
        const review = await verdict({node: {reviews: {nodes: [{author: {login: 'reviewer'}, state: 'APPROVED', body: 'Good.\n\n[MERGE_HOLD] until the film is out'}]}}});
        expect(review.reasons[0].message).toContain('reviewer holds it with [MERGE_HOLD] in a review');
        expect((await verdict({comments: [['peer', 'Nothing speaks for a [MERGE_HOLD] here']]})).allowed).toBe(true);
        for (const unread of [{truncated: true}, {comments: null}, {reviewsRead: {available: false}}, {reviewsRead: {available: true, hasPreviousPage: true}}]) {
            expect(codes(await verdict(unread)), JSON.stringify(unread)).toEqual(['TALK_INCOMPLETE'])
        }
    });

    test('no review lifts a stop, only its text does', async () => {
        const first = {login: 'reviewer', family: 'gpt', submittedAt: at('10:40')}, second = {login: 'second', family: 'gemini', submittedAt: at('10:50')},
            stop    = ['reviewer', '[MERGE_HOLD] one question left'], other = ['peer', '[MERGE_HOLD] mine too'];

        // A reviewer stops and then approves, then a second one approves: it stays open.
        expect(codes(await verdict({comments: [stop], onHead: [first]}))).toEqual(['STOP']);
        expect(codes(await verdict({comments: [stop], onHead: [first, second]}))).toEqual(['STOP']);
        // The first takes the token out. Somebody else's stop stands on.
        expect(codes(await verdict({comments: [['reviewer', 'answered, thank you'], other], onHead: [first, second]}))).toEqual(['STOP']);
        expect((await verdict({comments: [['reviewer', 'answered, thank you']], onHead: [first, second]})).allowed).toBe(true)
    });

    test('what governs the team waits for the operator, under both names of a rename', async () => {
        for (const path of ['AGENTS.md', 'packages/x/CLAUDE.md', 'GEMINI.md', 'learn/agentos/AGENTS_ATLAS.md', '.agents/skills/pr-review/SKILL.md',
            '.claude/settings.template.json', '.codex/rules/pr-lifecycle.rules', 'ai/services/github-workflow/shared/approverMerge.mjs']) {
            const result = await verdict({files: ['src/a.mjs', path]});
            expect(codes(result), path).toEqual(['GOVERNED_PATH']);
            expect(result.reasons[0].message).toContain(path)
        }
        expect(codes(await verdict({files: [{filename: 'docs/old.md', previous_filename: 'AGENTS.md'}]}))).toEqual(['GOVERNED_PATH']);
        expect(codes(await verdict({repo: 'neomjs/neo-agent-skills', files: ['README.md']}))).toEqual(['GOVERNED_PATH']);
        expect((await verdict({files: ['learn/AGENTS_GUIDE.md', '.claude/launch.json', 'src/agents.md.mjs']})).allowed).toBe(true)
    });

    test('only a complete list of files says that nothing governed is in it', async () => {
        const many = count => Array.from({length: count}, (_, index) => `src/${index}.mjs`);

        expect((await verdict({files: many(250)})).paths).toHaveLength(3);
        expect(codes(await verdict({files: [...many(250), 'AGENTS.md']}))).toEqual(['GOVERNED_PATH']);
        expect(codes(await verdict({changedFiles: 2}))).toEqual(['PATHS_INCOMPLETE']);
        expect(codes(await verdict({files: [{}]}))).toEqual(['PATHS_INCOMPLETE']);
        expect(codes(await verdict({rest: async () => { throw new Error('HTTP 502') }}))).toEqual(['PATHS_INCOMPLETE']);
        expect(codes(await verdict({rest: async () => ({message: 'Not Found'})}))).toEqual(['PATHS_INCOMPLETE'])
    });

    test('refuses another target than the default branch, and a pull request that is not ready', async () => {
        expect(codes(await verdict({base: 'main'}))).toEqual(['BASE_NOT_DEFAULT']);
        expect(codes(await verdict({node: {baseRepository: null}}))).toEqual(['BASE_NOT_DEFAULT']);
        // Nothing is read for a pull request that can't be merged anyway.
        const blocked = await verdict({ready: false, base: 'main', files: ['AGENTS.md']});
        expect(codes(blocked)).toEqual(['NOT_READY', 'BASE_NOT_DEFAULT']);
        expect(blocked.paths).toEqual([])
    });

    test('tells a commit that starts no check from one whose checks were not read', () => {
        const facts = commit => readApproverFacts({body: '', commits: {nodes: [{commit}]}}).withoutChecks;

        expect(facts({statusCheckRollup: null, checkSuites: {totalCount: 0}})).toBe(true);
        expect(facts({statusCheckRollup: null, checkSuites: {totalCount: 1}})).toBe(false);
        expect(facts({statusCheckRollup: null})).toBe(false);
        expect(facts({checkSuites: {totalCount: 0}})).toBe(false);
        expect(facts(undefined)).toBe(false)
    })
});
