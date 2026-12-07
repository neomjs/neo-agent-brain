import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'TestParserTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';

test.describe('TestParser — bounded file and describe-level test outlines (#2186)', () => {
    let TestParser;

    test.beforeAll(async () => {
        TestParser = (await import('../../../../../../../ai/services/knowledge-base/parser/TestParser.mjs')).default;
    });

    test('emits one bounded file-level test-spec outline preserving imports, multiple suites, nested titles, and line ranges', () => {
        const fixture = `/**
 * @summary Verifies Grid scrolling behavior.
 */
import {test, expect} from '@playwright/test';
import GridContainer  from '../../../src/grid/Container.mjs';

test.describe('Grid Virtualization', () => {
    test('preserves anchor on resize', () => {
        expect(GridContainer).toBeTruthy();
    });

    test.describe.serial('Nested Scroll', () => {
        test('restores scrollTop after mutation', () => {});
    });
});

test.describe('Grid Selection', () => {
    test.skip('selects range with shift-click', () => {});
});
`;
        const chunks = TestParser.parse(fixture, 'test/playwright/unit/grid/Virtualization.spec.mjs');

        expect(chunks).toHaveLength(1);
        expect(chunks[0]).toMatchObject({
            type      : 'test',
            kind      : 'test-spec',
            name      : 'test/playwright/unit/grid/Virtualization.spec.mjs',
            source    : 'test/playwright/unit/grid/Virtualization.spec.mjs',
            line_start: 7,
            line_end  : 19
        });
        expect(chunks[0].content).toContain("import GridContainer  from '../../../src/grid/Container.mjs';");
        expect(chunks[0].content).toContain('describe: Grid Virtualization [L7-L15]');
        expect(chunks[0].content).toContain('- test: preserves anchor on resize [L8-L10]');
        expect(chunks[0].content).toContain('describe: Nested Scroll [L12-L14]');
        expect(chunks[0].content).toContain('- test: restores scrollTop after mutation [L13-L13]');
        expect(chunks[0].content).toContain('describe: Grid Selection [L17-L19]');
        expect(chunks[0].content).toContain('- test: selects range with shift-click [L18-L18]');
        // Never embeds full test body implementation details
        expect(chunks[0].content).not.toContain('expect(GridContainer).toBeTruthy()');
    });

    test('emits a single test-spec outline chunk for standalone top-level tests', () => {
        const fixture = `import {test, expect} from '@playwright/test';
import Helper from '../../../src/vdom/Helper.mjs';

test('insertNode delta updates', () => {});
test('removeNode delta updates', () => {});
`;
        const chunks = TestParser.parse(fixture, 'test/playwright/unit/vdom/Helper.spec.mjs');

        expect(chunks).toHaveLength(1);
        expect(chunks[0]).toMatchObject({
            type      : 'test',
            kind      : 'test-spec',
            name      : 'test/playwright/unit/vdom/Helper.spec.mjs',
            source    : 'test/playwright/unit/vdom/Helper.spec.mjs',
            line_start: 4,
            line_end  : 5
        });
        expect(chunks[0].content).toContain('- test: insertNode delta updates [L4-L4]');
        expect(chunks[0].content).toContain('- test: removeNode delta updates [L5-L5]');
    });

    test('bounds oversized 250-test suites into strictly one compact outline chunk preserving suite headings', () => {
        const lines = [
            "import {test} from '@playwright/test';",
            "import MailboxService from '../../../../../../ai/services/memory-core/MailboxService.mjs';",
            "test.describe('MailboxService huge suite', () => {"
        ];
        for (let i = 1; i <= 250; i++) {
            lines.push(`    test('case ${i}: handles unread projection and task transition boundary condition', () => { const body = ${i}; });`);
        }
        lines.push('});');
        lines.push("test.describe('MailboxService tail suite', () => { test('tail case', () => {}); });");

        const chunks = TestParser.parse(lines.join('\n'), 'test/playwright/unit/ai/services/memory-core/MailboxService.spec.mjs');

        // Old parser emitted 251+ chunks; single bounded outline prevents QueryService multi-chunk inflation.
        expect(chunks).toHaveLength(1);
        expect(chunks[0].type).toBe('test');
        expect(chunks[0].kind).toBe('test-spec');
        expect(chunks[0].content.length).toBeLessThanOrEqual(5500);
        expect(chunks[0].content).toContain('MailboxService.mjs');
        expect(chunks[0].content).toContain('describe: MailboxService huge suite');
        expect(chunks[0].content).toContain('describe: MailboxService tail suite');
        expect(chunks[0].content).toContain('more entries');
    });

    test('preserves post-import JSDoc, ignores test.describe.configure, and keeps duplicate suite titles collision-free in one file outline (#2186)', () => {
        const fixture = `import {test, expect} from '@playwright/test';
import DialogBase     from '../../../src/dialog/Base.mjs';

/**
 * @summary Verifies draggable and resizable dialog header toolbar behavior.
 */
test.describe.configure({mode: 'serial'});

test.describe('Dialog lifecycle', () => {
    test('drags by header', () => {});
});

test.describe('Dialog lifecycle', () => {
    test('resizes from south-east handle', () => {});
});
`;
        const chunks = TestParser.parse(fixture, 'test/playwright/e2e/dialog/MoveResize.spec.mjs');

        expect(chunks).toHaveLength(1);
        expect(chunks[0].name).toBe('test/playwright/e2e/dialog/MoveResize.spec.mjs');
        expect(chunks[0].content).toContain('@summary Verifies draggable and resizable dialog header toolbar behavior.');
        expect(chunks[0].content).toContain('- test: drags by header');
        expect(chunks[0].content).toContain('- test: resizes from south-east handle');
        expect(chunks[0].content).not.toContain('configure');
    });

    test('enforces <= 5500-char bound on individually oversized static titles and TestSource helper fallbacks (#2186)', async () => {
        const TestSource = (await import('../../../../../../../ai/services/knowledge-base/source/TestSource.mjs')).default;
        const hugeTitle  = 'long-title-segment-'.repeat(500);
        const hugeSpec   = `import {test} from '@playwright/test';\ntest.describe('${hugeTitle}', () => {\n    test('${hugeTitle}', () => {});\n});\n`;
        const specChunks = TestParser.parse(hugeSpec, 'test/playwright/unit/OversizedTitle.spec.mjs');

        expect(specChunks).toHaveLength(1);
        expect(specChunks[0].content.length).toBeLessThanOrEqual(5500);

        // Helper module with zero test() calls: TestSource emits a bounded outline preserving JSDoc + exports, never raw 15 KB text.
        const helperBody = [
            '/** @summary Shared Playwright helper fixtures for grid scroll testing. */',
            "import path from 'node:path';",
            'export function createScrollFixture() {',
            `    return '${'x'.repeat(15000)}';`,
            '}',
            'export class ScrollHarness {}'
        ].join('\n');
        const emitted = [];
        await TestSource.extractFromRepository({
            context: {
                territory: {
                    assignments: [{
                        entry       : {sourcePath: 'test/playwright/helpers/scrollFixture.mjs'},
                        relativePath: 'helpers/scrollFixture.mjs'
                    }]
                },
                repositoryReader: {
                    async readText() { return helperBody }
                }
            },
            writeStream : {write(line) { emitted.push(JSON.parse(line)) }},
            createHashFn: () => 'fixture-hash'
        });

        expect(emitted).toHaveLength(1);
        expect(emitted[0]).toMatchObject({
            type  : 'test',
            kind  : 'test-spec',
            name  : 'test/playwright/helpers/scrollFixture.mjs',
            source: 'test/playwright/helpers/scrollFixture.mjs'
        });
        expect(emitted[0].content.length).toBeLessThanOrEqual(5500);
        expect(emitted[0].content).toContain('@summary Shared Playwright helper fixtures for grid scroll testing.');
        expect(emitted[0].content).toContain('export function createScrollFixture');
        expect(emitted[0].content).toContain('export class ScrollHarness');

        // Malformed oversized fallback is also strictly bounded <= 5500 chars.
        const malformed = TestParser.createFallbackChunk('{{{ ' + 'y'.repeat(12000), 'test/playwright/broken.mjs');
        expect(malformed.content.length).toBeLessThanOrEqual(5500);
    });

    test('returns empty array for helper modules with no tests and for malformed syntax', () => {
        expect(TestParser.parse('export const helper = () => 1;\n', 'test/playwright/setup.mjs')).toEqual([]);
        expect(TestParser.parse('import x from "y"; {{{', 'test/playwright/broken.spec.mjs')).toEqual([]);
    });
});
