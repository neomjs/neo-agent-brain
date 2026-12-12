import {test, expect}  from '@playwright/test';
import fs              from 'node:fs';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

const
    unitRoot  = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    // In code: a comment or a string that opens earlier on the line does not count
    asksForCi = /^[^'"`/*]*\bprocess\.env\.(?:\w+_)?CI\b/m;

/**
 * @summary No unit spec asks whether it runs in CI.
 *
 * A spec that skips itself there is wrong twice. CI never runs it, so it breaks without a sign. Every other machine
 * does run it, and that is where the real services are: LM Studio takes the model id in a request as an instruction
 * to load it, so one such spec put a 20 GB model into the memory of everyone who ran the suite.
 *
 * A spec that needs a real service asks for it instead, as `SessionSummarization.spec.mjs` does with
 * `NEO_TEST_LIVE_MODELS`. Chroma needs no such switch, because the suite starts its own.
 */
test('no unit spec asks whether it runs in CI', () => {
    const specs = fs.readdirSync(unitRoot, {recursive: true}).filter(name => name.endsWith('.spec.mjs'));

    expect(specs.length, 'the sweep found the specs').toBeGreaterThan(100);
    expect(specs.filter(name => asksForCi.test(fs.readFileSync(path.join(unitRoot, name), 'utf8')))).toEqual([])
});
