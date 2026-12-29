import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'BriefingSelectorsTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import Neo           from 'neo.mjs/src/Neo.mjs';
import * as core     from 'neo.mjs/src/core/_export.mjs';
import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';

void core;
void InstanceManager;
void Neo;

import {
    deriveProjectIdentity,
    extractPathMentions,
    extractTicketReferences,
    getScanWorkCount,
    matchBriefingSelectors,
    matchQueryTokens,
    normalizeBriefingSelectors,
    normalizeSelectorPath,
    parseTicketSelector,
    resolvePreBriefLimit,
    scoreQueryTokenHits,
    setScanWorkCounting
} from '../../../../../../ai/services/memory-core/helpers/briefingSelectors.mjs';

test.describe('Neo.ai.services.memory-core.briefingSelectors', () => {
    test('normalizeSelectorPath trims leading ./, converts backslashes, collapses slashes, and preserves case', () => {
        expect(normalizeSelectorPath('src/a/widget.mjs')).toBe('src/a/widget.mjs');
        expect(normalizeSelectorPath('./src/a/widget.mjs')).toBe('src/a/widget.mjs');
        expect(normalizeSelectorPath('.\\src\\a\\widget.mjs')).toBe('src/a/widget.mjs');
        expect(normalizeSelectorPath('src//a///widget.mjs')).toBe('src/a/widget.mjs');
        expect(normalizeSelectorPath('  src/a/widget.mjs  ')).toBe('src/a/widget.mjs');
        // Case is preserved: matching stays case-sensitive per the issue contract.
        expect(normalizeSelectorPath('SRC/A/Widget.mjs')).toBe('SRC/A/Widget.mjs');
        expect(normalizeSelectorPath('')).toBe('');
        expect(normalizeSelectorPath(null)).toBe('');
        expect(normalizeSelectorPath(42)).toBe('');
    });

    test('extractPathMentions finds exact normalized path mentions and never shared-token decoys', () => {
        const mentions = extractPathMentions('Refactor src/a/widget.mjs and see docs/quartzflux.md.');

        expect(mentions.has('src/a/widget.mjs')).toBe(true);
        expect(mentions.has('docs/quartzflux.md')).toBe(true);
        // Sentence punctuation must not glue onto the extracted path.
        expect(mentions.has('docs/quartzflux.md.')).toBe(false);
        // A bare filename without a directory separator is not a path mention.
        expect(extractPathMentions('mentioning widget.mjs bare').has('widget.mjs')).toBe(false);
        // The decoy path stays distinct: no token bleed between src/a/widget.mjs and src/b/other.mjs.
        const decoy = extractPathMentions('Only src/b/other.mjs here');
        expect(decoy.has('src/a/widget.mjs')).toBe(false);
        expect(decoy.has('src/b/other.mjs')).toBe(true);
    });

    test('extractPathMentions normalizes mention-side separators and preserves leading-slash significance', () => {
        // Backslash mention spellings normalize to the forward-slash form (mention side, not just selector side).
        expect(extractPathMentions('edited src\\model.mjs').has('src/model.mjs')).toBe(true);
        // Duplicate-separator mention spellings collapse before comparison.
        expect(extractPathMentions('edited src//model.mjs').has('src/model.mjs')).toBe(true);
        // Mixed separator spellings normalize identically.
        expect(extractPathMentions('edited src\\/model.mjs').has('src/model.mjs')).toBe(true);
        // An absolute mention keeps its leading slash — the scanner must not drop it.
        const absolute = extractPathMentions('edited /src/model.mjs');
        expect(absolute.has('/src/model.mjs')).toBe(true);
        expect(absolute.has('src/model.mjs')).toBe(false);
    });

    test('parseTicketSelector accepts bare, numeric, and qualified forms and rejects junk', () => {
        expect(parseTicketSelector('#42')).toEqual({number: '42', qualifier: null, raw: '#42'});
        expect(parseTicketSelector('42')).toEqual({number: '42', qualifier: null, raw: '42'});
        expect(parseTicketSelector('team/alpha#42')).toEqual({number: '42', qualifier: 'team/alpha', raw: 'team/alpha#42'});
        expect(parseTicketSelector('  #42  ')).toEqual({number: '42', qualifier: null, raw: '#42'});
        expect(parseTicketSelector('not-a-ticket')).toBeNull();
        expect(parseTicketSelector('#')).toBeNull();
        expect(parseTicketSelector('team/alpha#')).toBeNull();
        expect(parseTicketSelector('')).toBeNull();
        expect(parseTicketSelector(null)).toBeNull();
    });

    test('extractTicketReferences treats a qualified reference as one ref, never a bare bleed', () => {
        expect(extractTicketReferences('fixes #42')).toEqual([{qualifier: null, number: '42'}]);
        // team/beta#42 [not-ticket-ref: fixture example] is ONE qualified reference — it must not also yield a bare #42 [not-ticket-ref: fixture example].
        expect(extractTicketReferences('fixes team/beta#42')).toEqual([{qualifier: 'team/beta', number: '42'}]);
        expect(extractTicketReferences('a #42 and team/alpha#7 and #420')).toEqual([
            {qualifier: null, number: '42'},
            {qualifier: 'team/alpha', number: '7'},
            {qualifier: null, number: '420'}
        ]);
        // Exact number boundary: #42 [not-ticket-ref: fixture example] never extracts from #420 [not-ticket-ref: fixture example].
        expect(extractTicketReferences('#420')).toEqual([{qualifier: null, number: '420'}]);
        expect(extractTicketReferences('no tickets here')).toEqual([]);
    });

    test('deriveProjectIdentity keeps git-derived keys and explicit slugs distinct', () => {
        const gitDerived = deriveProjectIdentity('example.invalid/team/alpha');
        expect(gitDerived.projectSlug).toBe('team/alpha');
        expect(gitDerived.localQualifiers.has('team/alpha')).toBe(true);
        expect(gitDerived.localQualifiers.has('example.invalid/team/alpha')).toBe(true);

        // An explicit slug is its own project identity — distinct workspace key, same derivation rule.
        const explicitSlug = deriveProjectIdentity('team/alpha');
        expect(explicitSlug.projectSlug).toBe('team/alpha');
        expect(explicitSlug.localQualifiers.has('team/alpha')).toBe(true);
        expect(explicitSlug.localQualifiers.has('example.invalid/team/alpha')).toBe(false);

        // Workspace-key equality is what keeps the two scopes apart, not the project slug.
        expect(gitDerived.workspaceKey).not.toBe(explicitSlug.workspaceKey);
    });

    test('matchQueryTokens requires every query token, case-insensitively', () => {
        expect(matchQueryTokens('Orchid sync notes', 'orchid')).toBe(true);
        expect(matchQueryTokens('Orchid sync notes', 'ORCHID sync')).toBe(true);
        expect(matchQueryTokens('Orchid sync notes', 'orchid missing')).toBe(false);
        expect(matchQueryTokens('anything', '')).toBe(true);
        expect(matchQueryTokens('anything', null)).toBe(true);
    });

    test('normalizeBriefingSelectors normalizes axes and flags supply', () => {
        const none = normalizeBriefingSelectors({});
        expect(none.supplied).toBe(false);
        expect(none.query).toBeNull();
        expect(none.files).toBeNull();
        expect(none.ticket).toBeNull();

        const full = normalizeBriefingSelectors({
            query : '  orchid  ',
            files : ['./src/a/widget.mjs', 'src\\a\\widget.mjs', ''],
            ticket: '#42'
        });
        expect(full.supplied).toBe(true);
        expect(full.query).toBe('orchid');
        expect(full.files).toEqual(['src/a/widget.mjs']);
        expect(full.ticket).toEqual({number: '42', qualifier: null, raw: '#42'});

        // Empty arrays / blank strings do not supply an axis.
        expect(normalizeBriefingSelectors({files: []}).supplied).toBe(false);
        expect(normalizeBriefingSelectors({query: '   '}).supplied).toBe(false);
        // An unparseable ticket is flagged so callers can fail closed.
        const badTicket = normalizeBriefingSelectors({ticket: 'junk'});
        expect(badTicket.supplied).toBe(false);
        expect(badTicket.invalidTicket).toBe(true);
    });

    test('matchBriefingSelectors narrows conjunctively across query, files, and ticket', () => {
        const context = {workspaceKey: 'example.invalid/team/alpha'};
        const turnA   = {
            text       : 'Orchid sync: touched src/model.mjs for #42',
            artifacts  : [],
            workspaceKey: 'example.invalid/team/alpha'
        };

        const all = normalizeBriefingSelectors({query: 'orchid', files: ['src/model.mjs'], ticket: '#42'});
        expect(matchBriefingSelectors(turnA, all, context)).toBe(true);

        // Conjunctive: failing any single supplied axis excludes the turn.
        expect(matchBriefingSelectors(turnA, normalizeBriefingSelectors({query: 'orchid', files: ['src/other.mjs'], ticket: '#42'}), context)).toBe(false);
        expect(matchBriefingSelectors(turnA, normalizeBriefingSelectors({query: 'orchid', files: ['src/model.mjs'], ticket: '#420'}), context)).toBe(false);
        expect(matchBriefingSelectors(turnA, normalizeBriefingSelectors({query: 'missing', files: ['src/model.mjs'], ticket: '#42'}), context)).toBe(false);

        // Foreign qualified reference inside the local workspace never matches a bare local selector.
        const turnC = {text: 'Orchid sync: touched src/model.mjs for team/beta#42', artifacts: [], workspaceKey: 'example.invalid/team/alpha'};
        expect(matchBriefingSelectors(turnC, normalizeBriefingSelectors({ticket: '#42'}), context)).toBe(false);

        // Local qualified reference matches the bare local selector (project-local equivalence).
        const turnD = {text: 'Orchid sync: touched src/model.mjs for team/alpha#42', artifacts: [], workspaceKey: 'example.invalid/team/alpha'};
        expect(matchBriefingSelectors(turnD, normalizeBriefingSelectors({ticket: '#42'}), context)).toBe(true);
        expect(matchBriefingSelectors(turnD, normalizeBriefingSelectors({ticket: 'team/alpha#42'}), context)).toBe(true);

        // A foreign qualified selector matches nothing, even against a bare local reference.
        expect(matchBriefingSelectors(turnA, normalizeBriefingSelectors({ticket: 'team/beta#42'}), context)).toBe(false);

        // Structured artifacts satisfy the files axis without any text mention.
        const turnH = {text: 'Orchid sync: shipped the refactor for #42', artifacts: ['src/model.mjs'], workspaceKey: 'example.invalid/team/alpha'};
        expect(matchBriefingSelectors(turnH, normalizeBriefingSelectors({files: ['src/model.mjs'], ticket: '#42'}), context)).toBe(true);

        // Shared-token decoy: src/other.mjs never satisfies files: ['src/model.mjs'].
        const turnF = {text: 'Orchid sync: touched src/other.mjs for #42', artifacts: [], workspaceKey: 'example.invalid/team/alpha'};
        expect(matchBriefingSelectors(turnF, normalizeBriefingSelectors({files: ['src/model.mjs']}), context)).toBe(false);
        expect(matchBriefingSelectors(turnF, normalizeBriefingSelectors({ticket: '#42'}), context)).toBe(true);
    });

    test('matchBriefingSelectors files axis: mention spellings match and absolute mentions never satisfy relative selectors', () => {
        const relative = normalizeBriefingSelectors({files: ['src/model.mjs']});

        // Mention-side separator variants satisfy the same relative selector.
        expect(matchBriefingSelectors({text: 'edited src\\model.mjs'}, relative)).toBe(true);
        expect(matchBriefingSelectors({text: 'edited src//model.mjs'}, relative)).toBe(true);

        // A relative selector never matches an absolute path mention (leading-slash significance survives).
        expect(matchBriefingSelectors({text: 'edited /src/model.mjs'}, relative)).toBe(false);

        // The absolute selector matches the absolute mention and never the relative one.
        const absolute = normalizeBriefingSelectors({files: ['/src/model.mjs']});
        expect(matchBriefingSelectors({text: 'edited /src/model.mjs'}, absolute)).toBe(true);
        expect(matchBriefingSelectors({text: 'edited src/model.mjs'}, absolute)).toBe(false);
    });

    test('extractPathMentions preserves rootedness for the whole captured token (B2: UNC, drive-rooted, repeated leading separators)', () => {
        // A leading separator of ANY count marks the mention absolute — //src/model.mjs must never
        // collapse to the relative src/model.mjs.
        const repeated = extractPathMentions('edited //src/model.mjs');
        expect(repeated.has('/src/model.mjs')).toBe(true);
        expect(repeated.has('src/model.mjs')).toBe(false);

        // UNC prefix: \\server\share\x.mjs is absolute, never the relative server/share/x.mjs.
        const unc = extractPathMentions(String.raw`edited \\server\share\x.mjs`);
        expect(unc.has('/server/share/x.mjs')).toBe(true);
        expect(unc.has('server/share/x.mjs')).toBe(false);

        // Drive-letter root: C:\Users\dark\x.mjs keeps its drive qualifier and never degrades to
        // the relative Users/dark/x.mjs.
        const drive = extractPathMentions(String.raw`edited C:\Users\dark\x.mjs`);
        expect(drive.has('C:/Users/dark/x.mjs')).toBe(true);
        expect(drive.has('Users/dark/x.mjs')).toBe(false);

        // Drive-relative (C:src\x.mjs, no separator after the colon) fails closed: its meaning
        // depends on the per-drive working directory, so it yields NO mention at all.
        expect(extractPathMentions(String.raw`edited C:src\x.mjs`).size).toBe(0);

        // URL with a port: the authority (host:8080) is never glued into a path mention; only the
        // URL path portion survives, as an absolute mention.
        const url = extractPathMentions('see https://host:8080/src/model.mjs now');
        expect(url.has('/src/model.mjs')).toBe(true);
        expect(url.has('8080/src/model.mjs')).toBe(false);
        expect(url.has('host:8080/src/model.mjs')).toBe(false);

        // Matcher level: none of the rooted spellings may satisfy a relative selector.
        const relative = normalizeBriefingSelectors({files: ['src/model.mjs']});
        expect(matchBriefingSelectors({text: 'edited //src/model.mjs'}, relative)).toBe(false);
        expect(matchBriefingSelectors({text: String.raw`edited \\server\share\x.mjs`}, normalizeBriefingSelectors({files: ['server/share/x.mjs']}))).toBe(false);
        expect(matchBriefingSelectors({text: String.raw`edited C:\Users\dark\x.mjs`}, normalizeBriefingSelectors({files: ['Users/dark/x.mjs']}))).toBe(false);
        expect(matchBriefingSelectors({text: 'see https://host:8080/src/model.mjs now'}, relative)).toBe(false);

        // ...while the normalized absolute selector still matches the repeated-separator mention.
        const absolute = normalizeBriefingSelectors({files: ['/src/model.mjs']});
        expect(matchBriefingSelectors({text: 'edited //src/model.mjs'}, absolute)).toBe(true);

        // Internal separator normalization is untouched by the rootedness rule.
        expect(extractPathMentions(String.raw`edited src\model.mjs`).has('src/model.mjs')).toBe(true);
        expect(extractPathMentions('edited src//model.mjs').has('src/model.mjs')).toBe(true);
        expect(extractPathMentions(String.raw`edited src\/model.mjs`).has('src/model.mjs')).toBe(true);
        expect(extractPathMentions('edited src/model.mjs/').has('src/model.mjs')).toBe(true);
        expect(extractPathMentions('```"src/model.mjs"```').has('src/model.mjs')).toBe(true);
    });

    test('extractPathMentions scans long tokens in linear time (B3a: no per-character restart)', () => {
        // A 64 KiB separator-free token and a 64 KiB separator run must each scan in well under a
        // second — the round-2 scanner restarted at every character (4.6 s at 64 KiB, superlinear).
        const boundMs = 1000;

        let startedAt = performance.now();
        expect(extractPathMentions('a'.repeat(65_536)).size).toBe(0);
        expect(performance.now() - startedAt).toBeLessThan(boundMs);

        startedAt = performance.now();
        expect(extractPathMentions('/'.repeat(65_536)).size).toBe(0);
        expect(performance.now() - startedAt).toBeLessThan(boundMs);

        // A single 64 KiB token carrying one real mention still finds it, in linear time.
        startedAt = performance.now();
        const mentions = extractPathMentions(`${'a'.repeat(65_000)}/src/model.mjs ${'b'.repeat(500)}`);
        expect(performance.now() - startedAt).toBeLessThan(boundMs);
        expect(mentions.size).toBe(1);
        expect([...mentions][0].endsWith('/src/model.mjs')).toBe(true);
    });

    test('resolvePreBriefLimit trims whitespace-only strings onto the blank-default rule (NIT)', () => {
        const options = {defaultValue: 5, maxValue: 50};

        // Whitespace-only strings default exactly like '' instead of coercing to zero and failing.
        expect(resolvePreBriefLimit('   ', options)).toMatchObject({ok: true, value: 5, defaulted: true});
        expect(resolvePreBriefLimit('', options)).toMatchObject({ok: true, value: 5, defaulted: true});
        expect(resolvePreBriefLimit(' 3 ', options)).toMatchObject({ok: true, value: 3, defaulted: false});

        // The fail-closed and clamp rules are unchanged.
        expect(resolvePreBriefLimit(0, options).ok).toBe(false);
        expect(resolvePreBriefLimit(-1, options).ok).toBe(false);
        expect(resolvePreBriefLimit(0.5, options).ok).toBe(false);
        expect(resolvePreBriefLimit(500, options)).toMatchObject({ok: true, value: 50});
        expect(resolvePreBriefLimit(null, options)).toMatchObject({ok: true, value: 5, defaulted: true});
        expect(resolvePreBriefLimit(undefined, options)).toMatchObject({ok: true, value: 5, defaulted: true});
        expect(resolvePreBriefLimit(NaN, options)).toMatchObject({ok: true, value: 5, defaulted: true});
        expect(resolvePreBriefLimit(Infinity, options)).toMatchObject({ok: true, value: 5, defaulted: true});
    });

    test('normalizeBriefingSelectors flags malformed supplied axes instead of silently dropping them (SF1)', () => {
        // Non-string query / files entries / ticket are malformed supply, not absence.
        expect(normalizeBriefingSelectors({query: 17})).toMatchObject({invalidQuery: true, supplied: false});
        expect(normalizeBriefingSelectors({files: [17]})).toMatchObject({invalidFiles: true, supplied: false});
        expect(normalizeBriefingSelectors({files: 'src/model.mjs'})).toMatchObject({invalidFiles: true, supplied: false});
        expect(normalizeBriefingSelectors({ticket: 42})).toMatchObject({invalidTicket: true, supplied: false});

        // A malformed axis never hides behind a valid one: the call must still fail closed.
        const mixed = normalizeBriefingSelectors({query: 'orchid', files: [17]});
        expect(mixed.supplied).toBe(true);
        expect(mixed.invalidFiles).toBe(true);

        // Blank strings, empty arrays, and absent values stay non-supply and non-malformed.
        expect(normalizeBriefingSelectors({query: '   '})).toMatchObject({invalidQuery: false, supplied: false});
        expect(normalizeBriefingSelectors({files: []})).toMatchObject({invalidFiles: false, supplied: false});
        expect(normalizeBriefingSelectors({files: ['']})).toMatchObject({invalidFiles: false, supplied: false});
        expect(normalizeBriefingSelectors({ticket: '  '})).toMatchObject({invalidTicket: false, supplied: false});
        expect(normalizeBriefingSelectors({})).toMatchObject({invalidQuery: false, invalidFiles: false, invalidTicket: false, supplied: false});

        // A well-formed call flags nothing.
        expect(normalizeBriefingSelectors({query: 'orchid', files: ['src/model.mjs'], ticket: '#42'}))
            .toMatchObject({invalidQuery: false, invalidFiles: false, invalidTicket: false, supplied: true});
    });

    test('B3 (r4): drive roots classify before URL schemes — C://Users/x is a drive root, never a URL path', () => {
        // C://Users/x must classify as the drive root C:/Users/x — the round-3 URL-first order
        // captured C:// as a scheme and emitted only /x.
        const mentions = extractPathMentions('edited C://Users/x today');
        expect(mentions.has('C:/Users/x')).toBe(true);
        expect(mentions.has('/x')).toBe(false);
        expect(mentions.has('Users/x')).toBe(false);

        // C:///Users/x (three slashes) normalizes to the same drive root.
        expect(extractPathMentions('edited C:///Users/x today').has('C:/Users/x')).toBe(true);

        // Matcher level: the drive selector matches, the URL-degraded /x selector never does.
        expect(matchBriefingSelectors({text: 'edited C://Users/x'}, normalizeBriefingSelectors({files: ['C:/Users/x']}))).toBe(true);
        expect(matchBriefingSelectors({text: 'edited C://Users/x'}, normalizeBriefingSelectors({files: ['/x']}))).toBe(false);

        // A genuine URL still keeps only its absolute path portion.
        expect(extractPathMentions('see https://host:8080/foo now').has('/foo')).toBe(true);
        expect(extractPathMentions('see https://host:8080/foo now').has('C:/foo')).toBe(false);
    });

    test('B3 (r4): relative prefixes stay relative — .//src/x never satisfies an absolute selector', () => {
        // .//src/x starts with a relative ./ prefix — it normalizes to the RELATIVE src/x, never
        // the absolute /src/x (the round-3 collapse-first order promoted it to absolute).
        const mentions = extractPathMentions('edited .//src/x today');
        expect(mentions.has('src/x')).toBe(true);
        expect(mentions.has('/src/x')).toBe(false);

        // Matcher level: the relative selector matches, the absolute selector never does.
        expect(matchBriefingSelectors({text: 'edited .//src/x'}, normalizeBriefingSelectors({files: ['src/x']}))).toBe(true);
        expect(matchBriefingSelectors({text: 'edited .//src/x'}, normalizeBriefingSelectors({files: ['/src/x']}))).toBe(false);

        // Nested relative prefixes collapse to the same relative form.
        expect(extractPathMentions('edited .//./src/x today').has('src/x')).toBe(true);
        expect(extractPathMentions('edited .//./src/x today').has('/src/x')).toBe(false);

        // normalizeSelectorPath applies the same rule on the selector side.
        expect(normalizeSelectorPath('.//src/x')).toBe('src/x');
        expect(normalizeSelectorPath('.//./src/x')).toBe('src/x');
        expect(normalizeSelectorPath('./src/x')).toBe('src/x');
        // .. prefixes are preserved (they carry parent-directory meaning).
        expect(normalizeSelectorPath('../src/x')).toBe('../src/x');
        // Genuine absolute paths are untouched.
        expect(normalizeSelectorPath('/src/x')).toBe('/src/x');
        expect(normalizeSelectorPath('//src/x')).toBe('/src/x');
    });

    test('B3 (r4): bracketed IPv6 URL authorities never glue into a path mention', () => {
        // http://[::1]:8080/foo must emit /foo — the round-3 authority parser split at [ and
        // emitted the fragment :8080/foo, which a relative selector could match.
        const mentions = extractPathMentions('see http://[::1]:8080/foo now');
        expect(mentions.has('/foo')).toBe(true);
        expect(mentions.has(':8080/foo')).toBe(false);
        expect(mentions.has('8080/foo')).toBe(false);

        // Without a port.
        expect(extractPathMentions('see http://[::1]/foo now').has('/foo')).toBe(true);

        // Matcher level: the absolute /foo selector matches, a relative :8080/foo selector never does.
        expect(matchBriefingSelectors({text: 'see http://[::1]:8080/foo'}, normalizeBriefingSelectors({files: ['/foo']}))).toBe(true);
        expect(matchBriefingSelectors({text: 'see http://[::1]:8080/foo'}, normalizeBriefingSelectors({files: [':8080/foo']}))).toBe(false);

        // A bracketed authority with no path yields no mention at all.
        expect(extractPathMentions('see http://[::1]:8080 now').size).toBe(0);

        // Non-URL bracket wrappers are stripped as prose.
        expect(extractPathMentions('see [src/x] here').has('src/x')).toBe(true);
    });

    test('B2 (r5): path scanner does linear scan work across doubling inputs (deterministic counters; runtime ceilings secondary)', () => {
        // SF (r5): the round-4 timing ratio admitted quadratic growth (2x input allowed ~8x time).
        // The primary assertion is now DETERMINISTIC scan work from the test-only counter (default
        // off): each native separator search models its true scan distance, so the round-3
        // dual-indexOf suffix rescan grows quadratically under the model and fails the bound,
        // while the cached-search design stays linear. Absolute runtime ceilings remain as a
        // secondary safety net only — they are ceilings, not scalability proofs.
        const sizes = [384_000, 768_000];
        const work  = [];
        for (const size of sizes) {
            const text = 'src/x '.repeat(Math.ceil(size / 6)).slice(0, size);
            setScanWorkCounting(true);
            extractPathMentions(text);
            work.push({...getScanWorkCount()});
            setScanWorkCounting(false);
        }
        // Linear work bound: doubling the input at most doubles the modeled work (plus slack).
        expect(work[1].separatorScanWork).toBeLessThanOrEqual(2 * work[0].separatorScanWork + 64);
        expect(work[1].walkSteps).toBeLessThanOrEqual(2 * work[0].walkSteps + 64);
        // Absolute per-size work bounds (deterministic, input-sized).
        for (let i = 0; i < sizes.length; i++) {
            expect(work[i].separatorScanWork).toBeLessThanOrEqual(4 * sizes[i]);
            expect(work[i].walkSteps).toBeLessThanOrEqual(2 * sizes[i]);
        }

        // Secondary safety net: absolute runtime ceiling (a ceiling, not a ratio).
        const startedAt = performance.now();
        extractPathMentions('src/x '.repeat(128_000));
        expect(performance.now() - startedAt).toBeLessThan(1000);
    });

    test('B2 (r5): ticket extraction does linear scan work on #-free text (deterministic counters; runtime ceilings secondary)', () => {
        // SF (r5): the round-3 combined regex restarted its match at every character position
        // (64KB of ordinary text took 4298ms — quadratic), and the round-4 timing ratio admitted
        // ~16x time for 4x input. The primary assertion is now DETERMINISTIC: the #-anchored
        // indexOf walk models one linear scan; a per-position restart reconstruction grows
        // quadratically under the walk-step counter and fails the bound.
        const sizes = [32_000, 64_000, 128_000];
        const work  = [];
        for (const size of sizes) {
            setScanWorkCounting(true);
            expect(extractTicketReferences('x'.repeat(size))).toEqual([]);
            work.push({...getScanWorkCount()});
            setScanWorkCounting(false);
        }
        // One modeled search over the whole text, zero walk steps — strictly linear in input size.
        for (let i = 0; i < sizes.length; i++) {
            expect(work[i].separatorScanWork).toBeLessThanOrEqual(2 * sizes[i]);
            expect(work[i].walkSteps).toBe(0);
        }
        expect(work[2].separatorScanWork).toBeLessThanOrEqual(4 * work[0].separatorScanWork + 64);

        // Secondary safety net: absolute runtime ceiling (a ceiling, not a ratio).
        const startedAt = performance.now();
        extractTicketReferences('x'.repeat(128_000));
        expect(performance.now() - startedAt).toBeLessThan(500);
    });

    test('B2 (r5): ticket extraction with many # references stays linear and exact (work bound + runtime ceiling)', () => {
        const text = 'word #42 '.repeat(8000);
        setScanWorkCounting(true);
        const refs = extractTicketReferences(text);
        const work = {...getScanWorkCount()};
        setScanWorkCounting(false);
        expect(refs).toHaveLength(8000);
        expect(refs[0]).toEqual({qualifier: null, number: '42'});
        // Deterministic work bound: per-reference work is constant, so total work stays linear.
        expect(work.walkSteps).toBeLessThanOrEqual(2 * text.length);
        expect(work.separatorScanWork).toBeLessThanOrEqual(2 * text.length);

        // Secondary safety net: absolute runtime ceiling.
        const startedAt = performance.now();
        extractTicketReferences(text);
        expect(performance.now() - startedAt).toBeLessThan(500);
    });

    test('B1 (r5): the targeted fast path matches everything the general scanner yields after wrapper stripping', () => {
        // The round-4 fast path decided cleanliness on the RAW token before stripping prose
        // wrappers, so [./src/x] and [src/x/] missed a files:['src/x'] search while the general
        // scanner found src/x (19 differential-probe mismatches). Every spelling the general
        // scanner yields must be matched by the targeted scan identically.
        const spellings = [
            'src/x', '[src/x]', '[./src/x]', '[src/x/]', '[src/x.]', '([src/x])', '"src/x"',
            './src/x', './/src/x', 'src//x', 'src/x/', 'src/x.', '[./src/x],', '[[src/x]]', '[/src/x]'
        ];
        for (const spelling of spellings) {
            const text     = `edited ${spelling} today`;
            const general  = extractPathMentions(text);
            const targeted = extractPathMentions(text, new Set([...general, 'src/x', '/src/x']));
            expect([...targeted].sort(), spelling).toEqual([...general].sort());
        }

        // Matcher level: the round-4 RED shapes — a files:['src/x'] search missed both.
        const relative = normalizeBriefingSelectors({files: ['src/x']});
        expect(matchBriefingSelectors({text: 'edited [./src/x] today'}, relative)).toBe(true);
        expect(matchBriefingSelectors({text: 'edited [src/x/] today'}, relative)).toBe(true);
        // ...while an absolute mention still never satisfies the relative selector.
        expect(matchBriefingSelectors({text: 'edited [/src/x] today'}, relative)).toBe(false);
        expect(matchBriefingSelectors({text: 'edited [./src/x] today'}, normalizeBriefingSelectors({files: ['/src/x']}))).toBe(false);
    });

    test('B2 (r5): URL userinfo never leaks a relative mention — the full authority is consumed', () => {
        // http://user@host/path must emit the ABSOLUTE /path only — the round-4 tokenizer split
        // the token at @ before the URL classifier saw the authority, emitting the relative
        // host/path (a relative selector matched; the absolute /path selector missed).
        const mentions = extractPathMentions('see http://user@host/path now');
        expect(mentions.has('/path')).toBe(true);
        expect(mentions.has('host/path')).toBe(false);
        expect(mentions.has('user@host/path')).toBe(false);

        // With a port.
        const withPort = extractPathMentions('see http://user@host:8080/path now');
        expect(withPort.has('/path')).toBe(true);
        expect(withPort.has('host:8080/path')).toBe(false);

        // Userinfo + bracketed IPv6 authority.
        const ipv6 = extractPathMentions('see http://user@[::1]:8080/path now');
        expect(ipv6.has('/path')).toBe(true);
        expect(ipv6.has(':8080/path')).toBe(false);

        // Matcher level: the relative selector misses, the absolute selector hits.
        expect(matchBriefingSelectors({text: 'see http://user@host/path'}, normalizeBriefingSelectors({files: ['host/path']}))).toBe(false);
        expect(matchBriefingSelectors({text: 'see http://user@host/path'}, normalizeBriefingSelectors({files: ['/path']}))).toBe(true);

        // A userinfo URL with no path yields no mention at all.
        expect(extractPathMentions('see http://user@host now').size).toBe(0);
    });

    test('B3 (r5): qualified ticket spellings never fall through as a bare #42', () => {
        // The walk validates the RAW backward-walked candidate, so /team/beta#42 [not-ticket-ref: fixture example],
        // -team/beta#42 [not-ticket-ref: fixture example] and https://github.com/team/beta#42 [not-ticket-ref: fixture example] all failed validation and degraded
        // to a BARE #42 [not-ticket-ref: fixture example] — satisfying a bare selector inside a foreign workspace.
        for (const spelling of ['/team/beta#42', '-team/beta#42', 'https://github.com/team/beta#42']) {
            const text = `fixes ${spelling} today`;
            // Never a bare reference for these spellings...
            expect(extractTicketReferences(text).some(ref => ref.qualifier === null), spelling).toBe(false);
            // ...and a bare #42 [not-ticket-ref: fixture example] selector inside team/alpha never matches them.
            expect(matchBriefingSelectors({text, workspaceKey: 'team/alpha'}, normalizeBriefingSelectors({ticket: '#42'})), spelling).toBe(false);
        }

        // The valid qualifier suffix is preserved: the slash/dash spellings carry team/beta; the
        // URL spelling carries its full host-qualified identity.
        expect(extractTicketReferences('fixes /team/beta#42 today')).toEqual([{qualifier: 'team/beta', number: '42'}]);
        expect(extractTicketReferences('fixes -team/beta#42 today')).toEqual([{qualifier: 'team/beta', number: '42'}]);
        expect(extractTicketReferences('fixes https://github.com/team/beta#42 today')).toEqual([{qualifier: 'github.com/team/beta', number: '42'}]);

        // Locality still decides: inside team/beta the preserved suffix is local and matches.
        expect(matchBriefingSelectors({text: 'fixes /team/beta#42 today', workspaceKey: 'team/beta'}, normalizeBriefingSelectors({ticket: '#42'}))).toBe(true);
        // The URL spelling matches inside its own host-qualified workspace...
        expect(matchBriefingSelectors({text: 'fixes https://github.com/team/beta#42 today', workspaceKey: 'github.com/team/beta'}, normalizeBriefingSelectors({ticket: '#42'}))).toBe(true);
        // ...but not inside the bare slug workspace (explicit slugs stay distinct from git keys).
        expect(matchBriefingSelectors({text: 'fixes https://github.com/team/beta#42 today', workspaceKey: 'team/beta'}, normalizeBriefingSelectors({ticket: '#42'}))).toBe(false);

        // An unsupported qualified spelling (no valid qualifier suffix) is discarded whole —
        // it never degrades to a bare reference either.
        expect(extractTicketReferences('fixes a//b#42 today')).toEqual([]);

        // Clean spellings are untouched.
        expect(extractTicketReferences('fixes team/beta#42 today')).toEqual([{qualifier: 'team/beta', number: '42'}]);
        expect(extractTicketReferences('fixes #42 today')).toEqual([{qualifier: null, number: '42'}]);
    });

    test('B1 (r6): valid URL authority characters keep the full authority inside one token', () => {
        // Round-5 split the token at valid RFC 3986 authority characters — percent-encoding
        // (%xx) and the sub-delims ! and = — before the URL classifier saw the full authority,
        // emitting the relative tail (40mail@host/src/x) and missing the absolute /src/x.
        // The authority set (% plus the sub-delims ! $ & ' ( ) * + , ; =) is now consumed only
        // INSIDE a detected URL authority (after scheme://, up to the first / outside brackets);
        // everywhere else the pre-r6 general charset breaks the token at ordinary prose
        // punctuation (B1 r7), so the authority stays one token through the URL branch without
        // gluing surrounding prose into false relative mentions.
        for (const url of ['http://user%40mail@host/src/x', 'http://user!x@host/src/x', 'http://user=x@host/src/x']) {
            const text     = `see ${url} now`;
            const mentions = extractPathMentions(text);

            // ONLY the absolute path portion survives...
            expect(mentions.has('/src/x'), url).toBe(true);
            // ...and no relative tail leaks from the split authority.
            for (const mention of mentions) {
                expect(mention.startsWith('/'), `${url} leaked the relative mention ${mention}`).toBe(true);
            }

            // Matcher level: the absolute selector hits, every relative tail misses.
            expect(matchBriefingSelectors({text}, normalizeBriefingSelectors({files: ['/src/x']})), url).toBe(true);
            expect(matchBriefingSelectors({text}, normalizeBriefingSelectors({files: ['40mail@host/src/x']})), url).toBe(false);
            expect(matchBriefingSelectors({text}, normalizeBriefingSelectors({files: ['x@host/src/x']})), url).toBe(false);
            expect(matchBriefingSelectors({text}, normalizeBriefingSelectors({files: ['host/src/x']})), url).toBe(false);
        }

        // A percent-encoded IPv6 zone identifier stays inside the bracketed authority.
        const zoneId = extractPathMentions('see https://u@[fe80::1%25eth0]:8443/path now');
        expect(zoneId.has('/path')).toBe(true);
        expect(zoneId.size).toBe(1);

        // An authority-only URL (no path) still yields no mention at all.
        expect(extractPathMentions('see http://user%40mail@host now').size).toBe(0);
    });

    test('B1 (r7): prose boundaries stay breakers — Markdown links, assignments, and comma lists tokenize per the general charset', () => {
        // Reviewer repro (round-6 independent audit, sqlite-audit.log): the r6 general-charset
        // widening glued ordinary prose into path tokens — [docs](https://host/src/x) yielded the
        // false relative docs](https:/host/src/x, url=https://host/src/x yielded
        // url=https:/host/src/x, and src/a,src/b glued into ONE token so files:['src/b'] missed.
        // The authority characters are now consumed ONLY inside a detected URL authority (after
        // scheme://); everywhere else the pre-r6 general charset breaks the token at ordinary
        // prose punctuation, restoring the exact pre-r6 mention sets.
        const files = (text, file) => matchBriefingSelectors({text}, normalizeBriefingSelectors({files: [file]}));

        // Markdown link: only the absolute path portion is a mention.
        const markdown = 'see [docs](https://host/src/x) now';
        expect([...extractPathMentions(markdown)]).toEqual(['/src/x']);
        expect(files(markdown, '/src/x')).toBe(true);
        expect(files(markdown, 'docs](https:/host/src/x')).toBe(false);

        // Assignment: the = breaker keeps the prose key out of the URL token.
        const assignment = 'see url=https://host/src/x now';
        expect([...extractPathMentions(assignment)]).toEqual(['/src/x']);
        expect(files(assignment, '/src/x')).toBe(true);
        expect(files(assignment, 'url=https:/host/src/x')).toBe(false);

        // Comma list in prose: two mentions, and the second one hits again.
        const list = 'see src/a,src/b now';
        expect([...extractPathMentions(list)].sort()).toEqual(['src/a', 'src/b']);
        expect(files(list, 'src/b')).toBe(true);
        expect(files(list, 'src/a,src/b')).toBe(false);

        // Assignment + comma list (config spelling).
        const config = 'see paths=src/a,src/b now';
        expect([...extractPathMentions(config)].sort()).toEqual(['src/a', 'src/b']);
        expect(files(config, 'src/b')).toBe(true);
        expect(files(config, 'paths=src/a,src/b')).toBe(false);

        // Parens-adjacent prose around a URL still yields only the absolute path.
        const parens = 'see (https://host/src/x) now';
        expect([...extractPathMentions(parens)]).toEqual(['/src/x']);

        // A URL path still terminates at ordinary breakers (comma), splitting the list.
        const urlList = 'see https://host/src/a,src/b now';
        expect([...extractPathMentions(urlList)].sort()).toEqual(['/src/a', 'src/b']);
    });

    test('B1 (r8): the authority walk is segment-structured — prose after a path-less URL re-tokenizes per the general charset', () => {
        // Reviewer repro (round-7 independent review, blocker 1): the r7 authority walk was a
        // FLAT charset walk — sub-delims and % are valid in USERINFO (before @) but NOT in the
        // HOST position — so it absorbed adjacent prose into the authority and then read the
        // following slash as the URL path start. [docs](https://host),src/x and
        // see 'https://host',src/x yielded the false absolute /x and missed the real src/x
        // mention; https://host,https://other/src/x changed /src/x into /other/src/x. The walk
        // is now structured RFC 3986-style: a userinfo segment (sub-delims, % and : up to the
        // depth-0 @) and a host segment (only letters, digits, . - _ ~ and the : port separator
        // outside bracketed literals); any other non-path char in host position TERMINATES the
        // URL token — no path is consumed, a path-less URL emits no mention — and the remaining
        // prose re-tokenizes per the general charset, restoring the exact pre-r6 mention sets.
        const files = (text, file) => matchBriefingSelectors({text}, normalizeBriefingSelectors({files: [file]}));

        // Markdown-adjacent prose after a path-less URL: the adjacent mention is src/x, never /x.
        const markdown = 'see [docs](https://host),src/x now';
        expect([...extractPathMentions(markdown)]).toEqual(['src/x']);
        expect(files(markdown, 'src/x')).toBe(true);
        expect(files(markdown, '/x')).toBe(false);

        // Quoted prose after a path-less URL: same restoration.
        const quoted = "see 'https://host',src/x now";
        expect([...extractPathMentions(quoted)]).toEqual(['src/x']);
        expect(files(quoted, 'src/x')).toBe(true);
        expect(files(quoted, '/x')).toBe(false);

        // Bare comma-adjacent spelling: same restoration.
        const bare = 'see https://host,src/x now';
        expect([...extractPathMentions(bare)]).toEqual(['src/x']);
        expect(files(bare, 'src/x')).toBe(true);
        expect(files(bare, '/x')).toBe(false);

        // Bracket-wrapped path-less URL followed by a comma mention.
        expect([...extractPathMentions('[https://host],src/x')]).toEqual(['src/x']);

        // An authority-only URL followed by a second URL: the second URL keeps its own path.
        const double = 'see https://host,https://other/src/x now';
        expect([...extractPathMentions(double)]).toEqual(['/src/x']);
        expect(files(double, '/src/x')).toBe(true);
        expect(files(double, '/other/src/x')).toBe(false);

        // Other host-position terminators restore the same way (sub-delims and quotes).
        for (const text of ['see https://host;src/x now', 'see https://host!src/x now', 'see https://host(src/x now',
            'see https://host*src/x now', 'see https://host=src/x now', 'see https://host$src/x now',
            'see https://host&src/x now']) {
            expect([...extractPathMentions(text)], text).toEqual(['src/x']);
        }

        // Control pins that must STAY green: userinfo spellings (%40, !, =), the IPv6 zone-id,
        // bracketed IPv6 with port, and path-carrying URLs are untouched by the structuring.
        for (const [url, expected] of [
            ['http://user%40mail@host/src/x', ['/src/x']],
            ['http://user!x@host/src/x', ['/src/x']],
            ['http://user=x@host/src/x', ['/src/x']],
            ['https://u@[fe80::1%25eth0]:8443/path', ['/path']],
            ['http://user:pass@[2001:db8::2]:8080/a@b/file', ['/a@b/file']],
            ['see [docs](https://host/src/x) now', ['/src/x']],
            ['see url=https://host/src/x now', ['/src/x']],
            ['see https://host/src/a,src/b now', ['/src/a', 'src/b']],
            ['see http://user%40mail@host now', []]
        ]) {
            expect([...extractPathMentions(url)].sort(), url).toEqual(expected);
        }
    });

    test('B1 (r9): the @ search stops at prose terminators — a scoped mention adjacent to a path-less URL re-tokenizes per the general charset', () => {
        // Reviewer repro (round-8 independent review, blocker 1): the r8 bounded lookahead
        // searched for the depth-0 @ across userinfo-valid characters (sub-delims including )
        // and ,), so after a path-less URL like https://host had effectively ended at a prose
        // terminator it kept scanning and found the @ of an ADJACENT prose token like @scope,
        // rewinding the interpretation into "userinfo@host". [docs](https://host),@scope/pkg/file.js
        // absorbed the adjacent scoped mention into the authority and falsely emitted the
        // absolute /pkg/file.js while missing the real relative @scope/pkg/file.js mention.
        // The r9 lookahead stops at the first / at any bracket depth and at the prose
        // terminators — the pre-R6 breaker sub-delims $ & ' ( ) * , ; — while still crossing
        // the pinned userinfo-interior spellings (%, !, =, :).
        const files = (text, file) => matchBriefingSelectors({text}, normalizeBriefingSelectors({files: [file]}));

        // Markdown link, quoted, and bare spellings: the adjacent scoped mention is its own
        // relative mention (the pre-R6 baseline), never an absolute URL path.
        for (const text of ['[docs](https://host),@scope/pkg/file.js',
            "see 'https://host',@scope/pkg/file.js",
            'see https://host,@scope/pkg/file.js now']) {
            expect([...extractPathMentions(text)], text).toEqual(['@scope/pkg/file.js']);
            expect(files(text, '@scope/pkg/file.js'), text).toBe(true);
            expect(files(text, '/pkg/file.js'), text).toBe(false);
            expect(files(text, 'pkg/file.js'), text).toBe(false);
        }

        // Terminator spectrum before an adjacent @scope: the pre-R6 breaker sub-delims bound the
        // @ search, so the scoped mention re-tokenizes per the general charset...
        for (const term of [')', ',', ';', "'", '$', '&', '(', '*']) {
            const text = `see https://host${term}@scope/pkg/x now`;
            expect([...extractPathMentions(text)], text).toEqual(['@scope/pkg/x']);
        }
        // ...while the pinned userinfo-interior spellings (%, !, =) still cross — the r8
        // behavior is deliberately kept there because the pinned valid-userinfo controls
        // (user%40mail@, user!x@, user=x@) require crossing them; ] is a general path-token
        // char, so pre-R6 never broke there either.
        for (const term of ['!', '%', '=', ']']) {
            const text = `see https://host${term}@scope/pkg/x now`;
            expect([...extractPathMentions(text)], text).toEqual(['/pkg/x']);
        }

        // Pathological userinfo terminators: the bounded sub-delims restore the pre-R6 relative
        // re-tokenization (the comma-in-userinfo shape the r9 guidance flagged)...
        for (const term of [',', ';', '$', '&', "'", '(', ')', '*']) {
            const text = `https://user${term}foo@host/p`;
            expect([...extractPathMentions(text)], text).toEqual(['foo@host/p']);
        }
        // ...while the pinned userinfo-interior spellings keep their absolute path.
        for (const text of ['https://user!foo@host/p', 'https://user%40foo@host/p',
            'https://user=foo@host/p', 'https://user:foo@host/p']) {
            expect([...extractPathMentions(text)], text).toEqual(['/p']);
        }

        // Control pins that must STAY green (r6/r7/r8 URL-authority pins, incl. the two R7 %40
        // prose-wrapped shapes).
        for (const [url, expected] of [
            ['http://user%40mail@host/src/x', ['/src/x']],
            ['http://user!x@host/src/x', ['/src/x']],
            ['http://user=x@host/src/x', ['/src/x']],
            ['url=https://user%40mail@host/src/x', ['/src/x']],
            ['[docs](https://user%40mail@host/src/x)', ['/src/x']],
            ['https://u@[fe80::1%25eth0]:8443/path', ['/path']],
            ['http://user:pass@[2001:db8::2]:8080/a@b/file', ['/a@b/file']],
            ['https://user@host:8443/path', ['/path']],
            ['http://user@host/path', ['/path']],
            ['user@host/path', ['user@host/path']],
            ['see [docs](https://host/src/x) now', ['/src/x']],
            ['see url=https://host/src/x now', ['/src/x']],
            ['see https://host/src/a,src/b now', ['/src/a', 'src/b']],
            ['see https://host,src/x now', ['src/x']],
            ['see https://host,https://other/src/x now', ['/src/x']],
            ['see http://user%40mail@host now', []],
            ['C://Users/x', ['C:/Users/x']]
        ]) {
            expect([...extractPathMentions(url)].sort(), url).toEqual(expected);
        }
    });

    test('B2 (r9): the authority @ search does linear scan work on repeated unmatched brackets (deterministic counters)', () => {
        // Reviewer repro (round-8 independent review, blocker 2): the r8 lookahead searched for
        // the depth-0 @ across userinfo-valid characters and tracked bracket depth, so on
        // 'https://host,['.repeat(n) + 'x' the first lookahead passed the comma, entered bracket
        // depth, and scanned the remaining suffix — once per URL token, quadratic (r8 recorded
        // 4,491,999 / 17,943,999 / 71,727,999 walk steps at 800 / 1,600 / 3,200 repeats; R7 used
        // 44.8 thousand at 3,200). The r9 lookahead stops at the first / at ANY bracket depth
        // and at prose terminators, so each lookahead region ends at or before the next token's
        // anchor separator — the regions are disjoint across tokens and total work stays linear.
        const repeats = [800, 1600, 3200];
        const work    = [];
        for (const n of repeats) {
            const text = 'https://host,['.repeat(n) + 'x';
            setScanWorkCounting(true);
            expect([...extractPathMentions(text, new Set(['missing/file']))]).toEqual([]);
            work.push({n, len: text.length, ...getScanWorkCount()});
            setScanWorkCounting(false);
        }
        // Input-sized deterministic bounds (mirroring the SF counter specs): total modeled work
        // stays linear in the input length on this shape.
        for (const w of work) {
            expect(w.walkSteps).toBeLessThanOrEqual(4 * w.len);
            expect(w.separatorScanWork).toBeLessThanOrEqual(4 * w.len);
        }
        // Doubling ratios: doubling the repeats at most doubles the modeled work (plus slack).
        for (let i = 1; i < work.length; i++) {
            expect(work[i].walkSteps).toBeLessThanOrEqual(2 * work[i - 1].walkSteps + 64);
            expect(work[i].separatorScanWork).toBeLessThanOrEqual(2 * work[i - 1].separatorScanWork + 64);
        }
    });

    test('B2 (r9): the any-depth slash stop keeps the authority @ search linear when no prose bound fires (deterministic counters)', () => {
        // The bracket-comma shape above still passes when ONLY the any-depth slash stop is
        // reverted, because its comma terminates the search first. This shape crosses the
        // userinfo-interior `!` and opens a bracket, so the first `/` of the next token's
        // scheme is the only bound that ends each @ search region: reverting the slash stop
        // alone makes every lookahead scan the remaining suffix once per URL token (the
        // round-9 independent review measured 4,491,999 walk steps at 800 repeats on that
        // mutant versus 21,594 with the fix).
        const repeats = [800, 1600, 3200];
        const work    = [];
        for (const n of repeats) {
            const text = 'https://host!['.repeat(n) + 'x';
            setScanWorkCounting(true);
            expect([...extractPathMentions(text, new Set(['missing/file']))]).toEqual([]);
            work.push({n, len: text.length, ...getScanWorkCount()});
            setScanWorkCounting(false);
        }
        for (const w of work) {
            expect(w.walkSteps).toBeLessThanOrEqual(4 * w.len);
            expect(w.separatorScanWork).toBeLessThanOrEqual(4 * w.len);
        }
        for (let i = 1; i < work.length; i++) {
            expect(work[i].walkSteps).toBeLessThanOrEqual(2 * work[i - 1].walkSteps + 64);
            expect(work[i].separatorScanWork).toBeLessThanOrEqual(2 * work[i - 1].separatorScanWork + 64);
        }
    });

    test('root-level file selectors match bare and ./-prefixed root names and never subdirectory or suffix decoys', () => {
        const matchText = (text, files) => matchBriefingSelectors(
            {text, artifacts: []},
            normalizeBriefingSelectors({files}),
            {workspaceKey: 'team/alpha'}
        );

        // Both root spellings satisfy a root-level selector (the scanner previously required a
        // separator, so neither the bare name nor the ./-prefixed spelling ever matched).
        expect(matchText('Changed README.md', ['README.md'])).toBe(true);
        expect(matchText('Changed ./README.md', ['README.md'])).toBe(true);
        expect(matchText('Changed .//README.md', ['README.md'])).toBe(true);
        // Sentence punctuation does not glue onto the root name.
        expect(matchText('Changed README.md.', ['README.md'])).toBe(true);
        expect(matchText('Changed README.md, then left', ['README.md'])).toBe(true);
        // Controls: pathed names keep matching in both spellings.
        expect(matchText('Changed src/model.mjs', ['src/model.mjs'])).toBe(true);
        expect(matchText('Changed ./src/model.mjs', ['src/model.mjs'])).toBe(true);
        // Negatives: subdirectory names, prefix/suffix decoys, longer tails, absolute spellings.
        expect(matchText('Changed docs/README.md', ['README.md'])).toBe(false);
        expect(matchText('Changed X-README.md', ['README.md'])).toBe(false);
        expect(matchText('Changed README.md-but-longer', ['README.md'])).toBe(false);
        expect(matchText('Changed docs/README.md-but-longer', ['README.md'])).toBe(false);
        expect(matchText('Changed /README.md', ['README.md'])).toBe(false);
        expect(matchText('Changed C:README.md', ['README.md'])).toBe(false);
        // Case stays exact: a differently-cased root name is a different file.
        expect(matchText('Changed readme.md', ['README.md'])).toBe(false);

        // The untargeted mention scan still excludes bare filenames (no separator), while the
        // targeted scan recognizes a root-level name exactly.
        expect(extractPathMentions('Changed README.md').has('README.md')).toBe(false);
        expect([...extractPathMentions('Changed README.md', new Set(['README.md']))]).toEqual(['README.md']);
        expect([...extractPathMentions('Changed ./README.md', new Set(['README.md']))]).toEqual(['README.md']);
        expect([...extractPathMentions('Changed docs/README.md', new Set(['README.md']))]).toEqual([]);
        expect([...extractPathMentions('Changed X-README.md', new Set(['README.md']))]).toEqual([]);
        // A root selector never satisfies an absolute mention and vice versa.
        expect([...extractPathMentions('Changed /README.md', new Set(['README.md']))]).toEqual([]);
        expect([...extractPathMentions('Changed README.md', new Set(['/README.md']))]).toEqual([]);
    });

    test('root-target scanning does linear scan work on repeated root names (deterministic counters)', () => {
        const sizes = [32_000, 64_000, 128_000];
        const work  = [];
        for (const size of sizes) {
            const text = 'README.md '.repeat(Math.ceil(size / 10)).slice(0, size);
            setScanWorkCounting(true);
            extractPathMentions(text, new Set(['README.md', 'missing.md']));
            work.push({size, ...getScanWorkCount()});
            setScanWorkCounting(false);
        }
        for (const w of work) {
            expect(w.separatorScanWork).toBeLessThanOrEqual(4 * w.size);
            expect(w.walkSteps).toBeLessThanOrEqual(4 * w.size);
        }
        for (let i = 1; i < work.length; i++) {
            expect(work[i].separatorScanWork).toBeLessThanOrEqual(2 * work[i - 1].separatorScanWork + 64);
            expect(work[i].walkSteps).toBeLessThanOrEqual(2 * work[i - 1].walkSteps + 64);
        }
    });

    test('scoreQueryTokenHits counts case-insensitive query-token occurrences for within-pool ranking', () => {
        expect(scoreQueryTokenHits('orchid orchid lilac', 'orchid lilac')).toBe(3);
        expect(scoreQueryTokenHits('Orchid sync notes', 'orchid')).toBe(1);
        expect(scoreQueryTokenHits('orchid lilac orchid', 'orchid lilac')).toBe(3);
        // Substring occurrences count, consistent with the matchQueryTokens containment rule.
        expect(scoreQueryTokenHits('microorchid', 'orchid')).toBe(1);
        expect(scoreQueryTokenHits('nothing here', 'orchid')).toBe(0);
        // An absent or blank query scores zero for every turn, so ranking falls back to recency.
        expect(scoreQueryTokenHits('orchid', '')).toBe(0);
        expect(scoreQueryTokenHits('orchid', '   ')).toBe(0);
        expect(scoreQueryTokenHits('orchid', null)).toBe(0);
        expect(scoreQueryTokenHits(null, 'orchid')).toBe(0);
    });
});
