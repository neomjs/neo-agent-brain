import path                from 'path';
import AiConfig            from '../../../config.mjs';
import {readSecretCarrier} from '../../../services/shared/secretCarrier.mjs';
import neuralLinkConfig    from '../../../mcp/server/neural-link/config.mjs';
import {
    buildLmsPreloadConfig,
    buildLmsRoleByModelMap,
    buildOllamaReadinessConfig,
    checkOpenAiCompatibleEmbeddingServing
} from '../../../services/graph/providerReadinessHelper.mjs';
import {
    buildOllamaServeEnv,
    buildTaskDefinitions,
    getMaxOllamaContextLength,
    resolveOllamaHostPort
} from '../taskDefinitions.mjs';
import {attachTaskAuthority} from '../taskAuthority.mjs';

/**
 * @summary Adapts an orchestrator `writeLog(level, msg)` callback into the `{info, warn, error}`
 * logger shape consumed by `providerReadinessHelper` so host-edge readiness logs land in
 * `orchestrator.log` instead of opening `mc-server-*.log`.
 * @param {Function|null} writeLog
 * @returns {Object|null}
 * @private
 */
function createTaskLogger(writeLog) {
    if (typeof writeLog !== 'function') {
        return null;
    }

    const format = (msg, meta) => meta === undefined
        ? String(msg)
        : `${msg} ${typeof meta === 'string' ? meta : JSON.stringify(meta)}`;

    return {
        info : (msg, meta) => writeLog('INFO',  format(msg, meta)),
        warn : (msg, meta) => writeLog('WARN',  format(msg, meta)),
        error: (msg, meta) => writeLog('ERROR', format(msg, meta))
    };
}

/**
 * @summary Builds the orchestrator's config-backed child-process task table.
 * @probeDisposition intervention (abort-in-flight, occupy-slot, warm-or-evict, advance-state)
 *
 * `taskDefinitions.mjs` remains the pure descriptor/default layer. This service
 * is the daemon-side use site for config-backed task composition, so it reads
 * resolved `AiConfig` leaves directly instead of threading broad value objects
 * through `Orchestrator`.
 *
 * @param {Object} options
 * @param {String} options.scriptDir Script directory.
 * @param {String} options.nodeBin Node executable.
 * @param {Number} options.neuralLinkBridgeLivenessTimeoutMs Neural Link Bridge liveness timeout.
 * @param {Function|null} [options.ensureLmsModelsLoadedFn] Optional process-free unit-test seam.
 * @param {Function|null} [options.writeLog] Optional orchestrator log callback (`(level, msg) => void`).
 * @returns {Object}
 */
export function buildConfiguredTaskDefinitions({
    scriptDir,
    nodeBin,
    neuralLinkBridgeLivenessTimeoutMs,
    ensureLmsModelsLoadedFn = null,
    writeLog                = null
}) {
    const taskLog = createTaskLogger(writeLog);
    const tasks   = buildTaskDefinitions({
        scriptDir,
        nodeBin,
        chromaDataDir       : AiConfig.engines.chroma.dataDir,
        chromaHost          : AiConfig.engines.chroma.host,
        chromaPort          : AiConfig.engines.chroma.port,
        neuralLinkBridgePort: neuralLinkConfig.port,
        neuralLinkBridgeLivenessTimeoutMs
    });

    applyConfiguredGraphLogCompaction(tasks);
    applyConfiguredMlxTask(tasks, {scriptDir});
    applyConfiguredLmsTask(tasks, {ensureLmsModelsLoadedFn, taskLog});
    applyConfiguredOllamaTask(tasks, {taskLog});

    return attachTaskAuthority(tasks);
}

/**
 * @summary Applies the graph-log compaction flags owned by AiConfig.
 * @param {Object} tasks Task table.
 * @returns {void}
 */
function applyConfiguredGraphLogCompaction(tasks) {
    if (AiConfig.orchestrator.graphLogCompaction.vacuum) {
        tasks['graphlog-compaction'].args.push('--vacuum');
    }
}

/**
 * @summary Adds the orchestrator-owned MLX server task when enabled.
 * @param {Object} tasks Task table.
 * @param {Object} options
 * @param {String} options.scriptDir Script directory.
 * @returns {void}
 */
function applyConfiguredMlxTask(tasks, {scriptDir}) {
    if (!AiConfig.orchestrator.mlx.enabled) {
        return;
    }

    tasks.mlx = {
        label  : 'mlx inference',
        command: path.resolve(scriptDir, '../mcp/server/memory-core/.venv/bin/python'),
        args   : [
            '-m',
            'mlx_lm.server',
            '--model',
            AiConfig.orchestrator.mlx.model,
            '--port',
            String(AiConfig.orchestrator.mlx.port)
        ],
        pidFileName    : 'mlx.pid',
        expectedCommand: 'mlx_lm.server'
    };
}

/**
 * @summary Adds the orchestrator-owned LM Studio server task when enabled.
 * @probeDisposition intervention (abort-in-flight, occupy-slot, warm-or-evict, advance-state)
 * @param {Object} tasks Task table.
 * @param {Object} options
 * @param {Function|null} options.ensureLmsModelsLoadedFn Optional process-free unit-test seam.
 * @returns {void}
 */
function applyConfiguredLmsTask(tasks, {ensureLmsModelsLoadedFn, taskLog}) {
    if (!AiConfig.orchestrator.lms.enabled) {
        return;
    }

    const preloadConfig  = buildLmsPreloadConfig(AiConfig),
          roleByModel    = buildLmsRoleByModelMap(AiConfig),
          requiredModels = Array.isArray(preloadConfig.models)
              ? [...new Set(preloadConfig.models.filter(Boolean))]
              : [AiConfig.orchestrator.lms.model].filter(Boolean),
          embeddingModel = AiConfig.embeddingProvider === 'openAiCompatible' &&
              requiredModels.includes(AiConfig.openAiCompatible.embeddingModel)
                  ? AiConfig.openAiCompatible.embeddingModel
                  : null;

    tasks.lms = {
        label          : 'lms server (LM Studio CLI)',
        command        : 'lms',
        args           : ['server', 'start', '--port', String(AiConfig.orchestrator.lms.port)],
        pidFileName    : 'lms.pid',
        expectedCommand: 'lms server',
        requiredModels,
        // `lms server start` is fire-and-exit: it wakes the LM Studio service and returns, so
        // the launched server never matches `expectedCommand` for the supervisor's
        // process-liveness check (`!state.running` stays permanently true). Liveness is the
        // HTTP endpoint instead — the supervisor gates the restart on this probe so a healthy
        // server is a silent no-op rather than a re-spawn loop.
        livenessProbe  : async () => {
            const {fetchOpenAiCompatibleModelIds} = await import('../../../services/graph/providerReadinessHelper.mjs');

            try {
                await fetchOpenAiCompatibleModelIds({
                    host      : AiConfig.openAiCompatible.host,
                    timeoutMs : AiConfig.orchestrator.providerReadiness.timeoutMs,
                    freshness : 'routine',
                    cacheTtlMs: AiConfig.orchestrator.providerReadiness.routineCacheTtlMs
                });
                return true;
            } catch {
                return false;
            }
        },
        postSpawn      : async () => {
            const ensureLmsModelsLoaded = ensureLmsModelsLoadedFn ||
                (await import('../../../services/graph/providerReadinessHelper.mjs')).ensureLmsModelsLoaded;

            if (requiredModels.length === 0) {
                return {
                    ready          : true,
                    loadedModels   : [],
                    requiredModels,
                    availableModels: [],
                    attempts       : 0,
                    skipped        : true,
                    reason         : 'no-openai-compatible-local-roles'
                };
            }

            return ensureLmsModelsLoaded({
                host                    : AiConfig.openAiCompatible.host,
                models                  : requiredModels,
                contextLengths          : preloadConfig.contextLengths,
                parallels               : preloadConfig.parallels,
                roleByModel,
                modelLaneStateDir       : AiConfig.orchestrator.dataDir,
                allowPartial            : true,
                attempts                : AiConfig.orchestrator.providerReadiness.attempts,
                delayMs                 : AiConfig.orchestrator.providerReadiness.delayMs,
                timeoutMs               : AiConfig.orchestrator.providerReadiness.timeoutMs,
                modelDiscoveryFreshness : 'routine',
                modelDiscoveryCacheTtlMs: AiConfig.orchestrator.providerReadiness.routineCacheTtlMs,
                ...(taskLog ? {log: taskLog} : {}),
                embeddingServingProbe   : embeddingModel
                    ? ({host, timeoutMs, lmsLoadedModels}) => checkOpenAiCompatibleEmbeddingServing({
                        host,
                        model       : embeddingModel,
                        timeoutMs,
                        apiKey      : readSecretCarrier({value: AiConfig.openAiCompatible.apiKey, file: AiConfig.openAiCompatible.apiKeyFile, valueName: 'openAiCompatible.apiKey', fileName: 'openAiCompatible.apiKeyFile'}),
                        lmsLoadedModels,
                        metadataOnly: true
                    })
                    : undefined
            });
        }
    };
}

/**
 * @summary Adds the orchestrator-owned native Ollama server task when enabled.
 * @probeDisposition intervention (abort-in-flight, occupy-slot, warm-or-evict, advance-state)
 * @param {Object} tasks Task table.
 * @returns {void}
 */
function applyConfiguredOllamaTask(tasks, {taskLog}) {
    if (!AiConfig.orchestrator.ollama.enabled) {
        return;
    }

    const readinessConfig = buildOllamaReadinessConfig(AiConfig),
          roles           = Array.isArray(readinessConfig.roles)
              ? readinessConfig.roles.filter(role => role.model)
              : [],
          requiredModels  = [...new Set(roles.map(role => role.model))];

    if (requiredModels.length === 0) {
        return;
    }

    tasks.ollama = {
        label                  : 'ollama server',
        command                : 'ollama',
        args                   : ['serve'],
        pidFileName            : 'ollama.pid',
        expectedCommand        : 'ollama serve',
        requiredModels,
        singletonPort          : resolveOllamaHostPort(readinessConfig.host),
        duplicateListenerPolicy: 'defer',
        env                    : buildOllamaServeEnv({
            host                 : readinessConfig.host,
            keepAlive            : readinessConfig.keepAlive,
            contextLength        : getMaxOllamaContextLength(roles),
            requireParallelModels: readinessConfig.requireParallelModels
        }),
        livenessProbe          : async () => {
            const {ensureOllamaModelsReady} = await import('../../../services/graph/providerReadinessHelper.mjs');

            try {
                const result = await ensureOllamaModelsReady({
                    host                 : readinessConfig.host,
                    roles,
                    keepAlive            : readinessConfig.keepAlive,
                    requireParallelModels: readinessConfig.requireParallelModels,
                    allowPartial         : true,
                    attempts             : AiConfig.orchestrator.providerReadiness.attempts,
                    delayMs              : AiConfig.orchestrator.providerReadiness.delayMs,
                    timeoutMs            : AiConfig.orchestrator.providerReadiness.timeoutMs,
                    ...(taskLog ? {log: taskLog} : {})
                });

                if (
                    result.error &&
                    result.availableModels?.length === 0 &&
                    result.attemptedModels?.length === 0
                ) {
                    return false;
                }

                return true;
            } catch {
                return false;
            }
        },
        postSpawn              : async () => {
            const {ensureOllamaModelsReady} = await import('../../../services/graph/providerReadinessHelper.mjs');

            return ensureOllamaModelsReady({
                host                 : readinessConfig.host,
                roles,
                keepAlive            : readinessConfig.keepAlive,
                requireParallelModels: readinessConfig.requireParallelModels,
                allowPartial         : true,
                attempts             : AiConfig.orchestrator.providerReadiness.attempts,
                delayMs              : AiConfig.orchestrator.providerReadiness.delayMs,
                timeoutMs            : AiConfig.orchestrator.providerReadiness.timeoutMs,
                ...(taskLog ? {log: taskLog} : {})
            });
        }
    };
}
