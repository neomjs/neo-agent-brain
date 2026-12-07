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

    test('emits one test-suite outline per top-level describe preserving imports, nested titles, and line ranges', () => {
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

        expect(chunks).toHaveLength(2);
        expect(chunks[0]).toMatchObject({
            type      : 'test',
            kind      : 'test-suite',
            name      : 'test/playwright/unit/grid/Virtualization.spec.mjs - Grid Virtualization',
            source    : 'test/playwright/unit/grid/Virtualization.spec.mjs',
            line_start: 7,
            line_end  : 15
        });
        expect(chunks[0].content).toContain("import GridContainer  from '../../../src/grid/Container.mjs';");
        expect(chunks[0].content).toContain('describe: Grid Virtualization [L7-L15]');
        expect(chunks[0].content).toContain('- test: preserves anchor on resize [L8-L10]');
        expect(chunks[0].content).toContain('describe: Nested Scroll [L12-L14]');
        expect(chunks[0].content).toContain('- test: restores scrollTop after mutation [L13-L13]');
        // Never embeds full test body implementation details
        expect(chunks[0].content).not.toContain('expect(GridContainer).toBeTruthy()');

        expect(chunks[1]).toMatchObject({
            type      : 'test',
            kind      : 'test-suite',
            name      : 'test/playwright/unit/grid/Virtualization.spec.mjs - Grid Selection',
            line_start: 17,
            line_end  : 19
        });
        expect(chunks[1].content).toContain('- test: selects range with shift-click [L18-L18]');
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

    test('bounds oversized 250-test suites into compact outline parts without exploding into 250 chunks', () => {
        const lines = [
            "import {test} from '@playwright/test';",
            "import MailboxService from '../../../../../../ai/services/memory-core/MailboxService.mjs';",
            "test.describe('MailboxService huge suite', () => {"
        ];
        for (let i = 1; i <= 250; i++) {
            lines.push(`    test('case ${i}: handles unread projection and task transition boundary condition', () => { const body = ${i}; });`);
        }
        lines.push('});');

        const chunks = TestParser.parse(lines.join('\n'), 'test/playwright/unit/ai/services/memory-core/MailboxService.spec.mjs');

        // Old parser emitted 251 chunks; bounded outline emits <= 6 compact parts all <= 5500 chars.
        expect(chunks.length).toBeGreaterThanOrEqual(2);
        expect(chunks.length).toBeLessThanOrEqual(6);
        for (const chunk of chunks) {
            expect(chunk.type).toBe('test');
            expect(chunk.kind).toBe('test-suite');
            expect(chunk.content.length).toBeLessThanOrEqual(5500);
            expect(chunk.content).toContain('MailboxService.mjs');
        }
    });

    test('preserves post-import JSDoc, ignores test.describe.configure, and disambiguates duplicate suite titles (#2186)', () => {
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

        expect(chunks).toHaveLength(2);
        expect(chunks.map(c => c.name)).toEqual([
            'test/playwright/e2e/dialog/MoveResize.spec.mjs - Dialog lifecycle (#1)',
            'test/playwright/e2e/dialog/MoveResize.spec.mjs - Dialog lifecycle (#2)'
        ]);
        expect(chunks[0].content).toContain('@summary Verifies draggable and resizable dialog header toolbar behavior.');
        expect(chunks[0].content).not.toContain('configure');
    });

    test('returns empty array for helper modules with no tests and for malformed syntax', () => {
        expect(TestParser.parse('export const helper = () => 1;\n', 'test/playwright/setup.mjs')).toEqual([]);
        expect(TestParser.parse('import x from "y"; {{{', 'test/playwright/broken.spec.mjs')).toEqual([]);
    });
});
