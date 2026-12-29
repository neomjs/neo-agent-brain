import {setup} from '../../../../setup.mjs';

const appName = 'SearchServiceTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}          from '@playwright/test';
import Database                from 'better-sqlite3';
import Neo                     from 'neo.mjs/src/Neo.mjs';
import * as core               from 'neo.mjs/src/core/_export.mjs';
import InstanceManager         from 'neo.mjs/src/manager/Instance.mjs';
import fs                      from 'fs-extra';
import path                    from 'path';
import {PROVIDER_TIMEOUT_CODE} from '../../../../../../ai/provider/createTimeoutError.mjs';

/**
 * @summary Regression coverage for the SearchService type-filter synthesis bug.
 *
 * Before the fix, `SearchService.ask` piped chunk source paths directly into `fs.pathExists` /
 * `fs.readFile` without resolving relatives against `neoRootDir`. LearningSource emits absolute
 * paths (worked), ApiSource emits relative paths (failed), so any query filtered by `type='src'`
 * or `type='ai-infrastructure'` saw `No Content (File missing or empty)` context and the
 * synthesis LLM returned placeholder `"I don't have enough information"` answers despite
 * references being correctly retrieved.
 */
test.describe('Neo.ai.services.knowledge-base.SearchService', () => {
    let SearchService;
    let QueryService;
    let aiConfig;
    let originalQueryDocuments;
    let originalModel;
    let originalTransport;
    let tmpFilePath;
    let tmpFileRelativeToRoot;
    const tmpFileContents = 'MOCK_FILE_CONTENT_abc123 — the SearchService should read this verbatim';

    test.beforeAll(async () => {
        aiConfig      = (await import('../../../../../../ai/mcp/server/knowledge-base/config.template.mjs')).default;
        QueryService  = (await import('../../../../../../ai/services/knowledge-base/QueryService.mjs')).default;
        SearchService = (await import('../../../../../../ai/services/knowledge-base/SearchService.mjs')).default;

        // Create a fixture file inside neoRootDir so we can exercise the relative-path resolution.
        const tmpDir = path.resolve(aiConfig.neoRootDir, 'tmp', `search-service-test-${process.pid}-${Date.now()}`);
        await fs.ensureDir(tmpDir);
        tmpFilePath           = path.join(tmpDir, 'fixture-source.mjs');
        tmpFileRelativeToRoot = path.relative(aiConfig.neoRootDir, tmpFilePath);
        await fs.writeFile(tmpFilePath, tmpFileContents, 'utf-8');

        originalQueryDocuments = QueryService.queryDocuments.bind(QueryService);
        originalModel          = SearchService.model;
        originalTransport      = aiConfig.transport;
    });

    test.afterAll(async () => {
        QueryService.queryDocuments = originalQueryDocuments;
        SearchService.model         = originalModel;
        aiConfig.transport          = originalTransport;
        if (tmpFilePath) await fs.remove(path.dirname(tmpFilePath)).catch(() => {});
    });

    // The ask rate cap keeps its window on the singleton, which every spec file in this worker shares
    test.beforeEach(() => {
        SearchService.askCallTimestamps = []
    });

    test('local hydration keeps Brain source and primary-repository corpus roots distinct', () => {
        expect(SearchService.resolveLocalReferenceRoot({
            source  : 'ai/services/knowledge-base/SearchService.mjs',
            metadata: {type: 'ai-infrastructure'}
        })).toBe(aiConfig.neoRootDir);
        expect(SearchService.resolveLocalReferenceRoot({
            source  : 'neo/issues/chunk-1/issue-1.md',
            metadata: {type: 'ticket'}
        })).toBe(aiConfig.projectRoot);
        expect(SearchService.resolveLocalReferenceRoot({
            source: 'resources/content/issues/issue-1.md'
        })).toBe(aiConfig.neoRootDir);
        expect(SearchService.resolveLocalReferenceRoot({
            source: '.github/RELEASE_NOTES/v13.2.0.md'
        })).toBe(aiConfig.projectRoot)
        expect(SearchService.resolveLocalReferenceRoot({
            source  : 'node_modules/neo.mjs/test/playwright/setup.mjs',
            metadata: {type: 'test', tenantId: 'neo-shared', repoSlug: 'neo', rootKind: 'neo-workspace'}
        })).toBe(aiConfig.neoRootDir)
    });

    test('revision-bound Engine rows use stored bytes after the package advances; legacy rows still hydrate locally', async () => {
        const
            relative   = 'test/playwright/playwright.config.unit.mjs',
            enginePath = path.join(aiConfig.neoRootDir, 'node_modules/neo.mjs', relative),
            brainPath  = path.join(aiConfig.neoRootDir, relative),
            engineText = await fs.readFile(enginePath, 'utf8'),
            brainText  = await fs.readFile(brainPath, 'utf8');

        expect(engineText).not.toBe(brainText);
        await expect(SearchService.hydrateReferenceContent({
            source  : `node_modules/neo.mjs/${relative}`,
            metadata: {
                type              : 'test', tenantId: 'neo-shared', repoSlug: 'neo', rootKind: 'neo-workspace',
                extractionIdentity: 'a'.repeat(64), content: 'old revision content'
            }
        })).resolves.toBe('old revision content');

        await expect(SearchService.hydrateReferenceContent({
            source  : `node_modules/neo.mjs/${relative}`,
            metadata: {type: 'test', tenantId: 'neo-shared', repoSlug: 'neo', rootKind: 'neo-workspace'}
        })).resolves.toBe(engineText);
    });

    test('ask resolves RELATIVE ref.source against neoRootDir and feeds real content to synthesis', async () => {
        let capturedPrompt = null;

        // Stub QueryService to return a single reference with a relative source path —
        // the exact shape ApiSource emits for ai/ and src/ chunks.
        QueryService.queryDocuments = async () => ({
            topResult: tmpFileRelativeToRoot,
            results  : [{source: tmpFileRelativeToRoot, score: '1234'}]
        });

        // Stub the synthesis model to capture the prompt rather than hit Gemini.
        SearchService.model = {
            generateContent: async (prompt) => {
                capturedPrompt = prompt;
                return {response: {text: () => 'mocked-answer'}};
            }
        };

        const result = await SearchService.ask({query: 'fixture test query', type: 'src'});

        expect(result.answer).toBe('mocked-answer');
        expect(result.references).toHaveLength(1);
        expect(result.references[0].source).toBe(tmpFileRelativeToRoot);

        // The prompt must contain the ACTUAL file content, not the "No Content" placeholder.
        // This is the regression guard for relative source hydration.
        expect(capturedPrompt).toContain(tmpFileContents);
        expect(capturedPrompt).not.toContain('No Content (File missing or empty)');
    });

    test('ask still honors ABSOLUTE ref.source paths without regression', async () => {
        let capturedPrompt = null;

        // LearningSource emits absolute paths — verify they continue to work after the fix.
        QueryService.queryDocuments = async () => ({
            topResult: tmpFilePath,
            results  : [{source: tmpFilePath, score: '999'}]
        });

        SearchService.model = {
            generateContent: async (prompt) => {
                capturedPrompt = prompt;
                return {response: {text: () => 'mocked-answer'}};
            }
        };

        const result = await SearchService.ask({query: 'absolute-path fixture query', type: 'all'});

        expect(result.answer).toBe('mocked-answer');
        expect(capturedPrompt).toContain(tmpFileContents);
        expect(capturedPrompt).not.toContain('No Content (File missing or empty)');
    });

    test('ask hydrates non-local tenant references from embedded metadata content', async () => {
        let capturedPrompt = null;

        QueryService.queryDocuments = async () => ({
            topResult: tmpFileRelativeToRoot,
            results  : [{
                source  : tmpFileRelativeToRoot,
                score   : '777',
                metadata: {
                    content : 'TENANT_EMBEDDED_CONTENT_from_metadata',
                    repoSlug: 'tenant-app',
                    tenantId: 'tenant-a'
                }
            }]
        });

        SearchService.model = {
            generateContent: async (prompt) => {
                capturedPrompt = prompt;
                return {response: {text: () => 'mocked-answer'}};
            }
        };

        const result = await SearchService.ask({query: 'tenant fixture query', type: 'src'});

        expect(result.answer).toBe('mocked-answer');
        expect(result.references[0]).not.toHaveProperty('metadata');
        expect(capturedPrompt).toContain('TENANT_EMBEDDED_CONTENT_from_metadata');
        expect(capturedPrompt).not.toContain(tmpFileContents);
    });

    test('ask keeps default Neo references hydrated from the local checkout', async () => {
        let capturedPrompt = null;

        QueryService.queryDocuments = async () => ({
            topResult: tmpFileRelativeToRoot,
            results  : [{
                source  : tmpFileRelativeToRoot,
                score   : '777',
                metadata: {
                    content : 'STALE_METADATA_CONTENT_should_not_win_for_default_neo',
                    repoSlug: 'neo',
                    tenantId: 'neo-shared'
                }
            }]
        });

        SearchService.model = {
            generateContent: async (prompt) => {
                capturedPrompt = prompt;
                return {response: {text: () => 'mocked-answer'}};
            }
        };

        const result = await SearchService.ask({query: 'default fixture query', type: 'src'});

        expect(result.answer).toBe('mocked-answer');
        expect(capturedPrompt).toContain(tmpFileContents);
        expect(capturedPrompt).not.toContain('STALE_METADATA_CONTENT_should_not_win_for_default_neo');
    });

    test('ask refuses neoRootDir fallback for non-local tenant references without embedded content', async () => {
        let capturedPrompt = null;

        QueryService.queryDocuments = async () => ({
            topResult: tmpFileRelativeToRoot,
            results  : [{
                source  : tmpFileRelativeToRoot,
                score   : '777',
                metadata: {
                    repoSlug: 'tenant-app',
                    tenantId: 'tenant-a'
                }
            }]
        });

        SearchService.model = {
            generateContent: async (prompt) => {
                capturedPrompt = prompt;
                return {response: {text: () => 'mocked-answer'}};
            }
        };

        const result = await SearchService.ask({query: 'tenant missing content query', type: 'src'});

        expect(result.answer).toBe('mocked-answer');
        expect(capturedPrompt).toContain('No Content (File missing or empty)');
        expect(capturedPrompt).not.toContain(tmpFileContents);
    });

    test('ask logs a warning and falls back to placeholder when the resolved path does not exist', async () => {
        let capturedPrompt = null;

        QueryService.queryDocuments = async () => ({
            topResult: 'this/path/definitely/does/not/exist.mjs',
            results  : [{source: 'this/path/definitely/does/not/exist.mjs', score: '100'}]
        });

        SearchService.model = {
            generateContent: async (prompt) => {
                capturedPrompt = prompt;
                return {response: {text: () => 'mocked-answer'}};
            }
        };

        const result = await SearchService.ask({query: 'missing file fixture', type: 'src'});

        expect(result.answer).toBe('mocked-answer');
        // Fallback should kick in for genuinely-missing files.
        expect(capturedPrompt).toContain('No Content (File missing or empty)');
    });

    test('ask returns degraded references when synthesis rejects after retrieval', async () => {
        QueryService.queryDocuments = async () => ({
            topResult: tmpFileRelativeToRoot,
            results  : [{source: tmpFileRelativeToRoot, score: '1234'}]
        });

        SearchService.model = {
            generateContent: async () => {
                throw new Error('quota 429 AIza123456789012345678901234567890');
            }
        };

        const result = await SearchService.ask({query: 'provider quota fixture', type: 'src'});

        expect(result.degraded).toBe(true);
        expect(result.degradedCode).toBe('synthesis_failed');
        expect(result.reason).toContain('quota 429');
        expect(result.reason).toContain('[redacted-api-key]');
        expect(result.answer).toContain('Knowledge-base retrieval succeeded');
        expect(result.references).toEqual([{
            name  : path.basename(tmpFileRelativeToRoot),
            source: tmpFileRelativeToRoot,
            score : 1234
        }]);
    });

    test('ask returns degraded references when no synthesis model is configured', async () => {
        QueryService.queryDocuments = async () => ({
            topResult: tmpFileRelativeToRoot,
            results  : [{source: tmpFileRelativeToRoot, score: '321'}]
        });

        SearchService.model = null;

        const result = await SearchService.ask({query: 'missing model fixture', type: 'src'});

        expect(result.degraded).toBe(true);
        expect(result.degradedCode).toBe('no_provider');
        expect(result.reason).toBe('GEMINI_API_KEY is required for RAG features.');
        expect(result.references[0]).toMatchObject({
            source: tmpFileRelativeToRoot,
            score : 321
        });
    });

    test('ask passes the interactive budget and returns degraded references when synthesis times out', async () => {
        let capturedOptions = null;

        QueryService.queryDocuments = async () => ({
            topResult: tmpFileRelativeToRoot,
            results  : [{source: tmpFileRelativeToRoot, score: '1234'}]
        });

        // Simulate the active chat provider aborting on the interactive contention budget — the shape
        // OpenAiCompatible.generate / Ollama.generate throw once options.timeoutMs is exceeded.
        SearchService.model = {
            generateContent: async (prompt, options) => {
                capturedOptions = options;
                throw new Error('[Ollama] ask_knowledge_base synthesis timed out after 30000ms (host=http://127.0.0.1:11434, model=gemma4:26b)');
            }
        };

        const result = await SearchService.ask({query: 'contention timeout fixture', type: 'src'});

        // Wiring: ask must pass the interactive budget + a safe operation label to the provider.
        expect(capturedOptions).toBeTruthy();
        expect(capturedOptions.operationLabel).toBe('ask_knowledge_base synthesis');
        expect(capturedOptions.operationStage).toBe('kb-ask-synthesis');
        expect(Object.prototype.hasOwnProperty.call(capturedOptions, 'timeoutMs')).toBe(true);

        // Degraded envelope: references preserved, bounded timeout reason, never collapses to "no documents".
        expect(result.degraded).toBe(true);
        expect(result.degradedCode).toBe('synthesis_timeout');
        expect(result.reason).toContain('timed out');
        expect(result.answer).toContain('Knowledge-base retrieval succeeded');
        expect(result.answer).not.toContain('No relevant documents found');
        expect(result.references).toEqual([{
            name  : path.basename(tmpFileRelativeToRoot),
            source: tmpFileRelativeToRoot,
            score : 1234
        }]);
    });

    test('ask derives synthesis_timeout structurally from PROVIDER_TIMEOUT_CODE, regex-independent', async () => {
        QueryService.queryDocuments = async () => ({
            topResult: tmpFileRelativeToRoot,
            results  : [{source: tmpFileRelativeToRoot, score: '1234'}]
        });

        // The provider-timeout error carries the uniform `error.code`; the message deliberately does
        // NOT say "timed out", proving degradedCode comes from the structural code, not the regex fallback.
        SearchService.model = {
            generateContent: async () => {
                const err = new Error('upstream request aborted by the interactive budget');
                err.code = PROVIDER_TIMEOUT_CODE;
                throw err;
            }
        };

        const result = await SearchService.ask({query: 'structural timeout fixture', type: 'src'});

        expect(result.degraded).toBe(true);
        expect(result.degradedCode).toBe('synthesis_timeout');
    });

    test('composes query embedding before synthesis and skips synthesis on an empty result', async () => {
        const
            ChromaManager                  = (await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default,
            TextEmbeddingService           = (await import('../../../../../../ai/services/memory-core/TextEmbeddingService.mjs')).default,
            originalGetCollection          = ChromaManager.getKnowledgeBaseCollection,
            originalEmbedText              = TextEmbeddingService.embedText,
            originalAddLexicalRescueScores = QueryService.addLexicalRescueScores;

        let metadatas = [{
                source          : tmpFileRelativeToRoot,
                type            : 'src',
                name            : 'fixture-source',
                inheritanceChain: '[]'
            }],
            stages         = [],
            synthesisCalls = 0;

        QueryService.queryDocuments = originalQueryDocuments;
        QueryService.addLexicalRescueScores = async () => {};
        TextEmbeddingService.embedText = async (query, provider, options) => {
            stages.push(options.operationStage);
            return [0.1, 0.2, 0.3];
        };
        ChromaManager.getKnowledgeBaseCollection = async () => ({
            count: async () => 1,
            query: async () => ({metadatas: [metadatas]})
        });
        SearchService.model = {
            generateContent: async (prompt, options) => {
                synthesisCalls++;
                stages.push(options.operationStage);
                return {response: {text: () => 'composed-answer'}};
            }
        };

        try {
            const withReferences = await SearchService.ask({query: 'composed fixture', type: 'src'});

            expect(withReferences.answer).toBe('composed-answer');
            expect(stages).toEqual(['kb-query-embedding', 'kb-ask-synthesis']);
            expect(synthesisCalls).toBe(1);

            stages    = [];
            metadatas = [];

            const empty = await SearchService.ask({query: 'empty composed fixture', type: 'src'});

            expect(empty.references).toEqual([]);
            expect(stages).toEqual(['kb-query-embedding']);
            expect(synthesisCalls).toBe(1);
        } finally {
            QueryService.queryDocuments = originalQueryDocuments;
            QueryService.addLexicalRescueScores = originalAddLexicalRescueScores;
            TextEmbeddingService.embedText = originalEmbedText;
            ChromaManager.getKnowledgeBaseCollection = originalGetCollection;
            SearchService.model = originalModel;
        }
    });

    test('ask names the download/sync one-liners when the collection is EMPTY (post npm-prepare decouple cold-start)', async () => {
        const ChromaManager         = (await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default;
        const originalGetCollection = ChromaManager.getKnowledgeBaseCollection;
        let   synthesisCalls        = 0;

        QueryService.queryDocuments = async () => ({results: []});
        ChromaManager.getKnowledgeBaseCollection = async () => ({count: async () => 0});
        aiConfig.transport = 'stdio';
        SearchService.model = {
            async generateContent() {
                synthesisCalls++;
                return {response: {text: () => 'must not run'}};
            }
        };

        try {
            const result = await SearchService.ask({query: 'anything'});

            expect(result.answer).toContain('npm --prefix cloud run ai:download-kb');
            expect(result.answer).toContain('node ai/scripts/maintenance/syncKnowledgeBase.mjs');
            expect(result.answer).toContain('clean Brain checkout');
            expect(result.references).toEqual([]);
            expect(synthesisCalls).toBe(0);
        } finally {
            ChromaManager.getKnowledgeBaseCollection = originalGetCollection;
            aiConfig.transport = originalTransport;
        }
    });

    test('ask points remote empty collections at tenant-ingestion diagnostics', async () => {
        const ChromaManager         = (await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default;
        const originalGetCollection = ChromaManager.getKnowledgeBaseCollection;

        QueryService.queryDocuments = async () => ({results: []});
        ChromaManager.getKnowledgeBaseCollection = async () => ({count: async () => 0});

        try {
            const result = await SearchService.ask({query: 'anything'});

            expect(result.answer).toContain('get_ingestion_progress()');
            expect(result.answer).toContain('inspect_deployment');
            expect(result.answer).toContain('get_deployment_state_snapshot');
            expect(result.answer).toContain('tenantRepoSync');
            expect(result.answer).toContain('ingest_source_files');
            expect(result.answer).not.toMatch(/ai:download-kb|syncKnowledgeBase\.mjs/u);
            expect(result.references).toEqual([]);
        } finally {
            ChromaManager.getKnowledgeBaseCollection = originalGetCollection;
        }
    });

    test('ask falls back to the generic no-documents answer when the count probe errors', async () => {
        const ChromaManager         = (await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default;
        const originalGetCollection = ChromaManager.getKnowledgeBaseCollection;

        QueryService.queryDocuments = async () => ({results: []});
        ChromaManager.getKnowledgeBaseCollection = async () => { throw new Error('chroma down'); };

        try {
            const result = await SearchService.ask({query: 'anything'});

            expect(result.answer).toBe('No relevant documents found in the knowledge base.');
            expect(result.references).toEqual([]);
        } finally {
            ChromaManager.getKnowledgeBaseCollection = originalGetCollection;
        }
    });

    test('ask keeps the generic no-documents answer when the collection has documents but none match', async () => {
        const ChromaManager         = (await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default;
        const originalGetCollection = ChromaManager.getKnowledgeBaseCollection;

        QueryService.queryDocuments = async () => ({results: []});
        ChromaManager.getKnowledgeBaseCollection = async () => ({count: async () => 28398});

        try {
            const result = await SearchService.ask({query: 'anything'});

            expect(result.answer).toBe('No relevant documents found in the knowledge base.');
        } finally {
            ChromaManager.getKnowledgeBaseCollection = originalGetCollection;
        }
    });

    /**
     * @summary A host override must not inherit the displaced endpoint's credential.
     *
     * @neo-gpt's falsifier, pinned. The first repair here removed the GEMINI key from the
     * OpenAI-compatible branch and I described the credential boundary as closed. It was not: the
     * documented local override `NEO_KB_ASK_BASE_URL` moved the HOST while the Tier-1
     * `openAiCompatible.apiKey` stayed attached, so a managed `sk-remote` was emitted as
     * `Authorization: Bearer sk-remote` at a local LM Studio. One cross-provider leak closed, one
     * cross-endpoint leak opened, same shape.
     *
     * Driven through the exported producer with real config shapes, so it fails on the PRODUCER
     * rather than on a value the test recomputed.
     */
    test('#16932: an ask.baseUrl override gets the LOCAL host and NO inherited Tier-1 key', async () => {
        const {buildAskProviderConfigs} = await import('../../../../../../ai/services/knowledge-base/SearchService.mjs');

        const {openAiCompatibleConfig} = buildAskProviderConfigs({
            askSynthesis    : {baseUrl: 'http://127.0.0.1:1234', model: 'google/gemma-4-26b-a4b', apiKey: 'gemini-key'},
            openAiCompatible: {host: 'https://managed.example', apiKey: 'sk-remote', keep_alive: -1},
            ollama          : {host: 'http://127.0.0.1:11434', keep_alive: -1}
        });

        expect(openAiCompatibleConfig.host, 'the override must win the host').toBe('http://127.0.0.1:1234');
        expect(openAiCompatibleConfig.apiKey,
            'the displaced Tier-1 credential must NOT travel to the override host').toBe('');
        expect(openAiCompatibleConfig.apiKey,
            'and the Gemini ask key must never reach this branch either').not.toBe('gemini-key')
    });

    test('#16932: NON-VACUITY — with NO override, the Tier-1 host keeps its OWN key', async () => {
        // Without this, the arm above passes against a producer that simply never sends a key —
        // which would break every managed OpenAI-compatible deployment while looking secure.
        const {buildAskProviderConfigs} = await import('../../../../../../ai/services/knowledge-base/SearchService.mjs');

        const {openAiCompatibleConfig} = buildAskProviderConfigs({
            askSynthesis    : {baseUrl: null, model: 'google/gemma-4-26b-a4b', apiKey: 'gemini-key'},
            openAiCompatible: {host: 'https://managed.example', apiKey: 'sk-remote', keep_alive: -1},
            ollama          : {host: 'http://127.0.0.1:11434', keep_alive: -1}
        });

        expect(openAiCompatibleConfig.host).toBe('https://managed.example');
        expect(openAiCompatibleConfig.apiKey,
            'an un-displaced endpoint keeps its own credential').toBe('sk-remote')
    });

    test('an over-budget ask DELIVERS the truncation notice on the RETURNED ANSWER', async () => {
        // The acceptance criterion requires the notice on the RETURNED ANSWER TEXT, and
        // every arm written before this one asserted the helper's internal `notice` instead. An exact-head
        // positive-control search found many real `SearchService.ask()` specs and ZERO references to
        // `assembled.truncated` or the emitted note — so deleting the append in `ask()` left the whole
        // suite green. I tested the notice's CONSTRUCTION and called it the AC's DELIVERY.
        //
        // This arm is production-shaped: real hydration through a real oversized file, the bound at its
        // declared default, and the assertion on what a CALLER receives.
        const bigFile = path.join(path.dirname(tmpFilePath), 'oversized-source.mjs'),
              // Comfortably past the 12000-char per-document cap, so truncation is certain rather than
              // tuned to the exact boundary — a boundary-hugging fixture would flip on a default change.
              bigBody = 'X'.repeat(20000);

        await fs.writeFile(bigFile, bigBody, 'utf-8');

        const bigRelative = path.relative(aiConfig.neoRootDir, bigFile);

        QueryService.queryDocuments = async () => ({
            topResult: bigRelative,
            results  : [{source: bigRelative, score: '1234'}]
        });

        SearchService.model = {
            generateContent: async () => ({response: {text: () => 'mocked-answer'}})
        };

        const result = await SearchService.ask({query: 'oversized fixture query', type: 'src'});

        expect(result.answer).toContain('mocked-answer');
        expect(result.answer, 'the caller is TOLD the context was cut').toContain('Context note:');
        expect(result.answer).toContain('were shortened');

        // NON-VACUITY / control: an UNDER-budget ask must carry no notice at all. Without this, an
        // implementation that appended the note unconditionally would satisfy every assertion above
        // while making the notice meaningless.
        QueryService.queryDocuments = async () => ({
            topResult: tmpFileRelativeToRoot,
            results  : [{source: tmpFileRelativeToRoot, score: '999'}]
        });

        const small = await SearchService.ask({query: 'small fixture query', type: 'src'});

        expect(small.answer).toBe('mocked-answer');
        expect(small.answer, 'an in-budget ask is unchanged').not.toContain('Context note:');

        await fs.remove(bigFile).catch(() => {});
    });

    test('the DECLARED ask context budget reaches a consumer — the bound is not silently disabled', async () => {
        // @neo-opus-ada's review asked the deciding question: does a newly added leaf resolve to
        // `undefined` on an overlay that predates it, or does the declared default apply? If the
        // default applies, a `|| 0` at the use site is dead code that can only disable the bound.
        //
        // It applies. The generated `config.mjs` is a thin singleton extending `ConfigBase` that
        // declares no data of its own — "Defaults and formulas live in ConfigBase; this class only
        // claims the runtime namespace" — so a leaf added to the tracked base reaches every overlay.
        // This arm pins it: if declared defaults ever stop arriving at a consumer, the budget becomes
        // a no-op that ships green, and nothing else in the suite would say so.
        expect(aiConfig.askSynthesis.contextBudgetChars,
            'the declared total budget resolves for a consumer').toBe(48000);
        expect(aiConfig.askSynthesis.contextMaxCharsPerDocument,
            'the declared per-document cap resolves for a consumer').toBe(12000);

        // NON-VACUITY: `0` would satisfy "a number resolved" while disabling the feature, so the arm
        // asserts usable bounds rather than mere presence — and that the per-document cap actually
        // constrains something inside the total.
        expect(aiConfig.askSynthesis.contextBudgetChars).toBeGreaterThan(0);
        expect(aiConfig.askSynthesis.contextMaxCharsPerDocument).toBeGreaterThan(0);
        expect(aiConfig.askSynthesis.contextMaxCharsPerDocument)
            .toBeLessThan(aiConfig.askSynthesis.contextBudgetChars)
    });

    test('the CONSTRUCTED service published the queue it handed over — the production edge', async () => {
        // Asserting `buildAskRequestQueue().capacity` or `buildAskChatModelOptions()` in isolation only
        // proves the pure builder helper; it does not prove that `construct` called the builder or
        // injected the resulting queue into the service instance.
        //
        // `askRequestQueue` is published off the SAME options object handed to `buildChatModel`, so it
        // is a receipt of what actually travelled rather than a second construction. Bypass the call in
        // `construct` and this is `null` — which no rebuilt-in-the-spec assertion can detect.
        expect(SearchService.askRequestQueue, 'construct composed and handed over a queue').toBeTruthy();
        expect(SearchService.askRequestQueue.capacity,
            'and its capacity came from the config leaf, not a literal')
            .toBe(aiConfig.askSynthesis.maxParallel);
    });

    test('the queue is actually HANDED to buildChatModel — not merely constructible', async () => {
        // The arm below asserts `buildAskRequestQueue(...).capacity`, which proves the
        // helper builds a queue and says NOTHING about asks using it. Deleting the injection from the
        // call site left the entire suite green — testing the proxy and calling it the delivery, the same
        // class as testing a helper's output instead of the production path that consumes it.
        //
        // This asserts the COMPOSITION: the exact options object the provider layer receives.
        const {buildAskChatModelOptions} = await import('../../../../../../ai/services/knowledge-base/SearchService.mjs'),
              providerConfigs            = {openAiCompatibleConfig: {}, ollamaConfig: {}},
              options                    = buildAskChatModelOptions(
                  {askSynthesis: {provider: 'openAiCompatible', model: 'm', maxParallel: 4}},
                  providerConfigs
              );

        expect(options.chatRequestQueue, 'an admission queue reaches buildChatModel').toBeTruthy();
        expect(options.chatRequestQueue.capacity, 'and it carries the operator-set parallelism').toBe(4);

        // NON-VACUITY: the queue handed over must be the ASK-OWNED one, not whatever the provider layer
        // would have defaulted to. A different capacity than the shared queue's 1 is what proves it.
        expect(options.chatRequestQueue.capacity).not.toBe(1);
    });

    test('ask owns an admission queue sized by maxParallel, defaulting to serialized', async () => {
        const {buildAskRequestQueue} = await import('../../../../../../ai/services/knowledge-base/SearchService.mjs');

        expect(buildAskRequestQueue({askSynthesis: {maxParallel: 3}}).capacity,
            'the operator-set parallelism reaches the queue').toBe(3);

        // NON-VACUITY: a second, different value — otherwise the arm would pass against a hardcoded
        // constant and prove nothing about the leaf being read at all.
        expect(buildAskRequestQueue({askSynthesis: {maxParallel: 1}}).capacity,
            'the serialized default is read, not assumed').toBe(1);

        // A missing leaf lands on the QUEUE PRIMITIVE's own documented default of 1, not on a second
        // fallback inside this builder — which is the distinction worth pinning. It cannot happen in
        // production anyway, since the declared default inherits to every overlay; the arm exists so
        // that a future `|| N` added here would fail rather than pass silently.
        expect(buildAskRequestQueue({askSynthesis: {}}).capacity,
            'no builder-local fallback — the primitive default applies').toBe(1);

        // An UNUSABLE capacity is refused at construction rather than clamped, so an operator typo
        // fails loudly instead of quietly serializing a deployment that asked for parallelism.
        expect(() => buildAskRequestQueue({askSynthesis: {maxParallel: 0}}))
            .toThrow(/capacity must be an integer >= 1/)
    });

    test('#1190 ask expands graph-backed formerLogins handles (including custom tenant identities) and degrades cleanly when unseeded', async () => {
        const GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        const originalDb   = GraphService.db;
        const sqlite       = new Database(':memory:');
        sqlite.exec(`
            CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
            CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'));
        `);
        const seedIdentity = (id, properties) => {
            sqlite.prepare('INSERT OR REPLACE INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)').run(
                id,
                JSON.stringify({id, label: 'AgentIdentity', properties})
            );
        };

        let capturedQuery  = null,
            capturedPrompt = null;

        QueryService.queryDocuments = async ({query}) => {
            capturedQuery = query;
            return {
                topResult: tmpFileRelativeToRoot,
                results  : [{source: tmpFileRelativeToRoot, score: '1234'}]
            };
        };

        SearchService.model = {
            generateContent: async (prompt) => {
                capturedPrompt = prompt;
                return {response: {text: () => 'Synthesized history across both handles.'}};
            }
        };

        try {
            // 1. Seed a custom non-Neo tenant identity NOT present in identityRoots.mjs
            seedIdentity('@acme-orion', {
                accountType : 'agent',
                displayName : 'Orion',
                githubLogin : '@acme-orion',
                formerLogins: ['@acme-legacy']
            });
            GraphService.db = {storage: {db: sqlite}, nodes: new Map()};

            const customResult = await SearchService.ask({
                query: 'What did @acme-legacy build before the rename?',
                type : 'src'
            });

            expect(capturedQuery).toContain('@acme-legacy');
            expect(capturedQuery).toContain('@acme-orion Orion');
            expect(capturedPrompt).toContain('Identity alias resolution: @acme-legacy resolves to @acme-orion (Orion).');
            expect(customResult.answer).toBe('Identity alias resolution: @acme-legacy resolves to @acme-orion (Orion).\n\nSynthesized history across both handles.');
            expect(customResult.resolvedIdentityAliases).toEqual([{
                id          : '@acme-orion',
                githubLogin : 'acme-orion',
                displayName : 'Orion',
                formerLogin : '@acme-legacy',
                formerLogins: ['@acme-legacy'],
                notice      : '@acme-legacy resolved to @acme-orion (Orion)'
            }]);

            // 2. Static identityRoots former login absent from this plane's graph does NOT resolve
            capturedQuery  = null;
            capturedPrompt = null;
            const unseededNeo = await SearchService.ask({
                query: 'What did @neo-fable build before the rename?',
                type : 'src'
            });

            expect(capturedQuery).toBe('What did @neo-fable build before the rename?');
            expect(capturedPrompt).not.toContain('Identity alias resolution:');
            expect(unseededNeo.answer).toBe('Synthesized history across both handles.');
            expect(unseededNeo.resolvedIdentityAliases).toBeUndefined();

            // 3. Unmounted graph degrades cleanly without throwing or inventing aliases
            GraphService.db = null;
            const degraded = await SearchService.ask({
                query: 'What did @acme-legacy build before the rename?',
                type : 'src'
            });
            expect(degraded.answer).toBe('Synthesized history across both handles.');
            expect(degraded.resolvedIdentityAliases).toBeUndefined();
        } finally {
            GraphService.db = originalDb;
            sqlite.close();
        }
    });

    test('#1515 hydrates unprefixed default-tenant Engine references from node_modules/neo.mjs when absent at neoRootDir', async () => {
        const engineGlossaryPath = path.join(aiConfig.neoRootDir, 'node_modules/neo.mjs/learn/Glossary.md');
        const rootGlossaryPath   = path.join(aiConfig.neoRootDir, 'learn/Glossary.md');
        const engineGlossaryText = await fs.readFile(engineGlossaryPath, 'utf8');

        expect(await fs.pathExists(rootGlossaryPath)).toBe(false);

        const hydrated = await SearchService.hydrateReferenceContent({
            source  : 'learn/Glossary.md',
            metadata: {
                type    : 'guide',
                tenantId: 'neo-shared',
                repoSlug: 'neo',
                content : 'SINGLE_CHUNK_FALLBACK_ONLY'
            }
        });

        expect(hydrated).toBe(engineGlossaryText);
        expect(hydrated).not.toBe('SINGLE_CHUNK_FALLBACK_ONLY');
    });

    test('#1515 prioritizes query-relevant sections ahead of preamble when an oversized guide exceeds contextMaxCharsPerDocument', async () => {
        let capturedPrompt = null;

        const preambleSection  = `# Codebase Overview\n\n${'Introductory architectural background paragraph. '.repeat(260)}\n`;
        const batteriesSection = [
            '### Component Library (The "Batteries")',
            '',
            '- **Containers**: `Base`, `Panel`, `Viewport`, `Accordion`',
            '- **Forms** (20+ field types): `Text`, `Number`, `Date`, `Time`, `Picker`, `ComboBox`',
            '- **Data Display**: `Grid`, `Table`, `List`, `Tree`, `Gallery`, `Helix`',
            '- **Layouts**: `Card`, `Fit`, `Flexbox`, `HBox`, `VBox`, `Grid`, `Form`',
            ''
        ].join('\n');
        const trailingSection = `### Additional Notes\n\n${'Further details on deployment. '.repeat(60)}\n`;
        const oversizedGuide  = `${preambleSection}\n${batteriesSection}\n${trailingSection}`;

        expect(preambleSection.length).toBeGreaterThan(aiConfig.askSynthesis.contextMaxCharsPerDocument);

        const guideFile = path.join(path.dirname(tmpFilePath), 'oversized-guide.md');
        await fs.writeFile(guideFile, oversizedGuide, 'utf8');
        const guideRelative = path.relative(aiConfig.neoRootDir, guideFile);

        QueryService.queryDocuments = async () => ({
            topResult: guideRelative,
            results  : [{
                source  : guideRelative,
                score   : '18390',
                metadata: {
                    type    : 'guide',
                    tenantId: 'neo-shared',
                    repoSlug: 'neo',
                    content : '### Why This Matters\nShort chunk.'
                }
            }]
        });

        SearchService.model = {
            generateContent: async prompt => {
                capturedPrompt = prompt;
                return {response: {text: () => 'Synthesized component families answer.'}};
            }
        };

        try {
            const result = await SearchService.ask({
                query: 'Which component families and classes does Neo.mjs ship — grid, form fields, calendar, dashboard, layouts? List them with counts.',
                type : 'guide'
            });

            expect(capturedPrompt).toContain('### Component Library (The "Batteries")');
            expect(capturedPrompt).toContain('`Grid`, `Table`, `List`, `Tree`, `Gallery`, `Helix`');
            expect(result.answer).toContain('Synthesized component families answer.');
            expect(result.answer, 'truncation notice must still be emitted for the oversized guide').toContain('Context note:');
            expect(result.answer).toContain('were shortened');
        } finally {
            await fs.remove(guideFile).catch(() => {});
        }
    });

    test('#1515 preserves fenced Markdown units and warning prose when prioritizing sections', async () => {
        const {assembleAskContext} = await import('../../../../../../ai/services/knowledge-base/helpers/askContextBudget.mjs');
        const retiredInput         = '# Guide\n\n' +
            'General background. '.repeat(750) +
            '\n\n## Retired example\n\nThis example is obsolete; do not use it.\n\n' +
            "```sh\n# layout reset\nprintf 'illustrative only\\n'\n```\n";

        expect(retiredInput.length).toBe(15127);

        const prioritizedRetired = SearchService.prioritizeOversizedDocumentSections(retiredInput, {
            query: 'layout reset'
        });

        expect(prioritizedRetired.length).toBe(retiredInput.length);

        const assembledRetired = assembleAskContext({
            documents: [{
                name   : 'Layout',
                source : 'learn/guides/Layout.md',
                content: prioritizedRetired
            }],
            budgetChars        : 48000,
            maxCharsPerDocument: 12000
        });

        expect(assembledRetired.truncated).toBe(true);
        expect(assembledRetired.notice).toContain('Document(s) 1 were shortened.');
        expect(assembledRetired.context).not.toMatch(/---\n# layout reset/);
        expect(assembledRetired.context).toContain('## Retired example\n\nThis example is obsolete; do not use it.\n\n```sh\n# layout reset\nprintf \'illustrative only\\n\'\n```');

        const positiveInput = '# Guide\n\n' +
            'General background. '.repeat(750) +
            '\n\n## Layout reset example\n\nThis example is obsolete; do not use it.\n\n' +
            "```sh\n# layout reset\nprintf 'illustrative only\\n'\n```\n";

        const prioritizedPositive = SearchService.prioritizeOversizedDocumentSections(positiveInput, {
            query: 'layout reset'
        });

        expect(prioritizedPositive.length).toBe(positiveInput.length);

        const assembledPositive = assembleAskContext({
            documents: [{
                name   : 'Layout',
                source : 'learn/guides/Layout.md',
                content: prioritizedPositive
            }],
            budgetChars        : 48000,
            maxCharsPerDocument: 12000
        });

        expect(assembledPositive.truncated).toBe(true);
        expect(assembledPositive.notice).toContain('Document(s) 1 were shortened.');
        expect(assembledPositive.context).toContain('## Layout reset example\n\nThis example is obsolete; do not use it.\n\n```sh\n# layout reset\nprintf \'illustrative only\\n\'\n```');
    });

    test('windows oversized local .mjs source files past character 45,000 in SearchService.ask', async () => {
        let capturedPrompt = null;

        const fillerMethods = Array.from({length: 140}, (_, index) => [
            '    /**',
            `     * @summary Unrelated workflow helper ${index}.`,
            '     */',
            `    unrelatedHelper${index}(input) {`,
            `        return '${'padding-block-'.repeat(24)}' + input;`,
            '    }'
        ].join('\n')).join('\n\n');

        const serviceSource = [
            "import Base from 'neo.mjs/src/core/Base.mjs';",
            '',
            'class OversizedIssueService extends Base {',
            fillerMethods,
            '',
            '    /**',
            '     * @summary Resolves cross-repository parent and child issue links.',
            '     */',
            '    async updateIssueRelationship({childIssue, parentIssue, parentRepo}) {',
            '        const effectiveParentRepo = parentRepo || "neomjs/neo-agent-brain";',
            '        return {childIssue, parentIssue, effectiveParentRepo};',
            '    }',
            '}',
            '',
            'export default OversizedIssueService;',
            ''
        ].join('\n');

        expect(serviceSource.length).toBeGreaterThan(55000);
        expect(serviceSource.indexOf('async updateIssueRelationship')).toBeGreaterThan(45000);

        const serviceFile = path.join(path.dirname(tmpFilePath), 'oversized-service.mjs');
        await fs.writeFile(serviceFile, serviceSource, 'utf8');
        const serviceRelative = path.relative(aiConfig.neoRootDir, serviceFile);

        QueryService.queryDocuments = async () => ({
            topResult: serviceRelative,
            results  : [{
                source  : serviceRelative,
                score   : '9055',
                metadata: {
                    type    : 'ai-infrastructure',
                    tenantId: 'neo-shared',
                    repoSlug: 'neo',
                    content : 'async updateIssueRelationship({childIssue, parentIssue, parentRepo}) {'
                }
            }]
        });

        SearchService.model = {
            generateContent: async prompt => {
                capturedPrompt = prompt;
                return {response: {text: () => 'Synthesized updateIssueRelationship answer.'}};
            }
        };

        try {
            const hydrated = await SearchService.hydrateReferenceContent({
                source  : serviceRelative,
                metadata: {
                    type   : 'src',
                    content: 'async updateIssueRelationship({childIssue, parentIssue, parentRepo}) {'
                }
            }, {
                query: 'Where does updateIssueRelationship resolve childIssue and parentRepo?'
            });

            expect(hydrated.length).toBeLessThanOrEqual(aiConfig.askSynthesis.contextMaxCharsPerDocument);
            expect(hydrated).toContain('async updateIssueRelationship({childIssue, parentIssue, parentRepo})');

            const result = await SearchService.ask({
                query: 'Where does updateIssueRelationship resolve childIssue and parentRepo?',
                type : 'src'
            });

            expect(capturedPrompt).toContain('async updateIssueRelationship({childIssue, parentIssue, parentRepo})');
            expect(capturedPrompt).toContain('// ... [lines');
            expect(result.answer).toContain('Synthesized updateIssueRelationship answer.');
            expect(result.answer).toContain('Context note:');
            expect(result.answer).toContain('Document(s) 1 were shortened.');
        } finally {
            await fs.remove(serviceFile).catch(() => {});
        }
    });

    test('prioritizes distant headings and oversized single-section local Markdown guides in hydrateReferenceContent', async () => {
        const guideSource = [
            '# TreeStore Guide',
            '',
            'General introduction prose. '.repeat(720),
            '',
            '#### Ancestor-Aware Filtering',
            '',
            'Filters retain ancestor branches down to kept leaf records.'
        ].join('\n');

        const guideFile = path.join(path.dirname(tmpFilePath), 'oversized-tree-guide.md');
        await fs.writeFile(guideFile, guideSource, 'utf8');
        const guideRelative = path.relative(aiConfig.neoRootDir, guideFile);

        const singleSource = [
            '# Flat Architecture Note',
            '',
            'Introductory architectural details. '.repeat(520),
            '',
            'Key invariant: ancestors remain navigable whenever filtered.'
        ].join('\n');

        const singleFile = path.join(path.dirname(tmpFilePath), 'oversized-single-note.md');
        await fs.writeFile(singleFile, singleSource, 'utf8');
        const singleRelative = path.relative(aiConfig.neoRootDir, singleFile);

        try {
            const hydratedGuide = await SearchService.hydrateReferenceContent({
                source  : guideRelative,
                metadata: {
                    type   : 'guide',
                    content: 'Filters retain ancestor branches down to kept leaf records.'
                }
            }, {
                query: 'How does ancestor-aware filtering retain ancestor branches?'
            });

            expect(hydratedGuide.indexOf('#### Ancestor-Aware Filtering')).toBeLessThan(aiConfig.askSynthesis.contextMaxCharsPerDocument);

            const hydratedSingle = await SearchService.hydrateReferenceContent({
                source  : singleRelative,
                metadata: {
                    type   : 'guide',
                    content: 'Key invariant: ancestors remain navigable whenever filtered.'
                }
            }, {
                query: 'What invariant keeps ancestors navigable when filtered?'
            });

            expect(hydratedSingle.length).toBeLessThanOrEqual(aiConfig.askSynthesis.contextMaxCharsPerDocument);
            expect(hydratedSingle).toContain('Key invariant: ancestors remain navigable whenever filtered.');
        } finally {
            await Promise.all([
                fs.remove(guideFile).catch(() => {}),
                fs.remove(singleFile).catch(() => {})
            ]);
        }
    });

    test('reserves bounded windows for oversized winning JS methods and late single-paragraph Markdown evidence in SearchService.ask', async () => {
        let capturedPrompt = null;

        const oversizedMethodLines = Array.from({length: 260}, (_, index) =>
            `        const policyStep${index} = "${'quota-envelope-padding-'.repeat(2)}${index}";`
        ).join('\n');

        const competingJsSource = [
            "import Base from 'neo.mjs/src/core/Base.mjs';",
            '',
            'class ThermalPolicyService extends Base {',
            '    auditStatus() {',
            '        return "audit-ok";',
            '    }',
            '',
            '    resolveThermalQuota(envelope) {',
            oversizedMethodLines,
            '        return "THERMAL_SPARE_CAPACITY";',
            '    }',
            '}',
            '',
            'export default ThermalPolicyService;',
            ''
        ].join('\n');

        expect(competingJsSource.length).toBeGreaterThan(16000);

        const competingJsFile     = path.join(path.dirname(tmpFilePath), 'competing-quota-service.mjs');
        const singleParagraphBody = `${'Background architectural summary covering configuration rules. '.repeat(280)}CRITICAL_PARAGRAPH_TAIL_INVARIANT: preserve ancestor custody.`;
        const lateParagraphGuide  = `# Policy Guide\n\n${singleParagraphBody}\n`;
        const lateGuideFile       = path.join(path.dirname(tmpFilePath), 'late-single-paragraph-guide.md');

        expect(singleParagraphBody.length).toBeGreaterThan(16000);
        await Promise.all([
            fs.writeFile(competingJsFile, competingJsSource, 'utf8'),
            fs.writeFile(lateGuideFile, lateParagraphGuide, 'utf8')
        ]);

        const jsRelative    = path.relative(aiConfig.neoRootDir, competingJsFile);
        const guideRelative = path.relative(aiConfig.neoRootDir, lateGuideFile);

        try {
            QueryService.queryDocuments = async () => ({
                topResult: jsRelative,
                results  : [{
                    source  : jsRelative,
                    score   : '9400',
                    metadata: {
                        type    : 'src',
                        tenantId: 'neo-shared',
                        repoSlug: 'neo',
                        content : '        return "THERMAL_SPARE_CAPACITY";'
                    }
                }]
            });

            SearchService.model = {
                generateContent: async prompt => {
                    capturedPrompt = prompt;
                    return {response: {text: () => 'Quota answer.'}};
                }
            };

            const jsAnswer = await SearchService.ask({
                query: 'Which policy controls resolveThermalQuota for the audit?',
                type : 'src'
            });

            expect(capturedPrompt).toContain('resolveThermalQuota(envelope)');
            expect(capturedPrompt).toContain('THERMAL_SPARE_CAPACITY');
            expect(capturedPrompt).toContain('// ... [lines');
            expect(jsAnswer.answer).toContain('Document(s) 1 were shortened.');

            capturedPrompt = null;
            QueryService.queryDocuments = async () => ({
                topResult: guideRelative,
                results  : [{
                    source  : guideRelative,
                    score   : '9300',
                    metadata: {
                        type    : 'guide',
                        tenantId: 'neo-shared',
                        repoSlug: 'neo',
                        content : 'CRITICAL_PARAGRAPH_TAIL_INVARIANT: preserve ancestor custody.'
                    }
                }]
            });

            const guideAnswer = await SearchService.ask({
                query: 'What does CRITICAL_PARAGRAPH_TAIL_INVARIANT require?',
                type : 'guide'
            });

            expect(capturedPrompt).toContain('# Policy Guide');
            expect(capturedPrompt).toContain('CRITICAL_PARAGRAPH_TAIL_INVARIANT: preserve ancestor custody.');
            expect(guideAnswer.answer).toContain('Document(s) 1 were shortened.');
        } finally {
            await Promise.all([
                fs.remove(competingJsFile).catch(() => {}),
                fs.remove(lateGuideFile).catch(() => {})
            ]);
        }
    });

    test('distinguishes embedded chunk coordinates from filesystem line ranges for tenant and revision-bound references', async () => {
        let capturedPrompt = null;

        const sameNamedLocalFile = path.join(path.dirname(tmpFilePath), 'custody-collision-target.md');
        const collisionRelative  = path.relative(aiConfig.neoRootDir, sameNamedLocalFile);
        const embeddedPayload    = [
            '# Embedded Section A',
            'Introductory chunk details from Chroma metadata. '.repeat(320),
            '',
            'EMBEDDED_CUSTODY_TARGET: isolated metadata chunk reached synthesis cleanly.'
        ].join('\n');

        await fs.writeFile(sameNamedLocalFile, 'LOCAL_FILESYSTEM_SENTINEL must never leak for tenant or revision rows.\n', 'utf8');

        SearchService.model = {
            generateContent: async prompt => {
                capturedPrompt = prompt;
                return {response: {text: () => 'Embedded custody verified.'}};
            }
        };

        try {
            const tenantMetadata = {
                type      : 'guide',
                tenantId  : 'tenant-external',
                repoSlug  : 'external-repo',
                line_start: 9000,
                content   : embeddedPayload
            };
            const revisionMetadata = {
                type              : 'guide',
                tenantId          : 'neo-shared',
                repoSlug          : 'neo',
                rootKind          : 'neo-workspace',
                extractionIdentity: 'neo.mjs@13.2.0',
                line_start        : 9000,
                content           : `${'Early unrelated embedded paragraph. '.repeat(450)}\n\nEMBEDDED_CUSTODY_TARGET: isolated metadata chunk reached synthesis cleanly.`
            };

            for (const metadata of [tenantMetadata, revisionMetadata]) {
                capturedPrompt = null;
                QueryService.queryDocuments = async () => ({
                    topResult: collisionRelative,
                    results  : [{
                        source: collisionRelative,
                        score : '8800',
                        metadata
                    }]
                });

                const result = await SearchService.ask({
                    query: 'What does EMBEDDED_CUSTODY_TARGET establish?',
                    type : 'guide'
                });

                expect(capturedPrompt).not.toContain('LOCAL_FILESYSTEM_SENTINEL');
                expect(capturedPrompt).toContain('EMBEDDED_CUSTODY_TARGET: isolated metadata chunk reached synthesis cleanly.');
                expect(capturedPrompt).not.toMatch(/\[lines \d+-\d+ omitted\]/);
                expect(capturedPrompt).toContain('[embedded chunk content omitted]');
                expect(result.answer).toContain('Embedded custody verified.');
            }
        } finally {
            await fs.remove(sameNamedLocalFile).catch(() => {});
        }
    });
});

