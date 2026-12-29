import {test, expect} from '@playwright/test';

import {
    DEFAULT_ORPHAN_VERSION_GAP,
    diffTenantChunks,
    diffTenantExtractionIdentity,
    diffTenantManifest,
    formatReconciliationDetail,
    resolveOrphanVersionGap
} from '../../../../../../ai/services/knowledge-base/helpers/kbReconciliationEngine.mjs';

/**
 * Phase 4B — `KbReconciliationEngine` coverage: the pure config-invalidation
 * reconciliation core of the KB reconciliation daemon.
 *
 * The module is dependency-free (no Neo class system, no I/O, no clock) — so this spec
 * needs no `setup()` harness; it imports the pure functions directly and exercises them
 * against fixture rows whose shape mirrors `KnowledgeBaseIngestionService.getTenantRows`
 * (`{id, metadata}`).
 *
 * Covers the Contract Ledger Evidence column for the engine row: stale-detection,
 * the version-gap partition, the `currentVersion: 0` no-op, and the missing-stamp skip.
 * The daemon I/O (poll loop, Chroma read, telemetry) is covered separately in
 * `KbReconciliationService.spec.mjs`.
 *
 * @see https://github.com/neomjs/neo/issues/11640
 * @see ai/services/knowledge-base/helpers/kbReconciliationEngine.mjs — the module under test.
 */

/** Builds a tenant Chroma row in the `getTenantRows` shape. `v` → `metadata.tenantConfigVersion`. */
const row = (id, v, metadata = {}) => ({
    id,
    metadata: {
        tenantConfigVersion: v,
        ingestedAt         : 1000,
        repoSlug           : 'repo-x',
        tenantId           : 'tenant-x',
        sourcePath         : 'src/' + id + '.js',
        ...metadata
    }
});

test.describe('KbReconciliationEngine — resolveOrphanVersionGap (#11640)', () => {
    test('returns a finite value at or above 1 unchanged', () => {
        expect(resolveOrphanVersionGap(1)).toBe(1);
        expect(resolveOrphanVersionGap(3)).toBe(3);
        expect(resolveOrphanVersionGap(2.5)).toBe(2.5);
    });

    test('degrades a sub-1 value to the default', () => {
        expect(resolveOrphanVersionGap(0)).toBe(DEFAULT_ORPHAN_VERSION_GAP);
        expect(resolveOrphanVersionGap(-4)).toBe(DEFAULT_ORPHAN_VERSION_GAP);
        expect(resolveOrphanVersionGap(0.5)).toBe(DEFAULT_ORPHAN_VERSION_GAP);
    });

    test('degrades a non-finite / non-numeric value to the default', () => {
        expect(resolveOrphanVersionGap(undefined)).toBe(DEFAULT_ORPHAN_VERSION_GAP);
        expect(resolveOrphanVersionGap(null)).toBe(DEFAULT_ORPHAN_VERSION_GAP);
        expect(resolveOrphanVersionGap(NaN)).toBe(DEFAULT_ORPHAN_VERSION_GAP);
        expect(resolveOrphanVersionGap(Infinity)).toBe(DEFAULT_ORPHAN_VERSION_GAP);
        expect(resolveOrphanVersionGap('2')).toBe(DEFAULT_ORPHAN_VERSION_GAP);
    });

    test('the default version-gap is 2 — one config epoch of grace', () => {
        expect(DEFAULT_ORPHAN_VERSION_GAP).toBe(2);
    });
});

test.describe('KbReconciliationEngine — diffTenantChunks (#11640)', () => {
    test('flags chunks below the current config version as config-stale orphans', () => {
        const rows = [row('a', 5), row('b', 4), row('c', 3), row('d', 1)];
        const diff = diffTenantChunks({rows, currentVersion: 5, orphanVersionGap: 2});

        // v5 is current → not stale; v4/v3/v1 are stale.
        expect(diff.staleCount).toBe(3);
        expect(diff.staleOrphans.map(o => o.id).sort()).toEqual(['b', 'c', 'd']);
    });

    test('computes versionGap = currentVersion - tenantConfigVersion per orphan', () => {
        const diff = diffTenantChunks({rows: [row('b', 4), row('d', 1)], currentVersion: 5, orphanVersionGap: 2});
        const gaps = Object.fromEntries(diff.staleOrphans.map(o => [o.id, o.versionGap]));

        expect(gaps).toEqual({b: 1, d: 4});
    });

    test('partitions actionable orphans by versionGap >= orphanVersionGap', () => {
        const rows = [row('a', 5), row('b', 4), row('c', 3), row('d', 1)];
        const diff = diffTenantChunks({rows, currentVersion: 5, orphanVersionGap: 2});

        // gaps: b=1 (within grace), c=2 (actionable), d=4 (actionable).
        expect(diff.actionableIds.sort()).toEqual(['c', 'd']);
        expect(diff.actionableCount).toBe(2);
    });

    test('a chunk exactly at the current version is not stale (strict less-than)', () => {
        const diff = diffTenantChunks({rows: [row('a', 7)], currentVersion: 7, orphanVersionGap: 2});

        expect(diff.staleCount).toBe(0);
        expect(diff.actionableCount).toBe(0);
    });

    test('currentVersion 0 (yaml / default config tier) yields zero orphans', () => {
        const rows = [row('a', 0), row('b', 0)];
        const diff = diffTenantChunks({rows, currentVersion: 0, orphanVersionGap: 2});

        expect(diff.staleCount).toBe(0);
        expect(diff.staleOrphans).toHaveLength(0);
    });

    test('a chunk with a missing / non-numeric tenantConfigVersion is never flagged', () => {
        const rows = [
            {id: 'no-stamp', metadata: {repoSlug: 'repo-x'}},
            {id: 'null-stamp', metadata: {tenantConfigVersion: null}},
            {id: 'string-stamp', metadata: {tenantConfigVersion: '1'}},
            row('stale', 1)
        ];
        const diff = diffTenantChunks({rows, currentVersion: 5, orphanVersionGap: 2});

        // Only the real numeric-stamped stale chunk is flagged; the unclassifiable ones are skipped.
        expect(diff.staleCount).toBe(1);
        expect(diff.staleOrphans[0].id).toBe('stale');
    });

    test('defaults orphanVersionGap when it is omitted or invalid', () => {
        const rows = [row('b', 4), row('c', 3)]; // gaps 1, 2 against currentVersion 5

        // Omitted → DEFAULT (2): only gap-2 is actionable.
        expect(diffTenantChunks({rows, currentVersion: 5}).actionableIds).toEqual(['c']);
        // Invalid (0) → DEFAULT (2): same partition.
        expect(diffTenantChunks({rows, currentVersion: 5, orphanVersionGap: 0}).actionableIds).toEqual(['c']);
    });

    test('orphanVersionGap 1 means no grace — every stale chunk is actionable', () => {
        const rows = [row('b', 4), row('c', 3)];
        const diff = diffTenantChunks({rows, currentVersion: 5, orphanVersionGap: 1});

        expect(diff.actionableCount).toBe(2);
    });

    test('returns an empty result for a non-array rows input (defensive)', () => {
        const diff = diffTenantChunks({rows: null, currentVersion: 5});

        expect(diff).toEqual({staleOrphans: [], staleCount: 0, actionableIds: [], actionableCount: 0});
    });

    test('returns an empty result for a non-numeric currentVersion (defensive)', () => {
        expect(diffTenantChunks({rows: [row('a', 1)], currentVersion: undefined}).staleCount).toBe(0);
        expect(diffTenantChunks({rows: [row('a', 1)], currentVersion: 'five'}).staleCount).toBe(0);
    });

    test('an all-current tenant yields zero orphans', () => {
        const rows = [row('a', 9), row('b', 9), row('c', 9)];

        expect(diffTenantChunks({rows, currentVersion: 9, orphanVersionGap: 2}).staleCount).toBe(0);
    });

    test('skips plane concept projection rows even when tenantConfigVersion lags behind currentVersion (#3017)', () => {
        const rows = [
            row('concept-by-root', 0, {rootKind: 'plane-concept-store', repoSlug: 'plane:concepts'}),
            row('concept-by-slug', 0, {repoSlug: 'plane:concepts'}),
            row('ordinary-stale', 0, {repoSlug: 'repo-x'})
        ];
        const diff = diffTenantChunks({rows, currentVersion: 5, orphanVersionGap: 2});

        expect(diff.staleOrphans.map(o => o.id)).toEqual(['ordinary-stale']);
        expect(diff.actionableIds).toEqual(['ordinary-stale']);
    });
});

test.describe('KbReconciliationEngine — diffTenantManifest (#11711)', () => {
    test('flags rows whose sourcePath is absent from the persisted repo manifest', () => {
        const diff = diffTenantManifest({
            rows: [
                row('live', 5, {sourcePath: 'src/live.js'}),
                row('orphan', 5, {sourcePath: 'src/old.js'}),
                row('other-repo', 5, {repoSlug: 'repo-y', sourcePath: 'src/old.js'})
            ],
            manifestsByRepo: {
                'repo-x': {pathsAfterPush: ['src/live.js'], updatedAt: 2000}
            }
        });

        expect(diff.orphanCount).toBe(1);
        expect(diff.manifestOrphans).toEqual([{
            id               : 'orphan',
            repoSlug         : 'repo-x',
            sourcePath       : 'src/old.js',
            ingestedAt       : 1000,
            manifestUpdatedAt: 2000
        }]);
        expect(diff.actionableIds).toEqual(['orphan']);
        expect(diff.actionableCount).toBe(1);
    });

    test('skips repos without a persisted manifest and rows without sourcePath', () => {
        const diff = diffTenantManifest({
            rows: [
                row('repo-without-manifest', 5, {repoSlug: 'repo-y', sourcePath: 'src/old.js'}),
                row('missing-source', 5, {sourcePath: undefined})
            ],
            manifestsByRepo: {
                'repo-x': {pathsAfterPush: ['src/live.js'], updatedAt: 2000}
            }
        });

        expect(diff).toEqual({manifestOrphans: [], orphanCount: 0, actionableIds: [], actionableCount: 0});
    });

    test('skips rows that are newer than the persisted manifest snapshot', () => {
        const diff = diffTenantManifest({
            rows: [
                row('old-orphan', 5, {sourcePath: 'src/old.js', ingestedAt: 1000}),
                row('newer-row', 5, {sourcePath: 'src/new.js', ingestedAt: 3000})
            ],
            manifestsByRepo: {
                'repo-x': {pathsAfterPush: ['src/live.js'], updatedAt: 2000}
            }
        });

        expect(diff.orphanCount).toBe(1);
        expect(diff.manifestOrphans[0]).toMatchObject({
            id               : 'old-orphan',
            ingestedAt       : 1000,
            manifestUpdatedAt: 2000
        });
        expect(diff.actionableIds).toEqual(['old-orphan']);
    });

    test('skips rows without a finite ingestedAt stamp', () => {
        const diff = diffTenantManifest({
            rows: [
                row('missing-ingested', 5, {sourcePath: 'src/missing.js', ingestedAt: undefined}),
                row('string-ingested', 5, {sourcePath: 'src/string.js', ingestedAt: '1000'}),
                row('real-orphan', 5, {sourcePath: 'src/old.js', ingestedAt: 1000})
            ],
            manifestsByRepo: {
                'repo-x': {pathsAfterPush: ['src/live.js'], updatedAt: 2000}
            }
        });

        expect(diff.orphanCount).toBe(1);
        expect(diff.actionableIds).toEqual(['real-orphan']);
    });

    test('returns an empty result when manifest input is absent or malformed', () => {
        expect(diffTenantManifest({rows: [row('a', 1)]}).orphanCount).toBe(0);
        expect(diffTenantManifest({rows: [row('a', 1)], manifestsByRepo: []}).orphanCount).toBe(0);
        expect(diffTenantManifest({rows: null, manifestsByRepo: {'repo-x': {pathsAfterPush: []}}}).orphanCount).toBe(0);
        expect(diffTenantManifest({
            rows           : [row('a', 1)],
            manifestsByRepo: {'repo-x': {pathsAfterPush: [], updatedAt: undefined}}
        }).orphanCount).toBe(0);
    });

    test('skips plane concept projection rows in manifest diffing (#3017)', () => {
        const diff = diffTenantManifest({
            rows: [
                row('concept-row', 0, {repoSlug: 'plane:concepts', rootKind: 'plane-concept-store', sourcePath: 'plane-concepts/t1/c1'}),
                row('ordinary-orphan', 5, {repoSlug: 'repo-x', sourcePath: 'src/old.js'})
            ],
            manifestsByRepo: {
                'plane:concepts': {pathsAfterPush: [], updatedAt: 2000},
                'repo-x'        : {pathsAfterPush: ['src/live.js'], updatedAt: 2000}
            }
        });

        expect(diff.actionableIds).toEqual(['ordinary-orphan']);
    });
});

test.describe('KbReconciliationEngine — formatReconciliationDetail (#11640)', () => {
    test('builds the Phase 4A telemetry detail payload from a diff', () => {
        const diff   = {staleCount: 5, manifestOrphanCount: 2, totalOrphanCount: 7, actionableCount: 3, staleOrphans: [], actionableIds: []};
        const detail = formatReconciliationDetail({diff, currentVersion: 7, autoTombstone: true, tombstonedCount: 3});

        expect(detail).toEqual({
            staleCount           : 5,
            manifestOrphanCount  : 2,
            parserOrphanCount    : 0,
            extractionOrphanCount: 0,
            totalOrphanCount     : 7,
            actionableCount      : 3,
            tombstonedCount      : 3,
            currentVersion       : 7,
            autoTombstone        : true
        });
    });

    test('coerces autoTombstone to a strict boolean and defaults tombstonedCount to 0', () => {
        const diff   = {staleCount: 2, actionableCount: 0};
        const detail = formatReconciliationDetail({diff, currentVersion: 3, autoTombstone: undefined});

        expect(detail.autoTombstone).toBe(false);
        expect(detail.tombstonedCount).toBe(0);
    });

    test('is defensive against a missing diff / currentVersion', () => {
        const detail = formatReconciliationDetail({});

        expect(detail).toEqual({
            staleCount           : 0,
            manifestOrphanCount  : 0,
            parserOrphanCount    : 0,
            extractionOrphanCount: 0,
            totalOrphanCount     : 0,
            actionableCount      : 0,
            tombstonedCount      : 0,
            currentVersion       : 0,
            autoTombstone        : false
        });
    });
});


test.describe('diffTenantExtractionIdentity — proof-bound profile currency', () => {
    const
        REPO        = 'org/repo',
        CURRENT_ID  = 'b'.repeat(64),
        PRIOR_ID    = 'a'.repeat(64),
        SNAPSHOT_AT = 2_000;

    function row({id, path, identity = PRIOR_ID, ingestedAt = 1_000}) {
        return {
            id,
            metadata: {
                tenantId  : 't1',
                repoSlug  : REPO,
                sourcePath: path,
                ingestedAt,
                ...(identity == null ? {} : {extractionIdentity: identity})
            }
        };
    }

    function diff(rows, snapshot) {
        return diffTenantExtractionIdentity({
            rows,
            tenantId                 : 't1',
            declaredByRepo           : {[REPO]: {extractionIdentity: CURRENT_ID}},
            extractionSnapshotsByRepo: snapshot === undefined ? {} : {[REPO]: snapshot}
        });
    }

    test('only stale rows in a covered repository read its yielded paths, once per comparison', () => {
        let scans = 0;

        const paths    = ['a.md'],
              snapshot = {extractionIdentity: CURRENT_ID, updatedAt: SNAPSHOT_AT, yieldedSourcePaths: paths},
              current  = row({id: 'current', path: 'a.md', identity: CURRENT_ID}),
              stale    = row({id: 'stale', path: 'a.md'}),
              excluded = row({id: 'excluded', path: 'b.md'});

        // Count actual path iterations, independent of clock speed and native Set implementation.
        paths[Symbol.iterator] = function() {
            ++scans;
            return Array.prototype[Symbol.iterator].call(this);
        };

        expect(diff([current], snapshot).extractionOrphans).toEqual([]);
        expect(scans).toBe(0);
        expect(diff([stale, excluded, current], snapshot).actionableIds).toEqual(['stale', 'excluded']);
        expect(scans).toBe(1);

        paths.push('b.md');
        expect(diff([stale, excluded], snapshot).actionableIds).toEqual([]);
        expect(scans).toBe(2);
    });

    test('a current row for another tenant, repository or path cannot release a prior row', () => {
        const other   = 'org/other',
              current = row({id: 'new', path: 'a.md', identity: CURRENT_ID}),
              prior   = row({id: 'old', path: 'a.md'}),
              proof   = {extractionIdentity: CURRENT_ID, updatedAt: SNAPSHOT_AT, yieldedSourcePaths: ['a.md']},
              out     = diffTenantExtractionIdentity({
                  tenantId                 : 't1',
                  declaredByRepo           : {[REPO]: proof, [other]: proof},
                  extractionSnapshotsByRepo: {[REPO]: proof},
                  rows                     : [
                      prior,
                      {id: 'foreign', metadata: {...current.metadata, tenantId: 't2'}},
                      {id: 'sibling', metadata: {...current.metadata, repoSlug: other}},
                      {id: 'other', metadata: {...current.metadata, sourcePath: 'b.md'}},
                      {id: 'foreign-old', metadata: {...prior.metadata, tenantId: 't2'}}
                  ]
              });

        expect(out.extractionOrphans.map(row => row.id)).toEqual(['old']);
        expect(out.actionableIds).toEqual([]);
    });

    test('completed exclusion retires an old row while the physical path can remain tracked', () => {
        const out = diff([row({id: 'excluded', path: 'src/still-tracked.mjs'})], {
            yieldedSourcePaths: [],
            extractionIdentity: CURRENT_ID,
            updatedAt         : SNAPSHOT_AT
        });

        expect(out.extractionOrphans).toEqual([expect.objectContaining({
            id    : 'excluded',
            tier  : 'unyielded',
            reason: 'extraction-currency-mismatch'
        })]);
        expect(out.actionableIds).toEqual(['excluded']);
    });

    test('still-yielded content waits until a current-identity replacement exists', () => {
        const authority = {
            yieldedSourcePaths: ['src/live.mjs'],
            extractionIdentity: CURRENT_ID,
            updatedAt         : SNAPSHOT_AT
        };
        const waiting = diff([row({id: 'old', path: 'src/live.mjs'})], authority);

        expect(waiting.extractionOrphans[0].tier).toBe('superseded');
        expect(waiting.actionableIds).toEqual([]);

        const replaced = diff([
            row({id: 'old', path: 'src/live.mjs'}),
            row({id: 'new', path: 'src/live.mjs', identity: CURRENT_ID, ingestedAt: 2_100})
        ], authority);

        expect(replaced.actionableIds).toEqual(['old']);
    });

    test('missing or prior-identity snapshot is unknown and cannot make an excluded path actionable', () => {
        const rows = [row({id: 'old', path: 'src/excluded.mjs'})];

        expect(diff(rows).actionableIds).toEqual([]);
        expect(diff(rows, {
            yieldedSourcePaths: [],
            extractionIdentity: PRIOR_ID,
            updatedAt         : SNAPSHOT_AT
        }).actionableIds).toEqual([]);
    });

    test('legacy unstamped rows are classifiable only inside the proof snapshot freshness fence', () => {
        const authority = {
            yieldedSourcePaths: [],
            extractionIdentity: CURRENT_ID,
            updatedAt         : SNAPSHOT_AT
        };
        const out = diff([
            row({id: 'legacy-old', path: 'src/old.mjs', identity: null, ingestedAt: 1_500}),
            row({id: 'legacy-new', path: 'src/new.mjs', identity: null, ingestedAt: 2_500})
        ], authority);

        expect(out.extractionOrphans.map(orphan => orphan.id)).toEqual(['legacy-old']);
        expect(out.actionableIds).toEqual(['legacy-old']);
    });

    test('unaddressable rows neither retire nor stand in for a current replacement', () => {
        const held = row({id: 'waiting', path: 'live.md'}),
              bad  = row({id: 'coerced', path: 'old.md'});

        bad.metadata.repoSlug = [REPO];

        const out = diff([
            bad,
            row({id: '', path: 'old.md'}),
            row({id: 'empty', path: ''}),
            row({path: 'old.md'}),
            row({path: 'live.md', identity: CURRENT_ID}),
            held
        ], {extractionIdentity: CURRENT_ID, updatedAt: SNAPSHOT_AT, yieldedSourcePaths: ['live.md']});

        expect(out.extractionOrphans.map(row => row.id)).toEqual(['waiting']);
        expect(out.actionableIds).toEqual([]);
    });

    test('the same profile can yield a path in one repository and exclude it in another', () => {
        const other   = 'org/other',
              current = {extractionIdentity: CURRENT_ID, updatedAt: SNAPSHOT_AT},
              prior   = row({id: 'old', path: 'shared.md'}),
              out     = diffTenantExtractionIdentity({
                  tenantId                 : 't1',
                  declaredByRepo           : {[REPO]: current, [other]: current},
                  extractionSnapshotsByRepo: {
                      [REPO] : {...current, yieldedSourcePaths: ['shared.md']},
                      [other]: {...current, yieldedSourcePaths: []}
                  },
                  rows: [
                      prior,
                      {id: 'excluded', metadata: {...prior.metadata, repoSlug: other}},
                      {id: 'undeclared', metadata: {...prior.metadata, repoSlug: 'org/missing'}}
                  ]
              });

        expect(out.extractionOrphans.map(row => row.id)).toEqual(['old', 'excluded']);
        expect(out.actionableIds).toEqual(['excluded']);
    });

    test('a malformed extraction stamp is unclassifiable and never actionable', () => {
        const out = diff([
            row({id: 'malformed', path: 'src/bad.mjs', identity: 'not-a-digest'})
        ], {
            yieldedSourcePaths: [],
            extractionIdentity: CURRENT_ID,
            updatedAt         : SNAPSHOT_AT
        });

        expect(out.extractionOrphanCount).toBe(0);
        expect(out.actionableIds).toEqual([]);
    });
});

test.describe('formatReconciliationDetail — preserve the historical parser count', () => {
    test('historical parser orphans are reported independently of extraction and the other signals', () => {
        const detail = formatReconciliationDetail({
            diff          : {staleCount: 3, manifestOrphanCount: 5, parserOrphanCount: 7, extractionOrphanCount: 1, actionableCount: 2, totalOrphanCount: 16},
            currentVersion: 7,
            autoTombstone : false
        });

        expect(detail.staleCount).toBe(3);
        expect(detail.manifestOrphanCount).toBe(5);
        expect(detail.parserOrphanCount).toBe(7);
        expect(detail.extractionOrphanCount).toBe(1);
    });

    test('a diff carrying no parser count reports 0 rather than undefined — the daemon predates this signal', () => {
        expect(formatReconciliationDetail({diff: {staleCount: 1}, currentVersion: 2, autoTombstone: false}).parserOrphanCount).toBe(0);
    });
});
