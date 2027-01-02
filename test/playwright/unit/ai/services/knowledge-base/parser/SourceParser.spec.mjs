import {setup} from '../../../../../setup.mjs';

const appName = 'SourceParserTest';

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
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';

/**
 * @summary Verifies SourceParser handles modern ES syntax that acorn's older
 * `ecmaVersion` pins would reject. The regression-anchor case is ES2025
 * import attributes (`with {type: 'json'}`), but the same `ecmaVersion: 'latest'`
 * setting covers other recent additions like decorators and class-field syntax.
 */
test.describe('SourceParser', () => {
    let SourceParser;

    test.beforeAll(async () => {
        SourceParser = (await import('../../../../../../../ai/services/knowledge-base/parser/SourceParser.mjs')).default;
    });

    test('parses ES2025 import attributes (`with {type: \'json\'}`) and produces a module-context chunk', () => {
        const fixture = `import packageJson from '../../../package.json' with {type: 'json'};

const version = packageJson.version;

export default {version};
`;
        const chunks = SourceParser.parse(fixture, 'fixture/import-with.mjs');

        // Success-only oracle: under the old `ecmaVersion: 2022` pin, acorn
        // rejects the `with` keyword and `parse()` falls into the warn-catch
        // branch that returns `[]`. An `Array.isArray(chunks)` assertion alone
        // would pass on BOTH the broken and fixed paths (false-positive). We
        // assert on the artifact only the fixed path produces: one
        // `module-context` chunk (the no-class branch emits exactly one).
        expect(chunks).toHaveLength(1);
        expect(chunks[0].kind).toBe('module-context');
        expect(chunks[0].source).toBe('fixture/import-with.mjs');
        expect(chunks[0].content).toContain("with {type: 'json'}");
    });

    test('parses shebang-prefixed module entry scripts and emits class/method chunks', () => {
        const fixture = `#!/usr/bin/env node
import fs from 'fs';

class Tool {
    static config = {
        className: 'Test.Tool'
    }

    run() { return fs.readFileSync('x'); }
}

export default Tool;
`;
        const chunks = SourceParser.parse(fixture, 'fixture/shebang.mjs');

        // Success-only oracle: shebang-stripping path must yield more than
        // module-context. The class body produces a config chunk and at
        // least one method chunk; a pre-fix parse failure would return [].
        expect(chunks.length).toBeGreaterThan(1);
        const kinds = chunks.map(c => c.kind);
        expect(kinds).toContain('module-context');
        expect(kinds).toContain('class-config');
        const methodChunk = chunks.find(c => c.kind === 'method' || c.type === 'method');
        expect(methodChunk).toBeTruthy();
    });

    test('returns empty array (warn-not-throw) for truly malformed source', () => {
        const fixture = `import x from 'y'; this is not valid javascript {{{`;
        const chunks  = SourceParser.parse(fixture, 'fixture/malformed.mjs');

        // Parse failure path: chunks=[] (warning logged, caller continues
        // with empty result rather than crashing the KB sync). The
        // malformed-source contract is preserved across the ecmaVersion
        // bump — only success cases shift; legitimately unparseable input
        // still warns and returns empty.
        expect(chunks).toEqual([]);
    });

    test('strict repository parsing refuses malformed source with a coded outcome', () => {
        const fixture = `import x from 'y'; this is not valid javascript {{{`;

        expect(() => SourceParser.parse(
            fixture,
            'fixture/malformed-strict.mjs',
            'src',
            {},
            null,
            {strict: true}
        )).toThrow(expect.objectContaining({
            code: 'KB_SOURCE_PARSE_FAILED'
        }));
    });

    test('extracts top-level functions and export consts with leading JSDoc without duplicating bodies in module-context', () => {
        const fixture = `import path from 'node:path';

export const DEFAULT_EXT = '.mjs';

/**
 * @summary Normalizes a key.
 * @param {String} value
 * @returns {String}
 */
function normalizeKey(value) {
    return value.trim();
}

/**
 * @summary Resolves a file path asynchronously.
 */
export async function resolvePath(dir, name) {
    return path.join(dir, normalizeKey(name) + DEFAULT_EXT);
}

/**
 * @summary Formats an arrow helper.
 */
export const formatTag = tag => tag.toLowerCase();

/**
 * @summary Default exported helper.
 */
export default function defaultEntry() {
    return formatTag('ok');
}
`;
        const chunks = SourceParser.parse(fixture, 'ai/utils/paths.mjs', 'ai-infrastructure');
        const ctx    = chunks.find(c => c.kind === 'module-context');
        const fns    = chunks.filter(c => c.kind === 'function');

        expect(ctx).toBeTruthy();
        expect(ctx.content).toContain("import path from 'node:path';");
        expect(ctx.content).toContain("export const DEFAULT_EXT = '.mjs';");
        expect(ctx.content).not.toContain('function normalizeKey');
        expect(ctx.content).not.toContain('async function resolvePath');
        expect(ctx.content).not.toContain('formatTag =');
        expect(ctx.content).not.toContain('function defaultEntry');

        expect(fns.map(fn => fn.name)).toEqual([
            'ai/utils/paths.mjs - normalizeKey()',
            'ai/utils/paths.mjs - resolvePath()',
            'ai/utils/paths.mjs - formatTag()',
            'ai/utils/paths.mjs - defaultEntry()'
        ]);

        for (const fn of fns) {
            expect(fn.className).toBe('');
            expect(fn.extends).toBe('');
            expect(fn.content.startsWith('/**')).toBe(true);
            expect(fn.content).toContain('@summary');
        }

        expect(fns[0].line_start).toBe(5);
        expect(fns[0].content).toContain('@param {String} value');
        expect(fns[0].content).toContain('@returns {String}');
    });

    test('emits function chunks for zero-import function-only modules instead of zero chunks', () => {
        const fixture = `/**
 * @summary Adds two numbers.
 */
export function add(a, b) {
    return a + b;
}

export default (x) => x * 2;
`;
        const chunks = SourceParser.parse(fixture, 'ai/math.mjs', 'ai-infrastructure');

        expect(chunks.some(c => c.kind === 'module-context')).toBe(false);
        expect(chunks.map(c => ({kind: c.kind, name: c.name, line_start: c.line_start}))).toEqual([
            {kind: 'function', name: 'ai/math.mjs - add()',     line_start: 1},
            {kind: 'function', name: 'ai/math.mjs - default()', line_start: 8}
        ]);
        expect(chunks[0].content).toContain('@summary Adds two numbers.');
    });

    test('attributes multi-class and export-class members to each owning class with accurate extends and coverage', () => {
        const fixture = `import Base from 'neo.mjs/src/core/Base.mjs';

/**
 * @summary Structured policy refusal error.
 */
export class PolicyRefusedError extends Error {
    /**
     * @member {String} code='POLICY_REFUSED'
     */
    code = 'POLICY_REFUSED'

    /**
     * @summary Builds the refusal error.
     */
    constructor(reason) {
        super(reason);
    }
}

/**
 * @summary Helper function between classes.
 */
function sanitizeReason(reason) {
    return String(reason || '').trim();
}

/**
 * @summary Shared policy service.
 */
export class PolicyService extends Base {
    /**
     * @summary Static config block.
     */
    static config = {
        className: 'Fixture.PolicyService',
        singleton: true
    }

    /**
     * @summary Refuses an operation.
     */
    refuse(reason) {
        throw new PolicyRefusedError(sanitizeReason(reason));
    }
}
`;
        const coverage  = {declared: 0, resolved: 0};
        const hierarchy = {
            PolicyRefusedError     : 'Error',
            'Fixture.PolicyService': 'Neo.core.Base'
        };
        const chunks = SourceParser.parse(fixture, 'ai/PolicyService.mjs', 'ai-infrastructure', hierarchy, coverage);

        expect(coverage).toEqual({declared: 2, resolved: 2});

        const primaryCtx = chunks.find(c => c.name === 'ai/PolicyService.mjs - [Module Context]');
        expect(primaryCtx).toMatchObject({className: 'Fixture.PolicyService', extends: 'Neo.core.Base'});
        expect(primaryCtx.content).toContain('@summary Shared policy service.');
        expect(primaryCtx.content).not.toContain('class PolicyRefusedError');
        expect(primaryCtx.content).not.toContain('function sanitizeReason');

        const errDef = chunks.find(c => c.name === 'ai/PolicyService.mjs - PolicyRefusedError - [Class Definition]');
        expect(errDef).toMatchObject({kind: 'module-context', className: 'PolicyRefusedError', extends: 'Error', line_start: 3});
        expect(errDef.content).toContain('@summary Structured policy refusal error.');

        const errProps = chunks.find(c => c.kind === 'class-properties');
        expect(errProps).toMatchObject({className: 'PolicyRefusedError', extends: 'Error', line_start: 7});
        expect(errProps.content).toContain("@member {String} code='POLICY_REFUSED'");

        const errCtor = chunks.find(c => c.kind === 'method' && c.name.includes('constructor'));
        expect(errCtor).toMatchObject({className: 'PolicyRefusedError', extends: 'Error', line_start: 12});
        expect(errCtor.content).toContain('@summary Builds the refusal error.');

        const svcConfig = chunks.find(c => c.kind === 'class-config');
        expect(svcConfig).toMatchObject({className: 'Fixture.PolicyService', extends: 'Neo.core.Base', line_start: 31});
        expect(svcConfig.content).toContain('@summary Static config block.');

        const svcRefuse = chunks.find(c => c.kind === 'method' && c.name.includes('refuse'));
        expect(svcRefuse).toMatchObject({className: 'Fixture.PolicyService', extends: 'Neo.core.Base', line_start: 39});
        expect(svcRefuse.content).toContain('@summary Refuses an operation.');

        const freeFn = chunks.find(c => c.kind === 'function');
        expect(freeFn).toMatchObject({
            name      : 'ai/PolicyService.mjs - sanitizeReason()',
            className : '',
            extends   : '',
            line_start: 20
        });
    });

    test('disambiguates private methods, getter/setter accessors, literal computed keys, and retains byte-0 class module-context', () => {
        const fixture = `class Disambiguated {
    /** @summary Private check */
    #isNotFound(err) { return Boolean(err) }

    /** @summary Public wrapper */
    isNotFound(err) { return this.#isNotFound(err) }

    /** @summary Read value */
    get value() { return this._v }

    /** @summary Write value */
    set value(v) { this._v = v }

    /** @summary Equality operator */
    ['=='](a, b) { return a == b }

    /** @summary Iterator symbol */
    [Symbol.iterator]() { return [][Symbol.iterator]() }
}
`;
        const chunks  = SourceParser.parse(fixture, 'src/Disambiguated.mjs', 'src');
        const ctx     = chunks.find(c => c.kind === 'module-context');
        const methods = chunks.filter(c => c.kind === 'method');

        expect(ctx).toMatchObject({
            kind      : 'module-context',
            name      : 'src/Disambiguated.mjs - [Module Context]',
            className : 'Disambiguated',
            line_start: 1
        });
        expect(ctx.content).toBe('class Disambiguated {');

        expect(methods.map(m => m.name)).toEqual([
            'src/Disambiguated.mjs - #isNotFound()',
            'src/Disambiguated.mjs - isNotFound()',
            'src/Disambiguated.mjs - get value()',
            'src/Disambiguated.mjs - set value()',
            'src/Disambiguated.mjs - ==()',
            'src/Disambiguated.mjs - [computed]()'
        ]);
        expect(new Set(methods.map(m => m.name)).size).toBe(6);
        expect(methods.every(m => m.content.startsWith('/** @summary'))).toBe(true);
    });
});
