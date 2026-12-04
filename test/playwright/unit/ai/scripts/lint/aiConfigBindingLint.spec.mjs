import {test, expect} from '@playwright/test';
import path           from 'node:path';
import {
    AI_CONFIG_TARGETS,
    CANONICAL_AI_CONFIG_BINDING,
    findNonCanonicalAiConfigDefaultImports,
    runAiConfigBindingLint
}                       from '../../../../../../ai/scripts/lint/aiConfigBindingLint.mjs';
import {runAgentPreflight} from '../../../../../../ai/scripts/agent-preflight.mjs';

const REPO_ROOT = path.resolve(process.cwd());

test.describe('aiConfig default-import binding lint', () => {
    test('exports the canonical binding identifier and SSOT target paths', () => {
        expect(CANONICAL_AI_CONFIG_BINDING).toBe('AiConfig');
        expect(AI_CONFIG_TARGETS).toEqual(['ai/config.mjs', 'src/config/AiConfig.mjs'])
    });

    test('rejects non-AiConfig default imports targeting ai/config.mjs or src/config/AiConfig.mjs', () => {
        const aiFindings = findNonCanonicalAiConfigDefaultImports(
            "import crypto from 'node:crypto';\nimport aiConfig from '../../config.mjs';\n",
            'ai/services/fleet/ExampleService.mjs',
            '/repo'
        );

        expect(aiFindings).toEqual([{
            expected : 'AiConfig',
            file     : 'ai/services/fleet/ExampleService.mjs',
            line     : 2,
            localName: 'aiConfig',
            specifier: '../../config.mjs'
        }]);

        const srcFindings = findNonCanonicalAiConfigDefaultImports(
            "import cfg from '../config/AiConfig.mjs';\n",
            'src/agent/Example.mjs',
            '/repo'
        );

        expect(srcFindings).toEqual([{
            expected : 'AiConfig',
            file     : 'src/agent/Example.mjs',
            line     : 1,
            localName: 'cfg',
            specifier: '../config/AiConfig.mjs'
        }])
    });

    test('accepts canonical AiConfig default imports, including mixed default and named specifiers', () => {
        expect(findNonCanonicalAiConfigDefaultImports(
            "import AiConfig from '../../config.mjs';\n",
            'ai/services/fleet/ExampleService.mjs',
            '/repo'
        )).toEqual([]);

        expect(findNonCanonicalAiConfigDefaultImports(
            "import AiConfig, {foo} from '../../config.mjs';\n",
            'ai/services/fleet/ExampleService.mjs',
            '/repo'
        )).toEqual([])
    });

    test('ignores parameters, destructured options, comments, strings, named/namespace imports, and server/client configs', () => {
        const source = [
            "// import aiConfig from '../../config.mjs';",
            "/* import cfg from '../../config.mjs'; */",
            "import {default as aliased} from '../../config.mjs';",
            "import * as configNs from '../../config.mjs';",
            "import mcConfig from '../../mcp/server/memory-core/config.mjs';",
            "import ClientConfig from '../../mcp/client/config.mjs';",
            "const sample = \"import aiConfig from '../../config.mjs';\";",
            'export function f({aiConfig}) { return aiConfig; }',
            'export function g(aiConfig) { return aiConfig; }'
        ].join('\n');

        expect(findNonCanonicalAiConfigDefaultImports(
            source,
            'ai/services/fleet/ExampleService.mjs',
            '/repo'
        )).toEqual([]);

        expect(findNonCanonicalAiConfigDefaultImports(
            "import aiConfig from './config.mjs';\n",
            'ai/mcp/client/mcp-cli.mjs',
            '/repo'
        )).toEqual([]);

        expect(findNonCanonicalAiConfigDefaultImports(
            "import EvolutionConfig from './config.mjs';\n",
            'src/evolution/RemDigestion.mjs',
            '/repo'
        )).toEqual([])
    });

    test('passes across the live Brain repository with zero findings', () => {
        const result = runAiConfigBindingLint({projectRoot: REPO_ROOT});

        expect(result.filesScanned).toBeGreaterThan(100);
        expect(result.findings, JSON.stringify(result.findings)).toEqual([])
    });

    test('agent-preflight rejects a supplied .mjs file with a non-canonical AiConfig default import', () => {
        let stderr = '';
        let stdout = '';

        const status = runAgentPreflight({
            argv            : ['--no-fix', 'ai/services/fleet/ExampleService.mjs'],
            cwd             : '/repo',
            execFileSyncImpl: () => 'alignment ok\n',
            existsSyncImpl  : () => false,
            readFileSyncImpl: () => "import aiConfig from '../../config.mjs';\nexport const x = aiConfig;\n",
            stderr          : {write: chunk => { stderr += chunk }},
            stdout          : {write: chunk => { stdout += chunk }}
        });

        expect(status).toBe(1);
        expect(stdout).toContain('check-ticket-archaeology: 1 file(s) read, 0 violations');
        expect(stderr).toContain('ai-config-binding: 1 non-canonical AiConfig default import(s)');
        expect(stderr).toContain("ai/services/fleet/ExampleService.mjs:1: imported 'aiConfig' from '../../config.mjs' (expected 'AiConfig')");
        expect(stderr).toContain('1 gate(s) failed: ai-config-binding')
    })
});
