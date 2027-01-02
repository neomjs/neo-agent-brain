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
    isCanonicalStampedAdrRow,
    isEvidencedAdrFilePath,
    isLegacyUnstampedAdrRow,
    runLegacyAdrRetirement,
    withAdrRetirementLeaseHeartbeat
} from '../../../../../../ai/scripts/maintenance/retireLegacyAdrRows.mjs';

const ENGINE_IDENTITY = 'a'.repeat(64);
const BRAIN_IDENTITY  = 'b'.repeat(64);
const GUIDE_IDENTITY  = 'c'.repeat(64);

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
 * @summary Creates the full AC-1 mixed-cohort dataset covering canonical, protected, foreign, and legacy rows.
 * @returns {Array<{id: String, metadata: Object}>}
 */
function createMixedCohortRows() {
    return [
        // Canonical stamped Engine ADR row (preserved + counts toward neo canonical replacements)
        {
            id      : 'canon-engine-adr-0001',
            metadata: {
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                type              : 'adr',
                sourcePath        : 'learn/agentos/decisions/0001-engine-architecture.md',
                source            : 'learn/agentos/decisions/0001-engine-architecture.md',
                extractionIdentity: ENGINE_IDENTITY,
                canonicalKey      : 'adr:github.com:220867748:neomjs%2Fneo:0001',
                repositoryId      : '220867748'
            }
        },
        // Canonical stamped Brain ADR row (preserved + counts toward neo-agent-brain canonical replacements)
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
                repositoryId      : '1344062228'
            }
        },
        // Pre-profile canonicalKey-only ADR row (preserved — never retired)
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
            id      : 'legacy-guide-pkg-0010',
            metadata: {
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                type    : 'guide',
                source  : 'node_modules/neo.mjs/learn/agentos/decisions/0010-package-path.md'
            }
        },
        // Legacy un-stamped ADR with Windows separators and leading `./` (CANDIDATE)
        {
            id      : 'legacy-adr-win-0012',
            metadata: {
                tenantId  : 'neo-shared',
                repoSlug  : 'neo',
                type      : 'adr',
                sourcePath: '.\\learn\\agentos\\decisions\\0012-win-sep.md'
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

test('pure helpers classify evidenced ADR paths, legacy rows, canonical rows, and digests', () => {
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

    expect(isEvidencedAdrFilePath('learn/agentos/decisions/README.md')).toBe(false);
    expect(isEvidencedAdrFilePath('learn/agentos/decisions/sub/0001-nested.md')).toBe(false);
    expect(isEvidencedAdrFilePath('learn/agentos/decisions2/0001-wrong-root.md')).toBe(false);
    expect(isEvidencedAdrFilePath('learn/guides/0001-not-an-adr.md')).toBe(false);
    expect(isEvidencedAdrFilePath('')).toBe(false);
    expect(isEvidencedAdrFilePath(null)).toBe(false);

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

    const d1 = computePlanDigest({collectionId: 'col-1', scope: DEFAULT_SCOPE, candidateIds: ['b', 'a']}),
          d2 = computePlanDigest({collectionId: 'col-1', scope: DEFAULT_SCOPE, candidateIds: ['a', 'b']}),
          d3 = computePlanDigest({collectionId: 'col-2', scope: DEFAULT_SCOPE, candidateIds: ['a', 'b']});

    expect(d1).toMatch(/^[a-f0-9]{64}$/u);
    expect(d1).toBe(d2);
    expect(d1).not.toBe(d3);
});

test('AC-1 mixed cohort selects only un-stamped legacy ADR rows in scope and preserves all others', async () => {
    const {collection} = createCollectionFixture(),
          plan         = await buildLegacyAdrRetirementPlan({collection, pageSize: 3});

    expect(plan.collectionId).toBe('kb-fixture-collection');
    expect(plan.scope).toEqual(DEFAULT_SCOPE);
    expect(plan.candidateIds).toEqual([
        'legacy-adr-0029',
        'legacy-adr-win-0012',
        'legacy-guide-alt-0001',
        'legacy-guide-pkg-0010'
    ]);
    expect(plan.candidateCount).toBe(4);
    expect(plan.byType).toEqual({adr: 2, guide: 2});
    expect(plan.uniqueSources).toEqual([
        '.\\learn\\agentos\\decisions\\0012-win-sep.md',
        'learn/agentos/decisions/0029-harness-docking-design.md',
        'learn/decisions/0001-alt.md',
        'node_modules/neo.mjs/learn/agentos/decisions/0010-package-path.md'
    ]);
    expect(plan.canonicalAdrCounts).toEqual({neo: 1, 'neo-agent-brain': 1});
    // 18 total rows minus 3 outside neo-shared/neo (canon-brain, foreign-tenant, foreign-repo) = 15 in scope
    expect(plan.scopeTotal).toBe(15);
    expect(plan.preservedScopeCount).toBe(11);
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
    expect(fixture.store.size).toBe(18);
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
    expect(fixture.store.size).toBe(18);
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
    expect(fixture.store.size).toBe(18);
});

for (const missingId of ['canon-brain-adr-0019', 'canon-engine-adr-0001']) {
    test(`AC-2 missing canonical replacement (${missingId}) records refusal and blocks --apply`, async () => {
        const rows    = createMixedCohortRows().filter(row => row.id !== missingId),
              fixture = createCollectionFixture(rows);

        const dryRun = await runLegacyAdrRetirement({collection: fixture.collection});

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
    expect(fixture.store.size).toBe(18);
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
            remainingCandidates: 0,
            scopeTotal         : 11,
            canonicalAdrCounts : {neo: 1, 'neo-agent-brain': 1}
        }
    });
    expect(fixture.deleteCalls).toEqual([
        ['legacy-adr-0029', 'legacy-adr-win-0012'],
        ['legacy-guide-alt-0001', 'legacy-guide-pkg-0010']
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
            remainingCandidates: 0,
            scopeTotal         : 11,
            canonicalAdrCounts : {neo: 1, 'neo-agent-brain': 1}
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
                scopeTotal         : 10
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
    let   now   = 1000,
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
        acquisition : {lease: current, acquired: true},
        leasePath   : '/private/adr-lease',
        clock       : () => now,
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

        await collection.add({
            ids       : rows.map(row => row.id),
            metadatas : rows.map(row => row.metadata),
            embeddings: rows.map(() => [1, 0])
        });

        const dryRun = await runLegacyAdrRetirement({collection, pageSize: 2});

        expect(dryRun.apply).toBe(false);
        expect(dryRun.retired).toBe(0);
        expect(dryRun.plan.candidateIds).toEqual([
            'legacy-adr-0029',
            'legacy-adr-win-0012',
            'legacy-guide-alt-0001',
            'legacy-guide-pkg-0010'
        ]);
        expect(dryRun.plan.canonicalAdrCounts).toEqual({neo: 1, 'neo-agent-brain': 1});
        expect(dryRun.plan.scopeTotal).toBe(15);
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
                remainingCandidates: 0,
                scopeTotal         : 11,
                canonicalAdrCounts : {neo: 1, 'neo-agent-brain': 1}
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
