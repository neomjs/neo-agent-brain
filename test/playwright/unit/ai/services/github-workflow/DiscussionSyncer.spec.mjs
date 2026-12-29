import {setup} from '../../../../setup.mjs';

const appName = 'DiscussionSyncerTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}              from '@playwright/test';
import Neo                         from 'neo.mjs/src/Neo.mjs';
import * as core                   from 'neo.mjs/src/core/_export.mjs';
import fs                          from 'fs-extra';
import matter                      from 'gray-matter';
import path                        from 'path';
import {fileURLToPath}             from 'url';
import {findSharedConfigMutations} from '../../../../../../ai/scripts/lint/check-aiconfig-test-mutation.mjs';
import {snapshotAiConfig}          from '../../services/memory-core/util.mjs';
import {
    FETCH_DISCUSSION_COMMENTS_PAGE,
    FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE,
    FETCH_DISCUSSION_REPLIES_PAGE,
    FETCH_DISCUSSIONS_FOR_SYNC,
    FETCH_SINGLE_DISCUSSION_FOR_SYNC,
    VERIFY_DISCUSSION_ABSENCE
} from '../../../../../../ai/services/github-workflow/queries/discussionQueries.mjs';

test.describe('Neo.ai.services.github-workflow.sync.DiscussionSyncer', () => {
    let aiConfig;
    let restoreAiConfig;
    let DiscussionSyncer;
    let GraphqlService;
    let MetadataManager;
    let ReleaseNotesSyncer;
    let originalQuery;
    let originalSortedReleases;
    let tmpRoot;

    test.beforeAll(async () => {
        aiConfig           = (await import('../../../../../../ai/mcp/server/github-workflow/config.template.mjs')).default;
        DiscussionSyncer   = (await import('../../../../../../ai/services/github-workflow/sync/DiscussionSyncer.mjs')).default;
        GraphqlService     = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        MetadataManager    = (await import('../../../../../../ai/services/github-workflow/sync/MetadataManager.mjs')).default;
        ReleaseNotesSyncer = (await import('../../../../../../ai/services/github-workflow/sync/ReleaseNotesSyncer.mjs')).default;

        originalQuery          = GraphqlService.query.bind(GraphqlService);
        originalSortedReleases = ReleaseNotesSyncer.sortedReleases;
    });

    function applyConfigSnapshot(issueSyncOverrides = {}) {
        const {discussionDenylist, ...restOverrides} = issueSyncOverrides,
              overrides                              = {
                  'issueSync.contentRootOverride'       : tmpRoot,
                  'issueSync.discussionDenylist.numbers': discussionDenylist?.numbers ?? [],
                  'issueSync.discussionDenylist.authors': discussionDenylist?.authors ?? []
              };

        for (const [key, val] of Object.entries(restOverrides)) {
            overrides[`issueSync.${key}`] = val;
        }

        snapshotAiConfig(aiConfig, overrides);
        return aiConfig;
    }

    test.beforeEach(async () => {
        tmpRoot = path.resolve(process.cwd(), 'tmp', `discussion-syncer-test-${process.pid}-${Date.now()}`);
        await fs.ensureDir(tmpRoot);

        restoreAiConfig = snapshotAiConfig(aiConfig);
        applyConfigSnapshot();
        ReleaseNotesSyncer.sortedReleases = [{tagName: 'v13.0.0', publishedAt: '2026-05-10T00:00:00Z'}];
    });

    test.afterEach(async () => {
        GraphqlService.query              = originalQuery;
        ReleaseNotesSyncer.sortedReleases = originalSortedReleases;
        restoreAiConfig?.();

        await fs.remove(tmpRoot).catch(() => {});
    });

    test('writes active discussions through contentPath and maintains _index.json', async () => {
        const discussion = buildDiscussion(24001, {closed: false});

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        const metadata   = {discussions: {}};
        const stats      = await DiscussionSyncer.syncDiscussions(metadata);
        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24001.md');
        const index      = await fs.readJson(path.join(tmpRoot, '_index.json'));

        expect(stats.synced).toEqual([24001]);
        await expect(fs.pathExists(targetPath)).resolves.toBe(true);
        expect(metadata.discussions[24001].path).toBe(path.relative(aiConfig.issueSync.metadataBaseRoot, targetPath));
        expect(index).toContainEqual({
            repoSlug   : aiConfig.repo,
            type       : 'discussions',
            id         : 24001,
            version    : null,
            chunkNumber: 1,
            path       : path.join(aiConfig.repo, 'discussions', 'chunk-1', 'discussion-24001.md')
        });

        const content = await fs.readFile(targetPath, 'utf8');
        expect(content).toMatch(/^closed: false$/m);
        expect(content).toMatch(/^closedAt: null$/m);
        expect(content).toMatch(/^routingDispositionSchemaVersion: discussion-routing-disposition\.v1$/m);
        expect(content).toMatch(/^routingDisposition: undetermined$/m);
        expect(content).toMatch(/^routingDispositionReason: untrusted-or-unclassified-root-author$/m);
        expect(content).toMatch(/^conversationComplete: true$/m);
    });

    test('a delta run MERGES into the cache and persists `updatedAt` — the matched pair (#16001)', async () => {
        // Two defects that only make sense fixed together.
        //
        // `updatedAt` was never written into the cache entry, so the delta cutoff — computed as
        // `Date.parse(d.updatedAt)` over cached entries — saw NaN for every one, produced an empty date
        // list and resolved to 0. The `UPDATED_AT`-descending early break could therefore never fire and
        // every run re-paged the entire discussion history at full GraphQL cost.
        //
        // The repopulation also REPLACED `metadata.discussions` wholesale, which was harmless only
        // BECAUSE that zero cutoff made the fetch the whole corpus. Persisting `updatedAt` without
        // converting the replace to a merge would start dropping every entry the delta skipped: each
        // would lose its `path` and `contentHash`, miss the unchanged-content shortcut, and be rewritten
        // on every subsequent run — a permanently non-empty diff in a tracked generated corpus, which is
        // worse than the loud failure it replaced.
        const fetched   = buildDiscussion(24101, {closed: false}),
              untouched = {
                  number     : 24100,
                  path       : 'resources/content/discussions/chunk-1/discussion-24100.md',
                  closed     : false,
                  closedAt   : null,
                  contentHash: 'UNTOUCHED-HASH',
                  updatedAt  : '2026-04-01T00:00:00Z'
              };

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [fetched],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        // `24100` is deliberately absent from the fetch — it is what a working delta legitimately skips.
        const metadata = {discussions: {24100: {...untouched}}, lastSync: '2026-05-01T00:00:00Z'};

        await DiscussionSyncer.syncDiscussions(metadata);

        // MERGE: the skipped entry survives field-for-field. A wholesale replace drops it entirely.
        expect(metadata.discussions[24100]).toEqual(untouched);

        // And the fetched entry carries the field the cutoff is computed from, so the NEXT run can
        // actually break early instead of paging everything again.
        expect(metadata.discussions[24101].updatedAt).toBe('2026-05-02T00:00:00Z');
    });

    test('COMPLETE-membership red-proof: a new discussion ranks PAST the marooned on-disk backlog into chunk-2 (#15452)', async () => {
        // The discriminating witness for the complete-membership fix. Two discussions already on disk are NOT in metadata (the
        // marooned backlog). With a chunk size of 2, a NEW discussion's ordinal MUST count them — landing it
        // in chunk-2 — instead of ranking against the delta alone (index 0 → chunk-1, the pre-fix defect).
        applyConfigSnapshot({archiveChunkThreshold: 2});

        const chunk1 = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1');

        await fs.ensureDir(chunk1);
        await fs.writeFile(path.join(chunk1, 'discussion-24010.md'), '# marooned 24010\n');
        await fs.writeFile(path.join(chunk1, 'discussion-24011.md'), '# marooned 24011\n');

        const discussion = buildDiscussion(24012, {closed: false});

        GraphqlService.query = async () => ({
            repository: {discussions: {nodes: [discussion], pageInfo: {hasNextPage: false, endCursor: null}}}
        });

        await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        // complete membership (24010 + 24011 on disk, then 24012) → itemIndex 2 → chunk-2; the partial
        // ordinal (24012 alone) would be index 0 → chunk-1.
        const correct = path.join(aiConfig.issueSync.discussionsDir, 'chunk-2', 'discussion-24012.md'),
              wrong   = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24012.md');

        await expect(fs.pathExists(correct)).resolves.toBe(true);
        await expect(fs.pathExists(wrong)).resolves.toBe(false)
    });

    test('the audit reads the writer’s graduation without granting trust to another author', async () => {
        const nodes = ['reviewer', 'visitor'].map((login, index) => ({
            ...buildDiscussion(24007 + index, {category: 'Ideas'}),
            author: {login},
            body  : '[GRADUATED_TO_TICKET: #123]\nA second track remains open.'
        }));

        GraphqlService.query = async () => ({
            repository: {discussions: {nodes, pageInfo: {hasNextPage: false, endCursor: null}}}
        });
        await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['reviewer', 'peer-trusted']])});

        const {auditDiscussions, parseFrontmatter} = await import('../../../../../../ai/scripts/diagnostics/audit-discussion-lifecycle.mjs');

        const discussions = await Promise.all(nodes.map(async ({number}) => {
            const file         = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${number}.md`),
                  {data, body} = parseFrontmatter(await fs.readFile(file, 'utf8'));

            return {...data, body}
        }));

        const result = auditDiscussions(discussions, {now: new Date('2026-05-03'), staleDays: 90});

        expect(discussions.map(item => item.routingDispositionEvidence)).toEqual([['marker:GRADUATED_TO_TICKET'], []]);
        expect(result.candidates).toEqual([
            expect.objectContaining({number: 24007, kind: 'graduated-open', action: expect.stringMatching(/scope/i)})
        ])
    });

    test('projects trusted lifecycle markers into typed source-owned routing frontmatter', async () => {
        const discussion = buildDiscussion(24007, {category: 'Ideas'});
        discussion.author = {login: 'neo-gpt-euclid'};
        discussion.body   = 'OQ1 [RESOLVED_TO_AC]\nOQ2 [OQ_RESOLUTION_PENDING]';

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24007.md');
        const parsed     = matter(await fs.readFile(targetPath, 'utf8'));

        expect(parsed.data).toMatchObject({
            routingDispositionSchemaVersion: 'discussion-routing-disposition.v1',
            routingDisposition             : 'active',
            routingDispositionReason       : 'explicit-active-marker',
            routingDispositionEvidence     : ['marker:OQ_RESOLUTION_PENDING']
        })
    });

    test('keeps comments outside the root-body lifecycle authority', async () => {
        const discussion = buildDiscussion(24008, {
            category: 'Ideas',
            comments: {
                nodes: [{
                    author   : {login: 'external-commenter'},
                    body     : '[GRADUATED_TO_TICKET: #99999]',
                    createdAt: '2026-05-02T01:00:00Z',
                    replies  : {nodes: []}
                }, {
                    author   : {login: 'neo-gpt-euclid'},
                    body     : '[OQ_RESOLUTION_PENDING] trusted comment only',
                    createdAt: '2026-05-02T02:00:00Z',
                    replies  : {nodes: []}
                }],
                pageInfo: {hasNextPage: false, endCursor: null}
            }
        });
        discussion.author = {login: 'neo-gpt-euclid'};
        discussion.body   = 'Marker-free authoritative root body.';

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24008.md');
        const parsed     = matter(await fs.readFile(targetPath, 'utf8'));

        expect(parsed.content).toContain('[GRADUATED_TO_TICKET: #99999]');
        expect(parsed.content).toContain('[OQ_RESOLUTION_PENDING] trusted comment only');
        expect(parsed.data).toMatchObject({
            routingDisposition        : 'undetermined',
            routingDispositionReason  : 'no-authoritative-lifecycle-marker',
            routingDispositionEvidence: []
        })
    });

    test('fetches accepted-answer flags for comments and replies', () => {
        const answerFlagMatches = FETCH_DISCUSSIONS_FOR_SYNC.match(/\bisAnswer\b/g) || [];

        expect(answerFlagMatches).toHaveLength(2);
    });

    test('bulk and force-refetch queries carry the same nested exhaustion evidence', () => {
        for (const query of [FETCH_DISCUSSIONS_FOR_SYNC, FETCH_SINGLE_DISCUSSION_FOR_SYNC]) {
            expect(query.match(/\btotalCount\b/g)).toHaveLength(2);
            expect(query.match(/\bendCursor\b/g)).toHaveLength(query === FETCH_DISCUSSIONS_FOR_SYNC ? 3 : 2);
            expect(query.match(/\bhasNextPage\b/g)).toHaveLength(query === FETCH_DISCUSSIONS_FOR_SYNC ? 3 : 2);
            expect(query).toContain('paginationId: id')
        }

        expect(FETCH_DISCUSSION_COMMENTS_PAGE).toContain('comments(first: $maxComments, after: $cursor)');
        expect(FETCH_DISCUSSION_COMMENTS_PAGE).toContain('replies(first: $maxReplies)');
        expect(FETCH_DISCUSSION_REPLIES_PAGE).toContain('node(id: $commentId)');
        expect(FETCH_DISCUSSION_REPLIES_PAGE).toContain('replies(first: $maxReplies, after: $cursor)')
    });

    test('exhausts top-level comment pages before rendering the discussion', async () => {
        const discussion = buildDiscussion(24009, {
            comments: {
                nodes     : Array.from({length: 50}, (_, index) => buildComment(index)),
                totalCount: 51,
                pageInfo  : {hasNextPage: true, endCursor: 'comment-50'}
            }
        });
        const calls = [];

        GraphqlService.query = async (query, variables) => {
            calls.push({query, variables});

            if (query.includes('FetchDiscussionCommentsPage')) {
                return {
                    repository: {
                        discussion: {
                            comments: {
                                nodes     : [buildComment(50)],
                                totalCount: 51,
                                pageInfo  : {hasNextPage: false, endCursor: null}
                            }
                        }
                    }
                }
            }

            return {
                repository: {discussions: {nodes: [discussion], pageInfo: {hasNextPage: false, endCursor: null}}}
            }
        };

        const stats = await DiscussionSyncer.syncDiscussions({discussions: {}});

        const parsed = matter(await fs.readFile(
            path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24009.md'),
            'utf8'
        ));

        expect(stats.synced).toEqual([24009]);
        expect(calls.filter(({query}) => query.includes('FetchDiscussionCommentsPage'))).toHaveLength(1);
        expect(calls.at(-1).variables).toMatchObject({
            number: 24009,
            cursor: 'comment-50'
        });
        expect(parsed.data).toMatchObject({
            conversationComplete            : true,
            conversationCommentCountObserved: 51,
            conversationCommentCountTotal   : 51,
            conversationReplyCountObserved  : 0,
            conversationReplyCountTotal     : 0
        });
        expect(parsed.content).toContain('Comment 50')
    });

    test('exhausts nested reply pages before rendering the discussion', async () => {
        const discussion = buildDiscussion(24010, {
            comments: {
                nodes: [buildComment(0, {
                    replies      : Array.from({length: 20}, (_, index) => buildReply(index)),
                    replyTotal   : 21,
                    replyPageInfo: {hasNextPage: true, endCursor: 'reply-20'}
                })]
            }
        });
        const calls = [];

        GraphqlService.query = async (query, variables) => {
            calls.push({query, variables});

            if (query.includes('FetchDiscussionRepliesPage')) {
                return {
                    node: {
                        replies: {
                            nodes     : [buildReply(20)],
                            totalCount: 21,
                            pageInfo  : {hasNextPage: false, endCursor: null}
                        }
                    }
                }
            }

            return {
                repository: {discussions: {nodes: [discussion], pageInfo: {hasNextPage: false, endCursor: null}}}
            }
        };

        const stats = await DiscussionSyncer.syncDiscussions({discussions: {}});

        const parsed = matter(await fs.readFile(
            path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24010.md'),
            'utf8'
        ));

        expect(stats.synced).toEqual([24010]);
        expect(calls.filter(({query}) => query.includes('FetchDiscussionRepliesPage'))).toHaveLength(1);
        expect(calls.at(-1).variables).toMatchObject({
            commentId: 'DC_0',
            cursor   : 'reply-20'
        });
        expect(parsed.data).toMatchObject({
            conversationComplete            : true,
            conversationCommentCountObserved: 1,
            conversationCommentCountTotal   : 1,
            conversationReplyCountObserved  : 21,
            conversationReplyCountTotal     : 21
        });
        expect(parsed.content).toContain('Reply 20')
    });

    test('marks accepted Q&A comments with a parseable answer callout', async () => {
        const discussion = buildDiscussion(24003, {
            category: 'Q&A',
            comments: {nodes: [{
                author   : {login: 'neo-answer'},
                body     : 'Accepted answer body.',
                createdAt: '2026-05-02T01:00:00Z',
                isAnswer : true,
                replies  : {nodes: []}
            }, {
                author   : {login: 'neo-thread'},
                body     : 'Regular follow-up.',
                createdAt: '2026-05-02T02:00:00Z',
                isAnswer : false,
                replies  : {nodes: [{
                    author   : {login: 'neo-reply-answer'},
                    body     : 'Nested accepted answer.',
                    createdAt: '2026-05-02T03:00:00Z',
                    isAnswer : true
                }]}
            }]}
        });

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24003.md');
        const content    = await fs.readFile(targetPath, 'utf8');

        expect(content).toContain([
            '### `@neo-answer` commented on 2026-05-02T01:00:00Z',
            '',
            '> [!ANSWER]',
            '',
            'Accepted answer body.'
        ].join('\n'));
        expect(content).toContain([
            '#### Reply depth=1 by `@neo-reply-answer` on 2026-05-02T03:00:00Z',
            '',
            '> [!ANSWER]',
            '',
            'Nested accepted answer.'
        ].join('\n'));
    });

    test('emits structured reply markers that preserve parent comment identity', async () => {
        const discussion = buildDiscussion(24005, {
            comments: {nodes: [{
                author   : {login: 'neo-parent'},
                body     : 'Parent comment body.',
                createdAt: '2026-05-02T01:00:00Z',
                replies  : {nodes: [{
                    author: {login: 'neo-child'},
                    body  : [
                        'Reply body.',
                        '',
                        '### Inner heading remains reply markdown.'
                    ].join('\n'),
                    createdAt: '2026-05-02T02:00:00Z'
                }]}
            }]}
        });

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24005.md');
        const content    = await fs.readFile(targetPath, 'utf8');

        expect(content).toContain([
            '### `@neo-parent` commented on 2026-05-02T01:00:00Z',
            '',
            'Parent comment body.',
            '',
            '#### Reply depth=1 by `@neo-child` on 2026-05-02T02:00:00Z',
            '',
            'Reply body.',
            '',
            '### Inner heading remains reply markdown.'
        ].join('\n'));
    });

    test('sync write-boundary defangs untrusted discussion bodies, comments, and replies before local markdown persistence (#13691)', async () => {
        const discussionNumber = 24006;
        const discussion       = buildDiscussion(discussionNumber, {
            comments: {nodes: [{
                id       : 'DC_external',
                author   : {login: 'external-commenter'},
                body     : 'External discussion comment https://discussion-comment.example/payload',
                createdAt: '2026-05-02T01:00:00Z',
                replies  : {nodes: [{
                    id       : 'DCR_external',
                    author   : {login: 'external-replier'},
                    body     : 'External discussion reply https://discussion-reply.example/payload',
                    createdAt: '2026-05-02T02:00:00Z'
                }]}
            }, {
                id       : 'DC_trusted',
                author   : {login: 'neo-gpt-euclid'},
                body     : 'Trusted discussion link remains raw https://github.com/neomjs/neo',
                createdAt: '2026-05-02T03:00:00Z',
                replies  : {nodes: []}
            }]}
        });

        discussion.author = {login: 'external-discussion-author'};
        discussion.body   = 'External discussion root https://discussion-root.example/landing';

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        const stats      = await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});
        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${discussionNumber}.md`);
        const parsed     = matter(await fs.readFile(targetPath, 'utf8'));

        expect(stats.synced).toEqual([discussionNumber]);
        expect(parsed.data.contentTrust.projected).toBe(true);
        expect(parsed.data.contentTrust.quarantined).toBe(3);
        expect(parsed.content).toContain('[QUARANTINED_URL: discussion-root.example]');
        expect(parsed.content).toContain('[QUARANTINED_URL: discussion-comment.example]');
        expect(parsed.content).toContain('[QUARANTINED_URL: discussion-reply.example]');
        expect(parsed.content).not.toContain('https://discussion-root.example');
        expect(parsed.content).not.toContain('https://discussion-comment.example');
        expect(parsed.content).not.toContain('https://discussion-reply.example');
        expect(parsed.content).toContain('https://github.com/neomjs/neo');
    });

    test('does not add answer markers for regular non-Q&A comments', async () => {
        const discussion = buildDiscussion(24004, {
            category: 'General',
            comments: {nodes: [{
                author   : {login: 'neo-comment'},
                body     : 'Regular discussion comment.',
                createdAt: '2026-05-02T01:00:00Z',
                replies  : {nodes: []}
            }]}
        });

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24004.md');
        const content    = await fs.readFile(targetPath, 'utf8');

        expect(content).toContain('Regular discussion comment.');
        expect(content).not.toContain('> [!ANSWER]');
    });

    test('writes archived discussions through contentPath and maintains _index.json', async () => {
        const discussion = buildDiscussion(24002, {
            closed  : true,
            closedAt: '2026-05-01T00:00:00Z'
        });

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        const metadata   = {discussions: {}};
        const stats      = await DiscussionSyncer.syncDiscussions(metadata);
        const targetPath = path.join(aiConfig.issueSync.archiveRoot, 'discussions', 'v13.0.0', 'chunk-1', 'discussion-24002.md');
        const index      = await fs.readJson(path.join(tmpRoot, '_index.json'));

        expect(stats.synced).toEqual([24002]);
        await expect(fs.pathExists(targetPath)).resolves.toBe(true);
        expect(metadata.discussions[24002].path).toBe(path.relative(aiConfig.issueSync.metadataBaseRoot, targetPath));
        expect(index).toContainEqual({
            repoSlug   : aiConfig.repo,
            type       : 'discussions',
            id         : 24002,
            version    : 'v13.0.0',
            chunkNumber: 1,
            path       : path.join(aiConfig.repo, 'archive', 'discussions', 'v13.0.0', 'chunk-1', 'discussion-24002.md')
        });

        const content = await fs.readFile(targetPath, 'utf8');
        expect(content).toMatch(/^closed: true$/m);
        expect(content).toMatch(/^closedAt: '2026-05-01T00:00:00Z'$/m);
    });

    test('propagates a root-index write failure instead of reporting a successful sync', async () => {
        const discussion = buildDiscussion(24003, {closed: false});

        GraphqlService.query = async () => ({
            repository: {discussions: {nodes: [discussion], pageInfo: {hasNextPage: false, endCursor: null}}}
        });
        await fs.ensureDir(path.join(tmpRoot, '_index.json'));

        await expect(DiscussionSyncer.syncDiscussions({discussions: {}})).rejects.toThrow();
        await expect(fs.pathExists(path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24003.md'))).resolves.toBe(true);
    });

    test('syncDiscussions prunes emptied active chunk directories after archive moves (#13002)', async () => {
        const discussion = buildDiscussion(24006, {
            closed  : true,
            closedAt: '2026-05-01T00:00:00Z'
        });
        const oldPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-77', 'discussion-24006.md');
        const oldRel  = path.relative(aiConfig.issueSync.metadataBaseRoot, oldPath);

        await fs.ensureDir(path.dirname(oldPath));
        await fs.writeFile(oldPath, 'OLD DISCUSSION CONTENT', 'utf8');

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        const metadata = {
            discussions: {
                24006: {
                    closed     : false,
                    closedAt   : null,
                    contentHash: 'old-hash',
                    path       : oldRel
                }
            }
        };

        const stats      = await DiscussionSyncer.syncDiscussions(metadata);
        const targetPath = path.join(aiConfig.issueSync.archiveRoot, 'discussions', 'v13.0.0', 'chunk-1', 'discussion-24006.md');

        expect(stats.synced).toEqual([24006]);
        await expect(fs.pathExists(targetPath)).resolves.toBe(true);
        await expect(fs.pathExists(oldPath)).resolves.toBe(false);
        await expect(fs.pathExists(path.dirname(oldPath))).resolves.toBe(false);
        await expect(fs.pathExists(aiConfig.issueSync.discussionsDir)).resolves.toBe(true);
        expect(metadata.discussions[24006].path).toBe(path.relative(aiConfig.issueSync.metadataBaseRoot, targetPath));
    });

    test('delta cutoff stops discussion pagination once a batch predates the cached high-water mark (#12190)', async () => {
        // Mirror of the PR/issue delta: order UPDATED_AT DESC + stop at the cached high-water mark.
        const metadata = {
            lastSync   : '2026-05-01T00:00:00Z',
            discussions: {
                9001: {updatedAt: '2026-05-01T00:00:00Z', path: 'resources/content/discussions/chunk-1/discussion-9001.md'}
            }
        };

        const discNew    = buildDiscussion(8001); discNew.updatedAt    = '2026-05-03T00:00:00Z'; // after hwm → fetched
        const discOld    = buildDiscussion(7001); discOld.updatedAt    = '2026-04-29T00:00:00Z'; // before hwm → trips cutoff
        const discTooOld = buildDiscussion(6001); discTooOld.updatedAt = '2026-04-28T00:00:00Z'; // must never be fetched

        let deltaQueryCalls = 0;
        GraphqlService.query = async query => {
            if (!query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
            }
            deltaQueryCalls++;
            if (deltaQueryCalls === 1) return {repository: {discussions: {nodes: [discNew],    pageInfo: {hasNextPage: true,  endCursor: 'c1'}}}};
            if (deltaQueryCalls === 2) return {repository: {discussions: {nodes: [discOld],    pageInfo: {hasNextPage: true,  endCursor: 'c2'}}}};
            return                            {repository: {discussions: {nodes: [discTooOld], pageInfo: {hasNextPage: false, endCursor: null}}}};
        };

        await DiscussionSyncer.syncDiscussions(metadata);

        // Stopped at page 2 (its oldest discussion predates the high-water mark); page 3 never requested.
        expect(deltaQueryCalls).toBe(2);
        expect(metadata.discussions[9001]).toBeDefined();
    });

    test('clean-slate bootstrap uses the bounded outer page size and follows every cursor (#15977)', async () => {
        const
            first  = buildDiscussion(26001),
            second = buildDiscussion(26002),
            calls  = [];

        GraphqlService.query = async (query, variables) => {
            calls.push({...variables});

            return {
                repository: {
                    discussions: variables.cursor === null
                        ? {nodes: [first], pageInfo: {hasNextPage: true, endCursor: 'page-2'}}
                        : {nodes: [second], pageInfo: {hasNextPage: false, endCursor: null}}
                }
            }
        };

        const stats = await DiscussionSyncer.syncDiscussions({discussions: {}, lastSync: null});

        expect(calls).toHaveLength(2);
        expect(calls.map(({limit}) => limit)).toEqual([30, 30]);
        expect(calls.map(({cursor}) => cursor)).toEqual([null, 'page-2']);
        expect(stats.synced).toEqual([26001, 26002])
    });

    test('rejects an outer page size above the production-proven ceiling (#15977)', async () => {
        applyConfigSnapshot({discussionOuterPageSize: 31});

        await expect(DiscussionSyncer.syncDiscussions({discussions: {}, lastSync: null}))
            .rejects.toThrow('issueSync.discussionOuterPageSize must be an integer between 1 and 30.');
    });

    test('resource-limit recovery halves the page size and retries the same cursor (#15977)', async () => {
        const
            first  = buildDiscussion(26003),
            second = buildDiscussion(26004),
            calls  = [];

        GraphqlService.query = async (query, variables) => {
            calls.push({...variables});

            if (calls.length === 1) {
                const error = new Error('GitHub API error: Resource limits for this query exceeded');
                error.graphqlErrors = [{type: 'RESOURCE_LIMITS_EXCEEDED'}];
                throw error;
            }

            return {
                repository: {
                    discussions: variables.cursor === null
                        ? {nodes: [first], pageInfo: {hasNextPage: true, endCursor: 'page-2'}}
                        : {nodes: [second], pageInfo: {hasNextPage: false, endCursor: null}}
                }
            }
        };

        const stats = await DiscussionSyncer.syncDiscussions({discussions: {}, lastSync: null});

        expect(calls.map(({limit}) => limit)).toEqual([30, 15, 15]);
        expect(calls.map(({cursor}) => cursor)).toEqual([null, null, 'page-2']);
        expect(stats.synced).toEqual([26003, 26004]);
    });

    test('resource-limit recovery fails loud when one discussion still exceeds the budget (#15977)', async () => {
        const calls = [];

        GraphqlService.query = async (query, variables) => {
            calls.push({...variables});

            const error = new Error('GitHub API error: Resource limits for this query exceeded');
            error.graphqlErrors = [{type: 'RESOURCE_LIMITS_EXCEEDED'}];
            throw error;
        };

        await expect(DiscussionSyncer.syncDiscussions({discussions: {}, lastSync: null}))
            .rejects.toThrow('GitHub API error: Resource limits for this query exceeded');

        expect(calls.map(({limit}) => limit)).toEqual([30, 15, 7, 3, 1]);
        expect(calls.map(({cursor}) => cursor)).toEqual([null, null, null, null, null]);
    });

    test('non-resource GraphQL failures do not enter the page-size recovery path (#15977)', async () => {
        const calls = [];

        GraphqlService.query = async (query, variables) => {
            calls.push({...variables});

            const error = new Error('GitHub API error: Repository access denied');
            error.graphqlErrors = [{type: 'FORBIDDEN'}];
            throw error;
        };

        await expect(DiscussionSyncer.syncDiscussions({discussions: {}, lastSync: null}))
            .rejects.toThrow('GitHub API error: Repository access denied');

        expect(calls.map(({limit}) => limit)).toEqual([30]);
    });

    test('containment: skips and excludes a denylisted discussion (by number)', async () => {
        const allowed = buildDiscussion(25001, {closed: false});
        const denied  = buildDiscussion(25002, {closed: false});

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [allowed, denied],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        applyConfigSnapshot({discussionDenylist: {numbers: [25002], authors: []}});

        const metadata = {discussions: {}};
        const stats    = await DiscussionSyncer.syncDiscussions(metadata);

        const allowedPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-25001.md');
        const deniedPath  = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-25002.md');

        expect(stats.synced).toEqual([25001]);                      // allowed synced, denied excluded
        await expect(fs.pathExists(allowedPath)).resolves.toBe(true);
        await expect(fs.pathExists(deniedPath)).resolves.toBe(false);
        expect(metadata.discussions[25002]).toBeUndefined();        // never enters cache/index
        const index = await fs.readJson(path.join(tmpRoot, '_index.json'));
        expect(index.some(e => e.type === 'discussions' && e.id === 25001)).toBe(true);
        expect(index.some(e => e.type === 'discussions' && e.id === 25002)).toBe(false);
    });

    test('containment: skips a denylisted discussion (by author)', async () => {
        const denied = buildDiscussion(25003, {closed: false});
        denied.author = {login: 'astroturf-account'};

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [denied],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        applyConfigSnapshot({discussionDenylist: {numbers: [], authors: ['astroturf-account']}});

        const stats      = await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});
        const deniedPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-25003.md');

        expect(stats.synced).toEqual([]);
        await expect(fs.pathExists(deniedPath)).resolves.toBe(false);
    });

    test('containment: quarantines a fetched denylisted previously-synced copy (file + metadata + index)', async () => {
        const discussion = buildDiscussion(25004, {closed: false});

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        // First run: normal sync writes the file, metadata, and index entry.
        const metadata = {discussions: {}};
        await DiscussionSyncer.syncDiscussions(metadata);
        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-25004.md');
        const indexPath  = path.join(tmpRoot, '_index.json');
        await expect(fs.pathExists(targetPath)).resolves.toBe(true);
        expect((await fs.readJson(indexPath)).some(e => e.type === 'discussions' && e.id === 25004)).toBe(true);

        // Second run: now denylisted → file, metadata, AND index entry are quarantined/removed.
        applyConfigSnapshot({discussionDenylist: {numbers: [25004], authors: []}});
        const stats = await DiscussionSyncer.syncDiscussions(metadata);

        expect(stats.synced).toEqual([]);
        await expect(fs.pathExists(targetPath)).resolves.toBe(false);
        expect(metadata.discussions[25004]).toBeUndefined();
        expect((await fs.readJson(indexPath)).some(e => e.type === 'discussions' && e.id === 25004)).toBe(false);
    });

    test('containment: quarantines a cached denylisted number absent from the current GitHub list (hidden/spam-hammered)', async () => {
        // Run 1: 25006 syncs normally (file + metadata + index entry).
        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [buildDiscussion(25006, {closed: false})],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });
        const metadata = {discussions: {}};
        await DiscussionSyncer.syncDiscussions(metadata);
        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-25006.md');
        const indexPath  = path.join(tmpRoot, '_index.json');
        await expect(fs.pathExists(targetPath)).resolves.toBe(true);
        expect((await fs.readJson(indexPath)).some(e => e.type === 'discussions' && e.id === 25006)).toBe(true);

        // Run 2: 25006 is now denylisted AND GitHub no longer returns it in the list query.
        // The cached copy must still be quarantined by number — file + metadata + index entry.
        applyConfigSnapshot({discussionDenylist: {numbers: [25006], authors: []}});
        GraphqlService.query = async () => ({
            repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}
        });
        await DiscussionSyncer.syncDiscussions(metadata);

        await expect(fs.pathExists(targetPath)).resolves.toBe(false);
        expect(metadata.discussions[25006]).toBeUndefined();
        expect((await fs.readJson(indexPath)).some(e => e.type === 'discussions' && e.id === 25006)).toBe(false);
    });

    test('containment: empty denylist preserves normal sync (no-op)', async () => {
        const discussion = buildDiscussion(25005, {closed: false});

        GraphqlService.query = async () => ({
            repository: {
                discussions: {
                    nodes   : [discussion],
                    pageInfo: {hasNextPage: false, endCursor: null}
                }
            }
        });

        applyConfigSnapshot({discussionDenylist: {numbers: [], authors: []}});

        const stats      = await DiscussionSyncer.syncDiscussions({discussions: {}}, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});
        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-25005.md');

        expect(stats.synced).toEqual([25005]);
        await expect(fs.pathExists(targetPath)).resolves.toBe(true);
    });
    test('refetchDiscussionsByNumber force-re-renders a stale discussion mirror, bypassing the delta/hash gate (#13794)', async () => {
        const discussionNumber = 24050;

        // Cached as current with a STALE contentHash — the bulk delta-sync would skip it.
        // refetchDiscussionsByNumber must force a re-render from live GitHub state regardless.
        const metadata = {
            discussions: {
                [discussionNumber]: {
                    number     : discussionNumber,
                    closed     : false,
                    closedAt   : null,
                    contentHash: 'STALE-HASH',
                    path       : `resources/content/discussions/chunk-1/discussion-${discussionNumber}.md`,
                    updatedAt  : '2026-03-01T00:00:00Z'
                }
            }
        };

        let capturedQuery = null;
        let capturedVars  = null;
        GraphqlService.query = async (query, vars) => {
            capturedQuery = query;
            capturedVars  = vars;

            return {repository: {discussion: buildDiscussion(discussionNumber, {closed: false})}};
        };

        const stats = await DiscussionSyncer.refetchDiscussionsByNumber([discussionNumber], metadata);

        // Used the single-discussion query with the right number — not the bulk pagination query.
        expect(capturedQuery).toContain('FetchSingleDiscussionForSync');
        expect(capturedVars.number).toBe(discussionNumber);

        // Re-rendered + written to the active bucket.
        expect(stats.refetched).toEqual({count: 1, discussions: [discussionNumber]});
        const targetPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${discussionNumber}.md`);
        await expect(fs.pathExists(targetPath)).resolves.toBe(true);

        const parsed = matter(await fs.readFile(targetPath, 'utf8'));
        expect(parsed.data).toMatchObject({
            number              : discussionNumber,
            conversationComplete: true
        });

        // Metadata refreshed with the live hash (no longer the stale one) + the resolved path.
        expect(metadata.discussions[discussionNumber].contentHash).not.toBe('STALE-HASH');
        expect(metadata.discussions[discussionNumber].path).toBe(path.relative(aiConfig.issueSync.metadataBaseRoot, targetPath));

        // This write OVERWRITES the row, so the high-water field has to be re-emitted or recovery
        // strips it. The delta cutoff is computed from `updatedAt` across cached entries: a repair pass
        // that dropped it would lower the cutoff, and once enough rows lost it the cutoff falls to zero
        // and the whole discussion history is re-paged again. A recovery path must not reintroduce the
        // defect it recovered from, so this asserts the LIVE value replaced the stale cached one rather
        // than merely being present.
        expect(metadata.discussions[discussionNumber].updatedAt).toBe('2026-05-02T00:00:00Z');
    });

    test('refetchDiscussionsByNumber skips a discussion that no longer exists on GitHub (#13794)', async () => {
        const discussionNumber = 24051;
        const metadata         = {discussions: {}};

        GraphqlService.query = async () => ({repository: {discussion: null}});

        const stats = await DiscussionSyncer.refetchDiscussionsByNumber([discussionNumber], metadata);

        expect(stats.refetched).toEqual({count: 0, discussions: []});
        expect(metadata.discussions[discussionNumber]).toBeUndefined();
    });

    test('containment: refetchDiscussionsByNumber never writes a denylisted discussion and drops its index entry (#1323)', async () => {
        const
            discussionNumber = 24053,
            indexMutations   = {upsert: [], remove: []},
            metadata         = {discussions: {}};

        applyConfigSnapshot({discussionDenylist: {numbers: [discussionNumber], authors: []}});
        GraphqlService.query = async () => ({repository: {discussion: buildDiscussion(discussionNumber)}});

        const stats = await DiscussionSyncer.refetchDiscussionsByNumber([discussionNumber], metadata, indexMutations);
        const files = (await fs.readdir(tmpRoot, {recursive: true})).filter(file => file.endsWith(`discussion-${discussionNumber}.md`));

        expect(stats.refetched).toEqual({count: 0, discussions: []});
        expect(files).toEqual([]);
        expect(metadata.discussions[discussionNumber]).toBeUndefined();
        expect(indexMutations).toEqual({upsert: [], remove: [{repoSlug: aiConfig.repo, type: 'discussions', id: discussionNumber}]});
    });

    test('refetchDiscussionsByNumber moves a closed discussion out of the active tier instead of copying it (#1323)', async () => {
        // No pass archives a closed discussion the delta stopped visiting, so its file is still active;
        // the refetch plans it into its release bucket, and the stale active copy must not survive beside it.
        const
            discussionNumber = 24056,
            activePath       = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${discussionNumber}.md`),
            archivedPath     = path.join(aiConfig.issueSync.archiveRoot, 'discussions', 'v13.0.0', 'chunk-1', `discussion-${discussionNumber}.md`),
            metadata         = {discussions: {[discussionNumber]: {number: discussionNumber, closed: true, closedAt: '2026-05-01T00:00:00Z', path: path.relative(aiConfig.issueSync.metadataBaseRoot, activePath)}}};

        await fs.ensureDir(path.dirname(activePath));
        await fs.writeFile(activePath, '# stale active rendering\n');
        GraphqlService.query = async () => ({repository: {discussion: buildDiscussion(discussionNumber, {closed: true, closedAt: '2026-05-01T00:00:00Z'})}});

        await DiscussionSyncer.refetchDiscussionsByNumber([discussionNumber], metadata);
        const files = (await fs.readdir(tmpRoot, {recursive: true})).filter(file => file.endsWith(`discussion-${discussionNumber}.md`));

        expect(files).toEqual([path.relative(tmpRoot, archivedPath)]);
        expect(metadata.discussions[discussionNumber].path).toBe(path.relative(aiConfig.issueSync.metadataBaseRoot, archivedPath));
    });

    test('refetchDiscussionsByNumber retires the copy an earlier release bucket kept (#2386)', async () => {
        const
            discussionNumber = 24058,
            bucketFile       = version => path.join(aiConfig.issueSync.archiveRoot, 'discussions', version, 'chunk-1', `discussion-${discussionNumber}.md`);

        for (const version of ['v12.0.0', 'v13.0.0']) {
            await fs.ensureDir(path.dirname(bucketFile(version)));
            await fs.writeFile(bucketFile(version), '# stale archived rendering\n')
        }
        GraphqlService.query = async () => ({repository: {discussion: buildDiscussion(discussionNumber, {closed: true, closedAt: '2026-05-01T00:00:00Z'})}});

        await DiscussionSyncer.refetchDiscussionsByNumber([discussionNumber], {discussions: {}});
        const files = (await fs.readdir(tmpRoot, {recursive: true})).filter(file => file.endsWith(`discussion-${discussionNumber}.md`));

        expect(files).toEqual([path.relative(tmpRoot, bucketFile('v13.0.0'))]);
    });

    test('refetchDiscussionsByNumber rewrites an archived discussion where it lives (#1323)', async () => {
        const
            discussionNumber = 24057,
            archivedPath     = path.join(aiConfig.issueSync.archiveRoot, 'discussions', 'v13.0.0', 'chunk-1', `discussion-${discussionNumber}.md`);

        await fs.ensureDir(path.dirname(archivedPath));
        await fs.writeFile(archivedPath, '# stale archived rendering\n');
        GraphqlService.query = async () => ({repository: {discussion: buildDiscussion(discussionNumber, {closed: true, closedAt: '2026-05-01T00:00:00Z'})}});

        await DiscussionSyncer.refetchDiscussionsByNumber([discussionNumber], {discussions: {}});
        const files = (await fs.readdir(tmpRoot, {recursive: true})).filter(file => file.endsWith(`discussion-${discussionNumber}.md`));

        expect(files).toEqual([path.relative(tmpRoot, archivedPath)]);
        expect(matter(await fs.readFile(archivedPath, 'utf8')).data.number).toBe(discussionNumber);
    });

    test('syncDiscussions rewrites a named discussion the delta does not reach, inside the same index update (#1323)', async () => {
        const
            discussionNumber = 24054,
            stalePath        = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${discussionNumber}.md`),
            cachedPath       = path.relative(aiConfig.issueSync.metadataBaseRoot, stalePath),
            metadata         = {
                discussions: {[discussionNumber]: {number: discussionNumber, closed: false, closedAt: null, contentHash: 'STALE-HASH', path: cachedPath, updatedAt: '2026-05-02T00:00:00Z'}},
                lastSync   : '2026-05-03T00:00:00Z'
            };

        await fs.ensureDir(path.dirname(stalePath));
        await fs.writeFile(stalePath, '# stale rendering\n');

        // The delta returns nothing: a named discussion is one whose file drifted without an `updatedAt` change.
        GraphqlService.query = async query => query.includes('FetchSingleDiscussionForSync')
            ? {repository: {discussion: buildDiscussion(discussionNumber)}}
            : {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};

        const stats = await DiscussionSyncer.syncDiscussions(metadata, {refetchDiscussions: [discussionNumber]});
        const index = await fs.readJson(path.join(tmpRoot, '_index.json'));

        expect(stats.synced).toEqual([discussionNumber]);
        expect(matter(await fs.readFile(stalePath, 'utf8')).data.number).toBe(discussionNumber);
        expect(metadata.discussions[discussionNumber]).toMatchObject({path: cachedPath, updatedAt: '2026-05-02T00:00:00Z'});
        expect(metadata.discussions[discussionNumber].contentHash).not.toBe('STALE-HASH');
        expect(index).toContainEqual(expect.objectContaining({type: 'discussions', id: discussionNumber}));
    });

    test('syncDiscussions throws when a named discussion does not come back (#1323)', async () => {
        GraphqlService.query = async query => query.includes('FetchSingleDiscussionForSync')
            ? {repository: {discussion: null}}
            : {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};

        await expect(DiscussionSyncer.syncDiscussions({discussions: {}}, {refetchDiscussions: [24055]}))
            .rejects.toThrow('Named discussions were not refetched: #24055');
    });

    test('refetchDiscussionsByNumber exhausts comment and reply pages before writing', async () => {
        const
            discussionNumber = 24052,
            comments         = Array.from({length: 50}, (_, index) => buildComment(index)),
            metadata         = {discussions: {}},
            calls            = [];

        comments[0] = buildComment(0, {
            replies      : Array.from({length: 20}, (_, index) => buildReply(index)),
            replyTotal   : 21,
            replyPageInfo: {hasNextPage: true, endCursor: 'reply-20'}
        });

        const discussion = buildDiscussion(discussionNumber, {
            comments: {
                nodes     : comments,
                totalCount: 51,
                pageInfo  : {hasNextPage: true, endCursor: 'comment-50'}
            }
        });

        GraphqlService.query = async (query, variables) => {
            calls.push({query, variables});

            if (query.includes('FetchDiscussionCommentsPage')) {
                return {
                    repository: {
                        discussion: {
                            comments: {
                                nodes     : [buildComment(50)],
                                totalCount: 51,
                                pageInfo  : {hasNextPage: false, endCursor: null}
                            }
                        }
                    }
                }
            }

            if (query.includes('FetchDiscussionRepliesPage')) {
                return {
                    node: {
                        replies: {
                            nodes     : [buildReply(20)],
                            totalCount: 21,
                            pageInfo  : {hasNextPage: false, endCursor: null}
                        }
                    }
                }
            }

            return {repository: {discussion}}
        };

        const stats  = await DiscussionSyncer.refetchDiscussionsByNumber([discussionNumber], metadata);
        const parsed = matter(await fs.readFile(
            path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${discussionNumber}.md`),
            'utf8'
        ));

        expect(stats).toEqual({
            refetched: {count: 1, discussions: [discussionNumber]},
            errors   : []
        });
        expect(calls.map(({query}) => query.match(/\bquery\s+(\w+)/)?.[1])).toEqual([
            'FetchSingleDiscussionForSync',
            'FetchDiscussionCommentsPage',
            'FetchDiscussionRepliesPage'
        ]);
        expect(parsed.data).toMatchObject({
            conversationComplete            : true,
            conversationCommentCountObserved: 51,
            conversationCommentCountTotal   : 51,
            conversationReplyCountObserved  : 21,
            conversationReplyCountTotal     : 21
        });
        expect(parsed.content).toContain('Comment 50');
        expect(parsed.content).toContain('Reply 20')
    });

    test('deletion reconciliation queries select repository identity, node identity, pagination completeness, and absence fields', () => {
        expect(FETCH_DISCUSSIONS_FOR_SYNC).toMatch(/nodes\s*\{\s*id\b/);
        expect(FETCH_SINGLE_DISCUSSION_FOR_SYNC).toMatch(/discussion\(number:\s*\$number\)\s*\{\s*id\b/);
        expect(FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE).toContain('hasDiscussionsEnabled');
        expect(FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE).toContain('totalCount');
        expect(FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE).toContain('hasNextPage');
        expect(FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE).toContain('endCursor');
        expect(FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE).not.toContain('isPrivate');
        expect(FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE).not.toContain('visibility');
        expect(VERIFY_DISCUSSION_ABSENCE).toContain('hasDiscussionsEnabled');
        expect(VERIFY_DISCUSSION_ABSENCE).toContain('discussion(number: $number)');
        expect(VERIFY_DISCUSSION_ABSENCE).toContain('issueOrPullRequest(number: $number)');
        expect(VERIFY_DISCUSSION_ABSENCE).toContain('node(id: $nodeId)');
        expect(VERIFY_DISCUSSION_ABSENCE).not.toContain('isPrivate');
        expect(VERIFY_DISCUSSION_ABSENCE).not.toContain('visibility');
    });

    test('deletion reconciliation removes receipt-verified deleted copies, index entry, and metadata while preserving unrelated identities', async () => {
        const
            deletedNumber  = 24343,
            deletedNodeId  = 'D_kwDODSospM4Deleted',
            liveNumber     = 24344,
            liveNodeId     = 'D_kwDODSospM4Live',
            activeDeleted  = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${deletedNumber}.md`),
            archiveDeleted = path.join(aiConfig.issueSync.archiveRoot, 'discussions', 'v13.0.0', 'chunk-1', `discussion-${deletedNumber}.md`),
            livePath       = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${liveNumber}.md`),
            indexPath      = path.join(tmpRoot, '_index.json');

        await fs.ensureDir(path.dirname(activeDeleted));
        await fs.ensureDir(path.dirname(archiveDeleted));
        await fs.writeFile(activeDeleted, '# active deleted copy\n', 'utf8');
        await fs.writeFile(archiveDeleted, '# archived deleted copy\n', 'utf8');
        await fs.writeFile(livePath, '# live unchanged copy\n', 'utf8');

        await fs.writeJson(indexPath, [
            {
                repoSlug   : aiConfig.repo,
                type       : 'discussions',
                id         : deletedNumber,
                version    : null,
                chunkNumber: 1,
                path       : path.join(aiConfig.repo, 'discussions', 'chunk-1', `discussion-${deletedNumber}.md`)
            },
            {
                repoSlug   : aiConfig.repo,
                type       : 'discussions',
                id         : liveNumber,
                version    : null,
                chunkNumber: 1,
                path       : path.join(aiConfig.repo, 'discussions', 'chunk-1', `discussion-${liveNumber}.md`)
            },
            {
                repoSlug   : 'neo-agent-brain',
                type       : 'discussions',
                id         : deletedNumber,
                version    : null,
                chunkNumber: 1,
                path       : path.join('neo-agent-brain', 'discussions', 'chunk-1', `discussion-${deletedNumber}.md`)
            },
            {
                repoSlug   : aiConfig.repo,
                type       : 'issues',
                id         : deletedNumber,
                version    : null,
                chunkNumber: 1,
                path       : path.join(aiConfig.repo, 'issues', 'chunk-1', `issue-${deletedNumber}.md`)
            }
        ], {spaces: 2});

        const liveMetadataRow = {
            number     : liveNumber,
            closed     : false,
            closedAt   : null,
            contentHash: 'LIVE-HASH',
            path       : path.relative(aiConfig.issueSync.metadataBaseRoot, livePath),
            updatedAt  : '2026-04-01T00:00:00Z',
            nodeId     : liveNodeId
        };
        const metadata = {
            lastSync   : '2026-05-01T00:00:00Z',
            discussions: {
                [deletedNumber]: {
                    number     : deletedNumber,
                    closed     : false,
                    closedAt   : null,
                    contentHash: 'DELETED-HASH',
                    path       : path.relative(aiConfig.issueSync.metadataBaseRoot, activeDeleted),
                    updatedAt  : '2026-04-01T00:00:00Z',
                    nodeId     : deletedNodeId
                },
                [liveNumber]: {...liveMetadataRow}
            }
        };

        const verifyCalls = [];

        GraphqlService.query = async (query, variables, options) => {
            if (query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
            }

            if (query.includes('FetchDiscussionInventoryForReconcile')) {
                return {
                    repository: {
                        id                   : 'R_neo',
                        hasDiscussionsEnabled: true,
                        discussions          : {
                            totalCount: 1,
                            pageInfo  : {hasNextPage: false, endCursor: null},
                            nodes     : [{id: liveNodeId, number: liveNumber}]
                        }
                    }
                };
            }

            if (query.includes('VerifyDiscussionAbsence')) {
                verifyCalls.push({variables, options});
                return {
                    data: {
                        repository: {
                            id                   : 'R_neo',
                            hasDiscussionsEnabled: true,
                            discussion           : null,
                            issueOrPullRequest   : null
                        },
                        node: null
                    },
                    errors: [
                        {type: 'NOT_FOUND', path: ['node'], message: `Could not resolve to a node with the global id of '${variables.nodeId}'.`},
                        {type: 'NOT_FOUND', path: ['repository', 'discussion'], message: `Could not resolve to a Discussion with the number of ${variables.number}.`},
                        {type: 'NOT_FOUND', path: ['repository', 'issueOrPullRequest'], message: `Could not resolve to an issue or pull request with the number of ${variables.number}.`}
                    ]
                };
            }

            throw new Error(`Unexpected query: ${query}`);
        };

        // Include duplicate identical delivery plus an unrelated foreign-repo receipt for the same number.
        const matchingReceipt = buildDeletionReceipt(deletedNumber, {
            nodeId  : deletedNodeId,
            repoId  : 'R_neo',
            fullName: `${aiConfig.owner}/${aiConfig.repo}`
        });
        const foreignReceipt = buildDeletionReceipt(deletedNumber, {
            nodeId  : 'D_brain_other',
            repoId  : 'R_brain',
            fullName: 'neomjs/neo-agent-brain'
        });

        const stats = await DiscussionSyncer.syncDiscussions(metadata, {
            deletionReceipts: [foreignReceipt, matchingReceipt, {...matchingReceipt}]
        });
        const index = await fs.readJson(indexPath);

        expect(stats.deleted).toEqual([deletedNumber]);
        expect(verifyCalls).toEqual([{
            variables: {owner: aiConfig.owner, repo: aiConfig.repo, number: deletedNumber, nodeId: deletedNodeId},
            options  : {strict: false}
        }]);

        // All copies + metadata + target repo/type index row removed; empty archive dir pruned.
        await expect(fs.pathExists(activeDeleted)).resolves.toBe(false);
        await expect(fs.pathExists(archiveDeleted)).resolves.toBe(false);
        await expect(fs.pathExists(path.dirname(archiveDeleted))).resolves.toBe(false);
        expect(metadata.discussions[deletedNumber]).toBeUndefined();
        expect(index.some(e => e.repoSlug === aiConfig.repo && e.type === 'discussions' && e.id === deletedNumber)).toBe(false);

        // Live unchanged item + unrelated repo/type entries survive intact.
        await expect(fs.pathExists(livePath)).resolves.toBe(true);
        expect(metadata.discussions[liveNumber]).toEqual(liveMetadataRow);
        expect(index).toContainEqual(expect.objectContaining({repoSlug: aiConfig.repo,     type: 'discussions', id: liveNumber}));
        expect(index).toContainEqual(expect.objectContaining({repoSlug: 'neo-agent-brain', type: 'discussions', id: deletedNumber}));
        expect(index).toContainEqual(expect.objectContaining({repoSlug: aiConfig.repo,     type: 'issues',      id: deletedNumber}));
    });

    test('deletion reconciliation never unlinks a live neighbor, unrelated issue, or foreign repo referenced by a stale metadata path', async () => {
        const
            livePath     = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-12.md'),
            issuePath    = path.join(aiConfig.issueSync.issuesDir,      'chunk-1', 'issue-13.md'),
            otherRepoDir = path.join(tmpRoot, 'neo-agent-brain', 'discussions', 'chunk-1'),
            otherPath    = path.join(otherRepoDir, 'discussion-13.md'),
            indexPath    = path.join(tmpRoot, '_index.json');

        await fs.ensureDir(path.dirname(livePath));
        await fs.ensureDir(path.dirname(issuePath));
        await fs.ensureDir(otherRepoDir);
        await fs.writeFile(livePath,  '# live discussion 12\n', 'utf8');
        await fs.writeFile(issuePath, '# unrelated issue 13\n', 'utf8');
        await fs.writeFile(otherPath, '# foreign repo discussion 13\n', 'utf8');

        const cases = [
            {name: 'live-neighbor',   staleTarget: livePath},
            {name: 'unrelated-issue', staleTarget: issuePath},
            {name: 'other-repo',      staleTarget: otherPath}
        ];

        for (const testCase of cases) {
            const own13 = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-13.md');

            await fs.writeFile(own13, '# vanished discussion 13\n', 'utf8');
            await fs.writeJson(indexPath, [
                {repoSlug: aiConfig.repo, type: 'discussions', id: 12, version: null, chunkNumber: 1, path: path.join(aiConfig.repo, 'discussions', 'chunk-1', 'discussion-12.md')},
                {repoSlug: aiConfig.repo, type: 'discussions', id: 13, version: null, chunkNumber: 1, path: path.join(aiConfig.repo, 'discussions', 'chunk-1', 'discussion-13.md')}
            ], {spaces: 2});

            const metadata = {
                lastSync   : '2026-05-01T00:00:00Z',
                discussions: {
                    12: {number: 12, closed: false, closedAt: null, contentHash: 'H12', path: path.relative(aiConfig.issueSync.metadataBaseRoot, livePath), updatedAt: '2026-04-01T00:00:00Z', nodeId: 'D_12'},
                    13: {number: 13, closed: false, closedAt: null, contentHash: 'H13', path: path.relative(aiConfig.issueSync.metadataBaseRoot, testCase.staleTarget), updatedAt: '2026-04-01T00:00:00Z', nodeId: 'D_13'}
                }
            };

            GraphqlService.query = async (query, variables) => {
                if (query.includes('FetchDiscussionsForSync')) {
                    return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
                }
                if (query.includes('FetchDiscussionInventoryForReconcile')) {
                    return {
                        repository: {
                            id         : 'R_neo', hasDiscussionsEnabled: true,
                            discussions: {totalCount: 1, pageInfo: {hasNextPage: false, endCursor: null}, nodes: [{id: 'D_12', number: 12}]}
                        }
                    };
                }
                if (query.includes('VerifyDiscussionAbsence')) {
                    return {
                        data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null}, node: null},
                        errors: [
                            {type: 'NOT_FOUND', path: ['node'], message: `Could not resolve to a node with the global id of '${variables.nodeId}'.`},
                            {type: 'NOT_FOUND', path: ['repository', 'discussion'], message: 'Could not resolve to a Discussion'}
                        ]
                    };
                }
                throw new Error(`Unexpected query: ${query}`);
            };

            const stats = await DiscussionSyncer.syncDiscussions(metadata, {
                deletionReceipts: [buildDeletionReceipt(13, {nodeId: 'D_13', repoId: 'R_neo', fullName: `${aiConfig.owner}/${aiConfig.repo}`})]
            });

            expect(stats.deleted, testCase.name).toEqual([13]);
            await expect(fs.pathExists(own13)).resolves.toBe(false);
            await expect(fs.pathExists(livePath)).resolves.toBe(true);
            await expect(fs.pathExists(issuePath)).resolves.toBe(true);
            await expect(fs.pathExists(otherPath)).resolves.toBe(true);
            expect(metadata.discussions[12], testCase.name).toBeDefined();
            expect(metadata.discussions[13], testCase.name).toBeUndefined();
        }
    });

    test('deletion reconciliation propagates non-ENOENT archive unlink failure, retains retry state, and succeeds on writable retry', async () => {
        const
            targetNumber = 14,
            activePath   = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${targetNumber}.md`),
            archiveChunk = path.join(aiConfig.issueSync.archiveRoot, 'discussions', 'v13.0.0', 'chunk-1'),
            archivedPath = path.join(archiveChunk, `discussion-${targetNumber}.md`),
            indexPath    = path.join(tmpRoot, '_index.json'),
            receipt14    = buildDeletionReceipt(targetNumber, {nodeId: 'D_14', repoId: 'R_neo', fullName: `${aiConfig.owner}/${aiConfig.repo}`});

        await fs.ensureDir(path.dirname(activePath));
        await fs.ensureDir(archiveChunk);
        await fs.writeFile(activePath,   '# active 14\n', 'utf8');
        await fs.writeFile(archivedPath, '# archived 14\n', 'utf8');
        await fs.writeJson(indexPath, [{
            repoSlug   : aiConfig.repo,
            type       : 'discussions',
            id         : targetNumber,
            version    : null,
            chunkNumber: 1,
            path       : path.join(aiConfig.repo, 'discussions', 'chunk-1', `discussion-${targetNumber}.md`)
        }], {spaces: 2});

        const metadata = {
            lastSync   : '2026-05-01T00:00:00Z',
            discussions: {
                [targetNumber]: {
                    number     : targetNumber,
                    closed     : false,
                    closedAt   : null,
                    contentHash: 'H14',
                    path       : path.relative(aiConfig.issueSync.metadataBaseRoot, activePath),
                    updatedAt  : '2026-04-01T00:00:00Z',
                    nodeId     : 'D_14'
                }
            }
        };

        GraphqlService.query = async (query, variables) => {
            if (query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
            }
            if (query.includes('FetchDiscussionInventoryForReconcile')) {
                return {
                    repository: {
                        id         : 'R_neo', hasDiscussionsEnabled: true,
                        discussions: {totalCount: 0, pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}
                    }
                };
            }
            if (query.includes('VerifyDiscussionAbsence')) {
                return {
                    data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null}, node: null},
                    errors: [
                        {type: 'NOT_FOUND', path: ['node'], message: `Could not resolve to a node with the global id of '${variables.nodeId}'.`},
                        {type: 'NOT_FOUND', path: ['repository', 'discussion'], message: 'Could not resolve to a Discussion'}
                    ]
                };
            }
            throw new Error(`Unexpected query: ${query}`);
        };

        await fs.chmod(archiveChunk, 0o555);
        try {
            await expect(DiscussionSyncer.syncDiscussions(metadata, {deletionReceipts: [receipt14]}))
                .rejects.toThrow(/Could not remove cached copy of discussion #14/);

            // Failed archive copy, metadata retry state (including nodeId), and index row all survive.
            await expect(fs.pathExists(archivedPath)).resolves.toBe(true);
            expect(metadata.discussions[targetNumber]).toMatchObject({number: targetNumber, nodeId: 'D_14'});
            const indexAfterFailure = await fs.readJson(indexPath);
            expect(indexAfterFailure.some(e => e.repoSlug === aiConfig.repo && e.type === 'discussions' && e.id === targetNumber)).toBe(true);
        } finally {
            await fs.chmod(archiveChunk, 0o755);
        }

        // Once writable, retry removes the surviving archive copy, metadata row, and index row together.
        const retryStats = await DiscussionSyncer.syncDiscussions(metadata, {deletionReceipts: [receipt14]});
        const finalIndex = await fs.readJson(indexPath);

        expect(retryStats.deleted).toEqual([targetNumber]);
        await expect(fs.pathExists(activePath)).resolves.toBe(false);
        await expect(fs.pathExists(archivedPath)).resolves.toBe(false);
        await expect(fs.pathExists(archiveChunk)).resolves.toBe(false);
        expect(metadata.discussions[targetNumber]).toBeUndefined();
        expect(finalIndex.some(e => e.repoSlug === aiConfig.repo && e.type === 'discussions' && e.id === targetNumber)).toBe(false);
    });

    test('deletion reconciliation includes origin-qualified index-only discussion IDs and preserves all entries on ambiguous or nodeId-less reads', async () => {
        const
            indexOnlyId = 15,
            indexPath   = path.join(tmpRoot, '_index.json'),
            receipt15   = buildDeletionReceipt(indexOnlyId, {nodeId: 'D_15', repoId: 'R_neo', fullName: `${aiConfig.owner}/${aiConfig.repo}`}),
            seedIndex   = () => fs.writeJson(indexPath, [
                {repoSlug: aiConfig.repo,     type: 'discussions', id: indexOnlyId, version: null, chunkNumber: 1, path: path.join(aiConfig.repo,     'discussions', 'chunk-1', `discussion-${indexOnlyId}.md`)},
                {repoSlug: aiConfig.repo,     type: 'issues',      id: indexOnlyId, version: null, chunkNumber: 1, path: path.join(aiConfig.repo,     'issues',      'chunk-1', `issue-${indexOnlyId}.md`)},
                {repoSlug: 'neo-agent-brain', type: 'discussions', id: indexOnlyId, version: null, chunkNumber: 1, path: path.join('neo-agent-brain', 'discussions', 'chunk-1', `discussion-${indexOnlyId}.md`)}
            ], {spaces: 2});

        await seedIndex();

        // 1. Pure index-only entry (empty metadata, empty disk inventory) WITH a receipt: Stage 1 inventory
        //    MUST run, and without a persisted nodeId the uncertain entry (plus same-number issue and other repo) stays intact.
        let inventoryCalls = 0;
        GraphqlService.query = async query => {
            if (query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
            }
            if (query.includes('FetchDiscussionInventoryForReconcile')) {
                inventoryCalls++;
                return {
                    repository: {
                        id         : 'R_neo', hasDiscussionsEnabled: true,
                        discussions: {totalCount: 0, pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}
                    }
                };
            }
            throw new Error(`Unexpected query: ${query}`);
        };

        const uncertainStats      = await DiscussionSyncer.syncDiscussions({lastSync: '2026-05-01T00:00:00Z', discussions: {}}, {deletionReceipts: [receipt15]});
        const indexAfterUncertain = await fs.readJson(indexPath);

        expect(inventoryCalls).toBe(1);
        expect(uncertainStats.deleted).toEqual([]);
        expect(indexAfterUncertain).toHaveLength(3);

        // 2. With a persisted nodeId + matching receipt and an ambiguous FORBIDDEN probe, all 3 index rows still survive.
        const metadataWithNode = {
            lastSync   : '2026-05-01T00:00:00Z',
            discussions: {[indexOnlyId]: {number: indexOnlyId, closed: false, closedAt: null, updatedAt: '2026-04-01T00:00:00Z', nodeId: 'D_15'}}
        };

        let mode = 'ambiguous';
        GraphqlService.query = async (query, variables) => {
            if (query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
            }
            if (query.includes('FetchDiscussionInventoryForReconcile')) {
                return {
                    repository: {
                        id         : 'R_neo', hasDiscussionsEnabled: true,
                        discussions: {totalCount: 0, pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}
                    }
                };
            }
            if (query.includes('VerifyDiscussionAbsence')) {
                if (mode === 'ambiguous') {
                    return {
                        data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null}, node: null},
                        errors: [{type: 'FORBIDDEN', path: ['node'], message: 'Resource not accessible by integration'}]
                    };
                }
                return {
                    data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null}, node: null},
                    errors: [
                        {type: 'NOT_FOUND', path: ['node'], message: `Could not resolve to a node with the global id of '${variables.nodeId}'.`},
                        {type: 'NOT_FOUND', path: ['repository', 'discussion'], message: 'Could not resolve to a Discussion'}
                    ]
                };
            }
            throw new Error(`Unexpected query: ${query}`);
        };

        const ambiguousStats = await DiscussionSyncer.syncDiscussions(metadataWithNode, {deletionReceipts: [receipt15]});
        expect(ambiguousStats.deleted).toEqual([]);
        expect(await fs.readJson(indexPath)).toHaveLength(3);

        // 3. On confirmed deletion with matching receipt, ONLY this repository's discussion row is removed; issue and other-repo rows survive.
        mode = 'confirmed';
        const confirmedStats = await DiscussionSyncer.syncDiscussions(metadataWithNode, {deletionReceipts: [receipt15]});
        const finalIndex     = await fs.readJson(indexPath);

        expect(confirmedStats.deleted).toEqual([indexOnlyId]);
        expect(finalIndex.some(e => e.repoSlug === aiConfig.repo && e.type === 'discussions' && e.id === indexOnlyId)).toBe(false);
        expect(finalIndex).toContainEqual(expect.objectContaining({repoSlug: aiConfig.repo,     type: 'issues',      id: indexOnlyId}));
        expect(finalIndex).toContainEqual(expect.objectContaining({repoSlug: 'neo-agent-brain', type: 'discussions', id: indexOnlyId}));
    });

    test('deletion reconciliation preserves unchanged delta-skipped discussions across multi-page live inventory, backfills nodeId, and ignores stale receipts for live items', async () => {
        const
            firstPath  = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24350.md'),
            secondPath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24351.md');

        await fs.ensureDir(path.dirname(firstPath));
        await fs.writeFile(firstPath, '# unchanged 24350\n', 'utf8');
        await fs.writeFile(secondPath, '# unchanged 24351\n', 'utf8');

        const metadata = {
            lastSync   : '2026-05-01T00:00:00Z',
            discussions: {
                24350: {number: 24350, closed: false, closedAt: null, contentHash: 'H1', path: path.relative(aiConfig.issueSync.metadataBaseRoot, firstPath),  updatedAt: '2026-04-01T00:00:00Z'},
                24351: {number: 24351, closed: false, closedAt: null, contentHash: 'H2', path: path.relative(aiConfig.issueSync.metadataBaseRoot, secondPath), updatedAt: '2026-04-02T00:00:00Z'}
            }
        };

        let verifyCalls = 0;

        GraphqlService.query = async (query, variables) => {
            if (query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
            }

            if (query.includes('FetchDiscussionInventoryForReconcile')) {
                return {
                    repository: {
                        id                   : 'R_neo',
                        hasDiscussionsEnabled: true,
                        discussions          : variables.cursor === null
                            ? {totalCount: 2, pageInfo: {hasNextPage: true,  endCursor: 'inv-1'}, nodes: [{id: 'D_24350', number: 24350}]}
                            : {totalCount: 2, pageInfo: {hasNextPage: false, endCursor: null},    nodes: [{id: 'D_24351', number: 24351}]}
                    }
                };
            }

            if (query.includes('VerifyDiscussionAbsence')) {
                verifyCalls++;
            }

            throw new Error(`Unexpected query: ${query}`);
        };

        // Run 1: empty receipts still self-hydrates missing nodeIds for live rows.
        const stats = await DiscussionSyncer.syncDiscussions(metadata);

        expect(stats.deleted).toEqual([]);
        expect(verifyCalls).toBe(0);
        await expect(fs.pathExists(firstPath)).resolves.toBe(true);
        await expect(fs.pathExists(secondPath)).resolves.toBe(true);
        expect(metadata.discussions[24350].nodeId).toBe('D_24350');
        expect(metadata.discussions[24351].nodeId).toBe('D_24351');

        // Run 2: stale/replayed receipt for a discussion still present in live inventory is ignored.
        const staleStats = await DiscussionSyncer.syncDiscussions(metadata, {
            deletionReceipts: [buildDeletionReceipt(24350, {nodeId: 'D_24350', repoId: 'R_neo', fullName: `${aiConfig.owner}/${aiConfig.repo}`})]
        });

        expect(staleStats.deleted).toEqual([]);
        expect(verifyCalls).toBe(0);
        await expect(fs.pathExists(firstPath)).resolves.toBe(true);
        expect(metadata.discussions[24350].nodeId).toBe('D_24350');
    });

    test('deletion reconciliation preserves cached content on absent, non-deleted, malformed, mismatched, or conflicting receipts even when GraphQL lookups return NOT_FOUND', async () => {
        const
            repoFullName = `${aiConfig.owner}/${aiConfig.repo}`,
            cases        = [
                {
                    name    : 'lost-or-absent-receipt',
                    number  : 24371,
                    receipts: []
                },
                {
                    name    : 'non-array-receipts',
                    number  : 24372,
                    receipts: 'invalid-receipts-input'
                },
                {
                    name    : 'transferred-event-action',
                    number  : 24373,
                    receipts: [buildDeletionReceipt(24373, {action: 'transferred', nodeId: 'D_24373', repoId: 'R_neo', fullName: repoFullName})]
                },
                {
                    name    : 'closed-event-action',
                    number  : 24374,
                    receipts: [buildDeletionReceipt(24374, {action: 'closed', nodeId: 'D_24374', repoId: 'R_neo', fullName: repoFullName})]
                },
                {
                    name    : 'malformed-missing-fields',
                    number  : 24375,
                    receipts: [{action: 'deleted', repository: {full_name: repoFullName}, discussion: {number: 24375}}]
                },
                {
                    name    : 'mismatched-repository-node-id',
                    number  : 24376,
                    receipts: [buildDeletionReceipt(24376, {nodeId: 'D_24376', repoId: 'R_other', fullName: repoFullName})]
                },
                {
                    name    : 'mismatched-repository-full-name',
                    number  : 24377,
                    receipts: [buildDeletionReceipt(24377, {nodeId: 'D_24377', repoId: 'R_neo', fullName: 'neomjs/other-repo'})]
                },
                {
                    name    : 'foreign-repository-receipt-only',
                    number  : 24378,
                    receipts: [buildDeletionReceipt(24378, {nodeId: 'D_24378', repoId: 'R_brain', fullName: 'neomjs/neo-agent-brain'})]
                },
                {
                    name    : 'mismatched-discussion-node-id-old-receipt-vs-replacement',
                    number  : 24379,
                    receipts: [buildDeletionReceipt(24379, {nodeId: 'D_old_24379', repoId: 'R_neo', fullName: repoFullName})]
                },
                {
                    name    : 'conflicting-deleted-and-transferred-receipts',
                    number  : 24380,
                    receipts: [
                        buildDeletionReceipt(24380, {action: 'deleted',     nodeId: 'D_24380', repoId: 'R_neo', fullName: repoFullName}),
                        buildDeletionReceipt(24380, {action: 'transferred', nodeId: 'D_24380', repoId: 'R_neo', fullName: repoFullName})
                    ]
                },
                {
                    name    : 'conflicting-node-ids-for-same-number',
                    number  : 24381,
                    receipts: [
                        buildDeletionReceipt(24381, {action: 'deleted', nodeId: 'D_24381',       repoId: 'R_neo', fullName: repoFullName}),
                        buildDeletionReceipt(24381, {action: 'deleted', nodeId: 'D_other_24381', repoId: 'R_neo', fullName: repoFullName})
                    ]
                }
            ];

        for (const testCase of cases) {
            const
                filePath  = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${testCase.number}.md`),
                indexPath = path.join(tmpRoot, '_index.json');

            await fs.remove(aiConfig.issueSync.discussionsDir);
            await fs.ensureDir(path.dirname(filePath));
            await fs.writeFile(filePath, `# preserved ${testCase.name}\n`, 'utf8');
            await fs.writeJson(indexPath, [{
                repoSlug   : aiConfig.repo,
                type       : 'discussions',
                id         : testCase.number,
                version    : null,
                chunkNumber: 1,
                path       : path.join(aiConfig.repo, 'discussions', 'chunk-1', `discussion-${testCase.number}.md`)
            }], {spaces: 2});

            const metadata = {
                lastSync   : '2026-05-01T00:00:00Z',
                discussions: {
                    [testCase.number]: {
                        number     : testCase.number,
                        closed     : false,
                        closedAt   : null,
                        contentHash: `HASH-${testCase.number}`,
                        path       : path.relative(aiConfig.issueSync.metadataBaseRoot, filePath),
                        updatedAt  : '2026-04-01T00:00:00Z',
                        nodeId     : `D_${testCase.number}`
                    }
                }
            };

            let verifyCalls = 0;

            GraphqlService.query = async (query, variables) => {
                if (query.includes('FetchDiscussionsForSync')) {
                    return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
                }
                if (query.includes('FetchDiscussionInventoryForReconcile')) {
                    return {
                        repository: {
                            id         : 'R_neo', hasDiscussionsEnabled: true,
                            discussions: {totalCount: 0, pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}
                        }
                    };
                }
                if (query.includes('VerifyDiscussionAbsence')) {
                    verifyCalls++;
                    return {
                        data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null}, node: null},
                        errors: [
                            {type: 'NOT_FOUND', path: ['node'], message: `Could not resolve to a node with the global id of '${variables.nodeId}'.`},
                            {type: 'NOT_FOUND', path: ['repository', 'discussion'], message: 'Could not resolve to a Discussion'}
                        ]
                    };
                }
                throw new Error(`Unexpected query: ${query}`);
            };

            const stats = await DiscussionSyncer.syncDiscussions(metadata, {deletionReceipts: testCase.receipts});
            const index = await fs.readJson(indexPath);

            expect(stats.deleted, testCase.name).toEqual([]);
            expect(verifyCalls, testCase.name).toBe(0);
            await expect(fs.pathExists(filePath)).resolves.toBe(true);
            expect(metadata.discussions[testCase.number], testCase.name).toBeDefined();
            expect(index.some(e => e.repoSlug === aiConfig.repo && e.type === 'discussions' && e.id === testCase.number), testCase.name).toBe(true);
        }
    });

    test('deletion reconciliation preserves cached content on incomplete inventory, failed page reads, or disabled Discussions even with a valid receipt', async () => {
        const
            cachedNumber = 24355,
            cachedPath   = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${cachedNumber}.md`),
            indexPath    = path.join(tmpRoot, '_index.json'),
            receipt24355 = buildDeletionReceipt(cachedNumber, {nodeId: 'D_24355', repoId: 'R_neo', fullName: `${aiConfig.owner}/${aiConfig.repo}`}),
            scenarios    = [
                {
                    name: 'count-mismatch',
                    run : async () => ({
                        repository: {
                            id                   : 'R_neo',
                            hasDiscussionsEnabled: true,
                            discussions          : {totalCount: 2, pageInfo: {hasNextPage: false, endCursor: null}, nodes: [{id: 'D_99999', number: 99999}]}
                        }
                    })
                },
                {
                    name: 'cursor-stalled',
                    run : async () => ({
                        repository: {
                            id                   : 'R_neo',
                            hasDiscussionsEnabled: true,
                            discussions          : {totalCount: 2, pageInfo: {hasNextPage: true, endCursor: null}, nodes: [{id: 'D_99999', number: 99999}]}
                        }
                    })
                },
                {
                    name: 'discussions-disabled',
                    run : async () => ({
                        repository: {
                            id                   : 'R_neo',
                            hasDiscussionsEnabled: false,
                            discussions          : {totalCount: 0, pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}
                        }
                    })
                },
                {
                    name: 'inventory-network-failure',
                    run : async () => { throw new Error('GitHub API request failed: 503 Service Unavailable') }
                }
            ];

        for (const scenario of scenarios) {
            await fs.ensureDir(path.dirname(cachedPath));
            await fs.writeFile(cachedPath, `# preserved under ${scenario.name}\n`, 'utf8');
            await fs.writeJson(indexPath, [{
                repoSlug   : aiConfig.repo,
                type       : 'discussions',
                id         : cachedNumber,
                version    : null,
                chunkNumber: 1,
                path       : path.join(aiConfig.repo, 'discussions', 'chunk-1', `discussion-${cachedNumber}.md`)
            }], {spaces: 2});

            const metadata = {
                lastSync   : '2026-05-01T00:00:00Z',
                discussions: {
                    [cachedNumber]: {
                        number     : cachedNumber,
                        closed     : false,
                        closedAt   : null,
                        contentHash: 'PRESERVED',
                        path       : path.relative(aiConfig.issueSync.metadataBaseRoot, cachedPath),
                        updatedAt  : '2026-04-01T00:00:00Z',
                        nodeId     : 'D_24355'
                    }
                }
            };

            let verifyCalls = 0;

            GraphqlService.query = async query => {
                if (query.includes('FetchDiscussionsForSync')) {
                    return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
                }
                if (query.includes('FetchDiscussionInventoryForReconcile')) {
                    return scenario.run();
                }
                if (query.includes('VerifyDiscussionAbsence')) {
                    verifyCalls++;
                }
                throw new Error(`Unexpected query: ${query}`);
            };

            const stats = await DiscussionSyncer.syncDiscussions(metadata, {deletionReceipts: [receipt24355]});
            const index = await fs.readJson(indexPath);

            expect(stats.deleted, scenario.name).toEqual([]);
            expect(verifyCalls, scenario.name).toBe(0);
            await expect(fs.pathExists(cachedPath)).resolves.toBe(true);
            expect(metadata.discussions[cachedNumber], scenario.name).toBeDefined();
            expect(index.some(e => e.repoSlug === aiConfig.repo && e.type === 'discussions' && e.id === cachedNumber), scenario.name).toBe(true);
        }
    });

    test('deletion reconciliation preserves cached content on stale receipts, transferred node, missing nodeId, access loss, or incomplete NOT_FOUND proof', async () => {
        const
            cases     = [24361, 24362, 24363, 24364, 24365, 24366, 24367, 24368],
            indexPath = path.join(tmpRoot, '_index.json'),
            metadata  = {lastSync: '2026-05-01T00:00:00Z', discussions: {}},
            indexRows = [],
            receipts  = [];

        for (const number of cases) {
            const filePath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${number}.md`);

            await fs.ensureDir(path.dirname(filePath));
            await fs.writeFile(filePath, `# ambiguous ${number}\n`, 'utf8');
            metadata.discussions[number] = {
                number,
                closed     : false,
                closedAt   : null,
                contentHash: `HASH-${number}`,
                path       : path.relative(aiConfig.issueSync.metadataBaseRoot, filePath),
                updatedAt  : '2026-04-01T00:00:00Z',
                // 24368 deliberately omits nodeId (pre-nodeId legacy row: never guess or trust uncached IDs).
                ...(number === 24368 ? {} : {nodeId: `D_${number}`})
            };
            indexRows.push({
                repoSlug   : aiConfig.repo,
                type       : 'discussions',
                id         : number,
                version    : null,
                chunkNumber: 1,
                path       : path.join(aiConfig.repo, 'discussions', 'chunk-1', `discussion-${number}.md`)
            });
            receipts.push(buildDeletionReceipt(number, {
                nodeId  : `D_${number}`,
                repoId  : 'R_neo',
                fullName: `${aiConfig.owner}/${aiConfig.repo}`
            }));
        }

        await fs.writeJson(indexPath, indexRows, {spaces: 2});

        const probedNumbers = [];

        GraphqlService.query = async (query, variables) => {
            if (query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
            }

            if (query.includes('FetchDiscussionInventoryForReconcile')) {
                return {
                    repository: {
                        id                   : 'R_neo',
                        hasDiscussionsEnabled: true,
                        discussions          : {totalCount: 0, pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}
                    }
                };
            }

            if (query.includes('VerifyDiscussionAbsence')) {
                probedNumbers.push(variables.number);
                switch (variables.number) {
                    case 24361: // Access denied on discussion field
                        return {
                            data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null}, node: null},
                            errors: [{type: 'FORBIDDEN', path: ['repository', 'discussion'], message: 'Resource not accessible by integration'}]
                        };
                    case 24362: // Repository-level NOT_FOUND
                        return {
                            data  : {repository: null, node: null},
                            errors: [{type: 'NOT_FOUND', path: ['repository'], message: 'Could not resolve to a Repository'}]
                        };
                    case 24363: // Number occupied by Issue/PR
                        return {
                            data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: {__typename: 'Issue'}}, node: null},
                            errors: [
                                {type: 'NOT_FOUND', path: ['node'], message: 'Could not resolve to a node'},
                                {type: 'NOT_FOUND', path: ['repository', 'discussion'], message: 'Could not resolve to a Discussion'}
                            ]
                        };
                    case 24364: // Missing node NOT_FOUND proof (discussion NOT_FOUND only)
                        return {
                            data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null}, node: null},
                            errors: [{type: 'NOT_FOUND', path: ['repository', 'discussion'], message: 'Could not resolve to a Discussion'}]
                        };
                    case 24365: // Repository ID mismatch
                        return {
                            data  : {repository: {id: 'R_transferred', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null}, node: null},
                            errors: [
                                {type: 'NOT_FOUND', path: ['node'], message: 'Could not resolve to a node'},
                                {type: 'NOT_FOUND', path: ['repository', 'discussion'], message: 'Could not resolve to a Discussion'}
                            ]
                        };
                    case 24366: // Cross-repo transferred discussion: node(id) resolves in destination repo (stale receipt)
                        return {
                            data: {
                                repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null},
                                node      : {
                                    __typename: 'Discussion',
                                    id        : 'D_dest_24366',
                                    number    : 88,
                                    repository: {id: 'R_brain', nameWithOwner: 'neomjs/neo-agent-brain'}
                                }
                            },
                            errors: [
                                {type: 'NOT_FOUND', path: ['repository', 'discussion'], message: 'Could not resolve to a Discussion with the number of 24366.'},
                                {type: 'NOT_FOUND', path: ['repository', 'issueOrPullRequest'], message: 'Could not resolve to an issue or pull request with the number of 24366.'}
                            ]
                        };
                    case 24367: // Stale receipt: discussion still exists at Stage 2
                        return {
                            data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: {id: 'D_24367', number: 24367}, issueOrPullRequest: null}, node: null},
                            errors: []
                        };
                }
            }

            throw new Error(`Unexpected query: ${query}`);
        };

        const stats = await DiscussionSyncer.syncDiscussions(metadata, {deletionReceipts: receipts});
        const index = await fs.readJson(indexPath);

        expect(stats.deleted).toEqual([]);
        expect(probedNumbers).not.toContain(24368);

        for (const number of cases) {
            const filePath = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', `discussion-${number}.md`);

            await expect(fs.pathExists(filePath)).resolves.toBe(true);
            expect(metadata.discussions[number]).toBeDefined();
            expect(index.some(e => e.repoSlug === aiConfig.repo && e.type === 'discussions' && e.id === number)).toBe(true);
        }
    });

    test('deletion reconciliation persists observed and inventory-backfilled nodeId across real MetadataManager.save/load rounds', async () => {
        const
            metadataFile = path.join(tmpRoot, '.sync-metadata.json'),
            indexPath    = path.join(tmpRoot, '_index.json'),
            legacyPath   = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24382.md'),
            repoFullName = `${aiConfig.owner}/${aiConfig.repo}`;

        applyConfigSnapshot({metadataFileOverride: metadataFile});

        // Seed a legacy ID-less cached discussion (24382) on disk, in _index.json, and in saved metadata.
        await fs.ensureDir(path.dirname(legacyPath));
        await fs.writeFile(legacyPath, '# legacy 24382\n', 'utf8');
        await fs.writeJson(indexPath, [
            {repoSlug: aiConfig.repo, type: 'discussions', id: 24382, version: null, chunkNumber: 1, path: path.join(aiConfig.repo, 'discussions', 'chunk-1', 'discussion-24382.md')}
        ], {spaces: 2});

        await MetadataManager.save({
            lastSync           : '2026-05-01T00:00:00Z',
            releasesLastFetched: null,
            issues             : {},
            releases           : {},
            pulls              : {},
            discussions        : {
                24382: {
                    number     : 24382,
                    closed     : false,
                    closedAt   : null,
                    contentHash: 'LEGACY_H',
                    path       : path.relative(aiConfig.issueSync.metadataBaseRoot, legacyPath),
                    updatedAt  : '2026-04-01T00:00:00Z'
                }
            }
        });

        // First sync pass: live delta observes the new item while the legacy item stays ID-less.
        const run1Meta = await MetadataManager.load();
        expect(run1Meta.discussions['24382'].nodeId).toBeUndefined();

        GraphqlService.query = async query => {
            if (query.includes('FetchDiscussionsForSync')) {
                return {
                    repository: {
                        discussions: {
                            nodes   : [buildDiscussion(24381, {id: 'D_24381', closed: false})],
                            pageInfo: {hasNextPage: false, endCursor: null}
                        }
                    }
                };
            }
            if (query.includes('FetchDiscussionInventoryForReconcile')) {
                return {
                    repository: {
                        id                   : 'R_neo',
                        hasDiscussionsEnabled: true,
                        discussions          : {
                            totalCount: 1,
                            pageInfo  : {hasNextPage: false, endCursor: null},
                            nodes     : [{id: 'D_24381', number: 24381}]
                        }
                    }
                };
            }
            throw new Error(`Unexpected query in Round 1: ${query}`);
        };

        const run1Stats = await DiscussionSyncer.syncDiscussions(run1Meta);
        expect(run1Stats.synced).toEqual([24381]);
        expect(run1Stats.deleted).toEqual([]);

        await MetadataManager.save(run1Meta);
        const reloadedAfterLive = await MetadataManager.load();
        expect(reloadedAfterLive.discussions['24381'].nodeId).toBe('D_24381');
        expect(reloadedAfterLive.discussions['24382'].nodeId).toBeUndefined();

        // Second sync pass: empty delta + multi-page live inventory backfills nodeId for the legacy item across save/load.
        GraphqlService.query = async (query, variables) => {
            if (query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
            }
            if (query.includes('FetchDiscussionInventoryForReconcile')) {
                return {
                    repository: {
                        id                   : 'R_neo',
                        hasDiscussionsEnabled: true,
                        discussions          : variables.cursor === null
                            ? {totalCount: 2, pageInfo: {hasNextPage: true,  endCursor: 'p1'}, nodes: [{id: 'D_24381', number: 24381}]}
                            : {totalCount: 2, pageInfo: {hasNextPage: false, endCursor: null}, nodes: [{id: 'D_24382', number: 24382}]}
                    }
                };
            }
            throw new Error(`Unexpected query in Round 2: ${query}`);
        };

        const run2Stats = await DiscussionSyncer.syncDiscussions(reloadedAfterLive);
        expect(run2Stats.deleted).toEqual([]);
        await MetadataManager.save(reloadedAfterLive);

        const reloadedAfterBackfill = await MetadataManager.load();
        expect(reloadedAfterBackfill.discussions['24381'].nodeId).toBe('D_24381');
        expect(reloadedAfterBackfill.discussions['24382'].nodeId).toBe('D_24382');

        // Third sync pass: both items vanish from live inventory; only the backfilled item has a verified deletion receipt.
        const probedNumbers = [];
        GraphqlService.query = async (query, variables) => {
            if (query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}};
            }
            if (query.includes('FetchDiscussionInventoryForReconcile')) {
                return {
                    repository: {
                        id                   : 'R_neo',
                        hasDiscussionsEnabled: true,
                        discussions          : {totalCount: 0, pageInfo: {hasNextPage: false, endCursor: null}, nodes: []}
                    }
                };
            }
            if (query.includes('VerifyDiscussionAbsence')) {
                probedNumbers.push(variables.number);
                return {
                    data  : {repository: {id: 'R_neo', hasDiscussionsEnabled: true, discussion: null, issueOrPullRequest: null}, node: null},
                    errors: [
                        {type: 'NOT_FOUND', path: ['node'], message: `Could not resolve to a node with the global id of '${variables.nodeId}'.`},
                        {type: 'NOT_FOUND', path: ['repository', 'discussion'], message: 'Could not resolve to a Discussion'}
                    ]
                };
            }
            throw new Error(`Unexpected query in Round 3: ${query}`);
        };

        const receipt24382 = buildDeletionReceipt(24382, {nodeId: 'D_24382', repoId: 'R_neo', fullName: repoFullName});
        const run3Stats    = await DiscussionSyncer.syncDiscussions(reloadedAfterBackfill, {deletionReceipts: [receipt24382]});
        await MetadataManager.save(reloadedAfterBackfill);

        const
            finalMeta  = await MetadataManager.load(),
            finalIndex = await fs.readJson(indexPath),
            path24381  = path.join(aiConfig.issueSync.discussionsDir, 'chunk-1', 'discussion-24381.md');

        expect(run3Stats.deleted).toEqual([24382]);
        expect(probedNumbers).toEqual([24382]);

        // The receipt-backed item is removed from disk, persisted metadata, and _index.json.
        await expect(fs.pathExists(legacyPath)).resolves.toBe(false);
        expect(finalMeta.discussions['24382']).toBeUndefined();
        expect(finalIndex.some(e => e.repoSlug === aiConfig.repo && e.type === 'discussions' && e.id === 24382)).toBe(false);

        // The receipt-less item stays preserved across disk, persisted metadata (keeping nodeId), and _index.json.
        await expect(fs.pathExists(path24381)).resolves.toBe(true);
        expect(finalMeta.discussions['24381']).toMatchObject({number: 24381, nodeId: 'D_24381'});
        expect(finalIndex.some(e => e.repoSlug === aiConfig.repo && e.type === 'discussions' && e.id === 24381)).toBe(true);
    });

    test('DiscussionSyncer spec uses DiscussionSyncer.configSnapshot instead of shared-config writes', async () => {
        const source = await fs.readFile(fileURLToPath(import.meta.url), 'utf8');

        expect(findSharedConfigMutations(source)).toEqual([]);
    });
});

function buildDiscussion(number, config = {}) {
    const {
        id       = null,
        category = 'General',
        closed   = false,
        closedAt = null,
        comments = {nodes: []}
    } = config;

    const normalizedComments = {
        ...comments,
        nodes     : (comments.nodes || []).map(comment => ({
            ...comment,
            replies: {
                ...(comment.replies || {}),
                nodes     : comment.replies?.nodes || [],
                totalCount: comment.replies?.totalCount ?? comment.replies?.nodes?.length ?? 0,
                pageInfo  : comment.replies?.pageInfo || {hasNextPage: false, endCursor: null}
            }
        })),
        totalCount: comments.totalCount ?? comments.nodes?.length ?? 0,
        pageInfo  : comments.pageInfo || {hasNextPage: false, endCursor: null}
    };

    return {
        ...(id ? {id} : {}),
        number,
        title    : `Discussion ${number}`,
        body     : 'Discussion body',
        closed,
        closedAt,
        author   : {login: 'neo-test'},
        category : {name: category},
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-02T00:00:00Z',
        comments : normalizedComments
    };
}

/**
 * @summary Creates one Discussion comment fixture with explicit reply-connection exhaustion facts.
 * @param {Number} index Stable fixture ordinal.
 * @param {Object} config Optional reply connection overrides.
 * @returns {Object}
 */
function buildComment(index, config = {}) {
    const replies = config.replies || [];

    return {
        paginationId: `DC_${index}`,
        author      : {login: 'neo-test'},
        body        : config.body || `Comment ${index}`,
        createdAt   : `2026-05-02T01:${String(index).padStart(2, '0')}:00Z`,
        replies     : {
            nodes     : replies,
            totalCount: config.replyTotal ?? replies.length,
            pageInfo  : config.replyPageInfo || {hasNextPage: false, endCursor: null}
        }
    }
}

/**
 * @summary Creates one minimal metadata-only GitHub `discussion` event receipt fixture.
 * @param {Number} number Discussion number.
 * @param {Object} [config] Optional field overrides.
 * @returns {Object}
 */
function buildDeletionReceipt(number, config = {}) {
    const {
        action   = 'deleted',
        nodeId   = `D_${number}`,
        repoId   = 'R_neo',
        fullName = 'neomjs/neo'
    } = config;

    return {
        action,
        repository: {node_id: repoId, full_name: fullName},
        discussion: {number, node_id: nodeId}
    };
}

/**
 * @summary Creates one Discussion reply fixture for continuation-page witnesses.
 * @param {Number} index Stable fixture ordinal.
 * @returns {Object}
 */
function buildReply(index) {
    return {
        author   : {login: 'neo-test'},
        body     : `Reply ${index}`,
        createdAt: `2026-05-02T02:${String(index).padStart(2, '0')}:00Z`,
        isAnswer : false
    }
}
