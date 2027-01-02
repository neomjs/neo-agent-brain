import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'KBSearchServiceAskContextBudgetTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {expect, test}                from '@playwright/test';
import Neo                           from 'neo.mjs/src/Neo.mjs';
import * as core                     from 'neo.mjs/src/core/_export.mjs';
import CoreDatabase                  from '../../../../../../ai/graph/Database.mjs';
import SQLite                        from '../../../../../../ai/graph/storage/SQLite.mjs';
import {assembleAskContext}          from '../../../../../../ai/services/knowledge-base/helpers/askContextBudget.mjs';
import {prioritizeOversizedDocument} from '../../../../../../ai/services/knowledge-base/helpers/prioritizeOversizedDocument.mjs';

/**
 * @summary Convicts the ask-synthesis context budget.
 *
 * `ask_knowledge_base` assembled every hit's WHOLE file into the prompt with no character or token
 * cap, so request cost was decided by whatever ranked top-`limit`. `limit` is a proxy for cost, not a
 * bound on it: two large documents exceed a deadline that five small ones fit inside, which is why
 * lowering the default relocates the cliff instead of removing it.
 *
 * The arms below pin the two properties a bound has to have to be worth anything — that it BINDS, and
 * that it says so — plus the control that proves it did not change behaviour for bodies under it.
 */

const doc = (name, content) => ({name, source: `src/${name}.mjs`, content});

/**
 * The pre-budget format, reproduced independently of the implementation. If `assembleAskContext`
 * ever reformats a block, this literal is what fails — asserting against a helper-built expectation
 * would prove the helper agrees with itself.
 */
const legacyFormat = documents => documents
    .map((d, i) => `--- DOCUMENT ${i + 1} (${d.name} from ${d.source}) ---\n${d.content}`)
    .join('\n\n');

test.describe('assembleAskContext — ask context budget (#16999)', () => {
    test('UNBOUNDED (0/0) is byte-identical to the pre-budget assembly', () => {
        // The control that makes every other arm meaningful. A budget that also rewrote small bodies
        // would be a behaviour change wearing a bug fix, and no latency measurement would show it.
        const documents = [doc('A', 'alpha'.repeat(50)), doc('B', 'beta'.repeat(50))],
              result    = assembleAskContext({documents, budgetChars: 0, maxCharsPerDocument: 0});

        expect(result.context).toBe(legacyFormat(documents));
        expect(result.truncated).toBe(false);
        expect(result.notice).toBe('');
    });

    test('a body UNDER the budget is byte-identical even with the bound ACTIVE', () => {
        // Distinct from the arm above: the bound is switched ON here. This is the case that would
        // regress if the implementation always sliced, or charged the separator wrongly.
        const documents = [doc('A', 'a'.repeat(100)), doc('B', 'b'.repeat(100))],
              result    = assembleAskContext({documents, budgetChars: 48000, maxCharsPerDocument: 12000});

        expect(result.context).toBe(legacyFormat(documents));
        expect(result.truncated).toBe(false);
    });

    test('the PER-DOCUMENT cap stops one oversized document consuming the whole budget', () => {
        // The defect a total-only budget still has: doc A eats everything and the synthesis never
        // sees B, so a ranked-second document that would have answered the question is invisible.
        const documents = [doc('A', 'a'.repeat(40000)), doc('B', 'b'.repeat(500))],
              result    = assembleAskContext({documents, budgetChars: 20000, maxCharsPerDocument: 5000});

        expect(result.context).toContain('DOCUMENT 2 (B from src/B.mjs)');
        expect(result.context).toContain('b'.repeat(500));
        expect(result.includedCount).toBe(2);
        expect(result.droppedCount).toBe(0);
        expect(result.truncated).toBe(true);
    });

    test('the TOTAL budget is honoured, and the assembled context never exceeds it', () => {
        const documents = [doc('A', 'a'.repeat(9000)), doc('B', 'b'.repeat(9000)), doc('C', 'c'.repeat(9000))],
              budget    = 10000,
              result    = assembleAskContext({documents, budgetChars: budget, maxCharsPerDocument: 0});

        expect(result.context.length).toBeLessThanOrEqual(budget);
        expect(result.truncated).toBe(true);
    });

    test('a document whose HEADER cannot fit is dropped, never emitted headerless', () => {
        // An emitted header with no body reads to the model as an empty source — the phantom
        // "No Content" class this file already carries scar tissue for. Dropping is the honest form,
        // and the notice is what keeps the drop from being silent.
        const documents = [doc('A', 'a'.repeat(400)), doc('BBBBBBBBBB', 'b'.repeat(400))],
              result    = assembleAskContext({documents, budgetChars: 430, maxCharsPerDocument: 0});

        expect(result.context).not.toContain('DOCUMENT 2');
        expect(result.droppedCount).toBe(1);
        expect(result.notice).toContain('omitted entirely');
    });

    test('the notice NAMES what happened — shortened documents and omitted ones are distinguishable', () => {
        // "Something was truncated" is not actionable. A caller deciding whether to re-ask with a
        // narrower query needs to know whether material was shortened or dropped outright.
        const shortened = assembleAskContext({
            documents          : [doc('A', 'a'.repeat(9000))],
            budgetChars        : 0,
            maxCharsPerDocument: 1000
        });

        expect(shortened.notice).toContain('Document(s) 1 were shortened');
        expect(shortened.notice).not.toContain('omitted entirely');

        const dropped = assembleAskContext({
            documents          : [doc('A', 'a'.repeat(900)), doc('B', 'b'.repeat(900))],
            budgetChars        : 960,
            maxCharsPerDocument: 0
        });

        expect(dropped.notice).toContain('omitted entirely');
    });

    test('an EMPTY document set is not reported as truncated', () => {
        // The zero-context path short-circuits before synthesis, but the helper must not manufacture
        // a truncation notice for it — a false notice on an honest empty answer would be worse than
        // no notice at all, because it implies material exists that does not.
        const result = assembleAskContext({documents: [], budgetChars: 48000, maxCharsPerDocument: 12000});

        expect(result.context).toBe('');
        expect(result.truncated).toBe(false);
        expect(result.notice).toBe('');
    });

    test('the separator is charged to the budget, so the produced string matches the accounting', () => {
        // Blocks are joined with a blank line. Accounting per-document while producing a joined string
        // overspends by (n-1) * 2 characters — small, and exactly the kind of off-by-a-little that
        // makes a bound "mostly" hold and then fail on the body that matters.
        const documents = Array.from({length: 6}, (_, i) => doc(`D${i}`, 'x'.repeat(200))),
              budget    = 900,
              result    = assembleAskContext({documents, budgetChars: budget, maxCharsPerDocument: 0});

        expect(result.context.length).toBeLessThanOrEqual(budget);
    });

    test('honors pre-windowed doc.shortened when included, without claiming it if dropped outright', () => {
        const result = assembleAskContext({
            documents: [
                {name: 'IssueService', source: 'ai/services/github-workflow/IssueService.mjs', content: 'windowed code', shortened: true},
                {name: 'Other', source: 'ai/other.mjs', content: 'y'.repeat(120), shortened: true}
            ],
            budgetChars        : 110,
            maxCharsPerDocument: 12000
        });

        expect(result.includedCount).toBe(1);
        expect(result.droppedCount).toBe(1);
        expect(result.truncated).toBe(true);
        expect(result.notice).toContain('Document(s) 1 were shortened.');
        expect(result.notice).toContain('1 lower-ranked document(s) were omitted entirely.');
    });
});

test.describe('prioritizeOversizedDocument — code and guide windowing', () => {
    test('windows an oversized .mjs class past byte 45,000 around its matched AST method', () => {
        const fillerMethods = Array.from({length: 140}, (_, index) => [
            '    /**',
            `     * @summary Helper operation ${index}.`,
            '     */',
            `    helperMethod${index}(value) {`,
            `        return '${'filler-payload-'.repeat(20)}' + value;`,
            '    }'
        ].join('\n')).join('\n\n');

        const source = [
            "import Base from 'neo.mjs/src/core/Base.mjs';",
            '',
            'class SampleIssueService extends Base {',
            fillerMethods,
            '',
            '    /**',
            '     * @summary Links parent and child issues across repositories.',
            '     */',
            '    async updateIssueRelationship({childIssue, parentIssue, parentRepo}) {',
            '        const targetRepo = parentRepo || "neomjs/neo-agent-brain";',
            '        return {childIssue, parentIssue, targetRepo};',
            '    }',
            '}',
            '',
            'export default SampleIssueService;',
            ''
        ].join('\n');

        expect(source.length).toBeGreaterThan(55000);
        expect(source.indexOf('updateIssueRelationship')).toBeGreaterThan(45000);

        const windowed = prioritizeOversizedDocument(source, {
            query              : 'Where does updateIssueRelationship resolve childIssue and parentRepo?',
            source             : 'ai/services/github-workflow/IssueService.mjs',
            maxCharsPerDocument: 12000
        });

        expect(windowed.shortened).toBe(true);
        expect(windowed.content.length).toBeLessThanOrEqual(12000);
        expect(windowed.content).toContain("import Base from 'neo.mjs/src/core/Base.mjs';");
        expect(windowed.content).toContain('class SampleIssueService extends Base');
        expect(windowed.content).toContain('// ... [lines');
        expect(windowed.content).toContain('async updateIssueRelationship({childIssue, parentIssue, parentRepo})');
    });

    test('windows oversized single-section Markdown and prioritizes distant multi-section headings', () => {
        const distantGuide = [
            '# TreeStore Overview',
            '',
            'Introductory tree notes. '.repeat(720),
            '',
            '#### Ancestor-Aware Filtering',
            '',
            'Keep matching leaves alongside their ancestor chain while projecting UI menus.',
            ''
        ].join('\n');

        expect(distantGuide.indexOf('Ancestor-Aware Filtering')).toBeGreaterThan(15000);

        const guideResult = prioritizeOversizedDocument(distantGuide, {
            query              : 'How does ancestor-aware filtering keep tree nodes?',
            source             : 'learn/guides/datahandling/TreeStore.md',
            maxCharsPerDocument: 12000
        });

        expect(guideResult.content.indexOf('#### Ancestor-Aware Filtering')).toBeLessThan(12000);

        const singleSectionDoc = [
            '# Architecture Reference',
            '',
            'Background narrative paragraph with general setup details. '.repeat(350),
            '',
            'Needle method updateIssueRelationship resolves parentRepo cleanly at the bottom.',
            ''
        ].join('\n');

        expect(singleSectionDoc.indexOf('Needle method updateIssueRelationship')).toBeGreaterThan(15000);

        const singleResult = prioritizeOversizedDocument(singleSectionDoc, {
            query              : 'How does updateIssueRelationship resolve parentRepo?',
            source             : 'learn/Architecture.md',
            maxCharsPerDocument: 12000
        });

        expect(singleResult.shortened).toBe(true);
        expect(singleResult.content.length).toBeLessThanOrEqual(12000);
        expect(singleResult.content).toContain('Needle method updateIssueRelationship resolves parentRepo cleanly');
        expect(singleResult.content).toContain('omitted]');
    });

    test('windows many-member JS modules with O(N) offset indexing while preserving exact line omission markers', () => {
        const methodCount = 1500;
        const methods     = Array.from({length: methodCount}, (_, index) => [
            `    helper_${index}(v) {`,
            `        return v + ${index};`,
            '    }'
        ].join('\n')).join('\n\n');

        const largeModule = [
            "import Base from 'neo.mjs/src/core/Base.mjs';",
            '',
            'class MassiveService extends Base {',
            methods,
            '',
            '    resolveFinalTargetQuota() {',
            '        return "FINAL_TARGET_SENTINEL";',
            '    }',
            '}',
            '',
            'export default MassiveService;',
            ''
        ].join('\n');

        const firstKeptLine    = largeModule.slice(0, largeModule.indexOf('helper_1498(v)')).split('\n').length;
        const targetLineNumber = largeModule.slice(0, largeModule.indexOf('resolveFinalTargetQuota()')).split('\n').length;
        const startedAt        = performance.now();
        const result           = prioritizeOversizedDocument(largeModule, {
            query              : 'Where is resolveFinalTargetQuota defined?',
            source             : 'ai/services/MassiveService.mjs',
            maxCharsPerDocument: 12000
        });
        const elapsedMs = performance.now() - startedAt;

        expect(result.shortened).toBe(true);
        expect(result.content).toContain('resolveFinalTargetQuota()');
        expect(result.content).toContain(`// ... [lines 4-${firstKeptLine - 1} omitted] ...`);
        expect(result.content).toContain(`// ... [lines ${targetLineNumber - 1}-${targetLineNumber - 1} omitted] ...`);
        expect(elapsedMs).toBeLessThan(250);
    });
});

test.describe('SearchService.ask — canonical source + section deduplication under the 48k synthesis budget', () => {
    let SearchService, QueryService, GraphService, ChromaManager;
    let originalModel, originalQueryDocuments, originalFindDocBySource, originalDb, originalGetCollection, originalTimestamps;

    test.beforeAll(async () => {
        SearchService           = (await import('../../../../../../ai/services/knowledge-base/SearchService.mjs')).default;
        QueryService            = (await import('../../../../../../ai/services/knowledge-base/QueryService.mjs')).default;
        GraphService            = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        ChromaManager           = (await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default;
        originalModel           = SearchService.model;
        originalQueryDocuments  = QueryService.queryDocuments;
        originalFindDocBySource = QueryService.findDocBySource;
        originalGetCollection   = ChromaManager.getKnowledgeBaseCollection;
    });

    test.beforeEach(async () => {
        await GraphService.ready();
        originalDb                      = GraphService.db;
        originalTimestamps              = SearchService.askCallTimestamps;
        SearchService.askCallTimestamps = [];
        ChromaManager.getKnowledgeBaseCollection = async () => ({count: async () => 10});
    });

    test.afterEach(() => {
        SearchService.model                      = originalModel;
        QueryService.queryDocuments              = originalQueryDocuments;
        QueryService.findDocBySource             = originalFindDocBySource;
        GraphService.db                          = originalDb;
        SearchService.askCallTimestamps          = originalTimestamps;
        ChromaManager.getKnowledgeBaseCollection = originalGetCollection;
    });

    test('suppresses walk duplicates when a flat legacy Engine guide row (bare path, no extractionIdentity) hydrates whole from disk, keeping Server.mjs in the 48k prompt', async () => {
        const storage = Neo.create(SQLite, {dbPath: ':memory:'});
        await storage.ready();
        const db = Neo.create(CoreDatabase, {storage});

        let capturedPrompt = '';

        try {
            GraphService.db = db;

            const
                neuralLinkBare     = 'learn/agentos/NeuralLink.md',
                neuralLinkPrefixed = `node_modules/neo.mjs/${neuralLinkBare}`,
                serverSource       = 'ai/mcp/server/neural-link/Server.mjs',
                decidingPassage    = 'DECIDING_SERVER_PASSAGE: the stdio MCP transport is connected EARLY before ConnectionService is awaited.',
                serverBody         = `// Neural Link Server\nexport function bootstrap() {\n    return '${decidingPassage}';\n}\n`;

            db.addNode({id: 'CONCEPT:neural-link', label: 'CONCEPT', properties: {validated: true}});
            db.addNode({id: `file-${neuralLinkBare}`, label: 'FILE'});
            db.addNode({id: `file-${serverSource}`,   label: 'FILE'});
            db.addEdge({
                id        : 'edge-01-duplicate-guide',
                source    : 'CONCEPT:neural-link',
                target    : `file-${neuralLinkBare}`,
                type      : 'EXPLAINED_BY',
                properties: {targetRoot: 'neo.mjs', projectionSource: 'concept-ontology-jsonl'}
            });
            db.addEdge({
                id        : 'edge-02-deciding-server',
                source    : 'CONCEPT:neural-link',
                target    : `file-${serverSource}`,
                type      : 'IMPLEMENTED_BY',
                properties: {targetRoot: 'neo-agent-brain', projectionSource: 'concept-ontology-jsonl'}
            });

            // Flat hit 1 is a real legacy row (bare path, repository 'neo', NO extractionIdentity) — SearchService
            // reads its whole file from disk (~12k). The walk returns a current profile chunk from a DIFFERENT section
            // (`NeuralLink - Introduction`) under `node_modules/neo.mjs/` WITH `extractionIdentity`. Because the flat
            // row already hydrates the whole file, the walk chunk must NOT be added a second time.
            QueryService.queryDocuments = async () => ({
                results: [
                    {
                        source  : neuralLinkBare,
                        score   : '1200',
                        metadata: {
                            repository: 'neo',
                            type      : 'guide',
                            name      : 'NeuralLink - Bridge Lifecycle',
                            source    : neuralLinkBare
                        }
                    },
                    {
                        source  : 'learn/agentos/FillerAlpha.md',
                        score   : '1100',
                        metadata: {
                            tenantId: 'fixture-budget',
                            type    : 'guide',
                            name    : 'FillerAlpha',
                            content : 'ALPHA_FILLER_'.repeat(1000)
                        }
                    },
                    {
                        source  : 'learn/agentos/FillerBeta.md',
                        score   : '1000',
                        metadata: {
                            tenantId: 'fixture-budget',
                            type    : 'guide',
                            name    : 'FillerBeta',
                            content : 'BETA_FILLER_'.repeat(1000)
                        }
                    }
                ]
            });

            QueryService.findDocBySource = async source => {
                if (source === neuralLinkBare) {
                    return {
                        name    : 'NeuralLink.md',
                        source  : neuralLinkPrefixed,
                        score   : null,
                        metadata: {
                            tenantId          : 'neo-shared',
                            repoSlug          : 'neo',
                            rootKind          : 'neo-workspace',
                            extractionIdentity: 'b'.repeat(64),
                            type              : 'guide',
                            name              : 'NeuralLink - Introduction',
                            source            : neuralLinkPrefixed,
                            sourcePath        : neuralLinkBare,
                            content           : '# Neural Link\n\n## Introduction\n' + 'Overview narrative. '.repeat(380)
                        }
                    }
                }

                if (source === serverSource) {
                    return {
                        name    : 'Server.mjs',
                        source  : serverSource,
                        score   : null,
                        metadata: {
                            tenantId: 'fixture-budget',
                            type    : 'ai-infrastructure',
                            name    : 'Server.mjs',
                            source  : serverSource,
                            content : serverBody
                        }
                    }
                }

                return null
            };

            SearchService.model = {
                generateContent: async prompt => {
                    capturedPrompt = prompt;
                    return {response: {text: () => 'synthesized-answer'}}
                }
            };

            const result = await SearchService.ask({
                query      : 'How does neural link bootstrap its MCP server?',
                conceptWalk: true
            });

            expect(result.references.map(ref => ref.source)).toEqual([
                neuralLinkBare,
                'learn/agentos/FillerAlpha.md',
                'learn/agentos/FillerBeta.md',
                serverSource
            ]);
            expect(result.references.some(ref => ref.source === neuralLinkPrefixed)).toBe(false);
            expect(result.conceptWalk.candidatesAdded).toBe(1);
            expect(capturedPrompt).toContain(`--- DOCUMENT 4 (Server.mjs from ${serverSource}) ---`);
            expect(capturedPrompt).toContain(decidingPassage);
            expect(capturedPrompt).not.toContain('omitted entirely');
        } finally {
            db.destroy();
            storage.db?.close();
            storage.destroy?.()
        }
    });

    test('suppresses walk duplicates when a flat legacy Brain guide row (no extractionIdentity) hydrates whole from disk', async () => {
        const storage = Neo.create(SQLite, {dbPath: ':memory:'});
        await storage.ready();
        const db = Neo.create(CoreDatabase, {storage});

        let capturedPrompt = '';

        try {
            GraphService.db = db;

            const brainGuide = 'learn/agentos/DreamPipeline.md';

            db.addNode({id: 'CONCEPT:dream-pipeline', label: 'CONCEPT', properties: {validated: true}});
            db.addNode({id: `file-${brainGuide}`, label: 'FILE'});
            db.addEdge({
                id        : 'edge-01-brain-guide',
                source    : 'CONCEPT:dream-pipeline',
                target    : `file-${brainGuide}`,
                type      : 'EXPLAINED_BY',
                properties: {targetRoot: 'neo-agent-brain', projectionSource: 'concept-ontology-jsonl'}
            });

            // Flat hit is a legacy Brain guide row (repository 'neo', NO extractionIdentity -> read whole from disk);
            // the walk returns a current chunked row with a different section `name` and `repoSlug: 'neo-agent-brain'`.
            QueryService.queryDocuments = async () => ({
                results: [{
                    source  : brainGuide,
                    score   : '1200',
                    metadata: {
                        repository: 'neo',
                        type      : 'guide',
                        name      : 'DreamPipeline - Consolidation Phase',
                        source    : brainGuide
                    }
                }]
            });

            QueryService.findDocBySource = async source => {
                if (source !== brainGuide) return null;

                return {
                    name    : 'DreamPipeline.md',
                    source  : brainGuide,
                    score   : null,
                    metadata: {
                        tenantId          : 'neo-shared',
                        repoSlug          : 'neo-agent-brain',
                        extractionIdentity: 'e'.repeat(64),
                        type              : 'guide',
                        name              : 'DreamPipeline - Overview',
                        source            : brainGuide,
                        content           : '# Dream Pipeline\n\n## Overview\nDuplicate section chunk.'
                    }
                }
            };

            SearchService.model = {
                generateContent: async prompt => {
                    capturedPrompt = prompt;
                    return {response: {text: () => 'synthesized-brain'}}
                }
            };

            const result = await SearchService.ask({
                query      : 'Explain the dream pipeline stages',
                conceptWalk: true
            });

            expect(result.references.map(ref => ref.source)).toEqual([brainGuide]);
            expect(result.conceptWalk.candidatesAdded).toBe(0);
            expect(capturedPrompt.match(/--- DOCUMENT \d+ \(DreamPipeline\.md/g)).toHaveLength(1);
        } finally {
            db.destroy();
            storage.db?.close();
            storage.destroy?.()
        }
    });

    test('retains two distinct sections of a revision-bound chunked guide instead of collapsing by file path alone', async () => {
        const storage = Neo.create(SQLite, {dbPath: ':memory:'});
        await storage.ready();
        const db = Neo.create(CoreDatabase, {storage});

        let capturedPrompt = '';

        try {
            GraphService.db = db;

            const
                neuralLinkBare     = 'learn/agentos/NeuralLink.md',
                neuralLinkPrefixed = `node_modules/neo.mjs/${neuralLinkBare}`,
                sectionAPassage    = 'SECTION_A_UNIQUE_CONTENT: Neural Link introduction handshake.',
                sectionBPassage    = 'SECTION_B_UNIQUE_CONTENT: Neural Link transport bridge lifecycle.';

            db.addNode({id: 'CONCEPT:neural-link', label: 'CONCEPT', properties: {validated: true}});
            db.addNode({id: `file-${neuralLinkBare}`, label: 'FILE'});
            db.addEdge({
                id        : 'edge-01-section-b',
                source    : 'CONCEPT:neural-link',
                target    : `file-${neuralLinkBare}`,
                type      : 'EXPLAINED_BY',
                properties: {targetRoot: 'neo.mjs', projectionSource: 'concept-ontology-jsonl'}
            });

            // Both flat and walk rows are current revision-bound profile chunks (prefixed path + extractionIdentity),
            // each carrying a distinct section `name`, so both sections remain distinct in synthesis context.
            QueryService.queryDocuments = async () => ({
                results: [{
                    source  : neuralLinkPrefixed,
                    score   : '1200',
                    metadata: {
                        tenantId          : 'neo-shared',
                        repoSlug          : 'neo',
                        rootKind          : 'neo-workspace',
                        extractionIdentity: 'a'.repeat(64),
                        type              : 'guide',
                        name              : 'NeuralLink - Introduction',
                        source            : neuralLinkPrefixed,
                        sourcePath        : neuralLinkBare,
                        content           : `## Introduction\n${sectionAPassage}`
                    }
                }]
            });

            QueryService.findDocBySource = async source => {
                if (source !== neuralLinkBare) return null;

                return {
                    name    : 'NeuralLink.md',
                    source  : neuralLinkPrefixed,
                    score   : null,
                    metadata: {
                        tenantId          : 'neo-shared',
                        repoSlug          : 'neo',
                        rootKind          : 'neo-workspace',
                        extractionIdentity: 'b'.repeat(64),
                        type              : 'guide',
                        name              : 'NeuralLink - Transport Architecture',
                        source            : neuralLinkPrefixed,
                        sourcePath        : neuralLinkBare,
                        content           : `## Transport Architecture\n${sectionBPassage}`
                    }
                }
            };

            SearchService.model = {
                generateContent: async prompt => {
                    capturedPrompt = prompt;
                    return {response: {text: () => 'synthesized-sections'}}
                }
            };

            const result = await SearchService.ask({
                query      : 'Explain neural link introduction and transport architecture',
                conceptWalk: true
            });

            expect(result.references.map(ref => ref.source)).toEqual([neuralLinkPrefixed, neuralLinkPrefixed]);
            expect(result.conceptWalk.candidatesAdded).toBe(1);
            expect(capturedPrompt).toContain(sectionAPassage);
            expect(capturedPrompt).toContain(sectionBPassage);
        } finally {
            db.destroy();
            storage.db?.close();
            storage.destroy?.()
        }
    });

    test('deduplicates bare and workspace-prefixed twins on the default flat path while over-fetching to preserve limit sources', async () => {
        let capturedPrompt = '',
            observedLimit  = null;

        const
            neuralLinkBare     = 'learn/agentos/NeuralLink.md',
            neuralLinkPrefixed = `node_modules/neo.mjs/${neuralLinkBare}`,
            serverSource       = 'ai/mcp/server/neural-link/Server.mjs',
            introPassage       = '# Neural Link\n\n## Introduction\n' + 'Neural Link overview narrative. '.repeat(380),
            decidingPassage    = 'FLAT_DEDUP_DECIDING_PASSAGE: Server.mjs bridges AI agents via WebSocket.';

        QueryService.queryDocuments = async ({limit}) => {
            observedLimit = limit;
            return {
                results: [
                    {
                        source  : neuralLinkPrefixed,
                        score   : '1300',
                        metadata: {
                            tenantId          : 'neo-shared',
                            repoSlug          : 'neo',
                            rootKind          : 'neo-workspace',
                            extractionIdentity: 'c'.repeat(64),
                            type              : 'guide',
                            name              : 'NeuralLink - Introduction',
                            source            : neuralLinkPrefixed,
                            sourcePath        : neuralLinkBare,
                            content           : introPassage
                        }
                    },
                    {
                        source  : neuralLinkBare,
                        score   : '1250',
                        metadata: {
                            repository: 'neo',
                            type      : 'guide',
                            name      : 'NeuralLink - Bridge Lifecycle',
                            source    : neuralLinkBare
                        }
                    },
                    {
                        source  : 'learn/agentos/FillerGamma.md',
                        score   : '1100',
                        metadata: {
                            tenantId: 'fixture-budget',
                            type    : 'guide',
                            name    : 'FillerGamma',
                            content : 'GAMMA_FILLER_'.repeat(200)
                        }
                    },
                    {
                        source  : 'learn/agentos/FillerDelta.md',
                        score   : '1000',
                        metadata: {
                            tenantId: 'fixture-budget',
                            type    : 'guide',
                            name    : 'FillerDelta',
                            content : 'DELTA_FILLER_'.repeat(200)
                        }
                    },
                    {
                        source  : 'learn/agentos/FillerEpsilon.md',
                        score   : '950',
                        metadata: {
                            tenantId: 'fixture-budget',
                            type    : 'guide',
                            name    : 'FillerEpsilon',
                            content : 'EPSILON_FILLER_'.repeat(200)
                        }
                    },
                    {
                        source  : serverSource,
                        score   : '900',
                        metadata: {
                            tenantId: 'fixture-budget',
                            type    : 'ai-infrastructure',
                            name    : 'Server.mjs',
                            source  : serverSource,
                            content : `export const note = '${decidingPassage}';`
                        }
                    }
                ]
            }
        };

        SearchService.model = {
            generateContent: async prompt => {
                capturedPrompt = prompt;
                return {response: {text: () => 'synthesized-flat'}}
            }
        };

        const result = await SearchService.ask({
            query      : 'How does neural link bridge AI agents?',
            limit      : 5,
            conceptWalk: false
        });

        // Over-fetching 2x lets SearchService drop the legacy bare-path twin and still deliver 5 distinct sources.
        expect(observedLimit).toBe(10);
        expect(result.references.map(ref => ref.source)).toEqual([
            neuralLinkPrefixed,
            'learn/agentos/FillerGamma.md',
            'learn/agentos/FillerDelta.md',
            'learn/agentos/FillerEpsilon.md',
            serverSource
        ]);
        expect(capturedPrompt).toContain(decidingPassage);
        expect(capturedPrompt).not.toContain('omitted entirely');
    });
});
