/**
 * @module ai/services/graph/lmsModelLaneGate
 * @summary Loader-gate helpers for LM Studio model-lane decisions inside `ensureLmsModelsLoaded`.
 */
import path                  from 'node:path';
import AiConfig              from '../../config.mjs';
import * as providerDispatch from './providerDispatch.mjs';
import {
    matchesConfiguredModelId,
    partitionLmsModelsByLaneDecision,
    readModelLaneRecordSync
} from './lmsModelLaneStore.mjs';

const lastKnownGoodByPath = new Map();

/**
 * @summary Clears the per-path last-known-good lane fallback map (used by tests to isolate runs).
 * @returns {void}
 */
export function resetLmsModelLaneFallbackCache() {
    lastKnownGoodByPath.clear();
}

/**
 * @summary Reads `AiConfig.orchestrator.lms.laneRecordPath` (or a test scalar override) and
 * partitions configured LMS models into active vs disabled sets for one readiness pass.
 * @param {Object} options
 * @param {String[]} options.models
 * @param {Object} [options.roleByModel={}]
 * @param {String|null} [options.laneRecordPath]
 * @returns {Object}
 */
export function resolveLmsModelLanePlan({models, roleByModel = {}, laneRecordPath} = {}) {
    const
        rawPath      = laneRecordPath === undefined ? AiConfig.orchestrator.lms.laneRecordPath : laneRecordPath,
        trimmedPath  = typeof rawPath === 'string' ? rawPath.trim() : '',
        resolvedPath = trimmedPath ? path.resolve(trimmedPath) : '',
        decisions    = resolvedPath
            ? readModelLaneRecordSync(resolvedPath, {fallback: lastKnownGoodByPath.get(resolvedPath) ?? null})
            : null;

    if (resolvedPath && decisions?.ok) {
        lastKnownGoodByPath.set(resolvedPath, structuredClone(decisions.lanes));
    }

    return {decisions, ...partitionLmsModelsByLaneDecision({models, roleByModel, decisions})};
}

/**
 * @summary Finds loaded LM Studio rows that belong exclusively to currently disabled lanes.
 * @param {Object} options
 * @param {Object[]} [options.rows=[]]
 * @param {Array<{model: String, lanes: String[]}>} [options.disabledModels=[]]
 * @param {String[]} [options.activeModels=[]]
 * @returns {Array<{id: String, model: String, lanes: String[]}>}
 */
export function findDisabledLmsResidents({rows = [], disabledModels = [], activeModels = []} = {}) {
    const seen = new Set(), residents = [];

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
 * @summary Unloads resident models belonging to operator-disabled lanes inside the loader queue.
 * @param {Object} options
 * @returns {Promise<{unloadedCount: Number, unloadedIds: String[], failedUnloads: Object[]}>}
 */
export async function unloadDisabledLmsResidents({
    rows, disabledModels, activeModels, assertMutationAdmitted, invokeUnloadModel,
    effectiveStallClock, clearLoadCircuit, unloadedModels, failedModels, log, allowPartial = false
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
                    model : target.model, id: target.id, lanes: target.lanes,
                    action: 'unload-disabled-lane', error: cleanError,
                    ...providerDispatch.extractCliErrorMetadata(error)
                };
            failedUnloads.push(entry);
            failedModels.push(entry);
            log?.warn?.(`[ProviderReadinessHelper] Failed to unload disabled-lane LM Studio model '${target.id}': ${cleanError}`);
            if (!allowPartial) throw new Error(`LM Studio disabled-lane unload failed for '${target.id}': ${cleanError}`, {cause: error});
        }
    }

    return {unloadedCount: unloadedIds.length, unloadedIds, failedUnloads};
}

/**
 * @summary Builds the `loadLmsModel` option shape for one configured model id.
 * @param {String} model
 * @param {Object} [contextLengths={}]
 * @param {Object} [parallels={}]
 * @returns {{shape: Object, loadOptions: Object}}
 */
export function buildLmsLoadOptions(model, contextLengths = {}, parallels = {}) {
    const contextLength = contextLengths?.[model], parallel = parallels?.[model];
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
 * @summary Builds the bounded per-role replacement plan and additive-missing list for one pass.
 * @param {Object} options
 * @returns {{replacementPlans: Object[], additiveMissing: String[]}}
 */
export function buildLmsReplacementPlans({
    assessment, diagnosedForeignByModel, activeLoadedModels, requiredModels, resolveRoleKey, buildLoadOptions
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
                role, unloadId, loadModelId, ...shape, targetShape: shape, loadOptions,
                observedContextLength: observed.contextLength, observedParallel: observed.parallel, ...extra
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

    return {replacementPlans, additiveMissing: assessment.missing.filter(model => !replacedMissing.has(model))};
}

/**
 * @summary Returns true when the configured OpenAI-compatible graph provider's LM Studio chat lane
 * is intentionally switched off in the single operator lane record.
 * @param {String} [laneRecordPath=AiConfig.orchestrator.lms.laneRecordPath]
 * @returns {Boolean}
 */
export function isChatLaneOperatorPaused(laneRecordPath = AiConfig.orchestrator.lms.laneRecordPath) {
    return AiConfig.graphProvider === 'openAiCompatible' && readModelLaneRecordSync(laneRecordPath).lanes.chat.enabled === false;
}
