import aiConfig             from '../../mcp/server/knowledge-base/config.mjs';
import TextEmbeddingService, {
    getEmbeddingModel,
    isEmbeddingBatchYieldError
}                             from '../memory-core/TextEmbeddingService.mjs';
import mcConfig                from '../../mcp/server/memory-core/config.mjs';
import {isProviderTimeoutCode} from '../../provider/createTimeoutError.mjs';
import Base                    from 'neo.mjs/src/core/Base.mjs';
import {IMPLEMENTED_EMBEDDING_PROVIDERS, resolveEmbeddingProviderModel}
                              from '../../embeddingProviders.mjs';
import {resolveEmbeddingAdmissionBand}
                              from '../../embeddingSafeBand.mjs';
import {
    buildEmbeddingInputHeader,
    buildEmbeddingInputText
}                             from './helpers/embeddingInputFormat.mjs';
import {buildChunkRowMetadata}
                              from './helpers/chunkRowMetadata.mjs';
import {
    bytesToTokens,
    emitConsumerFriction
}                             from '../memory-core/helpers/consumerFrictionHelper.mjs';
import ChromaManager                                                   from './ChromaManager.mjs';
import crypto                                                          from 'crypto';
import fs                                                              from 'fs-extra';
import logger                                                          from '../../mcp/server/knowledge-base/logger.mjs';
import path                                                            from 'path';
import {closeBundlePayload, openBundlePayload}                         from '../shared/bundlePayload.mjs';
import DestructiveOperationGuard                                       from '../../mcp/server/shared/services/DestructiveOperationGuard.mjs';
import {KB_BULK_SYNC_HINT}                                             from './helpers/deploymentMode.mjs';
import {computeCorpusFingerprint, decideResume, selectResumableChunks} from './helpers/resumableEmbedding.mjs';
import {clearResumeState, readResumeState, writeResumeState}           from './helpers/kbEmbeddingResumeStore.mjs';
import {
    assertCapturedPromoteView,
    captureVectorPromoteView,
    recordPromoteCompletion,
    resolveVectorGenerationElectionDir
}                                                                      from '../shared/vector/generationElectionStore.mjs';
import KBRecorderService                                               from './KBRecorderService.mjs';
import kbWriteGate, {
    isKbMaintenanceInProgressError
}                                                                      from './helpers/kbWriteGate.mjs';
import {
    clearEmbeddingPoisonState,
    createEmbeddingGenerationId,
    createEmbeddingPoisonScopeId,
    readEmbeddingPoisonState,
    upsertEmbeddingPoisonEntries
}                                                                     from './helpers/kbEmbeddingPoisonStore.mjs';
import {
    EMBED_DISPOSITION,
    KB_VECTOR_EMBED_PROVIDER_CIRCUIT_OPEN,
    KB_VECTOR_EMBED_UNDELIVERABLE_AT_GEOMETRY,
    classifyEmbedDisposition,
    classifyEmbedFailureError,
    classifyEmbedResidencyDisposition,
    isAcceptedThenDiedError,
    isProviderDeathError
}                                                                     from './helpers/embedFailureClassification.mjs';

/**
 * Transient undeliverable-at-geometry evidence: consecutive single-input call-ceiling expiries per
 * chunk, plus the isolation-suspect set a multi-input request timeout leaves behind.
 *
 * Process-local ON PURPOSE: a strike is cheap, transient evidence — the durable artifact is the
 * graduated poison-store disposition, which carries its own generation-keyed invalidation. A daemon
 * restart therefore re-offers a striking chunk and it pays its strikes again: bounded extra cost,
 * never a correctness loss, and no second persistence mechanism to keep coherent with the store.
 *
 * The whole object is scoped to ONE embedding generation and replaced when the generation changes:
 * strikes proven under a 30-minute ceiling are not evidence under a 60-minute one, in either
 * direction, so a generation change resets every count and every suspicion. Within the generation:
 *
 * - `strikes` counts CONSECUTIVE timeout outcomes for requests that held EXACTLY that one chunk —
 *   the only attribution that is exact. Any dispatched non-timeout provider outcome for the chunk
 *   (success, non-timeout failure, or success followed by a storage failure — the provider half
 *   still succeeded) deletes its entry.
 * - `suspects` holds the member set of a timed-out MULTI-input request. Suspicion never graduates
 *   anything; it only forces the isolation dispatch below, where each suspect earns exact
 *   single-input evidence — an innocent neighbour embeds and clears, a monster strikes honestly.
 * - `seq`/`lastStrikeSeq` is the overlap guard: a strike increments only when its request was
 *   DISPATCHED after the previous strike was recorded, so two overlapping attempts observing one
 *   wall-clock failure window cannot combine into a "consecutive" threshold.
 *
 * @type {{generationId: String|null, strikes: Map<String, {count: Number, lastStrikeSeq: Number}>, suspects: Set<String>, seq: Number}}
 */
const undeliverableEvidence = {
    generationId: null,
    strikes     : new Map(),
    suspects    : new Set(),
    seq         : 0,
    // Death-class evidence, kept in its own map rather than folded into `strikes` because the two
    // automata differ in WHEN a strike is earned. A call-ceiling expiry is self-proving: the deadline
    // fired, and repetition is the whole evidence. A death has to establish two things first — that the
    // provider was alive, and that THIS input killed it — and where that proof comes from splits the
    // automaton in two:
    //
    // - **Accepted-then-died** (`isAcceptedThenDiedError`: reset / EPIPE / socket-end). The failure code
    //   is itself the liveness proof, since those require an established connection, so the pair is
    //   complete at failure time: the strike is earned IMMEDIATELY and graduates in the same step. No
    //   later success is waited for — once the suspect is the only chunk left, no later dispatch happens,
    //   so a success-gated rule would be unreachable exactly when it is needed.
    // - **Refused** (the provider was already down). That says nothing about this input, so it is
    //   recorded PENDING and becomes a strike only once a later dispatch succeeds. One pending
    //   observation at a time: a second refusal while the first is unconfirmed is the same unproven
    //   fact, not a second strike.
    //
    // Sharing one map with `strikes` would have made the threshold read a mixture of proven and
    // unproven observations. Entry shape: `{strikes, pendingSeq, tokenEstimate, recoveredTokenEstimate,
    // failureCode}`, where a null `pendingSeq` means "nothing awaiting confirmation".
    deaths      : new Map()
};

/**
 * @summary Returns the transient evidence state for one embedding generation, resetting on change.
 * @param {String} generationId Hashed embedding-generation coordinates.
 * @returns {Object} The module-level `undeliverableEvidence` state, scoped to `generationId`.
 */
function resolveUndeliverableEvidence(generationId) {
    if (undeliverableEvidence.generationId !== generationId) {
        undeliverableEvidence.generationId = generationId;
        undeliverableEvidence.strikes.clear();
        undeliverableEvidence.suspects.clear();
        // Deaths reset with the rest. A pending death is evidence about ONE geometry — this input
        // killed the provider at THIS context width and batch shape — so carrying it across a
        // generation change would let a strike earned under repaired coordinates fence a chunk the
        // repair may have made deliverable. Every other map here clears for that reason; omitting
        // this one made the death automaton the single piece of state that outlived its own
        // authority coordinate.
        undeliverableEvidence.deaths.clear();
        undeliverableEvidence.seq = 0;
    }

    return undeliverableEvidence
}

/**
 * @summary Resolves which dispatched chunks were inside the failed provider request, plus conservative members and single suspect.
 *
 * A logical KB chunk and a provider request are DIFFERENT attribution units whenever the transport
 * batches more than one text per request: a request failure names the request, never a member. Two
 * sources of exactness exist, in precedence order:
 *
 * 1. A single-chunk dispatch (`batchToEmbed.length === 1`) — the request can only have held that
 *    input, whatever the transport (this is also the only exactness the native-ollama batch, which
 *    posts one opaque multi-input request, can ever offer).
 * 2. The producer span (`failedTextOffset`/`failedTextCount`) the OpenAI-compatible transport stamps
 *    on every request failure — attempt-scoped indices into what was sent, translated here into the
 *    post-carry-shrink coordinates of `batchToEmbed`.
 *
 * When neither source resolves an exact slice, `members` falls back to `batchToEmbed` (suspicion at
 * worst) and `suspect` stays `null` (never a strike).
 *
 * @param {Object} options
 * @param {*} options.error The provider failure, possibly producer-decorated.
 * @param {Object[]} options.batchToEmbed The dispatched chunks, after any carry shrink.
 * @param {String[]} options.textsToEmbed Dispatched input strings aligned positionally with `batchToEmbed`.
 * @param {Number} [options.persistedCount=0] How many leading chunks the carry shrink removed.
 * @returns {{members: Object[], suspect: Object|null, suspectTokens: Number}}
 */
function resolveFailedRequestScope({error, batchToEmbed, textsToEmbed, persistedCount = 0}) {
    let chunks = [];

    if (batchToEmbed.length === 1) {
        chunks = [batchToEmbed[0]];
    } else if (Number.isInteger(error?.failedTextOffset) && Number.isInteger(error?.failedTextCount) && error.failedTextCount > 0) {
        const start = error.failedTextOffset - persistedCount;

        if (start >= 0 && start + error.failedTextCount <= batchToEmbed.length) {
            chunks = batchToEmbed.slice(start, start + error.failedTextCount);
        }
    }

    const suspect = chunks.length === 1 ? chunks[0] : null;

    return {
        members      : chunks.length > 0 ? chunks : batchToEmbed,
        suspect,
        suspectTokens: suspect ? bytesToTokens(Buffer.byteLength(textsToEmbed[batchToEmbed.indexOf(suspect)] || '', 'utf8')) : 0
    }
}

/**
 * @summary Clears transient undeliverable-at-geometry evidence for chunks with a successful provider outcome.
 * @param {Object} evidence Module-level undeliverable evidence state.
 * @param {Object[]} chunks Chunks covered by the provider success.
 * @returns {void}
 */
function resetUndeliverableEvidence(evidence, chunks) {
    for (const chunk of chunks) {
        evidence.strikes.delete(chunk.id);
        evidence.suspects.delete(chunk.id);
        evidence.deaths.delete(chunk.id);
    }
}

/**
 * @summary Upserts embedded chunk rows through the KB write-admission gate with canonical metadata serialization.
 * @param {Object} options
 * @param {Object} options.writeGate Active KB write-admission gate.
 * @param {String} options.operation Write-gate operation label.
 * @param {Object} options.collection Target Chroma collection.
 * @param {Object[]} options.chunks Tenant-stamped chunks aligned positionally with `embeddings`.
 * @param {Array<Array<Number>>} options.embeddings Provider embedding vectors.
 * @returns {Promise<void>}
 */
function upsertChunkRows({writeGate, operation, collection, chunks, embeddings}) {
    return writeGate.runWrite(operation, () => collection.upsert({
        ids      : chunks.map(chunk => chunk.id),
        embeddings,
        metadatas: chunks.map(buildChunkRowMetadata)
    }))
}

/**
 * @summary Persists one undeliverable-at-geometry poison disposition once attempts reach threshold, fail-open on write error.
 * @param {Object} options
 * @param {Function} options.onPoisonEntries Durable poison-state writer.
 * @param {Object} options.evidence Module-level undeliverable evidence state.
 * @param {Map} options.evidenceMap Transient strike or death map to clear on persistence.
 * @param {String} options.chunkId Chunk identifier being fenced.
 * @param {Number} options.attempts Recorded consecutive strikes for `chunkId`.
 * @param {Number} options.threshold Graduation threshold (`undeliverableTimeoutStrikes`).
 * @param {String} options.warningMessage Graduation warning emitted once persisted.
 * @returns {Promise<Boolean>} True when durably persisted; false below threshold or on fail-open write error.
 */
async function persistUndeliverableDisposition({onPoisonEntries, evidence, evidenceMap, chunkId, attempts, threshold, warningMessage}) {
    if (attempts < threshold || typeof onPoisonEntries !== 'function') {
        return false
    }

    try {
        await onPoisonEntries([{chunkId, reasonCode: KB_VECTOR_EMBED_UNDELIVERABLE_AT_GEOMETRY}]);
        evidenceMap.delete(chunkId);
        evidence.suspects.delete(chunkId);
        logger.warn(warningMessage);
        return true
    } catch (persistError) {
        // Fail-open: a disposition that cannot persist must not suppress provider work — the chunk
        // stays offered and its transient evidence remains counted.
        logger.warn(`[VectorService] Could not persist the undeliverable disposition for chunk ${chunkId} (${persistError.message}); the chunk remains offered.`);
        return false
    }
}

const TENANT_GUARDED_FIELDS  = ['tenantId', 'repoSlug', 'visibility', 'originAgentIdentity', 'tenantConfigVersion', 'ingestedAt'];
const STALE_STRATEGIES       = Object.freeze(new Set(['delete-upfront', 'shadow-swap']));
const STALE_STRATEGY_SKIP    = 'skip';
const EXTRACTION_IDENTITY_RE = /^[a-f0-9]{64}$/u;

/**
 * @summary Shallow-clones durable poison entry receipts so callers cannot mutate shared state.
 * @param {Object[]} [entries=[]] Poison entry receipts.
 * @returns {Object[]}
 */
const clonePoisonEntries = (entries = []) => entries.map(entry => ({...entry}));
/**
 * Family prefix for the embedding input-strategy coordinate.
 *
 * Deliberately still a literal, and deliberately no longer the whole value. It bumps when the input
 * strategy changes *shape* — a different splitting algorithm, a different estimate space — which no
 * measurement can infer. What it must NOT carry is the band, because the band moves without anyone
 * editing this file, and that is the case the generation exists to notice.
 * @type {String}
 * @protected
 */
const EMBEDDING_POISON_STRATEGY_FAMILY = 'kb-embedding-input-v1';

/**
 * Derives the input-strategy coordinate from the resolved admission band.
 *
 * **This value used to be `EMBEDDING_POISON_STRATEGY_FAMILY` alone, and that was the defect.**
 * `resolveEmbeddingPoisonGeneration`'s contract is that "a provider, model, vector-schema, or
 * input-strategy change invalidates prior poison evidence", and `createVectorGenerationIdentity`
 * guarantees any coordinate change yields a new generation id. The plumbing was complete and this one
 * coordinate was frozen — so the commonest repair, moving the admission band, changed nothing the
 * fence could see. A chunk fenced as undeliverable at a 28,672-token band stayed fenced after the
 * band was corrected to the engine's actual slot, because nothing told the fence the band had moved.
 *
 * Both numbers are carried, and neither is redundant: `admissionCeilingTokens` moves when a ceiling
 * leaf changes, `estimateBandTokens` additionally moves when
 * {@link EMBEDDING_TOKEN_ESTIMATE_DRIFT_FACTOR} does. A drift-factor change leaves the ceiling
 * identical and is exactly as capable of making a fenced chunk deliverable.
 *
 * **An unresolvable band is a stable coordinate, not a churning one.** A configuration with no usable
 * ceiling cannot characterise its own input strategy, so it gets one marker rather than a new
 * generation per call — and the transition *out* of that state is a real repair, which invalidates
 * evidence exactly as it should.
 *
 * @summary Input-strategy coordinate: the strategy family plus the band it is currently applying.
 * @param {Object} guardrail From {@link VectorService#resolveEmbeddingGuardrail}.
 * @returns {String}
 * @protected
 */
function resolveEmbeddingInputStrategyVersion(guardrail) {
    const {resolved, admissionCeilingTokens, estimateBandTokens} = resolveEmbeddingAdmissionBand(guardrail);

    return resolved
        ? `${EMBEDDING_POISON_STRATEGY_FAMILY}:band-${admissionCeilingTokens}-est-${estimateBandTokens}`
        : `${EMBEDDING_POISON_STRATEGY_FAMILY}:band-unresolved`
}

/**
 * @summary Resolves the authoritative tenant-isolation config surface from a KB config object.
 *
 * The portable nested tenant-shape (`config.knowledgeBase.*`) carries tenant fields when supplied by a
 * shared config surface. Tier-1's `knowledgeBase` leaf (KB OPS config: alerting / reconciliation / GC)
 * is inherited via the realm chain and is NOT a tenant-shape — so a naked `?? config` would wrongly
 * select it and read tenant fields as `undefined`. Prefer the nested object only when it exposes at
 * least one tenant field; otherwise fall through to the flat top-level config.
 *
 * @param {Object} [config=aiConfig] Knowledge Base config object or fixture.
 * @returns {Object} Tenant-isolation configuration surface.
 */
export function resolveTenantIsolationConfig(config = aiConfig) {
    const nested         = config?.knowledgeBase;
    const hasTenantShape = nested != null && (
        nested.defaultTenantId    !== undefined ||
        nested.defaultRepoSlug    !== undefined ||
        nested.defaultVisibility  !== undefined ||
        nested.spoofRejectionMode !== undefined
    );
    return hasTenantShape ? nested : config;
}

/**
 * @summary Manages vector database operations including embedding generation and storage.
 *
 * This service encapsulates all interactions with the vector database (ChromaDB) and the
 * embedding provider (Google Generative AI). It is responsible for the "Load" phase of the
 * ETL pipeline, taking structured knowledge chunks and ensuring they are correctly
 * vectorized and stored.
 *
 * **Helper Role:**
 * This service is primarily a helper for `DatabaseService` and is not intended to be
 * directly exposed as MCP tools. Its methods are invoked by `DatabaseService` as part
 * of higher-level orchestration workflows.
 *
 * ### Key Responsibilities:
 * 1.  **Embedding Generation:** Interacts with the Google Generative AI API to generate
 *     text embeddings for knowledge chunks.
 * 2.  **Vector Storage:** Manages the ChromaDB collection, including upserting new/changed
 *     documents and removing stale ones.
 * 3.  **Data Enrichment:** Pre-calculates class inheritance chains to improve query context.
 * 4.  **Diffing:** Optimizes API usage by only processing chunks that have changed since
 *     the last run.
 *
 * @class Neo.ai.services.knowledge-base.VectorService
 * @extends Neo.core.Base
 * @singleton
 */
class VectorService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.knowledge-base.VectorService'
         * @protected
         */
        className: 'Neo.ai.services.knowledge-base.VectorService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * @member {Object} writeGate=kbWriteGate
         * @summary Shared Knowledge Base Chroma write-admission gate. Injectable for tests.
         */
        writeGate: kbWriteGate
    }

    /**
     * Permanently deletes the knowledge base collection.
     * @param {Object}       [options]
     * @param {String|Object} [options.confirmation] Explicit production confirmation token.
     * @returns {Promise<object>} A promise that resolves to a success message.
     */
    async deleteCollection({confirmation} = {}) {
        const collectionName = aiConfig.collectionName;
        let   message        = `Knowledge base collection '${collectionName}' deleted successfully.`;

        try {
            await DestructiveOperationGuard.assertDestructiveTargetAllowed({
                operation: 'knowledge-base.chroma.delete',
                subsystem: 'knowledge-base',
                mode     : 'delete',
                target   : {
                    collectionName,
                    chroma  : {host: aiConfig.engines.chroma.host, port: aiConfig.engines.chroma.port, path: aiConfig.engines.chroma.dataDir},
                    path    : aiConfig.engines.chroma.dataDir,
                    repoRoot: aiConfig.neoRootDir
                },
                confirmation
            });

            // Route through ChromaManager.deleteCollection so the canonical-name guard applies.
            // Forward the operator confirmation so the canonical-name guard accepts it.
            await this.writeGate.runWrite('delete-collection', () => ChromaManager.deleteCollection({name: collectionName, confirmation}));
            ChromaManager.invalidateKnowledgeBaseCollectionCache();
        } catch (error) {
            if (!error.message.includes(`Collection ${collectionName} does not exist.`)) throw error;
            message = `Knowledge base collection '${collectionName}' did not exist. No action taken.`;
        }

        logger.log(message);
        return {message};
    }

    /**
     * Returns the tenant-isolation config surface.
     *
     * The Knowledge Base server config can expose tenant fields directly or through the
     * portable `aiConfig.knowledgeBase.*` shape used by shared AI config surfaces.
     * Supporting both keeps this write boundary stable across ingestion API variants.
     *
     * @returns {Object} Tenant-isolation configuration object.
     */
    getTenantIsolationConfig() {
        return resolveTenantIsolationConfig(aiConfig);
    }

    /**
     * Resolves the authoritative tenant tuple used for KB write-side stamping.
     *
     * The tuple is server-derived: external ingestion callers pass already-authenticated
     * context here, while Neo's default local sync falls back to the shared curated corpus.
     *
     * @param {Object} [tenantContext] Server-derived tenant context.
     * @param {String} [tenantContext.tenantId] Tenant identifier.
     * @param {String} [tenantContext.repoSlug] Repository slug within the tenant.
     * @param {String} [tenantContext.visibility] Visibility scope for read-side filtering.
     * @param {String} [tenantContext.originAgentIdentity] Authenticated agent identity.
     * @param {Number} [tenantContext.configVersion] Active `KnowledgeBaseTenantConfig` version;
     *                                               stamped onto chunk metadata as `tenantConfigVersion`.
     * `ingestedAt` (epoch ms, server-stamped via `Date.now()`) is added unconditionally —
     * the retention / GC / reconciliation timestamp. It marks when the chunk row is
     * **actually embedded / upserted**: `embed()`'s zero-change fast path skips an unchanged
     * same-content re-push, so that chunk keeps its prior `ingestedAt` (a content change
     * yields a *new* chunk row — new content-hash ID — with its own fresh `ingestedAt`).
     * It is purely server-derived (never client-authored), so it is also a
     * `TENANT_GUARDED_FIELDS` member. Consumers MUST treat a missing `ingestedAt` as
     * unknown-age and fail-safe — never expire or action a chunk with no timestamp.
     * @returns {{tenantId: String, repoSlug: String, visibility: String, tenantConfigVersion: Number, ingestedAt: Number, originAgentIdentity: String|undefined}}
     */
    resolveTenantStamp(tenantContext = {}) {
        const config = this.getTenantIsolationConfig();
        const stamp  = {
            tenantId           : tenantContext.tenantId ?? config.defaultTenantId,
            repoSlug           : tenantContext.repoSlug ?? config.defaultRepoSlug,
            visibility         : tenantContext.visibility ?? config.defaultVisibility,
            tenantConfigVersion: tenantContext.configVersion ?? 0,
            ingestedAt         : Date.now()
        };

        if (tenantContext.originAgentIdentity) stamp.originAgentIdentity = tenantContext.originAgentIdentity;
        if (typeof tenantContext.ownedRootKind === 'string' && tenantContext.ownedRootKind) stamp.rootKind = tenantContext.ownedRootKind;

        return stamp;
    }

    /**
     * Creates the tenant-aware storage ID for a parsed chunk.
     *
     * `chunk.hash` remains the content fingerprint, while the Chroma ID binds that
     * fingerprint to the authoritative `{tenantId, repoSlug}` (and optional `rootKind`)
     * tuple so tenants and disjoint write scopes cannot collide.
     *
     * @param {Object} chunk Parsed knowledge chunk.
     * @param {Object} stamp Authoritative tenant stamp.
     * @returns {String} SHA-256 tenant-aware chunk ID.
     */
    createTenantAwareChunkId(chunk, stamp) {
        const identityString = JSON.stringify({
            tenantId: stamp.tenantId,
            repoSlug: stamp.repoSlug,
            ...(stamp.rootKind ? {rootKind: stamp.rootKind} : {}),
            hash  : chunk.hash,
            type  : chunk.type,
            name  : chunk.name,
            source: chunk.source
        });

        return crypto.createHash('sha256').update(identityString).digest('hex');
    }

    /**
     * @summary Builds the metadata filter naming the corpus one embed call owns.
     *
     * Every chunk a single `embed()` call writes carries the same `{tenantId, repoSlug}`
     * (and optional `rootKind`) stamp, so this tuple is the exact boundary of that call's
     * authority. Stale-id gathering filters on it so an embed cannot delete another tenant,
     * repository, or disjoint internal projection scope.
     *
     * @param {Object} stamp Resolved tenant stamp.
     * @param {String} stamp.tenantId Authoritative tenant id.
     * @param {String} stamp.repoSlug Authoritative repo slug.
     * @param {String} [stamp.rootKind] Optional authoritative rootKind scoping internal projections.
     * @returns {Object} Chroma `where` filter selecting only this corpus.
     */
    buildOwnedScopeFilter({tenantId, repoSlug, rootKind} = {}) {
        return {$and: [
            {tenantId: {$eq: tenantId}},
            {repoSlug: {$eq: repoSlug}},
            ...(typeof rootKind === 'string' && rootKind ? [{rootKind: {$eq: rootKind}}] : [])
        ]};
    }

    /**
     * Rejects or logs client-supplied identity fields that conflict with server context.
     *
     * @param {Object} chunk Parsed knowledge chunk.
     * @param {Object} stamp Authoritative tenant stamp.
     * @param {String} chunkId Tenant-aware chunk ID for diagnostics.
     * @returns {void}
     */
    validateTenantStamp(chunk, stamp, chunkId) {
        const mode = this.getTenantIsolationConfig().spoofRejectionMode ?? 'overwrite';

        for (const field of stamp.rootKind ? [...TENANT_GUARDED_FIELDS, 'rootKind'] : TENANT_GUARDED_FIELDS) {
            if (!Object.prototype.hasOwnProperty.call(chunk, field) || chunk[field] === stamp[field]) {
                continue;
            }

            const warning = {
                field,
                chunkId,
                clientValue        : chunk[field],
                serverValue        : stamp[field] ?? null,
                tenantId           : stamp.tenantId,
                repoSlug           : stamp.repoSlug,
                originAgentIdentity: stamp.originAgentIdentity ?? null
            };

            if (mode === 'reject') {
                throw Object.assign(
                    new Error(`KB_TENANT_SPOOF_REJECTED: client-supplied ${field} does not match the server-derived value.`),
                    {code: 'KB_TENANT_SPOOF_REJECTED', details: warning}
                );
            }

            logger.warn('[VectorService] Overwriting client-supplied tenant metadata field.', warning);
        }
    }

    /**
     * Applies authoritative tenant metadata before diffing or upserting.
     *
     * @param {Object} chunk Parsed knowledge chunk.
     * @param {Object} stamp Authoritative tenant stamp.
     * @returns {Object} Stamped chunk with tenant-aware `id` and `hash`.
     */
    applyTenantStamp(chunk, stamp) {
        const chunkId = this.createTenantAwareChunkId(chunk, stamp);

        this.validateTenantStamp(chunk, stamp, chunkId);

        const stampedChunk = {
            ...chunk,
            ...stamp,
            hash: chunkId,
            id  : chunkId
        };

        if (!stamp.originAgentIdentity) {
            delete stampedChunk.originAgentIdentity;
        }

        return stampedChunk;
    }

    /**
     * Resolves the stale-data handling strategy while preserving the legacy
     * `deleteStale: false` incremental-ingestion contract.
     *
     * @param {Object}  options
     * @param {String} [options.staleStrategy] Explicit stale strategy.
     * @param {Boolean} [options.deleteStale]  Legacy boolean stale-deletion flag.
     * @returns {String} Resolved strategy: `delete-upfront`, `shadow-swap`, or internal `skip`.
     * @throws {Error} When the explicit stale strategy is unsupported.
     */
    resolveStaleStrategy({staleStrategy, deleteStale = true} = {}) {
        if (staleStrategy) {
            if (!STALE_STRATEGIES.has(staleStrategy)) {
                throw new Error(`Unsupported staleStrategy '${staleStrategy}'. Expected one of: ${Array.from(STALE_STRATEGIES).join(', ')}.`);
            }
            return staleStrategy;
        }

        return deleteStale ? 'delete-upfront' : STALE_STRATEGY_SKIP;
    }

    /**
     * Resolves the embedding-model guardrail consulted before provider invocation.
     *
     * The band is provider-independent, so the guard measures EVERY provider — `recognized`
     * is a diagnostic flag for skip receipts, never a licence to skip the measurement.
     *
     * @returns {{recognized: Boolean, contextLimitTokens: Number, safeProcessingLimitTokens: Number, model: String}}
     */
    resolveEmbeddingGuardrail() {
        const embeddingProvider = mcConfig.embeddingProvider;

        return {
            recognized               : IMPLEMENTED_EMBEDDING_PROVIDERS.includes(embeddingProvider),
            contextLimitTokens       : Number(aiConfig.localModels.embedding.contextLimitTokens),
            safeProcessingLimitTokens: Number(aiConfig.localModels.embedding.safeProcessingLimitTokens),
            model                    : resolveEmbeddingProviderModel({embeddingProvider, aiConfig})
        };
    }

    /**
     * @summary Resolves the exact embedding-generation coordinate used by the poison retry fence.
     *
     * Provider selection and transport timeout enforcement remain owned by `TextEmbeddingService`,
     * which reads `mcConfig.embeddingProvider`, `mcConfig.ollama.embeddingTimeoutMs`, and
     * `mcConfig.openAiCompatible.batchEmbeddingTimeoutMs` at call time. Reading those leaves directly
     * from `mcConfig` here ensures the poison generation records the exact ceiling `TextEmbeddingService`
     * enforces rather than a KB-tree copy that could diverge under an overlay, so a provider, model,
     * vector-schema, call-ceiling, or input-strategy change invalidates prior poison evidence instead
     * of silently suppressing work under a new route.
     *
     * @returns {{provider: String, model: String, vectorDimension: Number, strategyVersion: String}}
     */
    resolveEmbeddingPoisonGeneration() {
        const provider = mcConfig.embeddingProvider;

        return {
            provider,
            model          : getEmbeddingModel(provider),
            vectorDimension: Number(aiConfig.vectorDimension),
            // The effective per-call ceiling is part of the evidence conditions: an
            // undeliverable-at-geometry disposition proven under a 30-minute ceiling is void under a
            // 60-minute one. Folding it into the generation invalidates ALL suppression evidence on a
            // ceiling change — including content-poison, which then costs one isolation re-proof
            // cycle. Correctness over thrift: stale suppression silently withholds documents.
            embedCallCeilingMs: provider === 'ollama'
                ? Number(mcConfig.ollama.embeddingTimeoutMs)
                : Number(mcConfig.openAiCompatible.batchEmbeddingTimeoutMs),
            // Derived from the resolved admission band rather than a literal, so the commonest repair
            // — moving the band — is a change this generation can see. See
            // {@link resolveEmbeddingInputStrategyVersion} for why a frozen value silently outlived
            // every band correction that would have released the chunks it was fencing.
            strategyVersion: resolveEmbeddingInputStrategyVersion(this.resolveEmbeddingGuardrail())
        }
    }

    /**
     * @summary Resolves one tenant/repository poison scope and active generation hash.
     * @param {Object} tenantStamp Server-derived tenant/repository stamp.
     * @returns {{scopeId: String, generationId: String}}
     */
    resolveEmbeddingPoisonCoordinates(tenantStamp) {
        return {
            scopeId: createEmbeddingPoisonScopeId({
                tenantId: tenantStamp.tenantId,
                repoSlug: tenantStamp.repoSlug
            }),
            generationId: createEmbeddingGenerationId(this.resolveEmbeddingPoisonGeneration())
        }
    }

    /**
     * @summary Service-facing view of the provider-input header contract.
     *
     * The format itself is owned by `helpers/embeddingInputFormat.mjs`, which is the single authority
     * every consumer reads — this service, the ingestion guardrail, and the byte-budget planner below.
     * The method is retained as a call site rather than a definition so callers and specs keep one
     * entry point while the contract has one home.
     *
     * @param {Object} chunk Parsed knowledge chunk.
     * @returns {String} The header, including its trailing newline.
     */
    buildEmbeddingInputHeader(chunk) {
        return buildEmbeddingInputHeader(chunk);
    }

    /**
     * Builds the provider input string used by the embedding guardrail and provider call.
     *
     * @param {Object} chunk Parsed knowledge chunk.
     * @returns {String} Provider input text.
     */
    buildEmbeddingInputText(chunk) {
        return buildEmbeddingInputText(chunk);
    }

    /**
     * Expands recoverable over-budget text chunks before tenant stamping and diffing.
     *
     * The final `embedChunks()` guardrail still refuses any chunk that remains too large;
     * this pass only prevents the full-corpus sync route from losing split-safe source
     * files before they ever become Chroma rows.
     *
     * @param {Object[]} chunks Raw parsed knowledge chunks read from JSONL.
     * @returns {Object[]} Original chunks plus deterministic split children.
     */
    expandOversizedEmbeddingChunks(chunks) {
        const guardrail = this.resolveEmbeddingGuardrail(),
              expanded  = [];

        for (const chunk of chunks) {
            const evaluation = this.measureEmbeddingInput({text: this.buildEmbeddingInputText(chunk), guardrail});

            // Keep within-budget chunks whole; unmeasurable inputs (unresolvable band) also stay whole
            // because they cannot be split-planned and the pre-invocation boundary refuses them explicitly.
            if (!evaluation.skip || evaluation.measured === false) {
                expanded.push(chunk);
                continue;
            }

            expanded.push(...this.splitOversizedEmbeddingChunk({chunk, guardrail}));
        }

        return expanded;
    }

    /**
     * Creates a deterministic pre-tenant split hash for a full-sync child chunk.
     *
     * @param {Object} options
     * @param {Object} options.chunk     Source chunk before splitting.
     * @param {String} options.content   Split content slice.
     * @param {Number} options.index     Zero-based split index.
     * @param {Number} options.total     Total split count.
     * @param {Number} options.charStart Character offset where the split starts.
     * @param {Number} options.charEnd   Character offset where the split ends.
     * @returns {String} Stable SHA-256 hash.
     */
    createSplitChunkHash({chunk, content, index, total, charStart, charEnd}) {
        const identityString = JSON.stringify({
            parentHash             : chunk.hash,
            type                   : chunk.type,
            kind                   : chunk.kind,
            name                   : chunk.name,
            source                 : chunk.source,
            content,
            oversizedSplitIndex    : index,
            oversizedSplitTotal    : total,
            oversizedSplitCharStart: charStart,
            oversizedSplitCharEnd  : charEnd
        });

        return crypto.createHash('sha256').update(identityString).digest('hex');
    }

    /**
     * Splits a recoverable over-budget text chunk into deterministic sub-chunks.
     *
     * @param {Object} options
     * @param {Object} options.chunk     Source chunk before tenant stamping.
     * @param {Object} options.guardrail Resolved embedding guardrail.
     * @param {Function} [options.createHash] Optional caller-specific split hash function.
     * @returns {Object[]} Either split children or the original chunk.
     */
    splitOversizedEmbeddingChunk({chunk, guardrail, createHash}) {
        const content = chunk.content || chunk.description;

        if (typeof content !== 'string' || content.length === 0) {
            return [chunk];
        }

        // The SAME band the detection uses. Cutting to a different one than `measureEmbeddingInput`
        // measured against would either leave parts still over the ceiling (silent re-refusal) or
        // shred them finer than needed; one resolver keeps the two halves from drifting apart again.
        const {resolved, estimateBandTokens} = resolveEmbeddingAdmissionBand(guardrail);

        // An unresolvable band cannot plan a split, and falling back to a declared-but-invalid
        // configuration's sibling ceiling would cut against the very band this path exists to stop
        // trusting. Whole is the only honest output: the callers' unmeasurable branches, and the
        // pre-invocation boundary behind them, refuse it with a reason attached.
        if (!resolved) {
            return [chunk];
        }

        const maxInputBytes = Math.max(1, estimateBandTokens * 3),
              // MEASURED from the header the provider will receive, never a restatement of its format.
              // A planner that carries its own copy budgets against a string that may not be the one
              // sent, and the two cannot be kept in step by review.
              prefixBytes     = Buffer.byteLength(buildEmbeddingInputHeader(chunk), 'utf8'),
              maxContentBytes = Math.max(1, maxInputBytes - prefixBytes - 128),
              parts           = this.splitTextByByteBudget(content, maxContentBytes);

        if (parts.length <= 1) {
            return [chunk];
        }

        let charStart = 0;

        return parts.map((part, index) => {
            const charEnd = charStart + part.length,
                  child   = {
                      ...chunk,
                      content    : part,
                      description: part,
                      name       : `${chunk.name} [part ${index + 1}/${parts.length}]`,
                      hashInputs : Array.from(new Set([
                          ...(chunk.hashInputs || []),
                          'oversizedSplitIndex',
                          'oversizedSplitTotal',
                          'oversizedSplitCharStart',
                          'oversizedSplitCharEnd'
                      ])),
                      oversizedSplit         : true,
                      oversizedSplitIndex    : index,
                      oversizedSplitTotal    : parts.length,
                      oversizedSplitCharStart: charStart,
                      oversizedSplitCharEnd  : charEnd
                  };

            child.hash = child.id = createHash
                ? createHash(child)
                : this.createSplitChunkHash({
                    chunk,
                    content: part,
                    index,
                    total  : parts.length,
                    charStart,
                    charEnd
                });
            charStart = charEnd;
            return child;
        });
    }

    /**
     * @summary Splits text on stable line boundaries, falling back to code-point slices for huge lines.
     *
     * Delegates linear UTF-8 byte-budget packing to `splitLongStringByByteBudget` so both split
     * seams share one accumulator and remain self-contained for AST-extracted unit specs.
     *
     * @param {String} text Source text.
     * @param {Number} maxBytes Maximum byte size per returned part.
     * @returns {String[]} Split text parts.
     */
    splitTextByByteBudget(text, maxBytes) {
        if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
            return [text];
        }

        return this.splitLongStringByByteBudget(
            text.match(/[^\n]*\n?|[^\n]+$/g).filter(Boolean),
            maxBytes,
            line => this.splitLongStringByByteBudget(line, maxBytes)
        ).filter(part => part.length > 0);
    }

    /**
     * @summary Linearly packs UTF-8 units (code points of a string, or lines with an oversized-unit splitter) within `maxBytes`.
     *
     * Iterating a string with `for..of` preserves JavaScript surrogate pairs verbatim and measures
     * each unit's UTF-8 byte length exactly once.
     *
     * @param {Iterable<String>} value Source string (iterated by code point) or pre-split string units.
     * @param {Number} maxBytes Maximum byte size per part.
     * @param {Function} [onOversized] Optional splitter for a single unit exceeding `maxBytes`.
     * @returns {String[]} Split text parts.
     */
    splitLongStringByByteBudget(value, maxBytes, onOversized) {
        const parts   = [];
        let   current = [],
              bytes   = 0;

        const flush = () => {
            if (current.length === 0) return;

            parts.push(current.join(''));
            current = [];
            bytes   = 0
        };

        for (const unit of value) {
            const unitBytes = Buffer.byteLength(unit, 'utf8');

            if (typeof onOversized === 'function' && unitBytes > maxBytes) {
                flush();
                parts.push(...onOversized(unit));
                continue
            }

            if (current.length > 0 && bytes + unitBytes > maxBytes) {
                flush()
            }

            current.push(unit);
            bytes += unitBytes
        }

        flush();
        return parts;
    }

    /**
     * Measures provider input size without recording a final refusal diagnostic.
     *
     * Measurement is unconditional: no provider recognition check may wave an input through
     * unmeasured. The one unmeasurable case — a band that does not resolve to a positive
     * finite number — refuses (`skip: true`) and says so (`measured: false`), because
     * "cannot check" must never read as "checked, tiny".
     *
     * The band is {@link resolveEmbeddingAdmissionBand}'s, not the safe-processing leaf directly:
     * admission is governed by the SMALLER of the engine's per-slot ceiling and the safe band, and
     * compared in estimate space. Reading `safeProcessingLimitTokens` here alone let a deployment
     * running a narrower slot admit inputs its own engine refused.
     *
     * @param {Object} options
     * @param {String} options.text Provider input text.
     * @param {Object} options.guardrail Resolved embedding guardrail.
     * @returns {{skip: Boolean, measured: Boolean, inputBytes: Number, inputTokensEstimate: Number, estimateBandTokens: Number|null, admissionCeilingTokens: Number|null}}
     */
    measureEmbeddingInput({text, guardrail}) {
        const inputBytes                                             = Buffer.byteLength(text || '', 'utf8'),
              inputTokensEstimate                                    = bytesToTokens(inputBytes),
              {resolved, admissionCeilingTokens, estimateBandTokens} = resolveEmbeddingAdmissionBand(guardrail);

        return {
            skip                  : !resolved || inputTokensEstimate > estimateBandTokens,
            measured              : Boolean(resolved),
            inputBytes,
            inputTokensEstimate,
            estimateBandTokens    : resolved ? estimateBandTokens     : null,
            admissionCeilingTokens: resolved ? admissionCeilingTokens : null
        };
    }

    /**
     * Emits a bounded, non-secret friction record for an over-budget embedding input.
     *
     * @param {Object} options
     * @param {Object} options.chunk Tenant-stamped chunk.
     * @param {String} options.text Provider input text.
     * @param {Object} options.guardrail Resolved embedding guardrail.
     * @returns {{skip: Boolean, measured: Boolean, inputBytes: Number, inputTokensEstimate: Number}}
     */
    evaluateEmbeddingInput({chunk, text, guardrail}) {
        const evaluation = this.measureEmbeddingInput({text, guardrail});

        if (!evaluation.skip) return evaluation;

        const {inputBytes, inputTokensEstimate, estimateBandTokens, admissionCeilingTokens} = evaluation;

        const limits = {
            inputBytes,
            inputTokensEstimate,
            contextLimitTokens       : guardrail.contextLimitTokens,
            safeProcessingLimitTokens: guardrail.safeProcessingLimitTokens
        };

        emitConsumerFriction({
            ...limits,
            assetRef      : chunk.id || chunk.source || chunk.name || 'kb-chunk',
            consumer      : 'VectorService.embedChunks',
            model         : guardrail.model,
            symptom       : 'size-precheck-skip',
            emissionPoint : 'pre-invocation',
            suggestionKind: 'split-document',
            // The figures the decision actually used, beside the two leaves it derived them from.
            // Without these a reader sees an input under both declared ceilings and a refusal, and
            // has to re-derive the drift factor to understand why.
            admissionCeilingTokens,
            estimateBandTokens,
            serviceDomain: 'other',
            note         : evaluation.measured === false
                ? 'Embedding safe-processing band is unresolvable; refusing to send an unmeasured input.'
                : 'KB embedding input exceeds safe processing band; split or reduce the source chunk before embedding.'
        });

        logger.warn('[VectorService] Skipping over-budget embedding chunk before provider invocation.', {
            ...limits,
            chunkId : chunk.id,
            tenantId: chunk.tenantId,
            repoSlug: chunk.repoSlug,
            source  : chunk.source
        });

        return {...evaluation, skip: true};
    }

    /**
     * @summary Whether an embedding failure forbids poison isolation.
     *
     * These terminals say nothing about content. A timeout may leave provider work running, an
     * abort/circuit refusal deliberately ended admission, a cooperative yield transfers the lane,
     * and a dead provider answered nothing at all. None may trigger exploratory provider calls.
     *
     * **Why provider death is here even though the isolation walk already pairs its evidence.**
     * The fresh control at the decision boundary below proves the provider was alive
     * *immediately before* the suspect was dispatched — which is exactly the trace a chunk that
     * KILLS the provider leaves behind. So the strongest exculpatory check available convicts the
     * one input it should exonerate, and the surrounding contract's abort-rather-than-quarantine
     * promise covers the remainder while the trigger is quarantined anyway. Without this term a
     * poison entry is written whose own `reasonCode` names a socket failure. Death is evidence
     * about deliverability at the current geometry, which is `undeliverableEvidence`'s domain,
     * never a content verdict.
     *
     * @param {*} error Provider failure.
     * @param {AbortSignal} [signal] Active run signal.
     * @returns {Boolean}
     */
    isPoisonIsolationForbidden(error, signal) {
        if (signal?.aborted === true) return true;

        // Outside the walk below, deliberately: `isProviderDeathError` runs its own bounded
        // cause-chain classification, so calling it per depth would re-walk the same chain from
        // every link. The terms inside the loop are surface reads of one error object and need
        // the walk; this one owns it.
        if (isProviderDeathError(error)) return true;

        const visited = new Set();
        let   current = error;

        for (let depth = 0; depth < 4 && current && typeof current === 'object' && !visited.has(current); depth++) {
            visited.add(current);

            // Composed, never collapsed: the timeout half is the shared predicate, while abort and
            // circuit-open stay explicit terms here. They are caller-owned facts with different
            // outcomes, so folding them into the timeout predicate would make a cancelled request
            // read as a provider timeout at every consumer of that predicate at once.
            if (isEmbeddingBatchYieldError(current) || current.name === 'AbortError' ||
                current.code === 'ABORT_ERR' || current.code === KB_VECTOR_EMBED_PROVIDER_CIRCUIT_OPEN ||
                isProviderTimeoutCode(current.code)) {
                return true
            }

            current = current.cause
        }

        return false
    }

    /**
     * @summary Issues one isolation-scoped provider request without changing routing semantics.
     * @param {Object[]} inputs Array of `{chunk, text}` inputs.
     * @param {Function} shouldYield Cooperative yield predicate.
     * @param {AbortSignal} [signal] Shared provider-circuit signal.
     * @param {Function} [onProviderTimeout] Provider-timeout callback.
     * @returns {Promise<Array<Array<Number>>>}
     */
    generateIsolationEmbeddings({inputs, shouldYield, signal, onProviderTimeout}) {
        return TextEmbeddingService.embedTexts(inputs.map(input => input.text), mcConfig.embeddingProvider, {
            operationLabel          : 'knowledge base tenant ingestion poison isolation',
            operationStage          : 'kb-tenant-ingestion-embedding',
            providerActivityRecorder: KBRecorderService,
            service                 : 'knowledge-base',
            shouldYield,
            signal,
            onProviderTimeout
        })
    }

    /**
     * @summary Persists already-produced isolation embeddings against their exact input ids.
     * @param {Object} collection Chroma collection.
     * @param {Object[]} inputs Array of `{chunk, text}` inputs.
     * @param {Array<Array<Number>>} embeddings Provider output.
     * @returns {Promise<void>}
     */
    async persistIsolationEmbeddings({collection, inputs, embeddings}) {
        if (!Array.isArray(embeddings) || embeddings.length !== inputs.length) {
            throw new Error(`Poison isolation received ${embeddings?.length ?? 0} embedding(s) for ${inputs.length} input(s).`)
        }

        await upsertChunkRows({
            writeGate: this.writeGate,
            operation: 'upsert-isolation',
            collection,
            chunks   : inputs.map(input => input.chunk),
            embeddings
        })
    }

    /**
     * @summary Finds one bounded control outside the failed/poison set from the full current corpus.
     * @param {Object} options
     * @returns {Object|null} An embeddable `{chunk, text}` control, or null when no later evidence exists.
     */
    findPoisonIsolationControl({controlCandidates, startIndex, guardrail, excludedIds}) {
        for (let index = startIndex; index < controlCandidates.length; index++) {
            const candidate = controlCandidates[index];
            const chunk     = candidate.chunk;

            if (excludedIds.has(chunk.id)) continue;

            const text       = this.buildEmbeddingInputText(chunk),
                  evaluation = this.evaluateEmbeddingInput({chunk, text, guardrail});

            if (!evaluation.skip) return {chunk, text, alreadyLanded: candidate.alreadyLanded === true}
        }

        return null
    }

    /**
     * @summary Isolates content-dependent failures in the first batch under a dead-provider ceiling.
     *
     * The independent control is offered first. If it fails, the provider-wide control costs exactly one
     * extra request and the corpus is not walked. Once it succeeds, the failed batch is bisected.
     * Every failing singleton is paired with a fresh success from that same control before it is
     * called poison; a provider that dies during isolation therefore aborts instead of quarantining
     * the remainder. Successful subsets are persisted immediately and the later control id is marked
     * so the ordinary loop does not buy it again.
     *
     * @param {Object} options
     * @returns {Promise<{embedded: Number, poisonEntries: Object[], unproved: Boolean}>}
     */
    async isolateFirstFailedBatch({
        collection, failedInputs, controlCandidates, controlStartIndex, guardrail,
        excludedIds, preEmbeddedIds, shouldYield, signal, onProviderTimeout, reasonCode, now = Date.now
    }) {
        const control = this.findPoisonIsolationControl({controlCandidates, startIndex: controlStartIndex, guardrail, excludedIds});

        if (!control) return {embedded: 0, poisonEntries: [], unproved: true}

        const embed             = inputs => this.generateIsolationEmbeddings({inputs, shouldYield, signal, onProviderTimeout}),
              controlEmbeddings = await embed([control]),
              poisonEntries     = [];

        let embedded = 0;

        const persistAndMark = async (inputs, embeddings) => {
            await this.persistIsolationEmbeddings({collection, inputs, embeddings});
            inputs.forEach(input => preEmbeddedIds.add(input.chunk.id));
            embedded += inputs.length
        };

        const tryEmbedAndPersist = async (inputs, onProviderFailure) => {
            let embeddings;

            try {
                embeddings = await embed(inputs);
            } catch (error) {
                if (this.isPoisonIsolationForbidden(error, signal)) throw error;
                return onProviderFailure(error)
            }

            // Persistence is intentionally outside the provider-failure catch. A Chroma write error
            // proves nothing about content and must never be bisected into a poison disposition.
            await persistAndMark(inputs, embeddings)
        };

        const retryOrPoisonSingleton = inputs => tryEmbedAndPersist(inputs, error => {
            poisonEntries.push({
                chunkId   : inputs[0].chunk.id,
                reasonCode: error === undefined ? reasonCode : classifyEmbedFailureError(error),
                observedAt: new Date(now()).toISOString()
            });
        });

        const bisect = async inputs => {
            const middle = Math.ceil(inputs.length / 2);
            await isolate(inputs.slice(0, middle));
            await isolate(inputs.slice(middle))
        };

        const isolate = inputs => tryEmbedAndPersist(inputs, async () => {
            if (inputs.length > 1) return bisect(inputs);

            // Paired evidence at the decision boundary. The earlier control success is not enough:
            // a provider can die during the split walk, and quarantining everything after that point
            // would turn a transient outage into durable content loss.
            await embed([control]);
            return retryOrPoisonSingleton(inputs)
        });

        if (failedInputs.length === 1) {
            await retryOrPoisonSingleton(failedInputs)
        } else {
            await bisect(failedInputs)
        }

        if (control.alreadyLanded !== true) {
            await persistAndMark([control], controlEmbeddings)
        }

        return {embedded, poisonEntries, unproved: false}
    }

    /**
     * @summary Wraps a zero-progress batch failure without losing its bounded cause/disposition.
     * @param {Object} options
     * @returns {Error}
     */
    createFirstBatchAbort({batchIndex, maxRetries, lastError}) {
        const abort = new Error(`Failed to process batch ${batchIndex} after ${maxRetries} retries. Aborting.`);

        abort.cause = lastError;

        const residencyDisposition = classifyEmbedResidencyDisposition(lastError);

        if (residencyDisposition) {
            abort.residencyDisposition = residencyDisposition;
        }

        return abort
    }

    /**
     * @summary Embeds a set of chunks into the provided Chroma collection.
     *
     * @param {Object}   options
     * @param {Object}   options.collection      Chroma collection target.
     * @param {Object[]} options.chunksToProcess Tenant-stamped chunks to embed.
     * @param {Function} [options.shouldYield]   Cooperative work-yield predicate,
     *     consulted BETWEEN batches here AND between provider chunks inside `TextEmbeddingService.embedTexts`.
     *     The caller retains the cause: tenant-repo sync uses the same boolean projection for a
     *     per-repo slice and the outer lease bound, then decides whether to rotate or end the sweep.
     *     Defaults to never-yield, so callers with no cooperative bound are unaffected.
     *
     *     The inner consultation is what makes the bound reachable: this loop alone checks at most once per
     *     `maxRetries * ceil(batchSize / batchEmbeddingChunkSize) * (1 + unloadRetryCount) *
     *     batchEmbeddingTimeoutMs`, which is 16h40m at stock leaves against a 30-minute `maxActiveHoldMs`.
     *     Per-chunk consultation caps the interval at one chunk's worst case.
     * @param {AbortSignal} [options.signal] Shared tenant-sweep provider circuit signal.
     * @param {Function} [options.onProviderTimeout] Synchronous native-provider timeout hook.
     * @param {Object[]} [options.knownPoisonEntries] Validated current-generation poison rows.
     * @param {Object[]} [options.controlCandidates] Full current corpus with landed-state evidence.
     * @param {Function} [options.onPoisonEntries] Durable writer for newly proven poison rows.
     * @param {String} [options.poisonGenerationId] Hashed embedding-generation coordinates for the
     *     transient undeliverable automaton. Callers that resolved the poison coordinates pass it
     *     through so one sweep's strikes, suspicions, and durable dispositions share one generation;
     *     absent, it is resolved once at entry from the same leaves.
     * @param {Function} [options.now] Clock seam for bounded poison receipts.
     * @param {Function} [options.onUnsettledIds] Awaited process-local custody callback on a yield.
     * @returns {Promise<{embedded: Number, settled: Number, remaining: Number, skipped: Number, yielded: Boolean, failedBatches: Object[], poisonedChunks: Object[], deathGraduations: Object[], deathStrikeProgress: Object[]}>}
     *     `embedded` is newly landed work from THIS invocation. `settled` / `remaining` form the
     *     cumulative partition of the unique accepted ids offered here: durable vectors, durable
     *     poison fences and terminal guardrail skips are settled; failed, yielded and undispatched
     *     ids remain. Keeping the two axes separate is what lets a resumed slice report prior
     *     progress without inflating newly generated embeddings.
     *     `poisonedChunks` reports what was already fenced when the sweep started; `deathGraduations`
     *     reports what THIS sweep fenced on death-class evidence and why; `deathStrikeProgress` reports
     *     unfinished death evidence, with `pending` separating a recorded-but-unproven observation from
     *     a confirmed strike so the two are never summed.
     *     `failedBatches` carries `{batchIndex, chunkIds, reason}` for every batch that exhausted its retries
     *     while other batches were succeeding. Such a batch is skipped rather than aborting the sweep, because
     *     aborting strands every later batch permanently — see the rationale at the exhaustion branch. A sweep
     *     with no earlier provider progress enters bounded paired isolation for non-terminal failures; an
     *     unavailable control or provider-wide control failure still throws rather than laundering outage as poison.
     * @throws {Error} The original provider error when a provider-phase attempt returns a timeout-class code.
     *     The whole sweep ends after that one offer so the outer scheduler owns the later attempt; already-landed
     *     chunks remain the durable resume boundary.
     */
    async embedChunks({
        collection,
        chunksToProcess,
        shouldYield = () => false,
        signal,
        onProviderTimeout,
        knownPoisonEntries = [],
        controlCandidates = chunksToProcess.map(chunk => ({chunk, alreadyLanded: false})),
        onPoisonEntries,
        poisonGenerationId,
        now = Date.now,
        onUnsettledIds
    }) {
        const acceptedIds = new Set([
            ...chunksToProcess.map(chunk => chunk.id),
            ...knownPoisonEntries.map(entry => entry.chunkId)
        ]);

        if (chunksToProcess.length === 0) {
            const base = {embedded: 0, settled: acceptedIds.size, remaining: 0, skipped: 0, yielded: false};

            return knownPoisonEntries.length === 0
                ? base
                : {...base, failedBatches: [], poisonedChunks: clonePoisonEntries(knownPoisonEntries)};
        }

        logger.log(`Using TextEmbeddingService with provider: ${mcConfig.embeddingProvider}.`);
        logger.log('Embedding chunks...');

        const {backoffBaseMs, batchSize, batchDelay, maxRetries, undeliverableTimeoutStrikes} = aiConfig,
              guardrail        = this.resolveEmbeddingGuardrail(),
              failedBatches    = [],
              // Death-class graduation receipts for this sweep, separate from `poisonedChunks`
              // (which reports what was ALREADY fenced when the sweep started).
              deathGraduations = [],
              poisonedChunks   = clonePoisonEntries(knownPoisonEntries),
              poisonIds        = new Set(poisonedChunks.map(entry => entry.chunkId)),
              preEmbeddedIds   = new Set(),
              landedIds        = new Set(),
              skippedIds       = new Set(),
              // Resolved ONCE per sweep so transient strikes/suspicions share the durable
              // poison-generation coordinate even across an overlay or ceiling change.
              generation       = this.resolveEmbeddingPoisonGeneration(),
              evidence         = resolveUndeliverableEvidence(poisonGenerationId ?? createEmbeddingGenerationId(generation));
        let   embeddedCount    = 0,
              skippedCount     = 0,
              yielded          = false,
              // A cursor rather than a fixed stride so isolation dispatch consumes one suspect
              // and re-offers the rest of the stride within this same sweep.
              cursor           = 0;

        /**
         * Mints one death-class geometry disposition from either the recovery path or the
         * accepted-then-died failure path, fail-open on persistence error.
         *
         * @param {String} suspectId
         * @param {Object} deathEntry
         * @param {Number} recoveredTokenEstimate
         * @returns {Promise<void>}
         */
        const graduateDeathSuspect = async (suspectId, deathEntry, recoveredTokenEstimate) => {
            const deathReceipt = {
                chunkId      : suspectId,
                tokenEstimate: deathEntry.tokenEstimate,
                attempts     : deathEntry.strikes,
                recoveredTokenEstimate,
                failureCode  : deathEntry.failureCode
            };

            if (await persistUndeliverableDisposition({
                onPoisonEntries,
                evidence,
                evidenceMap   : evidence.deaths,
                chunkId       : suspectId,
                attempts      : deathEntry.strikes,
                threshold     : undeliverableTimeoutStrikes,
                warningMessage: `[VectorService] Chunk ${suspectId} graduated to undeliverable-at-geometry after ${deathReceipt.attempts} single-input dispatches that killed the provider (${deathReceipt.failureCode}, ~${deathReceipt.tokenEstimate} tokens); it stops being offered until the embedding generation changes. The provider accepted each request before dying, which is what attributes the death to this input rather than to an outage — it does not prove the lane can serve an input this size.`
            })) {
                deathGraduations.push(deathReceipt);
            }
        };

        while (cursor < chunksToProcess.length) {
            // Cooperative work-yield checkpoint: BETWEEN batches (never before the first, so at
            // least one batch lands per embedding invocation — a forward-progress guarantee, never
            // a livelock). When the caller's bound fires, stop embedding. The completed batches are
            // already durably upserted into the shadow and indexed by the write-ahead resume marker,
            // so the next sweep resumes here (decideResume -> selectResumableChunks).
            let yieldRequested = cursor > 0 && shouldYield();

            if (!yieldRequested && cursor > 0 && batchDelay) {
                await this.timeout(batchDelay);
                // The fairness bound can be crossed while sleeping. Rechecking before slicing the
                // next stride keeps the delay from purchasing one unbounded extra complete batch.
                yieldRequested = shouldYield()
            }

            if (yieldRequested) {
                yielded = true;
                logger.log(`Cooperative embedding yield after ${cursor} chunk(s) (${embeddedCount} embedded); ${chunksToProcess.length - cursor} remaining will resume on the next sweep.`);
                break;
            }

            const stride        = chunksToProcess.slice(cursor, cursor + batchSize),
                  batchNumber   = Math.floor(cursor / batchSize) + 1,
                  batch         = stride.filter(chunk => !poisonIds.has(chunk.id) && !preEmbeddedIds.has(chunk.id));
            let   cursorAdvance = stride.length;

            if (batch.length === 0) {
                cursor += cursorAdvance;
                continue;
            }

            const embeddable = [];

            for (const chunk of batch) {
                const text = this.buildEmbeddingInputText(chunk);

                if (this.evaluateEmbeddingInput({chunk, text, guardrail}).skip) {
                    skippedCount++;
                    skippedIds.add(chunk.id);
                } else {
                    embeddable.push({chunk, text});
                }
            }

            if (embeddable.length === 0) {
                logger.warn(`[VectorService] Skipped embedding batch ${batchNumber}; all ${batch.length} chunk(s) exceeded the embedding safe-processing band.`);
                cursor += cursorAdvance;
                continue;
            }

            // `let`, not `const`: the failure-carry arm below persists a completed prefix and shrinks
            // both arrays to the un-persisted remainder, so a retry cannot re-purchase carried vectors.
            let batchToEmbed = embeddable.map(input => input.chunk),
                textsToEmbed = embeddable.map(input => input.text);

            // Captured from the guardrail evaluation, before the isolation truncation and any
            // failure-carry shrink: after either, deriving this from `batchToEmbed.length` would
            // report un-dispatched or persisted work as "skipped" in the success log.
            const guardrailSkipped = batch.length - embeddable.length;

            // Isolation dispatch: a chunk suspected from a timed-out MULTI-input request is offered
            // ALONE, because a single-input request is the only shape whose timeout names its cause
            // exactly. An innocent neighbour embeds here and clears its suspicion; a monster earns an
            // exact strike. The cursor advances only past the isolated chunk, so the rest of the
            // stride is re-offered in this same sweep rather than skipped to the next one.
            if (batchToEmbed.length > 1 && evidence.suspects.has(batchToEmbed[0].id)) {
                cursorAdvance = stride.indexOf(batchToEmbed[0]) + 1;
                batchToEmbed  = batchToEmbed.slice(0, 1);
                textsToEmbed  = textsToEmbed.slice(0, 1);

                logger.log(`[VectorService] Isolation dispatch for suspect chunk ${batchToEmbed[0].id}: offering it as a single-input request to attribute the earlier multi-input timeout exactly.`);
            }

            let retries    = 0,
                success    = false,
                lastError  = null,
                // Held ACROSS retries: the provider call and upsert share one `try`, so a
                // persistence failure retries the upsert with the already-paid vectors in hand
                // instead of re-entering the provider and re-purchasing identical embeddings.
                embeddings = null;

            // One contract for EVERY carried prefix across both yield and failure arms: reset
            // automaton entries for the provider-succeeded prefix, validate positional binding
            // against producer count, write under the batch's shared retry budget without
            // re-entering the provider, and optionally shrink the batch to the un-persisted remainder.
            const persistCarriedPrefix = async (err, arm, {shrink = false} = {}) => {
                const carried  = err.embeddings || [],
                      expected = err.completedTextCount;

                // The carried prefix is a dispatched provider SUCCESS for those inputs, so their
                // automaton entries reset here (including pending deaths) regardless of whether the
                // write succeeds; graduation of other pending deaths stays on ordinary success.
                resetUndeliverableEvidence(evidence, batchToEmbed.slice(0, expected || 0));

                if (carried.length !== expected) {
                    throw new Error(`${arm} batch ${batchNumber} carried ${carried.length} embedding(s) for ${expected} completed input(s); refusing to bind vectors to chunk ids by position.`);
                }

                if (carried.length === 0) return 0;

                const partialChunks = batchToEmbed.slice(0, carried.length);

                for (;;) {
                    try {
                        await upsertChunkRows({writeGate: this.writeGate, operation: 'upsert-carried-prefix', collection, chunks: partialChunks, embeddings: carried});
                        break;
                    } catch (writeError) {
                        if (isKbMaintenanceInProgressError(writeError)) throw writeError;
                        lastError = writeError;
                        retries++;
                        if (retries >= maxRetries) throw writeError;
                        console.error(`Persisting the carried prefix of ${arm.toLowerCase()} batch ${batchNumber} failed. Retrying the write (${retries}/${maxRetries})...`, writeError.message);
                        // Same leaf as the embed retry below: a spec exercising this arm asserts the
                        // retry depth, not the delay, so a test context pins the base rather than
                        // paying the production wait. See kb.backoffBaseMs.
                        await new Promise(res => setTimeout(res, backoffBaseMs * 2 ** retries));
                    }
                }

                embeddedCount += partialChunks.length;
                partialChunks.forEach(chunk => landedIds.add(chunk.id));

                if (shrink) {
                    batchToEmbed = batchToEmbed.slice(partialChunks.length);
                    textsToEmbed = textsToEmbed.slice(partialChunks.length);
                }

                return partialChunks.length
            };

            while (retries < maxRetries && !success) {
                // The overlap guard's dispatch stamp. A strike recorded AFTER this attempt was
                // dispatched (by an overlapping attempt on the same chunk) is not sequential evidence
                // relative to this one — both observed the same wall-clock failure window — so the
                // strike site below refuses to increment past it.
                const dispatchSeq = evidence.seq;

                try {
                    if (embeddings === null) {
                        await this.writeGate.assertOpen('embed-batch');
                    }
                    embeddings ??= await TextEmbeddingService.embedTexts(textsToEmbed, mcConfig.embeddingProvider, {
                        operationLabel          : 'knowledge base tenant ingestion embedding',
                        operationStage          : 'kb-tenant-ingestion-embedding',
                        providerActivityRecorder: KBRecorderService,
                        service                 : 'knowledge-base',
                        shouldYield,
                        signal,
                        onProviderTimeout
                    });

                    // A dispatched non-timeout provider outcome resets the automaton BEFORE upsert:
                    // a provider success followed by a storage failure still breaks the timeout chain
                    // and clears the chunk's own death evidence.
                    resetUndeliverableEvidence(evidence, batchToEmbed);

                    // Recovery half of the death-class automaton: this dispatch succeeded, proving
                    // the provider is answering again and turning prior pending observations
                    // (`pendingSeq <= dispatchSeq`) into confirmed strikes.
                    const recoveredTokenEstimate = bytesToTokens(
                        textsToEmbed.reduce((total, text) => total + Buffer.byteLength(text || '', 'utf8'), 0)
                    );

                    for (const [suspectId, deathEntry] of evidence.deaths) {
                        if (deathEntry.pendingSeq === null || deathEntry.pendingSeq > dispatchSeq) {
                            continue
                        }

                        deathEntry.strikes               += 1;
                        deathEntry.pendingSeq             = null;
                        deathEntry.recoveredTokenEstimate = recoveredTokenEstimate;

                        await graduateDeathSuspect(suspectId, deathEntry, recoveredTokenEstimate);
                    }

                    await upsertChunkRows({writeGate: this.writeGate, operation: 'upsert-batch', collection, chunks: batchToEmbed, embeddings});

                    embeddedCount += batchToEmbed.length;
                    batchToEmbed.forEach(chunk => landedIds.add(chunk.id));
                    logger.log(`Processed and embedded batch ${batchNumber} of ${Math.ceil(chunksToProcess.length / batchSize)} (${batchToEmbed.length} embedded, ${guardrailSkipped} skipped).`);
                    success = true;
                } catch (err) {
                    if (isKbMaintenanceInProgressError(err)) {
                        throw err;
                    }

                    // A cooperative yield is a DECISION, not a failure: persist any carried prefix
                    // under the shared contract and exit the retry loop without amplifying the hold.
                    if (isEmbeddingBatchYieldError(err)) {
                        yielded = true;
                        const persistedCount = await persistCarriedPrefix(err, 'Yielded');

                        logger.log(`Cooperative embedding yield inside batch ${batchNumber} after ${err.completedChunkCount}/${err.totalChunkCount} provider chunk(s); ${persistedCount} partial embedding(s) persisted (${embeddedCount} embedded total). This batch is not retried; the next sweep resumes after the persisted prefix.`);
                        break;
                    }

                    // Work conservation on the failure path: persist any completed prefix and shrink
                    // the batch to the un-persisted remainder BEFORE timeout/retry handling so retries
                    // buy only what is still missing.
                    const carryShrunkCount = embeddings === null && Number.isInteger(err?.completedTextCount) && err.completedTextCount > 0
                        ? await persistCarriedPrefix(err, 'Failed', {shrink: true})
                        : 0;

                    if (carryShrunkCount > 0) {
                        logger.log(`Persisted ${carryShrunkCount} carried embedding(s) from failed batch ${batchNumber} (${err.completedChunkCount}/${err.totalChunkCount} provider chunk(s) completed before the failure); ${batchToEmbed.length} chunk(s) remain for the retry or a later sweep.`);
                    }

                    // The `embeddings === null` phase guard is load-bearing: a storage write error
                    // carrying a timeout- or death-shaped code must retry with cached vectors, never
                    // be misclassified as provider work.
                    const providerCircuitOpen = embeddings === null && err?.code === KB_VECTOR_EMBED_PROVIDER_CIRCUIT_OPEN,
                          providerTimedOut    = embeddings === null && isProviderTimeoutCode(err?.code),
                          providerDied        = embeddings === null && isProviderDeathError(err),
                          failedScope         = embeddings === null && !providerCircuitOpen
                              ? resolveFailedRequestScope({
                                  error         : err,
                                  batchToEmbed,
                                  textsToEmbed,
                                  persistedCount: carryShrunkCount
                              })
                              : null;

                    if (providerCircuitOpen || providerTimedOut) {
                        // End the sweep after one provider-phase timeout so the outer scheduler owns
                        // the retry and fresh work never queues behind a headless abandoned request.
                        // Exact single-input attribution earns strikes; multi-input marks suspects.
                        if (providerTimedOut && batchToEmbed.length > 0) {
                            const {members, suspect, suspectTokens} = failedScope;

                            members.forEach(chunk => evidence.suspects.add(chunk.id));

                            if (suspect) {
                                const entry = evidence.strikes.get(suspect.id) ?? {count: 0, lastStrikeSeq: 0};

                                // Overlap guard: only strikes whose request dispatched AFTER the
                                // previous strike count as consecutive evidence.
                                if (entry.lastStrikeSeq <= dispatchSeq) {
                                    entry.count        += 1;
                                    entry.lastStrikeSeq = ++evidence.seq;
                                    evidence.strikes.set(suspect.id, entry);
                                }

                                const receipt = {
                                    chunkId           : suspect.id,
                                    tokenEstimate     : suspectTokens,
                                    attempts          : entry.count,
                                    effectiveCeilingMs: generation.embedCallCeilingMs
                                };

                                if (await persistUndeliverableDisposition({
                                    onPoisonEntries,
                                    evidence,
                                    evidenceMap   : evidence.strikes,
                                    chunkId       : suspect.id,
                                    attempts      : entry.count,
                                    threshold     : undeliverableTimeoutStrikes,
                                    warningMessage: `[VectorService] Chunk ${suspect.id} graduated to undeliverable-at-geometry after ${receipt.attempts} consecutive single-input call-ceiling expiries (~${receipt.tokenEstimate} tokens against a ${receipt.effectiveCeilingMs}ms ceiling); it stops being offered until the embedding generation (provider, model, dimension, call ceiling) changes.`
                                })) {
                                    err.undeliverableGraduation = receipt;
                                }
                            }
                        }

                        const disposition = providerCircuitOpen
                            ? 'the run-scoped provider circuit opened before this repository dispatched'
                            : 'one timeout-class provider attempt ended';

                        console.error(`An error occurred during embedding batch ${batchNumber}. Ending this embedding sweep because ${disposition}; pending chunks remain for a later scheduler cycle.`, err.message);
                        throw err
                    }

                    // Dispatched non-timeout provider failure: break consecutive-timeout chains,
                    // record single-input death evidence, and retain suspicion for death members so
                    // the next dispatch isolates each candidate instead of re-batching them.
                    if (failedScope) {
                        const {members, suspect, suspectTokens} = failedScope;

                        if (providerDied && suspect) {
                            const entry    = evidence.deaths.get(suspect.id) ?? {strikes: 0, pendingSeq: null, tokenEstimate: 0, recoveredTokenEstimate: null, failureCode: null},
                                  accepted = isAcceptedThenDiedError(err);

                            // Accepted-then-died (reset / EPIPE / socket-end) carries its own
                            // liveness proof and earns a strike immediately; refused stays pending
                            // (one observation at a time) until a later dispatch succeeds.
                            if (accepted || entry.pendingSeq === null) {
                                Object.assign(entry, {
                                    tokenEstimate: suspectTokens,
                                    failureCode  : classifyEmbedFailureError(err),
                                    ...(accepted
                                        ? {strikes: entry.strikes + 1, pendingSeq: null, recoveredTokenEstimate: suspectTokens}
                                        : {pendingSeq: ++evidence.seq})
                                });
                                evidence.deaths.set(suspect.id, entry);

                                if (accepted) {
                                    await graduateDeathSuspect(suspect.id, entry, suspectTokens);
                                }
                            }
                        }

                        for (const chunk of members) {
                            evidence.strikes.delete(chunk.id);
                            evidence.suspects[providerDied ? 'add' : 'delete'](chunk.id);
                        }
                    }

                    lastError = err;

                    // A rejected-class refusal is futile to re-issue by definition (`REJECTED_EMBED_ERROR_CODES`):
                    // end the retry budget immediately so retry exhaustion handles first-batch isolation
                    // or skip-and-continue without re-charging futile attempts.
                    const failureCode = classifyEmbedFailureError(err);

                    if (classifyEmbedDisposition(failureCode) === EMBED_DISPOSITION.rejected) {
                        console.error(`Embedding batch ${batchNumber} was refused as ${failureCode}; ending the retry budget after one dispatch — a later attempt cannot change this verdict.`, err.message);
                        retries = maxRetries;
                        continue
                    }

                    retries++;
                    console.error(`An error occurred during embedding batch ${batchNumber}. Retrying (${retries}/${maxRetries})...`, err.message);
                    if (retries < maxRetries) {
                        // Exponential backoff. The base is a leaf so a test context can pin it to
                        // 1ms: the retry DEPTH is what these specs assert, and paying the production
                        // delay to assert it only buys wall-clock. See kb.backoffBaseMs.
                        await new Promise(res => setTimeout(res, backoffBaseMs * 2 ** retries));
                    }
                }
            }

            // Retry exhaustion: skip-and-continue after prior progress so later batches are never
            // stranded behind one deterministic failure; batch 1 uses bounded paired isolation so
            // a provider-wide outage still aborts rather than laundering outage as poison.
            if (!success && !yielded) {
                if (embeddedCount === 0) {
                    const abort = this.createFirstBatchAbort({batchIndex: batchNumber, maxRetries, lastError});

                    // A non-null embedding payload means the provider succeeded and persistence
                    // exhausted its retries. Storage failure is never content evidence.
                    if (embeddings !== null || this.isPoisonIsolationForbidden(lastError, signal)) {
                        throw abort;
                    }

                    // A lease handoff is never evidence about content. It is checked before the first
                    // isolation dispatch so the cooperative-yield path retains its dispatch ceiling.
                    if (shouldYield()) {
                        yielded = true;
                        break
                    }

                    const excludedIds = new Set([...poisonIds, ...preEmbeddedIds, ...batchToEmbed.map(chunk => chunk.id)]);
                    let   isolation;

                    try {
                        isolation = await this.isolateFirstFailedBatch({
                            collection, failedInputs: embeddable, controlCandidates, controlStartIndex: 0,
                            guardrail, excludedIds, preEmbeddedIds, shouldYield, signal, onProviderTimeout,
                            reasonCode: classifyEmbedFailureError(lastError), now
                        });
                    } catch (isolationError) {
                        if (isKbMaintenanceInProgressError(isolationError)) throw isolationError;
                        throw this.createFirstBatchAbort({batchIndex: batchNumber, maxRetries, lastError: isolationError})
                    }

                    if (isolation.unproved) throw abort;

                    if (isolation.poisonEntries.length > 0) {
                        if (typeof onPoisonEntries !== 'function') {
                            throw new Error('VectorService.embedChunks: a durable poison-state writer is required before poison evidence can be returned.')
                        }

                        // The marker is the retry fence. If its durable write fails, fail the run even though
                        // some isolation vectors may already have landed: reporting a partial success without
                        // the fence would re-buy the same poison indefinitely on later sweeps.
                        await onPoisonEntries(clonePoisonEntries(isolation.poisonEntries));

                        for (const entry of isolation.poisonEntries) {
                            poisonIds.add(entry.chunkId);
                            poisonedChunks.push({...entry});
                        }
                    }

                    embeddedCount += isolation.embedded;
                    logger.warn(`[VectorService] First embedding batch was isolated with bounded paired evidence: ${isolation.embedded} recoverable chunk(s) landed and ${isolation.poisonEntries.length} proven poison chunk(s) were fenced.`);
                    cursor += cursorAdvance;
                    continue
                }

                failedBatches.push({
                    batchIndex: batchNumber,
                    chunkIds  : batchToEmbed.map(chunk => chunk.id),
                    reason    : lastError?.message || 'unknown embedding failure'
                });

                logger.warn(`[VectorService] Batch ${batchNumber} failed after ${maxRetries} retries; skipping it and continuing (${embeddedCount} embedded so far). Reason: ${lastError?.message}`);
            }

            if (yielded) {
                break;
            }

            cursor += cursorAdvance;
        }

        // Death-class strike progress: `pending` distinguishes recorded-unproven from confirmed strikes.
        const deathStrikeProgress = [...evidence.deaths].map(([chunkId, entry]) => ({
            chunkId,
            strikes: entry.strikes,
            pending: entry.pendingSeq !== null
        }));

        const settledIds = new Set([...landedIds, ...preEmbeddedIds, ...poisonIds, ...skippedIds]),
              settled    = [...acceptedIds].reduce((count, id) => count + Number(settledIds.has(id)), 0),
              remaining  = acceptedIds.size - settled;

        if (yielded && onUnsettledIds) {
            await onUnsettledIds([...acceptedIds].filter(id => !settledIds.has(id)))
        }

        return {
            embedded: embeddedCount,
            settled,
            remaining,
            skipped : skippedCount,
            yielded,
            failedBatches,
            poisonedChunks,
            deathGraduations,
            deathStrikeProgress
        };
    }

    /**
     * Creates a process-unique temporary collection name for a shadow-swap phase.
     *
     * @param {String} phase Name suffix identifying the phase.
     * @returns {String} Temporary Chroma collection name.
     */
    createSwapCollectionName(phase) {
        return `${aiConfig.collectionName}-${phase}-${Date.now()}-${crypto.randomUUID()}`;
    }

    /**
     * @summary Opens an existing shadow collection using the configured dummy embedding function.
     * @param {String} name Shadow collection name.
     * @returns {Promise<Object>} Chroma collection handle.
     */
    getShadowCollection(name) {
        return ChromaManager.client.getCollection({name, embeddingFunction: aiConfig.dummyEmbeddingFunction})
    }

    /**
     * @summary Rebuilds the full corpus into a shadow collection, then promotes it to the
     * canonical name without ever gutting the live collection in-place.
     *
     * ChromaDB has no single atomic exchange primitive, so the promote step is a
     * bounded two-rename transaction: live -> parking, shadow -> canonical. The old
     * collection remains parked as a rollback artifact because destructive collection
     * deletion is operator-gated outside unit tests.
     *
     * @param {Object}   options
     * @param {Object}   options.liveCollection Existing canonical collection handle.
     * @param {Object[]} options.knowledgeBase   Full tenant-stamped corpus.
     * @param {Number}   options.idsToDeleteCount Logical stale-id count removed from the canonical view.
     * @param {Function} [options.shouldYield]   Cooperative work-yield predicate,
     *     threaded to `embedChunks`. On a between-batch yield the shadow is preserved-not-promoted (the
     *     write-ahead resume marker already indexes it) and a `{yielded: true}` envelope is returned. The
     *     caller retains the cause and decides whether to rotate work or release its outer lease; the next
     *     sweep resumes from the preserved shadow.
     * @param {AbortSignal} [options.signal] Shared tenant-sweep provider circuit signal.
     * @param {Function} [options.onProviderTimeout] Synchronous native-provider timeout hook.
     * @returns {Promise<Object>} Embedding result (carries `yielded: true` when work stopped at a cooperative boundary).
     */
    async embedViaShadowSwap({
        liveCollection,
        knowledgeBase,
        idsToDeleteCount,
        knownPoisonEntries = [],
        ...embedOptions
    }) {
        const acceptedIds = new Set(knowledgeBase.map(chunk => chunk.id)),
              stateDir    = this.getResumeStateDir(),
              fingerprint = computeCorpusFingerprint(knowledgeBase),
              resumeState = await readResumeState({dir: stateDir}),
              decision    = decideResume({resumeState, currentFingerprint: fingerprint}),
              // Captured BEFORE any shadow work: the election fence compares this view at promote time.
              electionDir = resolveVectorGenerationElectionDir({planeDataRoot: aiConfig.plane.dataRoot}),
              promoteView = await captureVectorPromoteView({dir: electionDir});

        let shadowCollection  = null,
            shadowName        = null,
            chunksToEmbed     = knowledgeBase,
            attempts          = 1,
            shadowExistingIds = new Set();

        // Resume into the preserved shadow (it holds the completed batches), skipping already-embedded chunks.
        if (decision.resume) {
            try {
                const resumedName       = resumeState.shadowName,
                      resumedCollection = await this.getShadowCollection(resumedName),
                      resumedIds        = await this.readCollectionIds(resumedCollection),
                      selection         = selectResumableChunks({chunks: knowledgeBase, existingIds: resumedIds});

                shadowName        = resumedName;
                attempts          = decision.attempts;
                shadowCollection  = resumedCollection;
                shadowExistingIds = resumedIds;
                chunksToEmbed     = selection.remaining;
                logger.log(`Resuming KB embedding into '${shadowName}' — ${selection.alreadyEmbedded} already embedded, ${chunksToEmbed.length} remaining (attempt ${attempts}).`);
            } catch (resumeError) {
                logger.warn(`[VectorService] Could not resume into preserved shadow '${resumeState.shadowName}' (${resumeError.message}); rebuilding fresh.`);
            }
        }

        // Fresh build: discard any stale preserved shadow (corpus-drift / attempt-cap / vanished), then rebuild.
        if (!shadowCollection) {
            await this.writeGate.assertOpen('shadow-swap-init');

            if (resumeState?.shadowName) {
                await this.discardResumeShadow(resumeState.shadowName);
            }
            await clearResumeState({dir: stateDir});

            shadowName = this.createSwapCollectionName('shadow');
            logger.log(`Building shadow knowledge-base collection '${shadowName}' (${decision.reason}).`);

            // Write-ahead resume marker: record the shadow BEFORE creating + embedding it so a failed
            // build can never leave an unindexed orphan shadow behind.
            await writeResumeState({dir: stateDir, fingerprint, shadowName, attempts});
            shadowCollection = await this.writeGate.runWrite(
                'create-shadow-collection',
                () => ChromaManager.client.createCollection({name: shadowName, embeddingFunction: aiConfig.dummyEmbeddingFunction})
            );
        }

        const parkingName    = this.createSwapCollectionName('parking');
        let   liveParked     = false,
              shadowPromoted = false;

        try {
            const embedResult = await this.embedChunks({
                ...embedOptions,
                collection        : shadowCollection,
                chunksToProcess   : chunksToEmbed,
                knownPoisonEntries: knownPoisonEntries.filter(entry => !shadowExistingIds.has(entry.chunkId)),
                controlCandidates : knowledgeBase.map(chunk => ({chunk, alreadyLanded: shadowExistingIds.has(chunk.id)}))
            });

            const buildSwapResult = (message, {remaining = embedResult.remaining, ...extra} = {}) => ({
                message,
                embedded        : embedResult.embedded,
                settled         : acceptedIds.size - remaining,
                remaining,
                deleted         : idsToDeleteCount,
                staleStrategy   : 'shadow-swap',
                shadowCollection: shadowName,
                ...extra
            });

            if (embedResult.yielded) {
                const settled = acceptedIds.size - embedResult.remaining;

                logger.log(`Yielded embedding work mid shadow-swap; preserving shadow '${shadowName}' for resume (${settled} settled, ${embedResult.remaining} remaining).`);
                return buildSwapResult(
                    `KB embedding yielded at a cooperative boundary after ${settled} chunk(s) settled; the next sweep resumes ${embedResult.remaining} remaining chunk(s) from the preserved shadow.`,
                    {yielded: true, poisonedChunks: embedResult.poisonedChunks || []}
                );
            }

            if (embedResult.skipped > 0) {
                throw new Error(`KB_EMBEDDING_INPUT_SIZE_EXCEEDED: shadow-swap refused to promote an incomplete corpus after skipping ${embedResult.skipped} over-budget embedding chunk(s).`);
            }

            if (embedResult.failedBatches?.length > 0) {
                throw new Error(`KB_EMBEDDING_BATCH_FAILED: shadow-swap refused to promote an incomplete corpus after ${embedResult.failedBatches.length} batch(es) exhausted their retries.`);
            }

            if (embedResult.poisonedChunks?.length > 0) {
                const message = `Shadow-swap preserved without promotion; ${embedResult.poisonedChunks.length} proven poison chunk(s) remain fenced for explicit replay or changed content.`;

                logger.warn(`[VectorService] ${message}`);
                return buildSwapResult(message, {poisonedChunks: clonePoisonEntries(embedResult.poisonedChunks)})
            }

            // The stale-writer fence, immediately before the renames: refuses unless the view this
            // corpus was built under is still the elected generation at the current epoch.
            const promoteAdmission = await assertCapturedPromoteView({dir: electionDir, collectionKey: 'kb.unified', view: promoteView});

            logger.log(`Promoting shadow collection '${shadowName}' to '${aiConfig.collectionName}'.`);
            await this.writeGate.runWrite('promote-shadow-collection', async () => {
                await liveCollection.modify({name: parkingName});
                liveParked = true;
                await shadowCollection.modify({name: aiConfig.collectionName});
                shadowPromoted = true;
            });

            ChromaManager.invalidateKnowledgeBaseCollectionCache();
            await clearResumeState({dir: stateDir}); // promoted → nothing to resume

            if (promoteAdmission.mode === 'elected' && promoteAdmission.electionStatus === 'committed') {
                try {
                    await recordPromoteCompletion({dir: electionDir, collectionKey: 'kb.unified', expectedEpoch: promoteAdmission.epoch})
                } catch (completionError) {
                    // The renames landed; a lost completion mark only keeps acceptance blocked
                    // (rollback authority retained) — never unwind a successful promote for bookkeeping.
                    logger.error('[VectorService] Promote landed but the election completion mark failed; acceptance stays blocked until repaired:', completionError.message);
                }
            }

            const collection = await ChromaManager.getKnowledgeBaseCollection();
            const count      = await collection.count();
            const message    = `Embedding complete via shadow-swap. Collection now contains ${count} items. Previous collection parked as '${parkingName}'.`;
            logger.log(message);

            return buildSwapResult(message, {remaining: 0, parkedCollection: parkingName, canonicalCollection: aiConfig.collectionName});
        } catch (error) {
            ChromaManager.invalidateKnowledgeBaseCollectionCache();

            if (liveParked && !shadowPromoted) {
                try {
                    await liveCollection.modify({name: aiConfig.collectionName});
                    ChromaManager.invalidateKnowledgeBaseCollectionCache();
                } catch (rollbackError) {
                    logger.error('[VectorService] Failed to roll back parked live collection after shadow-swap failure:', rollbackError.message);
                }
            }

            if (!shadowPromoted) {
                // A too-big chunk (KB_EMBEDDING_INPUT_SIZE_EXCEEDED) will NEVER embed — resuming it is futile,
                // so park the shadow as a dead artifact (the prior behavior) and clear its marker. A TRANSIENT
                // embed failure (a provider blip) instead PRESERVES the shadow so the next run resumes from
                // here. This re-write advances the attempt counter; fresh builds already wrote the marker
                // ahead of embedding and resumes carry a prior marker, so the shadow is already indexed.
                if (error?.message?.includes('KB_EMBEDDING_INPUT_SIZE_EXCEEDED')) {
                    await this.parkFailedShadowCollection({shadowCollection, shadowName});
                    await clearResumeState({dir: stateDir});
                } else {
                    try {
                        await writeResumeState({dir: stateDir, fingerprint, shadowName, attempts});
                        logger.warn(`[VectorService] Preserved shadow '${shadowName}' for resume (attempt ${attempts}) after a transient embedding failure: ${error.message}`);
                    } catch (preserveError) {
                        // The write-ahead (fresh build) or prior (resume) marker still indexes the shadow, so
                        // it is not orphaned — only the attempt-counter refresh was lost.
                        logger.error(`[VectorService] Could not refresh resume-state for '${shadowName}' (${preserveError.message}); the write-ahead marker still protects the shadow.`);
                    }
                }
            }
            throw error;
        }
    }

    /**
     * @summary Resolves the configured directory holding the KB embedding resume-state marker.
     *
     * An explicit instance seam supports isolated tests. Production consumes the resolved KB
     * config leaf; it never reconstructs the canonical data root from the checkout location.
     * @returns {String}
     */
    getResumeStateDir() {
        const resumeStateDir = this.resumeStateDir ?? aiConfig.embeddingResumeStateDir;

        if (typeof resumeStateDir !== 'string' || resumeStateDir.trim() === '') {
            throw new Error(
                'VectorService.getResumeStateDir: aiConfig.embeddingResumeStateDir is required.'
            )
        }

        return resumeStateDir
    }

    /**
     * @summary Pages IDs without hydrating document bodies. Only a private resume shadow is read unscoped.
     * @param {Object} collection Chroma collection.
     * @param {Object} [where] Owned corpus or narrower metadata filter.
     * @yields {String[]} One page of IDs.
     */
    async *readIdPages(collection, where) {
        const limit = 2000;

        for (let offset = 0; ; offset += limit) {
            const {ids} = await collection.get({include: [], limit, offset, where});

            yield ids;
            if (ids.length < limit) return;
        }
    }

    /**
     * @summary Collects the unique IDs already present for live delta or shadow resume.
     * @param {Object} collection Chroma collection.
     * @param {Object} [where] Exact ownership filter for a shared collection.
     * @returns {Promise<Set<String>>}
     */
    async readCollectionIds(collection, where) {
        const ids = new Set();

        for await (const page of this.readIdPages(collection, where)) {
            for (const id of page) ids.add(id);
        }

        return ids;
    }

    /**
     * @summary Parks a stale preserved resume-shadow (corpus drifted / attempt cap reached) so the fresh
     * rebuild starts clean. Best-effort: a vanished/unreadable shadow is simply nothing to discard.
     * @param {String} shadowName The preserved resume-shadow collection name.
     * @returns {Promise<void>}
     */
    async discardResumeShadow(shadowName) {
        try {
            const shadowCollection = await this.getShadowCollection(shadowName);
            await this.parkFailedShadowCollection({shadowCollection, shadowName});
        } catch (error) {
            logger.warn(`[VectorService] Could not discard stale resume-shadow '${shadowName}': ${error.message}`);
        }
    }

    /**
     * @summary Renames an incomplete shadow collection so future canonical resolves do not treat it as an active promote.
     *
     * The collection-name delete guard intentionally blocks unconfirmed production
     * deletes, including non-canonical names. A failed pre-promote shadow therefore
     * gets moved to a non-active recovery name instead of being dropped silently.
     *
     * @param {Object} options
     * @param {Object} options.shadowCollection Shadow collection handle to park.
     * @param {String} options.shadowName       Original active shadow collection name.
     * @returns {Promise<String|null>} Parked name, or `null` if parking failed.
     */
    async parkFailedShadowCollection({shadowCollection, shadowName}) {
        const failedShadowName = this.createSwapCollectionName('failed-shadow');

        try {
            await shadowCollection.modify({name: failedShadowName});
            logger.warn(`[VectorService] Parked failed shadow collection '${shadowName}' as '${failedShadowName}'.`);
            return failedShadowName;
        } catch (error) {
            logger.error(`[VectorService] Failed to park shadow collection '${shadowName}' after shadow-swap failure:`, error.message);
            return null;
        }
    }

    /**
     * @summary Reads a JSONL file, enriches data, generates embeddings, and updates ChromaDB.
     *
     * **Work-volume gate:** when invoked via MCP (`viaMcp: true`), refuses
     * synchronous execution if embeddings plus renewals, or deletions, exceed `aiConfig.mcpSyncMaxChunks`
     * (default 50, aligned with `batchSize`). Returns a structured `{error, code, ...}`
     * payload that the MCP server's `Server.mjs` converts to `isError: true` per its
     * existing `'error' in result` contract. CLI invocations (via `syncKnowledgeBase.mjs`)
     * pass `viaMcp: false` and bypass the gate — explicit opt-in to long-running work.
     *
     * @param {String}  knowledgeBasePath          The path to the JSONL source file.
     * @param {Object}  [opts]                     Optional invocation context.
     * @param {Boolean} [opts.viaMcp=false]        True when called via MCP tool dispatch;
     *                                             enables the work-volume gate.
     * @param {Object}  [opts.tenantContext]       Server-derived tenant stamp context.
     * @param {Object}  [opts.tenantContext.activeProfile] Server-declared repository slug and extraction identity for trusted sync.
     * @param {Boolean} [opts.deleteStale=true]    True applies full-corpus stale-id deletion.
     *                                             Incremental ingestion pushes pass `false` and
     *                                             use explicit deletion signaling instead.
     * @param {Boolean} [opts.replaceSourceRevisions=false] Internal trusted-profile mode: retire
     *                                             prior profile rows for supplied sources only after
     *                                             all current chunks land. Legacy unprofiled rows stay.
     * @param {String}  [opts.staleStrategy]       Stale handling strategy. `delete-upfront`
     *                                             preserves the historical behavior;
     *                                             `shadow-swap` rebuilds into a fresh collection
     *                                             before promoting it to the canonical name.
     * @param {Function} [opts.shouldYield]        Cooperative work-yield predicate threaded to the
     *                                             shadow-swap embed loop. The caller retains the cause
     *                                             and decides whether the boundary rotates local work or
     *                                             ends an outer lease-held sweep; resume uses the preserved
     *                                             shadow. Defaults to never-yield.
     * @param {AbortSignal} [opts.signal]          Shared tenant-sweep provider circuit signal.
     * @param {Function} [opts.onProviderTimeout]  Synchronous native-provider timeout hook.
     * @param {Boolean} [opts.replayEmbeddingPoison=false] Explicit operator replay clears the
     *                                             tenant/repository poison fence before diffing.
     * @param {Function} [opts.onYieldedInputIds] Process-local callback naming inputs with unsettled descendants;
     *     available only with deleteStale:false (incremental ingestion replay).
     * @returns {Promise<object>} A promise that resolves to a success message, OR a
     *     `{error, code: 'KB_SYNC_VOLUME_EXCEEDED', ...}` shape when the MCP gate fires. Successful
     *     settlement reports `accepted`, `settled` and `remaining` in post-expansion chunk IDs.
     */
    async embed(knowledgeBasePath, {
        viaMcp = false,
        tenantContext = {},
        deleteStale = true,
        replaceSourceRevisions = false,
        staleStrategy,
        shouldYield = () => false,
        signal,
        onProviderTimeout,
        replayEmbeddingPoison = false,
        onYieldedInputIds
    } = {}) {
        logger.log('Starting knowledge base embedding...');
        const resolvedStaleStrategy = this.resolveStaleStrategy({staleStrategy, deleteStale});
        if (onYieldedInputIds && resolvedStaleStrategy !== STALE_STRATEGY_SKIP) {
            throw new Error('Input replay custody requires deleteStale:false');
        }

        if (!await fs.pathExists(knowledgeBasePath)) {
            throw new Error(`Knowledge base file not found at ${knowledgeBasePath}.`);
        }

        const knowledgeBase = [],
              // `JSON.stringify` leaves U+2028/U+2029 raw and readline breaks a line at each; the
              // shared reader hands them over escaped so records quoting either stay one line.
              rl            = openBundlePayload(knowledgeBasePath);

        try {
            for await (const line of rl) {
                knowledgeBase.push(JSON.parse(line));
            }
        } finally {
            closeBundlePayload(rl);
        }
        logger.log(`Loaded ${knowledgeBase.length} knowledge chunks from file.`);

        const tenantStamp           = this.resolveTenantStamp(tenantContext),
              ancestry              = onYieldedInputIds ? new Map() : null,
              expandedKnowledgeBase = ancestry ? knowledgeBase.flatMap(input => {
                  const children = this.expandOversizedEmbeddingChunks([input]);

                  for (const child of children) {
                      const stampedId = this.createTenantAwareChunkId(child, tenantStamp);

                      (ancestry.get(stampedId) ?? ancestry.set(stampedId, new Set()).get(stampedId)).add(input.id);
                  }

                  return children
              }) : this.expandOversizedEmbeddingChunks(knowledgeBase),
              poisonStateDir          = this.getResumeStateDir(),
              {scopeId, generationId} = this.resolveEmbeddingPoisonCoordinates(tenantStamp);

        if (replayEmbeddingPoison) {
            await clearEmbeddingPoisonState({dir: poisonStateDir, scopeId});
        }

        const poisonState        = await readEmbeddingPoisonState({dir: poisonStateDir, scopeId, generationId}),
              classNameToDataMap = {};

        for (let i = 0; i < expandedKnowledgeBase.length; i++) {
            const chunk = expandedKnowledgeBase[i] = this.applyTenantStamp(expandedKnowledgeBase[i], tenantStamp);

            if (chunk.kind === 'module-context' && chunk.className) {
                classNameToDataMap[chunk.className] = {source: chunk.source, parent: chunk.extends || null};
            }
        }

        for (const chunk of expandedKnowledgeBase) {
            if (!chunk.className) continue;

            const chain = [], visited = new Set();

            for (let cur = chunk.className, parent; cur && (parent = classNameToDataMap[cur]?.parent) && !visited.has(cur); cur = parent) {
                visited.add(cur);
                if (classNameToDataMap[parent]) chain.push({className: parent, source: classNameToDataMap[parent].source});
            }

            chunk.inheritanceChain = chain;
        }

        const collection = await ChromaManager.getKnowledgeBaseCollection();
        logger.log(`Using collection: ${collection.name}`);

        // Tenant and repository both enter the ID; constrain stale detection to the same boundary.
        const ownedScope  = this.buildOwnedScopeFilter(tenantStamp),
              existingIds = await this.readCollectionIds(collection, ownedScope),
              replace     = replaceSourceRevisions && resolvedStaleStrategy === STALE_STRATEGY_SKIP,
              version     = tenantStamp.tenantConfigVersion,
              profile     = tenantContext.activeProfile,
              renew       = replace && Number.isSafeInteger(version) && version > 0 && profile &&
                  profile.repoSlug === tenantStamp.repoSlug && EXTRACTION_IDENTITY_RE.test(profile.extractionIdentity);

        // Partition each final ID once. Provider controls still see the full ordered input.
        const allIds = new Set(), replayed = [], controlCandidates = [];
        let   chunksToProcess = [];

        for (const chunk of expandedKnowledgeBase) {
            const alreadyLanded = existingIds.has(chunk.id);
            controlCandidates.push({chunk, alreadyLanded});
            if (allIds.has(chunk.id)) continue;
            allIds.add(chunk.id);

            if (!alreadyLanded) {
                chunksToProcess.push(chunk);
            } else if (renew && chunk.extractionIdentity === profile.extractionIdentity) {
                replayed.push(chunk.id);
            }
        }

        const knownPoisonEntries = poisonState.status === 'available'
            ? poisonState.entries.filter(entry => allIds.has(entry.chunkId) && !existingIds.has(entry.chunkId))
            : [];
        if (knownPoisonEntries.length) {
            const poisonIds = new Set(knownPoisonEntries.map(entry => entry.chunkId));
            chunksToProcess = chunksToProcess.filter(chunk => !poisonIds.has(chunk.id));
        }

        const idsToDelete  = resolvedStaleStrategy === STALE_STRATEGY_SKIP ? [] : [...existingIds].filter(id => !allIds.has(id)),
              idsToReplace = replace
                  ? await this.getSupersededSourceIds({collection, chunks: expandedKnowledgeBase, ownedScope, allIds})
                  : [],
              idsToRefresh = [],
              refreshLimit = 1000,
              matching     = async (ids, tenantConfigVersion) => (await collection.get({
                  ids, include: [], limit: ids.length,
                  where: {$and: [ownedScope, {extractionIdentity: profile.extractionIdentity}, {tenantConfigVersion}]}
              })).ids;

        for (let start = 0; start < replayed.length; start += refreshLimit) {
            idsToRefresh.push(...await matching(replayed.slice(start, start + refreshLimit), {$lt: version}));
        }

        const shouldShadowSwap = resolvedStaleStrategy === 'shadow-swap' && (chunksToProcess.length > 0 || idsToDelete.length > 0),
              workVolume       = shouldShadowSwap ? expandedKnowledgeBase.length : chunksToProcess.length;

        logger.log(`${workVolume} chunks to add or update.`);
        logger.log(`${idsToDelete.length} chunks to delete.`);

        // Count metadata alongside provider writes. Deletion has its own threshold, even
        // on a pass with no new content. Only bulk callers explicitly opt out of this gate.
        const mcpThreshold = aiConfig.mcpSyncMaxChunks;
        if (viaMcp && Math.max(workVolume + idsToRefresh.length, idsToDelete.length + idsToReplace.length) > mcpThreshold) {
            const errorPayload = {
                error  : `KB sync work volume exceeds MCP-callable threshold`,
                message: `${workVolume} chunks need re-embedding, ${idsToRefresh.length} need a config refresh ` +
                         `and ${idsToDelete.length + idsToReplace.length} need deleting (threshold: ${mcpThreshold}). ` +
                         `${KB_BULK_SYNC_HINT} ` +
                         `Tail progress: \`tail -f ${aiConfig.logPath}/kb-server-$(date +%Y-%m-%d).log\`.`,
                code           : 'KB_SYNC_VOLUME_EXCEEDED',
                chunksToProcess: workVolume + idsToRefresh.length,
                idsToDelete    : idsToDelete.length + idsToReplace.length,
                threshold      : mcpThreshold
            };
            logger.warn(`[VectorService] ${errorPayload.error}: ${errorPayload.message}`);
            return errorPayload;
        }

        // A metadata-only refresh or deletion must still clear the volume and write gates.
        if (!shouldShadowSwap && !chunksToProcess.length && !idsToDelete.length && !idsToReplace.length && !idsToRefresh.length) {
            const message = knownPoisonEntries.length > 0
                ? `No recoverable changes detected; ${knownPoisonEntries.length} proven poison chunk(s) remain fenced for explicit replay or changed content.`
                : 'No changes detected. Knowledge base is up to date.';
            logger.log(message);
            return {
                message,
                embedded      : 0,
                accepted      : allIds.size,
                settled       : allIds.size,
                remaining     : 0,
                deleted       : 0,
                yielded       : false,
                poisonedChunks: clonePoisonEntries(knownPoisonEntries)
            };
        }

        const sharedEmbedOptions = {
            shouldYield,
            signal,
            onProviderTimeout,
            knownPoisonEntries,
            onPoisonEntries   : entries => upsertEmbeddingPoisonEntries({dir: poisonStateDir, scopeId, generationId, entries}),
            poisonGenerationId: generationId
        };

        if (shouldShadowSwap) {
            const result = await this.embedViaShadowSwap({
                ...sharedEmbedOptions,
                liveCollection  : collection,
                knowledgeBase   : expandedKnowledgeBase,
                idsToDeleteCount: idsToDelete.length
            });
            return {...result, accepted: allIds.size};
        }

        if (idsToDelete.length > 0) {
            await this.writeGate.runWrite('delete-stale', () => collection.delete({ids: idsToDelete}));
            logger.log(`Deleted ${idsToDelete.length} stale chunks.`);
        }

        const embedResult = await this.embedChunks({
            ...sharedEmbedOptions,
            collection,
            chunksToProcess,
            controlCandidates,
            onUnsettledIds: onYieldedInputIds && (ids => {
                const inputs = new Set();
                for (const id of ids) {
                    if (!ancestry.has(id)) throw new Error('Unsettled chunk lacks input ancestry');
                    for (const input of ancestry.get(id)) inputs.add(input)
                }
                return onYieldedInputIds([...inputs])
            })
        });

        const failedBatches  = embedResult.failedBatches  || [],
              poisonedChunks = embedResult.poisonedChunks || [],
              settled        = embedResult.remaining === 0 && !embedResult.yielded && !failedBatches.length && !embedResult.skipped,
              replacedIds    = settled && !poisonedChunks.length && !knownPoisonEntries.length ? idsToReplace : [];

        for (let start = 0; settled && start < idsToRefresh.length; start += refreshLimit) {
            const ids = idsToRefresh.slice(start, start + refreshLimit);

            await this.writeGate.runWrite('refresh-config-version', async () => {
                const older = await matching(ids, {$lt: version});

                if (older.length) {
                    await collection.update({ids: older, metadatas: older.map(() => ({tenantConfigVersion: version}))});
                }
                // Chroma can silently skip a missing row. Confirm before retirement, never upsert.
                if ((await matching(ids, {$gte: version})).length !== ids.length) {
                    throw new Error('KB replay could not confirm the tenant config version.');
                }
            });
        }

        if (replacedIds.length) {
            await this.writeGate.runWrite('delete-replaced', () => collection.delete({ids: replacedIds}));
        }

        const count   = await collection.count(),
              message = failedBatches.length > 0
                  ? `Embedding complete with ${failedBatches.length} skipped batch(es). Collection now contains ${count} items.`
                  : poisonedChunks.length > 0
                      ? `Embedding complete with ${poisonedChunks.length} proven poison chunk(s) fenced. Collection now contains ${count} items.`
                  : `Embedding complete. Collection now contains ${count} items.`;
        logger.log(message);

        return {
            message,
            embedded           : embedResult.embedded,
            accepted           : allIds.size,
            settled            : allIds.size - embedResult.remaining,
            remaining          : embedResult.remaining,
            deleted            : idsToDelete.length + replacedIds.length,
            failedBatches,
            poisonedChunks,
            yielded            : embedResult.yielded === true,
            deathGraduations   : embedResult.deathGraduations    || [],
            deathStrikeProgress: embedResult.deathStrikeProgress || []
        };
    }

    /**
     * @summary Captures prior profile IDs for the complete sources in one trusted ingestion batch.
     * @param {Object} options
     * @param {Object} options.collection Target collection.
     * @param {Object[]} options.chunks Current tenant-stamped chunks after input splitting.
     * @param {Object} options.ownedScope Exact tenant/repository filter.
     * @param {Set<String>} options.allIds Current IDs, including unchanged source elements.
     * @returns {Promise<String[]>} Superseded IDs eligible for deletion after successful embedding.
     * @protected
     */
    async getSupersededSourceIds({collection, chunks, ownedScope, allIds}) {
        const paths = [...new Set(chunks
            .filter(chunk => EXTRACTION_IDENTITY_RE.test(chunk.extractionIdentity) && chunk.sourcePath)
            .map(chunk => chunk.sourcePath))];
        const ids   = [];
        const limit = 2000;

        // Enumerate IDs first. Metadata contains entire bodies, so inspect only superseded
        // candidates, in bounded pages. Chroma's $ne also matches a missing field.
        for (let start = 0; start < paths.length; start += limit) {
            const where = {$and: [
                ownedScope,
                {sourcePath: {$in: paths.slice(start, start + limit)}}
            ]};
            for await (const page of this.readIdPages(collection, where)) {
                const candidates = page.filter(id => !allIds.has(id));

                for (let cursor = 0; cursor < candidates.length; cursor += 50) {
                    const prior = await collection.get({ids: candidates.slice(cursor, cursor + 50), include: ['metadatas'], limit: 50});
                    prior.ids.forEach((id, index) => {
                        if (EXTRACTION_IDENTITY_RE.test(prior.metadatas[index]?.extractionIdentity)) ids.push(id);
                    });
                }
            }
        }

        return ids;
    }

    /**
     * Orchestrates the startup logic.
     * Ensures dependent services are ready before this service is considered ready.
     * @protected
     */
    async initAsync() {
        await super.initAsync();
        await ChromaManager.ready();
    }
}

export default Neo.setupClass(VectorService);
