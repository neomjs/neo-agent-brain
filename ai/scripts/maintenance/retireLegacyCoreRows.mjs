import fs                                                                      from 'node:fs/promises';
import path                                                                    from 'node:path';
import Neo                                                                     from 'neo.mjs/src/Neo.mjs';
import * as core                                                               from 'neo.mjs/src/core/_export.mjs';
import {Command}                                                               from 'commander';
import {isEntryModule}                                                         from '../../services/shared/isEntryModule.mjs';
import {writeFileAtomic}                                                       from '../../services/shared/atomicFileWrite.mjs';
import {applyCoreRowRetirement, validateCoreRetirementPlan}                    from './coreRowRetirement.mjs';
import {artifactExtractionIdentities, buildCoreRowRetirementPlan, fingerprint} from './coreRowRetirementPlan.mjs';

/**
 * @module ai.scripts.maintenance.retireLegacyCoreRows
 * @summary Manual, dry-run-first retirement of exact replacement-proven legacy core rows.
 *
 * A private plan contains old snapshots and a byte-bound correspondence. Applying it requires its
 * exact digest and a KB-exclusive maintenance lease. Current artifact bytes, source revisions and
 * landed replacement metadata are rechecked before the executor dispatches any captured old ID.
 * No scheduler or embedding operation is enabled. Preserve a restorable pre-run backup separately:
 * a Chroma delete is irreversible, and an interrupted application retains its durable journal.
 *
 * Usage in the selected plane's orchestrator runtime, which holds the writable maintenance lease:
 *   node ai/scripts/maintenance/retireLegacyCoreRows.mjs --plan-file /private/core-retirement.json
 *   node ai/scripts/maintenance/retireLegacyCoreRows.mjs --plan-file /private/core-retirement.json --apply --confirm <planDigest>
 *
 * The private plan holds full metadata snapshots and the exact ID preview; publish only the bounded
 * stdout receipt. A retry uses the same plan and adjacent progress journal. Runtime service loading
 * may initialize recorder telemetry after lease acquisition; dry run never embeds or mutates KB rows.
 * The selected KB must acknowledge the exclusive lease and drain its writers before any census.
 * Recheck the acknowledgement at deletion and completion boundaries. Chroma provides no rollback or transaction.
 */

const PLAN_SCHEMA = 'neo.legacy-core-retirement-file/v1';
export const DEFAULT_PAGE_SIZE = 2000;

/** @summary Creates a bounded refusal without including corpus content. */
function refuse(code) {
    return Object.assign(new Error(code), {code});
}

/** @summary Reads only a regular private file, refusing symlink and permissive file carriers. */
async function readPrivateFile(filePath, fsModule, missing = false) {
    try {
        const stat = await fsModule.lstat(filePath);
        if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)) {
            throw refuse('KB_CORE_RETIRE_FILE_NOT_PRIVATE');
        }
        return await fsModule.readFile(filePath, 'utf8');
    } catch (error) {
        if (missing && error.code === 'ENOENT') return null;
        throw error;
    }
}

/** @summary Requires an unused output name so planning cannot replace a captured plan or journal. */
async function assertAbsent(filePath, fsModule) {
    try {
        await fsModule.lstat(filePath);
    } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
    }
    throw refuse('KB_CORE_RETIRE_FILE_EXISTS');
}

/** @summary Validates private plan bytes and the correspondence that its digest binds. */
function parsePlanFile(text) {
    const envelope = JSON.parse(text);
    if (envelope.schemaVersion !== PLAN_SCHEMA || !envelope.correspondence
        || typeof envelope.correspondence.text !== 'string') throw refuse('KB_CORE_RETIRE_FILE_INVALID');
    validateCoreRetirementPlan(envelope.plan);
    if (envelope.correspondence.sha256 !== envelope.plan.binding.correspondenceSha256) {
        throw refuse('KB_CORE_RETIRE_CORRESPONDENCE_CHANGED');
    }
    return envelope;
}

/** @summary Produces counts and fingerprints for stdout; the private file retains exact preview IDs. */
function planReceipt(plan) {
    const scope    = plan.binding.scope, legacyByFamily = {};
    const profiles = plan.binding.artifacts.map(artifact => {
        const allowed = artifactExtractionIdentities(artifact);
        const ids     = plan.census.filter(row => row.metadata.tenantId === artifact.tenantId
            && row.metadata.repoSlug === artifact.repoSlug && allowed.has(row.metadata.extractionIdentity))
            .map(row => row.id).sort();
        return {repoSlug: artifact.repoSlug, revision: artifact.revision, extractionIdentity: artifact.extractionIdentity,
            artifactSha256: artifact.sha256, artifactCount: artifact.count, landedCount: ids.length, landedIdDigest: fingerprint(ids)};
    });
    for (const row of plan.census) {
        if (row.metadata.tenantId === scope.tenantId && row.metadata.repoSlug === scope.repoSlug
            && !Object.hasOwn(row.metadata, 'extractionIdentity')) {
            const family = row.metadata.type || 'unknown';
            legacyByFamily[family] = (legacyByFamily[family] || 0) + 1;
        }
    }
    return {
        planDigest: plan.planDigest,
        scope, collectionId: plan.binding.collectionId,
        populationIdDigest: plan.binding.populationIdDigest,
        manifestSha256    : plan.binding.manifestSha256, profiles, legacyByFamily,
        candidateCount    : plan.retirementIds.length,
        noOp              : plan.retirementIds.length === 0,
        retainedCount     : plan.retained.length,
        refusalCount      : plan.refusals.length,
        executable        : plan.executable,
        preservation      : {count: plan.preservation.count, digest: plan.preservation.digest}
    };
}

/**
 * @summary Plans or resumes one retirement inside the caller's maintenance lease.
 * @param {Object} options
 * @param {Object} options.collection Existing selected collection; never created by this operation.
 * @param {Function} options.prepareInputs Reads current selected source artifacts and landed rows.
 * @param {String} options.planPath Explicit absolute private plan path.
 * @param {Boolean} [options.apply=false]
 * @param {String} [options.confirmation=''] Exact plan digest.
 * @param {Number} [options.pageSize=DEFAULT_PAGE_SIZE]
 * @param {Object} [options.fsModule=fs]
 * @param {Function} [options.writeAtomic=writeFileAtomic]
 * @param {Function} [options.assertWriteFence] Rechecks the caller's exclusive writer fence.
 * @returns {Promise<Object>} Bounded operational receipt.
 */
export async function runCoreRetirement({
    collection, prepareInputs, planPath, apply = false, confirmation = '',
    pageSize = DEFAULT_PAGE_SIZE, fsModule = fs, writeAtomic = writeFileAtomic, assertWriteFence
}) {
    if (typeof planPath !== 'string' || !path.isAbsolute(planPath)) throw refuse('KB_CORE_RETIRE_PLAN_PATH_REQUIRED');
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw refuse('KB_CORE_RETIRE_PAGE_SIZE_INVALID');
    const progressPath = planPath + '.progress.json';
    const persist      = (target, value) => writeAtomic(target, JSON.stringify(value) + '\n', {
        fsync: true, mode: 0o600, fsModule
    });
    if (!apply) {
        await assertAbsent(planPath, fsModule);
        await assertAbsent(progressPath, fsModule);
        const inputs = await prepareInputs();
        const plan   = buildCoreRowRetirementPlan(inputs);
        await assertWriteFence?.();
        await persist(planPath, {schemaVersion: PLAN_SCHEMA, plan, correspondence: inputs.correspondence});
        return {apply: false, ...planReceipt(plan)};
    }
    const text     = await readPrivateFile(planPath, fsModule);
    const envelope = parsePlanFile(text), {plan} = envelope;
    if (confirmation !== plan.planDigest) throw refuse('KB_CORE_RETIRE_UNCONFIRMED');
    const correspondence = Object.freeze({...envelope.correspondence});
    const receipt        = await applyCoreRowRetirement({
        collection, plan, confirmation, pageSize, assertWriteFence,
        async revalidate(captured) {
            if (await readPrivateFile(planPath, fsModule) !== text) throw refuse('KB_CORE_RETIRE_FILE_CHANGED');
            const current = await prepareInputs();
            if (current.collectionId !== captured.binding.collectionId
                || fingerprint(current.scope) !== fingerprint(captured.binding.scope)) {
                throw refuse('KB_CORE_RETIRE_COLLECTION_CHANGED');
            }
            const observed = new Map(current.census.map(row => [row.id, row]));
            const targets  = new Set(captured.candidates.flatMap(candidate =>
                candidate.replacements.flatMap(replacement => replacement.ids)));
            const census = captured.census.flatMap(row => {
                if (!targets.has(row.id)) return [{id: row.id, metadata: row.metadata}];
                const fresh = observed.get(row.id);
                return fresh ? [{id: row.id, metadata: fresh.metadata}] : [];
            });
            return buildCoreRowRetirementPlan({
                ...current, census, correspondence, protectedIds: captured.binding.protectedIds
            }).planDigest;
        },
        async readProgress() {
            const saved = await readPrivateFile(progressPath, fsModule, true);
            return saved === null ? null : JSON.parse(saved);
        },
        async writeProgress(progress) {
            // Refuse an existing unsafe carrier; atomicFileWrite owns strict file + directory fsync.
            await readPrivateFile(progressPath, fsModule, true);
            await persist(progressPath, progress);
        }
    });
    return {apply: true, ...receipt};
}

/** @summary Defines the manual CLI without loading any runtime service. */
export function createCommand() {
    return new Command()
        .name('retireLegacyCoreRows')
        .description('Plan or explicitly apply replacement-proven legacy core-row retirement.')
        .requiredOption('--plan-file <absolute-path>', 'Private frozen plan; planning refuses an existing file.')
        .option('--apply', 'Apply the captured plan; requires its exact digest.', false)
        .option('--confirm <digest>', 'Exact plan digest returned by the dry run.', '')
        .option('--brain-revision <sha>', 'Exact checkout revision when the Brain image is unstamped.')
        .option('--page-size <n>', 'Maximum IDs per read/delete batch.', String(DEFAULT_PAGE_SIZE));
}

/**
 * @summary Supervises continuity of one exclusive lease until the retirement callback has settled.
 *
 * Only an owning invocation renews. Inherited invocations observe their parent's lease. A late
 * renewal cannot clear a lost window, even if its token still matches after the old deadline.
 * @param {Object} options Lease acquisition, lease primitives and clock collaborators.
 * @param {Function} run Runs the retirement with a fresh local ownership assertion.
 * @returns {Promise<Object>}
 */
export async function withRetirementLeaseHeartbeat({
    acquisition, leasePath, inspectLease, renewLease, clock = Date.now, schedule = setTimeout, cancel = clearTimeout
}, run) {
    const {lease} = acquisition, {token, leaseId, staleAfterMs} = lease ?? {};
    let expiresAt = Date.parse(lease?.expiresAt), lost = false, stopped = false, timer,
        heartbeat = Promise.resolve();

    const matchingDeadline = candidate => candidate?.token === token && candidate.leaseId === leaseId
        && candidate.kbWriteExclusive === true ? Date.parse(candidate.expiresAt) : NaN;
    const lose = () => {
        lost = true;
        return refuse('KB_CORE_RETIRE_LEASE_LOST');
    };
    if (!token || !leaseId || !Number.isFinite(expiresAt) || !Number.isFinite(staleAfterMs)
        || staleAfterMs <= 0 || !Number.isFinite(matchingDeadline(lease))) {
        throw refuse('KB_CORE_RETIRE_WRITER_FENCE_UNBOUND');
    }

    const assertLease = async () => {
        const previousDeadline = expiresAt;
        if (lost || clock() >= previousDeadline) throw lose();
        const current = await inspectLease({leasePath}).catch(() => null);
        const deadline = matchingDeadline(current?.lease);
        if (lost || !current?.active || !Number.isFinite(deadline) || clock() >= Math.min(deadline, previousDeadline)) {
            throw lose();
        }
        expiresAt = Math.max(expiresAt, deadline);
    };
    const interval = Math.max(1, Math.min(2_147_483_647, Math.floor(staleAfterMs / 3)));
    const maintainLease = async () => {
        await assertLease();
        if (stopped || !acquisition.acquired) return;
        const previousDeadline = expiresAt,
              renewed = await renewLease({leasePath, token, staleAfterMs}),
              deadline = matchingDeadline(renewed.lease);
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

/**
 * @summary Waits for the selected KB to acknowledge the lease and returns a fresh boundary check.
 * @param {Object} lease Acquired or inherited exclusive lease.
 * @param {Object} bridgeConfig Resolved deployment bridge settings.
 * @param {Object} plane Selected data plane from the runtime configuration.
 * @param {Function} assertLease Checks continuous local lease ownership.
 * @returns {Promise<Function>}
 */
async function requireKbWriterDrain(lease, bridgeConfig, plane, assertLease) {
    const leaseId = lease.leaseId,
          url     = bridgeConfig.directProbeUrls.find(candidate => {
              try {
                  return new URL(candidate).hostname === 'kb-server';
              } catch {
                  return false;
              }
          });

    if (!url || !plane.id || !plane.dataRoot) {
        throw refuse('KB_CORE_RETIRE_WRITER_FENCE_UNBOUND');
    }

    const bearerToken = bridgeConfig.bearerTokenFile ? (await fs.readFile(bridgeConfig.bearerTokenFile, 'utf8')).trim() : null;
    const {runHealthcheck} = await import('../diagnostics/mcpHealthcheck.mjs');
    const {waitForKbWriteDrainAck} = await import('../../services/memory-core/helpers/defragHeal.mjs');
    const probeKbWriteGate = async () => (await runHealthcheck({
        url, bearerToken,
        identity             : 'neo-kb-core-retirement-drain',
        clientName           : 'neo-kb-core-retirement-drain',
        expectedStatus       : bridgeConfig.directProbeExpectedStatus,
        timeoutMs            : bridgeConfig.directProbeTimeoutMs,
        expectedPlaneId      : plane.id,
        expectedPlaneDataRoot: plane.dataRoot,
        reportWriteGate      : true
    })).writeGate;

    const assertAcknowledged = async timeoutMs => {
        await assertLease();
        const {acknowledged} = await waitForKbWriteDrainAck({leaseId, probeKbWriteGate, timeoutMs});
        if (!acknowledged) throw refuse('KB_CORE_RETIRE_WRITER_DRAIN_UNACKNOWLEDGED');
        await assertLease();
    };

    await assertAcknowledged();
    return () => assertAcknowledged(0);
}

/**
 * @summary Resolves selected runtime configuration and executes under the KB-exclusive maintenance lease.
 * @param {String[]} [argv=process.argv]
 * @returns {Promise<Object>}
 */
export async function runCli(argv = process.argv) {
    const options = createCommand().parse(argv).opts(), pageSize = Number(options.pageSize);
    if (!path.isAbsolute(options.planFile)) throw refuse('KB_CORE_RETIRE_PLAN_PATH_REQUIRED');
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw refuse('KB_CORE_RETIRE_PAGE_SIZE_INVALID');
    if (options.apply) {
        const saved = parsePlanFile(await readPrivateFile(options.planFile, fs));
        if (options.confirm !== saved.plan.planDigest) throw refuse('KB_CORE_RETIRE_UNCONFIRMED');
    }
    const {default: AiConfig} = await import('../../config.mjs');
    const {inspectHeavyMaintenanceLease, renewHeavyMaintenanceLease, resolveHeavyMaintenanceLeasePath, withHeavyMaintenanceLease} =
        await import('../../daemons/orchestrator/services/heavyMaintenanceLeasePrimitives.mjs');
    const leasePath = resolveHeavyMaintenanceLeasePath({dataDir: AiConfig.orchestrator.dataDir});
    const outcome = await withHeavyMaintenanceLease(acquisition => withRetirementLeaseHeartbeat({
        acquisition, leasePath, inspectLease: inspectHeavyMaintenanceLease, renewLease: renewHeavyMaintenanceLease
    }, async assertLease => {
        const assertWriteFence = await requireKbWriterDrain(acquisition.lease, AiConfig.orchestrator.deploymentStateBridge, AiConfig.plane, assertLease);
        const {default: kbConfig}              = await import('../../mcp/server/knowledge-base/config.mjs');
        const {default: VectorService}         = await import('../../services/knowledge-base/VectorService.mjs');
        const {default: ChromaManager}         = await import('../../services/knowledge-base/ChromaManager.mjs');
        const {prepareCoreRowRetirementInputs} = await import('./coreRowRetirementInputs.mjs');
        await VectorService.ready();
        // Deliberately bypass canonical get-or-create: an absent collection is a refusal.
        const collection = await ChromaManager.client.getCollection({
            name: kbConfig.collectionName, embeddingFunction: kbConfig.dummyEmbeddingFunction
        });
        const scope = VectorService.resolveTenantStamp();
        return runCoreRetirement({
            collection, planPath: options.planFile, apply: options.apply,
            confirmation : options.confirm, pageSize, assertWriteFence,
            prepareInputs: () => prepareCoreRowRetirementInputs({
                collection, vectorService: VectorService,
                scope        : {tenantId: scope.tenantId, repoSlug: scope.repoSlug},
                dataPath     : kbConfig.dataPath,
                brainRoot    : kbConfig.neoRootDir,
                brainRevision: options.brainRevision, pageSize
            })
        });
    }), {
        leasePath,
        owner           : 'kbLegacyCoreRetirement', reason: 'manual-cli',
        staleAfterMs    : AiConfig.orchestrator.heavyMaintenanceLease.staleAfterMs,
        kbWriteExclusive: true,
        // A caller can bind its verified backup to the parent lease; a fresh lease cannot inherit that proof.
        onInheritedTokenStale() {throw refuse('KB_CORE_RETIRE_LEASE_LOST');},
        metadata        : {script: 'ai/scripts/maintenance/retireLegacyCoreRows.mjs'}
    });
    if (!['completed', 'inherited'].includes(outcome.status)) throw refuse('KB_CORE_RETIRE_LEASE_UNAVAILABLE');
    console.log(JSON.stringify(outcome.result, null, 2));
    if (outcome.result.refusalCount) process.exitCode = 1;
    return outcome.result;
}

if (isEntryModule(import.meta.url)) {
    try {
        await runCli();
    } catch (error) {
        console.error(JSON.stringify({code: error.code || 'KB_CORE_RETIRE_INTERRUPTED', receipt: error.receipt}));
        process.exitCode = 1;
    }
}
