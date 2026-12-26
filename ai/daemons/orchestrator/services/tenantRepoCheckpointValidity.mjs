/**
 * @module ai/daemons/orchestrator/services/tenantRepoCheckpointValidity
 * @summary Pure checkpoint-contract normalization and revalidation classification
 * for the orchestrator-owned tenant-repo ingestion lane.
 *
 * A persisted repository head is trusted as an incremental base only when
 * `ingestContractVersion` proves it was written after the current ingestion
 * commit contract. Older records remain usable recovery evidence, but require
 * one bounded null-base replay before they become current.
 *
 * @see https://github.com/neomjs/neo/issues/16045
 */

import {randomBytes}                                                      from 'node:crypto';
// The state vocabulary is imported from the PRODUCER rather than re-declared. A reader holding its own
// copy of a closed set is one rename away from silently accepting a state the writer no longer emits,
// or rejecting one it does — the drift this normalizer exists to catch.
import {describeCorpusOutstanding, normalizeSettlementCounts, OUTSTANDING_STATE}         from '../../../services/knowledge-base/helpers/corpusOutstanding.mjs';
import {BOUNDED_KB_ERROR_CODE_PATTERN, TENANT_AWARE_CHUNK_ID_PATTERN, isDurableFenceRow} from '../../../services/knowledge-base/helpers/embedFailureClassification.mjs';
import {
    KB_TENANT_REPO_SYNC_CONTENT_NOT_EMBEDDABLE,
    KB_TENANT_REPO_SYNC_EMPTY_MATERIALIZATION,
    KB_TENANT_REPO_SYNC_MATERIALIZATION_UNPROVEN,
    KB_TENANT_REPO_SYNC_SYNC_FAILED,
    TenantRepoSyncError
} from './TenantRepoSyncErrors.mjs';

/**
 * @summary Current success contract for tenant-repo ingestion checkpoints.
 *
 * Version 1 means the persisted head advanced after an error-free Knowledge Base
 * summary. Version 2 additionally requires a durable positive-effect receipt for
 * manifest-bearing full materializations; the checkpoint acknowledges its opaque
 * attempt id so an interrupted commit can retry without stale-proof reuse.
 *
 * @type {Number}
 */
export const TENANT_REPO_INGEST_CONTRACT_VERSION = 2;

const
    EMBEDDING_RECOVERY_ID_PATTERN      = /^[a-f0-9]{32}$/u,
    MATERIALIZATION_ATTEMPT_ID_PATTERN = /^[a-f0-9]{32}$/u,
    EXTRACTION_IDENTITY_PATTERN        = /^[a-f0-9]{64}$/u;

/**
 * @summary Closed source-code family that can arm an embedding-recovery episode.
 *
 * These codes are minted by the Knowledge Base embed-failure boundary. The prefix is both bounded
 * by the checkpoint's general `KB_*` reader gate and specific enough that a Git/access/parser fault
 * cannot accidentally inherit an embedding recovery grant.
 * @type {RegExp}
 */
export const EMBEDDING_RECOVERY_SOURCE_CODE_PATTERN = /^KB_VECTOR_EMBED_[A-Z0-9_]{1,100}$/u;

/**
 * Bounded diagnostic-code vocabulary for the retained failure cause.
 *
 * This is the read-side half of the redaction boundary, and it is deliberately redundant with the
 * writer's own filter. A failure's underlying error carries `stderr`, a remote URL and — for a
 * credential-bearing clone URL — the credential itself, so the cause has to travel as a CODE and
 * nothing else. Validating on read as well as on write means a record hand-edited on disk, or written
 * by an older build with a looser writer, still cannot project free text into a diagnostic surface.
 * @type {RegExp}
 */
const BOUNDED_ERROR_CODE_PATTERN = /^KB_[A-Z0-9_]{1,120}$/u;

/**
 * @summary Reports whether `value` is a non-null, non-array object.
 * @param {*} value Candidate value.
 * @returns {Boolean}
 */
export function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * @summary Returns `value` when it is a string matching `pattern`, or `null`.
 * @param {*} value Candidate string.
 * @param {RegExp} pattern Allowed pattern.
 * @returns {String|null}
 * @private
 */
function matchStringPattern(value, pattern) {
    return typeof value === 'string' && pattern.test(value) ? value : null;
}

/**
 * @summary Admits a bounded `KB_*` diagnostic code, or nothing.
 * @param {*} value Candidate code from persisted state.
 * @returns {String|null}
 * @private
 */
function normalizeBoundedErrorCode(value) {
    return matchStringPattern(value, BOUNDED_ERROR_CODE_PATTERN);
}

/**
 * @summary Internal checkpoint-revalidation classifications.
 *
 * `INVALID` is a fail-closed reader sentinel, not a per-repo deployment
 * diagnostic: the canonical strict reader makes the aggregate unavailable
 * instead of projecting a partially trusted manifest.
 *
 * @enum {String}
 */
export const TenantRepoCheckpointStatus = Object.freeze({
    COMPLETE     : 'complete',
    FAILED       : 'failed',
    INVALID      : 'invalid',
    PENDING      : 'pending',
    UNINITIALIZED: 'uninitialized',
    UNSUPPORTED  : 'unsupported'
});

/**
 * @summary Normalizes one persisted tenant-repo checkpoint without upgrading its
 * success proof.
 *
 * Bare SHA strings and object records without version fields remain unproved.
 * This is deliberate: shape migration must never manufacture evidence that the
 * historical ingestion completed without errors.
 *
 * @param {String|Object} value Persisted revision-map entry.
 * @returns {Object|null} Normalized checkpoint state, or `null` for an invalid entry.
 */
export function normalizeTenantRepoCheckpointState(value) {
    // A bare SHA predates the retained-cause, outstanding-work, fence-census, and operator-clear
    // contracts, so routing it through the object path leaves every non-core field null ("never observed").
    const record = typeof value === 'string' ? {lastIngestedRev: value || null} : value;

    if (!isPlainObject(record) || hasMalformedCheckpointFields(record)) {
        return null;
    }

    return buildCheckpointState(null, normalizeNonNegativeNumber(record.lastRunAttemptAt), {
        lastIngestedRev                      : typeof record.lastIngestedRev === 'string' && record.lastIngestedRev ? record.lastIngestedRev : null,
        consecutiveFailures                  : normalizeFailureCount(record.consecutiveFailures),
        ingestContractVersion                : normalizeContractVersion(record.ingestContractVersion),
        lastAttemptedIngestContractVersion   : normalizeContractVersion(record.lastAttemptedIngestContractVersion),
        lastCommittedMaterializationAttemptId: normalizeMaterializationAttemptId(record.lastCommittedMaterializationAttemptId),
        // Server-derived profile currency. Missing on pre-profile checkpoints by construction;
        // the caller compares that null against the current executable identity before selecting
        // an incremental base.
        extractionIdentity: normalizeExtractionIdentity(record.extractionIdentity),
        ...(Number.isSafeInteger(record.tenantConfigVersion) && record.tenantConfigVersion > 0
            ? {tenantConfigVersion: record.tenantConfigVersion} : {}),
        // Retained failure cause: all three pass the same bounded-code gate, so the additional
        // discrimination costs no widening of what may reach a remote client.
        lastErrorCode             : normalizeBoundedErrorCode(record.lastErrorCode),
        lastSourceErrorCode       : normalizeBoundedErrorCode(record.lastSourceErrorCode),
        lastAccessCode            : normalizeBoundedErrorCode(record.lastAccessCode),
        lastErrorAt               : normalizeNonNegativeNumber(record.lastErrorAt) || null,
        embeddingRecovery         : normalizeEmbeddingRecovery(record.embeddingRecovery),
        corpusOutstanding         : normalizeCorpusOutstanding(record.corpusOutstanding),
        undeliverableChunks       : normalizeFenceCensus(record.undeliverableChunks),
        contentPoisonChunks       : normalizeFenceCensus(record.contentPoisonChunks),
        backoffClearedAt          : typeof record.backoffClearedAt === 'string' && record.backoffClearedAt ? record.backoffClearedAt : null,
        backoffClearedFromFailures: normalizeFailureCount(record.backoffClearedFromFailures) || null,
        // Keep terminalStop and partialProgressAt allowlisted so stops and mid-corpus resumes
        // survive reloads; malformed entries fail open toward running/cadence.
        terminalStop     : normalizeTerminalStop(record.terminalStop),
        partialProgressAt: normalizeNonNegativeNumber(record.partialProgressAt) || null
    });
}

/**
 * @summary Normalizes one persisted terminal-stop fingerprint, or `null` when it cannot suppress.
 *
 * Degrades WHOLE rather than partially: the gate compares the recorded ref against the repo's current
 * one, so a record missing its ref or its cause cannot answer the question and must not be trusted to
 * stop a lane. The asymmetry is deliberate — a dropped fingerprint costs one wasted sweep, while a
 * malformed one honoured would strand a repo permanently while reporting a reason it cannot support.
 *
 * `at` is informational (operator reporting only) and never participates in the comparison, so an
 * absent or malformed timestamp degrades to `null` without invalidating the fingerprint.
 *
 * @param {*} value Candidate persisted fingerprint.
 * @returns {{at: Number|null, ref: String, sourceErrorCode: String}|null}
 */
function normalizeTerminalStop(value) {
    if (!isPlainObject(value)) {
        return null;
    }

    const {at, ref, sourceErrorCode} = value;

    if (typeof ref !== 'string' || !ref || typeof sourceErrorCode !== 'string' || !sourceErrorCode) {
        return null;
    }

    return {
        at: Number.isFinite(at) && at >= 0 ? at : null,
        ref,
        sourceErrorCode
    };
}

/**
 * @summary Normalizes one persisted fence census without manufacturing an observation.
 *
 * The census carries "N chunks are fenced, these are (up to a cap) their ids". It is family-neutral
 * by construction and is the reader for BOTH persisted censuses — undeliverable-at-geometry and
 * proven-content-poison. The families stay separate FIELDS (a merged count would tell an operator to
 * fix a file whose only fault is the plane's ceiling) but share this one shape and this one reader.
 *
 * Same reader discipline as `normalizeCorpusOutstanding`: a record that does not cohere degrades
 * WHOLE to `null` (unobserved), never to a smaller census — repairing a torn row into a count would
 * assert an observation nobody made. Ids are tenant-aware chunk hashes and pass the same bounded gate
 * the writer applied; the id list may be shorter than the count (the writer caps enumeration) but
 * never longer, and never contains a non-hash or a duplicate.
 *
 * @param {*} value Candidate persisted census.
 * @returns {{count: Number, ids: String[]}|null}
 */
function normalizeFenceCensus(value) {
    if (!isPlainObject(value)) {
        return null;
    }

    const {count, ids} = value;

    if (!Number.isInteger(count) || count <= 0)    return null;
    if (!Array.isArray(ids) || ids.length > count) return null;

    const seen = new Set();

    for (const id of ids) {
        if (!matchStringPattern(id, EXTRACTION_IDENTITY_PATTERN) || seen.has(id)) {
            return null;
        }
        seen.add(id);
    }

    return {count, ids: [...ids]};
}

/**
 * @summary Normalizes one persisted corpus-outstanding observation without manufacturing one.
 *
 * The whole value of this field is the distinction between "N chunks still to embed", "nothing left",
 * and "nobody measured". A normalizer that repaired a torn record into a zero would erase the third
 * case at the exact layer meant to protect it — a hand-edited or half-written record would read as a
 * finished corpus. So a record that does not carry a coherent observation degrades to `null`
 * (unmeasured), never to a count.
 *
 * An unobservable observation is legitimate and passes through with null counts: that is the producer
 * honestly reporting its own blindness, which only the producer has standing to do.
 *
 * @param {*} value Candidate persisted observation.
 * @returns {Object|null}
 */
function normalizeCorpusOutstanding(value) {
    if (!isPlainObject(value)) {
        return null;
    }

    // RAW reads, deliberately NOT `normalizeNonNegativeNumber` — that helper collapses
    // null/undefined/negative to `0`, which destroys the exact distinction this field exists to carry.
    // Built on it, the coherence check below could neither DETECT a missing count (a torn
    // `{state:'complete', observable:true}` laundered to `complete/0` — a finished corpus asserted from
    // an absent number) nor RECOGNISE a legitimate all-null settlement tuple, so every valid
    // `unobservable` the producer emits was rejected and could never round-trip. One helper, both
    // residuals.
    const
        {state}     = value,
        observable  = value.observable === true,
        settled     = Number.isSafeInteger(value.settled) && value.settled >= 0 ? value.settled : null,
        remaining   = Number.isSafeInteger(value.remaining) && value.remaining >= 0 ? value.remaining : null,
        outstanding = Number.isSafeInteger(value.outstanding) && value.outstanding >= 0 ? value.outstanding : null,
        observedAt  = Number.isFinite(value.observedAt)  && value.observedAt  >  0 ? value.observedAt  : null;

    // CLOSED vocabulary. An arbitrary string was previously admitted, which let a hand-edited or
    // partially-migrated record name a state no writer emits and still project as authoritative.
    if (state !== OUTSTANDING_STATE.complete
        && state !== OUTSTANDING_STATE.outstanding
        && state !== OUTSTANDING_STATE.unobservable) {
        return null;
    }

    // An observation claiming to be observable must carry the complete partition, its compatibility
    // alias, and the moment it was taken. A partial tuple cannot support either the number or its
    // staleness, so it degrades whole.
    if (observable && !(
        settled !== null
        && remaining !== null
        && outstanding === remaining
        && observedAt !== null
    )) {
        return null;
    }

    // COHERENCE, not merely presence. Each state admits exactly one tuple, so a record whose fields
    // contradict each other degrades WHOLE rather than being published field-by-field. The dangerous
    // specimen is `{state:'complete', observable:true, settled:0, remaining:42, outstanding:42}`:
    // every field is individually well-typed, and together they assert a finished corpus with 42
    // chunks left. Repairing that to a count would invent an observation; rejecting it is the only
    // honest reading.
    const coherent = state === OUTSTANDING_STATE.unobservable
        ? (!observable && settled === null && remaining === null && outstanding === null)
        : (observable && outstanding !== null
            && (state === OUTSTANDING_STATE.complete ? remaining === 0 : remaining > 0));

    if (!coherent) {
        return null;
    }

    return {
        state,
        observable,
        settled        : observable ? settled : null,
        remaining      : observable ? remaining : null,
        outstanding    : observable ? outstanding : null,
        lastDecreasedAt: Number.isFinite(value.lastDecreasedAt) && value.lastDecreasedAt > 0 ? value.lastDecreasedAt : null,
        observedAt
    };
}

/**
 * @summary Returns whether a bounded checkpoint cause belongs to the embedding dependency.
 * @param {*} value Candidate retained source code.
 * @returns {Boolean}
 */
export function isEmbeddingRecoverySourceCode(value) {
    return Boolean(matchStringPattern(value, EMBEDDING_RECOVERY_SOURCE_CODE_PATTERN));
}

/**
 * @summary Normalizes one durable embedding recovery episode without manufacturing an observation.
 *
 * An episode requires its own opaque id, embedding-class cause, and detected timestamp. A recovery
 * generation exists only when both its opaque id and observed timestamp are present; consumption
 * exists only behind that proved generation. Any partial or malformed branch degrades by omission,
 * so a restart can never synthesize a due-bypass from torn or hand-edited state.
 *
 * @param {*} value Candidate persisted episode.
 * @returns {Object|null}
 * @private
 */
function normalizeEmbeddingRecovery(value) {
    if (!isPlainObject(value)) {
        return null;
    }

    const
        episodeId  = normalizeEmbeddingRecoveryId(value.episodeId),
        causeCode  = isEmbeddingRecoverySourceCode(value.causeCode) ? value.causeCode : null,
        detectedAt = normalizeNonNegativeNumber(value.detectedAt) || null;

    if (!episodeId || !causeCode || !detectedAt) {
        return null;
    }

    const
        candidateGenerationId = normalizeEmbeddingRecoveryId(value.generationId),
        candidateObservedAt   = normalizeNonNegativeNumber(value.observedAt) || null,
        generationProved      = Boolean(candidateGenerationId && candidateObservedAt),
        candidateConsumedAt   = generationProved
            ? (normalizeNonNegativeNumber(value.bypassConsumedAt) || null)
            : null,
        historyGenerationId   = normalizeEmbeddingRecoveryId(value.lastConsumedGenerationId),
        historyConsumedAt     = normalizeNonNegativeNumber(value.lastConsumedAt) || null,
        historyProved         = Boolean(historyGenerationId && historyConsumedAt);

    // A consumed current generation is stable history, not a pending grant. Canonicalizing it here
    // folds it into `lastConsumedGenerationId`, which spends the episode's bypass: a restart neither
    // re-arms the canary nor reuses the consumed bypass, and only the ordinary backoff retries the repo.
    const
        generationId             = generationProved && !candidateConsumedAt ? candidateGenerationId : null,
        observedAt               = generationProved && !candidateConsumedAt ? candidateObservedAt : null,
        lastConsumedGenerationId = candidateConsumedAt
            ? candidateGenerationId
            : (historyProved ? historyGenerationId : null),
        lastConsumedAt = candidateConsumedAt
            ? candidateConsumedAt
            : (historyProved ? historyConsumedAt : null);

    return {
        episodeId,
        causeCode,
        detectedAt,
        generationId,
        observedAt,
        bypassConsumedAt: null,
        lastConsumedGenerationId,
        lastConsumedAt
    };
}

/**
 * @summary Classifies whether a checkpoint is pending, failed, complete,
 * uninitialized, invalid, or from an unsupported future contract.
 *
 * `lastAttemptedIngestContractVersion` distinguishes a legacy checkpoint that
 * has never been tried by this contract (`pending`) from one whose bounded replay
 * failed (`failed`) without relying on historical failure counters.
 *
 * The same field carries that distinction across the **absent-rev** case, which is
 * the harder one: a repo with no `lastIngestedRev` may be one nobody has started,
 * or one that has started and failed every single time. Only the second is
 * actionable, and reporting both as `uninitialized` hides it behind the reading
 * that invites no investigation.
 *
 * @param {String|Object|null} state Persisted checkpoint state.
 * @returns {String} One `TenantRepoCheckpointStatus` value.
 */
export function classifyTenantRepoCheckpoint(state) {
    const normalizedState = normalizeTenantRepoCheckpointState(state);

    if (state !== null && state !== undefined && !normalizedState) {
        return TenantRepoCheckpointStatus.INVALID;
    }

    const
        ingestVersion                     = normalizedState?.ingestContractVersion ?? null,
        attemptVersion                    = normalizedState?.lastAttemptedIngestContractVersion ?? null,
        committedMaterializationAttemptId = normalizedState?.lastCommittedMaterializationAttemptId ?? null;

    if (
        ingestVersion > TENANT_REPO_INGEST_CONTRACT_VERSION
        || attemptVersion > TENANT_REPO_INGEST_CONTRACT_VERSION
    ) {
        return TenantRepoCheckpointStatus.UNSUPPORTED;
    }

    if (!normalizedState?.lastIngestedRev) {
        // A repo that has ATTEMPTED at the current contract version and never succeeded is not
        // uninitialized — it is failed. Decided HERE rather than at the `FAILED` return below,
        // because that return is unreachable for this population: the absent-rev branch wins first,
        // so a repo could fail every sweep forever and still report "nobody has started this".
        return attemptVersion === TENANT_REPO_INGEST_CONTRACT_VERSION
            ? TenantRepoCheckpointStatus.FAILED
            : TenantRepoCheckpointStatus.UNINITIALIZED;
    }

    if (
        ingestVersion === TENANT_REPO_INGEST_CONTRACT_VERSION
        && committedMaterializationAttemptId
    ) {
        return TenantRepoCheckpointStatus.COMPLETE;
    }

    if (attemptVersion === TENANT_REPO_INGEST_CONTRACT_VERSION) {
        return TenantRepoCheckpointStatus.FAILED;
    }

    return TenantRepoCheckpointStatus.PENDING;
}

/**
 * @summary Returns whether the stored head must be replayed from a null base
 * before it may be trusted by the current ingestion contract.
 *
 * @param {Object|null} state Normalized persisted checkpoint state.
 * @param {String|null} [currentExtractionIdentity] Current server-derived profile identity.
 * @param {Number} [configVersion] Graph version whose active rows need a current stamp.
 * @returns {Boolean}
 */
export function requiresTenantRepoCheckpointRevalidation(state, currentExtractionIdentity = null, configVersion = 0) {
    const status = classifyTenantRepoCheckpoint(state);

    if (
        status === TenantRepoCheckpointStatus.PENDING
        || status === TenantRepoCheckpointStatus.FAILED
    ) {
        return true;
    }

    const current = normalizeExtractionIdentity(currentExtractionIdentity);

    // A positive version also covers older checkpoints without a stamp. YAML and defaults
    // have no config-expiry signal and keep their incremental base.
    return status === TenantRepoCheckpointStatus.COMPLETE && (
        (current && state.extractionIdentity !== current)
        || (Number.isSafeInteger(configVersion) && configVersion > 0 && state.tenantConfigVersion !== configVersion)
    );
}

/**
 * @summary Detects present-but-invalid optional checkpoint fields without rejecting legacy absence.
 * @param {*} state Candidate persisted checkpoint state.
 * @param {String[]} keys Property names to validate when own-present and non-null.
 * @param {Function} normalizer Field normalizer returning `null` for malformed values.
 * @param {Object} [options]
 * @param {Boolean} [options.allowUndefined=false] Whether explicit `undefined` is treated as absent.
 * @returns {Boolean}
 * @private
 */
function hasMalformedOptionalField(state, keys, normalizer, {allowUndefined = false} = {}) {
    if (!isPlainObject(state)) {
        return false;
    }

    return keys.some(key =>
        Object.hasOwn(state, key)
        && state[key] !== null
        && (!allowUndefined || state[key] !== undefined)
        && normalizer(state[key]) === null
    );
}

/**
 * @summary Checks all version, receipt-attempt, and extraction-identity fields for malformed values.
 * @param {*} state Candidate persisted checkpoint state.
 * @returns {Boolean}
 * @private
 */
function hasMalformedCheckpointFields(state) {
    return hasMalformedOptionalField(state, ['ingestContractVersion', 'lastAttemptedIngestContractVersion'], normalizeContractVersion)
        || hasMalformedOptionalField(state, ['lastCommittedMaterializationAttemptId'], normalizeMaterializationAttemptId)
        || hasMalformedOptionalField(state, ['extractionIdentity'], normalizeExtractionIdentity, {allowUndefined: true});
}

/**
 * @summary Accepts only positive integer checkpoint-contract versions.
 * @param {*} value Candidate persisted version.
 * @returns {Number|null}
 */
function normalizeContractVersion(value) {
    return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * @summary Accepts only bounded opaque ids emitted for full-materialization attempts.
 * @param {*} value Candidate attempt id.
 * @returns {String|null}
 */
function normalizeMaterializationAttemptId(value) {
    return matchStringPattern(value, MATERIALIZATION_ATTEMPT_ID_PATTERN);
}

/**
 * @summary Accepts only server-derived lowercase SHA-256 extraction identities.
 * @param {*} value Candidate identity.
 * @returns {String|null}
 */
function normalizeExtractionIdentity(value) {
    return matchStringPattern(value, EXTRACTION_IDENTITY_PATTERN);
}

/**
 * @summary Accepts only opaque ids minted for embedding recovery episodes and generations.
 * @param {*} value Candidate id.
 * @returns {String|null}
 */
function normalizeEmbeddingRecoveryId(value) {
    return matchStringPattern(value, EMBEDDING_RECOVERY_ID_PATTERN);
}

/**
 * @summary Normalizes persisted failure counts to non-negative integers.
 * @param {*} value Candidate persisted failure count.
 * @returns {Number}
 */
function normalizeFailureCount(value) {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * @summary Normalizes persisted epoch values to non-negative finite numbers.
 * @param {*} value Candidate persisted epoch.
 * @returns {Number}
 */
function normalizeNonNegativeNumber(value) {
    return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * @summary Builds a non-spread persisted checkpoint from the 6 explicit core identity/contract
 * fields plus `lastRunAttemptAt` and transition `overrides`.
 *
 * Deliberately never spreads `priorState` so transient or terminal fields (`terminalStop`,
 * `embeddingRecovery`, `backoffClearedAt`) cannot leak across bootstrap, `completed`, or
 * `failed` transitions.
 *
 * @param {Object|null} priorState Existing checkpoint state (`null` for bootstrap seeds).
 * @param {Number} lastRunAttemptAt Attempt start epoch ms.
 * @param {Object} [overrides] Transition-specific field overrides.
 * @returns {Object}
 */
export function buildCheckpointState(priorState, lastRunAttemptAt, overrides = {}) {
    return {
        lastIngestedRev                      : priorState?.lastIngestedRev || null,
        lastRunAttemptAt,
        consecutiveFailures                  : 0,
        ingestContractVersion                : priorState?.ingestContractVersion ?? null,
        lastAttemptedIngestContractVersion   : null,
        lastCommittedMaterializationAttemptId: priorState?.lastCommittedMaterializationAttemptId || null,
        extractionIdentity                   : priorState?.extractionIdentity || null,
        ...overrides
    };
}

/**
 * @summary Builds a persisted checkpoint that retains prior fields while advancing attempt state.
 *
 * Used by retained transitions (`deferred`, `partial-progress`, `stopped`, and crashed in-flight
 * folding). Full `completed` and `failed` commits stay explicit objects via `buildCheckpointState`.
 *
 * @param {Object|null} priorState Existing checkpoint state.
 * @param {Number} lastRunAttemptAt Attempt start epoch ms.
 * @param {Object} [updates] Transition-specific field overrides.
 * @param {Object} [options]
 * @param {Boolean} [options.recordContractVersion=true] Whether to stamp `lastAttemptedIngestContractVersion`.
 * @returns {Object}
 */
export function buildRetainedCheckpointState(priorState, lastRunAttemptAt, updates = {}, {recordContractVersion = true} = {}) {
    return {
        ...priorState,
        lastIngestedRev    : priorState?.lastIngestedRev ?? null,
        lastRunAttemptAt,
        consecutiveFailures: priorState?.consecutiveFailures ?? 0,
        ...(recordContractVersion ? {lastAttemptedIngestContractVersion: TENANT_REPO_INGEST_CONTRACT_VERSION} : {}),
        partialProgressAt  : null,
        ...updates
    };
}

/**
 * @summary Creates or advances one durable embedding recovery episode after a sync attempt that
 * made no checkpoint progress for an embedding-class reason (failure or deferral).
 *
 * Repeated outcomes remain inside the same episode and fold any consumed generation into history so
 * a still-broken provider cannot mint a fresh immediate retry per sweep.
 *
 * @param {Object} options
 * @param {Object|null} options.priorRecovery Existing normalized episode.
 * @param {String} options.causeCode Bounded embedding cause.
 * @param {Number} options.failedAt Attempt timestamp (failure or deferral).
 * @returns {Object}
 */
export function buildEmbeddingRecoveryEpisode({priorRecovery, causeCode, failedAt}) {
    const consumedGenerationId = priorRecovery?.generationId && priorRecovery?.bypassConsumedAt
        ? priorRecovery.generationId
        : null;

    return {
        episodeId               : priorRecovery ? priorRecovery.episodeId : randomBytes(16).toString('hex'),
        causeCode,
        detectedAt              : priorRecovery ? priorRecovery.detectedAt : failedAt,
        generationId            : null,
        observedAt              : null,
        bypassConsumedAt        : null,
        lastConsumedGenerationId: consumedGenerationId || priorRecovery?.lastConsumedGenerationId || null,
        lastConsumedAt          : consumedGenerationId ? priorRecovery.bypassConsumedAt : (priorRecovery?.lastConsumedAt || null)
    };
}

/**
 * @summary Builds one repo's corpus-outstanding observation from its ingestion summary.
 * @param {Object} options
 * @param {Object} options.summary Ingestion summary returned by the run.
 * @param {Object|null} options.priorState Previously persisted per-repo state, for the movement stamp.
 * @param {Number} options.observedAt Epoch ms for this observation.
 * @returns {Object} The `describeCorpusOutstanding` observation.
 */
export function buildCorpusOutstandingObservation({summary, priorState, observedAt}) {
    const counts = normalizeSettlementCounts({
        accepted : summary?.ingested,
        settled  : summary?.settled,
        remaining: summary?.remaining
    });

    return describeCorpusOutstanding({
        settled  : counts?.settled ?? null,
        remaining: counts?.remaining ?? null,
        observedAt,
        previous : priorState?.corpusOutstanding ?? null
    });
}

/**
 * @summary Retention cap for the census id list persisted per repository checkpoint.
 * @type {Number}
 */
export const UNDELIVERABLE_CENSUS_MAX_IDS = 32;

/**
 * @summary Builds one durable fence census (`{count, ids}`) from a run's ingestion summary.
 * @param {Object} summary Ingestion summary returned by the run.
 * @param {String} dispositionValue One closed durable-fence disposition selecting a family.
 * @returns {{count: Number, ids: String[]}|null}
 */
export function buildFenceCensus(summary, dispositionValue) {
    const rows = (Array.isArray(summary?.errors) ? summary.errors : [])
        .filter(item => isDurableFenceRow(item) && item.details.disposition === dispositionValue);

    if (rows.length === 0) {
        return null;
    }

    const ids = [...new Set(
        rows.map(item => item.details.chunkId)
            .filter(id => Boolean(matchStringPattern(id, TENANT_AWARE_CHUNK_ID_PATTERN)))
    )].sort();

    return {
        count: rows.length,
        ids  : ids.slice(0, UNDELIVERABLE_CENSUS_MAX_IDS)
    };
}

/**
 * @summary Builds both durable fence censuses (`undeliverableChunks`, `contentPoisonChunks`)
 * from one ingestion summary, optionally preserving prior censuses on deferred aborts.
 * @param {Object} summary Ingestion summary returned by the run.
 * @param {Object|null} [fallbackState=null] Optional prior checkpoint state to carry forward on deferral.
 * @returns {{undeliverableChunks: Object|null, contentPoisonChunks: Object|null}}
 */
export function buildFenceCensuses(summary, fallbackState = null) {
    return {
        undeliverableChunks: buildFenceCensus(summary, 'undeliverable-at-geometry') ?? fallbackState?.undeliverableChunks ?? null,
        contentPoisonChunks: buildFenceCensus(summary, 'proven-content-poison') ?? fallbackState?.contentPoisonChunks ?? null
    };
}

/**
 * @summary Reports whether a full materialization manifest explicitly declares zero content.
 * @param {Object} [manifest] Full materialization manifest.
 * @returns {Boolean}
 */
export function declaresEmptyManifest(manifest) {
    const paths = Array.isArray(manifest?.yieldedSourcePaths) ? manifest.yieldedSourcePaths : manifest?.pathsAfterPush;

    return Array.isArray(paths) && paths.length === 0;
}

/**
 * @summary Verifies a graph receipt against the current full-materialization identity.
 * @param {*} receipt Candidate graph receipt.
 * @param {String} expectedDigest Digest of the current manifest-bearing envelope.
 * @param {Number} [configVersion] Optional tenant config version that the receipt must prove.
 * @returns {Boolean}
 */
export function isMatchingMaterializationReceipt(receipt, expectedDigest, configVersion) {
    return Boolean(
        receipt
        && receipt.ingestContractVersion === TENANT_REPO_INGEST_CONTRACT_VERSION
        && receipt.envelopeDigest === expectedDigest
        && (!configVersion || receipt.tenantConfigVersion === configVersion)
        && matchStringPattern(receipt.attemptId, MATERIALIZATION_ATTEMPT_ID_PATTERN)
        && Number.isSafeInteger(receipt.recordedAt)
        && receipt.recordedAt > 0
    );
}

/**
 * @summary Verifies that the graph manifest published the same proof-bound extraction authority.
 * @param {*} snapshot Candidate graph extraction snapshot.
 * @param {Object} envelope Current full-materialization envelope.
 * @param {Object} receipt Receipt accepted by the materialization guard.
 * @returns {Boolean}
 */
export function isMatchingExtractionSnapshot(snapshot, envelope, receipt) {
    if (!isPlainObject(snapshot) || !receipt
        || snapshot.extractionIdentity !== envelope?.extractionIdentity
        || !Array.isArray(snapshot.yieldedSourcePaths)
        || !Array.isArray(envelope?.manifestSnapshot?.yieldedSourcePaths)
        || !Number.isSafeInteger(snapshot.updatedAt) || snapshot.updatedAt <= 0) {
        return false;
    }

    const
        storedYields  = [...new Set(snapshot.yieldedSourcePaths)].sort(),
        currentYields = [...new Set(envelope.manifestSnapshot.yieldedSourcePaths)].sort();

    return JSON.stringify(storedYields) === JSON.stringify(currentYields)
        && isMatchingMaterializationReceipt(snapshot.proof, receipt.envelopeDigest, receipt.tenantConfigVersion)
        && snapshot.proof.attemptId === receipt.attemptId;
}

/**
 * @summary Requires a durable positive-effect proof before a full materialization can commit.
 *
 * Accepts a caller-computed `expectedDigest` so this checkpoint-contract module stays free of
 * `fs` and GitMirror envelope dependencies. Incremental envelopes have no manifest and return `null`.
 *
 * @param {Object} envelope Tenant-repo ingestion envelope.
 * @param {Object} summary Validated completion-compatible ingestion summary.
 * @param {Object|null} priorState Previous durable checkpoint.
 * @param {Object|null} materializationAttempt Current opaque full-attempt identity.
 * @param {String|null} expectedDigest Precomputed digest for the manifest-bearing envelope.
 * @returns {Object|null} Receipt to acknowledge in the final checkpoint.
 * @throws {TenantRepoSyncError} When a full materialization has no proved effect.
 */
export function assertFullMaterializationEffect(envelope, summary, priorState, materializationAttempt, expectedDigest) {
    if (envelope?.manifestSnapshot == null) {
        return null;
    }

    const
        receipt                = summary.materializationReceipt,
        validReceipt           = isMatchingMaterializationReceipt(receipt, expectedDigest, materializationAttempt?.tenantConfigVersion),
        hasEffect              = [summary.ingested, summary.deleted].some(value => Number.isSafeInteger(value) && value > 0),
        declaredPaths          = envelope.manifestSnapshot.pathsAfterPush,
        declaresNoContent      = declaresEmptyManifest(envelope.manifestSnapshot),
        skippedOversized       = Number.isSafeInteger(summary.skippedOversized) ? summary.skippedOversized : 0,
        provesCurrentAttempt   = validReceipt && receipt.attemptId === materializationAttempt?.attemptId,
        provesUncommittedRetry = validReceipt && receipt.attemptId !== materializationAttempt?.attemptId
            && receipt.attemptId !== priorState?.lastCommittedMaterializationAttemptId,
        provesCommittedSuccess = validReceipt && Boolean(priorState?.lastCommittedMaterializationAttemptId)
            && receipt.attemptId === priorState.lastCommittedMaterializationAttemptId;

    const failMaterialization = (code, message, extra) => {
        throw new TenantRepoSyncError(code, message, {
            phase               : 'full-materialization',
            ingested            : summary.ingested,
            deleted             : summary.deleted,
            receiptPresent      : Boolean(receipt),
            receiptMatchesDigest: validReceipt,
            ...extra
        });
    };

    if (hasEffect && !provesCurrentAttempt) {
        failMaterialization(KB_TENANT_REPO_SYNC_MATERIALIZATION_UNPROVEN, 'Tenant-repo full materialization took effect but no receipt proves this attempt.');
    }

    if (!hasEffect && declaresNoContent && (provesCurrentAttempt || provesCommittedSuccess)) {
        return receipt;
    }

    if (!hasEffect && skippedOversized > 0) {
        failMaterialization(
            KB_TENANT_REPO_SYNC_CONTENT_NOT_EMBEDDABLE,
            'Tenant-repo materialization produced no ingestible chunk: every candidate was refused before the provider.',
            {skippedOversized, declaredPathCount: Array.isArray(declaredPaths) ? declaredPaths.length : null}
        );
    }

    if (!hasEffect && !provesUncommittedRetry) {
        failMaterialization(KB_TENANT_REPO_SYNC_EMPTY_MATERIALIZATION, 'Tenant-repo full materialization produced no durable positive-effect proof.');
    }

    return receipt;
}

/**
 * @summary Folds residual in-flight attempts left by a crashed sweep into `persistedRevisions`.
 *
 * Mutates `persistedRevisions` in place so callers commit the updated manifest atomically before
 * clearing the sidecar.
 *
 * @param {Object} options
 * @param {Object} options.attempts Sidecar map keyed by `<tenantId>/<repoSlug>`.
 * @param {Object} options.persistedRevisions Persisted revision map, mutated in place.
 * @param {Function} [options.writeLog] Optional structured log sink.
 * @returns {Number} Count of folded attempts.
 */
export function foldInFlightAttemptsIntoRevisions({attempts, persistedRevisions, writeLog}) {
    let folded = 0;

    for (const [repoLabel, attempt] of Object.entries(attempts)) {
        const startedMs = Number(attempt?.startedMs);

        if (!Number.isFinite(startedMs)) continue;

        const
            priorState    = persistedRevisions[repoLabel] || null,
            priorFailures = Number.isFinite(Number(attempt?.priorFailures))
                ? Number(attempt.priorFailures)
                : (priorState?.consecutiveFailures ?? 0),
            priorRecovery           = priorState?.embeddingRecovery || null,
            recoveryGrantMatches    = Boolean(priorRecovery && attempt?.recoveryEpisodeId === priorRecovery.episodeId && attempt?.recoveryGenerationId === priorRecovery.generationId),
            retainedSourceErrorCode = matchStringPattern(attempt?.priorSourceErrorCode, BOUNDED_KB_ERROR_CODE_PATTERN)
                ?? (priorState?.lastSourceErrorCode ?? null),
            foldedRecovery          = recoveryGrantMatches
                ? buildEmbeddingRecoveryEpisode({priorRecovery: {...priorRecovery, bypassConsumedAt: startedMs}, causeCode: priorRecovery.causeCode, failedAt: startedMs})
                : priorRecovery;

        persistedRevisions[repoLabel] = buildRetainedCheckpointState(priorState, startedMs, {
            lastIngestedRev    : priorState?.lastIngestedRev || null,
            consecutiveFailures: priorFailures + 1,
            lastErrorCode      : KB_TENANT_REPO_SYNC_SYNC_FAILED,
            lastSourceErrorCode: retainedSourceErrorCode,
            lastAccessCode     : priorState?.lastAccessCode ?? null,
            lastErrorAt        : startedMs,
            embeddingRecovery  : foldedRecovery
        }, {recordContractVersion: false});

        folded++;
        writeLog?.('WARN', `[TenantRepoSync] ${repoLabel} did not return from its previous attempt (started ${new Date(startedMs).toISOString()}); recording it as a failure so backoff can engage.`);
    }

    return folded;
}
