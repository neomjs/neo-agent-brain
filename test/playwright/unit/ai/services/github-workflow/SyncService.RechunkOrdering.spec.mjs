import {setup} from '../../../../setup.mjs';

const appName = 'SyncServiceRechunkOrderingTest';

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
import fs                          from 'fs';
import fsp                         from 'fs/promises';
import os                          from 'os';
import path                        from 'path';
import {fileURLToPath}             from 'url';
import Neo                         from 'neo.mjs/src/Neo.mjs';
import * as core                   from 'neo.mjs/src/core/_export.mjs';
import {findSharedConfigMutations} from '../../../../../../ai/scripts/lint/check-aiconfig-test-mutation.mjs';
import {snapshotAiConfig}          from '../../services/memory-core/util.mjs';

/**
 * The ordinal-100 re-chunk pass, ordered before the emitter's aggregate verdict.
 *
 * The property: the corpus WRITER carries the re-chunk pass, so every reader of the corpus reads an
 * already-canonical layout instead of repairing one it never wrote. Position-dependent chunking
 * drifts whenever a delta sync re-places only the items it touched, so the pass is idempotent and
 * belongs with the writer. It must run before the aggregate verdict: facets persist as they complete
 * and the verdict throws when any facet failed, so a pass placed after it would leave the facets that
 * did advance in a drifted layout on exactly the runs that most need it.
 *
 * Why this is a SOURCE-ordering assertion and not a behavioural one. `reconcileActiveChunks` is a
 * DEFAULT ESM import and the call site reads that module binding directly. Module bindings are
 * immutable from outside, so there is nothing a test can reassign in order to observe the call — the
 * seam a behavioural arm needs does not exist without a loader hook this runner does not provide.
 * Source-ordering is therefore the strongest instrument available here, not the cheaper one. If the
 * emitter ever takes the pass as an injected collaborator, rewrite this behaviourally.
 *
 * Two deliberate choices about what it may pin:
 *
 * - No TOTAL over `await reconcileActiveChunks(`. A total is satisfied by three calls that re-chunk
 *   the same facet three times and leave another unchunked, and it fails on a legitimately added
 *   facet while saying nothing about the property. The assertion is keyed by facet instead.
 * - The last arm reads the call sites out of the source rather than off a name list, so a facet this
 *   spec has never heard of still cannot be re-chunked after the verdict.
 *
 * Every arm is scoped to `emitGeneratedContent`'s own body. The claim is about the pass this method
 * performs before it rules on its facets; a re-chunk in some other method is a different question,
 * and a whole-file assertion would answer it wrongly by failing on one.
 */

const
    root       = process.cwd(),
    sourcePath = 'ai/services/github-workflow/SyncService.mjs',
    // The chunked corpus types the ordinal-100 pass covers. `releases` is a facet of the emitter's
    // own accounting but not of this pass — the two vocabularies are not the same set, and keying
    // this list off the emitter's `facet(...)` names would conflate them.
    corpusFacets = ['pulls', 'issues', 'discussions'],
    // A class member at exactly one indent level: `async name(`, `name(`, `#name(`, `get name(`.
    memberPattern = /^ {4}(?:static\s+)?(?:async\s+|get\s+|set\s+)?[#\w$]+\s*\(/;

/**
 * @summary Returns the body lines of `emitGeneratedContent`, as `{index, line}` entries.
 * @param {String[]} lines Emitter source split on newlines.
 * @returns {Object[]} The method's own lines, carrying their absolute source line index.
 */
function emitterBody(lines) {
    const start = lines.findIndex(line => /^ {4}async emitGeneratedContent\(/.test(line));

    if (start === -1) {
        return []
    }

    const after = lines.findIndex((line, index) => index > start && memberPattern.test(line));

    return lines
        .slice(start, after === -1 ? lines.length : after)
        .map((line, offset) => ({index: start + offset, line}))
}

test.describe('SyncService — the corpus re-chunk precedes the aggregate verdict (#298)', () => {
    const
        lines   = fs.readFileSync(path.join(root, sourcePath), 'utf8').split('\n'),
        body    = emitterBody(lines),
        verdict = body.find(entry => /const failedFacets = outcomes\.filter\(/.test(entry.line));

    test('the emitter rules on its facets at all — the anchor every ordering below is measured against', () => {
        // Non-vacuity, twice over: an unfound method body makes every `for` loop below iterate nothing
        // and pass, and an absent verdict would leave the ordering measured against nothing.
        expect(body.length, `${sourcePath}: emitGeneratedContent's body must be locatable`)
            .toBeGreaterThan(0);

        expect(verdict, `${sourcePath}: the aggregate verdict is the ordering anchor and must exist`).toBeTruthy()
    });

    test('each corpus facet is re-chunked exactly once, and before the verdict', () => {
        for (const facet of corpusFacets) {
            const calls = body.filter(entry =>
                new RegExp(`await reconcileActiveChunks\\([^)]*type:\\s*'${facet}'`).test(entry.line));

            // Exactly one: a dropped facet leaves its corpus non-canonical for every downstream
            // reader, and a duplicated one is dead work that hides which call site is load-bearing.
            expect(calls.length, `${sourcePath}: facet "${facet}" must be re-chunked exactly once`).toBe(1);

            expect(calls[0].index,
                `${sourcePath}: facet "${facet}" is re-chunked at line ${calls[0].index + 1}, after the ` +
                'verdict — a failed facet would leave the facets that advanced in a drifted layout')
                .toBeLessThan(verdict.index)
        }
    });

    test('no re-chunk call of any facet sits after the verdict', () => {
        // Read off the source rather than off `corpusFacets`, so a facet added later — one this spec
        // does not know by name — still cannot be re-chunked too late. This is the clause that keeps
        // the arm honest as the corpus grows, in place of a pinned total.
        const calls = body.filter(entry => /await reconcileActiveChunks\(/.test(entry.line));

        expect(calls.length, `${sourcePath}: the emitter must carry the re-chunk pass`).toBeGreaterThan(0);

        for (const {index} of calls) {
            expect(index, `${sourcePath}: a reconcileActiveChunks call at line ${index + 1} runs after the verdict`)
                .toBeLessThan(verdict.index)
        }
    })
});

test.describe('SyncService — active chunk metadata path alignment', () => {
    test.describe.configure({mode: 'serial'});

    let aiConfig;
    let SyncService;
    let IssueSyncer;
    let ReleaseNotesSyncer;
    let DiscussionSyncer;
    let PullRequestSyncer;
    let MetadataManager;
    let restoreAiConfig;
    let tempRoot;

    let originalReconcileClosedIssues;
    let originalPullFromGitHub;
    let originalReconcileIssueIndex;
    let originalFetchReleases;
    let originalSyncNotes;
    let originalReleases;
    let originalSortedReleases;
    let originalSyncDiscussions;
    let originalReconcileClosedPulls;
    let originalSyncPullRequests;
    let originalRepairPullDuplicates;
    let originalReconcilePullIndex;
    let originalVerifyPullIntegrity;
    let originalSaveMetadata;

    const writeFile = async (filePath, body) => {
        await fsp.mkdir(path.dirname(filePath), {recursive: true});
        await fsp.writeFile(filePath, body, 'utf8');
    };

    const readJson = async filePath => JSON.parse(await fsp.readFile(filePath, 'utf8'));

    test.beforeAll(async () => {
        aiConfig           = (await import('../../../../../../ai/mcp/server/github-workflow/config.template.mjs')).default;
        SyncService        = (await import('../../../../../../ai/services/github-workflow/SyncService.mjs')).default;
        IssueSyncer        = (await import('../../../../../../ai/services/github-workflow/sync/IssueSyncer.mjs')).default;
        ReleaseNotesSyncer = (await import('../../../../../../ai/services/github-workflow/sync/ReleaseNotesSyncer.mjs')).default;
        DiscussionSyncer   = (await import('../../../../../../ai/services/github-workflow/sync/DiscussionSyncer.mjs')).default;
        PullRequestSyncer  = (await import('../../../../../../ai/services/github-workflow/sync/PullRequestSyncer.mjs')).default;
        MetadataManager    = (await import('../../../../../../ai/services/github-workflow/sync/MetadataManager.mjs')).default;
    });

    test.beforeEach(async () => {
        tempRoot = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), 'neo-rechunk-meta-'));

        originalReconcileClosedIssues = IssueSyncer.reconcileClosedIssueLocations;
        originalPullFromGitHub        = IssueSyncer.pullFromGitHub;
        originalReconcileIssueIndex   = IssueSyncer.reconcileIssueIndex;
        originalFetchReleases         = ReleaseNotesSyncer.fetchAndCacheReleases;
        originalSyncNotes             = ReleaseNotesSyncer.syncNotes;
        originalReleases              = ReleaseNotesSyncer.releases;
        originalSortedReleases        = ReleaseNotesSyncer.sortedReleases;
        originalSyncDiscussions       = DiscussionSyncer.syncDiscussions;
        originalReconcileClosedPulls  = PullRequestSyncer.reconcileClosedPullRequestLocations;
        originalSyncPullRequests      = PullRequestSyncer.syncPullRequests;
        originalRepairPullDuplicates  = PullRequestSyncer.repairDuplicateArtifacts;
        originalReconcilePullIndex    = PullRequestSyncer.reconcilePullRequestIndex;
        originalVerifyPullIntegrity   = PullRequestSyncer.verifyCorpusIntegrity;
        originalSaveMetadata          = MetadataManager.save;

        ReleaseNotesSyncer.releases       = {'v14.3.0': {publishedAt: '2026-10-01T00:00:00Z', contentHash: 'hash-rel-143'}};
        ReleaseNotesSyncer.sortedReleases = [{tagName: 'v14.3.0', publishedAt: '2026-10-01T00:00:00Z'}];

        ReleaseNotesSyncer.fetchAndCacheReleases = async () => {};
        ReleaseNotesSyncer.syncNotes             = async () => ({count: 0});
        IssueSyncer.reconcileClosedIssueLocations = async () => ({count: 0, issues: [], indexed: 0, collisions: []});
        IssueSyncer.pullFromGitHub = async metadata => ({
            newMetadata: {issues: {...metadata.issues}, lastSync: metadata.lastSync},
            stats      : {pulled: {count: 0, created: 0, updated: 0, moved: 0, issues: []}, dropped: {count: 0, issues: []}}
        });
        IssueSyncer.reconcileIssueIndex = async () => ({reindexed: 0, unchanged: 0, removed: 0, skippedAmbiguous: []});
        DiscussionSyncer.syncDiscussions = async () => ({count: 0, synced: [], deleted: []});
        PullRequestSyncer.reconcileClosedPullRequestLocations = async () => ({count: 0, pullRequests: [], indexed: 0});
        PullRequestSyncer.syncPullRequests                    = async () => ({count: 0, synced: []});
        PullRequestSyncer.repairDuplicateArtifacts            = async () => ({repaired: [], removed: 0, failed: []});
        PullRequestSyncer.reconcilePullRequestIndex           = async () => ({reindexed: 0, unchanged: 0, removed: 0, skippedAmbiguous: []});
        PullRequestSyncer.verifyCorpusIntegrity               = async () => ({
            ok                      : true,
            staleIndexEntries       : [],
            inconsistentIndexEntries: [],
            duplicateIndexEntryIds  : [],
            unindexedIds            : [],
            identicalDuplicateIds   : [],
            divergentDuplicateIds   : []
        });

        restoreAiConfig = snapshotAiConfig(aiConfig, {
            'repo'                         : 'neo',
            'issueSync.contentRootOverride': tempRoot
        });
    });

    test.afterEach(async () => {
        restoreAiConfig?.();

        IssueSyncer.reconcileClosedIssueLocations             = originalReconcileClosedIssues;
        IssueSyncer.pullFromGitHub                            = originalPullFromGitHub;
        IssueSyncer.reconcileIssueIndex                       = originalReconcileIssueIndex;
        ReleaseNotesSyncer.fetchAndCacheReleases              = originalFetchReleases;
        ReleaseNotesSyncer.syncNotes                          = originalSyncNotes;
        ReleaseNotesSyncer.releases                           = originalReleases;
        ReleaseNotesSyncer.sortedReleases                     = originalSortedReleases;
        DiscussionSyncer.syncDiscussions                      = originalSyncDiscussions;
        PullRequestSyncer.reconcileClosedPullRequestLocations = originalReconcileClosedPulls;
        PullRequestSyncer.syncPullRequests                    = originalSyncPullRequests;
        PullRequestSyncer.repairDuplicateArtifacts            = originalRepairPullDuplicates;
        PullRequestSyncer.reconcilePullRequestIndex           = originalReconcilePullIndex;
        PullRequestSyncer.verifyCorpusIntegrity               = originalVerifyPullIntegrity;
        MetadataManager.save                                  = originalSaveMetadata;

        await fsp.rm(tempRoot, {recursive: true, force: true});
    });

    test('spec isolates config via snapshotAiConfig with zero shared config mutations (ADR-0019 §4 B4)', async () => {
        const source = await fsp.readFile(fileURLToPath(import.meta.url), 'utf8');

        expect(findSharedConfigMutations(source)).toEqual([]);
    });

    test('a fresh fetch repairs missing unchanged PR and discussion files once, in both tiers', async () => {
        const {default: graphql} = await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs'),
              originalQuery      = graphql.query,
              lookups            = [],
              pageInfo           = {hasNextPage: false, endCursor: null},
              timestamp          = '2026-09-01T00:00:00Z',
              item               = (number, closed) => ({
                  number, title: 'Mirror ' + number, body: 'Content ' + number, author: {login: 'fixture'},
                  createdAt: timestamp, updatedAt: timestamp, closedAt: closed ? timestamp : null,
                  comments : {nodes: [], totalCount: 0, pageInfo}
              }),
              discussions        = [false, true].map((closed, i) => ({
                  ...item(501 + i, closed), closed, id: 'D_' + i, category: {name: 'General'}
              })),
              pulls              = [false, true].map((closed, i) => ({
                  ...item(901 + i, closed), state: closed ? 'CLOSED' : 'OPEN',
                  baseRefName: 'dev', headRefName: 'feature', reviews: {nodes: []},
                  mergedAt   : null, url: `https://github.com/neomjs/neo/pull/${901 + i}`
              }));

        DiscussionSyncer.syncDiscussions             = originalSyncDiscussions;
        PullRequestSyncer.syncPullRequests           = originalSyncPullRequests;
        PullRequestSyncer.reconcilePullRequestIndex  = originalReconcilePullIndex;
        PullRequestSyncer.verifyCorpusIntegrity      = originalVerifyPullIntegrity;
        graphql.query = async query => {
            lookups.push(query);
            if (query.includes('FetchDiscussionsForSync')) {
                return {repository: {discussions: {nodes: structuredClone(discussions), pageInfo}}};
            }
            if (query.includes('FetchPullRequestsForSync')) {
                return {repository: {pullRequests: {nodes: structuredClone(pulls), pageInfo}}};
            }
            throw new Error('Unexpected extra provider lookup');
        };

        try {
            const seed = await SyncService.emitConversationCorpus();
            expect(seed.discussionStats.synced).toEqual([501, 502]);
            expect(seed.pullStats2.synced).toEqual([901, 902]);

            const metadata = await MetadataManager.load(),
                  mirrors  = [];

            for (const [type, records] of [['discussions', discussions], ['pulls', pulls]]) {
                for (const {number, closedAt} of records) {
                    const relative = metadata[type][number].path,
                          file     = path.join(tempRoot, relative);

                    expect(relative.startsWith('neo/archive/')).toBe(Boolean(closedAt));
                    mirrors.push({type, number, relative, file, bytes: await fsp.readFile(file)});
                    await fsp.unlink(file);
                }
            }

            const repaired = await SyncService.emitConversationCorpus(),
                  reopened = await MetadataManager.load(),
                  index    = await readJson(path.join(tempRoot, '_index.json')),
                  past     = new Date('2026-01-01T00:00:00Z');

            expect(repaired.discussionStats.synced).toEqual([501, 502]);
            expect(repaired.pullStats2.synced).toEqual([901, 902]);
            for (const {type, number, relative, file, bytes} of mirrors) {
                expect(await fsp.readFile(file)).toEqual(bytes);
                expect(reopened[type][number]).toEqual(metadata[type][number]);
                expect(index.filter(row => row.repoSlug === 'neo' && row.type === type && row.id === number)
                    .map(row => row.path)).toEqual([relative]);
                await fsp.utimes(file, past, past);
            }

            const replay = await SyncService.emitConversationCorpus();

            expect(lookups).toHaveLength(6);
            expect(replay.discussionStats.synced).toEqual([]);
            expect(replay.pullStats2.synced).toEqual([]);
            for (const {file} of mirrors) expect((await fsp.stat(file)).mtimeMs).toBe(past.getTime());
        } finally {
            graphql.query = originalQuery;
        }
    });

    test('moves an untouched survivor across a chunk boundary and aligns file, index, and reopened metadata without touching peer origins or sealed archives', async () => {
        const
            neoOrigin      = path.join(tempRoot, 'neo'),
            peerOrigin     = path.join(tempRoot, 'neo-agent-brain'),
            archivedTarget = path.join(neoOrigin, 'archive', 'issues', 'v14.3.0', 'chunk-1', 'issue-1.md'),
            sealedArchive  = path.join(neoOrigin, 'archive', 'issues', 'v14.2.0', 'chunk-1', 'issue-7000.md'),
            peerSurvivor   = path.join(peerOrigin, 'issues', 'chunk-2', 'issue-25004.md'),
            peerMetaFile   = path.join(peerOrigin, '.sync-metadata.json'),
            neoMetaFile    = path.join(neoOrigin, '.sync-metadata.json'),
            indexFile      = path.join(tempRoot, '_index.json');

        // 100 active issues in chunk-1 (1..100) + untouched survivor 25004 in chunk-2.
        await Promise.all(Array.from({length: 100}, (_, index) => {
            const id = index + 1;
            return writeFile(
                path.join(neoOrigin, 'issues', 'chunk-1', `issue-${id}.md`),
                `---\nid: ${id}\nupdatedAt: '2026-09-01T00:00:00Z'\n---\nissue ${id}\n`
            );
        }));
        await writeFile(
            path.join(neoOrigin, 'issues', 'chunk-2', 'issue-25004.md'),
            "---\nid: 25004\nupdatedAt: '2026-09-01T00:00:00Z'\n---\nuntouched survivor\n"
        );
        await writeFile(sealedArchive, "---\nid: 7000\nupdatedAt: '2026-08-01T00:00:00Z'\n---\nsealed archive control\n");
        await writeFile(peerSurvivor, "---\nid: 25004\nupdatedAt: '2026-09-01T00:00:00Z'\n---\npeer origin equal id\n");

        const initialNeoMetadata = {
            lastSync           : '2026-10-01T00:00:00Z',
            releasesLastFetched: '2026-10-01T00:00:00Z',
            issues             : {
                '1': {
                    state        : 'CLOSED',
                    path         : 'neo/issues/chunk-1/issue-1.md',
                    closedAt     : '2026-09-20T00:00:00Z',
                    updatedAt    : '2026-09-20T00:00:00Z',
                    contentHash  : 'hash-issue-1',
                    milestone    : '14.3.0',
                    commentsTotal: 2
                },
                '25004': {
                    state        : 'OPEN',
                    path         : 'neo/issues/chunk-2/issue-25004.md',
                    closedAt     : null,
                    updatedAt    : '2026-09-01T00:00:00Z',
                    contentHash  : 'hash-survivor-25004',
                    milestone    : '14.4.0',
                    commentsTotal: 5
                },
                '7000': {
                    state        : 'CLOSED',
                    path         : 'neo/archive/issues/v14.2.0/chunk-1/issue-7000.md',
                    closedAt     : '2026-08-01T00:00:00Z',
                    updatedAt    : '2026-08-01T00:00:00Z',
                    contentHash  : 'hash-sealed-7000',
                    milestone    : '14.2.0',
                    commentsTotal: 1
                }
            },
            releases   : {'v14.3.0': {publishedAt: '2026-10-01T00:00:00Z', contentHash: 'hash-rel-143'}},
            pulls      : {},
            discussions: {}
        };

        const initialPeerMetadata = {
            lastSync           : '2026-10-01T00:00:00Z',
            releasesLastFetched: '2026-10-01T00:00:00Z',
            issues             : {
                '25004': {
                    state        : 'OPEN',
                    path         : 'neo-agent-brain/issues/chunk-2/issue-25004.md',
                    closedAt     : null,
                    updatedAt    : '2026-09-01T00:00:00Z',
                    contentHash  : 'hash-peer-25004',
                    milestone    : null,
                    commentsTotal: 0
                }
            },
            releases   : {},
            pulls      : {},
            discussions: {}
        };

        await writeFile(neoMetaFile, JSON.stringify(initialNeoMetadata, null, 2));
        await writeFile(peerMetaFile, JSON.stringify(initialPeerMetadata, null, 2));
        await writeFile(indexFile, `${JSON.stringify([
            {repoSlug: 'neo',             type: 'issues', id: 7000,  version: 'v14.2.0', chunkNumber: 1, path: 'neo/archive/issues/v14.2.0/chunk-1/issue-7000.md'},
            {repoSlug: 'neo',             type: 'issues', id: 25004, version: null,      chunkNumber: 2, path: 'neo/issues/chunk-2/issue-25004.md'},
            {repoSlug: 'neo-agent-brain', type: 'issues', id: 25004, version: null,      chunkNumber: 2, path: 'neo-agent-brain/issues/chunk-2/issue-25004.md'}
        ], null, 2)}\n`);

        const peerMetaBefore = await fsp.readFile(peerMetaFile, 'utf8');

        // Archiving the first entry leaves 100 active items (2..100 + 25004), shifting untouched
        // survivor 25004 across the ordinal-100 boundary from chunk-2 into chunk-1.
        IssueSyncer.reconcileClosedIssueLocations = async metadata => {
            await fsp.mkdir(path.dirname(archivedTarget), {recursive: true});
            await fsp.rename(path.join(neoOrigin, 'issues', 'chunk-1', 'issue-1.md'), archivedTarget);
            metadata.issues['1'].path = 'neo/archive/issues/v14.3.0/chunk-1/issue-1.md';
            return {count: 1, issues: [1], indexed: 0, collisions: []};
        };

        const result = await SyncService.emitConversationCorpus();

        expect(result.facetOutcomes.every(outcome => outcome.advanced)).toBe(true);

        // 1. File moved from chunk-2 to chunk-1 and emptied chunk-2 was pruned.
        await expect(fsp.readFile(path.join(neoOrigin, 'issues', 'chunk-1', 'issue-25004.md'), 'utf8'))
            .resolves.toContain('untouched survivor');
        expect(fs.existsSync(path.join(neoOrigin, 'issues', 'chunk-2', 'issue-25004.md'))).toBe(false);
        expect(fs.existsSync(path.join(neoOrigin, 'issues', 'chunk-2'))).toBe(false);

        // 2. Index and reopened persisted metadata agree with the final disk location.
        const
            reopenedNeoMeta = await readJson(neoMetaFile),
            index           = await readJson(indexFile);

        expect(reopenedNeoMeta.issues['25004']).toEqual({
            state        : 'OPEN',
            path         : 'neo/issues/chunk-1/issue-25004.md',
            closedAt     : null,
            updatedAt    : '2026-09-01T00:00:00Z',
            contentHash  : 'hash-survivor-25004',
            milestone    : '14.4.0',
            commentsTotal: 5
        });
        expect(index).toContainEqual({
            repoSlug   : 'neo',
            type       : 'issues',
            id         : 25004,
            version    : null,
            chunkNumber: 1,
            path       : 'neo/issues/chunk-1/issue-25004.md'
        });

        // 3. Equal-number peer origin and sealed archive controls remain completely untouched.
        await expect(fsp.readFile(peerSurvivor, 'utf8')).resolves.toContain('peer origin equal id');
        expect(await fsp.readFile(peerMetaFile, 'utf8')).toBe(peerMetaBefore);
        expect(index).toContainEqual({
            repoSlug   : 'neo-agent-brain',
            type       : 'issues',
            id         : 25004,
            version    : null,
            chunkNumber: 2,
            path       : 'neo-agent-brain/issues/chunk-2/issue-25004.md'
        });

        await expect(fsp.readFile(sealedArchive, 'utf8')).resolves.toContain('sealed archive control');
        expect(reopenedNeoMeta.issues['7000']).toEqual(initialNeoMetadata.issues['7000']);
        expect(index).toContainEqual({
            repoSlug   : 'neo',
            type       : 'issues',
            id         : 7000,
            version    : 'v14.2.0',
            chunkNumber: 1,
            path       : 'neo/archive/issues/v14.2.0/chunk-1/issue-7000.md'
        });
    });

    test('heals stale active paths across issues, discussions, and pulls on an empty delta with zero moves, preserves missing pull rows and metadata fields, and replays without churn', async () => {
        const
            neoOrigin   = path.join(tempRoot, 'neo'),
            neoMetaFile = path.join(neoOrigin, '.sync-metadata.json'),
            indexFile   = path.join(tempRoot, '_index.json');

        // Files are already at their canonical chunk-1 paths (zero moves needed).
        await writeFile(path.join(neoOrigin, 'issues', 'chunk-1', 'issue-25004.md'), "---\nid: 25004\n---\nissue\n");
        await writeFile(path.join(neoOrigin, 'discussions', 'chunk-1', 'discussion-501.md'), "---\nid: 501\n---\ndiscussion\n");
        await writeFile(path.join(neoOrigin, 'pulls', 'chunk-1', 'pr-901.md'), "---\nid: 901\n---\npull 901\n");
        await writeFile(path.join(neoOrigin, 'pulls', 'chunk-1', 'pr-902.md'), "---\nid: 902\n---\npull 902 uncached\n");

        // Pre-existing displaced metadata paths across all three conversation facets.
        await writeFile(neoMetaFile, JSON.stringify({
            lastSync           : '2026-10-01T00:00:00Z',
            releasesLastFetched: '2026-10-01T00:00:00Z',
            issues             : {
                '25004': {
                    state        : 'OPEN',
                    path         : 'neo/issues/chunk-7/issue-25004.md',
                    closedAt     : null,
                    updatedAt    : '2026-09-01T10:00:00Z',
                    contentHash  : 'hash-issue-25004',
                    milestone    : '14.4.0',
                    commentsTotal: 7
                }
            },
            discussions: {
                '501': {
                    number     : 501,
                    path       : 'neo/discussions/chunk-4/discussion-501.md',
                    closed     : false,
                    closedAt   : null,
                    contentHash: 'hash-disc-501',
                    updatedAt  : '2026-09-02T11:00:00Z',
                    nodeId     : 'D_kwDO_501'
                },
                '502': {
                    number     : 502,
                    contentHash: 'hash-disc-502-legacy',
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
                    updatedAt  : '2026-09-03T12:00:00Z',
                    contentHash: 'hash-pr-901'
                }
            },
            releases: {
                'v14.3.0': {
                    publishedAt: '2026-10-01T00:00:00Z',
                    contentHash: 'hash-rel-143'
                }
            }
        }, null, 2));

        // Run 1: empty delta + zero file moves heals every displaced active row.
        await SyncService.emitGeneratedContent();

        const healed = await readJson(neoMetaFile);

        expect(healed.issues['25004']).toEqual({
            state        : 'OPEN',
            path         : 'neo/issues/chunk-1/issue-25004.md',
            closedAt     : null,
            updatedAt    : '2026-09-01T10:00:00Z',
            contentHash  : 'hash-issue-25004',
            milestone    : '14.4.0',
            commentsTotal: 7
        });
        expect(healed.discussions['501']).toEqual({
            number     : 501,
            path       : 'neo/discussions/chunk-1/discussion-501.md',
            closed     : false,
            closedAt   : null,
            contentHash: 'hash-disc-501',
            updatedAt  : '2026-09-02T11:00:00Z',
            nodeId     : 'D_kwDO_501'
        });
        expect(healed.discussions['502']).toEqual({
            number     : 502,
            contentHash: 'hash-disc-502-legacy',
            updatedAt  : '2026-08-01T00:00:00Z'
        });
        expect(healed.pulls['901']).toEqual({
            state      : 'OPEN',
            path       : 'neo/pulls/chunk-1/pr-901.md',
            closedAt   : null,
            mergedAt   : null,
            milestone  : '14.4.0',
            updatedAt  : '2026-09-03T12:00:00Z',
            contentHash: 'hash-pr-901'
        });
        expect(healed.pulls['902']).toBeUndefined();
        expect(healed.releases['v14.3.0']).toEqual({
            publishedAt: '2026-10-01T00:00:00Z',
            contentHash: 'hash-rel-143'
        });

        // Run 2 (replay): even with fresh sync timestamps, outputs stay byte-identical and
        // `.sync-metadata.json` sees zero dirty rewrites.
        IssueSyncer.pullFromGitHub = async metadata => ({
            newMetadata: {issues: {...metadata.issues}, lastSync: new Date().toISOString()},
            stats      : {pulled: {count: 0, created: 0, updated: 0, moved: 0, issues: []}, dropped: {count: 0, issues: []}}
        });

        const
            past                = new Date('2026-01-01T00:00:00Z'),
            beforeMetadataBytes = await fsp.readFile(neoMetaFile, 'utf8'),
            beforeIndexBytes    = await fsp.readFile(indexFile, 'utf8');

        await fsp.utimes(neoMetaFile, past, past);

        await SyncService.emitGeneratedContent();

        const afterMetadataStat = await fsp.stat(neoMetaFile);

        expect(afterMetadataStat.mtimeMs).toBe(past.getTime());
        expect(await fsp.readFile(neoMetaFile, 'utf8')).toBe(beforeMetadataBytes);
        expect(await fsp.readFile(indexFile, 'utf8')).toBe(beforeIndexBytes);
    });

    test('a failed facet does not advance, re-chunk, or rewrite _index.json, while an advanced sibling still aligns', async () => {
        const
            neoOrigin   = path.join(tempRoot, 'neo'),
            neoMetaFile = path.join(neoOrigin, '.sync-metadata.json'),
            indexFile   = path.join(tempRoot, '_index.json');

        await writeFile(path.join(neoOrigin, 'issues', 'chunk-7', 'issue-25004.md'), "---\nid: 25004\n---\nissue\n");
        await writeFile(path.join(neoOrigin, 'pulls', 'chunk-3', 'pr-901.md'), "---\nid: 901\n---\npull 901\n");
        await writeFile(path.join(neoOrigin, 'pulls', 'chunk-1', 'pr-902.md'), "---\nid: 902\n---\npull 902\n");

        await writeFile(neoMetaFile, JSON.stringify({
            lastSync           : '2026-10-01T00:00:00Z',
            releasesLastFetched: '2026-10-01T00:00:00Z',
            issues             : {
                '25004': {
                    state        : 'OPEN',
                    path         : 'neo/issues/chunk-7/issue-25004.md',
                    closedAt     : null,
                    updatedAt    : '2026-09-01T00:00:00Z',
                    contentHash  : 'hash-issue-25004',
                    milestone    : null,
                    commentsTotal: 0
                }
            },
            discussions: {},
            pulls      : {
                '901': {
                    state      : 'OPEN',
                    path       : 'neo/pulls/chunk-3/pr-901.md',
                    closedAt   : null,
                    mergedAt   : null,
                    milestone  : null,
                    updatedAt  : '2026-09-03T00:00:00Z',
                    contentHash: 'PRE-EXISTING'
                }
            },
            releases: {'v14.3.0': {publishedAt: '2026-10-01T00:00:00Z', contentHash: 'hash-rel-143'}}
        }, null, 2));

        // Pull facet mutates metadata and then fails its integrity verdict.
        PullRequestSyncer.syncPullRequests = async metadata => {
            metadata.pulls['902'] = {
                state      : 'OPEN',
                path       : 'neo/pulls/chunk-1/pr-902.md',
                closedAt   : null,
                mergedAt   : null,
                milestone  : null,
                updatedAt  : '2026-10-02T00:00:00Z',
                contentHash: 'SHOULD-NOT-PERSIST'
            };
            return {count: 1, synced: [902]};
        };
        PullRequestSyncer.verifyCorpusIntegrity = async () => ({
            ok                      : false,
            staleIndexEntries       : [{id: 902}],
            inconsistentIndexEntries: [],
            duplicateIndexEntryIds  : [],
            unindexedIds            : [],
            identicalDuplicateIds   : [],
            divergentDuplicateIds   : []
        });

        await expect(SyncService.emitConversationCorpus())
            .rejects.toThrow(/1 of 5 sync facets did not advance: pulls \(/);

        const
            persisted = await readJson(neoMetaFile),
            index     = await readJson(indexFile);

        // Advanced issues facet re-chunked on disk, indexed in _index.json, and aligned in metadata.
        expect(fs.existsSync(path.join(neoOrigin, 'issues', 'chunk-1', 'issue-25004.md'))).toBe(true);
        expect(fs.existsSync(path.join(neoOrigin, 'issues', 'chunk-7', 'issue-25004.md'))).toBe(false);
        expect(persisted.issues['25004'].path).toBe('neo/issues/chunk-1/issue-25004.md');
        expect(index.filter(row => row.repoSlug === 'neo' && row.type === 'issues' && row.id === 25004)
            .map(row => row.path)).toEqual(['neo/issues/chunk-1/issue-25004.md']);

        // Failed pulls facet kept its rolled-back metadata AND did not relocate files or rewrite _index.json.
        expect(fs.existsSync(path.join(neoOrigin, 'pulls', 'chunk-3', 'pr-901.md'))).toBe(true);
        expect(fs.existsSync(path.join(neoOrigin, 'pulls', 'chunk-1', 'pr-901.md'))).toBe(false);
        expect(index.filter(row => row.repoSlug === 'neo' && row.type === 'pulls')).toEqual([]);
        expect(persisted.pulls['902']).toBeUndefined();
        expect(persisted.pulls['901']).toEqual({
            state      : 'OPEN',
            path       : 'neo/pulls/chunk-3/pr-901.md',
            closedAt   : null,
            mergedAt   : null,
            milestone  : null,
            updatedAt  : '2026-09-03T00:00:00Z',
            contentHash: 'PRE-EXISTING'
        });
    });

    test('a metadata persistence failure during post-rechunk alignment rejects publication and persists no partial repair', async () => {
        const
            neoOrigin   = path.join(tempRoot, 'neo'),
            neoMetaFile = path.join(neoOrigin, '.sync-metadata.json');

        await writeFile(path.join(neoOrigin, 'issues', 'chunk-2', 'issue-25004.md'), "---\nid: 25004\n---\nissue\n");
        await writeFile(path.join(neoOrigin, 'discussions', 'chunk-1', 'discussion-501.md'), "---\nid: 501\n---\ndiscussion\n");

        const initialMetadata = {
            lastSync           : '2026-10-01T00:00:00Z',
            releasesLastFetched: '2026-10-01T00:00:00Z',
            issues             : {
                '25004': {
                    state        : 'OPEN',
                    path         : 'neo/issues/chunk-2/issue-25004.md',
                    closedAt     : null,
                    updatedAt    : '2026-09-01T00:00:00Z',
                    contentHash  : 'hash-issue-25004',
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
                }
            },
            pulls   : {},
            releases: {'v14.3.0': {publishedAt: '2026-10-01T00:00:00Z', contentHash: 'hash-rel-143'}}
        };

        await writeFile(neoMetaFile, JSON.stringify(initialMetadata, null, 2));

        let saveCalls = 0;

        MetadataManager.save = async function(metadata) {
            saveCalls++;
            // The 5 facet saves precede the 6th post-rechunk alignment save.
            if (saveCalls === 6) {
                throw new Error('disk full during alignment save');
            }
            return originalSaveMetadata.call(this, metadata);
        };

        await expect(SyncService.emitConversationCorpus())
            .rejects.toThrow(/disk full during alignment save/);

        const persisted = await readJson(neoMetaFile);

        expect(persisted.issues['25004'].path).toBe('neo/issues/chunk-2/issue-25004.md');
        expect(persisted.discussions['501'].path).toBe('neo/discussions/chunk-4/discussion-501.md');
    });
});
