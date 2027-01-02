import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import * as yaml      from 'js-yaml';

import {
    ALLOWED_OPERATION_STAGES,
    SCAN_SURFACE,
    analyzeSource,
    runLint
} from '../../../../../../ai/scripts/lint/lint-embedding-stage.mjs';
import {PROVIDER_ACTIVITY_STAGES} from '../../../../../../ai/services/shared/providerActivityLedger.mjs';

const ROOT_DIR = path.resolve(process.cwd());

test.describe('lint-embedding-stage (#2283)', () => {
    test('live repository passes with zero violations across ai/ and src/', () => {
        const result = runLint({rootDir: ROOT_DIR});

        expect(result.filesScanned).toBeGreaterThan(0);
        expect(result.violations, JSON.stringify(result.violations, null, 2)).toEqual([]);
        expect(result.exitCode).toBe(0);
        expect(SCAN_SURFACE).toEqual(['ai/**/*.mjs', 'src/**/*.mjs']);
    });

    test('vocabulary parity: ALLOWED_OPERATION_STAGES matches PROVIDER_ACTIVITY_STAGES minus unknown and OpenAPI enums', () => {
        const expectedNewStages = [
            'adr-migration-embedding',
            'graph-ingestion-embedding',
            'kb-stale-embedding-repair',
            'mc-import-reembed',
            'mc-message-backfill-embedding',
            'mc-query-embedding',
            'mc-summary-embedding',
            'orchestrator-recovery-embedding',
            'vector-maintenance-embedding'
        ];

        expect(ALLOWED_OPERATION_STAGES).not.toContain('unknown');
        expect(ALLOWED_OPERATION_STAGES).toEqual(PROVIDER_ACTIVITY_STAGES.filter(stage => stage !== 'unknown'));

        for (const stage of expectedNewStages) {
            expect(ALLOWED_OPERATION_STAGES).toContain(stage);
        }

        const doc     = yaml.load(fs.readFileSync(path.join(ROOT_DIR, 'ai/mcp/server/memory-core/openapi.yaml'), 'utf8')),
              schemas = [
                  'ProviderActivityAggregate',
                  'ProviderActivityInFlight',
                  'ProviderActivityReaped',
                  'ProviderActivityCompletion'
              ];

        for (const schemaName of schemas) {
            const enumValues = doc.components.schemas[schemaName].properties.operationStage.enum;

            expect([...enumValues].sort(), `${schemaName}.operationStage enum must mirror PROVIDER_ACTIVITY_STAGES`)
                .toEqual([...PROVIDER_ACTIVITY_STAGES].sort());
        }
    });

    test.describe('AC-3 red-first fixture refusals', () => {
        test('rejects embedText / embedTexts with missing options, missing stage, unknown, unallowlisted, or dynamic stage', () => {
            const cases = [
                {
                    label : 'missing options object',
                    source: `await TextEmbeddingService.embedText('hello', provider);`,
                    match : /omits options/
                },
                {
                    label : 'missing operationStage property',
                    source: `await TextEmbeddingService.embedTexts(['a'], provider, {operationLabel: 'bulk'});`,
                    match : /omits operationStage/
                },
                {
                    label : 'literal unknown stage',
                    source: `await TextEmbeddingService.embedText('hello', provider, {operationStage: 'unknown'});`,
                    match : /refuses operationStage 'unknown'/
                },
                {
                    label : 'unallowlisted stage',
                    source: `await TextEmbeddingService.embedTexts(['a'], provider, {operationStage: 'unregistered-stage'});`,
                    match : /unallowlisted operationStage 'unregistered-stage'/
                },
                {
                    label : 'dynamic stage variable',
                    source: `const s = 'mc-query-embedding'; await TextEmbeddingService.embedText('hello', provider, {operationStage: s});`,
                    match : /static string literal/
                },
                {
                    label : 'non-literal options variable',
                    source: `const opts = {operationStage: 'unknown'}; await TextEmbeddingService.embedText('hello', provider, opts);`,
                    match : /must be an object literal/
                }
            ];

            for (const entry of cases) {
                const violations = analyzeSource(entry.source, 'ai/services/sample/Fixture.mjs');

                expect(violations.length, `${entry.label}: expected violation`).toBe(1);
                expect(violations[0].rule).toBe('explicit-embed-stage');
                expect(violations[0].reason).toMatch(entry.match);
            }
        });

        test('rejects buildEmbeddingProbeBlock with missing/unknown stage or option-stripping embedText callback', () => {
            const missingStage = analyzeSource(`
                await buildEmbeddingProbeBlock({
                    cfg,
                    embedText: (text, provider, options) => TextEmbeddingService.embedText(text, provider, options),
                    input: 'probe',
                    operationLabel: 'probe',
                    timeoutMs: 1000
                });
            `, 'ai/services/sample/Probe.mjs');

            expect(missingStage.map(v => v.rule)).toEqual(['probe-operation-stage']);
            expect(missingStage[0].reason).toMatch(/omits operationStage/);

            const unknownStage = analyzeSource(`
                await buildEmbeddingProbeBlock({
                    cfg,
                    embedText: (text, provider, options) => TextEmbeddingService.embedText(text, provider, options),
                    input: 'probe',
                    operationLabel: 'probe',
                    operationStage: 'unknown',
                    timeoutMs: 1000
                });
            `, 'ai/services/sample/Probe.mjs');

            expect(unknownStage.map(v => v.rule)).toEqual(['probe-operation-stage']);
            expect(unknownStage[0].reason).toMatch(/refuses operationStage 'unknown'/);

            const strippedOptions = analyzeSource(`
                await buildEmbeddingProbeBlock({
                    cfg,
                    embedText: (text, provider, {signal, operationLabel}) => TextEmbeddingService.embedText(text, provider, {signal, operationLabel}),
                    input: 'probe',
                    operationLabel: 'probe',
                    operationStage: 'embedding-canary',
                    timeoutMs: 1000
                });
            `, 'ai/services/sample/Probe.mjs');

            expect(strippedOptions.map(v => v.rule)).toEqual(['explicit-embed-stage']);
            expect(strippedOptions[0].reason).toMatch(/omits operationStage/);
        });

        test('rejects unwrapped implicit Chroma .query({queryTexts}), .upsert({documents}), .add({documents}), .embed(), and bad activity contexts', () => {
            const unwrappedCases = [
                {
                    label : 'inline queryTexts',
                    source: `await collection.query({queryTexts: ['hello'], nResults: 5});`
                },
                {
                    label : 'local queryArgs variable with queryTexts',
                    source: `async function run(collection) { const queryArgs = {queryTexts: ['hello'], nResults: 5}; return collection.query(queryArgs); }`
                },
                {
                    label : 'inline upsert with documents and no embeddings',
                    source: `await collection.upsert({ids: ['1'], documents: ['hello'], metadatas: [{}]});`
                },
                {
                    label : 'inline add with documents and no embeddings',
                    source: `await collection.add({ids: ['1'], documents: ['hello'], metadatas: [{}]});`
                },
                {
                    label : 'toChromaRecordSets loop after stripping embeddings',
                    source: `async function run(collection, chunk) { chunk.forEach(r => delete r.embedding); for (const recordSet of toChromaRecordSets(chunk)) { await collection.add(recordSet); } }`
                },
                {
                    label : 'direct collection.embed',
                    source: `await collection.embed(['hello'], false);`
                }
            ];

            for (const entry of unwrappedCases) {
                const violations = analyzeSource(entry.source, 'ai/services/sample/ChromaFixture.mjs');

                expect(violations.length, `${entry.label}: expected violation`).toBe(1);
                expect(violations[0].rule).toBe('chroma-implicit-embed-context');
            }

            const unknownCtx = analyzeSource(`
                await runWithProviderActivityContext({operationStage: 'unknown', service: 'memory-core'}, () =>
                    collection.query({queryTexts: ['hello']})
                );
            `, 'ai/services/sample/BadContext.mjs');

            expect(unknownCtx.map(v => v.rule).sort()).toEqual([
                'activity-context-stage',
                'chroma-implicit-embed-context'
            ]);

            const missingStageCtx = analyzeSource(`
                await runWithProviderActivityContext({service: 'memory-core'}, () =>
                    collection.upsert({ids: ['1'], documents: ['hello'], metadatas: [{}]})
                );
            `, 'ai/services/sample/MissingStageContext.mjs');

            expect(missingStageCtx.map(v => v.rule).sort()).toEqual([
                'activity-context-stage',
                'chroma-implicit-embed-context'
            ]);
        });

        test('fails closed on unparseable .mjs files', () => {
            const violations = analyzeSource('export const broken = (;', 'ai/services/sample/Broken.mjs');

            expect(violations).toEqual([{
                file  : 'ai/services/sample/Broken.mjs',
                line  : 1,
                rule  : 'unparseable-module',
                reason: 'Module could not be parsed by Acorn (fail-closed).'
            }]);
        });

        test('runLint exits 1 naming file:line when an offending production file is planted under ai/', () => {
            const tmpDir    = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-embedding-stage-')),
                  offending = path.join(tmpDir, 'ai', 'planted.mjs');

            try {
                fs.mkdirSync(path.dirname(offending), {recursive: true});
                fs.writeFileSync(offending, [
                    'export async function run(TextEmbeddingService, provider) {',
                    "    return TextEmbeddingService.embedText('hello', provider, {operationStage: 'unknown'});",
                    '}'
                ].join('\n'));

                const result = runLint({rootDir: tmpDir});

                expect(result.exitCode).toBe(1);
                expect(result.filesScanned).toBe(1);
                expect(result.violations).toEqual([{
                    file  : 'ai/planted.mjs',
                    line  : 2,
                    rule  : 'explicit-embed-stage',
                    reason: "embedText() refuses operationStage 'unknown'."
                }]);
            } finally {
                fs.rmSync(tmpDir, {recursive: true, force: true});
            }
        });
    });

    test('green controls pass for valid attributed calls, explicit-vector Chroma calls, and non-Chroma queries', () => {
        const cleanSource = `
            export async function ok(TextEmbeddingService, provider, collection, GraphqlService, cfg) {
                await TextEmbeddingService.embedText('frontier', provider, {
                    operationLabel: 'golden path frontier baseline embedding',
                    operationStage: 'rem-tri-vector',
                    service       : 'dream-pipeline'
                });

                await buildEmbeddingProbeBlock({
                    cfg,
                    embedText     : (text, explicitProvider, options) => TextEmbeddingService.embedText(text, explicitProvider, options),
                    input         : 'probe',
                    operationLabel: 'probe',
                    operationStage: 'embedding-canary',
                    service       : 'orchestrator',
                    timeoutMs     : 1000
                });

                await runWithProviderActivityContext({
                    operationStage: 'mc-query-embedding',
                    service       : 'memory-core'
                }, () => collection.query({queryTexts: ['hello'], nResults: 5}));

                await runWithProviderActivityContext({
                    operationStage: 'mc-summary-embedding',
                    service       : 'memory-core'
                }, () => collection.upsert({ids: ['1'], documents: ['summary'], metadatas: [{}]}));

                await collection.query({queryEmbeddings: [[0.1, 0.2]], nResults: 5});
                await collection.upsert({ids: ['2'], embeddings: [[0.1, 0.2]], documents: ['explicit'], metadatas: [{}]});
                await GraphqlService.query('query { viewer { login } }', {});
            }
        `;

        expect(analyzeSource(cleanSource, 'ai/services/sample/Clean.mjs')).toEqual([]);
    });
});
