import aiConfig                                             from '../../mcp/server/knowledge-base/config.mjs';
import Base                                                 from 'neo.mjs/src/core/Base.mjs';
import {buildChatModel}                                     from '../../provider/buildChatModel.mjs';
import {PROVIDER_TIMEOUT_CODE}                              from '../../provider/createTimeoutError.mjs';
import ChromaManager                                        from './ChromaManager.mjs';
import fs                                                   from 'fs-extra';
import logger                                               from '../../mcp/server/knowledge-base/logger.mjs';
import path                                                 from 'path';
import QueryService                                         from './QueryService.mjs';
import {assembleAskContext}                                 from './helpers/askContextBudget.mjs';
import {prioritizeOversizedDocument, splitMarkdownSections} from './helpers/prioritizeOversizedDocument.mjs';
import InteractiveBatchQueue                                from '../../provider/InteractiveBatchQueue.mjs';
import {checkAskRateLimit}                                  from './helpers/askRateLimit.mjs';
import {isRemoteKnowledgeBaseDeployment, KB_BULK_SYNC_HINT} from './helpers/deploymentMode.mjs';
import {getMissingAskSynthesisLeaves}                       from './helpers/askSynthesisGuard.mjs';
import GraphService                                         from '../memory-core/GraphService.mjs';
import {
    CONCEPT_EXPANSION_EDGE_TYPES,
    KB_TERMINAL_EDGE_TYPES,
    enrichWithConceptWalk
} from '../graph/conceptAnchoredRetrieval.mjs';
import {hasFormerLoginMentionCandidate, resolveGraphFormerLoginMentions} from '../graph/graphIdentityAliases.mjs';
import {buildKbFileResolveCandidate}                                     from './conceptWalkKbFileGate.mjs';
import KBRecorderService                                                 from './KBRecorderService.mjs';

const primaryRepoHydrationTypes = new Set([
    'blog', 'concept', 'discussion', 'pull', 'raw', 'release', 'ticket'
]);

/**
 * @summary Builds the ask path's provider configs, pairing each host with its OWN credential.
 *
 * **A host and its credential are one coordinate.** Overriding the host must never inherit secret
 * authority from the endpoint it displaced. Two leaks of that shape exist here, and the second was
 * created while fixing the first:
 *
 * 1. `ask.apiKey` (`NEO_KB_ASK_API_KEY`) is the dedicated **Gemini** credential — it belongs to the
 *    remote synthesis path and is passed separately as `geminiApiKey`. Forwarding it into the
 *    OpenAI-compatible config would aim a cloud key at a local LM Studio.
 * 2. Subtler: with a Tier-1 coordinate of `https://managed.example` + `sk-remote`, the documented
 *    local override `NEO_KB_ASK_BASE_URL=http://127.0.0.1:1234` moved the HOST while leaving
 *    `sk-remote` attached, so the transport emitted `Authorization: Bearer sk-remote` to a local
 *    server. @neo-gpt reproduced that against the real provider factory.
 *
 * So the key travels with its own host or not at all: an own-endpoint override is BY DEFINITION not
 * the Tier-1 endpoint. Empty is the safe default — an endpoint that needs a credential fails
 * loudly, whereas a wrong credential leaves silently.
 *
 * Every value is READ BY NAME off the AiConfig node. Never spread it: the proxy's `get` trap walks
 * the parent chain while `ownKeys` enumerates local `#dataConfigs` only, so `{...node}` is
 * measurably `{}` for leaves declared on the Tier-1 root — which silently dropped `host` here and
 * left the provider on its class default of Chroma's port.
 *
 * Exported as a pure function so the credential pairing is drivable in a spec. Asserting it through
 * `SearchService` alone would mean re-deriving the expected value in the test, which proves the
 * arithmetic rather than the contract.
 *
 * @param {Object} config The Knowledge Base AiConfig node (`askSynthesis` + the Tier-1 providers).
 * @returns {{openAiCompatibleConfig: Object, ollamaConfig: Object}}
 */
export function buildAskProviderConfigs(config) {
    const ask = config.askSynthesis;

    return {
        openAiCompatibleConfig: {
            apiKey    : ask.baseUrl ? '' : config.openAiCompatible.apiKey,
            host      : ask.baseUrl || config.openAiCompatible.host,
            model     : ask.model,
            keep_alive: config.openAiCompatible.keep_alive
        },
        // Ollama carries no key in this config shape, so the pairing question does not arise here;
        // the host override alone is complete.
        ollamaConfig: {
            host      : ask.baseUrl || config.ollama.host,
            model     : ask.model,
            keep_alive: config.ollama.keep_alive
        }
    }
}

/**
 * @summary Builds the ask path's OWN admission queue, sized by the `askSynthesis.maxParallel` leaf.
 *
 * Ask needs its own queue instance rather than a raised capacity on the shared one: capacity belongs
 * to the consumer that has its own serving endpoint, and raising it on the process-wide queue would
 * hand concurrency to every other local chat consumer in the process as a side effect.
 *
 * The capacity is READ HERE, at the use site. It is never threaded into `buildChatModel` as a value,
 * and `buildChatModel` must not read `AiConfig` itself — Neo/AiConfig imports belong only in
 * thread-entrypoints and the provider layer is not one. So the config-derived object is
 * constructed on this side and injected; an injected collaborator is not a threaded config value,
 * which keeps config resolution at the service boundary rather than threading `maxParallel` through.
 *
 * Exported as a pure function for the same reason as {@link buildAskProviderConfigs}: the capacity
 * wiring is then assertable without booting a service or reaching into a private member.
 *
 * @param {Object} config The Knowledge Base AiConfig node.
 * @returns {InteractiveBatchQueue} A queue owned by the ask path.
 */
export function buildAskRequestQueue(config) {
    // Read with NO fallback, for the reason measured on the budget leaves: the generated `config.mjs`
    // is a thin singleton extending the tracked base and declaring no data, so a leaf added there
    // reaches every overlay and cannot resolve absent. A `|| 1` here would be dead code that could
    // only mask a real config break — and masking it as "serialized" is the quiet failure, since a
    // deployment that meant to run parallel asks would silently keep serializing them.
    return new InteractiveBatchQueue({capacity: config.askSynthesis.maxParallel})
}

/**
 * @summary Assembles the EXACT options object `SearchService` hands to `buildChatModel`.
 *
 * Extracted as a pure function because a review showed the gap it closes: the
 * spec asserted `buildAskRequestQueue(...).capacity` directly, so **deleting the injection from the
 * call site left the whole suite green.** A helper-capacity assertion proves the helper builds a
 * queue; it proves nothing about asks USING that queue. With the composition itself returned, a spec
 * asserts what the provider layer actually receives, and removing the injection fails an arm.
 *
 * Same precedent and same reason as {@link buildAskProviderConfigs}: the alternative is asserting
 * through a constructed singleton, which cannot observe what was passed.
 *
 * @param {Object} config The Knowledge Base AiConfig node.
 * @param {Object} providerConfigs Output of {@link buildAskProviderConfigs}.
 * @param {Object} providerConfigs.openAiCompatibleConfig
 * @param {Object} providerConfigs.ollamaConfig
 * @returns {Object} The `buildChatModel` options, including the ask-owned admission queue.
 */
export function buildAskChatModelOptions(config, {openAiCompatibleConfig, ollamaConfig}) {
    const ask = config.askSynthesis;

    return {
        modelProvider         : ask.provider,
        openAiCompatibleConfig,
        ollamaConfig,
        // Ask owns its admission queue so its parallelism is configurable without handing concurrency
        // to any other consumer. No contention changes hands: the two `buildChatModel` callers are
        // SearchService and memory-core's `SessionService`, which runs in a DIFFERENT process — so the
        // "process-wide" shared queue never serialized them against each other, and ask is the only
        // chat consumer in this process.
        chatRequestQueue        : buildAskRequestQueue(config),
        geminiApiKey            : ask.apiKey,
        geminiModelName         : ask.model,
        providerActivityRecorder: KBRecorderService,
        providerActivityService : 'knowledge-base'
    }
}

const LOCAL_EMPTY_COLLECTION_ANSWER  = `The knowledge base collection is empty. With a prepared Cloud package, run 'npm --prefix cloud run ai:download-kb' at the Brain checkout root to load the release artifact. ${KB_BULK_SYNC_HINT}`;
const REMOTE_EMPTY_COLLECTION_ANSWER = "The knowledge base collection is empty. In a cloud or remote tenant-ingestion deployment, inspect ingestion state first: call get_ingestion_progress(), then inspect_deployment or get_deployment_state_snapshot for tenantRepoSync / deployment-state details. For push-mode tenants, run the configured ingest_source_files or bulk tenant-ingest path before retrying the query.";

/**
 * @summary Orchestrates Retrieval-Augmented Generation (RAG) by combining semantic search with LLM synthesis.
 *
 * This service acts as the bridge between the user's natural language question and the project's knowledge base.
 * Instead of simply returning a list of files, it:
 * 1.  **Retrieves**: Uses `QueryService` to find the most relevant files based on semantic similarity and intelligent scoring (boosting guides, architectural docs).
 * 2.  **Reads**: Fetches the full content of these files from the local filesystem to ensure the LLM has complete context (avoiding truncated metadata).
 * 3.  **Synthesizes**: Sends the query and the file contents to the configured synthesis model (Gemini / OpenAI-compatible / Ollama) to generate a precise, grounded answer.
 *
 * This "Read-Eval-Generate" loop allows agents to ask complex questions like "How do I implement a Store?" and get a
 * code-complete answer without manually searching and reading multiple files.
 *
 * @class Neo.ai.services.knowledge-base.SearchService
 * @extends Neo.core.Base
 * @singleton
 * @see Neo.ai.services.knowledge-base.QueryService
 */
class SearchService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.knowledge-base.SearchService'
         * @protected
         */
        className: 'Neo.ai.services.knowledge-base.SearchService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @member {Object|null} model=null
     * @protected
     */
    model = null
    /**
     * Why the synthesis model is unavailable, when it is — `{code, reason}` set at construct for
     * the stale-overlay case (missing `askSynthesis` block). `ask()`'s null-model branch threads
     * it into the degraded-references envelope so the caller sees the actionable remediation
     * instead of the generic missing-key message. `null` when the model built normally OR for the
     * legacy gemini-without-key case (which keeps its established `no_provider` shape).
     * @member {Object|null} modelUnavailable=null
     * @protected
     */
    modelUnavailable = null
    /**
     * Rolling epoch-ms timestamps of recent ask-synthesis calls, consumed by the per-minute runaway
     * breaker in {@link ask}. Pruned to the active window on each call via {@link checkAskRateLimit}.
     * @member {Number[]} askCallTimestamps=[]
     * @protected
     */
    askCallTimestamps = []
    /**
     * The admission queue this service handed to `buildChatModel`, published as a receipt of the
     * composition. Read off the same options object the provider layer received — a spec that rebuilds
     * a queue proves the builder, never that THIS service composed one.
     * @member {InteractiveBatchQueue|null} askRequestQueue=null
     * @protected
     */
    askRequestQueue = null

    /**
     * Builds the synthesis model via the configured provider (`gemini` / `openAiCompatible` / `ollama`)
     * through the shared `buildChatModel` selector, so local deployments synthesize without a remote
     * Gemini key. `this.model` stays `null` only for `gemini` with no API key; `ask()` then returns the
     * degraded-reference response rather than attempting a remote call.
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);

        // Stale-overlay guard: the gitignored config.mjs is a MATERIALIZED template copy, so a
        // clone that pulled an evolved template without `--migrate-config` has no `askSynthesis`
        // block — the naked reads below were an uncaught `undefined.provider` TypeError that broke
        // the whole KB server boot. Retrieval (query/search) needs no chat model, so the server
        // must still boot: remember the reason, leave the model null, and let `ask()` return its
        // degraded-references envelope carrying the remediation. The later `aiConfig.askSynthesis`
        // reads inside `ask()` are unreachable in this state by construction (null-model early
        // return precedes them). No fabricated defaults — the config template owns defaults.
        const missing = getMissingAskSynthesisLeaves(aiConfig.askSynthesis, ['provider', 'model', 'timeoutMs', 'timeoutMsRemote', 'maxCallsPerMinute']);

        if (missing.length > 0) {
            this.modelUnavailable = {
                code  : 'stale_config',
                reason: `askSynthesis config leaves missing: ${missing.join(', ')} — sync the askSynthesis block from config.template.mjs into the local config.mjs (node ai/scripts/setup/initServerConfigs.mjs --migrate-config) and restart knowledge-base.`
            };
            logger.error(`[SearchService] ${this.modelUnavailable.reason} Retrieval stays available; ask() degrades to references-only until migrated.`);
            return;
        }

        // Build the synthesis model from the dedicated `askSynthesis` block (NOT the global
        // `modelProvider`), so the interactive ask path can use a fast remote model while bulk chat
        // stays local. `apiKey` resolves NEO_KB_ASK_API_KEY (env-only) read at the use site — never
        // inlined. For a local provider, `baseUrl` overrides the host (own-endpoint setups); null falls
        // through to the provider's configured host, and `model` selects the per-task model name.
        const ask = aiConfig.askSynthesis;

        // Each provider config is assembled by READING the four leaves `buildChatModel` consumes
        // (`apiKey` / `host` / `model` / `keep_alive`), never by spreading the AiConfig node.
        //
        // `{...aiConfig.openAiCompatible}` here was measurably `{}`. An AiConfig node is a
        // `Neo.state.Provider` proxy whose `get` trap walks the parent chain but whose `ownKeys`
        // trap (`Provider#getTopLevelDataKeys`) enumerates LOCAL `#dataConfigs` only — and these
        // leaves live on the Tier-1 root, so from the Knowledge Base child every named read is
        // correct and every enumeration is empty. The spread silently dropped `host`, leaving the
        // provider to fall back to its class default of `http://127.0.0.1:8000` — Chroma's port,
        // not a chat endpoint. It went unnoticed because the ask path defaulted to `gemini`, which
        // ignores this object entirely; pointing the default at a local provider is exactly what
        // would have surfaced it, as a chat request POSTed at a vector database.
        const
            {openAiCompatibleConfig, ollamaConfig} = buildAskProviderConfigs(aiConfig),
            chatModelOptions                       = buildAskChatModelOptions(aiConfig, {openAiCompatibleConfig, ollamaConfig});

        this.model = buildChatModel(chatModelOptions);
        // Published from the SAME options object the provider layer received, so it is a receipt of
        // what was composed rather than a second construction. A spec asserting a rebuilt queue proves
        // the builder; this proves THIS SERVICE handed one over. Two review rounds were lost to that
        // distinction — each fix asserted the newly-extracted pure function while the unwitnessed edge
        // moved up to its caller, so the receipt has to come off the value that actually travelled.
        this.askRequestQueue = chatModelOptions.chatRequestQueue
    }

    /**
     * Ensures the service dependencies are ready.
     * @returns {Promise<void>}
     */
    async initAsync() {
        await super.initAsync();
        await ChromaManager.ready();
    }

    /**
     * Returns embedded chunk content when a ranked result carries full source metadata.
     * @param {Object} [metadata] Result metadata from QueryService.
     * @returns {String} The embedded content or an empty string.
     */
    getEmbeddedReferenceContent(metadata = {}) {
        return typeof metadata.content === 'string' && metadata.content.trim()
            ? metadata.content
            : '';
    }

    /**
     * Determines whether a ranked result belongs to a tenant/repo that must not be hydrated
     * from the local neoRootDir filesystem.
     * @param {Object} [metadata] Result metadata from QueryService.
     * @returns {Boolean} True when local filesystem hydration is unsafe for this reference.
     */
    isNonLocalTenantReference(metadata = {}) {
        const defaultTenantId = aiConfig.defaultTenantId;
        const defaultRepoSlug = aiConfig.defaultRepoSlug;

        if (metadata.repoSlug && metadata.repoSlug !== defaultRepoSlug) {
            return true;
        }

        if (!metadata.tenantId) {
            return false;
        }

        return metadata.tenantId !== defaultTenantId;
    }

    /**
     * @summary Selects the owning local root for one curated Neo reference.
     *
     * Brain implementation, guides, skills, and tests live under `neoRootDir`; the synchronized
     * primary-repository corpus and raw-repository source live under `projectRoot`. Type is the
     * primary discriminator, with stable path prefixes preserving older chunks that predate type
     * normalization. Repository-profile Engine rows instead carry `rootKind: neo-workspace` with
     * `sourcePath` relative to the installed Engine package, while legacy `source` includes its
     * `node_modules/neo.mjs/` prefix. That explicit provenance wins over type heuristics:
     * Brain and Engine can contain the same relative test path, and reading the Brain file for
     * an Engine row would hand the model the wrong content.
     *
     * @param {Object} ref Query reference.
     * @returns {String} Absolute local root that owns the relative source path.
     */
    resolveLocalReferenceRoot(ref = {}) {
        const source = String(ref.source || '').replaceAll('\\', '/'),
              type   = ref.metadata?.type;

        if (
            ref.metadata?.rootKind === 'neo-workspace'
            && ref.metadata?.tenantId === aiConfig.defaultTenantId
            && ref.metadata?.repoSlug === aiConfig.defaultRepoSlug
        ) {
            return aiConfig.neoRootDir
        }

        return primaryRepoHydrationTypes.has(type) ||
            source.startsWith('.github/RELEASE_NOTES/')
            ? aiConfig.projectRoot
            : aiConfig.neoRootDir
    }

    /**
     * Returns the operator-facing answer for a healthy but empty KB collection.
     *
     * Local stdio deployments need the curated Neo corpus download/sync hint. Remote Streamable HTTP deployments
     * expose tenant-ingestion tools, so an empty collection is first an ingestion-state diagnostic.
     *
     * @returns {String} The empty-collection remediation message.
     */
    getEmptyCollectionAnswer() {
        return isRemoteKnowledgeBaseDeployment(aiConfig)
            ? REMOTE_EMPTY_COLLECTION_ANSWER
            : LOCAL_EMPTY_COLLECTION_ANSWER;
    }

    /**
     * Resolves the best available source content and window-truncation metadata for RAG synthesis.
     *
     * @param {Object} ref Query reference.
     * @param {Object} [options={}] Hydration options.
     * @param {String} [options.query=''] Active search query for oversized prioritization/windowing.
     * @returns {Promise<{content: String, shortened: Boolean}>} Hydrated document content and truncation status.
     */
    async hydrateReferenceDocument(ref, options = {}) {
        const metadata        = ref.metadata || {};
        const embeddedContent = this.getEmbeddedReferenceContent(metadata);
        let   content         = '';
        let   absoluteSource  = '';

        if (this.isNonLocalTenantReference(metadata)) {
            if (embeddedContent) {
                return this.prioritizeOversizedDocumentResult(embeddedContent, {
                    query           : options.query,
                    source          : ref.source,
                    coordinateOrigin: 'embedded'
                });
            }

            logger.warn(`[SearchService] Missing metadata.content for non-local tenant ref.source="${ref.source}" (tenantId="${metadata.tenantId}", repoSlug="${metadata.repoSlug || ''}") — refusing local filesystem fallback.`);

            return {content: 'No Content (File missing or empty)', shortened: false};
        }

        if (metadata.rootKind === 'neo-workspace' && metadata.extractionIdentity) {
            if (embeddedContent) {
                return this.prioritizeOversizedDocumentResult(embeddedContent, {
                    query           : options.query,
                    source          : ref.source,
                    coordinateOrigin: 'embedded'
                });
            }

            logger.warn(`[SearchService] Missing metadata.content for revision-bound Engine ref.source="${ref.source}" — refusing current-package fallback.`);

            return {content: 'No Content (File missing or empty)', shortened: false};
        }

        const localRoot = this.resolveLocalReferenceRoot(ref);

        absoluteSource = ref.source && path.isAbsolute(ref.source)
            ? ref.source
            : path.resolve(localRoot, ref.source || '');

        if (
            ref.source
            && !path.isAbsolute(ref.source)
            && !(absoluteSource && await fs.pathExists(absoluteSource))
        ) {
            const
                engineRoot      = path.resolve(aiConfig.neoRootDir, 'node_modules/neo.mjs'),
                engineCandidate = path.resolve(engineRoot, ref.source);

            if (
                (engineCandidate === engineRoot || engineCandidate.startsWith(`${engineRoot}${path.sep}`))
                && await fs.pathExists(engineCandidate)
            ) {
                absoluteSource = engineCandidate;
            }
        }

        if (absoluteSource && await fs.pathExists(absoluteSource)) {
            try {
                content = await fs.readFile(absoluteSource, 'utf8');
            } catch (err) {
                logger.warn(`[SearchService] Failed to read file ${absoluteSource}:`, err.message);
            }
        }

        if (!content && embeddedContent) {
            return this.prioritizeOversizedDocumentResult(embeddedContent, {
                query           : options.query,
                source          : ref.source,
                coordinateOrigin: 'embedded'
            });
        }

        if (!content) {
            logger.warn(`[SearchService] Empty context for ref.source="${ref.source}" (resolved to "${absoluteSource}") — chunk content will not reach the synthesis LLM.`);
            return {content: 'No Content (File missing or empty)', shortened: false};
        }

        return this.prioritizeOversizedDocumentResult(content, {
            query           : options.query,
            embeddedContent,
            source          : ref.source,
            coordinateOrigin: 'file'
        });
    }

    /**
     * Resolves the best available source content for RAG synthesis.
     *
     * Curated legacy references hydrate from their owning Brain or primary-repository root, falling
     * back to the installed Engine package (`node_modules/neo.mjs/`) when an unprefixed Engine path
     * is absent at the Brain root. Tenant-ingested references and revision-bound Engine profile rows
     * use Chroma metadata content instead: an additive migration can retain an old vector after the
     * installed Engine package advances, and reading the new package would attach different bytes to
     * that old vector.
     *
     * @param {Object} ref Query reference.
     * @param {Object} [options={}] Hydration options.
     * @param {String} [options.query=''] Active search query for oversized multi-section prioritization.
     * @returns {Promise<String>} Hydrated content or the standard placeholder.
     */
    async hydrateReferenceContent(ref, options = {}) {
        const {content} = await this.hydrateReferenceDocument(ref, options);
        return content;
    }

    /**
     * @summary Prioritizes query-relevant sections or windows oversized code/prose around matched signals.
     * @param {String} content Raw hydrated document content.
     * @param {Object} [options={}] Prioritization options.
     * @param {String} [options.query=''] Active search query.
     * @param {String} [options.embeddedContent=''] Matched chunk content from QueryService.
     * @param {String} [options.source=''] Document source path for syntax-aware windowing.
     * @param {String} [options.coordinateOrigin='file'] Provenance of the hydrated content (`'file'` or `'embedded'`).
     * @returns {{content: String, shortened: Boolean}} Prioritized/windowed content and truncation status.
     */
    prioritizeOversizedDocumentResult(content, {query = '', embeddedContent = '', source = '', coordinateOrigin = 'file'} = {}) {
        return prioritizeOversizedDocument(content, {
            query,
            embeddedContent,
            source,
            maxCharsPerDocument: aiConfig.askSynthesis.contextMaxCharsPerDocument,
            coordinateOrigin
        });
    }

    /**
     * @summary Prioritizes query-relevant Markdown sections or windows oversized documents when exceeding `contextMaxCharsPerDocument`.
     * @param {String} content Raw hydrated document content.
     * @param {Object} [options={}] Prioritization options.
     * @param {String} [options.query=''] Active search query.
     * @param {String} [options.embeddedContent=''] Matched chunk content from QueryService.
     * @param {String} [options.source=''] Document source path for syntax-aware windowing.
     * @returns {String} Content with query-relevant sections prioritized or windowed when oversized.
     */
    prioritizeOversizedDocumentSections(content, options = {}) {
        return this.prioritizeOversizedDocumentResult(content, options).content;
    }

    /**
     * @summary Splits Markdown content into heading sections without splitting inside fenced code blocks.
     * @param {String} content Raw Markdown content.
     * @returns {String[]} Ordered Markdown sections whose concatenation equals `content`.
     */
    splitMarkdownSections(content) {
        return splitMarkdownSections(content);
    }

    /**
     * @summary Creates the degraded response used when retrieval succeeds but synthesis is unavailable.
     *
     * Returned as a SUCCESS content payload (NO top-level `error` key) so the MCP boundary delivers
     * the references + reason to the caller. `BaseServer.formatToolResult` routes any `'error' in result`
     * object to an error envelope (`Tool Error: … Message: …`) that discards `answer`/`references`/`reason`
     * — so an `error` key here would defeat the whole point of degrading gracefully. Callers detect
     * degradation via `degraded: true`; `degradedCode` disambiguates the cause for diagnostics.
     * @param {Object} params
     * @param {Object[]} params.references Ranked references returned by QueryService.
     * @param {Error|String} params.error The synthesis failure to expose in bounded form.
     * @param {String} [params.code] Explicit degraded cause code; when omitted, derived as
     *     `synthesis_timeout` when the error carries `PROVIDER_TIMEOUT_CODE` (structural — uniform across
     *     local providers per `createTimeoutError`) or the reason reports a timeout (regex fallback),
     *     else `synthesis_failed`.
     * @returns {{answer: String, references: Object[], degraded: Boolean, degradedCode: String, reason: String}}
     * @private
     */
    #createDegradedSynthesisResponse({references, error, code}) {
        const reason       = this.#sanitizeSynthesisError(error);
        const isTimeout    = error?.code === PROVIDER_TIMEOUT_CODE || /timed out/i.test(reason);
        const degradedCode = code || (isTimeout ? 'synthesis_timeout' : 'synthesis_failed');

        return {
            answer  : `Knowledge-base retrieval succeeded, but answer synthesis is currently unavailable (${reason}). Use the references directly while the synthesis provider recovers.`,
            references,
            degraded: true,
            degradedCode,
            reason
        };
    }

    /**
     * @summary Bounds synthesis-provider errors before returning them through MCP callers.
     * @param {Error|String} error The raw provider error.
     * @returns {String} A credential-safe, bounded reason string.
     * @private
     */
    #sanitizeSynthesisError(error) {
        const raw = typeof error === 'string'
            ? error
            : (error?.message || 'Synthesis provider unavailable');

        return raw
            .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted-api-key]')
            .slice(0, 500);
    }

    /**
     * @summary The honest empty-result envelope — an empty COLLECTION names the download one-liner (the
     * common cold-start), otherwise a plain no-match. Shared by the flat-empty short-circuit and the
     * post-walk guard (an empty flat the concept-walk could not rescue).
     * @returns {Promise<{answer: String, references: Object[]}>}
     * @private
     */
    async #emptyFlatResponse() {
        const count = await ChromaManager.getKnowledgeBaseCollection()
            .then(collection => collection.count())
            .catch(() => null);

        return {
            answer: count === 0
                ? this.getEmptyCollectionAnswer()
                : "No relevant documents found in the knowledge base.",
            references: []
        };
    }

    /**
     * Performs a semantic search via QueryService and synthesizes an answer using the LLM.
     *
     * @param {Object} params
     * @param {String} params.query The natural language query.
     * @param {String} [params.type='all'] Optional content type filter (e.g., 'guide', 'src').
     * @param {Number} [params.limit=5] Number of source files to include in the context.
     * @returns {Promise<Object>} The synthesized answer and references.
     */
    async ask({query, type = 'all', limit = 5, conceptWalk = false}) {
        logger.info(`[SearchService] Processing RAG query: "${query}" (Type: ${type})`);

        if (hasFormerLoginMentionCandidate(query) && !GraphService.db && !GraphService.isReady && typeof GraphService.ready === 'function') {
            await GraphService.ready().catch(() => {});
        }

        const
            formerMentions = resolveGraphFormerLoginMentions(GraphService, query),
            retrievalQuery = formerMentions.expandedQuery,
            withAliases    = result => {
                if (formerMentions.aliases.length === 0) return result;
                const answer = typeof result.answer === 'string' && !result.answer.includes(formerMentions.notice)
                    ? `${formerMentions.notice}\n\n${result.answer}`
                    : result.answer;
                return {
                    ...result,
                    answer,
                    resolvedIdentityAliases: formerMentions.aliases
                };
            };

        // 1. Retrieve ranked files via QueryService, over-fetching 2x so collapsing bare + workspace-prefixed
        // duplicate rows of the same file still yields up to `limit` distinct sources for synthesis.
        const queryResult = await QueryService.queryDocuments({
            query          : retrievalQuery,
            type,
            limit          : limit * 2,
            includeMetadata: true
        });

        const emptyFlat = queryResult.message || !queryResult.results || queryResult.results.length === 0;

        // An empty flat result short-circuits to the honest empty answer — UNLESS the concept-walk is
        // opted in: the walk resolves concepts from the QUERY (not the flat candidates), so it can
        // structurally RESCUE docs the embedding search missed. A flat miss must not skip the graph; if
        // the walk ALSO finds nothing, the post-walk guard below returns the same honest empty answer.
        if (emptyFlat && !conceptWalk) {
            return withAliases(await this.#emptyFlatResponse());
        }

        // Deduplicate flat hits by repository and canonical file path (keeping the highest-ranked stored
        // `source` untouched and capping back to `limit`). This applies to every `ask()` call, with or
        // without `conceptWalk`, so legacy bare-path and workspace-prefixed twins of the same file do not
        // consume two slots in the 48k synthesis prompt.
        const
            getFile     = ({source}) => String(source || '').replace(/^node_modules\/neo\.mjs\//, ''),
            getFlatKey  = ref => {
                const file = getFile(ref);
                return this.isNonLocalTenantReference(ref.metadata || {}) && ref.metadata?.repoSlug
                    ? `${ref.metadata.repoSlug}::${file}`
                    : file
            },
            seenFlat    = new Set(),
            flatCandidates = [];

        for (const r of (queryResult.results || [])) {
            const candidate = {
                name    : r.source.split('/').pop(),
                source  : r.source,
                score   : Number(r.score),
                metadata: r.metadata || {}
            };
            const key = getFlatKey(candidate);

            if (key && seenFlat.has(key)) continue;
            if (key) seenFlat.add(key);

            flatCandidates.push(candidate);
            if (flatCandidates.length >= limit) break
        }

        const references = flatCandidates.map(({metadata, ...ref}) => ref);

        // Opt-in concept-anchored wrap: when `conceptWalk` is off, `references` above (after flat-path
        // duplicate-file collapse) is used directly. When on, the walk augments — never displaces — those
        // flat references with concept-neighborhood KB docs, each re-authorized through QueryService.findDocBySource.
        let responseReferences = references,
            walkContextRefs    = flatCandidates,   // metadata-bearing set, internal to the synthesis context
            conceptWalkEvent   = null;

        if (conceptWalk) {
            // Await the graph's canonical lifecycle gate before the opt-in walk. Pre-init `db===null`
            // makes graph reads return empty WITHOUT throwing (distinct from a hard failure), so without
            // this wait a request racing transient initialization silently contributes nothing though
            // the graph is ready moments later. `ready()` also resolves with `db===null` when init
            // FAILED, so a completed-unavailable graph still degrades to the flat path, never a wait-forever.
            // KB startup does not otherwise await GraphService (concept-walk gate 4).
            await GraphService.ready();

            // A flat hit without `extractionIdentity` hydrates from disk as the whole file, so the walk
            // must never add any section of that file again regardless of chunk name or repository label.
            // Revision-bound chunked hits key on `(canonicalFile, metadata.name)` so distinct sections survive.
            const
                wholeFiles     = new Set(flatCandidates.filter(({metadata}) => !metadata?.extractionIdentity).map(getFile)),
                getCandidateId = ref => {
                    const file = getFile(ref);
                    if (!file) return ref?.id ?? null;
                    return wholeFiles.has(file) ? file : `${file}\u001f${ref.metadata?.name ?? ''}`
                };

            const enriched = await enrichWithConceptWalk({
                graphService: GraphService,
                query       : retrievalQuery,
                candidates  : flatCandidates,
                conceptWalk : true,
                // Discovery keeps candidates in the graph. Legacy seeds have no validation flag.
                admitConcept         : properties => properties?.validated !== false,
                getCandidateId,
                traversableNodeLabels: ['FILE'],
                traversableLabels    : ['CONCEPT'],   // fork-1: KB expands through CONCEPT only; FILE is terminal (a candidate, never traversed THROUGH past the KB result boundary)
                traversableEdgeTypes : CONCEPT_EXPANSION_EDGE_TYPES, // (i) expansion: walk THROUGH concept↔concept relations only
                terminalEdgeTypes    : KB_TERMINAL_EDGE_TYPES,
                resolveCandidate     : buildKbFileResolveCandidate({
                    findKbDocBySource: (source, scope) => QueryService.findDocBySource(source, type, scope)
                }),
                emit: retrievalEvent => logger.info?.('[SearchService] concept-walk retrieval', retrievalEvent)
            });

            // A walk-surfaced doc's hydrated `metadata` is synthesis-internal (it feeds the context
            // documents below) — it must NOT leak into the RESPONSE references the caller receives. Keep
            // the metadata-bearing set for the context build; strip `metadata` from the response set.
            walkContextRefs    = enriched.candidates;
            responseReferences = enriched.candidates.map(({metadata, ...ref}) => ref);
            conceptWalkEvent   = enriched.event
        }

        // Adds the concept-walk event to any return envelope ONLY when the walk ran — the default
        // path returns the exact legacy shapes.
        const withWalk = result => withAliases(conceptWalkEvent ? {...result, conceptWalk: conceptWalkEvent} : result);

        // Post-walk empty guard: an empty flat result the walk could not rescue (empty collection, or no
        // concept-neighborhood match) returns the honest empty answer — never synthesize on zero context.
        // The walk event still rides along so the opt-in surface stays observable on a rescue miss.
        if (responseReferences.length === 0) {
            return withWalk(await this.#emptyFlatResponse());
        }

        if (!this.model) {
            // Thread the construct-time stale-config reason when present; the legacy
            // gemini-without-key case keeps its established `no_provider` shape.
            const {reason, code} = this.modelUnavailable || {
                reason: 'GEMINI_API_KEY is required for RAG features.',
                code  : 'no_provider'
            };

            return withWalk(this.#createDegradedSynthesisResponse({references: responseReferences, error: reason, code}));
        }

        // Reuse the deduplicated metadata-bearing candidate list directly for synthesis context so
        // flat and walk-surfaced documents stay aligned without reintroducing collapsed twins.
        const contextReferences = walkContextRefs.map(ref => ({
            ...ref,
            metadata: ref.metadata || {}
        }));

        // 2. Read source contents for context.
        //
        // Source loaders store `metadata.source` as a portable relative path. Brain-owned paths
        // resolve against `neoRootDir`; synchronized primary-repository corpus paths resolve against
        // `projectRoot`. New Engine core-profile rows carry a package-prefixed legacy `source` and
        // repo-relative `sourcePath`, so their `neo-workspace` root resolves against `neoRootDir`
        // even when their type formerly chose `projectRoot`.
        // Before the relative-source fix, this branch did a bare `fs.pathExists(ref.source)`
        // which silently succeeded for legacy absolute-path chunks but failed for the
        // relative-path chunks emitted by ApiSource / TestSource — producing phantom
        // `No Content (File missing or empty)` context. The synthesis LLM then saw
        // empty documents and returned placeholder "I don't have enough information"
        // answers for every `type='src'` / `type='ai-infrastructure'` query. The
        // `path.isAbsolute` short-circuit keeps legacy absolute-path chunks working
        // during the grace period when a consumer has not yet re-synced.
        //
        // Tenant content uses metadata-embedded hydration. The measured chunk distribution
        // keeps the V1 storage cost acceptable, while
        // avoiding server-mirror infrastructure. Non-local tenants may use the same
        // relative `source` strings as Neo itself, so those references hydrate from
        // metadata.content and never fall through to the host checkout.
        const contextPromises = contextReferences.map(async ref => {
            const hydrated = await this.hydrateReferenceDocument(ref, {query: retrievalQuery});

            return {
                name     : ref.name,
                source   : ref.source,
                content  : hydrated.content,
                shortened: hydrated.shortened
            };
        });

        // The budget leaves are read HERE, at the use site, with NO local fallback.
        //
        // An earlier revision wrote `|| 0`, reasoning that an overlay predating the leaves should keep
        // today's unbounded behaviour. @neo-opus-ada's review showed that is a silent no-op on exactly
        // the deployments this bound exists for, and the resolution settles it: the generated
        // `config.mjs` is a THIN SINGLETON that `extends ConfigBase` and declares no data of its own —
        // "Defaults and formulas live in ConfigBase; this class only claims the runtime namespace."
        // Our own overlay is three weeks old, contains zero occurrences of `askSynthesis`, and ask
        // synthesis works, so a newly declared leaf reaches every overlay through the tracked base.
        // The fallback could therefore never fire for its stated purpose and could only disable the
        // bound if something else went wrong — a hazard with no upside. A genuinely missing block is
        // already handled loudly upstream by `getMissingAskSynthesisLeaves` in `construct`, which
        // degrades to references before this line runs.
        //
        // `0` remains the operator's explicit disable knob, and now it means only that.
        const
            askBudget = aiConfig.askSynthesis,
            assembled = assembleAskContext({
                documents          : await Promise.all(contextPromises),
                budgetChars        : askBudget.contextBudgetChars,
                maxCharsPerDocument: askBudget.contextMaxCharsPerDocument
            }),
            contextDocs = assembled.context,
            identityNote = formerMentions.notice ? `\n${formerMentions.notice}\n` : '';

        const prompt = `
You are an expert Neo.mjs architect.
**CRITICAL INSTRUCTION:** The framework is named "Neo.mjs". Never refer to it as "Neo.js".

Answer the following question using **ONLY** the provided context documents.
If the answer cannot be found in the documents, state that you don't have enough information.

Question: ${query}${identityNote}

Context:
${contextDocs}

Instructions:
1. Synthesize a clear, concise answer.
2. Cite specific classes or files from the context where appropriate.
3. Do not make up code or facts not present in the text.
4. Adhere to the terminology: "Neo.mjs", "App Worker", "VDom Worker", "config system".
`;

        // 3. Cost-safety runaway breaker: gate the synthesis call on a rolling per-minute cap.
        // Interactive use sits far below the cap; a scripted runaway (the incident class) trips it and we
        // return the degraded references instead of issuing the (costly) remote call. State lives on the
        // singleton; the rate check is a pure helper (`checkAskRateLimit`) for isolated, mutation-free testing.
        const nowMs           = Date.now();
        const {limited, kept} = checkAskRateLimit(this.askCallTimestamps, nowMs, aiConfig.askSynthesis.maxCallsPerMinute);
        this.askCallTimestamps = kept;
        if (limited) {
            logger.warn(`[SearchService] ask synthesis rate cap (${aiConfig.askSynthesis.maxCallsPerMinute}/min) hit; returning degraded references without calling the provider.`);
            return withWalk(this.#createDegradedSynthesisResponse({
                references: responseReferences,
                error     : `ask synthesis rate limit (${aiConfig.askSynthesis.maxCallsPerMinute}/min) exceeded`,
                code      : 'rate_limited'
            }));
        }
        this.askCallTimestamps.push(nowMs);

        // 4. Generate Answer
        let result, answer;

        try {
            // Provider-class timeout selection: `gemini` is the only always-remote class (~5-10s
            // typical → 60s flags a hang); `ollama`/`openAiCompatible` get the local-class ceiling —
            // a 31B-class local synthesis empirically approaches 5 minutes, and `openAiCompatible`
            // may point at exactly such a model, so false-long (a hung self-hosted endpoint waits
            // longer) is the safe direction over false-short (a working local model gets cut off).
            const ask = aiConfig.askSynthesis;

            // `reasoning_effort` is omitted when the leaf is empty rather than sent as an empty string:
            // an overlay predating this leaf must keep the provider's own default, and a provider that
            // does not understand the param must not receive a value it has to reject. Same `|| undefined`
            // idiom the summary path uses (`SessionService.summarizeSession`).
            result = await this.model.generateContent(prompt, {
                timeoutMs       : ask.provider === 'gemini' ? ask.timeoutMsRemote : ask.timeoutMs,
                operationLabel  : 'ask_knowledge_base synthesis',
                operationStage  : 'kb-ask-synthesis',
                priority        : 'interactive',
                reasoning_effort: ask.reasoningEffort || undefined
            });
            answer = result.response.text();
        } catch (error) {
            const degraded = this.#createDegradedSynthesisResponse({references: responseReferences, error});

            logger.warn(`[SearchService] Synthesis failed after retrieval; returning degraded references: ${degraded.reason}`);

            return withWalk(degraded);
        }

        // The truncation notice is appended by US, never requested of the model in the prompt. An
        // instruction to "say if context was truncated" is advisory — the model may drop it, and a
        // caller would then read a confidently-scoped answer built from material it never saw. The
        // guarantee has to live on this side of the provider call.
        return withWalk({
            answer    : assembled.truncated ? `${answer}\n\n${assembled.notice}` : answer,
            references: responseReferences
        });
    }
}

export default Neo.setupClass(SearchService);
