import * as acorn      from 'acorn';
import {test, expect}  from '@playwright/test';
import fs              from 'node:fs';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

const
    unitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    isCiName = name => /^(?:\w+_)?CI$/.test(name),
    // `object.name` and `object['name']`
    keyOf    = node => node.computed ? node.property.value : node.property.name,
    isEnv    = node => node?.type === 'MemberExpression' && node.object.name === 'process' && keyOf(node) === 'env';

/**
 * @summary Whether a module's code reads an environment variable that says it runs in CI.
 * @param {String} source Strings and comments in it do not count.
 * @returns {Boolean}
 */
function asksForCi(source) {
    const walk = node => {
        if (!node || typeof node !== 'object') return false;

        if (node.type === 'MemberExpression' && isEnv(node.object) && isCiName(keyOf(node))) return true;
        if (node.type === 'VariableDeclarator' && isEnv(node.init) && node.id.properties?.some(({key}) => isCiName(key?.name))) return true;

        return Object.values(node).some(walk)
    };

    return walk(acorn.parse(source, {ecmaVersion: 'latest', sourceType: 'module'}))
}

/**
 * A spec that skips itself in CI is wrong twice. CI never runs it, so it breaks without a sign. Every other machine
 * does run it, and that is where the real services are: LM Studio takes the model id in a request as an instruction
 * to load it, so one such spec put a 20 GB model into the memory of everyone who ran the suite.
 *
 * A spec that needs a real service asks for it instead, as `SessionSummarization.spec.mjs` does with
 * `NEO_TEST_LIVE_MODELS`. Chroma needs no such switch, because the suite starts its own.
 */
test.describe('no unit spec asks whether it runs in CI', () => {
    for (const [source, expected] of [
        ["test('guarded', () => { test.skip(process.env.CI, 'not on CI'); });",               true],
        ["test.skip(!!process.env['NEO_TEST_ON_CI'], 'not on CI');",                          true],
        ["const {CI} = process.env;",                                                         true],
        ['const fixture = "test.skip(process.env.CI, \'not on CI\')"; // process.env.CI',     false],
        ["test.skip(!process.env.NEO_TEST_LIVE_MODELS, 'needs a model server');",             false]
    ]) {
        test(`${expected ? 'finds' : 'allows'}: ${source}`, () => {
            expect(asksForCi(source)).toBe(expected)
        })
    }

    test('the unit specs', () => {
        const specs = fs.readdirSync(unitRoot, {recursive: true}).filter(name => name.endsWith('.spec.mjs'));

        expect(specs.length, 'the sweep found the specs').toBeGreaterThan(100);
        expect(specs.filter(name => {
            const source = fs.readFileSync(path.join(unitRoot, name), 'utf8');
            return source.includes('process') && /CI\b/.test(source) && asksForCi(source)
        })).toEqual([])
    })
});
