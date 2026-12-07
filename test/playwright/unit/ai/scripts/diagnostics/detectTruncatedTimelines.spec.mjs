import {test, expect}                                from '@playwright/test';
import {execFileSync}                                from 'node:child_process';
import fs                                            from 'node:fs';
import os                                            from 'node:os';
import path                                          from 'node:path';
import {fileURLToPath}                               from 'node:url';
import {analyzeFile, recoveryHint, resolveIssuesDir} from '../../../../../../ai/scripts/diagnostics/detectTruncatedTimelines.mjs';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const repoRoot   = path.resolve(__dirname, '../../../../../../');
const scriptPath = path.join(repoRoot, 'ai/scripts/diagnostics/detectTruncatedTimelines.mjs');

// Mirrors the script's TIMELINE_CAP — keep fixtures at the same page size the diagnostic encodes.
const TIMELINE_CAP = 50;

/**
 * Builds a minimal IssueSyncer-shaped markdown fixture.
 * Comment headers and event lines match the regexes in detectTruncatedTimelines.mjs.
 * @param {Object} options
 * @param {Number} [options.id=1]
 * @param {String} [options.state='OPEN']
 * @param {Number} [options.commentsCount=0]
 * @param {Number} [options.commentBlocks=0]
 * @param {Number} [options.eventLines=0]
 * @returns {String}
 */
const buildIssueMarkdown = ({
    id            = 1,
    state         = 'OPEN',
    commentsCount = 0,
    commentBlocks = 0,
    eventLines    = 0
} = {}) => {
    const comments = Array.from({length: commentBlocks}, (_, i) => {
        const ts = `2026-01-01T00:${String(i).padStart(2, '0')}:00Z`;
        return `### @tester - ${ts}\n\nComment body ${i + 1}.\n`;
    }).join('\n');

    const events = Array.from({length: eventLines}, (_, i) => {
        const ts = `2026-01-01T01:${String(i).padStart(2, '0')}:00Z`;
        return `- ${ts} @tester created the issue`;
    }).join('\n');

    return `---
id: ${id}
title: Fixture ${id}
state: ${state}
commentsCount: ${commentsCount}
---
# Fixture ${id}

## Description

Synthetic issue body.

## Timeline

${events}${events && comments ? '\n\n' : ''}${comments}`;
};

/**
 * Spawns the diagnostic CLI against an isolated fixture directory.
 * Uses `execFileSync` + `process.execPath` so paths with spaces never re-split.
 * @param {String} issuesDir
 * @param {String[]} [extraArgs=[]]
 * @returns {{status: Number, stdout: String, stderr: String}}
 */
const runCli = (issuesDir, extraArgs = []) => {
    try {
        const stdout = execFileSync(
            process.execPath,
            [scriptPath, '--issues-dir', issuesDir, ...extraArgs],
            {cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}
        );
        return {status: 0, stdout, stderr: ''};
    } catch (error) {
        return {
            status: typeof error.status === 'number' ? error.status : 1,
            stdout: error.stdout || '',
            stderr: error.stderr || ''
        };
    }
};

test.describe('detectTruncatedTimelines — analyzeFile relative to issuesDir (#1999)', () => {
    test('a healthy issue reports relative filePath and is not affected', () => {
        const baseDir  = '/tmp/issues-fixture';
        const filePath = path.join(baseDir, 'open', 'issue-10.md');
        const raw      = buildIssueMarkdown({id: 10, commentsCount: 2, commentBlocks: 2, eventLines: 1});

        const report = analyzeFile(filePath, raw, baseDir);

        expect(report.filePath).toBe(path.join('open', 'issue-10.md'));
        expect(report.issueNumber).toBe(10);
        expect(report.commentBlocks).toBe(2);
        expect(report.commentsCount).toBe(2);
        expect(report.primaryHit).toBe(false);
        expect(report.atCap).toBe(false);
        expect(report.affected).toBe(false);
        expect(report.filePath).not.toContain(baseDir);
    });

    test('primaryHit: commentsCount exceeds rendered comment blocks', () => {
        const baseDir  = '/tmp/issues-fixture';
        const filePath = path.join(baseDir, 'issue-20.md');
        const raw      = buildIssueMarkdown({id: 20, commentsCount: 5, commentBlocks: 2, eventLines: 0});

        const report = analyzeFile(filePath, raw, baseDir);

        expect(report.primaryHit).toBe(true);
        expect(report.missingComments).toBe(3);
        expect(report.affected).toBe(true);
        expect(report.filePath).toBe('issue-20.md');
    });

    test('atCap: exactly TIMELINE_CAP rendered entries is a secondary suspect', () => {
        const baseDir  = '/tmp/issues-fixture';
        const filePath = path.join(baseDir, 'issue-30.md');
        // 10 comments + 40 events = 50 totalRendered — the cap-at-edge signal without body loss.
        const raw = buildIssueMarkdown({
            id           : 30,
            commentsCount: 10,
            commentBlocks: 10,
            eventLines   : TIMELINE_CAP - 10
        });

        const report = analyzeFile(filePath, raw, baseDir);

        expect(report.totalRendered).toBe(TIMELINE_CAP);
        expect(report.atCap).toBe(true);
        expect(report.primaryHit).toBe(false);
        expect(report.affected).toBe(true);
        expect(report.filePath).toBe('issue-30.md');
    });

    test('without baseDir, filePath falls back to basename — never projectRoot', () => {
        const filePath = '/somewhere/deep/issue-40.md';
        const raw      = buildIssueMarkdown({id: 40, commentsCount: 0, commentBlocks: 0});

        const report = analyzeFile(filePath, raw);

        expect(report.filePath).toBe('issue-40.md');
    });

    test('resolveIssuesDir still refuses when unconfigured (#459 invariant)', () => {
        expect(() => resolveIssuesDir({argv: [], configuredDir: ''})).toThrow(
            /detectTruncatedTimelines:.*--issues-dir/
        );
    });

    test('recoveryHint prints a runnable command only for the declared corpus it scanned', () => {
        const config = {owner: 'neomjs', repo: 'neo', issueSync: {contentRoot: '/corpus'}};

        expect(recoveryHint({numbers: [7, 9], issuesDir: '/corpus/neo/issues', config})).toBe(
            "NEO_MCP_GITHUB_OWNER=neomjs NEO_MCP_GITHUB_REPO=neo NEO_MCP_GITHUB_CONTENT_ROOT='/corpus' " +
            'npm run ai:sync-github-workflow -- --corpus-only --refetch-issues=7,9'
        );

        // A foreign directory, or no declared corpus at all, gets the inputs, never a command.
        for (const [issuesDir, contentRoot] of [['/elsewhere/issues', '/corpus'], ['/corpus/neo/issues', '']]) {
            const hint = recoveryHint({numbers: [7, 9], issuesDir, config: {...config, issueSync: {contentRoot}}});

            expect(hint).not.toContain('npm run');
            expect(hint).toContain('--refetch-issues=7,9');
            expect(hint).toContain('NEO_MCP_GITHUB_CONTENT_ROOT naming the corpus that owns it');
        }
    });

    test('recoveryHint quotes a content root with spaces and an apostrophe for the shell', () => {
        const
            root   = fs.mkdtempSync(path.join(os.tmpdir(), "O'Brien Corpus ")),
            config = {owner: 'neomjs', repo: 'neo', issueSync: {contentRoot: root}};

        try {
            const
                hint   = recoveryHint({numbers: [7], issuesDir: path.join(root, 'neo', 'issues'), config}),
                quoted = hint.match(/NEO_MCP_GITHUB_CONTENT_ROOT=('(?:[^']|'\\'')*')/)[1];

            // `-n` parses the whole command without running it; the printf round-trip proves the value.
            execFileSync('/bin/sh', ['-n', '-c', hint]);
            expect(execFileSync('/bin/sh', ['-c', `printf %s ${quoted}`], {encoding: 'utf8'})).toBe(root);
        } finally {
            fs.rmSync(root, {recursive: true, force: true});
        }
    });
});

test.describe('detectTruncatedTimelines — CLI against disposable fixtures (#1999)', () => {
    let fixtureDir;

    test.beforeEach(() => {
        fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'detect-truncated-'));
    });

    test.afterEach(() => {
        fs.rmSync(fixtureDir, {recursive: true, force: true});
    });

    test('empty issuesDir exits 0 in human mode with no ReferenceError', () => {
        const result = runCli(fixtureDir);

        expect(result.status, result.stderr || result.stdout).toBe(0);
        expect(result.stdout).toContain(`Scanned 0 active issues under ${fixtureDir}/`);
        expect(result.stdout).toContain('No truncation detected.');
        expect(result.stdout + result.stderr).not.toMatch(/projectRoot|ReferenceError/);
    });

    test('empty issuesDir exits 0 in --json mode', () => {
        const result = runCli(fixtureDir, ['--json']);

        expect(result.status, result.stderr || result.stdout).toBe(0);
        const parsed = JSON.parse(result.stdout);
        expect(parsed).toEqual({
            scanned        : 0,
            affected       : 0,
            primaryHits    : [],
            capOnlySuspects: [],
            details        : []
        });
    });

    test('populated fixture: primaryHit + atCap reported relative to issuesDir', () => {
        fs.writeFileSync(
            path.join(fixtureDir, 'issue-healthy.md'),
            buildIssueMarkdown({id: 1, commentsCount: 1, commentBlocks: 1, eventLines: 1})
        );
        fs.writeFileSync(
            path.join(fixtureDir, 'issue-truncated.md'),
            buildIssueMarkdown({id: 2, commentsCount: 4, commentBlocks: 1, eventLines: 0})
        );
        fs.writeFileSync(
            path.join(fixtureDir, 'issue-at-cap.md'),
            buildIssueMarkdown({
                id           : 3,
                commentsCount: 5,
                commentBlocks: 5,
                eventLines   : TIMELINE_CAP - 5
            })
        );

        const human = runCli(fixtureDir);
        expect(human.status, human.stderr || human.stdout).toBe(0);
        expect(human.stdout).toContain(`Scanned 3 active issues under ${fixtureDir}/`);
        expect(human.stdout).toContain('#2');
        expect(human.stdout).toContain('#3');
        expect(human.stdout).toContain(`${fixtureDir} is not the declared corpus's`);
        expect(human.stdout + human.stderr).not.toMatch(/projectRoot|ReferenceError/);

        const json = runCli(fixtureDir, ['--json']);
        expect(json.status, json.stderr || json.stdout).toBe(0);
        const parsed = JSON.parse(json.stdout);

        expect(parsed.scanned).toBe(3);
        expect(parsed.affected).toBe(2);
        expect(parsed.primaryHits).toEqual([2]);
        expect(parsed.capOnlySuspects).toEqual([3]);
        expect(parsed.details.every(d => !path.isAbsolute(d.filePath))).toBe(true);
        expect(parsed.details.map(d => d.filePath).sort()).toEqual([
            'issue-at-cap.md',
            'issue-truncated.md'
        ]);
    });

    test('malformed frontmatter hits the catch branch without crashing', () => {
        fs.writeFileSync(path.join(fixtureDir, 'issue-bad.md'), '---\nid: [unterminated\n');

        const human = runCli(fixtureDir);
        expect(human.status, human.stderr || human.stdout).toBe(0);
        expect(human.stdout + human.stderr).not.toMatch(/projectRoot|ReferenceError/);

        const json = runCli(fixtureDir, ['--json']);
        expect(json.status, json.stderr || json.stdout).toBe(0);
        // Parse errors are recorded but not in the affected set (no `affected: true`).
        const parsed = JSON.parse(json.stdout);
        expect(parsed.scanned).toBe(1);
        expect(parsed.affected).toBe(0);
    });
});
