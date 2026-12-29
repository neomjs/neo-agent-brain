import {test, expect} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import {
    classifyDiscussion,
    formatReport,
    parseFrontmatter,
    resolveDiscussionsDir
} from '../../../../../../ai/scripts/diagnostics/audit-discussion-lifecycle.mjs';
import {resolveIssuesDir} from '../../../../../../ai/scripts/diagnostics/detectTruncatedTimelines.mjs';

/**
 * @summary The caveat precedes findings because a closed Discussion can still appear in a
 * stale snapshot. A null age always means unknown, even when a raw timestamp is available.
 */
const report = (snapshot, options = {}) => formatReport(
    {candidates: [{kind: 'graduated-open', number: 10137, title: 'a candidate'}], scanned: 1, snapshot},
    options
);

test.describe('audit-discussion-lifecycle — the snapshot states its own age', () => {
    test('only a coherent source projection can report a graduation from Markdown', () => {
        const options = {now: new Date('2026-05-03'), staleDays: 90},
              source  = [
                  '---', 'number: 11', 'category: Ideas', 'author: visitor', 'authorTrust: peer-trusted',
                  'updatedAt: 2026-05-02T00:00:00Z', 'closed: false', '---', 'A question',
                  '## Comments', '[GRADUATED_TO_TICKET: #123]'
              ].join('\r\n'),
              {data, body} = parseFrontmatter(source),
              raw = {...data, body},
              current = {
                  ...raw,
                  routingDispositionSchemaVersion: 'discussion-routing-disposition.v1',
                  routingDisposition             : 'terminal',
                  routingDispositionReason       : 'graduated-to-ticket',
                  routingDispositionEvidence     : ['marker:GRADUATED_TO_TICKET']
              };

        expect(data.updatedAt).toBe('2026-05-02T00:00:00Z');
        expect(classifyDiscussion(raw, options)).toBeNull();
        const fixture = {...raw, body: '[GRADUATED_TO_TICKET: #123]'};

        expect(classifyDiscussion(fixture, options)).toBeNull();
        expect(classifyDiscussion({...fixture, authorTrust: 'peer-trusted'}, options)?.kind).toBe('graduated-open');
        expect(classifyDiscussion(raw, {...options, trustByLogin: new Map([['visitor', 'peer-trusted']])})).toBeNull();
        expect(classifyDiscussion({...current, closed: true}, options)).toBeNull();
        for (const invalid of [
            {routingDispositionSchemaVersion: undefined},
            {routingDispositionEvidence: 'marker:GRADUATED_TO_TICKET'},
            {routingDispositionEvidence: ['marker:DECLINED']},
            {routingDisposition: 'undetermined'}
        ]) {
            expect(classifyDiscussion({...current, ...invalid, body: '[GRADUATED_TO_TICKET: #123]'}, {
                ...options, trustByLogin: new Map([['visitor', 'peer-trusted']])
            })).toBeNull()
        }
    });

    test('the CLI measures the selected corpus directory, ignoring later unrelated commits', async ({}, testInfo) => {
        const root = testInfo.outputPath('mirror'),
              dir  = path.join(root, 'discussions'),
              date = '2026-05-02T01:00:00Z',
              env  = {
                  GIT_AUTHOR_DATE    : date,
                  GIT_COMMITTER_DATE : date,
                  GIT_CONFIG_GLOBAL  : os.devNull,
                  GIT_CONFIG_NOSYSTEM: '1',
                  PATH               : process.env.PATH
              },
              git = (...args) => execFileSync('git', [
                  '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args
              ], {cwd: root, env}),
              audit = () => JSON.parse(execFileSync(process.execPath, [
                  '--import', './test/playwright/configTemplateResolver.mjs',
                  'ai/scripts/diagnostics/audit-discussion-lifecycle.mjs', '--discussions-dir', dir,
                  '--json', '--report-only', '--today', '2026-05-02T02:00:00Z'
              ], {encoding: 'utf8', env: {...process.env, GIT_DIR: path.resolve('.git')}}));

        await fs.mkdir(dir, {recursive: true});
        git('init', '-q');
        expect(audit().snapshot.ageHours).toBeNull();

        await fs.writeFile(path.join(dir, 'discussion-11.md'), [
            '---', 'category: Ideas', 'number: 11', 'closed: false',
            'routingDispositionSchemaVersion: discussion-routing-disposition.v1',
            'routingDisposition: terminal', 'routingDispositionReason: graduated-to-ticket',
            'routingDispositionEvidence: [marker:GRADUATED_TO_TICKET]',
            '---', '[GRADUATED_TO_TICKET: #123]'
        ].join('\n'));
        git('add', 'discussions');
        git('commit', '-qm', 'Snapshot');
        env.GIT_COMMITTER_DATE = '2026-05-02T01:45:00Z';
        await fs.writeFile(path.join(root, 'unrelated.md'), 'Later work');
        git('add', 'unrelated.md');
        git('commit', '-qm', 'Unrelated');

        const result = audit();

        expect(result.scanned).toBe(1);
        expect(result.candidates).toMatchObject([{number: 11, kind: 'graduated-open'}]);
        expect(result.snapshot).toMatchObject({ageHours: 1, source: 'git'});
        expect(Date.parse(result.snapshot.ingestedAt)).toBe(Date.parse(date))
    });

    test('a stale snapshot says so, names the bound, and warns that a closed Discussion still reads open', () => {
        const output = report({ageHours: 37.4, ingestedAt: '2026-08-02T20:41:06Z', reason: null, source: 'git'},
            {maxSnapshotAgeHours: 6});

        expect(output).toContain('STALE SNAPSHOT');
        expect(output).toContain('2026-08-02T20:41:06Z');
        expect(output).toContain('37.4h ago');
        expect(output).toContain('bound 6h');
        expect(output, 'the reader must be told the failure mode, not just the number')
            .toContain('a Discussion closed since then still reports as open')
    });

    test('an UNKNOWN age is reported as unknown — it never collapses into fresh', () => {
        // Preserve the timestamp when Git returned one, even if it could not be parsed.
        const producerShapes = [
            {ageHours: null, ingestedAt: null,                reason: 'no commit touches the snapshot directory'},
            {ageHours: null, ingestedAt: 'Mon Aug 4 not-a-date', reason: 'unparsable commit timestamp'}
        ];

        for (const shape of producerShapes) {
            const output = report({...shape, source: 'git'});

            expect(output).toContain('SNAPSHOT AGE UNKNOWN');
            expect(output).toContain(shape.reason);
            expect(output).toContain('must be confirmed against GitHub');
            expect(output, 'an unknown age must never read as a fresh one').not.toContain('snapshot refreshed');
            expect(output, '"nullh ago" is the tell that the formatter took the fresh branch')
                .not.toContain('nullh')
        }
    });

    test('an unparsable timestamp is surfaced in the caveat, not swallowed', () => {
        const output = report({
            ageHours: null, ingestedAt: 'Mon Aug 4 not-a-date', source: 'git',
            reason  : 'unparsable commit timestamp'
        });

        expect(output).toContain('SNAPSHOT AGE UNKNOWN');
        expect(output).toContain('Mon Aug 4 not-a-date')
    });

    test('an unreachable git history is UNKNOWN, not fresh — the instrument cannot certify itself', () => {
        const output = report({
            ageHours: null, ingestedAt: null, source: 'unavailable',
            reason  : 'snapshot age could not be determined (spawn git ENOENT)'
        });

        expect(output).toContain('SNAPSHOT AGE UNKNOWN');
        expect(output).toContain('spawn git ENOENT')
    });

    test('a fresh snapshot states its age without the stale warning', () => {
        // Positive control: without it, "always warn" passes every assertion above.
        const output = report({ageHours: 1.2, ingestedAt: '2026-08-04T19:30:00Z', reason: null, source: 'git'},
            {maxSnapshotAgeHours: 6});

        expect(output).toContain('snapshot refreshed');
        expect(output).toContain('1.2h ago');
        expect(output).not.toContain('STALE SNAPSHOT');
        expect(output).not.toContain('SNAPSHOT AGE UNKNOWN')
    });

    test('the boundary is a strict overrun — exactly at the bound is still fresh', () => {
        const at = report({ageHours: 6, ingestedAt: '2026-08-04T14:00:00Z', reason: null, source: 'git'},
                  {maxSnapshotAgeHours: 6}),
              over  = report({ageHours: 6.1, ingestedAt: '2026-08-04T14:00:00Z', reason: null, source: 'git'},
                  {maxSnapshotAgeHours: 6});

        expect(at).not.toContain('STALE SNAPSHOT');
        expect(over).toContain('STALE SNAPSHOT')
    });

    test('a report with NO snapshot key degrades to unknown rather than asserting freshness', () => {
        // A caller that never measured must not be silently upgraded to "current".
        const output = formatReport({candidates: [], scanned: 0});

        expect(output).toContain('SNAPSHOT AGE UNKNOWN');
        expect(output).toContain('not measured')
    });

    test('the freshness line precedes every finding — a reader who hits the list first has already acted', () => {
        const output = report({ageHours: 37.4, ingestedAt: '2026-08-02T20:41:06Z', reason: null, source: 'git'},
            {maxSnapshotAgeHours: 6});

        const freshnessAt = output.indexOf('STALE SNAPSHOT'),
              findingAt   = output.indexOf('10137');

        expect(freshnessAt).toBeGreaterThanOrEqual(0);
        expect(findingAt, 'the candidate must actually appear, or the ordering assertion is vacuous')
            .toBeGreaterThanOrEqual(0);
        expect(freshnessAt, 'the caveat must come BEFORE the findings it qualifies').toBeLessThan(findingAt)
    });

    test('--json is unaffected: the machine surface carries the snapshot verbatim, uninterpreted', () => {
        const snapshot = {ageHours: 37.4, ingestedAt: '2026-08-02T20:41:06Z', reason: null, source: 'git'},
              parsed   = JSON.parse(report(snapshot, {json: true}));

        expect(parsed.snapshot).toEqual(snapshot)
    });

    test('resolveDiscussionsDir and resolveIssuesDir refuse naming their declared CLI flags and config leaves when unconfigured (#459)', () => {
        expect(() => resolveDiscussionsDir({configuredDir: ''})).toThrow(
            /audit-discussion-lifecycle:.*--discussions-dir.*NEO_MCP_GITHUB_DISCUSSIONS_DIR.*NEO_MCP_GITHUB_CONTENT_ROOT/
        );
        expect(resolveDiscussionsDir({
            configuredDir: '/tmp/corpus/neo/discussions'
        })).toBe('/tmp/corpus/neo/discussions');

        expect(() => resolveIssuesDir({argv: [], configuredDir: ''})).toThrow(
            /detectTruncatedTimelines:.*--issues-dir.*NEO_MCP_GITHUB_ISSUES_DIR.*NEO_MCP_GITHUB_CONTENT_ROOT/
        );
        expect(resolveIssuesDir({
            argv         : ['--issues-dir', '/tmp/corpus/neo/issues'],
            configuredDir: ''
        })).toBe('/tmp/corpus/neo/issues');
    });
});
