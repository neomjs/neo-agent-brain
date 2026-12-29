import {setup} from '../../../../setup.mjs';

const appName = 'IssueSyncerTest';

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

import {test, expect}  from '@playwright/test';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';
import fs              from 'fs-extra';
import fsp             from 'node:fs/promises';
import matter          from 'gray-matter';
import path            from 'path';
import {fileURLToPath} from 'url';
import {
    readContentIndex,
    writeContentIndex
}                                  from '../../../../../../ai/services/github-workflow/shared/contentIndex.mjs';
import {ExtractorCatalogue}             from '../../../../../../ai/services/knowledge-base/source/ExtractorCatalogue.mjs';
import {createRepositoryRevisionReader} from '../../../../../../ai/services/knowledge-base/helpers/repositoryRevisionReader.mjs';
import {runExtractionProfile}           from '../../../../../../ai/services/knowledge-base/helpers/extractionProfileRunner.mjs';
import {findSharedConfigMutations}      from '../../../../../../ai/scripts/lint/check-aiconfig-test-mutation.mjs';
import {snapshotAiConfig}               from '../../services/memory-core/util.mjs';

/**
 * @summary Regression coverage for IssueSyncer's timeline-based comment accounting.
 *
 * Two axes of coverage:
 *
     * 1. **Timeline pagination.** Builds a mocked GitHub issue whose `timelineItems`
 *    connection has 75 events split across two pages — more than `maxTimelineItemsPerIssue` (50) —
 *    and drives the refetch path to confirm that every comment body and structural event makes
 *    it into the rendered markdown. Before the fix, the second-page tail was silently dropped.
 *
     * 2. **Timeline-derived `commentsTotal`.** Asserts that the `commentsTotal` metadata
 *    field and the frontmatter `commentsCount` are both derived from `timelineItems.nodes`
 *    filtered for `__typename === 'IssueComment'` — the authoritative post-exhaust count — not
 *    from the dropped `issue.comments.totalCount` scalar. Guards against regression back to the
 *    pre-timeline-era dual-source pattern that motivated the deleted sentinel sweep.
 */
test.describe('Neo.ai.services.github-workflow.sync.IssueSyncer', () => {
    let IssueSyncer;
    let ReleaseNotesSyncer;
    let GraphqlService;
    let issueSyncConfig;
    let aiConfig;
    let restoreAiConfig;
    let originalQuery;
    let tmpRoot;
    let logger;

    function applyConfigSnapshot(issueSyncOverrides = {}) {
        const {issueDenylist, ...restOverrides} = issueSyncOverrides,
              overrides                         = {
                  'issueSync.contentRootOverride'  : tmpRoot,
                  'issueSync.issueDenylist.numbers': issueDenylist?.numbers ?? [],
                  'issueSync.issueDenylist.authors': issueDenylist?.authors ?? []
              };

        for (const [key, val] of Object.entries(restOverrides)) {
            overrides[`issueSync.${key}`] = val;
        }

        snapshotAiConfig(aiConfig, overrides);
        issueSyncConfig = aiConfig.issueSync;
        return aiConfig;
    }

    test.beforeAll(async () => {
        tmpRoot = path.resolve(process.cwd(), 'tmp', `issue-syncer-test-${process.pid}-${Date.now()}`);
        await fs.ensureDir(tmpRoot);

        aiConfig           = (await import('../../../../../../ai/mcp/server/github-workflow/config.template.mjs')).default;
        GraphqlService     = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueSyncer        = (await import('../../../../../../ai/services/github-workflow/sync/IssueSyncer.mjs')).default;
        ReleaseNotesSyncer = (await import('../../../../../../ai/services/github-workflow/sync/ReleaseNotesSyncer.mjs')).default;
        logger             = (await import('../../../../../../ai/mcp/server/github-workflow/logger.mjs')).default;
        issueSyncConfig    = aiConfig.issueSync;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.beforeEach(() => {
        // Redirect local markdown writes to the tmp dir via snapshotAiConfig so each test
        // restores the shared AiConfig singleton cleanly in afterEach.
        restoreAiConfig = snapshotAiConfig(aiConfig);
        applyConfigSnapshot();
    });

    test.afterEach(() => {
        restoreAiConfig?.();
    });

    test.afterAll(async () => {
        GraphqlService.query = originalQuery;
        await fs.remove(tmpRoot).catch(() => {});
    });

    test('COMPLETE-membership red-proof: a new issue ranks past the marooned on-disk backlog into chunk-2 (#15452)', async () => {
        const originalReleases = ReleaseNotesSyncer.sortedReleases;

        applyConfigSnapshot({archiveChunkThreshold: 2});
        ReleaseNotesSyncer.sortedReleases = [];

        try {
            const chunk1 = path.join(issueSyncConfig.issuesDir, 'chunk-1');

            await fs.ensureDir(chunk1);
            await fs.writeFile(path.join(chunk1, 'issue-43010.md'), '# marooned 43010\n');
            await fs.writeFile(path.join(chunk1, 'issue-43011.md'), '# marooned 43011\n');

            const issue = buildMockIssue({
                number       : 43012,
                title        : 'Complete-membership issue witness',
                timelineFirst: [],
                hasNextPage  : false,
                endCursor    : null
            });

            issue.state     = 'OPEN';
            issue.closedAt  = null;
            issue.milestone = null;

            GraphqlService.query = async query => {
                if (query.includes('FetchIssuesForSync')) {
                    return {
                        rateLimit : {cost: 1, remaining: 4999, resetAt: '2026-07-18T11:00:00Z'},
                        repository: {
                            issues: {
                                nodes   : [structuredClone(issue)],
                                pageInfo: {hasNextPage: false, endCursor: null}
                            }
                        }
                    };
                }

                throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
            };

            await IssueSyncer.pullFromGitHub({issues: {}});

            const correct = path.join(issueSyncConfig.issuesDir, 'chunk-2', 'issue-43012.md'),
                  wrong   = path.join(chunk1, 'issue-43012.md');

            await expect(fs.pathExists(correct)).resolves.toBe(true);
            await expect(fs.pathExists(wrong)).resolves.toBe(false)
        } finally {
            applyConfigSnapshot();
            ReleaseNotesSyncer.sortedReleases = originalReleases
        }
    });

    test('refetchIssuesByNumber paginates timeline and renders all events past the page cap', async () => {
        const PAGE_SIZE    = issueSyncConfig.maxTimelineItemsPerIssue; // 50
        const TOTAL_EVENTS = 75;
        const FIRST_PAGE   = Array.from({length: PAGE_SIZE}, (_, i) => buildComment(i));
        const SECOND_PAGE  = Array.from({length: TOTAL_EVENTS - PAGE_SIZE}, (_, i) => buildCrossRef(PAGE_SIZE + i));

        const mockIssue = buildMockIssue({
            number       : 42042,
            title        : 'Mock issue — pagination regression #10090',
            timelineFirst: FIRST_PAGE,
            hasNextPage  : true,
            endCursor    : 'cursor-page-1'
        });

        // Counts how many continuation calls the pagination primitive made.
        let continuationCalls = 0;

        GraphqlService.query = async (query, variables) => {
            // FETCH_SINGLE_ISSUE: return the first-page view of the mock issue.
            if (query.includes('FetchSingleIssue')) {
                return {
                    repository: {
                        issue: structuredClone(mockIssue)
                    }
                };
            }

            // FETCH_ISSUE_TIMELINE_PAGE: serve the continuation page.
            if (query.includes('FetchIssueTimelinePage')) {
                continuationCalls++;
                return {
                    repository: {
                        issue: {
                            timelineItems: {
                                pageInfo: {hasNextPage: false, endCursor: null},
                                nodes   : SECOND_PAGE
                            }
                        }
                    },
                    rateLimit: {cost: 1, remaining: 5000, resetAt: '2026-04-19T13:00:00Z'}
                };
            }

            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const metadata = {issues: {}};
        const stats    = await IssueSyncer.refetchIssuesByNumber([mockIssue.number], metadata, null, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        expect(stats.refetched.count).toBe(1);
        expect(stats.refetched.issues).toContain(mockIssue.number);
        expect(stats.errors).toHaveLength(0);
        expect(continuationCalls).toBe(1);

        const chunkNumber = 1;
        const writtenPath = path.join(issueSyncConfig.issuesDir, `chunk-${chunkNumber}`, `issue-${mockIssue.number}.md`);
        const written     = await fs.readFile(writtenPath, 'utf-8');

        // Every comment body must appear — the bug being fixed is that second-page comments
        // were silently dropped.
        const commentHeaders = written.match(/^### @mockuser\d+ - /gm) || [];
        expect(commentHeaders).toHaveLength(PAGE_SIZE);

        // Every cross-reference event on the second page must appear too.
        const eventLines = written.match(/^- 2026-04-19T[^ ]+ @tobiu cross-referenced by #\d+$/gm) || [];
        expect(eventLines).toHaveLength(TOTAL_EVENTS - PAGE_SIZE);

        // Frontmatter commentsCount is now derived from timelineItems — authoritative
        // against what the markdown actually renders in its Timeline section.
        expect(written).toContain(`id: ${mockIssue.number}`);
        expect(written).toContain(`commentsCount: ${PAGE_SIZE}`);

        // Metadata sentinel is the same timeline-derived count — single source of truth.
        expect(metadata.issues[mockIssue.number].commentsTotal).toBe(PAGE_SIZE);
    });

    test('issue timelines qualify public cross-references and omit private or ambiguous events', async () => {
        const repository = {nameWithOwner: 'example/public-repo', isPrivate: false},
              foreign    = (source, isCrossRepository = true) => ({
                  ...buildCrossRef(1), actor: {login: 'other-actor'}, isCrossRepository, source
              }),
              issue      = {__typename: 'Issue', number: 10001, repository},
              pull       = {__typename: 'PullRequest', number: 10002, repository},
              hidden     = {login: 'omitted-actor'},
              pageInfo   = {hasNextPage: false, endCursor: null},
              queries    = [],
              first      = buildMockIssue({
                  number       : 42046,
                  title        : 'Timeline origins',
                  timelineFirst: [buildComment(0), buildCrossRef(1), foreign(issue)],
                  hasNextPage  : true,
                  endCursor    : 'cursor'
              }),
              second     = [
                  {...buildCrossRef(2), source: {__typename: 'PullRequest', number: 10002}},
                  foreign(pull),
                  ...[
                      foreign({...issue, repository: {nameWithOwner: 'example/hidden', isPrivate: true}}),
                      foreign({...pull, repository: {nameWithOwner: 'example/unknown'}}),
                      foreign({...issue, repository: null}),
                      foreign({...pull, repository: {nameWithOwner: 'missing-owner', isPrivate: false}}),
                      foreign({...issue, repository: {nameWithOwner: 'example/..', isPrivate: false}}),
                      foreign(issue, null),
                      foreign(null)
                  ].map(event => ({...event, actor: hidden})),
                  {__typename: 'ClosedEvent', createdAt: first.updatedAt, actor: first.author}
              ];

        GraphqlService.query = async query => {
            queries.push(query);
            if (query.includes('FetchIssueTimelinePage')) {
                return {repository: {issue: {timelineItems: {nodes: second, pageInfo}}}};
            }
            if (query.includes('FetchSingleIssue')) return {repository: {issue: structuredClone(first)}};
            if (query.includes('FetchIssuesForSync')) {
                return {repository: {issues: {nodes: [structuredClone(first)], pageInfo}}, rateLimit: {cost: 1, remaining: 5000}};
            }
            throw new Error('Unexpected timeline lookup');
        };

        const {newMetadata} = await IssueSyncer.pullFromGitHub({issues: {}}),
              file          = path.resolve(issueSyncConfig.metadataBaseRoot, newMetadata.issues[first.number].path),
              written       = await fs.readFile(file, 'utf8');

        expect(written.match(/cross-referenced by .+/g)).toEqual([
            'cross-referenced by #10001', 'cross-referenced by example/public-repo#10001',
            'cross-referenced by PR #10002', 'cross-referenced by PR example/public-repo#10002'
        ]);
        expect(written).not.toContain(hidden.login);
        expect(written).not.toMatch(/example\/(hidden|unknown)|missing-owner/);
        expect(written).toContain('closed this issue');
        expect(newMetadata.issues[first.number].commentsTotal).toBe(1);

        await fs.unlink(file);
        const stats = await IssueSyncer.refetchIssuesByNumber([first.number], newMetadata);
        expect(stats.errors).toEqual([]);
        expect(await fs.readFile(file, 'utf8')).toBe(written);
        expect(queries).toHaveLength(4);
        for (const query of queries) {
            const fragment = query.split('... on CrossReferencedEvent')[1].split('... on LabeledEvent')[0];
            expect(fragment).toContain('isCrossRepository');
            expect(fragment.match(/repository\s*\{\s*nameWithOwner\s+isPrivate\s*}/g)).toHaveLength(2);
        }
    });

    test('commentsTotal is derived from timelineItems.nodes filtered for IssueComment (#10110)', async () => {
        // Sanity-check the derivation primitive in isolation: a mixed timeline with 4 IssueComment
        // nodes and 3 non-comment nodes must yield commentsTotal: 4 in both metadata and frontmatter —
        // independent of any `issue.comments.totalCount` scalar (which is no longer fetched).
        const COMMENT_COUNT = 4;
        const EVENT_COUNT   = 3;
        const MIXED_PAGE    = [
            ...Array.from({length: COMMENT_COUNT}, (_, i) => buildComment(i)),
            ...Array.from({length: EVENT_COUNT},   (_, i) => buildCrossRef(100 + i))
        ];

        const mockIssue = buildMockIssue({
            number       : 42043,
            title        : 'Mock issue — timeline-derived commentsTotal #10110',
            timelineFirst: MIXED_PAGE,
            hasNextPage  : false,
            endCursor    : null
        });

        GraphqlService.query = async (query) => {
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(mockIssue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const metadata = {issues: {}};
        const stats    = await IssueSyncer.refetchIssuesByNumber([mockIssue.number], metadata, null, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        expect(stats.refetched.count).toBe(1);
        expect(stats.errors).toHaveLength(0);

        // Metadata sentinel uses the timeline-derived count.
        expect(metadata.issues[mockIssue.number].commentsTotal).toBe(COMMENT_COUNT);

        // Frontmatter commentsCount uses the same derivation — no dual-source divergence possible.
        const chunkNumber = 1;
        const writtenPath = path.join(issueSyncConfig.issuesDir, `chunk-${chunkNumber}`, `issue-${mockIssue.number}.md`);
        const written     = await fs.readFile(writtenPath, 'utf-8');
        expect(written).toContain(`commentsCount: ${COMMENT_COUNT}`);
    });

    test('sync write-boundary defangs untrusted issue bodies and comments before local markdown persistence (#13691)', async () => {
        const externalComment = buildComment(1);
        externalComment.id     = 'IC_external';
        externalComment.author = {login: 'external-reviewer'};
        externalComment.body   = 'Useful critique, then a watering-hole URL: https://comment.example/payload';

        const trustedComment = buildComment(2);
        trustedComment.id     = 'IC_trusted';
        trustedComment.author = {login: 'neo-gpt-euclid'};
        trustedComment.body   = 'Trusted maintainer source link stays raw: https://github.com/neomjs/neo';

        const mockIssue = buildMockIssue({
            number       : 42045,
            title        : 'Mock issue — contentTrust sync persistence #13691',
            timelineFirst: [externalComment, trustedComment],
            hasNextPage  : false,
            endCursor    : null
        });

        mockIssue.author = {login: 'external-author'};
        mockIssue.body   = 'External root payload with URL https://root.example/landing';

        GraphqlService.query = async (query) => {
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(mockIssue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const metadata = {issues: {}};
        const stats    = await IssueSyncer.refetchIssuesByNumber([mockIssue.number], metadata, null, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        expect(stats.refetched.count).toBe(1);
        expect(stats.errors).toHaveLength(0);

        const writtenPath = path.resolve(aiConfig.issueSync.metadataBaseRoot, metadata.issues[mockIssue.number].path);
        const written     = await fs.readFile(writtenPath, 'utf-8');
        const parsed      = matter(written);

        expect(parsed.data.contentTrust.projected).toBe(true);
        expect(parsed.data.contentTrust.quarantined).toBe(2);

        expect(parsed.content).toContain('[QUARANTINED_URL: root.example]');
        expect(parsed.content).toContain('[QUARANTINED_URL: comment.example]');
        expect(parsed.content).not.toContain('https://root.example');
        expect(parsed.content).not.toContain('https://comment.example');

        expect(parsed.content).toContain('https://github.com/neomjs/neo');
    });

    test('closed-post-latest-release issue lands in active when no archive-version applies (#11360 supersedes #11288 unversioned-target scenario)', async () => {
        // Before the archive fallback cleanup: closed-post-latest-release issues with no matching release
        // would fall through to `'unversioned'` archive bucket. That fallback was the
        // architectural bug fixed by the cleanup — pre-staging items into a not-yet-existing
        // version archive violates sealed-chunk semantics.
        //
        // After the cleanup: such items land in ACTIVE path; archive folders for vN.M.K are
        // created at release-cut by publish.mjs, never pre-staged.
        //
        // The anomaly-hook contract (warn on closedAt-shift across buckets) is
        // preserved for shifts between REAL release buckets (e.g., v11.0.0 → v12.0.0).
        // The "shift to 'unversioned'" / "archive → active" anomaly variant needs to be
        // re-established in a follow-up sub-ticket; deliberately not in scope here.
        const mockIssue = buildMockIssue({
            number       : 50001,
            title        : 'Mock issue — closed-post-latest-release lands in active #11360',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        mockIssue.state    = 'CLOSED';
        mockIssue.closedAt = '2026-05-01T00:00:00Z';

        GraphqlService.query = async (query) => {
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(mockIssue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const metadata = {
            issues: {
                '50001': {
                    state: 'CLOSED',
                    // Pretend it was previously archived under 'v12'
                    path: path.relative(
                        aiConfig.issueSync.metadataBaseRoot,
                        path.join(issueSyncConfig.archiveRoot, 'issues', 'v12', 'chunk-1', 'issue-50001.md')
                    )
                }
            }
        };

        const stats = await IssueSyncer.refetchIssuesByNumber([mockIssue.number], metadata);

        expect(stats.refetched.count).toBe(1);
        expect(stats.errors).toHaveLength(0);

        // Item lands in active: closed-for-next-release stays in active.
        // Assert via configured active root (issuesDir) rather than literal '/issues/' substring —
        // the test rewrites issuesDir to a tmp dir, so the literal substring no longer matches even
        // when behavior is correct.
        const targetPath          = metadata.issues['50001'].path;
        const absoluteTargetPath  = path.resolve(aiConfig.issueSync.metadataBaseRoot, targetPath);
        const relativeToIssuesDir = path.relative(issueSyncConfig.issuesDir, absoluteTargetPath);
        expect(relativeToIssuesDir.startsWith('..')).toBe(false); // path is under issuesDir
        expect(targetPath).not.toContain('/archive/');
        expect(targetPath).not.toContain('unversioned');
    });

    test('non-semver milestone is not a version bucket — falls through to closedAt→release (#12184)', async () => {
        // A descriptive (non-semver) milestone must NOT become a `v<title>` archive folder. Empirical:
        // Real issues carried milestones like "neo.d.ts - Typescript definitions ..." and were archived
        // as garbage version folders. With the semver guard, such a closed issue falls through to the
        // closedAt→release resolution and buckets into the real release that shipped after it closed.
        const mockIssue = buildMockIssue({
            number       : 3286,
            title        : 'Mock non-semver-milestone issue',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        mockIssue.state     = 'CLOSED';
        mockIssue.closedAt  = '2024-09-15T00:00:00Z';
        mockIssue.milestone = {title: 'neo.d.ts - Typescript definitions for all neo framework classes'};

        // A real release published AFTER the issue closed → the closedAt→release fallback resolves here.
        const originalSorted = ReleaseNotesSyncer.sortedReleases;
        ReleaseNotesSyncer.sortedReleases = [{tagName: 'v9.0.0', publishedAt: '2024-10-01T00:00:00Z'}];

        GraphqlService.query = async (query) => {
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(mockIssue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const metadata = {issues: {}};

        try {
            const stats = await IssueSyncer.refetchIssuesByNumber([mockIssue.number], metadata);
            expect(stats.refetched.count).toBe(1);
            expect(stats.errors).toHaveLength(0);

            const bucketPath = metadata.issues[mockIssue.number].path;
            // Bucketed into the real release, NOT a title-derived garbage folder.
            expect(bucketPath).toContain(path.join('archive', 'issues', 'v9.0.0'));
            expect(bucketPath).not.toContain('neo.d.ts');
        } finally {
            ReleaseNotesSyncer.sortedReleases = originalSorted;
        }
    });

    test('routeByMilestone=false ignores semver milestones and keeps post-latest closed issues active', async () => {
        const mockIssue = buildMockIssue({
            number       : 50004,
            title        : 'Mock post-latest issue with future semver milestone',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        mockIssue.state     = 'CLOSED';
        mockIssue.closedAt  = '2026-01-15T00:00:00Z';
        mockIssue.milestone = {title: 'v99.0.0'};

        const originalSorted = ReleaseNotesSyncer.sortedReleases;
        ReleaseNotesSyncer.sortedReleases = [];
        applyConfigSnapshot({routeByMilestone: false});
        await fs.ensureDir(path.join(issueSyncConfig.archiveRoot, 'issues', 'v99.0.0'));

        GraphqlService.query = async (query) => {
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(mockIssue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        try {
            const metadata   = {issues: {}};
            const stats      = await IssueSyncer.refetchIssuesByNumber([mockIssue.number], metadata);
            const targetPath = metadata.issues[mockIssue.number].path;

            expect(stats.refetched.count).toBe(1);
            expect(stats.errors).toHaveLength(0);
            expect(targetPath).not.toContain('/archive/');
            expect(path.relative(issueSyncConfig.issuesDir, path.resolve(aiConfig.issueSync.metadataBaseRoot, targetPath)).startsWith('..')).toBe(false);
        } finally {
            ReleaseNotesSyncer.sortedReleases = originalSorted;
            applyConfigSnapshot();
        }
    });

    test('routeByMilestone=true only routes semver milestones into already-cut archive buckets', async () => {
        const missingBucketIssue = buildMockIssue({
            number       : 50005,
            title        : 'Mock issue with uncut milestone',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        missingBucketIssue.state     = 'CLOSED';
        missingBucketIssue.closedAt  = '2026-01-15T00:00:00Z';
        missingBucketIssue.milestone = {title: 'v97.0.0'};

        const cutBucketIssue = buildMockIssue({
            number       : 50006,
            title        : 'Mock issue with cut milestone bucket',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        cutBucketIssue.state     = 'CLOSED';
        cutBucketIssue.closedAt  = '2026-01-15T00:00:00Z';
        cutBucketIssue.milestone = {title: 'v98.0.0'};

        const originalSorted = ReleaseNotesSyncer.sortedReleases;
        ReleaseNotesSyncer.sortedReleases = [];
        applyConfigSnapshot({routeByMilestone: true});
        await fs.ensureDir(path.join(issueSyncConfig.archiveRoot, 'issues', 'v98.0.0'));

        GraphqlService.query = async (query, variables) => {
            if (query.includes('FetchSingleIssue')) {
                return {
                    repository: {
                        issue: variables.number === cutBucketIssue.number
                            ? structuredClone(cutBucketIssue)
                            : structuredClone(missingBucketIssue)
                    }
                };
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        try {
            const metadata = {issues: {}};
            const stats    = await IssueSyncer.refetchIssuesByNumber([missingBucketIssue.number, cutBucketIssue.number], metadata);

            expect(stats.refetched.count).toBe(2);
            expect(stats.errors).toHaveLength(0);
            expect(metadata.issues[missingBucketIssue.number].path).not.toContain('/archive/');
            expect(metadata.issues[cutBucketIssue.number].path).toContain(path.join('archive', 'issues', 'v98.0.0'));
        } finally {
            ReleaseNotesSyncer.sortedReleases = originalSorted;
            applyConfigSnapshot();
        }
    });

    test('reconcileClosedIssueLocations prunes emptied active chunk directories after archiving (#13002)', async () => {
        const originalSorted = ReleaseNotesSyncer.sortedReleases;
        const issueNumber    = 6003;
        const oldAbs         = path.join(issueSyncConfig.issuesDir, 'chunk-77', `issue-${issueNumber}.md`);
        const oldRel         = path.relative(aiConfig.issueSync.metadataBaseRoot, oldAbs);

        await fs.ensureDir(path.dirname(oldAbs));
        await fs.writeFile(oldAbs, 'CLOSED ISSUE CONTENT', 'utf8');

        ReleaseNotesSyncer.sortedReleases = [{tagName: 'v13.0.0', publishedAt: '2026-05-10T00:00:00Z'}];

        const metadata = {
            issues: {
                [issueNumber]: {
                    state        : 'CLOSED',
                    path         : oldRel,
                    updatedAt    : '2026-05-02T00:00:00Z',
                    closedAt     : '2026-05-01T00:00:00Z',
                    milestone    : null,
                    title        : 'Closed issue ready for archival',
                    contentHash  : 'hash',
                    commentsTotal: 0
                }
            }
        };

        try {
            const stats     = await IssueSyncer.reconcileClosedIssueLocations(metadata);
            const targetAbs = path.join(issueSyncConfig.archiveRoot, 'issues', 'v13.0.0', 'chunk-1', `issue-${issueNumber}.md`);

            expect(stats.count).toBe(1);
            expect(metadata.issues[issueNumber].path).toBe(path.relative(aiConfig.issueSync.metadataBaseRoot, targetAbs));
            await expect(fs.pathExists(targetAbs)).resolves.toBe(true);
            await expect(fs.pathExists(oldAbs)).resolves.toBe(false);
            await expect(fs.pathExists(path.dirname(oldAbs))).resolves.toBe(false);
            await expect(fs.pathExists(issueSyncConfig.issuesDir)).resolves.toBe(true);
        } finally {
            ReleaseNotesSyncer.sortedReleases = originalSorted;
        }
    });

    test('reconcileClosedIssueLocations plans the buckets once per pass, not once per closed active issue (#403)', async () => {
        const originalSorted = ReleaseNotesSyncer.sortedReleases;

        // Every plan enumerates `metadata.issues` (`Object.entries`) and the reconcile loop enumerates it once
        // (`for…in`), so counting enumerations counts plans without reaching into a private method. A pass
        // over two closed active issues and a pass over five must enumerate the same number of times: the
        // plan is per pass, refreshed only when a move cuts a new archive bucket — each pass here cuts
        // exactly one, its own, so each plans twice regardless of population. The per-issue shape this
        // ticket removes scales the count with the population (2 + 1 = 3 vs 5 + 1 = 6); a hoist WITHOUT the
        // bucket-cut refresh passes this test with 2 vs 2 and is caught by the milestone test below.
        const runPass = async (chunk, numbers, version, closedAt) => {
            const issues = {};

            for (const n of numbers) {
                const abs = path.join(issueSyncConfig.issuesDir, chunk, `issue-${n}.md`);

                await fs.ensureDir(path.dirname(abs));
                await fs.writeFile(abs, `CLOSED ISSUE ${n}`, 'utf8');

                issues[n] = {
                    state        : 'CLOSED',
                    path         : path.relative(aiConfig.issueSync.metadataBaseRoot, abs),
                    updatedAt    : closedAt,
                    closedAt,
                    milestone    : null,
                    title        : `Closed issue ${n}`,
                    contentHash  : 'hash',
                    commentsTotal: 0
                };
            }

            await expect(fs.pathExists(path.join(issueSyncConfig.archiveRoot, 'issues', version))).resolves.toBe(false);

            let enumerations = 0;

            const metadata = {issues: new Proxy(issues, {
                ownKeys(target) {
                    enumerations++;
                    return Reflect.ownKeys(target)
                }
            })};

            const stats = await IssueSyncer.reconcileClosedIssueLocations(metadata);

            expect(stats.count).toBe(numbers.length);

            for (const n of numbers) {
                const targetAbs = path.join(issueSyncConfig.archiveRoot, 'issues', version, 'chunk-1', `issue-${n}.md`);

                expect(issues[n].path).toBe(path.relative(aiConfig.issueSync.metadataBaseRoot, targetAbs));
                await expect(fs.pathExists(targetAbs)).resolves.toBe(true);
            }

            return enumerations
        };

        try {
            ReleaseNotesSyncer.sortedReleases = [{tagName: 'v61.0.0', publishedAt: '2026-05-10T00:00:00Z'}];
            const two = await runPass('chunk-78', [6101, 6102], 'v61.0.0', '2026-05-01T00:00:00Z');

            ReleaseNotesSyncer.sortedReleases = [
                {tagName: 'v61.0.0', publishedAt: '2026-05-10T00:00:00Z'},
                {tagName: 'v61.1.0', publishedAt: '2026-06-10T00:00:00Z'}
            ];
            const five = await runPass('chunk-79', [6111, 6112, 6113, 6114, 6115], 'v61.1.0', '2026-06-01T00:00:00Z');

            expect(two).toBeGreaterThan(1);   // positive control: the loop and at least one plan both enumerate
            expect(five).toBe(two);           // the plan count does not scale with the closed active population
        } finally {
            ReleaseNotesSyncer.sortedReleases = originalSorted;
        }
    });

    test('reconcileClosedIssueLocations re-plans after a move cuts a new bucket, so milestone routing into that bucket still happens in the same pass (#403)', async () => {
        // A differential: with routeByMilestone=true, `#deriveMilestoneVersion` routes a
        // milestone issue only into an ALREADY-CUT bucket (existsSync). Before the hoist, the first move cut
        // the bucket and the next per-issue plan saw it; a plan computed once before any move would not.
        // Both issues must land: the pre-release close by date, the milestone issue by the bucket the pass cut.
        const originalSorted = ReleaseNotesSyncer.sortedReleases,
              version        = 'v62.0.0',
              bucketDir      = path.join(issueSyncConfig.archiveRoot, 'issues', version);

        ReleaseNotesSyncer.sortedReleases = [{tagName: version, publishedAt: '2026-05-10T00:00:00Z'}];
        applyConfigSnapshot({routeByMilestone: true});

        const seed = async (chunk, n, closedAt, milestone) => {
            const abs = path.join(issueSyncConfig.issuesDir, chunk, `issue-${n}.md`);

            await fs.ensureDir(path.dirname(abs));
            await fs.writeFile(abs, `CLOSED ISSUE ${n}`, 'utf8');

            return {
                state        : 'CLOSED',
                path         : path.relative(aiConfig.issueSync.metadataBaseRoot, abs),
                updatedAt    : closedAt,
                closedAt,
                milestone,
                title        : `Closed issue ${n}`,
                contentHash  : 'hash',
                commentsTotal: 0
            }
        };

        try {
            await expect(fs.pathExists(bucketDir)).resolves.toBe(false);

            // Object key order is insertion order for these keys, so the date-routed issue is planned first.
            const metadata = {issues: {
                6201: await seed('chunk-80', 6201, '2026-05-01T00:00:00Z', null),     // before the release: routed by date
                6202: await seed('chunk-80', 6202, '2026-05-20T00:00:00Z', version)   // after it: routed only by milestone, into a cut bucket
            }};

            const stats = await IssueSyncer.reconcileClosedIssueLocations(metadata);

            expect(stats.count).toBe(2);
            expect(metadata.issues[6201].path).toContain(path.join('archive', 'issues', version));
            expect(metadata.issues[6202].path).toContain(path.join('archive', 'issues', version));
        } finally {
            ReleaseNotesSyncer.sortedReleases = originalSorted;
            applyConfigSnapshot();
        }
    });

    test('reconcileClosedIssueLocations refreshes the plan on the bucket the mkdir cut even when that move\'s rename fails (#403)', async () => {
        // The second differential: the refresh must key on the directory-state change, not
        // on the rename succeeding. `mkdir` cuts the bucket, the rename of the first issue fails and is caught,
        // and the milestone issue planned after it must still see the cut bucket and land there.
        const originalSorted = ReleaseNotesSyncer.sortedReleases,
              originalRename = fsp.rename,
              version        = 'v63.0.0',
              bucketDir      = path.join(issueSyncConfig.archiveRoot, 'issues', version);

        ReleaseNotesSyncer.sortedReleases = [{tagName: version, publishedAt: '2026-05-10T00:00:00Z'}];
        applyConfigSnapshot({routeByMilestone: true});

        const seed = async (chunk, n, closedAt, milestone) => {
            const abs = path.join(issueSyncConfig.issuesDir, chunk, `issue-${n}.md`);

            await fs.ensureDir(path.dirname(abs));
            await fs.writeFile(abs, `CLOSED ISSUE ${n}`, 'utf8');

            return {
                state        : 'CLOSED',
                path         : path.relative(aiConfig.issueSync.metadataBaseRoot, abs),
                updatedAt    : closedAt,
                closedAt,
                milestone,
                title        : `Closed issue ${n}`,
                contentHash  : 'hash',
                commentsTotal: 0
            }
        };

        // The syncer moves through `fs/promises`; fail only the first issue's rename, after its mkdir ran.
        fsp.rename = async (from, to) => {
            if (String(from).endsWith('issue-6301.md')) throw new Error('injected rename failure');
            return originalRename(from, to)
        };

        try {
            await expect(fs.pathExists(bucketDir)).resolves.toBe(false);

            const metadata = {issues: {
                6301: await seed('chunk-81', 6301, '2026-05-01T00:00:00Z', null),     // routed by date; its rename fails after mkdir cut the bucket
                6302: await seed('chunk-81', 6302, '2026-05-20T00:00:00Z', version)   // routed only by milestone, into the bucket that now exists
            }};

            const stats = await IssueSyncer.reconcileClosedIssueLocations(metadata);

            expect(stats.count).toBe(1);
            expect(stats.issues).toEqual([6302]);
            expect(metadata.issues[6301].path).not.toContain('/archive/');
            expect(metadata.issues[6302].path).toContain(path.join('archive', 'issues', version));
        } finally {
            fsp.rename                        = originalRename;
            ReleaseNotesSyncer.sortedReleases = originalSorted;
            applyConfigSnapshot();
        }
    });

    test('pullFromGitHub enforces sealed-chunk archive semantics', async () => {
        const mockIssue = buildMockIssue({
            number       : 42044,
            title        : 'Mock issue — sealed chunk enforcement #11288',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });

        mockIssue.state = 'CLOSED';
        mockIssue.closedAt = '2026-05-13T10:00:00Z'; // new shifted date
        mockIssue.milestone = { title: 'v1.0.0' }; // new shifted milestone

        GraphqlService.query = async (query) => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : { cost: 1, remaining: 4999, resetAt: '2026-05-13T11:00:00Z' },
                    repository: {
                        issues: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes   : [structuredClone(mockIssue)]
                        }
                    }
                };
            }
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(mockIssue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const originalOldAbsolutePath = path.join(
            issueSyncConfig.archiveRoot,
            'issues',
            'v0.0.0',
            'chunk-42000',
            `issue-${mockIssue.number}.md`
        );
        const originalOldPath = path.relative(aiConfig.issueSync.metadataBaseRoot, originalOldAbsolutePath);

        const metadata = {
            issues: {
                [mockIssue.number]: {
                    state        : 'CLOSED',
                    path         : originalOldPath,
                    updatedAt    : '2026-05-12T10:00:00Z',
                    closedAt     : '2026-05-12T10:00:00Z', // original date
                    milestone    : null, // original milestone
                    title        : mockIssue.title,
                    contentHash  : 'somehash',
                    commentsTotal: 0
                }
            }
        };

        // create the mock file to simulate it already exists in the archive
        const absOldPath = path.resolve(aiConfig.issueSync.metadataBaseRoot, originalOldPath);
        await fs.ensureDir(path.dirname(absOldPath));
        await fs.writeFile(absOldPath, 'mock content', 'utf8');

        // Execute pullFromGitHub
        const { stats } = await IssueSyncer.pullFromGitHub(metadata);

        // Assert it was pulled
        expect(stats.pulled.issues).toContain(mockIssue.number);

        // Assert target path in metadata remained the old path despite closedAt/milestone shifting
        expect(metadata.issues[mockIssue.number].path).toBe(originalOldPath);

        // Cleanup
        await fs.unlink(absOldPath).catch(() => {});
    });

    test('dropped-label issues do not consume active ordinals', async () => {
        const mockIssueDropped = buildMockIssue({
            number       : 50002,
            title        : 'Mock dropped issue',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        // Add a dropped label as configured in aiConfig.issueSync.droppedLabels
        mockIssueDropped.labels = {nodes: [{name: 'duplicate'}]};

        const mockIssueStored = buildMockIssue({
            number       : 50003,
            title        : 'Mock stored issue',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        mockIssueStored.labels = {nodes: [{name: 'bug'}]};

        GraphqlService.query = async (query) => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : { cost: 1, remaining: 4999, resetAt: '2026-05-13T11:00:00Z' },
                    repository: {
                        issues: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes   : [structuredClone(mockIssueDropped), structuredClone(mockIssueStored)]
                        }
                    }
                };
            }
            if (query.includes('FetchSingleIssue')) {
                if (query.includes('50002')) return {repository: {issue: structuredClone(mockIssueDropped)}};
                if (query.includes('50003')) return {repository: {issue: structuredClone(mockIssueStored)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const metadata = { issues: {} };

        const { stats, newMetadata } = await IssueSyncer.pullFromGitHub(metadata);

        expect(stats.dropped.issues).toContain(mockIssueDropped.number);
        expect(stats.pulled.issues).toContain(mockIssueStored.number);

        const targetPath = newMetadata.issues[mockIssueStored.number].path;

        // Since the stored issue is the only active one planned, its index is 0,
        // which maps to chunk-1.
        expect(targetPath).toContain('chunk-1');

        // Assert that dropped issue is nowhere in metadata
        expect(newMetadata.issues[mockIssueDropped.number]).toBeUndefined();
    });

    test('formatTimelineEvent null-safety: null assignee / label / subIssue / source produce fallback markers, no crash (#11474)', async () => {
        // Empirical anchor: sync_all crashed at IssueSyncer.mjs:202 on
        // `event.assignee.login` when a GitHub user had been deleted. Same null-deref risk
        // exists across the entire #formatTimelineEvent switch (label, subIssue, parent,
        // blockingIssue, blockedIssue, commit, source). This test exercises four representative
        // null entities and asserts (a) no crash, (b) fallback markers appear in rendered markdown.
        const mockIssue = buildMockIssue({
            number       : 42043,
            title        : 'Mock issue — null-entity timeline regression #11474',
            timelineFirst: [
                {
                    __typename: 'AssignedEvent',
                    createdAt : '2026-05-16T10:00:00Z',
                    actor     : {login: 'tobiu'},
                    assignee  : null // deleted GitHub user
                },
                {
                    __typename: 'LabeledEvent',
                    createdAt : '2026-05-16T10:01:00Z',
                    actor     : {login: 'tobiu'},
                    label     : null // deleted label
                },
                {
                    __typename: 'SubIssueAddedEvent',
                    createdAt : '2026-05-16T10:02:00Z',
                    actor     : {login: 'tobiu'},
                    subIssue  : null // deleted sub-issue
                },
                {
                    __typename       : 'CrossReferencedEvent',
                    isCrossRepository: false,
                    createdAt        : '2026-05-16T10:03:00Z',
                    actor            : {login: 'tobiu'},
                    source           : null // deleted source
                }
            ],
            hasNextPage: false,
            endCursor  : null
        });

        GraphqlService.query = async (query) => {
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(mockIssue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const metadata = {issues: {}};
        const stats    = await IssueSyncer.refetchIssuesByNumber([mockIssue.number], metadata, null, {trustByLogin: new Map([['neo-gpt-euclid', 'peer-trusted']])});

        // No crash → refetch succeeds for all four null-entity events.
        expect(stats.refetched.count).toBe(1);
        expect(stats.errors).toHaveLength(0);

        const chunkNumber = 1;
        const writtenPath = path.join(issueSyncConfig.issuesDir, `chunk-${chunkNumber}`, `issue-${mockIssue.number}.md`);
        const written     = await fs.readFile(writtenPath, 'utf-8');

        // Fallback markers appear in rendered markdown.
        expect(written).toContain('assigned to @Ghost');
        expect(written).toContain('added the `(deleted label)` label');
        expect(written).toContain('added sub-issue #?');
        expect(written).toContain('cross-referenced by (deleted)');

        // Verify no literal `undefined` / `null` artifacts leaked into the output —
        // i.e., the optional-chaining + fallback approach landed everywhere instead
        // of partial coverage that would yield raw `undefined` strings.
        expect(written).not.toMatch(/assigned to @(undefined|null)/);
        expect(written).not.toMatch(/added the `(undefined|null)` label/);
    });

    test('formatIssueMarkdown null-safety: ghost issue (null author + null label/assignee/subIssue nodes) renders without crash (#11481)', async () => {
        // Empirical anchor: sync_all crashed at IssueSyncer.mjs:145 on
        // `issue.author.login` when the GitHub author had been deleted (Ghost user). This is
        // the whack-a-mole companion to the timeline-event fix — same null-deref class
        // in the FRONTMATTER ASSEMBLY method (#formatIssueMarkdown) that the prior sweep missed.
        // This test exercises EVERY nullable frontmatter site simultaneously ("ghost issue")
        // to prevent future whack-a-mole regressions.
        const ghostIssue = {
            number          : 42044,
            title           : null, // null title
            body            : 'Mock body for ghost issue regression #11481.',
            state           : 'CLOSED',
            createdAt       : '2026-05-16T17:00:00Z',
            updatedAt       : '2026-05-16T18:00:00Z',
            closedAt        : '2026-05-16T17:30:00Z',
            url             : 'https://github.com/neomjs/neo/issues/42044',
            author          : null, // deleted GitHub user (Ghost) — the empirical crash
            labels          : {nodes: [null, {name: null}, {name: 'bug'}]}, // null entries + null-name + valid
            assignees       : {nodes: [null, {login: null}, {login: 'tobiu'}]}, // same shape: null entries + null-login + valid
            milestone       : null,
            parent          : null,
            subIssues       : {nodes: [null, {state: 'OPEN', number: 100, title: null}, {state: 'CLOSED', number: 101, title: 'valid sub'}]},
            subIssuesSummary: {total: 2, completed: 1, percentCompleted: 50},
            blockedBy       : {nodes: [null, {state: 'OPEN', number: 200, title: null}]},
            blocking        : {nodes: [{state: 'CLOSED', number: 300, title: 'valid blocker'}]},
            timelineItems   : {
                pageInfo: {hasNextPage: false, endCursor: null},
                nodes   : [] // empty timeline; the format-event path is covered by the prior test
            }
        };

        GraphqlService.query = async (query) => {
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(ghostIssue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const metadata = {issues: {}};
        const stats    = await IssueSyncer.refetchIssuesByNumber([ghostIssue.number], metadata);

        // No crash → refetch succeeds despite every nullable frontmatter field being null.
        expect(stats.refetched.count).toBe(1);
        expect(stats.errors).toHaveLength(0);

        // ghost issue is CLOSED post-latest-release (no release applies; sortedReleases empty by default),
        // so it lands in the active issues directory rather than archive — assert the file exists wherever it landed.
        const writtenRelativePath = metadata.issues[ghostIssue.number].path;
        const writtenAbsolutePath = path.resolve(aiConfig.issueSync.metadataBaseRoot, writtenRelativePath);
        const written             = await fs.readFile(writtenAbsolutePath, 'utf-8');

        // Frontmatter fallback markers landed correctly. Use quote-agnostic regex because
        // gray-matter's YAML serializer chooses single/double quoting based on content.
        expect(written).toMatch(/author:\s*['"]?Ghost['"]?/); // null issue.author → 'Ghost' fallback
        expect(written).toMatch(/title:\s*['"]?\(no title\)['"]?/); // null title → '(no title)' fallback
        expect(written).toContain('# (no title)'); // body header uses same fallback

        // List-mapped fields: nulls filtered out; valid entries preserved.
        // labels: [null, {name: null}, {name: 'bug'}] → ['bug']
        expect(written).toMatch(/labels:\s*\n\s*- bug\s*\n/);
        // assignees: [null, {login: null}, {login: 'tobiu'}] → ['tobiu']
        expect(written).toMatch(/assignees:\s*\n\s*- tobiu\s*\n/);

        // subIssues: [null, {title: null}, {title: 'valid sub'}] → 2 entries (the null-title becomes '(no title)' marker; the null node is filtered out)
        expect(written).toMatch(/100[^\n]*\(no title\)/);
        expect(written).toContain('101 valid sub');

        // blockedBy: [null, {title: null}] → 1 entry with '(no title)' marker
        expect(written).toMatch(/200[^\n]*\(no title\)/);

        // No literal undefined/null leaks anywhere in the frontmatter.
        expect(written).not.toMatch(/author:\s*(undefined|null)\s*$/m);
        expect(written).not.toMatch(/^\s*-\s+(undefined|null)\s*$/m);
        expect(written).not.toContain('undefined');
    });

    test('ARCHIVE ANOMALY WARN: only fires when both buckets parse as valid semver tags (#11486)', async () => {
        // Empirical anchor: operator 2026-05-16T19:33Z paste — `npm run ai:sync-github-workflow`
        // sync produced thousands of `[WARN] 🚨 [ARCHIVE ANOMALY]` lines, dominated by
        // migration-shape false positives (oldVersion = title-derived garbage like
        // 'vneo.d.ts - Typescript definitions for all neo framework classes') where sealed-chunk
        // semantics already prevent any actual move. Only genuine vX.Y.Z → vX.Y.Z shifts (e.g.
        // a v11.12.0 → v11.13.0 shift) are actionable anomalies and should retain WARN level.
        //
        // This test exercises two issues simultaneously:
        // - Issue A: cached path bucket is title-derived garbage → semver.valid returns null →
        //   DEBUG emitted, NO WARN
        // - Issue B: cached path bucket is valid semver tag (v11.12.0) shifting to another valid
        //   semver tag (v11.13.0) → WARN emitted exactly once
        const issueAMigrationShape = buildMockIssue({
            number       : 3285,
            title        : 'Mock migration-shape issue (#11486 filter test)',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        issueAMigrationShape.state    = 'CLOSED';
        issueAMigrationShape.closedAt = '2026-05-15T10:00:00Z';
        issueAMigrationShape.milestone = {title: 'v8.1.0'}; // new resolution: valid semver

        const issueBSemverShift = buildMockIssue({
            number       : 7910,
            title        : 'Mock valid-semver-shift issue (#11486 filter test)',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        issueBSemverShift.state    = 'CLOSED';
        issueBSemverShift.closedAt = '2026-05-15T10:00:00Z';
        issueBSemverShift.milestone = {title: 'v11.13.0'}; // new resolution: valid semver

        GraphqlService.query = async (query) => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : {cost: 1, remaining: 4999, resetAt: '2026-05-15T11:00:00Z'},
                    repository: {
                        issues: {
                            pageInfo: {hasNextPage: false, endCursor: null},
                            nodes   : [structuredClone(issueAMigrationShape), structuredClone(issueBSemverShift)]
                        }
                    }
                };
            }
            if (query.includes('FetchSingleIssue')) {
                // Refetch path may target either issue
                const num = parseInt(query.match(/number:\s*(\d+)/)?.[1] || '0', 10);
                const src = num === issueBSemverShift.number ? issueBSemverShift : issueAMigrationShape;
                return {repository: {issue: structuredClone(src)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        // Cached paths: issue A under migration-shape bucket, issue B under valid v11.12.0
        const issueAOldAbsolutePath = path.join(
            issueSyncConfig.archiveRoot, 'issues',
            'vneo.d.ts - typescript definitions for all neo framework classes',
            'chunk-3000', `issue-${issueAMigrationShape.number}.md`
        );
        const issueBOldAbsolutePath = path.join(
            issueSyncConfig.archiveRoot, 'issues',
            'v11.12.0', 'chunk-7900', `issue-${issueBSemverShift.number}.md`
        );
        const issueAOldRelPath = path.relative(aiConfig.issueSync.metadataBaseRoot, issueAOldAbsolutePath);
        const issueBOldRelPath = path.relative(aiConfig.issueSync.metadataBaseRoot, issueBOldAbsolutePath);

        const metadata = {
            issues: {
                [issueAMigrationShape.number]: {
                    state        : 'CLOSED',
                    path         : issueAOldRelPath,
                    updatedAt    : '2026-05-14T10:00:00Z',
                    closedAt     : '2026-05-15T10:00:00Z',
                    milestone    : null,
                    title        : issueAMigrationShape.title,
                    contentHash  : 'hashA',
                    commentsTotal: 0
                },
                [issueBSemverShift.number]: {
                    state        : 'CLOSED',
                    path         : issueBOldRelPath,
                    updatedAt    : '2026-05-14T10:00:00Z',
                    closedAt     : '2026-05-15T10:00:00Z',
                    milestone    : null,
                    title        : issueBSemverShift.title,
                    contentHash  : 'hashB',
                    commentsTotal: 0
                }
            }
        };

        // Pre-create the two cached files so sealed-chunk path-resolution works.
        await fs.ensureDir(path.dirname(issueAOldAbsolutePath));
        await fs.ensureDir(path.dirname(issueBOldAbsolutePath));
        await fs.ensureDir(path.join(issueSyncConfig.archiveRoot, 'issues', 'v8.1.0'));
        await fs.ensureDir(path.join(issueSyncConfig.archiveRoot, 'issues', 'v11.13.0'));
        await fs.writeFile(issueAOldAbsolutePath, 'mock content A', 'utf8');
        await fs.writeFile(issueBOldAbsolutePath, 'mock content B', 'utf8');

        // Spy on logger.warn and logger.debug.
        const warnCalls     = [];
        const debugCalls    = [];
        const originalWarn  = logger.warn;
        const originalDebug = logger.debug;
        logger.warn  = (...args) => { warnCalls.push(args[0]); };
        logger.debug = (...args) => { debugCalls.push(args[0]); };
        applyConfigSnapshot({routeByMilestone: true});

        try {
            await IssueSyncer.pullFromGitHub(metadata);
        } finally {
            logger.warn  = originalWarn;
            logger.debug = originalDebug;
            applyConfigSnapshot();
            await fs.unlink(issueAOldAbsolutePath).catch(() => {});
            await fs.unlink(issueBOldAbsolutePath).catch(() => {});
        }

        // Migration-shape issue A: NO WARN with [ARCHIVE ANOMALY], EXACTLY 1 DEBUG with [ARCHIVE MIGRATION]
        const issueAWarns  = warnCalls.filter(s => typeof s === 'string' && s.includes('[ARCHIVE ANOMALY]') && s.includes(`#${issueAMigrationShape.number}`));
        const issueADebugs = debugCalls.filter(s => typeof s === 'string' && s.includes('[ARCHIVE MIGRATION]') && s.includes(`#${issueAMigrationShape.number}`));
        expect(issueAWarns).toHaveLength(0);
        expect(issueADebugs.length).toBeGreaterThanOrEqual(1);

        // Valid-semver-shift issue B: EXACTLY 1 WARN with [ARCHIVE ANOMALY], NO [ARCHIVE MIGRATION] DEBUG
        const issueBWarns  = warnCalls.filter(s => typeof s === 'string' && s.includes('[ARCHIVE ANOMALY]') && s.includes(`#${issueBSemverShift.number}`));
        const issueBDebugs = debugCalls.filter(s => typeof s === 'string' && s.includes('[ARCHIVE MIGRATION]') && s.includes(`#${issueBSemverShift.number}`));
        expect(issueBWarns).toHaveLength(1);
        expect(issueBWarns[0]).toContain("'v11.12.0'");
        expect(issueBWarns[0]).toContain("'v11.13.0'");
        expect(issueBDebugs).toHaveLength(0);
    });

    test('planBuckets oldVersion precedence: unchanged closed issue with no milestone skips closedAt timestamp fallback (#11594 AC4(b))', async () => {
        // Regression coverage for oldVersion precedence:
        // Legacy archived issues seeded from existing serialized metadata may lack milestone data
        // (pre-persistence-fix entries). When such an issue is NOT in the delta fetch (it
        // hasn't been modified since lastSync), `#planBuckets` receives `milestone: null/undefined`
        // and previously fell through to closedAt-based timestamp inference, which could re-emit
        // ARCHIVE ANOMALY WARN for issues already at their canonical on-disk bucket.
        //
        // Cycle 2 fix (3262eb126 in this PR) added oldVersion-precedence between milestone-title
        // and closedAt-fallback. This test exercises that branch: unchanged archived issue with
        // valid-semver oldVersion + no milestone → version = oldVersion → no WARN, no closedAt
        // heuristic invocation.
        //
        // Empirical anchor: a closed issue with milestone v11.12.0 was re-bucketed to
        // v11.13.0 every sync because the persistence-shape bug meant milestone data was missing
        // post-persist (Cycle 1 fix), AND planBuckets had no oldVersion precedence even when the
        // cached path WAS the canonical bucket (this Cycle 2 fix).
        const issueUnchangedAtCanonicalBucket = buildMockIssue({
            number       : 7910,
            title        : 'Mock unchanged-archived issue (#11594 AC4b test)',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });
        issueUnchangedAtCanonicalBucket.state    = 'CLOSED';
        issueUnchangedAtCanonicalBucket.closedAt = '2025-11-29T11:41:17Z';
        issueUnchangedAtCanonicalBucket.milestone = null;

        // Delta query returns EMPTY — simulates the unchanged-since-lastSync case.
        // The issue exists ONLY in pre-seeded metadata.
        GraphqlService.query = async (query) => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : {cost: 1, remaining: 4999, resetAt: '2026-05-19T01:00:00Z'},
                    repository: {
                        issues: {
                            pageInfo: {hasNextPage: false, endCursor: null},
                            nodes   : []
                        }
                    }
                };
            }
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(issueUnchangedAtCanonicalBucket)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        // Pre-seeded cached path at the canonical v11.12.0 bucket.
        const issueAbsolutePath = path.join(
            issueSyncConfig.archiveRoot, 'issues',
            'v11.12.0', 'chunk-7900', `issue-${issueUnchangedAtCanonicalBucket.number}.md`
        );
        const issueRelPath = path.relative(aiConfig.issueSync.metadataBaseRoot, issueAbsolutePath);

        const metadata = {
            issues: {
                [issueUnchangedAtCanonicalBucket.number]: {
                    state        : 'CLOSED',
                    path         : issueRelPath,
                    updatedAt    : '2025-11-29T11:44:14Z',
                    closedAt     : '2025-11-29T11:41:17Z',
                    milestone    : null, // KEY: legacy entry with no milestone data
                    title        : issueUnchangedAtCanonicalBucket.title,
                    contentHash  : 'hashUnchanged',
                    commentsTotal: 0
                }
            }
        };

        await fs.ensureDir(path.dirname(issueAbsolutePath));
        await fs.writeFile(issueAbsolutePath, 'mock content unchanged', 'utf8');

        const warnCalls     = [];
        const debugCalls    = [];
        const originalWarn  = logger.warn;
        const originalDebug = logger.debug;
        logger.warn  = (...args) => { warnCalls.push(args[0]); };
        logger.debug = (...args) => { debugCalls.push(args[0]); };

        try {
            await IssueSyncer.pullFromGitHub(metadata);
        } finally {
            logger.warn  = originalWarn;
            logger.debug = originalDebug;
            await fs.unlink(issueAbsolutePath).catch(() => {});
        }

        // AC4(b): NO ARCHIVE ANOMALY WARN for unchanged issue at canonical bucket.
        // oldVersion precedence kicks in → version = 'v11.12.0' === oldVersion → no shift detected → no WARN.
        const archiveAnomalyWarns = warnCalls.filter(s =>
            typeof s === 'string' &&
            s.includes('[ARCHIVE ANOMALY]') &&
            s.includes(`#${issueUnchangedAtCanonicalBucket.number}`)
        );
        expect(archiveAnomalyWarns).toHaveLength(0);
    });

    test('needsUpdate compares the persisted updatedAt — an unchanged archived issue is not re-rendered (#12191)', async () => {
        // Pre-fix, needsUpdate compared oldIssue.updated — a field that is never persisted (the metadata
        // field is updatedAt) — so it was always true → every issue re-formatted, re-hashed and re-written
        // every sync. For an ARCHIVED issue, sealed-chunk guarantees targetPath === oldAbsolutePath, so
        // updatedAt is the sole discriminator: an unchanged archived issue must be left on disk untouched.
        const N  = 9100;
        const ts = '2026-05-01T00:00:00Z';

        const cachedAbs = path.join(issueSyncConfig.archiveRoot, 'issues', 'v12.0.0', 'chunk-1', `issue-${N}.md`);
        const cachedRel = path.relative(aiConfig.issueSync.metadataBaseRoot, cachedAbs);
        await fs.ensureDir(path.dirname(cachedAbs));
        await fs.writeFile(cachedAbs, 'SENTINEL — must not be re-rendered', 'utf8');

        const mockIssue = buildMockIssue({number: N, title: 'Unchanged archived issue', timelineFirst: [], hasNextPage: false, endCursor: null});
        mockIssue.state     = 'CLOSED';
        mockIssue.closedAt  = ts;
        mockIssue.updatedAt = ts;
        mockIssue.milestone = {title: 'v12.0.0'};

        GraphqlService.query = async (query) => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : {cost: 1, remaining: 4999, resetAt: ts},
                    repository: {issues: {pageInfo: {hasNextPage: false, endCursor: null}, nodes: [structuredClone(mockIssue)]}}
                };
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        const metadata = {
            lastSync: '2026-01-01T00:00:00Z',
            issues  : {
                [N]: {state: 'CLOSED', updatedAt: ts, closedAt: ts, milestone: 'v12.0.0', path: cachedRel, contentHash: 'h', commentsTotal: 0}
            }
        };

        await IssueSyncer.pullFromGitHub(metadata);

        // Unchanged updatedAt + sealed path → needsUpdate false → file left untouched.
        const after = await fs.readFile(cachedAbs, 'utf8');
        expect(after).toBe('SENTINEL — must not be re-rendered');
    });

    /**
     * Containment denylist coverage. Empirical anchor: an astroturf vendor pitch from an account
     * with no prior association reached `resources/content/issues/**` with the product name verbatim
     * in the corpus `title:` field. `droppedLabels` could have contained it only by asserting a
     * disposition it does not have, one artifact at a time.
     *
     * Each test drives the real `pullFromGitHub` path rather than calling the private predicate, so
     * the assertion covers the wiring — a predicate that returns `true` into a call site that ignores
     * it would pass a unit test of the predicate alone.
     */
    async function withIssueDenylist(denylist, fn) {
        applyConfigSnapshot({issueDenylist: denylist});

        try {
            return await fn()
        } finally {
            applyConfigSnapshot()
        }
    }

    test('a denylisted AUTHOR is excluded at fetch time and never written (#17246)', async () => {
        const hostile = buildMockIssue({
            number       : 60001,
            title        : 'Feature Suggestion: metering via some-vendor-product',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });

        hostile.author = {login: 'astroturf-account'};

        const legitimate = buildMockIssue({
            number       : 60002,
            title        : 'A real ticket from a real maintainer',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });

        GraphqlService.query = async query => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : {cost: 1, remaining: 4999, resetAt: '2026-08-16T21:00:00Z'},
                    repository: {
                        issues: {
                            pageInfo: {hasNextPage: false, endCursor: null},
                            nodes   : [structuredClone(hostile), structuredClone(legitimate)]
                        }
                    }
                };
            }

            if (query.includes('FetchSingleIssue')) {
                if (query.includes('60001')) return {repository: {issue: structuredClone(hostile)}};
                if (query.includes('60002')) return {repository: {issue: structuredClone(legitimate)}};
            }

            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`)
        };

        const {stats, newMetadata} = await withIssueDenylist(
            {numbers: [], authors: ['astroturf-account']},
            () => IssueSyncer.pullFromGitHub({issues: {}})
        );

        expect(stats.dropped.issues).toContain(60001);
        expect(newMetadata.issues[60001]).toBeUndefined();

        // The legitimate sibling in the same batch must be untouched — a containment gate that
        // suppresses the whole page would pass a "hostile is absent" assertion on its own.
        expect(stats.pulled.issues).toContain(60002);
        expect(newMetadata.issues[60002]).toBeDefined()
    });

    test('a denylisted NUMBER evicts an already-synced copy from disk AND the content index (#17246)', async () => {
        const ingested = buildMockIssue({
            number       : 60003,
            title        : 'Already in the corpus before anyone classified it',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });

        GraphqlService.query = async query => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : {cost: 1, remaining: 4999, resetAt: '2026-08-16T21:00:00Z'},
                    repository: {
                        issues: {
                            pageInfo: {hasNextPage: false, endCursor: null},
                            nodes   : [structuredClone(ingested)]
                        }
                    }
                };
            }

            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(ingested)}}
            }

            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`)
        };

        // Pass 1 — it syncs normally, exactly as the astroturf issue did before anyone classified it.
        const first = await withIssueDenylist(
            {numbers: [], authors: []},
            () => IssueSyncer.pullFromGitHub({issues: {}})
        );

        const storedRelative = first.newMetadata.issues[60003]?.path;

        expect(storedRelative).toBeTruthy();

        const storedAbsolute = path.resolve(aiConfig.issueSync.metadataBaseRoot, storedRelative);

        await expect(fs.pathExists(storedAbsolute)).resolves.toBe(true);

        // Pass 2 — now denylisted by number. The already-emitted artifact is the whole point:
        // moderation always arrives after ingestion, so a gate that only blocks future writes
        // leaves the corpus poisoned.
        const second = await withIssueDenylist(
            {numbers: [60003], authors: []},
            () => IssueSyncer.pullFromGitHub(structuredClone(first.newMetadata))
        );

        expect(second.stats.dropped.issues).toContain(60003);
        expect(second.newMetadata.issues[60003]).toBeUndefined();
        await expect(fs.pathExists(storedAbsolute)).resolves.toBe(false);

        const index = await fs.readJson(path.join(tmpRoot, '_index.json'));

        expect(JSON.stringify(index)).not.toContain('issue-60003')
    });

    test('a denylisted issue that is CLOSED and already ARCHIVED is still evicted (#17246)', async () => {
        // The hole @neo-opus-grace found on review. `#getIssuePath` returns null for a denylisted
        // issue, but the sealed-chunk block ran FIRST and its second branch is
        // `wasArchived && targetPath !== oldAbsolutePath` — unconditionally true when targetPath is
        // null. So enforcement reassigned the old path and the eviction below it never ran: the
        // hostile artifact was re-written instead of removed, silently.
        //
        // All three conditions are ordinary, not exotic: already-synced (the exact case the number
        // leg exists for), CLOSED (what a moderator does first), and archived. The fix is ordering —
        // containment decides whether a file belongs on disk at all, which is upstream of the bucket
        // question sealed-chunk answers.
        const N  = 60005;
        const ts = '2026-05-01T00:00:00Z';

        const archivedAbs = path.join(issueSyncConfig.archiveRoot, 'issues', 'v12.0.0', 'chunk-1', `issue-${N}.md`);
        const archivedRel = path.relative(aiConfig.issueSync.metadataBaseRoot, archivedAbs);

        await fs.ensureDir(path.dirname(archivedAbs));
        await fs.writeFile(archivedAbs, 'hostile content that a moderator classified after ingestion', 'utf8');

        const hostile = buildMockIssue({
            number       : N,
            title        : 'Archived, closed, and only later classified',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });

        hostile.state     = 'CLOSED';
        hostile.closedAt  = ts;
        hostile.updatedAt = ts;
        hostile.milestone = {title: 'v12.0.0'};

        GraphqlService.query = async query => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : {cost: 1, remaining: 4999, resetAt: ts},
                    repository: {issues: {pageInfo: {hasNextPage: false, endCursor: null}, nodes: [structuredClone(hostile)]}}
                };
            }

            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(hostile)}}
            }

            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`)
        };

        const metadata = {
            lastSync: '2026-01-01T00:00:00Z',
            issues  : {
                [N]: {state: 'CLOSED', updatedAt: ts, closedAt: ts, milestone: 'v12.0.0', path: archivedRel, contentHash: 'h', commentsTotal: 0}
            }
        };

        // closedAt is deliberately UNCHANGED between metadata and the fetched issue: the resurrection
        // needed no anomaly, only the else-branch, which is why it could not be found by looking for
        // a warning in the log.
        const {stats, newMetadata} = await withIssueDenylist(
            {numbers: [N], authors: []},
            () => IssueSyncer.pullFromGitHub(metadata)
        );

        expect(stats.dropped.issues).toContain(N);
        expect(newMetadata.issues[N]).toBeUndefined();
        await expect(fs.pathExists(archivedAbs)).resolves.toBe(false);
    });

    test('the empty default denylist is a no-op — identical output with and without the gate (#17246)', async () => {
        const issue = buildMockIssue({
            number       : 60004,
            title        : 'Ordinary issue, ordinary sync',
            timelineFirst: [],
            hasNextPage  : false,
            endCursor    : null
        });

        GraphqlService.query = async query => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : {cost: 1, remaining: 4999, resetAt: '2026-08-16T21:00:00Z'},
                    repository: {
                        issues: {
                            pageInfo: {hasNextPage: false, endCursor: null},
                            nodes   : [structuredClone(issue)]
                        }
                    }
                };
            }

            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(issue)}}
            }

            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`)
        };

        const {stats, newMetadata} = await withIssueDenylist(
            {numbers: [], authors: []},
            () => IssueSyncer.pullFromGitHub({issues: {}})
        );

        expect(stats.dropped.issues).toEqual([]);
        expect(stats.pulled.issues).toContain(60004);

        const written = path.resolve(aiConfig.issueSync.metadataBaseRoot, newMetadata.issues[60004].path);

        await expect(fs.pathExists(written)).resolves.toBe(true);

        // The author leg must not fire on an author who is simply absent from the list. `[].includes(x)`
        // is false for every x, but `authors: [undefined]` in a hand-edited overlay would match every
        // reconciliation-path call that carries no author — assert the resolved default is the empty set.
        expect(issueSyncConfig.issueDenylist).toEqual({numbers: [], authors: []})
    });

    /**
     * Mocks the bulk fetch with one updated issue and pulls it against a metadata entry whose path is
     * given, so a test controls where the sync believes the old copy is. `rawPath` stores the path
     * string as given instead of relative to the metadata root.
     */
    const pullUpdated = async (mockIssue, metadataPath, {rawPath = false} = {}) => {
        GraphqlService.query = async query => {
            if (query.includes('FetchIssuesForSync')) {
                return {
                    rateLimit : {cost: 1, remaining: 4999, resetAt: mockIssue.updatedAt},
                    repository: {issues: {pageInfo: {hasNextPage: false, endCursor: null}, nodes: [structuredClone(mockIssue)]}}
                };
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        await IssueSyncer.pullFromGitHub({
            lastSync: '2026-10-12T00:00:00Z',
            issues  : {[mockIssue.number]: {
                state: 'OPEN', updatedAt: '2026-10-12T14:10:00Z', contentHash: 'h', commentsTotal: 0,
                path : rawPath ? metadataPath : path.relative(aiConfig.issueSync.metadataBaseRoot, metadataPath)
            }}
        })
    };

    /** The same file, spelled through a `..` segment the way an absolute metadata path may carry it. */
    const equivalentSpelling = file => [path.dirname(file), '..', path.basename(path.dirname(file)), path.basename(file)].join(path.sep);

    test('cleanup keeps the fresh rendering when the metadata spells its path another way (#1038)', async () => {
        const first  = buildMockIssue({number: 61004, title: 'First rendering',  timelineFirst: [], hasNextPage: false, endCursor: null}),
              second = buildMockIssue({number: 61004, title: 'Second rendering', timelineFirst: [], hasNextPage: false, endCursor: null});

        first.updatedAt  = '2026-10-13T02:53:00Z';
        second.updatedAt = '2026-10-14T09:00:00Z';

        await pullUpdated(first, path.join(issueSyncConfig.issuesDir, 'chunk-5', 'issue-61004.md'));

        const [target] = await activeCopies(issueSyncConfig.issuesDir, 61004);

        await pullUpdated(second, equivalentSpelling(target), {rawPath: true});

        expect(await activeCopies(issueSyncConfig.issuesDir, 61004)).toEqual([target]);
        expect(await fs.readFile(target, 'utf8')).toContain('Second rendering')
    });

    test('refetchIssuesByNumber keeps the fresh rendering when the metadata spells its path another way (#1038)', async () => {
        const issue = buildMockIssue({number: 61005, title: 'First refetch', timelineFirst: [], hasNextPage: false, endCursor: null});

        GraphqlService.query = async query => {
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(issue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        await IssueSyncer.refetchIssuesByNumber([61005], {issues: {}});

        const [target] = await activeCopies(issueSyncConfig.issuesDir, 61005);

        issue.title = 'Second refetch';
        await IssueSyncer.refetchIssuesByNumber([61005], {issues: {61005: {path: equivalentSpelling(target)}}});

        expect(await activeCopies(issueSyncConfig.issuesDir, 61005)).toEqual([target]);
        expect(await fs.readFile(target, 'utf8')).toContain('Second refetch')
    });

    test('a moved issue keeps its fresh rendering: the old copy is never renamed onto it (#1038)', async () => {
        const staleAbs  = path.join(issueSyncConfig.issuesDir, 'chunk-9', 'issue-61001.md'),
              mockIssue = buildMockIssue({number: 61001, title: 'Fresh title after the move', timelineFirst: [], hasNextPage: false, endCursor: null});

        mockIssue.updatedAt = '2026-10-13T02:53:00Z';
        await fs.ensureDir(path.dirname(staleAbs));
        await fs.writeFile(staleAbs, 'STALE rendering', 'utf8');

        await pullUpdated(mockIssue, staleAbs);

        const copies = await activeCopies(issueSyncConfig.issuesDir, 61001);

        expect(copies).toHaveLength(1);
        expect(copies[0]).not.toBe(staleAbs); // the planned path moved, so this pull took the move branch
        expect(await fs.readFile(copies[0], 'utf8')).toContain('Fresh title after the move')
    });

    test('a write at a stale metadata path leaves no second copy beside the relocated file (#1038)', async () => {
        // reconcileActiveChunks moved the file to chunk-8 and left the metadata pointing at chunk-3.
        const realAbs   = path.join(issueSyncConfig.issuesDir, 'chunk-8', 'issue-61002.md'),
              mockIssue = buildMockIssue({number: 61002, title: 'Fresh title beside the relocated file', timelineFirst: [], hasNextPage: false, endCursor: null});

        mockIssue.updatedAt = '2026-10-13T02:53:00Z';
        await fs.ensureDir(path.dirname(realAbs));
        await fs.writeFile(realAbs, 'STALE rendering', 'utf8');

        await pullUpdated(mockIssue, path.join(issueSyncConfig.issuesDir, 'chunk-3', 'issue-61002.md'));

        const copies = await activeCopies(issueSyncConfig.issuesDir, 61002);

        expect(copies).toHaveLength(1);
        expect(await fs.readFile(copies[0], 'utf8')).toContain('Fresh title beside the relocated file')
    });

    test('refetchIssuesByNumber leaves only the fresh rendering, even where the metadata knows no copy (#1038)', async () => {
        const staleAbs  = path.join(issueSyncConfig.issuesDir, 'chunk-7', 'issue-61003.md'),
              mockIssue = buildMockIssue({number: 61003, title: 'Fresh title from the refetch', timelineFirst: [], hasNextPage: false, endCursor: null});

        await fs.ensureDir(path.dirname(staleAbs));
        await fs.writeFile(staleAbs, 'STALE rendering', 'utf8');

        GraphqlService.query = async query => {
            if (query.includes('FetchSingleIssue')) {
                return {repository: {issue: structuredClone(mockIssue)}};
            }
            throw new Error(`Unexpected GraphQL query in test: ${query.slice(0, 80)}`);
        };

        await IssueSyncer.refetchIssuesByNumber([61003], {issues: {}});

        const copies = await activeCopies(issueSyncConfig.issuesDir, 61003);

        expect(copies).toHaveLength(1);
        expect(await fs.readFile(copies[0], 'utf8')).toContain('Fresh title from the refetch')
    });

    // Closed for v7.9.1, reopened and closed again for v13.2.0: with both files kept, the corpus
    // refused every publish that wrote the issue.
    for (const [via, number] of [['pullFromGitHub', 61004], ['refetchIssuesByNumber', 61005]]) {
        test(`${via} retires the copy an earlier release bucket kept (#2386)`, async () => {
            const bucketFile       = version => path.join(issueSyncConfig.archiveRoot, 'issues', version, 'chunk-1', `issue-${number}.md`),
                  originalReleases = ReleaseNotesSyncer.sortedReleases,
                  mockIssue        = buildMockIssue({number, title: 'Fresh title after the second close', timelineFirst: [], hasNextPage: false, endCursor: null});

            Object.assign(mockIssue, {state: 'CLOSED', closedAt: '2026-10-09T20:01:31Z', updatedAt: '2026-10-13T02:53:00Z'});

            for (const version of ['v7.9.1', 'v13.2.0']) {
                await fs.ensureDir(path.dirname(bucketFile(version)));
                await fs.writeFile(bucketFile(version), 'STALE rendering', 'utf8')
            }

            ReleaseNotesSyncer.sortedReleases = [{tagName: 'v13.2.0', publishedAt: '2026-10-13T00:00:00Z'}];

            try {
                if (via === 'pullFromGitHub') {
                    await pullUpdated(mockIssue, bucketFile('v13.2.0'))
                } else {
                    GraphqlService.query = async () => ({repository: {issue: structuredClone(mockIssue)}});
                    await IssueSyncer.refetchIssuesByNumber([number], {issues: {[number]: {path: path.relative(aiConfig.issueSync.metadataBaseRoot, bucketFile('v13.2.0'))}}})
                }
            } finally {
                ReleaseNotesSyncer.sortedReleases = originalReleases
            }

            const files = (await fsp.readdir(issueSyncConfig.archiveRoot, {recursive: true})).filter(file => path.basename(file) === `issue-${number}.md`);

            expect(files).toEqual([path.relative(issueSyncConfig.archiveRoot, bucketFile('v13.2.0'))]);
            expect(await fs.readFile(bucketFile('v13.2.0'), 'utf8')).toContain('Fresh title after the second close')
        })
    }

    test('an archive move of an issue facet updates _index.json and drops no element from the KB (#1246)', async () => {
        const isolatedRoot = path.join(tmpRoot, 'archive-move-kb-1246');

        await fs.emptyDir(isolatedRoot);
        applyConfigSnapshot({contentRootOverride: isolatedRoot});
        ReleaseNotesSyncer.sortedReleases = [{tagName: 'v13.2.0', publishedAt: '2026-10-11T00:00:00Z'}];

        const activeAbs = path.join(issueSyncConfig.issuesDir, 'chunk-2', 'issue-5577.md'),
              staleMeta = path.join(issueSyncConfig.issuesDir, 'chunk-1', 'issue-5577.md'),
              markdown  = [
                  '---',
                  'id: 5577',
                  'title: "worker.mixin.RemoteMethodAccess: accessing new main threads too early"',
                  'state: CLOSED',
                  'closedAt: 2026-10-10T12:00:00Z',
                  '---',
                  '# worker.mixin.RemoteMethodAccess: accessing new main threads too early',
                  '',
                  'Issue body.',
                  '',
                  '## Timeline',
                  '',
                  '### @tobiu - 2026-10-10T11:00:00Z',
                  '',
                  'First comment.'
              ].join('\n'),
              metadata  = {
                  issues: {
                      5577: {
                          state   : 'CLOSED',
                          closedAt: '2026-10-10T12:00:00Z',
                          path    : staleMeta
                      }
                  }
              };

        await fs.ensureDir(path.dirname(activeAbs));
        await fs.writeFile(activeAbs, markdown, 'utf8');
        await IssueSyncer.reconcileIssueIndex();

        const extractCorpus = async () => {
            const files   = (await fsp.readdir(isolatedRoot, {recursive: true})).map(rel => rel.split(path.sep).join('/')),
                  blobs   = {},
                  entries = [];

            for (const rel of files.sort()) {
                const abs  = path.join(isolatedRoot, rel),
                      stat = await fsp.stat(abs);

                if (stat.isFile()) {
                    blobs[rel] = await fsp.readFile(abs, 'utf8');
                    entries.push({sourcePath: rel, mode: '100644', type: 'blob', oid: 'a'.repeat(40)})
                }
            }

            const chunks = [];

            await runExtractionProfile({
                profile: {
                    profileSchemaVersion: 1,
                    routes              : [{
                        territory  : {roots: ['.'], include: ['_index.json', '*/issues/**/*.md', '*/archive/**/*.md']},
                        extractorId: 'ConversationCorpusSource'
                    }],
                    fallback: {action: 'exclude'}
                },
                catalogue       : ExtractorCatalogue,
                repositoryReader: createRepositoryRevisionReader({
                    gitMirror: {
                        async listRevisionEntries() { return entries },
                        async prefetchRevisionBlobs() { return {status: 'local'} },
                        async readRevisionBlob({sourcePath}) { return Buffer.from(blobs[sourcePath] ?? '', 'utf8') }
                    },
                    mirrorRoot: '/not-read-by-fixture',
                    tenantId  : 'neo-shared',
                    repoSlug  : 'github-content-sync',
                    revision  : 'f'.repeat(40)
                }),
                writeStream : {write: value => chunks.push(JSON.parse(String(value).trim()))},
                createHashFn: () => 'hash'
            });

            return chunks
        };

        const beforeChunks = await extractCorpus();

        expect(beforeChunks.map(chunk => chunk.name).sort()).toEqual([
            'neo/issue-5577#body',
            'neo/issue-5577#comment-1'
        ]);

        const archiveStats = await IssueSyncer.reconcileClosedIssueLocations(metadata);

        expect(archiveStats).toMatchObject({count: 1, issues: [5577], indexed: 1, collisions: []});

        const afterChunks = await extractCorpus();

        expect(afterChunks.map(chunk => chunk.name).sort()).toEqual(
            beforeChunks.map(chunk => chunk.name).sort()
        );
        expect(afterChunks.find(chunk => chunk.name === 'neo/issue-5577#body')).toMatchObject({
            sourcePath: 'neo/archive/issues/v13.2.0/chunk-1/issue-5577.md',
            customMeta: {origin: 'neo', facet: 'issues', id: 5577, version: 'v13.2.0', element: 'body', ordinal: 0}
        })
    });

    test('reconcileIssueIndex realigns stranded pre-archive index rows from disk and preserves valid multi-copy rows (#1246)', async () => {
        const isolatedRoot = path.join(tmpRoot, 'reconcile-index-1246');

        await fs.emptyDir(isolatedRoot);
        applyConfigSnapshot({contentRootOverride: isolatedRoot});

        const archivedAbs  = path.join(issueSyncConfig.archiveRoot, 'issues', 'v13.2.0', 'chunk-1', 'issue-16123.md'),
              dupFirstAbs  = path.join(issueSyncConfig.archiveRoot, 'issues', 'v13.1.0', 'chunk-1', 'issue-17416.md'),
              dupSecondAbs = path.join(issueSyncConfig.archiveRoot, 'issues', 'v13.2.0', 'chunk-1', 'issue-17416.md');

        await fs.ensureDir(path.dirname(archivedAbs));
        await fs.ensureDir(path.dirname(dupFirstAbs));
        await fs.writeFile(archivedAbs, '# Issue 16123\n', 'utf8');
        await fs.writeFile(dupFirstAbs, '# Issue 17416 v13.1.0\n', 'utf8');
        await fs.writeFile(dupSecondAbs, '# Issue 17416 v13.2.0\n', 'utf8');

        await writeContentIndex(issueSyncConfig, [
            {repoSlug: 'neo', type: 'issues', id: 16123, version: null,      chunkNumber: 5, path: 'neo/issues/chunk-5/issue-16123.md'},
            {repoSlug: 'neo', type: 'issues', id: 17416, version: 'v13.1.0', chunkNumber: 1, path: 'neo/archive/issues/v13.1.0/chunk-1/issue-17416.md'},
            {repoSlug: 'neo', type: 'issues', id: 99999, version: null,      chunkNumber: 1, path: 'neo/issues/chunk-1/issue-99999.md'}
        ]);

        const stats = await IssueSyncer.reconcileIssueIndex();

        expect(stats).toEqual({
            reindexed       : 1,
            unchanged       : 1,
            removed         : 1,
            skippedAmbiguous: [17416]
        });

        expect(await readContentIndex(issueSyncConfig)).toEqual([
            {repoSlug: 'neo', type: 'issues', id: 16123, version: 'v13.2.0', chunkNumber: 1, path: 'neo/archive/issues/v13.2.0/chunk-1/issue-16123.md'},
            {repoSlug: 'neo', type: 'issues', id: 17416, version: 'v13.1.0', chunkNumber: 1, path: 'neo/archive/issues/v13.1.0/chunk-1/issue-17416.md'}
        ])
    });

    test('IssueSyncer spec uses snapshotAiConfig instead of shared-config writes', async () => {
        const source = await fs.readFile(fileURLToPath(import.meta.url), 'utf8');

        expect(findSharedConfigMutations(source)).toEqual([]);
    });
});

/**
 * @param {String} issuesDir The active issue tier
 * @param {Number} number
 * @returns {Promise<String[]>} Every active-tier file of the issue
 */
async function activeCopies(issuesDir, number) {
    return (await fsp.readdir(issuesDir, {recursive: true}))
        .filter(rel => path.basename(rel) === `issue-${number}.md`)
        .map(rel => path.join(issuesDir, rel))
}

function buildComment(i) {
    const minute = String(i).padStart(2, '0');
    return {
        __typename: 'IssueComment',
        createdAt : `2026-04-19T10:${minute}:00Z`,
        author    : {login: `mockuser${i}`},
        body      : `Mock comment body #${i}.`
    };
}

function buildCrossRef(i) {
    const minute = String(i).padStart(2, '0');
    return {
        __typename       : 'CrossReferencedEvent',
        isCrossRepository: false,
        createdAt        : `2026-04-19T11:${minute}:00Z`,
        actor            : {login: 'tobiu'},
        source           : {__typename: 'Issue', number: 10000 + i}
    };
}

/**
 * Builds the minimal GraphQL issue shape that `IssueSyncer.#formatIssueMarkdown` accepts.
     * The `comments` subselect is gone from the query, so the mock omits it too.
 */
function buildMockIssue({number, title, timelineFirst, hasNextPage, endCursor}) {
    return {
        number,
        title,
        body            : 'This is the mock issue body.',
        state           : 'OPEN',
        createdAt       : '2026-04-19T00:00:00Z',
        updatedAt       : '2026-04-19T12:00:00Z',
        closedAt        : null,
        url             : `https://github.com/neomjs/neo/issues/${number}`,
        author          : {login: 'tobiu'},
        labels          : {nodes: [{name: 'bug'}]},
        assignees       : {nodes: [{login: 'tobiu'}]},
        milestone       : null,
        parent          : null,
        subIssues       : {nodes: []},
        subIssuesSummary: {total: 0, completed: 0, percentCompleted: 0},
        blockedBy       : {nodes: []},
        blocking        : {nodes: []},
        timelineItems   : {
            pageInfo: {hasNextPage, endCursor},
            nodes   : timelineFirst
        }
    };
}
