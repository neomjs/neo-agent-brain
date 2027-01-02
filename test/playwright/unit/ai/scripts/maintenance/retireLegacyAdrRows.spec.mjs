import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {test, expect} from '@playwright/test';
import {randomUUID}   from 'node:crypto';
import {spawnSync}    from 'node:child_process';
import {
    APPLY_CONFIRMATION_TOKEN,
    DEFAULT_PAGE_SIZE,
    DEFAULT_SCOPE,
    EXTRACTION_IDENTITY_RE,
    LEGACY_ADR_TYPES,
    REQUIRED_CANONICAL_REPOS,
    buildLegacyAdrRetirementPlan,
    computePlanDigest,
    createCommand,
    extractAdrRenameAliases,
    isCanonicalStampedAdrRow,
    isEvidencedAdrFilePath,
    isLegacyUnstampedAdrRow,
    loadInstalledAdrRenameEvidence,
    parseEvidencedAdrPath,
    runLegacyAdrRetirement,
    withAdrRetirementLeaseHeartbeat
} from '../../../../../../ai/scripts/maintenance/retireLegacyAdrRows.mjs';

const ENGINE_IDENTITY = 'a'.repeat(64);
const BRAIN_IDENTITY  = 'b'.repeat(64);
const GUIDE_IDENTITY  = 'c'.repeat(64);
const INST_IDENTITY   = 'd'.repeat(64);

/**
 * @summary Evaluates Chroma `where` filter expressions (`$and`, `$in`, equality) against row metadata.
 * @param {Object} metadata
 * @param {Object|undefined} where
 * @returns {Boolean}
 */
function matchesWhere(metadata, where) {
    if (!where) {
        return true;
    }

    if (Array.isArray(where.$and)) {
        return where.$and.every(clause => matchesWhere(metadata, clause));
    }

    for (const [key, condition] of Object.entries(where)) {
        const value = metadata?.[key];

        if (condition && typeof condition === 'object' && !Array.isArray(condition)) {
            if (Array.isArray(condition.$in)) {
                if (!condition.$in.includes(value)) {
                    return false;
                }
                continue;
            }
            return false;
        }

        if (value !== condition) {
            return false;
        }
    }

    return true;
}

/**
 * @summary Creates the full AC-1 mixed-cohort dataset covering canonical, protected, foreign, and covered legacy rows.
 * @returns {Array<{id: String, metadata: Object}>}
 */
function createMixedCohortRows() {
    return [
        // Canonical stamped Engine record with row-stamped historical alias `alt`
        {
            id      : 'canon-engine-adr-0001',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0001-engine-architecture.md',
                source            : 'node_modules/neo.mjs/learn/agentos/decisions/0001-engine-architecture.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0001',
                repositoryId      : '220867748',
                adrNumber         : '0001',
                slug              : 'engine-architecture',
                aliases           : '["alt"]'
            }
        },
        // Canonical stamped Engine record (covers `node_modules/neo.mjs/` prefixed legacy guide)
        {
            id      : 'canon-engine-adr-0004',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0004-github-content-architecture.md',
                source            : 'node_modules/neo.mjs/learn/agentos/decisions/0004-github-content-architecture.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0004',
                repositoryId      : '220867748',
                adrNumber         : '0004',
                slug              : 'github-content-architecture'
            }
        },
        // Canonical stamped Engine docking-design record (renamed from `0029-harness-docking-design.md`)
        {
            id      : 'canon-engine-adr-0029',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0029-docking-design.md',
                source            : 'node_modules/neo.mjs/learn/agentos/decisions/0029-docking-design.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0029',
                repositoryId      : '220867748',
                adrNumber         : '0029',
                slug              : 'docking-design'
            }
        },
        // Canonical stamped Brain record (covers Windows-separator legacy row)
        {
            id      : 'canon-brain-adr-0019',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo-agent-brain',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md',
                source            : 'learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md',
                extractionIdentity: BRAIN_IDENTITY,
                canonicalKey      : 'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0019',
                repositoryId      : '1344062228',
                adrNumber         : '0019',
                slug              : 'aiconfig-reactive-provider-ssot'
            }
        },
        // Pre-profile canonicalKey-only ADR row (preserved — never retired and never counts as stamped replacement)
        {
            id      : 'stamped-canonical-key-only',
            metadata: {
                tenantId    : 'neo-shared',
                repoSlug    : 'neo',
                type        : 'adr',
                sourcePath  : 'learn/agentos/decisions/0006-adrs-as-graph-queryable-entities.md',
                canonicalKey: 'adr:github.com:220867748:neomjs%2Fneo:0006'
            }
        },
        // repositoryId-only ADR row (preserved — never retired)
        {
            id      : 'stamped-repo-id-only',
            metadata: {
                tenantId    : 'neo-shared',
                repoSlug    : 'neo',
                type        : 'adr',
                source      : 'learn/agentos/decisions/0007-compaction.md',
                repositoryId: '220867748'
            }
        },
        // extractionIdentity own-property row (preserved — Object.hasOwn guards even empty value)
        {
            id      : 'stamped-extraction-id-only',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'guide',
                sourcePath        : 'learn/agentos/decisions/0008-own-prop.md',
                extractionIdentity: ''
            }
        },
        // Legacy un-stamped ADR: pre-rename file via legacy `source` field (CANDIDATE)
        {
            id      : 'legacy-adr-0029',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'adr',
                source  : 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        },
        // Legacy un-stamped guide under alternate evidenced root `learn/decisions` (CANDIDATE)
        {
            id      : 'legacy-guide-alt-0001',
            metadata: {
                tenantId  : 'neo-shared',
                repoSlug  : 'neo',
                type      : 'guide',
                sourcePath: 'learn/decisions/0001-alt.md'
            }
        },
        // Legacy un-stamped guide with `node_modules/neo.mjs/` prefix (CANDIDATE)
        {
            id      : 'legacy-guide-pkg-0004',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'guide',
                source  : 'node_modules/neo.mjs/learn/agentos/decisions/0004-github-content-architecture.md'
            }
        },
        // Legacy un-stamped ADR with Windows separators and leading `./` (CANDIDATE)
        {
            id      : 'legacy-adr-win-0019',
            metadata: {
                tenantId  : 'neo-shared',
                repoSlug  : 'neo',
                type      : 'adr',
                sourcePath: '.\\learn\\agentos\\decisions\\0019-aiconfig-reactive-provider-ssot.md'
            }
        },
        // Non-ADR guide (unstamped — preserved)
        {
            id      : 'guide-non-adr-unstamped',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'guide',
                source  : 'learn/guides/GettingStarted.md'
            }
        },
        // Non-ADR guide (stamped — preserved)
        {
            id      : 'guide-non-adr-stamped',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'guide',
                sourcePath        : 'learn/guides/Testing.md',
                extractionIdentity: GUIDE_IDENTITY
            }
        },
        // Non-numbered README inside decisions root (preserved)
        {
            id      : 'decisions-readme',
            metadata: {
                tenantId  : 'neo-shared',
                repoSlug  : 'neo',
                type      : 'guide',
                sourcePath: 'learn/agentos/decisions/README.md'
            }
        },
        // Nested subdirectory inside decisions root (preserved)
        {
            id      : 'decisions-subdir-file',
            metadata: {
                tenantId  : 'neo-shared',
                repoSlug  : 'neo',
                type      : 'adr',
                sourcePath: 'learn/agentos/decisions/archive/0003-nested.md'
            }
        },
        // Protected families: concept, skill, src (all preserved)
        {
            id      : 'protected-concept',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'concept',
                source  : 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        },
        {
            id      : 'protected-skill',
            metadata: {
                tenantId  : 'neo-shared',
                repoSlug  : 'neo',
                type      : 'skill',
                sourcePath: 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        },
        {
            id      : 'protected-src',
            metadata: {
                tenantId  : 'neo-shared',
                repoSlug  : 'neo',
                type      : 'src',
                sourcePath: 'src/Neo.mjs'
            }
        },
        // Foreign tenantId (preserved, outside scope)
        {
            id      : 'foreign-tenant-adr',
            metadata: {
                tenantId  : 'tenant-acme',
                repoSlug  : 'neo',
                type      : 'adr',
                sourcePath: 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        },
        // Foreign repoSlug inside neo-shared (preserved, outside neo scope)
        {
            id      : 'foreign-repo-unstamped-adr',
            metadata: {
                tenantId  : 'neo-shared',
                repoSlug  : 'neo-agent-brain',
                type      : 'adr',
                sourcePath: 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        }
    ];
}

/**
 * @summary Builds an in-memory Chroma collection stub with paginated `get` and tracked `delete`.
 * @param {Array<{id: String, metadata: Object}>} [rows=createMixedCohortRows()]
 * @param {Object} [options={}]
 * @returns {Object}
 */
function createCollectionFixture(rows = createMixedCohortRows(), {onDelete = null} = {}) {
    const store       = new Map(rows.map(row => [row.id, structuredClone(row.metadata)])),
          deleteCalls = [];

    const collection = {
        id: 'kb-fixture-collection',
        async get({where, include = [], limit = DEFAULT_PAGE_SIZE, offset = 0} = {}) {
            const matched = [...store.entries()].filter(([, metadata]) => matchesWhere(metadata, where)),
                  slice   = matched.slice(offset, offset + limit);

            return {
                ids      : slice.map(([id]) => id),
                metadatas: include.includes('metadatas')
                    ? slice.map(([, metadata]) => structuredClone(metadata))
                    : undefined
            };
        },
        async delete({ids}) {
            deleteCalls.push([...ids]);

            if (onDelete) {
                await onDelete({ids, store});
                return;
            }

            ids.forEach(id => store.delete(id));
        }
    };

    return {collection, store, deleteCalls};
}

test('pure helpers classify evidenced ADR paths, rename aliases, legacy rows, canonical rows, and digests', async () => {
    expect(APPLY_CONFIRMATION_TOKEN).toBe('CONFIRM_RETIRE_LEGACY_ADR_ROWS');
    expect(DEFAULT_SCOPE).toEqual({tenantId: 'neo-shared', repoSlug: 'neo'});
    expect(REQUIRED_CANONICAL_REPOS).toEqual(['neo', 'neo-agent-brain']);
    expect([...LEGACY_ADR_TYPES].sort()).toEqual(['adr', 'guide']);
    expect(EXTRACTION_IDENTITY_RE.test(ENGINE_IDENTITY)).toBe(true);
    expect(EXTRACTION_IDENTITY_RE.test('short')).toBe(false);

    expect(isEvidencedAdrFilePath('learn/agentos/decisions/0029-harness-docking-design.md')).toBe(true);
    expect(isEvidencedAdrFilePath('learn/decisions/0001-alt.md')).toBe(true);
    expect(isEvidencedAdrFilePath('./learn/agentos/decisions/0019-aiconfig.md')).toBe(true);
    expect(isEvidencedAdrFilePath('.\\learn\\agentos\\decisions\\0019-aiconfig.md')).toBe(true);
    expect(isEvidencedAdrFilePath('node_modules/neo.mjs/learn/agentos/decisions/0007-compaction.md')).toBe(true);
    expect(isEvidencedAdrFilePath('./node_modules/neo.mjs/learn/decisions/0002-alt.md')).toBe(true);

    expect(parseEvidencedAdrPath('node_modules/neo.mjs/learn/agentos/decisions/0029-harness-docking-design.md')).toEqual({
        root          : 'learn/agentos/decisions',
        fileName      : '0029-harness-docking-design.md',
        normalizedPath: 'learn/agentos/decisions/0029-harness-docking-design.md',
        adrNumber     : '0029',
        slug          : 'harness-docking-design',
        validFilename : true
    });
    expect(parseEvidencedAdrPath('learn/agentos/decisions/0000-invalid-zero.md')).toMatchObject({
        fileName     : '0000-invalid-zero.md',
        validFilename: false
    });

    expect(isEvidencedAdrFilePath('learn/agentos/decisions/README.md')).toBe(false);
    expect(isEvidencedAdrFilePath('learn/agentos/decisions/sub/0001-nested.md')).toBe(false);
    expect(isEvidencedAdrFilePath('learn/agentos/decisions2/0001-wrong-root.md')).toBe(false);
    expect(isEvidencedAdrFilePath('learn/guides/0001-not-an-adr.md')).toBe(false);
    expect(isEvidencedAdrFilePath('')).toBe(false);
    expect(isEvidencedAdrFilePath(null)).toBe(false);

    expect(extractAdrRenameAliases([
        '# ADR 0029: Docking Design',
        '',
        '| Attribute | Value |',
        '|---|---|',
        '| **Status** | Accepted — 2026-07-02. **Renamed** 2026-08-21 from `0029-harness-docking-design.md` (#17503). Also mentions **Renamed** from `0030-other-adr.md`. |',
        '| **Aliases** | `legacy-docking` |',
        '',
        '## 1. Context',
        '',
        '| Attribute | Value |',
        '|---|---|',
        '| **Status** | **Renamed** from `0029-ignored-later-section.md` |'
    ].join('\n'), '0029')).toEqual(['harness-docking-design', 'legacy-docking']);

    const installedEvidence = await loadInstalledAdrRenameEvidence();
    expect(installedEvidence).toContainEqual({
        canonicalKey: 'adr:github.com:220867748:neomjs%2Fneo:0029',
        adrNumber   : '0029',
        currentSlug : 'docking-design',
        alias       : 'harness-docking-design',
        source      : 'installed-adr'
    });

    expect(isLegacyUnstampedAdrRow({
        tenantId: 'neo-shared',
        repoSlug: 'neo',
        type    : 'adr',
        source  : 'learn/agentos/decisions/0029-harness-docking-design.md'
    })).toBe(true);
    expect(isLegacyUnstampedAdrRow({
        tenantId    : 'neo-shared',
        repoSlug    : 'neo',
        type        : 'adr',
        sourcePath  : 'learn/agentos/decisions/0029-harness-docking-design.md',
        canonicalKey: 'adr:github.com:220867748:neomjs%2Fneo:0029'
    })).toBe(false);

    expect(isCanonicalStampedAdrRow({
        tenantId          : 'neo-shared',
        repoSlug          : 'neo',
        type              : 'adr',
        extractionIdentity: ENGINE_IDENTITY,
        canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0001',
        repositoryId      : '220867748'
    }, {tenantId: 'neo-shared', repoSlug: 'neo'})).toBe(true);
    expect(isCanonicalStampedAdrRow({
        tenantId          : 'neo-shared',
        repoSlug          : 'neo',
        type              : 'adr',
        extractionIdentity: 'not-hex',
        canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0001',
        repositoryId      : '220867748'
    }, {tenantId: 'neo-shared', repoSlug: 'neo'})).toBe(false);
    // Rejects malformed canonicalKey, mismatched adrNumber/sourcePath, and wrong repositoryId for known cut repo
    expect(isCanonicalStampedAdrRow({
        tenantId          : 'neo-shared',
        repoSlug          : 'neo',
        type              : 'adr',
        extractionIdentity: ENGINE_IDENTITY,
        canonicalKey      : 'adr:malformed',
        repositoryId      : '220867748'
    }, {tenantId: 'neo-shared'})).toBe(false);
    expect(isCanonicalStampedAdrRow({
        tenantId          : 'neo-shared',
        repoSlug          : 'neo',
        type              : 'adr',
        sourcePath        : 'learn/agentos/decisions/0029-docking-design.md',
        extractionIdentity: ENGINE_IDENTITY,
        canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0001',
        repositoryId      : '220867748'
    }, {tenantId: 'neo-shared'})).toBe(false);
    expect(isCanonicalStampedAdrRow({
        tenantId          : 'neo-shared',
        repoSlug          : 'neo',
        type              : 'adr',
        sourcePath        : 'learn/agentos/decisions/0029-docking-design.md',
        extractionIdentity: ENGINE_IDENTITY,
        canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0029',
        repositoryId      : '1344062228'
    }, {tenantId: 'neo-shared'})).toBe(false);

    const d1 = computePlanDigest({collectionId: 'col-1', scope: DEFAULT_SCOPE, candidateIds: ['b', 'a']}),
          d2 = computePlanDigest({collectionId: 'col-1', scope: DEFAULT_SCOPE, candidateIds: ['a', 'b']}),
          d3 = computePlanDigest({collectionId: 'col-2', scope: DEFAULT_SCOPE, candidateIds: ['a', 'b']});

    expect(d1).toMatch(/^[a-f0-9]{64}$/u);
    expect(d1).toBe(d2);
    expect(d1).not.toBe(d3);
});

test('AC-1 mixed cohort selects only un-stamped legacy ADR rows in scope, proves per-source coverage, and preserves all others', async () => {
    const {collection} = createCollectionFixture(),
          plan         = await buildLegacyAdrRetirementPlan({collection, pageSize: 3});

    expect(plan.collectionId).toBe('kb-fixture-collection');
    expect(plan.scope).toEqual(DEFAULT_SCOPE);
    expect(plan.candidateIds).toEqual([
        'legacy-adr-0029',
        'legacy-adr-win-0019',
        'legacy-guide-alt-0001',
        'legacy-guide-pkg-0004'
    ]);
    expect(plan.candidateCount).toBe(4);
    expect(plan.byType).toEqual({adr: 2, guide: 2});
    expect(plan.uniqueSources).toEqual([
        '.\\learn\\agentos\\decisions\\0019-aiconfig-reactive-provider-ssot.md',
        'learn/agentos/decisions/0029-harness-docking-design.md',
        'learn/decisions/0001-alt.md',
        'node_modules/neo.mjs/learn/agentos/decisions/0004-github-content-architecture.md'
    ]);
    expect(plan.canonicalAdrCounts).toEqual({neo: 3, 'neo-agent-brain': 1});
    expect(plan.canonicalDecisionCount).toBe(4);
    expect(plan.missingSources).toEqual([]);
    expect(plan.ambiguousSources).toEqual([]);
    expect(plan.coveredSources).toEqual([
        {
            source        : '.\\learn\\agentos\\decisions\\0019-aiconfig-reactive-provider-ssot.md',
            normalizedPath: 'learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md',
            adrNumber     : '0019',
            slug          : 'aiconfig-reactive-provider-ssot',
            canonicalKey  : 'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0019',
            repoSlugs     : ['neo-agent-brain'],
            proofs        : ['exact-slug']
        },
        {
            source        : 'learn/agentos/decisions/0029-harness-docking-design.md',
            normalizedPath: 'learn/agentos/decisions/0029-harness-docking-design.md',
            adrNumber     : '0029',
            slug          : 'harness-docking-design',
            canonicalKey  : 'adr:github.com:220867748:neomjs%2Fneo:0029',
            repoSlugs     : ['neo'],
            proofs        : ['installed-adr']
        },
        {
            source        : 'learn/decisions/0001-alt.md',
            normalizedPath: 'learn/decisions/0001-alt.md',
            adrNumber     : '0001',
            slug          : 'alt',
            canonicalKey  : 'adr:github.com:220867748:neomjs%2Fneo:0001',
            repoSlugs     : ['neo'],
            proofs        : ['row-alias']
        },
        {
            source        : 'node_modules/neo.mjs/learn/agentos/decisions/0004-github-content-architecture.md',
            normalizedPath: 'learn/agentos/decisions/0004-github-content-architecture.md',
            adrNumber     : '0004',
            slug          : 'github-content-architecture',
            canonicalKey  : 'adr:github.com:220867748:neomjs%2Fneo:0004',
            repoSlugs     : ['neo'],
            proofs        : ['exact-slug']
        }
    ]);
    // 20 total rows minus 3 outside neo-shared/neo (canon-brain, foreign-tenant, foreign-repo) = 17 in scope
    expect(plan.scopeTotal).toBe(17);
    expect(plan.preservedScopeCount).toBe(13);
    expect(plan.refusals).toEqual([]);
    expect(plan.planDigest).toBe(computePlanDigest({
        collectionId: plan.collectionId,
        scope       : plan.scope,
        candidateIds: plan.candidateIds
    }));
});

test('AC-2 dry run returns deterministic planDigest with zero collection deletes', async () => {
    const fixture = createCollectionFixture(),
          receipt = await runLegacyAdrRetirement({collection: fixture.collection, pageSize: 2});

    expect(receipt).toMatchObject({
        apply  : false,
        noOp   : false,
        retired: 0,
        after  : null
    });
    expect(receipt.plan.candidateCount).toBe(4);
    expect(receipt.plan.planDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(fixture.deleteCalls).toEqual([]);
    expect(fixture.store.size).toBe(20);
});

test('AC-2 unconfirmed --apply refuses before deleting any rows', async () => {
    const fixture = createCollectionFixture();

    await expect(runLegacyAdrRetirement({
        collection  : fixture.collection,
        apply       : true,
        confirmation: 'WRONG_TOKEN'
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_UNCONFIRMED');

    await expect(runLegacyAdrRetirement({
        collection: fixture.collection,
        apply     : true
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_UNCONFIRMED');

    expect(fixture.deleteCalls).toEqual([]);
    expect(fixture.store.size).toBe(20);
});

test('AC-2 digest mismatch refuses before deleting any rows', async () => {
    const fixture = createCollectionFixture();

    await expect(runLegacyAdrRetirement({
        collection    : fixture.collection,
        apply         : true,
        confirmation  : APPLY_CONFIRMATION_TOKEN,
        expectedDigest: '0'.repeat(64)
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_DIGEST_MISMATCH');

    expect(fixture.deleteCalls).toEqual([]);
    expect(fixture.store.size).toBe(20);
});

test('RA-1 three-row counterexample refuses missing 0029 replacement with 0 deletes, then succeeds and retries as no-op after adding renamed Engine 0029', async () => {
    const baseRows = [
        {
            id      : 'canon-engine-adr-0001',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0001-engine-architecture.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0001',
                repositoryId      : '220867748'
            }
        },
        {
            id      : 'canon-brain-adr-0019',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo-agent-brain',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md',
                extractionIdentity: BRAIN_IDENTITY,
                canonicalKey      : 'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0019',
                repositoryId      : '1344062228'
            }
        },
        {
            id      : 'legacy-adr-0029',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'adr',
                source  : 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        },
        // Preserved foreign-tenant and non-ADR rows alongside the 3-row cohort
        {
            id      : 'foreign-tenant-adr',
            metadata: {
                tenantId  : 'tenant-acme',
                repoSlug  : 'neo',
                type      : 'adr',
                sourcePath: 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        },
        {
            id      : 'non-adr-guide',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'guide',
                source  : 'learn/guides/GettingStarted.md'
            }
        }
    ];

    const fixture = createCollectionFixture(baseRows),
          dryRun  = await runLegacyAdrRetirement({collection: fixture.collection});

    expect(dryRun.plan.candidateIds).toEqual(['legacy-adr-0029']);
    expect(dryRun.plan.canonicalAdrCounts).toEqual({neo: 1, 'neo-agent-brain': 1});
    expect(dryRun.plan.missingSources).toEqual(['learn/agentos/decisions/0029-harness-docking-design.md']);
    expect(dryRun.plan.coveredSources).toEqual([]);
    expect(dryRun.plan.refusals).toHaveLength(1);
    expect(dryRun.plan.refusals[0]).toMatchObject({
        code          : 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT',
        missingSources: ['learn/agentos/decisions/0029-harness-docking-design.md']
    });
    expect(fixture.deleteCalls).toEqual([]);

    await expect(runLegacyAdrRetirement({
        collection    : fixture.collection,
        apply         : true,
        confirmation  : APPLY_CONFIRMATION_TOKEN,
        expectedDigest: dryRun.plan.planDigest
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');

    expect(fixture.deleteCalls).toEqual([]);
    expect(fixture.store.size).toBe(baseRows.length);

    // Wrong-repository record does NOT prove coverage for the Engine docking-design decision
    fixture.store.set('wrong-brain-adr-0029', {
        tenantId          : 'neo-shared',
        repoSlug          : 'neo-agent-brain',
        type              : 'adr',
        sourcePath        : 'learn/agentos/decisions/0029-docking-design.md',
        extractionIdentity: BRAIN_IDENTITY,
        canonicalKey      : 'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0029',
        repositoryId      : '1344062228'
    });

    await expect(runLegacyAdrRetirement({
        collection  : fixture.collection,
        apply       : true,
        confirmation: APPLY_CONFIRMATION_TOKEN
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');
    expect(fixture.deleteCalls).toEqual([]);
    fixture.store.delete('wrong-brain-adr-0029');

    // Add the correct renamed Engine 0029 canonical replacement
    const replacement0029 = {
        tenantId          : 'neo-shared',
        repoSlug          : 'neo',
        type              : 'adr',
        sourcePath        : 'learn/agentos/decisions/0029-docking-design.md',
        source            : 'node_modules/neo.mjs/learn/agentos/decisions/0029-docking-design.md',
        extractionIdentity: ENGINE_IDENTITY,
        canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0029',
        repositoryId      : '220867748'
    };
    fixture.store.set('canon-engine-adr-0029', replacement0029);

    const readyDryRun = await runLegacyAdrRetirement({collection: fixture.collection});
    expect(readyDryRun.plan.missingSources).toEqual([]);
    expect(readyDryRun.plan.ambiguousSources).toEqual([]);
    expect(readyDryRun.plan.refusals).toEqual([]);
    expect(readyDryRun.plan.coveredSources).toEqual([{
        source        : 'learn/agentos/decisions/0029-harness-docking-design.md',
        normalizedPath: 'learn/agentos/decisions/0029-harness-docking-design.md',
        adrNumber     : '0029',
        slug          : 'harness-docking-design',
        canonicalKey  : 'adr:github.com:220867748:neomjs%2Fneo:0029',
        repoSlugs     : ['neo'],
        proofs        : ['installed-adr']
    }]);

    const applied = await runLegacyAdrRetirement({
        collection    : fixture.collection,
        apply         : true,
        confirmation  : APPLY_CONFIRMATION_TOKEN,
        expectedDigest: readyDryRun.plan.planDigest
    });

    expect(applied).toMatchObject({
        apply  : true,
        noOp   : false,
        retired: 1,
        after  : {
            remainingCandidates   : 0,
            scopeTotal            : 3,
            canonicalAdrCounts    : {neo: 2, 'neo-agent-brain': 1},
            canonicalDecisionCount: 3
        }
    });
    expect(fixture.deleteCalls).toEqual([['legacy-adr-0029']]);
    expect(fixture.store.has('legacy-adr-0029')).toBe(false);
    expect(fixture.store.get('canon-engine-adr-0001')).toEqual(baseRows[0].metadata);
    expect(fixture.store.get('canon-brain-adr-0019')).toEqual(baseRows[1].metadata);
    expect(fixture.store.get('canon-engine-adr-0029')).toEqual(replacement0029);
    expect(fixture.store.get('foreign-tenant-adr')).toEqual(baseRows[3].metadata);
    expect(fixture.store.get('non-adr-guide')).toEqual(baseRows[4].metadata);

    const retry = await runLegacyAdrRetirement({
        collection    : fixture.collection,
        apply         : true,
        confirmation  : APPLY_CONFIRMATION_TOKEN,
        expectedDigest: readyDryRun.plan.planDigest
    });
    expect(retry).toMatchObject({apply: true, noOp: true, retired: 0});
    expect(fixture.deleteCalls).toHaveLength(1);
});

test('RA-1 proves rename coverage via row aliases, opening-table content, admissionRecords, oversized-split chunks, and moved institution ADRs', async () => {
    const legacy0029 = {
        id      : 'legacy-adr-0029',
        metadata: {
            tenantId: 'neo-shared',
            repoSlug: 'neo',
            type    : 'adr',
            source  : 'learn/agentos/decisions/0029-harness-docking-design.md'
        }
    };
    const baseCanon0029 = {
        tenantId          : 'neo-shared',
        repoSlug          : 'neo',
        type              : 'adr',
        sourcePath        : 'learn/agentos/decisions/0029-docking-design.md',
        extractionIdentity: ENGINE_IDENTITY,
        canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0029',
        repositoryId      : '220867748'
    };

    // With explicit empty lineage, unaliased 0029-docking-design.md refuses without rename proof
    const noProof = createCollectionFixture([legacy0029, {id: 'canon-0029', metadata: baseCanon0029}]);
    await expect(runLegacyAdrRetirement({
        collection           : noProof.collection,
        apply                : true,
        confirmation         : APPLY_CONFIRMATION_TOKEN,
        sourceLineageEvidence: []
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');
    expect(noProof.deleteCalls).toEqual([]);

    // 1. Row-stamped `aliases` JSON array (AdrSource + buildChunkRowMetadata)
    const viaRowAliases = createCollectionFixture([
        legacy0029,
        {id: 'canon-0029', metadata: {...baseCanon0029, aliases: '["harness-docking-design"]'}}
    ]);
    const aliasPlan = await buildLegacyAdrRetirementPlan({
        collection           : viaRowAliases.collection,
        sourceLineageEvidence: []
    });
    expect(aliasPlan.refusals).toEqual([]);
    expect(aliasPlan.coveredSources[0].proofs).toEqual(['row-alias']);

    // 2. Oversized-split canonical ADR ([part 1/2] carries opening table Status rename, [part 2/2] carries continuation)
    const viaSplitContent = createCollectionFixture([
        legacy0029,
        {
            id      : 'canon-0029-part-1',
            metadata: {
                ...baseCanon0029,
                name               : '0029-docking-design [part 1/2]',
                oversizedSplit     : true,
                oversizedSplitIndex: 0,
                content            : '# ADR 0029: Docking Design\n\n| Attribute | Value |\n|---|---|\n| **Status** | Accepted. **Renamed** 2026-08-21 from `0029-harness-docking-design.md` (#17503). |\n'
            }
        },
        {
            id      : 'canon-0029-part-2',
            metadata: {
                ...baseCanon0029,
                name               : '0029-docking-design [part 2/2]',
                oversizedSplit     : true,
                oversizedSplitIndex: 1,
                content            : '## 3. Continuation section without opening table\n'
            }
        }
    ]);
    const splitReceipt = await runLegacyAdrRetirement({
        collection           : viaSplitContent.collection,
        apply                : true,
        confirmation         : APPLY_CONFIRMATION_TOKEN,
        sourceLineageEvidence: []
    });
    expect(splitReceipt).toMatchObject({
        apply  : true,
        noOp   : false,
        retired: 1,
        after  : {remainingCandidates: 0, canonicalDecisionCount: 1, canonicalAdrCounts: {neo: 2, 'neo-agent-brain': 0}}
    });
    expect(splitReceipt.plan.coveredSources[0].proofs).toEqual(['content-rename']);
    expect(viaSplitContent.store.has('canon-0029-part-1')).toBe(true);
    expect(viaSplitContent.store.has('canon-0029-part-2')).toBe(true);

    // 3. Retained `admissionRecords` historical alias evidence
    const viaAdmission  = createCollectionFixture([legacy0029, {id: 'canon-0029', metadata: baseCanon0029}]);
    const admissionPlan = await buildLegacyAdrRetirementPlan({
        collection           : viaAdmission.collection,
        sourceLineageEvidence: [],
        admissionRecords     : [{
            canonicalKey     : 'adr:github.com:220867748:neomjs%2Fneo:0029',
            currentSlug      : 'docking-design',
            historicalAliases: ['harness-docking-design']
        }]
    });
    expect(admissionPlan.refusals).toEqual([]);
    expect(admissionPlan.coveredSources[0].proofs).toEqual(['admission-record']);

    // 4. Moved FM decision covered only once `neo-agent-institution` canonical stamped row lands
    const legacy0020 = {
        id      : 'legacy-adr-0020',
        metadata: {
            tenantId: 'neo-shared',
            repoSlug: 'neo',
            type    : 'adr',
            source  : 'learn/agentos/decisions/0020-agent-harness-concept.md'
        }
    };
    const movedFixture = createCollectionFixture([legacy0020]);
    await expect(runLegacyAdrRetirement({
        collection  : movedFixture.collection,
        apply       : true,
        confirmation: APPLY_CONFIRMATION_TOKEN
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');

    movedFixture.store.set('canon-inst-adr-0020', {
        tenantId          : 'neo-shared',
        repoSlug          : 'neo-agent-institution',
        type              : 'adr',
        sourcePath        : 'learn/agentos/decisions/0020-agent-harness-concept.md',
        extractionIdentity: INST_IDENTITY,
        canonicalKey      : 'adr:github.com:1347756127:neomjs%2Fneo-agent-institution:0020',
        repositoryId      : '1347756127'
    });

    const movedReceipt = await runLegacyAdrRetirement({
        collection  : movedFixture.collection,
        apply       : true,
        confirmation: APPLY_CONFIRMATION_TOKEN
    });
    expect(movedReceipt.retired).toBe(1);
    expect(movedReceipt.plan.canonicalAdrCounts['neo-agent-institution']).toBe(1);
    expect(movedReceipt.plan.coveredSources[0].canonicalKey).toBe('adr:github.com:1347756127:neomjs%2Fneo-agent-institution:0020');
});

test('RA-1 refuses unrelated same-number decisions, foreign-tenant stamps, and ambiguous canonical matches with 0 deletes', async () => {
    // 1. Same number (0043) in different repos: Engine 0043 does NOT cover Brain 0043, while Engine 0043 DOES cover Engine 0043
    const collisionFixture = createCollectionFixture([
        {
            id      : 'canon-engine-adr-0043',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0043-vdom-diff-placement.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0043',
                repositoryId      : '220867748'
            }
        },
        {
            id      : 'legacy-brain-adr-0043',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'adr',
                source  : 'learn/agentos/decisions/0043-capacity-aware-runway-reviewer-routing-and-fair-claims.md'
            }
        },
        {
            id      : 'legacy-engine-adr-0043',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'adr',
                source  : 'learn/agentos/decisions/0043-vdom-diff-placement.md'
            }
        }
    ]);

    const collisionDryRun = await runLegacyAdrRetirement({collection: collisionFixture.collection});
    expect(collisionDryRun.plan.missingSources).toEqual([
        'learn/agentos/decisions/0043-capacity-aware-runway-reviewer-routing-and-fair-claims.md'
    ]);
    expect(collisionDryRun.plan.coveredSources.map(item => item.source)).toEqual([
        'learn/agentos/decisions/0043-vdom-diff-placement.md'
    ]);

    await expect(runLegacyAdrRetirement({
        collection  : collisionFixture.collection,
        apply       : true,
        confirmation: APPLY_CONFIRMATION_TOKEN
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');
    expect(collisionFixture.deleteCalls).toEqual([]);

    // 2. Foreign-tenant stamped replacement NEVER covers `neo-shared`
    const foreignTenantFixture = createCollectionFixture([
        {
            id      : 'foreign-canon-0029',
            metadata: {
                tenantId          : 'tenant-acme',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0029-docking-design.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0029',
                repositoryId      : '220867748',
                aliases           : '["harness-docking-design"]'
            }
        },
        {
            id      : 'legacy-adr-0029',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'adr',
                source  : 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        }
    ]);
    await expect(runLegacyAdrRetirement({
        collection  : foreignTenantFixture.collection,
        apply       : true,
        confirmation: APPLY_CONFIRMATION_TOKEN
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');
    expect(foreignTenantFixture.deleteCalls).toEqual([]);

    // 3. Ambiguous match: two distinct canonical keys in the same tenant both claim `0029-harness-docking-design.md`
    const ambiguousFixture = createCollectionFixture([
        {
            id      : 'canon-engine-adr-0029',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0029-docking-design.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0029',
                repositoryId      : '220867748'
            }
        },
        {
            id      : 'canon-brain-adr-0029-competing',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo-agent-brain',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0029-competing-record.md',
                extractionIdentity: BRAIN_IDENTITY,
                canonicalKey      : 'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0029',
                repositoryId      : '1344062228',
                aliases           : '["harness-docking-design"]'
            }
        },
        {
            id      : 'legacy-adr-0029',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'adr',
                source  : 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        }
    ]);

    const ambiguousDryRun = await runLegacyAdrRetirement({collection: ambiguousFixture.collection});
    expect(ambiguousDryRun.plan.missingSources).toEqual([]);
    expect(ambiguousDryRun.plan.ambiguousSources).toEqual([{
        source                : 'learn/agentos/decisions/0029-harness-docking-design.md',
        normalizedPath        : 'learn/agentos/decisions/0029-harness-docking-design.md',
        adrNumber             : '0029',
        slug                  : 'harness-docking-design',
        reason                : 'MULTIPLE_CANONICAL_DECISIONS',
        candidateCanonicalKeys: [
            'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0029',
            'adr:github.com:220867748:neomjs%2Fneo:0029'
        ]
    }]);
    expect(ambiguousDryRun.plan.refusals[0].code).toBe('KB_LEGACY_ADR_RETIRE_AMBIGUOUS_REPLACEMENT');

    await expect(runLegacyAdrRetirement({
        collection  : ambiguousFixture.collection,
        apply       : true,
        confirmation: APPLY_CONFIRMATION_TOKEN
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_AMBIGUOUS_REPLACEMENT');
    expect(ambiguousFixture.deleteCalls).toEqual([]);

    // 4. Corrupt split-brain canonical rows sharing the same canonicalKey with conflicting slugs
    const conflictingKeyFixture = createCollectionFixture([
        {
            id      : 'canon-engine-adr-0029-a',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0029-docking-design.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0029',
                repositoryId      : '220867748'
            }
        },
        {
            id      : 'canon-engine-adr-0029-b',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0029-conflicting-slug.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0029',
                repositoryId      : '220867748'
            }
        },
        {
            id      : 'legacy-adr-0029',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'adr',
                source  : 'learn/agentos/decisions/0029-harness-docking-design.md'
            }
        }
    ]);
    const conflictDryRun = await runLegacyAdrRetirement({collection: conflictingKeyFixture.collection});
    expect(conflictDryRun.plan.ambiguousSources[0].reason).toBe('CONFLICTING_CANONICAL_DECISION_ROWS');
    await expect(runLegacyAdrRetirement({
        collection  : conflictingKeyFixture.collection,
        apply       : true,
        confirmation: APPLY_CONFIRMATION_TOKEN
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_AMBIGUOUS_REPLACEMENT');
    expect(conflictingKeyFixture.deleteCalls).toEqual([]);
});

for (const [missingId, expectedMissingSource] of [
    ['canon-brain-adr-0019', '.\\learn\\agentos\\decisions\\0019-aiconfig-reactive-provider-ssot.md'],
    ['canon-engine-adr-0029', 'learn/agentos/decisions/0029-harness-docking-design.md']
]) {
    test(`AC-2 removing canonical replacement (${missingId}) surfaces missing source and blocks --apply`, async () => {
        const rows    = createMixedCohortRows().filter(row => row.id !== missingId),
              fixture = createCollectionFixture(rows);

        const dryRun = await runLegacyAdrRetirement({collection: fixture.collection});

        expect(dryRun.plan.missingSources).toEqual([expectedMissingSource]);
        expect(dryRun.plan.refusals).toHaveLength(1);
        expect(dryRun.plan.refusals[0].code).toBe('KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');
        expect(fixture.deleteCalls).toEqual([]);

        await expect(runLegacyAdrRetirement({
            collection    : fixture.collection,
            apply         : true,
            confirmation  : APPLY_CONFIRMATION_TOKEN,
            expectedDigest: dryRun.plan.planDigest
        })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');

        expect(fixture.deleteCalls).toEqual([]);
        expect(fixture.store.size).toBe(rows.length);
    });
}

test('AC-2 write-fence failure aborts before deleting any slice', async () => {
    const fixture = createCollectionFixture(),
          dryRun  = await runLegacyAdrRetirement({collection: fixture.collection});

    let fenceChecks = 0;

    await expect(runLegacyAdrRetirement({
        collection    : fixture.collection,
        apply         : true,
        confirmation  : APPLY_CONFIRMATION_TOKEN,
        expectedDigest: dryRun.plan.planDigest,
        pageSize      : 2,
        async assertWriteFence() {
            fenceChecks += 1;
            const error = new Error('writer drain unacknowledged');
            error.code  = 'KB_LEGACY_ADR_RETIRE_WRITER_DRAIN_UNACKNOWLEDGED';
            throw error;
        }
    })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_WRITER_DRAIN_UNACKNOWLEDGED');

    expect(fenceChecks).toBe(1);
    expect(fixture.deleteCalls).toEqual([]);
    expect(fixture.store.size).toBe(20);
});

test('AC-2 paginated valid --apply deletes candidates in bounded slices, verifies preservation, and retries idempotently', async () => {
    const initialRows = createMixedCohortRows(),
          fixture     = createCollectionFixture(initialRows),
          dryRun      = await runLegacyAdrRetirement({collection: fixture.collection, pageSize: 2});

    let fenceChecks = 0;

    const receipt = await runLegacyAdrRetirement({
        collection    : fixture.collection,
        apply         : true,
        confirmation  : APPLY_CONFIRMATION_TOKEN,
        expectedDigest: dryRun.plan.planDigest,
        pageSize      : 2,
        async assertWriteFence() {
            fenceChecks += 1;
        }
    });

    expect(receipt).toMatchObject({
        apply  : true,
        noOp   : false,
        retired: 4,
        after  : {
            remainingCandidates   : 0,
            scopeTotal            : 13,
            canonicalAdrCounts    : {neo: 3, 'neo-agent-brain': 1},
            canonicalDecisionCount: 4
        }
    });
    expect(fixture.deleteCalls).toEqual([
        ['legacy-adr-0029', 'legacy-adr-win-0019'],
        ['legacy-guide-alt-0001', 'legacy-guide-pkg-0004']
    ]);
    // Two pre-batch fence checks + one post-verification fence check
    expect(fenceChecks).toBe(3);

    const retiredSet = new Set(dryRun.plan.candidateIds);

    for (const row of initialRows) {
        if (retiredSet.has(row.id)) {
            expect(fixture.store.has(row.id)).toBe(false);
        } else {
            expect(fixture.store.get(row.id)).toEqual(row.metadata);
        }
    }

    // Second --apply (even with original digest) is a clean idempotent no-op with 0 deletes
    const second = await runLegacyAdrRetirement({
        collection    : fixture.collection,
        apply         : true,
        confirmation  : APPLY_CONFIRMATION_TOKEN,
        expectedDigest: dryRun.plan.planDigest,
        pageSize      : 2
    });

    expect(second).toMatchObject({
        apply  : true,
        noOp   : true,
        retired: 0,
        after  : {
            remainingCandidates   : 0,
            scopeTotal            : 13,
            canonicalAdrCounts    : {neo: 3, 'neo-agent-brain': 1},
            canonicalDecisionCount: 4
        }
    });
    expect(fixture.deleteCalls).toHaveLength(2);
});

test('AC-2 detects post-delete preservation mismatch and throws KB_LEGACY_ADR_RETIRE_PRESERVATION_VIOLATED', async () => {
    const fixture = createCollectionFixture(createMixedCohortRows(), {
        onDelete({ids, store}) {
            ids.forEach(id => store.delete(id));
            // Simulate collateral loss of an unrelated in-scope row
            store.delete('protected-src');
        }
    });

    await expect(runLegacyAdrRetirement({
        collection  : fixture.collection,
        apply       : true,
        confirmation: APPLY_CONFIRMATION_TOKEN,
        pageSize    : 10
    })).rejects.toMatchObject({
        code   : 'KB_LEGACY_ADR_RETIRE_PRESERVATION_VIOLATED',
        receipt: {
            apply  : true,
            noOp   : false,
            retired: 4,
            after  : {
                remainingCandidates: 0,
                scopeTotal         : 12
            }
        }
    });
});

test('createCommand parses defaults and explicit CLI options without loading runtime services', () => {
    const defaults = createCommand().parse(['node', 'retireLegacyAdrRows']).opts();

    expect(defaults).toEqual({
        apply         : false,
        confirm       : '',
        expectedDigest: '',
        pageSize      : String(DEFAULT_PAGE_SIZE)
    });

    const explicit = createCommand().parse([
        'node',
        'retireLegacyAdrRows',
        '--apply',
        '--confirm', APPLY_CONFIRMATION_TOKEN,
        '--expected-digest', 'f'.repeat(64),
        '--page-size', '50'
    ]).opts();

    expect(explicit).toEqual({
        apply         : true,
        confirm       : APPLY_CONFIRMATION_TOKEN,
        expectedDigest: 'f'.repeat(64),
        pageSize      : '50'
    });
});

test('withAdrRetirementLeaseHeartbeat renews owned lease and refuses lost or unbound leases', async () => {
    const ttl   = 60,
          ticks = [];
    let   now    = 1000,
          renews = 0;

    let current = {
        leaseId         : 'adr-owner',
        token           : 'adr-token',
        kbWriteExclusive: true,
        staleAfterMs    : ttl,
        expiresAt       : new Date(now + ttl).toISOString()
    };

    const renewed = Promise.withResolvers();
    const result  = await withAdrRetirementLeaseHeartbeat({
        acquisition: {lease: current, acquired: true},
        leasePath  : '/private/adr-lease',
        clock      : () => now,
        async inspectLease() {
            return {active: now < Date.parse(current.expiresAt), lease: current};
        },
        async renewLease({token}) {
            expect(token).toBe('adr-token');
            renews += 1;
            current = {...current, expiresAt: new Date(now + ttl).toISOString()};
            renewed.resolve();
            return {renewed: true, lease: current};
        },
        schedule(callback, interval) {
            expect(interval).toBe(20);
            ticks.push(callback);
            return callback;
        },
        cancel(callback) {
            const index = ticks.indexOf(callback);
            if (index >= 0) ticks.splice(index, 1);
        }
    }, async assertLease => {
        await assertLease();
        now += 20;
        ticks.shift()();
        await renewed.promise;
        await new Promise(resolve => setImmediate(resolve));
        now += 45;
        await assertLease();
        return 'ok';
    });

    expect(result).toBe('ok');
    expect(renews).toBe(1);

    await expect(withAdrRetirementLeaseHeartbeat({
        acquisition : {lease: {leaseId: 'x', token: 'y', kbWriteExclusive: false, staleAfterMs: 60, expiresAt: new Date(2000).toISOString()}, acquired: true},
        leasePath   : '/private/adr-lease',
        inspectLease: async () => ({active: true}),
        renewLease  : async () => ({renewed: true})
    }, async () => 'unreachable')).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_WRITER_FENCE_UNBOUND');
});

test('runCli acquires kbWriteExclusive lease and verifies KB writer drain before opening Chroma', () => {
    const cliUrl    = new URL('../../../../../../ai/scripts/maintenance/retireLegacyAdrRows.mjs', import.meta.url).href,
          defragUrl = new URL('../../../../../../ai/services/memory-core/helpers/defragHeal.mjs', import.meta.url).href;

    const script = `
        import assert from 'node:assert/strict';
        import {registerHooks} from 'node:module';
        const cliUrl = ${JSON.stringify(cliUrl)};
        const events = [];
        const closed = {gate: 'closed', leaseId: 'adr-lease-1', inFlightWrites: 0};
        const config = {
            plane: {id: 'plane-a', dataRoot: '/plane/data'},
            orchestrator: {
                dataDir: '/plane/orchestrator',
                heavyMaintenanceLease: {staleAfterMs: 60_000},
                deploymentStateBridge: {
                    directProbeUrls: ['http://mc-server:3000', 'http://kb-server:3000'],
                    directProbeExpectedStatus: 'healthy',
                    directProbeTimeoutMs: 500,
                    bearerTokenFile: null
                }
            }
        };
        const kbConfig = {
            collectionName: 'neo-knowledge-base',
            dummyEmbeddingFunction: null,
            defaultTenantId: 'neo-shared',
            defaultRepoSlug: 'neo'
        };
        const modules = new Map([
            ['../../config.mjs', 'export default ' + JSON.stringify(config)],
            ['../../mcp/server/knowledge-base/config.mjs', 'export default ' + JSON.stringify(kbConfig)],
            ['../../services/knowledge-base/ChromaManager.mjs', [
                'export default {',
                '  async ready() { globalThis.adrFenceEvents.push("chroma-ready"); },',
                '  client: {',
                '    async getCollection(opts) {',
                '      globalThis.adrFenceEvents.push({getCollection: opts.name});',
                '      return {id: "live-col", async get() { return {ids: [], metadatas: []}; }, async delete() {}};',
                '    }',
                '  }',
                '};'
            ].join(' ')],
            ['../../daemons/orchestrator/services/heavyMaintenanceLeasePrimitives.mjs', [
                'const lease = {leaseId: "adr-lease-1", token: "tok-1", kbWriteExclusive: true, staleAfterMs: 60_000, expiresAt: new Date(Date.now() + 60_000).toISOString()};',
                'export function resolveHeavyMaintenanceLeasePath({dataDir}) { return dataDir + "/lease.json"; }',
                'export async function inspectHeavyMaintenanceLease() { return {active: true, lease}; }',
                'export async function renewHeavyMaintenanceLease() { throw new Error("unexpected renewal"); }',
                'export async function withHeavyMaintenanceLease(callback, options) {',
                '  globalThis.adrFenceEvents.push({owner: options.owner, reason: options.reason, kbWriteExclusive: options.kbWriteExclusive});',
                '  return {status: "completed", result: await callback({acquired: true, lease})};',
                '}'
            ].join(' ')],
            ['../diagnostics/mcpHealthcheck.mjs', 'export async function runHealthcheck(opts) { globalThis.adrFenceEvents.push({healthcheck: opts}); return {writeGate: globalThis.adrWriteGate}; }'],
            ['../../services/memory-core/helpers/defragHeal.mjs', 'import {waitForKbWriteDrainAck as wait} from ' +
                JSON.stringify(${JSON.stringify(defragUrl)}) + '; export const waitForKbWriteDrainAck = opts => wait({...opts, timeoutMs: 0});']
        ]);
        globalThis.adrFenceEvents = events;
        const hooks = registerHooks({
            resolve(specifier, context, nextResolve) {
                if (context.parentURL === cliUrl && modules.has(specifier)) {
                    return {url: 'data:text/javascript,' + encodeURIComponent(modules.get(specifier)), shortCircuit: true};
                }
                return nextResolve(specifier, context);
            }
        });
        try {
            const {runCli} = await import(cliUrl);
            await assert.rejects(runCli([process.execPath, 'cli', '--apply']), {code: 'KB_LEGACY_ADR_RETIRE_UNCONFIRMED'});
            assert.deepEqual(events, []);

            globalThis.adrWriteGate = {gate: 'open', leaseId: 'adr-lease-1', inFlightWrites: 0};
            await assert.rejects(runCli([process.execPath, 'cli']), {code: 'KB_LEGACY_ADR_RETIRE_WRITER_DRAIN_UNACKNOWLEDGED'});
            assert.equal(events.includes('chroma-ready'), false);

            events.length = 0;
            globalThis.adrWriteGate = closed;
            const receipt = await runCli([process.execPath, 'cli']);
            assert.equal(receipt.apply, false);
            assert.equal(receipt.noOp, true);
            assert.deepEqual(events[0], {owner: 'kbLegacyAdrRetirement', reason: 'manual-cli', kbWriteExclusive: true});
            assert.equal(events[1].healthcheck.url, 'http://kb-server:3000');
            assert.equal(events[1].healthcheck.reportWriteGate, true);
            assert.equal(events[2], 'chroma-ready');
            assert.deepEqual(events[3], {getCollection: 'neo-knowledge-base'});
        } finally {
            hooks.deregister();
        }
    `;

    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
        encoding: 'utf8',
        timeout : 15_000
    });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
});

test('native Chroma retires legacy un-stamped ADR rows in paginated slices and preserves all non-candidates', async () => {
    test.skip(!process.env.NEO_UNIT_CHROMA_PID, 'The canonical Brain unit config supplies a run-scoped Chroma process.');

    const port = Number(process.env.NEO_CHROMA_PORT_TEST);

    expect(Number.isSafeInteger(port) && port > 0).toBe(true);
    expect(process.env.NEO_CHROMA_DATA_DIR_TEST).toBeTruthy();

    const {ChromaClient} = await import('chromadb'),
          client         = new ChromaClient({
              host    : process.env.NEO_CHROMA_HOST_TEST,
              port,
              ssl     : false,
              database: 'default_database'
          }),
          name           = 'legacy-adr-retirement-' + randomUUID(),
          collection     = await client.createCollection({name, embeddingFunction: null});

    try {
        const rows = createMixedCohortRows();

        // First load everything except the docking-design canonical row to verify native Chroma refuses uncovered source with 0 deletes
        const incompleteRows = rows.filter(row => row.id !== 'canon-engine-adr-0029');
        await collection.add({
            ids       : incompleteRows.map(row => row.id),
            metadatas : incompleteRows.map(row => row.metadata),
            embeddings: incompleteRows.map(() => [1, 0])
        });

        const refusedDryRun = await runLegacyAdrRetirement({collection, pageSize: 2});
        expect(refusedDryRun.plan.missingSources).toEqual(['learn/agentos/decisions/0029-harness-docking-design.md']);
        expect(refusedDryRun.plan.refusals[0].code).toBe('KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');

        await expect(runLegacyAdrRetirement({
            collection    : collection,
            apply         : true,
            confirmation  : APPLY_CONFIRMATION_TOKEN,
            expectedDigest: refusedDryRun.plan.planDigest,
            pageSize      : 2
        })).rejects.toHaveProperty('code', 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT');
        expect(await collection.count()).toBe(incompleteRows.length);

        // Now add the renamed Engine 0029 replacement and verify dry-run -> apply -> preservation -> no-op retry
        const replacementRow = rows.find(row => row.id === 'canon-engine-adr-0029');
        await collection.add({
            ids       : [replacementRow.id],
            metadatas : [replacementRow.metadata],
            embeddings: [[1, 0]]
        });

        const dryRun = await runLegacyAdrRetirement({collection, pageSize: 2});

        expect(dryRun.apply).toBe(false);
        expect(dryRun.retired).toBe(0);
        expect(dryRun.plan.candidateIds).toEqual([
            'legacy-adr-0029',
            'legacy-adr-win-0019',
            'legacy-guide-alt-0001',
            'legacy-guide-pkg-0004'
        ]);
        expect(dryRun.plan.canonicalAdrCounts).toEqual({neo: 3, 'neo-agent-brain': 1});
        expect(dryRun.plan.missingSources).toEqual([]);
        expect(dryRun.plan.ambiguousSources).toEqual([]);
        expect(dryRun.plan.scopeTotal).toBe(17);
        expect(dryRun.plan.refusals).toEqual([]);

        const applied = await runLegacyAdrRetirement({
            collection,
            apply         : true,
            confirmation  : APPLY_CONFIRMATION_TOKEN,
            expectedDigest: dryRun.plan.planDigest,
            pageSize      : 2
        });

        expect(applied).toMatchObject({
            apply  : true,
            noOp   : false,
            retired: 4,
            after  : {
                remainingCandidates   : 0,
                scopeTotal            : 13,
                canonicalAdrCounts    : {neo: 3, 'neo-agent-brain': 1},
                canonicalDecisionCount: 4
            }
        });

        const retiredSet    = new Set(dryRun.plan.candidateIds),
              expectedRows  = rows.filter(row => !retiredSet.has(row.id)),
              remainingPage = await collection.get({include: ['metadatas'], limit: 100});

        expect(remainingPage.ids.slice().sort()).toEqual(expectedRows.map(row => row.id).sort());

        for (const row of expectedRows) {
            const actual = await collection.get({ids: [row.id], include: ['metadatas']});
            expect(actual.metadatas[0]).toEqual(row.metadata);
        }

        const retry = await runLegacyAdrRetirement({
            collection,
            apply         : true,
            confirmation  : APPLY_CONFIRMATION_TOKEN,
            expectedDigest: dryRun.plan.planDigest,
            pageSize      : 2
        });

        expect(retry).toMatchObject({
            apply  : true,
            noOp   : true,
            retired: 0
        });
        expect(await collection.count()).toBe(expectedRows.length);
    } finally {
        await client.deleteCollection({name});
    }
});
