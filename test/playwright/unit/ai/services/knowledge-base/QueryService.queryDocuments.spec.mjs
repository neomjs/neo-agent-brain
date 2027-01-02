import {setup} from '../../../../setup.mjs';

const appName = 'KBQueryServiceDocumentsTest';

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

import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import path           from 'path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {snapshotAiConfig} from '../memory-core/util.mjs';

test.describe.configure({mode: 'serial'});

test.describe('Neo.ai.services.knowledge-base.QueryService#queryDocuments', () => {
    let ChromaManager;
    let QueryService;
    let TextEmbeddingService;
    let mcConfig;
    let originalBuildCodeTermRescueIndex;
    let originalCollectFiles;
    let originalEmbedText;
    let originalFindFilesByBasename;
    let originalGetKnowledgeBaseCollection;
    let originalPathExists;
    let originalReadJson;
    let originalStat;

    test.beforeAll(async () => {
        ChromaManager        = (await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default;
        QueryService         = (await import('../../../../../../ai/services/knowledge-base/QueryService.mjs')).default;
        TextEmbeddingService = (await import('../../../../../../ai/services/memory-core/TextEmbeddingService.mjs')).default;
        mcConfig             = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;

        originalBuildCodeTermRescueIndex   = QueryService.buildCodeTermRescueIndex;
        originalCollectFiles              = QueryService.collectFiles;
        originalEmbedText                  = TextEmbeddingService.embedText;
        originalFindFilesByBasename        = QueryService.findFilesByBasename;
        originalGetKnowledgeBaseCollection = ChromaManager.getKnowledgeBaseCollection;
        originalPathExists                 = fs.pathExists;
        originalReadJson                   = fs.readJson;
        originalStat                       = fs.stat;
    });

    test.afterEach(() => {
        QueryService.buildCodeTermRescueIndex    = originalBuildCodeTermRescueIndex;
        QueryService.collectFiles              = originalCollectFiles;
        QueryService.findFilesByBasename       = originalFindFilesByBasename;
        QueryService.clearCodeTermRescueIndex();
        TextEmbeddingService.embedText           = originalEmbedText;
        ChromaManager.getKnowledgeBaseCollection = originalGetKnowledgeBaseCollection;
        fs.pathExists                            = originalPathExists;
        fs.readJson                              = originalReadJson;
        fs.stat                                  = originalStat;
    });

    function installQueryStub(metadatasOrFactory, capture) {
        capture.options        = [];
        capture.embeddingCalls = [];
        TextEmbeddingService.embedText = async (...args) => {
            capture.embeddingCalls.push(args);
            return [0.1, 0.2, 0.3];
        };

        ChromaManager.getKnowledgeBaseCollection = async () => ({
            query: async options => {
                capture.options.push(options);
                const metadatas = typeof metadatasOrFactory === 'function'
                    ? metadatasOrFactory(options)
                    : metadatasOrFactory;

                return {
                    metadatas: [metadatas || []]
                };
            }
        });
    }

    test('requires a query string before calling embedding or Chroma services', async () => {
        await expect(QueryService.queryDocuments({query: ''}))
            .rejects.toThrow('A query string must be provided.');
    });

    test('inferSourceType consumes ordered Engine-package and Brain source rows', () => {
        expect(QueryService.inferSourceType('node_modules/neo.mjs/src/grid/Container.mjs')).toBe('src');
        expect(QueryService.inferSourceType('node_modules/neo.mjs/apps/portal/app.mjs')).toBe('app');
        expect(QueryService.inferSourceType('src/composition/orchestrator/hostEdgeProfile.mjs')).toBe('brain-source');
        expect(QueryService.inferSourceType('ai/services/knowledge-base/QueryService.mjs')).toBe('ai-infrastructure');
        expect(QueryService.inferSourceType('unknown/place.txt')).toBe('raw')
    });

    test('inferSourceType and lexical rescue classify ADR decision paths as adr instead of guide (#3161)', async () => {
        expect(QueryService.inferSourceType('learn/agentos/decisions/0044-an-acp-agent-takes-a-seat.md')).toBe('adr');
        expect(QueryService.inferSourceType('learn/decisions/0001-the-engine-contract.md')).toBe('adr');
        expect(QueryService.inferSourceType('node_modules/neo.mjs/learn/agentos/decisions/0044-design-system.md')).toBe('adr');
        expect(QueryService.inferSourceType('node_modules/neo.mjs/learn/decisions/0001-example.md')).toBe('adr');
        expect(QueryService.inferSourceType('learn/guides/testing/UnitTesting.md')).toBe('guide');
        expect(QueryService.inferSourceType('learn/agentos/KnowledgeBase.md')).toBe('guide');
        expect(QueryService.inferSourceType('learn/agentos/decisions-overview.md')).toBe('guide');

        const
            adrRel       = 'learn/agentos/decisions/0044-an-acp-agent-takes-a-seat.md',
            guideRel     = 'learn/agentos/KnowledgeBase.md',
            virtualFiles = new Set([path.resolve(adrRel), path.resolve(guideRel)]);

        fs.pathExists = async target => virtualFiles.has(path.resolve(target));
        fs.stat       = async target => ({
            isFile     : () => virtualFiles.has(path.resolve(target)),
            isDirectory: () => false
        });
        QueryService.findFilesByBasename = async () => [];

        const adrRescues = await QueryService.getLexicalRescueCandidates({
            query     : `Inspect ${adrRel} and ${guideRel}`,
            queryLower: `inspect ${adrRel} and ${guideRel}`.toLowerCase(),
            queryWords: ['inspect', 'learn', 'agentos', 'decisions', '0044', 'knowledgebase'],
            type      : 'adr'
        });
        expect(adrRescues.find(item => item.source === adrRel)).toMatchObject({
            source: adrRel,
            type  : 'adr'
        });
        expect(adrRescues.find(item => item.source === guideRel)).toBeUndefined();

        const guideRescues = await QueryService.getLexicalRescueCandidates({
            query     : `Inspect ${adrRel} and ${guideRel}`,
            queryLower: `inspect ${adrRel} and ${guideRel}`.toLowerCase(),
            queryWords: ['inspect', 'learn', 'agentos', 'decisions', '0044', 'knowledgebase'],
            type      : 'guide'
        });
        expect(guideRescues.find(item => item.source === guideRel)).toMatchObject({
            source: guideRel,
            type  : 'guide'
        });
        expect(guideRescues.find(item => item.source === adrRel)).toBeUndefined();
    });

    test('passes a type where-clause to Chroma for typed searches', async () => {
        const capture = {};
        installQueryStub([{
            source          : 'learn/guides/testing/UnitTesting.md',
            type            : 'guide',
            name            : 'UnitTesting',
            inheritanceChain: '[]'
        }], capture);

        const result = await QueryService.queryDocuments({
            query: 'unit testing',
            type : 'guide',
            limit: 5
        });

        expect(capture.options[0].queryEmbeddings).toEqual([[0.1, 0.2, 0.3]]);
        expect(capture.options[0].where).toEqual({type: 'guide'});
        expect(capture.embeddingCalls[0][2]).toMatchObject({
            operationStage: 'kb-query-embedding',
            service       : 'knowledge-base'
        });
        expect(result.topResult).toBe('learn/guides/testing/UnitTesting.md');
        expect(result.results).toHaveLength(1);
    });

    // Whichever provider is active, every provider's instruction leaf carries the same text.
    function setQueryInstruction(instruction) {
        return snapshotAiConfig(mcConfig, {
            embeddingQueryInstruction                   : instruction,
            'ollama.embeddingQueryInstruction'          : instruction,
            'openAiCompatible.embeddingQueryInstruction': instruction
        });
    }

    test('embeds the question behind the configured query instruction (#2337)', async () => {
        const capture       = {},
              restoreConfig = setQueryInstruction('Find the guide');

        installQueryStub([{
            source          : 'learn/guides/testing/UnitTesting.md',
            type            : 'guide',
            name            : 'UnitTesting',
            inheritanceChain: '[]'
        }], capture);

        try {
            await QueryService.queryDocuments({query: 'unit testing', type: 'guide', limit: 5});

            expect(capture.embeddingCalls).toHaveLength(1);
            expect(capture.embeddingCalls[0][0]).toBe('Instruct: Find the guide\nQuery:unit testing');
        } finally {
            restoreConfig();
        }
    });

    test('with an empty query instruction the embedded text is the bare question (#2337)', async () => {
        const capture       = {},
              restoreConfig = setQueryInstruction('');

        installQueryStub([{
            source          : 'learn/guides/testing/UnitTesting.md',
            type            : 'guide',
            name            : 'UnitTesting',
            inheritanceChain: '[]'
        }], capture);

        try {
            await QueryService.queryDocuments({query: 'unit testing', type: 'guide', limit: 5});

            expect(capture.embeddingCalls).toHaveLength(1);
            expect(capture.embeddingCalls[0][0]).toBe('unit testing');
        } finally {
            restoreConfig();
        }
    });

    test('findDocBySource reapplies the caller type filter — a type:guide walk never widens to a src doc (#15071 cycle-2)', async () => {
        // findDocBySource uses collection.get (by-source, no embedding); capture the where clause it builds
        let capturedWhere = null;
        ChromaManager.getKnowledgeBaseCollection = async () => ({
            get: async ({where}) => {
                capturedWhere = where;
                return {metadatas: [{source: 'src/whatever.mjs', type: 'src'}]}
            }
        });

        await QueryService.findDocBySource('learn/guides/testing/UnitTesting.md', 'guide');

        // The caller's type predicate MUST cross into the walk-hydration where — else the opt-in walk
        // widens the type scope past what ask() requested (Emmy's cycle-2 probe: ask({type:'guide'})
        // admitted a src doc). Before the fix, findDocBySource hardcoded typeFilter:null → no type clause.
        const whereJson = JSON.stringify(capturedWhere);
        expect(whereJson).toContain('"type"');
        expect(whereJson).toContain('guide');
    });

    test('stratifies broad searches into source-first candidate pools (#12719)', async () => {
        const capture = {};
        installQueryStub(options => {
            const types = options.where?.type?.$in || [];

            if (types.includes('ai-infrastructure')) {
                return [{
                    source          : 'ai/services/knowledge-base/QueryService.mjs',
                    type            : 'ai-infrastructure',
                    name            : 'Neo.ai.services.knowledge-base.QueryService',
                    className       : 'Neo.ai.services.knowledge-base.QueryService',
                    inheritanceChain: '[]'
                }];
            }

            if (types.includes('pull')) {
                return [{
                    source          : 'resources/content/pulls/chunk-1/pr-12703.md',
                    type            : 'pull',
                    name            : 'pr-12703',
                    inheritanceChain: '[]'
                }];
            }

            return [];
        }, capture);

        const result = await QueryService.queryDocuments({
            query: 'query service scorer',
            type : 'all',
            limit: 5
        });

        expect(capture.options).toHaveLength(4);
        expect(capture.options[0].nResults).toBeGreaterThan(capture.options[2].nResults);
        expect(capture.options[0].where).toEqual({
            type: {$in: ['src', 'brain-source', 'ai-infrastructure', 'guide', 'concept', 'skill', 'adr']}
        });
        expect(capture.options[2].where).toEqual({type: {$in: ['ticket', 'pull', 'discussion', 'release', 'blog']}});
        expect(capture.options[3].where).toBeUndefined();
        expect(result.topResult).toBe('ai/services/knowledge-base/QueryService.mjs');
        expect(result.results.map(item => item.source)).toContain('resources/content/pulls/chunk-1/pr-12703.md');
    });

    test('keeps a bounded broad-search fallback for custom parser chunk kinds (#12719)', async () => {
        const capture = {};
        installQueryStub(options => {
            if (!options.where) {
                return [{
                    source          : 'src/MainView.mjs',
                    type            : 'module-context',
                    name            : 'MiniNeo.MainView',
                    className       : 'MiniNeo.MainView',
                    tenantId        : 'tenant-alpha',
                    repoSlug        : 'mini-neo-workspace',
                    content         : 'alpha-exclusive-query neo workspace panel',
                    inheritanceChain: '[]'
                }];
            }

            return [];
        }, capture);

        const result = await QueryService.queryDocuments({
            query: 'alpha-exclusive-query',
            type : 'all',
            limit: 5
        });

        expect(capture.options).toHaveLength(4);
        expect(capture.options[3]).toMatchObject({
            nResults: 5
        });
        expect(result.topResult).toBe('src/MainView.mjs');
        expect(result.results[0].metadata).toBeUndefined();
    });

    test('deduplicates candidates returned by overlapping broad-search pools (#12719)', async () => {
        const capture   = {};
        const duplicate = {
            source          : 'learn/agentos/KnowledgeBase.md',
            type            : 'guide',
            name            : 'The Knowledge Base Server',
            content         : 'duplicate candidate',
            inheritanceChain: '[]'
        };

        installQueryStub(options => {
            const types = options.where?.type?.$in || [];

            return types.includes('guide') || !options.where ? [duplicate] : [];
        }, capture);

        const result = await QueryService.queryDocuments({
            query          : 'knowledge base',
            type           : 'all',
            includeMetadata: true
        });

        expect(capture.options).toHaveLength(4);
        expect(result.results.filter(item => item.source === duplicate.source)).toHaveLength(1);
    });

    test('expands source searches to include Agent OS implementation chunks (#12719)', async () => {
        const capture = {};
        installQueryStub([{
            source          : 'ai/services/knowledge-base/QueryService.mjs',
            type            : 'ai-infrastructure',
            name            : 'Neo.ai.services.knowledge-base.QueryService',
            className       : 'Neo.ai.services.knowledge-base.QueryService',
            inheritanceChain: '[]'
        }], capture);

        await QueryService.queryDocuments({
            query: 'query service',
            type : 'src',
            limit: 5
        });

        expect(capture.options).toHaveLength(1);
        expect(capture.options[0].where).toEqual({type: {$in: ['src', 'brain-source', 'ai-infrastructure']}});
    });

    test('returns the no-results message when Chroma returns an empty metadata payload', async () => {
        const capture = {};
        installQueryStub([], capture);

        await expect(QueryService.queryDocuments({query: 'missing', type: 'all'}))
            .resolves.toEqual({message: 'No results found for your query and type.'});
    });

    test('an exact version query ranks its release note first when the name carries the corpus origin', async () => {
        const capture = {};
        // The beta comes back first and its file name contains the query too, so only the exact-version
        // boost can put the exact note on top.
        installQueryStub([{
            source          : 'neo/release-notes/chunk-1/v13.1.0-beta.md',
            type            : 'release',
            name            : 'neo/v13.1.0-beta',
            inheritanceChain: '[]'
        }, {
            source          : 'neo/release-notes/chunk-1/v13.1.0.md',
            type            : 'release',
            name            : 'neo/v13.1.0',
            inheritanceChain: '[]'
        }], capture);

        const result = await QueryService.queryDocuments({query: 'v13.1.0', type: 'release', limit: 5});

        expect(capture.options[0].where).toEqual({type: 'release'});
        expect(result.topResult).toBe('neo/release-notes/chunk-1/v13.1.0.md');
    });

    test('boosts inheritance parent sources into the ranked result set', async () => {
        const capture = {};
        installQueryStub([{
            source          : 'src/button/Base.mjs',
            type            : 'src',
            name            : 'Neo.button.Base',
            className       : 'Neo.button.Base',
            inheritanceChain: JSON.stringify([{source: 'src/component/Base.mjs'}])
        }], capture);

        const result = await QueryService.queryDocuments({
            query: 'button component',
            type : 'src',
            limit: 5
        });

        expect(result.results.map(item => item.source)).toContain('src/button/Base.mjs');
        expect(result.results.map(item => item.source)).toContain('src/component/Base.mjs');
    });

    test('returns ranked metadata only when internal hydration callers request it', async () => {
        const capture = {};
        installQueryStub([{
            source          : 'tenant-app/src/Foo.mjs',
            type            : 'src',
            name            : 'Foo',
            className       : 'Foo',
            content         : 'TENANT_METADATA_CONTENT',
            repoSlug        : 'tenant-app',
            tenantId        : 'tenant-a',
            inheritanceChain: '[]'
        }], capture);

        const publicResult = await QueryService.queryDocuments({
            query: 'foo',
            type : 'src',
            limit: 5
        });

        expect(publicResult.results[0]).not.toHaveProperty('metadata');

        const internalResult = await QueryService.queryDocuments({
            query          : 'foo',
            type           : 'src',
            limit          : 5,
            includeMetadata: true
        });

        expect(internalResult.results[0].metadata).toMatchObject({
            content : 'TENANT_METADATA_CONTENT',
            repoSlug: 'tenant-app',
            tenantId: 'tenant-a'
        });
    });

    test('does not build the code-term rescue index for no-anchor semantic queries (#12715)', async () => {
        const capture    = {};
        let   indexBuilt = false;
        installQueryStub([{
            source          : 'learn/agentos/MemoryCore.md',
            type            : 'guide',
            name            : 'Memory Core',
            inheritanceChain: '[]'
        }], capture);

        QueryService.buildCodeTermRescueIndex = async () => {
            indexBuilt = true;
            return [];
        };

        const result = await QueryService.queryDocuments({
            query: 'memory core context recovery overview',
            type : 'all',
            limit: 5
        });

        expect(result.topResult).toBe('learn/agentos/MemoryCore.md');
        expect(indexBuilt).toBe(false);
    });

    test('does not build the code-term rescue index for non-code typed searches (#12715)', async () => {
        const capture    = {};
        let   indexBuilt = false;
        installQueryStub([{
            source          : 'learn/agentos/DreamPipeline.md',
            type            : 'guide',
            name            : 'The Dream Pipeline & Golden Path',
            inheritanceChain: '[]'
        }], capture);

        QueryService.buildCodeTermRescueIndex = async () => {
            indexBuilt = true;
            return [];
        };

        const result = await QueryService.queryDocuments({
            query: 'mutate_frontier guidance',
            type : 'guide',
            limit: 5
        });

        expect(result.topResult).toBe('learn/agentos/DreamPipeline.md');
        expect(indexBuilt).toBe(false);
    });

    test('reuses the code-term rescue index across code-term queries (#12715)', async () => {
        let   indexBuilds    = 0;
        const rescuedSources = [];

        QueryService.buildCodeTermRescueIndex = async () => {
            indexBuilds++;

            return [{
                source : 'ai/services/memory-core/GraphService.mjs',
                compact: 'exportfunctionmutatefrontierqueryrecentturns'
            }];
        };

        const addCandidate = async source => rescuedSources.push(source);

        await QueryService.addCodeTermRescues({addCandidate, query: 'mutate_frontier'});
        await QueryService.addCodeTermRescues({addCandidate, query: 'query_recent_turns'});

        expect(indexBuilds).toBe(1);
        expect(rescuedSources).toEqual([
            'ai/services/memory-core/GraphService.mjs',
            'ai/services/memory-core/GraphService.mjs'
        ]);
    });

    test('rescues exact local Brain graph anchors independently of graph-dir growth (#12703, #15317)', async () => {
        const
            capture        = {},
            semanticMisses = [{
                source          : 'learn/agentos/tooling/MemoryCoreMcpApi.md',
                type            : 'guide',
                name            : 'Memory Core MCP API',
                inheritanceChain: '[]'
            }, {
                source          : 'learn/agentos/KnowledgeBase.md',
                type            : 'guide',
                name            : 'The Knowledge Base Server',
                inheritanceChain: '[]'
            }],
            query          = 'ai/services/graph GraphService.mjs',
            graphRoot      = path.resolve('ai/services/graph'),
            anchorSource   = 'ai/services/memory-core/GraphService.mjs',
            anchorAbsolute = path.resolve(anchorSource);

        installQueryStub(semanticMisses, capture);

        for (const sameDirCount of [3, 80]) {
            const
                sameDirFiles = Array.from(
                    {length: sameDirCount},
                    (_, index) => path.resolve(`ai/services/graph/SyntheticGraph${index}.mjs`)
                ),
                syntheticPaths = new Set(sameDirFiles);

            let collectLimit;

            fs.pathExists = async candidate => syntheticPaths.has(path.resolve(candidate)) || originalPathExists(candidate);
            QueryService.collectFiles = async (root, {limit} = {}) => {
                expect(path.resolve(root)).toBe(graphRoot);
                collectLimit = limit;

                return sameDirFiles.slice(0, limit)
            };
            QueryService.findFilesByBasename = async (root, fileName, {limit} = {}) => {
                expect(path.resolve(root)).toBe(path.resolve('.'));
                expect(fileName).toBe('GraphService.mjs');

                return [anchorAbsolute].slice(0, limit)
            };

            const
                queryLower   = query.toLowerCase(),
                queryWords   = QueryService.getQueryWords(queryLower),
                rescueCorpus = await QueryService.getLexicalRescueCandidates({
                    query,
                    queryLower,
                    queryWords,
                    type: 'all'
                }),
                sameDirCorpus  = rescueCorpus.filter(candidate => candidate.source.startsWith('ai/services/graph/')),
                exactAnchor    = rescueCorpus.find(candidate => candidate.source === anchorSource),
                sourceMetadata = {},
                sourceScores   = {};

            expect(sameDirCorpus).toHaveLength(Math.min(sameDirCount, collectLimit));
            expect(exactAnchor.reasons).toContain('filename:GraphService.mjs');

            await QueryService.addLexicalRescueScores({
                query,
                queryLower,
                queryWords,
                sourceMetadata,
                sourceScores,
                type: 'all'
            });

            // The exact filename rescue must outrank a path-only same-dir candidate before the final
            // cap. This is the semantic assertion; no result budget or physical directory count
            // participates.
            expect(sourceScores[exactAnchor.source])
                .toBeGreaterThan(sourceScores[sameDirCorpus.at(-1).source]);

            const result = await QueryService.queryDocuments({
                query,
                type           : 'all',
                // Derived from the controlled corpus. Growing a physical repo directory cannot consume
                // this witness's headroom — the branch and CI merge trees therefore prove the same thing.
                limit          : semanticMisses.length + rescueCorpus.length,
                includeMetadata: true
            });
            const
                sources      = result.results.map(item => item.source),
                anchorResult = result.results.find(item => item.source === exactAnchor.source);

            expect(sources).toContain(anchorSource);
            expect(sources.filter(source => source.startsWith('ai/services/graph/')))
                .toHaveLength(sameDirCorpus.length);
            expect(anchorResult.metadata.lexicalRescueReasons)
                .toContain('filename:GraphService.mjs')
        }
    });

    test('inferSourceType classifies repository-qualified corpus paths and retires resources/content/ prefix rules (#459)', () => {
        expect(QueryService.inferSourceType('neo/issues/chunk-1/issue-459.md')).toBe('ticket');
        expect(QueryService.inferSourceType('neo-agent-brain/archive/issues/v1.0.0/chunk-1/issue-1.md')).toBe('ticket');
        expect(QueryService.inferSourceType('neo/discussions/discussion-19835.md')).toBe('discussion');
        expect(QueryService.inferSourceType('neo/archive/discussions/v13.0.0/discussion-10137.md')).toBe('discussion');
        expect(QueryService.inferSourceType('neo-agent-brain/pulls/pr-1093.md')).toBe('pull');
        expect(QueryService.inferSourceType('neo/archive/pulls/v13.0.0/pr-100.md')).toBe('pull');
        expect(QueryService.inferSourceType('neo/release-notes/v13.0.0.md')).toBe('release');
        expect(QueryService.inferSourceType('.github/RELEASE_NOTES/v13.2.0.md')).toBe('release');

        // Retired pre-split checkout paths no longer classify as corpus types
        expect(QueryService.inferSourceType('resources/content/issues/issue-1.md')).toBe('raw');
        expect(QueryService.inferSourceType('resources/content/discussions/discussion-1.md')).toBe('raw');
        expect(QueryService.inferSourceType('resources/content/pulls/pr-1.md')).toBe('raw');
    });

    test('aggregates distinct matched chunk contents in relevance order for multi-chunk sources (#1515)', async () => {
        const capture = {};
        installQueryStub([{
            source          : 'learn/guides/fundamentals/CodebaseOverview.md',
            type            : 'guide',
            name            : 'Codebase Overview - Why This Matters for You',
            content         : '### Why This Matters for You\nIntroductory section.',
            repoSlug        : 'neo',
            tenantId        : 'neo-shared',
            inheritanceChain: '[]'
        }, {
            source          : 'learn/guides/fundamentals/CodebaseOverview.md',
            type            : 'guide',
            name            : 'Codebase Overview - Component Library (The "Batteries")',
            content         : '### Component Library (The "Batteries")\nGrid, Form Fields, Calendar, Dashboard.',
            repoSlug        : 'neo',
            tenantId        : 'neo-shared',
            inheritanceChain: '[]'
        }, {
            source          : 'learn/guides/fundamentals/CodebaseOverview.md',
            type            : 'guide',
            name            : 'Codebase Overview - Duplicate Section',
            content         : '### Component Library (The "Batteries")\nGrid, Form Fields, Calendar, Dashboard.',
            repoSlug        : 'neo',
            tenantId        : 'neo-shared',
            inheritanceChain: '[]'
        }, {
            source          : 'learn/guides/fundamentals/CodebaseOverview.md',
            type            : 'guide',
            name            : 'Codebase Overview - Layout System',
            content         : '### Layout System\nCard, Fit, Flexbox, HBox, VBox, Grid, Form.',
            repoSlug        : 'neo',
            tenantId        : 'neo-shared',
            inheritanceChain: '[]'
        }], capture);

        const result = await QueryService.queryDocuments({
            query          : 'component families grid form fields layouts',
            type           : 'guide',
            limit          : 5,
            includeMetadata: true
        });

        expect(result.results).toHaveLength(1);
        expect(result.results[0].metadata.name).toBe('Codebase Overview - Why This Matters for You');
        expect(result.results[0].metadata.content).toBe([
            '### Why This Matters for You\nIntroductory section.',
            '### Component Library (The "Batteries")\nGrid, Form Fields, Calendar, Dashboard.',
            '### Layout System\nCard, Fit, Flexbox, HBox, VBox, Grid, Form.'
        ].join('\n\n'));
    });

    test('binds aggregated chunk content to the selected document provenance across repo, revision, and tenant collisions (#1515)', async () => {
        const collisionCases = [
            {repoSlug: 'other-repo'},
            {extractionIdentity: 'neo.mjs@13.2.0'},
            {tenantId: 'neo-shared'}
        ];

        for (const collisionOverride of collisionCases) {
            const rowA1 = {
                source            : 'learn/Overview.md',
                type              : 'guide',
                name              : 'Overview - Part 1',
                content           : 'A1',
                tenantId          : 'tenant-alpha',
                repoSlug          : 'neo',
                rootKind          : 'neo-workspace',
                extractionIdentity: 'neo.mjs@13.3.0',
                inheritanceChain  : '[]'
            };
            const rowA2 = {
                source            : 'learn/Overview.md',
                type              : 'guide',
                name              : 'Overview - Part 2',
                content           : 'A2',
                tenantId          : 'tenant-alpha',
                repoSlug          : 'neo',
                rootKind          : 'neo-workspace',
                extractionIdentity: 'neo.mjs@13.3.0',
                inheritanceChain  : '[]'
            };
            const rowB = {
                ...rowA1,
                name   : 'Overview - Foreign Provenance',
                content: 'B',
                ...collisionOverride
            };

            const capture = {};
            installQueryStub([rowA1, rowA2, rowB], capture);

            const result = await QueryService.queryDocuments({
                query          : 'overview',
                type           : 'guide',
                limit          : 5,
                includeMetadata: true
            });

            expect(result.results).toHaveLength(1);
            expect(result.results[0].metadata.content).toBe('A1\n\nA2');
            expect(result.results[0].metadata.tenantId).toBe('tenant-alpha');
            expect(result.results[0].metadata.repoSlug).toBe('neo');
            expect(result.results[0].metadata.extractionIdentity).toBe('neo.mjs@13.3.0');
            expect(rowA1.content).toBe('A1');
            expect(rowA2.content).toBe('A2');
            expect(rowB.content).toBe('B');
        }
    });

    test('gates guideMatch on actual non-stopword matches so unrelated guides do not bury matching source files', async () => {
        const capture = {};
        installQueryStub([{
            source          : 'learn/agentos/tooling/MemoryCoreMcpApi.md',
            type            : 'guide',
            name            : 'Memory Core MCP API',
            content         : 'Memory Core MCP endpoint documentation for agent lifecycle messaging.',
            inheritanceChain: '[]'
        }, {
            source          : 'learn/guides/fundamentals/GettingStarted.md',
            type            : 'guide',
            name            : 'Getting Started',
            content         : 'Install dependencies and launch your first workspace.',
            inheritanceChain: '[]'
        }, {
            source          : 'src/core/Config.mjs',
            type            : 'src',
            name            : 'Neo.core.Config',
            className       : 'Neo.core.Config',
            content         : 'Config reactivity observer subscribe notify subscribers during batched updates.',
            inheritanceChain: '[]'
        }], capture);

        const result = await QueryService.queryDocuments({
            query: 'how does the config reactivity observer notify subscribers during batched changes',
            type : 'all',
            limit: 5
        });

        expect(result.topResult).toBe('src/core/Config.mjs');
        const configScore = Number(result.results.find(item => item.source === 'src/core/Config.mjs')?.score);
        const guideScore  = Number(result.results.find(item => item.source === 'learn/agentos/tooling/MemoryCoreMcpApi.md')?.score);
        expect(configScore).toBeGreaterThan(guideScore);

        // Domain-matching guide still retains guideMatch boost over an unmatching guide.
        installQueryStub([{
            source          : 'learn/agentos/tooling/MemoryCoreMcpApi.md',
            type            : 'guide',
            name            : 'Memory Core MCP API',
            content         : 'Memory Core messaging documentation.',
            inheritanceChain: '[]'
        }, {
            source          : 'learn/guides/fundamentals/ConfigSystem.md',
            type            : 'guide',
            name            : 'Config Reactivity',
            content         : 'How Neo.core.Config notifies subscribers.',
            inheritanceChain: '[]'
        }], capture);

        const guideResult = await QueryService.queryDocuments({
            query: 'config reactivity documentation',
            type : 'all',
            limit: 5
        });

        expect(guideResult.topResult).toBe('learn/guides/fundamentals/ConfigSystem.md');
    });

    test('bounds Base.mjs inheritanceBoost and baseFileBonus accumulation without starving specific parent classes', async () => {
        const capture = {};
        installQueryStub([
            {
                source          : 'ai/services/github/IssueService.mjs',
                type            : 'ai-infrastructure',
                name            : 'Neo.ai.services.github.IssueService',
                className       : 'Neo.ai.services.github.IssueService',
                content         : 'Issue triage chunk 1',
                inheritanceChain: JSON.stringify([{className: 'Neo.core.Base', source: 'src/core/Base.mjs'}])
            },
            {
                source          : 'ai/services/github/IssueService.mjs',
                type            : 'ai-infrastructure',
                name            : 'Neo.ai.services.github.IssueService',
                className       : 'Neo.ai.services.github.IssueService',
                content         : 'Issue triage chunk 2',
                inheritanceChain: JSON.stringify([{className: 'Neo.core.Base', source: 'src/core/Base.mjs'}])
            },
            {
                source          : 'ai/services/github/IssueSyncService.mjs',
                type            : 'ai-infrastructure',
                name            : 'Neo.ai.services.github.IssueSyncService',
                className       : 'Neo.ai.services.github.IssueSyncService',
                content         : 'Issue sync chunk',
                inheritanceChain: JSON.stringify([{className: 'Neo.core.Base', source: 'src/core/Base.mjs'}])
            },
            {
                source          : 'src/core/Base.mjs',
                type            : 'src',
                name            : 'Neo.core.Base',
                className       : 'Neo.core.Base',
                content         : 'Base class chunk',
                inheritanceChain: '[]'
            }
        ], capture);

        const brainResult = await QueryService.queryDocuments({
            query: 'issue service triage sync',
            type : 'all',
            limit: 5
        });

        expect(brainResult.topResult).toBe('ai/services/github/IssueService.mjs');
        expect(brainResult.results[0].source).not.toBe('src/core/Base.mjs');
        const baseResult = brainResult.results.find(item => item.source === 'src/core/Base.mjs');
        expect(Number(baseResult?.score)).toBeLessThan(30);

        // Engine subclass query keeps direct subclass + specific parent class ahead of capped src/core/Base.mjs.
        installQueryStub([
            {
                source          : 'src/button/Base.mjs',
                type            : 'src',
                name            : 'Neo.button.Base',
                className       : 'Neo.button.Base',
                content         : 'Button Base config chunk 1',
                inheritanceChain: JSON.stringify([{source: 'src/component/Base.mjs'}, {source: 'src/core/Base.mjs'}])
            },
            {
                source          : 'src/button/Base.mjs',
                type            : 'src',
                name            : 'Neo.button.Base',
                className       : 'Neo.button.Base',
                content         : 'Button Base config chunk 2',
                inheritanceChain: JSON.stringify([{source: 'src/component/Base.mjs'}, {source: 'src/core/Base.mjs'}])
            },
            {
                source          : 'src/button/Split.mjs',
                type            : 'src',
                name            : 'Neo.button.Split',
                className       : 'Neo.button.Split',
                content         : 'Split button chunk',
                inheritanceChain: JSON.stringify([{source: 'src/button/Base.mjs'}, {source: 'src/component/Base.mjs'}, {source: 'src/core/Base.mjs'}])
            },
            {
                source          : 'src/core/Base.mjs',
                type            : 'src',
                name            : 'Neo.core.Base',
                className       : 'Neo.core.Base',
                content         : 'Core base chunk',
                inheritanceChain: '[]'
            }
        ], capture);

        const engineResult = await QueryService.queryDocuments({
            query: 'button split iconcls handler',
            type : 'src',
            limit: 5
        });

        expect(engineResult.topResult).toBe('src/button/Base.mjs');
        const rankedSources = engineResult.results.map(item => item.source);
        expect(rankedSources).toContain('src/component/Base.mjs');
        expect(rankedSources.indexOf('src/component/Base.mjs')).toBeLessThan(rankedSources.indexOf('src/core/Base.mjs'));
    });

    test('getLexicalRescueCandidates resolves node_modules/neo.mjs paths, filenames, and learn tree guides', async () => {
        const
            engineRoot      = path.resolve('node_modules/neo.mjs'),
            clipboardRel    = 'src/main/addon/Clipboard.mjs',
            dependencyRel   = 'src/gantt/DependencyStore.mjs',
            treeGuideRel    = 'learn/guides/datahandling/TreeStore.md',
            identityAdrRel  = 'learn/agentos/decisions/0018-neo-identity-source-of-truth-model.md',
            engineTreePath  = path.join(engineRoot, 'learn/tree.json'),
            engineSrcDir    = path.join(engineRoot, 'src'),
            engineClipboard = path.join(engineRoot, clipboardRel),
            engineDepStore  = path.join(engineRoot, dependencyRel),
            engineTreeGuide = path.join(engineRoot, treeGuideRel),
            engineAdrGuide  = path.join(engineRoot, identityAdrRel),
            virtualFiles    = new Set([engineTreePath, engineClipboard, engineDepStore, engineTreeGuide, engineAdrGuide]),
            virtualDirs     = new Set([engineSrcDir]);

        fs.pathExists = async target => {
            const resolved = path.resolve(target);
            return virtualFiles.has(resolved) || virtualDirs.has(resolved);
        };
        fs.stat = async target => ({
            isFile     : () => virtualFiles.has(path.resolve(target)),
            isDirectory: () => virtualDirs.has(path.resolve(target))
        });
        fs.readJson = async target => {
            if (path.resolve(target) === engineTreePath) {
                return {
                    data: [{
                        id    : 'guides/datahandling/TreeStore',
                        name  : 'Using TreeStore',
                        isLeaf: true
                    }, {
                        id    : 'agentos/decisions/0018-neo-identity-source-of-truth-model',
                        name  : '0018 — Neo Identity Source of Truth',
                        isLeaf: true
                    }]
                };
            }
            return originalReadJson(target);
        };
        QueryService.findFilesByBasename = async (root, fileName) => {
            if (path.resolve(root) === engineSrcDir && fileName === 'DependencyStore.mjs') {
                return [engineDepStore];
            }
            return [];
        };

        const srcRescues = await QueryService.getLexicalRescueCandidates({
            query     : 'Inspect src/main/addon/Clipboard.mjs and DependencyStore.mjs',
            queryLower: 'inspect src/main/addon/clipboard.mjs and dependencystore.mjs',
            queryWords: ['inspect', 'src', 'main', 'addon', 'clipboard', 'mjs', 'and', 'dependencystore', 'mjs'],
            type      : 'src'
        });

        expect(srcRescues.find(item => item.source === clipboardRel)).toMatchObject({
            source : clipboardRel,
            type   : 'src',
            reasons: [`path:${clipboardRel}`]
        });
        expect(srcRescues.find(item => item.source === dependencyRel)).toMatchObject({
            source : dependencyRel,
            type   : 'src',
            reasons: ['filename:DependencyStore.mjs']
        });

        const guideRescues = await QueryService.getLexicalRescueCandidates({
            query     : 'How does Using TreeStore work with Neo identity',
            queryLower: 'how does using treestore work with neo identity',
            queryWords: ['how', 'does', 'using', 'treestore', 'work', 'with', 'neo', 'identity'],
            type      : 'guide'
        });

        expect(guideRescues.find(item => item.source === treeGuideRel)).toMatchObject({
            source : treeGuideRel,
            type   : 'guide',
            reasons: ['guide-title:Using TreeStore']
        });
        expect(guideRescues.find(item => item.source === identityAdrRel)).toBeUndefined();
    });

    test('excludes validated:false concept rows while keeping legacy omitted-validated and distinct projected concept sources (#3017)', async () => {
        const capture = {};
        const rows    = [
            {
                source          : 'learn/concepts/off-main-thread.md',
                type            : 'concept',
                name            : 'Off-Main-Thread',
                content         : 'Legacy #419 seed without validated flag.',
                tenantId        : 'neo-shared',
                repoSlug        : 'neo',
                inheritanceChain: '[]'
            },
            {
                source          : 'plane-concepts/neo-shared/concept:neo-shared::off-main-thread',
                type            : 'concept',
                name            : 'Off-Main-Thread',
                content         : 'Shared plane concept projection.',
                validated       : true,
                tenantId        : 'neo-shared',
                repoSlug        : 'plane:concepts',
                rootKind        : 'plane-concept-store',
                inheritanceChain: '[]'
            },
            {
                source          : 'plane-concepts/tenant-a/concept:tenant-a::unvalidated',
                type            : 'concept',
                name            : 'Unvalidated Candidate',
                content         : 'Must be filtered out.',
                validated       : false,
                tenantId        : 'tenant-a',
                repoSlug        : 'plane:concepts',
                rootKind        : 'plane-concept-store',
                inheritanceChain: '[]'
            },
            {
                source          : 'plane-concepts/tenant-a/concept:tenant-a::unvalidated-str',
                type            : 'concept',
                name            : 'Unvalidated String Candidate',
                content         : 'Must also be filtered out.',
                validated       : 'false',
                tenantId        : 'tenant-a',
                repoSlug        : 'plane:concepts',
                rootKind        : 'plane-concept-store',
                inheritanceChain: '[]'
            }
        ];

        installQueryStub(rows, capture);

        const result = await QueryService.queryDocuments({
            query          : 'off main thread',
            type           : 'concept',
            limit          : 10,
            includeMetadata: true
        });

        expect(result.results.map(item => item.source).sort()).toEqual([
            'learn/concepts/off-main-thread.md',
            'plane-concepts/neo-shared/concept:neo-shared::off-main-thread'
        ]);

        // findDocBySource also blocks validated:false concept rows while allowing omitted validated.
        ChromaManager.getKnowledgeBaseCollection = async () => ({
            get: async ({where}) => {
                const target = JSON.stringify(where);
                if (target.includes('unvalidated')) {
                    return {metadatas: [{source: 'plane-concepts/tenant-a/concept:tenant-a::unvalidated', type: 'concept', validated: false}]};
                }
                return {metadatas: [{source: 'learn/concepts/off-main-thread.md', type: 'concept'}]};
            }
        });

        expect(await QueryService.findDocBySource('plane-concepts/tenant-a/concept:tenant-a::unvalidated', 'concept')).toBeNull();
        expect((await QueryService.findDocBySource('learn/concepts/off-main-thread.md', 'concept'))?.source)
            .toBe('learn/concepts/off-main-thread.md');
    });

    test('applies concept admission before deduplication and findDocBySource paging in both row orders with shared metadata', async () => {
        const RequestContextService = (await import('../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs')).default;
        const sharedBase            = {
            source          : 'plane-concepts/tenant-a/concept:tenant-a::shared-source',
            type            : 'concept',
            name            : 'Shared Concept',
            content         : 'Identical shared concept body.',
            tenantId        : 'tenant-a',
            repoSlug        : 'plane:concepts',
            rootKind        : 'plane-concept-store',
            inheritanceChain: '[]'
        };
        const deniedRow             = {...sharedBase, validated: false};
        const admittedRow           = {...sharedBase};
        const foreignRow            = {
            ...sharedBase,
            source   : 'plane-concepts/tenant-b/concept:tenant-b::shared-source',
            tenantId : 'tenant-b',
            validated: true
        };

        for (const orderedRows of [
            [deniedRow, admittedRow],
            [admittedRow, deniedRow]
        ]) {
            const capture = {};
            installQueryStub(orderedRows, capture);

            const queryResult = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.queryDocuments({
                    query          : 'shared concept',
                    type           : 'concept',
                    limit          : 10,
                    includeMetadata: true
                })
            );

            expect(queryResult.results.map(item => item.source)).toEqual([sharedBase.source]);
            expect(queryResult.results[0].metadata.validated).not.toBe(false);

            const pagedRows = orderedRows.map((metadata, idx) => ({id: `row-${idx}`, metadata}));
            ChromaManager.getKnowledgeBaseCollection = async () => ({
                get: async ({limit = 25, offset = 0}) => {
                    const slice = pagedRows.slice(offset, offset + limit);
                    return {
                        ids      : slice.map(row => row.id),
                        metadatas: slice.map(row => row.metadata)
                    };
                }
            });

            const docResult = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.findDocBySource(sharedBase.source, 'concept')
            );
            expect(docResult?.source).toBe(sharedBase.source);
            expect(docResult?.metadata?.validated).not.toBe(false);
        }

        // Paging control: findDocBySource advances past a full page of denied rows to find the admitted row on page 2.
        const multiPageRows = [
            ...Array.from({length: 26}, (_, i) => ({id: `denied-${i}`, metadata: {...sharedBase, validated: false}})),
            {id: 'admitted-page-2', metadata: {...sharedBase, validated: true}}
        ];
        ChromaManager.getKnowledgeBaseCollection = async () => ({
            get: async ({limit = 25, offset = 0}) => {
                const slice = multiPageRows.slice(offset, offset + limit);
                return {
                    ids      : slice.map(row => row.id),
                    metadatas: slice.map(row => row.metadata)
                };
            }
        });

        const pagedDoc = await RequestContextService.run({userId: 'tenant-a'}, () =>
            QueryService.findDocBySource(sharedBase.source, 'concept')
        );
        expect(pagedDoc?.source).toBe(sharedBase.source);
        expect(pagedDoc?.metadata?.validated).toBe(true);

        // Denied-only and cross-tenant controls.
        const deniedCapture = {};
        installQueryStub([deniedRow], deniedCapture);
        const deniedOnly = await RequestContextService.run({userId: 'tenant-a'}, () =>
            QueryService.queryDocuments({query: 'shared concept', type: 'concept', limit: 10})
        );
        expect(deniedOnly.results).toBeUndefined();

        ChromaManager.getKnowledgeBaseCollection = async () => ({
            get: async ({where}) => {
                const allowed = JSON.stringify(where).includes('tenant-b') ? [foreignRow] : [deniedRow];
                return {ids: allowed.map((_, i) => `id-${i}`), metadatas: allowed};
            }
        });
        expect(await RequestContextService.run({userId: 'tenant-a'}, () =>
            QueryService.findDocBySource(sharedBase.source, 'concept')
        )).toBeNull();
        expect(await RequestContextService.run({userId: 'tenant-a'}, () =>
            QueryService.findDocBySource(foreignRow.source, 'concept', {tenantId: 'tenant-b'})
        )).toBeNull();
    });
});
