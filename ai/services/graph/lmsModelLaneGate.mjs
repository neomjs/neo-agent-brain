/**
 * @module ai/services/graph/lmsModelLaneGate
 * @summary Single loader-gate helpers for LM Studio model-lane decisions and observed residency
 * publication, consumed by `ensureLmsModelsLoaded`.
 *
 * Keeps lane-decision reading, disabled-lane resident eviction, and atomic observed-residency
 * publication isolated from `providerReadinessHelper.mjs` while executing strictly inside
 * `ensureLmsModelsLoaded`'s process-wide FIFO mutation queue.
 */
import path                  from 'node:path';
import * as providerDispatch from './providerDispatch.mjs';
import {
    createLmsModelLaneStore,
    LMS_MODEL_LANES,
    LMS_MODEL_LANE_OBSERVED_SCHEMA_VERSION,
    partitionLmsModelsByLaneDecision
} from './lmsModelLaneStore.mjs';

const cachedStoresByDir = new Map();

/**
 * @summary Clears the per-directory lane store cache (used by tests to isolate runs).
 * @returns {void}
 */
export function clearLmsModelLaneStoreCache() {
    cachedStoresByDir.clear();
}

/**
 * @summary Returns a cached `lmsModelLaneStore` for `stateDir` so `lastKnownGood` survives across
 * consecutive readiness passes within one process lifetime.
 * @param {String} stateDir Host-edge state directory path.
 * @returns {Object}
 */
export function getCachedLmsModelLaneStore(stateDir) {
    const key = path.resolve(stateDir);

    if (!cachedStoresByDir.has(key)) {
        cachedStoresByDir.set(key, createLmsModelLaneStore({stateDir: key}));
    }

    return cachedStoresByDir.get(key);
}

/**
 * @summary Checks whether an observed LM Studio row identifier matches a configured model id
 * (exact match or `:N` suffixed instance).
 * @param {String} observedId Observed `lms ps` row id.
 * @param {String} modelId Configured model id.
 * @returns {Boolean}
 * @private
 */
function matchesConfiguredModelId(observedId, modelId) {
    return typeof observedId === 'string' && typeof modelId === 'string' &&
        (observedId === modelId || observedId.startsWith(`${modelId}:`));
}

/**
 * @summary Extracts a finite non-negative byte size from a normalized `lms ps --json` row, or null.
 * @param {Object} row
 * @returns {Number|null}
 * @private
 */
function extractRowMemoryBytes(row) {
    for (const key of ['sizeBytes', 'memoryBytes', 'size']) {
        const value = row?.[key];

        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            return value;
        }
    }

    return null;
}

/**
 * @summary Resolves an isolated per-helper lane store for `createLmsReadinessHelper` so constructing
 * a second helper over the same `stateDir` exercises clean disk-backed restart recovery.
 * @param {Object|null|undefined} modelLaneStore Optional pre-constructed store.
 * @param {String|null|undefined} modelLaneStateDir Optional host-edge state directory path.
 * @returns {Object|null}
 */
export function resolveReadinessHelperLaneStore(modelLaneStore, modelLaneStateDir) {
    if (modelLaneStore) return modelLaneStore;

    return typeof modelLaneStateDir === 'string' && modelLaneStateDir.trim()
        ? createLmsModelLaneStore({stateDir: modelLaneStateDir.trim()})
        : null;
}

/**
 * @summary Resolves the active lane store and partitions configured models for one readiness pass.
 *
 * When neither `modelLaneStore` nor `modelLaneStateDir` is passed, only processes with
 * `aiConfig.orchestrator.lms.enabled === true` open the default store under
 * `aiConfig.orchestrator.dataDir`, keeping non-LMS unit tests free of ambient filesystem side effects.
 *
 * @param {Object} options
 * @param {String[]} options.models Configured LMS model ids.
 * @param {Object} [options.roleByModel={}] Map of `{[modelId]: 'chat'|'embedding'|'chat+embedding'}`.
 * @param {Object|null} [options.modelLaneStore] Optional explicit store instance.
 * @param {String|null} [options.modelLaneStateDir] Optional explicit state dir (`null` disables disk I/O).
 * @param {Object} [options.aiConfig] Resolved AiConfig singleton (read at use site when needed).
 * @returns {Object} Effective store, decisions, and active/disabled model partition.
 */
export function resolveLmsModelLanePlan({
    models,
    roleByModel       = {},
    modelLaneStore,
    modelLaneStateDir,
    aiConfig
} = {}) {
    let store = null;

    if (modelLaneStore) {
        store = modelLaneStore;
    } else if (modelLaneStateDir !== null) {
        if (typeof modelLaneStateDir === 'string' && modelLaneStateDir.trim()) {
            store = getCachedLmsModelLaneStore(modelLaneStateDir.trim());
        } else if (modelLaneStateDir === undefined && aiConfig && aiConfig.orchestrator.lms.enabled === true) {
            const dataDir = aiConfig.orchestrator.dataDir;

            if (typeof dataDir === 'string' && dataDir.trim()) {
                store = getCachedLmsModelLaneStore(dataDir.trim());
            }
        }
    }

    const
        decisions = store ? store.readDecisionsSync() : null,
        partition = partitionLmsModelsByLaneDecision({models, roleByModel, decisions});

    return {
        store,
        publishObservation: Boolean(store),
        decisions,
        ...partition
    };
}

/**
 * @summary Finds loaded LM Studio rows that belong exclusively to currently disabled lanes.
 * @param {Object} options
 * @param {Object[]} options.rows Normalized `lms ps --json` rows.
 * @param {Array<{model: String, lanes: String[]}>} options.disabledModels Disabled model descriptors.
 * @param {String[]} options.activeModels Models still required by an enabled lane.
 * @returns {Array<{id: String, model: String, lanes: String[]}>}
 */
export function findDisabledLmsResidents({rows = [], disabledModels = [], activeModels = []} = {}) {
    const
        seen      = new Set(),
        residents = [];

    for (const row of Array.isArray(rows) ? rows : []) {
        if (!row?.id || seen.has(row.id)) continue;
        if (activeModels.some(active => matchesConfiguredModelId(row.id, active))) continue;

        const match = disabledModels.find(entry => matchesConfiguredModelId(row.id, entry.model));

        if (match) {
            seen.add(row.id);
            residents.push({id: row.id, model: match.model, lanes: match.lanes});
        }
    }

    return residents;
}

/**
 * @summary Unloads any still-resident models belonging to an operator-disabled lane within the
 * current pass, honoring runtime authority/effect-admission oracles.
 * @param {Object} options
 * @param {Object[]} options.rows Observed `lms ps --json` rows.
 * @param {Array<{model: String, lanes: String[]}>} options.disabledModels Disabled model descriptors.
 * @param {String[]} options.activeModels Active required model ids.
 * @param {Function} options.assertMutationAdmitted Admission guard from `ensureLmsModelsLoadedOnce`.
 * @param {Function} options.invokeUnloadModel Unload executor.
 * @param {Object|null} [options.effectiveStallClock] Optional stall clock.
 * @param {Function} [options.clearLoadCircuit] Optional circuit reset callback.
 * @param {String[]} options.unloadedModels Mutable list of unloaded identifiers.
 * @param {Object[]} options.failedModels Mutable list of failed mutations.
 * @param {Object} [options.log] Logger seam.
 * @param {Boolean} [options.allowPartial=false] Whether to degrade instead of throwing on CLI error.
 * @returns {Promise<{unloadedCount: Number, unloadedIds: String[], failedUnloads: Object[]}>}
 */
export async function unloadDisabledLmsResidents({
    rows,
    disabledModels,
    activeModels,
    assertMutationAdmitted,
    invokeUnloadModel,
    effectiveStallClock,
    clearLoadCircuit,
    unloadedModels,
    failedModels,
    log,
    allowPartial = false
} = {}) {
    const
        targets       = findDisabledLmsResidents({rows, disabledModels, activeModels}),
        unloadedIds   = [],
        failedUnloads = [];

    for (const target of targets) {
        assertMutationAdmitted(target.id);

        try {
            await invokeUnloadModel(target.id);
            unloadedModels.push(target.id);
            unloadedIds.push(target.id);
            effectiveStallClock?.forget?.(target.id);
            clearLoadCircuit?.(target.model);
            log?.info?.(`[ProviderReadinessHelper] Unloaded LM Studio model '${target.id}' because operator lane(s) ${target.lanes.join(', ')} are switched off.`);
        } catch (error) {
            if (providerDispatch.isRuntimeAdmissionError(error)) throw error;

            const
                cleanError = providerDispatch.sanitizeLmsReplacementMessage(error?.message || String(error)),
                entry      = {
                    model : target.model,
                    id    : target.id,
                    lanes : target.lanes,
                    action: 'unload-disabled-lane',
                    error : cleanError,
                    ...providerDispatch.extractCliErrorMetadata(error)
                };

            failedUnloads.push(entry);
            failedModels.push(entry);
            log?.warn?.(`[ProviderReadinessHelper] Failed to unload disabled-lane LM Studio model '${target.id}': ${cleanError}`);

            if (!allowPartial) {
                throw new Error(`LM Studio disabled-lane unload failed for '${target.id}': ${cleanError}`, {cause: error});
            }
        }
    }

    return {
        unloadedCount: unloadedIds.length,
        unloadedIds,
        failedUnloads
    };
}

/**
 * @summary Projects normalized `lms ps --json` rows plus current lane decisions into the durable
 * observed residency snapshot written beside `lms-model-lanes.json`.
 * @param {Object} options
 * @param {String|null} [options.host=null] OpenAI-compatible LM Studio host URL.
 * @param {String[]} [options.configuredModels=[]] All configured LMS models.
 * @param {Object} [options.roleByModel={}] Map of `{[modelId]: 'chat'|'embedding'|'chat+embedding'}`.
 * @param {Object[]} [options.loadedModels=[]] Observed `lms ps --json` rows.
 * @param {Object|null} [options.decisions=null] Current lane decision snapshot.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @returns {Object} Validated `lms-model-residency.json` snapshot.
 */
export function buildLmsObservedResidencySnapshot({
    host             = null,
    configuredModels = [],
    roleByModel      = {},
    loadedModels     = [],
    decisions        = null,
    now              = Date.now
} = {}) {
    const
        observedAt = new Date(now()).toISOString(),
        partition  = partitionLmsModelsByLaneDecision({models: configuredModels, roleByModel, decisions}),
        rows       = Array.isArray(loadedModels) ? loadedModels : [],
        lanes      = {};

    for (const lane of LMS_MODEL_LANES) {
        const
            laneModels  = partition.modelsByLane[lane],
            matchedRows = rows.filter(row => laneModels.some(model => matchesConfiguredModelId(row?.id, model))),
            loaded      = matchedRows.length > 0,
            sizes       = matchedRows.map(extractRowMemoryBytes).filter(value => value !== null),
            memoryBytes = !loaded ? 0 : (sizes.length > 0 ? sizes.reduce((sum, bytes) => sum + bytes, 0) : null),
            contextRow  = matchedRows.find(row => Number.isFinite(row?.contextLength) && row.contextLength > 0),
            laneEnabled = decisions?.lanes?.[lane]?.enabled !== false;

        lanes[lane] = {
            model                : laneModels[0] ?? null,
            models               : [...laneModels],
            loaded,
            memoryBytes,
            contextLength        : contextRow ? contextRow.contextLength : null,
            observedAt,
            loadedAgainstDecision: Boolean(loaded && !laneEnabled)
        };
    }

    return {
        schemaVersion: LMS_MODEL_LANE_OBSERVED_SCHEMA_VERSION,
        applicable   : true,
        host         : typeof host === 'string' && host.trim() ? host.trim() : null,
        observedAt,
        lanes
    };
}

/**
 * @summary Publishes the observed LM Studio residency snapshot atomically beside the lane decision
 * record. Best-effort: logs a warning on filesystem failure rather than breaking readiness.
 * @param {Object} options
 * @param {Object|null} [options.store] Active lane store.
 * @param {Boolean} [options.publishObservation=false] Whether to persist to `store`.
 * @param {String|null} [options.host] LM Studio host URL.
 * @param {String[]} options.configuredModels All configured LMS models.
 * @param {Object} options.roleByModel Role map.
 * @param {Object[]} options.loadedModels Observed `lms ps --json` rows.
 * @param {Object|null} options.decisions Current lane decision snapshot.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @param {Object} [options.log] Logger seam.
 * @returns {Object|null} Published snapshot, or `null` when publication is inactive or failed.
 */
export function publishLmsObservedResidency({
    store,
    publishObservation = false,
    host,
    configuredModels,
    roleByModel,
    loadedModels,
    decisions,
    now = Date.now,
    log
} = {}) {
    if (!publishObservation || !store || typeof store.writeObservationSync !== 'function') {
        return null;
    }

    const snapshot = buildLmsObservedResidencySnapshot({
        host,
        configuredModels,
        roleByModel,
        loadedModels,
        decisions,
        now
    });

    try {
        return store.writeObservationSync(snapshot);
    } catch (error) {
        log?.warn?.(`[ProviderReadinessHelper] Failed to publish LM Studio observed residency: ${error?.message || error}`);
        return null;
    }
}

/**
 * @summary Builds the `loadLmsModel` option shape for one configured model id.
 * @param {String} model Configured LM Studio model id.
 * @param {Object} [contextLengths={}] Per-model context-length map.
 * @param {Object} [parallels={}] Per-model parallel-slot map.
 * @returns {{shape: Object, loadOptions: Object}}
 */
export function buildLmsLoadOptions(model, contextLengths = {}, parallels = {}) {
    const
        contextLength = contextLengths?.[model],
        parallel      = parallels?.[model];

    return {
        shape      : {model, contextLength, parallel},
        loadOptions: {
            identifier: model,
            ...(typeof contextLength === 'number' && Number.isFinite(contextLength) ? {contextLength} : {}),
            ...(typeof parallel === 'number' && Number.isFinite(parallel) ? {parallel} : {})
        }
    };
}

/**
 * @summary Builds the bounded per-role replacement plan (at most one replacement per role per pass)
 * plus the remaining additive-missing models list for `ensureLmsModelsLoadedOnce`.
 * @param {Object} options
 * @param {Object} options.assessment Residency assessment (`{missing, insufficient}`).
 * @param {Map<String, String>} options.diagnosedForeignByModel Diagnosed foreign resident map.
 * @param {Object[]} options.activeLoadedModels Current `lms ps --json` rows.
 * @param {String[]} options.requiredModels Active required model ids.
 * @param {Function} options.resolveRoleKey Maps a model id to its logical role key.
 * @param {Function} options.buildLoadOptions Maps a model id to `{shape, loadOptions}`.
 * @returns {{replacementPlans: Object[], additiveMissing: String[]}}
 */
export function buildLmsReplacementPlans({
    assessment,
    diagnosedForeignByModel,
    activeLoadedModels,
    requiredModels,
    resolveRoleKey,
    buildLoadOptions
} = {}) {
    const
        replacementPlans    = [],
        seenRoles           = new Set(),
        replacedMissing     = new Set(),
        scheduledForeignIds = new Set(),
        scheduleReplacement = (role, unloadId, loadModelId, observed, extra = {}) => {
            if (seenRoles.has(role)) return;
            seenRoles.add(role);
            const {shape, loadOptions} = buildLoadOptions(loadModelId);

            replacementPlans.push({
                role,
                unloadId,
                loadModelId,
                ...shape,
                targetShape          : shape,
                loadOptions,
                observedContextLength: observed.contextLength,
                observedParallel     : observed.parallel,
                ...extra
            });
        };

    for (const mismatch of assessment.insufficient) {
        scheduleReplacement(resolveRoleKey(mismatch.model), mismatch.model, mismatch.model, mismatch, {stalledMs: mismatch.stalledMs});
    }

    for (const missingModel of diagnosedForeignByModel.size ? assessment.missing : []) {
        const
            role               = resolveRoleKey(missingModel),
            diagnosedForeignId = !seenRoles.has(role) && diagnosedForeignByModel.get(missingModel),
            foreignRow         = diagnosedForeignId && !scheduledForeignIds.has(diagnosedForeignId) &&
                activeLoadedModels.find(row => row?.id === diagnosedForeignId &&
                    !requiredModels.some(required => row.id === required || row.id.startsWith(`${required}:`)));

        if (!foreignRow) continue;
        scheduledForeignIds.add(foreignRow.id);
        replacedMissing.add(missingModel);
        scheduleReplacement(role, foreignRow.id, missingModel, foreignRow, {foreignResident: true});
    }

    return {
        replacementPlans,
        additiveMissing: assessment.missing.filter(model => !replacedMissing.has(model))
    };
}
