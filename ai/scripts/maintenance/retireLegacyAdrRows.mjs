import {createHash}                       from 'node:crypto';
import fs                                 from 'node:fs/promises';
import Neo                                from 'neo.mjs/src/Neo.mjs';
import * as core                          from 'neo.mjs/src/core/_export.mjs';
import {Command}                          from 'commander';
import {EVIDENCED_ADR_TERRITORY_ROOTS}    from '../../services/knowledge-base/helpers/coreCorpusProfilePlan.mjs';
import {ADR_FILE_REGEX, createCodedError} from '../../services/shared/adrIdentityCodec.mjs';
import {isEntryModule}                    from '../../services/shared/isEntryModule.mjs';

/**
 * @module ai.scripts.maintenance.retireLegacyAdrRows
 * @summary One-shot, dry-run-first retirement of legacy un-stamped ADR rows in the KB collection.
 *
 * Legacy ADR rows (`type: 'adr'` or `type: 'guide'`) under evidenced ADR territory roots without
 * `extractionIdentity`, `canonicalKey`, or `repositoryId` stamps can remain after canonical
 * profile-driven ADR ingestion lands for both `neo` and `neo-agent-brain`. This CLI plans the
 * exact candidate population by default and deletes only with explicit confirmation, optional
 * digest pinning, canonical replacement proof across both core repositories, and a KB-exclusive
 * heavy-maintenance lease with writer-drain acknowledgement.
 *
 * Usage:
 *   node ai/scripts/maintenance/retireLegacyAdrRows.mjs
 *   node ai/scripts/maintenance/retireLegacyAdrRows.mjs --apply --confirm CONFIRM_RETIRE_LEGACY_ADR_ROWS --expected-digest <sha256>
 */

/**
 * @summary Required explicit `--confirm` token for mutating `--apply` runs.
 * @type {String}
 */
export const APPLY_CONFIRMATION_TOKEN = 'CONFIRM_RETIRE_LEGACY_ADR_ROWS';

/**
 * @summary Default pagination batch size for Chroma reads and bounded deletes.
 * @type {Number}
 */
export const DEFAULT_PAGE_SIZE = 2000;

/**
 * @summary Default legacy ADR ownership scope in the shared Knowledge Base collection.
 * @type {Readonly<{tenantId: String, repoSlug: String}>}
 */
export const DEFAULT_SCOPE = Object.freeze({tenantId: 'neo-shared', repoSlug: 'neo'});

/**
 * @summary Core repositories that must each hold canonical stamped ADR replacements before deletion.
 * @type {ReadonlyArray<String>}
 */
export const REQUIRED_CANONICAL_REPOS = Object.freeze(['neo', 'neo-agent-brain']);

/**
 * @summary Legacy chunk types eligible for un-stamped ADR retirement.
 * @type {Readonly<Set<String>>}
 */
export const LEGACY_ADR_TYPES = Object.freeze(new Set(['adr', 'guide']));

/**
 * @summary Canonical 64-character lowercase SHA-256 hex pattern for `extractionIdentity`.
 * @type {RegExp}
 */
export const EXTRACTION_IDENTITY_RE = /^[a-f0-9]{64}$/u;

/** @summary Reports whether a metadata field carries a non-empty scalar value. */
function hasNonEmptyMetadataValue(value) {
    return typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
}

/** @summary Validates pagination size before scanning or deleting rows. */
function assertPageSize(pageSize) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_PAGE_SIZE_INVALID', `Invalid pageSize: ${String(pageSize)}`);
    }
}

/**
 * @summary Checks whether a path resolves directly to a numbered ADR markdown file under an
 * evidenced ADR territory root (`learn/agentos/decisions` or `learn/decisions`).
 * @param {String} rawPath Candidate `sourcePath` or `source` value.
 * @returns {Boolean}
 */
export function isEvidencedAdrFilePath(rawPath) {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return false;

    let normalized = rawPath.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

    if (normalized.startsWith('node_modules/neo.mjs/')) {
        normalized = normalized.slice('node_modules/neo.mjs/'.length);
    }

    for (const root of EVIDENCED_ADR_TERRITORY_ROOTS) {
        const prefix = `${root}/`;
        if (!normalized.startsWith(prefix)) continue;

        const filename = normalized.slice(prefix.length);
        if (!filename.includes('/') && ADR_FILE_REGEX.test(filename)) return true;
    }

    return false;
}

/**
 * @summary Identifies an un-stamped legacy ADR row eligible for retirement in the target scope.
 * @param {Object} metadata Chroma row metadata.
 * @param {Object} [scope=DEFAULT_SCOPE] Exact `{tenantId, repoSlug}` scope.
 * @returns {Boolean}
 */
export function isLegacyUnstampedAdrRow(metadata, scope = DEFAULT_SCOPE) {
    if (!metadata || typeof metadata !== 'object' || !scope || typeof scope !== 'object') return false;
    if (metadata.tenantId !== scope.tenantId || metadata.repoSlug !== scope.repoSlug) return false;
    if (Object.hasOwn(metadata, 'extractionIdentity')) return false;
    if (hasNonEmptyMetadataValue(metadata.canonicalKey) || hasNonEmptyMetadataValue(metadata.repositoryId)) return false;
    if (!LEGACY_ADR_TYPES.has(metadata.type)) return false;

    return isEvidencedAdrFilePath(metadata.sourcePath ?? metadata.source);
}

/**
 * @summary Identifies a canonical profile-stamped ADR row for one tenant and repository.
 * @param {Object} metadata Chroma row metadata.
 * @param {Object} [target={}] Target `{tenantId, repoSlug}` coordinates.
 * @param {String} [target.tenantId]
 * @param {String} [target.repoSlug]
 * @returns {Boolean}
 */
export function isCanonicalStampedAdrRow(metadata, {tenantId, repoSlug} = {}) {
    if (!metadata || typeof metadata !== 'object' || !tenantId || !repoSlug) return false;
    if (metadata.tenantId !== tenantId || metadata.repoSlug !== repoSlug || metadata.type !== 'adr') return false;
    if (typeof metadata.extractionIdentity !== 'string' || !EXTRACTION_IDENTITY_RE.test(metadata.extractionIdentity)) return false;
    if (typeof metadata.canonicalKey !== 'string' || !metadata.canonicalKey.startsWith('adr:') || metadata.canonicalKey.length <= 4) return false;

    return typeof metadata.repositoryId === 'string' && metadata.repositoryId.trim().length > 0;
}

/**
 * @summary Computes a deterministic SHA-256 hex digest over collection, scope, and sorted candidate IDs.
 * @param {Object} options
 * @param {String} options.collectionId Collection identifier.
 * @param {Object} options.scope Target `{tenantId, repoSlug}` scope.
 * @param {String[]} options.candidateIds Candidate row IDs to retire.
 * @returns {String} 64-character lowercase SHA-256 hex digest.
 */
export function computePlanDigest({collectionId, scope, candidateIds}) {
    const payload = JSON.stringify({
        collectionId: String(collectionId ?? ''),
        scope       : {tenantId: String(scope?.tenantId ?? ''), repoSlug: String(scope?.repoSlug ?? '')},
        candidateIds: [...(candidateIds ?? [])].sort()
    });

    return createHash('sha256').update(payload).digest('hex');
}

/** @summary Paginates a Chroma `collection.get` filter query without omitting trailing pages. */
async function scanCollectionPages(collection, {where, include, pageSize}) {
    const ids              = [],
          metadatas        = [],
          seen             = new Set(),
          includeMetadatas = include.includes('metadatas');

    for (let offset = 0; ; offset += pageSize) {
        const page    = await collection.get({where, include, limit: pageSize, offset}),
              pageIds = Array.isArray(page?.ids) ? page.ids : [];

        if (includeMetadatas && (!Array.isArray(page?.metadatas) || page.metadatas.length !== pageIds.length)) {
            throw createCodedError('KB_LEGACY_ADR_RETIRE_METADATA_UNREADABLE', 'Chroma page returned mismatched metadata length.');
        }

        for (let i = 0; i < pageIds.length; i++) {
            const id = pageIds[i];
            if (seen.has(id)) continue;

            seen.add(id);
            ids.push(id);
            if (includeMetadatas) metadatas.push(page.metadatas[i]);
        }

        if (pageIds.length < pageSize) break;
    }

    return {ids, metadatas};
}

/**
 * @summary Scans the target KB collection and builds a deterministic legacy ADR retirement plan.
 * @param {Object} options
 * @param {Object} options.collection Existing Chroma collection handle.
 * @param {Object} [options.scope=DEFAULT_SCOPE] Target `{tenantId, repoSlug}` scope.
 * @param {Number} [options.pageSize=DEFAULT_PAGE_SIZE] Pagination page size.
 * @returns {Promise<Object>} Structured retirement plan with candidate IDs, counts, digest, and refusals.
 */
export async function buildLegacyAdrRetirementPlan({collection, scope = DEFAULT_SCOPE, pageSize = DEFAULT_PAGE_SIZE}) {
    if (!collection || typeof collection.get !== 'function') {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_INVALID_COLLECTION', 'A Chroma collection with get() is required.');
    }

    if (!scope || typeof scope.tenantId !== 'string' || !scope.tenantId || typeof scope.repoSlug !== 'string' || !scope.repoSlug) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_INVALID_SCOPE', 'A non-empty {tenantId, repoSlug} scope is required.');
    }

    assertPageSize(pageSize);

    const normalizedScope = {tenantId: scope.tenantId, repoSlug: scope.repoSlug},
          collectionId    = String(collection.id ?? collection.name ?? '');

    const candidateScan = await scanCollectionPages(collection, {
        where  : {$and: [{tenantId: normalizedScope.tenantId}, {repoSlug: normalizedScope.repoSlug}, {type: {$in: [...LEGACY_ADR_TYPES]}}]},
        include: ['metadatas'],
        pageSize
    });

    const candidateIds = [],
          byType       = {adr: 0, guide: 0},
          sourceSet    = new Set();

    for (let i = 0; i < candidateScan.ids.length; i++) {
        const metadata = candidateScan.metadatas[i];
        if (!isLegacyUnstampedAdrRow(metadata, normalizedScope)) continue;

        candidateIds.push(candidateScan.ids[i]);
        byType[metadata.type] += 1;
        sourceSet.add(String(metadata.sourcePath ?? metadata.source));
    }

    candidateIds.sort();

    const scopeScan = await scanCollectionPages(collection, {
        where  : {$and: [{tenantId: normalizedScope.tenantId}, {repoSlug: normalizedScope.repoSlug}]},
        include: [],
        pageSize
    });

    const canonicalScan = await scanCollectionPages(collection, {
        where  : {$and: [{tenantId: normalizedScope.tenantId}, {repoSlug: {$in: [...REQUIRED_CANONICAL_REPOS]}}, {type: 'adr'}]},
        include: ['metadatas'],
        pageSize
    });

    const canonicalAdrCounts = Object.fromEntries(REQUIRED_CANONICAL_REPOS.map(repo => [repo, 0]));

    for (let i = 0; i < canonicalScan.ids.length; i++) {
        const metadata = canonicalScan.metadatas[i],
              repoSlug = metadata?.repoSlug;

        if (REQUIRED_CANONICAL_REPOS.includes(repoSlug) && isCanonicalStampedAdrRow(metadata, {tenantId: normalizedScope.tenantId, repoSlug})) {
            canonicalAdrCounts[repoSlug] += 1;
        }
    }

    const missingRepos = REQUIRED_CANONICAL_REPOS.filter(repo => canonicalAdrCounts[repo] <= 0),
          refusals     = [];

    if (candidateIds.length > 0 && missingRepos.length > 0) {
        refusals.push({
            code              : 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT',
            message           : `Canonical stamped ADR replacement rows are absent for: ${missingRepos.join(', ')}.`,
            missingRepos,
            canonicalAdrCounts: {...canonicalAdrCounts}
        });
    }

    const scopeTotal     = scopeScan.ids.length,
          candidateCount = candidateIds.length;

    return {
        collectionId,
        scope              : normalizedScope,
        candidateIds,
        candidateCount,
        byType,
        uniqueSources      : [...sourceSet].sort(),
        canonicalAdrCounts,
        scopeTotal,
        preservedScopeCount: scopeTotal - candidateCount,
        planDigest         : computePlanDigest({collectionId, scope: normalizedScope, candidateIds}),
        refusals
    };
}

/**
 * @summary Executes dry-run planning or confirmed, fenced, paginated retirement of legacy ADR rows.
 * @param {Object} options
 * @param {Object} options.collection Existing Chroma collection handle.
 * @param {Object} [options.scope=DEFAULT_SCOPE] Target `{tenantId, repoSlug}` scope.
 * @param {Boolean} [options.apply=false] When `true`, deletes matched candidate rows after all safety checks pass.
 * @param {String} [options.confirmation=''] Must equal `APPLY_CONFIRMATION_TOKEN` when `apply` is `true`.
 * @param {String} [options.expectedDigest=''] Optional plan digest pin verified before deletion.
 * @param {Number} [options.pageSize=DEFAULT_PAGE_SIZE] Pagination size for scans and delete batches.
 * @param {Function|null} [options.assertWriteFence=null] Async writer-fence check before each delete slice and after verification.
 * @returns {Promise<Object>} Structured operational receipt.
 */
export async function runLegacyAdrRetirement({
    collection, scope = DEFAULT_SCOPE, apply = false, confirmation = '',
    expectedDigest = '', pageSize = DEFAULT_PAGE_SIZE, assertWriteFence = null
}) {
    assertPageSize(pageSize);

    if (apply && confirmation !== APPLY_CONFIRMATION_TOKEN) {
        throw createCodedError(
            'KB_LEGACY_ADR_RETIRE_UNCONFIRMED',
            `Applying legacy ADR retirement requires --confirm ${APPLY_CONFIRMATION_TOKEN}.`
        );
    }

    const plan = await buildLegacyAdrRetirementPlan({collection, scope, pageSize});

    if (!apply) {
        return {apply: false, noOp: plan.candidateCount === 0, retired: 0, plan, after: null};
    }

    if (plan.candidateIds.length === 0) {
        return {
            apply  : true,
            noOp   : true,
            retired: 0,
            plan,
            after  : {remainingCandidates: 0, scopeTotal: plan.scopeTotal, canonicalAdrCounts: {...plan.canonicalAdrCounts}}
        };
    }

    if (expectedDigest && expectedDigest !== plan.planDigest) {
        throw createCodedError(
            'KB_LEGACY_ADR_RETIRE_DIGEST_MISMATCH',
            `Expected plan digest ${expectedDigest} did not match live plan digest ${plan.planDigest}.`
        );
    }

    if (plan.refusals.length > 0) {
        throw createCodedError(plan.refusals[0].code, plan.refusals[0].message);
    }

    let retired = 0;

    for (let offset = 0; offset < plan.candidateIds.length; offset += pageSize) {
        const batch = plan.candidateIds.slice(offset, offset + pageSize);
        await assertWriteFence?.();
        await collection.delete({ids: batch});
        retired += batch.length;
    }

    const postPlan           = await buildLegacyAdrRetirementPlan({collection, scope, pageSize}),
          after              = {
              remainingCandidates: postPlan.candidateCount,
              scopeTotal         : postPlan.scopeTotal,
              canonicalAdrCounts : postPlan.canonicalAdrCounts
          },
          canonicalPreserved = REQUIRED_CANONICAL_REPOS.every(
              repo => postPlan.canonicalAdrCounts[repo] === plan.canonicalAdrCounts[repo]
          );

    if (after.remainingCandidates !== 0 || after.scopeTotal !== plan.scopeTotal - retired || !canonicalPreserved) {
        const error = createCodedError(
            'KB_LEGACY_ADR_RETIRE_PRESERVATION_VIOLATED',
            `Post-delete preservation failed: remainingCandidates=${after.remainingCandidates}, ` +
            `scopeTotal=${after.scopeTotal} (expected ${plan.scopeTotal - retired}).`
        );
        error.receipt = {apply: true, noOp: false, retired, plan, after};
        throw error;
    }

    await assertWriteFence?.();

    return {apply: true, noOp: false, retired, plan, after};
}

/**
 * @summary Defines the manual Commander CLI without importing any runtime service.
 * @returns {Command}
 */
export function createCommand() {
    return new Command()
        .name('retireLegacyAdrRows')
        .description('Plan or explicitly apply one-shot retirement of legacy un-stamped ADR rows.')
        .option('--apply', 'Delete matched legacy un-stamped ADR rows; requires explicit --confirm token.', false)
        .option('--confirm <token>', `Explicit confirmation token (${APPLY_CONFIRMATION_TOKEN}).`, '')
        .option('--expected-digest <sha256>', 'Optional dry-run plan digest pin verified before deletion.', '')
        .option('--page-size <n>', 'Maximum IDs per Chroma read/delete batch.', String(DEFAULT_PAGE_SIZE));
}

/**
 * @summary Supervises continuity of one KB-exclusive maintenance lease until the callback settles.
 * @param {Object} options Lease acquisition, lease primitives, and clock collaborators.
 * @param {Function} run Async callback receiving a fresh local lease assertion helper.
 * @returns {Promise<*>}
 */
export async function withAdrRetirementLeaseHeartbeat({
    acquisition, leasePath, inspectLease, renewLease,
    clock = Date.now, schedule = setTimeout, cancel = clearTimeout
}, run) {
    const {lease}                        = acquisition,
          {token, leaseId, staleAfterMs} = lease ?? {};
    let   expiresAt                      = Date.parse(lease?.expiresAt),
          lost                           = false,
          stopped                        = false,
          timer,
          heartbeat                      = Promise.resolve();

    const matchingDeadline = candidate => candidate?.token === token && candidate.leaseId === leaseId
        && candidate.kbWriteExclusive === true ? Date.parse(candidate.expiresAt) : NaN;
    const lose = () => {
        lost = true;
        return createCodedError('KB_LEGACY_ADR_RETIRE_LEASE_LOST', 'KB-exclusive maintenance lease was lost.');
    };

    if (!token || !leaseId || !Number.isFinite(expiresAt) || !Number.isFinite(staleAfterMs)
        || staleAfterMs <= 0 || !Number.isFinite(matchingDeadline(lease))) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_WRITER_FENCE_UNBOUND', 'KB-exclusive maintenance lease metadata is unbound.');
    }

    const assertLease = async () => {
        const previousDeadline = expiresAt;
        if (lost || clock() >= previousDeadline) throw lose();

        const current  = await inspectLease({leasePath}).catch(() => null),
              deadline = matchingDeadline(current?.lease);

        if (lost || !current?.active || !Number.isFinite(deadline) || clock() >= Math.min(deadline, previousDeadline)) {
            throw lose();
        }
        expiresAt = Math.max(expiresAt, deadline);
    };

    const interval      = Math.max(1, Math.min(2_147_483_647, Math.floor(staleAfterMs / 3)));
    const maintainLease = async () => {
        await assertLease();
        if (stopped || !acquisition.acquired) return;

        const previousDeadline = expiresAt,
              renewed          = await renewLease({leasePath, token, staleAfterMs}),
              deadline         = matchingDeadline(renewed.lease);

        if (!renewed.renewed || clock() >= previousDeadline || !Number.isFinite(deadline)
            || deadline <= previousDeadline || clock() >= deadline) {
            throw lose();
        }
        expiresAt = deadline;
    };

    const scheduleHeartbeat = () => {
        timer = schedule(() => {
            if (stopped) return;
            heartbeat = maintainLease().then(() => {
                if (!stopped) scheduleHeartbeat();
            }).catch(() => {lost = true;});
        }, interval);
        timer?.unref?.();
    };

    scheduleHeartbeat();

    let result;
    try {
        result = await run(assertLease);
    } finally {
        stopped = true;
        cancel(timer);
        await heartbeat;
    }

    if (lost) throw lose();
    return result;
}

/** @summary Waits for the selected KB server to acknowledge the exclusive lease and returns a boundary recheck. */
async function requireKbWriterDrain(lease, assertLease) {
    const {default: AiConfig} = await import('../../config.mjs'),
          bridge              = AiConfig.orchestrator.deploymentStateBridge,
          plane               = AiConfig.plane,
          leaseId             = lease.leaseId,
          url                 = bridge.directProbeUrls.find(candidate => {
              try {
                  return new URL(candidate).hostname === 'kb-server';
              } catch {
                  return false;
              }
          });

    if (!url || !plane.id || !plane.dataRoot) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_WRITER_FENCE_UNBOUND', 'KB writer-drain healthcheck coordinates are unbound.');
    }

    const bearerToken              = bridge.bearerTokenFile ? (await fs.readFile(bridge.bearerTokenFile, 'utf8')).trim() : null,
          {runHealthcheck}         = await import('../diagnostics/mcpHealthcheck.mjs'),
          {waitForKbWriteDrainAck} = await import('../../services/memory-core/helpers/defragHeal.mjs');

    const probeKbWriteGate = async () => (await runHealthcheck({
        url,
        bearerToken,
        identity             : 'neo-kb-legacy-adr-retirement-drain',
        clientName           : 'neo-kb-legacy-adr-retirement-drain',
        expectedStatus       : bridge.directProbeExpectedStatus,
        timeoutMs            : bridge.directProbeTimeoutMs,
        expectedPlaneId      : plane.id,
        expectedPlaneDataRoot: plane.dataRoot,
        reportWriteGate      : true
    })).writeGate;

    const assertAcknowledged = async timeoutMs => {
        await assertLease();
        const {acknowledged} = await waitForKbWriteDrainAck({leaseId, probeKbWriteGate, timeoutMs});
        if (!acknowledged) throw createCodedError('KB_LEGACY_ADR_RETIRE_WRITER_DRAIN_UNACKNOWLEDGED', 'KB server did not acknowledge writer drain.');
        await assertLease();
    };

    await assertAcknowledged();
    return () => assertAcknowledged(0);
}

/**
 * @summary Parses CLI options, acquires the KB-exclusive maintenance lease, verifies writer drain,
 * and runs legacy ADR retirement against the selected KB collection.
 * @param {String[]} [argv=process.argv] Process argument vector.
 * @returns {Promise<Object>} Structured operational receipt.
 */
export async function runCli(argv = process.argv) {
    const options  = createCommand().parse(argv).opts(),
          pageSize = Number(options.pageSize);

    assertPageSize(pageSize);

    if (options.apply && options.confirm !== APPLY_CONFIRMATION_TOKEN) {
        throw createCodedError(
            'KB_LEGACY_ADR_RETIRE_UNCONFIRMED',
            `Applying legacy ADR retirement requires --confirm ${APPLY_CONFIRMATION_TOKEN}.`
        );
    }

    const {default: AiConfig} = await import('../../config.mjs'),
          {
              inspectHeavyMaintenanceLease,
              renewHeavyMaintenanceLease,
              resolveHeavyMaintenanceLeasePath,
              withHeavyMaintenanceLease
          }                   = await import('../../daemons/orchestrator/services/heavyMaintenanceLeasePrimitives.mjs'),
          leasePath           = resolveHeavyMaintenanceLeasePath({dataDir: AiConfig.orchestrator.dataDir});

    const outcome = await withHeavyMaintenanceLease(acquisition => withAdrRetirementLeaseHeartbeat({
        acquisition,
        leasePath,
        inspectLease: inspectHeavyMaintenanceLease,
        renewLease  : renewHeavyMaintenanceLease
    }, async assertLease => {
        const assertWriteFence        = await requireKbWriterDrain(acquisition.lease, assertLease),
              {default: kbConfig}      = await import('../../mcp/server/knowledge-base/config.mjs'),
              {default: ChromaManager} = await import('../../services/knowledge-base/ChromaManager.mjs');

        await ChromaManager.ready();

        // Bypass get-or-create: an absent KB collection is a hard refusal.
        const collection = await ChromaManager.client.getCollection({
            name             : kbConfig.collectionName,
            embeddingFunction: kbConfig.dummyEmbeddingFunction
        });

        return runLegacyAdrRetirement({
            collection,
            scope         : {tenantId: kbConfig.defaultTenantId, repoSlug: kbConfig.defaultRepoSlug},
            apply         : options.apply,
            confirmation  : options.confirm,
            expectedDigest: options.expectedDigest,
            pageSize,
            assertWriteFence
        });
    }), {
        leasePath,
        owner           : 'kbLegacyAdrRetirement',
        reason          : 'manual-cli',
        staleAfterMs    : AiConfig.orchestrator.heavyMaintenanceLease.staleAfterMs,
        kbWriteExclusive: true,
        onInheritedTokenStale() {
            throw createCodedError('KB_LEGACY_ADR_RETIRE_LEASE_LOST', 'Inherited maintenance lease became stale.');
        },
        metadata: {script: 'ai/scripts/maintenance/retireLegacyAdrRows.mjs'}
    });

    if (!['completed', 'inherited'].includes(outcome.status)) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_LEASE_UNAVAILABLE', `Heavy maintenance lease unavailable (${outcome.status}).`);
    }

    console.log(JSON.stringify(outcome.result, null, 2));

    if (outcome.result.plan.refusals.length > 0) {
        process.exitCode = 1;
    }

    return outcome.result;
}

if (isEntryModule(import.meta.url)) {
    try {
        await runCli();
    } catch (error) {
        console.error(JSON.stringify({code: error.code || 'KB_LEGACY_ADR_RETIRE_INTERRUPTED', message: error.message, receipt: error.receipt}));
        process.exitCode = 1;
    }
}
