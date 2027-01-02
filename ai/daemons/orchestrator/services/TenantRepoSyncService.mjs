import fs                                                                                                        from 'fs-extra';
import {createHmac, randomBytes}                                                                                 from 'node:crypto';
import path                                                                                                      from 'node:path';
import Base                                                                                                      from 'neo.mjs/src/core/Base.mjs';
import AiConfig                                                                                                  from '../../../config.mjs';
import GitMirror                                                                                                 from '../../../services/knowledge-base/helpers/gitMirror.mjs';
import TextEmbeddingService                                                                                      from '../../../services/memory-core/TextEmbeddingService.mjs';
import {createBoundedRetryGate}                                                                                  from '../../../services/shared/boundedRetryGate.mjs';
import {writeFileAtomic}                                                                                         from '../../../services/shared/atomicFileWrite.mjs';
import {buildEmbeddingProbeBlock, buildEmbeddingProbeInput, EMBEDDING_PROBE_BAND_FRACTION, projectProbeCoverage} from '../../../services/shared/embeddingProbe.mjs';
import {resolveEmbeddingAdmissionBand}                                                                           from '../../../embeddingSafeBand.mjs';
import {
    BOUNDED_KB_ERROR_CODE_PATTERN,
    KB_VECTOR_EMBED_PROVIDER_CIRCUIT_OPEN,
    KB_VECTOR_EMBED_UNCLASSIFIED,
    formatEmbedFailureTrace
} from '../../../services/knowledge-base/helpers/embedFailureClassification.mjs';
import {
    buildIngestEnvelope,
    createTenantRepoMaterializationDigest
} from '../../../services/knowledge-base/helpers/tenantRepoIngestEnvelopeBuilder.mjs';
import RepositoryClassHierarchyResolver
    from '../../../services/knowledge-base/helpers/repositoryClassHierarchyResolver.mjs';
import {assertNoCoreCorpusAcquisitionOverlap}
    from '../../../services/knowledge-base/helpers/coreCorpusProfilePlan.mjs';
import {
    classifyTenantRepoAccessFailure,
    isTenantRepoAccessReadinessOutcome,
    normalizeTenantRepoCredentialRef,
    TenantRepoAccessCode,
    TenantRepoAccessStatus
} from '../../../services/knowledge-base/helpers/tenantRepoAccessContract.mjs';
import {
    assertConcurrencyGateTimeoutMs,
    assertConcurrencyLimit,
    assertSliceBudgetMs,
    classifyEmbeddingRecoveryState,
    classifyIngestionOutcome,
    createConcurrencySemaphore,
    createSliceBudgetPredicate,
    createYieldCauseResolver,
    detectStarvedTenantSync,
    formatCollapsedBackoffMarginWarning,
    getAccessReadinessMaxAgeMs,
    hasPendingEmbeddingRecoveryBypass,
    isRepoDue,
    isStarvedOrderInverted,
    isTenantRepoDisabled,
    resolveRepoBaseCadenceMs,
    resolveSweepOutcomeStatus,
    resolveUnknownRepoSelectorFailure,
    safeAccessReadinessTimestamp,
    selectRevalidationAdmissionLabels,
    tenantRepoKey,
    YIELD_CAUSE_LEASE,
    YIELD_CAUSE_SLICE
} from '../scheduling/tenantRepoSync.mjs';
import {
    KB_TENANT_REPO_SYNC_MATERIALIZATION_UNPROVEN,
    KB_TENANT_REPO_SYNC_SYNC_FAILED,
    KB_TENANT_REPO_SYNC_LEASE_HELD,
    KB_TENANT_REPO_SYNC_LEASE_LOST,
    KB_TENANT_REPO_SYNC_MANIFEST_UPDATE_FAILED,
    KB_TENANT_REPO_SYNC_CONCURRENCY_GATE_TIMEOUT,
    KB_TENANT_REPO_SYNC_STARVED,
    TenantRepoSyncError,
    isTenantRepoSyncErrorCode,
    isTerminalSyncFailure,
    buildTerminalStop,
    isStoppedForCurrentInput
} from './TenantRepoSyncErrors.mjs';
import {
    appendHealEvent,
    validateHealLedgerRetention
} from '../../../services/memory-core/helpers/healEventLedgerStore.mjs';
import {
    acquireHeavyMaintenanceLease,
    inspectHeavyMaintenanceLease,
    releaseHeavyMaintenanceLease,
    renewHeavyMaintenanceLease
} from './heavyMaintenanceLeasePrimitives.mjs';
import {
    enterLifecycleGuard,
    exitLifecycleGuard,
    verifyLifecycleGuardOwnership
} from '../../shared/lifecycleGuard.mjs';
import {
    assertFullMaterializationEffect,
    buildCheckpointState,
    buildCorpusOutstandingObservation,
    buildEmbeddingRecoveryEpisode,
    buildFenceCensuses,
    buildRetainedCheckpointState,
    classifyTenantRepoCheckpoint,
    declaresEmptyManifest,
    foldInFlightAttemptsIntoRevisions,
    isEmbeddingRecoverySourceCode,
    isMatchingExtractionSnapshot,
    isMatchingMaterializationReceipt,
    isPlainObject,
    normalizeTenantRepoCheckpointState,
    requiresTenantRepoCheckpointRevalidation,
    TENANT_REPO_INGEST_CONTRACT_VERSION,
    TenantRepoCheckpointStatus,
    UNDELIVERABLE_CENSUS_MAX_IDS
} from './tenantRepoCheckpointValidity.mjs';

export {isTenantRepoDisabled, UNDELIVERABLE_CENSUS_MAX_IDS};

const
    ACCESS_CONFIG_FINGERPRINT_KEY         = randomBytes(32),
    EMBEDDING_RECOVERY_FAILURE_TTL_MS     = 30 * 1000,
    EMBEDDING_RECOVERY_FAILURE_TTL_MAX_MS = 10 * 60 * 1000,
    EMBEDDING_RECOVERY_PROBE_TIMEOUT_MS   = 30 * 1000,
    // A lane that died at the full band is re-asked after this many sweep cadences: one engine per
    // twelve sweeps on a lane that cannot serve its band, not one per cohort join, while an engine
    // given more memory is re-asked within that window (or at once after a restart, deaths being
    // process-local).
    EMBEDDING_AUTHORIZATION_DEATH_TTL_CADENCES = 12,
    PERSISTED_REVISIONS_FILE_NAME              = 'tenant-repo-sync-revisions.json',
    TENANT_REPO_SYNC_LEASE_FILE_NAME           = 'tenant-repo-sync-lease.json';

/**
 * @summary Truncates a git revision SHA to 8 characters for reporting, or returns `fallback`.
 * @param {String|null|undefined} rev Full git revision SHA.
 * @param {String|null} [fallback=null] Value returned when `rev` is falsy.
 * @returns {String|null}
 */
const shortRev = (rev, fallback = null) => rev ? rev.slice(0, 8) : fallback;

/**
 * @summary Formats a truthy epoch timestamp as an ISO-8601 string, or `null` when absent.
 * @param {Number|null|undefined} epochMs Epoch milliseconds.
 * @returns {String|null}
 */
const isoOrNull = epochMs => epochMs ? new Date(epochMs).toISOString() : null;

/**
 * @summary Builds an Error carrying a bounded machine-readable `code`.
 * @param {String} message Human-readable error message.
 * @param {String} code Bounded error code.
 * @returns {Error}
 */
const codedError = (message, code) => Object.assign(new Error(message), {code});

/**
 * @summary Reports whether `code` matches the bounded KB error-code vocabulary.
 * @param {*} code Candidate error code.
 * @returns {Boolean}
 */
const isBoundedKbCode = code => typeof code === 'string' && BOUNDED_KB_ERROR_CODE_PATTERN.test(code);

/**
 * @summary Throws a bounded `TenantRepoSyncError` tagged with its lifecycle `phase`.
 * @param {String} code Bounded TenantRepoSyncError code.
 * @param {String} message Diagnostic message.
 * @param {String} phase Lifecycle phase label.
 * @param {Object} [extra] Optional metadata merged alongside `phase`.
 * @returns {never}
 */
const failSync = (code, message, phase, extra) => {
    throw new TenantRepoSyncError(code, message, {phase, ...extra})
};

/**
 * @summary Refuses any selector naming an unconfigured repoSlug with a consistent log and failure shape.
 * @param {Object} options
 * @param {String[]|null} options.onlyRepoSlugs Requested repo slugs.
 * @param {Object[]} options.allRepos Configured effective tenant repos.
 * @param {Function} [options.writeLog] Optional structured log sink.
 * @param {String} [options.logPrefix='Requested'] Leading log phrase before `repoSlug(s) not configured`.
 * @param {Object} [options.extraDetails] Optional extra fields merged into `details`.
 * @returns {{status: 'failed', details: Object}|null}
 */
function failUnknownRepoSelectors({onlyRepoSlugs, allRepos, writeLog, logPrefix = 'Requested', extraDetails}) {
    const unknownSelectors = resolveUnknownRepoSelectorFailure({
        onlyRepoSlugs,
        knownSlugs: allRepos.map(repo => repo.repoSlug)
    });

    if (!unknownSelectors) {
        return null
    }

    writeLog?.('WARN', `[TenantRepoSync] ${logPrefix} repoSlug(s) not configured: ${unknownSelectors.unknownSlugs.join(', ')}. Configured: ${unknownSelectors.configuredSlugs.join(', ') || '(none)'}.`);

    return {
        status : 'failed',
        details: extraDetails ? {...unknownSelectors, ...extraDetails} : unknownSelectors
    }
}

/**
 * @summary Classifies a SYNC-path failure into the access vocabulary, remapping unclassifiable
 * `PROBE_FAILED` to `SYNC_FAILED` because no probe ran on this path.
 * @param {Error} error Redacted failure.
 * @returns {String} A `TenantRepoAccessCode` value.
 */
function classifySyncFailure(error) {
    const classified = classifyTenantRepoAccessFailure(error);

    return classified === TenantRepoAccessCode.PROBE_FAILED
        ? TenantRepoAccessCode.SYNC_FAILED
        : classified;
}

/**
 * @summary Extracts a bounded `KB_*` source error code distinct from `outerCode`, or `null`.
 * @param {Error} error Redacted failure.
 * @param {String} outerCode Outer `TenantRepoSyncError` code.
 * @returns {String|null}
 */
function getSourceErrorCode(error, outerCode) {
    const sourceCode = error?.sourceErrorCode || error?.code;

    return isBoundedKbCode(sourceCode) && sourceCode !== outerCode ? sourceCode : null;
}

/**
 * @summary Selects the first bounded embedding cause from one failed ingestion attempt.
 * @param {Error} error Failed operation.
 * @param {String|null} sourceErrorCode Existing first-source compatibility code.
 * @returns {String|null}
 */
function getEmbeddingRecoveryCauseCode(error, sourceErrorCode) {
    return [sourceErrorCode, ...(Array.isArray(error?.sourceErrorCodes) ? error.sourceErrorCodes : [])]
        .find(isEmbeddingRecoverySourceCode) || null;
}

/**
 * @summary Builds an internal-only digest of the effective access configuration.
 * @param {Object} repo Effective tenant-repo entry.
 * @returns {String}
 * @private
 */
function hashTenantRepoAccessConfig(repo) {
    return createHmac('sha256', ACCESS_CONFIG_FINGERPRINT_KEY).update(JSON.stringify({
        branchRef    : repo.branchRef || 'HEAD',
        cloneUrl     : repo.cloneUrl,
        credentialRef: normalizeTenantRepoCredentialRef(repo.credentialRef)
    })).digest('hex');
}

/**
 * @summary Cloud-deployable scheduler lane that pulls tenant repos into the deployment KB.
 *
 * Bridges the `tenant-repo-sync` Orchestrator periodic lane (registered via
 * `taskDefinitions.mjs` `serviceTask: true`) to the per-repo refresh cycle:
 *
 * ```
 *   tenantRepos[] config (normalized via TenantRepoAccessContract)
 *     -> per-repo loop
 *          -> GitMirror.cloneIfMissing + GitMirror.fetch
 *          -> buildIngestEnvelope({tenantId, repoSlug, mirrorRoot, lastIngestedRev, ...})
 *          -> KnowledgeBaseIngestionService.ingestSourceFiles(envelope) (viaMcp: false)
 *          -> require an explicit error-free ingestion summary
 *          -> persist lastIngestedRev for next cycle
 * ```
 *
 * The push-based ingestion path (`ingest_source_files`, `npm run ai:kb-push-client`,
 * `npm run ai:ingest-tenant`) is unchanged. This lane is the additive PULL complement
 * for cloud tenant deployments. Host-edge lanes (`primary-dev-sync`, `neuralLinkBridge`) are
 * unaffected. The container-plane `kbSync` lane remains the shared Neo-corpus scan and is never
 * re-pointed at tenant content; this lane owns tenant GitMirror acquisition instead.
 *
 * Per-repo failure isolation: a failure on one tenantRepo entry does NOT halt the
 * sweep; it is logged + healthService-recorded + the remaining repos continue. The
 * outer task lifecycle reports `completed` when no repos failed OR at least one repo
 * succeeded (partial-success contract — per-repo isolation precludes all-or-nothing
 * semantics); `failed` only when every configured repo failed; `skipped` when no
 * repos were configured; `starved` when the sweep attempted nothing because EVERY
 * configured repo is backoff-suppressed with zero lifetime successes (the lane
 * machinery is healthy, but the knowledge base it feeds cannot receive content;
 * the detector emits one heal-ledger record per episode once the oldest suppression
 * exceeds `tenantRepoSync.starvedAfterMs`).
 *
 * @class Neo.ai.daemons.services.TenantRepoSyncService
 * @extends Neo.core.Base
 * @singleton
 * @see ai/services/knowledge-base/helpers/gitMirror.mjs
 * @see ai/services/knowledge-base/helpers/tenantRepoIngestEnvelopeBuilder.mjs
 * @see ai/services/knowledge-base/helpers/tenantRepoAccessContract.mjs
 * @see learn/agentos/cloud-deployment/TenantIngestionModel.md
 * @see https://github.com/neomjs/neo/issues/16045
 */

/**
 * Filename suffix of the in-flight attempt sidecar, resolved beside the revisions manifest.
 *
 * Attempt state (`lastRunAttemptAt`, `consecutiveFailures`) is the only input to the backoff
 * decision, and both used to advance ONLY after the work returned. A failure that prevents
 * the work from returning — OOM, SIGKILL, host sleep, container stop mid-sweep — therefore
 * left no record that anything was tried, `due` stayed true, and the lane retried at full
 * cadence forever. A crash loop is precisely what backoff exists to dampen, and it was the
 * one failure class where backoff could not engage: the dampening was available only to
 * failures polite enough to return.
 *
 * The record cannot live in the manifest itself. That file is a commit log, and its
 * commit-point fence is a hard contract: an evicted writer must abort *without writing*, and a
 * renewal failure must leave no manifest at all. An in-flight attempt is by definition
 * uncommitted, so it belongs beside the manifest rather than inside it. Sweep start folds any
 * residue in, at which point it IS a committed fact and travels through the normal path.
 *
 * @member {String} IN_FLIGHT_SUFFIX='.in-flight'
 */
const IN_FLIGHT_SUFFIX = '.in-flight';

class TenantRepoSyncService extends Base {
    /**
     * Latches the once-per-process inverted-leaf-order warning (runTask boundary): the
     * first sweep emits it, later sweeps stay quiet. Deliberately not reactive — it is
     * process-local latch state, not configuration.
     * @member {Boolean} starvedOrderWarned=false
     * @protected
     */
    starvedOrderWarned = false
    /**
     * Latches the once-per-process collapsed-backoff-margin warning (sweep boundary, where the
     * repo set is resolved): the first sweep emits it, later sweeps stay quiet. Sibling of
     * {@link TenantRepoSyncService#starvedOrderWarned} and process-local latch state for the
     * same reason — it is not configuration.
     * @member {Boolean} backoffMarginWarned=false
     * @protected
     */
    backoffMarginWarned = false

    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.services.TenantRepoSyncService'
         * @protected
         */
        className: 'Neo.ai.daemons.services.TenantRepoSyncService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * Process-local tenant-repo capability evidence. Hidden fingerprints exist
     * only to detect effective config or credential rotation; the public getter
     * projects status, code, and timestamp only. Container restart deliberately
     * clears the cache and returns readiness to unknown until bootstrap probes run.
     * @member {Map<String, Object>} accessReadinessCache
     * @protected
     */
    accessReadinessCache = new Map()

    /**
     * Process-owned cadence gate for the embedding recovery canary. Never replaces or hydrates the
     * durable per-repo scheduler.
     * @member {Object|null} embeddingRecoveryGate
     * @protected
     */
    embeddingRecoveryGate = null

    /**
     * Latest bounded canary delivery, retained only for deployment-state classification.
     * @member {Object|null} embeddingRecoveryLastResult
     * @protected
     */
    embeddingRecoveryLastResult = null

    /**
     * Mutable attempt seam read by the stable gate closure; tests replace it without replacing the gate.
     * @member {Function|null} embeddingRecoveryProbeFn
     * @protected
     */
    embeddingRecoveryProbeFn = null

    /**
     * Clock seam read by the stable gate closure.
     * @member {Function} embeddingRecoveryClock
     * @protected
     */
    embeddingRecoveryClock = Date.now

    /**
     * Process-owned retry gate for the full-band authorization proof. Separate from the cadence
     * gate: one gate holds one generation, so sharing it would let each key rotate the other's
     * backoff away.
     * @member {Object|null} embeddingAuthorizationGate
     * @protected
     */
    embeddingAuthorizationGate = null

    /**
     * Mutable attempt seam for the authorization proof, read by its gate closure.
     * @member {Function|null} embeddingAuthorizationProbeFn
     * @protected
     */
    embeddingAuthorizationProbeFn = null

    /**
     * The proof the sweep last requested: `{key, episodeKeys, requestedAt}`. Written by the sweep,
     * read by the poll cycle that produces the proof.
     * @member {Object|null} embeddingAuthorizationRequest
     * @protected
     */
    embeddingAuthorizationRequest = null

    /**
     * The latest authorization proof: the probe outcome plus `{key, timeoutMs, checkedAt}`.
     * Process-local by design: a restart loses it, and the next cycle proves again.
     * @member {Object|null} embeddingAuthorizationProof
     * @protected
     */
    embeddingAuthorizationProof = null

    /**
     * The lane the current proof attempt records a death against, read by its gate closure.
     * @member {String|null} embeddingAuthorizationLaneKey
     * @protected
     */
    embeddingAuthorizationLaneKey = null

    /**
     * @summary Returns a bounded readiness result for one effective repository.
     * @param {Object} repo Tenant and repository identity.
     * @param {Object} [options]
     * @param {Number} [options.observedAt=Date.now()] Observation epoch.
     * @returns {{status: String, code: String, checkedAt: String}|null}
     */
    getTenantRepoAccessReadiness(repo = {}, {observedAt = Date.now()} = {}) {
        const entry = this.accessReadinessCache.get(tenantRepoKey(repo));

        if (!entry) {
            return null;
        }

        const expired = !Number.isFinite(entry.expiresAt) || entry.expiresAt <= observedAt;

        return {
            status   : expired ? TenantRepoAccessStatus.UNKNOWN : entry.status,
            code     : expired ? TenantRepoAccessCode.EVIDENCE_EXPIRED : entry.code,
            checkedAt: entry.checkedAt
        };
    }

    /**
     * @summary Clears volatile access evidence, mirroring a process restart.
     * @returns {void}
     * @protected
     */
    clearTenantRepoAccessReadiness() {
        this.accessReadinessCache.clear();
    }

    /**
     * @summary Clears process-local recovery-probe state, mirroring an orchestrator restart.
     * @returns {void}
     * @protected
     */
    clearEmbeddingRecoveryProbeState() {
        this.embeddingRecoveryGate         = null;
        this.embeddingRecoveryLastResult   = null;
        this.embeddingRecoveryProbeFn      = null;
        this.embeddingRecoveryClock        = Date.now;
        this.embeddingAuthorizationGate    = null;
        this.embeddingAuthorizationProbeFn = null;
        this.embeddingAuthorizationRequest = null;
        this.embeddingAuthorizationProof   = null;
        this.embeddingAuthorizationLaneKey = null;
    }

    /**
     * @summary Returns a bounded, read-only recovery canary projection for deployment diagnostics.
     * @returns {Object}
     */
    getEmbeddingRecoveryProbeSnapshot() {
        const {
                  status        = 'never-started',
                  failureStreak = 0,
                  backoffMs     = 0,
                  nextAttemptAt = null,
                  terminal      = false,
                  stopReason    = null,
                  cached        = null
              } = this.embeddingRecoveryGate?.snapshot?.() || {},
              delivered = this.embeddingRecoveryLastResult,
              failure   = delivered?.status === 'healthy' ? null : (delivered || cached?.result || null);

        return {
            status,
            checkedAt       : delivered?.gate?.checkedAt ?? cached?.checkedAt ?? null,
            lastDemandCached: delivered?.gate?.cached ?? null,
            failureStreak, backoffMs, nextAttemptAt, terminal, stopReason,
            errorClassification: failure?.errorClassification || null,
            errorCode          : failure?.errorCode || null,
            // The size the verdict was reached AT, carried from whichever result this snapshot is
            // reporting — the freshly delivered probe, or the cached one it is reusing.
            //
            // This projection is an explicit ALLOWLIST, which is why declaring the fields at both
            // ends was not enough. `buildEmbeddingProbeBlock` produced them and the bridge
            // summarizer declared them; between the two they were dropped HERE, and reached the
            // public surface as three permanently-empty fields. **A verdict that reports its
            // coverage as absent, always, is worse than one that does not report it at all** —
            // it looks answered.
            ...projectProbeCoverage(delivered ?? cached?.result ?? null)
        };
    }

    /**
     * @summary Runs or reuses one process-owned embedding recovery canary generation.
     *
     * The cohort's durable episode ids participate in the gate key, so a later outage rotates to a
     * fresh process generation even when the configured provider is unchanged. Gate state governs
     * probe cadence/backoff only; callers decide whether a healthy observation can be committed.
     *
     * @param {Object} options
     * @param {String[]} options.episodeKeys Awaiting durable episode/generation-history keys.
     * @param {Function} [options.runProbe] Attempt seam.
     * @param {Function} [options.clock=Date.now] Clock seam.
     * @param {Number} [options.timeoutMs=30000] Consumer-owned provider deadline.
     * @param {Number} [options.failureTtlMs=30000] Probe failure backoff floor.
     * @param {Number} [options.failureTtlMaxMs=600000] Probe failure backoff ceiling.
     * @returns {Promise<Object|null>}
     */
    async probeEmbeddingRecovery({
        episodeKeys, runProbe, clock = Date.now,
        timeoutMs       = EMBEDDING_RECOVERY_PROBE_TIMEOUT_MS,
        failureTtlMs    = EMBEDDING_RECOVERY_FAILURE_TTL_MS,
        failureTtlMaxMs = EMBEDDING_RECOVERY_FAILURE_TTL_MAX_MS
    } = {}) {
        if (!Array.isArray(episodeKeys) || episodeKeys.length === 0) return null;

        this.embeddingRecoveryClock = clock;

        // The cadence probe stays at its declared fraction because the sweep awaits it: its
        // `healthy` says the lane answers NOW. Whether it is healthy at the size a bypass
        // re-dispatches is `proveEmbeddingRecoveryAuthorization`'s question, answered off this path.
        const {outcome} = await this.runEmbeddingProbeChannel({
            episodeKeys, fraction: EMBEDDING_PROBE_BAND_FRACTION,
            operationLabel: 'Tenant repo sync embedding recovery probe',
            probeFnField  : 'embeddingRecoveryProbeFn', gateField: 'embeddingRecoveryGate',
            runProbe, timeoutMs, failureTtlMs, failureTtlMaxMs
        });

        return this.embeddingRecoveryLastResult = outcome;
    }

    /**
     * @summary Resolves probe geometry, wires the named mutable probe-function/gate test seams,
     * and executes one tick of the process-owned retry gate.
     * @param {Object} options
     * @param {String[]} options.episodeKeys Awaiting durable episode/generation-history keys.
     * @param {Number} options.fraction Share of the admission band exercised by this channel.
     * @param {String} options.operationLabel Bounded diagnostic label for default probe execution.
     * @param {String} options.probeFnField Instance field storing the mutable probe closure.
     * @param {String} options.gateField Instance field storing the process-owned retry gate.
     * @param {String} [options.laneKeyField] Optional instance field storing the lane death key.
     * @param {Function} [options.runProbe] Optional test attempt seam.
     * @param {Number} options.timeoutMs Provider deadline.
     * @param {Number} options.failureTtlMs Probe failure backoff floor.
     * @param {Number} options.failureTtlMaxMs Probe failure backoff ceiling.
     * @param {Number} [options.deathTtlMs] Optional recorded-death TTL override.
     * @returns {Promise<{key: String, laneKey: String, outcome: Object}>}
     * @protected
     */
    async runEmbeddingProbeChannel({
        episodeKeys, fraction, operationLabel, probeFnField, gateField, laneKeyField,
        runProbe, timeoutMs, failureTtlMs, failureTtlMaxMs, deathTtlMs
    }) {
        const {probeSize, laneKey, key} = this.resolveEmbeddingProbeIdentity({episodeKeys, fraction});

        if (laneKeyField) this[laneKeyField] = laneKey;
        this[probeFnField] = runProbe || this.createEmbeddingProbeFn({operationLabel, probeSize, timeoutMs});
        this[gateField]  ??= this.createEmbeddingProbeGate({
            probe: context => this[probeFnField](context),
            ...(laneKeyField ? {deathKey: () => this[laneKeyField]} : {}),
            ...(deathTtlMs !== undefined ? {deathTtlMs} : {}),
            failureTtlMs, failureTtlMaxMs
        });

        return {key, laneKey, outcome: await this[gateField].tick({key})};
    }

    /**
     * @summary Sizes one embedding recovery probe and names the identity its gate and death cache key on.
     *
     * The band is read HERE, at the use site that owns the decision, and injected into the pure
     * builder, which is why `embeddingProbe.mjs` stays Neo-free. It is resolved per call, so a
     * deployment that narrows its slot mid-run is probed against the ceiling it actually has, and
     * BEFORE the key: the key names this geometry, so a value produced by the run the key admits
     * could only describe the previous run's bound.
     *
     * Size is the point. Peak memory for one non-causal embedding request scales with the SQUARE of
     * its token count, so a probe far under the workload cannot fail the way the lane fails: a
     * 44-byte canary's `healthy` once re-dispatched the batch that killed the engine, 36 times. So
     * geometry is part of the IDENTITY, not metadata about it, and `sized` is the builder's own word
     * for a band it could not resolve.
     *
     * @param {Object} options
     * @param {String[]} options.episodeKeys Awaiting durable episode/generation-history keys.
     * @param {Number} options.fraction Share of the admission band the probe exercises.
     * @returns {{probeSize: Object, laneKey: String, key: String}} `laneKey` names the provider at
     *     this geometry; `key` binds it to the awaiting cohort.
     * @protected
     */
    resolveEmbeddingProbeIdentity({episodeKeys, fraction}) {
        const
            probeSize = buildEmbeddingProbeInput({
                estimateBandTokens: resolveEmbeddingAdmissionBand({
                    contextLimitTokens       : AiConfig.localModels.embedding.contextLimitTokens,
                    safeProcessingLimitTokens: AiConfig.localModels.embedding.safeProcessingLimitTokens
                }).estimateBandTokens,
                fraction
            }),
            geometry  = probeSize.sized ? `${probeSize.estimateTokens}:${probeSize.fraction}` : 'unsized',
            laneKey   = `${AiConfig.embeddingProvider}:${AiConfig.vectorDimension}:${geometry}`;

        return {
            probeSize,
            laneKey,
            key: `${laneKey}:${[...episodeKeys].sort().join(',')}`
        }
    }

    /**
     * @summary Builds the default attempt for one sized probe against the configured provider.
     * @param {Object} options
     * @param {String} options.operationLabel Bounded diagnostic label.
     * @param {Object} options.probeSize `buildEmbeddingProbeInput` result.
     * @param {Number} options.timeoutMs Provider deadline.
     * @returns {Function}
     * @protected
     */
    createEmbeddingProbeFn({operationLabel, probeSize, timeoutMs}) {
        return () => buildEmbeddingProbeBlock({
            cfg           : AiConfig,
            embedText     : (text, explicitProvider, options) => TextEmbeddingService.embedText(text, explicitProvider, options),
            input         : probeSize.input,
            operationLabel,
            operationStage: 'embedding-canary', service: 'orchestrator',
            now           : this.embeddingRecoveryClock,
            probeSize,
            timeoutMs
        })
    }

    /**
     * @summary Creates one process-owned retry gate over an embedding probe attempt.
     *
     * Both probes share ONE death cache, so recovery keeps a single refusal authority. One
     * destructive attempt per proof identity: a full-band probe against a lane that OOMs is itself
     * the killing request, and the gate's default budget is `Infinity`, so without the cache the
     * repair would reproduce the loop it exists to stop, at 30 s → 10 min backoff, forever. The
     * refusal is recorded against the KEY, so it lasts exactly as long as the question does:
     * rotate the episode, the generation or the geometry and the identity changes.
     *
     * Only DEATH is recorded. `provider-unreachable` is ambient and gets the ordinary bounded
     * retry; a process that accepted the request and went away has answered the question.
     *
     * @param {Object} options
     * @param {Function} options.probe Attempt, called with the gate context.
     * @param {Number} options.failureTtlMs Failure backoff floor.
     * @param {Number} options.failureTtlMaxMs Failure backoff ceiling.
     * @param {Function} [options.deathKey] Names the identity a death is recorded against; the gate key by default.
     * @param {Number} [options.deathTtlMs=Infinity] How long a recorded death refuses.
     * @returns {Object}
     * @protected
     */
    createEmbeddingProbeGate({probe, failureTtlMs, failureTtlMaxMs, deathKey = context => context?.key, deathTtlMs = Infinity}) {
        return createBoundedRetryGate({
            run: async context => {
                const died = this.embeddingRecoveryDeaths?.get(deathKey(context));

                if (died && this.embeddingRecoveryClock() - died.diedAt < deathTtlMs) {
                    return {...died, cached: true}
                }

                try {
                    const outcome = await probe(context);

                    if (outcome?.errorClassification === 'provider-died') {
                        (this.embeddingRecoveryDeaths ??= new Map()).set(deathKey(context), {...outcome, diedAt: this.embeddingRecoveryClock()})
                    }

                    return outcome;
                } catch {
                    return {
                        status             : 'failed',
                        error              : 'probe-could-not-run:EMBEDDING_PROBE_EXECUTION_ERROR',
                        errorClassification: 'probe-could-not-run',
                        errorCode          : 'EMBEDDING_PROBE_EXECUTION_ERROR'
                    };
                }
            },
            failureTtlMs,
            failureTtlMaxMs,
            now: () => this.embeddingRecoveryClock()
        })
    }

    /**
     * @summary Proves the lane healthy at the full admission band, off the sweep's awaited path.
     *
     * The sweep only REQUESTS this proof and later consumes it; it never awaits a full-band embed.
     * The orchestrator's poll cycle calls this under the heavy-maintenance lease, so `timeoutMs` is
     * that lease's budget rather than a deadline derived from the input size: the size-derived one
     * would be ~411 s, held once per backoff against a dead provider. The budget travels on the
     * verdict, so a short lease reads as budget, not as a provider failure.
     *
     * The proof answers for the cohort it was requested for, so an embedding failure that changes
     * the cohort retires it. Its death answers for the LANE: at the band ceiling one attempt costs
     * about four times the request that killed the engine, so a repo joining the cohort must not
     * buy another. The death expires after `deathTtlMs`, or the lane changes.
     *
     * @param {Object} options
     * @param {Number} options.timeoutMs Provider deadline: the caller's lease budget.
     * @param {Function} [options.runProbe] Attempt seam.
     * @param {Number} [options.failureTtlMs=30000] Proof failure backoff floor.
     * @param {Number} [options.failureTtlMaxMs=600000] Proof failure backoff ceiling.
     * @param {Number} [options.deathTtlMs] How long a full-band death refuses: twelve sweep cadences.
     * @returns {Promise<Object|null>} The recorded proof, or `null` when none is requested.
     */
    async proveEmbeddingRecoveryAuthorization({
        timeoutMs, runProbe,
        failureTtlMs    = EMBEDDING_RECOVERY_FAILURE_TTL_MS,
        failureTtlMaxMs = EMBEDDING_RECOVERY_FAILURE_TTL_MAX_MS,
        deathTtlMs      = EMBEDDING_AUTHORIZATION_DEATH_TTL_CADENCES * AiConfig.data.orchestrator.intervals.tenantRepoSyncMs
    } = {}) {
        const request = this.embeddingAuthorizationRequest;

        if (!request) return null;

        const {key, outcome} = await this.runEmbeddingProbeChannel({
            episodeKeys   : request.episodeKeys, fraction: 1,
            operationLabel: 'Tenant repo sync embedding authorization proof',
            probeFnField  : 'embeddingAuthorizationProbeFn', gateField: 'embeddingAuthorizationGate', laneKeyField: 'embeddingAuthorizationLaneKey',
            runProbe, timeoutMs, failureTtlMs, failureTtlMaxMs, deathTtlMs
        });

        return this.embeddingAuthorizationProof = {
            ...outcome, key, timeoutMs,
            checkedAt: outcome.gate?.checkedAt ?? this.embeddingRecoveryClock()
        }
    }

    /**
     * @summary Reports whether the poll cycle has a proof to produce: one is requested, no healthy
     * proof answers the latest request, and the proof gate for that key is neither terminal nor
     * backing off. Lets the cycle skip the lease on the common path.
     *
     * The sweep re-requests every time it refuses a proof, aged or for another cohort, so "at least
     * as new as the request" is the whole freshness test here: the producer never needs to know
     * the sweep's cadence.
     * @param {Number} [now] Epoch ms.
     * @returns {Boolean}
     */
    needsEmbeddingAuthorizationProof(now = this.embeddingRecoveryClock()) {
        const
            request = this.embeddingAuthorizationRequest,
            proof   = this.embeddingAuthorizationProof;

        if (!request) return false;

        if (proof?.status === 'healthy' && proof.key === request.key && proof.checkedAt >= request.requestedAt) {
            return false
        }

        const gate = this.embeddingAuthorizationGate?.snapshot();

        return !gate || gate.key !== request.key || (!gate.terminal && !(gate.nextAttemptAt > now))
    }

    /**
     * @summary Probes every enabled effective repository at bootstrap or access-config rotation.
     *
     * Local credential resolution runs on every sweep so file/key replacement is observed.
     * Remote capability work runs only when the process-local config or credential fingerprint
     * changes. A failure remains isolated to its repository and never prevents other probes or
     * the authoritative scheduled clone/fetch path.
     *
     * @param {Object} options
     * @param {Object[]} options.repos Effective tenant repositories.
     * @param {Object} [options.gitMirror=GitMirror] GitMirror-compatible primitive.
     * @param {Function} [options.writeLog] Optional orchestrator logger.
     * @param {Number} [options.globalCadenceMs] Global per-repo cadence fallback.
     * @param {Number} [options.concurrencyLimit] Probe-concurrency cap; defaults to the resolved `tenantRepoSync.concurrencyLimit` leaf.
     * @returns {Promise<void>}
     */
    async refreshTenantRepoAccessReadiness({
        repos = [],
        gitMirror = GitMirror,
        writeLog,
        globalCadenceMs  = AiConfig.data.orchestrator.intervals.tenantRepoSyncMs,
        concurrencyLimit = AiConfig.data.orchestrator.tenantRepoSync.concurrencyLimit
    } = {}) {
        // Validated before the readiness cache is touched: an invalid limit must refuse the whole
        // refresh, not evict cache entries first and then fail at the semaphore.
        assertConcurrencyLimit(concurrencyLimit);

        const enabledRepos = repos.filter(repo => !isTenantRepoDisabled(repo));
        const activeKeys   = new Set(enabledRepos.map(tenantRepoKey));

        for (const key of this.accessReadinessCache.keys()) {
            if (!activeKeys.has(key)) this.accessReadinessCache.delete(key);
        }

        const semaphore = createConcurrencySemaphore({limit: concurrencyLimit});

        await Promise.all(enabledRepos.map(async repo => {
            await semaphore.acquire();

            try {
                await this.refreshTenantRepoAccessReadinessEntry({repo, gitMirror, writeLog, globalCadenceMs});
            } finally {
                semaphore.release();
            }
        }));
    }

    /**
     * @summary Writes one normalized entry into `this.accessReadinessCache`.
     * @param {Object} options
     * @param {String} options.key Tenant/repo cache key.
     * @param {String} options.status Readiness status.
     * @param {String} options.code Bounded readiness code.
     * @param {String} options.checkedAt ISO observation timestamp.
     * @param {Number} options.maxAgeMs Evidence lifetime in ms.
     * @param {Number} [options.expiresAt=Date.now() + options.maxAgeMs] Expiration epoch ms.
     * @param {Boolean} [options.mergePrevious=false] Whether to preserve existing cached fields.
     * @param {Object} [options.extra] Additional fields to store on the entry.
     * @returns {void}
     * @protected
     */
    setAccessReadinessCacheEntry({key, status, code, checkedAt, maxAgeMs, expiresAt = Date.now() + maxAgeMs, mergePrevious = false, extra}) {
        this.accessReadinessCache.set(key, {
            ...(mergePrevious ? this.accessReadinessCache.get(key) : null),
            status, code, checkedAt, expiresAt, maxAgeMs, ...extra
        });
    }

    /**
     * @summary Refreshes one process-local access-readiness cache entry.
     * @param {Object} options
     * @param {Object} options.repo Effective tenant repository.
     * @param {Object} options.gitMirror GitMirror-compatible primitive.
     * @param {Function} [options.writeLog] Optional orchestrator logger.
     * @param {Number} options.globalCadenceMs Global per-repo cadence fallback.
     * @returns {Promise<void>}
     * @protected
     */
    async refreshTenantRepoAccessReadinessEntry({repo, gitMirror, writeLog, globalCadenceMs}) {
        const
            key        = tenantRepoKey(repo),
            checkedAt  = new Date().toISOString(),
            maxAgeMs   = getAccessReadinessMaxAgeMs(repo, globalCadenceMs),
            nextExpiry = Date.now() + maxAgeMs,
            safeCall   = async fn => { try { return await fn() } catch { return null } };

        let configFingerprint = null;

        /**
         * @summary Stores one normalized readiness cache entry for the current repository.
         * @param {Object} entry
         * @param {String} entry.status Readiness status.
         * @param {String} entry.code Bounded readiness code.
         * @param {String} [entry.entryCheckedAt=checkedAt] ISO observation timestamp.
         * @param {String|null} [entry.credentialFingerprint=null] Local/remote credential fingerprint.
         * @param {Boolean} [entry.warn=false] Emit degraded preflight warning when status is not READY.
         * @returns {void}
         */
        const setEntry = ({status, code, entryCheckedAt = checkedAt, credentialFingerprint = null, warn = false}) => {
            this.setAccessReadinessCacheEntry({
                key, status, code, checkedAt: entryCheckedAt, maxAgeMs, expiresAt: nextExpiry,
                extra: {configFingerprint, credentialFingerprint}
            });

            if (warn && status !== TenantRepoAccessStatus.READY) {
                writeLog?.('WARN', `[TenantRepoSync] Access preflight degraded for ${key}: ${code}.`);
            }
        };

        try {
            configFingerprint = hashTenantRepoAccessConfig(repo);
        } catch {
            return setEntry({status: TenantRepoAccessStatus.DEGRADED, code: TenantRepoAccessCode.CREDENTIAL_INVALID});
        }

        if (typeof gitMirror?.inspectCredentialReadiness !== 'function' || typeof gitMirror?.probeRemoteAccess !== 'function') {
            return setEntry({status: TenantRepoAccessStatus.UNKNOWN, code: TenantRepoAccessCode.PROBE_UNAVAILABLE});
        }

        const local = await safeCall(() => gitMirror.inspectCredentialReadiness({credentialRef: repo.credentialRef}));

        if (local?.status !== TenantRepoAccessStatus.READY || typeof local.cacheFingerprint !== 'string' || !local.cacheFingerprint) {
            return setEntry({status: TenantRepoAccessStatus.DEGRADED, code: TenantRepoAccessCode.CREDENTIAL_INVALID, warn: true});
        }

        const previous = this.accessReadinessCache.get(key);

        if (previous?.configFingerprint === configFingerprint && previous?.credentialFingerprint === local.cacheFingerprint
            && Number.isFinite(previous.expiresAt) && previous.expiresAt > Date.now()) {
            return;
        }

        const
            probe        = await safeCall(() => gitMirror.probeRemoteAccess({
                cloneUrl     : repo.cloneUrl,
                credentialRef: repo.credentialRef,
                mirrorRoot   : repo.mirrorRoot,
                ref          : repo.branchRef || 'HEAD'
            })),
            validOutcome = isTenantRepoAccessReadinessOutcome(probe?.status, probe?.code);

        setEntry({
            status               : validOutcome ? probe.status : TenantRepoAccessStatus.DEGRADED,
            code                 : validOutcome ? probe.code : TenantRepoAccessCode.PROBE_FAILED,
            entryCheckedAt       : safeAccessReadinessTimestamp(probe?.checkedAt, checkedAt),
            credentialFingerprint: typeof probe?.cacheFingerprint === 'string' && probe.cacheFingerprint
                ? probe.cacheFingerprint
                : local.cacheFingerprint,
            warn                 : true
        });
    }

    /**
     * @summary Lets an authoritative clone/fetch result supersede cached probe evidence.
     * @param {Object} options
     * @param {Object} options.repo Effective tenant repository.
     * @param {Boolean} options.ready Whether Git acquisition succeeded.
     * @param {Error} [options.error] GitMirror failure when acquisition did not succeed.
     * @param {Number} [options.globalCadenceMs] Global per-repo cadence fallback.
     * @returns {void}
     * @protected
     */
    recordTenantRepoAccessOutcome({
        repo,
        ready,
        error,
        globalCadenceMs = AiConfig.data.orchestrator.intervals.tenantRepoSyncMs
    } = {}) {
        // Classified through the shared lane classifier, NOT flattened to SYNC_FAILED. This
        // previously recognised one error code and collapsed every other cause, so an
        // under-scoped credential, an absent repository and an unreachable host all persisted
        // as "sync failed" — three different operator fixes behind one indistinguishable code,
        // which is exactly the state that left a wedged deployment undiagnosable from outside.
        this.setAccessReadinessCacheEntry({
            key          : tenantRepoKey(repo),
            status       : ready ? TenantRepoAccessStatus.READY : TenantRepoAccessStatus.DEGRADED,
            code         : ready ? TenantRepoAccessCode.READY : classifySyncFailure(error),
            checkedAt    : new Date().toISOString(),
            maxAgeMs     : getAccessReadinessMaxAgeMs(repo, globalCadenceMs),
            mergePrevious: true
        });
    }

    /**
     * Runs the tenant-repo-sync task under orchestrator state + health envelopes.
     *
     * Error code taxonomy (see `./TenantRepoSyncErrors.mjs`). Operators branch on
     * `details.repos[i].lastErrorCode` for per-repo failures,
     * `details.repos[i].lastSourceErrorCode` for redacted sibling-subsystem
     * provenance, and `details.reasonCode` for outer-task structural failures.
     * Underlying transport errors
     * (GitMirror auth, ChromaDB write, etc.) are wrapped as
     * `KB_TENANT_REPO_SYNC_SYNC_FAILED` so callers can rely on the stable prefix
     * without parsing message prose. When the underlying error already carried a
     * stable `KB_*` code (for example `KB_GITMIRROR_FETCH_FAILED`), that code is
     * preserved as `lastSourceErrorCode` without copying raw stderr, URLs, or
     * credential material.
     *
     * | Code | Surface | Trigger |
     * |---|---|---|
     * | `KB_TENANT_REPO_SYNC_SYNC_FAILED` | per-repo `lastErrorCode` | underlying clone/fetch/envelope/ingest failure (wraps the original error) |
     * | `KB_TENANT_REPO_SYNC_EMPTY_MATERIALIZATION` | per-repo `lastErrorCode` | full materialization produced NO positive effect and no matching unacknowledged retry receipt — nothing arrived; look at the embed stage |
     * | `KB_TENANT_REPO_SYNC_MATERIALIZATION_UNPROVEN` | per-repo `lastErrorCode` | full materialization DID take effect, but no receipt proves this attempt — the rows landed and the proof is missing, so do NOT re-ingest |
     * | `KB_TENANT_REPO_SYNC_CONTENT_NOT_EMBEDDABLE` | per-repo `lastErrorCode` | the repo declares content and every candidate chunk was refused BEFORE the provider — re-ingesting cannot help; the actionable surface is chunking or the safe band |
     * | `KB_TENANT_REPO_SYNC_REPO_NOT_CONFIGURED` | outer `details.reasonCode` | `onlyRepoSlugs` requested ANY slug that is not in `tenantRepos[]` — the run refuses whole rather than processing the recognised subset |
     * | `KB_TENANT_REPO_SYNC_MANIFEST_UPDATE_FAILED` | outer `details.reasonCode` | `tenant-repo-sync-revisions.json` write failure (next cycle settles the unacknowledged graph receipt idempotently) |
     * | `KB_TENANT_REPO_SYNC_TENANT_NOT_FOUND` | reserved | future `--tenant-id` CLI flag; no current emitter |
     * | `KB_TENANT_REPO_SYNC_CONCURRENCY_GATE_TIMEOUT` | per-repo `lastErrorCode` | concurrency-gate slot-acquisition timeout after `concurrencyGateTimeoutMs` |
     *
     * @param {Object} options
     * @param {String} [options.taskName='tenant-repo-sync']
     * @param {String} options.reason Scheduling reason (e.g. `'periodic-sweep:1800000'` or `'manual'`).
     * @param {Object} options.taskStateService Orchestrator task-state service.
     * @param {Object} [options.healthService] HealthService-compatible sink.
     * @param {Function} [options.writeLog] Orchestrator logger.
     * @param {Object} [options.tenantReposConfig] Pre-normalized tenantRepos config. If omitted, resolved across config tiers via `KnowledgeBaseIngestionService.listConfiguredTenantRepos`.
     * @param {Object} [options.gitMirror=GitMirror] Injectable mirror primitive (test seam).
     * @param {Object} [options.knowledgeBaseIngestionService] KB ingestion service singleton (test seam). Resolved from `ai/services.mjs` if omitted.
     * @param {String[]} [options.onlyRepoSlugs] If provided, only sync repos whose `repoSlug` is in the list. Used by the manual CLI run path. ANY requested slug that is not configured surfaces `KB_TENANT_REPO_SYNC_REPO_NOT_CONFIGURED` and syncs nothing — a partially mistyped selector refuses rather than silently processing the subset it recognised.
     * @param {Boolean} [options.fullReplay=false] Build selected-repo envelopes from a null revision base. Requires non-empty `onlyRepoSlugs`; persisted checkpoints remain unchanged until each replay completes without summary errors.
     * @param {String} [options.revisionsFilePath] Override the per-tenant-repo lastIngestedRev persistence file path (test seam). Defaults to `<orchestrator dataDir leaf>/tenant-repo-sync-revisions.json`.
     * @param {Number} [options.leaseStaleAfterMs] Override the cross-process lease TTL (test seam). Defaults to the `orchestrator.tenantRepoSync.leaseStaleAfterMs` leaf. Crashed owners recover immediately via pid-liveness; the TTL only bounds a live-but-wedged owner.
     * @param {Number} [options.leaseRenewalIntervalMs] Override the lease renewal cadence (test seam). Defaults to `max(5000, floor(leaseStaleAfterMs / 3))` — a live, renewing run never reaches its TTL deadline, so a replacement owner cannot start repo work while this one is still making progress.
     * @param {Function} [options.envelopeBuilder=buildIngestEnvelope] Injectable envelope-builder (test seam). Production callers omit; unit tests pass a fake that returns canned envelope shape.
     * @param {Function} [options.embeddingRecoveryProbe] Injectable embedding recovery canary.
     * @param {Function} [options.embeddingRecoveryClock=Date.now] Recovery gate clock seam.
     * @param {Number} [options.embeddingRecoveryProbeTimeoutMs=30000] Canary provider deadline.
     * @param {Number} [options.embeddingRecoveryFailureTtlMs=30000] Canary backoff floor.
     * @param {Number} [options.embeddingRecoveryFailureTtlMaxMs=600000] Canary backoff ceiling.
     * @returns {Promise<Object>} `{status, details}` — status ∈ {`completed`, `deferred`, `failed`, `skipped`, `starved`, `yielded`}.
     */
    async runTask({
        taskName = 'tenant-repo-sync',
        reason,
        taskStateService,
        healthService,
        writeLog,
        revisionsFilePath,
        leaseStaleAfterMs = AiConfig.data.orchestrator.tenantRepoSync.leaseStaleAfterMs,
        backoffCapMs      = AiConfig.data.orchestrator.tenantRepoSync.backoffCapMs,
        starvedAfterMs    = AiConfig.data.orchestrator.tenantRepoSync.starvedAfterMs,
        leaseRenewalIntervalMs,
        // Remaining sweep options (including leaf-backed knobs like globalCadenceMs, jitterRatio,
        // concurrencyLimit, concurrencyGateTimeoutMs) pass through untouched so `syncTenantRepos`
        // resolves its own AiConfig defaults at the use site without B5 pass-along.
        ...syncOptions
    } = {}) {
        // One-time deployment sanity check on the two tuning leaves' RELATIONSHIP (never a
        // throw — a noisy alert beats a dead lane): an inverted floor makes ordinary capped
        // backoff emit heal records for transient outages. The checker stays out of the pure
        // predicates; this boundary is where the resolved values meet.
        if (!this.starvedOrderWarned && isStarvedOrderInverted({backoffCapMs, starvedAfterMs})) {
            this.starvedOrderWarned = true;
            writeLog?.('WARN', `[TenantRepoSync] tenantRepoSync.starvedAfterMs (${starvedAfterMs}) does not exceed backoffCapMs (${backoffCapMs}): a lane in ordinary capped backoff crosses the starved duration floor and emits heal records for a transient outage. Set starvedAfterMs above the cap, or 0 to disable the record.`);
        }

        /**
         * @summary Routes task-state persistence and health telemetry for a runTask exit.
         * @param {String} status Task outcome status.
         * @param {Object} details Outcome details payload.
         * @param {Object} [options]
         * @param {Boolean} [options.markState=true] Whether to update `taskStateService` (false when already running).
         * @returns {void}
         */
        const recordTaskOutcome = (status, details, {markState = true} = {}) => {
            if (markState) {
                const payload = {status, ...details};

                if (status === 'completed' || status === 'starved' || status === 'yielded') {
                    // A starved reading is a CLEAN sweep reporting a starved lane — the machinery
                    // ran, so the run bookkeeping (lastSuccessAt) must still advance. A yielded
                    // reading is likewise clean: its active cohort committed before the outer wrapper
                    // released, while `lastCompletion.status` preserves that the corpus is unfinished.
                    taskStateService.markCompleted(taskName, payload);
                } else if (status === 'failed') {
                    taskStateService.markFailed(taskName, null, payload);
                } else {
                    taskStateService.markSkipped(taskName, payload);
                }
            }

            healthService?.recordTaskOutcome?.(taskName, status, details);
        };

        /**
         * @summary Records a non-failure runTask skip across logs, task state, and health telemetry.
         * @param {String} reasonCode Bounded skip code.
         * @param {String} logMessage Structured INFO log message.
         * @param {Object} [extra] Additional skip detail fields.
         * @param {Object} [options]
         * @param {Boolean} [options.markState=true] Whether to call `taskStateService.markSkipped`.
         * @returns {{status: 'skipped', details: Object}}
         */
        const skipTask = (reasonCode, logMessage, extra, {markState = true} = {}) => {
            const details = {reason, skippedAt: new Date().toISOString(), reasonCode, ...extra};
            writeLog?.('INFO', logMessage);
            recordTaskOutcome('skipped', details, {markState});
            return {status: 'skipped', details};
        };

        const state = taskStateService.getTaskState(taskName);

        if (state?.running) {
            return skipTask('already-running', '[TenantRepoSync] Skipping; task already running.', {pid: state.pid}, {markState: false});
        }

        // Cross-process serialization: the daemon's periodic sweep and the manual CLI are
        // separate processes sharing one revisions manifest, and the injected task-state
        // guard above is process-local only. One dedicated tokenized lease — a sibling
        // file of the manifest, so lock and data share a persistence/recovery boundary —
        // makes them mutually exclusive. Contention is a non-failure deferral that never
        // mutates any repo's checkpoint, attempt timestamp, or backoff state. Crashed
        // owners recover instantly via pid-liveness; the TTL bounds wedged-but-alive ones.
        const resolvedRevisionsPath = revisionsFilePath || this.defaultRevisionsFilePath();
        const resolvedLeasePath     = path.join(path.dirname(resolvedRevisionsPath), TENANT_REPO_SYNC_LEASE_FILE_NAME);

        /**
         * @summary Records a structural runTask failure across task state, logs, and health telemetry.
         * @param {Object} options
         * @param {String} options.phase Failing lifecycle phase.
         * @param {String} options.reasonCode Bounded failure code.
         * @param {String} options.error Error message.
         * @param {String} [options.logDetail] Optional parenthetical log detail; defaults to `error`.
         * @param {Object} [options.meta] Optional TenantRepoSyncError metadata.
         * @returns {{status: 'failed', details: Object}}
         */
        const failTask = ({phase, reasonCode, error, logDetail = error, meta}) => {
            const details = {reason, phase, error, reasonCode, ...(meta ? {meta} : {})};
            writeLog?.('ERROR', `[TenantRepoSync] Failed: ${reasonCode} (${logDetail})`);
            recordTaskOutcome('failed', details);
            return {status: 'failed', details};
        };

        let acquisition;
        try {
            acquisition = await acquireHeavyMaintenanceLease({
                owner       : `tenant-repo-sync:${reason === 'manual' ? 'manual' : 'scheduler'}`,
                reason      : 'tenant-repo-sync',
                leasePath   : resolvedLeasePath,
                staleAfterMs: leaseStaleAfterMs
            });
        } catch (e) {
            // An IO failure while creating the lease (unwritable state dir, broken volume)
            // is a lane failure, not a crash: keep the structured-result contract.
            return failTask({
                phase     : 'lease-acquire',
                reasonCode: KB_TENANT_REPO_SYNC_SYNC_FAILED,
                error     : e.message,
                logDetail : `lease-acquire: ${e.message}`
            });
        }

        if (!acquisition.acquired) {
            const heldLease  = acquisition.lease,
                  leaseOwner = heldLease?.owner || 'unknown';
            return skipTask(
                KB_TENANT_REPO_SYNC_LEASE_HELD,
                `[TenantRepoSync] Deferring; cross-process lease held by ${leaseOwner}.`,
                {leaseOwner, leaseAcquiredAt: heldLease?.acquiredAt || null, leaseExpiresAt: heldLease?.expiresAt || null}
            );
        }

        taskStateService.markStarted(taskName, reason);

        // Work-level exclusivity is three cooperating parts:
        //
        // 1. RENEWAL — a live run extends its own deadline every
        //    `renewalIntervalMs` (default TTL/3, floor 5s), so a run that is
        //    still making progress never becomes TTL-stale and can never be
        //    reclaimed mid-work. Losing a renewal (replaced lease, missing
        //    file, IO failure) latches `leaseLost`.
        // 2. WORK FENCES — `leaseGuard` runs before each repo's git phase,
        //    before each KB ingest, and before every manifest commit. A run
        //    whose ownership is no longer provable stops STARTING protected
        //    work at the next fence instead of overlapping the successor;
        //    in-flight work is bounded to at most one fenced step.
        // 3. TTL BACKSTOP — pid-liveness + the (renewal-refreshed) deadline
        //    still bound a crashed or fully wedged owner for successors.
        let leaseLost       = false,
            renewalStopped  = false,
            renewalTimer    = null,
            renewalInFlight = Promise.resolve();

        const renewalIntervalMsResolved = leaseRenewalIntervalMs ?? Math.max(5000, Math.floor(leaseStaleAfterMs / 3));

        const markRenewalLost = detail => {
            leaseLost = true;
            writeLog?.('WARN', `[TenantRepoSync] Lease renewal ${detail}; aborting at the next fence.`);
        };

        const scheduleRenewal = () => {
            renewalTimer = setTimeout(() => {
                // A timer already queued when the run settles cannot be canceled reliably. Refuse
                // it before it enters the lifecycle guard, and retain every started promise so the
                // finalizer can join it before releasing the lease and returning to the caller.
                if (renewalStopped) return;

                renewalInFlight = (async () => {
                    try {
                        const renewal = await renewHeavyMaintenanceLease({
                            token       : acquisition.lease.token,
                            leasePath   : resolvedLeasePath,
                            staleAfterMs: leaseStaleAfterMs
                        });

                        if (!renewal.renewed) return markRenewalLost(`lost ownership (${renewal.status})`);
                    } catch (e) {
                        return markRenewalLost(`failed (${e.message})`);
                    }

                    if (!renewalStopped) scheduleRenewal();
                })();
            }, renewalIntervalMsResolved);
            renewalTimer.unref?.();
        };
        scheduleRenewal();

        /**
         * @summary Throws the bounded lease-lost error at a protected work fence.
         * @param {String} message Diagnostic message.
         * @returns {never}
         */
        const throwLeaseLost = message => failSync(KB_TENANT_REPO_SYNC_LEASE_LOST, message, 'lease-fence');

        const leaseGuard = async () => {
            if (leaseLost) {
                throwLeaseLost('Tenant-repo-sync lease ownership was lost (renewal failure); aborting before further protected work.');
            }

            const currentLease = await inspectHeavyMaintenanceLease({leasePath: resolvedLeasePath});

            if (!currentLease.active || currentLease.lease?.token !== acquisition.lease.token) {
                leaseLost = true;
                throwLeaseLost('Tenant-repo-sync lease ownership was lost; aborting before further protected work.');
            }
        };

        try {
            const result = await this.syncTenantRepos({
                ...syncOptions,
                writeLog, taskStateService, healthService, taskName, leaseGuard,
                leasePath        : resolvedLeasePath,
                revisionsFilePath: resolvedRevisionsPath,
                backoffCapMs, starvedAfterMs
            });

            recordTaskOutcome(result.status, {reason, ...result.details});
            return result;
        } catch (e) {
            // Propagate stable error code + meta when the throw is a TenantRepoSyncError;
            // otherwise wrap as the unspecific KB_TENANT_REPO_SYNC_SYNC_FAILED so operators
            // can branch on `error.code` instead of message prose.
            return failTask({
                phase     : 'tenant-repo-sync',
                reasonCode: isTenantRepoSyncErrorCode(e.code) ? e.code : KB_TENANT_REPO_SYNC_SYNC_FAILED,
                error     : e.message,
                meta      : e instanceof TenantRepoSyncError ? e.meta : undefined
            });
        } finally {
            // Token-guarded release on every settled path (success, returned-error result,
            // throw). A hard process crash skips this block by definition — the next
            // acquirer then reclaims via the pid-liveness stale check instead.
            renewalStopped = true;
            if (renewalTimer) clearTimeout(renewalTimer);
            await renewalInFlight;
            await releaseHeavyMaintenanceLease({token: acquisition.lease.token, leasePath: resolvedLeasePath});
        }
    }

    /**
     * Iterates configured tenantRepos and refreshes each via GitMirror → envelope → KB.
     *
     * @param {Object} options Forwarded from `runTask`.
     * @returns {Promise<Object>} `{status, details: {repoCount, disabledCount, completedCount, deferredCount, stoppedCount, failedCount, partialProgressCount, notDueCount, revalidationDeferredCount, leaseYielded, observedYieldCause, leaseDeferredCount, repos}}`.
     */
    async syncTenantRepos({
        writeLog, tenantReposConfig, gitMirror = GitMirror, knowledgeBaseIngestionService, onlyRepoSlugs,
        fullReplay = false, taskStateService, healthService, taskName, revisionsFilePath, envelopeBuilder = buildIngestEnvelope,
        leaseGuard         = async () => {},
        leasePath          = null,
        // Declared HERE, beside the budget it composes with, and not one frame higher on `runTask`:
        // the per-repo vote is built inside this method's try, so a parameter declared only on the
        // caller is an out-of-scope reference the repo-level catch converts into an ordinary repo
        // failure — a sweep reporting no cause while the bound it was given is never consulted.
        leaseYieldVoter    = null,
        globalCadenceMs    = AiConfig.data.orchestrator.intervals.tenantRepoSyncMs,
        jitterRatio        = AiConfig.data.orchestrator.tenantRepoSync.jitterRatio,
        backoffCapMs       = AiConfig.data.orchestrator.tenantRepoSync.backoffCapMs,
        sliceBudgetMs      = AiConfig.data.orchestrator.tenantRepoSync.sliceBudgetMs,
        starvedAfterMs     = AiConfig.data.orchestrator.tenantRepoSync.starvedAfterMs,
        concurrencyLimit         = AiConfig.data.orchestrator.tenantRepoSync.concurrencyLimit,
        concurrencyGateTimeoutMs = AiConfig.data.orchestrator.tenantRepoSync.concurrencyGateTimeoutMs,
        healEventLedgerDir = revisionsFilePath ? path.join(path.dirname(revisionsFilePath), 'heal-events') : null,
        seedBootstrap      = true,
        embeddingRecoveryProbe,
        embeddingRecoveryClock           = Date.now,
        embeddingRecoveryProbeTimeoutMs  = EMBEDDING_RECOVERY_PROBE_TIMEOUT_MS,
        embeddingRecoveryFailureTtlMs    = EMBEDDING_RECOVERY_FAILURE_TTL_MS,
        embeddingRecoveryFailureTtlMaxMs = EMBEDDING_RECOVERY_FAILURE_TTL_MAX_MS
    }) {
        if (fullReplay && (!Array.isArray(onlyRepoSlugs) || onlyRepoSlugs.length === 0)) {
            failSync(KB_TENANT_REPO_SYNC_SYNC_FAILED, 'Full replay requires at least one explicitly selected repo slug.', 'full-replay-validation');
        }

        // Validated BEFORE any repo is admitted, not at the first yield check. A budget that only
        // fails once a slice is already running would refuse the sweep midway through a repo that
        // had already acquired a slot — the operator sees a partial sweep and a config error at the
        // same time and has to work out which caused which. The concurrency pair is gated at the
        // same boundary for the same reason: these three resolved values jointly shape the sweep,
        // and a sweep must be refused whole or admitted whole.
        assertSliceBudgetMs(sliceBudgetMs);
        assertConcurrencyLimit(concurrencyLimit);
        assertConcurrencyGateTimeoutMs(concurrencyGateTimeoutMs);

        const ingestionService = knowledgeBaseIngestionService || await this.resolveIngestionService();
        const resolvedConfig   = tenantReposConfig || await this.resolveTenantReposConfig({ingestionService});
        const allRepos         = resolvedConfig.tenantRepos || [];
        // The shared image carries these repositories already. A configured GitMirror route with
        // either their owner key or their clone URL would give the same source two acquisition lanes.
        const {default: VectorService} = await import('../../../services/knowledge-base/VectorService.mjs');

        assertNoCoreCorpusAcquisitionOverlap({
            tenantId   : VectorService.resolveTenantStamp().tenantId,
            tenantRepos: allRepos
        });

        const selectedRepos = onlyRepoSlugs ? allRepos.filter(r => onlyRepoSlugs.includes(r.repoSlug)) : allRepos;

        // A disabled entry is parked: excluded before any git or ingest call and counted in the cycle
        // summary, never logged per sweep. A selector naming one is told so once — like an unknown
        // slug, it is neither synced nor dropped silently.
        const disabledRepos = selectedRepos.filter(repo => isTenantRepoDisabled(repo));
        const repos         = selectedRepos.filter(repo => !isTenantRepoDisabled(repo));
        const disabledCount = disabledRepos.length;

        if (onlyRepoSlugs) {
            disabledRepos.forEach(repo => writeLog?.('WARN', `[TenantRepoSync] ${repo.tenantId}/${repo.repoSlug} skipped: the entry is disabled in tenantRepos[]; the selector named it.`));
        }

        // One-time deployment sanity check on the per-repo backoff margin over ALL configured repos.
        if (!this.backoffMarginWarned) {
            const warning = formatCollapsedBackoffMarginWarning({repos: allRepos, backoffCapMs, globalCadenceMs, jitterRatio});

            if (warning) {
                this.backoffMarginWarned = true;
                writeLog?.('WARN', warning);
            }
        }

        // Distinguish "operator-requested-unknown-slug" from "no config at all", and refuse on ANY
        // unknown slug rather than only an all-unknown set. Keyed on "nothing matched", a partially
        // mistyped selector synced the known subset and dropped the rest silently at exit 0 — the
        // operator was told the run completed while the repo they meant went untouched. Shared with
        // the backoff-clear path so one typo cannot mean two things on one CLI.
        const unknownFailure = failUnknownRepoSelectors({onlyRepoSlugs, allRepos, writeLog, extraDetails: {repoCount: repos.length}});

        if (unknownFailure) return unknownFailure;

        if (repos.length === 0) {
            const details = {reason: disabledCount ? 'all-tenant-repos-disabled' : 'no-tenant-repos-configured', repoCount: 0, disabledCount};
            // DEBUG, not INFO: this fires on the 60s sweep cadence forever on any deployment with
            // no tenant repos, and an INFO line that repeats once a minute costs more than it tells
            // anyone. It was measured doing exactly that — eight identical lines in eight minutes,
            // sitting directly above the one genuine failure in the window and making it
            // indistinguishable from noise. The structured `{status, details}` return is the answer
            // channel for callers that need one; the log line is not.
            writeLog?.('DEBUG', disabledCount
                ? `[TenantRepoSync] Every selected tenantRepos entry is disabled (${disabledCount}); skipping.`
                : `[TenantRepoSync] No tenantRepos configured; skipping.`);
            return {status: 'skipped', details};
        }

        // Passes the sweep's resolved limit explicitly so one sweep's phases share one concurrency
        // posture — a per-call override on this method governs the probes too. Standalone callers
        // of `refreshTenantRepoAccessReadiness` still get its own leaf-read default.
        await this.refreshTenantRepoAccessReadiness({
            repos: allRepos,
            gitMirror,
            writeLog,
            globalCadenceMs,
            concurrencyLimit
        });

        const resolvedRevisionsPath          = revisionsFilePath || this.defaultRevisionsFilePath();
        const ingestSourceFilesForTenantSync = typeof ingestionService.ingestSourceFilesForTenantSync === 'function'
            ? (payload, controls) => ingestionService.ingestSourceFilesForTenantSync(payload, controls)
            : (payload, controls) => ingestionService.ingestSourceFiles(payload, controls);
        const providerTimeoutCircuit  = new AbortController();
        const providerCircuitControls = {
            signal: providerTimeoutCircuit.signal,
            ...(fullReplay ? {replayEmbeddingPoison: true} : {}),
            onProviderTimeout: () => {
                if (!providerTimeoutCircuit.signal.aborted) {
                    providerTimeoutCircuit.abort(codedError(
                        'Tenant-repo embedding deferred because an earlier native provider request timed out in this sweep.',
                        KB_VECTOR_EMBED_PROVIDER_CIRCUIT_OPEN
                    ));
                }
            }
        };
        const persistedRevisions = await this.readPersistedRevisions({filePath: resolvedRevisionsPath, strict: true});

        /**
         * @summary Persists the sweep's revision map under the resolved manifest path.
         * @param {Function|null} [assertOwnership=null] Optional pre-rename ownership fence.
         * @returns {Promise<Object>}
         */
        const commitRevisions = (assertOwnership = null) => this.writePersistedRevisions({
            filePath: resolvedRevisionsPath, revisions: persistedRevisions, assertOwnership
        });

        const tenantExecutionContexts       = new Map();
        const resolveTenantExecutionContext = async ({tenantId}) => {
            if (tenantExecutionContexts.has(tenantId)) return tenantExecutionContexts.get(tenantId);

            const
                declarations = (await ingestionService.getTenantConfig?.({tenantId}))?.customExtractors || [],
                context      = {
                    extractorCatalogue: await ingestionService.resolveTenantExtractorCatalogue?.({tenantId, declarations}),
                    parserResolver    : ingestionService.createTenantParserResolver?.({tenantId}),
                    // Module-owned id/version are materialization input. No config surface restates
                    // them, and the runner retains its coded refusal when this capability is absent.
                    hierarchyResolver : RepositoryClassHierarchyResolver
                };

            tenantExecutionContexts.set(tenantId, context);

            return context
        };

        if (Object.values(persistedRevisions).some(state => classifyTenantRepoCheckpoint(state) === TenantRepoCheckpointStatus.UNSUPPORTED)) {
            failSync(KB_TENANT_REPO_SYNC_SYNC_FAILED, 'Tenant-repo checkpoint state was written by a newer ingestion contract.', 'checkpoint-contract-validation');
        }

        // Recover attempts the previous process started and never returned from.
        // Folded BEFORE the due checks so a crashed attempt dampens the very next decision
        // rather than one sweep later — the whole point is that a crash loop cannot outrun
        // its own backoff.
        const inFlightPath = this.inFlightAttemptsPath(resolvedRevisionsPath);

        /**
         * Runs `work` inside the lease's own lifecycle guard, which is the only mutex that orders
         * sidecar mutation against lease ACQUISITION — a sidecar-only lock would serialize writers
         * while a successor took the lease underneath them.
         *
         * `work` receives an `assertStillOwned` probe it MUST await immediately before mutating.
         * That is the guard's documented contract, not belt-and-braces: a holder stalled past
         * `guardStaleAfterMs` can be legitimately evicted, and a resumed evicted holder has to
         * DEFER rather than write.
         *
         * @param {Function} work Receives `assertStillOwned`; returns truthy when the transaction committed.
         * @returns {Promise<Boolean>} Whether the transaction committed.
         */
        const withSidecarTransaction = async (work, {bestEffort = true} = {}) => {
            let guard = null;

            try {
                if (leasePath) {
                    guard = await enterLifecycleGuard({leasePath, fsModule: fs});

                    // FAIL CLOSED. `enterLifecycleGuard` returns null once its bounded retry
                    // budget is exhausted, and falling through would run the read-merge-write
                    // unguarded — precisely the interleaving the guard exists to prevent, and
                    // exactly when contention proves another actor is live. Skipping costs one
                    // unrecorded attempt; proceeding costs the invariant.
                    if (!guard) return false;
                }

                await leaseGuard();

                const assertStillOwned = async () => !guard ||
                    await verifyLifecycleGuardOwnership({ownerFilePath: guard.ownerFilePath, fsModule: fs});

                return Boolean(await work(assertStillOwned))
            } catch (e) {
                // `bestEffort` is per CALLER, not per helper. A sidecar write is genuinely
                // best-effort: losing it costs one unrecorded attempt, and throwing from the
                // per-repo `finally` would mask the real error the repo failed with. The RECOVERY
                // caller is not — it commits the manifest, whose writer deliberately throws
                // `KB_TENANT_REPO_SYNC_MANIFEST_UPDATE_FAILED` as a structural failure the outer
                // task must surface. Swallowing every callback error uniformly turned that
                // documented reason code into a silent `false`, which is a failure-taxonomy
                // regression dressed as tidiness.
                if (!bestEffort) throw e;

                return false
            } finally {
                if (guard) await exitLifecycleGuard({ownerFilePath: guard.ownerFilePath, fsModule: fs}).catch(() => {});
            }
        };

        // Recover attempts the previous process started and never returned from. Read AND folded
        // inside the guard: a fold that read outside it could consume residue a live successor was
        // still writing. Folded BEFORE the due checks so a crashed attempt dampens the very next
        // decision rather than one sweep later — a crash loop must not outrun its own backoff.
        await withSidecarTransaction(async assertStillOwned => {
            const residualAttempts = await this.readInFlightAttempts({filePath: inFlightPath});

            if (this.foldInFlightAttempts({attempts: residualAttempts, persistedRevisions, writeLog}) === 0) return;

            if (!await assertStillOwned()) return;

            // Commit FIRST, clear second. A crash between the two re-folds the same attempt on the
            // next boot, which over-counts one failure and dampens harder — the safe direction.
            // Clearing first would lose the attempt on a crash, which is the defect this recovers
            // from.
            // The fence travels INTO the writer, because the commit point is its rename and the
            // staging before that is multi-await I/O a holder can be evicted inside. Proving
            // ownership out here only bounds the mutations that follow — it cannot stop the
            // manifest itself from being overwritten by a run that lost the lease mid-write.
            const {committed} = await commitRevisions(assertStillOwned);

            // Deferred at the commit point: the successor owns forward progress and the residue
            // must survive for it to fold. Clearing now would delete evidence of an attempt whose
            // recovery never landed.
            if (!committed) return;

            // Re-proved because these are TWO mutations, not one. Declining to clear is the safe
            // direction: the residue is re-folded next sweep, which over-counts one failure and
            // dampens harder. Clearing it while evicted would delete a successor's live record.
            if (!await assertStillOwned()) return;

            await this.writeInFlightAttempts({filePath: inFlightPath, attempts: {}});
        }, {bestEffort: false});

        // A retained embedding-class failure is the ONLY thing that arms this canary. The gate is
        // process-local and paces provider work; it never becomes a scheduler. A healthy result must
        // first become a durable generation on the existing checkpoint manifest, under the same
        // commit-point ownership fence as every other scheduler fact. Until that commit succeeds,
        // `isRepoDue()` has no recovery evidence and the ordinary backoff remains authoritative.
        // An episode gets one bypass: a consumed generation whose outcome repeated proves the canary
        // passes while the batch does not, so from then on only the ordinary backoff retries the repo.
        const
            configuredRepoLabels    = new Set(repos.map(tenantRepoKey)),
            awaitingRecoveryEntries = onlyRepoSlugs ? [] : Object.entries(persistedRevisions).filter(([label, state]) =>
                configuredRepoLabels.has(label) && state?.embeddingRecovery
                && !state.embeddingRecovery.generationId && !state.embeddingRecovery.lastConsumedGenerationId
            );

        if (awaitingRecoveryEntries.length > 0) {
            const
                episodeKeys = awaitingRecoveryEntries.map(([, state]) => `${state.embeddingRecovery.episodeId}:initial`),
                observation = await this.probeEmbeddingRecovery({
                    episodeKeys,
                    runProbe       : embeddingRecoveryProbe,
                    clock          : embeddingRecoveryClock,
                    timeoutMs      : embeddingRecoveryProbeTimeoutMs,
                    failureTtlMs   : embeddingRecoveryFailureTtlMs,
                    failureTtlMaxMs: embeddingRecoveryFailureTtlMaxMs
                }),
                authorizationKey = this.resolveEmbeddingProbeIdentity({episodeKeys, fraction: 1}).key,
                recordedProof    = this.embeddingAuthorizationProof,
                // A proof is current for exactly this cohort and band, and for two sweep cadences: it
                // lands between sweeps, so the sweep that reads it can come up to one cadence later,
                // plus jitter. Past that it describes a lane nobody has re-checked. The key rotates
                // by itself when a generation is consumed or a repo joins the cohort.
                proof = recordedProof?.key === authorizationKey && embeddingRecoveryClock() - recordedProof.checkedAt <= 2 * globalCadenceMs
                    ? recordedProof : null;

            // `healthy` is not sufficient; `healthy AT THE SIZE THIS AUTHORIZES` is. The verdict below
            // mints a bypass generation that re-dispatches the whole awaiting cohort, and the
            // quarter-band cadence probe above never bounded that work. So the cadence probe only says
            // the lane answers NOW, and the size comes from the full-band proof the poll cycle
            // produced for exactly this cohort and band.
            //
            // Asserted HERE, at the decision that spends the compute, not only at the producer: a
            // missing, unsized or sub-band proof refuses, and the failure mode stays a stall, which is
            // visible, instead of a loop, which is what it was.
            const coverageBoundsAuthorization = proof?.status === 'healthy' && proof.probeSized === true && proof.probeBandFraction >= 1;

            if (observation?.status === 'healthy' && coverageBoundsAuthorization) {
                const
                    generationId = randomBytes(16).toString('hex'),
                    observedAt   = observation.gate?.checkedAt ?? embeddingRecoveryClock(),
                    previous     = new Map();

                for (const [label, state] of awaitingRecoveryEntries) {
                    previous.set(label, state.embeddingRecovery);
                    state.embeddingRecovery = {...state.embeddingRecovery, generationId, observedAt, bypassConsumedAt: null};
                }

                const committed = await withSidecarTransaction(
                    async assertStillOwned => (await commitRevisions(assertStillOwned)).committed,
                    {bestEffort: false}
                );

                if (!committed) {
                    for (const [label, recovery] of previous) persistedRevisions[label].embeddingRecovery = recovery;
                } else {
                    this.embeddingAuthorizationRequest = null;
                    this.embeddingAuthorizationProof   = null;
                    writeLog?.('INFO', `[TenantRepoSync] Embedding recovery observed; committed one due-bypass generation for ${awaitingRecoveryEntries.length} scoped repo(s).`);
                }
            } else if (observation?.status === 'healthy') {
                // A healthy sub-band answer is not a provider fault: the refusal is coverage. Ask the
                // poll cycle for the proof this cohort needs, and say so.
                this.embeddingAuthorizationRequest = {key: authorizationKey, episodeKeys, requestedAt: embeddingRecoveryClock()};
                writeLog?.('INFO', `[TenantRepoSync] Embedding recovery answers at ${observation.probeBandFraction ?? 'an unsized'} band; awaiting a full-band authorization proof${proof ? ` (last proof: ${proof.errorCode || proof.status} within ${proof.timeoutMs} ms)` : ''}.`);
            } else if (observation) {
                writeLog?.('INFO', `[TenantRepoSync] Embedding recovery not yet observed (${observation.errorCode || 'EMBEDDING_PROVIDER_ERROR'}; ${observation.gate?.cached ? 'probe backoff retained' : 'provider still failing'}).`);
            }
        }

        // The live in-flight map is a FRESH object, never the recovery snapshot. Reusing
        // `residualAttempts` as the live map republished entries the fold had already consumed:
        // the fold cleared the file but not the object, so the first repo to enter protected work
        // rewrote the whole file from it and re-armed a spent attempt, which the next sweep folded
        // again, without bound, on a lane that was succeeding. Recovery INPUT and in-flight STATE
        // are different things with different lifetimes, and one object cannot be both.
        const inFlightAttempts = {};

        // Identity for compare-and-commit. `await leaseGuard()` followed by a write is a
        // check-then-act: the lease can expire and a successor legitimately acquire in the window
        // between them, and the resumed predecessor's whole-file write then DELETES the
        // successor's record. Fencing the write harder only narrows that window; it cannot close
        // it, because the check and the write are separate syscalls no lock spans for free.
        //
        // So the record carries its owner and every mutation is conditional on it. The last
        // writer no longer wins by virtue of being last — it wins only on keys it owns.
        const runId = randomBytes(8).toString('hex');

        // Serialized through one chain: the sidecar is mutated from inside the concurrent per-repo
        // region, and `writeInFlightAttempts` stages through a single pid-scoped temp path that
        // concurrent writers would otherwise race on.
        let inFlightChain = Promise.resolve();

        const mutateInFlight = update => {
            inFlightChain = inFlightChain.then(async () => {
                update(inFlightAttempts);

                // Read-merge-write inside the same guard the fold uses. Without it, `leaseGuard()`
                // then write is check-then-act: earlier revisions fenced harder and only MOVED the
                // window (check→write became read→write). A lock that does not span the read and
                // the write cannot close it.
                return withSidecarTransaction(async assertStillOwned => {
                    // Merge against live state rather than publishing this sweep's whole view.
                    // Entries owned by another run are carried forward untouched; only our own are
                    // written or removed. `runId` is defence-in-depth for the residual the guard's
                    // own contract admits.
                    const
                        live   = await this.readInFlightAttempts({filePath: inFlightPath}),
                        merged = {
                            ...Object.fromEntries(Object.entries(live).filter(([, entry]) => entry?.runId !== runId)),
                            ...inFlightAttempts
                        };

                    if (!await assertStillOwned()) return false;

                    return this.writeInFlightAttempts({filePath: inFlightPath, attempts: merged});
                });
            });

            return inFlightChain
        };

        const
            repoStates = [],
            // `partialProgressCount` stays separate from `deferredCount`: a sweep where every repo
            // rotated on its budget is healthy and making progress, while a sweep where every repo
            // deferred is a lane in trouble. `abortedCount` stays local so it never leaks into details.
            counts     = {
                completedCount      : 0, deferredCount: 0, stoppedCount: 0, failedCount: 0,
                partialProgressCount: 0, notDueCount: 0, revalidationDeferredCount: 0, leaseDeferredCount: 0
            };
        let abortedCount = 0,
            // A lease cause belongs to the SWEEP rather than to one repo. Once any active repo observes
            // it, queued repos must not enter protected work; repos already holding a semaphore slot are
            // the active cohort and finish normally so their resumable state can be committed together.
            leaseYielded    = false,
            // The strongest yield cause observed by ANY repo in this sweep — `lease` outranks `slice`,
            // and the first observation wins within a rank. Reported on the cycle summary so the
            // starvation receipt can name why this holder released (or never did).
            sweepYieldCause = null;

        /**
         * @summary Evaluates per-repo scheduling cadence using this sweep's resolved timing knobs.
         * @param {Object} repo Configured tenant repo.
         * @param {Object|null} persistedRepoState Persisted checkpoint state.
         * @param {Number} now Observation epoch ms.
         * @returns {Object}
         */
        const checkRepoDue = (repo, persistedRepoState, now) => isRepoDue({repo, persistedRepoState, now, globalCadenceMs, jitterRatio, backoffCapMs});

        /**
         * @summary Reads a repo's graph manifest when the ingestion service exposes that seam.
         * @param {Object} repo Configured tenant repo.
         * @returns {Promise<Object|null>}
         */
        const readTenantManifest = async repo => typeof ingestionService.getTenantManifest === 'function'
            ? ingestionService.getTenantManifest({tenantId: repo.tenantId, repoSlug: repo.repoSlug}) : null;

        /**
         * @summary Projects a repo's embedding-recovery classification against the current canary snapshot.
         * @param {Object|null} persistedRepoState Persisted checkpoint state to classify.
         * @param {Number} observedAt Observation epoch ms.
         * @returns {String|null}
         */
        const classifyRecovery = (persistedRepoState, observedAt) =>
            classifyEmbeddingRecoveryState({persistedRepoState, probeSnapshot: this.getEmbeddingRecoveryProbeSnapshot(), observedAt});

        /**
         * @summary Appends and returns a per-repo summary row on `repoStates`.
         * @param {Object} repo Configured tenant repo.
         * @param {String} status Repo row status.
         * @param {String} checkpointStatus Checkpoint status reported on this row.
         * @param {String|null} lastIngestedRev Revision string as projected by this row.
         * @param {String|null} lastSyncAt ISO timestamp string or `null`.
         * @param {Object} [extra] Additional row-specific fields.
         * @returns {Object} The appended row.
         */
        const pushRepoState = (repo, status, checkpointStatus, lastIngestedRev, lastSyncAt, extra) => {
            const row = {
                tenantId: repo.tenantId,
                repoSlug: repo.repoSlug,
                lastIngestedRev,
                lastSyncAt,
                status,
                checkpointStatus,
                ...extra
            };
            repoStates.push(row);
            return row;
        };

        /**
         * @summary Appends a per-repo summary row reflecting unchanged prior checkpoint state.
         * @param {Object} repo Configured tenant repo.
         * @param {Object|null} priorState Persisted state before this sweep.
         * @param {String} status Repo row status.
         * @param {String} checkpointStatus Classified prior checkpoint status.
         * @param {Object} [extra] Additional status-specific fields.
         * @returns {Object} The appended row.
         */
        const pushPriorRepoState = (repo, priorState, status, checkpointStatus, extra) => pushRepoState(
            repo, status, checkpointStatus, shortRev(priorState?.lastIngestedRev), isoOrNull(priorState?.lastRunAttemptAt),
            {consecutiveFailures: priorState?.consecutiveFailures ?? 0, ...extra}
        );

        /**
         * @summary Appends and returns a per-repo summary row for an attempt executed in this sweep.
         * @param {Object} repo Configured tenant repo.
         * @param {String} status Repo outcome status.
         * @param {String} checkpointStatus Checkpoint status reported on this row.
         * @param {String|null} lastIngestedRev Revision string as projected by this outcome.
         * @param {Object} [extra] Additional outcome-specific fields.
         * @returns {Object} The appended row.
         */
        const pushAttemptRepoState = (repo, status, checkpointStatus, lastIngestedRev, extra) =>
            pushRepoState(repo, status, checkpointStatus, lastIngestedRev, new Date().toISOString(), extra);

        /**
         * @summary Records a due repo that never entered protected work because the active cohort
         * yielded the outer lease. Shared by ordinary semaphore hand-off and an opt-in queue timeout
         * that expires after the cause is known; neither path mutates the repo checkpoint/backoff.
         * @param {Object} options
         * @param {Object} options.repo Configured tenant repo.
         * @param {String} options.repoLabel Stable tenant/repo label.
         * @param {Object|null} options.priorState Persisted state before this sweep.
         * @param {String} options.checkpointStatus Classified prior checkpoint.
         * @returns {void}
         */
        const recordLeaseYieldDeferral = ({repo, repoLabel, priorState, checkpointStatus}) => {
            counts.leaseDeferredCount++;
            writeLog?.('INFO', `[TenantRepoSync] ${repoLabel} deferred because the active cohort yielded the outer lease.`);
            pushPriorRepoState(repo, priorState, 'lease-yield-deferred', checkpointStatus);
        };

        /**
         * @summary Records a repo stopped on an unresolvable ref (prior fingerprint or fresh terminal failure).
         * @param {Object} repo Configured tenant repo.
         * @param {Object|null} priorState Persisted state before this sweep.
         * @param {String} checkpointStatus Classified prior checkpoint status.
         * @param {Object} details
         * @param {String} details.unresolvedRef Unresolvable configured ref.
         * @param {String|null} details.lastErrorCode Outer error code.
         * @param {String} details.lastSourceErrorCode Terminal source error code.
         * @param {'WARN'|'ERROR'} details.logLevel Structured log level.
         * @param {String} details.logMessage Structured log message.
         * @param {Boolean} [details.attempted=false] Whether an attempt executed in this sweep.
         * @returns {Object}
         */
        const recordStoppedUnresolvableRef = (repo, priorState, checkpointStatus, {
            unresolvedRef, lastErrorCode, lastSourceErrorCode, logLevel, logMessage, attempted = false
        }) => {
            counts.stoppedCount++;
            writeLog?.(logLevel, logMessage);

            const extra = {unresolvedRef, lastErrorCode, lastSourceErrorCode};

            return attempted
                ? pushAttemptRepoState(repo, 'stopped-unresolvable-ref', checkpointStatus, priorState?.lastIngestedRev ?? null, {...extra, consecutiveFailures: priorState?.consecutiveFailures ?? 0})
                : pushPriorRepoState(repo, priorState, 'stopped-unresolvable-ref', checkpointStatus, extra);
        };

        // Per-sweep concurrency gate caps simultaneous git/ingest work.
        // Fresh instance per call from the resolved `tenantRepoSync.concurrencyLimit` /
        // `concurrencyGateTimeoutMs` leaves (or explicit per-call overrides), so a config edit
        // takes effect on the next cycle. JS is single-threaded so the shared mutable counters
        // (`completedCount` / `failedCount`) and `repoStates` array are safe.
        const semaphore = createConcurrencySemaphore({
            limit    : concurrencyLimit,
            timeoutMs: concurrencyGateTimeoutMs
        });

        // Bootstrap-spread seeding prevents all fresh repos (`lastRunAttemptAt = 0`)
        // from becoming due on the first sweep regardless of jitter; `(now - 0)`
        // always exceeds any reasonable cadence.
        // Seeding `lastRunAttemptAt = now - baseCadenceMs` makes the effective
        // due-time `now + jitterMs`, so first-sync attempts spread across
        // `[0, jitterRatio * baseCadenceMs)` per repo. Persisted state survives
        // orchestrator restarts so HA-failover preserves the spread.
        // Skipped when `onlyRepoSlugs` is set (manual CLI bypass) or when caller
        // explicitly opts out via `seedBootstrap: false` (test seam for spec files
        // that simulate "first cycle fires all repos"). A parked entry is not seeded: its first
        // swept cycle after re-enabling seeds it, so the spread starts there — a timestamp seeded
        // while parked goes stale and makes the entry due on the spot.
        let seededAny = false;
        if (seedBootstrap && !onlyRepoSlugs) {
            const sweepStartedMs = Date.now();
            for (const repo of repos) {
                const repoLabel = tenantRepoKey(repo);
                if (!persistedRevisions[repoLabel]) {
                    const baseCadenceMs = resolveRepoBaseCadenceMs({repo, globalCadenceMs});
                    persistedRevisions[repoLabel] = buildCheckpointState(null, sweepStartedMs - baseCadenceMs);
                    seededAny = true;
                    writeLog?.('INFO', `[TenantRepoSync] Bootstrap-seeding ${repoLabel} (sync scheduled within jitter window).`);
                }
            }
            if (seededAny) {
                await leaseGuard();
                await commitRevisions();
            }
        }

        // Admit at most one concurrency window of automatic null-base replays per sweep.
        const
            needsReplay                 = (repo, state) => requiresTenantRepoCheckpointRevalidation(state, repo.extractionIdentity, repo.tenantConfigVersion),
            revalidationAdmissionLabels = onlyRepoSlugs
                ? new Set()
                : selectRevalidationAdmissionLabels({
                    repos, persistedRevisions, needsReplay, now: Date.now(), globalCadenceMs, jitterRatio, backoffCapMs, concurrencyLimit
                });

        const syncRepo = async (repo) => {
            const
                repoLabel            = tenantRepoKey(repo),
                priorState           = persistedRevisions[repoLabel] || null,
                checkpointStatus     = classifyTenantRepoCheckpoint(priorState),
                revalidationRequired = needsReplay(repo, priorState),
                observeOutstanding   = summary => buildCorpusOutstandingObservation({summary, priorState, observedAt: startedMs}),
                recordRepoOutcome    = (outcomeStatus, extra) =>
                    healthService?.recordTaskOutcome?.(taskName, outcomeStatus, {repo: repoLabel, tenantId: repo.tenantId, ...extra});
            let startedMs = Date.now();

            // Per-repo due check applies deterministic jitter + exponential backoff on
            // top of configured cadence. Manual CLI runs (onlyRepoSlugs filter)
            // bypass the due-check — operator-initiated sync should always fire for the
            // requested repos.
            // BEFORE the due gate and before any clone/fetch/envelope work: a repo whose CURRENT
            // input already produced a terminal verdict is suppressed outright. Placing this after
            // `isRepoDue` would be a slower retry, not a stop — the cadence would admit it, the work
            // would run, and the catch below would rediscover the same cause. The counter would stay
            // frozen while the retry continued forever.
            //
            // Keyed on the INPUT, never on elapsed time: a repo repointed at a different `branchRef`
            // no longer matches its fingerprint and resumes on the next sweep with no reset command,
            // no TTL and no revalidation pass to forget to run.
            const currentRef = repo.branchRef || 'HEAD';

            if (isStoppedForCurrentInput({terminalStop: priorState?.terminalStop, currentRef})) {
                recordStoppedUnresolvableRef(repo, priorState, checkpointStatus, {
                    unresolvedRef: currentRef, lastErrorCode: priorState?.lastErrorCode ?? null, lastSourceErrorCode: priorState.terminalStop.sourceErrorCode,
                    logLevel     : 'WARN',
                    logMessage   : `[TenantRepoSync] ${repoLabel} STOPPED (no attempt): ${priorState.terminalStop.sourceErrorCode} for ref '${currentRef}'. Elapsed time will not retry this. Repoint branchRef, or push the ref.`
                });
                return;
            }

            if (!onlyRepoSlugs) {
                const dueState = checkRepoDue(repo, priorState, startedMs);

                if (!dueState.due) {
                    const
                        nextDueAtMs  = (priorState?.lastRunAttemptAt ?? 0) + dueState.effectiveCadenceMs,
                        failureCount = priorState?.consecutiveFailures ?? 0,
                        // A repo held back because it FAILED is not the same state as one that simply ran
                        // recently, and reporting both as `not-due` is what made a wedged lane read as an
                        // idle one. Backoff is the only reason a failing repo stops being retried, so it
                        // is also the only place the distinction can be drawn.
                        backoffSuppressed = failureCount > 0;

                    counts.notDueCount++;
                    writeLog?.('INFO', `[TenantRepoSync] ${repoLabel} ${backoffSuppressed ? 'suppressed by backoff' : 'not yet due'} (next ~${new Date(nextDueAtMs).toISOString()}, consecutiveFailures=${failureCount}, backoffX=${dueState.backoffMultiplier}${backoffSuppressed ? `, lastErrorCode=${priorState?.lastErrorCode ?? 'none'}` : ''}).`);
                    // `backoffCapped` was computed by `isRepoDue` and dropped here, so the one cadence
                    // number an operator reads was ambiguous: an `effectiveCadenceMs` of 7200000 is
                    // either a 2h configuration or a repo whose backoff has run so far past the cap that
                    // the cap is all that remains of it. This is the only push site that publishes a
                    // cadence, so it is the only one that needs the discriminator. The magnitude the cap
                    // hides is deliberately NOT republished: `consecutiveFailures` is already on this
                    // record and the multiplier is `2^failures`, so a consumer can derive it and falsify
                    // the arithmetic rather than inherit a number it cannot check.
                    pushPriorRepoState(repo, priorState, backoffSuppressed ? 'backoff-suppressed' : 'not-due', checkpointStatus, {
                        nextDueAt         : new Date(nextDueAtMs).toISOString(),
                        effectiveCadenceMs: dueState.effectiveCadenceMs,
                        backoffCapped     : dueState.backoffCapped,
                        // Carry the RETAINED cause forward. The failure path already persists these
                        // (see the per-repo catch below); this branch used to rebuild a record without
                        // them, so the reason a lane was wedged existed on disk and vanished from the
                        // one surface an operator can read — exactly when it mattered most. Only
                        // attached while a failure is outstanding, so a healthy repo stays quiet.
                        ...(backoffSuppressed ? {
                            lastErrorCode      : priorState?.lastErrorCode ?? null,
                            lastSourceErrorCode: priorState?.lastSourceErrorCode ?? null,
                            lastAccessCode     : priorState?.lastAccessCode ?? null,
                            lastErrorAt        : isoOrNull(priorState?.lastErrorAt),
                            recoveryState      : classifyRecovery(priorState, startedMs)
                        } : {})
                    });
                    return; // skip semaphore + work entirely
                }
            }

            if (revalidationRequired && !onlyRepoSlugs && !revalidationAdmissionLabels.has(repoLabel)) {
                counts.revalidationDeferredCount++;
                writeLog?.('INFO', `[TenantRepoSync] ${repoLabel} checkpoint replay deferred by the per-sweep admission cap.`);
                // Guarded like every sibling row. It was previously safe unguarded ONLY because
                // the checkpoint classifier returned `uninitialized` for an absent rev before it
                // could return `failed` — so `revalidationRequired` implied a non-null rev. That
                // invariant held because of the defect this change fixes; a never-succeeded repo
                // now reaches this deferral path and would throw on `.slice` of null.
                pushPriorRepoState(repo, priorState, 'revalidation-deferred', checkpointStatus);
                return;
            }

            const recoveryGrant = hasPendingEmbeddingRecoveryBypass(priorState)
                ? {episodeId: priorState.embeddingRecovery.episodeId, generationId: priorState.embeddingRecovery.generationId}
                : null;

            let slotAcquired     = false,
                accessConfirmed  = false,
                inFlightRecorded = false,
                workStarted      = false;
            try {
                await semaphore.acquire();
                slotAcquired = true;

                // Checked only AFTER admission to the semaphore queue. Every repo promise is created
                // up front, so checking before `acquire()` would let the whole tail observe `false`
                // before either active repo had a chance to publish the lease cause. The active repo
                // latches the cause before its `finally` releases this slot, making this boundary a
                // deterministic hand-off rather than a timing convention.
                if (leaseYielded) {
                    recordLeaseYieldDeferral({repo, repoLabel, priorState, checkpointStatus});
                    return
                }

                // The actual attempt begins when capacity is admitted, not when the repo joined
                // the FIFO. Otherwise a long legitimate wait is persisted as work time and can
                // make a just-completed repo immediately due again.
                startedMs = Date.now();

                // Work fence: do not START this repo's git phase without provable
                // lease ownership. A run that lost its lease (renewal failure or
                // reclamation) stops here instead of running git work concurrently
                // with its successor.
                await leaseGuard();

                // Write-ahead, after the lease fence and before the git phase. Placed here
                // rather than at the top of syncRepo so a repo that never entered protected
                // work — not due, revalidation-deferred, or lease-lost at the fence — records
                // no attempt, matching the lease-lost contract below that deliberately leaves
                // backoff state untouched for the successor to own.
                const inFlightPersisted = await mutateInFlight(attempts => {
                    attempts[repoLabel] = {
                        startedMs,
                        priorFailures       : priorState?.consecutiveFailures ?? 0,
                        priorSourceErrorCode: priorState?.lastSourceErrorCode ?? null,
                        priorAccessCode     : priorState?.lastAccessCode ?? null,
                        recoveryEpisodeId   : recoveryGrant?.episodeId ?? null,
                        recoveryGenerationId: recoveryGrant?.generationId ?? null,
                        runId
                    };
                });

                // A recovery grant is exactly-once only if its attempt has a durable write-ahead
                // witness. Ordinary attempts retain the sidecar's historical best-effort contract;
                // a recovery attempt without a receipt is deferred before provider work and leaves
                // the generation unconsumed for the next sweep.
                if (recoveryGrant && !inFlightPersisted) {
                    delete inFlightAttempts[repoLabel];
                    counts.notDueCount++;
                    writeLog?.('WARN', `[TenantRepoSync] ${repoLabel} recovery retry deferred because its write-ahead receipt could not be committed.`);
                    pushPriorRepoState(repo, priorState, 'recovery-receipt-deferred', checkpointStatus, {
                        recoveryState: 'recovery-observed/retry-pending'
                    });
                    return;
                }

                // Ordinary attempts keep the historical best-effort sidecar contract: even when
                // the first write misses, `finally` must remove this process-local entry so a later
                // concurrent repo mutation cannot publish it after the work has already returned.
                inFlightRecorded = recoveryGrant ? inFlightPersisted : true;

                if (recoveryGrant) {
                    priorState.embeddingRecovery = {...priorState.embeddingRecovery, bypassConsumedAt: startedMs};
                }

                workStarted = true;
                writeLog?.('INFO', `[TenantRepoSync] Refreshing ${repoLabel}${recoveryGrant ? ' (embedding recovery generation)' : ''}.`);

                const mirrorTarget = {
                    tenantId     : repo.tenantId,
                    repoSlug     : repo.repoSlug,
                    mirrorRoot   : repo.mirrorRoot,
                    credentialRef: repo.credentialRef
                };
                await gitMirror.cloneIfMissing({...mirrorTarget, cloneUrl: repo.cloneUrl});
                await gitMirror.fetch(mirrorTarget);
                accessConfirmed = true;
                this.recordTenantRepoAccessOutcome({repo, ready: true, globalCadenceMs});

                // The clone and fetch above are not the last authenticated operations of this
                // sweep. On a blobless mirror the envelope acquires blobs in bulk and then reads
                // per file, and both hops authenticate via `mirrorTarget.credentialRef`.
                const envelope = await envelopeBuilder({
                    ...mirrorTarget,
                    lastIngestedRev   : fullReplay || revalidationRequired ? null : (priorState?.lastIngestedRev || null),
                    newHead           : currentRef,
                    rootKind          : repo.rootKind || 'external-source',
                    parserId          : repo.parserId,
                    parserVersion     : repo.parserVersion,
                    extractionProfile : repo.extractionProfile,
                    extractionIdentity: repo.extractionIdentity,
                    ...await resolveTenantExecutionContext(repo),
                    gitMirror
                });

                // A refused bulk prefetch does not fail the run: its blobs were read one round trip
                // each, which is the difference between seconds and hours on a cold mirror. Logged
                // here, ahead of the ingest, so a run that fails later still says it. The reason is
                // a bounded code or `unclassified`, never the adapter's message.
                const unavailablePrefetches = envelope?.unavailablePrefetches ?? [];

                if (unavailablePrefetches.length > 0) {
                    const reasons = [...new Set(unavailablePrefetches.map(({reason}) =>
                        BOUNDED_KB_ERROR_CODE_PATTERN.test(reason) ? reason : 'unclassified'))].sort();

                    writeLog?.('WARN', `[TenantRepoSync] ${repoLabel} blob prefetch unavailable: ` +
                        `prefetches=${unavailablePrefetches.length} ` +
                        `requested=${unavailablePrefetches.reduce((sum, {requested}) => sum + requested, 0)} ` +
                        `reasons=${reasons.join(',')}`)
                }

                if (repo.extractionIdentity && envelope?.extractionIdentity !== repo.extractionIdentity) {
                    failSync(KB_TENANT_REPO_SYNC_MATERIALIZATION_UNPROVEN, 'Tenant-repo envelope extraction identity does not match the projected profile.', 'extraction-identity');
                }

                if (typeof envelope?.headRevision !== 'string' || !envelope.headRevision.trim()) {
                    throw new Error('Tenant-repo ingestion envelope did not prove a head revision.');
                }

                // Work fence: the KB write is the second substrate mutation this
                // lane protects (the manifest commit being the first).
                await leaseGuard();

                // An incremental summary can retain a prior stamp, never establish a new one.
                const {tenantConfigVersion} = repo;
                if (tenantConfigVersion && tenantConfigVersion !== priorState?.tenantConfigVersion && (!envelope.manifestSnapshot || !envelope.extractionIdentity)) {
                    failSync(KB_TENANT_REPO_SYNC_MATERIALIZATION_UNPROVEN, 'Tenant config renewal requires a full extraction snapshot.', 'config-renewal');
                }

                const materializationAttempt = envelope.manifestSnapshot == null
                    ? null
                    : {
                        attemptId            : randomBytes(16).toString('hex'),
                        ingestContractVersion: TENANT_REPO_INGEST_CONTRACT_VERSION,
                        ...(tenantConfigVersion ? {tenantConfigVersion} : {})
                    };
                const
                    envelopeDigest   = materializationAttempt ? createTenantRepoMaterializationDigest(envelope) : null,
                    existingManifest = materializationAttempt ? await readTenantManifest(repo) : null,
                    // A content-bearing full replay must reach VectorService so its explicit replay
                    // control can clear and re-offer same-generation poison. An authoritative empty
                    // manifest has no embedding work to suppress, so its uncommitted receipt remains
                    // the exactly-once recovery proof for a post-ingest checkpoint-write failure.
                    mustReplayEmbeddingCorpus = fullReplay && !declaresEmptyManifest(envelope.manifestSnapshot),
                    retryReceipt = !mustReplayEmbeddingCorpus
                        && isMatchingMaterializationReceipt(existingManifest?.materializationReceipt, envelopeDigest, tenantConfigVersion)
                        && existingManifest.materializationReceipt.attemptId !== priorState?.lastCommittedMaterializationAttemptId
                        ? existingManifest.materializationReceipt : null,
                    // Two bounds, neither subsuming the other. The SLICE budget is per-repo and counts from
                    // its first vote: the envelope is built once and shared by the whole sweep, so a budget
                    // shared that way would be spent by the first admitted repo and every later one born
                    // already expired — a fairness fix that starves the tail it serves. The LEASE bound is
                    // the outer one, measured from the acquisition that dispatched the sweep, and it is
                    // fairness between TASKS rather than between repos: honouring every per-repo budget still
                    // occupies the exclusive heavy slot for roughly N × sliceBudgetMs, which is how waiters
                    // starve while every bound the holder can see reads satisfied.
                    //
                    // Resolved to a CAUSE rather than a boolean because the two exits differ. The
                    // resolver's boolean projection still drives the vector loop, while the retained
                    // cause below decides whether this sweep rotates one repo or settles its active
                    // cohort. With a null outer voter, the projection remains exactly the slice
                    // predicate's answer and callers holding no outer lease stay unchanged.
                    yieldCause = createYieldCauseResolver([
                        leaseYieldVoter,
                        {cause: YIELD_CAUSE_SLICE, vote: createSliceBudgetPredicate({sliceBudgetMs})}
                    ]);

                // Preserve the strongest cause seen anywhere below this boundary. A downstream
                // provider may consult the voter several times, and a later slice reading must not
                // overwrite an earlier lease reading — the outer bound has precedence by contract.
                let   observedYieldCause = null;
                const resolveYieldCause  = () => {
                    const cause = yieldCause();

                    if (cause === YIELD_CAUSE_LEASE) {
                        observedYieldCause = cause;
                        sweepYieldCause    = cause;
                        // Publish at the exact observation, not after this repo's ingestion call
                        // returns. An active sibling can finish and release its semaphore slot while
                        // this repo is still unwinding; the queued tail must see the latch before that
                        // hand-off or one repo slips past an already-observed outer bound.
                        leaseYielded = true;
                    } else if (cause !== null && observedYieldCause === null) {
                        observedYieldCause = cause;
                        sweepYieldCause  ??= cause;
                    }

                    return cause
                };

                const rawSummary = retryReceipt
                    ? {
                        ingested              : 0,
                        deleted               : 0,
                        errors                : [],
                        materializationReceipt: retryReceipt
                    }
                    : await ingestSourceFilesForTenantSync({
                        ...envelope,
                        ...(materializationAttempt ? {materializationAttempt} : {}),
                        viaMcp: false // operator-bulk path
                    }, {
                        ...providerCircuitControls,
                        shouldYield: () => resolveYieldCause() !== null
                    });

                // A one-batch or receipt-only repo may never ask the vector loop for another batch.
                // Re-consult at the repo boundary so an expired OUTER lease still ends this sweep.
                // The call also gives a lease vote that crossed while the provider drained precedence
                // over an earlier slice vote.
                resolveYieldCause();

                if (rawSummary?.yielded === true && observedYieldCause === null) {
                    // Fail this repo loudly while preserving per-repo isolation. The safe ambiguity
                    // policy is to keep sweeping and refuse the OUTER exit; treating an unattributed
                    // yield as `lease` would stand the holder down on a cause no acquisition supplied.
                    failSync(
                        KB_TENANT_REPO_SYNC_SYNC_FAILED,
                        `Tenant-repo-sync received an unattributed yield from ${repoLabel}; continuing the sweep without returning an outer lease-yield outcome.`,
                        'yield-cause',
                        {repoLabel}
                    );
                }

                // Emitted before BOTH guards on this path, which is what makes it useful:
                // `classifyIngestionOutcome` throws on a rejected error-bearing summary, and
                // `assertFullMaterializationEffect` throws on a zero-effect one. Between them they
                // cover the two live failure modes on this lane, and neither used to log anything
                // between "Refreshing" and the error.
                //
                // Placed one statement higher than first written, on review: below the summary
                // assertion, `errors=` could only ever be 0 (that guard throws when it is not, and
                // the retry-receipt branch hardcodes an empty array), so the field had a single
                // possible value AND the error-bearing failure mode — the one the other configured
                // repo actually hits — still produced total silence.
                //
                // Counts only. Paths, file names, and repo content stay out — the same
                // credential-boundary reasoning that keeps ingestion error messages unprojected.
                // `repoLabel` is `tenantId/repoSlug`: operator-configured identifiers, not content.
                const summaryCounts = includeDeleted =>
                    `ingested=${rawSummary?.ingested ?? 0}${includeDeleted ? ` deleted=${rawSummary?.deleted ?? 0}` : ''} embeddings=${rawSummary?.embeddingsGenerated ?? 0}`;

                writeLog?.('INFO', `[TenantRepoSync] ${repoLabel} materialized: ` +
                    `envelopeFiles=${envelope?.files?.length ?? 0} envelopeDeleted=${envelope?.deleted?.length ?? 0} ` +
                    `${summaryCounts(true)} errors=${rawSummary?.errors?.length ?? 0}`);

                // An unclassified failure's code-authored trace, once per attempt and before both
                // outcome guards, so a deferred attempt and a failed one name where they failed.
                const embedTraces = new Set((Array.isArray(rawSummary?.errors) ? rawSummary.errors : [])
                    .filter(item => item?.code === KB_VECTOR_EMBED_UNCLASSIFIED)
                    .map(item => formatEmbedFailureTrace(item.trace))
                    .filter(Boolean));

                if (embedTraces.size > 0) {
                    writeLog?.('WARN', `[TenantRepoSync] ${repoLabel} unclassified embed failure: ${[...embedTraces].join('; ')}`);
                }

                const ingestOutcome = classifyIngestionOutcome(rawSummary);

                if (ingestOutcome.outcome === 'deferred') {
                    // Incomplete, not failed. The checkpoint stays where it is so nothing is
                    // claimed as ingested that is not, `consecutiveFailures` is neither reset nor
                    // incremented — the run neither succeeded nor failed — and `lastRunAttemptAt`
                    // advances so the next due-check measures from this attempt rather than
                    // re-firing immediately against a provider that is already struggling.
                    //
                    // Leaving the streak untouched is the load-bearing half. Incrementing would
                    // climb toward the cap for a condition that is not the repo's fault; resetting
                    // would erase a real failure history that a genuinely broken repo earned.
                    //
                    // **The retained cause is what makes the deferral recoverable, and it is the
                    // whole reason this branch does not invent its own cadence bypass.** A repo
                    // carrying a retained embedding cause is what arms the dependency-recovery
                    // canary; a healthy observation there commits one scoped generation, and only
                    // that generation bypasses cadence. Without persisting the cause, a first-time
                    // deferral leaves a clean prior state, nothing arms, and the repo waits out
                    // whatever cadence its existing streak already dictates — which for a repo at a
                    // capped streak is the cap. Deferral has to hand the recovery lane a reason.
                    //
                    // Bounded `KB_*` codes only, never messages or details: identical credential
                    // boundary to the failure path, which is why these are safe to persist at all.
                    // Fences of BOTH families are already excluded — `deferredCodes` carries live
                    // rows only, filtered where the row identity still exists. It cannot be done
                    // here: a content poison carries the ordinary embed code it failed with, so a
                    // fenced `KB_VECTOR_EMBED_TIMEOUT` and a live one are the same string by the
                    // time this sees them. Letting a fence through would arm the embedding-recovery
                    // canary — a health probe whose success cannot re-offer the chunk, since only a
                    // generation change can. A deferred outcome always carries at least one live
                    // code (fence-only runs classify as complete above).
                    const liveDeferredCodes = ingestOutcome.deferredCodes;
                    const deferredCauseCode = liveDeferredCodes.find(isEmbeddingRecoverySourceCode) ?? liveDeferredCodes[0] ?? priorState?.lastSourceErrorCode ?? null;

                    // The deferred branch is the one an operator stares at on a starved provider, and
                    // until now it published a held checkpoint with no sense of scale: `count: 0` for
                    // hours reads identically whether 40k chunks are outstanding or none are. The
                    // observation is derived from this run's own totals and carries the prior movement
                    // stamp forward, so a backlog that is shrinking is distinguishable from one that is
                    // stuck at the same depth sweep after sweep.
                    const deferredOutstanding = observeOutstanding(rawSummary);

                    // A deferred run may have died BEFORE the fence rows are reported (a live
                    // timeout throws out of `embed()` and the poison census never reaches the
                    // summary), so an absent census here is "not observed this run", never "no
                    // fences". Carrying the prior census forward keeps AC-3 visibility through the
                    // deferral; the next completed or fence-bearing run replaces it authoritatively.
                    const deferredCensuses = buildFenceCensuses(rawSummary, priorState);

                    persistedRevisions[repoLabel] = buildRetainedCheckpointState(priorState, startedMs, {
                        lastSourceErrorCode: deferredCauseCode,
                        lastErrorAt        : startedMs,
                        corpusOutstanding  : deferredOutstanding,
                        // A deferral retains a cause; the clean-partial resume marker does not survive it.
                        ...deferredCensuses,
                        // Recovery eligibility, on the SAME episode a failure would advance. A
                        // consumed generation folds into `lastConsumedGenerationId/At` and spends the
                        // episode's bypass, so a still-starved provider cannot buy one retry per sweep
                        // by deferring.
                        embeddingRecovery: isEmbeddingRecoverySourceCode(deferredCauseCode)
                            ? buildEmbeddingRecoveryEpisode({priorRecovery: priorState?.embeddingRecovery || null, causeCode: deferredCauseCode, failedAt: startedMs})
                            : (priorState?.embeddingRecovery || null)
                    });

                    // Counts and bounded codes only — same credential boundary as the failure path.
                    writeLog?.('WARN', `[TenantRepoSync] ${repoLabel} deferred: embedding incomplete, checkpoint held at ${shortRev(priorState?.lastIngestedRev, 'none')} ` +
                        `codes=${ingestOutcome.deferredCodes.join(',')} ${summaryCounts()} (streak held at ${priorState?.consecutiveFailures ?? 0})`);

                    pushAttemptRepoState(repo, 'deferred', checkpointStatus, priorState?.lastIngestedRev ?? null, {
                        lastSourceErrorCode: deferredCauseCode,
                        // Same recovery projection the failure path publishes. A deferred repo is
                        // recovery-eligible, so omitting this would make the one state that is
                        // actively waiting on the canary the only state whose canary/backoff/
                        // retry-pending classification is invisible to every snapshot consumer.
                        recoveryState    : classifyRecovery(persistedRevisions[repoLabel], startedMs),
                        corpusOutstanding: deferredOutstanding,
                        ...deferredCensuses
                    });

                    recordRepoOutcome('deferred', {codes: ingestOutcome.deferredCodes});

                    counts.deferredCount++;

                    return
                }

                if (ingestOutcome.outcome === 'partial-progress') {
                    // The slice ran out of budget on a healthy run. Same STATE as a deferral —
                    // checkpoint holds, streak untouched, attempt stamp advances — arrived at for
                    // the opposite reason, and the differences are what make it not a deferral:
                    //
                    // - No `lastSourceErrorCode` and no recovery episode. Nothing failed, so there
                    //   is no cause to retain and nothing for the dependency-recovery canary to
                    //   observe. Writing one would arm a recovery lane against a repo that is
                    //   simply mid-corpus.
                    // - It returns BEFORE `assertFullMaterializationEffect`. That guard mints or
                    //   reuses a full-materialization receipt on positive effect, and a receipt is
                    //   a claim that the corpus is whole. Minting one here is the shortcut that
                    //   lets the NEXT sweep's `retryReceipt` branch skip ingestion entirely and
                    //   settle a checkpoint over a remainder that never landed — the failure this
                    //   outcome exists to prevent, and the one AC-6's negative arm pins.
                    //
                    // The streak is CLEARED, for the same reason `complete` clears it: this branch is
                    // reachable only on a clean summary. An error-bearing summary throws before the
                    // `yielded` check, so `partial-progress` is by construction a run in which nothing
                    // failed. The streak exists to back off from FAILURES, and a clean slice is
                    // positive evidence there is no longer a fault to back off from. The only thing
                    // separating this outcome from `complete` is that the corpus is not exhausted,
                    // which is not a fault signal.
                    //
                    // Holding it instead — the prior behaviour — was not neutral, because a repo whose
                    // corpus exceeds one slice budget never REACHES `complete`, and `complete` is the
                    // only outcome that cleared the streak. Such a repo could therefore never decay a
                    // streak it accrued while a real fault was live, no matter how well it ran.
                    // Observed on a live plane: `errors=0` printed beside `streak held at 42`.
                    //
                    // Decaying by one instead of clearing does not fix it, and the cap is why.
                    // `effectiveCadence` is `min(2^streak x (base + jitter), cap)` with the shipped
                    // leaves `backoffCapMs` 2 h, `intervals.tenantRepoSyncMs` 30 min and
                    // `jitterRatio` 0.20 (`ai/configBase.mjs:2168`, `:1621`, `:2169`) — so the curve
                    // is capped from streak 2 onward and every streak above it is indistinguishable.
                    // Walking 42 down to 1 is 41 clean sweeps spaced at the 2 h cap: ~82 h, about
                    // 3.4 days. At the 309 seen on the live plane it is ~25.7 days. A decrement the
                    // cap absorbs is a fixed budget standing in for a condition, which is the shape
                    // this ticket exists to remove.
                    //
                    // Do NOT read the `backoffX` in the sync log as a delay: it is the raw multiplier,
                    // printed before the cap is applied two lines later in `isRepoDue`. Both
                    // @neo-opus-vega and I quoted `4.4e12` as though it were an interval; it never was.
                    //
                    // A repo alternating clean and failing slices is still protected: the failure path
                    // increments on the very next bad slice, and it alone retains `lastSourceErrorCode`
                    // and arms the recovery canary. What stops happening is a repo being throttled for
                    // delivering.
                    //
                    // An armed embedding-recovery episode needs no carve-out here.
                    // `classifyEmbeddingRecoveryState` inspects `embeddingRecovery` BEFORE the failure
                    // count — its own comment names that ordering as load-bearing — and all three
                    // returns inside `if (recovery)` are reached without consulting `failures`, pacing
                    // off `probeSnapshot.nextAttemptAt` instead. `...priorState` carries the episode
                    // through untouched.
                    //
                    // Scoped deliberately to the ARMED arm, because the streak is not unread by that
                    // function: the fall-through past `if (recovery)` is `failures <= 0 ? null :
                    // 'ordinary-repo-backoff'`. So for a repo with NO episode this clear flips the
                    // published `recoveryState` to `null`, and the `repoStates.push` below reads the
                    // freshly-written state, so the flip reaches the operator row. Benign and correct —
                    // `null` is the documented return, the repo genuinely is no longer in ordinary
                    // backoff, and no consumer reads `null` as unknown — but it is a real effect, and
                    // an earlier revision of this comment claimed the streak was never read at all.
                    // Narrowed after @neo-opus-vega grepped the function rather than accepting it.
                    const partialOutstanding = observeOutstanding(rawSummary);

                    persistedRevisions[repoLabel] = buildRetainedCheckpointState(priorState, startedMs, {
                        consecutiveFailures: 0,
                        corpusOutstanding  : partialOutstanding,
                        // The resume marker `isRepoDue` reads as `partial-resume`: a clean slice that
                        // ran out of budget is due at the next sweep, not after the global cadence.
                        // Measured before it existed: a 47k-chunk first ingest landed one
                        // embedding batch per 30-minute cadence, every cycle re-materializing the
                        // whole envelope first. Fairness toward the heavy-maintenance waiters is not
                        // this cadence's job — the lease gate yields to a starving waiter on the
                        // ledger's clock — so re-admitting here costs them nothing they had. Every
                        // other outcome writes the marker back to null.
                        partialProgressAt  : startedMs
                    });

                    // Report the streak TRANSITION rather than a single number. `streak held at 42`
                    // beside `errors=0` was true and unreadable: it named the state without naming
                    // what the state was doing, so a reader could not tell a repo recovering from one
                    // stuck at the cap. `42 -> 0` says which of the two this is in one glance.
                    const priorStreak = priorState?.consecutiveFailures ?? 0;

                    writeLog?.('INFO', `[TenantRepoSync] ${repoLabel} partial-progress: slice budget reached, checkpoint held at ${shortRev(priorState?.lastIngestedRev, 'none')} ` +
                        `${summaryCounts()} (clean slice: streak ${priorStreak} -> 0${priorStreak > 0 ? ', backoff cleared' : ''}; repo due next sweep)`);

                    // The operator-facing point of this row: a plane owner must be able to see
                    // every repo advancing rather than infer it from a total. Without the
                    // outstanding stamp, a rotating repo is indistinguishable from a stuck one.
                    pushAttemptRepoState(repo, 'partial-progress', checkpointStatus, priorState?.lastIngestedRev ?? null, {
                        corpusOutstanding: partialOutstanding
                    });

                    recordRepoOutcome('partial-progress');

                    counts.partialProgressCount++;

                    return
                }

                const ingestResult = ingestOutcome.summary;

                const completedOutstanding = observeOutstanding(ingestResult);

                // The completed path carries the censuses too — this is the surface's load-bearing
                // half: a fence-only run COMPLETES (checkpoint advances, rotation proceeds), so the
                // held-checkpoint signal is gone by design and the censuses are the only thing standing
                // between the operator and "N documents silently missing". Both families are written
                // in this one checkpoint object, so completion cannot land while the signal it replaces
                // the held checkpoint with is lost.
                const completedCensuses = buildFenceCensuses(ingestResult);

                const materializationReceipt      = assertFullMaterializationEffect(envelope, ingestResult, priorState, materializationAttempt, envelopeDigest);
                let   committedExtractionIdentity = priorState?.extractionIdentity || null;

                if (envelope.manifestSnapshot && envelope.extractionIdentity) {
                    const committedManifest = await readTenantManifest(repo);

                    if (!isMatchingExtractionSnapshot(committedManifest?.extractionSnapshot, envelope, materializationReceipt)) {
                        failSync(KB_TENANT_REPO_SYNC_MATERIALIZATION_UNPROVEN, 'Tenant-repo extraction snapshot does not match the completed materialization proof.', 'extraction-snapshot');
                    }

                    committedExtractionIdentity = envelope.extractionIdentity;
                } else if (envelope.extractionIdentity) {
                    // Incremental envelopes are admitted only when the prior identity already
                    // matched the current one. Carry the builder-proved value through explicitly.
                    committedExtractionIdentity = envelope.extractionIdentity;
                }

                // Persist full per-repo state on success. Reset consecutiveFailures
                // to 0 (backoff is the multiplier-component of effectiveCadence; reset on
                // successful sync). lastRunAttemptAt advances to
                // startedMs so subsequent due-checks measure from the actual attempt.
                persistedRevisions[repoLabel] = buildCheckpointState(priorState, startedMs, {
                    ...(envelope.headRevision ? {lastIngestedRev: envelope.headRevision} : {}),
                    ingestContractVersion             : TENANT_REPO_INGEST_CONTRACT_VERSION,
                    lastAttemptedIngestContractVersion: TENANT_REPO_INGEST_CONTRACT_VERSION,
                    ...(materializationReceipt?.attemptId ? {lastCommittedMaterializationAttemptId: materializationReceipt.attemptId} : {}),
                    extractionIdentity                : committedExtractionIdentity,
                    ...(tenantConfigVersion ? {tenantConfigVersion} : {}),
                    // The corpus is whole, so the clean-partial resume marker is spent.
                    partialProgressAt                 : null,
                    // Cleared explicitly, not merely omitted. The retained cause is now durable, so a
                    // repo that heals would otherwise keep publishing the reason it used to fail —
                    // a stale cause beside a zero failure count is worse than none, because it reads
                    // as a live fault. Written as nulls so the shape stays uniform across both paths.
                    lastErrorCode      : null,
                    lastSourceErrorCode: null,
                    lastAccessCode     : null,
                    lastErrorAt        : null,
                    // Written on the success path too, and this is the negative control rather than
                    // bookkeeping: a completed run must report zero outstanding, so a genuinely finished
                    // corpus is distinguishable from one whose delta was never computed. Omitting it here
                    // would leave `corpusOutstanding` absent on exactly the state that proves the
                    // observable can reach zero, and an absent field reads as unknown.
                    corpusOutstanding                 : completedOutstanding,
                    ...completedCensuses
                });

                const durationMs = Date.now() - startedMs;
                const shortHead  = shortRev(envelope.headRevision);
                const ingested   = ingestResult.ingested ?? 0;
                const deleted    = ingestResult.deleted  ?? 0;

                writeLog?.('INFO', `[TenantRepoSync] ${repoLabel} completed: head=${shortHead ?? 'unknown'} ingested=${ingested} deleted=${deleted} (${durationMs}ms)`);

                pushAttemptRepoState(repo, 'active', TenantRepoCheckpointStatus.COMPLETE, shortHead, {
                    lastSyncDeletedCount: deleted,
                    corpusOutstanding   : completedOutstanding,
                    ...completedCensuses
                });
                counts.completedCount++;
                recordRepoOutcome('completed', {
                    repoSlug        : repo.repoSlug,
                    ingested,
                    deleted,
                    headRevision    : shortHead,
                    durationMs,
                    checkpointStatus: TenantRepoCheckpointStatus.COMPLETE
                });
            } catch (e) {
                // An opt-in queue timeout is ordinarily a repo failure. Once the active cohort has
                // already observed the OUTER lease cause, however, this repo is exactly the tail the
                // sweep must leave untouched. It timed out before slot hand-off rather than reading
                // the latch after hand-off; both paths have the same lease-yield-deferred outcome.
                if (!slotAcquired && leaseYielded && e.code === KB_TENANT_REPO_SYNC_CONCURRENCY_GATE_TIMEOUT) {
                    recordLeaseYieldDeferral({repo, repoLabel, priorState, checkpointStatus});
                    return
                }

                // Lease loss is a RUN-level abort, not a repo failure: leave the
                // repo's checkpoint, attempt timestamp, and backoff state untouched
                // (the successor owns forward progress now), record an 'aborted'
                // repo state, and let the post-sweep check raise the structural
                // LEASE_LOST for the whole run.
                if (e.code === KB_TENANT_REPO_SYNC_LEASE_LOST) {
                    abortedCount++;
                    writeLog?.('WARN', `[TenantRepoSync] ${repoLabel} aborted: lease ownership lost before protected work.`);
                    pushPriorRepoState(repo, priorState, 'aborted-lease-lost', checkpointStatus);
                    return;
                }

                const code            = isTenantRepoSyncErrorCode(e.code) ? e.code : KB_TENANT_REPO_SYNC_SYNC_FAILED;
                const sourceErrorCode = getSourceErrorCode(e, code);
                const sourceSuffix    = sourceErrorCode ? ` source=${sourceErrorCode}` : '';
                // Additional bounded codes and the total error count, so a multi-cause failure does
                // not read as single-cause. Both are omitted when they would add nothing (one code,
                // or a count that is not a useful number), keeping the single-cause line unchanged.
                const otherCodes  = Array.isArray(e?.sourceErrorCodes) ? e.sourceErrorCodes.filter(candidate => candidate !== sourceErrorCode) : [];
                const alsoSuffix  = otherCodes.length > 0 ? ` also=${otherCodes.join(',')}` : '';
                const countSuffix = Number.isInteger(e?.sourceErrorCount) && e.sourceErrorCount > 1 ? ` errors=${e.sourceErrorCount}` : '';
                writeLog?.('ERROR', `[TenantRepoSync] ${repoLabel} failed: ${code}${sourceSuffix}${alsoSuffix}${countSuffix} (${e.message})`);

                if (slotAcquired && !accessConfirmed) {
                    this.recordTenantRepoAccessOutcome({repo, ready: false, error: e, globalCadenceMs});
                }

                // A cause a later identical attempt cannot change. The streak is HELD rather than
                // advanced, mirroring the `aborted-lease-lost` arm above: a counter that keeps
                // climbing against an unrepeatable cause is what produced this specimen's 2^36
                // backoff multiplier, and the multiplier is the only visible symptom of the
                // misclassification. `stopped-*` is a distinct status precisely so an operator
                // reading the snapshot can tell a lane that is WAITING from one that has GIVEN UP —
                // `backoff-suppressed` cannot express the difference, and reported both.
                //
                // Deliberately NOT a new persisted flag: the stop is re-derived from the same two
                // inputs on every sweep, so an operator who fixes `branchRef` (or a fetch that
                // finally produces the ref) clears it with no reset command and no state to migrate.
                // A persisted `stopped: true` would need its own clearing path, which is the shape
                // that strands lanes.
                if (isTerminalSyncFailure({sourceErrorCode, accessConfirmed})) {
                    persistedRevisions[repoLabel] = buildRetainedCheckpointState(priorState, startedMs, {
                        lastErrorCode: code, lastSourceErrorCode: sourceErrorCode, lastErrorAt: startedMs,
                        terminalStop : buildTerminalStop({ref: currentRef, sourceErrorCode, at: startedMs})
                    });
                    recordStoppedUnresolvableRef(repo, priorState, checkpointStatus, {
                        unresolvedRef: currentRef, lastErrorCode: code, lastSourceErrorCode: sourceErrorCode, attempted: true,
                        logLevel     : 'ERROR',
                        logMessage   : `[TenantRepoSync] ${repoLabel} STOPPED: ${sourceErrorCode} with the mirror reachable — the configured ref does not resolve, so retrying cannot change the outcome. Streak held at ${priorState?.consecutiveFailures ?? 0}. Fix the repo's branchRef, or push the ref.`
                    });
                    return;
                }

                // Increment consecutiveFailures on failure; preserve last good
                // ingested revision so the next successful run starts from the correct base.
                // lastRunAttemptAt advances even on failure (backoff measures from attempt
                // start, not last-success).
                const
                    nextFailureCount       = (priorState?.consecutiveFailures ?? 0) + 1,
                    embeddingRecoveryCause = getEmbeddingRecoveryCauseCode(e, sourceErrorCode),
                    embeddingRecovery      = embeddingRecoveryCause
                        ? buildEmbeddingRecoveryEpisode({priorRecovery: priorState?.embeddingRecovery || null, causeCode: embeddingRecoveryCause, failedAt: startedMs})
                        : (!workStarted ? (priorState?.embeddingRecovery || null) : null);

                persistedRevisions[repoLabel] = buildCheckpointState(priorState, startedMs, {
                    consecutiveFailures               : nextFailureCount,
                    lastAttemptedIngestContractVersion: TENANT_REPO_INGEST_CONTRACT_VERSION,
                    ...(priorState?.tenantConfigVersion ? {tenantConfigVersion: priorState.tenantConfigVersion} : {}),
                    // A failed slice ends the clean-partial resume; the backoff below paces the retry.
                    partialProgressAt                 : null,
                    // PERSIST the cause, not just the count. Before this, `lastErrorCode` existed only
                    // on the in-memory record for the sweep that failed: it was published for one
                    // cadence and then overwritten by the next sweep, which — once backoff parked the
                    // repo — reported it as merely not-due with no reason at all. So a lane could fail
                    // four times and present as `consecutiveFailures: 4, lastErrorCode: null`, which is
                    // what made a wedged deployment undiagnosable from a remote client. Counters
                    // survived because they were persisted; the reason did not because it was not.
                    //
                    // Codes only. `getSourceErrorCode` admits nothing outside `^KB_[A-Z0-9_]+$`, so no
                    // stderr, URL, credential or free-text message can reach durable state through here.
                    //
                    // Three fields because they answer three different questions, and collapsing them
                    // loses the one an operator acts on: `lastErrorCode` is the stable OUTER code a
                    // caller branches on, `lastSourceErrorCode` names the OPERATION that failed
                    // (`KB_GITMIRROR_FETCH_FAILED`), and `lastAccessCode` is the CAUSE — under-scoped
                    // credential vs rejected credential vs absent-or-denied repository vs unreachable
                    // host. Operation plus counter told an operator that acquisition failed; only the
                    // cause tells them which fix to apply, and without host access it is the only thing
                    // that can.
                    lastErrorCode      : code ?? null,
                    lastSourceErrorCode: sourceErrorCode ?? null,
                    lastAccessCode     : classifySyncFailure(e),
                    lastErrorAt        : Date.now(),
                    embeddingRecovery
                });

                const failedRepoState = pushAttemptRepoState(
                    repo, 'degraded', classifyTenantRepoCheckpoint(persistedRevisions[repoLabel]), shortRev(priorState?.lastIngestedRev),
                    {
                        lastErrorCode      : code,
                        consecutiveFailures: nextFailureCount,
                        recoveryState      : classifyRecovery(persistedRevisions[repoLabel], startedMs),
                        ...(sourceErrorCode ? {lastSourceErrorCode: sourceErrorCode} : {})
                    }
                );
                counts.failedCount++;
                recordRepoOutcome('failed', {
                    repoSlug: repo.repoSlug,
                    error   : e.message,
                    code,
                    ...(sourceErrorCode ? {sourceErrorCode} : {}),
                    consecutiveFailures: nextFailureCount,
                    checkpointStatus   : failedRepoState.checkpointStatus
                });
                // Continue with remaining repos — per-repo failure isolation is the
                // tenant deployment contract.
            } finally {
                if (slotAcquired) semaphore.release();

                // Every path that RETURNS clears its own entry — success, caught failure, and
                // lease-lost abort all pass through here, so this is the single clearing point
                // for all three. Per-repo rather than one sweep-terminal truncate: with
                // `concurrencyLimit >= 2`, a crash while repo B is in flight would otherwise
                // fold repo A's completed attempt into a spurious failure.
                if (inFlightRecorded) await mutateInFlight(attempts => { delete attempts[repoLabel]; });
            }
        };

        // Reserved migration work runs as a bounded first cohort. Normal repos
        // are not enqueued until those admitted replays settle, so their
        // concurrency-gate timeout clocks cannot expire behind intentionally
        // prioritized migration work.
        const
            admittedRevalidationRepos = repos.filter(repo => revalidationAdmissionLabels.has(tenantRepoKey(repo))),
            remainingRepos            = repos.filter(repo => !revalidationAdmissionLabels.has(tenantRepoKey(repo)));

        await Promise.all(admittedRevalidationRepos.map(syncRepo));
        await Promise.all(remainingRepos.map(syncRepo));

        // Any lease-lost abort makes the whole run structurally failed: partial
        // per-repo results must not be committed (the successor's run is the
        // authoritative one), and per-repo backoff state was deliberately left
        // untouched above.
        if (abortedCount > 0) {
            failSync(
                KB_TENANT_REPO_SYNC_LEASE_LOST,
                `Tenant-repo-sync lease ownership was lost mid-sweep; ${abortedCount} repo(s) aborted before protected work and no manifest was committed.`,
                'lease-fence',
                {abortedCount}
            );
        }

        await leaseGuard();
        await commitRevisions();

        const {completedCount, deferredCount, failedCount, partialProgressCount, notDueCount, revalidationDeferredCount, leaseDeferredCount} = counts;
        const attemptedCount                                                                                                                 = completedCount + failedCount;
        const detection                                                                                                                      = detectStarvedTenantSync({
            repoStates,
            attemptedCount,
            now               : Date.now(),
            starvedAfterMs,
            previousCompletion: taskStateService?.getTaskState?.(taskName)?.lastCompletion
        });
        const status = resolveSweepOutcomeStatus({starved: detection.starved, counts, leaseYielded});

        // Record-with-diagnosis: exactly one durable heal-ledger record per starved
        // episode (the detector's marker flows through the lane's completion metadata), once
        // the oldest suppression is duration-proven. A record, never an action — the sweep
        // machinery is healthy; the lane it feeds is what starves.
        if (detection.emit && healEventLedgerDir) {
            await appendHealEvent({
                type      : 'tenant-repo-sync-starved',
                collection: taskName,
                status    : 'recorded',
                detail    : {
                    reasonCode: KB_TENANT_REPO_SYNC_STARVED,
                    ...detection.evidence
                }
            }, {
                dir: healEventLedgerDir,
                now: Date.now(),
                ...validateHealLedgerRetention(
                    AiConfig.data.orchestrator.recoveryActuator.healLedger.maxEvents,
                    AiConfig.data.orchestrator.recoveryActuator.healLedger.pruneTriggerBytes
                )
            });
        }

        writeLog?.('INFO', `[TenantRepoSync] Cycle summary: ${repos.length} repos, ${completedCount} completed, ${deferredCount} deferred, ${failedCount} failed, ${partialProgressCount} partial-progress, ${notDueCount} not-due, ${disabledCount} disabled, ${revalidationDeferredCount} revalidation-deferred, ${leaseDeferredCount} lease-yield-deferred${status === 'yielded' ? ' — OUTER LEASE YIELDED' : (leaseYielded ? ' — OUTER LEASE BOUND OBSERVED' : '')}${detection.starved ? ` — STARVED (oldest suppression ${detection.evidence.oldestSuppressedAt})` : ''}.`);

        return {
            status,
            details: {
                repoCount         : repos.length,
                disabledCount,
                // Reported alongside the others (`partialProgressCount` separate from `completedCount`
                // and `deferredCount` so a healthy rotating lane stays distinct from both).
                ...counts,
                leaseYielded,
                // The strongest cause observed anywhere in the sweep (`lease` outranks `slice`), so the
                // starvation receipt can say why this holder let the lease go — or that it never did.
                observedYieldCause: sweepYieldCause,
                ...(detection.starved ? {starved: true, starvedEvidence: detection.evidence} : {}),
                starvedEventAt: detection.starvedEventAt,
                repos         : repoStates
            }
        };
    }

    /**
     * @summary Resolves the effective `tenantRepos` across all tenants via the tiered resolver
     * `KnowledgeBaseIngestionService.listConfiguredTenantRepos` (graph node > `kb-config.yaml`
     * bootstrap > `aiConfig.tenantRepos[]` default, per-tenant single-winner, flattened). Replaces
     * the prior direct `aiConfig.tenantRepos` read so the documented bootstrap / graph tiers are
     * actually honored on the pull path.
     *
     * Then materializes an absent per-repo `mirrorRoot` from the resolved
     * `AiConfig.orchestrator.tenantRepoMirrorRoot` leaf. That leaf owns both the cloud default
     * and its env binding; this consumer must not re-resolve either one. `tier1MirrorRoot`
     * remains an explicit test seam and full short-circuit.
     *
     * @param {Object} [options]
     * @param {String} [options.tier1MirrorRoot] Pre-resolved Tier-1 mirrorRoot default (test seam).
     * @param {Object} [options.ingestionService] Stub KB ingestion service (test seam); defaults to the live singleton.
     * @returns {Promise<{tenantRepos: Array<Object>, configDiagnostics: Object}>} Effective repos with
     *     the Knowledge Base resolver's bounded config diagnostics preserved unchanged.
     * @throws {TypeError} When the resolved Tier-1 mirror root is not a non-empty string.
     */
    async resolveTenantReposConfig({tier1MirrorRoot, ingestionService} = {}) {
        const tier1Default = tier1MirrorRoot ?? AiConfig.orchestrator.tenantRepoMirrorRoot;

        if (typeof tier1Default !== 'string' || tier1Default.trim() === '') {
            throw new TypeError('AiConfig.orchestrator.tenantRepoMirrorRoot must resolve to a non-empty string.');
        }

        const kbService  = ingestionService || await this.resolveIngestionService();
        const normalized = await kbService.listConfiguredTenantRepos();

        normalized.tenantRepos = normalized.tenantRepos.map(entry =>
            entry.mirrorRoot ? entry : {...entry, mirrorRoot: tier1Default}
        );

        return normalized;
    }

    /**
     * Resolves the live `KnowledgeBaseIngestionService` singleton.
     *
     * @returns {Promise<Object>}
     */
    async resolveIngestionService() {
        const services = await import('../../../services.mjs');
        return services.KB_IngestionService;
    }

    /**
     * Default per-tenant-repo lastIngestedRev persistence file path. Lives next to
     * the orchestrator state file (`<orchestrator dataDir leaf>/orchestrator-state.json`)
     * so the two persistence surfaces share lifecycle (same data-dir = same recovery scope).
     * Separate file (not inlined into TaskStateService's state) prevents `markCompleted/markFailed`
     * task-lifecycle writes from racing with revision-map writes. The dataDir resolves from the
     * owning config leaf inline — a use-site read, never a module-load capture.
     *
     * @returns {String}
     */
    defaultRevisionsFilePath() {
        return path.join(AiConfig.orchestrator.dataDir, PERSISTED_REVISIONS_FILE_NAME);
    }

    /**
     * Reads the per-tenant-repo persisted state map. Missing file = empty map (bootstrap).
     *
     * Current per-repo persisted state shape:
     * ```
     * {
     *   lastIngestedRev                    : '<sha>',
     *   lastRunAttemptAt                   : <ms-epoch>,
     *   consecutiveFailures                : <int>,
     *   ingestContractVersion              : <int|null>,
     *   lastAttemptedIngestContractVersion : <int|null>,
     *   tenantConfigVersion                : <positive integer, graph tier only>,
     *   lastCommittedMaterializationAttemptId: <hex|null>
     * }
     * ```
     *
     * Backward-compatible read: legacy persistence stored bare SHA strings under
     * `revisions[label]`. On read, string-shaped entries are normalized to the full
     * state shape without manufacturing an ingestion-contract proof. The scheduler
     * therefore admits one bounded null-base replay before trusting that head.
     *
     * @param {Object} options
     * @param {String} options.filePath
     * @param {Boolean} [options.strict=false] Throw on corrupt/unreadable files instead of returning an empty map.
     * @returns {Promise<Object<String, Object>>}
     */
    async readPersistedRevisions({filePath, strict = false}) {
        if (!await fs.pathExists(filePath)) return {};
        try {
            const data = await fs.readJson(filePath);
            if (!isPlainObject(data) || !isPlainObject(data.revisions)) {
                if (strict) throw codedError(`Tenant-repo-sync revisions at ${filePath} have an invalid shape.`, 'KB_TENANT_REPO_SYNC_REVISIONS_INVALID');
                return {};
            }

            const normalized = {};
            for (const [label, value] of Object.entries(data.revisions)) {
                const checkpointState = normalizeTenantRepoCheckpointState(value);

                if (checkpointState) {
                    normalized[label] = checkpointState;
                } else if (strict) {
                    throw codedError('Tenant-repo-sync revision entry has an invalid shape.', 'KB_TENANT_REPO_SYNC_REVISIONS_INVALID');
                }
            }
            return normalized;
        } catch (e) {
            if (strict) throw codedError(`Failed to read tenant-repo-sync revisions at ${filePath}: ${e.message}`, e.code || 'KB_TENANT_REPO_SYNC_REVISIONS_READ_FAILED');
            return {};
        }
    }

    /**
     * Resolves the in-flight attempt sidecar path for a revisions manifest.
     * @param {String} revisionsFilePath
     * @returns {String}
     */
    inFlightAttemptsPath(revisionsFilePath) {
        return `${revisionsFilePath}${IN_FLIGHT_SUFFIX}`
    }

    /**
     * Reads the in-flight attempt sidecar.
     *
     * Fail-OPEN, unlike `readPersistedRevisions`, which fail-closes the lane on a bad manifest.
     * The asymmetry is deliberate: the manifest is authoritative state whose corruption must
     * stop the lane, while this file is a best-effort crash hint whose worst outcome is one
     * unrecorded attempt. Wedging a healthy lane because a crash left a torn hint would trade a
     * rare missed dampening for a guaranteed outage.
     *
     * @param {Object} options
     * @param {String} options.filePath
     * @param {Object} [options.fsModule=fs] File-system implementation seam (fault-injection test seam).
     * @returns {Promise<Object<String, {startedMs: Number, priorFailures: Number,
     *     priorSourceErrorCode: String|null, priorAccessCode: String|null,
     *     recoveryEpisodeId: String|null, recoveryGenerationId: String|null}>>}
     */
    async readInFlightAttempts({filePath, fsModule = fs}) {
        try {
            const parsed = await fsModule.readJson(filePath);

            return isPlainObject(parsed) ? parsed : {}
        } catch (e) {
            return {}
        }
    }

    /**
     * Writes the in-flight attempt sidecar, or removes it once no attempt is outstanding.
     *
     * Staged through a temp sibling and renamed, so a concurrent reader sees either the old or
     * the new document and never a half-written one. Deliberately NOT fsynced, unlike
     * `writePersistedRevisions`: the failure class this file defends against is process death
     * (OOM, SIGKILL, container stop), and a dead process leaves the OS page cache intact, so the
     * rename is already durable enough for the successor that reads it. Paying for fsync on
     * every repo attempt would buy only power-loss coverage, which this record does not claim.
     *
     * @param {Object} options
     * @param {String} options.filePath
     * @param {Object<String, {startedMs: Number, priorFailures: Number,
     *     priorSourceErrorCode: String|null, priorAccessCode: String|null,
     *     recoveryEpisodeId: String|null, recoveryGenerationId: String|null}>} options.attempts
     * @param {Object} [options.fsModule=fs] File-system implementation seam (fault-injection test seam).
     * @returns {Promise<Boolean>} Whether the sidecar mutation committed.
     */
    async writeInFlightAttempts({filePath, attempts, fsModule = fs}) {
        if (Object.keys(attempts).length === 0) {
            await fsModule.remove(filePath).catch(() => {});
            return true
        }

        try {
            // Was `${filePath}.tmp-${pid}` — unique per process, but this sidecar is written per repo
            // inside one sweep, so two repos raced the same scratch.
            await writeFileAtomic(filePath, JSON.stringify(attempts, null, 2) + '\n', {fsModule});
            return true
        } catch (e) {
            // Best-effort by contract: a sidecar write failure must not fail a repo whose actual
            // sync is fine. The cost is exactly one unrecorded attempt — the same price the
            // write-behind behaviour paid on every crash — so failing the run here would be
            // strictly worse than the defect this record exists to fix. Scratch cleanup is the
            // primitive's `finally` now, so nothing is left here to remove.
            return false
        }
    }

    /**
     * @summary Folds residual in-flight attempts left by a crashed sweep into persisted revision state.
     * @param {Object} options Forwarded to `foldInFlightAttemptsIntoRevisions`.
     * @returns {Number} Count of folded attempts.
     */
    foldInFlightAttempts(options) {
        return foldInFlightAttemptsIntoRevisions(options)
    }

    /**
     * Persists the per-tenant-repo lastIngestedRev map. Creates the parent
     * directory on first write so a fresh deployment doesn't need explicit dir
     * provisioning.
     *
     * Atomic whole-file replacement: the document is written to a temporary
     * sibling, fsynced, then renamed over the target. A process crash at any
     * point therefore leaves either the previous complete manifest or the new
     * complete manifest on disk — never a truncated JSON document (which the
     * strict reader would otherwise fail-close the whole lane on).
     *
     * Throws `TenantRepoSyncError(KB_TENANT_REPO_SYNC_MANIFEST_UPDATE_FAILED)` on
     * write failure so the next cycle re-detects the same diff and retries
     * idempotently (per-repo failure isolation contract). The temporary sibling
     * is best-effort removed on failure.
     *
     * @param {Object} options
     * @param {String} options.filePath
     * @param {Object<String, String>} options.revisions
     * @param {Object} [options.fsModule=fs] File-system implementation seam (fault-injection test seam).
     * @returns {Promise<Object>} Commit receipt with `committed`; `false` is reserved for a lost
     *     optional ownership fence and carries a bounded `reason`.
     */
    async writePersistedRevisions({filePath, revisions, fsModule = fs, assertOwnership = null}) {
        const tmpPath = `${filePath}.tmp-${process.pid}`;

        try {
            await fsModule.ensureDir(path.dirname(filePath));

            // writeFile carries Node's full-write contract (it retries partial
            // writes internally), unlike a single unchecked fs.write() whose
            // bytesWritten may be short. Only after the COMPLETE payload exists
            // is it fsynced and atomically renamed over the target.
            await fsModule.writeFile(tmpPath, JSON.stringify({revisions}, null, 2) + '\n');

            const fd = await fsModule.open(tmpPath, 'r+');
            try {
                await fsModule.fsync(fd);
            } finally {
                await fsModule.close(fd);
            }

            // THE COMMIT POINT IS THE RENAME, so the ownership fence belongs immediately before
            // it and nowhere else. Everything above is staging on a private temp path and is
            // discardable; the rename is the instant this document becomes the manifest.
            //
            // A caller that proved ownership before calling is not protected: the staging above is
            // multi-await I/O, and a holder can be legitimately evicted inside it. Proving after
            // the rename is worse than useless — the overwrite has already happened, and declining
            // some LATER mutation does not undo it.
            //
            // Returns `{committed: false}` rather than throwing: a lost fence is a deferral, not a
            // failure. The successor owns forward progress and this run's state is simply stale, so
            // the next sweep re-derives it. Callers that must distinguish the two read `committed`.
            if (assertOwnership && !await assertOwnership()) {
                await fsModule.remove(tmpPath).catch(() => {});
                return {committed: false, reason: 'ownership-lost'}
            }

            // DELIBERATELY NOT the shared write-temp-then-rename primitive: the ownership fence above
            // must sit between the scratch write and this rename, exactly as the comment block says.
            // The primitive collapses both into one call, leaving the fence nowhere to stand.
            await fsModule.rename(tmpPath, filePath); // atomic-write-ok: assertOwnership() must fence between write and rename

            return {committed: true}
        } catch (e) {
            await fsModule.remove(tmpPath).catch(() => {});
            throw new TenantRepoSyncError(
                KB_TENANT_REPO_SYNC_MANIFEST_UPDATE_FAILED,
                `Failed to persist tenant-repo-sync revisions at ${filePath}: ${e.message}`,
                {filePath, phase: 'manifest-update'}
            );
        }
    }

    /**
     * @summary Clears the persisted backoff streak for tenant repos, without restarting the process.
     *
     * The backoff itself is correct congestion control; what it lacked was an EXIT. Every failure in
     * a shared-dependency outage lands on the per-repo `consecutiveFailures` counter, so when the
     * cause is repaired the repos stay suppressed for up to `backoffCapMs` each — and the operator's
     * only levers were to wait out the cap or restart the orchestrator to clear a counter. That
     * makes every fix cost a fix plus a wait, and it makes the fix unverifiable in the meantime:
     * "the repair did not work" and "the lane has not been allowed to try yet" look identical.
     *
     * **Why a second process can do this at all.** The streak is not daemon memory — it lives in the
     * persisted revisions manifest, and {@link #syncTenantRepos} re-reads that manifest at the top of
     * EVERY sweep. So a one-shot container-plane run that rewrites the counter is observed by the
     * next sweep of the long-running daemon with no restart and nothing shared but the file. The
     * caller must hold the same cross-process heavy-maintenance lease the sweep takes; without it
     * this races a sweep mid-write on the one manifest they share.
     *
     * **Only the streak is cleared.** `lastIngestedRev` and the materialization proofs are left
     * exactly as found: they are the record of what was successfully ingested, and resetting them
     * would turn "let this lane retry now" into "re-ingest everything from a null base" — a far more
     * expensive request than the operator made.
     *
     * Repos with no persisted entry, or already at zero, are reported as `unchanged` rather than
     * silently succeeding: an operator who clears a backoff and is told nothing has no way to tell a
     * completed no-op from a misspelled selector, which is the ambiguity this whole path exists to
     * remove.
     *
     * The manifest is keyed per tenant, `<tenantId>/<repoSlug>`, by the function the sweep uses. A
     * selected slug therefore clears the entry of every tenant that configures it, and each outcome
     * row names its tenant.
     *
     * @param {Object} [options]
     * @param {String[]|null} [options.onlyRepoSlugs=null] Restrict to these configured slugs; omit for every configured repo. An unknown slug is refused, never silently skipped.
     * @param {Object|null} [options.tenantReposConfig=null] Injected repo config; defaults to {@link #resolveTenantReposConfig} across graph, `kb-config.yaml`, and `AiConfig` tiers.
     * @param {Object|null} [options.ingestionService=null] Stub KB ingestion service (test seam); forwarded to {@link #resolveTenantReposConfig}.
     * @param {String|null} [options.revisionsFilePath=null] Manifest path override; defaults to {@link #defaultRevisionsFilePath}.
     * @param {Function|null} [options.writeLog=null] Structured log sink.
     * @returns {Promise<{status: String, details: Object}>} `completed` with a per-repo outcome list, or `failed` carrying `KB_TENANT_REPO_SYNC_REPO_NOT_CONFIGURED`.
     */
    async clearTenantRepoBackoff({onlyRepoSlugs = null, revisionsFilePath = null, writeLog = null, tenantReposConfig = null, ingestionService = null} = {}) {
        const resolvedConfig = tenantReposConfig || await this.resolveTenantReposConfig({ingestionService}),
              allRepos       = resolvedConfig.tenantRepos || [];

        // The same refusal the sweep gives an unknown selector, through the same shared predicate:
        // an operator who mistypes a slug gets one vocabulary and one disposition back, whichever
        // flag they typed. The two paths tested this separately once and disagreed — the sweep
        // refused only an all-unknown set — so the question now has a single name.
        const unknownFailure = failUnknownRepoSelectors({onlyRepoSlugs, allRepos, writeLog, logPrefix: 'clear-backoff: requested'});

        if (unknownFailure) return unknownFailure;

        const targetRepos = onlyRepoSlugs?.length > 0 ? allRepos.filter(repo => onlyRepoSlugs.includes(repo.repoSlug)) : allRepos;

        if (targetRepos.length === 0) {
            writeLog?.('INFO', '[TenantRepoSync] clear-backoff: no tenantRepos configured; nothing to clear.');

            return {status: 'completed', details: {reason: 'no-tenant-repos-configured', cleared: [], unchanged: []}}
        }

        const filePath = revisionsFilePath || this.defaultRevisionsFilePath(),
              // strict: a corrupt manifest must not be overwritten by a well-meaning reset — the
              // fail-open read would hand back {} and this method would then persist that emptiness
              // over every checkpoint on disk.
              revisions = await this.readPersistedRevisions({filePath, strict: true}),
              cleared   = [],
              unchanged = [],
              clearedAt = new Date().toISOString();

        for (const repo of targetRepos) {
            // The sweep's own key: under the bare slug the manifest holds nothing a sweep wrote.
            const key                  = tenantRepoKey(repo),
                  {repoSlug, tenantId} = repo,
                  state                = revisions[key],
                  streak               = state?.consecutiveFailures ?? 0;

            if (!state || streak === 0) {
                unchanged.push({repoSlug, tenantId, consecutiveFailures: streak, reason: state ? 'already-clear' : 'no-persisted-state'});
                continue
            }

            // The consumption marker is PERSISTED beside the reset, not merely logged: a log line
            // lives in one container's stdout, while the deployment-state snapshot is the surface an
            // operator reads without shell access. Recording what the streak WAS matters as much as
            // when — "cleared at 12:40" tells you an intervention happened, "cleared 42 → 0 at
            // 12:40" tells you whether the suppression it removed was the one you were chasing.
            revisions[key] = {
                ...state,
                consecutiveFailures       : 0,
                backoffClearedAt          : clearedAt,
                backoffClearedFromFailures: streak
            };
            cleared.push({repoSlug, tenantId, previousConsecutiveFailures: streak})
        }

        if (cleared.length > 0) await this.writePersistedRevisions({filePath, revisions});

        writeLog?.('INFO', `[TenantRepoSync] clear-backoff: cleared ${cleared.length} of ${targetRepos.length} selected repo(s)${cleared.length ? ` (${cleared.map(entry => `${entry.tenantId}/${entry.repoSlug} ${entry.previousConsecutiveFailures}->0`).join(', ')})` : ''}; ${unchanged.length} unchanged.`);

        return {status: 'completed', details: {cleared, unchanged, filePath}}
    }

}

export default Neo.setupClass(TenantRepoSyncService);
