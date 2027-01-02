import crypto                                    from 'node:crypto';
import fs                                        from 'node:fs';
import path                                      from 'node:path';
import {expect, test}                            from '@playwright/test';
import {readApproverFacts, resolveApproverMerge} from '../../../../../../../ai/services/github-workflow/shared/approverMerge.mjs';

/**
 * @summary The approver's verdict (`approverMerge`): every rule passes once and refuses once, by its own reason.
 */
test.describe('ai/services/github-workflow/shared/approverMerge', () => {
    const HEAD = 'a'.repeat(40), OLD = 'b'.repeat(40), at = time => `2026-12-26T${time}:00Z`;

    /** A pull request that an approver may merge: approved on its head at 10:00 by a seat of another family, one plain file. */
    const verdict = async ({
        repo = 'neomjs/neo', files = ['src/a.mjs'], changedFiles, onHead = [{login: 'reviewer', family: 'gpt', submittedAt: at('10:00')}],
        approvals = [{oid: HEAD}], comments = [], reviews = [], truncated = '', known = true, ready = true, rest, node = {}, base = 'dev', checks = [{name: 'unit', state: 'success'}], readSnapshot
    } = {}) => {
        const rows   = files.map(file => typeof file === 'string' ? {filename: file, status: 'modified'} : file), paths = [],
            talk     = (name, rows) => rows && {pageInfo: {hasPreviousPage: truncated === name}, nodes: rows.map(row => row && {author: row[0] && {login: row[0]}, bodyHTML: row[1]})},
            snapshot = {
                number       : 7, baseRefName: base, baseRefOid: OLD, headRefOid: HEAD, approvals: {available: known, nodes: approvals}, checks: {nodes: checks},
                approverFacts: readApproverFacts({
                    author  : {login: 'author'}, bodyHTML: '<p>Resolves #1</p>', changedFiles: changedFiles ?? files.length, baseRepository: {defaultBranchRef: {name: 'dev'}}, timelineItems: {nodes: []},
                    comments: talk('comments', comments), reviews: talk('reviews', reviews), ...node
                })
            };
        let again = 0;

        const answer = await resolveApproverMerge({
                repo, ready, snapshot,
                familyVerdict: {headApprovals: onHead},
                readSnapshot : async () => { again++; return readSnapshot ? readSnapshot(structuredClone(snapshot)) : structuredClone(snapshot) },
                rest         : rest ?? (async (method, path) => { paths.push(`${method} ${path}`); return rows.slice(100 * (new URL(path, 'https://x').searchParams.get('page') - 1)).slice(0, 100) })
            });

        return {...answer, paths, again}
    };
    const codes = ({reasons}) => reasons.map(({code}) => code);

    test('lets the seat merge that approved this commit, and names the approval', async () => {
        expect(await verdict()).toEqual({
            allowed: true, head: HEAD, reasons: [], again: 1, paths: ['GET /repos/neomjs/neo/pulls/7/files?per_page=100&page=1'],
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
            expect(reasons).toEqual([{code: 'STOP', message: `${login} holds it with [MERGE_HOLD] in a comment. Its writer or the operator takes it out there.`}])
        }
        const written = await verdict({node: {bodyHTML: '<p>Resolves #1</p>\n<p>[MERGE_HOLD] not before the release</p>'}});
        expect(written.reasons[0].message).toContain('author holds it with [MERGE_HOLD] in the description');
        // Approved, but please wait: one text says both, so no moment lies between them.
        const review = await verdict({reviews: [['reviewer', '<p>Good.<br>\n[MERGE_HOLD] until the film is out</p>']]});
        expect(review.reasons[0].message).toContain('reviewer holds it with [MERGE_HOLD] in a review');
        expect((await verdict({comments: [['peer', 'Nothing speaks for a [MERGE_HOLD] here']]})).allowed).toBe(true);
        // An account that is gone can't lift its stop any more. The stop doesn't go with it.
        const orphan = await verdict({comments: [[null, '[MERGE_HOLD] wait']]});
        expect(orphan.reasons).toEqual([{code: 'STOP', message: 'A deleted account holds it with [MERGE_HOLD] in a comment. Its writer or the operator takes it out there.'}]);
        expect((await verdict({comments: [[null, 'thank you']]})).allowed).toBe(true);
        // An answer that quotes it is none of its own. The description answers nobody.
        expect((await verdict({comments: [['peer', '<blockquote>\n<p>[MERGE_HOLD] one question left</p>\n</blockquote>\n<p>Answered.</p>']]})).allowed).toBe(true);
        expect(codes(await verdict({node: {bodyHTML: '<blockquote>\n<p><strong>Merge Hold (film pin):</strong> Do <strong>not</strong> merge this yet.</p>\n</blockquote>'}}))).toEqual(['STOP']);
        for (const unread of [{truncated: 'comments'}, {truncated: 'reviews'}, {comments: null}, {comments: [null]}, {comments: [['peer']]}, {reviews: null}, {reviews: [['peer']]}, {known: false},
            {node: {comments: {nodes: []}}}, {node: {comments: {pageInfo: {hasPreviousPage: false}}}}, {node: {bodyHTML: undefined}}]) {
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
        expect(codes(await verdict({files: [null]}))).toEqual(['PATHS_INCOMPLETE']);
        // Two rows as expected, but the same file twice: the other one was never seen.
        expect(codes(await verdict({files: ['src/a.mjs', 'src/a.mjs']}))).toEqual(['PATHS_INCOMPLETE']);
        expect(codes(await verdict({files: ['src/a.mjs', 'src/a.mjs', 'src/b.mjs'], changedFiles: 2}))).toEqual(['PATHS_INCOMPLETE']);
        expect(codes(await verdict({files: [{filename: 'docs/new.md', status: 'renamed'}]}))).toEqual(['PATHS_INCOMPLETE']);
        expect((await verdict({files: [{filename: 'docs/new.md', status: 'renamed', previous_filename: 'docs/old.md'}]})).allowed).toBe(true);
        expect(codes(await verdict({rest: async () => { throw new Error('HTTP 502') }}))).toEqual(['PATHS_INCOMPLETE']);
        expect(codes(await verdict({rest: async () => ({message: 'Not Found'})}))).toEqual(['PATHS_INCOMPLETE'])
    });

    test('the files belong to the commit and the target that were read, or nothing is allowed', async () => {
        const moved = [{baseRefOid: 'c'.repeat(40)}, {headRefOid: 'c'.repeat(40)}, {approverFacts: {stops: [{login: 'peer', place: 'a comment', token: 'merge_hold'}]}}];

        for (const change of moved) {
            expect(codes(await verdict({readSnapshot: snapshot => ({...snapshot, ...change})})), JSON.stringify(change)).toEqual(['CHANGED_DURING_READ'])
        }
        expect(codes(await verdict({readSnapshot: () => { throw new Error('HTTP 502') }}))).toEqual(['CHANGED_DURING_READ']);
        // It is asked last, and only when nothing else refuses.
        expect((await verdict({files: ['AGENTS.md']})).again).toBe(0);
        expect((await verdict({ready: false})).again).toBe(0)
    });

    test('the files that form this verdict wait for the operator themselves', async () => {
        const root    = new URL('../../../../../../../', import.meta.url),
              service = 'ai/services/github-workflow/PullRequestService.mjs',
              imports = file => [...fs.readFileSync(new URL(file, root), 'utf8').matchAll(/^import\s+([^;]*?)\s+from\s+'(\.[^']+)';/gm)]
                  .map(([, names, from]) => ({names: names.split(/[\s{},]+/), file: path.posix.join(path.posix.dirname(file), from)}))
                  .filter(({file}) => !/(^|\/)(config|logger)\.mjs$/.test(file)),
              deciders = new Set();

        // Where the service takes each part of the answer from, and what those modules take from others in turn.
        for (const name of ['resolveApproverMerge', 'resolveMergeHold', 'validateMergeReady', 'createTenantFamilyResolver', 'resolveMergeReadinessCrossFamilyVerdict', 'summarizeMergeReadinessChecks', 'GET_MERGE_READINESS']) {
            deciders.add(imports(service).find(({names}) => names.includes(name)).file)
        }
        for (const file of deciders) imports(file).forEach(({file}) => deciders.add(file));

        expect(deciders.size).toBeGreaterThan(7);
        for (const file of [service, ...deciders]) {
            expect(codes(await verdict({files: [file]})), file).toEqual(['GOVERNED_PATH'])
        }
        expect((await verdict({files: ['ai/services/github-workflow/IssueService.mjs', 'ai/services/github-workflow/shared/contentPath.mjs', 'ai/graph/identityRoots.mjs']})).allowed).toBe(true)
    });

    test('refuses another target than the default branch, and a pull request that is not ready', async () => {
        expect(codes(await verdict({base: 'main'}))).toEqual(['BASE_NOT_DEFAULT']);
        expect(codes(await verdict({node: {baseRepository: null}}))).toEqual(['BASE_NOT_DEFAULT']);
        // Nothing is read for a pull request that can't be merged anyway.
        const blocked = await verdict({ready: false, base: 'main', files: ['AGENTS.md']});
        expect(codes(blocked)).toEqual(['NOT_READY', 'BASE_NOT_DEFAULT']);
        expect(blocked.paths).toEqual([])
    });

    test('waits for every check that still runs, required or not', async () => {
        const run = (name, state) => ({name, state}), late = [run('unit', 'success'), run('e2e', 'pending'), run('e2e-grid', 'pending')];

        expect((await verdict({checks: late})).reasons).toEqual([{code: 'CHECKS_RUNNING', message: 'Still running: e2e, e2e-grid.'}]);
        expect((await verdict({checks: [...late, run('lint', 'pending'), run('docs', 'pending')]})).reasons[0].message).toBe('Still running: e2e, e2e-grid, lint and 1 more.');
        // Whatever is through and not red is no reason to wait. A red one stops strict readiness.
        expect((await verdict({checks: [run('unit', 'success'), run('automerge', 'skipped'), run('info', 'not-applicable')]})).allowed).toBe(true);
        expect((await verdict({checks: []})).allowed).toBe(true);
        expect(codes(await verdict({ready: false, checks: late}))).toEqual(['NOT_READY'])
    });

    test('tells a commit that starts no check from one whose checks were not read', () => {
        const facts = commit => readApproverFacts({body: '', headRefOid: HEAD, commits: {nodes: [{commit}]}}).withoutChecks;

        expect(facts({oid: HEAD, statusCheckRollup: null, checkSuites: {totalCount: 0}})).toBe(true);
        expect(facts({oid: HEAD, statusCheckRollup: null, checkSuites: {totalCount: 1}})).toBe(false);
        expect(facts({oid: HEAD, statusCheckRollup: null})).toBe(false);
        expect(facts({oid: HEAD, checkSuites: {totalCount: 0}})).toBe(false);
        // Nothing says so for the head when the answer is about another commit, or about none.
        expect(facts({oid: OLD, statusCheckRollup: null, checkSuites: {totalCount: 0}})).toBe(false);
        expect(facts({statusCheckRollup: null, checkSuites: {totalCount: 0}})).toBe(false);
        expect(readApproverFacts({body: '', commits: {nodes: [{commit: {statusCheckRollup: null, checkSuites: {totalCount: 0}}}]}}).withoutChecks).toBe(false);
        expect(facts(undefined)).toBe(false)
    });

    test.describe('Stage avatar cold-look gate at merge door', () => {
        const
            STAGE_REPO  = 'neomjs/neo-stage',
            HEX_STRIP   = '1'.repeat(64),
            HEX_PROOF   = '2'.repeat(64),
            b64Json     = value => ({content: Buffer.from(JSON.stringify(value), 'utf8').toString('base64')}),
            shaForLines = pairs => pairs
                .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
                .reduce((digest, [file, sha]) => digest.update(`${sha} ${file}\n`), crypto.createHash('sha256'))
                .digest('hex');

        /** Builds a mocked Stage REST backend with git tree, blob reads, and PR commit authors. */
        const stageVerdict = async ({
            files       = ['resources/avatars/sophie.bust.json'],
            running     = {stopped: false, heads: ['sophie'], leads: ['clio']},
            looks       = null,
            commits     = [{author: {login: 'neo-gpt-sophie'}, commit: {author: {name: 'Sophie'}}}],
            treeError   = false,
            truncated   = false,
            blobError   = null,
            authorLogin = 'neo-gpt-sophie'
        } = {}) => {
            const
                baseBlobs = [
                    ['resources/avatars/sophie.sheet.json', 'aa'.repeat(20)],
                    ['resources/avatars/sophie.bust.json', 'bb'.repeat(20)],
                    ['buildScripts/avatar/bust/build.py', 'cc'.repeat(20)]
                ],
                hash      = shaForLines(baseBlobs),
                lookFiles = looks ?? {
                    'learn/agentos/looks/sophie/20270102120000-sophie.json': {
                        bearer     : 'sophie',
                        reader     : 'Sophie',
                        maker      : 'Sophie',
                        date       : '2027-01-02T12:00:00Z',
                        inputsHash : hash,
                        samePerson : true,
                        againstBest: 'closer',
                        cold       : false,
                        strip      : {sha256: HEX_STRIP},
                        codeProof  : HEX_PROOF
                    },
                    'learn/agentos/looks/sophie/20270102120500-maryam.json': {
                        bearer     : 'sophie',
                        reader     : 'Maryam',
                        maker      : 'Sophie',
                        date       : '2027-01-02T12:05:00Z',
                        inputsHash : hash,
                        samePerson : true,
                        againstBest: 'closer',
                        cold       : true,
                        strip      : {sha256: HEX_STRIP},
                        codeProof  : HEX_PROOF
                    }
                },
                blobsBySha = new Map(),
                treeRows   = baseBlobs.map(([file, sha]) => ({path: file, sha, type: 'blob'}));

            if (running !== undefined) {
                const runSha = 'dd'.repeat(20);
                blobsBySha.set(runSha, running);
                treeRows.push({path: 'learn/agentos/looks/running.json', sha: runSha, type: 'blob'})
            }

            let idx = 1;
            for (const [file, payload] of Object.entries(lookFiles)) {
                const sha = String(idx++).padStart(40, '0');
                blobsBySha.set(sha, payload);
                treeRows.push({path: file, sha, type: 'blob'})
            }

            const seenCalls = [],
                  rows      = files.map(file => ({filename: file, status: 'modified'}));

            const result = await verdict({
                repo: STAGE_REPO,
                files,
                node: {author: {login: authorLogin}},
                rest: async (method, reqPath) => {
                    seenCalls.push(`${method} ${reqPath}`);

                    if (reqPath.includes('/files?')) return rows;
                    if (reqPath.includes('/git/trees/')) {
                        if (treeError) throw new Error('HTTP 502');
                        return {truncated, tree: treeRows}
                    }
                    if (reqPath.includes('/pulls/7/commits')) {
                        return commits
                    }
                    if (reqPath.includes('/git/blobs/')) {
                        const sha = reqPath.split('/').at(-1);
                        if (blobError && blobsBySha.get(sha) === blobError) throw new Error('blob read failed');
                        const val = blobsBySha.get(sha);
                        return typeof val === 'string'
                            ? {content: Buffer.from(val, 'utf8').toString('base64')}
                            : b64Json(val)
                    }

                    throw new Error(`unexpected rest call: ${reqPath}`)
                }
            });

            return {...result, hash, seenCalls}
        };

        test('skips git tree reads for non-avatar Stage PRs and governs running.json', async () => {
            const nonAvatar = await stageVerdict({files: ['src/gl/PostPass.mjs']});
            expect(nonAvatar.allowed).toBe(true);
            expect(nonAvatar.seenCalls.some(c => c.includes('/git/trees/'))).toBe(false);

            const stopEdit = await stageVerdict({files: ['learn/agentos/looks/running.json']});
            expect(codes(stopEdit)).toEqual(['GOVERNED_PATH']);
            expect(stopEdit.reasons[0].message).toContain('learn/agentos/looks/running.json')
        });

        test('allows avatar PR with valid author + non-author cold look on exact head', async () => {
            const ok = await stageVerdict();
            expect(ok.allowed).toBe(true);
            expect(ok.reasons).toEqual([])
        });

        test('refuses missing look, author-only look, stale inputsHash, samePerson:false advancement, and cast stops', async () => {
            const missing = await stageVerdict({looks: {}});
            expect(codes(missing)).toEqual(['STAGE_LOOK_GATE_FAILED']);

            const authorOnly = await stageVerdict({
                looks: {
                    'learn/agentos/looks/sophie/20270102120000-sophie.json': {
                        bearer    : 'sophie', reader: 'Sophie', maker: 'Sophie', date: '2027-01-02T12:00:00Z',
                        inputsHash: shaForLines([
                            ['resources/avatars/sophie.sheet.json', 'aa'.repeat(20)],
                            ['resources/avatars/sophie.bust.json', 'bb'.repeat(20)],
                            ['buildScripts/avatar/bust/build.py', 'cc'.repeat(20)]
                        ]),
                        samePerson: true, againstBest: 'closer', cold: true,
                        strip     : {sha256: HEX_STRIP}, codeProof: HEX_PROOF
                    }
                }
            });
            expect(codes(authorOnly)).toEqual(['STAGE_LOOK_GATE_FAILED']);

            const stale = await stageVerdict({
                looks: {
                    'learn/agentos/looks/sophie/20270102120500-maryam.json': {
                        bearer    : 'sophie', reader: 'Maryam', maker: 'Sophie', date: '2027-01-02T12:05:00Z',
                        inputsHash: 'f'.repeat(64),
                        samePerson: true, againstBest: 'closer', cold: true,
                        strip     : {sha256: HEX_STRIP}, codeProof: HEX_PROOF
                    }
                }
            });
            expect(codes(stale)).toEqual(['STAGE_LOOK_GATE_FAILED']);

            const exactHash = shaForLines([
                ['resources/avatars/sophie.sheet.json', 'aa'.repeat(20)],
                ['resources/avatars/sophie.bust.json', 'bb'.repeat(20)],
                ['buildScripts/avatar/bust/build.py', 'cc'.repeat(20)]
            ]);
            const falsePersonCloser = await stageVerdict({
                looks: {
                    'learn/agentos/looks/sophie/20270102120000-sophie.json': {
                        bearer    : 'sophie', reader: 'Sophie', maker: 'Sophie', date: '2027-01-02T12:00:00Z',
                        inputsHash: exactHash, samePerson: false, againstBest: 'closer', cold: false,
                        strip     : {sha256: HEX_STRIP}, codeProof: HEX_PROOF
                    },
                    'learn/agentos/looks/sophie/20270102120500-maryam.json': {
                        bearer    : 'sophie', reader: 'Maryam', maker: 'Sophie', date: '2027-01-02T12:05:00Z',
                        inputsHash: exactHash, samePerson: false, againstBest: 'closer', cold: true,
                        strip     : {sha256: HEX_STRIP}, codeProof: HEX_PROOF
                    }
                }
            });
            expect(codes(falsePersonCloser)).toEqual(['STAGE_LOOK_GATE_FAILED']);

            const stoppedBearer = await stageVerdict({running: {stopped: true, heads: [], word: 'cast stop active'}});
            expect(codes(stoppedBearer)).toEqual(['STAGE_LOOK_GATE_FAILED']);

            const stoppedShared = await stageVerdict({
                files  : ['buildScripts/avatar/bust/build.py'],
                running: {stopped: true, heads: [], word: 'cast stop active'}
            });
            expect(codes(stoppedShared)).toEqual(['STAGE_LOOK_GATE_FAILED']);

            const restingShared = await stageVerdict({
                files  : ['buildScripts/avatar/bust/build.py'],
                running: {stopped: false, heads: ['julia'], leads: ['clio']}
            });
            expect(codes(restingShared)).toEqual(['STAGE_LOOK_GATE_FAILED'])
        });

        test('fails closed with STAGE_LOOK_UNREADABLE on truncated trees, REST errors, or malformed look JSON', async () => {
            expect(codes(await stageVerdict({truncated: true}))).toEqual(['STAGE_LOOK_UNREADABLE']);
            expect(codes(await stageVerdict({treeError: true}))).toEqual(['STAGE_LOOK_UNREADABLE']);
            expect(codes(await stageVerdict({
                looks: {'learn/agentos/looks/sophie/bad.json': '{not-json'}
            }))).toEqual(['STAGE_LOOK_UNREADABLE']);
            expect(codes(await stageVerdict({
                looks: {
                    'learn/agentos/looks/sophie/missing-proof.json': {
                        bearer    : 'sophie', reader: 'Maryam', date: '2027-01-02T12:05:00Z',
                        inputsHash: 'a'.repeat(64), samePerson: true, againstBest: 'closer', cold: true
                    }
                }
            }))).toEqual(['STAGE_LOOK_UNREADABLE'])
        });

        test('enforces Fold-2 scoped intended-difference defences and Hazel+Willow two-miss stuck stop', async () => {
            const exactHash = shaForLines([
                ['resources/avatars/sophie.sheet.json', 'aa'.repeat(20)],
                ['resources/avatars/sophie.bust.json', 'bb'.repeat(20)],
                ['buildScripts/avatar/bust/build.py', 'cc'.repeat(20)]
            ]);
            const makeLook = (over) => ({
                bearer    : 'sophie', reader: 'Maryam', maker: 'Sophie', date: '2027-01-02T12:05:00Z',
                inputsHash: exactHash, samePerson: false, againstBest: 'closer', cold: true,
                strip     : {sha256: HEX_STRIP}, codeProof: HEX_PROOF, ...over
            });
            const defense = (over = {}) => ({
                kind      : 'way', bearer: 'sophie', by: 'Clio', date: '2027-01-02T12:10:00Z',
                way       : 'Right ear stays free per recorded bearer sheet choice.',
                inputsHash: exactHash,
                forLook   : {reader: 'Maryam', date: '2027-01-02T12:05:00Z', finding: 'right ear exposed on side'},
                sheetEntry: 'resources/avatars/sophie.sheet.json#elements.hair',
                ...over
            });

            // 1. Single defended non-operator samePerson:false objection passes with valid cold look
            const defended = await stageVerdict({
                looks: {
                    'learn/agentos/looks/sophie/01-author.json' : makeLook({reader: 'Sophie', samePerson: true, cold: false, date: '2027-01-02T12:00:00Z'}),
                    'learn/agentos/looks/sophie/02-cold.json'   : makeLook({}),
                    'learn/agentos/looks/sophie/03-defense.json': defense()
                }
            });
            expect(defended.allowed).toBe(true);

            // 2. Second distinct objection on same state stays refused (defending ear never rescues solid bank)
            const secondObjection = await stageVerdict({
                looks: {
                    'learn/agentos/looks/sophie/01-author.json' : makeLook({reader: 'Sophie', samePerson: true, cold: false, date: '2027-01-02T12:00:00Z'}),
                    'learn/agentos/looks/sophie/02-cold.json'   : makeLook({}),
                    'learn/agentos/looks/sophie/03-defense.json': defense(),
                    'learn/agentos/looks/sophie/04-bank.json'   : makeLook({reader: 'Vega', date: '2027-01-02T12:06:00Z'})
                }
            });
            expect(codes(secondObjection)).toEqual(['STAGE_LOOK_GATE_FAILED']);

            // 3. Scoped defence NEVER lifts an operator veto
            const operatorVeto = await stageVerdict({
                looks: {
                    'learn/agentos/looks/sophie/01-op.json'     : {bearer: 'sophie', reader: 'operator', date: '2027-01-02T11:00:00Z', inputsHash: '1'.repeat(64), samePerson: false, againstBest: 'worse'},
                    'learn/agentos/looks/sophie/02-author.json' : makeLook({reader: 'Sophie', samePerson: true, cold: false, date: '2027-01-02T12:00:00Z'}),
                    'learn/agentos/looks/sophie/03-cold.json'   : makeLook({samePerson: true, date: '2027-01-02T12:05:00Z'}),
                    'learn/agentos/looks/sophie/04-defense.json': defense({date: '2027-01-02T12:15:00Z'})
                }
            });
            expect(codes(operatorVeto)).toEqual(['STAGE_LOOK_GATE_FAILED']);
            expect(operatorVeto.reasons[0].message).toContain('operator stopped');

            // 4. Hazel (samePerson:false, first) + Willow (samePerson:false, closer) trips two-miss stuck stop on Elm
            const elmStuck = await stageVerdict({
                looks: {
                    'learn/agentos/looks/sophie/01-hazel.json' : makeLook({inputsHash: '1'.repeat(64), againstBest: 'first', date: '2027-01-02T10:00:00Z'}),
                    'learn/agentos/looks/sophie/02-willow.json': makeLook({inputsHash: '2'.repeat(64), againstBest: 'closer', date: '2027-01-02T11:00:00Z'}),
                    'learn/agentos/looks/sophie/03-author.json': makeLook({reader: 'Sophie', samePerson: true, cold: false, date: '2027-01-02T12:00:00Z'}),
                    'learn/agentos/looks/sophie/04-cold.json'  : makeLook({samePerson: true, date: '2027-01-02T12:05:00Z'})
                }
            });
            expect(codes(elmStuck)).toEqual(['STAGE_LOOK_GATE_FAILED']);
            expect(elmStuck.reasons[0].message).toContain('stuck after 2 misses')
        })
    })
});
