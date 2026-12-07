import path                            from 'path';
import {fileURLToPath}                 from 'url';
import AiConfig                        from '../../../config.mjs';
import mcConfig                        from './config.mjs';
import {readDeployedRevision}          from '../../../services/shared/deployedRevision.mjs';
import ToolService                     from '../../ToolService.mjs';
import PullRequestHistoryService       from '../../../services/github-workflow/PullRequestHistoryService.mjs';
import GraphService                    from '../../../services/memory-core/GraphService.mjs';
import {readGraphIdentityTrustByLogin} from '../../../graph/agentIdentityTrust.mjs';
import IdentityPublicationService      from '../../../services/memory-core/IdentityPublicationService.mjs';
import HealthService, {
    foldHeavyMaintenanceStarvation,
    foldServiceMemoryPressure,
    noteHealthAdvisory,
    resolveComposedBackupBlock
}                                                      from '../../../services/memory-core/HealthService.mjs';
import {foldProviderRoleResidency}  from '../../../services/shared/providerRoleResidency.mjs';
import MemoryService                from '../../../services/memory-core/MemoryService.mjs';
import SessionService               from '../../../services/memory-core/SessionService.mjs';
import SummaryService               from '../../../services/memory-core/SummaryService.mjs';
import {getAuthValidationStaleness} from '../shared/services/AuthService.mjs';
import MailboxService               from '../../../services/memory-core/MailboxService.mjs';
import PermissionService            from '../../../services/memory-core/PermissionService.mjs';
import WakeSubscriptionService      from '../../../services/memory-core/WakeSubscriptionService.mjs';
import TurnPresenceService          from '../../../services/memory-core/TurnPresenceService.mjs';
import OperatorPresenceService      from '../../../services/memory-core/OperatorPresenceService.mjs';
import MemoryCoreRecorderService    from '../../../services/memory-core/MemoryCoreRecorderService.mjs';
import {
    readDeploymentStateSnapshot,
    selectLastServiceDeath
} from '../../../services/memory-core/helpers/deploymentStateBridgeStore.mjs';
import {admitNlActions}              from '../../../services/memory-core/helpers/nlActionTelemetryStore.mjs';
import {
    admitOpenWorkWake,
    publishHostAxes,
    publishOpenWorkCopy,
    readOpenWorkWakeDelivery,
    readOwnOpenWork
} from '../../../services/memory-core/openWorkWakeIntake.mjs';
import {
    getNlTransaction,
    markNlTransactionReplayed,
    saveNlTransaction
} from '../../../services/memory-core/helpers/nlTransactionArchiveStore.mjs';
import {readSandmanHandoff}              from '../../../services/memory-core/helpers/sandmanHandoffStore.mjs';
import {readComputedRoute}               from '../../../services/memory-core/helpers/computedRouteStore.mjs';
import {createPrLaneActivityStore}       from '../../../services/memory-core/helpers/prLaneActivityStore.mjs';
import {COMPUTED_ROUTE_SIDECAR_FILENAME} from '../../../services/graph/computedRouteResult.mjs';
import {exploreLaneLandscape}            from '../../../services/graph/exploreLaneLandscape.mjs';
import {exploreMemoryHistory}            from '../../../services/memory-core/helpers/exploreMemoryHistory.mjs';
import {makeChatModelGenerate}           from '../../../services/memory-core/helpers/chatModelGenerate.mjs';
import {
    makeLandscapeCensusSource,
    makeRefusingCensusPageReader
}                                    from '../../../services/graph/laneLandscapeCensusSource.mjs';
import {synthesizeTemporalBirdView}  from '../../../services/memory-core/helpers/temporalBirdViewSynthesizer.mjs';
import {
    projectVectorGenerationHealth,
    resolveVectorGenerationElectionDir
}                                    from '../../../services/shared/vector/generationElectionStore.mjs';
import {evaluateCorpusProjectionFreshness} from '../../../services/graph/corpusProjectionContract.mjs';
import {readCorpusProjectionReceipt}       from '../../../services/graph/corpusProjectionReceiptStore.mjs';
import MemoryCoreConfig                    from './config.mjs';
import {
    admitCommunityBatch,
    areHostedCommunityToolsVisible,
    assertHostedCommunityToolAllowed,
    getHostedCommunityBoundaryRejection,
    getCommunitySourceHealth,
    hostedCommunityToolNames
} from './communityBatchTool.mjs';
import {
    assertCommunityActivityToolBoundary,
    claimCommunityActivityTask,
    getCommunityActivity,
    getCommunityActivityAttentionCounts,
    getCommunityActivityContent,
    markCommunityActivitySeen
} from './communityActivityTool.mjs';

const __filename      = fileURLToPath(import.meta.url);
const __dirname       = path.dirname(__filename);
const openApiFilePath = path.join(__dirname, 'openapi.yaml');

const readDeploymentInspection = args => readDeploymentStateSnapshot({
    filePath    : AiConfig.orchestrator.deploymentStateBridge.snapshotPath,
    staleAfterMs: args?.staleAfterMs ?? AiConfig.orchestrator.deploymentStateBridge.staleAfterMs,
    maxBytes    : AiConfig.orchestrator.deploymentStateBridge.maxSnapshotBytes
});

/**
 * @summary Extends the deployment inspection with an opt-in, identity-authorized mailbox
 * read-state observation while preserving the snapshot-only shape when the request is absent.
 * @param {Object} [args]
 * @returns {Promise<Object>}
 */
const inspectDeployment = async args => {
    const inspection = await readDeploymentInspection(args);

    if (!args?.mailboxReadState) {
        return inspection
    }

    return {
        ...inspection,
        mailboxReadState: await MailboxService.inspectReadState(args.mailboxReadState)
    }
};

/**
 * @summary Serves the Dream Pipeline handoff from Memory Core's resolved prod/test path.
 * @param {Object} [args]
 * @param {Number} [args.staleAfterMs] Optional override of the store's freshness window.
 * @param {String|String[]} [args.sections] Optional handoff section filter (`['goldenPath']` default, `'all'` / `['*']` for full file).
 * @returns {Promise<Object>} Handoff content/sections and its read/freshness state.
 */
const readSandmanHandoffTool = args => readSandmanHandoff({
    filePath    : mcConfig.handoffFilePath,
    staleAfterMs: args?.staleAfterMs,
    sections    : args?.sections
});

/**
 * @summary Serves the computed Golden Path sidecar beside the handoff, with the corpus-projection
 * admission for its consumer — the plane's route, for a cockpit that cannot read the plane's files.
 * The projection leaves are read here, at the use site, and handed on as values.
 * @returns {Promise<Object>} `{status, reason, details, path, mtimeMs, route, admission}`
 */
const readComputedRouteTool = () => readComputedRoute({
    filePath         : path.join(path.dirname(mcConfig.handoffFilePath), COMPUTED_ROUTE_SIDECAR_FILENAME),
    projectionEnabled: AiConfig.orchestrator.corpusProjection.enabled,
    receiptPath      : AiConfig.orchestrator.corpusProjection.receiptPath,
    sourceRepository : AiConfig.orchestrator.corpusProjection.sourceRepository,
    sourceRef        : AiConfig.orchestrator.corpusProjection.sourceRef
});

const prLaneActivityStore = createPrLaneActivityStore();

/**
 * @summary Serves the Fleet activity feed's PR/lane slot from the corpus the orchestrator materializes —
 * the plane's answer for a Fleet that carries no corpus of its own. The root leaf is read here, at the
 * use site, and handed on as a value.
 * @param {Object} [args]
 * @param {Number} [args.limit] Maximum events; the slot's default when omitted.
 * @param {Boolean} [args.prEvents] `false` answers no pull-request events (the caller's PR contributor is its own producer).
 * @returns {Promise<Object>} `{capability, counts, events, corpusIndexedAt}`
 */
const readPrLaneActivityTool = args => prLaneActivityStore.read({
    root        : AiConfig.orchestrator.corpusProjection.materializedRoot,
    graphService: GraphService,
    limit       : args?.limit,
    prEvents    : args?.prEvents !== false
});

// `explore_memory_history` — the Memory/session temporal Bird View runtime op. The pure composition
// (`exploreMemoryHistory`) is dependency-injected; this handler binds the impure edges at the MC server:
// the recency spine + semantic enrichment ride `MemoryService`; synthesis reuses the generation model
// already owned by `SessionService` instead of rebuilding provider config at the tool boundary; and
// the `unified` roster is the union of the who-is-online buckets (every AgentIdentity sits in exactly one).
// The real clock is injected here; the composition stays deterministic on the value it receives.
// `explore_lane_landscape` — the CURRENT-STATE Bird View, the third self-awareness context slot beside
// the two historical views. It carries no window: the historical tools answer "what happened in
// [start, end)", this one answers "what IS the structure right now", so `capturedAt` is its honest key.
// The pure composition is dependency-injected; this handler binds the impure edges at the MC server —
// the graph census reads and the live chat model. Both reads resolve through their owning service at
// call time (never captured here), so a store re-open cannot leave the census reading a dead database.
/**
 * @summary Reads the lane-landscape census traversal bounds from the Memory Core child Provider.
 *
 * Only the census bounds are read here now. The GitHub repository/query fan-out that used to sit
 * beside them came from the GitHub Workflow child — a HOST-EDGE provider — and reading it from the
 * cloud plane's own server was the plane violation this ticket exists for. Reading at call time still
 * preserves reactive overlay/env resolution and fails loud when the provider is not wired, instead of
 * masking the boundary with local defaults.
 *
 * @returns {{census: {edgeLimit: Number, maxPages: Number, pageLimit: Number}}}
 */
const readLaneLandscapeConfig = () => ({
    census: {
        edgeLimit: MemoryCoreConfig.laneLandscapeRelationEdgeLimit,
        maxPages : MemoryCoreConfig.laneLandscapeCensusMaxPages,
        pageLimit: MemoryCoreConfig.laneLandscapeCensusPageLimit
    }
});

/**
 * Why the open-work census is unavailable from this server, in this plane's own vocabulary.
 *
 * A GitHub read is host-edge **by design**, not by accident or outage: the credentials and the
 * workflow services that own them live at the edge. A container should therefore say which boundary
 * it cannot cross rather than report a generic degradation, since the two call for different
 * responses — one is a deployment fact, the other invites someone to go looking for a fault. The
 * string reaches an operator through the census walk's reason, so it names the boundary, not the
 * symptom.
 * @type {String}
 */
const censusUnavailableOnThisPlane =
    'the open-work census reads GitHub, which is a host-edge capability this cloud-plane server does not carry';

const exploreLaneLandscapeOp = () => {
    const {census} = readLaneLandscapeConfig();

    return exploreLaneLandscape({
        now : new Date(),
        deps: {
            // The graph still supplies relation edges — the one thing it genuinely owns — through its RLS
            // seam. The open-work census does NOT resolve here: it reads GitHub, which is host-edge, so
            // this server refuses the read instead of reaching across the plane for it.
            //
            // Refusing rather than omitting, because `makeLandscapeCensusSource` is fail-closed on its
            // injections: dropping the readers would throw and take `explore_lane_landscape` down with the
            // plane violation. Refusing rather than returning an empty page, because an empty page reports
            // `hasNextPage: false` — the walk would call that PROVEN exhaustion and the tool would assert
            // zero open issues and zero open pull requests, a confident-wrong answer indistinguishable
            // from a genuinely empty backlog. A refusal lands as `exhausted: false` with a reason,
            // callers derive `coverage.degraded` from that, and the counts stay `unknown`.
            ...makeLandscapeCensusSource({
                fetchIssuesPage      : makeRefusingCensusPageReader(censusUnavailableOnThisPlane),
                fetchPullRequestsPage: makeRefusingCensusPageReader(censusUnavailableOnThisPlane),
                listEdgeRecordsByType: args => GraphService.listEdgeRecordsByType(args),
                pageLimit            : census.pageLimit,
                maxPages             : census.maxPages,
                edgeLimit            : census.edgeLimit
            }),
            generate: makeChatModelGenerate({
                // SessionService is the Memory Core server's model owner and completes startup before tools
                // dispatch. Read the live model at call time; do not thread AiConfig leaves into a second builder.
                buildModel: () => SessionService.model
            })
        }
    })
};

const exploreMemoryHistoryOp = args => exploreMemoryHistory({
    partition  : args?.partition,
    preset     : args?.preset,
    windowStart: args?.windowStart,
    windowEnd  : args?.windowEnd,
    now        : new Date(),
    deps       : {
        queryRecentTurns: MemoryService.queryRecentTurns.bind(MemoryService),
        queryMemories   : MemoryService.queryMemories.bind(MemoryService),
        generate        : makeChatModelGenerate({
            // SessionService is the Memory Core server's model owner and completes startup before tools
            // dispatch. Read the live model at call time; do not thread AiConfig leaves into a second builder.
            buildModel: () => SessionService.model
        }),
        listIdentities: async () => {
            // Every rostered identity, regardless of liveness bucket — this leg is a roster census,
            // not an availability question. `dark` and `neverConnected` were split OUT of `idle`
            // when who_is_online learned to distinguish membership from freshness; omitting them
            // here would silently shrink the census the moment an identity went quiet.
            const {online, idle, dark, neverConnected, benched} = await WakeSubscriptionService.whoIsOnline();
            return [...(online || []), ...(idle || []), ...(dark || []), ...(neverConnected || []), ...(benched || [])]
        },
        // the team-visible session-summary coverage leg — recovers the peer sessions the tenant-bound
        // recency walk structurally cannot see (query_recent_turns is caller-userId-bound)
        listSummaries: SummaryService.listSummaries.bind(SummaryService)
    }
});

// `explore_pull_request_history` keeps source ownership and synthesis ownership explicit: GitHub Workflow
// retrieves the resolved-PR census plus canonical conversations, while this Memory Core boundary injects
// the shared temporal runner and its live model. The real clock is request-scoped so the source service stays
// deterministic and never imports Memory Core helpers or inference configuration.
const explorePullRequestHistoryOp = args => PullRequestHistoryService.explorePullRequestHistory(args, {
    runTemporal: synthesizeTemporalBirdView,
    generate   : makeChatModelGenerate({
        buildModel: () => SessionService.model
    }),
    now             : new Date(),
    readTrustByLogin: () => readGraphIdentityTrustByLogin(GraphService.db?.storage?.db)
});

const ALL_FEATURES_OPERATIONAL_DETAIL = 'All features are operational';

/**
 * @summary Reads the shared projection receipt and classifies its declared SLA for MC health.
 * Disabled remains explicit but non-degrading; enabled missing/mismatched receipts are degraded.
 * @param {Number} [now=Date.now()] Evaluation clock.
 * @returns {Promise<Object>}
 */
async function readCorpusProjectionFreshness(now = Date.now()) {
    const config = AiConfig.orchestrator.corpusProjection;

    if (!config.enabled) {
        return {
            status                 : 'disabled',
            posture                : 'disabled',
            reasonCodes            : ['projection-disabled'],
            staleFacets            : [],
            sourceRepository       : config.sourceRepository || null,
            sourceRef              : config.sourceRef || null,
            availableCorpusRevision: null
        }
    }

    try {
        const receipt = await readCorpusProjectionReceipt(config.receiptPath);

        if (!receipt) {
            return evaluateCorpusProjectionFreshness({receipt, now})
        }

        if (receipt?.sourceRepository !== config.sourceRepository || receipt?.sourceRef !== config.sourceRef) {
            return {
                status                  : 'unavailable',
                posture                 : 'degraded',
                reasonCodes             : ['source-identity-mismatch'],
                staleFacets             : ['issues', 'pulls', 'discussions'],
                sourceRepository        : receipt?.sourceRepository ?? null,
                sourceRef               : receipt?.sourceRef ?? null,
                availableCorpusRevision : receipt?.availableCorpusRevision ?? null,
                expectedSourceRepository: config.sourceRepository,
                expectedSourceRef       : config.sourceRef
            }
        }

        return evaluateCorpusProjectionFreshness({receipt, now})
    } catch (error) {
        return {
            status                 : 'unavailable',
            posture                : 'degraded',
            reasonCodes            : ['receipt-read-failed'],
            staleFacets            : ['issues', 'pulls', 'discussions'],
            sourceRepository       : null,
            sourceRef              : null,
            availableCorpusRevision: null,
            error                  : error.message
        }
    }
}


/**
 * @summary Reconciles base Memory Core health with measured WAL and orchestrator maintenance state.
 *
 * A fresh asynchronous backlog is expected and leaves the base verdict unchanged. Once the shared
 * drain classifier reports `stalled`, the server serves with impaired recall and the composed
 * `status` becomes `degraded` (an existing `unhealthy` verdict wins). A degraded backup, a stale
 * corpus projection or provider admission served from the validation cache are advisories on a
 * serving plane: `status` is untouched, `posture` reads `attention`, `advisories[]` names the axis
 * with its reason codes, the all-clear line withdraws, and the details name the observed cause.
 * Stale/unavailable bridge state is explicit but cannot authorize a current backup advisory. This
 * projection is diagnostic-only and never repairs either subsystem.
 *
 * @param {Object} options
 * @param {Object} options.health Base HealthService response.
 * @param {Object} options.memoryWalDrain Measured MemoryService drain response.
 * @param {Object} options.plane Observed Memory Core plane identity.
/**
 * @summary Projects the bounded readiness state of the `identity-publication` dependency.
 * @param {Object|null} snapshot Output of `IdentityPublicationService.getIdentityPublicationSnapshot()`.
 * @returns {{ready: Boolean, state: String, code: String|null}}
 */
export function describeIdentityPublicationHealth(snapshot) {
    if (snapshot?.state === 'available') {
        return {ready: true, state: 'available', code: null};
    }

    return {
        ready: false,
        state: typeof snapshot?.state === 'string' && snapshot.state ? snapshot.state : 'unavailable',
        code : typeof snapshot?.code === 'string' && snapshot.code ? snapshot.code : 'publication-unavailable'
    };
}

/**
 * @summary Composes the full Memory Core healthcheck payload from HealthService and fresh tool-layer state.
 * @param {Object} options
 * @param {Object} options.health Base healthcheck payload.
 * @param {Object} options.memoryWalDrain Current WAL drain projection.
 * @param {Object} options.plane Served plane `{id, dataRoot}`.
 * @param {Object|null} [options.vectorGeneration=null] Vector-generation election health.
 * @param {Object|null} [options.deploymentInspection=null] Current orchestrator bridge inspection.
 * @param {String} [options.serviceKey='mc-server'] Compose service key for the last-death projection.
 * @param {Object|null} [options.corpusProjectionFreshness=null] Shared receipt SLA classification.
 * @param {Number} [options.starvationNow=Date.now()] Receipt-freshness clock.
 * @param {Number|null} [options.starvationStaleAfterMs=null] Receipt-freshness bound.
 * @param {Object|null} [options.identityPublication=null] Request-fresh `identity-publication` readiness state.
 * @returns {Object}
 */
export function composeMemoryCoreHealthcheck({
    health,
    memoryWalDrain,
    plane,
    vectorGeneration = null,
    deploymentInspection = null,
    serviceKey = 'mc-server',
    corpusProjectionFreshness = null,
    starvationNow = Date.now(),
    starvationStaleAfterMs = null,
    residencyStaleAfterMs = null,
    deathChannelEnabled = null,
    identityPublication = null
}) {
    const
        bridgeReceipt   = deploymentInspection?.ok === true
            ? deploymentInspection.snapshot?.maintenance?.lastBackup ?? null
            : null,
        backupBlock     = resolveComposedBackupBlock(health.backup, bridgeReceipt),
        rawBackupHealth = deploymentInspection?.ok === true
            ? deploymentInspection.snapshot?.maintenance?.health ?? null
            : null,
        backupHealth    = rawBackupHealth && bridgeReceipt?.backup
            ? (() => {
                const
                    restorable  = 'restorable' in rawBackupHealth
                        ? rawBackupHealth.restorable
                        : (backupBlock.restorable ?? null),
                    reasonCodes = Array.isArray(rawBackupHealth.reasonCodes)
                        ? [...rawBackupHealth.reasonCodes]
                        : [];

                if (restorable === false && !reasonCodes.includes('backup-bundle-not-restorable')) {
                    reasonCodes.push('backup-bundle-not-restorable');
                }

                return {
                    ...rawBackupHealth,
                    status: restorable === false && rawBackupHealth.status === 'healthy'
                        ? 'degraded'
                        : rawBackupHealth.status,
                    reasonCodes,
                    restorable
                };
            })()
            : rawBackupHealth,
        maintenance     = {
            observationStatus: deploymentInspection?.status ?? 'unavailable',
            backup           : backupHealth
        },
        response       = {
            ...health,
            backup   : backupBlock,
            memoryWalDrain,
            plane,
            vectorGeneration,
            maintenance,
            lastDeath: selectLastServiceDeath(deploymentInspection, serviceKey, {
                // The config read belongs to the consumer, not the helper: a channel switched off means
                // "no death" is the expected answer, and only this layer knows whether it is off.
                channelEnabled: deathChannelEnabled ?? AiConfig.orchestrator.deploymentStateBridge.includeEvents
            }),
            corpusProjectionFreshness,
            ...(identityPublication ? {identityPublication} : {})
        },
        drainStalled   = memoryWalDrain.state === 'stalled',
        backupDegraded = backupHealth?.status === 'degraded',
        projectionDegraded = corpusProjectionFreshness?.posture === 'degraded',
        // Admission staleness (a provider validation outage being survived on cached identities) is
        // an advisory like the maintenance signals: the plane serves, and the operator reads the
        // outage under `posture` / `advisories`. Read per-call so the signal clears the moment any
        // fresh provider validation lands.
        authDegraded   = getAuthValidationStaleness().size > 0;

    // `status` is the serving verdict and only a serving impairment moves it (a stalled embed drain:
    // writes the reader cannot yet recall). Backup durability, corpus projection freshness and
    // admission staleness are advisories on the same payload; see HealthService#noteHealthAdvisory.
    let composed = {
        ...response,
        posture   : health.posture ?? 'clear',
        advisories: Array.isArray(health.advisories) ? [...health.advisories] : [],
        details   : Array.isArray(health.details) ? [...health.details] : []
    };

    if (drainStalled) {
        composed.status  = health.status === 'unhealthy' ? 'unhealthy' : 'degraded';
        composed.details = composed.details.filter(detail => detail !== ALL_FEATURES_OPERATIONAL_DETAIL);
        composed.details.push(
            `Memory WAL embed drain is stalled: ${memoryWalDrain.pendingDrainDepth} pending records; ` +
            `oldest pending age ${memoryWalDrain.oldestPendingAgeMs} ms exceeds the ` +
            `${memoryWalDrain.stallThresholdMs} ms threshold.`
        )
    }

    if (backupDegraded) {
        const reasonCodes = Array.isArray(backupHealth.reasonCodes) && backupHealth.reasonCodes.length > 0
            ? backupHealth.reasonCodes.join(', ')
            : 'see maintenance.backup';

        noteHealthAdvisory(composed, {axis: 'backup', state: 'degraded', reasonCodes: backupHealth.reasonCodes ?? []});
        composed.details.push(`Backup maintenance is degraded: ${reasonCodes}.`)
    }

    if (projectionDegraded) {
        const reasonCodes = Array.isArray(corpusProjectionFreshness.reasonCodes) &&
            corpusProjectionFreshness.reasonCodes.length > 0
            ? corpusProjectionFreshness.reasonCodes.join(', ')
            : 'see corpusProjectionFreshness';

        noteHealthAdvisory(composed, {
            axis       : 'corpusProjectionFreshness',
            state      : 'degraded',
            reasonCodes: corpusProjectionFreshness.reasonCodes ?? []
        });
        composed.details.push(`Core corpus projection freshness is degraded: ${reasonCodes}.`)
    }

    if (authDegraded) {
        const rows = [...getAuthValidationStaleness().entries()]
            .map(([mode, {since, user}]) => `${mode} (identity '${user}', stale since ${new Date(since).toISOString()})`);

        noteHealthAdvisory(composed, {axis: 'providerAdmission', state: 'stale', modes: rows});
        composed.details.push(
            'Provider PAT admission is degraded — identities are being served from the ' +
            `validation cache while the provider cannot be asked: ${rows.join('; ')}.`
        )
    }

    // Heavy-maintenance starvation rides the SAME request-fresh deployment inspection and folds at
    // THIS composed surface — the MCP healthcheck tool, the Docker healthcheck, and the
    // container-health controllers — and deliberately NOT into `HealthService`'s own payload:
    // `ensureHealthy()` gates tool admission on that payload, and a starved maintenance lane must
    // never block capabilities it does not affect (semantic recall stays dispatchable while this
    // composed surface carries the starvation advisory under `posture` / `advisories`; `status` is
    // untouched). Per-tool-call composition makes the consumption request-fresh by construction —
    // no cache can blind the verdict. All advisory-authority guards (fresh degraded receipt only;
    // unknown is recorded as inconclusive; disabled/stale/unavailable never raise the posture;
    // unhealthy wins; the all-clear line is withdrawn) live in the pure fold.
    try {
        const starvationPayload = {...composed};

        foldHeavyMaintenanceStarvation({
            payload     : starvationPayload,
            inspection  : deploymentInspection,
            now         : starvationNow,
            staleAfterMs: starvationStaleAfterMs
        });

        composed = starvationPayload
    } catch (error) {
        // The bridge section is additive observability, never healthcheck availability authority.
        // Fold against a clone so a malformed receipt cannot partially degrade the response before
        // failing; preserve the stronger base verdict and expose the bounded diagnostic instead.
        composed.heavyMaintenanceStarvation = {
            state  : 'fold-error',
            posture: null,
            error  : error?.message ?? String(error)
        }
    }

    // A service AT its memory ceiling rides the SAME request-fresh inspection and folds at THIS
    // surface, under the same boundary as starvation above: never into `HealthService`'s payload,
    // because `ensureHealthy()` gates tool admission on that and a thrashing lane must not withdraw
    // capabilities it does not affect. The orchestrator detected this condition and published it on
    // the service record for a full incident while every aggregate surface still read healthy —
    // detection without a consumer is not a diagnosis.
    try {
        const pressurePayload = {...composed};

        foldServiceMemoryPressure({
            payload     : pressurePayload,
            inspection  : deploymentInspection,
            now         : starvationNow,
            staleAfterMs: starvationStaleAfterMs
        });

        composed = pressurePayload
    } catch (error) {
        composed.serviceMemoryPressure = {
            state: 'fold-error',
            atCap: [],
            error: error?.message ?? String(error)
        }
    }

    try {
        const residencyPayload = {
            ...composed,
            advisories: [...composed.advisories],
            details   : [...composed.details]
        };

        foldProviderRoleResidency({
            payload                     : residencyPayload,
            inspection                  : deploymentInspection,
            now                         : starvationNow,
            staleAfterMs                : residencyStaleAfterMs ?? starvationStaleAfterMs ?? AiConfig.orchestrator.deploymentStateBridge.staleAfterMs,
            noteAdvisory                : noteHealthAdvisory,
            allFeaturesOperationalDetail: ALL_FEATURES_OPERATIONAL_DETAIL
        });

        composed = residencyPayload
    } catch (error) {
        composed.providerRoleResidency = {
            state: 'fold-error',
            error: error?.message ?? String(error)
        }
    }

    return composed
}

/**
 * @summary Accepts an A2A message at the durable WAL boundary and defers its derived graph
 * projection so graph saturation cannot withhold the write receipt.
 *
 * The request's Memory Core session rides as an option, as `recordSeen` does below: the session
 * `add_memory` saves under, which a sunset handover keeps as its writer. The wire cannot set it.
 * @param {Object} args add_message arguments.
 * @returns {Promise<Object>}
 */
const addMessageTool = args => MailboxService.addMessage(args, {deferProjection: true, serverSessionId: SessionService.currentSessionId});

/**
 * @summary The ordinary model-visible mailbox boundary — the only place an ordinary listing records `seenAt`.
 *
 * `MailboxService.listMessages` defaults `recordSeen` to false, so a direct service read cannot
 * stamp by omission. That is the whole safety argument, and it replaces an earlier design that
 * keyed on caller identity: `SwarmHeartbeatService` binds the polled agent as the request identity
 * before reading that agent's own inbox, so an owner-identity test ADMITS the background sweep
 * rather than excluding it. Caller identity proves mailbox authority, not display authority.
 *
 * Arming it here means the heartbeat and the diagnostics scripts are safe by construction — they
 * never cross this boundary — instead of safe because a predicate happened to exclude them. The
 * explicit validated `observer` request is a separate non-stamping service mode; it is not a generic
 * caller-controlled `recordSeen` switch, and ordinary calls keep this wrapper's `recordSeen: true`.
 *
 * Passed as the SECOND argument rather than folded into `args`, matching `addMessageTool` directly
 * above. Two reasons, and the first is mechanical: the Zod facade strips keys the operation schema
 * does not declare, so an options key smuggled through `args` would read `undefined` in production
 * while every unit test that constructs the call directly still passed. The second is that seen is
 * not a caller decision — an agent must not be able to suppress or forge it from the wire.
 * @param {Object} args
 * @returns {Promise<Object>}
 */
const listMessagesTool = args => MailboxService.listMessages(args, {recordSeen: true});

/**
 * @summary The model-visible message-detail boundary — stamps recipient `readAt` unless `keepUnread: true` or `observer` is set.
 * @param {Object} args
 * @returns {Promise<Object>}
 */
const getMessageTool = args => MailboxService.getMessage(args, {recordRead: true});

/**
 * @summary Read the authenticated process identity without probing dependencies, or run the full health check.
 * @param {Object} [args] `scope: 'plane'` selects identity only; it makes no health assertion.
 * @returns {Promise<Object>}
 */
export async function readMemoryCoreHealthcheck(args) {
    if (args?.scope === 'plane') {
        return {
            plane           : {id: mcConfig.plane.id, dataRoot: mcConfig.plane.dataRoot},
            deployedRevision: readDeployedRevision()
        }
    }

    let identityPublicationSnapshot = null;
    try {
        identityPublicationSnapshot = IdentityPublicationService.getIdentityPublicationSnapshot();
    } catch {
        identityPublicationSnapshot = {state: 'unavailable', code: 'publication-probe-error'};
    }

    return composeMemoryCoreHealthcheck({
        health                   : await HealthService.healthcheck(args),
        memoryWalDrain           : await MemoryService.describeDrainState(),
        plane                    : {id: mcConfig.plane.id, dataRoot: mcConfig.plane.dataRoot},
        corpusProjectionFreshness: await readCorpusProjectionFreshness(),
        // Fresh bridge truth only. The composer keeps stale/unavailable observations explicit but
        // prevents either from authorizing a backup degradation.
        deploymentInspection: await readDeploymentInspection(),
        serviceKey          : 'mc-server',
        // The starvation receipt is bounded by its producer's cadence, not the bridge snapshot's:
        // the snapshot is rewritten every 30s, the receipt only on a watchdog run. The formula
        // couples this bound to that cadence so fresh bridge writes cannot make old receipts current.
        starvationStaleAfterMs: AiConfig.orchestrator.heavyMaintenanceLease.starvationReceiptStaleAfterMs,
        residencyStaleAfterMs : AiConfig.orchestrator.deploymentStateBridge.staleAfterMs,
        // Elected + parked vector-generation identities; a plane without an election reads missing.
        // Generation-cutover acceptance consumes this block.
        vectorGeneration         : await projectVectorGenerationHealth({
            dir: resolveVectorGenerationElectionDir({planeDataRoot: mcConfig.plane.dataRoot})
        }),
        identityPublication      : describeIdentityPublicationHealth(identityPublicationSnapshot)
    })
}

const serviceMapping = {
    add_memory           : MemoryService          .addMemory               .bind(MemoryService),
    get_mcp_tool_handbook: toolId => toolService.getToolHandbook(toolId),
    // `SummaryService.deleteAllSummaries` stays as the tenant-safe internal primitive (the
    // multi-tenant scoped-delete guard + future gated cleanups reuse it) but is deliberately
    // NOT agent-callable: a mass-destructive op does not belong on the MCP surface, and any
    // confirmation an agent can supply is not a guard. An operator path, if ever needed,
    // routes through DestructiveOperationGuard — never through tool re-exposure.
    get_all_summaries          : SummaryService         .listSummaries           .bind(SummaryService),
    get_community_source_health: getCommunitySourceHealth,
    get_context_frontier       : MemoryService          .getContextFrontier      .bind(MemoryService),
    get_graph_scene            : GraphService           .readSceneGraph          .bind(GraphService),
    get_neighbors              : GraphService           .getNeighbors            .bind(GraphService),
    get_node                   : GraphService           .getNode                 .bind(GraphService),
    get_session_memories       : MemoryService          .listMemories            .bind(MemoryService),
    // Health payload + the OBSERVED plane identity: a deployment manifest's desired-vs-observed
    // comparison needs each process to REPORT what it resolved — host-side re-derivation cannot
    // populate an observed column. Read from the SAME per-server config the boot assertion
    // verified (`Server.aiConfig` === this singleton) — never a second Provider, so a custom
    // child overlay can never verify one identity and report another.
    //
    // `memoryWalDrain` is folded in here rather than becoming a new tool: "is my write visible yet?"
    // is a liveness question, and the MCP surface is capped — a dedicated drain tool would spend a
    // slot on something an existing read already answers. Without it the `add_memory` disclosure
    // would only relocate the uncertainty: a caller told "queryability is deferred" needs somewhere
    // to CONFIRM visibility rather than a caveat and no instrument.
    healthcheck                 : readMemoryCoreHealthcheck,
    mutate_frontier             : MemoryService          .mutateFrontier          .bind(MemoryService),
    pre_brief_session           : MemoryService          .preBriefSession         .bind(MemoryService),
    query_hybrid_graph          : GraphService           .queryNodeTopology       .bind(GraphService),
    query_raw_memories          : MemoryService          .queryMemories           .bind(MemoryService),
    query_recent_turns          : MemoryService          .queryRecentTurns        .bind(MemoryService),
    query_summaries             : SummaryService         .querySummaries          .bind(SummaryService),
    explore_lane_landscape      : exploreLaneLandscapeOp,
    explore_memory_history      : exploreMemoryHistoryOp,
    explore_pull_request_history: explorePullRequestHistoryOp,
    search_nodes                : GraphService           .searchNodes             .bind(GraphService),
    get_memory_core_tool_metrics:
                              MemoryCoreRecorderService.getMemoryCoreToolMetrics.bind(MemoryCoreRecorderService),
    add_message                            : addMessageTool,
    admit_open_work_wake                   : admitOpenWorkWake,
    read_open_work_wake_delivery           : readOpenWorkWakeDelivery,
    publish_host_axes                      : publishHostAxes,
    publish_open_work_copy                 : publishOpenWorkCopy,
    read_own_open_work                     : readOwnOpenWork,
    get_community_activity                 : getCommunityActivity,
    get_community_activity_attention_counts: getCommunityActivityAttentionCounts,
    get_community_activity_content         : getCommunityActivityContent,
    list_messages                          : listMessagesTool,
    get_message                            : getMessageTool,
    query_messages                         : MailboxService         .queryMessages           .bind(MailboxService),
    get_rem_pipeline_state                 : HealthService          .getRemPipelineState     .bind(HealthService),
    get_sqlite_holder_diagnostics:
                              HealthService          .getSqliteHolderDiagnostics.bind(HealthService),
    get_deployment_state_snapshot    : readDeploymentInspection,
    inspect_deployment               : inspectDeployment,
    get_sandman_handoff              : readSandmanHandoffTool,
    get_computed_route               : readComputedRouteTool,
    get_pr_lane_activity             : readPrLaneActivityTool,
    mark_read                        : MailboxService         .markRead                .bind(MailboxService),
    archive_message                  : MailboxService         .archiveMessage          .bind(MailboxService),
    delete_message                   : MailboxService         .deleteMessage           .bind(MailboxService),
    transition_task                  : MailboxService         .transitionTask          .bind(MailboxService),
    grant_permission                 : PermissionService      .grantPermission         .bind(PermissionService),
    revoke_permission                : PermissionService      .revokePermission        .bind(PermissionService),
    list_permissions                 : PermissionService      .listPermissions         .bind(PermissionService),
    get_identity_publication_snapshot: IdentityPublicationService.getIdentityPublicationSnapshot.bind(IdentityPublicationService),
    get_identity_publication_lineage : IdentityPublicationService.getIdentityPublicationLineage.bind(IdentityPublicationService),
    manage_wake_subscription         : WakeSubscriptionService.manage                  .bind(WakeSubscriptionService),
    claim_community_activity_task    : claimCommunityActivityTask,
    mark_community_activity_seen     : markCommunityActivitySeen,
    record_turn_presence             : TurnPresenceService    .recordTurnPresence      .bind(TurnPresenceService),
    set_operator_presence            : OperatorPresenceService.setOperatorPresence     .bind(OperatorPresenceService),
    admit_community_batch            : admitCommunityBatch,
    who_is_online                    : WakeSubscriptionService.whoIsOnline             .bind(WakeSubscriptionService),
    purge_session                    : SessionService         .purgeSession            .bind(SessionService),
    resume_session                   : SessionService         .validateSessionForResume.bind(SessionService),
    set_session_id                   : SessionService         .setSessionId            .bind(SessionService),
    // Neural Link's durable data, relocated off the host's own SQLite file onto the one graph.
    // NL itself stays host-resident — it drives a real browser — so every one of these is
    // HOST-INITIATED: the host asks, the container answers. `admit_nl_actions` is additionally WRITE-ONLY
    // by contract, which is why there is no `get_nl_actions` beside it and why its absence is asserted.
    save_nl_transaction         : saveNlTransaction,
    get_nl_transaction          : getNlTransaction,
    mark_nl_transaction_replayed: markNlTransactionReplayed,
    admit_nl_actions            : admitNlActions
};

const toolService = Neo.create(ToolService, {
    compactToolDescriptions     : true,
    compactToolSchemas          : true,
    openApiFilePath,
    serviceMapping,
    toolListDescriptionMaxLength: 120
});

const _callTool = toolService.callTool.bind(toolService);

/**
 * @summary Creates the internal Memory Core facade around one call-time transport resolver.
 *
 * Production keeps the reactive Provider read at the use site. Tests inject a closed-over literal
 * resolver into a separate facade instead of mutating the shared AiConfig singleton. The resolver
 * is never part of MCP arguments or tool options, so callers cannot forge transport authority.
 *
 * @param {Object} [dependencies]
 * @param {Function} [dependencies.resolveTransport]
 * @returns {{callTool: Function, listTools: Function}}
 */
const createTransportVisibleToolFacade = ({
    resolveTransport=() => MemoryCoreConfig.transport
} = {}) => {
    /**
     * @summary Applies hosted-transport visibility before returning Memory Core tools/list.
     * @param {Object} [options]
     * @returns {{tools: Object[], nextCursor: String|undefined}}
     */
    const listTools = ({cursor=0, limit, toolProjection} = {}) => {
        const transport = resolveTransport();

        const allTools = toolService.listTools({toolProjection}).tools.filter(tool => (
            !hostedCommunityToolNames.has(tool.name) || areHostedCommunityToolsVisible(transport)
        ));

        if (!limit) return {tools: allTools, nextCursor: undefined};

        const
            start = Number(cursor) || 0,
            end   = start + limit;

        return {
            tools     : allTools.slice(start, end),
            nextCursor: end < allTools.length ? String(end) : undefined
        }
    };

    /**
     * @summary Applies the hosted-transport guard before Memory Core tool dispatch.
     * @param {String} name
     * @param {Object} args
     * @param {Object} [options]
     * @returns {Promise<Object>}
     */
    const callTool = async (name, args, options = {}) => {
        const
            t0          = Date.now(),
            // Keep the diagnostics observer out of its own unfinished snapshot. Its completion
            // is still recorded below, preserving aggregate latency without a false active row.
            telemetryId = name === 'get_memory_core_tool_metrics'
                ? null
                : MemoryCoreRecorderService.beginToolCall({toolName: name, args, t0});

        let result, success = false, error = null;

        try {
            assertCommunityActivityToolBoundary(name, args);
            assertHostedCommunityToolAllowed(name, resolveTransport());
            const boundaryRejection = getHostedCommunityBoundaryRejection(name, args);

            if (boundaryRejection) {
                result  = boundaryRejection;
                success = true;
                return result
            }
            result  = await _callTool(name, args, options);
            success = true;
            return result;
        } catch (err) {
            error = err;
            throw err;
        } finally {
            MemoryCoreRecorderService.logToolCall({
                id          : telemetryId || undefined,
                toolName    : name,
                args,
                result,
                success,
                error,
                failureStage: success ? null : 'dispatch',
                t0
            });
        }
    };

    const buildToolCatalog = (options = {}) => {
        const listedToolNames = options.listedToolNames
            ?? listTools({toolProjection: options.toolProjection}).tools.map(tool => tool.name);

        return toolService.buildToolCatalog({...options, listedToolNames});
    };

    return {buildToolCatalog, callTool, listTools}
};

const {buildToolCatalog, callTool, listTools} = createTransportVisibleToolFacade();

export {buildToolCatalog, callTool, createTransportVisibleToolFacade, listTools, readLaneLandscapeConfig};
