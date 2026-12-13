import {registerHooks} from 'node:module';

/**
 * @module test/playwright/unit/ai/mcp/server/memory-core/fixtures/identityPublicationCompositionFixture
 * @summary Shared, explicit module-resolution fixture for Memory Core identity-publication
 * composition tests. Substitutes ONLY the explicitly enumerated non-publication external
 * collaborators (SQLite/Chroma/embedder/mailbox/community/drain singletons and the injected
 * config/graph/health/memory/permission seams). Every other module — including all publication,
 * OpenAPI, auth, transport, and any newly added production dependencies — resolves to real
 * production code and can never silently turn into a no-op.
 */

const NOOP_FUNCTION_EXPORTS = names => names.map(name => `export const ${name} = () => undefined;`).join(' ');

/**
 * @summary Creates a non-thenable no-op proxy for unrelated non-publication collaborator objects.
 * @returns {Object}
 */
export function createCompositionNoop() {
    return new Proxy({}, {
        get: (_target, property) => property === 'then' ? undefined : () => undefined
    });
}

/**
 * @summary Installs explicit ESM resolution hooks for Memory Core composition tests in a fixture
 * child process. No wildcard or catch-all fallback exists: unmapped modules resolve normally.
 * @param {Object} options
 * @param {String} options.rootUrl Repository root `file://` URL (trailing slash).
 * @param {Object} options.config Injected Memory Core configuration object.
 * @param {Object} options.graph Injected graph service seam backed by the fixture SQLite DB.
 * @param {Object} options.health Injected health service seam.
 * @param {Object} options.memory Injected WAL memory service seam.
 * @param {Object} options.permissions Injected permission service seam.
 * @param {Object} [options.logger] Optional logger seam (defaults to `noop`).
 * @param {Object} [options.noop] Optional shared non-thenable no-op proxy.
 * @returns {{deregister: Function, hooks: Object, noop: Object}}
 */
export function installIdentityPublicationCompositionHooks({
    rootUrl,
    config,
    graph,
    health,
    memory,
    permissions,
    logger = null,
    noop = createCompositionNoop()
}) {
    const
        url            = rel => new URL(rel, rootUrl).href,
        toolServiceUrl = url('ai/mcp/server/memory-core/toolService.mjs'),
        aiConfigUrls   = new Set([
            url('ai/config.mjs'),
            url('ai/config.template.mjs')
        ]);

    globalThis.__neoMcComposition = {
        config,
        graph,
        health,
        logger: logger ?? noop,
        memory,
        noop,
        permissions
    };

    const explicitByTarget = new Map([
        [url('ai/mcp/server/memory-core/config.mjs'), 'export default globalThis.__neoMcComposition.config;'],
        [url('ai/mcp/server/memory-core/config.template.mjs'), 'export default globalThis.__neoMcComposition.config;'],
        [url('ai/mcp/server/memory-core/logger.mjs'), 'export default globalThis.__neoMcComposition.logger;'],
        [url('ai/services/memory-core/GraphService.mjs'), 'export default globalThis.__neoMcComposition.graph;'],
        [url('ai/services/memory-core/HealthService.mjs'), [
            'export default globalThis.__neoMcComposition.health;',
            NOOP_FUNCTION_EXPORTS([
                'foldHeavyMaintenanceStarvation',
                'foldServiceMemoryPressure',
                'noteHealthAdvisory',
                'resolveComposedBackupBlock'
            ])
        ].join(' ')],
        [url('ai/services/memory-core/MemoryService.mjs'), 'export default globalThis.__neoMcComposition.memory;'],
        [url('ai/services/memory-core/PermissionService.mjs'), 'export default globalThis.__neoMcComposition.permissions;'],
        [url('ai/services.mjs'), [
            'export const Memory_Config = globalThis.__neoMcComposition.config;',
            'export const Memory_GraphService = globalThis.__neoMcComposition.graph;',
            'export const Memory_HealthService = globalThis.__neoMcComposition.health;',
            'export const Memory_SessionService = globalThis.__neoMcComposition.noop;',
            'export const Memory_InferenceLifecycleService = globalThis.__neoMcComposition.noop;',
            'export const Memory_RecorderService = globalThis.__neoMcComposition.noop;',
            'export const Memory_StorageRouter = globalThis.__neoMcComposition.noop;',
            'export const Memory_MailboxService = globalThis.__neoMcComposition.noop;',
            'export const Memory_WakeSubscriptionService = globalThis.__neoMcComposition.noop;',
            'export const Memory_CoalescingEngineService = globalThis.__neoMcComposition.noop;',
            'export const Memory_WebhookDeliveryService = globalThis.__neoMcComposition.noop;'
        ].join(' ')],
        [url('ai/services/memory-core/SessionService.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/services/memory-core/SummaryService.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/services/memory-core/MailboxService.mjs'), 'export default globalThis.__neoMcComposition.noop; export const readBackgroundDeliveryState = () => undefined;'],
        [url('ai/services/memory-core/WakeSubscriptionService.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/services/memory-core/TurnPresenceService.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/services/memory-core/OperatorPresenceService.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/services/memory-core/SeatSleepService.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/services/memory-core/MemoryCoreRecorderService.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/services/github-workflow/PullRequestHistoryService.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/daemons/embed/drainCycle.mjs'), NOOP_FUNCTION_EXPORTS(['startEmbedDrainLoops'])],
        [url('ai/daemons/embed/drainLock.mjs'), NOOP_FUNCTION_EXPORTS(['acquireDrainLock'])],
        [url('ai/daemons/message/drainCycle.mjs'), NOOP_FUNCTION_EXPORTS([
            'createMessageGraphIntegrityRepairCadence',
            'createMessageGraphProjectionProcessor',
            'startMessageDrainLoop'
        ])],
        [url('ai/daemons/message/drainLock.mjs'), NOOP_FUNCTION_EXPORTS(['acquireMessageDrainLock'])],
        [url('ai/mcp/server/shared/services/StdioIdentityResolver.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/mcp/server/shared/services/BootEnvelopeResolver.mjs'), 'export default globalThis.__neoMcComposition.noop;'],
        [url('ai/services/memory-core/openWorkWakeIntake.mjs'), NOOP_FUNCTION_EXPORTS([
            'admitOpenWorkWake',
            'publishHostAxes',
            'publishOpenWorkCopy',
            'readOpenWorkWakeDelivery',
            'readOwnOpenWork'
        ])],
        [url('ai/services/memory-core/helpers/exploreMemoryHistory.mjs'), NOOP_FUNCTION_EXPORTS(['exploreMemoryHistory'])],
        [url('ai/services/memory-core/helpers/chatModelGenerate.mjs'), NOOP_FUNCTION_EXPORTS(['makeChatModelGenerate'])],
        [url('ai/services/memory-core/helpers/temporalBirdViewSynthesizer.mjs'), NOOP_FUNCTION_EXPORTS(['synthesizeTemporalBirdView'])],
        [url('ai/services/graph/exploreLaneLandscape.mjs'), NOOP_FUNCTION_EXPORTS(['exploreLaneLandscape'])],
        [url('ai/services/graph/laneLandscapeCensusSource.mjs'), NOOP_FUNCTION_EXPORTS([
            'makeLandscapeCensusSource',
            'makeRefusingCensusPageReader'
        ])],
        [url('ai/mcp/server/memory-core/communityBatchTool.mjs'), [
            'export const hostedCommunityToolNames = new Set();',
            'export const getHostedCommunityBoundaryRejection = () => null;',
            'export const areHostedCommunityToolsVisible = () => true;',
            NOOP_FUNCTION_EXPORTS([
                'admitCommunityBatch',
                'assertHostedCommunityToolAllowed',
                'getCommunitySourceHealth'
            ])
        ].join(' ')],
        [url('ai/mcp/server/memory-core/communityActivityTool.mjs'), NOOP_FUNCTION_EXPORTS([
            'assertCommunityActivityToolBoundary',
            'claimCommunityActivityTask',
            'getCommunityActivity',
            'getCommunityActivityAttentionCounts',
            'getCommunityActivityContent',
            'markCommunityActivitySeen'
        ])]
    ]);

    const stubFor = (targetUrl, parentURL) => {
        if (aiConfigUrls.has(targetUrl) && parentURL === toolServiceUrl) {
            return 'export default globalThis.__neoMcComposition.config;';
        }
        return explicitByTarget.get(targetUrl);
    };

    const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
                const candidateCode = stubFor(new URL(specifier, context.parentURL).href, context.parentURL);
                if (candidateCode !== undefined) {
                    return {shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(candidateCode)};
                }
            }
            const resolved = nextResolve(specifier, context);
            const code     = stubFor(resolved.url, context.parentURL);
            return code === undefined
                ? resolved
                : {shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(code)};
        }
    });

    return {
        deregister() {
            hooks.deregister();
            delete globalThis.__neoMcComposition;
        },
        hooks,
        noop
    };
}
