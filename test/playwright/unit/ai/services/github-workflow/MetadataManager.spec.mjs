import {setup} from '../../../../setup.mjs';

const appName = 'MetadataManagerTest';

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
import fs                          from 'fs/promises';
import path                        from 'path';
import os                          from 'os';
import {fileURLToPath}             from 'url';
import Neo                         from 'neo.mjs/src/Neo.mjs';
import * as core                   from 'neo.mjs/src/core/_export.mjs';
import {findSharedConfigMutations} from '../../../../../../ai/scripts/lint/check-aiconfig-test-mutation.mjs';
import {snapshotAiConfig}          from '../../services/memory-core/util.mjs';

test.describe('Neo.ai.services.github-workflow.sync.MetadataManager', () => {
    test.describe.configure({mode: 'serial'});

    let aiConfig;
    let MetadataManager;
    let restoreAiConfig;
    let testMetadataFile;

    test.beforeAll(async () => {
        testMetadataFile = path.join(os.tmpdir(), `neo-metadata-manager-test-${Date.now()}.json`);

        aiConfig        = (await import('../../../../../../ai/mcp/server/github-workflow/config.template.mjs')).default;
        MetadataManager = (await import('../../../../../../ai/services/github-workflow/sync/MetadataManager.mjs')).default;
    });

    test.beforeEach(() => {
        restoreAiConfig = snapshotAiConfig(aiConfig, {
            'issueSync.metadataFileOverride': testMetadataFile
        });
    });

    test.afterEach(() => {
        restoreAiConfig?.();
    });

    test.afterAll(async () => {
        try {
            await fs.unlink(testMetadataFile);
        } catch (e) {
            // ignore if not found
        }
    });

    test('MetadataManager spec does not mutate shared config singletons (ADR-0019 §4 B4)', async () => {
        const source = await fs.readFile(fileURLToPath(import.meta.url), 'utf8');
        expect(findSharedConfigMutations(source)).toEqual([]);
    });

    test('save() preserves specific fields for discussions and pulls, and maintains backward compatibility', async () => {
        const metadata = {
            lastSync           : '2026-05-13T00:00:00Z',
            releasesLastFetched: '2026-05-13T00:00:00Z',
            issues             : {
                '123': {
                    state                   : 'OPEN',
                    path                    : 'issues/123.md',
                    closedAt                : null,
                    updatedAt               : '2026-05-13T00:00:00Z',
                    contentHash             : 'hash1',
                    commentsTotal           : 5,
                    extraFieldShouldBePruned: true
                },
                // Milestone metadata regression — object form (freshly fetched, post-API hydrate):
                // closed issue with milestone object persists as string title.
                '7910': {
                    state        : 'CLOSED',
                    path         : 'issues/v11.12.0/issue-7910.md',
                    closedAt     : '2025-11-29T11:41:17Z',
                    updatedAt    : '2025-11-29T11:44:14Z',
                    contentHash  : 'hash7910',
                    commentsTotal: 1,
                    milestone    : {title: '11.12.0'}
                },
                // Milestone metadata regression — string form (cached, carried forward from previous save):
                // `IssueSyncer.pullFromGitHub` seeds newMetadata.issues from existing serialized
                // metadata, then only overwrites fetched issues. Unchanged cached entries arrive at
                // save() with milestone already as a string. Naive `value.milestone?.title || null`
                // would prune to `null` here. String form MUST pass through verbatim.
                '7911': {
                    state        : 'CLOSED',
                    path         : 'issues/v11.13.0/issue-7911.md',
                    closedAt     : '2025-11-29T12:00:00Z',
                    updatedAt    : '2025-11-29T12:00:00Z',
                    contentHash  : 'hash7911',
                    commentsTotal: 0,
                    milestone    : '11.13.0'
                }
            },
            discussions: {
                '456': {
                    number                  : 456,
                    path                    : 'discussions/456.md',
                    closed                  : true,
                    closedAt                : '2026-05-13T00:00:00Z',
                    contentHash             : 'hash2',
                    updatedAt               : '2026-05-14T09:30:00Z',
                    nodeId                  : 'D_kwDO_456',
                    extraFieldShouldBePruned: true
                },
                '457': {
                    // Backward compatibility: existing metadata might not have path/closed/nodeId
                    number     : 457,
                    contentHash: 'hash2_legacy'
                }
            },
            pulls: {
                '789': {
                    state                   : 'MERGED',
                    path                    : 'pulls/789.md',
                    closedAt                : '2026-05-13T00:00:00Z',
                    mergedAt                : '2026-05-13T00:00:00Z',
                    milestone               : 'v1.0.0',
                    archiveVersion          : 'v1.0.0',
                    updatedAt               : '2026-05-13T00:00:00Z',
                    contentHash             : 'hash3',
                    extraFieldShouldBePruned: true
                },
                '790': {
                     // Backward compatibility: existing metadata might not have mergedAt/milestone
                     state      : 'OPEN',
                     updatedAt  : '2026-05-13T00:00:00Z',
                     contentHash: 'hash3_legacy'
                }
            }
        };

        await MetadataManager.save(metadata);

        const loaded = await MetadataManager.load();

        // Issues
        expect(loaded.issues['123'].extraFieldShouldBePruned).toBeUndefined();
        expect(loaded.issues['123'].contentHash).toBe('hash1');

        // Open issue without milestone persists as null (defensive)
        expect(loaded.issues['123'].milestone).toBeNull();

        // Milestone metadata regression: closed issue with object form persists as string title only.
        // Symmetric with IssueSyncer hydrate-from-disk path which wraps string back to {title: ...} object.
        expect(loaded.issues['7910'].milestone).toBe('11.12.0');
        expect(loaded.issues['7910'].state).toBe('CLOSED');
        expect(loaded.issues['7910'].path).toBe('issues/v11.12.0/issue-7910.md');

        // Milestone metadata regression: cached string-form milestone passes through verbatim.
        // Unchanged issues seeded from existing serialized metadata arrive as strings, not objects.
        // The prune MUST handle both shapes.
        expect(loaded.issues['7911'].milestone).toBe('11.13.0');
        expect(loaded.issues['7911'].state).toBe('CLOSED');

        // Discussions
        expect(loaded.discussions['456'].extraFieldShouldBePruned).toBeUndefined();
        expect(loaded.discussions['456'].path).toBe('discussions/456.md');
        expect(loaded.discussions['456'].closed).toBe(true);
        expect(loaded.discussions['456'].closedAt).toBe('2026-05-13T00:00:00Z');
        expect(loaded.discussions['456'].contentHash).toBe('hash2');
        // `updatedAt` must survive the round trip because the discussion DELTA CUTOFF is computed
        // from it: `DiscussionSyncer` maps cached entries through `Date.parse(d.updatedAt)`, and a
        // pruned-away field yields NaN for every entry, an empty date list, and a cutoff of 0 — which
        // silently re-pages the entire discussion history on every run at full GraphQL cost. The
        // issue prune has always carried this field; asserting it here keeps the two symmetric.
        expect(loaded.discussions['456'].updatedAt).toBe('2026-05-14T09:30:00Z');
        expect(loaded.discussions['456'].nodeId).toBe('D_kwDO_456');

        // Backward compat: legacy discussion rows without an observed nodeId stay ID-less.
        expect(loaded.discussions['457'].path).toBeUndefined();
        expect(loaded.discussions['457'].closed).toBeUndefined();
        expect(loaded.discussions['457'].nodeId).toBeUndefined();
        expect(loaded.discussions['457'].contentHash).toBe('hash2_legacy');

        // Pulls
        expect(loaded.pulls['789'].extraFieldShouldBePruned).toBeUndefined();
        expect(loaded.pulls['789'].mergedAt).toBe('2026-05-13T00:00:00Z');
        expect(loaded.pulls['789'].milestone).toBe('v1.0.0');
        // `archiveVersion` is retired — `save()` must prune it, never persist it.
        expect(loaded.pulls['789'].archiveVersion).toBeUndefined();
        expect(loaded.pulls['789'].contentHash).toBe('hash3');

        // Backward compat
        expect(loaded.pulls['790'].mergedAt).toBeUndefined();
        expect(loaded.pulls['790'].milestone).toBeUndefined();
        expect(loaded.pulls['790'].contentHash).toBe('hash3_legacy');
    });

    test('save() skips timestamp-only metadata writes (#10267)', async () => {
        const metadata = {
            lastSync           : '2026-04-23T22:00:00Z',
            releasesLastFetched: '2026-04-23T22:00:00Z',
            issues             : {
                '10267': {
                    state        : 'OPEN',
                    path         : 'issues/10267.md',
                    closedAt     : null,
                    updatedAt    : '2026-04-23T22:03:18Z',
                    contentHash  : 'hash-10267',
                    commentsTotal: 0
                }
            },
            releases   : {},
            pulls      : {},
            discussions: {}
        };

        await MetadataManager.save(metadata);
        const originalContent = await fs.readFile(testMetadataFile, 'utf-8');

        await MetadataManager.save({
            ...metadata,
            lastSync           : '2026-06-03T00:00:00Z',
            releasesLastFetched: '2026-06-03T00:00:00Z'
        });

        expect(await fs.readFile(testMetadataFile, 'utf-8')).toBe(originalContent);

        await MetadataManager.save({
            ...metadata,
            lastSync           : '2026-06-03T00:00:00Z',
            releasesLastFetched: '2026-06-03T00:00:00Z',
            issues             : {
                ...metadata.issues,
                '10267': {
                    ...metadata.issues['10267'],
                    contentHash: 'hash-10267-updated'
                }
            }
        });

        const loaded = await MetadataManager.load();

        expect(loaded.lastSync).toBe('2026-06-03T00:00:00Z');
        expect(loaded.releasesLastFetched).toBe('2026-06-03T00:00:00Z');
        expect(loaded.issues['10267'].contentHash).toBe('hash-10267-updated');
    });

    test('alignActivePaths() updates only existing active rows for the current origin and facet', async () => {
        const
            corpusRoot   = path.join(os.tmpdir(), `neo-mm-align-${Date.now()}`),
            restoreScope = snapshotAiConfig(aiConfig, {
                'repo'                         : 'neo',
                'issueSync.contentRootOverride': corpusRoot
            });

        try {
            const metadata = {
                lastSync           : '2026-10-01T00:00:00Z',
                releasesLastFetched: '2026-10-01T00:00:00Z',
                issues             : {
                    '25004': {
                        state        : 'OPEN',
                        path         : 'neo/issues/chunk-7/issue-25004.md',
                        closedAt     : null,
                        updatedAt    : '2026-09-01T00:00:00Z',
                        contentHash  : 'hash-issue-25004',
                        milestone    : '14.4.0',
                        commentsTotal: 4,
                        customField  : 'preserved-in-memory'
                    },
                    '7000': {
                        state        : 'CLOSED',
                        path         : 'neo/archive/issues/v14.2.0/chunk-1/issue-7000.md',
                        closedAt     : '2026-08-01T00:00:00Z',
                        updatedAt    : '2026-08-02T00:00:00Z',
                        contentHash  : 'hash-archived-7000',
                        milestone    : '14.2.0',
                        commentsTotal: 1
                    },
                    '8000': {
                        state        : 'OPEN',
                        path         : 'neo-agent-brain/issues/chunk-2/issue-8000.md',
                        closedAt     : null,
                        updatedAt    : '2026-09-05T00:00:00Z',
                        contentHash  : 'hash-foreign-8000',
                        milestone    : null,
                        commentsTotal: 0
                    }
                },
                discussions: {
                    '501': {
                        number     : 501,
                        path       : 'neo/discussions/chunk-4/discussion-501.md',
                        closed     : false,
                        closedAt   : null,
                        contentHash: 'hash-disc-501',
                        updatedAt  : '2026-09-02T00:00:00Z',
                        nodeId     : 'D_kwDO_501'
                    },
                    '502': {
                        number     : 502,
                        contentHash: 'hash-disc-502-pathless',
                        updatedAt  : '2026-08-01T00:00:00Z'
                    }
                },
                pulls: {
                    '901': {
                        state      : 'OPEN',
                        path       : 'neo/pulls/chunk-3/pr-901.md',
                        closedAt   : null,
                        mergedAt   : null,
                        milestone  : '14.4.0',
                        updatedAt  : '2026-09-03T00:00:00Z',
                        contentHash: 'hash-pr-901'
                    }
                },
                releases: {
                    'v14.3.0': {
                        publishedAt: '2026-10-01T00:00:00Z',
                        contentHash: 'hash-release'
                    }
                }
            };

            const first = MetadataManager.alignActivePaths(metadata, [
                {
                    type      : 'issues',
                    placements: [
                        {id: 25004, filePath: path.join(corpusRoot, 'neo', 'issues', 'chunk-1', 'issue-25004.md')},
                        {id: 7000,  filePath: path.join(corpusRoot, 'neo', 'issues', 'chunk-1', 'issue-7000.md')},
                        {id: 8000,  filePath: path.join(corpusRoot, 'neo', 'issues', 'chunk-1', 'issue-8000.md')},
                        {id: 9999,  filePath: path.join(corpusRoot, 'neo-agent-brain', 'issues', 'chunk-1', 'issue-9999.md')}
                    ]
                },
                {
                    type      : 'discussions',
                    placements: [
                        {id: 501, filePath: path.join(corpusRoot, 'neo', 'discussions', 'chunk-1', 'discussion-501.md')},
                        {id: 502, filePath: path.join(corpusRoot, 'neo', 'discussions', 'chunk-1', 'discussion-502.md')}
                    ]
                },
                {
                    type      : 'pulls',
                    placements: [
                        {id: 901, filePath: path.join(corpusRoot, 'neo', 'pulls', 'chunk-1', 'pr-901.md')},
                        {id: 902, filePath: path.join(corpusRoot, 'neo', 'pulls', 'chunk-1', 'pr-902.md')}
                    ]
                }
            ]);

            expect(first).toEqual({aligned: 3, byType: {issues: 1, pulls: 1, discussions: 1}});
            expect(metadata.issues['25004']).toEqual({
                state        : 'OPEN',
                path         : 'neo/issues/chunk-1/issue-25004.md',
                closedAt     : null,
                updatedAt    : '2026-09-01T00:00:00Z',
                contentHash  : 'hash-issue-25004',
                milestone    : '14.4.0',
                commentsTotal: 4,
                customField  : 'preserved-in-memory'
            });
            expect(metadata.issues['7000'].path).toBe('neo/archive/issues/v14.2.0/chunk-1/issue-7000.md');
            expect(metadata.issues['8000'].path).toBe('neo-agent-brain/issues/chunk-2/issue-8000.md');
            expect(metadata.discussions['501']).toEqual({
                number     : 501,
                path       : 'neo/discussions/chunk-1/discussion-501.md',
                closed     : false,
                closedAt   : null,
                contentHash: 'hash-disc-501',
                updatedAt  : '2026-09-02T00:00:00Z',
                nodeId     : 'D_kwDO_501'
            });
            expect(metadata.discussions['502'].path).toBeUndefined();
            expect(metadata.pulls['901']).toEqual({
                state      : 'OPEN',
                path       : 'neo/pulls/chunk-1/pr-901.md',
                closedAt   : null,
                mergedAt   : null,
                milestone  : '14.4.0',
                updatedAt  : '2026-09-03T00:00:00Z',
                contentHash: 'hash-pr-901'
            });
            expect(metadata.pulls['902']).toBeUndefined();
            expect(metadata.releases['v14.3.0']).toEqual({
                publishedAt: '2026-10-01T00:00:00Z',
                contentHash: 'hash-release'
            });

            // Replaying the same placements reports zero changes.
            const second = MetadataManager.alignActivePaths(metadata, [
                {type: 'issues',      placements: [{id: 25004, filePath: path.join(corpusRoot, 'neo', 'issues', 'chunk-1', 'issue-25004.md')}]},
                {type: 'discussions', placements: [{id: 501,   filePath: path.join(corpusRoot, 'neo', 'discussions', 'chunk-1', 'discussion-501.md')}]},
                {type: 'pulls',       placements: [{id: 901,   filePath: path.join(corpusRoot, 'neo', 'pulls', 'chunk-1', 'pr-901.md')}]}
            ]);

            expect(second).toEqual({aligned: 0, byType: {issues: 0, pulls: 0, discussions: 0}});
        } finally {
            restoreScope();
        }
    });

    test('save() skips identical rewrites without touching disk', async () => {
        const metadata = {
            lastSync           : '2026-06-01T00:00:00Z',
            releasesLastFetched: '2026-06-01T00:00:00Z',
            issues             : {
                '10': {
                    state        : 'OPEN',
                    path         : 'neo/issues/chunk-1/issue-10.md',
                    closedAt     : null,
                    updatedAt    : '2026-06-01T00:00:00Z',
                    contentHash  : 'hash-10',
                    milestone    : null,
                    commentsTotal: 0
                }
            },
            releases   : {},
            pulls      : {},
            discussions: {}
        };

        await MetadataManager.save(metadata);

        const
            past          = new Date('2026-01-01T00:00:00Z'),
            beforeContent = await fs.readFile(testMetadataFile, 'utf-8');

        await fs.utimes(testMetadataFile, past, past);
        await MetadataManager.save(metadata);

        const afterStat = await fs.stat(testMetadataFile);

        expect(afterStat.mtimeMs).toBe(past.getTime());
        expect(await fs.readFile(testMetadataFile, 'utf-8')).toBe(beforeContent);
    });
});
